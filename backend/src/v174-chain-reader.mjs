// A9 协议 v17.4 C 真实链上读链器（兼容 Cloudflare Workerd 与 Node.js，零外部依赖）。
// 严格核验网络身份、主链区块一致性、合约代码哈希、977 位主控存储与 953 位票据 StateInit，
// 任何缺值、限流、超时、过期、区块漂移或指纹冲突一律 fail-closed，绝不造假 0 或回退本地夹具。

import { V175_CODE, V175_ROUND_CONTROLLER_VERSION } from './v175/constants.mjs';
import { addressKey, formatTonAddress, normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { cellFromBits, parseBoc, serializeBoc } from './ton-cell.mjs';
import { decodePoolViews, validStakeTranche } from './v174-pool.mjs';
import { decodeTicket, quoteTicket } from './v174-ticket.mjs';

export const V174_RC_CODE_HASH = '76ca722edee8cfbb4107d42853345de9330352b0deab6d672694c0ead5ccebae';
export const V174_TICKET_CODE_HASH = '1ee238d2a4285bd144587705e6fafffbdd42596b9b53c6c6b865700271ddf627';
export const V174_MASTER_CODE_HASH = '9c96bcd4b9ee299c85b08f45a534944638e49b4c26b03362e3f54cd8dcfb964f';
export const V174_WALLET_CODE_HASH = '5bc8812282d5b03971a6b8452f13c390c9acde55ca51c4061f1b1c2e56720d9a';
export const V174_TICKET_CODE_DEPTH = 6;
export const V174_TICKET_STORAGE_BITS = 953;
export const V174_CONTROLLER_STORAGE_BITS = 977;
export const V174_SCHEDULED_ROUNDS = 2435;
export const V174_SERVICE_VERSION = '17.4.0';

export const TON_CHAIN_IDENTITIES = Object.freeze({
  mainnet: Object.freeze({
    chainId: -239,
    initRootHash: 'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk=',
  }),
  testnet: Object.freeze({
    chainId: -3,
    initRootHash: 'gj+B8wb/AmlPk1z1AhVI484rhrUpgSr2oSFIh56VoSg=',
    initFileHash: 'Z+IKwYS54DmmJmesw/nAD5DzWadnOCMzee+kdgSYDOg=',
  }),
});

export const V174_TIMING_PROFILES = Object.freeze({
  regular: Object.freeze({
    stakeDurationSeconds: 86400,
    earlyWindowSeconds: 21600,
    observationSeconds: 43200,
    candleCount: 12,
    minQualifiedCandles: 8,
    abortTimeoutSeconds: 604800,
    vestingSeconds: 1209600,
  }),
  fast: Object.freeze({
    stakeDurationSeconds: 120,
    earlyWindowSeconds: 30,
    observationSeconds: 60,
    candleCount: 12,
    minQualifiedCandles: 8,
    abortTimeoutSeconds: 120,
    vestingSeconds: 600,
  }),
});

const REWARD_POOL_LIMIT_RAW = 7_000_000_000_000_000_000n;
const TOTAL_SUPPLY_RAW = 10_000_000_000_000_000_000n;
const BPS = 10_000n;
const V174_ROUND_BITS = Object.freeze([8, 128, 128, 64, 64, 64, 128, 128, 128, 8, 256, 16, 32, 32, 128, 32]);
const STATUS_NAMES = Object.freeze(['UNOPENED', 'ACTIVE', 'SUCCEEDED', 'FAILED', 'ABORTED']);

export class V174ChainReadError extends Error {
  constructor(code, message, { retryable = true, detail = null } = {}) {
    super(message);
    this.name = 'V174ChainReadError';
    this.code = code;
    this.retryable = retryable;
    this.detail = detail;
  }
}

function fail(code, message, opts = {}) {
  throw new V174ChainReadError(code, message, opts);
}

function assertBasechainRaw(value, field) {
  const normalized = normalizeTonAddress(value);
  if (!normalized || !/^0:[0-9a-f]{64}$/.test(normalized)) {
    fail('INVALID_ADDRESS', `非法 basechain 地址: ${field}`, { retryable: false });
  }
  return normalized;
}

function assertRoundId(roundId) {
  const n = typeof roundId === 'number' ? roundId : Number(roundId);
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) {
    fail('INVALID_ROUND_ID', `非法轮次编号: ${String(roundId)}`, { retryable: false });
  }
  return n;
}

function addressBits(rawAddr) {
  return '10000000000' + BigInt('0x' + rawAddr.slice(2)).toString(2).padStart(256, '0');
}

function readStdAddress(cell, offset) {
  if (!cell || cell.bits < offset + 267) return null;
  if (cell.readBits(offset, 2) !== 2n || cell.readBits(offset + 2, 1) !== 0n) return null;
  let wc = Number(cell.readBits(offset + 3, 8));
  if (wc > 127) wc -= 256;
  if (wc !== 0) return null;
  const hash = cell.readBits(offset + 11, 256).toString(16).padStart(64, '0');
  return `0:${hash}`;
}

function parseSingleRootCell(boc, label) {
  if (typeof boc !== 'string' || !boc.trim()) {
    fail('INVALID_BOC', `${label} 缺少有效 BoC`);
  }
  let roots;
  try {
    roots = parseBoc(boc);
  } catch {
    fail('INVALID_BOC', `${label} BoC 解析失败`);
  }
  if (!Array.isArray(roots) || roots.length !== 1 || roots[0].exotic) {
    fail('INVALID_BOC', `${label} 必须为单根普通 Cell`);
  }
  return roots[0];
}

function parseStackNum(item, bits, label) {
  if (!Array.isArray(item) || item.length !== 2 || item[0] !== 'num' || typeof item[1] !== 'string') {
    fail('INVALID_STACK', `${label} 不是合法 TVM 数值项`);
  }
  const raw = item[1].trim();
  if (!/^(?:0[xX][0-9a-fA-F]{1,64}|0|[1-9]\d{0,77})$/.test(raw)) {
    fail('INVALID_STACK', `${label} 非法无符号整数格式`);
  }
  const value = BigInt(raw);
  if (value < 0n || value >= (1n << BigInt(bits))) {
    fail('INVALID_STACK', `${label} 超出 uint${bits} 范围`);
  }
  return value;
}

function parseStackBool(item, label) {
  if (!Array.isArray(item) || item.length !== 2 || item[0] !== 'num' || typeof item[1] !== 'string') {
    fail('INVALID_STACK', `${label} 不是合法 TVM 布尔项`);
  }
  const raw = item[1].trim().toLowerCase();
  if (raw === '-1' || raw === '-0x1') return true;
  if (raw === '0' || raw === '0x0') return false;
  fail('INVALID_STACK', `${label} 非法 TVM 布尔值: ${raw}`);
}

function parseStackAddress(item, label) {
  if (!Array.isArray(item) || item.length !== 2 || (item[0] !== 'slice' && item[0] !== 'cell')
      || typeof item[1]?.bytes !== 'string') {
    fail('INVALID_STACK', `${label} 不是合法地址栈项`);
  }
  const cell = parseSingleRootCell(item[1].bytes, label);
  if (cell.bits !== 267 || cell.refs.length !== 0) {
    fail('INVALID_STACK', `${label} 地址 Cell 位宽必须为 267 且无引用`);
  }
  const addr = readStdAddress(cell, 0);
  if (!addr) fail('INVALID_STACK', `${label} 必须为 basechain 标准地址`);
  return addr;
}

function isValidBlockHash(value) {
  return typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value) && !/^A{43}=$/.test(value);
}

/** 校验合约 code BoC 的 TVM 根哈希是否精确匹配预期指纹。 */
export async function verifyV174CodeHash(codeBoc, expectedHash, label = 'contract') {
  const root = parseSingleRootCell(codeBoc, `${label}.code`);
  const actual = await root.hashHex();
  if (actual !== expectedHash) {
    fail('CODE_HASH_MISMATCH', `${label} 代码哈希不匹配: expected=${expectedHash}, actual=${actual}`, {
      retryable: false,
      detail: { label, expectedHash, actualHash: actual },
    });
  }
  return actual;
}

/**
 * 推导 v17.4 C 953 位初始 TicketStorage 的确定性 StateInit 票据地址（workchain=0）。
 * 严格使用 953 位布局（拒绝旧 955/961 位），与 ops/v174/codec.mjs 与合约 calcTicketAddress 逐字节一致。
 */
export async function deriveV174TicketAddress({ rc, owner, roundId }) {
  const rcRaw = assertBasechainRaw(rc, 'rc');
  const ownerRaw = assertBasechainRaw(owner, 'owner');
  const id = assertRoundId(roundId);
  if (rcRaw === ownerRaw) {
    fail('INVALID_TICKET_IDENTITY', '主控地址与票据所有者地址不能相同', { retryable: false });
  }
  const initBits = addressBits(rcRaw)
    + addressBits(ownerRaw)
    + id.toString(2).padStart(32, '0')
    + '0'.repeat(128 + 128 + 1 + 128 + 2);
  if (initBits.length !== V174_TICKET_STORAGE_BITS) {
    fail('INVALID_TICKET_LAYOUT', `票据初始位宽异常: ${initBits.length}`, { retryable: false });
  }
  const dataCell = cellFromBits(initBits);
  const codeRef = {
    depth: () => V174_TICKET_CODE_DEPTH,
    hash: () => Uint8Array.from(V174_TICKET_CODE_HASH.match(/../g), (byte) => parseInt(byte, 16)),
  };
  const stateInit = cellFromBits('00110', [codeRef, dataCell]);
  return `0:${await stateInit.hashHex()}`;
}

