// A9 v17.5 — 运维重试/恢复动作参数校验与错误语义（依据 contracts/v17.5/INTEGRATION.md 第 3 节）。
// 所有金额均为 nanoGRAM（1 GRAM = 1e9）；门槛来自 contracts/v17.5/contracts/types.tolk 常量。
import { parseTonAddress, normalizeTonAddress } from '../ton-address.mjs';
import { AMOUNTS_NANO, ERRORS, OP, RETRY_MIN_VALUE_NANO } from './constants.mjs';
import { encodeMessage } from './codec.mjs';
import { splitDepositId } from './deposit.mjs';

export class V175OpsError extends Error {
  constructor(code, message, { contractCode = null, details = null } = {}) {
    super(message);
    this.name = 'V175OpsError';
    this.code = code;
    this.contractCode = contractCode;
    this.details = details;
  }
}

function toBigIntValue(value, label) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-f]{1,64}|0|[1-9]\d{0,77})$/i.test(value.trim())) return BigInt(value.trim());
  throw new V175OpsError('INVALID_AMOUNT', `${label} must be an integer nanoGRAM amount`);
}

function requireMinValue(action, valueNano, minValueNano) {
  const value = toBigIntValue(valueNano, `${action}.valueNano`);
  if (value < 0n) throw new V175OpsError('INVALID_AMOUNT', `${action}.valueNano must be non-negative`);
  if (value < minValueNano) {
    throw new V175OpsError('MIN_VALUE_NOT_MET', `${action} requires at least ${minValueNano} nanoGRAM, got ${value}`, {
      contractCode: ERRORS.NotEnoughValue,
      details: { action, valueNano: value.toString(), minValueNano: minValueNano.toString() },
    });
  }
  return value;
}

function requireQueryId(queryId) {
  const n = toBigIntValue(queryId, 'queryId');
  if (n < 0n || n > 0xffffffffffffffffn) throw new V175OpsError('INVALID_QUERY_ID', 'queryId must be uint64');
  return n;
}

function requirePayoutId(payoutId) {
  const n = toBigIntValue(payoutId, 'payoutId');
  if (n < 0n || n > 0xffffffffn) throw new V175OpsError('INVALID_PAYOUT_ID', 'payoutId must be uint32');
  return n;
}

