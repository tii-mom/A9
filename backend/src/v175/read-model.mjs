// A9 Protocol v17.5 — getter 只读模型（TVM 栈 → JS 对象）与字段校验。
//
// 栈布局遵循 Tolk TVM stack representation：
// - struct 字段按 ABI 声明顺序依次占栈槽（address=SLICE，uint=INT，bool=INT -1/0）；
// - 可空多槽结构（T?）占 N+1 槽，最后一槽为 typeid（0 = null，非 0 = 存在）；
// - 原始可空类型（cell?）占 1 槽（NULL 或 CELL）。
// 输入栈项兼容 TonCenter v2 runGetMethod 形式（['num','0x..'] / ['slice',{bytes}] / ['cell',{bytes}] / ['null']）
// 以及原生 bigint/number/string/boolean。
import { parseBoc, Cell } from '../ton-cell.mjs';
import { normalizeTonAddress, parseTonAddress } from '../ton-address.mjs';
import { decodeAddressBits } from './codec.mjs';

export class V175ReadModelError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'V175ReadModelError';
    this.code = code;
  }
}
const fail = (message) => { throw new V175ReadModelError('INVALID_GETTER_STACK', message); };

const isNullSlot = (item) => item === null || item === undefined || item === 0 || item === 0n || item === '0'
  || item === '0x0'
  || (Array.isArray(item) && (
    item[0] === 'null'
    || (item[0] === 'num' && /^-?0x0$|^0$/.test(String(item[1] ?? '').trim()))
    || (item[0] === 'list' && Array.isArray(item[1]?.elements) && item[1].elements.length === 0)
  ));

function parseUnsignedRaw(item, bits, label) {
  let n;
  if (Array.isArray(item)) {
    if (item.length !== 2 || item[0] !== 'num' || typeof item[1] !== 'string' || !/^(?:0[xX][0-9a-fA-F]{1,64}|0|[1-9]\d{0,77})$/.test(item[1].trim())) {
      fail(`${label}: expected TVM num stack item`);
    }
    n = BigInt(item[1].trim());
  } else if (typeof item === 'bigint') n = item;
  else if (typeof item === 'number' && Number.isSafeInteger(item)) n = BigInt(item);
  else if (typeof item === 'string' && /^(?:0[xX][0-9a-fA-F]{1,64}|0|[1-9]\d{0,77})$/.test(item.trim())) n = BigInt(item.trim());
  else fail(`${label}: expected unsigned integer`);
  if (n < 0n || n >= (1n << BigInt(bits))) fail(`${label}: out of uint${bits} range`);
  return n;
}

function parseBoolRaw(item, label) {
  if (typeof item === 'boolean') return item;
  let raw;
  if (Array.isArray(item) && item.length === 2 && item[0] === 'num' && typeof item[1] === 'string') raw = item[1].trim().toLowerCase();
  else if (typeof item === 'number' || typeof item === 'bigint') raw = String(item);
  else fail(`${label}: expected TVM bool`);
  if (raw === '-1' || raw === '-0x1' || raw === 'true') return true;
  if (raw === '0' || raw === '0x0' || raw === 'false') return false;
  fail(`${label}: invalid TVM bool "${raw}"`);
}

function cellToBits(cell, label) {
  let out = '';
  for (let i = 0; i < cell.bits; i += 1) out += cell.readBits(i, 1) === 1n ? '1' : '0';
  if (out.length !== cell.bits) fail(`${label}: cannot read cell bits`);
  return out;
}

function parseCellRaw(item, label) {
  if (item instanceof Cell) return item;
  let bytes;
  if (typeof item === 'string') bytes = item;
  else if (Array.isArray(item) && item.length === 2 && (item[0] === 'cell' || item[0] === 'slice')) {
    bytes = typeof item[1] === 'string' ? item[1] : item[1]?.bytes;
  }
  if (typeof bytes !== 'string' || !bytes) fail(`${label}: expected cell/slice stack item with BoC bytes`);
  let roots;
  try { roots = parseBoc(bytes); } catch (e) { fail(`${label}: invalid BoC (${e?.message || e})`); }
  if (roots.length !== 1) fail(`${label}: BoC must have exactly one root`);
  return roots[0];
}