/** 严格解码 953 位活跃 StakeTicket 存储 Cell（拒绝旧 955/961 位布局）。 */
export function decodeV174TicketStorage(dataBoc, expected = {}) {
  const cell = parseSingleRootCell(dataBoc, 'ticket.data');
  if (cell.bits !== V174_TICKET_STORAGE_BITS || cell.refs.length !== 0) {
    fail('LEGACY_OR_INVALID_TICKET_LAYOUT', `票据存储位宽必须为 ${V174_TICKET_STORAGE_BITS} 位且无引用，实际=${cell.bits}`, {
      retryable: false,
      detail: { bits: cell.bits, refs: cell.refs.length },
    });
  }
  const rc = readStdAddress(cell, 0);
  const owner = readStdAddress(cell, 267);
  if (!rc || !owner) fail('INVALID_TICKET_STORAGE', '票据存储中的主控或用户地址非法', { retryable: false });
  const roundId = Number(cell.readBits(534, 32));
  const earlyAmountRaw = cell.readBits(566, 128);
  const lateAmountRaw = cell.readBits(694, 128);
  const principalDone = cell.readBits(822, 1) === 1n;
  const rewardClaimedRaw = cell.readBits(823, 128);
  const exited = cell.readBits(951, 1) === 1n;
  const pending = cell.readBits(952, 1) === 1n;
  const amountRaw = earlyAmountRaw + lateAmountRaw;
  const tuple = [rc, owner, roundId, amountRaw, earlyAmountRaw, lateAmountRaw, principalDone, rewardClaimedRaw, exited, pending];
  let decoded;
  try {
    decoded = decodeTicket(tuple);
  } catch (e) {
    fail('INVALID_TICKET_DATA', e?.message || '10 字段票据校验失败', { retryable: false });
  }
  if (expected.rc && decoded.rc !== assertBasechainRaw(expected.rc, 'expected.rc')) {
    fail('TICKET_IDENTITY_MISMATCH', '票据主控地址不匹配', { retryable: false });
  }
  if (expected.owner && decoded.owner !== assertBasechainRaw(expected.owner, 'expected.owner')) {
    fail('TICKET_IDENTITY_MISMATCH', '票据所有者地址不匹配', { retryable: false });
  }
  if (expected.roundId !== undefined && decoded.roundId !== assertRoundId(expected.roundId)) {
    fail('TICKET_IDENTITY_MISMATCH', '票据轮次编号不匹配', { retryable: false });
  }
  return { decoded, tuple };
}

/** 严格解码 TonCenter v2 10 字段 get_ticket_data 栈。 */
export function decodeV174TicketStack(stack, expected = {}) {
  if (!Array.isArray(stack) || stack.length !== 10) {
    fail('UNSUPPORTED_TICKET_LAYOUT', `v17.4 C get_ticket_data 必须返回 10 字段，实际=${stack?.length ?? 0}`, {
      retryable: false,
      detail: { length: stack?.length ?? 0 },
    });
  }
  const rc = parseStackAddress(stack[0], 'ticket.rc');
  const owner = parseStackAddress(stack[1], 'ticket.owner');
  const roundId = Number(parseStackNum(stack[2], 32, 'ticket.roundId'));
  const amountRaw = parseStackNum(stack[3], 128, 'ticket.amountRaw');
  const earlyAmountRaw = parseStackNum(stack[4], 128, 'ticket.earlyAmountRaw');
  const lateAmountRaw = parseStackNum(stack[5], 128, 'ticket.lateAmountRaw');
  const principalDone = parseStackBool(stack[6], 'ticket.principalDone');
  const rewardClaimedRaw = parseStackNum(stack[7], 128, 'ticket.rewardClaimedRaw');
  const exited = parseStackBool(stack[8], 'ticket.exited');
  const pending = parseStackBool(stack[9], 'ticket.pending');

  const tuple = [rc, owner, roundId, amountRaw, earlyAmountRaw, lateAmountRaw, principalDone, rewardClaimedRaw, exited, pending];
  let decoded;
  try {
    decoded = decodeTicket(tuple);
  } catch (e) {
    fail('INVALID_TICKET_DATA', e?.message || '10 字段票据语义校验失败', { retryable: false });
  }
  if (expected.rc && decoded.rc !== assertBasechainRaw(expected.rc, 'expected.rc')) {
    fail('TICKET_IDENTITY_MISMATCH', '票据主控地址不匹配', { retryable: false });
  }
  if (expected.owner && decoded.owner !== assertBasechainRaw(expected.owner, 'expected.owner')) {
    fail('TICKET_IDENTITY_MISMATCH', '票据所有者地址不匹配', { retryable: false });
  }
  if (expected.roundId !== undefined && decoded.roundId !== assertRoundId(expected.roundId)) {
    fail('TICKET_IDENTITY_MISMATCH', '票据轮次编号不匹配', { retryable: false });
  }
  return { decoded, tuple };
}

/** 严格解码 5 字段 get_pool_schedule 栈。 */
export function decodeV174PoolScheduleStack(stack) {
  if (!Array.isArray(stack) || stack.length !== 5) {
    fail('INVALID_POOL_SCHEDULE', `get_pool_schedule 必须返回 5 字段，实际=${stack?.length ?? 0}`);
  }
  const scheduledRounds = Number(parseStackNum(stack[0], 16, 'schedule.scheduledRounds'));
  const scheduledSettled = Number(parseStackNum(stack[1], 16, 'schedule.scheduledSettled'));
  const remainingSlots = Number(parseStackNum(stack[2], 16, 'schedule.remainingSlots'));
  const roundActive = parseStackBool(stack[3], 'schedule.roundActive');
  const carryOnly = parseStackBool(stack[4], 'schedule.carryOnly');
  if (scheduledRounds !== V174_SCHEDULED_ROUNDS || scheduledSettled + remainingSlots !== V174_SCHEDULED_ROUNDS) {
    fail('INVALID_POOL_SCHEDULE', 'get_pool_schedule 槽位总数与剩余槽位不自洽', { retryable: false });
  }
  return {
    scheduledRounds,
    scheduledSettled,
    remainingSlots,
    roundActive,
    carryOnly,
    tuple: [scheduledRounds, scheduledSettled, remainingSlots, roundActive, carryOnly],
  };
}

/** 严格解码 4 字段 get_reward_pool_budget 栈。 */
export function decodeV174RewardPoolBudgetStack(stack) {
  if (!Array.isArray(stack) || stack.length !== 4) {
    fail('INVALID_POOL_BUDGET', `get_reward_pool_budget 必须返回 4 字段，实际=${stack?.length ?? 0}`);
  }
  const rewardFundedRaw = parseStackNum(stack[0], 128, 'budget.rewardFundedRaw');
  const teamFundedRaw = parseStackNum(stack[1], 128, 'budget.teamFundedRaw');
  const baseRaw = parseStackNum(stack[2], 128, 'budget.baseRaw');
  const budgetCarryRaw = parseStackNum(stack[3], 128, 'budget.budgetCarryRaw');
  return {
    rewardFundedRaw: rewardFundedRaw.toString(),
    teamFundedRaw: teamFundedRaw.toString(),
    baseRaw: baseRaw.toString(),
    budgetCarryRaw: budgetCarryRaw.toString(),
    tuple: [rewardFundedRaw, teamFundedRaw, baseRaw, budgetCarryRaw],
  };
}

/** 严格解码 4 字段 get_reward_preview 栈。 */
export function decodeV174RewardPreviewStack(stack) {
  if (!Array.isArray(stack) || stack.length !== 4) {
    fail('INVALID_REWARD_PREVIEW', `get_reward_preview 必须返回 4 字段，实际=${stack?.length ?? 0}`);
  }
  const tuple = [
    parseStackNum(stack[0], 128, 'preview.totalRewardRaw'),
    parseStackNum(stack[1], 128, 'preview.immediateRaw'),
    parseStackNum(stack[2], 128, 'preview.lockedRaw'),
    parseStackNum(stack[3], 128, 'preview.unlockedLockedRaw'),
  ];
  return {
    totalRewardRaw: tuple[0].toString(),
    immediateRaw: tuple[1].toString(),
    lockedRaw: tuple[2].toString(),
    unlockedLockedRaw: tuple[3].toString(),
    tuple,
  };
}

/** 严格解码 16 字段 v17.4 C get_round 栈。 */
export function decodeV174RoundStack(stack) {
  if (!Array.isArray(stack) || stack.length !== V174_ROUND_BITS.length) {
    fail('INVALID_ROUND_STACK', `get_round 必须返回 16 字段，实际=${stack?.length ?? 0}`);
  }
  const values = V174_ROUND_BITS.map((bits, idx) => parseStackNum(stack[idx], bits, `round[${idx}]`));
  const status = Number(values[0]);
  if (status > 4) fail('INVALID_ROUND_STACK', `未知轮次状态码: ${status}`, { retryable: false });
  if (values[7] > values[6]) fail('INVALID_ROUND_STACK', 'earlyStakeRaw 大于 totalStakeRaw', { retryable: false });
  return {
    status,
    targetPriceUsdE8: values[1].toString(),
    twap24hUsdE8: values[2].toString(),
    stakeOpenAt: Number(values[3]),
    stakeCloseAt: Number(values[4]),
    settledAt: Number(values[5]),
    totalStakeRaw: values[6].toString(),
    earlyStakeRaw: values[7].toString(),
    totalWeightRaw: values[6].toString(),
    rewardBudgetRaw: values[8].toString(),
    qualifiedCandles: Number(values[9]),
    candleHash: `0x${values[10].toString(16).padStart(64, '0')}`,
    immediateBps: Number(values[11]),
    vestingSeconds: Number(values[12]),
    earlyWindowSeconds: Number(values[13]),
    lockedSlices: 0,
    unlockedSlices: 0,
    burnedSlices: 0,
    lockedTotalRaw: values[14].toString(),
    stakeCount: Number(values[15]),
  };
}

// HashmapE(uint32, RoundData) 解码（匹配 v17.4 C 432 位 RoundMeta：candleHash(256) + immediateBps(16) + stakeCount(32) + baseRewardRaw(128)）。
function findRoundInDict(rootCell, roundId, e1) {
  if (!rootCell) return null;
  let cell = rootCell;
  const path = roundId.toString(2).padStart(32, '0');
  let used = 0;
  while (true) {
    if (!cell || cell.exotic || used > 32) fail('INVALID_ROUNDS_DICT', '轮次字典节点异常', { retryable: false });
    let pos = 0;
    const read = (n) => {
      if (pos + n > cell.bits) fail('INVALID_ROUNDS_DICT', '轮次字典标签越界', { retryable: false });
      const v = Number(cell.readBits(pos, n));
      pos += n;
      return v;
    };
    const width = 32 - used;
    let length = 0;
    let same;
    if (read(1) === 0) {
      while (read(1) === 1) {
        length += 1;
        if (length > width) fail('INVALID_ROUNDS_DICT', 'short label 越界', { retryable: false });
      }
    } else {
      if (read(1) === 1) same = read(1);
      const lenBits = Math.ceil(Math.log2(width + 1));
      length = read(lenBits);
    }
    if (length > width) fail('INVALID_ROUNDS_DICT', 'label 长度超出剩余宽度', { retryable: false });
    for (let i = 0; i < length; i += 1) {
      const bit = same !== undefined ? same : read(1);
      if (bit !== Number(path[used])) return null;
      used += 1;
    }
    if (used === 32) {
      if (cell.bits !== pos + 848 || cell.refs.length !== 1) {
        fail('INVALID_ROUNDS_DICT', `RoundData 位宽异常: bits=${cell.bits - pos}, refs=${cell.refs.length}`, { retryable: false });
      }
      const readFields = (c, start, widths) => {
        let cursor = start;
        return widths.map((w) => {
          const val = c.readBits(cursor, w);
          cursor += w;
          return val;
        });
      };
      const data = readFields(cell, pos, [8, 128, 128, 64, 64, 64, 128, 128, 128, 8]);
      const metaCell = cell.refs[0];
      if (!metaCell || metaCell.exotic || metaCell.bits !== (e1 ? 496 : 432) || metaCell.refs.length !== 0) {
        fail('INVALID_ROUNDS_DICT', `RoundMeta 必须为 ${e1 ? 496 : 432} 位 0 引用，实际=${metaCell?.bits}`, { retryable: false });
      }
      const meta = readFields(metaCell, 0, e1 ? [256, 16, 32, 128, 32, 32] : [256, 16, 32, 128]);
      return { data, meta };
    }
    if (cell.bits !== pos || cell.refs.length !== 2) {
      fail('INVALID_ROUNDS_DICT', '字典分支节点格式异常', { retryable: false });
    }
    cell = cell.refs[Number(path[used])];
    used += 1;
  }
}

