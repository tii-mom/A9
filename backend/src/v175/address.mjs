// A9 v17.5 — 确定性地址派生（Basechain / workchain 0）。
//
// 规则逐字段对应 contracts/v17.5：
// - StakeTicket: contracts/types.tolk calcDeployedTicket() + StakeTicket 的初始 TicketStorage
//   = rc(267) + owner(267) + roundId(32) + earlyAmountRaw(128) + lateAmountRaw(128) + principalDone(1)
//     + rewardClaimedRaw(128) + exited(1) + pending(1) + confirmSeq(64) + appliedDeposits 空 map(1)
//   = 1018 bits，无引用；StateInit = '00110' + refs [ticketCode, data]。
// - JettonWallet: contracts/jetton/storage.tolk calcDeployedJettonWallet()
//   = jettonBalance:coins(0)= '0000' + ownerAddress(267) + minterAddress(267) = 538 bits，无引用；
//   StateInit sets split_depth=8: '1'+5-bit depth+'0110' + refs [code, data]；the
//   address then takes its first 8 hash bits from the owner shard and the remaining
//   248 from StateInit, matching AutoDeployAddress.toShard.
// 旧 v17.4 C / v17.3 的代码哈希与地址均不可复用；测试用 contracts/v17.5/build/*.json 的当前产物校验。
import { cellFromBits, parseBoc, Cell } from '../ton-cell.mjs';
import { parseTonAddress } from '../ton-address.mjs';
import { V175_CODE } from './constants.mjs';
import { encodeAddressBits } from './codec.mjs';

export const TICKET_STORAGE_INIT_BITS = 1018;
export const JETTON_WALLET_STORAGE_INIT_BITS = 538;
export const JETTON_WALLET_SHARD_DEPTH = 8;
const JETTON_WALLET_STATEINIT_PREFIX = '1'
  + JETTON_WALLET_SHARD_DEPTH.toString(2).padStart(5, '0')
  + '0110';

export class V175AddressError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'V175AddressError';
    this.code = code;
  }
}

function basechainBits(address, label) {
  const parsed = parseTonAddress(address);
  if (!parsed) throw new V175AddressError('INVALID_ADDRESS', `${label} is not a valid TON address`);
  if (parsed.workchain !== 0) throw new V175AddressError('WRONG_WORKCHAIN', `${label} must be workchain 0 (Basechain)`);
  return encodeAddressBits(address, label);
}

function uintBits(value, bits, label) {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === 'string' && /^(?:0x[0-9a-f]+|0|[1-9]\d*)$/i.test(value.trim())) n = BigInt(value.trim());
  else throw new V175AddressError('INVALID_FIELD', `${label} must be an unsigned integer`);
  if (n < 0n || n >= (1n << BigInt(bits))) throw new V175AddressError('FIELD_OUT_OF_RANGE', `${label} must be uint${bits}`);
  return n.toString(2).padStart(bits, '0');
}

/** 接受 Cell、base64 BoC 字符串或构建产物对象 { code_boc64 } / { codeBoc64 }。 */
export function resolveCodeCell(input, label = 'code') {
  if (input instanceof Cell) return input;
  let boc = input;
  if (input && typeof input === 'object') boc = input.code_boc64 || input.codeBoc64 || input.boc;
  if (typeof boc !== 'string' || !boc) throw new V175AddressError('INVALID_CODE', `${label} must be a Cell, BoC string or build artifact { code_boc64 }`);
  let roots;
  try { roots = parseBoc(boc); } catch (e) { throw new V175AddressError('INVALID_CODE', `${label} is not a valid BoC: ${e?.message || e}`); }
  if (roots.length !== 1) throw new V175AddressError('INVALID_CODE', `${label} BoC must have exactly one root`);
  return roots[0];
}

