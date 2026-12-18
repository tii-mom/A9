// A9 协议 v17.5 — 涨价解锁（Price-Unlock）主控合约（审计 F1–F5 修复版）
// 32 位轮号，按锁仓份额分奖（单轮封顶 5x）、
// 24H 锁仓（头矿前 6H 享 5% 轻止损 / 之后 10% 止损）→ 封盘禁进禁出 → 12H 冲价（>= 8/12 达标）、
// 锁仓期提前解押（退 85% 烧 15%）、通关后可领 20% 奖金，剩余奖金分 14 天逐秒解锁、
// 用户出账追踪恢复、低 Gas 无效入金入账可领、两池按剩余有效轮数同步分配、两步角色交接与锁仓期急停护栏
import "@stdlib/gas-payments"
import "types"
import "jetton/storage"

contract RoundController {
    author: "A9 Protocol"
    version: "17.5.0"
    description: "A9 v17.5 Price-Unlock RoundController with wallet-verified payout receipts, second-hop bounce recovery, deposit-bounce refunds, confirm retry/ack, linear vesting, 2435 effective rounds, lock-only emergency abort, and two-step role handoff."
    storage: Storage
    incomingMessages: ControllerMessage
}

type ControllerMessage =
    | OpenRound
    | SettleRound
    | AbortRound
    | CancelEmptyRound
    | EmergencyAbortRound
    | ProposeRoleUpdate
    | AcceptRoleUpdate
    | ExecuteRoleUpdate
    | CancelRoleUpdate
    | RetrySettlePayouts
    | RetryUserPayout
    | RetryTicketConfirm
    | RetryDepositAck
    | TransferNotification
    | TicketAddStakeAck
    | TicketClaimReq
    | TicketEarlyExitReq
    | TicketConfirmAck
    | A9TransferBounceNotice
    | A9BurnBounceNotice
    | A9TransferReceipt
    | ReturnExcessesIgnore
    | TopUpTons

// ===========================================================================
// 基础工具与出账余额守卫
// ===========================================================================
fun now64(): uint64 { return blockchain.now() as uint64; }

fun mulDiv(a: uint128, b: uint128, c: uint128): uint128 {
    return ((a as int) * (b as int) / (c as int)) as uint128;
}

fun ownWallet(cfg: ProtocolConfig): address {
    return calcAddressOfJettonWallet(contract.getAddress(), cfg.jettonMaster, cfg.codes.load().jettonWalletCode);
}

fun emitEvent<T>(body: T) {
    createExternalLogMessage({ dest: createAddressNone(), body }).send(SEND_MODE_REGULAR);
}

/** 计算扣减原余额与存储欠费后的保留目标值。 */
fun calcReserveTarget(inboundTon: coins): int {
    val orig: int = contract.getOriginalBalance() as int;
    val target: int = orig - (inboundTon as int) + (contract.getStorageDuePayment() as int);
    val minBal: int = RC_MIN_BALANCE as int;
    return target > minBal ? target : minBal;
}

/** 补齐历史存储欠费并保底 RC_MIN_BALANCE，安全留存主控原有 GRAM 余额。 */
fun reserveRcBalance(inboundTon: coins) {
    reserveToncoinsOnBalance(calcReserveTarget(inboundTon) as coins, RESERVE_MODE_AT_MOST);
}

/** 计算完成保留后本次交易可用于支付计算、转发与出账消息的净可用 GRAM。 */
fun availableForOutbound(inboundTon: coins): int {
    val orig: int = contract.getOriginalBalance() as int;
    val reserveTarget: int = calcReserveTarget(inboundTon);
    val cappedReserve: int = orig < reserveTarget ? orig : reserveTarget;
    return orig - cappedReserve;
}

/** 在修改凭证或池状态前确认净可用 GRAM 足以覆盖必要出账，从源头避免半成功 bounce。 */
fun assertAvailableForOutbound(inboundTon: coins, minRequired: coins) {
    assert (availableForOutbound(inboundTon) >= (minRequired as int)) throw Errors.NotEnoughValue;
}

fun buildJettonTransfer(queryId: uint64, amount: coins, recipient: address, excessTo: address): cell {
    return beginCell()
        .storeUint(OP_JETTON_TRANSFER, 32)
        .storeUint(queryId, 64)
        .storeCoins(amount)
        .storeAddress(recipient)
        .storeAddress(excessTo)
        .storeMaybeRef(null)
        .storeCoins(0)
        .storeUint(0, 1)
        .storeUint(A9_RECEIPT_REQUEST_OP, 32)
        .endCell();
}

fun buildJettonBurn(queryId: uint64, amount: coins, excessTo: address): cell {
    return beginCell()
        .storeUint(OP_JETTON_BURN, 32)
        .storeUint(queryId, 64)
        .storeCoins(amount)
        .storeAddress(excessTo)
        .storeMaybeRef(null)
        .endCell();
}

