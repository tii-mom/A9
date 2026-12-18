// A9 协议 v17.4 — 涨价解锁（Price-Unlock）测试环境与辅助函数 (Acton 1.1.0)
import "@stdlib/strings"
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"

import "@contracts/jetton/storage"
import "@contracts/types"

struct (0x00000015) MintOnceMsg {
    queryId: uint64
    recipient: address
    tonAmount: coins
    jettonAmount: coins
    totalTonAmount: coins
    forwardPayload: RemainingBitsAndRefs
}

struct (0x0f8a7ea5) AskToTransferMsg {
    queryId: uint64
    jettonAmount: coins
    transferRecipient: address
    sendExcessesTo: address?
    customPayload: cell?
    forwardTonAmount: coins
    forwardPayload: RemainingBitsAndRefs
}

struct (0x595f07bc) AskToBurnMsg {
    queryId: uint64
    jettonAmount: coins
    sendExcessesTo: address?
    customPayload: cell?
}

const SUPPLY: coins = 10000000000000000000;      // 10B A9
const A9: coins = 1000000000;                    // 1 A9
const REWARD_POOL: uint128 = 7000000000000000000; // 7B A9
const TEAM_POOL: uint128 = 1200000000000000000;   // 1.2B A9
const RC_FUNDING: coins = 8200000000000000000;    // 8.2B A9
// 独立样本按 2,435 个有效轮次分摊，首轮取整后两池分别余 890、570 个最小单位。
const ROUND_REWARD: uint128 = 2_874_743_326_488_706;
const TEAM_ROUND: uint128 = 492_813_141_683_778;
const FIRST_MISS_POOL_BURN: coins = 1_930_184_804_928_131; // 用户预算向上取半 + 团队基础额，不含本金损失
const MIN_STAKE: uint128 = 100000000000;          // 100 A9
const P0: uint128 = 116000;                       // $0.00116
const STAKE_WINDOW: uint32 = 86400;               // 24H 锁仓
const EARLY_WINDOW: uint32 = 21600;               // 6H 头矿（5% 止损）
const OBS_WINDOW: uint32 = 43200;                 // 12H 冲价
const CANDLES: uint8 = 12;
const MIN_QUALIFIED: uint8 = 8;
const ABORT_TIMEOUT: uint32 = 604800;             // 7d
const VESTING_SECONDS: uint32 = 1209600;          // 14d (80% 逐秒解锁)
const T0: uint32 = 1000000;

struct Env {
    master: address
    rc: address
    rcWallet: address
    keeper: address
    roundOpener: address
    treasury: address
    treasuryWallet: address
    teamWallet: address
}

fun emptyPayload(): slice {
    return beginCell().storeUint(0, 1).toSlice();
}

fun topUpPayload(reward: uint128, team: uint128): slice {
    return beginCell().storeUint(1, 1).storeRef(buildTopUpPoolPayload(reward, team)).toSlice();
}

fun walletOf(master: address, owner: address): address {
    return net.runGetMethod<address>(master, "get_wallet_address", [owner]);
}

fun balanceOf(env: Env, owner: address): coins {
    val w = walletOf(env.master, owner);
    if (testing.getAccountState(w) == null) { return 0; }
    return net.runGetMethod<JettonWalletDataReply>(w, "get_wallet_data").jettonBalance;
}

fun totalSupply(env: Env): coins {
    return net.runGetMethod<coins>(env.master, "get_total_supply");
}

fun transfer(from: address, wallet: address, to: address, amount: coins, forwardTon: coins, payload: slice, value: coins): SendResultList {
    return net.send(from, createMessage({
        bounce: true,
        value,
        dest: wallet,
        body: AskToTransferMsg {
            queryId: 7,
            jettonAmount: amount,
            transferRecipient: to,
            sendExcessesTo: from,
            customPayload: null,
            forwardTonAmount: forwardTon,
            forwardPayload: payload,
        },
    }));
}

fun deployMaster(admin: address): address {
    val deployer = testing.treasury("v17-jetton-deployer");
    var metadata: OnchainMetadataReply = { contentDict: [] };
    metadata.contentDict.set("uri".sha256(), "https://app.a9.lat/a9.json".prefixWith00());
    val storage = MasterStorage { totalSupply: 0, adminAddress: admin, nextAdminAddress: null, metadata: metadata.toCell() };
    val init = ContractState { code: build("JettonMaster"), data: storage.toCell() };
    val addr = AutoDeployAddress { stateInit: init }.calculateAddress();
    expect(net.send(deployer.address, createMessage({ bounce: false, value: ton("5"), dest: { stateInit: init }, body: TopUpTons {} })))
        .toHaveSuccessfulDeploy({ to: addr });
    return addr;
}