/**
 * 严格解码 v17.4 C 主控 977 位存储（支持 TonCenter /getAddressInformation 与 Tonhub v4 同一区块直读）。
 * 同时校验 ProtocolConfig(801 位)、ProtocolTiming(208 位)、内嵌代码哈希与 decodePoolViews 三元组一致性。
 */
export const decodeV174ControllerStorage = (boc, options) => decodeControllerStorage(boc, options, false);
export const decodeV175ControllerStorage = (boc, options) => decodeControllerStorage(boc, options, true);

async function decodeControllerStorage(dataBoc, { expectedMaster = null, expectedTiming = null, nowSec = null } = {}, e1) {
  const state = parseSingleRootCell(dataBoc, 'controller.data');
  const hasRounds = state.readBits(0, 1) === 1n;
  const width = e1 ? 978 : V174_CONTROLLER_STORAGE_BITS;
  const hasPending = e1 && state.bits === width && state.readBits(961, 1) === 1n;
  const expectedRefs = (hasRounds ? 3 : 2) + Number(hasPending);
  if (state.bits !== width || state.refs.length !== expectedRefs) {
    fail('LEGACY_OR_INVALID_CONTROLLER_LAYOUT', `主控存储必须为 ${width} 位 ${expectedRefs} 引用，实际=${state.bits} 位 ${state.refs.length} 引用`, {
      retryable: false,
    });
  }
  const readWidths = (cell, start, widths) => {
    let offset = start;
    return widths.map((w) => {
      const val = cell.readBits(offset, w);
      offset += w;
      return val;
    });
  };
  const protoValues = readWidths(state, 1, [32, 32, 128, 128, 128, 128, 64, 64, 128, 128]);
  const scheduledSettled = Number(state.readBits(e1 ? 962 : 961, 16));
  const currentRoundId = Number(protoValues[0]);
  if ((currentRoundId > 0) !== hasRounds) {
    fail('INVALID_CONTROLLER_STORAGE', 'currentRoundId 与 rounds 字典存在标志矛盾', { retryable: false });
  }

  const config = state.refs[0];
  if (!config || config.exotic || config.bits !== 801 || config.refs.length !== 3) {
    fail('INVALID_CONTROLLER_STORAGE', 'ProtocolConfig 必须为 801 位 3 引用', { retryable: false });
  }
  const keeper = readStdAddress(config, 0);
  const roundOpener = readStdAddress(config, 267);
  const jettonMaster = readStdAddress(config, 534);
  if (!keeper || !roundOpener || !jettonMaster) {
    fail('INVALID_CONTROLLER_STORAGE', 'ProtocolConfig 地址字段非法', { retryable: false });
  }
  if (expectedMaster && jettonMaster !== assertBasechainRaw(expectedMaster, 'expectedMaster')) {
    fail('MASTER_MISMATCH', '主控配置中的 JettonMaster 与预期不匹配', { retryable: false });
  }

  const [econCell, timingCell, codesCell] = config.refs;
  let economics;
  if (e1) {
    if (!econCell || econCell.exotic || econCell.bits !== 523 || econCell.refs.length) {
      fail('INVALID_CONTROLLER_STORAGE', 'ProtocolEcon 必须为 523 位 0 引用', { retryable: false });
    }
    const teamWallet = readStdAddress(econCell, 0);
    if (!teamWallet) fail('INVALID_CONTROLLER_STORAGE', 'ProtocolEcon 团队钱包地址非法');
    economics = { teamWallet, p0UsdE8: econCell.readBits(267, 128), minStakeRaw: econCell.readBits(395, 128) };
  }
  if (!timingCell || timingCell.exotic || timingCell.bits !== 208 || timingCell.refs.length !== 0) {
    fail('INVALID_CONTROLLER_STORAGE', 'ProtocolTiming 必须为 208 位 0 引用', { retryable: false });
  }
  const [
    stakeDurationSeconds,
    earlyWindowSeconds,
    observationSeconds,
    candleCount,
    minQualifiedCandles,
    abortTimeoutSeconds,
    vestingSeconds,
    roleTimelockSeconds,
  ] = readWidths(timingCell, 0, [32, 32, 32, 8, 8, 32, 32, 32]).map(Number);

  const timing = {
    stakeDurationSeconds,
    earlyWindowSeconds,
    observationSeconds,
    candleCount,
    minQualifiedCandles,
    abortTimeoutSeconds,
    vestingSeconds,
    roleTimelockSeconds,
  };
  if (expectedTiming) {
    for (const [key, val] of Object.entries(expectedTiming)) {
      if (timing[key] !== Number(val)) {
        fail('TIMING_MISMATCH', `合约时序参数 ${key} 不匹配: expected=${val}, actual=${timing[key]}`, { retryable: false });
      }
    }
  }

  if (!codesCell || codesCell.exotic || codesCell.bits !== 0 || codesCell.refs.length !== 2) {
    fail('INVALID_CONTROLLER_STORAGE', 'ProtocolCodes 必须为 0 位 2 引用', { retryable: false });
  }
  const [embeddedWalletHash, embeddedTicketHash] = await Promise.all([
    codesCell.refs[0].hashHex(),
    codesCell.refs[1].hashHex(),
  ]);
  if (embeddedWalletHash !== (e1 ? V175_CODE.jettonWallet : V174_WALLET_CODE_HASH)
      || embeddedTicketHash !== (e1 ? V175_CODE.stakeTicket : V174_TICKET_CODE_HASH)) {
    fail('CODE_HASH_MISMATCH', '主控内嵌 JettonWallet 或 StakeTicket 代码哈希不匹配', { retryable: false });
  }

  const roundsDict = hasRounds ? state.refs[1] : null;
  const auxCell = state.refs[hasRounds ? 2 : 1];
  const auxBits = e1 ? 559 : 558;
  if (!auxCell || auxCell.exotic || auxCell.bits !== auxBits || (e1 &&
      auxCell.refs.length !== [555, 556, 557, 558].filter(i => auxCell.readBits(i, 1) === 1n).length)) {
    fail('INVALID_CONTROLLER_STORAGE', `ProtocolAux 必须为 ${auxBits} 位，实际=${auxCell?.bits}`, { retryable: false });
  }
  const rewardFundedRaw = auxCell.readBits(0, 128);
  const teamFundedRaw = auxCell.readBits(128, 128);
  const treasury = readStdAddress(auxCell, 256);
  if (!treasury) fail('INVALID_CONTROLLER_STORAGE', 'ProtocolAux treasury 地址非法', { retryable: false });

  const decodeRoundEntry = (roundId) => {
    const id = assertRoundId(roundId);
    const found = findRoundInDict(roundsDict, id, e1);
    if (!found) {
      if (id <= currentRoundId) fail('MISSING_HISTORICAL_ROUND', `历史轮次 #${id} 缺失`, { retryable: false });
      return null;
    }
    const { data, meta } = found;
    const status = Number(data[0]);
    if (e1 && (status < 1 || status > 4 || data[7] > data[6] || meta[1] > 10000n ||
        meta[4] > meta[5] || (meta[4] > 0n && (status !== 1 || id !== currentRoundId)) ||
        data.slice(3, 6).some(value => value > BigInt(Number.MAX_SAFE_INTEGER)))) {
      fail('INVALID_ROUNDS_DICT', '轮次金额、时间或入金进度不一致');
    }
    const rewardBudgetRaw = data[8];
    const immediateBps = Number(meta[1]);
    const lockedTotalRaw = status === 2
      ? rewardBudgetRaw - (rewardBudgetRaw * BigInt(immediateBps)) / BPS
      : 0n;
    return {
      roundId: id,
      status,
      targetPriceUsdE8: data[1].toString(),
      twap24hUsdE8: data[2].toString(),
      stakeOpenAt: Number(data[3]),
      stakeCloseAt: Number(data[4]),
      settledAt: Number(data[5]),
      totalStakeRaw: data[6].toString(),
      earlyStakeRaw: data[7].toString(),
      totalWeightRaw: data[6].toString(),
      rewardBudgetRaw: rewardBudgetRaw.toString(),
      qualifiedCandles: Number(data[9]),
      candleHash: `0x${meta[0].toString(16).padStart(64, '0')}`,
      immediateBps,
      vestingSeconds,
      earlyWindowSeconds,
      lockedSlices: 0,
      unlockedSlices: 0,
      burnedSlices: 0,
      lockedTotalRaw: lockedTotalRaw.toString(),
      stakeCount: Number(meta[2]),
      baseRewardRaw: meta[3].toString(),
      ...(e1 ? { pendingDeposits: Number(meta[4]) } : {}),
    };
  };

  const currentRound = currentRoundId > 0 ? decodeRoundEntry(currentRoundId) : null;
  if (e1 && Boolean(currentRound?.pendingDeposits) !== hasPending) {
    fail('INVALID_CONTROLLER_STORAGE', '待确认入金计数与字典存在标志不一致');
  }
  const roundActive = Boolean(currentRound && currentRound.status === 1);
  const remainingSlots = V174_SCHEDULED_ROUNDS - scheduledSettled;
  const endAt = protoValues[7];
  const carryOnly = remainingSlots === 0 && endAt === 0n;
  const scheduleTuple = [V174_SCHEDULED_ROUNDS, scheduledSettled, remainingSlots, roundActive, carryOnly];

  let baseRaw;
  let budgetCarryRaw;
  if (roundActive) {
    baseRaw = BigInt(currentRound.baseRewardRaw);
    budgetCarryRaw = BigInt(currentRound.rewardBudgetRaw) - baseRaw;
  } else {
    baseRaw = remainingSlots > 0 ? protoValues[2] / BigInt(remainingSlots) : 0n;
    budgetCarryRaw = protoValues[3];
  }
  const budgetTuple = [rewardFundedRaw, teamFundedRaw, baseRaw, budgetCarryRaw];

  let pool;
  try {
    pool = decodePoolViews({ schedule: scheduleTuple, budget: budgetTuple, protocol: protoValues });
  } catch (e) {
    fail('INVALID_POOL_VIEWS', e?.message || '奖池视图交叉校验失败', { retryable: false });
  }
  if (nowSec !== null && (pool.lastSuccessAt > BigInt(nowSec) || pool.endAt > BigInt(nowSec))) {
    fail('INVALID_POOL_TIME', '主控时间戳晚于当前时间', { retryable: false });
  }

  return {
    protocolVersion: e1 ? 'v17.5' : 'v17.4-c',
    serviceVersion: e1 ? V175_ROUND_CONTROLLER_VERSION : V174_SERVICE_VERSION,
    keeper,
    roundOpener,
    jettonMaster,
    treasury,
    ...(e1 ? { economics } : {}),
    ...(e1 ? {
      auxFlags: {
        nextPayoutId: Number(auxCell.readBits(523, 32)),
        pendingRoleUpdate: auxCell.readBits(555, 1) === 1n,
        inFlightPayouts: auxCell.readBits(556, 1) === 1n,
        failedPayouts: auxCell.readBits(557, 1) === 1n,
        pendingTicketConfirms: auxCell.readBits(558, 1) === 1n,
        pendingDepositRecords: hasPending,
      },
    } : {}),
    timing,
    walletCodeCell: codesCell.refs[0],
    ticketCodeCell: codesCell.refs[1],
    protocolState: {
      currentRoundId: pool.currentRoundId,
      successCount: pool.successCount,
      poolRemainingRaw: pool.poolRemainingRaw.toString(),
      carryRaw: pool.carryRaw.toString(),
      teamPoolRemainingRaw: pool.teamPoolRemainingRaw.toString(),
      teamCarryRaw: pool.teamCarryRaw.toString(),
      lastSuccessAt: Number(pool.lastSuccessAt),
      endAt: Number(pool.endAt),
      pendingTeamReleaseRaw: pool.pendingTeamReleaseRaw.toString(),
      pendingBurnRaw: pool.pendingBurnRaw.toString(),
      activeLockedRounds: 0,
      activeLockedRoundsRaw: '0',
    },
    poolSchedule: {
      scheduledRounds: pool.scheduledRounds,
      scheduledSettled: pool.scheduledSettled,
      remainingSlots: pool.remainingSlots,
      roundActive: pool.roundActive,
      carryOnly: pool.carryOnly,
    },
    rewardPoolBudget: {
      rewardFundedRaw: pool.rewardFundedRaw.toString(),
      teamFundedRaw: pool.teamFundedRaw.toString(),
      baseRaw: pool.baseRaw.toString(),
      budgetCarryRaw: pool.budgetCarryRaw.toString(),
      teamBaseRaw: pool.teamBaseRaw.toString(),
    },
    getRound: decodeRoundEntry,
  };
}