function parseAddressRaw(item, label) {
  if (Array.isArray(item) && (item[0] === 'slice' || item[0] === 'cell')) {
    const cell = parseCellRaw(item, label);
    if (cell.bits !== 267 || cell.refs.length !== 0) fail(`${label}: address cell must be exactly 267 bits without refs`);
    return decodeAddressBits(cellToBits(cell, label));
  }
  if (typeof item === 'string') {
    const normalized = normalizeTonAddress(item);
    if (!normalized) fail(`${label}: invalid address "${item}"`);
    return normalized;
  }
  fail(`${label}: expected address slice/string`);
}

/** 把单个字节/位 Cell 解析为结构体字段（用于 cell<Struct> getter）。 */
function decodeCellStruct(cell, fields, label) {
  if (cell.refs.length !== 0) fail(`${label}: struct cell must not contain refs`);
  let pos = 0;
  const out = {};
  for (const [name, type] of fields) {
    if (type === 'address') {
      if (pos + 267 > cell.bits) fail(`${label}.${name}: truncated`);
      out[name] = decodeAddressBits(cellToBits(cell, label).slice(pos, pos + 267));
      pos += 267;
    } else if (type === 'bool') {
      if (pos + 1 > cell.bits) fail(`${label}.${name}: truncated`);
      out[name] = cell.readBits(pos, 1) === 1n;
      pos += 1;
    } else {
      const bits = Number(type.replace('uint', ''));
      if (pos + bits > cell.bits) fail(`${label}.${name}: truncated`);
      out[name] = cell.readBits(pos, bits);
      pos += bits;
    }
  }
  if (pos !== cell.bits) fail(`${label}: ${cell.bits - pos} trailing bits`);
  return out;
}

const TYPE_BITS = Object.freeze({ uint8: 8, uint16: 16, uint32: 32, uint64: 64, uint128: 128, uint256: 256 });

function parseField(item, type, label) {
  if (type === 'bool') return parseBoolRaw(item, label);
  if (type === 'address') return parseAddressRaw(item, label);
  if (type === 'coins') return parseUnsignedRaw(item, 128, label);
  if (type === 'cell') return parseCellRaw(item, label);
  const bits = TYPE_BITS[type];
  if (!bits) fail(`${label}: unsupported field type ${type}`);
  const n = parseUnsignedRaw(item, bits, label);
  return bits <= 32 ? Number(n) : n;
}

function parseStructStack(stack, fields, label) {
  if (!Array.isArray(stack)) fail(`${label}: stack must be an array`);
  if (stack.length !== fields.length) fail(`${label}: expected ${fields.length} stack slots, got ${stack.length}`);
  const out = {};
  fields.forEach(([name, type], i) => { out[name] = parseField(stack[i], type, `${label}.${name}`); });
  return out;
}

function parseNullableStructStack(stack, fields, label) {
  if (!Array.isArray(stack)) fail(`${label}: stack must be an array`);
  if (stack.length !== fields.length + 1) fail(`${label}: expected ${fields.length + 1} stack slots (${fields.length} fields + typeid), got ${stack.length}`);
  const typeSlot = stack[fields.length];
  if (isNullSlot(typeSlot)) return null;
  const typeId = parseUnsignedRaw(typeSlot, 32, `${label}.typeId`);
  if (typeId === 0n) return null;
  return parseStructStack(stack.slice(0, fields.length), fields, label);
}

