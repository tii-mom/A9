// A9 协议 v17.5 — 涨价解锁（Price-Unlock）核心常量、错误码、主控/凭证存储结构、消息、事件与只读视图
// 核心规则：
// - 全员 1 A9 = 1 份公平分奖（单轮封顶 5x，超额 100% 滚存下轮）；100 A9 起投
// - 24H 锁仓（头矿前 6H 享 5% 轻止损，之后 10% 止损）→ 封盘禁进禁出 → 12H 冲价（>= 8/12 达标）
// - 锁仓期内随时支持提前解押（退 85% 本金，扣 15% 销毁）；冲价期禁止提前解押
// - 通关后可领全部本金和 20% 奖金，剩余奖金从结算起分 14 天逐秒解锁
// - 未通关按两时段分别退 95% 和 90%，销毁一半当轮奖金预算、当轮团队基础额度和一半团队结转
// - 用户出账在途跟踪与无许可重试恢复、低 Gas 误转可领恢复、两池按剩余有效轮数同步分配、
//   空轮与超时预算不膨胀、急停限缩至锁仓期、两步角色交接确认、治理配置与失败出账只读可查

// ===========================================================================
// 消息操作码 (Opcodes)
// ===========================================================================
const OP_OPEN_ROUND: uint32 = 0x52540001;
const OP_SETTLE_ROUND: uint32 = 0x52540002;
const OP_ABORT_ROUND: uint32 = 0x52540003;
const OP_RETRY_SETTLE_PAYOUTS: uint32 = 0x52540005;  // 无许可重放因 bounce 滞留的团队释放/销毁
const OP_CANCEL_EMPTY_ROUND: uint32 = 0x52540006;    // 撤销无人锁仓空轮（仅锁仓为空）
const OP_EMERGENCY_ABORT_ROUND: uint32 = 0x52540007; // 锁仓期紧急中止并全额退本（冲价期禁止）
const OP_PROPOSE_ROLE_UPDATE: uint32 = 0x52540008;   // 发起角色轮换时间锁提案
const OP_EXECUTE_ROLE_UPDATE: uint32 = 0x52540009;   // 执行已生效并经接任确认的角色提案
const OP_CANCEL_ROLE_UPDATE: uint32 = 0x5254000A;    // 取消待决角色提案
const OP_ACCEPT_ROLE_UPDATE: uint32 = 0x5254000B;    // v17.3: 新 roundOpener 链上确认接任
const OP_RETRY_USER_PAYOUT: uint32 = 0x5254000C;     // v17.3: 无许可重试失败的用户领币/解押/低 Gas 误转恢复
const OP_RETRY_DEPOSIT_ACK: uint32 = 0x5254000E;     // v17.5: 无许可重试单笔入金确认（ack 丢失恢复）
const OP_STAKE_DEPOSIT: uint32 = 0x52540010;         // TEP-74 forward_payload 操作码（32 位轮号）
const OP_TOP_UP_POOL: uint32 = 0x52540011;           // 分阶段实收注资操作码

const OP_TICKET_ADD_STAKE: uint32 = 0x52540301;
const OP_TICKET_ADD_STAKE_ACK: uint32 = 0x52540302;
const OP_TICKET_DEPOSIT_ACK_REQ: uint32 = 0x52540308; // v17.5: 主控向票据查询某笔入金是否已入账
const OP_TICKET_DEPOSIT_SETTLED: uint32 = 0x52540309; // v17.5: 主控确认后清除票据侧入金回执记录
// 领取、转发和确认采用新操作码，让旧版消息明确失败。
const OP_TICKET_CLAIM_REQ: uint32 = 0x52540405;
const OP_TICKET_EARLY_EXIT_REQ: uint32 = 0x52540307; // 凭证转发给主控的提前解押请求

const OP_JETTON_TRANSFER: uint32 = 0x0f8a7ea5;
const OP_JETTON_BURN: uint32 = 0x595f07bc;