/** 校验单轮已结算数据的内部自洽性，返回供 quoteTicket 使用的标准化轮次对象。 */
export function buildVerifiedSettledRound(round, { roundId, ticket, nowSec, timing }) {
  const status = Number(round?.status);
  const passed = status === 2;
  const aborted = status === 4;
  if (!passed && status !== 3 && !aborted) {
    fail('ROUND_NOT_SETTLED', `轮次 #${roundId} 尚未结算 (status=${status})`, { retryable: false });
  }
  const target = BigInt(round.targetPriceUsdE8);
  const twap = BigInt(round.twap24hUsdE8);
  const base = roundId === 1 && twap === 0n ? 116000n : twap;
  if (base <= 0n || target < (base * 13n) / 10n || target > base * 2n) {
    fail('INVALID_ROUND_TARGET', `轮次 #${roundId} 目标价超出合理走廊`, { retryable: false });
  }
  const open = BigInt(round.stakeOpenAt);
  const close = BigInt(round.stakeCloseAt);
  const settledAt = BigInt(round.settledAt);
  const earlyWindow = BigInt(round.earlyWindowSeconds);
  const unlockSeconds = BigInt(round.vestingSeconds);
  if (open <= 0n || settledAt < open || settledAt > BigInt(nowSec)) {
    fail('INVALID_ROUND_TIMING', `轮次 #${roundId} 时间戳不单调或晚于当前时间`, { retryable: false });
  }
  if (timing) {
    const stakeDur = BigInt(timing.stakeDurationSeconds);
    const earlyDur = BigInt(timing.earlyWindowSeconds);
    const obsDur = BigInt(timing.observationSeconds);
    const abortDur = BigInt(timing.abortTimeoutSeconds);
    const vestDur = BigInt(timing.vestingSeconds);
    if (close !== open + stakeDur || earlyWindow !== earlyDur || unlockSeconds !== vestDur) {
      fail('INVALID_ROUND_TIMING', `轮次 #${roundId} 时序与合约配置不一致`, { retryable: false });
    }
    const qualified = BigInt(round.qualifiedCandles);
    const total = BigInt(round.totalStakeRaw);
    if (aborted) {
      if (qualified !== 0n || BigInt(round.candleHash) !== 0n
          || !(total === 0n || settledAt < close || settledAt >= close + obsDur + abortDur)) {
        fail('INVALID_ROUND_ABORT', `轮次 #${roundId} 中止条件不满足`, { retryable: false });
      }
    } else if (settledAt < close + obsDur || qualified > 12n || passed !== (qualified >= 8n)) {
      fail('INVALID_ROUND_OUTCOME', `轮次 #${roundId} 结算达标数与结果矛盾`, { retryable: false });
    }
  }
  const total = BigInt(round.totalStakeRaw);
  const early = BigInt(round.earlyStakeRaw);
  const budget = BigInt(round.rewardBudgetRaw);
  if (ticket) {
    if (early < ticket.earlyAmountRaw || total - early < ticket.lateAmountRaw) {
      fail('ROUND_TICKET_MISMATCH', `轮次 #${roundId} 总锁仓小于票据金额`, { retryable: false });
    }
    if (![ticket.earlyAmountRaw, ticket.lateAmountRaw, early - ticket.earlyAmountRaw, total - early - ticket.lateAmountRaw].every(validStakeTranche)) {
      fail('INVALID_STAKE_TRANCHE', `轮次 #${roundId} 锁仓档位不符合最小锁仓门槛`, { retryable: false });
    }
    if (!(settledAt >= open + earlyWindow || early === total)) {
      fail('INVALID_ROUND_EARLY_SPLIT', `轮次 #${roundId} 早期锁仓拆分与时间矛盾`, { retryable: false });
    }
  }
  if ((budget > 0n) !== (aborted || total > 0n) || budget > REWARD_POOL_LIMIT_RAW || total + budget > TOTAL_SUPPLY_RAW) {
    fail('INVALID_ROUND_BUDGET', `轮次 #${roundId} 奖池预算非法`, { retryable: false });
  }
  const immediateBps = BigInt(round.immediateBps);
  const lockedTotal = BigInt(round.lockedTotalRaw);
  if (immediateBps !== (passed && total > 0n ? 2000n : 0n) || lockedTotal !== (passed ? budget - budget / 5n : 0n)) {
    fail('INVALID_ROUND_REWARD_SPLIT', `轮次 #${roundId} 立即与锁仓拆分不匹配`, { retryable: false });
  }
  return {
    roundId,
    passed,
    aborted,
    settledAt,
    unlockSeconds,
    totalStakedRaw: total,
    rewardRaw: passed ? budget : 0n,
  };
}

/** 计算与合约 get_reward_preview 逐位一致的 4 字段预览元组（供无单独 getter 的同区块直读与交叉比对使用）。 */
export function computeV174RewardPreview(round, stakeAmountRaw, nowSec) {
  const stake = BigInt(stakeAmountRaw);
  if (Number(round.status) !== 2 || stake <= 0n) {
    return [0n, 0n, 0n, 0n];
  }
  const totalStake = BigInt(round.totalStakeRaw);
  const budget = BigInt(round.rewardBudgetRaw);
  if (totalStake <= 0n || budget <= 0n) return [0n, 0n, 0n, 0n];
  const totalRewardRaw = (budget * stake) / totalStake;
  const immediateRaw = totalRewardRaw / 5n;
  const lockedRaw = totalRewardRaw - immediateRaw;
  const elapsed = BigInt(nowSec) - BigInt(round.settledAt);
  const duration = BigInt(round.vestingSeconds);
  let unlockedLockedRaw = 0n;
  if (elapsed > 0n) {
    unlockedLockedRaw = duration === 0n || elapsed >= duration
      ? lockedRaw
      : (lockedRaw * elapsed) / duration;
  }
  return [totalRewardRaw, immediateRaw, lockedRaw, unlockedLockedRaw];
}

/**
 * 独立核验链上钱包到账回执（绝不从合约确认直接推定钱包入账）。
 * 必须全部满足：网络、版本、主控、票据、钱包归属、区块终局、时间单调、发送扣款与收款增量一致且无重复 txHash。
 */