function requireBasechainAddress(value, label, { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  const parsed = parseTonAddress(value);
  if (!parsed) throw new V175OpsError('INVALID_ADDRESS', `${label} is not a valid TON address`);
  if (parsed.workchain !== 0) throw new V175OpsError('INVALID_ADDRESS', `${label} must be a basechain (workchain 0) address`);
  return normalizeTonAddress(value);
}

/**
 * RetryDepositAck（0x5254000E）参数校验与消息构建。
 * 规则：入站 ≥ 0.05 GRAM；记录必须存在（否则 RecoveryNotFound=247）；
 * depositId 高 32 位与记录 roundId 一致；owner 与记录一致（无许可重试）。
 * pendingDeposit 来自 get_pending_deposit(depositId)；明确传 null 代表记录不存在。
 */
export function buildRetryDepositAck({ queryId, depositId: rawDepositId, pendingDeposit, roundId, owner, valueNano }) {
  const minValueNano = RETRY_MIN_VALUE_NANO.RetryDepositAck;
  const value = requireMinValue('RetryDepositAck', valueNano, minValueNano);
  if (pendingDeposit === null) {
    throw new V175OpsError('RECOVERY_NOT_FOUND', 'RetryDepositAck: pending deposit record not found', {
      contractCode: ERRORS.RecoveryNotFound, details: { depositId: String(rawDepositId) },
    });
  }
  if (pendingDeposit === undefined) {
    throw new V175OpsError('PENDING_DEPOSIT_REQUIRED', 'RetryDepositAck: read get_pending_deposit(depositId) before retrying', {
      contractCode: ERRORS.RecoveryNotFound,
    });
  }
  if (typeof pendingDeposit !== 'object') throw new V175OpsError('PENDING_DEPOSIT_INVALID', 'pendingDeposit must be an object');
  const split = splitDepositId(rawDepositId);
  const recordRoundId = Number(pendingDeposit.roundId);
  if (!Number.isInteger(recordRoundId) || recordRoundId !== split.roundId) {
    throw new V175OpsError('DEPOSIT_RECORD_MISMATCH', 'RetryDepositAck: depositId roundId does not match pendingDeposit.roundId', {
      contractCode: ERRORS.RecoveryNotFound,
      details: { depositIdRoundId: String(split.roundId), recordRoundId: String(pendingDeposit.roundId) },
    });
  }
  const recordOwner = requireBasechainAddress(pendingDeposit.owner, 'pendingDeposit.owner');
  const explicitRoundId = roundId === undefined ? recordRoundId : Number(roundId);
  if (explicitRoundId !== recordRoundId) {
    throw new V175OpsError('DEPOSIT_RECORD_MISMATCH', 'RetryDepositAck: roundId differs from pendingDeposit.roundId');
  }
  const explicitOwner = owner === undefined ? recordOwner : requireBasechainAddress(owner, 'owner');
  if (explicitOwner !== recordOwner) {
    throw new V175OpsError('DEPOSIT_RECORD_MISMATCH', 'RetryDepositAck: owner differs from pendingDeposit.owner');
  }
  const fields = {
    queryId: requireQueryId(queryId),
    depositId: BigInt(rawDepositId),
    roundId: BigInt(recordRoundId),
    owner: recordOwner,
  };
  const body = encodeMessage('RetryDepositAck', fields);
  return {
    action: 'RetryDepositAck', opcode: OP.RETRY_DEPOSIT_ACK, fields,
    valueNano: value, minValueNano, body,
    forwardValueNano: AMOUNTS_NANO.RETRY_DEPOSIT_ACK_FORWARD_VALUE,
  };
}

/**
 * RetryTicketConfirm（0x5254000D）参数校验与消息构建。
 * 规则：入站 ≥ 0.12 GRAM；queryId 必须取 get_pending_ticket_confirm(ticket).queryId；
 * 无 pending 记录或 queryId 不一致均返回 NoPendingTicketConfirm(249)（不得用旧 queryId 盲重试）。
 */
export function buildRetryTicketConfirm({ ticket, pendingConfirm, queryId, valueNano }) {
  const minValueNano = RETRY_MIN_VALUE_NANO.RetryTicketConfirm;
  const value = requireMinValue('RetryTicketConfirm', valueNano, minValueNano);
  const normalizedTicket = requireBasechainAddress(ticket, 'ticket');
  if (pendingConfirm === null || pendingConfirm === undefined) {
    throw new V175OpsError('NO_PENDING_TICKET_CONFIRM', 'RetryTicketConfirm: no pending ticket confirmation', {
      contractCode: ERRORS.NoPendingTicketConfirm, details: { ticket: normalizedTicket },
    });
  }
  if (typeof pendingConfirm !== 'object') throw new V175OpsError('PENDING_CONFIRM_INVALID', 'pendingConfirm must be an object');
  const expectedQueryId = BigInt(pendingConfirm.queryId);
  if (expectedQueryId < 0n || expectedQueryId > 0xffffffffffffffffn) {
    throw new V175OpsError('PENDING_CONFIRM_INVALID', 'pendingConfirm.queryId must be uint64');
  }
  if (queryId !== undefined && toBigIntValue(queryId, 'queryId') !== expectedQueryId) {
    throw new V175OpsError('NO_PENDING_TICKET_CONFIRM', 'RetryTicketConfirm: queryId must equal get_pending_ticket_confirm(ticket).queryId', {
      contractCode: ERRORS.NoPendingTicketConfirm,
      details: { ticket: normalizedTicket, providedQueryId: String(queryId), expectedQueryId: expectedQueryId.toString() },
    });
  }
  const fields = { queryId: expectedQueryId, ticket: normalizedTicket };
  const body = encodeMessage('RetryTicketConfirm', fields);
  return {
    action: 'RetryTicketConfirm', opcode: OP.RETRY_TICKET_CONFIRM, fields,
    valueNano: value, minValueNano, body,
    forwardValueNano: AMOUNTS_NANO.RETRY_TICKET_CONFIRM_VALUE,
    confirmKind: pendingConfirm.kind ?? null,
  };
}

/** RetryUserPayout（0x5254000C）：入站 ≥ 0.18 GRAM。 */
export function buildRetryUserPayout({ queryId, payoutId, valueNano }) {
  const minValueNano = RETRY_MIN_VALUE_NANO.RetryUserPayout;
  const value = requireMinValue('RetryUserPayout', valueNano, minValueNano);
  const fields = { queryId: requireQueryId(queryId), payoutId: requirePayoutId(payoutId) };
  return { action: 'RetryUserPayout', opcode: OP.RETRY_USER_PAYOUT, fields, valueNano: value, minValueNano, body: encodeMessage('RetryUserPayout', fields) };
}

/** RetrySettlePayouts（0x52540005）：入站 ≥ 0.35 GRAM。 */
export function buildRetrySettlePayouts({ queryId, valueNano }) {
  const minValueNano = RETRY_MIN_VALUE_NANO.RetrySettlePayouts;
  const value = requireMinValue('RetrySettlePayouts', valueNano, minValueNano);
  const fields = { queryId: requireQueryId(queryId) };
  return { action: 'RetrySettlePayouts', opcode: OP.RETRY_SETTLE_PAYOUTS, fields, valueNano: value, minValueNano, body: encodeMessage('RetrySettlePayouts', fields) };
}

/**
 * SettleRound / AbortRound 入口门禁：RoundView.pendingDeposits > 0 时合约返回 DepositPending(250)。
 * 等待入金 ack / bounce 或经 RetryDepositAck 恢复后再重试；禁止以跳过校验方式结算。
 */
export function evaluateSettleGate(roundOrPendingDeposits) {
  const input = typeof roundOrPendingDeposits === 'object' && roundOrPendingDeposits !== null
    ? roundOrPendingDeposits.pendingDeposits : roundOrPendingDeposits;
  const pendingDeposits = ['number', 'string', 'bigint'].includes(typeof input) && /^(0|[1-9]\d{0,9})$/.test(String(input))
    ? Number(input) : NaN;
  if (!Number.isInteger(pendingDeposits) || pendingDeposits > 0xffffffff) throw new V175OpsError('INVALID_ROUND_VIEW', 'pendingDeposits must be a uint32');
  if (pendingDeposits === 0) {
    return { canSettleOrAbort: true, pendingDeposits, blocked: false, blockedBy: null, retryAfter: null };
  }
  return {
    canSettleOrAbort: false, pendingDeposits, blocked: true,
    blockedBy: { code: ERRORS.DepositPending, name: 'DepositPending' },
    retryAfter: 'wait_for_deposit_ack_bounce_or_retry_deposit_ack',
    guidance: '轮次仍有待确认入金（pendingDeposits>0）：等待 ack/bounce 或调用 RetryDepositAck；期间禁止重试 SettleRound/AbortRound 期望立即成功。',
  };
}

const ERROR_NAMES_BY_CODE = new Map(Object.entries(ERRORS).map(([name, code]) => [code, name]));

const ERROR_POLICIES = Object.freeze({
  [ERRORS.DepositPending]: {
    name: 'DepositPending', retryable: true, immediate: false, strategy: 'wait_pending_deposit_ack_or_retry_deposit_ack',
    ops: ['get_round (pendingDeposits)', 'get_pending_deposit', 'RetryDepositAck', 'retry SettleRound/AbortRound after pendingDeposits == 0'],
  },
  [ERRORS.NoPendingTicketConfirm]: {
    name: 'NoPendingTicketConfirm', retryable: false, immediate: false, strategy: 'refresh_pending_confirm',
    ops: ['get_pending_ticket_confirm(ticket)', 'only RetryTicketConfirm with returned queryId; do not reuse old queryId'],
  },
  [ERRORS.RecoveryNotFound]: {
    name: 'RecoveryNotFound', retryable: false, immediate: false, strategy: 'drop_retry',
    ops: ['re-read get_pending_deposit / get_failed_payout; record already settled or never existed'],
  },
  [ERRORS.NotEnoughValue]: {
    name: 'NotEnoughValue', retryable: true, immediate: true, strategy: 'increase_attached_value',
    ops: ['attach at least the action minimum (RetryDepositAck 0.05, RetryTicketConfirm 0.12, RetryUserPayout 0.18, RetrySettlePayouts 0.35 GRAM)'],
  },
  [ERRORS.NothingToRetry]: {
    name: 'NothingToRetry', retryable: false, immediate: false, strategy: 'drop_retry', ops: [],
  },
  [ERRORS.TicketPending]: {
    name: 'TicketPending', retryable: true, immediate: false, strategy: 'wait_ticket_confirm_ack',
    ops: ['get_pending_ticket_confirm(ticket)', 'RetryTicketConfirm with returned queryId'],
  },
  [ERRORS.LockClosed]: {
    name: 'LockClosed', retryable: false, immediate: false, strategy: 'not_allowed_in_observation_window', ops: [],
  },
});

/** 将合约错误（数字码 / 名称 / 错误对象）映射为运维重试策略。 */
export function classifyContractError(input) {
  let code = null;
  let name = null;
  if (typeof input === 'number' || (typeof input === 'string' && /^\d+$/.test(input))) code = Number(input);
  else if (typeof input === 'string') name = input.replace(/^Errors\./, '');
  else if (input && typeof input === 'object') {
    if (typeof input.contractCode === 'number') code = input.contractCode;
    else if (typeof input.code === 'number') code = input.code;
    else if (typeof input.exitCode === 'number') code = input.exitCode;
    if (!code && typeof input.code === 'string') name = input.code.replace(/^Errors\./, '');
    if (!name && typeof input.message === 'string') {
      const m = input.message.match(/Errors\.([A-Za-z]+)/) || input.message.match(/\b(\d{3})\b/);
      if (m) { if (/^\d+$/.test(m[1])) code = Number(m[1]); else name = m[1]; }
    }
  }
  if (code === null && name) code = ERRORS[name] ?? null;
  if (name === null && code !== null) name = ERROR_NAMES_BY_CODE.get(code) || null;
  const policy = code !== null ? ERROR_POLICIES[code] : null;
  return {
    code, name,
    known: code !== null && name !== null,
    ...(policy || { retryable: false, immediate: false, strategy: 'manual_review', ops: [] }),
  };
}

/** 便捷：判断错误是否表示“入金待确认”需要等待后重试。 */
export function isDepositPendingError(input) {
  const info = classifyContractError(input);
  return info.code === ERRORS.DepositPending || info.name === 'DepositPending';
}