/** TicketStorage 初始数据位串（1018 bits，appliedDeposits 空 map = 1 bit 0）。 */
export function ticketStorageInitBits({ rc, owner, roundId }) {
  const bits = basechainBits(rc, 'rc')
    + basechainBits(owner, 'owner')
    + uintBits(roundId, 32, 'roundId')
    + '0'.repeat(128) // earlyAmountRaw
    + '0'.repeat(128) // lateAmountRaw
    + '0' // principalDone
    + '0'.repeat(128) // rewardClaimedRaw
    + '0' // exited
    + '0' // pending
    + '0'.repeat(64) // confirmSeq
    + '0'; // appliedDeposits: empty HashmapE
  if (bits.length !== TICKET_STORAGE_INIT_BITS) throw new V175AddressError('INTERNAL_LENGTH', `ticket init bits ${bits.length}`);
  return bits;
}

/** WalletStorage 初始数据位串（538 bits，jettonBalance = 0 → coins 长度字节 0）。 */
export function jettonWalletStorageInitBits({ owner, jettonMaster }) {
  const bits = '0000' // jettonBalance: coins = 0 (VarUInteger 16 length byte 0)
    + basechainBits(owner, 'owner')
    + basechainBits(jettonMaster, 'jettonMaster');
  if (bits.length !== JETTON_WALLET_STORAGE_INIT_BITS) throw new V175AddressError('INTERNAL_LENGTH', `jetton wallet init bits ${bits.length}`);
  return bits;
}

/** StateInit TL-B：split_depth(无)=0, special(无)=0, code=1, data=1, library(无)=0 → '00110' + refs。 */
export function buildStateInitCell(code, data) {
  return cellFromBits('00110', [code, data]);
}

async function deriveAddress(code, dataBits) {
  const data = cellFromBits(dataBits);
  const stateInit = buildStateInitCell(code, data);
  return `0:${await stateInit.hashHex()}`;
}

async function deriveShardedWalletAddress(code, dataBits, owner) {
  const ownerParsed = parseTonAddress(owner);
  if (!ownerParsed || ownerParsed.workchain !== 0) {
    throw new V175AddressError('INVALID_ADDRESS', 'owner is not a valid Basechain TON address');
  }
  const data = cellFromBits(dataBits);
  const stateInit = cellFromBits(JETTON_WALLET_STATEINIT_PREFIX, [code, data]);
  const mixed = Uint8Array.from(await stateInit.hash());
  mixed[0] = ownerParsed.hash[0];
  const hex = Array.from(mixed, byte => byte.toString(16).padStart(2, '0')).join('');
  return `0:${hex}`;
}

/** 派生 StakeTicket 票据地址。ticketCode 必须使用 v17.5 构建产物 StakeTicket.code_boc64。 */
export async function deriveTicketAddress({ rc, owner, roundId, ticketCode }) {
  const code = resolveCodeCell(ticketCode, 'ticketCode');
  return deriveAddress(code, ticketStorageInitBits({ rc, owner, roundId }));
}

/** 派生 A9 JettonWallet 地址。jettonWalletCode 必须与 JettonMaster 内嵌钱包代码一致。 */
export async function deriveJettonWalletAddress({ owner, jettonMaster, jettonWalletCode }) {
  const code = resolveCodeCell(jettonWalletCode, 'jettonWalletCode');
  return deriveShardedWalletAddress(
    code,
    jettonWalletStorageInitBits({ owner, jettonMaster }),
    owner,
  );
}

/** Derive from the reviewed code commitment without shipping compiler artifacts inside the Worker. */
function codeReference(hash, depth) {
  return { depth: () => depth, hash: () => Uint8Array.from(hash.match(/../g), hex => parseInt(hex, 16)) };
}
export const pinnedTicketAddress = args => deriveAddress(codeReference(V175_CODE.stakeTicket, 7), ticketStorageInitBits(args));
export const pinnedWalletAddress = args => deriveShardedWalletAddress(
  codeReference(V175_CODE.jettonWallet, 6),
  jettonWalletStorageInitBits(args),
  args.owner,
);
