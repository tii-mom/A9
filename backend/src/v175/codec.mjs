// A9 Protocol v17.5 — 消息 Cell 编解码（零第三方依赖；复用 ../ton-cell.mjs 与 ../ton-address.mjs）。
//
// 布局来自 contracts/v17.5/contracts/types.tolk 的 `struct (0x...)` 声明，并与
// contracts/v17.5/build/abi/*.json 的 prefix / fields 逐项对应（见 tests/v175-contract.test.mjs）。
// 所有多字节整数大端；coins 为 VarUInteger 16（4 位字节长度 + 值字节）；address 为
// addr_std 267 bits（'10' + anycast 0 + workchain:int8 + hash:256）。
import { cellFromBits, parseBoc, Cell } from '../ton-cell.mjs';
import { parseTonAddress } from '../ton-address.mjs';
import { OP } from './constants.mjs';

export class V175CodecError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'V175CodecError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new V175CodecError(code, message); };

/**
 * 消息字段描述：fields 顺序即 TL-B 顺序；type 取 'uint8|uint16|uint32|uint64|uint128|uint256|bool|address|coins'。
 * opcode 与 ABI struct.prefix.prefix_num 相同。
 */
export const MESSAGE_SPECS = Object.freeze({
  // ---- RoundController ----
  OpenRound: { opcode: OP.OPEN_ROUND, fields: [['queryId', 'uint64'], ['twap24hUsdE8', 'uint128'], ['targetPriceUsdE8', 'uint128']] },
  SettleRound: { opcode: OP.SETTLE_ROUND, fields: [['queryId', 'uint64'], ['roundId', 'uint32'], ['qualifiedCandles', 'uint8'], ['candleHash', 'uint256']] },
  AbortRound: { opcode: OP.ABORT_ROUND, fields: [['queryId', 'uint64']] },
  RetrySettlePayouts: { opcode: OP.RETRY_SETTLE_PAYOUTS, fields: [['queryId', 'uint64']] },
  CancelEmptyRound: { opcode: OP.CANCEL_EMPTY_ROUND, fields: [['queryId', 'uint64']] },
  EmergencyAbortRound: { opcode: OP.EMERGENCY_ABORT_ROUND, fields: [['queryId', 'uint64']] },
  ProposeRoleUpdate: { opcode: OP.PROPOSE_ROLE_UPDATE, fields: [['queryId', 'uint64'], ['keeper', 'address'], ['roundOpener', 'address'], ['teamWallet', 'address']] },
  ExecuteRoleUpdate: { opcode: OP.EXECUTE_ROLE_UPDATE, fields: [['queryId', 'uint64']] },
  CancelRoleUpdate: { opcode: OP.CANCEL_ROLE_UPDATE, fields: [['queryId', 'uint64']] },
  AcceptRoleUpdate: { opcode: OP.ACCEPT_ROLE_UPDATE, fields: [['queryId', 'uint64']] },
  RetryUserPayout: { opcode: OP.RETRY_USER_PAYOUT, fields: [['queryId', 'uint64'], ['payoutId', 'uint32']] },
  RetryTicketConfirm: { opcode: OP.RETRY_TICKET_CONFIRM, fields: [['queryId', 'uint64'], ['ticket', 'address']] },
  RetryDepositAck: { opcode: OP.RETRY_DEPOSIT_ACK, fields: [['queryId', 'uint64'], ['depositId', 'uint64'], ['roundId', 'uint32'], ['owner', 'address']] },
  // ---- StakeTicket ----
  TicketAddStake: { opcode: OP.TICKET_ADD_STAKE, fields: [['queryId', 'uint64'], ['depositId', 'uint64'], ['roundId', 'uint32'], ['amountRaw', 'uint64'], ['isEarly', 'bool'], ['owner', 'address']] },
  TicketAddStakeAck: { opcode: OP.TICKET_ADD_STAKE_ACK, fields: [['queryId', 'uint64'], ['depositId', 'uint64'], ['roundId', 'uint32'], ['owner', 'address']] },
  TicketDepositAckReq: { opcode: OP.TICKET_DEPOSIT_ACK_REQ, fields: [['queryId', 'uint64'], ['depositId', 'uint64'], ['roundId', 'uint32'], ['owner', 'address']] },
  TicketDepositSettled: { opcode: OP.TICKET_DEPOSIT_SETTLED, fields: [['depositId', 'uint64']] },
  TicketClaimConfirm: { opcode: OP.TICKET_CLAIM_CONFIRM, fields: [['queryId', 'uint64'], ['rewardClaimedRaw', 'uint128']] },
  TicketExitConfirm: { opcode: OP.TICKET_EXIT_CONFIRM, fields: [['queryId', 'uint64'], ['exitedEarlyRaw', 'uint128'], ['exitedLateRaw', 'uint128']] },
  TicketConfirmAck: { opcode: OP.TICKET_CONFIRM_ACK, fields: [['queryId', 'uint64']] },
  TicketClaim: { opcode: OP.TICKET_CLAIM, fields: [['queryId', 'uint64']] },
  TicketClaimReq: { opcode: OP.TICKET_CLAIM_REQ, fields: [['queryId', 'uint64'], ['owner', 'address'], ['roundId', 'uint32'], ['earlyAmountRaw', 'uint128'], ['lateAmountRaw', 'uint128'], ['principalDone', 'bool'], ['rewardClaimedRaw', 'uint128']] },
  TicketEarlyExit: { opcode: OP.TICKET_EARLY_EXIT, fields: [['queryId', 'uint64']] },
  TicketEarlyExitReq: { opcode: OP.TICKET_EARLY_EXIT_REQ, fields: [['queryId', 'uint64'], ['owner', 'address'], ['roundId', 'uint32'], ['earlyAmountRaw', 'uint128'], ['lateAmountRaw', 'uint128']] },
  // ---- TEP-74 / A9 JettonWallet 通知与回执 ----
  A9TransferBounceNotice: { opcode: OP.A9_TRANSFER_BOUNCE_NOTICE, fields: [['queryId', 'uint64'], ['jettonAmount', 'coins']] },
  A9BurnBounceNotice: { opcode: OP.A9_BURN_BOUNCE_NOTICE, fields: [['queryId', 'uint64'], ['jettonAmount', 'coins']] },
  A9TransferReceipt: { opcode: OP.A9_TRANSFER_RECEIPT, fields: [['queryId', 'uint64'], ['jettonAmount', 'coins'], ['senderWallet', 'address']] },
  ReturnExcessesIgnore: { opcode: OP.RETURN_EXCESSES_IGNORE, fields: [['queryId', 'uint64']] },
  TopUpTons: { opcode: OP.TOP_UP_TONS, fields: [] },
});

