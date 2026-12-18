// A9 Protocol v17.5 / Jetton v16.3 — 合约适配层常量（零依赖 ESM）。
// 来源：contracts/v17.5/contracts/types.tolk、contracts/jetton/storage.tolk、
//       contracts/v17.5/build/abi/*.json（测试逐项与 ABI JSON 对照）。
// 本文件只提供只读常量，不改变现有 v17 Worker 业务逻辑的默认行为。

export const V175_ROUND_CONTROLLER_VERSION = '17.5.0';
export const V175_STAKE_TICKET_VERSION = '17.5.0';
export const V175_JETTON_VERSION = '16.3.0';
export const V175_PROTOCOL_VERSION = 'v17.5';
// TVM representation hashes and code depths, independently checked against the frozen E1 BOCs.
export const V175_CODE = Object.freeze({
  roundController: '64df8bd5d023739db055679df7fbd951d7d8c68faa7c4d131daaf0abd24e129f',
  stakeTicket: '512ee065d7533827a579224f6612902c9959379bb81c9420858df94e1c7cb057',
  jettonMaster: '1295f7ca239e4ae321ccc460c59b76a47886ea6c4634498facc3fceca301de64',
  jettonWallet: '13b0a5e30d8c2cd3a21f1814f587614e95719e6478213d2a39c3ce95878abdda',
});
/** 控制器在 TEP-74 forward_payload 中写入的回执 marker（标签位 0 + 32 位）。 */
export const A9_RECEIPT_REQUEST_OP = 0x6a9a0004;

/** 消息操作码（与 ABI struct prefix 一致）。 */
export const OP = Object.freeze({
  // RoundController — 轮次与运维
  OPEN_ROUND: 0x52540001,
  SETTLE_ROUND: 0x52540002,
  ABORT_ROUND: 0x52540003,
  RETRY_SETTLE_PAYOUTS: 0x52540005,
  CANCEL_EMPTY_ROUND: 0x52540006,
  EMERGENCY_ABORT_ROUND: 0x52540007,
  PROPOSE_ROLE_UPDATE: 0x52540008,
  EXECUTE_ROLE_UPDATE: 0x52540009,
  CANCEL_ROLE_UPDATE: 0x5254000a,
  ACCEPT_ROLE_UPDATE: 0x5254000b,
  RETRY_USER_PAYOUT: 0x5254000c,
  RETRY_TICKET_CONFIRM: 0x5254000d,
  RETRY_DEPOSIT_ACK: 0x5254000e,
  // StakeTicket
  TICKET_ADD_STAKE: 0x52540301,
  TICKET_ADD_STAKE_ACK: 0x52540302,
  TICKET_EARLY_EXIT: 0x52540306,
  TICKET_EARLY_EXIT_REQ: 0x52540307,
  TICKET_DEPOSIT_ACK_REQ: 0x52540308,
  TICKET_DEPOSIT_SETTLED: 0x52540309,
  TICKET_CLAIM: 0x52540403,
  TICKET_CLAIM_REQ: 0x52540405,
  TICKET_CLAIM_CONFIRM: 0x52540402,
  TICKET_EXIT_CONFIRM: 0x52540408,
  TICKET_CONFIRM_ACK: 0x52540409,
  // TEP-74 / A9 钱包通知与回执
  TRANSFER_NOTIFICATION: 0x7362d09c,
  RETURN_EXCESSES_IGNORE: 0xd53276db,
  A9_TRANSFER_BOUNCE_NOTICE: 0x6a9a0001,
  A9_BURN_BOUNCE_NOTICE: 0x6a9a0002,
  A9_TRANSFER_RECEIPT: 0x6a9a0003,
  A9_RECEIPT_REQUEST: A9_RECEIPT_REQUEST_OP,
  TOP_UP_TONS: 0xd372158c, // 3547469196：空 body 纯 TON 充值/租金
});

/** 链上事件操作码（供索引器使用）。 */
export const EVENTS = Object.freeze({
  ROUND_OPENED: 0x52540101,
  ROUND_SETTLED: 0x52540102,
  DEPOSIT_ACCEPTED: 0x52540103,
  DEPOSIT_REFUNDED: 0x52540104,
  CLAIMED: 0x52540105,
  DEPOSIT_BOUNCED: 0x52540107,
  CLAIM_PAYOUT_BOUNCED: 0x52540108,
  EARLY_EXITED: 0x52540109,
  POOL_TOPPED_UP: 0x5254010b,
  ROLE_UPDATE_PROPOSED: 0x5254010c,
  ROLE_UPDATE_EXECUTED: 0x5254010d,
  ROLE_UPDATE_CANCELLED: 0x5254010e,
  ROLE_UPDATE_ACCEPTED: 0x5254010f,
  USER_PAYOUT_QUEUED: 0x52540110,
  USER_PAYOUT_RECOVERED: 0x52540111,
});