/** 领取、提前解押和重试均从同一份在途记录生成转账。 */
fun sendUserPayout(wallet: address, payoutId: uint32, rec: UserPayoutRecord) {
    val trackedQid = USER_PAYOUT_QID_PREFIX | (payoutId as uint64);
    createMessage({
        bounce: BounceMode.Only256BitsOfBody,
        value: 0,
        dest: wallet,
        body: buildJettonTransfer(trackedQid, rec.amountRaw as coins, rec.recipient, contract.getAddress()),
    }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}

fun sendJettonFromBalance(wallet: address, body: cell) {
    createMessage({
        bounce: BounceMode.Only256BitsOfBody,
        value: VALUE_JETTON_ACTION,
        dest: wallet,
        body,
    }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}

fun returnExcessTo(dest: address, inboundTon: coins, queryId: uint64) {
    if (availableForOutbound(inboundTon) <= (ton("0.01") as int)) {
        return;
    }
    reserveRcBalance(inboundTon);
    createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest,
        body: ReturnExcessesIgnore { queryId },
    }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}

fun unwrapPayload(raw: slice): slice {
    var p = raw;
    if (p.remainingBitsCount() >= 1) {
        if (p.loadUint(1) == 1 && p.remainingRefsCount() >= 1) {
            return p.loadRef().beginParse();
        }
    }
    return p;
}

/** 清理用户自定义 queryId，确保不与内部系统标签前缀发生碰撞。 */
fun safeUserQid(queryId: uint64): uint64 {
    val prefix = queryId & QID_PREFIX_MASK;
    if (prefix == TEAM_QID_PREFIX || prefix == USER_PAYOUT_QID_PREFIX) {
        return queryId ^ QID_XOR_SAFE;
    }
    return queryId;
}

/** 分配非零自增用户出账追踪编号。 */
fun nextUserPayoutId(aux: ProtocolAux): (ProtocolAux, uint32) {
    var nextId: uint32 = aux.nextPayoutId + 1;
    if (nextId == 0) {
        nextId = 1;
    }
    var updated = aux;
    updated.nextPayoutId = nextId;
    return (updated, nextId);
}

fun isValidRoleAddress(addr: address, rc: address, rcWallet: address, jettonMaster: address): bool {
    if (addr.getWorkchain() != BASECHAIN) { return false; }
    if (addr == rc || addr == rcWallet || addr == jettonMaster) { return false; }
    return true;
}

/** 计算 80% 锁仓奖金在当前时刻的按秒线性解锁额度（主网 14 天匀速释放，永久累计不倒扣）。 */
fun unlockedLocked(timing: ProtocolTiming, rd: RoundData, locked: uint128, now: uint64): uint128 {
    if (locked == 0 || rd.settledAt == 0 || now <= rd.settledAt) { return 0; }
    val elapsed = now - rd.settledAt;
    val dur = timing.vestingSeconds as uint64;
    if (dur == 0 || elapsed >= dur) { return locked; }
    return mulDiv(locked, elapsed as uint128, dur as uint128);
}

/** 领取和预览共用已通关轮次的累计奖金。先按份额取整，再算即时部分，余数随锁定部分解锁。 */
fun successReward(rd: RoundData, stakeAmountRaw: uint128, timing: ProtocolTiming, now: uint64): RewardPreview {
    val totalRewardRaw = mulDiv(rd.rewardBudgetRaw, stakeAmountRaw, rd.totalStakeRaw);
    val immediateRaw = mulDiv(totalRewardRaw, rd.meta.load().immediateBps as uint128, BPS);
    val lockedRaw = totalRewardRaw - immediateRaw;
    return {
        totalRewardRaw,
        immediateRaw,
        lockedRaw,
        unlockedLockedRaw: unlockedLocked(timing, rd, lockedRaw, now),
    };
}

// ===========================================================================
// Bounce 回滚与用户出账失败队列处理器
// ===========================================================================
fun recordOutboundTransferFailure(qid: uint64, amt: uint128) {
    if (amt == 0) { return; }
    var s = Storage.load();
    val prefix = qid & QID_PREFIX_MASK;
    if (prefix == TEAM_QID_PREFIX) {
        s.pendingTeamReleaseRaw += amt;
        s.save();
        return;
    }
    if (prefix == USER_PAYOUT_QID_PREFIX) {
        val payoutId = (qid & 0xFFFFFFFF) as uint32;
        var aux = s.aux.load();
        val recFound = aux.inFlightPayouts.get(payoutId);
        if (recFound.isFound) {
            val rec = recFound.loadValue();
            aux.inFlightPayouts.delete(payoutId);
            aux.failedPayouts.set(payoutId, { recipient: rec.recipient, amountRaw: amt });
            s.aux = aux.toCell();
            s.save();
            emitEvent(EvUserPayoutQueued {
                payoutId,
                recipient: rec.recipient,
                amountRaw: amt,
                reason: PAYOUT_QUEUE_REASON_BOUNCE,
            });
        } else {
            emitEvent(EvClaimPayoutBounced { queryId: qid, amountRaw: amt });
        }
        return;
    }
    emitEvent(EvClaimPayoutBounced { queryId: qid, amountRaw: amt });
}

fun onBouncedMessage(in: InMessageBounced) {
    // v17.5 uses RichBounce for TicketAddStake and ticket confirmations, whose
    // bounced body is RichBounceBody { originalBody, originalInfo, ... }.
    // Own-wallet transfers/burns still use Only256BitsOfBody (0xFFFFFFFF).
    var body = in.bouncedBody;
    if (body.remainingBitsCount() >= 32 && body.preloadUint(32) == 0xFFFFFFFE) {
        body.skipBits(32);
        body = body.loadRef().beginParse();
    } else {
        body.skipBouncedPrefix();
    }
    if (body.remainingBitsCount() < 32) {
        return;
    }
    val op = body.loadUint(32) as uint32;

    // 1. TicketAddStake 发生 bounce：精确回滚当轮总锁仓、头矿锁仓与笔数，并为
    //    发送者记录一笔可重试退款。v17.5 uses a rich bounce so the owner is
    //    still available even though the regular 256-bit bounce truncates it.
    if (op == OP_TICKET_ADD_STAKE) {
        if (body.remainingBitsCount() < 64 + 64 + 32 + 64 + 1 + 267) {
            return;
        }
        val _qid = body.loadUint(64) as uint64;
        val depositId = body.loadUint(64) as uint64;
        val roundId = body.loadUint(32) as uint32;
        val amt: uint128 = (body.loadUint(64) as uint64) as uint128;
        val isEarly = body.loadBool();
        val owner = body.loadAddress();

        var s = Storage.load();
        val cfg = s.config.load();
        val expectedTicket = calcTicketAddress(contract.getAddress(), owner, roundId, cfg.codes.load().ticketCode);
        if (in.senderAddress != expectedTicket) { return; }
        // Per-deposit accounting: only the still-pending record may be rolled
        // back or refunded. Unknown / already-acknowledged deposits are ignored.
        val pendFound = s.pendingDepositRecords.get(depositId);
        if (!pendFound.isFound) { return; }
        val pend = pendFound.loadValue();
        if (pend.roundId != roundId || pend.owner != owner || pend.amountRaw != amt || pend.isEarly != isEarly) { return; }
        s.pendingDepositRecords.delete(depositId);
        val found = s.rounds.get(roundId);
        if (found.isFound) {
            var rd = found.loadValue();
            var meta = rd.meta.load();
            if (meta.pendingDeposits > 0) { meta.pendingDeposits -= 1; }
            if (rd.status == STATUS_ACTIVE || rd.status == STATUS_ABORTED) {
                rd.totalStakeRaw = rd.totalStakeRaw >= amt ? (rd.totalStakeRaw - amt) : (0 as uint128);
                if (isEarly) {
                    rd.earlyStakeRaw = rd.earlyStakeRaw >= amt ? (rd.earlyStakeRaw - amt) : (0 as uint128);
                }
                if (meta.stakeCount > 0) { meta.stakeCount -= 1; }
            }
            rd.meta = meta.toCell();
            s.rounds.set(roundId, rd);
        }

        var aux = s.aux.load();
        var payoutId: uint32 = 0;
        if (amt > 0) {
            (aux, payoutId) = nextUserPayoutId(aux);
            aux.failedPayouts.set(payoutId, { recipient: owner, amountRaw: amt });
            s.aux = aux.toCell();
            s.save();
            emitEvent(EvUserPayoutQueued {
                payoutId,
                recipient: owner,
                amountRaw: amt,
                reason: PAYOUT_QUEUE_REASON_DEPOSIT_REFUND,
            });
        } else {
            s.save();
        }
        emitEvent(EvDepositBounced { roundId, amountRaw: amt, isEarly });
        return;
    }

    // 2. 来自主控自身 JettonWallet 的转账/销毁 bounce：记录至滞留重试余额或用户可领失败队列
    var s = Storage.load();
    val cfg = s.config.load();
    if (in.senderAddress != ownWallet(cfg)) {
        return;
    }

    if (op == OP_JETTON_BURN && body.remainingBitsCount() >= 68) {
        val _qid = body.loadUint(64) as uint64;
        val amt = body.loadCoins() as uint128;
        if (amt > 0) {
            s.pendingBurnRaw += amt;
            s.save();
        }
        return;
    }

    if (op == OP_JETTON_TRANSFER && body.remainingBitsCount() >= 68) {
        val qid = body.loadUint(64) as uint64;
        val amt = body.loadCoins() as uint128;
        recordOutboundTransferFailure(qid, amt);
    }
}

// A9 v17.5: the standard ReturnExcesses is forgeable by any third-party
// transfer to the recipient wallet. User payout success is instead proven by
// A9TransferReceipt (with the sender wallet), and failure by the sender
// wallet's A9TransferBounceNotice. This handler is intentionally a no-op for
// compatibility with old excess messages.
fun handleReturnExcesses(_sender: address, _msg: ReturnExcessesIgnore, _inboundTon: coins) {}

// A9 v17.5: owner of the controller's JettonWallet is the controller itself.
// The wallet sends these normal messages after it observes a second-hop
// bounce; they are the only reliable failure signal for inner transfers.
fun handleWalletTransferBounce(sender: address, msg: A9TransferBounceNotice) {
    var s = Storage.load();
    val cfg = s.config.load();
    if (sender != ownWallet(cfg)) { return; }
    recordOutboundTransferFailure(msg.queryId, msg.jettonAmount as uint128);
}

fun handleWalletBurnBounce(sender: address, msg: A9BurnBounceNotice) {
    var s = Storage.load();
    val cfg = s.config.load();
    if (sender != ownWallet(cfg)) { return; }
    if (msg.jettonAmount > 0) {
        s.pendingBurnRaw += msg.jettonAmount as uint128;
        s.save();
    }
}

// A9 v17.5: success proof for a controller-originated payout. It comes from
// the recipient's JettonWallet and names the actual sender wallet, so a
// third-party transfer with the same queryId cannot clear the in-flight record.
fun handleWalletTransferReceipt(sender: address, msg: A9TransferReceipt) {
    if ((msg.queryId & QID_PREFIX_MASK) != USER_PAYOUT_QID_PREFIX) { return; }
    var s = Storage.load();
    val cfg = s.config.load();
    val payoutId = (msg.queryId & 0xFFFFFFFF) as uint32;
    var aux = s.aux.load();
    val found = aux.inFlightPayouts.get(payoutId);
    if (!found.isFound) { return; }
    val rec = found.loadValue();
    val expectedRecipientWallet = calcAddressOfJettonWallet(
        rec.recipient, cfg.jettonMaster, cfg.codes.load().jettonWalletCode
    );
    if (sender != expectedRecipientWallet) { return; }
    if (msg.senderWallet != ownWallet(cfg)) { return; }
    if (msg.jettonAmount != (rec.amountRaw as coins)) { return; }
    aux.inFlightPayouts.delete(payoutId);
    s.aux = aux.toCell();
    s.save();
}

// v17.5: per-deposit acknowledgement. The ack is matched against the unique
// depositId record created when the deposit was accepted, so a duplicate, late
// or replayed ack can never decrement the pending counter twice. After applying
// it once, the controller asks the ticket to drop its replay record so ticket
// storage returns to the base footprint.
fun handleTicketAddStakeAck(sender: address, msg: TicketAddStakeAck, inboundTon: coins) {
    var s = Storage.load();
    val cfg = s.config.load();
    val expectedTicket = calcTicketAddress(contract.getAddress(), msg.owner, msg.roundId, cfg.codes.load().ticketCode);
    if (sender != expectedTicket) { return; }
    val found = s.pendingDepositRecords.get(msg.depositId);
    if (!found.isFound) { return; }
    val rec = found.loadValue();
    if (rec.roundId != msg.roundId || rec.owner != msg.owner) { return; }
    val roundFound = s.rounds.get(rec.roundId);
    if (!roundFound.isFound) { return; }
    var rd = roundFound.loadValue();
    var meta = rd.meta.load();
    if (meta.pendingDeposits > 0) {
        meta.pendingDeposits -= 1;
    }
    rd.meta = meta.toCell();
    s.rounds.set(rec.roundId, rd);
    s.pendingDepositRecords.delete(msg.depositId);
    s.save();

    // Best-effort consistency: the cleanup send is deliberately part of this
    // transaction. If it cannot be paid the whole ack handling reverts, the
    // deposit stays pending and can be recovered later with RetryDepositAck.
    reserveRcBalance(inboundTon);
    createMessage({
        bounce: BounceMode.NoBounce,
        value: DEPOSIT_SETTLED_VALUE,
        dest: sender,
        body: TicketDepositSettled { depositId: msg.depositId },
    }).send(SEND_MODE_PAY_FEES_SEPARATELY);
}

fun handleTicketConfirmAck(sender: address, msg: TicketConfirmAck) {
    var s = Storage.load();
    var aux = s.aux.load();
    val found = aux.pendingTicketConfirms.get(sender);
    if (!found.isFound) { return; }
    val pending = found.loadValue();
    if (pending.queryId != msg.queryId) { return; }
    aux.pendingTicketConfirms.delete(sender);
    s.aux = aux.toCell();
    s.save();
}

fun handleRetryTicketConfirm(msg: RetryTicketConfirm, inboundTon: coins) {
    var s = Storage.load();
    var aux = s.aux.load();
    val found = aux.pendingTicketConfirms.get(msg.ticket);
    assert (found.isFound) throw Errors.NoPendingTicketConfirm;
    val pending = found.loadValue();
    assert (msg.queryId == pending.queryId) throw Errors.NoPendingTicketConfirm;
    assertAvailableForOutbound(inboundTon, MIN_RETRY_TICKET_CONFIRM_VALUE);
    reserveRcBalance(inboundTon);
    if (pending.kind == 1) {
        createMessage({
            bounce: BounceMode.RichBounce,
            value: RETRY_TICKET_CONFIRM_VALUE,
            dest: msg.ticket,
            body: TicketClaimConfirm {
                queryId: pending.queryId,
                rewardClaimedRaw: pending.firstRaw,
            },
        }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
    } else {
        createMessage({
            bounce: BounceMode.RichBounce,
            value: RETRY_TICKET_CONFIRM_VALUE,
            dest: msg.ticket,
            body: TicketExitConfirm {
                queryId: pending.queryId,
                exitedEarlyRaw: pending.firstRaw,
                exitedLateRaw: pending.secondRaw,
            },
        }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
    }
}

// v17.5: permissionless retry for a single pending deposit acknowledgement.
// Validates the unique depositId + round + owner record, then asks the derived
// ticket to re-emit its acknowledgement. The ticket only re-sends the ack if it
// actually booked that deposit; no amount is credited or paid again here.
fun handleRetryDepositAck(msg: RetryDepositAck, inboundTon: coins) {
    assert (inboundTon >= MIN_RETRY_DEPOSIT_ACK_VALUE) throw Errors.NotEnoughValue;
    assertAvailableForOutbound(inboundTon, MIN_RETRY_DEPOSIT_ACK_VALUE);
    var s = Storage.load();
    val cfg = s.config.load();
    val found = s.pendingDepositRecords.get(msg.depositId);
    assert (found.isFound) throw Errors.RecoveryNotFound;
    val rec = found.loadValue();
    assert (rec.roundId == msg.roundId && rec.owner == msg.owner) throw Errors.RecoveryNotFound;
    val ticket = calcTicketAddress(contract.getAddress(), rec.owner, rec.roundId, cfg.codes.load().ticketCode);
    reserveRcBalance(inboundTon);
    createMessage({
        bounce: BounceMode.NoBounce,
        value: VALUE_TICKET_MSG,
        dest: ticket,
        body: TicketDepositAckReq {
            queryId: msg.queryId,
            depositId: msg.depositId,
            roundId: rec.roundId,
            owner: rec.owner,
        },
    }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}

// ===========================================================================
// 消息路由
// ===========================================================================
fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) { return; }
    val msg = lazy ControllerMessage.fromSlice(in.body);
    match (msg) {
        OpenRound => handleOpenRound(in.senderAddress, msg, in.valueCoins),
        SettleRound => handleSettleRound(in.senderAddress, msg, in.valueCoins),
        AbortRound => handleAbortRound(in.senderAddress, 0, msg.queryId, in.valueCoins),
        CancelEmptyRound => handleAbortRound(in.senderAddress, OP_CANCEL_EMPTY_ROUND, msg.queryId, in.valueCoins),
        EmergencyAbortRound => handleAbortRound(in.senderAddress, OP_EMERGENCY_ABORT_ROUND, msg.queryId, in.valueCoins),
        ProposeRoleUpdate => proposeRoles(in.senderAddress, msg, in.valueCoins),
        AcceptRoleUpdate => acceptRoles(in.senderAddress, msg, in.valueCoins),
        ExecuteRoleUpdate => finishRoles(in.senderAddress, true, msg.queryId, in.valueCoins),
        CancelRoleUpdate => finishRoles(in.senderAddress, false, msg.queryId, in.valueCoins),
        RetrySettlePayouts => handleRetrySettlePayouts(msg.queryId, in.valueCoins),
        RetryUserPayout => handleRetryUserPayout(msg, in.valueCoins),
        RetryTicketConfirm => handleRetryTicketConfirm(msg, in.valueCoins),
        RetryDepositAck => handleRetryDepositAck(msg, in.valueCoins),
        TransferNotification => handleDeposit(in.senderAddress, msg, in.valueCoins),
        TicketAddStakeAck => handleTicketAddStakeAck(in.senderAddress, msg, in.valueCoins),
        TicketClaimReq => handleTicketClaim(in.senderAddress, msg, in.valueCoins),
        TicketEarlyExitReq => handleEarlyExit(in.senderAddress, msg, in.valueCoins),
        TicketConfirmAck => handleTicketConfirmAck(in.senderAddress, msg),
        A9TransferBounceNotice => handleWalletTransferBounce(in.senderAddress, msg),
        A9BurnBounceNotice => handleWalletBurnBounce(in.senderAddress, msg),
        A9TransferReceipt => handleWalletTransferReceipt(in.senderAddress, msg),
        ReturnExcessesIgnore => handleReturnExcesses(in.senderAddress, msg, in.valueCoins),
        TopUpTons => {},
        else => throw Errors.UnknownMessage,
    }
}

// ===========================================================================
// 1. 开启新一轮 (OpenRound — 走廊 [1.30x, 2.00x])
// ===========================================================================
fun roundIsActive(s: Storage): bool {
    return s.currentRoundId > 0 && s.rounds.get(s.currentRoundId).loadValue().status == STATUS_ACTIVE;
}

// 两池同一分母。最后一个名额取走全部余数，其后只用滚存。
fun scheduledBase(remaining: uint128, settled: uint16): uint128 {
    if (settled >= SCHEDULED_ROUNDS) { return 0; }
    return (remaining / (SCHEDULED_ROUNDS - settled)) as uint128;
}

fun rewardBudgetParts(s: Storage): (uint128, uint128) {
    return (scheduledBase(s.poolRemainingRaw, s.scheduledSettled), s.carryRaw);
}

fun handleOpenRound(sender: address, msg: OpenRound, inboundTon: coins) {
    var s = Storage.load();
    val cfg = s.config.load();
    assert (sender == cfg.roundOpener) throw Errors.Unauthorized;
    assert (s.endAt == 0 && s.currentRoundId < MAX_ROUNDS) throw Errors.ProtocolEnded;

    assert (!roundIsActive(s)) throw Errors.BadRoundStatus;

    val econ = cfg.econ.load();
    val timing = cfg.timing.load();
    val nextId = s.currentRoundId + 1;

    val basePrice: uint128 = (nextId == 1 && msg.twap24hUsdE8 == 0) ? econ.p0UsdE8 : msg.twap24hUsdE8;
    assert (basePrice > 0) throw Errors.BadTargetPrice;
    assert (
        msg.targetPriceUsdE8 >= mulDiv(basePrice, 13, 10) &&
        msg.targetPriceUsdE8 <= mulDiv(basePrice, 2, 1)
    ) throw Errors.BadTargetPrice;

    val (baseReward, carryUsed) = rewardBudgetParts(s);
    val budget = baseReward + carryUsed;
    assert (budget > 0) throw Errors.BudgetNotReady;
    s.poolRemainingRaw -= baseReward;
    s.carryRaw = 0;

    val now = now64();
    val closeAt = now + (timing.stakeDurationSeconds as uint64);
    s.currentRoundId = nextId;
    s.rounds.set(nextId, {
        status: STATUS_ACTIVE,
        targetPriceUsdE8: msg.targetPriceUsdE8,
        twap24hUsdE8: msg.twap24hUsdE8,
        stakeOpenAt: now,
        stakeCloseAt: closeAt,
        settledAt: 0,
        totalStakeRaw: 0,
        earlyStakeRaw: 0,
        rewardBudgetRaw: budget,
        qualifiedCandles: 0,
        meta: initialRoundMeta(baseReward).toCell(),
    });
    s.save();

    emitEvent(EvRoundOpened {
        roundId: nextId,
        twap24hUsdE8: msg.twap24hUsdE8,
        targetPriceUsdE8: msg.targetPriceUsdE8,
        rewardBudgetRaw: budget,
        stakeOpenAt: now,
        stakeCloseAt: closeAt,
    });
    returnExcessTo(sender, inboundTon, msg.queryId);
}

// ===========================================================================
// 2. 质押入金、分阶段直充与低 Gas 无效入金退回/可领恢复 (TransferNotification)
// ===========================================================================
fun refundInvalidDeposit(
    sOrig: Storage,
    wallet: address,
    initiator: address?,
    amount: coins,
    inboundTon: coins,
    queryId: uint64,
) {
    if (initiator == null || initiator!.getWorkchain() != BASECHAIN) {
        return;
    }
    if (inboundTon >= MIN_REFUND_VALUE && availableForOutbound(inboundTon) >= (MIN_REFUND_VALUE as int)) {
        // A9 v17.5: every user refund is tracked like any other user payout.
        // The new wallet sends a receipt on success and a bounce notice on
        // failure, so neither a lost refund nor an unaccounted jetton can
        // silently remain in the controller.
        val rec: UserPayoutRecord = { recipient: initiator!, amountRaw: amount as uint128 };
        var sRefund = sOrig;
        var aux = sRefund.aux.load();
        var payoutId: uint32 = 0;
        (aux, payoutId) = nextUserPayoutId(aux);
        aux.inFlightPayouts.set(payoutId, rec);
        sRefund.aux = aux.toCell();
        sRefund.save();
        reserveRcBalance(inboundTon);
        emitEvent(EvDepositRefunded { recipient: initiator!, amountRaw: amount as uint128 });
        sendUserPayout(wallet, payoutId, rec);
        return;
    }
    val rawAmt = amount as uint128;
    if (rawAmt < MIN_RECOVERABLE_DEPOSIT_RAW) {
        return;
    }
    var s = sOrig;
    var aux = s.aux.load();
    var payoutId: uint32 = 0;
    (aux, payoutId) = nextUserPayoutId(aux);
    aux.failedPayouts.set(payoutId, { recipient: initiator!, amountRaw: rawAmt });
    s.aux = aux.toCell();
    s.save();
    emitEvent(EvUserPayoutQueued {
        payoutId,
        recipient: initiator!,
        amountRaw: rawAmt,
        reason: PAYOUT_QUEUE_REASON_LOW_GAS_DEPOSIT,
    });
}

fun handleDeposit(sender: address, msg: TransferNotification, inboundTon: coins) {
    var s = Storage.load();
    val cfg = s.config.load();
    val wallet = ownWallet(cfg);
    assert (sender == wallet) throw Errors.NotJettonWallet;

    val amount = msg.jettonAmount as uint128;
    if (amount == 0) { return; }

    var p = unwrapPayload(msg.forwardPayload);
    if (p.remainingBitsCount() >= 32 && p.preloadUint(32) == OP_TOP_UP_POOL) {
        var aux = s.aux.load();
        val funder = msg.transferInitiator;
        // 在开轮前或两轮之间分批注资，避免在途轮次两池使用不同注资快照。
        if (funder != null && (funder == cfg.roundOpener || funder == aux.treasury) && s.endAt == 0 &&
            s.scheduledSettled < SCHEDULED_ROUNDS && !roundIsActive(s) &&
            p.remainingBitsCount() == 288 && p.remainingRefsCount() == 0) {
            p.skipBits(32);
            val rewardAddRaw = p.loadUint(128) as uint128;
            val teamAddRaw = p.loadUint(128) as uint128;
            val rewardFunded = aux.rewardFundedRaw + rewardAddRaw;
            val teamFunded = aux.teamFundedRaw + teamAddRaw;
            if (rewardAddRaw + teamAddRaw == amount && rewardFunded <= REWARD_POOL_LIMIT_RAW && teamFunded <= TEAM_POOL_LIMIT_RAW) {
                aux.rewardFundedRaw = rewardFunded;
                aux.teamFundedRaw = teamFunded;
                s.aux = aux.toCell();
                s.poolRemainingRaw += rewardAddRaw;
                s.teamPoolRemainingRaw += teamAddRaw;
                s.save();
                emitEvent(EvPoolToppedUp { rewardAddRaw, teamAddRaw });
                returnExcessTo(funder!, inboundTon, msg.queryId);
                return;
            }
        }
        refundInvalidDeposit(s, wallet, msg.transferInitiator, msg.jettonAmount, inboundTon, msg.queryId);
        return;
    }
    if (p.remainingBitsCount() < 64 || (p.loadUint(32) as uint32) != OP_STAKE_DEPOSIT) {
        refundInvalidDeposit(s, wallet, msg.transferInitiator, msg.jettonAmount, inboundTon, msg.queryId);
        return;
    }
    val roundId = p.loadUint(32) as uint32;
    var owner: address? = msg.transferInitiator;
    var payloadValid = true;
    if (p.remainingBitsCount() >= 2) {
        val addrTag = p.preloadUint(2);
        // 严格要求标准地址且 anycast == 0 (0b100 == 4)，防止畸形地址解析抛异常吞币
        if (addrTag == 2) {
            if (p.remainingBitsCount() >= 267 && p.preloadUint(3) == 4) {
                owner = p.loadAddress();
            } else {
                payloadValid = false;
            }
        } else if (addrTag != 0) {
            payloadValid = false;
        }
    }

    val econ = cfg.econ.load();
    val timing = cfg.timing.load();
    val now = now64();
    val validOwner = payloadValid && owner != null &&
        owner!.getWorkchain() == BASECHAIN &&
        owner! != contract.getAddress() &&
        owner! != wallet &&
        owner! != cfg.jettonMaster;

    // 单笔入金 <= uint64 最大值，且净可用 GRAM 足额到达凭证合约，防 TicketAddStake 因欠费 bounce 吞币
    val fitsU64 = (amount as int) <= 0xFFFFFFFFFFFFFFFF;
    // The ticket now retains 0.1 GRAM against long-lived storage. Require
    // enough forwarded value for both that reserve and ticket deployment/gas.
    val gasOk = inboundTon >= MIN_DEPOSIT_VALUE && availableForOutbound(inboundTon) >= (ton("0.12") as int);
    if (validOwner && fitsU64 && gasOk && s.currentRoundId > 0 && roundId == s.currentRoundId && amount >= econ.minStakeRaw) {
        var rd = s.rounds.get(roundId).loadValue();
        if (rd.status == STATUS_ACTIVE && now >= rd.stakeOpenAt && now < rd.stakeCloseAt) {
            val isEarly = now < rd.stakeOpenAt + (timing.earlyWindowSeconds as uint64);
            var meta = rd.meta.load();
            rd.totalStakeRaw += amount;
            if (isEarly) {
                rd.earlyStakeRaw += amount;
            }
            meta.stakeCount += 1;
            meta.pendingDeposits += 1;
            meta.nextDepositSeq += 1;
            val depositId: uint64 = ((roundId as uint64) << 32) | (meta.nextDepositSeq as uint64);
            rd.meta = meta.toCell();
            s.rounds.set(roundId, rd);
            s.pendingDepositRecords.set(depositId, PendingDepositRecord {
                roundId,
                owner: owner!,
                amountRaw: amount,
                isEarly,
            });
            s.save();

            reserveRcBalance(inboundTon);
            emitEvent(EvDepositAccepted { roundId, owner: owner!, amountRaw: amount, isEarly });
            createMessage({
                bounce: BounceMode.RichBounce,
                value: 0,
                dest: calcDeployedTicket(contract.getAddress(), owner!, roundId, cfg.codes.load().ticketCode),
                body: TicketAddStake {
                    queryId: msg.queryId,
                    depositId,
                    roundId,
                    amountRaw: amount as uint64,
                    isEarly,
                    owner: owner!,
                },
            }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
            return;
        }
    }

    refundInvalidDeposit(s, wallet, msg.transferInitiator, msg.jettonAmount, inboundTon, msg.queryId);
}

// ===========================================================================
// 3. 锁仓期提前解押 (TicketEarlyExitReq — 仅限 24H 锁仓期内，退 85% 烧 15%)
// ===========================================================================
fun handleEarlyExit(sender: address, msg: TicketEarlyExitReq, inboundTon: coins) {
    assert (inboundTon >= MIN_RC_EARLY_EXIT_VALUE) throw Errors.NotEnoughValue;
    assertAvailableForOutbound(inboundTon, MIN_RC_EARLY_EXIT_VALUE);
    var s = Storage.load();
    val cfg = s.config.load();
    assert (sender == calcTicketAddress(contract.getAddress(), msg.owner, msg.roundId, cfg.codes.load().ticketCode)) throw Errors.NotTicket;

    val found = s.rounds.get(msg.roundId);
    assert (found.isFound) throw Errors.BadRoundId;
    var rd = found.loadValue();
    assert (rd.status == STATUS_ACTIVE) throw Errors.BadRoundStatus;
    // 严格校验仅限 24H 锁仓期内可提前解押；进入 12H 冲价期封盘禁进禁出
    assert (now64() < rd.stakeCloseAt) throw Errors.LockClosed;

    val totalAmt = msg.earlyAmountRaw + msg.lateAmountRaw;
    assert (totalAmt > 0 && rd.totalStakeRaw >= totalAmt && rd.earlyStakeRaw >= msg.earlyAmountRaw) throw Errors.NothingToClaim;

    var meta = rd.meta.load();
    rd.totalStakeRaw -= totalAmt;
    rd.earlyStakeRaw -= msg.earlyAmountRaw;
    if (meta.stakeCount > 0) { meta.stakeCount -= 1; }
    rd.meta = meta.toCell();
    s.rounds.set(msg.roundId, rd);

    val refundRaw = mulDiv(totalAmt, BPS - EARLY_EXIT_BURN_BPS, BPS);
    val burnRaw = totalAmt - refundRaw;
    val safeQid = safeUserQid(msg.queryId);
    val wallet = ownWallet(cfg);

    val rec: UserPayoutRecord = { recipient: msg.owner, amountRaw: refundRaw };
    var aux = s.aux.load();
    var payoutId: uint32 = 0;
    if (refundRaw > 0) {
        (aux, payoutId) = nextUserPayoutId(aux);
        aux.inFlightPayouts.set(payoutId, rec);
    }
    aux.pendingTicketConfirms.set(sender, {
        kind: 2,
        queryId: msg.queryId,
        firstRaw: msg.earlyAmountRaw,
        secondRaw: msg.lateAmountRaw,
    });
    s.aux = aux.toCell();
    s.save();

    reserveRcBalance(inboundTon);
    emitEvent(EvEarlyExited {
        owner: msg.owner,
        roundId: msg.roundId,
        refundRaw,
        burnedRaw: burnRaw,
    });

    createMessage({
        bounce: BounceMode.RichBounce,
        value: VALUE_TICKET_MSG,
        dest: sender,
        body: TicketExitConfirm {
            queryId: msg.queryId,
            exitedEarlyRaw: msg.earlyAmountRaw,
            exitedLateRaw: msg.lateAmountRaw,
        },
    }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);

    if (burnRaw > 0) {
        sendJettonFromBalance(wallet, buildJettonBurn(safeQid, burnRaw as coins, msg.owner));
    }

    if (refundRaw > 0) {
        sendUserPayout(wallet, payoutId, rec);
    } else {
        createMessage({
            bounce: BounceMode.NoBounce,
            value: 0,
            dest: msg.owner,
            body: ReturnExcessesIgnore { queryId: msg.queryId },
        }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
    }
}

// ===========================================================================
// 4. 单笔结算轮次 (SettleRound — 空轮原路退回，非空结算才计入分配进度)
// ===========================================================================
fun handleSettleRound(sender: address, msg: SettleRound, inboundTon: coins) {
    assert (inboundTon >= MIN_SETTLE_VALUE) throw Errors.NotEnoughValue;
    var s = Storage.load();
    val cfg = s.config.load();
    assert (sender == cfg.keeper || sender == cfg.roundOpener) throw Errors.Unauthorized;
    assert (s.currentRoundId > 0 && msg.roundId == s.currentRoundId) throw Errors.BadRoundId;

    var rd = s.rounds.get(msg.roundId).loadValue();
    assert (rd.status == STATUS_ACTIVE) throw Errors.BadRoundStatus;
    assert (rd.meta.load().pendingDeposits == 0) throw Errors.DepositPending;

    val timing = cfg.timing.load();
    val econ = cfg.econ.load();
    val now = now64();
    assert (now >= rd.stakeCloseAt + (timing.observationSeconds as uint64)) throw Errors.TooEarly;
    assert (msg.qualifiedCandles <= timing.candleCount) throw Errors.BadInput;

    var meta = rd.meta.load();
    meta.candleHash = msg.candleHash;
    rd.qualifiedCandles = msg.qualifiedCandles;
    rd.settledAt = now;

    var teamReleased: uint128 = 0;
    var totalBurn: uint128 = 0;

    val passed = msg.qualifiedCandles >= timing.minQualifiedCandles;
    rd.status = passed ? STATUS_SUCCEEDED : STATUS_FAILED;
    if (rd.totalStakeRaw == 0) {
        // 无有效本金，退还本轮预留的基础额度和滚存。
        s.poolRemainingRaw += meta.baseRewardRaw;
        s.carryRaw += rd.rewardBudgetRaw - meta.baseRewardRaw;
        rd.rewardBudgetRaw = 0;
    } else {
        val teamBase = scheduledBase(s.teamPoolRemainingRaw, s.scheduledSettled);
        s.teamPoolRemainingRaw -= teamBase;
        if (s.scheduledSettled < SCHEDULED_ROUNDS) {
            s.scheduledSettled += 1;
        }

        val budget = rd.rewardBudgetRaw;  // 开轮已保证预算大于零
        if (passed) {
            val distributable = min(budget, rd.totalStakeRaw * MAX_REWARD_MULTIPLIER) as uint128;
            s.carryRaw = budget - distributable;
            val teamBudget = teamBase + s.teamCarryRaw;
            teamReleased = mulDiv(teamBudget, distributable, budget);
            s.teamCarryRaw = teamBudget - teamReleased;
            s.successCount += 1;
            s.lastSuccessAt = now;
            rd.rewardBudgetRaw = distributable;
            meta.immediateBps = IMMEDIATE_BPS;
        } else {
            val rewardBurn = (budget + 1) / 2;
            s.carryRaw = budget - rewardBurn;
            // 终局清完团队结转，其他未过轮仅销毁旧结转的一半（向上取整）。
            val teamCarryBurn = s.poolRemainingRaw == 0 && s.carryRaw == 0
                ? s.teamCarryRaw : (((s.teamCarryRaw + 1) / 2) as uint128);
            s.teamCarryRaw -= teamCarryBurn;
            val lateStake = rd.totalStakeRaw - rd.earlyStakeRaw;
            val earlyRefundMax = mulDiv(rd.earlyStakeRaw, BPS - FAIL_EARLY_BURN_BPS, BPS);
            val lateRefundMax = mulDiv(lateStake, BPS - FAIL_LATE_BURN_BPS, BPS);
            val stakeBurn = rd.totalStakeRaw - earlyRefundMax - lateRefundMax;
            totalBurn = rewardBurn + stakeBurn + teamBase + teamCarryBurn;
        }
        if (s.poolRemainingRaw == 0 && s.carryRaw == 0) {
            s.endAt = now;
        }
    }
    rd.meta = meta.toCell();
    s.rounds.set(msg.roundId, rd);
    s.save();

    val wallet = ownWallet(cfg);
    reserveRcBalance(inboundTon);
    if (teamReleased > 0) {
        val teamQid: uint64 = TEAM_QID_PREFIX | (msg.roundId as uint64);
        sendJettonFromBalance(wallet, buildJettonTransfer(teamQid, teamReleased as coins, econ.teamWallet, contract.getAddress()));
    }
    if (totalBurn > 0) {
        sendJettonFromBalance(wallet, buildJettonBurn(msg.queryId, totalBurn as coins, contract.getAddress()));
    }

    emitEvent(EvRoundSettled {
        roundId: msg.roundId,
        status: rd.status,
        qualifiedCandles: rd.qualifiedCandles,
        candleHash: msg.candleHash,
        totalStakeRaw: rd.totalStakeRaw,
        rewardBudgetRaw: rd.rewardBudgetRaw,
        teamReleasedRaw: teamReleased,
        burnedRaw: totalBurn,
        carryAfterRaw: s.carryRaw,
    });
}

// ===========================================================================
// 5. 安全中止（超时逃生 / 空轮撤销 / 仅限锁仓期的紧急中止）与 6. 无许可重试
// ===========================================================================
fun handleAbortRound(sender: address, op: uint32, queryId: uint64, inboundTon: coins) {
    var s = Storage.load();
    val cfg = s.config.load();
    if (op != 0) { assert (sender == cfg.roundOpener) throw Errors.Unauthorized; }
    assert (s.currentRoundId > 0) throw Errors.BadRoundId;
    var rd = s.rounds.get(s.currentRoundId).loadValue();
    assert (rd.status == STATUS_ACTIVE) throw Errors.BadRoundStatus;
    assert (rd.meta.load().pendingDeposits == 0) throw Errors.DepositPending;

    val timing = cfg.timing.load();
    val now = now64();
    if (op == 0) {
        assert (now >= rd.stakeCloseAt + (timing.observationSeconds as uint64) + (timing.abortTimeoutSeconds as uint64)) throw Errors.TooEarly;
    } else if (op == OP_CANCEL_EMPTY_ROUND) {
        assert (rd.totalStakeRaw == 0) throw Errors.RoundNotEmpty;
    } else if (op == OP_EMERGENCY_ABORT_ROUND) {
        // 严格封死仅允许 24H 锁仓期内急停，进入 12H 冲价观察期后禁止运营方事后反悔
        assert (now < rd.stakeCloseAt) throw Errors.LockClosed;
    }

    rd.status = STATUS_ABORTED;
    rd.settledAt = now;
    // 所有中止路径统一按 baseRewardRaw 原路退回 poolRemainingRaw，差额退回 carryRaw，杜绝重开预算膨胀
    val baseReward = rd.meta.load().baseRewardRaw;
    s.poolRemainingRaw += baseReward;
    s.carryRaw += (rd.rewardBudgetRaw - baseReward);
    s.rounds.set(s.currentRoundId, rd);
    s.save();

    emitEvent(EvRoundSettled {
        roundId: s.currentRoundId,
        status: STATUS_ABORTED,
        qualifiedCandles: 0,
        candleHash: 0 as uint256,
        totalStakeRaw: rd.totalStakeRaw,
        rewardBudgetRaw: rd.rewardBudgetRaw,
        teamReleasedRaw: 0,
        burnedRaw: 0,
        carryAfterRaw: s.carryRaw,
    });
    returnExcessTo(sender, inboundTon, queryId);
}

fun handleRetrySettlePayouts(queryId: uint64, inboundTon: coins) {
    assert (inboundTon >= MIN_SETTLE_VALUE) throw Errors.NotEnoughValue;
    assertAvailableForOutbound(inboundTon, MIN_SETTLE_VALUE);
    var s = Storage.load();
    val teamAmt = s.pendingTeamReleaseRaw;
    val burnAmt = s.pendingBurnRaw;
    assert (teamAmt > 0 || burnAmt > 0) throw Errors.NothingToRetry;

    s.pendingTeamReleaseRaw = 0;
    s.pendingBurnRaw = 0;
    s.save();

    val cfg = s.config.load();
    val econ = cfg.econ.load();
    val wallet = ownWallet(cfg);
    reserveRcBalance(inboundTon);
    if (teamAmt > 0) {
        val teamQid: uint64 = TEAM_QID_PREFIX | ((queryId as uint32) as uint64);
        sendJettonFromBalance(wallet, buildJettonTransfer(teamQid, teamAmt as coins, econ.teamWallet, contract.getAddress()));
    }
    if (burnAmt > 0) {
        sendJettonFromBalance(wallet, buildJettonBurn(queryId, burnAmt as coins, contract.getAddress()));
    }
}

/** 无许可重试失败的用户出账或低 Gas 误转待领资产，原路打回原收款人。 */
fun handleRetryUserPayout(msg: RetryUserPayout, inboundTon: coins) {
    assert (inboundTon >= MIN_RETRY_USER_PAYOUT_VALUE) throw Errors.NotEnoughValue;
    assertAvailableForOutbound(inboundTon, MIN_RETRY_USER_PAYOUT_VALUE);
    var s = Storage.load();
    var aux = s.aux.load();
    val found = aux.failedPayouts.get(msg.payoutId);
    assert (found.isFound) throw Errors.RecoveryNotFound;
    val rec = found.loadValue();
    assert (rec.amountRaw > 0) throw Errors.RecoveryNotFound;

    aux.failedPayouts.delete(msg.payoutId);
    var newPayoutId: uint32 = 0;
    (aux, newPayoutId) = nextUserPayoutId(aux);
    aux.inFlightPayouts.set(newPayoutId, rec);
    s.aux = aux.toCell();
    s.save();

    val wallet = ownWallet(s.config.load());
    reserveRcBalance(inboundTon);
    emitEvent(EvUserPayoutRecovered {
        payoutId: msg.payoutId,
        recipient: rec.recipient,
        amountRaw: rec.amountRaw,
    });
    sendUserPayout(wallet, newPayoutId, rec);
}

// ===========================================================================
// 7. 凭证领取本金和已解锁奖金 (TicketClaimReq)
// ===========================================================================
fun handleTicketClaim(sender: address, msg: TicketClaimReq, inboundTon: coins) {
    assert (inboundTon >= MIN_RC_CLAIM_VALUE) throw Errors.NotEnoughValue;
    var s = Storage.load();
    val cfg = s.config.load();
    assert (sender == calcTicketAddress(contract.getAddress(), msg.owner, msg.roundId, cfg.codes.load().ticketCode)) throw Errors.NotTicket;

    val found = s.rounds.get(msg.roundId);
    assert (found.isFound) throw Errors.BadRoundId;
    val rd = found.loadValue();
    assert (
        rd.status == STATUS_SUCCEEDED ||
        rd.status == STATUS_FAILED ||
        rd.status == STATUS_ABORTED
    ) throw Errors.NothingToClaim;

    val totalAmt = msg.earlyAmountRaw + msg.lateAmountRaw;
    assert (totalAmt > 0) throw Errors.NothingToClaim;

    var payPrincipal: uint128 = 0;
    if (!msg.principalDone) {
        if (rd.status == STATUS_FAILED) {
            // 未通关：头矿退 95%、普通退 90%（分段精确核算）
            val earlyRef = mulDiv(msg.earlyAmountRaw, BPS - FAIL_EARLY_BURN_BPS, BPS);
            val lateRef = mulDiv(msg.lateAmountRaw, BPS - FAIL_LATE_BURN_BPS, BPS);
            payPrincipal = earlyRef + lateRef;
        } else {
            // 通关或异常中止：100% 无损退回本金
            payPrincipal = totalAmt;
        }
    }

    // 只支付本次新增的可领额，累计额按原分段规则分别取整。
    var payReward: uint128 = 0;
    if (rd.status == STATUS_SUCCEEDED && rd.totalStakeRaw > 0) {
        val reward = successReward(rd, totalAmt, cfg.timing.load(), now64());
        val vested = reward.immediateRaw + reward.unlockedLockedRaw;
        payReward = max(0, vested - msg.rewardClaimedRaw) as uint128;
    }

    val totalPay = payPrincipal + payReward;
    assert (totalPay > 0) throw Errors.NothingToClaim;
    assertAvailableForOutbound(inboundTon, MIN_RC_CLAIM_VALUE);

    val wallet = ownWallet(cfg);
    val rec: UserPayoutRecord = { recipient: msg.owner, amountRaw: totalPay };
    var (aux, payoutId) = nextUserPayoutId(s.aux.load());
    aux.inFlightPayouts.set(payoutId, rec);
    aux.pendingTicketConfirms.set(sender, {
        kind: 1,
        queryId: msg.queryId,
        firstRaw: msg.rewardClaimedRaw + payReward,
        secondRaw: 0,
    });
    s.aux = aux.toCell();
    s.save();

    reserveRcBalance(inboundTon);
    emitEvent(EvClaimed {
        owner: msg.owner,
        roundId: msg.roundId,
        principalRaw: payPrincipal,
        rewardRaw: payReward,
    });

    createMessage({
        bounce: BounceMode.RichBounce,
        value: VALUE_TICKET_MSG,
        dest: sender,
        body: TicketClaimConfirm {
            queryId: msg.queryId,
            rewardClaimedRaw: msg.rewardClaimedRaw + payReward,
        },
    }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);

    sendUserPayout(wallet, payoutId, rec);
}

// ===========================================================================
// 8. 角色时间锁与两步交接治理
// ===========================================================================
fun proposeRoles(sender: address, msg: ProposeRoleUpdate, inboundTon: coins) {
    var s = Storage.load();
    val cfg = s.config.load();
    val timing = cfg.timing.load();
    val rc = contract.getAddress();
    val wallet = ownWallet(cfg);
    var aux = s.aux.load();

    assert (sender == cfg.roundOpener) throw Errors.Unauthorized;
    assert (aux.pendingRoleUpdate == null) throw Errors.UpdateAlreadyPending;
    assert (timing.roleTimelockSeconds >= MIN_ROLE_TIMELOCK_SECONDS) throw Errors.RoleTimelockTooShort;
    assert (
        isValidRoleAddress(msg.keeper, rc, wallet, cfg.jettonMaster) &&
        isValidRoleAddress(msg.roundOpener, rc, wallet, cfg.jettonMaster) &&
        isValidRoleAddress(msg.teamWallet, rc, wallet, cfg.jettonMaster)
    ) throw Errors.InvalidRoleAddress;

    val accepted = msg.roundOpener == cfg.roundOpener;
    val proposal = PendingRoleUpdate {
        keeper: msg.keeper,
        roundOpener: msg.roundOpener,
        teamWallet: msg.teamWallet,
        executeAfter: now64() + (timing.roleTimelockSeconds as uint64),
        newOpenerAccepted: accepted,
    }.toCell();
    aux.pendingRoleUpdate = proposal;
    s.aux = aux.toCell();
    s.save();
    emitEvent(EvRoleUpdateProposed { proposal });
    returnExcessTo(sender, inboundTon, msg.queryId);
}

fun acceptRoles(sender: address, msg: AcceptRoleUpdate, inboundTon: coins) {
    var s = Storage.load();
    var aux = s.aux.load();
    assert (aux.pendingRoleUpdate != null) throw Errors.NoPendingUpdate;
    var roles = aux.pendingRoleUpdate!.load();
    assert (sender == roles.roundOpener) throw Errors.Unauthorized;

    roles.newOpenerAccepted = true;
    val updated = roles.toCell();
    aux.pendingRoleUpdate = updated;
    s.aux = aux.toCell();
    s.save();
    emitEvent(EvRoleUpdateAccepted { proposal: updated });
    returnExcessTo(sender, inboundTon, msg.queryId);
}

fun finishRoles(sender: address, execute: bool, queryId: uint64, inboundTon: coins) {
    var s = Storage.load();
    var cfg = s.config.load();
    var aux = s.aux.load();
    assert (sender == cfg.roundOpener) throw Errors.Unauthorized;
    assert (aux.pendingRoleUpdate != null) throw Errors.NoPendingUpdate;
    val proposal = aux.pendingRoleUpdate!;
    if (execute) {
        val roles = proposal.load();
        assert (roles.newOpenerAccepted) throw Errors.RoleUpdateNotAccepted;
        assert (now64() >= roles.executeAfter) throw Errors.TooEarly;
        assert (s.currentRoundId == 0 || s.rounds.get(s.currentRoundId).loadValue().status != STATUS_ACTIVE) throw Errors.BadRoundStatus;
        assert (s.pendingTeamReleaseRaw == 0) throw Errors.PendingTeamPayoutExists;

        var econ = cfg.econ.load();
        econ.teamWallet = roles.teamWallet;
        cfg.econ = econ.toCell();
        cfg.keeper = roles.keeper;
        cfg.roundOpener = roles.roundOpener;
        s.config = cfg.toCell();
        emitEvent(EvRoleUpdateExecuted { proposal });
    } else {
        emitEvent(EvRoleUpdateCancelled { proposal });
    }
    aux.pendingRoleUpdate = null;
    s.aux = aux.toCell();
    s.save();
    returnExcessTo(sender, inboundTon, queryId);
}

// ===========================================================================
// 只读查询接口 (Get Methods)
// ===========================================================================
get fun get_protocol_state(): ProtocolStateView {
    val s = Storage.load();
    return {
        currentRoundId: s.currentRoundId,
        successCount: s.successCount,
        poolRemainingRaw: s.poolRemainingRaw,
        carryRaw: s.carryRaw,
        teamPoolRemainingRaw: s.teamPoolRemainingRaw,
        teamCarryRaw: s.teamCarryRaw,
        lastSuccessAt: s.lastSuccessAt,
        endAt: s.endAt,
        pendingTeamReleaseRaw: s.pendingTeamReleaseRaw,
        pendingBurnRaw: s.pendingBurnRaw,
    };
}

get fun get_round(roundId: uint32): RoundView {
    val s = Storage.load();
    val timing = s.config.load().timing.load();
    val found = s.rounds.get(roundId);
    if (!found.isFound) {
        return {
            status: STATUS_UNOPENED,
            targetPriceUsdE8: 0, twap24hUsdE8: 0, stakeOpenAt: 0, stakeCloseAt: 0, settledAt: 0,
            totalStakeRaw: 0, earlyStakeRaw: 0, rewardBudgetRaw: 0, qualifiedCandles: 0,
            candleHash: 0 as uint256, immediateBps: 0,
            vestingSeconds: timing.vestingSeconds, earlyWindowSeconds: timing.earlyWindowSeconds,
            lockedTotalRaw: 0, stakeCount: 0, pendingDeposits: 0,
        };
    }
    val rd = found.loadValue();
    val m = rd.meta.load();
    return {
        status: rd.status,
        targetPriceUsdE8: rd.targetPriceUsdE8,
        twap24hUsdE8: rd.twap24hUsdE8,
        stakeOpenAt: rd.stakeOpenAt,
        stakeCloseAt: rd.stakeCloseAt,
        settledAt: rd.settledAt,
        totalStakeRaw: rd.totalStakeRaw,
        earlyStakeRaw: rd.earlyStakeRaw,
        rewardBudgetRaw: rd.rewardBudgetRaw,
        qualifiedCandles: rd.qualifiedCandles,
        candleHash: m.candleHash,
        immediateBps: m.immediateBps,
        vestingSeconds: timing.vestingSeconds,
        earlyWindowSeconds: timing.earlyWindowSeconds,
        // 按整轮预算派生，逐票取整后可能有尾差。
        lockedTotalRaw: rd.status == STATUS_SUCCEEDED
            ? rd.rewardBudgetRaw - mulDiv(rd.rewardBudgetRaw, m.immediateBps as uint128, BPS)
            : 0,
        stakeCount: m.stakeCount,
        pendingDeposits: m.pendingDeposits,
    };
}

get fun get_reward_preview(roundId: uint32, stakeAmountRaw: uint128): RewardPreview {
    val s = Storage.load();
    val found = s.rounds.get(roundId);
    if (found.isFound && stakeAmountRaw > 0) {
        val rd = found.loadValue();
        if (rd.status == STATUS_SUCCEEDED && rd.totalStakeRaw > 0) {
            return successReward(rd, stakeAmountRaw, s.config.load().timing.load(), now64());
        }
    }
    return { totalRewardRaw: 0, immediateRaw: 0, lockedRaw: 0, unlockedLockedRaw: 0 };
}

get fun get_jetton_wallet_address(): address {
    return ownWallet(Storage.load().config.load());
}

get fun get_ticket_address(owner: address, roundId: uint32): address {
    return calcTicketAddress(contract.getAddress(), owner, roundId, Storage.load().config.load().codes.load().ticketCode);
}

get fun get_pending_role_update(): Cell<PendingRoleUpdate>? {
    return Storage.load().aux.load().pendingRoleUpdate;
}

get fun get_pool_schedule(): PoolScheduleView {
    val s = Storage.load();
    val left = SCHEDULED_ROUNDS - s.scheduledSettled;
    return {
        scheduledRounds: SCHEDULED_ROUNDS,
        scheduledSettled: s.scheduledSettled,
        remainingSlots: left,
        roundActive: roundIsActive(s),
        carryOnly: left == 0 && s.endAt == 0,
    };
}

// 开轮期间报告已锁定的两部分。轮次间报告现在开轮的两部分。
get fun get_reward_pool_budget(): (uint128, uint128, uint128, uint128) {
    val s = Storage.load();
    val aux = s.aux.load();
    if (s.currentRoundId > 0) {
        val rd = s.rounds.get(s.currentRoundId).loadValue();
        if (rd.status == STATUS_ACTIVE) {
            val reserved = rd.meta.load().baseRewardRaw;
            return (aux.rewardFundedRaw, aux.teamFundedRaw, reserved, rd.rewardBudgetRaw - reserved);
        }
    }
    val (base, carry) = rewardBudgetParts(s);
    return (aux.rewardFundedRaw, aux.teamFundedRaw, base, carry);
}

get fun get_governance_config(): GovernanceConfigView {
    val s = Storage.load();
    val cfg = s.config.load();
    val econ = cfg.econ.load();
    val timing = cfg.timing.load();
    val aux = s.aux.load();
    return {
        keeper: cfg.keeper,
        roundOpener: cfg.roundOpener,
        teamWallet: econ.teamWallet,
        treasury: aux.treasury,
        roleTimelockSeconds: timing.roleTimelockSeconds,
        abortTimeoutSeconds: timing.abortTimeoutSeconds,
    };
}

get fun get_failed_payout(payoutId: uint32): UserPayoutRecord? {
    val found = Storage.load().aux.load().failedPayouts.get(payoutId);
    if (!found.isFound) { return null; }
    return found.loadValue();
}

// A9 v17.5: lets the app/operator discover a ticket confirmation whose ack
// has not arrived and retry it with RetryTicketConfirm.
get fun get_pending_ticket_confirm(ticket: address): TicketConfirmPending? {
    val found = Storage.load().aux.load().pendingTicketConfirms.get(ticket);
    if (!found.isFound) { return null; }
    return found.loadValue();
}

// A9 v17.5: lets the app/operator inspect one unacknowledged deposit by its
// unique depositId and retry its acknowledgement with RetryDepositAck.
get fun get_pending_deposit(depositId: uint64): PendingDepositRecord? {
    val found = Storage.load().pendingDepositRecords.get(depositId);
    if (!found.isFound) { return null; }
    return found.loadValue();
}