const SPECS_BY_OPCODE = new Map(Object.entries(MESSAGE_SPECS).map(([name, spec]) => [spec.opcode, { name, ...spec }]));
const UINT_BITS = Object.freeze({ uint8: 8, uint16: 16, uint32: 32, uint64: 64, uint128: 128, uint256: 256 });

function asBigInt(value, label) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-f]{1,64}|0|[1-9]\d{0,77})$/i.test(value.trim())) return BigInt(value.trim());
  fail('INVALID_FIELD', `${label} must be an integer (bigint/number/decimal/hex string)`);
}
const bitsOfUint = (n, bits) => n.toString(2).padStart(bits, '0');

function encodeUint(value, bits, label) {
  const n = asBigInt(value, label);
  if (n < 0n || n >= (1n << BigInt(bits))) fail('FIELD_OUT_OF_RANGE', `${label} out of uint${bits} range`);
  return bitsOfUint(n, bits);
}

function encodeBool(value, label) {
  if (typeof value !== 'boolean') fail('INVALID_FIELD', `${label} must be boolean`);
  return value ? '1' : '0';
}

/** addr_std: '10' + anycast(0) + workchain:int8 + hash:256 = 267 bits。 */
function addressToBits(value, label) {
  const parsed = parseTonAddress(value);
  if (!parsed) fail('INVALID_ADDRESS', `${label} is not a valid TON address`);
  // 仅标准内部地址；workchain 0（Basechain）或 -1（Masterchain）编码为 int8。
  const wc = parsed.workchain === -1 ? 0xff : parsed.workchain & 0xff;
  const hashHex = Array.from(parsed.hash, (b) => b.toString(16).padStart(2, '0')).join('');
  return '10' + '0' + bitsOfUint(wc, 8) + hashHex.split('').map((c) => parseInt(c, 16).toString(2).padStart(4, '0')).join('');
}