/** 合约错误码（与 contracts/types.tolk Errors 一致）。 */
export const ERRORS = Object.freeze({
  Unauthorized: 101,
  NotJettonWallet: 104,
  UnknownMessage: 106,
  BadRoundId: 200,
  BadRoundStatus: 201,
  ProtocolEnded: 204,
  BudgetNotReady: 205,
  TooEarly: 208,
  BadInput: 211,
  BadTargetPrice: 216,
  LockClosed: 225,
  NothingToClaim: 230,
  NotEnoughValue: 234,
  WrongWorkchain: 235,
  NotTicket: 236,
  NotOwner: 237,
  TicketPending: 238,
  NothingToRetry: 240,
  RoundNotEmpty: 241,
  NoPendingUpdate: 242,
  UpdateAlreadyPending: 243,
  InvalidRoleAddress: 244,
  RoleUpdateNotAccepted: 245,
  PendingTeamPayoutExists: 246,
  RecoveryNotFound: 247,
  RoleTimelockTooShort: 248,
  NoPendingTicketConfirm: 249,
  DepositPending: 250,
});

/** 轮次状态（RoundData.status / RoundView.status）。 */
export const ROUND_STATUS = Object.freeze({
  UNOPENED: 0,
  ACTIVE: 1,
  SUCCEEDED: 2,
  FAILED: 3,
  ABORTED: 4,
});

/** 失败出账队列原因（EvUserPayoutQueued.reason）。 */
export const PAYOUT_QUEUE_REASON = Object.freeze({
  BOUNCE: 1,
  LOW_GAS_DEPOSIT: 2,
  DEPOSIT_REFUND: 3,
});

/** 待确认票据确认类型（TicketConfirmPending.kind）。 */
export const TICKET_CONFIRM_KIND = Object.freeze({
  CLAIM: 1,
  EARLY_EXIT: 2,
});

/** 金额门槛（nanoGRAM / nanoTON，1 GRAM = 1e9）。 */
export const AMOUNTS_NANO = Object.freeze({
  // 入金与退款门槛
  MIN_DEPOSIT_VALUE: 100_000_000n, // 0.10 GRAM 入站最低值（旧 0.08/0.06 失效）
  MIN_DEPOSIT_REQUIRED: 120_000_000n, // 可用净额 ≥ 0.12 GRAM
  MIN_REFUND_VALUE: 60_000_000n, // 0.06 GRAM
  MIN_CLAIM_VALUE: 220_000_000n, // 0.22 GRAM（票据普通领取）
  MIN_RC_CLAIM_VALUE: 160_000_000n, // 0.16 GRAM（主控转发预留）
  MIN_EARLY_EXIT_VALUE: 340_000_000n, // 0.34 GRAM（票据提前解押）
  MIN_RC_EARLY_EXIT_VALUE: 280_000_000n, // 0.28 GRAM（主控转发预留）
  MIN_SETTLE_VALUE: 350_000_000n, // 0.35 GRAM（SettleRound/AbortRound 等）
  MIN_RETRY_USER_PAYOUT_VALUE: 180_000_000n, // 0.18 GRAM（RetryUserPayout）
  MIN_RETRY_SETTLE_PAYOUTS_VALUE: 350_000_000n, // 0.35 GRAM（RetrySettlePayouts）
  MIN_RETRY_TICKET_CONFIRM_VALUE: 120_000_000n, // 0.12 GRAM（RetryTicketConfirm 入站）
  RETRY_TICKET_CONFIRM_VALUE: 100_000_000n, // 0.10 GRAM（主控转发给票据）
  MIN_RETRY_DEPOSIT_ACK_VALUE: 50_000_000n, // 0.05 GRAM（RetryDepositAck 入站）
  RETRY_DEPOSIT_ACK_FORWARD_VALUE: 20_000_000n, // 0.02 GRAM（主控向票据转发 TicketDepositAckReq）
  DEPOSIT_SETTLED_VALUE: 5_000_000n, // 0.005 GRAM（TicketDepositSettled 清理）
  TICKET_MIN_BALANCE: 100_000_000n, // 0.10 GRAM（票据租金）
  RC_MIN_BALANCE: 100_000_000n, // 0.10 GRAM（主控租金）
});

/** 运维重试的附加 TON 最低要求（按动作）。 */
export const RETRY_MIN_VALUE_NANO = Object.freeze({
  RetryDepositAck: AMOUNTS_NANO.MIN_RETRY_DEPOSIT_ACK_VALUE,
  RetryTicketConfirm: AMOUNTS_NANO.MIN_RETRY_TICKET_CONFIRM_VALUE,
  RetryUserPayout: AMOUNTS_NANO.MIN_RETRY_USER_PAYOUT_VALUE,
  RetrySettlePayouts: AMOUNTS_NANO.MIN_RETRY_SETTLE_PAYOUTS_VALUE,
});