// 尾期样本仅预设已结算的计划轮数，测试轮号仍从 1 开始，注资走普通转账。
fun setup(reward: uint128 = REWARD_POOL, teamBudget: uint128 = TEAM_POOL, scheduledSettled: uint16 = 0): Env {
    testing.setNow(T0);
    val treasury = testing.treasury("v17-treasury");
    val keeper = testing.treasury("v17-keeper");
    val opener = testing.treasury("v17-opener");
    val team = testing.treasury("v17-team");

    val master = deployMaster(treasury.address);
    expect(net.send(treasury.address, createMessage({
        bounce: true,
        value: ton("1"),
        dest: master,
        body: MintOnceMsg {
            queryId: 1,
            recipient: treasury.address,
            tonAmount: ton("0.3"),
            jettonAmount: SUPPLY,
            totalTonAmount: ton("0.5"),
            forwardPayload: emptyPayload(),
        },
    }))).toHaveSuccessfulTx<MintOnceMsg>({ to: master });

    expect(net.send(treasury.address, createMessage({
        bounce: true,
        value: ton("0.05"),
        dest: master,
        body: DropMinterAdmin { queryId: 2 },
    }))).toHaveSuccessfulTx<DropMinterAdmin>({ to: master });

    val cfg = ProtocolConfig {
        keeper: keeper.address,
        roundOpener: opener.address,
        jettonMaster: master,
        econ: ProtocolEcon {
            teamWallet: team.address,
            p0UsdE8: P0,
            minStakeRaw: MIN_STAKE,
        }.toCell(),
        timing: ProtocolTiming {
            stakeDurationSeconds: STAKE_WINDOW,
            earlyWindowSeconds: EARLY_WINDOW,
            observationSeconds: OBS_WINDOW,
            candleCount: CANDLES,
            minQualifiedCandles: MIN_QUALIFIED,
            abortTimeoutSeconds: ABORT_TIMEOUT,
            vestingSeconds: VESTING_SECONDS,
        }.toCell(),
        codes: ProtocolCodes {
            jettonWalletCode: build("JettonWallet"),
            ticketCode: build("StakeTicket"),
        }.toCell(),
    };
    val st = Storage {
        config: cfg.toCell(),
        rounds: [],
        currentRoundId: 0,
        successCount: 0,
        scheduledSettled,
        poolRemainingRaw: 0,
        carryRaw: 0,
        teamPoolRemainingRaw: 0,
        teamCarryRaw: 0,
        lastSuccessAt: 0,
        endAt: 0,
        pendingTeamReleaseRaw: 0,
        pendingBurnRaw: 0,
        aux: initialProtocolAux(treasury.address).toCell(),
        pendingDepositRecords: [],
    };

    val deployer = testing.treasury("v17-rc-deployer");
    val init = ContractState { code: build("RoundController"), data: st.toCell() };
    val rc = AutoDeployAddress { stateInit: init }.calculateAddress();
    expect(net.send(deployer.address, createMessage({ bounce: false, value: ton("10"), dest: { stateInit: init }, body: TopUpTons {} })))
        .toHaveSuccessfulDeploy({ to: rc });

    val env = Env {
        master,
        rc,
        rcWallet: walletOf(master, rc),
        keeper: keeper.address,
        roundOpener: opener.address,
        treasury: treasury.address,
        treasuryWallet: walletOf(master, treasury.address),
        teamWallet: team.address,
    };
    expect(net.runGetMethod<address>(rc, "get_jetton_wallet_address")).toEqual(env.rcWallet);

    if (reward + teamBudget > 0) {
        transfer(treasury.address, env.treasuryWallet, rc, (reward + teamBudget) as coins, ton("0.15"),
            topUpPayload(reward, teamBudget), ton("0.4"));
    }
    expect(balanceOf(env, rc)).toEqual((reward + teamBudget) as coins);
    expect(pstate(env).poolRemainingRaw).toEqual(reward);
    expect(pstate(env).teamPoolRemainingRaw).toEqual(teamBudget);
    return env;
}

fun user(env: Env, name: string, amount: coins): address {
    val u = testing.treasury(name).address;
    transfer(env.treasury, env.treasuryWallet, u, amount, 0, emptyPayload(), ton("0.2"));
    return u;
}

fun stakePayloadFor(roundId: uint32, beneficiary: address?): slice {
    var b = beginCell()
        .storeUint(OP_STAKE_DEPOSIT, 32)
        .storeUint(roundId, 32);
    if (beneficiary == null) {
        b = b.storeUint(0, 2);
    } else {
        b = b.storeAddress(beneficiary!);
    }
    return beginCell().storeUint(1, 1).storeRef(b.endCell()).toSlice();
}