function addressFromBits(bits) {
  if (bits.length !== 267) fail('INVALID_CELL', 'address bits must be 267');
  if (bits.slice(0, 2) !== '10') fail('INVALID_ADDRESS', 'only addr_std addresses are supported');
  if (bits[2] !== '0') fail('INVALID_ADDRESS', 'anycast addresses are not supported');
  const wc = parseInt(bits.slice(3, 11), 2);
  const wcSigned = wc >= 128 ? wc - 256 : wc;
  let hash = '';
  for (let i = 0; i < 64; i += 1) hash += parseInt(bits.slice(11 + i * 4, 15 + i * 4), 2).toString(16);
  return `${wcSigned}:${hash}`;
}

/** coins = VarUInteger 16：4 位字节长度（0..15）+ 大端值字节。 */
function encodeCoins(value, label) {
  const n = asBigInt(value, label);
  if (n < 0n || n >= (1n << 120n)) fail('FIELD_OUT_OF_RANGE', `${label} out of coins range (uint120)`);
  if (n === 0n) return '0000';
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const bytes = hex.length / 2;
  if (bytes > 15) fail('FIELD_OUT_OF_RANGE', `${label} coins exceeds 15 bytes`);
  const valueBits = hex.split('').map((c) => parseInt(c, 16).toString(2).padStart(4, '0')).join('');
  return bitsOfUint(bytes, 4) + valueBits;
}

/** 将 267 位 addr_std 位串解码为 'wc:hex'（供 getter 栈项解码复用）。 */
export function decodeAddressBits(bits) {
  return addressFromBits(bits);
}

/** 将地址编码为 267 位 addr_std 位串（供地址派生复用）。 */
export function encodeAddressBits(address, label = 'address') {
  return addressToBits(address, label);
}

function encodeField(type, value, label) {
  if (type in UINT_BITS) return encodeUint(value, UINT_BITS[type], label);
  if (type === 'bool') return encodeBool(value, label);
  if (type === 'address') return addressToBits(value, label);
  if (type === 'coins') return encodeCoins(value, label);
  fail('UNKNOWN_FIELD_TYPE', `unsupported field type ${type} for ${label}`);
}

export function resolveMessageSpec(nameOrOpcode) {
  if (typeof nameOrOpcode === 'string') {
    const spec = MESSAGE_SPECS[nameOrOpcode];
    if (!spec) fail('UNKNOWN_MESSAGE', `unknown v17.5 message ${nameOrOpcode}`);
    return { name: nameOrOpcode, ...spec };
  }
  const opcode = Number(nameOrOpcode);
  const spec = SPECS_BY_OPCODE.get(opcode);
  if (!spec) fail('UNKNOWN_MESSAGE', `unknown v17.5 opcode 0x${(opcode >>> 0).toString(16)}`);
  return spec;
}

function normalizeFields(spec, fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) fail('INVALID_FIELDS', `${spec.name} fields must be an object`);
  const allowed = new Set(spec.fields.map(([name]) => name));
  for (const key of Object.keys(fields)) {
    if (!allowed.has(key)) fail('INVALID_FIELDS', `${spec.name} has no field ${key}`);
  }
  return spec.fields.map(([name, type]) => [name, type, fields[name]]);
}

/** 计算给定消息字段的精确位长（opcode 32 位 + 字段；coins 按实际值长度）。 */
export function messageBitLength(nameOrOpcode, fields) {
  const spec = resolveMessageSpec(nameOrOpcode);
  return encodeMessageBits(spec, fields).length;
}

function encodeMessageBits(spec, fields) {
  let bits = bitsOfUint(spec.opcode, 32);
  for (const [name, type, value] of normalizeFields(spec, fields)) {
    if (value === undefined || value === null) fail('MISSING_FIELD', `${spec.name}.${name} is required`);
    bits += encodeField(type, value, `${spec.name}.${name}`);
  }
  if (bits.length > 1023) fail('CELL_OVERFLOW', `${spec.name} body exceeds 1023 bits`);
  return bits;
}