/** getter 返回值字段元数据（与 ABI declarations 对应；测试逐项比对）。 */
export const GETTER_LAYOUTS = Object.freeze({
  get_protocol_state: {
    shape: 'struct',
    fields: [['currentRoundId', 'uint32'], ['successCount', 'uint32'], ['poolRemainingRaw', 'uint128'], ['carryRaw', 'uint128'],
      ['teamPoolRemainingRaw', 'uint128'], ['teamCarryRaw', 'uint128'], ['lastSuccessAt', 'uint64'], ['endAt', 'uint64'],
      ['pendingTeamReleaseRaw', 'uint128'], ['pendingBurnRaw', 'uint128']],
  },
  get_round: {
    shape: 'struct',
    fields: [['status', 'uint8'], ['targetPriceUsdE8', 'uint128'], ['twap24hUsdE8', 'uint128'], ['stakeOpenAt', 'uint64'],
      ['stakeCloseAt', 'uint64'], ['settledAt', 'uint64'], ['totalStakeRaw', 'uint128'], ['earlyStakeRaw', 'uint128'],
      ['rewardBudgetRaw', 'uint128'], ['qualifiedCandles', 'uint8'], ['candleHash', 'uint256'], ['immediateBps', 'uint16'],
      ['vestingSeconds', 'uint32'], ['earlyWindowSeconds', 'uint32'], ['lockedTotalRaw', 'uint128'], ['stakeCount', 'uint32'],
      ['pendingDeposits', 'uint32']],
  },
  get_reward_preview: {
    shape: 'struct',
    fields: [['totalRewardRaw', 'uint128'], ['immediateRaw', 'uint128'], ['lockedRaw', 'uint128'], ['unlockedLockedRaw', 'uint128']],
  },
  get_pool_schedule: {
    shape: 'struct',
    fields: [['scheduledRounds', 'uint16'], ['scheduledSettled', 'uint16'], ['remainingSlots', 'uint16'], ['roundActive', 'bool'], ['carryOnly', 'bool']],
  },
  get_reward_pool_budget: {
    shape: 'tensor',
    fields: [['rewardFundedRaw', 'uint128'], ['teamFundedRaw', 'uint128'], ['baseRaw', 'uint128'], ['budgetCarryRaw', 'uint128']],
  },
  get_governance_config: {
    shape: 'struct',
    fields: [['keeper', 'address'], ['roundOpener', 'address'], ['teamWallet', 'address'], ['treasury', 'address'], ['roleTimelockSeconds', 'uint32'], ['abortTimeoutSeconds', 'uint32']],
  },
  get_failed_payout: { shape: 'nullableStruct', fields: [['recipient', 'address'], ['amountRaw', 'uint128']] },
  get_pending_ticket_confirm: {
    shape: 'nullableStruct',
    fields: [['kind', 'uint8'], ['queryId', 'uint64'], ['firstRaw', 'uint128'], ['secondRaw', 'uint128']],
  },
  get_pending_deposit: {
    shape: 'nullableStruct',
    fields: [['roundId', 'uint32'], ['owner', 'address'], ['amountRaw', 'uint128'], ['isEarly', 'bool']],
  },
  get_pending_role_update: {
    shape: 'nullableCellStruct',
    fields: [['keeper', 'address'], ['roundOpener', 'address'], ['teamWallet', 'address'], ['executeAfter', 'uint64'], ['newOpenerAccepted', 'bool']],
  },
  get_ticket_data: {
    shape: 'struct',
    fields: [['rc', 'address'], ['owner', 'address'], ['roundId', 'uint32'], ['amountRaw', 'uint128'], ['earlyAmountRaw', 'uint128'],
      ['lateAmountRaw', 'uint128'], ['principalDone', 'bool'], ['rewardClaimedRaw', 'uint128'], ['exited', 'bool'], ['pending', 'bool']],
  },
  get_wallet_data: {
    shape: 'struct',
    fields: [['jettonBalance', 'coins'], ['ownerAddress', 'address'], ['minterAddress', 'address'], ['jettonWalletCode', 'cell']],
  },
  // get_jetton_data (JettonMaster v16.3): (totalSupply int, mintable bool, adminAddress address?,
  // jettonContent cell, jettonWalletCode cell).  Decoded by decodeGetJettonDataStack below
  // because `mintable` is a getter-derived flag, not admin-present, and adminAddress can be
  // TVM null / empty list / addr_none, all three of which mean "renounced".
  get_jetton_data: {
    shape: 'jetton-master',
    fields: [['totalSupplyRaw', 'uint128'], ['mintable', 'bool'], ['adminAddress', 'address?'], ['jettonContent', 'cell'], ['jettonWalletCode', 'cell']],
  },
  get_jetton_wallet_address: { shape: 'address' },
  get_ticket_address: { shape: 'address' },
  get_wallet_address: { shape: 'address' },
  get_total_supply: { shape: 'coins' },
});

