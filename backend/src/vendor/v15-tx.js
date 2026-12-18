/**
 * A9 Protocol v16 — Zero-dependency TON Connect 2.0 transaction builders.
 *
 * Covers ALL 4 user-initiated on-chain actions in v16:
 *   1) Stake A9: standard TEP-74 AskToTransfer (0x0f8a7ea5) -> user's A9 JettonWallet
 *      with forwardPayload ^Cell(0x52540010 + roundId:uint32 + addr_none)
 *   2) Claim: TicketClaim (0x52540303) -> user's StakeTicket (>= 0.22 GRAM)
 *   3) Promo reward claim: 0.06 GRAM + "claim:<id>" text comment -> promoHotWallet (0 contract)
 *   4) Chest Mall / fixed exchange: GRAM + "buy:<orderId>" text comment -> presaleHotWallet
 */

import { parseTonAddress, formatTonAddress, bytesToBase64, base64UrlToBytes } from './ton-address.js';
export { parseTonAddress, formatTonAddress } from './ton-address.js';
import { AMOUNTS_NANO, OP } from '../v175/constants.mjs';
import { V15_OPCODES, V15_GAS } from './v15-constants.js';
export { V15_OPCODES, V15_GAS } from './v15-constants.js';

/** 强校验所有链上交易目标地址为 Basechain(workchain=0) 合法地址；主网模式额外拒绝 testOnly(kQ/0Q)。 */
function assertValidBasechainAddress(addr, label, network = null) {
  if (!addr) throw new Error(`${label} is required`);
  const parsed = parseTonAddress(addr);
  if (parsed.workchain !== 0) {
    throw new Error(`${label} must be a Basechain (workchain 0) address`);
  }
  if (String(network || '').trim().toLowerCase() === 'mainnet' && parsed.testOnly === true) {
    throw new Error(`${label} cannot use a testnet-only address on mainnet`);
  }
  return parsed;
}

/** 计算并钳制 TON Connect validUntil：若提供服务端订单过期时间 expiresAt，留出 30s 安全缓冲。 */
function resolveValidUntil(expiresAt = null, nowSec = Math.floor(Date.now() / 1000)) {
  const defaultUntil = nowSec + 300;
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return defaultUntil;
  const rawExp = Number(expiresAt);
  if (!Number.isFinite(rawExp) || rawExp <= 0) return defaultUntil;
  const expSec = rawExp > 1e12 ? Math.floor(rawExp / 1000) : Math.floor(rawExp);
  const clamped = Math.min(defaultUntil, expSec - 30);
  if (clamped <= nowSec) {
    throw new Error('支付单即将过期或已过期，请刷新重新下单后再签名');
  }
  return clamped;
}

// Offline ABI checks only build the message. Live requests supply the
// server's lock window and, for a deposit, the actual order expiry as well.
function lockValidUntil(stakeCloseAt, nowSec, expiresAt) {
  if (stakeCloseAt === undefined) return resolveValidUntil(expiresAt, nowSec);
  const end = expiresAt === undefined ? stakeCloseAt : Math.min(expiresAt, stakeCloseAt);
  if (![stakeCloseAt, nowSec, ...(expiresAt === undefined ? [] : [expiresAt])]
      .every(t => Number.isSafeInteger(t) && t > 0 && t <= 0xffffffff)) {
    throw new Error('Invalid lock window or order expiry');
  }
  return resolveValidUntil(end, nowSec);
}

/** Minimalist TON bit-level cell builder (supports <= 1023 bits and child refs). */
class BitBuilder {
  constructor() {
    this.bits = [];
    this.refs = [];
  }

  storeBit(b) {
    this.bits.push(b ? 1 : 0);
    return this;
  }

  storeUint(value, bitLen) {
    const len = Number(bitLen);
    if (!Number.isInteger(len) || len < 0 || len > 256) {
      throw new Error(`invalid uint bitLen: ${bitLen}`);
    }
    const v = BigInt(value);
    if (v < 0n || v >= (1n << BigInt(len))) {
      throw new Error(`uint${len} out of range: ${v.toString()}`);
    }
    for (let i = len - 1; i >= 0; i -= 1) {
      this.bits.push(Number((v >> BigInt(i)) & 1n));
    }
    return this;
  }