// 用于在 JettonTransfer bounce / ReturnExcesses 中精确识别团队释放与用户出账的 queryId 高 32 位标签
const TEAM_QID_PREFIX: uint64 = 0x5445414D00000000;
const USER_PAYOUT_QID_PREFIX: uint64 = 0x5553525000000000;
const QID_PREFIX_MASK: uint64 = 0xFFFFFFFF00000000;
const QID_XOR_SAFE: uint64 = 0x0100000000000000;

// ===========================================================================
// 轮次状态与经济学 / Gas 常量
// ===========================================================================
const STATUS_UNOPENED: uint8 = 0;
const STATUS_ACTIVE: uint8 = 1;
const STATUS_SUCCEEDED: uint8 = 2;
const STATUS_FAILED: uint8 = 3;
const STATUS_ABORTED: uint8 = 4;

const REWARD_POOL_LIMIT_RAW: uint128 = 7_000_000_000_000_000_000;
const TEAM_POOL_LIMIT_RAW: uint128 = 1_200_000_000_000_000_000;
const SCHEDULED_ROUNDS: uint16 = 2435;                // 只计非空正常结算，其后仅消化滚存
const MIN_RECOVERABLE_DEPOSIT_RAW: uint128 = 1_000_000_000; // 1 A9 反粉尘门槛
const MIN_ROLE_TIMELOCK_SECONDS: uint32 = 60;          // 链上最小角色时间锁下限
const MAX_ROUNDS: uint32 = 4294967295;
const BPS: uint128 = 10000;
const IMMEDIATE_BPS: uint16 = 2000;                    // 通关 20% 可领；余下 80% 分 14 天逐秒解锁
const MAX_REWARD_MULTIPLIER: uint128 = 5;              // 单轮奖金封顶 5 倍币（超额 100% 滚存下轮）
const FAIL_EARLY_BURN_BPS: uint128 = 500;              // 头矿 6H 未通关：扣 5% 止损销毁（退 95%）
const FAIL_LATE_BURN_BPS: uint128 = 1000;              // 普通未通关：扣 10% 止损销毁（退 90%）
const EARLY_EXIT_BURN_BPS: uint128 = 1500;             // 提前解押：扣 15% 销毁（退 85%）

const VALUE_JETTON_ACTION: coins = ton("0.12");
const VALUE_TICKET_MSG: coins = ton("0.02");
// A9 v17.5: operator retry of a failed ticket confirmation attaches enough
// TON to cover a ticket whose storage due exceeded the original 0.02 value.
const RETRY_TICKET_CONFIRM_VALUE: coins = ton("0.1");
// Caller must also cover the controller compute/forward fees on top of the
// exact 0.1 GRAM confirmation value; 0.1 total fails in the action phase.
const MIN_RETRY_TICKET_CONFIRM_VALUE: coins = ton("0.12");
// A9 v17.5: permissionless retry of a pending deposit acknowledgement.
// Caller must cover the 0.02 GRAM request forwarded to the ticket plus
// controller compute/forward costs; any remaining value stays on the
// controller balance (handleRetryDepositAck has no excess refund path).
const MIN_RETRY_DEPOSIT_ACK_VALUE: coins = ton("0.05");
// Value attached to the controller -> ticket cleanup after a deposit is acknowledged.
// Keeps the ticket's applied-deposit map bounded (deleted entry frees its cell).
const DEPOSIT_SETTLED_VALUE: coins = ton("0.005");
// A9 v17.5: cover the ticket's long-lived storage beyond the 2,435-round
// horizon. Owner top-ups are also accepted with an empty body.
const TICKET_MIN_BALANCE: coins = ton("0.1");
const RC_MIN_BALANCE: coins = ton("0.1");
const MIN_DEPOSIT_VALUE: coins = ton("0.1");
const MIN_REFUND_VALUE: coins = ton("0.06");
const MIN_CLAIM_VALUE: coins = ton("0.22");
const MIN_RC_CLAIM_VALUE: coins = ton("0.16");
const MIN_EARLY_EXIT_VALUE: coins = ton("0.34");       // 提前解押需发起退本和销毁两笔 Jetton 操作
const MIN_RC_EARLY_EXIT_VALUE: coins = ton("0.28");
const MIN_SETTLE_VALUE: coins = ton("0.35");
const MIN_RETRY_USER_PAYOUT_VALUE: coins = ton("0.18");

