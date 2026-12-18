// A9 协议 v17.5 — 每人每轮一张票据，分段记账，支持锁仓期提前解押和结算后领取
import "types"
import "@stdlib/gas-payments"

contract StakeTicket {
    author: "A9 Protocol"
    version: "17.5.0"
    description: "Per-owner, per-round stake receipt for A9 v17.5 Price-Unlock, with top-up support and confirm ack."
    storage: TicketStorage
    incomingMessages: TicketMessage
}

type TicketMessage = TicketAddStake | TicketClaimConfirm | TicketExitConfirm | TicketClaim | TicketEarlyExit
    | TicketDepositAckReq | TicketDepositSettled

struct (0xd53276db) TicketExcesses { queryId: uint64 }

/** 留存最小存储租金后，将剩余全部 GRAM 原路退还给凭证持有人。 */
@inline_ref
fun returnExcess(owner: address, queryId: uint64) {
    reserveToncoinsOnBalance(TICKET_MIN_BALANCE, RESERVE_MODE_AT_MOST);
    createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest: owner,
        body: TicketExcesses { queryId },
    }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}

/** 当主控拒绝领奖或提前解押请求发生 bounce 时，校验来源并自动解除 pending 锁。 */
fun onBouncedMessage(in: InMessageBounced) {
    in.bouncedBody.skipBouncedPrefix();
    if (in.bouncedBody.remainingBitsCount() < 32) {
        return;
    }
    val op = in.bouncedBody.loadUint(32) as uint32;
    if (op == OP_TICKET_CLAIM_REQ || op == OP_TICKET_EARLY_EXIT_REQ) {
        var st = lazy TicketStorage.load();
        if (in.senderAddress != st.rc) {
            return;
        }
        val qid: uint64 = in.bouncedBody.remainingBitsCount() >= 64
            ? (in.bouncedBody.loadUint(64) as uint64)
            : (0 as uint64);
        // A rejected request frees its sequence number, so failed/empty requests
        // leave ticket accounting byte-for-byte unchanged. Only the matching
        // current request sequence may clear pending.
        if (!st.pending || qid != st.confirmSeq) {
            return;
        }
        st.confirmSeq -= 1;
        st.pending = false;
        st.save();
        returnExcess(st.owner, qid);
    }
}

/** 两类用户请求共用票据检查和在途标记。 */
@inline_ref
fun beginRequest(sender: address, inbound: coins, controllerMin: coins): TicketStorage {
    var st = TicketStorage.load();
    assert (sender == st.owner) throw Errors.NotOwner;
    assert (!st.pending) throw Errors.TicketPending;
    assert (st.earlyAmountRaw + st.lateAmountRaw > 0) throw Errors.NothingToClaim;
    // 长期闲置后，先留足待扣存储费，确保主控确认到达时可以记账。
    val due = contract.getStorageDuePayment();
    assert (inbound >= due + controllerMin + ton("0.01")) throw Errors.NotEnoughValue;
    val kept = max(0, contract.getOriginalBalance() - inbound) + due;
    reserveToncoinsOnBalance(kept as coins, RESERVE_MODE_EXACT_AMOUNT);
    st.pending = true;
    // Every user request gets a fresh ticket-local sequence number. It is
    // echoed through TicketClaimReq/TicketEarlyExitReq and confirm/ack, so
    // stale or replayed confirmations can never target another request.
    st.confirmSeq += 1;
    st.save();
    return st;
}

fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) {
        // A9 v17.5: the owner/operator may top up the ticket's storage rent
        // with a plain TON transfer. No ticket state changes.
        return;
    }
    val msg = lazy TicketMessage.fromSlice(in.body);
    match (msg) {
        TicketAddStake => {
            var st = lazy TicketStorage.load();
            assert (in.senderAddress == st.rc) throw Errors.NotTicket;
            assert (msg.roundId == st.roundId) throw Errors.BadRoundId;
            assert (msg.owner == st.owner) throw Errors.NotOwner;
            // Per-deposit uniqueness: a depositId already booked is acknowledged
            // again (idempotent replay) but never credited twice.
            if (!st.appliedDeposits.get(msg.depositId).isFound) {
                val amt: uint128 = msg.amountRaw as uint128;
                if (msg.isEarly) {
                    st.earlyAmountRaw += amt;
                } else {
                    st.lateAmountRaw += amt;
                }
                // 若此前在锁仓期内提前解押清零，允许本轮锁仓期内重新入池并复位 exited，避免吞币
                st.exited = false;
                st.appliedDeposits.set(msg.depositId, 1 as uint8);
                st.save();
            }
            // Successful ticket credit unlocks round settlement/abort via the controller.
            createMessage({
                bounce: BounceMode.NoBounce,
                value: ton("0.01"),
                dest: st.rc,
                body: TicketAddStakeAck {
                    queryId: msg.queryId,
                    depositId: msg.depositId,
                    roundId: st.roundId,
                    owner: st.owner,
                },
            }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
            returnExcess(st.owner, msg.queryId);
        }

        // v17.5: recovery probe from the controller. Only re-emits the ack for a
        // deposit already booked and not yet settled; never credits or pays out.
        TicketDepositAckReq => {
            var st = lazy TicketStorage.load();
            assert (in.senderAddress == st.rc) throw Errors.NotTicket;
            if (msg.roundId == st.roundId && msg.owner == st.owner && st.appliedDeposits.get(msg.depositId).isFound) {
                createMessage({
                    bounce: BounceMode.NoBounce,
                    value: ton("0.01"),
                    dest: st.rc,
                    body: TicketAddStakeAck {
                        queryId: msg.queryId,
                        depositId: msg.depositId,
                        roundId: st.roundId,
                        owner: st.owner,
                    },
                }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS);
                returnExcess(st.owner, msg.queryId);
            }
        }

        // v17.5: controller already recorded the acknowledgement; drop the
        // ticket-side replay record so storage returns to the base footprint.
        TicketDepositSettled => {
            var st = lazy TicketStorage.load();
            assert (in.senderAddress == st.rc) throw Errors.NotTicket;
            if (st.appliedDeposits.get(msg.depositId).isFound) {
                st.appliedDeposits.delete(msg.depositId);
                st.save();
                // Return the cleanup value minus gas to the owner so the
                // ticket keeps exactly its base rent footprint.
                returnExcess(st.owner, 0);
            }
        }

        TicketClaim => {
            // 用户领取消息只含操作码和 queryId。
            assert (in.body.remainingBitsCount() == 32 + 64 && in.body.remainingRefsCount() == 0) throw Errors.BadInput;
            assert (in.valueCoins >= MIN_CLAIM_VALUE) throw Errors.NotEnoughValue;
            val st = beginRequest(in.senderAddress, in.valueCoins, MIN_RC_CLAIM_VALUE);

            createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                value: 0,
                dest: st.rc,
                body: TicketClaimReq {
                    queryId: st.confirmSeq,
                    owner: st.owner,
                    roundId: st.roundId,
                    earlyAmountRaw: st.earlyAmountRaw,
                    lateAmountRaw: st.lateAmountRaw,
                    principalDone: st.principalDone,
                    rewardClaimedRaw: st.rewardClaimedRaw,
                },
            }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }

        TicketEarlyExit => {
            assert (in.body.remainingBitsCount() == 32 + 64 && in.body.remainingRefsCount() == 0) throw Errors.BadInput;
            assert (in.valueCoins >= MIN_EARLY_EXIT_VALUE) throw Errors.NotEnoughValue;
            val st = beginRequest(in.senderAddress, in.valueCoins, MIN_RC_EARLY_EXIT_VALUE);

            createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                value: 0,
                dest: st.rc,
                body: TicketEarlyExitReq {
                    queryId: st.confirmSeq,
                    owner: st.owner,
                    roundId: st.roundId,
                    earlyAmountRaw: st.earlyAmountRaw,
                    lateAmountRaw: st.lateAmountRaw,
                },
            }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }

        TicketClaimConfirm => {
            var st = lazy TicketStorage.load();
            assert (in.senderAddress == st.rc) throw Errors.NotTicket;
            // Only the current request sequence may mutate ticket state. A
            // duplicate of the just-confirmed sequence (ack lost, retried) is
            // acknowledged idempotently without rewriting accounting; any older
            // or unknown sequence is ignored entirely.
            if (msg.queryId == st.confirmSeq) {
                if (st.pending) {
                    st.principalDone = true;
                    st.rewardClaimedRaw = msg.rewardClaimedRaw;
                    st.pending = false;
                    st.save();
                }
                createMessage({
                    bounce: BounceMode.NoBounce,
                    value: ton("0.01"),
                    dest: st.rc,
                    body: TicketConfirmAck { queryId: msg.queryId },
                }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS);
                returnExcess(st.owner, msg.queryId);
            }
        }

        TicketExitConfirm => {
            var st = lazy TicketStorage.load();
            assert (in.senderAddress == st.rc) throw Errors.NotTicket;
            if (msg.queryId == st.confirmSeq) {
                if (st.pending) {
                    // 只扣请求发出时的两段锁仓，保留在途期间新到的金额。
                    st.earlyAmountRaw = max(0, st.earlyAmountRaw - msg.exitedEarlyRaw) as uint128;
                    st.lateAmountRaw = max(0, st.lateAmountRaw - msg.exitedLateRaw) as uint128;
                    st.principalDone = false;
                    st.rewardClaimedRaw = 0;
                    st.exited = (st.earlyAmountRaw + st.lateAmountRaw) == 0;
                    st.pending = false;
                    st.save();
                }
                createMessage({
                    bounce: BounceMode.NoBounce,
                    value: ton("0.01"),
                    dest: st.rc,
                    body: TicketConfirmAck { queryId: msg.queryId },
                }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS);
                returnExcess(st.owner, msg.queryId);
            }
        }

        else => throw Errors.UnknownMessage,
    }
}

get fun get_ticket_data(): TicketView {
    val st = lazy TicketStorage.load();
    return {
        rc: st.rc,
        owner: st.owner,
        roundId: st.roundId,
        amountRaw: st.earlyAmountRaw + st.lateAmountRaw,
        earlyAmountRaw: st.earlyAmountRaw,
        lateAmountRaw: st.lateAmountRaw,
        principalDone: st.principalDone,
        rewardClaimedRaw: st.rewardClaimedRaw,
        exited: st.exited,
        pending: st.pending,
    };
}