// 命名保留：只读 getter 解析器（与 GETTER_LAYOUTS 一一对应）。
export const decodeGetProtocolStateStack = (stack) => parseStructStack(stack, GETTER_LAYOUTS.get_protocol_state.fields, 'get_protocol_state');
export const decodeGetRoundStack = (stack) => {
  const round = parseStructStack(stack, GETTER_LAYOUTS.get_round.fields, 'get_round');
  if (round.status > 4) fail(`get_round.status: unknown status ${round.status}`);
  if (round.earlyStakeRaw > round.totalStakeRaw || round.immediateBps > 10000
      || (round.status !== 1 && round.pendingDeposits !== 0)) fail('get_round: inconsistent stake or pending deposits');
  for (const key of ['stakeOpenAt', 'stakeCloseAt', 'settledAt']) {
    if (round[key] > BigInt(Number.MAX_SAFE_INTEGER)) fail('get_round: unsafe timestamp');
  }
  return round;
};
export const decodeGetRewardPreviewStack = (stack) => parseStructStack(stack, GETTER_LAYOUTS.get_reward_preview.fields, 'get_reward_preview');
export const decodeGetPoolScheduleStack = (stack) => parseStructStack(stack, GETTER_LAYOUTS.get_pool_schedule.fields, 'get_pool_schedule');
export const decodeGetRewardPoolBudgetStack = (stack) => parseStructStack(stack, GETTER_LAYOUTS.get_reward_pool_budget.fields, 'get_reward_pool_budget');
export const decodeGetGovernanceConfigStack = (stack) => parseStructStack(stack, GETTER_LAYOUTS.get_governance_config.fields, 'get_governance_config');
export const decodeGetFailedPayoutStack = (stack) => parseNullableStructStack(stack, GETTER_LAYOUTS.get_failed_payout.fields, 'get_failed_payout');
export const decodeGetPendingTicketConfirmStack = (stack) => {
  const pending = parseNullableStructStack(stack, GETTER_LAYOUTS.get_pending_ticket_confirm.fields, 'get_pending_ticket_confirm');
  if (pending && pending.kind !== 1 && pending.kind !== 2) fail(`get_pending_ticket_confirm.kind: unknown kind ${pending.kind}`);
  return pending;
};
export const decodeGetPendingDepositStack = (stack) => parseNullableStructStack(stack, GETTER_LAYOUTS.get_pending_deposit.fields, 'get_pending_deposit');
export const decodeGetTicketDataStack = (stack) => parseStructStack(stack, GETTER_LAYOUTS.get_ticket_data.fields, 'get_ticket_data');
export const decodeGetWalletDataStack = (stack) => parseStructStack(stack, GETTER_LAYOUTS.get_wallet_data.fields, 'get_wallet_data');
export const decodeGetPendingRoleUpdateStack = (stack) => {
  if (!Array.isArray(stack) || stack.length !== 1) fail('get_pending_role_update: expected 1 stack slot (nullable cell)');
  if (isNullSlot(stack[0])) return null;
  const cell = parseCellRaw(stack[0], 'get_pending_role_update');
  return decodeCellStruct(cell, GETTER_LAYOUTS.get_pending_role_update.fields, 'get_pending_role_update');
};