const PAYOUT_QUEUE_REASON_BOUNCE: uint8 = 1;
const PAYOUT_QUEUE_REASON_LOW_GAS_DEPOSIT: uint8 = 2;
const PAYOUT_QUEUE_REASON_DEPOSIT_REFUND: uint8 = 3;

enum Errors {
    Unauthorized = 101,
    NotJettonWallet = 104,
    UnknownMessage = 106,
    BadRoundId = 200,
    BadRoundStatus = 201,
    ProtocolEnded = 204,
    BudgetNotReady = 205,    // 可继续分批注资，但当前预算不足一个最小单位
    TooEarly = 208,
    BadInput = 211,
    BadTargetPrice = 216,
    LockClosed = 225,        // 已过 24H 锁仓封盘时间，冲价期禁止提前解押或紧急中止
    NothingToClaim = 230,
    NotEnoughValue = 234,
    WrongWorkchain = 235,
    NotTicket = 236,
    NotOwner = 237,
    TicketPending = 238,
    NothingToRetry = 240,
    RoundNotEmpty = 241,
    NoPendingUpdate = 242,
    UpdateAlreadyPending = 243,
    InvalidRoleAddress = 244,
    RoleUpdateNotAccepted = 245,
    PendingTeamPayoutExists = 246,
    RecoveryNotFound = 247,
    RoleTimelockTooShort = 248,
    NoPendingTicketConfirm = 249,
    DepositPending = 250,
}

// ===========================================================================
// 协议配置与主控存储（单 Cell 位宽与引用数严格在 TVM 安全边界内）
// ===========================================================================
struct ProtocolEcon {
    teamWallet: address
    p0UsdE8: uint128
    minStakeRaw: uint128
}

struct ProtocolTiming {
    stakeDurationSeconds: uint32                     // 主网 24H = 86,400s
    earlyWindowSeconds: uint32                       // 主网头矿 6H = 21,600s
    observationSeconds: uint32                       // 主网 12H 冲价 = 43,200s
    candleCount: uint8                               // 主网 12 根 1H K 线
    minQualifiedCandles: uint8                       // 主网 >= 8 根达标
    abortTimeoutSeconds: uint32                      // 主网 7 天 = 604,800s
    vestingSeconds: uint32                           // 主网 14 天 = 1,209,600s
    roleTimelockSeconds: uint32 = 172800
}

struct ProtocolCodes {
    jettonWalletCode: cell
    ticketCode: cell
}

struct ProtocolConfig {
    keeper: address
    roundOpener: address
    jettonMaster: address
    econ: Cell<ProtocolEcon>
    timing: Cell<ProtocolTiming>
    codes: Cell<ProtocolCodes>
}

struct RoundMeta {
    candleHash: uint256
    immediateBps: uint16
    stakeCount: uint32
    baseRewardRaw: uint128
    pendingDeposits: uint32                        // v17.5: 入金票据确认/退回前禁止结算/中止
    nextDepositSeq: uint32                         // v17.5: 本轮入金自增序号（构成唯一 depositId 低 32 位）
}

struct RoundData {
    status: uint8
    targetPriceUsdE8: uint128
    twap24hUsdE8: uint128
    stakeOpenAt: uint64
    stakeCloseAt: uint64
    settledAt: uint64
    totalStakeRaw: uint128
    earlyStakeRaw: uint128                           // 头矿 6H 锁仓总额（失败享 5% 轻止损）
    rewardBudgetRaw: uint128
    qualifiedCandles: uint8
    meta: Cell<RoundMeta>
}

struct PendingRoleUpdate {
    keeper: address
    roundOpener: address
    teamWallet: address
    executeAfter: uint64
    newOpenerAccepted: bool
}

struct UserPayoutRecord {
    recipient: address
    amountRaw: uint128
}