export function verifyV174PayoutReceipts({ binding, round, quote, records, nowSec }) {
  if (!quote || !quote.principalDone || !Array.isArray(records) || !records.length) return null;
  const settledAt = Number(round?.settledAt ?? 0);
  const vestingSeconds = Number(round?.vestingSeconds ?? round?.unlockSeconds ?? 0);
  if (!Number.isSafeInteger(settledAt) || settledAt <= 0 || !Number.isSafeInteger(vestingSeconds) || vestingSeconds < 0) {
    return null;
  }
  const rcKey = addressKey(binding?.rc);
  const ownerKey = addressKey(binding?.owner);
  const ticketKey = addressKey(binding?.ticketAddress);
  if (!rcKey || !ownerKey || !ticketKey) return null;

  const byPayout = new Map();
  const seenTx = new Set();
  for (const row of records) {
    if (!row || typeof row !== 'object') return null;
    if (row.network !== binding.network || row.version !== binding.version) return null;
    if (row.rcCodeHash !== V174_RC_CODE_HASH || row.ticketCodeHash !== V174_TICKET_CODE_HASH) return null;
    if (addressKey(row.rc) !== rcKey || addressKey(row.owner) !== ownerKey || addressKey(row.ticketAddress) !== ticketKey) return null;
    if (Number(row.roundId) !== Number(binding.roundId) || row.status !== 'credited') return null;
    if (typeof row.payoutId !== 'string' || !/^[1-9]\d{0,9}$/.test(row.payoutId) || BigInt(row.payoutId) > 0xffffffffn) return null;
    if (typeof row.txHash !== 'string' || !/^[0-9a-f]{64}$/i.test(row.txHash)) return null;
    if (!Number.isSafeInteger(row.claimAt) || row.claimAt < settledAt || row.claimAt > nowSec) return null;
    if (!Number.isSafeInteger(row.creditedAt) || row.creditedAt < row.claimAt || row.creditedAt > nowSec) return null;
    if (typeof row.amountRaw !== 'string' || !/^[1-9]\d{0,38}$/.test(row.amountRaw)) return null;
    if (row.amountRaw !== row.walletDeltaRaw || row.amountRaw !== row.controllerDebitRaw) return null;
    if (row.finalized === false) return null;

    const txLower = row.txHash.toLowerCase();
    const prev = byPayout.get(row.payoutId);
    if (prev) {
      if (prev.amountRaw !== row.amountRaw || prev.txHash.toLowerCase() !== txLower
          || prev.claimAt !== row.claimAt || prev.creditedAt !== row.creditedAt) return null;
      continue;
    }
    if (seenTx.has(txLower)) return null;
    seenTx.add(txLower);
    byPayout.set(row.payoutId, { ...row, txHash: txLower });
  }

  let cumulativePaid = 0n;
  let lastClaimAt = settledAt;
  const ordered = [...byPayout.values()].sort((a, b) => Number(a.payoutId) - Number(b.payoutId));
  for (const row of ordered) {
    if (row.claimAt < lastClaimAt) return null;
    lastClaimAt = row.claimAt;
    const elapsed = BigInt(Math.min(row.claimAt - settledAt, vestingSeconds));
    const unlockedPart = vestingSeconds === 0
      ? quote.lockedRaw
      : (quote.lockedRaw * elapsed) / BigInt(vestingSeconds);
    const expectedCumulative = quote.refundRaw + quote.immediateRaw + unlockedPart;
    if (expectedCumulative - cumulativePaid !== BigInt(row.amountRaw)) return null;
    cumulativePaid = expectedCumulative;
  }
  const expectedTotal = quote.refundRaw + quote.rewardClaimedRaw;
  return cumulativePaid === expectedTotal ? cumulativePaid.toString() : null;
}

function serializeBigInts(obj) {
  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => [key, typeof value === 'bigint' ? value.toString() : value]),
  );
}

/**
 * 构建带状态核验的标准化票据结果（支持活跃期与已结算期）。
 * 对已结算轮次经 quoteTicket 校验 10 字段票据与 4 字段预览，绝不推断未确认的钱包入账。
 */
export function evaluateV174TicketView({
  protocolVersion = 'v17.4-c',
  decoded,
  tuple,
  ticketAddress,
  round,
  previewTuple = null,
  timing = null,
  nowSec,
  controller,
  network,
  block = null,
  receipts = null,
}) {
  const base = {
    protocolVersion,
    protocolLayout: protocolVersion === 'v17.5' ? 'v17.5-10' : 'v17.4-10',
    network,
    controller,
    roundId: decoded.roundId,
    ticketAddress,
    owner: decoded.owner,
    amountRaw: decoded.amountRaw.toString(),
    earlyAmountRaw: decoded.earlyAmountRaw.toString(),
    lateAmountRaw: decoded.lateAmountRaw.toString(),
    weightRaw: decoded.amountRaw.toString(),
    principalDone: decoded.principalDone,
    rewardClaimedRaw: decoded.rewardClaimedRaw.toString(),
    exited: decoded.exited,
    pending: decoded.pending,
    block,
  };

  if (!round || Number(round.status) === 0) {
    return {
      ...base,
      state: 'unknown',
      reason: 'ROUND_STATE_UNAVAILABLE',
      retryable: true,
      principalRaw: null,
      rewardRaw: null,
      claimableRaw: null,
      lockedRaw: null,
      receivedRaw: null,
    };
  }

  if (Number(round.status) === 1) {
    const closeAt = Number(round.stakeCloseAt || 0);
    if (!Number.isSafeInteger(closeAt) || closeAt <= 0) {
      return {
        ...base,
        state: 'unknown',
        reason: 'INVALID_ACTIVE_ROUND',
        retryable: true,
        principalRaw: null,
        rewardRaw: null,
        claimableRaw: null,
        lockedRaw: null,
        receivedRaw: null,
      };
    }
    const canEarlyExit = !decoded.pending && !decoded.exited && decoded.amountRaw > 0n && nowSec < closeAt;
    const earlyExitRefundRaw = canEarlyExit ? ((decoded.amountRaw * 8500n) / BPS).toString() : '0';
    const earlyExitBurnRaw = canEarlyExit ? (decoded.amountRaw - BigInt(earlyExitRefundRaw)).toString() : '0';
    return {
      ...base,
      state: decoded.pending ? 'pending' : 'active',
      roundState: nowSec < closeAt ? 'STAKING_OPEN' : 'OBSERVING',
      canClaim: false,
      canEarlyExit,
      earlyExitRefundRaw,
      earlyExitBurnRaw,
      principalRaw: decoded.pending ? null : '0',
      rewardRaw: decoded.pending ? null : '0',
      claimableRaw: decoded.pending ? null : '0',
      lockedRaw: decoded.pending ? null : '0',
      receivedRaw: null,
    };
  }

  const settled = buildVerifiedSettledRound(round, { roundId: decoded.roundId, ticket: decoded, nowSec, timing });
  const preview = previewTuple ?? computeV174RewardPreview(round, decoded.amountRaw, nowSec);
  const quote = quoteTicket({ ticket: tuple, preview, round: settled, now: nowSec });
  const serialized = serializeBigInts(quote);
  const receivedRaw = receipts
    ? verifyV174PayoutReceipts({
        binding: {
          network,
          version: '17.4',
          rc: controller,
          owner: decoded.owner,
          roundId: decoded.roundId,
          ticketAddress,
        },
        round,
        quote,
        records: receipts,
        nowSec,
      })
    : null;
  const lockedRemainingRaw = (quote.lockedRaw - quote.unlockedLockedRaw).toString();
  return {
    ...base,
    ...serialized,
    state: quote.pending ? 'pending' : 'ready',
    roundState: Number(round.status) === 2 ? 'SUCCEEDED' : Number(round.status) === 3 ? 'FAILED_PERMANENT' : 'TECHNICAL_ABORTED',
    canClaim: !quote.pending && quote.claimableRaw !== null && quote.claimableRaw > 0n,
    canEarlyExit: false,
    lockedRemainingRaw,
    receivedRaw,
  };
}

// 快照只给完整小计。处理中票据有锁定明细，但不能把其他票据的金额当作整页合计。
export function vaultTicketTotals(tickets, scanComplete) {
  const unavailable = { claimableRaw: null, lockedRaw: null };
  if (!scanComplete) return unavailable;
  let claimable = 0n;
  let locked = 0n;
  for (const ticket of tickets) {
    if (ticket.state === 'active') continue; // 未结算，尚无可领金额和锁定奖金。
    if (ticket.state !== 'ready' || ticket.claimableRaw == null || ticket.lockedRemainingRaw == null) {
      return unavailable;
    }
    claimable += BigInt(ticket.claimableRaw);
    locked += BigInt(ticket.lockedRemainingRaw);
  }
  return { claimableRaw: claimable.toString(), lockedRaw: locked.toString() };
}

/**
 * 真实链上 v17.4 C 读链器：
 * - 支持 TonCenter v2/v3（通过 TonCenterClient 实例）以及 Tonhub v4 同一区块直读；
 * - 核验网络创世哈希、主控合约代码哈希（76ca722e...）、票据代码哈希（1ee238d2...）与 953 位 StateInit；
 * - 缺值、限流、超期、区块漂移或指纹冲突严格 fail-closed，返回待核验状态与重试提示。
 */