fun stakePayload(roundId: uint32): slice {
    return stakePayloadFor(roundId, null);
}

fun stakeMessage(env: Env, owner: address, roundId: uint32, amount: coins): OutMessage {
    return createMessage({
        bounce: true,
        value: ton("0.3"),
        dest: walletOf(env.master, owner),
        body: AskToTransferMsg {
            queryId: 7,
            jettonAmount: amount,
            transferRecipient: env.rc,
            sendExcessesTo: owner,
            customPayload: null,
            forwardTonAmount: ton("0.15"),
            forwardPayload: stakePayload(roundId),
        },
    });
}

fun stake(env: Env, owner: address, roundId: uint32, amount: coins): SendResultList {
    return net.send(owner, stakeMessage(env, owner, roundId, amount));
}

fun ticketConfirmSeq(ticket: address): uint64 {
    val info = testing.getAccountState(ticket)!;
    val st = info.storage.state;
    assert (st is TlbAccountStateActive) throw Errors.BadInput;
    return TicketStorage.fromCell(st.stateInit.data!).confirmSeq;
}

fun stakeFor(env: Env, payer: address, beneficiary: address, roundId: uint32, amount: coins): SendResultList {
    return transfer(payer, walletOf(env.master, payer), env.rc, amount, ton("0.15"), stakePayloadFor(roundId, beneficiary), ton("0.3"));
}

fun openRound(env: Env, twap24h: uint128, targetPrice: uint128): SendResultList {
    return net.send(env.roundOpener, createMessage({
        bounce: true,
        value: ton("0.1"),
        dest: env.rc,
        body: OpenRound { queryId: 1, twap24hUsdE8: twap24h, targetPriceUsdE8: targetPrice },
    }));
}

fun settleRound(env: Env, roundId: uint32, qualified: uint8): SendResultList {
    val rd = round(env, roundId);
    testing.setNow((rd.stakeCloseAt + (OBS_WINDOW as uint64)) as uint32);
    return net.send(env.keeper, createMessage({
        bounce: true,
        value: ton("0.4"),
        dest: env.rc,
        body: SettleRound { queryId: 2, roundId, qualifiedCandles: qualified, candleHash: 0x1234 as uint256 },
    }));
}

fun claim(env: Env, owner: address, roundId: uint32): SendResultList {
    return net.send(owner, createMessage({
        bounce: true,
        value: ton("0.22"),
        dest: ticketOf(env, owner, roundId),
        body: TicketClaim { queryId: 3 },
    }));
}

fun earlyExit(env: Env, owner: address, roundId: uint32): SendResultList {
    return net.send(owner, createMessage({
        bounce: true,
        value: ton("0.34"),
        dest: ticketOf(env, owner, roundId),
        body: TicketEarlyExit { queryId: 5 },
    }));
}

fun ticketOf(env: Env, owner: address, roundId: uint32): address {
    return net.runGetMethod<address>(env.rc, "get_ticket_address", [owner, roundId]);
}

fun contractDataHash(account: address): uint256 {
    val acc = testing.getAccountState(account)!.storage.state;
    assert (acc is TlbAccountStateActive) throw Errors.BadInput;
    return acc.stateInit.data!.hash();
}

fun ticketData(env: Env, owner: address, roundId: uint32): TicketView {
    return net.runGetMethod<TicketView>(ticketOf(env, owner, roundId), "get_ticket_data");
}

fun pstate(env: Env): ProtocolStateView {
    return net.runGetMethod<ProtocolStateView>(env.rc, "get_protocol_state");
}

fun round(env: Env, roundId: uint32): RoundView {
    return net.runGetMethod<RoundView>(env.rc, "get_round", [roundId]);
}

fun preview(env: Env, roundId: uint32, stakeAmt: uint128): RewardPreview {
    return net.runGetMethod<RewardPreview>(env.rc, "get_reward_preview", [roundId, stakeAmt]);
}

fun govConfig(env: Env): GovernanceConfigView {
    return net.runGetMethod<GovernanceConfigView>(env.rc, "get_governance_config");
}

fun failedPayout(env: Env, payoutId: uint32): UserPayoutRecord? {
    return net.runGetMethod<UserPayoutRecord?>(env.rc, "get_failed_payout", [payoutId]);
}

fun rcStorage(env: Env): Storage {
    val acc = testing.getAccountState(env.rc)!.storage.state;
    assert (acc is TlbAccountStateActive) throw Errors.BadInput;
    return Storage.fromCell(acc.stateInit.data!);
}

fun pendingTicketConfirm(env: Env, ticket: address): TicketConfirmPending? {
    return net.runGetMethod<TicketConfirmPending?>(env.rc, "get_pending_ticket_confirm", [ticket]);
}