  storeBytes(bytes) {
    for (let i = 0; i < bytes.length; i += 1) this.storeUint(bytes[i], 8);
    return this;
  }

  storeCoins(amount) {
    const v = BigInt(amount);
    if (v < 0n) throw new Error('coins cannot be negative');
    if (v === 0n) return this.storeUint(0, 4);
    const hex = v.toString(16);
    const byteLen = Math.ceil(hex.length / 2);
    if (byteLen > 15) throw new Error(`coins overflow (>120 bits): ${v.toString()}`);
    this.storeUint(byteLen, 4);
    this.storeUint(v, byteLen * 8);
    return this;
  }

  storeAddress(addr) {
    const { workchain, hash } = parseTonAddress(addr);
    this.storeUint(0b10, 2); // addr_std
    this.storeBit(0);        // no anycast
    this.storeUint(workchain < 0 ? 0xff : workchain, 8);
    this.storeBytes(hash);
    return this;
  }

  storeRef(cell) {
    this.refs.push(cell);
    return this;
  }

  serializeCell(refIndices = []) {
    const bitLen = this.bits.length;
    if (bitLen > 1023) throw new Error('cell overflow (>1023 bits)');
    const fullBytes = Math.floor(bitLen / 8);
    const rem = bitLen % 8;
    const totalBytes = rem === 0 ? fullBytes : fullBytes + 1;
    const data = new Uint8Array(totalBytes);
    for (let i = 0; i < bitLen; i += 1) {
      if (this.bits[i]) data[i >> 3] |= 1 << (7 - (i & 7));
    }
    if (rem !== 0) {
      data[fullBytes] |= 1 << (7 - rem); // TON completion tag bit
    }
    const d1 = refIndices.length; // ordinary cell, level 0
    const d2 = fullBytes + totalBytes;
    const out = new Uint8Array(2 + totalBytes + refIndices.length);
    out[0] = d1;
    out[1] = d2;
    out.set(data, 2);
    for (let i = 0; i < refIndices.length; i += 1) out[2 + totalBytes + i] = refIndices[i];
    return out;
  }
}

/** Serialize 1 or 2 cells (root + optional 1 child ref) into standard TON BOC base64. */
function encodeCellsBoc(rootBuilder) {
  const hasChild = rootBuilder.refs.length === 1;
  const cells = hasChild
    ? [rootBuilder.serializeCell([1]), rootBuilder.refs[0].serializeCell([])]
    : [rootBuilder.serializeCell([])];
  const totSize = cells.reduce((s, c) => s + c.length, 0);
  if (totSize > 255) throw new Error('BOC exceeds single-byte size header');
  const out = new Uint8Array(11 + totSize);
  out[0] = 0xb5; out[1] = 0xee; out[2] = 0x9c; out[3] = 0x72; // BOC magic
  out[4] = 0x01; // flags: size_bytes=1, no crc/idx
  out[5] = 0x01; // off_bytes=1
  out[6] = cells.length;
  out[7] = 0x01; // roots=1
  out[8] = 0x00; // absent=0
  out[9] = totSize;
  out[10] = 0x00; // root_idx=0
  let offset = 11;
  for (const c of cells) {
    out.set(c, offset);
    offset += c.length;
  }
  return bytesToBase64(out);
}

/** Backward-compatible single-cell byte-aligned BOC encoder. */
export function encodeSingleCellBoc(dataBytes) {
  if (!(dataBytes instanceof Uint8Array)) throw new Error('dataBytes must be Uint8Array');
  if (dataBytes.length > 127) throw new Error('single-cell payload exceeds 127 bytes');
  return encodeCellsBoc(new BitBuilder().storeBytes(dataBytes));
}

/** Build standard TON text comment BOC: op(0x00000000) + UTF-8 bytes */
export function encodeTextCommentBoc(text) {
  const textBytes = new TextEncoder().encode(String(text));
  const payload = new Uint8Array(4 + textBytes.length);
  payload.set(textBytes, 4);
  return encodeSingleCellBoc(payload);
}