export function createV174ChainReader({
  tonCenter = null,
  network = 'testnet',
  roundController,
  jettonMaster = null,
  provider = 'toncenter',
  fetchImpl = globalThis.fetch,
  nowSec = () => Math.floor(Date.now() / 1000),
  maxStaleSec = 60,
  expectedTiming = null,
  v4ApiBase = null,
  timeoutMs = 10000,
} = {}) {
  const net = String(network || '').trim().toLowerCase();
  if (net !== 'testnet' && net !== 'mainnet') {
    fail('INVALID_NETWORK', `v17.4 C 真实读链器仅支持 testnet 或 mainnet，收到: ${network}`, { retryable: false });
  }
  const chainIdentity = TON_CHAIN_IDENTITIES[net];
  const rcRaw = assertBasechainRaw(roundController, 'roundController');
  const jmRaw = jettonMaster ? assertBasechainRaw(jettonMaster, 'jettonMaster') : null;
  const getNowSec = typeof nowSec === 'function' ? nowSec : () => Number(nowSec);
  const fetcher = fetchImpl === globalThis.fetch && typeof globalThis.fetch === 'function'
    ? (...args) => globalThis.fetch(...args)
    : fetchImpl;
  const effectiveV4Base = (v4ApiBase || (net === 'testnet' ? 'https://testnet-v4.tonhubapi.com' : 'https://mainnet-v4.tonhubapi.com')).replace(/\/+$/, '');

  async function fetchV2AddressInfo(address, seqno = null) {
    if (!tonCenter) fail('RPC_UNAVAILABLE', 'TonCenter 客户端未配置');
    const q = new URLSearchParams({ address });
    if (seqno !== null && seqno !== undefined) q.set('seqno', String(seqno));
    const body = await tonCenter._request(`/getAddressInformation?${q.toString()}`, { method: 'GET' });
    const info = body?.result;
    if (!body || body.ok !== true || body.error || !info || typeof info !== 'object') {
      fail('RPC_INVALID_RESPONSE', 'getAddressInformation 返回无效响应');
    }
    return info;
  }

  function assertFreshV2Info(info, expectedBlock = null) {
    const now = getNowSec();
    const b = info?.block_id;
    const syncUtime = Number(info?.sync_utime);
    if (info.suspended === true || info.frozen_hash) {
      fail('ACCOUNT_SUSPENDED_OR_FROZEN', '合约账户处于挂起或冻结状态', { retryable: false });
    }
    if (!Number.isSafeInteger(syncUtime) || syncUtime <= 0 || syncUtime > now + 5 || now - syncUtime > maxStaleSec) {
      fail('STALE_CHAIN_DATA', `链上状态过期或时钟异常 (sync_utime=${syncUtime}, now=${now})`);
    }
    if (!b || b.workchain !== -1 || !Number.isSafeInteger(b.seqno) || b.seqno <= 0
        || !isValidBlockHash(b.root_hash) || !isValidBlockHash(b.file_hash)) {
      fail('INVALID_BLOCK_ID', 'getAddressInformation 缺少有效主链区块标识');
    }
    if (expectedBlock && (b.seqno !== expectedBlock.seqno
        || b.root_hash !== expectedBlock.root_hash || b.file_hash !== expectedBlock.file_hash)) {
      fail('BLOCK_MISMATCH', `跨区块读取冲突: expected=${expectedBlock.seqno}, actual=${b.seqno}`);
    }
    return {
      workchain: b.workchain,
      shard: String(b.shard || ''),
      seqno: b.seqno,
      rootHash: b.root_hash,
      fileHash: b.file_hash,
      syncUtime,
    };
  }

  async function verifyTonCenterNetworkIdentity() {
    if (!tonCenter) fail('RPC_UNAVAILABLE', 'TonCenter 客户端未配置');
    const mc = await tonCenter._request('/getMasterchainInfo', { method: 'GET' });
    if (!mc || mc.ok !== true || mc.result?.init?.workchain !== -1
        || mc.result?.init?.root_hash !== chainIdentity.initRootHash) {
      fail('NETWORK_IDENTITY_MISMATCH', `节点网络指纹与 ${net} 不匹配`, { retryable: false });
    }
    return mc.result;
  }

  async function openTonhubV4Snapshot() {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const getV4 = async (path) => {
      const res = await fetcher(`${effectiveV4Base}/block/${path}`, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'manual',
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      });
      if (!res.ok || res.redirected) {
        try { await res.body?.cancel?.(); } catch {}
        fail('RPC_HTTP_ERROR', `Tonhub v4 HTTP ${res.status} on ${path}`);
      }
      const data = await res.json();
      if (!data || data.ok === false || data.error || data.errors?.length) {
        fail('RPC_INVALID_RESPONSE', `Tonhub v4 返回错误体 on ${path}`);
      }
      return data;
    };
    const latest = await getV4('latest');
    const { init, last: b, now: blockNow } = latest || {};
    if (init?.rootHash !== chainIdentity.initRootHash
        || (chainIdentity.initFileHash && init?.fileHash !== chainIdentity.initFileHash)) {
      fail('NETWORK_IDENTITY_MISMATCH', `Tonhub v4 网络创世哈希与 ${net} 不匹配`, { retryable: false });
    }
    if (!b || b.workchain !== -1 || !Number.isSafeInteger(b.seqno) || b.seqno <= 0
        || !isValidBlockHash(b.rootHash) || !isValidBlockHash(b.fileHash)) {
      fail('INVALID_BLOCK_ID', 'Tonhub v4 最新主链区块标识非法');
    }
    const now = getNowSec();
    if (!Number.isSafeInteger(blockNow) || blockNow > now + 5 || now - blockNow > maxStaleSec) {
      fail('STALE_CHAIN_DATA', `Tonhub v4 区块过期 (blockNow=${blockNow}, now=${now})`);
    }
    const readAccount = async (rawAddress, { allowUninitialized = false } = {}) => {
      const parsed = parseTonAddress(rawAddress);
      if (!parsed || parsed.workchain !== 0) fail('INVALID_ADDRESS', '仅支持 basechain 地址', { retryable: false });
      const friendly = formatTonAddress(0, parsed.hash, { testOnly: net === 'testnet' });
      const { block, account } = await getV4(`${b.seqno}/${friendly}`);
      if (!block || ['workchain', 'shard', 'seqno', 'rootHash', 'fileHash'].some((k) => block[k] !== b[k])) {
        fail('BLOCK_MISMATCH', 'Tonhub v4 账户读取发生区块漂移');
      }
      if (!account || account.error) fail('RPC_INVALID_RESPONSE', 'Tonhub v4 账户数据缺失');
      const stateType = account.state?.type;
      if (allowUninitialized && (stateType === 'uninit' || stateType === 'uninitialized')) {
        return { state: 'uninitialized', balance: account.balance?.coins ?? '0', code: null, data: null };
      }
      if (stateType !== 'active' || typeof account.state?.code !== 'string' || typeof account.state?.data !== 'string') {
        fail('ACCOUNT_NOT_ACTIVE', `Tonhub v4 账户未激活: ${stateType}`);
      }
      return {
        state: 'active',
        balance: typeof account.balance?.coins === 'string' && /^\d+$/.test(account.balance.coins) ? account.balance.coins : null,
        code: account.state.code,
        data: account.state.data,
      };
    };
    return {
      block: { workchain: b.workchain, shard: String(b.shard), seqno: b.seqno, rootHash: b.rootHash, fileHash: b.fileHash, syncUtime: blockNow },
      readAccount,
    };
  }

  /** 验证主控合约身份、区块新鲜度、代码哈希与 977 位存储。 */
  async function verifyController({ requireNetworkCheck = false, seqno = null } = {}) {
    if (provider === 'tonhub-v4') {
      const snap = await openTonhubV4Snapshot();
      const acc = await snap.readAccount(rcRaw);
      await verifyV174CodeHash(acc.code, V174_RC_CODE_HASH, 'RoundController');
      const decoded = await decodeV174ControllerStorage(acc.data, {
        expectedMaster: jmRaw,
        expectedTiming,
        nowSec: getNowSec(),
      });
      return {
        verified: true,
        provider: 'tonhub-v4',
        network: net,
        controller: rcRaw,
        codeHash: V174_RC_CODE_HASH,
        block: snap.block,
        controllerStorage: decoded,
        v4Snapshot: snap,
      };
    }

    if (requireNetworkCheck) await verifyTonCenterNetworkIdentity();
    const info = await fetchV2AddressInfo(rcRaw, seqno);
    if (info.state !== 'active') {
      fail('CONTROLLER_NOT_ACTIVE', `主控合约未激活: ${info.state}`, { retryable: false });
    }
    const block = assertFreshV2Info(info);
    await verifyV174CodeHash(info.code, V174_RC_CODE_HASH, 'RoundController');
    const controllerStorage = info.data
      ? await decodeV174ControllerStorage(info.data, {
          expectedMaster: jmRaw,
          expectedTiming,
          nowSec: getNowSec(),
        })
      : null;
    return {
      verified: true,
      provider: 'toncenter',
      network: net,
      controller: rcRaw,
      codeHash: V174_RC_CODE_HASH,
      block,
      rawBlockId: info.block_id,
      controllerStorage,
    };
  }

  /** 读取并交叉校验主控协议状态、奖池计划（5 字段）与奖池预算（4 字段）。 */
  async function readProtocolAndPool({ verifyNetwork = false } = {}) {
    const ctrl = await verifyController({ requireNetworkCheck: verifyNetwork });
    if (provider === 'tonhub-v4') {
      const s = ctrl.controllerStorage;
      return {
        state: 'ready',
        protocolVersion: 'v17.4-c',
        serviceVersion: V174_SERVICE_VERSION,
        network: net,
        controller: rcRaw,
        codeHash: V174_RC_CODE_HASH,
        codeVerified: true,
        block: ctrl.block,
        timing: s.timing,
        protocolState: s.protocolState,
        poolSchedule: s.poolSchedule,
        rewardPoolBudget: s.rewardPoolBudget,
        controllerStorage: s,
        v4Snapshot: ctrl.v4Snapshot,
      };
    }

    // TonCenter 路径：显式调用三个链上 getter 并经 decodePoolViews 严格交叉校验。
    const [protoStack, scheduleStack, budgetStack] = await Promise.all([
      tonCenter.runGetMethod(rcRaw, 'get_protocol_state'),
      tonCenter.runGetMethod(rcRaw, 'get_pool_schedule'),
      tonCenter.runGetMethod(rcRaw, 'get_reward_pool_budget'),
    ]);
    if (!Array.isArray(protoStack) || protoStack.length !== 10) {
      fail('INVALID_PROTOCOL_STATE', `get_protocol_state 必须返回 10 字段，实际=${protoStack?.length ?? 0}`);
    }
    const protoTuple = [
      parseStackNum(protoStack[0], 32, 'protocol.currentRoundId'),
      parseStackNum(protoStack[1], 32, 'protocol.successCount'),
      parseStackNum(protoStack[2], 128, 'protocol.poolRemainingRaw'),
      parseStackNum(protoStack[3], 128, 'protocol.carryRaw'),
      parseStackNum(protoStack[4], 128, 'protocol.teamPoolRemainingRaw'),
      parseStackNum(protoStack[5], 128, 'protocol.teamCarryRaw'),
      parseStackNum(protoStack[6], 64, 'protocol.lastSuccessAt'),
      parseStackNum(protoStack[7], 64, 'protocol.endAt'),
      parseStackNum(protoStack[8], 128, 'protocol.pendingTeamReleaseRaw'),
      parseStackNum(protoStack[9], 128, 'protocol.pendingBurnRaw'),
    ];
    const schedule = decodeV174PoolScheduleStack(scheduleStack);
    const budget = decodeV174RewardPoolBudgetStack(budgetStack);
    let pool;
    try {
      pool = decodePoolViews({ schedule: schedule.tuple, budget: budget.tuple, protocol: protoTuple });
    } catch (e) {
      fail('INVALID_POOL_VIEWS', e?.message || '奖池三元组交叉校验失败', { retryable: false });
    }
    const now = getNowSec();
    if (pool.lastSuccessAt > BigInt(now) + 5n || pool.endAt > BigInt(now) + 5n) {
      fail('INVALID_POOL_TIME', '链上时间戳晚于当前时间');
    }
    // 若同时读到了 977 位存储，核对关键进度字段完全一致，杜绝节点跨块撕裂。
    if (ctrl.controllerStorage) {
      const s = ctrl.controllerStorage;
      if (s.protocolState.currentRoundId !== pool.currentRoundId
          || s.poolSchedule.scheduledSettled !== pool.scheduledSettled
          || s.protocolState.poolRemainingRaw !== pool.poolRemainingRaw.toString()) {
        fail('STATE_DRIFT_DETECTED', 'getAddressInformation 与 getter 状态跨块不一致');
      }
    }
    return {
      state: 'ready',
      protocolVersion: 'v17.4-c',
      serviceVersion: V174_SERVICE_VERSION,
      network: net,
      controller: rcRaw,
      codeHash: V174_RC_CODE_HASH,
      codeVerified: true,
      block: ctrl.block,
      rawBlockId: ctrl.rawBlockId,
      timing: ctrl.controllerStorage?.timing || expectedTiming || null,
      protocolState: {
        currentRoundId: pool.currentRoundId,
        successCount: pool.successCount,
        poolRemainingRaw: pool.poolRemainingRaw.toString(),
        carryRaw: pool.carryRaw.toString(),
        teamPoolRemainingRaw: pool.teamPoolRemainingRaw.toString(),
        teamCarryRaw: pool.teamCarryRaw.toString(),
        lastSuccessAt: Number(pool.lastSuccessAt),
        endAt: Number(pool.endAt),
        pendingTeamReleaseRaw: pool.pendingTeamReleaseRaw.toString(),
        pendingBurnRaw: pool.pendingBurnRaw.toString(),
        activeLockedRounds: 0,
        activeLockedRoundsRaw: '0',
      },
      poolSchedule: {
        scheduledRounds: pool.scheduledRounds,
        scheduledSettled: pool.scheduledSettled,
        remainingSlots: pool.remainingSlots,
        roundActive: pool.roundActive,
        carryOnly: pool.carryOnly,
      },
      rewardPoolBudget: {
        rewardFundedRaw: pool.rewardFundedRaw.toString(),
        teamFundedRaw: pool.teamFundedRaw.toString(),
        baseRaw: pool.baseRaw.toString(),
        budgetCarryRaw: pool.budgetCarryRaw.toString(),
        teamBaseRaw: pool.teamBaseRaw.toString(),
      },
      controllerStorage: ctrl.controllerStorage,
    };
  }

  /** 读取单轮状态（支持 TonCenter get_round 与 977 位存储直读）。 */
  async function readRound(roundId, { controllerContext = null } = {}) {
    const id = assertRoundId(roundId);
    if (provider === 'tonhub-v4') {
      const ctx = controllerContext || await readProtocolAndPool();
      const rd = ctx.controllerStorage.getRound(id);
      if (!rd) return null;
      return {
        protocolVersion: 'v17.4-c',
        network: net,
        controller: rcRaw,
        roundId: id,
        round: rd,
        block: ctx.block,
      };
    }
    const stack = await tonCenter.runGetMethod(rcRaw, 'get_round', [['num', String(id)]]);
    const rd = decodeV174RoundStack(stack);
    return {
      protocolVersion: 'v17.4-c',
      network: net,
      controller: rcRaw,
      roundId: id,
      round: rd,
      block: controllerContext?.block || null,
    };
  }

  /**
   * 读取单个用户在指定轮次的 v17.4 C 票据：
   * - 推导 953 位 StateInit 地址；
   * - 校验主控 get_ticket_address 返回值与本地推导一致；
   * - 区分未部署（返回 null）与节点故障/代码哈希不匹配（fail-closed 返回 state:'unknown' 或抛错）；
   * - 解析 10 字段票据并结合已结算轮次与 4 字段 get_reward_preview 经 quoteTicket 计算精确金额。
   */
  async function readTicket(ownerAddress, roundId, {
    round = null,
    timing = null,
    controllerContext = null,
    receipts = null,
    verifyOnchainAddress = true,
    throwOnError = false,
  } = {}) {
    const id = assertRoundId(roundId);
    const ownerRaw = assertBasechainRaw(ownerAddress, 'ownerAddress');
    try {
      const derivedAddress = await deriveV174TicketAddress({ rc: rcRaw, owner: ownerRaw, roundId: id });
      const now = getNowSec();

      if (provider === 'tonhub-v4') {
        const ctx = controllerContext || await readProtocolAndPool();
        const acc = await ctx.v4Snapshot.readAccount(derivedAddress, { allowUninitialized: true });
        if (acc.state === 'uninitialized') return null;
        await verifyV174CodeHash(acc.code, V174_TICKET_CODE_HASH, 'StakeTicket');
        const { decoded, tuple } = decodeV174TicketStorage(acc.data, { rc: rcRaw, owner: ownerRaw, roundId: id });
        const targetRound = round || ctx.controllerStorage.getRound(id);
        return evaluateV174TicketView({
          decoded,
          tuple,
          ticketAddress: derivedAddress,
          round: targetRound,
          timing: timing || ctx.timing,
          nowSec: now,
          controller: rcRaw,
          network: net,
          block: ctx.block,
          receipts,
        });
      }

      if (verifyOnchainAddress) {
        const ownerBoc = await serializeBoc(cellFromBits(addressBits(ownerRaw)));
        const addrStack = await tonCenter.runGetMethod(rcRaw, 'get_ticket_address', [
          ['tvm.Slice', ownerBoc],
          ['num', String(id)],
        ]);
        if (!Array.isArray(addrStack) || addrStack.length !== 1) {
          fail('INVALID_TICKET_ADDRESS', 'get_ticket_address 必须返回单个地址');
        }
        const onchainAddr = parseStackAddress(addrStack[0], 'get_ticket_address');
        if (onchainAddr !== derivedAddress) {
          fail('TICKET_ADDRESS_MISMATCH', `链上票据地址与 953 位 StateInit 推导不一致: onchain=${onchainAddr}, derived=${derivedAddress}`, {
            retryable: false,
          });
        }
      }

      const ticketInfo = await fetchV2AddressInfo(derivedAddress, controllerContext?.rawBlockId?.seqno ?? null);
      if (ticketInfo.state === 'uninitialized') return null;
      if (ticketInfo.state !== 'active') {
        fail('TICKET_NOT_ACTIVE', `票据状态异常: ${ticketInfo.state}`);
      }
      const ticketBlock = assertFreshV2Info(ticketInfo, controllerContext?.rawBlockId || null);
      await verifyV174CodeHash(ticketInfo.code, V174_TICKET_CODE_HASH, 'StakeTicket');

      const tdStack = await tonCenter.runGetMethod(derivedAddress, 'get_ticket_data');
      const { decoded, tuple } = decodeV174TicketStack(tdStack, { rc: rcRaw, owner: ownerRaw, roundId: id });
      if (ticketInfo.data) {
        const storageCheck = decodeV174TicketStorage(ticketInfo.data, { rc: rcRaw, owner: ownerRaw, roundId: id });
        if (storageCheck.decoded.amountRaw !== decoded.amountRaw
            || storageCheck.decoded.rewardClaimedRaw !== decoded.rewardClaimedRaw
            || storageCheck.decoded.principalDone !== decoded.principalDone
            || storageCheck.decoded.pending !== decoded.pending) {
          fail('TICKET_STATE_DRIFT', '票据 953 位存储与 10 字段 getter 状态不一致');
        }
      }

      const targetRound = round || (await readRound(id, { controllerContext }))?.round || null;
      let previewTuple = null;
      if (targetRound && [2, 3, 4].includes(Number(targetRound.status))) {
        const previewStack = await tonCenter.runGetMethod(rcRaw, 'get_reward_preview', [
          ['num', String(id)],
          ['num', decoded.amountRaw.toString()],
        ]);
        previewTuple = decodeV174RewardPreviewStack(previewStack).tuple;
      }

      return evaluateV174TicketView({
        decoded,
        tuple,
        ticketAddress: derivedAddress,
        round: targetRound,
        previewTuple,
        timing: timing || controllerContext?.timing || expectedTiming || null,
        nowSec: now,
        controller: rcRaw,
        network: net,
        block: ticketBlock,
        receipts,
      });
    } catch (error) {
      if (throwOnError) throw error;
      return {
        protocolVersion: 'v17.4-c',
        protocolLayout: 'v17.4-10',
        network: net,
        controller: rcRaw,
        roundId: id,
        owner: ownerRaw,
        state: 'unknown',
        reason: error instanceof V174ChainReadError ? error.code : 'CHAIN_READ_UNAVAILABLE',
        message: '票据状态待核验，请稍后重试',
        retryable: error instanceof V174ChainReadError ? error.retryable : true,
        principalRaw: null,
        rewardRaw: null,
        rewardClaimedRaw: null,
        claimableRaw: null,
        lockedRaw: null,
        receivedRaw: null,
      };
    }
  }

  /**
   * 完整只读读取个人资产与票据快照（供账号站 /api/vault 与独立验收脚本复用）。
   * 任一关键核验失败均严格 fail-closed，绝不返回假 0。
   */
  async function readVaultSnapshot(ownerAddress, { roundIds = null, maxRounds = 8, verifyNetwork = false } = {}) {
    const ownerRaw = assertBasechainRaw(ownerAddress, 'ownerAddress');
    const unavailable = (reason, retryable = true) => ({
      state: 'unknown',
      chainVerified: false,
      protocolVersion: 'v17.4-c',
      serviceVersion: V174_SERVICE_VERSION,
      network: net,
      controller: rcRaw,
      jettonMaster: jmRaw,
      owner: ownerRaw,
      reason,
      retryable,
      retryHint: '链上数据待核验，请稍后重试',
      block: null,
      protocolState: null,
      poolSchedule: null,
      rewardPoolBudget: null,
      rounds: null,
      tickets: null,
      balanceRaw: null,
      gramNano: null,
      claimableRaw: null,
      lockedRaw: null,
      receivedRaw: null,
    });

    try {
      const ctx = await readProtocolAndPool({ verifyNetwork });
      const curId = Number(ctx.protocolState.currentRoundId || 0);
      const targetIds = Array.isArray(roundIds) && roundIds.length
        ? roundIds.map(assertRoundId).slice(0, 10)
        : (curId > 0
            ? Array.from({ length: Math.min(curId, maxRounds) }, (_, i) => curId - Math.min(curId, maxRounds) + 1 + i)
            : []);

      // 读取钱包 A9 余额与原生 GRAM 余额（若缺失保留 null，绝不造假 0）
      let balanceRaw = null;
      let gramNano = null;
      let jettonWalletAddress = null;
      if (provider === 'tonhub-v4') {
        const walletInfo = await ctx.v4Snapshot.readAccount(ownerRaw, { allowUninitialized: true }).catch(() => null);
        if (walletInfo && typeof walletInfo.balance === 'string' && /^\d+$/.test(walletInfo.balance)) {
          gramNano = walletInfo.balance;
        }
        if (jmRaw && ctx.controllerStorage?.walletCodeCell) {
          const jwData = cellFromBits('0000' + addressBits(ownerRaw) + addressBits(jmRaw));
          const jwHash = await cellFromBits('1010000110', [ctx.controllerStorage.walletCodeCell, jwData]).hashHex();
          jettonWalletAddress = ownerRaw.slice(0, 4) + jwHash.slice(2);
          const jwAcc = await ctx.v4Snapshot.readAccount(jettonWalletAddress, { allowUninitialized: true }).catch(() => null);
          if (jwAcc?.state === 'uninitialized') {
            balanceRaw = '0';
          } else if (jwAcc?.state === 'active') {
            await verifyV174CodeHash(jwAcc.code, V174_WALLET_CODE_HASH, 'JettonWallet');
            const jwCell = parseSingleRootCell(jwAcc.data, 'jettonWallet.data');
            const len = Number(jwCell.readBits(0, 4)) * 8;
            if (!jwCell.refs.length && jwCell.bits === 4 + len + 534
                && readStdAddress(jwCell, 4 + len) === ownerRaw
                && readStdAddress(jwCell, 271 + len) === jmRaw) {
              balanceRaw = jwCell.readBits(4, len).toString();
            }
          }
        }
      } else {
        const [gramRes, jwRes] = await Promise.all([
          fetchV2AddressInfo(ownerRaw, ctx.rawBlockId?.seqno ?? null).catch(() => null),
          jmRaw ? tonCenter.fetchUserJettonWallet(jmRaw, ownerRaw).catch(() => null) : Promise.resolve(null),
        ]);
        if (gramRes && gramRes.balance !== undefined && /^\d+$/.test(String(gramRes.balance))) {
          gramNano = String(gramRes.balance);
        }
        if (jwRes?.balanceAvailable && typeof jwRes.a9BalanceRaw === 'string') {
          balanceRaw = jwRes.a9BalanceRaw;
          jettonWalletAddress = jwRes.jettonWallet || null;
        }
      }

      const roundsList = [];
      const ticketsList = [];
      let allTicketsVerified = true;
      let anyPending = false;

      for (const id of targetIds) {
        const rdWrapped = await readRound(id, { controllerContext: ctx });
        if (!rdWrapped?.round) {
          allTicketsVerified = false;
          continue;
        }
        roundsList.push({ roundId: id, ...rdWrapped.round });
        const ticket = await readTicket(ownerRaw, id, {
          round: rdWrapped.round,
          timing: ctx.timing,
          controllerContext: ctx,
        });
        if (ticket === null) continue; // 明确已核实该轮未部署票据
        ticketsList.push(ticket);
        if (ticket.state === 'unknown') {
          allTicketsVerified = false;
        } else if (ticket.state === 'pending') {
          anyPending = true;
        }
      }

      return {
        state: allTicketsVerified ? (anyPending ? 'pending' : 'ready') : 'partial',
        chainVerified: true,
        protocolVersion: 'v17.4-c',
        serviceVersion: V174_SERVICE_VERSION,
        network: net,
        controller: rcRaw,
        jettonMaster: jmRaw,
        owner: ownerRaw,
        jettonWallet: jettonWalletAddress,
        block: ctx.block,
        timing: ctx.timing,
        protocolState: ctx.protocolState,
        poolSchedule: ctx.poolSchedule,
        rewardPoolBudget: ctx.rewardPoolBudget,
        rounds: roundsList,
        tickets: ticketsList,
        balanceRaw,
        gramNano,
        ...vaultTicketTotals(ticketsList, allTicketsVerified),
        receivedRaw: null,
      };
    } catch (error) {
      return unavailable(
        error instanceof V174ChainReadError ? error.code : 'CHAIN_READ_UNAVAILABLE',
        error instanceof V174ChainReadError ? error.retryable : true,
      );
    }
  }

  return Object.freeze({
    network: net,
    controller: rcRaw,
    jettonMaster: jmRaw,
    provider,
    verifyController,
    readProtocolAndPool,
    readRound,
    readTicket,
    readVaultSnapshot,
  });
}