struct TicketConfirmPending {
    kind: uint8                    // 1 = claim confirm, 2 = early-exit confirm
    queryId: uint64                // ticket-generated confirmSeq (unique per user request)
    firstRaw: uint128              // rewardClaimedRaw for claim; exitedEarlyRaw for exit
    secondRaw: uint128             // 0 for claim; exitedLateRaw for exit
}

struct PendingDepositRecord {
    roundId: uint32
    owner: address
    amountRaw: uint128
    isEarly: bool
}

struct ProtocolAux {
    rewardFundedRaw: uint128
    teamFundedRaw: uint128
    treasury: address
    nextPayoutId: uint32
    pendingRoleUpdate: Cell<PendingRoleUpdate>? = null
    inFlightPayouts: map<uint32, UserPayoutRecord>
    failedPayouts: map<uint32, UserPayoutRecord>
    pendingTicketConfirms: map<address, TicketConfirmPending>
}

struct Storage {
    config: Cell<ProtocolConfig>
    rounds: map<uint32, RoundData>
    currentRoundId: uint32
    successCount: uint32
    poolRemainingRaw: uint128
    carryRaw: uint128
    teamPoolRemainingRaw: uint128
    teamCarryRaw: uint128
    lastSuccessAt: uint64
    endAt: uint64
    pendingTeamReleaseRaw: uint128                   // 团队释放 bounce 回滚滞留额（O(1) 无许可可重试）
    pendingBurnRaw: uint128                          // 销毁 bounce 回滚滞留额（O(1) 无许可可重试）
    aux: Cell<ProtocolAux>
    pendingDepositRecords: map<uint64, PendingDepositRecord>   // v17.5: depositId -> 待确认入金（确认/退回后删除）
    scheduledSettled: uint16 = 0                    // 基础预算已用轮数，达到 2435 后保持不变
}

fun Storage.load(): Storage { return Storage.fromCell(contract.getData()); }
fun Storage.save(self) { contract.setData(self.toCell()); }

fun initialRoundMeta(baseRewardRaw: uint128): RoundMeta {
    return {
        candleHash: 0 as uint256,
        immediateBps: 0,
        stakeCount: 0,
        baseRewardRaw,
        pendingDeposits: 0,
        nextDepositSeq: 0,
    };
}

fun initialProtocolAux(treasury: address): ProtocolAux {
    return {
        rewardFundedRaw: 0,
        teamFundedRaw: 0,
        treasury,
        nextPayoutId: 0,
        pendingRoleUpdate: null,
        inFlightPayouts: [],
        failedPayouts: [],
        pendingTicketConfirms: [],
    };
}

// ===========================================================================
// StakeTicket 凭证存储、消息与确定性地址派生（单 Cell 1017 bits + 1 ref <= 限制）
// ===========================================================================
struct TicketStorage {
    rc: address
    owner: address
    roundId: uint32
    earlyAmountRaw: uint128                          // 头矿 6H 锁仓额（未通关退 95%）
    lateAmountRaw: uint128                           // 6H 后锁仓额（未通关退 90%）
    principalDone: bool
    rewardClaimedRaw: uint128                       // 累计确认的奖金，含即时部分。钱包到账单独核实
    exited: bool
    pending: bool
    confirmSeq: uint64                              // v17.5: 票据自增请求序号；内部请求/确认/ack 的唯一绑定
    appliedDeposits: map<uint64, uint8>             // v17.5: 已入账 depositId 集合，供 ack 丢失后重放确认，主控清理
}

fun TicketStorage.load(): TicketStorage { return TicketStorage.fromCell(contract.getData()); }
fun TicketStorage.save(self) { contract.setData(self.toCell()); }

// v17.5: 64 + 64 + 32 + 64 + 1 + 267 = 492 bits，由 RichBounce 完整回传供主控按 depositId 精确回滚
struct (0x52540301) TicketAddStake {
    queryId: uint64
    depositId: uint64           // 主控分配的全协议唯一入金编号 = (roundId << 32) | 本轮序号
    roundId: uint32
    amountRaw: uint64
    isEarly: bool
    owner: address
}

// v17.5: 票据成功入账后回执给主控，用于解除“入金处理中禁止结算/中止”的锁定
struct (0x52540302) TicketAddStakeAck {
    queryId: uint64
    depositId: uint64
    roundId: uint32
    owner: address
}