/** 规范化 TON 地址身份（workchain:hex），用于交易目标精确比对，不受 friendly/testOnly 显示格式影响。 */
export function canonicalTonAddress(addr) {
  const { workchain, hash } = parseTonAddress(addr);
  return `${workchain}:${Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** 构造带 text-comment forward_payload 的 TEP-74 AskToTransfer BOC（A9 P2P / 合成费通用）。 */
export function encodeJettonTransferWithMemoBoc({
  destination,
  responseDestination,
  amountA9Raw,
  memo,
  queryId = BigInt(Date.now()),
  forwardTonNano = V15_GAS.A9_JETTON_FORWARD_NANO,
  network = null,
}) {
  assertValidBasechainAddress(destination, 'destination', network);
  assertValidBasechainAddress(responseDestination, 'responseDestination', network);
  const amount = BigInt(amountA9Raw || 0);
  if (amount <= 0n) throw new Error('amountA9Raw must be positive');
  const memoText = String(memo || '').trim();
  if (!memoText) throw new Error('memo is required');
  const memoBytes = new TextEncoder().encode(memoText);

  const forwardPayload = new BitBuilder()
    .storeUint(0, 32) // text comment opcode
    .storeBytes(memoBytes);

  const root = new BitBuilder()
    .storeUint(V15_OPCODES.JETTON_TRANSFER, 32)
    .storeUint(BigInt(queryId), 64)
    .storeCoins(amount)
    .storeAddress(destination)
    .storeAddress(responseDestination)
    .storeBit(0) // custom_payload = null
    .storeCoins(BigInt(forwardTonNano || 0))
    .storeBit(1) // forward_payload = Either right (^Cell)
    .storeRef(forwardPayload);

  return encodeCellsBoc(root);
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }

  readUint(bits) {
    let value = 0n;
    for (let i = 0; i < bits; i += 1) {
      const bit = (this.bytes[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
      value = (value << 1n) | BigInt(bit);
      this.pos += 1;
    }
    return value;
  }

  readCoins() {
    const byteLen = Number(this.readUint(4));
    return this.readUint(byteLen * 8).toString();
  }

  readAddress() {
    const kind = Number(this.readUint(2));
    if (kind === 0) return null;
    if (kind !== 2) throw new Error(`unsupported address kind: ${kind}`);
    this.readUint(1); // anycast flag
    const wcByte = Number(this.readUint(8));
    const workchain = wcByte === 0xff ? -1 : wcByte;
    const hash = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) hash[i] = Number(this.readUint(8));
    return `${workchain}:${Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
}

/** 解析本模块生成的 Jetton Transfer BOC，供单测/风控核对目标地址、A9 原始金额与 memo。 */
export function decodeJettonTransferBoc(bocBase64) {
  if (typeof bocBase64 !== 'string' || !bocBase64) throw new Error('bocBase64 is required');
  const raw = base64UrlToBytes(bocBase64);
  const magic = Array.from(raw.subarray(0, 4), (b) => b.toString(16).padStart(2, '0')).join('');
  if (raw.length < 13 || magic !== 'b5ee9c72') {
    throw new Error('invalid BOC header');
  }
  const cellCount = raw[6];
  if (cellCount < 1) throw new Error('BOC has no cells');
  const rootDataBytes = Math.ceil(raw[12] / 2);
  const rootRefs = raw[11] & 0x07;
  const childOffset = 11 + 2 + rootDataBytes + rootRefs;
  const reader = new BitReader(raw.subarray(13, 13 + rootDataBytes));
  const opcode = Number(reader.readUint(32));
  if (opcode !== V15_OPCODES.JETTON_TRANSFER) throw new Error(`unexpected jetton opcode: 0x${opcode.toString(16)}`);
  const queryId = reader.readUint(64).toString();
  const amountA9Raw = reader.readCoins();
  const destination = reader.readAddress();
  const responseDestination = reader.readAddress();
  reader.readUint(1); // custom_payload
  const forwardTonNano = reader.readCoins();
  const hasForwardPayload = Number(reader.readUint(1)) === 1;
  let memo = '';
  if (hasForwardPayload) {
    if (cellCount < 2 || childOffset + 2 > raw.length) throw new Error('forward_payload ref missing');
    const childDataBytes = Math.ceil(raw[childOffset + 1] / 2);
    const child = raw.subarray(childOffset + 2, childOffset + 2 + childDataBytes);
    const childReader = new BitReader(child);
    const commentOp = Number(childReader.readUint(32));
    if (commentOp !== 0) throw new Error(`unexpected forward payload opcode: 0x${commentOp.toString(16)}`);
    const memoBytes = child.subarray(4);
    memo = Array.from(memoBytes, (b) => String.fromCharCode(b)).join('');
    // TextEncoder 产出 UTF-8；浏览器与 Node 均可用 TextDecoder 还原中文 memo。
    if (typeof TextDecoder !== 'undefined') memo = new TextDecoder().decode(memoBytes);
  }
  return { opcode, queryId, amountA9Raw, destination, responseDestination, forwardTonNano, memo };
}

/** Build v17 StakeTicket TicketClaim BOC: op(0x52540303, 32b) + queryId(64b) + instantDiscount(1b) */
export function encodeTicketClaimBoc(queryId = BigInt(Date.now()), instantDiscount = false) {
  const b = new BitBuilder()
    .storeUint(V15_OPCODES.TICKET_CLAIM, 32)
    .storeUint(BigInt(queryId), 64)
    .storeBit(Boolean(instantDiscount) ? 1 : 0);
  return encodeCellsBoc(b);
}

/** Build v17 StakeTicket TicketEarlyExit BOC: op(0x52540306, 32b) + queryId(64b) */
export function encodeEarlyExitBoc(queryId = BigInt(Date.now())) {
  const b = new BitBuilder()
    .storeUint(V15_OPCODES.TICKET_EARLY_EXIT, 32)
    .storeUint(BigInt(queryId), 64);
  return encodeCellsBoc(b);
}

/**
 * Build standard TEP-74 AskToTransfer BOC for staking A9 into v17/v16 RoundController.
 * Sends to user's A9 JettonWallet; forwards ^Cell(0x52540010 + roundId:uint32 + addr_none) with 0.15 GRAM.
 */
export function encodeStakeJettonTransferBoc({
  roundController,
  responseDestination,
  amountA9Raw,
  roundId,
  queryId = BigInt(Date.now()),
  forwardTonNano = V15_GAS.STAKE_FORWARD_NANO,
  protocolVersion = 'v17',
  network = null,
}) {
  assertValidBasechainAddress(roundController, 'roundController', network);
  assertValidBasechainAddress(responseDestination, 'responseDestination', network);
  if (BigInt(amountA9Raw) <= 0n) throw new Error('amountA9Raw must be positive');
  if (protocolVersion === 'v17.5' && (BigInt(amountA9Raw) < 100_000_000_000n ||
      BigInt(amountA9Raw) > 0xffffffffffffffffn || BigInt(forwardTonNano) !== 150_000_000n)) {
    throw new Error('Invalid v17.5 stake or forwarding amount');
  }
  if (!['v17.5', 'v17', 'v16'].includes(protocolVersion)) {
    throw new Error(`unsupported stake protocol version: ${protocolVersion}`);
  }
  const maxRoundId = 0xffffffff;
  const rId = Number(roundId);
  if (!Number.isInteger(rId) || rId < 1 || rId > maxRoundId) throw new Error(`roundId must be 1..${maxRoundId}`);

  const forwardCell = new BitBuilder()
    .storeUint(V15_OPCODES.STAKE_DEPOSIT_V16, 32)
    .storeUint(rId, 32)
    .storeUint(0, 2); // beneficiary = addr_none (uses transferInitiator)

  const root = new BitBuilder()
    .storeUint(V15_OPCODES.JETTON_TRANSFER, 32)
    .storeUint(BigInt(queryId), 64)
    .storeCoins(BigInt(amountA9Raw))
    .storeAddress(roundController)
    .storeAddress(responseDestination)
    .storeBit(0) // custom_payload = null
    .storeCoins(BigInt(forwardTonNano))
    .storeBit(1) // forward_payload = Either right (^Cell)
    .storeRef(forwardCell);

  return encodeCellsBoc(root);
}

/** Ready-to-sign TON Connect 2.0 tx for staking A9 via user's A9 JettonWallet */
export function buildV15StakeTx({
  userJettonWallet,
  roundController,
  userAddress,
  amountA9Raw,
  roundId,
  queryId = BigInt(Date.now()),
  protocolVersion = 'v17',
  network = null,
  expiresAt = null,
  stakeCloseAt,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  assertValidBasechainAddress(userJettonWallet, 'userJettonWallet', network);
  return {
    validUntil: lockValidUntil(stakeCloseAt, nowSec, expiresAt),
    messages: [
      {
        address: userJettonWallet,
        amount: V15_GAS.STAKE_TOTAL_NANO,
        payload: encodeStakeJettonTransferBoc({
          roundController,
          responseDestination: userAddress,
          amountA9Raw,
          roundId,
          queryId,
          protocolVersion,
          network,
        }),
      },
    ],
  };
}

/** Ready-to-sign TON Connect 2.0 tx for claiming principal + unlocked rewards (or 30% instant cashout) from StakeTicket */
export function buildV15ClaimTx(ticketAddress, queryId = BigInt(Date.now()), { network = null, instantDiscount = false } = {}) {
  assertValidBasechainAddress(ticketAddress, 'ticketAddress', network);
  const useDiscount = Boolean(instantDiscount);
  return {
    validUntil: resolveValidUntil(null),
    messages: [
      {
        address: ticketAddress,
        amount: useDiscount ? V15_GAS.DUAL_CLAIM_NANO : V15_GAS.CLAIM_NANO,
        payload: encodeTicketClaimBoc(queryId, useDiscount),
      },
    ],
  };
}

// E1 TicketClaim is exactly 96 bits. Do not append the old discount flag.
export function buildV175ClaimTx(ticketAddress, queryId, {
  network, nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  assertValidBasechainAddress(ticketAddress, 'ticketAddress', network);
  if (!['mainnet', 'testnet'].includes(network) || !Number.isSafeInteger(nowSec) || nowSec <= 0 ||
      nowSec > 0xffffffff - 300 || (!Number.isSafeInteger(queryId) && typeof queryId !== 'bigint' &&
        !(typeof queryId === 'string' && /^(0|[1-9]\d{0,19})$/.test(queryId)))) {
    throw new Error('Invalid v17.5 claim parameters');
  }
  const body = new BitBuilder().storeUint(OP.TICKET_CLAIM, 32).storeUint(queryId, 64);
  return {
    validUntil: resolveValidUntil(null, nowSec),
    messages: [{ address: ticketAddress, amount: AMOUNTS_NANO.MIN_CLAIM_VALUE.toString(), payload: encodeCellsBoc(body) }],
  };
}

/** Ready-to-sign TON Connect 2.0 tx for v17 lock-window Early Exit (85% refund / 15% burn) */
export function buildV17EarlyExitTx(ticketAddress, queryId = BigInt(Date.now()), {
  network = null, stakeCloseAt, nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  assertValidBasechainAddress(ticketAddress, 'ticketAddress', network);
  return {
    validUntil: lockValidUntil(stakeCloseAt, nowSec),
    messages: [
      {
        address: ticketAddress,
        amount: V15_GAS.DUAL_CLAIM_NANO,
        payload: encodeEarlyExitBoc(queryId),
      },
    ],
  };
}

/** Ready-to-sign TON Connect 2.0 tx for 0-contract promo hot-wallet claim (user pays 0.06 GRAM) */
export function buildV15PromoFeeTx({ payTo, feeRequiredNano = V15_GAS.PROMO_FEE_NANO, memo, expiresAt = null, network = null, nowSec = Math.floor(Date.now() / 1000) }) {
  assertValidBasechainAddress(payTo, 'payTo (promo hot wallet address)', network);
  if (!memo || !String(memo).startsWith('claim:')) throw new Error('valid claim:<id> memo is required');
  const feeNano = BigInt(feeRequiredNano || 0);
  if (feeNano <= 0n) throw new Error('feeRequiredNano must be positive');
  return {
    validUntil: resolveValidUntil(expiresAt, nowSec),
    messages: [
      {
        address: payTo,
        amount: feeNano.toString(),
        payload: encodeTextCommentBoc(memo),
      },
    ],
  };
}

/**
 * 冲关卡交易双消息 A9 直付：两笔独立 TEP-74 Jetton Transfer 均发往用户的 A9 JettonWallet，
 * payload 分别指向卖家与团队钱包，并携带同一笔订单 memo。96%/4% 的拆分由调用方传入，构造器不做二次随机。
 */
export function buildDualA9MarketTransferTx({
  userJettonWallet,
  sellerAddress,
  sellerA9Raw,
  teamWallet,
  teamFeeA9Raw,
  memo,
  userAddress,
  queryId = BigInt(Date.now()),
  network = null,
  expiresAt = null,
}) {
  assertValidBasechainAddress(userJettonWallet, 'userJettonWallet', network);
  assertValidBasechainAddress(sellerAddress, 'sellerAddress', network);
  assertValidBasechainAddress(teamWallet, 'teamWallet', network);
  assertValidBasechainAddress(userAddress, 'userAddress', network);
  const memoText = String(memo || '').trim();
  if (!memoText) throw new Error('memo is required');
  const shared = { responseDestination: userAddress, memo: memoText, queryId, network };
  const message = (destination, amountA9Raw) => ({
    address: userJettonWallet,
    amount: V15_GAS.A9_JETTON_TRANSFER_NANO,
    payload: encodeJettonTransferWithMemoBoc({ ...shared, destination, amountA9Raw }),
  });
  return {
    validUntil: resolveValidUntil(expiresAt),
    messages: [
      message(sellerAddress, sellerA9Raw),
      message(teamWallet, teamFeeA9Raw),
    ],
  };
}

/** 阶梯合成费：单笔 TEP-74 Jetton Transfer 将 A9 合成费转入团队钱包并附 fuse:<tier>:<ts> memo。 */
export function buildA9FusionFeeTx({
  userJettonWallet,
  teamWallet,
  fusionFeeA9Raw,
  memo,
  userAddress,
  queryId = BigInt(Date.now()),
  network = null,
  expiresAt = null,
}) {
  assertValidBasechainAddress(userJettonWallet, 'userJettonWallet', network);
  assertValidBasechainAddress(teamWallet, 'teamWallet', network);
  assertValidBasechainAddress(userAddress, 'userAddress', network);
  const memoText = String(memo || '').trim();
  if (!memoText) throw new Error('memo is required');
  return {
    validUntil: resolveValidUntil(expiresAt),
    messages: [
      {
        address: userJettonWallet,
        amount: V15_GAS.A9_JETTON_TRANSFER_NANO,
        payload: encodeJettonTransferWithMemoBoc({
          destination: teamWallet,
          responseDestination: userAddress,
          amountA9Raw: fusionFeeA9Raw,
          memo: memoText,
          queryId,
          network,
        }),
      },
    ],
  };
}

/** Ready-to-sign TON Connect 2.0 tx for 0-contract Chest Mall fixed-A9 direct payout */
export function buildV15PresaleTx({ payTo, tonNano, memo, expiresAt = null, network = null, nowSec = Math.floor(Date.now() / 1000) }) {
  assertValidBasechainAddress(payTo, 'payTo (presale hot wallet address)', network);
  if (!memo || !String(memo).startsWith('buy:')) throw new Error('valid buy:<orderId> memo is required');
  const amtNano = BigInt(tonNano || 0);
  if (amtNano <= 0n) throw new Error('tonNano must be positive');
  return {
    validUntil: resolveValidUntil(expiresAt, nowSec),
    messages: [
      {
        address: payTo,
        amount: amtNano.toString(),
        payload: encodeTextCommentBoc(memo),
      },
    ],
  };
}