/** TEP-74 JettonMaster.get_jetton_data: adminAddress may be TVM null, empty list, addr_none or addr_std. */
export function decodeGetJettonDataStack(stack) {
  if (!Array.isArray(stack) || stack.length !== 5) {
    fail(`get_jetton_data: expected 5 stack slots, got ${Array.isArray(stack) ? stack.length : typeof stack}`);
  }
  const total = parseUnsignedRaw(stack[0], 128, 'get_jetton_data.totalSupply');
  const mintable = parseBoolRaw(stack[1], 'get_jetton_data.mintable');
  let adminAddress = null;
  const adminItem = stack[2];
  if (!isNullSlot(adminItem)) {
    let adminCell = null;
    if (Array.isArray(adminItem) && adminItem[0] === 'list') {
      const elements = adminItem[1]?.elements;
      if (!Array.isArray(elements) || elements.length !== 0) fail('get_jetton_data.adminAddress: non-empty list is not an admin address');
    } else {
      adminCell = parseCellRaw(adminItem, 'get_jetton_data.adminAddress');
      if (adminCell.bits === 2 && adminCell.refs.length === 0 && adminCell.readBits(0, 2) === 0n) {
        adminCell = null; // addr_none$00
      } else if (adminCell.bits !== 267 || adminCell.refs.length !== 0) {
        fail(`get_jetton_data.adminAddress: unexpected cell shape (${adminCell.bits} bits, ${adminCell.refs.length} refs)`);
      }
    }
    if (adminCell) adminAddress = decodeAddressBits(cellToBits(adminCell, 'get_jetton_data.adminAddress'));
  }
  const jettonContent = parseCellRaw(stack[3], 'get_jetton_data.jettonContent');
  const jettonWalletCode = parseCellRaw(stack[4], 'get_jetton_data.jettonWalletCode');
  return {
    totalSupplyRaw: total.toString(),
    mintable,
    adminAddress,
    adminRenounced: adminAddress === null,
    jettonContent,
    jettonWalletCode,
  };
}

const SINGLE_ADDRESS_GETTERS = ['get_jetton_wallet_address', 'get_ticket_address', 'get_wallet_address'];

/** 统一入口：按 getter 名解析 runGetMethod 返回的 stack。 */
export function decodeGetterResult(methodName, stack) {
  switch (methodName) {
    case 'get_protocol_state': return decodeGetProtocolStateStack(stack);
    case 'get_round': return decodeGetRoundStack(stack);
    case 'get_reward_preview': return decodeGetRewardPreviewStack(stack);
    case 'get_pool_schedule': return decodeGetPoolScheduleStack(stack);
    case 'get_reward_pool_budget': return decodeGetRewardPoolBudgetStack(stack);
    case 'get_governance_config': return decodeGetGovernanceConfigStack(stack);
    case 'get_failed_payout': return decodeGetFailedPayoutStack(stack);
    case 'get_pending_ticket_confirm': return decodeGetPendingTicketConfirmStack(stack);
    case 'get_pending_deposit': return decodeGetPendingDepositStack(stack);
    case 'get_pending_role_update': return decodeGetPendingRoleUpdateStack(stack);
    case 'get_ticket_data': return decodeGetTicketDataStack(stack);
    case 'get_wallet_data': return decodeGetWalletDataStack(stack);
    case 'get_jetton_data': return decodeGetJettonDataStack(stack);
    case 'get_total_supply': {
      if (!Array.isArray(stack) || stack.length !== 1) fail('get_total_supply: expected 1 stack slot');
      return parseUnsignedRaw(stack[0], 128, 'get_total_supply');
    }
    default: {
      if (SINGLE_ADDRESS_GETTERS.includes(methodName)) {
        if (!Array.isArray(stack) || stack.length !== 1) fail(`${methodName}: expected 1 stack slot`);
        return parseAddressRaw(stack[0], methodName);
      }
      fail(`unknown getter ${methodName}`);
    }
  }
}

/** 检查一个地址字符串是否为合法内部地址（供操作层复用）。 */
export function isValidTonAddress(address) {
  return Boolean(parseTonAddress(address));
}

/** The API uses decimal strings for raw amounts, and safe integer seconds for timestamps. */
export function roundFromV175Stack(stack) {
  const view = decodeGetRoundStack(stack);
  const result = {};
  for (const [key, value] of Object.entries(view)) {
    result[key] = typeof value === 'bigint' ? value.toString() : value;
  }
  return {
    ...result, stakeOpenAt: Number(view.stakeOpenAt), stakeCloseAt: Number(view.stakeCloseAt),
    settledAt: Number(view.settledAt), totalWeightRaw: result.totalStakeRaw,
    candleHash: '0x' + view.candleHash.toString(16).padStart(64, '0'),
    lockedSlices: 0, unlockedSlices: 0, burnedSlices: 0,
  };
}