fun ticketDataAt(ticket: address): TicketView {
    return net.runGetMethod<TicketView>(ticket, "get_ticket_data");
}

fun shardSnapshot(addr: address): TlbShardAccount {
    return testing.getShardAccount(addr)!;
}

fun restoreShard(addr: address, snapshot: TlbShardAccount) {
    testing.setShardAccount(addr, snapshot);
}

fun replaceActiveAccountData(addr: address, newData: cell) {
    val shard = shardSnapshot(addr);
    val info = testing.getAccountState(addr)!;
    val st = info.storage.state;
    assert (st is TlbAccountStateActive) throw Errors.BadInput;
    val nextState = TlbAccountStateActive {
        stateInit: StateInit {
            fixedPrefixLength: null,
            special: null,
            code: st.stateInit.code,
            data: newData,
            library: null,
        },
    };
    val nextInfo = TlbAccountInfo {
        addr,
        storageStat: info.storageStat,
        storage: TlbAccountStorage {
            lastTransLt: info.storage.lastTransLt,
            balance: info.storage.balance,
            state: nextState,
        },
    };
    testing.setShardAccount(addr, TlbShardAccount {
        account: nextInfo.toCell() as cell as Cell<TlbAccount>,
        lastTransHash: shard.lastTransHash,
        lastTransLt: shard.lastTransLt,
    });
}

fun corruptTicketRc(env: Env, owner: address, roundId: uint32, newRc: address) {
    val ticket = ticketOf(env, owner, roundId);
    val info = testing.getAccountState(ticket)!;
    val st = info.storage.state;
    assert (st is TlbAccountStateActive) throw Errors.BadInput;
    var t = TicketStorage.fromCell(st.stateInit.data!);
    t.rc = newRc;
    replaceActiveAccountData(ticket, t.toCell());
}

fun corruptTicketOwner(env: Env, owner: address, roundId: uint32, newOwner: address) {
    val ticket = ticketOf(env, owner, roundId);
    val info = testing.getAccountState(ticket)!;
    val st = info.storage.state;
    assert (st is TlbAccountStateActive) throw Errors.BadInput;
    var t = TicketStorage.fromCell(st.stateInit.data!);
    t.owner = newOwner;
    replaceActiveAccountData(ticket, t.toCell());
}

fun corruptWalletMinter(master: address, owner: address, newMinter: address) {
    val wallet = walletOf(master, owner);
    val info = testing.getAccountState(wallet)!;
    val st = info.storage.state;
    assert (st is TlbAccountStateActive) throw Errors.BadInput;
    var ws = WalletStorage.fromCell(st.stateInit.data!);
    ws.minterAddress = newMinter;
    replaceActiveAccountData(wallet, ws.toCell());
}

fun corruptMasterSupply(master: address, supply: coins) {
    val info = testing.getAccountState(master)!;
    val st = info.storage.state;
    assert (st is TlbAccountStateActive) throw Errors.BadInput;
    var ms = MasterStorage.fromCell(st.stateInit.data!);
    ms.totalSupply = supply;
    replaceActiveAccountData(master, ms.toCell());
}

fun setPendingConfirm(env: Env, ticket: address, value: TicketConfirmPending) {
    var s = rcStorage(env);
    var aux = s.aux.load();
    aux.pendingTicketConfirms.set(ticket, value);
    s.aux = aux.toCell();
    replaceActiveAccountData(env.rc, s.toCell());
}

fun taggedMarkerPayload(): slice {
    return beginCell().storeUint(0, 1).storeUint(A9_RECEIPT_REQUEST_OP, 32).toSlice();
}

fun rawMarkerPayload(): slice {
    return beginCell().storeUint(A9_RECEIPT_REQUEST_OP, 32).toSlice();
}

// v17.5: deposit recovery helpers.
fun depositIdOf(roundId: uint32, seq: uint32): uint64 {
    return ((roundId as uint64) << 32) | (seq as uint64);
}

fun pendingDeposit(env: Env, depositId: uint64): PendingDepositRecord? {
    return net.runGetMethod<PendingDepositRecord?>(env.rc, "get_pending_deposit", [depositId]);
}

fun ticketDataBits(ticket: address): int {
    val info = testing.getAccountState(ticket)!;
    val st = info.storage.state;
    assert (st is TlbAccountStateActive) throw Errors.BadInput;
    return st.stateInit.data!.beginParse().remainingBitsCount();
}

fun ticketDataRefs(ticket: address): int {
    val info = testing.getAccountState(ticket)!;
    val st = info.storage.state;
    assert (st is TlbAccountStateActive) throw Errors.BadInput;
    return st.stateInit.data!.beginParse().remainingRefsCount();
}