/** 将消息编码为单个 Cell（无引用）。 */
export function encodeMessage(nameOrOpcode, fields) {
  const spec = resolveMessageSpec(nameOrOpcode);
  const bits = encodeMessageBits(spec, fields);
  return cellFromBits(bits);
}

/** 位串形式（测试与调试用）。 */
export function encodeMessageBitsString(nameOrOpcode, fields) {
  return encodeMessageBits(resolveMessageSpec(nameOrOpcode), fields);
}

function toCell(input) {
  if (input instanceof Cell) return input;
  if (typeof input === 'string') {
    let roots;
    try { roots = parseBoc(input); } catch (e) { fail('INVALID_BOC', `cannot parse BoC: ${e?.message || e}`); }
    if (roots.length !== 1) fail('INVALID_BOC', 'message BoC must have exactly one root');
    return roots[0];
  }
  fail('INVALID_INPUT', 'expected Cell or base64 BoC');
}

function readBitsString(cell, start, length) {
  if (start + length > cell.bits) fail('TRUNCATED_BODY', `cell has ${cell.bits} bits, need ${start + length}`);
  let out = '';
  for (let i = 0; i < length; i += 1) out += cell.readBits(start + i, 1) === 1n ? '1' : '0';
  return out;
}

function decodeField(type, cell, pos, label) {
  if (type in UINT_BITS) {
    const bits = UINT_BITS[type];
    if (pos + bits > cell.bits) fail('TRUNCATED_BODY', `${label} truncated`);
    return { value: cell.readBits(pos, bits), pos: pos + bits };
  }
  if (type === 'bool') {
    if (pos + 1 > cell.bits) fail('TRUNCATED_BODY', `${label} truncated`);
    return { value: cell.readBits(pos, 1) === 1n, pos: pos + 1 };
  }
  if (type === 'address') {
    if (pos + 267 > cell.bits) fail('TRUNCATED_BODY', `${label} truncated`);
    return { value: addressFromBits(readBitsString(cell, pos, 267)), pos: pos + 267 };
  }
  if (type === 'coins') {
    if (pos + 4 > cell.bits) fail('TRUNCATED_BODY', `${label} truncated`);
    const len = Number(cell.readBits(pos, 4));
    const valueBits = len * 8;
    if (pos + 4 + valueBits > cell.bits) fail('TRUNCATED_BODY', `${label} truncated`);
    const value = len === 0 ? 0n : cell.readBits(pos + 4, valueBits);
    return { value, pos: pos + 4 + valueBits };
  }
  fail('UNKNOWN_FIELD_TYPE', `unsupported field type ${type}`);
}

/**
 * 解码消息 Cell 或 BoC。严格校验：
 * - opcode 必须属于已知 v17.5 消息；expectedName 指定时还必须一致；
 * - 字段顺序/类型由 ABI 派生；解码后不得有多余位或引用（防止附加数据绕过）。
 * 返回 { name, opcode, fields }，uint 字段为 bigint，bool 为 boolean，address 为 'wc:hex'。
 */
export function decodeMessage(input, { expectedName = null } = {}) {
  const cell = toCell(input);
  if (cell.refs.length !== 0) fail('UNEXPECTED_REFS', 'v17.5 message body must not contain refs');
  if (cell.bits < 32) fail('TRUNCATED_BODY', 'message body shorter than 32-bit opcode');
  const opcode = Number(cell.readBits(0, 32));
  const spec = SPECS_BY_OPCODE.get(opcode);
  if (!spec) fail('UNKNOWN_MESSAGE', `unknown v17.5 opcode 0x${opcode.toString(16)}`);
  if (expectedName && spec.name !== expectedName) fail('UNEXPECTED_MESSAGE', `expected ${expectedName}, got ${spec.name}`);
  const fields = {};
  let pos = 32;
  for (const [name, type] of spec.fields) {
    const out = decodeField(type, cell, pos, `${spec.name}.${name}`);
    fields[name] = out.value;
    pos = out.pos;
  }
  if (pos !== cell.bits) fail('TRAILING_BITS', `${spec.name} has ${cell.bits - pos} trailing bits`);
  return { name: spec.name, opcode, fields };
}