/**
 * 跨版本、跨主控合约的同轮号历史查询隔离适配器（支持 testnet / mainnet / local）。
 * 每个查询器永久绑定唯一 (network, protocolVersion, controller, codeHash, databaseId)，
 * 任何跨版本/跨主控串读（例如旧 v17.3 第 1 轮与新 v17.4 C 第 1 轮）严格 fail-closed。
 */
export function createVersionedRoundHistory({ bindings = {}, identify } = {}) {
  const entries = Object.entries(bindings);
  const seenControllers = new Set();
  const seenDatabases = new Set();
  const seenDbRefs = new Set();
  const invalidGlobal = typeof identify !== 'function' || !entries.length;

  const validated = new Map();
  if (!invalidGlobal) {
    for (const [slot, source] of entries) {
      const db = source?.db;
      const pin = source?.pin || {};
      const version = String(pin.protocolVersion || pin.version || '').trim().toLowerCase();
      const network = String(pin.network || '').trim().toLowerCase();
      const controller = normalizeTonAddress(pin.controller || pin.rc);
      const databaseId = String(pin.databaseId || '').trim();
      const codeHash = pin.codeHash ? String(pin.codeHash).trim().toLowerCase() : null;
      const validVersion = ['v17', '17.3', 'v17.4', 'v17.4-c', '17.4'].includes(version);
      const validNetwork = ['testnet', 'mainnet', 'local'].includes(network);
      const isV174 = ['v17.4', 'v17.4-c', '17.4'].includes(version);
      const validCode = !isV174 || codeHash === V174_RC_CODE_HASH;
      const controllerScope = `${network}:${controller}`;
      const dbScope = databaseId.toLowerCase();

      const ok = Boolean(
        validVersion && validNetwork && controller && /^0:[0-9a-f]{64}$/.test(controller)
        && validCode
        && /^[a-z0-9_-]{1,128}$/i.test(databaseId)
        && db && typeof db.prepare === 'function'
        && !seenControllers.has(controllerScope)
        && !seenDatabases.has(dbScope)
        && !seenDbRefs.has(db),
      );
      if (ok) {
        seenControllers.add(controllerScope);
        seenDatabases.add(dbScope);
        seenDbRefs.add(db);
      }
      validated.set(slot, { ok, db, version, network, controller, databaseId, codeHash });
    }
  }

  const HISTORY_SQL = `
    SELECT r.round_id, r.status, r.target_price_usd_e8, r.twap_24h_usd_e8,
           r.stake_open_at, r.stake_close_at, r.settled_at, r.updated_at,
           r.early_window_seconds, r.vesting_seconds, r.total_stake_raw, r.early_stake_raw,
           r.reward_budget_raw, r.qualified_candles, r.candle_hash, r.stake_count,
           s.round_id AS snapshot_id, s.network AS snap_network, s.round_controller AS snap_controller,
           s.status_code AS snap_status_code, s.settled_at AS snap_settled_at,
           s.total_stake_raw AS snap_total_stake_raw, s.reward_budget_raw AS snap_reward_budget_raw,
           s.candle_hash AS snap_candle_hash
      FROM rounds_cache r
      LEFT JOIN v17_round_finality_snapshots s ON s.round_id = r.round_id
     WHERE r.round_id BETWEEN ? AND ?
     ORDER BY r.round_id DESC
     LIMIT ?`;

  const api = {};
  for (const [slot] of entries) {
    const meta = validated.get(slot);
    api[slot] = async (query = {}) => {
      const failUnknown = (reason) => ({
        state: 'unknown',
        reason,
        protocolVersion: meta?.version || null,
        network: meta?.network || null,
        controller: meta?.controller || null,
        rounds: null,
        nextBeforeRoundId: null,
      });
      try {
        if (invalidGlobal || !meta?.ok) return failUnknown('INVALID_HISTORY_BINDING');
        if (query.controller !== undefined && normalizeTonAddress(query.controller) !== meta.controller) {
          return failUnknown('CONTROLLER_MISMATCH');
        }
        if (query.protocolVersion !== undefined && String(query.protocolVersion).trim().toLowerCase() !== meta.version) {
          return failUnknown('PROTOCOL_VERSION_MISMATCH');
        }
        const actual = await identify(meta.db);
        const actualVersion = String(actual?.protocolVersion || actual?.version || '').trim().toLowerCase();
        const actualNetwork = String(actual?.network || '').trim().toLowerCase();
        const actualController = normalizeTonAddress(actual?.controller || actual?.rc);
        if (actualVersion !== meta.version || actualNetwork !== meta.network
            || actualController !== meta.controller || actual?.databaseId !== meta.databaseId
            || (meta.codeHash && String(actual?.codeHash || '').toLowerCase() !== meta.codeHash)) {
          return failUnknown('BINDING_IDENTITY_MISMATCH');
        }
        let min = 1;
        let max = 0xffffffff;
        let limit = 12;
        if (query.roundId !== undefined) {
          const rid = assertRoundId(query.roundId);
          min = rid;
          max = rid;
          limit = 1;
        } else {
          if (query.limit !== undefined) {
            const lim = Number(query.limit);
            if (!Number.isInteger(lim) || lim < 1 || lim > 12) return failUnknown('INVALID_QUERY');
            limit = lim;
          }
          if (query.beforeRoundId !== undefined) {
            const before = assertRoundId(query.beforeRoundId);
            max = before - 1;
          }
        }
        const res = await meta.db.prepare(HISTORY_SQL).bind(min, max, limit + 1).all();
        if (res?.success === false || res?.error || !Array.isArray(res?.results)) {
          return failUnknown('HISTORY_QUERY_FAILED');
        }
        const rows = res.results;
        const sliced = rows.slice(0, limit);
        const rounds = [];
        for (const row of sliced) {
          const status = STATUS_NAMES.indexOf(String(row.status));
          if (status <= 0) return failUnknown('INVALID_ROUND_ROW');
          if (row.snapshot_id !== null && row.snapshot_id !== undefined) {
            if (Number(row.snapshot_id) !== Number(row.round_id)
                || String(row.snap_network || '').toLowerCase() !== meta.network
                || normalizeTonAddress(row.snap_controller) !== meta.controller
                || Number(row.snap_status_code) !== status
                || String(row.snap_total_stake_raw) !== String(row.total_stake_raw)
                || String(row.snap_reward_budget_raw) !== String(row.reward_budget_raw)
                || String(row.snap_candle_hash) !== String(row.candle_hash)) {
              return failUnknown('FINALITY_SNAPSHOT_CONTROLLER_MISMATCH');
            }
          }
          rounds.push({
            protocolVersion: meta.version,
            network: meta.network,
            controller: meta.controller,
            roundId: Number(row.round_id),
            chainFetchedAt: Number(row.updated_at),
            round: {
              status,
              targetPriceUsdE8: String(row.target_price_usd_e8),
              twap24hUsdE8: String(row.twap_24h_usd_e8),
              stakeOpenAt: Number(row.stake_open_at),
              stakeCloseAt: Number(row.stake_close_at),
              settledAt: Number(row.settled_at),
              totalStakeRaw: String(row.total_stake_raw),
              earlyStakeRaw: String(row.early_stake_raw),
              rewardBudgetRaw: String(row.reward_budget_raw),
              qualifiedCandles: Number(row.qualified_candles),
              candleHash: String(row.candle_hash),
              vestingSeconds: Number(row.vesting_seconds),
              earlyWindowSeconds: Number(row.early_window_seconds),
              stakeCount: Number(row.stake_count),
            },
          });
        }
        return {
          state: rounds.length ? 'ready' : 'empty',
          protocolVersion: meta.version,
          network: meta.network,
          controller: meta.controller,
          codeHash: meta.codeHash,
          rounds,
          nextBeforeRoundId: rows.length > limit ? rounds.at(-1).roundId : null,
        };
      } catch {
        return failUnknown('HISTORY_READ_ERROR');
      }
    };
  }
  return Object.freeze(api);
}