// v17.5: 主控（或经主控转发）向票据查询某笔入金是否已入账；已入账则票据重发 ack，不再记账或转币
struct (0x52540308) TicketDepositAckReq {
    queryId: uint64
    depositId: uint64
    roundId: uint32
    owner: address
}

// v17.5: 主控收到 ack 后清除票据侧的回执记录，限制票据存储增长
struct (0x52540309) TicketDepositSettled {
    depositId: uint64
}

// 普通领取只确认累计奖金，本金随首笔一起记账。提前解押只确认本次退出的金额。
struct (0x52540402) TicketClaimConfirm {
    queryId: uint64
    rewardClaimedRaw: uint128
}

struct (0x52540408) TicketExitConfirm {
    queryId: uint64
    exitedEarlyRaw: uint128
    exitedLateRaw: uint128
}

struct (0x52540409) TicketConfirmAck { queryId: uint64 }

struct (0x52540403) TicketClaim {
    queryId: uint64
}

struct (0x52540405) TicketClaimReq {
    queryId: uint64
    owner: address
    roundId: uint32
    earlyAmountRaw: uint128
    lateAmountRaw: uint128
    principalDone: bool
    rewardClaimedRaw: uint128
}

struct (0x52540306) TicketEarlyExit {
    queryId: uint64
}

struct (0x52540307) TicketEarlyExitReq {
    queryId: uint64
    owner: address
    roundId: uint32
    earlyAmountRaw: uint128
    lateAmountRaw: uint128
}

struct TicketView {
    rc: address
    owner: address
    roundId: uint32
    amountRaw: uint128
    earlyAmountRaw: uint128
    lateAmountRaw: uint128
    principalDone: bool
    rewardClaimedRaw: uint128
    exited: bool
    pending: bool
}

fun calcDeployedTicket(rc: address, owner: address, roundId: uint32, ticketCode: cell): AutoDeployAddress {
    val init: TicketStorage = {
        rc, owner, roundId,
        earlyAmountRaw: 0, lateAmountRaw: 0,
        principalDone: false, rewardClaimedRaw: 0,
        exited: false, pending: false,
        confirmSeq: 0,
        appliedDeposits: [],
    };
    return { workchain: BASECHAIN, stateInit: { code: ticketCode, data: init.toCell() } };
}

fun calcTicketAddress(rc: address, owner: address, roundId: uint32, ticketCode: cell): address {
    return calcDeployedTicket(rc, owner, roundId, ticketCode).calculateAddress();
}

// ===========================================================================
// RoundController 入站消息、链上事件与只读视图
// ===========================================================================
struct (0x52540001) OpenRound {
    queryId: uint64
    twap24hUsdE8: uint128
    targetPriceUsdE8: uint128
}

struct (0x52540002) SettleRound {
    queryId: uint64
    roundId: uint32
    qualifiedCandles: uint8
    candleHash: uint256
}

struct (0x52540003) AbortRound { queryId: uint64 }
struct (0x52540005) RetrySettlePayouts { queryId: uint64 }
struct (0x52540006) CancelEmptyRound { queryId: uint64 }
struct (0x52540007) EmergencyAbortRound { queryId: uint64 }
struct (0x52540008) ProposeRoleUpdate { queryId: uint64 keeper: address roundOpener: address teamWallet: address }
struct (0x52540009) ExecuteRoleUpdate { queryId: uint64 }
struct (0x5254000A) CancelRoleUpdate { queryId: uint64 }
struct (0x5254000B) AcceptRoleUpdate { queryId: uint64 }
struct (0x5254000C) RetryUserPayout { queryId: uint64 payoutId: uint32 }
struct (0x5254000D) RetryTicketConfirm { queryId: uint64 ticket: address }
struct (0x5254000E) RetryDepositAck {
    queryId: uint64
    depositId: uint64
    roundId: uint32
    owner: address
}

fun buildTopUpPoolPayload(reward: uint128, team: uint128): cell {
    return beginCell().storeUint(OP_TOP_UP_POOL, 32).storeUint(reward, 128).storeUint(team, 128).endCell();
}

struct (0x7362d09c) TransferNotification {
    queryId: uint64
    jettonAmount: coins
    transferInitiator: address?
    forwardPayload: RemainingBitsAndRefs
}

struct (0xd53276db) ReturnExcessesIgnore { queryId: uint64 }

struct (0x52540101) EvRoundOpened {
    roundId: uint32
    twap24hUsdE8: uint128
    targetPriceUsdE8: uint128
    rewardBudgetRaw: uint128
    stakeOpenAt: uint64
    stakeCloseAt: uint64
}

struct (0x52540102) EvRoundSettled {
    roundId: uint32
    status: uint8
    qualifiedCandles: uint8
    candleHash: uint256
    totalStakeRaw: uint128
    rewardBudgetRaw: uint128
    teamReleasedRaw: uint128
    burnedRaw: uint128
    carryAfterRaw: uint128
}

struct (0x52540103) EvDepositAccepted {
    roundId: uint32
    owner: address
    amountRaw: uint128
    isEarly: bool
}

struct (0x52540104) EvDepositRefunded {
    recipient: address
    amountRaw: uint128
}

struct (0x52540105) EvClaimed {
    owner: address
    roundId: uint32
    principalRaw: uint128
    rewardRaw: uint128
}

struct (0x52540107) EvDepositBounced {
    roundId: uint32
    amountRaw: uint128
    isEarly: bool
}

struct (0x52540108) EvClaimPayoutBounced {
    queryId: uint64
    amountRaw: uint128
}

struct (0x52540109) EvEarlyExited {
    owner: address
    roundId: uint32
    refundRaw: uint128
    burnedRaw: uint128
}

struct (0x5254010B) EvPoolToppedUp {
    rewardAddRaw: uint128
    teamAddRaw: uint128
}

struct (0x5254010C) EvRoleUpdateProposed { proposal: Cell<PendingRoleUpdate> }
struct (0x5254010D) EvRoleUpdateExecuted { proposal: Cell<PendingRoleUpdate> }
struct (0x5254010E) EvRoleUpdateCancelled { proposal: Cell<PendingRoleUpdate> }
struct (0x5254010F) EvRoleUpdateAccepted { proposal: Cell<PendingRoleUpdate> }

struct (0x52540110) EvUserPayoutQueued {
    payoutId: uint32
    recipient: address
    amountRaw: uint128
    reason: uint8
}

struct (0x52540111) EvUserPayoutRecovered {
    payoutId: uint32
    recipient: address
    amountRaw: uint128
}

struct PoolScheduleView {
    scheduledRounds: uint16
    scheduledSettled: uint16
    remainingSlots: uint16
    roundActive: bool
    carryOnly: bool
}

struct ProtocolStateView {
    currentRoundId: uint32
    successCount: uint32
    poolRemainingRaw: uint128
    carryRaw: uint128
    teamPoolRemainingRaw: uint128
    teamCarryRaw: uint128
    lastSuccessAt: uint64
    endAt: uint64
    pendingTeamReleaseRaw: uint128
    pendingBurnRaw: uint128
}

struct RoundView {
    status: uint8
    targetPriceUsdE8: uint128
    twap24hUsdE8: uint128
    stakeOpenAt: uint64
    stakeCloseAt: uint64
    settledAt: uint64
    totalStakeRaw: uint128
    earlyStakeRaw: uint128
    rewardBudgetRaw: uint128
    qualifiedCandles: uint8
    candleHash: uint256
    immediateBps: uint16
    vestingSeconds: uint32
    earlyWindowSeconds: uint32
    lockedTotalRaw: uint128
    stakeCount: uint32
    pendingDeposits: uint32
}

struct RewardPreview {
    totalRewardRaw: uint128
    immediateRaw: uint128
    lockedRaw: uint128
    unlockedLockedRaw: uint128
}

struct GovernanceConfigView {
    keeper: address
    roundOpener: address
    teamWallet: address
    treasury: address
    roleTimelockSeconds: uint32
    abortTimeoutSeconds: uint32
}
