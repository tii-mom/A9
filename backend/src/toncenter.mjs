// A9 Protocol v15/v16 — Zero-dependency TonCenter v2/v3 HTTP client for live chain sync,
// cursor-paginated inbound scanning & downstream payout verification.
import { pinnedTicketAddress, pinnedWalletAddress } from './v175/address.mjs';
import { roundFromV175Stack, decodeGetWalletDataStack } from './v175/read-model.mjs';
import { decodeMessage } from './v175/codec.mjs';
import { V175_CODE } from './v175/constants.mjs';
import { addressKey, normalizeTonAddress, parseTonAddress as parseAccount } from './ton-address.mjs';
import { multisigAddress } from './card-supply-anchor.mjs';
import { parseBoc } from './ton-cell.mjs';
import { derivePayoutQueryId, derivePayoutCandidateQueryIds, MAX_PAYOUT_ATTEMPTS, fullChainHash } from './presale-hotwallet.mjs';
import {
  V174_TICKET_CODE_HASH,
  deriveV174TicketAddress,
  decodeV174TicketStack,
  decodeV174PoolScheduleStack,
  decodeV174RewardPoolBudgetStack,
  decodeV174RewardPreviewStack,
  verifyV174CodeHash,
} from './v174-chain-reader.mjs';

function isV174VersionFlag(protocolVersion) {
  const v = String(protocolVersion || '').trim().toLowerCase();
  return v === 'v17.4' || v === 'v17.4-c' || v === '17.4';
}

const VALID_ACCOUNT_STATES = new Set(['active', 'uninitialized', 'frozen']);
const OP_JETTON_TRANSFER_NOTIFICATION = 0x7362d09c;
const OP_JETTON_INTERNAL_TRANSFER = 0x178d4519;
const A9_CHAIN_IDENTITIES = {
  '-239': 'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk=',
  '-3': 'gj+B8wb/AmlPk1z1AhVI484rhrUpgSr2oSFIh56VoSg=',
};

function inboundCursorDigest(lt, hash) {
  if (lt === null && hash === null) return null;
  const digest = fullChainHash(hash);
  if (!digest || !/^[1-9]\d*$/.test(String(lt))) throw new Error('Invalid inbound cursor hash or lt');
  return digest;
}

// Both endpoints must identify the same known chain. Callers choose their own head/finality policy.
export function matchesTonChainIdentity(directChain, indexedChain, chainId) {
  return Object.hasOwn(A9_CHAIN_IDENTITIES, chainId)
    && [directChain, indexedChain].every(x => x && !x.error && x.success !== false && !(Number(x.code) >= 400)
      && (x.errors == null || (Array.isArray(x.errors) && !x.errors.length)))
    && directChain?.ok === true && directChain.result?.init?.workchain === -1
    && fullChainHash(directChain.result.init.root_hash) === fullChainHash(A9_CHAIN_IDENTITIES[chainId])
    && !indexedChain?.error && indexedChain?.ok !== false && indexedChain?.success !== false
    && indexedChain?.last?.workchain === -1 && indexedChain.last.global_id === Number(chainId)
    && Number.isSafeInteger(indexedChain.last.seqno) && indexedChain.last.seqno > 0;
}

function oneIndexedTransaction(envelope) {
  if (!envelope || envelope.error || envelope.ok === false || envelope.success === false
      || (envelope.errors && (!Array.isArray(envelope.errors) || envelope.errors.length))
      || Number(envelope.code) >= 400 || !Array.isArray(envelope.transactions)
      || envelope.transactions.length !== 1) return null;
  return envelope.transactions[0];
}

// Older indexers omit these fields. When present they must agree with the
// finalized successful receipt. Do not infer success from conflicting flags.
function consistentIndexedStatus(row) {
  return (row.finality === undefined || row.finality === 'finalized')
    && (row.emulated === undefined || row.emulated === false);
}

// A contradictory row must stop pagination before the cursor can move past it.
// Older v2 deployments omit the account and some indexer-only flags.
function checkInboundRow(tx, hotWalletAddress) {
  const hot = addressKey(hotWalletAddress);
  // An unconfirmed v2 row without a masterchain block is a normal cursor boundary.
  const awaitingBlock = ['unconfirmed', 'pending'].includes(tx.finality)
    && (tx.mc_block_seqno == null || tx.mc_block_seqno === 0)
    && (tx.emulated === undefined || tx.emulated === false);
  if ((!consistentIndexedStatus(tx) && !awaitingBlock) || tx.trace_incomplete
      || [tx.account, tx.in_msg?.destination].some(a => a !== undefined
        && (typeof a !== 'string' || !a || addressKey(a) !== hot))) {
    throw new Error('Conflicting inbound transaction status or account');
  }
}

// gram_refund_v15.tolk emits a single-cell text comment. TonCenter v3
// can return the decoded comment, the body, or both. Reject disagreements.
function refundMemo(msg) {
  const content = msg?.message_content;
  const values = [content?.decoded?.comment, msg?.comment].filter(value => value != null);
  if (content?.body != null) {
    try {
      const roots = parseBoc(content.body);
      const cell = roots[0];
      if (roots.length !== 1 || cell.exotic || cell.refs.length || cell.bits < 32 ||
          cell.bits % 8 || cell.readBits(0, 32) !== 0n) return null;
      values.push(new TextDecoder('utf-8', { fatal:true }).decode(cell.data.subarray(4, cell.bits / 8)));
    } catch { return null; }
  }
  if (!values.length) return undefined;
  return typeof values[0] === 'string' && values.every(v => v === values[0]) ? values[0] : null;
}

// A decoded string alone is not evidence of an ordinary GRAM transfer.
// Validate the v2 text payload or the v3 zero-opcode comment and reject
// conflicting representations. Keep legacy order memo parsing unchanged.
function nativeTopupEvidence(tx, msg, memo) {
  const d = tx.description;
  if ((memo && !memo.startsWith('A9:TOPUP:')) || d?.aborted || d?.destroyed || msg.bounced
      || d?.compute_ph?.success === false || d?.action?.success === false
      || typeof msg.source !== 'string' || !msg.destination || !/^[1-9]\d*$/.test(String(msg.value))
      || (typeof msg.value !== 'string' && !Number.isSafeInteger(msg.value))
      || (msg.opcode != null && !/^(?:0x)?0+$/i.test(String(msg.opcode)))) return;
  const content = msg.message_content;
  if (msg.msg_data) {
    if (content || msg.msg_data['@type'] !== 'msg.dataText' || msg.message !== memo
        || !/^[\x20-\x7e]+$/.test(memo) || msg.msg_data.text !== btoa(memo)) return;
  } else {
    const type = content?.decoded?.type ?? content?.decoded?.['@type'];
    if ((type != null && type !== 'text_comment')
        || (!content?.body && (msg.opcode == null || type !== 'text_comment'))) return;
    // v3 may return only the raw cell. Do not infer ordinary purchase memos from it.
    const comment = refundMemo(msg);
    if (!comment?.startsWith('A9:TOPUP:') || (memo && comment !== memo)) return;
    memo = comment;
  }
  return { nativeTopup: true, memo };
}

// Compare every available representation. A raw text body must be one
// complete zero-opcode snake, without ignored branches, suffixes or BOMs.
function exactAnchorText(msg, expected) {
  const content = msg.message_content;
  const values = [content?.decoded?.comment, msg.decoded_body?.text, msg.comment].filter(v => v != null);
  const type = content?.decoded?.type ?? content?.decoded?.['@type'];
  if ((type != null && type !== 'text_comment') ||
      (msg.opcode != null && !/^(?:0x)?0+$/i.test(String(msg.opcode)))) return false;
  for (const body of [content?.body, msg.body]) {
    if (body == null) continue;
    try {
      const roots = parseBoc(body);
      if (roots.length !== 1 || roots[0].readBits(0, 32) !== 0n) return false;
      const bytes = new TextEncoder().encode(expected);
      let index = 0, depth = 0;
      for (let cell = roots[0]; cell; cell = cell.refs[0]) {
        if (cell.exotic || cell.bits % 8 || cell.refs.length > 1 || ++depth > 5) return false;
        for (const byte of cell.data.subarray(depth === 1 ? 4 : 0, cell.bits / 8)) {
          if (bytes[index++] !== byte) return false;
        }
      }
      if (index !== bytes.length) return false;
      values.push(expected);
    } catch { return false; }
  }
  return values.length > 0 && values.every(v => v === expected);
}

function exactNano(value, amount) {
  return ((typeof value === 'string' && /^\d+$/.test(value)) || Number.isSafeInteger(value))
    && BigInt(value) === amount;
}

// TON masterchain sequence numbers are unsigned 32-bit integers. No coercion.
const validMc = n => Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff;

function checkBuyProof(tx, wallet, v2 = false) {
  const msg = tx.in_msg;
  const comments = [msg?.message_content?.decoded?.comment, msg?.comment, msg?.message]
    .filter(v => v != null);
  if (!comments.some(v => typeof v === 'string' && v.trim().startsWith('buy:'))) return;
  const receipt = v2 ? { ...tx, hash:tx.transaction_id.hash, now:tx.utime } : tx;
  const memo = v2 ? msg.message : msg.message_content?.decoded?.comment ?? msg.comment;
  if (!memo || comments.some(v => v !== memo)
      || !isFinalizedWalletTransaction(receipt, addressKey(wallet), 1, tx.mc_block_seqno)
      || msg.bounced !== false || !normalizeTonAddress(msg.source)
      || normalizeTonAddress(msg.destination) !== addressKey(wallet)
      || tx.aborted || tx.transaction_aborted || tx.bounced || tx.description.compute_ph.skipped)
    throw Error('UNVERIFIED_DELIVERY_PAYMENT');
}

function isFinalizedWalletTransaction(tx, expectedAccount, fromTime, throughBlock) {
  return Boolean(tx && fullChainHash(tx.hash) && addressKey(tx.account) === expectedAccount
    && consistentIndexedStatus(tx) && tx.description?.aborted === false
    && tx.description.compute_ph?.success === true && tx.description.action?.success === true
    && (tx.description.compute_ph.exit_code === undefined || tx.description.compute_ph.exit_code === 0)
    && (tx.description.action.result_code === undefined || tx.description.action.result_code === 0)
    && Number.isSafeInteger(tx.mc_block_seqno) && tx.mc_block_seqno > 0 && tx.mc_block_seqno <= throughBlock
    && Number.isSafeInteger(tx.now) && tx.now >= fromTime);
}

// Compare the complete cell on both hops, including the payload after the
// transfer amount. A message hash and a body hash identify different cells.
async function transferBodyHash(msg) {
  const [cell] = parseBoc(msg.message_content.body);
  const hash = await cell.hashHex();
  if (msg.message_content.hash !== undefined && fullChainHash(msg.message_content.hash) !== hash) return null;
  return hash;
}

function matchesA9InternalTransfer(msg, source, destination, owner, queryId, amount) {
  if (addressKey(msg?.source) !== source || addressKey(msg?.destination) !== destination || msg?.bounced !== false) return false;
  try {
    const roots = parseBoc(msg.message_content?.body);
    const cell = roots[0];
    if (roots.length !== 1 || cell.exotic || cell.bits < 100
        || (msg.opcode !== undefined && Number(msg.opcode) !== OP_JETTON_INTERNAL_TRANSFER)
        || cell.readBits(0, 32) !== BigInt(OP_JETTON_INTERNAL_TRANSFER)
        || cell.readBits(32, 64).toString() !== queryId) return false;
    const amountBytes = Number(cell.readBits(96, 4));
    const initiatorOffset = 100 + amountBytes * 8;
    const initiator = readStandardAddress(cell, initiatorOffset);
    return Boolean(initiator && initiator.address === owner && cell.readBits(100, amountBytes * 8) === amount);
  } catch {
    return false;
  }
}

// InternalTransferStep carries the exact TEP-74 forward payload on both
// JettonWallet hops. Never trust the indexer's decoded comment by itself.
function internalTransferMemo(msg) {
  try {
    const cell = parseIndexedBodyCell(msg);
    let pos = 100 + Number(cell.readBits(96, 4)) * 8;
    pos = readStandardAddress(cell, pos).nextOffset;
    pos = cell.readBits(pos, 2) === 0n ? pos + 2 : readStandardAddress(cell, pos).nextOffset;
    pos += 4 + Number(cell.readBits(pos, 4)) * 8;
    const referenced = cell.readBits(pos++, 1) === 1n;
    if (referenced ? cell.refs.length !== 1 || pos !== cell.bits : cell.refs.length !== 0) return null;
    const text = referenced ? cell.refs[0] : cell;
    if (referenced) pos = 0;
    if (text.exotic || text.refs.length || text.readBits(pos, 32) !== 0n) return null;
    pos += 32;
    const length = (text.bits - pos) / 8;
    if (!Number.isInteger(length) || length < 1) return null;
    const bytes = Uint8Array.from({ length }, (_, i) => Number(text.readBits(pos + i * 8, 8)));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { return null; }
}

// 按 apiBase 共享实例间节流槽位，避免同进程并发多实例突破 TonCenter 配额。
const REQUEST_SLOTS = new Map();

function deriveV3Base(v2Base) {
  const clean = String(v2Base || '').replace(/\/+$/, '');
  if (/\/api\/v3$/i.test(clean)) return clean;
  if (/\/api\/v2$/i.test(clean)) return clean.replace(/\/api\/v2$/i, '/api/v3');
  return `${clean}/v3`;
}

// A successful HTTP status is not proof of a successful indexer query. Never
// turn an error envelope, missing list, or malformed page into an empty scan.
function payoutPage(body, field, pageSize) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || body.ok === false || body.success === false || body.error
      || (body.errors && (!Array.isArray(body.errors) || body.errors.length))
      || (Number(body.code) >= 400)) return null;
  const rows = Object.hasOwn(body, field) ? body[field] : body.result;
  if (!Array.isArray(rows) || rows.length > pageSize
      || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) return null;
  const unsignedInteger = (value) => (typeof value === 'string' && /^\d+$/.test(value))
    || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  if (rows.some((row) => typeof row.destination !== 'string' || !row.destination.trim()
      || !unsignedInteger(field === 'messages' ? row.value : row.amount)
      || (field === 'jetton_transfers' && !unsignedInteger(row.query_id)))) return null;
  return rows;
}

function readStandardAddress(cell, bitOffset) {
  if (!cell || cell.bits < bitOffset + 267) return null;
  if (cell.readBits(bitOffset, 2) !== 2n || cell.readBits(bitOffset + 2, 1) !== 0n) return null;
  let workchain = Number(cell.readBits(bitOffset + 3, 8));
  if (workchain > 127) workchain -= 256;
  const hash = cell.readBits(bitOffset + 11, 256).toString(16).padStart(64, '0');
  return { address: `${workchain}:${hash}`, nextOffset: bitOffset + 267 };
}

const OP_TICKET_ADD_STAKE_V175 = 0x52540301;
const OP_TICKET_ADD_STAKE_ACK_V175 = 0x52540302;
const OP_TICKET_DEPOSIT_SETTLED_V175 = 0x52540309;

function parseIndexedBodyCell(msg) {
  try {
    const roots = parseBoc(msg?.message_content?.body);
    return roots.length === 1 ? roots[0] : null;
  } catch {
    return null;
  }
}

// v17.5 TicketAddStake: op32 + queryId64 + depositId64 + roundId32 + amount64 + isEarly1 + owner267 = 524 bits.
// Offsets are independent of the legacy v17.4 193-bit body.
export function decodeV175TicketAddStake(bodyBocOrCell) {
  try {
    const cell = bodyBocOrCell && typeof bodyBocOrCell === 'object' && typeof bodyBocOrCell.readBits === 'function'
      ? bodyBocOrCell : parseIndexedBodyCell({ message_content: { body: bodyBocOrCell } });
    if (!cell || cell.exotic || cell.refs.length || cell.bits !== 524) return null;
    if (Number(cell.readBits(0, 32)) !== OP_TICKET_ADD_STAKE_V175) return null;
    const queryId = cell.readBits(32, 64);
    const depositId = cell.readBits(96, 64);
    const roundId = Number(cell.readBits(160, 32));
    const amountRaw = cell.readBits(192, 64);
    const isEarlyBit = cell.readBits(256, 1);
    if (isEarlyBit !== 0n && isEarlyBit !== 1n) return null;
    const owner = readStandardAddress(cell, 257);
    if (!owner || owner.nextOffset !== 524) return null;
    return { queryId, depositId, roundId, amountRaw, isEarly: isEarlyBit === 1n, owner: owner.address };
  } catch {
    return null;
  }
}

// v17.5 TicketAddStakeAck: op32 + queryId64 + depositId64 + roundId32 + owner267 = 459 bits.
export function decodeV175TicketAddStakeAck(bodyBocOrCell) {
  try {
    const cell = bodyBocOrCell && typeof bodyBocOrCell === 'object' && typeof bodyBocOrCell.readBits === 'function'
      ? bodyBocOrCell : parseIndexedBodyCell({ message_content: { body: bodyBocOrCell } });
    if (!cell || cell.exotic || cell.refs.length || cell.bits !== 459) return null;
    if (Number(cell.readBits(0, 32)) !== OP_TICKET_ADD_STAKE_ACK_V175) return null;
    const queryId = cell.readBits(32, 64);
    const depositId = cell.readBits(96, 64);
    const roundId = Number(cell.readBits(160, 32));
    const owner = readStandardAddress(cell, 192);
    if (!owner || owner.nextOffset !== 459) return null;
    return { queryId, depositId, roundId, owner: owner.address };
  } catch {
    return null;
  }
}

// v17.5 TicketDepositSettled: op32 + depositId64 = 96 bits.
export function decodeV175TicketDepositSettled(bodyBocOrCell) {
  try {
    const cell = bodyBocOrCell && typeof bodyBocOrCell === 'object' && typeof bodyBocOrCell.readBits === 'function'
      ? bodyBocOrCell : parseIndexedBodyCell({ message_content: { body: bodyBocOrCell } });
    if (!cell || cell.exotic || cell.refs.length || cell.bits !== 96) return null;
    if (Number(cell.readBits(0, 32)) !== OP_TICKET_DEPOSIT_SETTLED_V175) return null;
    return { depositId: cell.readBits(32, 64) };
  } catch {
    return null;
  }
}

/** Decode the upstream TEP-74 TransferNotification enough to prove the payer. */
export function decodeTransferNotification(bodyBoc) {
  try {
    const roots = parseBoc(bodyBoc);
    if (roots.length !== 1 || roots[0].bits < 32 + 64 + 4) return null;
    const cell = roots[0];
    if (Number(cell.readBits(0, 32)) !== OP_JETTON_TRANSFER_NOTIFICATION) return null;
    const queryId = cell.readBits(32, 64);
    const amountBytes = Number(cell.readBits(96, 4));
    if (amountBytes > 15 || cell.bits < 100 + amountBytes * 8) return null;
    const amountRaw = cell.readBits(100, amountBytes * 8).toString();
    const sender = readStandardAddress(cell, 100 + amountBytes * 8);
    if (!sender) return null;
    return { queryId, amountRaw, transferInitiator: sender.address };
  } catch {
    return null;
  }
}

// The HTTP and Cron paths can examine the same order concurrently. A stale
// observer may neither move a newer checkpoint backwards nor remove it.
async function openScanCheckpoint(db, id, type, account) {
  const prior = db && await db.prepare(
    'SELECT detail_json FROM quest_card_events WHERE event_id = ? AND event_type = ?',
  ).bind(id, type).first();
  return {
    value: prior && JSON.parse(prior.detail_json),
    async save(value) {
      if (prior) {
        await db.prepare('UPDATE quest_card_events SET detail_json = ? WHERE event_id = ? AND detail_json = ?')
          .bind(JSON.stringify(value), id, prior.detail_json).run();
      } else if (db) {
        await db.prepare(`INSERT OR IGNORE INTO quest_card_events
          (event_id,event_type,actor_user_id,detail_json,created_at) VALUES(?,?,?,?,?)`)
          .bind(id, type, account, JSON.stringify(value), Math.floor(Date.now() / 1000)).run();
      }
    },
    async clear() {
      if (!prior) return true;
      const removed = await db.prepare('DELETE FROM quest_card_events WHERE event_id = ? AND detail_json = ?')
        .bind(id, prior.detail_json).run();
      return removed.meta?.changes === 1;
    },
  };
}

// Match v17/contracts/types.tolk RoundView in stack order. The public client
// still reads older layouts, but settlement must never infer missing fields.
const V17_ROUND_BITS = [8, 128, 128, 64, 64, 64, 128, 128, 128, 8, 256, 16, 32, 32, 128, 32];

function v17Address(item, field) {
  if (Array.isArray(item) && item.length === 2 && (item[0] === 'slice' || item[0] === 'cell')
      && typeof item[1]?.bytes === 'string') {
    const roots = parseBoc(item[1].bytes);
    const cell = roots[0];
    if (roots.length === 1 && !cell.exotic && cell.bits === 267 && cell.refs.length === 0) {
      const raw = readStandardAddress(cell, 0)?.address;
      if (raw?.startsWith('0:')) return raw;
    }
  }
  throw new Error(`Invalid v17 ${field} address`);
}

function assertV17RoundId(roundId) {
  if (!['string', 'number', 'bigint'].includes(typeof roundId)
      || !/^[1-9]\d{0,9}$/.test(String(roundId)) || BigInt(roundId) > 0xffffffffn) {
    throw new Error('Invalid v17 roundId');
  }
}

export class TonCenterClient {
  constructor({ apiBase, protocolVersion = null, v3ApiBase = null, apiKey = '', testnet = null, preferV3Inbound = null, fetchImpl = globalThis.fetch, minIntervalMs = null, maxRetries = 3, timeoutMs = 8000 } = {}) {
    if (!apiBase) throw new Error('TONCENTER_API_BASE is required');
    this.protocolVersion = String(protocolVersion || '').trim().toLowerCase();
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.v3ApiBase = v3ApiBase ? String(v3ApiBase).replace(/\/+$/, '') : deriveV3Base(this.apiBase);
    this.apiKey = apiKey;
    this.testnet = this.protocolVersion === 'v17.5' && testnet != null
      ? Boolean(testnet) : Boolean(testnet) || /testnet/i.test(this.apiBase);
    // 真实 TonCenter 节点优先使用基于索引库的 v3 /transactions 扫链，避免 v2 archival=false 命中剪枝块报 HTTP 500 并提供真实 mc_block_seqno 终局性
    this.inboundGaps = new Map();
    this.indexedInbound = new Set();
    this.awaitingV2Finality = new Set();
    this.preferV3Inbound = preferV3Inbound !== null ? Boolean(preferV3Inbound) : /toncenter\.com/i.test(this.apiBase);
    // Cloudflare workerd 禁止将 globalThis.fetch 挂载到实例上以 this.fetch(...) 方式调用（会触发 Illegal invocation）
    this.fetch = fetchImpl === globalThis.fetch && typeof globalThis.fetch === 'function'
      ? (...args) => globalThis.fetch(...args)
      : fetchImpl;
    this.minIntervalMs = minIntervalMs ?? (apiKey ? 0 : 1100);
    this.maxRetries = maxRetries;
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
    this._nextAllowedAt = 0;
  }

  _nextRequestSlot(now) {
    return Math.max(now, this._nextAllowedAt, REQUEST_SLOTS.get(this.apiBase)?.next || 0);
  }

  // Lower bound only. Include reservations already made by this isolate,
  // without reserving slots, guessing network latency or accounting for retries.
  minimumRequestDelayMs(count, now = Date.now()) {
    if (!(this.minIntervalMs > 0) || count < 1) return 0;
    return this._nextRequestSlot(now) - now + (count - 1) * this.minIntervalMs;
  }

  async _requestUrl(fullUrl, pathLabel, options = {}) {
    const headers = { 'content-type': 'application/json', ...(options.headers || {}) };
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let shared, slot;
      if (this.minIntervalMs > 0) {
        let now = Date.now();
        slot = this._nextRequestSlot(now);
        shared = REQUEST_SLOTS.get(this.apiBase) ?? { next: 0, afterStart: 0 };
        shared.next = this._nextAllowedAt = slot + this.minIntervalMs;
        REQUEST_SLOTS.set(this.apiBase, shared);
        // Several reserved timers can wake together after a stall. Recheck
        // the last actual start synchronously before dispatch, not completion.
        // Only timestamps cross request contexts in the same isolate.
        let wait = slot - now;
        while (wait > 0) {
          await new Promise(resolve => setTimeout(resolve, wait));
          now = Date.now();
          wait = Math.max(slot, shared.afterStart) - now;
        }
      }
      const signal = options.signal || (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(this.timeoutMs) : undefined);
      let res;
      try {
        const init = { ...options, headers, ...(signal ? { signal } : {}) };
        if (shared) {
          // Preparing the signal or options can itself stall. Account for
          // new delays once when estimating the remaining queue.
          const start = Date.now();
          const late = Math.max(0, start - Math.max(slot, shared.afterStart));
          shared.afterStart = start + this.minIntervalMs;
          shared.next = Math.max(shared.next + late, shared.afterStart);
        }
        res = await this.fetch(fullUrl, init);
      } catch (e) {
        if (attempt < this.maxRetries) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          continue;
        }
        throw new Error(`TonCenter network/timeout error on ${pathLabel}: ${e?.message || e}`);
      }
      if (res.ok) {
        try {
          return await res.json();
        } catch (e) {
          if (attempt < this.maxRetries) {
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
            continue;
          }
          throw new Error(`TonCenter JSON parse error on ${pathLabel}: ${e?.message || e}`);
        }
      }
      try { res.body?.cancel?.(); } catch {}
      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
        continue;
      }
      if ((res.status === 500 || res.status === 502 || res.status === 504 || res.status === 542) && attempt < this.maxRetries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      throw new Error(`TonCenter HTTP ${res.status} on ${pathLabel}`);
    }
    throw new Error(`TonCenter request exhausted retries on ${pathLabel}`);
  }

  async _request(path, options = {}) {
    return this._requestUrl(`${this.apiBase}${path}`, path, options);
  }

  async _requestV3(path, options = {}) {
    return this._requestUrl(`${this.v3ApiBase}${path}`, `v3:${path}`, options);
  }

  /** Call a TON get-method via TonCenter v2 /runGetMethod and return stack array. */
  async runGetMethod(address, method, stack = []) {
    const body = await this._request('/runGetMethod', {
      method: 'POST',
      body: JSON.stringify({ address, method, stack }),
    });
    if (!body?.ok || body?.result?.exit_code !== 0) {
      const err = new Error(`runGetMethod ${method} failed (exit=${body?.result?.exit_code})`);
      if (body?.ok && body?.result && typeof body.result.exit_code === 'number') {
        err.isTvmError = true;
        err.exitCode = body.result.exit_code;
      }
      throw err;
    }
    if (!Array.isArray(body.result.stack)) {
      throw new Error(`runGetMethod ${method} returned invalid stack`);
    }
    return body.result.stack;
  }

  /** Read a deployed wallet's ed25519 public key (get_public_key) as 64-char hex, or null. */
  async fetchWalletPublicKey(walletAddress) {
    const s = await this.runGetMethod(walletAddress, 'get_public_key');
    const n = TonCenterClient.parseStrictNum(s[0], { allowNegative: false });
    if (n === null || n <= 0n) return null;
    return n.toString(16).padStart(64, '0');
  }

  /**
   * 读取链上账户活跃状态与当前已部署代码 BoC（供 WalletTg 校验及未部署账户判零核查使用）。
   * 严格要求 body.result.state 存在且属于已知状态（active / uninitialized / frozen），
   * 缺失或非法时显式抛错，绝不默认当作 uninitialized。
   */
  async fetchWalletAccountState(walletAddress) {
    const q = new URLSearchParams({ address: walletAddress });
    const body = await this._request(`/getAddressInformation?${q.toString()}`, { method: 'GET' });
    if (!body?.ok || !body?.result || typeof body.result !== 'object') {
      throw new Error('getAddressInformation returned invalid response');
    }
    const rawState = typeof body.result.state === 'string' ? body.result.state.trim() : '';
    if (!VALID_ACCOUNT_STATES.has(rawState)) {
      throw new Error(`getAddressInformation missing or invalid account state: ${rawState || '<empty>'}`);
    }
    const rawBalance = body.result.balance !== undefined && body.result.balance !== null
      ? String(body.result.balance).trim()
      : '';
    const balanceNano = /^\d+$/.test(rawBalance) ? rawBalance : null;
    return {
      state: rawState,
      balanceNano,
      codeBoc: typeof body.result.code === 'string' && body.result.code.length > 0 ? body.result.code : null,
    };
  }

  /** Read native GRAM balance (in nano) of an account; throws if RPC response omits valid balance. */
  async fetchAccountBalanceNano(walletAddress) {
    const info = await this.fetchWalletAccountState(walletAddress);
    if (info.balanceNano === null) {
      throw new Error('getAddressInformation missing valid numeric balance');
    }
    return BigInt(info.balanceNano);
  }

  /**
   * Read JettonMaster.get_jetton_data() and strictly distinguish exact addr_none$00 / TVM null /
   * empty TVM list (renounced) from active admin address or malformed stack items.
   * Never infer renouncement from mintable === 0 alone.
   */
  async fetchJettonMasterState(jettonMasterAddress) {
    const s = await this.runGetMethod(jettonMasterAddress, 'get_jetton_data');
    if (!Array.isArray(s) || s.length < 3) {
      throw new Error(`get_jetton_data returned truncated stack (len=${s?.length ?? 0})`);
    }
    if (this.protocolVersion === 'v17.5') {
      const account = await this.fetchWalletAccountState(jettonMasterAddress);
      if (account.state !== 'active' || s.length !== 5 || s[4]?.[0] !== 'cell') throw new Error('Invalid v17.5 master');
      await verifyV174CodeHash(account.codeBoc, V175_CODE.jettonMaster, 'JettonMaster');
      await verifyV174CodeHash(s[4][1]?.bytes ?? s[4][1], V175_CODE.jettonWallet, 'master.walletCode');
    }
    const supply = TonCenterClient.parseStrictNum(s[0], { allowNegative: false });
    const mintableFlag = TonCenterClient.parseStrictNum(s[1], { allowNegative: true });
    if (supply === null || (mintableFlag !== 0n && mintableFlag !== -1n)) {
      throw new Error('get_jetton_data returned invalid supply or mintable flag');
    }
    const addrItem = s[2];
    if (!Array.isArray(addrItem) || addrItem.length < 1) {
      throw new Error('get_jetton_data missing admin_address stack item');
    }
    let adminAddress = null;
    const itemKind = addrItem[0];
    if (itemKind === 'list') {
      const payload = addrItem[1];
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.elements) || payload.elements.length !== 0) {
        throw new Error('get_jetton_data admin_address list must be empty TVM null list');
      }
      adminAddress = null;
    } else if (itemKind === 'null') {
      adminAddress = null;
    } else if (itemKind === 'slice' || itemKind === 'cell') {
      const addrBoc = addrItem[1]?.bytes;
      if (typeof addrBoc !== 'string' || !addrBoc) {
        throw new Error('get_jetton_data missing admin_address slice BOC');
      }
      const roots = parseBoc(addrBoc);
      if (roots.length !== 1) throw new Error('get_jetton_data admin_address BOC must have 1 root');
      const root = roots[0];
      if (root.bits === 2 && root.refs.length === 0 && root.readBits(0, 2) === 0n) {
        adminAddress = null;
      } else {
        adminAddress = decodeAddressFromCellBoc(addrBoc, { testnet: this.testnet });
        if (!adminAddress) throw new Error('get_jetton_data admin_address is neither addr_none nor addr_std');
      }
    } else {
      throw new Error(`get_jetton_data unsupported admin_address stack type: ${String(itemKind)}`);
    }
    const mintable = mintableFlag === -1n;
    return {
      totalSupplyRaw: supply.toString(),
      mintable,
      adminAddress,
      adminRenounced: !mintable && adminAddress === null,
    };
  }

  /**
   * 严格解析 TonCenter stack 中的数值项 ['num', '0x...' | '-0x...' | '123'] -> BigInt | null。
   * 缺失、类型错误、空字符串、非法格式或不允许负数时返回 null（绝不静默当 0n）。
   */
  static parseStrictNum(item, { allowNegative = false } = {}) {
    if (!Array.isArray(item) || item.length < 2 || item[0] !== 'num' || typeof item[1] !== 'string') {
      return null;
    }
    const raw = item[1].trim();
    if (!raw || !/^-?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(raw)) return null;
    let val;
    try {
      val = (raw.startsWith('-0x') || raw.startsWith('-0X'))
        ? -BigInt(raw.slice(1))
        : BigInt(raw);
    } catch {
      return null;
    }
    if (!allowNegative && val < 0n) return null;
    return val;
  }

  /** Parse num entry from TonCenter stack: ['num', '0x...' | '-0x...'] -> BigInt */
  static parseNum(item) {
    const parsed = TonCenterClient.parseStrictNum(item, { allowNegative: true });
    return parsed === null ? 0n : parsed;
  }

  /** Read v16.2 RoundController.get_protocol_state() directly from chain (strict stack validation). */
  async fetchProtocolState(roundControllerAddress) {
    const s = await this.runGetMethod(roundControllerAddress, 'get_protocol_state');
    if (!Array.isArray(s) || s.length < 9) {
      throw new Error(`get_protocol_state returned truncated stack (len=${s?.length ?? 0})`);
    }
    const reqNum = (idx, label) => {
      const v = TonCenterClient.parseStrictNum(s[idx], { allowNegative: false });
      if (v === null) throw new Error(`get_protocol_state invalid ${label} at stack[${idx}]`);
      return v;
    };
    const isV162 = s.length >= 10;
    const pendingTeamReleaseRaw = isV162 ? reqNum(8, 'pendingTeamReleaseRaw').toString() : '0';
    const pendingBurnRaw = isV162 ? reqNum(9, 'pendingBurnRaw').toString() : '0';
    const activeLockedRounds = isV162 ? 0n : reqNum(8, 'activeLockedRounds');
    return {
      currentRoundId: Number(reqNum(0, 'currentRoundId')),
      successCount: Number(reqNum(1, 'successCount')),
      poolRemainingRaw: reqNum(2, 'poolRemainingRaw').toString(),
      carryRaw: reqNum(3, 'carryRaw').toString(),
      teamPoolRemainingRaw: reqNum(4, 'teamPoolRemainingRaw').toString(),
      teamCarryRaw: reqNum(5, 'teamCarryRaw').toString(),
      lastSuccessAt: Number(reqNum(6, 'lastSuccessAt')),
      endAt: Number(reqNum(7, 'endAt')),
      pendingTeamReleaseRaw,
      pendingBurnRaw,
      activeLockedRounds: activeLockedRounds <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(activeLockedRounds) : null,
      activeLockedRoundsRaw: activeLockedRounds.toString(),
    };
  }

  /** 读取 v17.4 C RoundController.get_pool_schedule()（5 字段）。 */
  async fetchPoolSchedule(roundControllerAddress) {
    const stack = await this.runGetMethod(roundControllerAddress, 'get_pool_schedule');
    return decodeV174PoolScheduleStack(stack);
  }

  /** 读取 v17.4 C RoundController.get_reward_pool_budget()（4 字段）。 */
  async fetchRewardPoolBudget(roundControllerAddress) {
    const stack = await this.runGetMethod(roundControllerAddress, 'get_reward_pool_budget');
    return decodeV174RewardPoolBudgetStack(stack);
  }

  /** 读取 v17.4 C RoundController.get_reward_preview(roundId, stakeAmountRaw)（4 字段）。 */
  async fetchRewardPreview(roundControllerAddress, roundId, stakeAmountRaw) {
    assertV17RoundId(roundId);
    const amountStr = String(stakeAmountRaw ?? '');
    if (!/^(?:0|[1-9]\d{0,38})$/.test(amountStr) || BigInt(amountStr) >= (1n << 128n)) {
      throw new Error('Invalid v17.4 stakeAmountRaw');
    }
    const stack = await this.runGetMethod(roundControllerAddress, 'get_reward_preview', [
      ['num', String(roundId)],
      ['num', amountStr],
    ]);
    return decodeV174RewardPreviewStack(stack);
  }

  /** Read RoundController.get_round(roundId) directly from chain (16-item v17, 15-item v16.2 & legacy 17-item stack). */
  async fetchRound(roundControllerAddress, roundId, options = {}) {
    const strictV17 = options?.strictV17 === true;
    if (strictV17) assertV17RoundId(roundId);
    const e1 = this.protocolVersion === 'v17.5' || options.protocolVersion === 'v17.5';
    if (e1) assertV17RoundId(roundId);
    const s = await this.runGetMethod(roundControllerAddress, 'get_round', [['num', String(roundId)]]);
    if (e1) return roundFromV175Stack(s);
    if (strictV17 && s?.length !== V17_ROUND_BITS.length) {
      throw new Error('get_round requires the 16-field v17 RoundView');
    }
    if (!Array.isArray(s) || (s.length !== 16 && s.length !== 15 && s.length < 17)) {
      throw new Error(`get_round(${roundId}) returned truncated stack (len=${s?.length ?? 0})`);
    }
    const reqNum = (idx, label) => {
      const v = TonCenterClient.parseStrictNum(s[idx], { allowNegative: false });
      if (v === null || (strictV17 && (s[idx].length !== 2 || v >= (1n << BigInt(V17_ROUND_BITS[idx]))
          || (V17_ROUND_BITS[idx] === 64 && v > BigInt(Number.MAX_SAFE_INTEGER))))) {
        throw new Error(`get_round(${roundId}) invalid ${label} at stack[${idx}]`);
      }
      return v;
    };
    const isV17 = s.length === 16;
    const isV162 = s.length === 15;
    const totalStakeRaw = reqNum(6, 'totalStakeRaw').toString();
    const slot7Raw = reqNum(7, isV17 ? 'earlyStakeRaw' : 'totalWeightRaw').toString();
    if (strictV17 && BigInt(slot7Raw) > BigInt(totalStakeRaw)) {
      throw new Error('get_round earlyStakeRaw exceeds totalStakeRaw');
    }
    return {
      status: Number(reqNum(0, 'status')),
      targetPriceUsdE8: reqNum(1, 'targetPriceUsdE8').toString(),
      twap24hUsdE8: reqNum(2, 'twap24hUsdE8').toString(),
      stakeOpenAt: Number(reqNum(3, 'stakeOpenAt')),
      stakeCloseAt: Number(reqNum(4, 'stakeCloseAt')),
      settledAt: Number(reqNum(5, 'settledAt')),
      totalStakeRaw,
      earlyStakeRaw: isV17 ? slot7Raw : '0',
      totalWeightRaw: isV17 ? totalStakeRaw : slot7Raw,
      rewardBudgetRaw: reqNum(8, 'rewardBudgetRaw').toString(),
      qualifiedCandles: Number(reqNum(9, 'qualifiedCandles')),
      candleHash: `0x${reqNum(10, 'candleHash').toString(16).padStart(64, '0')}`,
      immediateBps: Number(reqNum(11, 'immediateBps')),
      vestingSeconds: (isV17 || isV162) ? Number(reqNum(12, 'vestingSeconds')) : 3456000,
      earlyWindowSeconds: isV17 ? Number(reqNum(13, 'earlyWindowSeconds')) : 21600,
      lockedSlices: (isV17 || isV162) ? 0 : Number(reqNum(12, 'lockedSlices')),
      unlockedSlices: (isV17 || isV162) ? 0 : Number(reqNum(13, 'unlockedSlices')),
      burnedSlices: (isV17 || isV162) ? 0 : Number(reqNum(14, 'burnedSlices')),
      lockedTotalRaw: reqNum(isV17 ? 14 : (isV162 ? 13 : 15), 'lockedTotalRaw').toString(),
      stakeCount: Number(reqNum(isV17 ? 15 : (isV162 ? 14 : 16), 'stakeCount')),
    };
  }

  /**
   * 判定 TON 标准的「未初始化账户 non-bounceable 纯收款」：
   * 账户处于 uninit/nonexist 时收到 bounce=false 的普通 GRAM 转账，TVM 会跳过 compute（no_state）
   * 并按 TL-B 标记 description.aborted=true，但资金已全额记入 credit_ph 且未发生 bounce。
   * 仅当全部 5 项条件严格同时满足时才视为合法入账，其余任何 aborted 均继续拒绝。
   */
  _isUninitNoStateCredit(tx, inMsg, valBig) {
    const d = tx?.description;
    if (!d || d.aborted !== true || d.destroyed === true) return false;
    if (d.bounce) return false;
    if (inMsg?.bounced === true || inMsg?.bounce !== false) return false;
    const c = d.compute_ph;
    if (!c || c.skipped !== true || c.reason !== 'no_state') return false;
    try {
      const credited = BigInt(String(d.credit_ph?.credit ?? '0'));
      return credited > 0n && credited === valBig;
    } catch {
      return false;
    }
  }

  /**
   * 规范化单条 TonCenter v2 交易记录。
   * 仅当未发生 bounced/aborted（或满足严格 uninit no_state 纯收款）且具备完整 txHash 时作为有效入账候选。
   */
  _normalizeInboundTx(tx, hotWalletAddress, { requireMasterchainFinality = false } = {}) {
    const inMsg = tx?.in_msg;
    if (!inMsg || !inMsg.source) return null;
    checkInboundRow(tx, hotWalletAddress);
    const hash = tx.transaction_id?.hash;
    if (!fullChainHash(hash)) return null;
    const lt = tx.transaction_id?.lt ? String(tx.transaction_id.lt) : null;
    const memo = typeof inMsg.message === 'string' ? inMsg.message.trim() : '';
    const mcConfirmed = validMc(tx.mc_block_seqno);
    const valBig = BigInt(String(inMsg.value || '0'));
    const rawAborted = Boolean(tx.description?.aborted);
    const effectiveAborted = rawAborted && !this._isUninitNoStateCredit(tx, inMsg, valBig);
    return {
      txHash: hash,
      lt,
      finality: mcConfirmed ? 'finalized' : 'pending',
      to: inMsg.destination || hotWalletAddress,
      from: inMsg.source,
      valueNano: String(inMsg.value || '0'),
      memo,
      ...(mcConfirmed && nativeTopupEvidence(tx, inMsg, memo)),
      mcBlockSeqno: mcConfirmed ? tx.mc_block_seqno : null,
      bounced: Boolean(inMsg.bounced),
      aborted: effectiveAborted,
      utime: Number(tx.utime || 0),
    };
  }

  /**
   * Fetch recent inbound TON transfers to a hot wallet (promo or presale).
   * Preserves real destination, bounced, and aborted flags so failed bouncebacks
   * are never mistaken for new customer deposits.
   */
  async fetchInboundTransfers(hotWalletAddress, limit = 30) {
    const q = new URLSearchParams({ address: hotWalletAddress, limit: String(limit), archival: 'false' });
    const body = await this._request(`/getTransactions?${q.toString()}`, { method: 'GET' });
    if (body?.ok !== true || !Array.isArray(body.result)) throw new Error('Invalid inbound transaction page');
    const out = [];
    let highestBlock = 0;
    if (body.result.length >= limit || body.error || body.success === false || body.errors?.length)
      throw Error('Incomplete inbound transaction page');
    for (const tx of body.result) {
      if (!fullChainHash(tx?.transaction_id?.hash)) {
        throw new Error('Invalid inbound transaction boundary');
      }
      checkInboundRow(tx, hotWalletAddress);
      if (!validMc(tx.mc_block_seqno)) throw Error('Unverified inbound transaction');
      highestBlock = Math.max(highestBlock,tx.mc_block_seqno);
      checkBuyProof(tx,hotWalletAddress,true);
      const norm = this._normalizeInboundTx(tx, hotWalletAddress);
      if (norm) out.push(norm);
    }
    await this._requireInboundHead(highestBlock);
    return out;
  }

  _normalizeV3InboundTx(tx, hotWalletAddress, { requireMasterchainFinality = true } = {}) {
    const inMsg = tx?.in_msg;
    if (!inMsg?.source || !fullChainHash(tx.hash) || !tx.lt) return null;
    checkInboundRow(tx, hotWalletAddress);
    if (inMsg.bounced === true) return null;
    const val = BigInt(inMsg.value || '0');
    if (val <= 0n) return null;
    if (tx?.description?.aborted === true && !this._isUninitNoStateCredit(tx, inMsg, val)) return null;

    const mcSeqno = tx.mc_block_seqno;
    const hasMcFinality = validMc(mcSeqno);
    if (requireMasterchainFinality && !hasMcFinality) return null;

    let memo = '';
    const decoded = inMsg.message_content?.decoded;
    if (decoded && typeof decoded.comment === 'string') {
      memo = decoded.comment.trim();
    } else if (typeof inMsg.comment === 'string') {
      memo = inMsg.comment.trim();
    }
    return {
      txHash: String(tx.hash),
      lt: String(tx.lt),
      utime: Number(tx.now || 0),
      to: String(inMsg.destination || tx.account || hotWalletAddress),
      from: String(inMsg.source),
      valueNano: val.toString(),
      memo,
      ...nativeTopupEvidence(tx, inMsg, memo),
      finality: hasMcFinality ? 'finalized' : 'unconfirmed',
      mcBlockSeqno: hasMcFinality ? mcSeqno : null,
    };
  }

  async _fetchInboundTransfersSinceV3(
    hotWalletAddress,
    { cursorLt = null, cursorHash = null, pageSize = 50, maxPages = 20, requireCursorMatch = false, startUtime = 0,
      gap = null, covered = false } = {},
  ) {
    if (!Number.isSafeInteger(startUtime) || startUtime < 0) throw new Error('Invalid inbound scan startUtime');
    pageSize = Math.min(100, Math.max(1, Math.floor(Number(pageSize) || 50)));
    maxPages = Math.min(100, Math.max(1, Math.floor(Number(maxPages) || 20)));
    const cursorDigest = inboundCursorDigest(cursorLt, cursorHash);
    let highestBlock = 0;
    const stopLt = cursorLt ? BigInt(cursorLt) : 0n;
    const target = gap && BigInt(gap.lt);
    let currentStartLt = stopLt;
    const collected = [];
    let newestCursor = null;
    let truncated = false;
    let hasUnfinalized = false;
    const seenPages = new Set();
    for (let page = 0; page < maxPages; page += 1) {
      // A cold scan starts at the explicit ledger epoch (genesis by default), never at the newest page.
      // Every saved prefix is contiguous; the existing chain_scan_cursors table is sufficient to resume it.
      const params = new URLSearchParams({ account: hotWalletAddress, limit: String(pageSize),
        start_lt: currentStartLt.toString(), sort: 'asc' });
      if (!cursorLt && startUtime > 0) params.set('start_utime', String(startUtime));
      const body = await this._requestV3(`/transactions?${params}`, { method: 'GET' });
      if (!body || body.ok === false || body.success === false || body.error
          || (body.errors && (!Array.isArray(body.errors) || body.errors.length)) || Number(body.code) >= 400
          || !Array.isArray(body.transactions)
          || body.transactions.length > pageSize) throw new Error('Invalid inbound transaction page');
      const rows = body.transactions;
      // Runner scans use the inclusive start_lt. Do not treat a missing
      // boundary (including an empty page) as proof of continuous coverage.
      if (requireCursorMatch && cursorLt && page === 0 && String(rows[0]?.lt) !== String(cursorLt))
        throw new Error('Inbound cursor not reached');
      const fingerprint = JSON.stringify(rows);
      if (rows.length && seenPages.has(fingerprint)) throw new Error('Repeated inbound transaction page');
      seenPages.add(fingerprint);
      let lastLt = null;
      for (const tx of rows) {
        const digest = fullChainHash(tx?.hash);
        if (!digest || !/^[1-9]\d*$/.test(String(tx.lt || '')))
          throw new Error('Invalid inbound transaction boundary');
        const lt = BigInt(tx.lt);
        if (lt < currentStartLt || (lastLt !== null && lt <= lastLt))
          throw new Error('Non-monotonic inbound transaction page');
        lastLt = lt;
        checkInboundRow(tx, hotWalletAddress);
        if (!validMc(tx.mc_block_seqno)) {
          hasUnfinalized = true;
          break;
        }
        highestBlock = Math.max(highestBlock, tx.mc_block_seqno);
        // The highest V2 row can be a non-payment. Check raw finalized history,
        // including the inclusive anchor, before normalizing or skipping any row.
        if (gap && lt === target) {
          if (digest !== gap.hash) throw Error('Inbound backlog hash mismatch');
          covered = true;
        }
        if (gap && !covered && lt > target) throw Error('Inbound backlog boundary skipped');
        if (cursorLt && lt === stopLt) {
          if (digest !== cursorDigest) throw new Error('Inbound cursor hash mismatch');
          continue;
        }
        newestCursor = { lt: String(tx.lt), hash: String(tx.hash) };
        const normalized = this._normalizeV3InboundTx(tx, hotWalletAddress, { requireMasterchainFinality: true });
        checkBuyProof(tx, hotWalletAddress);
        if (normalized) collected.push(normalized);
      }
      if (hasUnfinalized || rows.length < pageSize) break;
      if (lastLt === null) throw new Error('Inbound page has no continuation boundary');
      currentStartLt = lastLt + 1n;
      if (page === maxPages - 1) truncated = true;
    }
    const verifiedHead = await this._requireInboundHead(highestBlock);
    if (gap && !covered && !truncated) throw Error('Inbound backlog boundary not reached');
    return { ...(gap && covered ? { coveredGap:gap } : {}),
      verifiedHead, highestBlock, transfers: collected, nextCursor: newestCursor, reachedCursor: true, truncated, hasUnfinalized,
      scanComplete: !truncated && !hasUnfinalized,
      canAdvanceCursor: Boolean(newestCursor) || (!truncated && !hasUnfinalized) };
  }

  /**
   * 基于持久化 (lt, hash) 游标向后分页补扫全部增量入账，彻底突破 30 笔窗口上限。
   * - 真实 TonCenter 优先走索引库 v3 /transactions（抗剪枝块 500 并自带 mc_block_seqno 主链终局）；
   * - 非 TonCenter 或自定义端点先走 v2 /getTransactions，遇 HTTP 5xx 自动降级到 v3 /transactions；
   * - 按 lt 升序（由旧到新）返回增量 transfers，保证消费顺序确定。
   */
  async fetchInboundTransfersSince(
    hotWalletAddress,
    { cursorLt = null, cursorHash = null, pageSize = 50, maxPages = 20, requireMasterchainFinality = false, requireCursorMatch = false, startUtime = 0,
      gap = null, coveredGap = null, rememberGap = null, beginV2 = null } = {},
  ) {
    const key = addressKey(hotWalletAddress);
    // Standalone scans retain their boundary locally. The executing runner
    // additionally persists it before the first request to the other index.
    if (!beginV2) gap ||= this.inboundGaps.get(key);
    const ascending = async () => {
      if (gap && rememberGap) await rememberGap(gap);
      const page = await this._fetchInboundTransfersSinceV3(hotWalletAddress, {
        cursorLt, cursorHash, pageSize, maxPages, startUtime, gap,
        requireCursorMatch: Boolean(gap) || requireCursorMatch,
        covered: Boolean(gap && coveredGap?.lt === gap.lt && coveredGap.hash === gap.hash),
      });
      if (gap && page.scanComplete) {
        this.inboundGaps.delete(key);
        this.indexedInbound.add(key);
      }
      return page;
    };
    // A raw V2 boundary can be known before finality. Recheck it on the
    // same reader; this routing hint cannot authorize or replace the proof.
    const recheck = this.awaitingV2Finality.delete(key);
    if ((gap && !recheck) || this.preferV3Inbound || this.indexedInbound.has(key) || startUtime > 0) return ascending();
    // A pending intent survives even if the process dies before parsing page one.
    // Never substitute an unanchored index page for a failed descending read.
    if (beginV2 && !gap) await beginV2();

    const cursorDigest = inboundCursorDigest(cursorLt, cursorHash);
    const stopLt = cursorLt ? BigInt(cursorLt) : null;
    const seenHashes = new Set();
    const collected = [];
    const seenAll = [];
    let highestBlock = 0;
    pageSize = Math.min(100, Math.max(1, Math.floor(Number(pageSize) || 50)));
    maxPages = Math.min(100, Math.max(1, Math.floor(Number(maxPages) || 20)));
    let pageLt = null;
    let pageHash = null;
    const pinTop = async () => {
      const top = seenAll.reduce((a,b) => BigInt(a.lt) > BigInt(b.lt) ? a : b);
      const target = { lt:top.lt, hash:fullChainHash(top.hash) };
      if (beginV2) await rememberGap(target);
      else this.inboundGaps.set(key, target);
      gap = target;
    };
    const fallback = async () => {
      if (!gap && beginV2) throw Error('Unresolved inbound scan');
      if (!gap && seenAll.length) await pinTop();
      return ascending();
    };
    let reachedCursor = false;
    let truncated = false;

    try {
      for (let page = 0; page < maxPages; page += 1) {
        const params = { address: hotWalletAddress, limit: String(pageSize), archival: 'false' };
        if (pageLt && pageHash) {
          params.lt = pageLt;
          params.hash = pageHash;
        }
        const q = new URLSearchParams(params);
        const body = await this._request(`/getTransactions?${q.toString()}`, { method: 'GET' });
        if (body?.ok !== true || !Array.isArray(body.result)) throw new Error('Invalid inbound transaction page');
        const rows = body.result;
        if (rows.length > pageSize || body.error || body.success === false || body.errors?.length)
          throw Error('Invalid inbound transaction page');
        if (!rows.length) {
          reachedCursor = !requireCursorMatch || stopLt === null;
          break;
        }

        let hitBoundary = false;
        for (const tx of rows) {
          const hash = tx?.transaction_id?.hash;
          const ltStr = tx?.transaction_id?.lt ? String(tx.transaction_id.lt) : null;
          const digest = fullChainHash(hash);
          if (!digest || !/^[1-9]\d*$/.test(ltStr || '')) {
            throw new Error('Invalid inbound transaction boundary');
          }

          checkInboundRow(tx, hotWalletAddress);
          if (!validMc(tx.mc_block_seqno)) {
            seenAll.push({ lt:ltStr, hash, finalized:false });
            continue;
          }
          highestBlock = Math.max(highestBlock, tx.mc_block_seqno);
          if (stopLt !== null && BigInt(ltStr) <= stopLt) {
            if (requireCursorMatch && BigInt(ltStr) !== stopLt) throw new Error('Inbound cursor not reached');
            if (BigInt(ltStr) === stopLt && digest !== cursorDigest) throw new Error('Inbound cursor hash mismatch');
            hitBoundary = true;
            reachedCursor = true;
            break;
          }
          checkBuyProof(tx, hotWalletAddress, true);
          if (seenHashes.has(digest)) continue;
          seenHashes.add(digest);
          seenAll.push({ lt: ltStr, hash, finalized: true });

          const norm = this._normalizeInboundTx(tx, hotWalletAddress, { requireMasterchainFinality });
          if (norm) collected.push(norm);
        }

        // Persist the observation before another network call, including
        // pagination and head validation. It grants no authority on its own.
        if (page === 0 && beginV2 && !gap && seenAll.some(item => BigInt(item.lt) > (stopLt ?? 0n))) {
          await pinTop();
        }
        if (gap && seenAll.some(item => !item.finalized)) this.awaitingV2Finality.add(key);
        if (hitBoundary || rows.length < pageSize) {
          reachedCursor = hitBoundary || !requireCursorMatch || stopLt === null;
          break;
        }
        const oldest = rows[rows.length - 1];
        const nextLt = oldest?.transaction_id?.lt ? String(oldest.transaction_id.lt) : null;
        const nextHash = oldest?.transaction_id?.hash || null;
        if (!nextLt || !nextHash || (nextLt === pageLt && fullChainHash(nextHash) === fullChainHash(pageHash))) {
          break;
        }
        pageLt = nextLt;
        pageHash = nextHash;
        if (page === maxPages - 1) truncated = !reachedCursor;
      }
    } catch (e) {
      if (beginV2 && !gap) throw e;
      if (this.v3ApiBase && /HTTP 5\d\d/.test(String(e?.message || ''))) {
        if (seenAll.some(item => !item.finalized)) throw e;
        if (highestBlock) await this._requireInboundHead(highestBlock);
        return fallback();
      }
      throw e;
    }

    // A descending page cannot be saved as an ascending prefix. Restart
    // from the durable boundary on the indexed reader with the same budget.
    if (truncated && !seenAll.some(item => !item.finalized)) {
      await this._requireInboundHead(highestBlock);
      if (!beginV2) this.preferV3Inbound = true;
      try {
        return await fallback();
      } catch {
        throw Object.assign(Error('INBOUND_BACKLOG_UNAVAILABLE'), { code:'INBOUND_BACKLOG_UNAVAILABLE' });
      }
    }

    // 按逻辑时间 lt 升序返回（老交易先入账），并严格计算不越过任何未终局交易的安全游标
    collected.sort((a, b) => {
      const la = a.lt ? BigInt(a.lt) : 0n;
      const lb = b.lt ? BigInt(b.lt) : 0n;
      if (la < lb) return -1;
      if (la > lb) return 1;
      return (a.utime || 0) - (b.utime || 0);
    });
    seenAll.sort((a, b) => {
      const la = BigInt(a.lt);
      const lb = BigInt(b.lt);
      return la < lb ? -1 : (la > lb ? 1 : 0);
    });
    let safeCursor = null;
    if (reachedCursor && !truncated) {
      for (const item of seenAll) {
        if (!item.finalized) break; // 绝不越过未终局交易推进游标
        safeCursor = { lt: item.lt, hash: item.hash };
      }
    }

    const hasUnfinalized = seenAll.some(item => !item.finalized);
    const scanComplete = reachedCursor && !truncated && !hasUnfinalized;
    const verifiedHead = await this._requireInboundHead(highestBlock);
    return {
      ...(beginV2 && scanComplete && !seenAll.length ? {emptyV2:true} : {}),
      ...(gap && scanComplete && safeCursor?.lt === gap.lt && fullChainHash(safeCursor.hash) === gap.hash
        ? {coveredGap:gap} : {}),
      verifiedHead, highestBlock, scanComplete, hasUnfinalized,
      transfers: collected,
      nextCursor: safeCursor,
      reachedCursor,
      truncated,
      // v2 倒序回溯只有在完整接上旧游标且未截断时才无空洞，允许推进游标
      canAdvanceCursor: scanComplete || Boolean(safeCursor && reachedCursor && !truncated),
    };
  }

  static normalizeTxHashHex(input) {
    return fullChainHash(input);
  }

  // Validate even an empty history. A successful scan also gates queued payouts.
  async _requireInboundHead(highestBlock) {
    const head = await this._verifiedPaymentHead();
    if (!validMc(head) || highestBlock > head) throw Error('UNVERIFIED_DELIVERY_PAYMENT');
    return head;
  }

  async _verifiedPaymentHead({ allowMissingDirectHead = false } = {}) {
    const [direct, indexed] = await Promise.all([this._request('/getMasterchainInfo'), this._requestV3('/masterchainInfo')]);
    const last = direct?.result?.last;
    if (!matchesTonChainIdentity(direct, indexed, this.testnet ? -3 : -239)) return null;
    if (!validMc(indexed.last.seqno) || (last?.global_id !== undefined
        && last.global_id !== indexed.last.global_id)) return null;
    if (allowMissingDirectHead && last === undefined) return indexed.last.seqno;
    if (last?.workchain !== -1 || !validMc(last.seqno)) return null;
    return Math.min(last.seqno, indexed.last.seqno);
  }

  /** Prove the wallet emitted no possible payment to the specified recipients. */
  async verifyMarketNoPayment({ senderAddress, minUtime, expiresAt, jettonMasterAddress, paymentRecipients, paymentMemo, stakeIntentId, orderId }, progressDb = null) {
    const pending = { state: 'PENDING' };
    if (!senderAddress || !Number.isSafeInteger(minUtime) || minUtime <= 0
        || !Number.isSafeInteger(expiresAt) || expiresAt <= minUtime
        || expiresAt > Number.MAX_SAFE_INTEGER - 60) return pending;
    const account = addressKey(senderAddress);
    const state = await this._request(`/getAddressInformation?${new URLSearchParams({ address: senderAddress })}`);
    const head = state?.result?.last_transaction_id;
    const block = state?.result?.block_id;
    if (state?.ok !== true || !head || !block?.root_hash || String(block.shard || '') === '') return pending;

    const blockHash = TonCenterClient.normalizeTxHashHex(block.root_hash);
    if (!/^[a-f0-9]{64}$/.test(blockHash || '')) return pending;
    const blockParams = new URLSearchParams({ workchain: block.workchain, shard: block.shard, seqno: block.seqno });
    const header = await this._request(`/getBlockHeader?${blockParams}`);
    const coveredThrough = Number(header?.result?.gen_utime);
    if (header?.ok !== true
        || TonCenterClient.normalizeTxHashHex(header.result?.id?.root_hash) !== blockHash
        || !Number.isSafeInteger(coveredThrough) || coveredThrough <= expiresAt + 60) return pending;
    const strict = this.protocolVersion === 'v17.5';
    let throughBlock;
    if (strict) {
      throughBlock = await this._verifiedPaymentHead();
      // Shard sequence numbers are independent of masterchain heights.
      const id = header.result.id;
      const blockHeight = block.workchain === -1 ? block.seqno
        : header.result.mc_block_seqno ?? header.result.master_ref?.seqno;
      if (!throughBlock || ![0, -1].includes(block.workchain)
          || (head.lt != null && String(head.lt) === '0' && head.hash != null && fullChainHash(head.hash) !== '0'.repeat(64))
          || !Number.isSafeInteger(block.seqno) || block.seqno <= 0
          || id.workchain !== block.workchain || id.seqno !== block.seqno || id.shard !== block.shard
          || !Number.isSafeInteger(blockHeight) || blockHeight < 1 || blockHeight > throughBlock
          || [state, header].some(x => x.error || x.success === false || Number(x.code) >= 400
            || (x.errors != null && (!Array.isArray(x.errors) || x.errors.length)))) return pending;
    }
    const recipients = Array.isArray(paymentRecipients) ? paymentRecipients.map(addressKey) : [];
    const scanId = (strict ? 'no-payment-v175-v2:' : 'no-payment-v1:') + JSON.stringify([this.testnet, account, orderId, stakeIntentId, paymentMemo,
      addressKey(jettonMasterAddress), [...recipients].sort(), minUtime, expiresAt]);
    const checkpoint = await openScanCheckpoint(progressDb, scanId, 'NO_PAYMENT_SCAN', account);
    const saved = checkpoint.value;
    if (strict && saved && (!Number.isSafeInteger(saved.throughBlock) || saved.throughBlock > throughBlock)) return pending;
    const current = { lt: String(head.lt), hash: TonCenterClient.normalizeTxHashHex(head.hash) };
    if (current.lt === '0') return saved ? pending : { state: 'FINAL_NO_PAYMENT', coveredThrough };
    const validPoint = (p) => /^[1-9]\d*$/.test(p?.lt) && /^[a-f0-9]{64}$/.test(p.hash);
    if (!validPoint(current)) return pending;
    let anchor = saved?.anchor ?? current;
    let stop = saved?.stop;
    const next = saved?.next ?? current;
    if (!validPoint(anchor) || !validPoint(next) || (stop && !validPoint(stop))
        || BigInt(current.lt) < BigInt(anchor.lt) || (current.lt === anchor.lt && current.hash !== anchor.hash)) return pending;
    let { lt, hash } = next;
    const isRawAddress = (address) => /^0:[a-f0-9]{64}$/.test(address);
    let jettonWalletKey;
    const limit = 40;
    for (let page = 0; page < 10; page += 1) {
      if (!/^[1-9]\d*$/.test(lt) || !/^[a-f0-9]{64}$/.test(hash || '')) return pending;
      const params = new URLSearchParams({ account: senderAddress, end_lt: lt, limit: String(limit), sort: 'desc' });
      const body = await this._requestV3(`/transactions?${params}`);
      if (body?.error || body?.ok === false || body?.success === false || Number(body?.code) >= 400
          || (body?.errors != null && (!Array.isArray(body.errors) || body.errors.length))
          || !Array.isArray(body?.transactions) || !body.transactions.length || body.transactions.length > limit) return pending;
      let segmentComplete = false;
      for (const tx of body.transactions) {
        if (addressKey(tx.account) !== account || String(tx.lt) !== lt
            || TonCenterClient.normalizeTxHashHex(tx.hash) !== hash
            || !Number.isSafeInteger(tx.now) || !Number.isSafeInteger(tx.mc_block_seqno) || tx.mc_block_seqno <= 0
            || (strict && (tx.mc_block_seqno > throughBlock || tx.now > coveredThrough || tx.now <= 0
              || !consistentIndexedStatus(tx) || tx.trace_incomplete))
            || !Array.isArray(tx.out_msgs)) return pending;
        if (stop && BigInt(lt) <= BigInt(stop.lt)) {
          if (lt !== stop.lt || hash !== stop.hash) return pending;
          segmentComplete = true;
          break;
        }
        if (tx.now < minUtime - 60) {
          if (stop) return pending;
          segmentComplete = true;
          break;
        }
        const inWindow = tx.now <= expiresAt + 60;
        // An identifiable late payment belongs in reconciliation as well.
        if (tx.out_msgs.length && (inWindow || (jettonMasterAddress && recipients.length))) {
          if (!jettonMasterAddress || !recipients.length || !recipients.every(isRawAddress)) return pending;
          if (!jettonWalletKey) {
            const { jettonWallet } = await this.fetchUserJettonWallet(jettonMasterAddress, senderAddress);
            jettonWalletKey = addressKey(jettonWallet);
            if (!isRawAddress(jettonWalletKey)) return pending;
          }
          for (const message of tx.out_msgs) {
            const destination = addressKey(message?.destination);
            if (!isRawAddress(destination)) {
              if (inWindow) return pending;
              continue;
            }
            if (destination !== jettonWalletKey) continue;
            // Only a positively identified different order can be skipped.
            try {
              const roots = parseBoc(message.message_content?.body);
              const cell = roots[0];
              if (roots.length !== 1 || cell.exotic || cell.readBits(0, 32) !== 0x0f8a7ea5n) return pending;
              const coinsBytes = Number(cell.readBits(96, 4));
              const recipient = readStandardAddress(cell, 100 + coinsBytes * 8);
              if (!recipient) return pending;
              if (!recipients.includes(recipient.address)) continue;
              if (/^qsi_[a-f0-9]{12}$/.test(stakeIntentId || '')
                  && cell.readBits(32, 64) !== BigInt('0x' + stakeIntentId.slice(4))) continue;
              if (!paymentMemo) return pending;
              // Current checkout encodes a standard response address and a referenced text memo.
              const response = readStandardAddress(cell, recipient.nextOffset);
              if (!response || cell.readBits(response.nextOffset, 1) !== 0n) return pending;
              const gasOffset = response.nextOffset + 1;
              const payloadOffset = gasOffset + 4 + Number(cell.readBits(gasOffset, 4)) * 8;
              if (cell.bits !== payloadOffset + 1 || cell.readBits(payloadOffset, 1) !== 1n || cell.refs.length !== 1) return pending;
              const comment = cell.refs[0];
              if (comment.exotic || comment.refs.length || comment.bits < 32 || comment.bits % 8
                  || comment.readBits(0, 32) !== 0n) return pending;
              const memo = new TextDecoder('utf-8', { fatal: true }).decode(comment.data.subarray(4, comment.bits / 8));
              if (memo.trim() === paymentMemo || !/^(?:A9MKT:qcl_[a-f0-9]{12}:[a-f0-9]{8}|(?:fuse|cap):T[1-5]:\d+)$/.test(memo)) return pending;
            } catch {
              return pending;
            }
          }
        }
        const previousLt = String(tx.prev_trans_lt);
        if (previousLt === '0') {
          if (stop) return pending;
          segmentComplete = true;
          break;
        }
        if (!/^[1-9]\d*$/.test(previousLt) || BigInt(previousLt) >= BigInt(lt)) return pending;
        lt = previousLt;
        hash = TonCenterClient.normalizeTxHashHex(tx.prev_trans_hash);
      }
      if (segmentComplete) {
        if (anchor.lt === current.lt) {
          return await checkpoint.clear() ? { state: 'FINAL_NO_PAYMENT', coveredThrough } : pending;
        }
        // Cover new activity up to this run's head before reporting absence.
        stop = anchor;
        anchor = current;
        ({ lt, hash } = current);
      }
    }
    if (validPoint({ lt, hash })) await checkpoint.save({ anchor, stop, next: { lt, hash }, ...(strict && { throughBlock }) });
    return pending;
  }

  /**
   * 链上 A9 Jetton Transfer 实单核验器（Batch 2 加固版）：
   * - 通过 v3 /jetton/transfers 分页扫描已确认（非 aborted / bounced / incomplete）的 A9 出账；
   * - 1-to-1 消费：同一条链上转账记录最多只能匹配 1 笔 expectedTransfers，杜绝一笔复用；
   * - 返回每笔命中的真实 txHash 与 partialMatch 标记（便于上层识别双笔直付中的单边到账并进入对账）；
   * - RPC 故障必须返回 rpcError，交由上层 fail-closed 返 503，绝不静默放行前端自报金额。
   */
  async verifyA9JettonTransfers({ senderAddress, jettonMasterAddress = null, expectedTransfers = [], minUtime = 0,
    limit = 50, maxPages = 3, scanCursor = null, onCandidate = null } = {}) {
    if (!senderAddress || !Array.isArray(expectedTransfers) || !expectedTransfers.length) {
      return { verified: false, pending: true, reason: 'INVALID_VERIFY_REQUEST', matchedCount: 0, matchedTransfers: [] };
    }
    const pageSize = Math.min(Math.max(1, Math.floor(Number(limit) || 50)), 100);
    const pagesToScan = Math.min(Math.max(1, Math.floor(Number(maxPages) || 3)), 5);
    const start = Math.max(0, Math.floor(Number(minUtime) || 0));
    const strict = this.protocolVersion === 'v17.5';
    const scope = JSON.stringify([strict ? 'v175-receipt-v2' : 'legacy', this.testnet, addressKey(senderAddress),
      addressKey(jettonMasterAddress || ''), expectedTransfers, start]);
    if (strict && !/^0:[a-f0-9]{64}$/.test(addressKey(jettonMasterAddress || ''))) {
      return { verified: false, rpcError: true, reason: 'JETTON_MASTER_REQUIRED' };
    }
    const resume = scanCursor?.scope === scope && Number.isSafeInteger(scanCursor.offset) && scanCursor.offset >= 0
      ? scanCursor : null;
    let offset = resume?.offset || 0;
    const matched = new Map((resume?.matchedTransfers || []).map((x) => [x.index, x]));
    const used = new Set([...matched.values()].map((x) => TonCenterClient.normalizeTxHashHex(x.txHash)));
    const unresolved = new Set(resume?.unresolved || []);
    let indexUnavailable = false;
    let scanIncomplete = false;
    const seenPages = new Set();
    for (let page = 0; page < pagesToScan; page += 1) {
      const params = new URLSearchParams({ owner_address: senderAddress, direction: 'out', sort: 'asc',
        start_utime: String(start), limit: String(pageSize), offset: String(offset) });
      if (jettonMasterAddress) params.set('jetton_master', jettonMasterAddress);
      let body;
      try { body = await this._requestV3(`/jetton/transfers?${params}`, { method: 'GET' }); }
      catch (e) { return { verified: false, rpcError: true, reason: `V3_UNAVAILABLE: ${e?.message || e}` }; }
      const transfers = payoutPage(body, 'jetton_transfers', pageSize);
      if (!transfers) return { verified: false, rpcError: true, reason: 'V3_INVALID_TRANSFER_PAGE' };
      const fingerprint = JSON.stringify(transfers);
      if (transfers.length && seenPages.has(fingerprint)) return { verified: false, rpcError: true, reason: 'V3_REPEATED_PAGE' };
      seenPages.add(fingerprint);
      for (const tr of transfers) {
        if (['transaction_aborted', 'aborted', 'bounced', 'trace_incomplete']
          .some((key) => tr[key] != null && typeof tr[key] !== 'boolean'))
          return { verified: false, rpcError: true, reason: 'V3_INVALID_TRANSFER_RECORD' };
        const failed = tr.transaction_aborted === true || tr.aborted === true || tr.bounced === true || tr.trace_incomplete === true;
        if (!strict && failed) continue;
        if (!tr.source || addressKey(tr.source) !== addressKey(senderAddress)) continue;
        const utime = Number(tr.transaction_now || tr.utime || 0);
        if (start > 0 && utime < start) continue;
        if (strict && addressKey(tr.jetton_master || '') !== addressKey(jettonMasterAddress)) continue;
        const txKey = TonCenterClient.normalizeTxHashHex(tr.transaction_hash);
        if (!/^[a-f0-9]{64}$/.test(txKey || '') || used.has(txKey)) continue;
        let amount;
        try { amount = BigInt(tr.amount); } catch { continue; }
        // TonCenter v3 returns a raw TEP-74 text cell and/or a decoded forward payload.
        // Any provided representations must describe the same order.
        const comments = [tr.decoded_payload?.decoded?.comment, tr.decoded_payload?.comment,
          tr.forward_payload?.decoded?.comment, tr.forward_payload?.comment,
          tr.decoded_forward_payload?.decoded?.comment, tr.decoded_forward_payload?.comment, tr.comment]
          .filter((x) => x != null);
        if (typeof tr.forward_payload === 'string') {
          const text = refundMemo({ message_content: { body: tr.forward_payload } });
          comments.push(text);
        }
        if (strict && amount > 0n && expectedTransfers.some(item => item.memo
            && addressKey(item.destination) === addressKey(tr.destination)
            && comments.includes(String(item.memo).trim()))) {
          // Record same-order conflicts as well as plausible debits. Neither a
          // conflicting payload nor an incomplete trace proves an empty wallet.
          await onCandidate?.(txKey);
          unresolved.add(txKey);
        }
        if (strict && (failed || !consistentIndexedStatus(tr) || !Number.isSafeInteger(utime)
            || utime <= 0 || BigInt(tr.query_id) >= 1n << 64n)) continue;
        const comment = comments[0];
        if (typeof comment !== 'string' || comments.some((x) => x !== comment)) continue;
        for (let i = 0; i < expectedTransfers.length; i += 1) {
          if (matched.has(i)) continue;
          const item = expectedTransfers[i];
          if (addressKey(tr.destination || '') !== addressKey(item.destination || '')
              || amount < BigInt(item.minAmountRaw || 0) || !item.memo || comment !== String(item.memo).trim()) continue;
          if (item.exactAmountRaw !== undefined && amount !== BigInt(item.exactAmountRaw)) continue;
          const hashes = item.txHashes || (item.txHash ? [item.txHash] : null);
          if (hashes && !hashes.map(TonCenterClient.normalizeTxHashHex).includes(txKey)) continue;
          let receipt;
          if (strict) {
            try {
              receipt = await this._verifyA9Delivery({ candidate: tr, hotWalletAddress: senderAddress,
                recipient: item.destination, master: jettonMasterAddress, amount, queryId: String(tr.query_id),
                since: start, expectedMemo: comment });
            } catch {
              indexUnavailable = true;
            }
            if (!receipt) {
              unresolved.add(txKey);
              break; // Check the next transfer, including a later valid payment for this same leg.
            }
            unresolved.delete(txKey);
          }
          matched.set(i, { index: i, txHash: txKey, destination: tr.destination,
            amountRaw: String(amount), utime, ...(receipt && { receipt }) });
          used.add(txKey);
          break;
        }
      }
      if (matched.size === expectedTransfers.length) break;
      offset += transfers.length;
      if (transfers.length < pageSize) break;
      if (page === pagesToScan - 1) scanIncomplete = true;
    }
    const matchedTransfers = expectedTransfers.map((_, i) => matched.get(i)).filter(Boolean);
    const result = { verified: matched.size === expectedTransfers.length, matchedCount: matched.size,
      matchedTransfers, txHashes: [...new Set(matchedTransfers.map((m) => m.txHash))],
      ...(unresolved.size && { candidateTxHashes: [...unresolved] }) };
    if (result.verified) return { ...result, txHash: matched.get(0).txHash };
    if (scanIncomplete) return { ...result, scanIncomplete: true, reason: 'SCAN_INCOMPLETE',
      nextCursor: { scope, offset, matchedTransfers, ...(unresolved.size && { unresolved: [...unresolved] }) } };
    if (unresolved.size) return { ...result, partialMatch: matched.size > 0, pending: true,
      ...(indexUnavailable && !matched.size && { rpcError: true }),
      reason: indexUnavailable ? 'A9_DELIVERY_INDEX_UNAVAILABLE' : 'A9_RECIPIENT_RECEIPT_UNVERIFIED' };
    return { ...result, pending: true, partialMatch: matched.size > 0, reason: 'ONCHAIN_TRANSFER_NOT_FOUND' };
  }

  async _verifyA9Delivery({ candidate, hotWalletAddress, recipient, master, amount, queryId, since, expectedMemo = null }) {
    const senderOwner = addressKey(hotWalletAddress);
    const recipientOwner = addressKey(recipient);
    const masterKey = addressKey(master);
    const senderTxHash = fullChainHash(candidate.transaction_hash);
    const rawAddress = /^0:[a-f0-9]{64}$/;
    if (!senderTxHash || amount <= 0n || ![senderOwner, recipientOwner, masterKey].every((a) => rawAddress.test(a))
        || addressKey(candidate.source) !== senderOwner || addressKey(candidate.jetton_master) !== masterKey) return null;

    // Pin both endpoints: v2 resolves the canonical JettonWallet addresses, v3 supplies final transaction evidence.
    const top = await this._verifiedPaymentHead({ allowMissingDirectHead: this.protocolVersion !== 'v17.5' });
    if (!top) return null;
    const lookupWallet = async (owner) => {
      const stack = await this.runGetMethod(masterKey, 'get_wallet_address', [['tvm.Slice', encodeAddressSliceBoc(owner)]]);
      return addressKey(decodeAddressFromStackItem(stack[0], { testnet: this.testnet }));
    };
    const [senderWallet, recipientWallet] = await Promise.all([lookupWallet(senderOwner), lookupWallet(recipientOwner)]);
    if (![senderWallet, recipientWallet].every((a) => rawAddress.test(a)) || senderWallet === recipientWallet
        || (candidate.source_wallet != null && addressKey(candidate.source_wallet) !== senderWallet)
        || (candidate.destination_wallet != null && addressKey(candidate.destination_wallet) !== recipientWallet)) return null;

    if (this.protocolVersion === 'v17.5' &&
        (senderWallet !== await pinnedWalletAddress({ owner: senderOwner, jettonMaster: masterKey })
          || recipientWallet !== await pinnedWalletAddress({ owner: recipientOwner, jettonMaster: masterKey }))) return null;
    const senderParams = new URLSearchParams({ account: senderWallet, hash: senderTxHash, limit: '2' });
    const sent = oneIndexedTransaction(await this._requestV3(`/transactions?${senderParams}`));
    if (!isFinalizedWalletTransaction(sent, senderWallet, since, top) || fullChainHash(sent.hash) !== senderTxHash
        || addressKey(sent.in_msg?.source) !== senderOwner || addressKey(sent.in_msg?.destination) !== senderWallet
        || sent.in_msg?.bounced !== false || !Array.isArray(sent.out_msgs)) return null;
    const transfers = sent.out_msgs.filter((msg) => matchesA9InternalTransfer(msg, senderWallet, recipientWallet, senderOwner, queryId, amount));
    const messageHash = transfers.length === 1 && fullChainHash(transfers[0].hash);
    if (!messageHash) return null;

    const receiverParams = new URLSearchParams({ msg_hash: messageHash, direction: 'in', limit: '2' });
    const received = oneIndexedTransaction(await this._requestV3(`/transactionsByMessage?${receiverParams}`));
    if (!isFinalizedWalletTransaction(received, recipientWallet, sent.now, top)
        || received.mc_block_seqno < sent.mc_block_seqno
        || fullChainHash(received.in_msg?.hash) !== messageHash
        || !matchesA9InternalTransfer(received.in_msg, senderWallet, recipientWallet, senderOwner, queryId, amount)) return null;
    if (expectedMemo !== null && (internalTransferMemo(received.in_msg) !== expectedMemo
        || sent.now !== Number(candidate.transaction_now || candidate.utime)
        || [sent, received].some(tx => tx.finality !== 'finalized' || tx.emulated !== false || tx.trace_incomplete
          || tx.aborted || tx.bounced || tx.transaction_aborted || tx.description.compute_ph.skipped
          || !fullChainHash(tx.trace_id) || !/^[1-9]\d{0,19}$/.test(tx.lt)))) return null;
    const recipientTxHash = fullChainHash(received.hash);
    if (new Set([recipientTxHash, senderTxHash, messageHash]).size !== 3) return null;
    const traces = [candidate, sent, received].filter(row => row.trace_id !== undefined).map(row => fullChainHash(row.trace_id));
    if (traces.includes(null) || new Set(traces).size > 1) return null;
    if (sent.lt !== undefined && received.lt !== undefined && BigInt(sent.lt) >= BigInt(received.lt)) return null;
    const sentBodyHash = await transferBodyHash(transfers[0]);
    if (!sentBodyHash || await transferBodyHash(received.in_msg) !== sentBodyHash) return null;
    return { chainId: this.testnet ? '-3' : '-239', master: masterKey, senderOwner, recipientOwner, senderWallet, recipientWallet,
      amountRaw: amount.toString(), queryId, messageHash, senderTxHash, recipientTxHash };
  }

  async _verifyRefundDelivery({ candidate, hotWalletAddress, recipient, amount, memo, since, expectedSender }) {
    const hash = fullChainHash(candidate.in_msg_tx_hash);
    const messageHash = fullChainHash(candidate.hash);
    const senderHash = fullChainHash(candidate.out_msg_tx_hash);
    if (!hash || !messageHash || hash === messageHash || senderHash === hash || senderHash === messageHash
        || (candidate.out_msg_tx_hash != null && !senderHash)) return null;
    const params = new URLSearchParams({ account:recipient, hash, limit:'2' });
    const envelope = await this._requestV3('/transactions?' + params);
    if ((envelope?.ok !== undefined && envelope.ok !== true) || (envelope?.success !== undefined && envelope.success !== true)) return null;
    const tx = oneIndexedTransaction(envelope);
    const msg = tx?.in_msg;
    const receivedMemo = refundMemo(msg);
    if (fullChainHash(tx?.hash) !== hash || addressKey(tx?.account) !== addressKey(recipient)
        || !consistentIndexedStatus(tx) || tx.trace_incomplete || !Number.isSafeInteger(tx.mc_block_seqno) || tx.mc_block_seqno <= 0
        || (tx.now !== undefined && (!Number.isSafeInteger(tx.now) || tx.now < since))
        || fullChainHash(msg?.hash) !== messageHash || addressKey(msg?.source) !== addressKey(hotWalletAddress)
        || addressKey(msg?.destination) !== addressKey(recipient) || msg?.bounced !== false
        || (receivedMemo !== undefined && receivedMemo !== memo) || !exactNano(msg?.value, amount)) return null;
    // TonCenter direction=in may omit out_msg_tx_hash. Reconstruct the
    // link from the exact signed transaction, never from an amount alone.
    if (expectedSender && !senderHash) {
      const query = new URLSearchParams({ account:hotWalletAddress, hash:expectedSender, limit:'2' });
      const page = await this._requestV3('/transactions?' + query);
      const sent = oneIndexedTransaction(page);
      if ((page?.ok !== undefined && page.ok !== true) || (page?.success !== undefined && page.success !== true)
          || fullChainHash(sent?.hash) !== expectedSender || sent.trace_incomplete
          || !isFinalizedWalletTransaction(sent, addressKey(hotWalletAddress), since, tx.mc_block_seqno)
          || (tx.now !== undefined && sent.now > tx.now) || !Array.isArray(sent.out_msgs)) return null;
      const matches = sent.out_msgs.filter(out => fullChainHash(out?.hash) === messageHash);
      const out = matches[0];
      if (matches.length !== 1 || addressKey(out.source) !== addressKey(hotWalletAddress)
          || addressKey(out.destination) !== addressKey(recipient) || out.bounced !== false
          || !exactNano(out.value, amount) || refundMemo(out) !== memo) return null;
    }
    const d = tx.description;
    if (!d || d.bounce || d.destroyed || (d.credit_ph != null && !exactNano(d.credit_ph.credit, amount))) return null;
    if (this._isUninitNoStateCredit(tx, msg, amount)) return hash;
    if (d.aborted !== false || candidate.aborted || candidate.transaction_aborted
        || (d.compute_ph != null && (d.compute_ph.skipped || d.compute_ph.success !== true
            || (d.compute_ph.exit_code !== undefined && d.compute_ph.exit_code !== 0)))
        || (d.action != null && (d.action.success !== true
            || (d.action.result_code !== undefined && d.action.result_code !== 0)))) return null;
    return hash;
  }

  /**
   * 基于 TonCenter v3 下游真实链上执行结果的出账终局核验器（彻底消除外层 out_msgs 假确认）：
   * - kind === 'A9'：使用 start_utime + sort=asc 受限分页查询 v3 /jetton/transfers，避免高并发挤出窗口；
   *   先扫描全部结果匹配 CONFIRMED，再判定 FAILED；超过安全确认窗仍完全无链上记录时返回 NOT_FOUND。
   * - kind === 'REFUND'：使用 direction=in（带 source + destination）查询 v3 /messages，统一 hex/base64 哈希与 memo 比对，
   *   核对原始金额、备注、发送哈希和收款交易。已发或状态不明的退款即使查无结果仍等待核验。
   */
  async verifyOutboundPayout(
    hotWalletAddress,
    payout,
    {
      jettonMasterAddress = null,
      limit = 50,
      maxPages = 10,
      startUtime = null,
      nowSec = Math.floor(Date.now() / 1000),
      notFoundAfterSec = 300,
      preflight = false,
    } = {},
  ) {
    if (!hotWalletAddress || !payout) return { state: 'PENDING' };
    const kind = String(payout.kind || 'A9').toUpperCase();
    const targetRecipientKey = addressKey(payout.recipient);
    const targetAmount = BigInt(payout.amount || payout.jettonAmountRaw || payout.tonNano || 0);
    const targetQueryId = payout.queryId !== undefined && payout.queryId !== null ? String(payout.queryId) : null;
    const { queryIds: candidateQueryIds } = await derivePayoutCandidateQueryIds(payout, MAX_PAYOUT_ATTEMPTS);
    const candidateSet = new Set(candidateQueryIds);
    const legacyPreflight = preflight && (payout.orderId || payout.inboundTxHash)
      && targetQueryId !== await derivePayoutQueryId({ ...payout, attempt: Math.max(1, Number(payout.attempts || 0)) });
    const rawCreated = Number(payout.createdAt ?? payout.created_at ?? 0);
    const rawUpdated = Number(payout.updatedAt ?? payout.updated_at ?? 0);
    const normSec = (v) => (v > 1e12 ? Math.floor(v / 1000) : Math.floor(v));
    const createdSec = normSec(rawCreated);
    const updatedSec = normSec(rawUpdated);
    // 正常重试（attempts > 1 且非 preflight）锚定最新发出的 updatedAt，避免被历史 500 笔窗口挤出；
    // preflight 从最早的 createdAt 扫描，确保灾备快照恢复时历史 attempt=1..MAX_PAYOUT_ATTEMPTS 全集在窗口内。
    const anchorSec = (Number(payout.attempts || 0) > 1 && updatedSec > 1_000_000_000)
      ? updatedSec
      : (createdSec > 1_000_000_000 ? createdSec : updatedSec);
    const scanOriginSec = (Boolean(preflight) && createdSec > 1_000_000_000 && updatedSec > 1_000_000_000)
      ? Math.min(createdSec, updatedSec)
      : anchorSec;
    const effectiveStartUtime = startUtime !== null
      ? Math.max(0, Math.floor(Number(startUtime)))
      : (scanOriginSec > 1_000_000_000
          ? Math.max(0, scanOriginSec - 300)
          : Math.max(0, Math.floor(Date.now() / 1000) - 86400));
    const canDeclareNotFound = anchorSec > 1_000_000_000 && (Number(nowSec) - anchorSec) >= Number(notFoundAfterSec || 300);
    const canAuthorizePreflight = Boolean(preflight) && Number(payout.attempts || 0) === 0;

    if (kind === 'A9') {
      if (!candidateSet.size) return { state: 'PENDING', scanIncomplete: true, scanComplete: false, reason: 'MISSING_QUERY_ID' };
      const pageSize = Math.min(Math.max(1, Math.floor(Number(limit) || 50)), 100);
      if (!Number.isInteger(Number(maxPages)) || Number(maxPages) < 1 || Number(maxPages) > 100) {
        return { state: 'PENDING', rpcError: true, scanIncomplete: true, scanComplete: false, reason: 'INVALID_PAGINATION' };
      }
      // Complete the bounded scan first. A later page can contain another
      // attempt for this order, or contradict an apparently valid match.
      let candidate = null;
      let truncated = false;
      const seenPages = new Set();
      for (let page = 0; page < maxPages; page += 1) {
        const params = new URLSearchParams({
          owner_address: hotWalletAddress,
          direction: 'out',
          start_utime: String(effectiveStartUtime),
          sort: 'asc',
          limit: String(pageSize),
        });
        if (page > 0) params.set('offset', String(page * pageSize));
        if (jettonMasterAddress) params.set('jetton_master', jettonMasterAddress);
        let body;
        try {
          body = await this._requestV3(`/jetton/transfers?${params.toString()}`, { method: 'GET' });
        } catch (e) {
          return { state: 'PENDING', rpcError: true, scanIncomplete: true, scanComplete: false, reason: `V3_UNAVAILABLE: ${e?.message || e}` };
        }
        const transfers = payoutPage(body, 'jetton_transfers', pageSize);
        if (!transfers) return { state: 'PENDING', rpcError: true, scanIncomplete: true, scanComplete: false, reason: 'V3_INVALID_TRANSFER_PAGE' };
        const pageFingerprint = JSON.stringify(transfers);
        if (transfers.length && seenPages.has(pageFingerprint)) {
          return { state: 'PENDING', rpcError: true, scanIncomplete: true, scanComplete: false, reason: 'V3_REPEATED_PAGE' };
        }
        seenPages.add(pageFingerprint);
        for (const tr of transfers) {
          const qidStr = String(tr.query_id ?? '');
          if (!candidateSet.has(qidStr)) continue;
          if (!tr.destination || !/^\d+$/.test(String(tr.amount ?? ''))
              || ['transaction_aborted', 'aborted', 'bounced', 'trace_incomplete'].some((key) => tr[key] != null && typeof tr[key] !== 'boolean')) {
            return { state: 'PENDING', rpcError: true, scanIncomplete: true, scanComplete: false, reason: 'V3_INVALID_TRANSFER_RECORD' };
          }
          if (candidate) return { state:'PENDING', scanIncomplete:true, scanComplete:false, reason:'A9_RECIPIENT_RECEIPT_UNVERIFIED' };
          candidate = tr;
        }
        if (transfers.length < pageSize) break;
        if (page === maxPages - 1) truncated = true;
      }
      if (truncated) return { state: 'PENDING', scanIncomplete: true, scanComplete: false, reason: 'V3_SCAN_TRUNCATED' };
      if (candidate) {
        if (addressKey(candidate.destination) !== targetRecipientKey || BigInt(candidate.amount) !== targetAmount) {
          return { state:'PENDING', scanIncomplete:true, scanComplete:false, reason:'JETTON_TRANSFER_MISMATCH' };
        }
        if (jettonMasterAddress && consistentIndexedStatus(candidate) && !candidate.transaction_aborted
            && !candidate.aborted && !candidate.bounced && !candidate.trace_incomplete) {
          try {
            const queryId = String(candidate.query_id);
            const a9Receipt = await this._verifyA9Delivery({ candidate, hotWalletAddress, recipient:payout.recipient,
              master:jettonMasterAddress, amount:targetAmount, queryId, since:effectiveStartUtime });
            if (a9Receipt) return { state:'CONFIRMED', txHash:a9Receipt.recipientTxHash, a9Receipt, matchedQueryId:queryId, scanComplete:true };
          } catch {
            // A reader failure cannot authorize either completion or a new transfer.
          }
        }
        return { state:'PENDING', scanIncomplete:true, scanComplete:false, reason:'A9_RECIPIENT_RECEIPT_UNVERIFIED' };
      }
      if (legacyPreflight) return { state: 'PENDING', reason: 'LEGACY_QUERY_ID_REQUIRES_RECONCILIATION' };
      if ((canDeclareNotFound || canAuthorizePreflight) && !truncated) {
        return { state: 'NOT_FOUND', scanComplete: true, reason: 'ONCHAIN_TRANSFER_NOT_FOUND' };
      }
      return { state: 'PENDING', scanComplete: true };
    }

    if (kind === 'REFUND') {
      const pageSize = Math.min(Math.max(1, Math.floor(Number(limit) || 50)), 100);
      const refundMaxPages = Math.min(Math.max(5, Math.floor(Number(maxPages) || 5)), 20);
      const uncertain = { state:'PENDING', scanComplete:false, reason:'REFUND_RECEIPT_UNVERIFIED' };
      if (!candidateSet.size || targetAmount <= 0n || !Number.isInteger(Number(maxPages)) || Number(maxPages) < 1) return uncertain;
      const candidateMemoToQid = new Map(candidateQueryIds.map((qid) => [`refund:${qid}`, qid]));
      const targetHashHex = fullChainHash(payout.txHash);
      let candidate = null;
      let failedHit = false;
      let truncated = false;
      const seenPages = new Set();

      for (let page = 0; page < refundMaxPages; page += 1) {
        const params = new URLSearchParams({
          source: hotWalletAddress,
          direction: 'in',
          start_utime: String(effectiveStartUtime),
          sort: 'desc',
          limit: String(pageSize),
        });
        if (page > 0) params.set('offset', String(page * pageSize));
        if (payout.recipient) params.set('destination', payout.recipient);
        let body;
        try {
          body = await this._requestV3(`/messages?${params.toString()}`, { method: 'GET' });
        } catch (e) {
          return { state: 'PENDING', rpcError: true, scanIncomplete: true, scanComplete: false, reason: `V3_UNAVAILABLE: ${e?.message || e}` };
        }
        if ((body?.ok !== undefined && body.ok !== true) || (body?.success !== undefined && body.success !== true)) {
          return { ...uncertain, rpcError:true, reason:'V3_INVALID_REFUND_PAGE' };
        }
        const msgs = payoutPage(body, 'messages', pageSize);
        if (!msgs) return { state: 'PENDING', rpcError: true, scanIncomplete: true, scanComplete: false, reason: 'V3_INVALID_REFUND_PAGE' };
        const pageFingerprint = JSON.stringify(msgs);
        if (msgs.length && seenPages.has(pageFingerprint)) {
          return { state: 'PENDING', rpcError: true, scanIncomplete: true, scanComplete: false, reason: 'V3_REPEATED_PAGE' };
        }
        seenPages.add(pageFingerprint);

        for (const m of msgs) {
          const comment = refundMemo(m);
          const matchedQid = candidateMemoToQid.get(comment);
          const hashHit = targetHashHex && [m.in_msg_tx_hash, m.out_msg_tx_hash, m.tx_hash, m.hash]
            .some(h => fullChainHash(h) === targetHashHex);
          const val = BigInt(m.value);
          if (!matchedQid && !hashHit) {
            // During a restore the stored sender hash may have been lost. An
            // undecodable payment of this exact amount cannot authorize a send.
            if (comment == null && val === targetAmount) return uncertain;
            continue;
          }
          if (!matchedQid || val !== targetAmount || addressKey(m.destination) !== targetRecipientKey
              || (m.source !== undefined && addressKey(m.source) !== addressKey(hotWalletAddress))
              || !consistentIndexedStatus(m) || m.trace_incomplete
              || ['bounced','aborted','transaction_aborted'].some(key => m[key] != null && typeof m[key] !== 'boolean')) {
            return uncertain;
          }
          if (m.bounced === true) {
            // A bounced index row alone does not establish a return of funds.
            // A separate, successful attempt may still appear in this scan.
            failedHit = true;
            continue;
          }
          if (!m.in_msg_tx_hash) return { ...uncertain, reason:'IN_MSG_NOT_DELIVERED' };
          if (m.bounced !== false || candidate ||
              (matchedQid === targetQueryId && payout.txHash && (!targetHashHex || (m.out_msg_tx_hash !== undefined && fullChainHash(m.out_msg_tx_hash) !== targetHashHex)))) {
            return uncertain;
          }
          candidate = { message:m, memo:comment, matchedQid };
        }
        if (msgs.length < pageSize) break;
        if (page === refundMaxPages - 1) truncated = true;
      }
      if (truncated) return { ...uncertain, reason:'V3_SCAN_TRUNCATED' };
      if (candidate) {
        try {
          const hash = await this._verifyRefundDelivery({ candidate:candidate.message, hotWalletAddress,
            recipient:payout.recipient, amount:targetAmount, memo:candidate.memo, since:effectiveStartUtime,
            expectedSender:candidate.matchedQid === targetQueryId ? targetHashHex : null });
          if (hash) return { state:'CONFIRMED', txHash:hash, matchedQueryId:candidate.matchedQid, scanComplete:true };
          return uncertain;
        } catch {
          return { ...uncertain, rpcError:true, reason:'REFUND_RECEIPT_UNAVAILABLE' };
        }
      }
      if (failedHit) {
        // Standalone lookup retains the bounce diagnostic. A payout or preflight
        // may never treat it as proof that a second transfer is safe.
        if (preflight || payout.payoutId || payout.orderId || payout.inboundTxHash || payout.txHash || payout.attempts || payout.status) {
          return uncertain;
        }
        return { state:'FAILED', scanComplete:false, reason:'REFUND_BOUNCED_OR_ABORTED' };
      }
      if (legacyPreflight) return { state:'PENDING', reason:'LEGACY_QUERY_ID_REQUIRES_RECONCILIATION' };
      if (payout.txHash || payout.ambiguous || payout.status === 'SENT' || payout.status === 'BROADCASTING') return uncertain;
      if (canDeclareNotFound || canAuthorizePreflight) {
        return { state: 'NOT_FOUND', scanComplete: true, reason: 'ONCHAIN_REFUND_NOT_FOUND' };
      }
      return { state: 'PENDING', scanComplete: true };
    }

    return { state: 'PENDING' };
  }

  /**
   * 核验冲关卡批次存证链上交易真伪：
   * - 验证 chainTxHash 在 2/3 主网多签账户上真实存在、已主链终局（mc_block_seqno > 0）且未中止；
   * - 验证消息由多签地址发出，且文本备注严格匹配约定前缀与 payloadSha256（expectedComment）。
   */
  async verifySupplyAnchorTx({ chainTxHash, expectedSender, expectedComment }) {
    const hash = TonCenterClient.normalizeTxHashHex(chainTxHash);
    const senderKey = normalizeTonAddress(expectedSender);
    const wantComment = typeof expectedComment === 'string' ? expectedComment : '';
    if (!/^[a-f0-9]{64}$/.test(hash || '') || !senderKey || !wantComment) {
      return { verified: false, reason: 'INVALID_ANCHOR_PARAMS' };
    }
    const revision = wantComment.startsWith('A9_CAP_V2:');
    const isMultisig = value => typeof value === 'string' && value === value.trim() &&
      /^(?:0:[a-fA-F0-9]{64}|[EU]Q[\w+/-]{46})$/.test(value) &&
      !parseAccount(value)?.testOnly && normalizeTonAddress(value) === senderKey;
    if (!revision && (this.testnet || senderKey !== normalizeTonAddress(multisigAddress) || !isMultisig(expectedSender))) {
      return { verified: false, mismatch: true, reason: 'ANCHOR_NETWORK_OR_SENDER_MISMATCH' };
    }
    const decodeTextFromMsg = (msg) => {
      if (!msg || typeof msg !== 'object') return '';
      const direct = msg.message_content?.decoded?.comment ?? msg.decoded_body?.text ?? msg.comment;
      if (typeof direct === 'string' && direct.trim()) return direct.trim();
      const boc = msg.message_content?.body ?? msg.body;
      if (typeof boc === 'string' && boc.trim()) {
        try {
          const [root] = parseBoc(boc.trim());
          if (root && root.bits >= 32 && root.bits % 8 === 0 && root.readBits(0, 32) === 0n) {
            const chunks = [new TextDecoder().decode(root.data.subarray(4, root.bits / 8))];
            let cur = root.refs?.[0] || null;
            let depth = 0;
            while (cur && cur.bits % 8 === 0 && depth < 4) {
              chunks.push(new TextDecoder().decode(cur.data.subarray(0, cur.bits / 8)));
              cur = cur.refs?.[0] || null;
              depth += 1;
            }
            return chunks.join('').trim();
          }
        } catch {}
      }
      return '';
    };
    let body;
    try {
      const params = new URLSearchParams({ account: expectedSender, hash, limit: '2' });
      body = await this._requestV3(`/transactions?${params.toString()}`, { method: 'GET' });
    } catch {
      return { verified: false, rpcError: true, reason: 'V3_UNAVAILABLE' };
    }
    if (!body || typeof body !== 'object' || body.error || !Array.isArray(body.transactions)) {
      return { verified: false, rpcError: true, reason: 'V3_INVALID_TX_RESPONSE' };
    }
    const tx = oneIndexedTransaction(body);
    if (tx && TonCenterClient.normalizeTxHashHex(tx.hash) !== hash) {
      return { verified: false, mismatch: true, reason: 'ANCHOR_HASH_MISMATCH' };
    }
    if (!tx) {
      return { verified: false, notFound: true, reason: 'ANCHOR_TX_NOT_FOUND' };
    }
    if (addressKey(tx.account || '') !== senderKey) {
      return { verified: false, mismatch: true, reason: 'ANCHOR_ACCOUNT_MISMATCH' };
    }
    if (tx.description?.aborted !== false || tx.description?.action?.success === false) {
      return { verified: false, mismatch: true, reason: 'ANCHOR_TX_ABORTED' };
    }
    if (!consistentIndexedStatus(tx) || !Number.isSafeInteger(tx.mc_block_seqno) || tx.mc_block_seqno <= 0) {
      return { verified: false, pending: true, reason: 'ANCHOR_TX_NOT_FINALIZED' };
    }
    const outMsgs = Array.isArray(tx.out_msgs) ? tx.out_msgs : [];
    // A9_CARD_V1 proves the sending execution, never a proposal, approval
    // or receiving transaction. The separate V2 revision has no V1 face value.
    if (!revision) {
      const d = tx.description;
      const action = d.action;
      const m = outMsgs[0];
      if (!isMultisig(tx.account) || d.destroyed || action?.valid === false || action?.no_funds ||
          (action?.skipped_actions != null && action.skipped_actions !== 0) ||
          (action?.msgs_created != null && action.msgs_created !== 1) ||
          outMsgs.length !== 1 || !isMultisig(m?.source) || !isMultisig(m.destination) ||
          (m.msg_type != null && m.msg_type !== 'int_msg') || m.bounced !== false ||
          !exactNano(m.value, 10000000n) || !exactAnchorText(m, wantComment)) {
        return { verified: false, mismatch: true, reason: 'ANCHOR_EXECUTION_MISMATCH' };
      }
      let head;
      try { head = await this._verifiedPaymentHead(); }
      catch { return { verified: false, rpcError: true, reason: 'ANCHOR_HEAD_UNAVAILABLE' }; }
      if (!head) return { verified: false, rpcError: true, reason: 'ANCHOR_CHAIN_UNVERIFIED' };
      if (tx.mc_block_seqno > head) return { verified: false, pending: true, reason: 'ANCHOR_TX_NOT_FINALIZED' };
      if (!isFinalizedWalletTransaction(tx, senderKey, 1, head)) {
        return { verified: false, mismatch: true, reason: 'ANCHOR_EXECUTION_FAILED' };
      }
      return { verified: true, txHash: hash, anchoredUtime: tx.now };
    }
    const matchedOut = outMsgs.find((m) => (
      addressKey(m?.source || tx.account || '') === senderKey && decodeTextFromMsg(m) === wantComment
    ));
    if (matchedOut) {
      return { verified: true, txHash: hash, anchoredUtime: Number(tx.now || 0) || null };
    }
    if (tx.in_msg && tx.in_msg.bounced === false && addressKey(tx.in_msg.source || '') === senderKey
        && decodeTextFromMsg(tx.in_msg) === wantComment) {
      return { verified: true, txHash: hash, anchoredUtime: Number(tx.now || 0) || null };
    }
    return { verified: false, mismatch: true, reason: 'ANCHOR_COMMENT_OR_SENDER_MISMATCH' };
  }

  // This is a read of the authenticated user's JettonWallet, never an
  // inventory balance. Reuse the direct and indexed account-head checks.
  async fetchStarterBalance(master, owner) {
    if (this.testnet || this.protocolVersion !== 'v17.5') throw Error('STARTER_NETWORK');
    const user = await this.fetchUserJettonWallet(master, owner);
    if (!user.balanceAvailable || user.jettonWallet !== await pinnedWalletAddress({owner, jettonMaster:master}))
      throw Error('STARTER_WALLET');
    if (user.a9BalanceRaw === '0') return {amount:'0', lt:'0', at:Math.floor(Date.now()/1000)};
    const state = await this.fetchHotWalletInventoryState(master, owner, {withBlockTime:true});
    if (user.a9BalanceRaw!==state.a9BalanceRaw || user.jettonWallet!==state.jettonWallet)
      throw Error('STARTER_BALANCE_UNCONFIRMED');
    return {amount:state.a9BalanceRaw,lt:state.walletLt,at:state.at};
  }

  /** Read the balance and transaction position from the same indexed JettonWallet state. */
  async fetchHotWalletInventoryState(jettonMasterAddress, ownerAddress, {withBlockTime=false} = {}) {
    const params = new URLSearchParams({ owner_address: ownerAddress, jetton_address: jettonMasterAddress, limit: '2' });
    const body = await this._requestV3(`/jetton/wallets?${params}`);
    const rows = body?.jetton_wallets;
    const wallet = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    const jettonWallet = addressKey(wallet?.address);
    const walletLt = wallet?.last_transaction_lt;
    if (body?.error || !/^0:[0-9a-f]{64}$/.test(jettonWallet || '')
        || addressKey(wallet?.owner) !== addressKey(ownerAddress)
        || addressKey(wallet?.jetton) !== addressKey(jettonMasterAddress)
        || !/^(?:0|[1-9]\d*)$/.test(typeof wallet?.balance === 'string' ? wallet.balance : '')
        || !/^[1-9]\d{0,19}$/.test(typeof walletLt === 'string' ? walletLt : '')) {
      throw new Error('Invalid indexed JettonWallet inventory state');
    }

    // A lagging index must not resurrect inventory already debited on the account chain.
    const direct = await this._request(`/getAddressInformation?${new URLSearchParams({ address: jettonWallet })}`);
    if (!direct?.ok || direct.result?.state !== 'active'
        || direct.result?.last_transaction_id?.lt !== walletLt) {
      throw new Error('Indexed JettonWallet inventory is not at the current account head');
    }
    const state = { jettonWallet, walletLt, a9BalanceRaw: wallet.balance, balanceAvailable: true };
    if (withBlockTime) {
      const block = direct.result.block_id;
      const hash = TonCenterClient.normalizeTxHashHex(block?.root_hash);
      if (!/^[a-f0-9]{64}$/.test(hash || '')) throw Error('STARTER_BLOCK');
      const params = new URLSearchParams({workchain:block.workchain,shard:block.shard,seqno:block.seqno});
      const header = await this._request('/getBlockHeader?' + params);
      if (!header?.ok || TonCenterClient.normalizeTxHashHex(header.result?.id?.root_hash)!==hash ||
          !Number.isSafeInteger(header.result.gen_utime)) throw Error('STARTER_BLOCK');
      state.at = header.result.gen_utime;
    }
    return state;
  }

  async _stakeAck(tx, queryId, { ticketKey, controller, owner, round, parsed, finalized, originalHash }) {
    const txHash = fullChainHash(tx.hash);
    const ackOuts = (Array.isArray(tx.out_msgs) ? tx.out_msgs : []).filter((candidate) => {
      if (!candidate || addressKey(candidate.source) !== ticketKey
          || addressKey(candidate.destination) !== controller || candidate.bounced !== false) return false;
      const ack = decodeV175TicketAddStakeAck(parseIndexedBodyCell(candidate));
      return Boolean(ack && ack.queryId === queryId && ack.depositId === parsed.depositId
        && ack.roundId === round && addressKey(ack.owner) === owner);
    });
    const ackMsg = ackOuts.length === 1 ? ackOuts[0] : null;
    const ackHash = fullChainHash(ackMsg?.hash);
    if (!ackMsg || !ackHash) {
      return { verified: false, pending: true, status: 'ACK_PENDING', reason: 'ACK_NOT_FOUND',
        ticketTxHash: originalHash, depositId: parsed.depositId.toString() };
    }
    const ackParams = new URLSearchParams({ msg_hash: ackHash, direction: 'in', limit: '2' });
    let ackEnvelope;
    try { ackEnvelope = await this._requestV3(`/transactionsByMessage?${ackParams}`); }
    catch (e) { throw new Error(`Stake ack index unavailable: ${e?.message || e}`); }
    if (!ackEnvelope || ackEnvelope.error || ackEnvelope.ok === false || ackEnvelope.success === false
        || (ackEnvelope.errors && (!Array.isArray(ackEnvelope.errors) || ackEnvelope.errors.length))
        || Number(ackEnvelope.code) >= 400 || !Array.isArray(ackEnvelope.transactions)
        || ackEnvelope.transactions.length > 2) {
      throw new Error('Stake ack index unavailable');
    }
    if (ackEnvelope.transactions.length === 0) {
      return { verified: false, pending: true, status: 'ACK_PENDING', reason: 'ACK_DELIVERY_PENDING',
        ticketTxHash: originalHash, depositId: parsed.depositId.toString() };
    }
    const ackTx = oneIndexedTransaction(ackEnvelope);
    if (!ackTx) throw new Error('Stake ack transaction unavailable');
    const decodedAck = decodeV175TicketAddStakeAck(parseIndexedBodyCell(ackTx.in_msg));
    const sameAckBody = Boolean(decodedAck && decodedAck.queryId === queryId
      && decodedAck.depositId === parsed.depositId && decodedAck.roundId === round
      && addressKey(decodedAck.owner) === owner);
    const ackTxHash = fullChainHash(ackTx.hash);
    if (!ackTxHash || !sameAckBody || addressKey(ackTx.account) !== controller
        || addressKey(ackTx.in_msg?.source) !== ticketKey || addressKey(ackTx.in_msg?.destination) !== controller
        || fullChainHash(ackTx.in_msg?.hash) !== ackHash) {
      throw new Error('Stake ack linkage unavailable');
    }
    const ackBodyHash = await transferBodyHash(ackTx.in_msg);
    const ackOutBodyHash = await transferBodyHash(ackMsg);
    if (!ackBodyHash || !ackOutBodyHash || ackBodyHash !== ackOutBodyHash) {
      throw new Error('Stake ack linkage unavailable');
    }
    const traceHash = fullChainHash(tx.trace_id);
    if (!traceHash || fullChainHash(ackTx.trace_id) !== traceHash) {
      throw new Error('Stake ack linkage unavailable');
    }
    if (!finalized(ackTx, controller) || ackTx.in_msg?.bounced !== false
        || !/^[1-9]\d*$/.test(String(ackTx.lt || '')) || BigInt(ackTx.lt) <= BigInt(tx.lt)
        || ackTx.mc_block_seqno < tx.mc_block_seqno || ackTx.now < tx.now
        || ackTxHash === txHash) {
      return { verified: false, pending: true, status: 'ACK_PENDING', reason: 'ACK_TX_UNCONFIRMED',
        ticketTxHash: originalHash, depositId: parsed.depositId.toString() };
    }
    const settled = (Array.isArray(ackTx.out_msgs) ? ackTx.out_msgs : []).filter((candidate) => {
      if (!candidate || addressKey(candidate.source) !== controller
          || addressKey(candidate.destination) !== ticketKey || candidate.bounced !== false) return false;
      const settledMsg = decodeV175TicketDepositSettled(parseIndexedBodyCell(candidate));
      return Boolean(settledMsg && settledMsg.depositId === parsed.depositId);
    });
    if (settled.length !== 1 || !fullChainHash(settled[0].hash) || !await transferBodyHash(settled[0])) {
      return { verified: false, pending: true, status: 'ACK_PENDING', reason: 'ACK_NOT_PROCESSED',
        ticketTxHash: originalHash, depositId: parsed.depositId.toString() };
    }

    return {
      verified: true, txHash: originalHash, ackTxHash, depositId: parsed.depositId.toString(), status: 'CONFIRMED',
    };
  }

  // A recovery is a new trace and may use a new queryId. Its depositId
  // must point back to the independently verified original payment.
  async _recoveredStakeAck(original, context, db, scanId) {
    const { parsed, controller, ticketKey, owner, round, finalized } = context;
    const cursor = await openScanCheckpoint(db, scanId + ':retry:' + parsed.depositId, 'STAKE_PROOF_SCAN', owner);
    const fields = (msg, expectedName) => {
      const cell = parseIndexedBodyCell(msg);
      if (!cell || cell.exotic) return null;
      try { return decodeMessage(cell, { expectedName }).fields; }
      catch { return null; }
    };
    let after = cursor.value;
    const limit = 50;
    for (let page = 0; page < 4; ++page) {
      const query = new URLSearchParams({ account: ticketKey, start_lt: after?.lt ?? original.lt, sort: 'asc', limit: String(limit) });
      const body = await this._requestV3('/transactions?' + query);
      const rows = body?.transactions;
      if (!Array.isArray(rows) || rows.length > limit || body.error || body.ok === false || body.success === false
          || Number(body.code) >= 400 || (body.errors && (!Array.isArray(body.errors) || body.errors.length))
          || (after && (rows[0]?.lt !== after.lt || fullChainHash(rows[0]?.hash) !== after.hash))) {
        throw new Error('Stake retry history unavailable');
      }
      for (const probe of rows) {
        const req = fields(probe?.in_msg, 'TicketDepositAckReq');
        if (!req || req.depositId !== parsed.depositId || Number(req.roundId) !== round || req.owner !== owner
            || !finalized(probe, ticketKey) || addressKey(probe.in_msg.source) !== controller
            || BigInt(probe.lt) <= BigInt(original.lt) || probe.mc_block_seqno < original.mc_block_seqno
            || probe.now < original.now || fullChainHash(probe.hash) === context.originalHash) continue;
        const hash = fullChainHash(probe.in_msg.hash);
        if (!hash) continue;
        const lookup = new URLSearchParams({ msg_hash: hash, direction: 'out', limit: '2' });
        const retry = oneIndexedTransaction(await this._requestV3('/transactionsByMessage?' + lookup));
        const args = fields(retry?.in_msg, 'RetryDepositAck');
        const outputs = Array.isArray(retry?.out_msgs) ? retry.out_msgs.filter(m => fullChainHash(m.hash) === hash) : [];
        if (!args || args.queryId !== req.queryId || args.depositId !== req.depositId || args.roundId !== req.roundId
            || args.owner !== owner || !finalized(retry, controller) || !fullChainHash(retry.in_msg.hash)
            || !await transferBodyHash(retry.in_msg) || fullChainHash(retry.trace_id) !== fullChainHash(probe.trace_id)
            || BigInt(retry.lt) >= BigInt(probe.lt) || retry.mc_block_seqno > probe.mc_block_seqno || retry.now > probe.now
            || outputs.length !== 1 || addressKey(outputs[0].source) !== controller || addressKey(outputs[0].destination) !== ticketKey
            || outputs[0].bounced !== false || !await transferBodyHash(probe.in_msg)
            || await transferBodyHash(probe.in_msg) !== await transferBodyHash(outputs[0])) continue;
        const result = await this._stakeAck(probe, req.queryId, context);
        if (result.verified) {
          await cursor.clear();
          return result;
        }
      }
      if (rows.length < limit) {
        await cursor.clear();
        return null;
      }
      const { lt, hash } = rows.at(-1);
      if (!/^[1-9]\d*$/.test(lt) || !fullChainHash(hash) || BigInt(lt) <= BigInt(after?.lt ?? original.lt)) {
        throw new Error('Stake retry cursor unavailable');
      }
      after = { lt, hash: fullChainHash(hash) };
    }
    await cursor.save(after);
    return null;
  }

  async verifyQuestCardStake(roundController, { intentId, walletAddress, roundId, amountRaw, createdAt }, jettonMasterAddress = null, progressDb = null) {
    if (!/^qsi_[a-f0-9]{12}$/.test(intentId) || !roundController || !walletAddress) return { verified: false };
    if (!jettonMasterAddress || typeof this.fetchUserJettonWallet !== 'function') return { verified: false, reason: 'JETTON_MASTER_REQUIRED' };
    const e1 = this.protocolVersion === 'v17.5';
    const round = Number(roundId);
    const amountStr = String(amountRaw);
    if (e1 && (!Number.isSafeInteger(round) || round <= 0 || round > 0xffffffff
        || !/^[1-9]\d{0,19}$/.test(amountStr) || BigInt(amountStr) > 0xffffffffffffffffn)) {
      return { verified: false, reason: 'INVALID_STAKE_INTENT' };
    }
    const queryId = BigInt(`0x${intentId.slice(4)}`);
    const paymentHead = e1 ? await this._verifiedPaymentHead() : Number.MAX_SAFE_INTEGER;
    if (!paymentHead) return { verified: false, reason: 'CHAIN_EVIDENCE_MISMATCH' };
    const controller = addressKey(roundController);
    const owner = addressKey(walletAddress);
    const jettonWallet = await this.fetchUserJettonWallet(jettonMasterAddress, roundController);
    const controllerJettonWallet = addressKey(jettonWallet?.jettonWallet || '');
    if (![controller, owner, controllerJettonWallet, addressKey(jettonMasterAddress)].every(key => /^0:[0-9a-f]{64}$/.test(key))) return { verified: false, reason: 'CONTROLLER_JETTON_WALLET_UNAVAILABLE' };

    const earliest = Math.max(0, createdAt - 60);
    const ticket = await this.fetchUserTicket(roundController, walletAddress, roundId);
    const ticketKey = addressKey(ticket?.ticketAddress || '');
    if (!/^0:[0-9a-f]{64}$/.test(ticketKey) || ticket.roundId !== roundId) return { verified: false };
    if (e1) {
      // Independent derivation from the pinned v17.5 StakeTicket code commitment:
      // a lookalike ticket account must never be accepted as the user's ticket.
      const expectedTicket = await pinnedTicketAddress({ rc: roundController, owner: walletAddress, roundId: round });
      if (ticketKey !== expectedTicket
          || (ticket.ticketAddressRaw && addressKey(ticket.ticketAddressRaw) !== expectedTicket)) {
        return { verified: false, reason: 'TICKET_ADDRESS_MISMATCH' };
      }
      if ((ticket.rc && addressKey(ticket.rc) !== controller) || (ticket.owner && addressKey(ticket.owner) !== owner)) {
        return { verified: false, reason: 'TICKET_IDENTITY_MISMATCH' };
      }
    }
    // The isolated C reader pins all three account states to one masterchain block.
    // Historical getters have no block ID and still require both finality flags.
    const snapshot = ticket.snapshotSeqno === undefined ? paymentHead : ticket.snapshotSeqno;
    if (!Number.isSafeInteger(snapshot) || snapshot < 1) throw new Error('Invalid stake snapshot block');
    const throughBlock = Math.min(snapshot, paymentHead);
    const finalized = (tx, account) => isFinalizedWalletTransaction(tx, account, earliest, throughBlock)
      && tx.finality === 'finalized' && tx.emulated === false && !tx.trace_incomplete
      && !tx.aborted && !tx.transaction_aborted && !tx.bounced && !tx.description.compute_ph.skipped
      && tx.description.compute_ph.exit_code === 0 && tx.description.action.result_code === 0
      && tx.in_msg?.bounced === false && addressKey(tx.in_msg.destination) === account
      && typeof tx.lt === 'string' && /^[1-9]\d{0,19}$/.test(tx.lt) && BigInt(tx.lt) < (1n << 64n)
      && fullChainHash(tx.trace_id);

    const scanId = (e1 ? 'stake-proof-v175-v2:' : 'stake-proof-v1:') + JSON.stringify([this.testnet, controller, addressKey(jettonMasterAddress),
      ticketKey, owner, roundId, intentId, amountRaw, earliest]);
    const checkpoint = await openScanCheckpoint(progressDb, scanId, 'STAKE_PROOF_SCAN', owner);
    let after = checkpoint.value;
    const limit = 50;
    let pendingProof = null;
    let rejectedProof = null;
    for (let page = 0; page < 4; page += 1) {
      const params = new URLSearchParams({
        account: ticket.ticketAddress, start_utime: String(earliest), sort: 'asc',
        limit: String(limit), ...(after && { start_lt: after.lt }),
      });
      const body = await this._requestV3(`/transactions?${params}`);
      if (!Array.isArray(body?.transactions) || body.error || body.ok === false || body.success === false
          || (body.errors && (!Array.isArray(body.errors) || body.errors.length)) || Number(body.code) >= 400
          || body.transactions.length > limit) {
        throw new Error('Stake ticket transaction index unavailable');
      }
      const rows = body.transactions;
      if (after && (String(rows[0]?.lt) !== after.lt || fullChainHash(rows[0]?.hash) !== after.hash)) {
        throw new Error('Stake ticket history discontinuity');
      }
      for (const tx of rows) {
        if (e1) {
          // v17.5 E1 proof: TicketAddStake(524 bits) + matching TicketAddStakeAck
          // delivered to and settled by the controller. Acceptance events alone
          // never verify a stake.
          if (addressKey(tx?.account) !== ticketKey || addressKey(tx?.in_msg?.source) !== controller) continue;
          const cell = parseIndexedBodyCell(tx.in_msg);
          const parsed = decodeV175TicketAddStake(cell);
          if (!parsed || parsed.queryId !== queryId) continue;
          const depositIdHigh = Number(parsed.depositId >> 32n);
          const depositIdLow = parsed.depositId & 0xffffffffn;
          const ownerMatches = /^0:[0-9a-f]{64}$/.test(addressKey(parsed.owner)) && addressKey(parsed.owner) === owner;
          if (depositIdHigh !== round || parsed.roundId !== round || depositIdLow === 0n
              || !ownerMatches || parsed.amountRaw !== BigInt(amountStr)) {
            rejectedProof ??= { verified: false, rejected: true, status: 'REJECTED', reason: 'STAKE_MESSAGE_MISMATCH' };
            continue;
          }
          if (!finalized(tx, ticketKey) || addressKey(tx.in_msg?.destination) !== ticketKey) {
            rejectedProof ??= { verified: false, rejected: true, status: 'REJECTED', reason: 'STAKE_TICKET_FAILED' };
            continue;
          }
          const messageHash = fullChainHash(tx.in_msg.hash);
          if (!messageHash) throw new Error('Stake ticket message hash unavailable');
          const lookup = new URLSearchParams({ msg_hash: messageHash, direction: 'out', limit: '2' });
          const upstream = await this._requestV3(`/transactionsByMessage?${lookup}`);
          const deposit = oneIndexedTransaction(upstream);
          const outputs = Array.isArray(deposit?.out_msgs) ? deposit.out_msgs.filter(out => fullChainHash(out?.hash) === messageHash) : [];
          const [out] = outputs;
          const txHash = fullChainHash(tx.hash);
          if (!finalized(deposit, controller) || fullChainHash(deposit.hash) === txHash
              || fullChainHash(deposit.trace_id) !== fullChainHash(tx.trace_id)
              || addressKey(deposit.in_msg.source) !== controllerJettonWallet || !fullChainHash(deposit.in_msg.hash)
              || deposit.mc_block_seqno > tx.mc_block_seqno || deposit.now > tx.now || BigInt(deposit.lt) >= BigInt(tx.lt)
              || outputs.length !== 1 || addressKey(out.source) !== controller || addressKey(out.destination) !== ticketKey
              || out.bounced !== false || await transferBodyHash(out) !== await cell.hashHex()
              || await transferBodyHash(tx.in_msg) !== await cell.hashHex()
              || !await transferBodyHash(deposit.in_msg)) {
            throw new Error('Stake controller message linkage unavailable');
          }
          const notification = decodeTransferNotification(deposit.in_msg.message_content?.body);
          if (!notification) throw new Error('Stake controller payment payload unavailable');
          if (notification.queryId !== queryId || notification.amountRaw !== amountStr
              || addressKey(notification.transferInitiator) !== owner) continue;

          const context = { controller, ticketKey, owner, round, parsed, finalized, originalHash: txHash };
          let result = await this._stakeAck(tx, queryId, context);
          if (!result.verified) {
            result = await this._recoveredStakeAck(tx, context, progressDb, scanId) || result;
          }
          if (result.verified) {
            await checkpoint.clear();
            return result;
          }
          pendingProof ??= result;
          continue;
        }

        // Legacy v17.4 193-bit TicketAddStake regression path (unchanged).
        if (!finalized(tx, ticketKey) || addressKey(tx.in_msg.source) !== controller) continue;
        let cell;
        try {
          const roots = parseBoc(tx.in_msg.message_content?.body);
          if (roots.length !== 1) continue;
          [cell] = roots;
        } catch {
          continue;
        }
        if (cell?.exotic || cell?.refs.length || cell?.bits !== 193 || cell.readBits(0, 32) !== 0x52540301n
          || cell.readBits(32, 64) !== queryId || cell.readBits(96, 32) !== BigInt(roundId)
          || cell.readBits(128, 64) !== BigInt(amountRaw)) continue;
        const messageHash = fullChainHash(tx.in_msg.hash);
        if (!messageHash) throw new Error('Stake ticket message hash unavailable');
        const lookup = new URLSearchParams({ msg_hash: messageHash, direction: 'out', limit: '2' });
        const upstream = await this._requestV3(`/transactionsByMessage?${lookup}`);
        const deposit = oneIndexedTransaction(upstream);
        const outputs = Array.isArray(deposit?.out_msgs) ? deposit.out_msgs.filter(out => fullChainHash(out?.hash) === messageHash) : [];
        const [out] = outputs;
        const txHash = fullChainHash(tx.hash);
        if (!finalized(deposit, controller) || fullChainHash(deposit.hash) === txHash
            || fullChainHash(deposit.trace_id) !== fullChainHash(tx.trace_id)
            || addressKey(deposit.in_msg.source) !== controllerJettonWallet || !fullChainHash(deposit.in_msg.hash)
            || deposit.mc_block_seqno > tx.mc_block_seqno || deposit.now > tx.now || BigInt(deposit.lt) >= BigInt(tx.lt)
            || outputs.length !== 1 || addressKey(out.source) !== controller || addressKey(out.destination) !== ticketKey
            || out.bounced !== false || await transferBodyHash(out) !== await cell.hashHex()
            || await transferBodyHash(tx.in_msg) !== await cell.hashHex()
            || !await transferBodyHash(deposit.in_msg)) {
          throw new Error('Stake controller message linkage unavailable');
        }
        const notification = decodeTransferNotification(deposit.in_msg.message_content?.body);
        if (!notification) throw new Error('Stake controller payment payload unavailable');
        if (notification.queryId !== queryId || notification.amountRaw !== String(amountRaw)
            || addressKey(notification.transferInitiator) !== owner) continue;
        await checkpoint.clear();
        return { verified: true, txHash };
      }
      if (rows.length < limit) {
        if (e1 && pendingProof) return pendingProof;
        if (e1 && rejectedProof) return rejectedProof;
        await checkpoint.clear();
        return { verified: false };
      }
      const last = rows.at(-1);
      const lt = String(last.lt);
      const hash = fullChainHash(last.hash);
      if (!/^[1-9]\d*$/.test(lt) || !/^[a-f0-9]{64}$/.test(hash || '') || (after && BigInt(lt) <= BigInt(after.lt))) {
        throw new Error('Stake ticket transaction cursor unavailable');
      }
      after = { lt, hash };
      if (page === 3) {
        if (e1 && pendingProof) return pendingProof;
        if (e1 && rejectedProof) return rejectedProof;
        await checkpoint.save(after);
        throw Object.assign(new Error('Stake ticket scan incomplete'), { code: 'ONCHAIN_SCAN_INCOMPLETE' });
      }
    }
    if (e1 && pendingProof) return pendingProof;
    if (e1 && rejectedProof) return rejectedProof;
    return { verified: false };
  }

  /** Resolve a payout's exact, successful sender-side debit on this JettonWallet. */
  async fetchHotWalletPayoutDebitLt(jettonWallet, ownerAddress, txHash) {
    const hash = TonCenterClient.normalizeTxHashHex(txHash);
    if (!/^[a-f0-9]{64}$/.test(hash || '')) return null;
    const params = new URLSearchParams({ account: jettonWallet, hash, limit: '2' });
    const body = await this._requestV3(`/transactions?${params}`);
    const rows = body?.transactions;
    const tx = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    if (body?.error || TonCenterClient.normalizeTxHashHex(tx?.hash) !== hash
        || addressKey(tx?.account) !== addressKey(jettonWallet)
        || addressKey(tx?.in_msg?.source) !== addressKey(ownerAddress)
        || ![0x0f8a7ea5, '0x0f8a7ea5', '0xf8a7ea5'].includes(tx?.in_msg?.opcode)
        || tx?.in_msg?.bounced !== false || tx?.description?.aborted !== false
        || tx?.description?.action?.success !== true
        || !Array.isArray(tx.out_msgs)
        || !tx.out_msgs.some((msg) => [0x178d4519, '0x178d4519'].includes(msg?.opcode))
        || !Number.isSafeInteger(tx.mc_block_seqno) || tx.mc_block_seqno <= 0
        || !/^[1-9]\d{0,19}$/.test(typeof tx.lt === 'string' ? tx.lt : '')) return null;
    return tx.lt;
  }

  /**
   * 解析用户 JettonWallet 地址与 A9 链上余额（P0-G）。
   * 仅在 get_wallet_data 成功，或通过 /getAddressInformation 明确核实合约处于 uninitialized（未部署）时
   * 才返回具体余额（含真实 '0'）；任何 HTTP/网络/RPC 故障或 active 合约调用失败一律返回 a9BalanceRaw: null, balanceAvailable: false。
   */
  async fetchUserJettonWallet(jettonMasterAddress, ownerAddress) {
    const ownerBoc = encodeAddressSliceBoc(ownerAddress);
    const s = await this.runGetMethod(jettonMasterAddress, 'get_wallet_address', [['tvm.Slice', ownerBoc]]);
    if (!Array.isArray(s) || s.length < 1) {
      return { jettonWallet: null, a9BalanceRaw: null, balanceAvailable: false };
    }
    if (this.protocolVersion === 'v17.5') {
      const expected = await pinnedWalletAddress({ owner: ownerAddress, jettonMaster: jettonMasterAddress });
      if (s.length !== 1 || v17Address(s[0], 'wallet') !== expected) throw new Error('v17.5 wallet address mismatch');
      const account = await this.fetchWalletAccountState(expected);
      if (account.state === 'uninitialized') return { jettonWallet: expected, a9BalanceRaw: '0', balanceAvailable: true };
      if (account.state !== 'active') throw new Error('v17.5 wallet not active');
      await verifyV174CodeHash(account.codeBoc, V175_CODE.jettonWallet, 'JettonWallet');
      const wallet = decodeGetWalletDataStack(await this.runGetMethod(expected, 'get_wallet_data'));
      if (wallet.ownerAddress !== addressKey(ownerAddress) || wallet.minterAddress !== addressKey(jettonMasterAddress)
          || await wallet.jettonWalletCode.hashHex() !== V175_CODE.jettonWallet) throw new Error('v17.5 wallet identity mismatch');
      return { jettonWallet: expected, a9BalanceRaw: wallet.jettonBalance.toString(), balanceAvailable: true };
    }
    const jwAddr = decodeAddressFromStackItem(s[0], { testnet: this.testnet });
    if (!jwAddr) return { jettonWallet: null, a9BalanceRaw: null, balanceAvailable: false };
    try {
      const wd = await this.runGetMethod(jwAddr, 'get_wallet_data');
      // 严格校验结果栈非空且余额字段为合法非负数值项（缺失/空栈/类型错误绝不解释为 0）。
      if (!Array.isArray(wd) || wd.length < 1) {
        return { jettonWallet: jwAddr, a9BalanceRaw: null, balanceAvailable: false };
      }
      const balance = TonCenterClient.parseStrictNum(wd[0], { allowNegative: false });
      if (balance === null) {
        return { jettonWallet: jwAddr, a9BalanceRaw: null, balanceAvailable: false };
      }
      return {
        jettonWallet: jwAddr,
        a9BalanceRaw: balance.toString(),
        balanceAvailable: true,
      };
    } catch (err) {
      if (err?.isTvmError) {
        try {
          const info = await this.fetchWalletAccountState(jwAddr);
          if (info?.state === 'uninitialized') {
            return { jettonWallet: jwAddr, a9BalanceRaw: '0', balanceAvailable: true };
          }
        } catch {
          // 账户状态查询失败或缺少 state 字段时绝不能假定余额为 0
        }
      }
      return { jettonWallet: jwAddr, a9BalanceRaw: null, balanceAvailable: false };
    }
  }

  /**
   * 读取 v17.4 C 用户的 StakeTicket：
   * - 强制校验 953 位初始 StateInit 派生地址与链上 get_ticket_address 一致；
   * - 区分未部署（uninitialized -> null）与链上故障；
   * - 校验票据代码哈希（1ee238d2...）与 10 字段 get_ticket_data 完整布局。
   */
  async fetchV174UserTicket(roundControllerAddress, ownerAddress, roundId, options = {}) {
    return this.fetchScheduledTicket(roundControllerAddress, ownerAddress, roundId, options, false);
  }

  async fetchScheduledTicket(roundControllerAddress, ownerAddress, roundId, options, e1) {
    assertV17RoundId(roundId);
    const derivedTicketAddr = await (e1 ? pinnedTicketAddress : deriveV174TicketAddress)({
      rc: roundControllerAddress,
      owner: ownerAddress,
      roundId: Number(roundId),
    });
    const ownerBoc = encodeAddressSliceBoc(ownerAddress);
    const s = await this.runGetMethod(roundControllerAddress, 'get_ticket_address', [
      ['tvm.Slice', ownerBoc],
      ['num', String(roundId)],
    ]);
    if (!Array.isArray(s) || s.length !== 1) {
      throw new Error('get_ticket_address must return one address');
    }
    const onchainTicketAddr = v17Address(s[0], 'ticket');
    if (onchainTicketAddr !== derivedTicketAddr) {
      if (e1) throw new Error('v17.5 ticket address does not match the E1 StateInit');
      throw new Error('get_ticket_address does not match 953-bit v17.4 C StateInit');
    }
    const friendlyTicketAddr = decodeAddressFromStackItem(s[0], { testnet: this.testnet }) || onchainTicketAddr;
    if (e1 || options?.verifyCodeHash !== false) {
      const info = await this.fetchWalletAccountState(derivedTicketAddr);
      if (info.state === 'uninitialized') return null;
      if (info.state !== 'active' || !info.codeBoc) {
        throw new Error(`${e1 ? 'v17.5' : 'v17.4 C'} ticket account state invalid: ${info.state}`);
      }
      await verifyV174CodeHash(info.codeBoc, e1 ? V175_CODE.stakeTicket : V174_TICKET_CODE_HASH, 'StakeTicket');
    }
    try {
      const td = await this.runGetMethod(derivedTicketAddr, 'get_ticket_data');
      const { decoded } = decodeV174TicketStack(td, {
        rc: roundControllerAddress,
        owner: ownerAddress,
        roundId: Number(roundId),
      });
      return {
        protocolVersion: e1 ? 'v17.5' : 'v17.4-c',
        protocolLayout: e1 ? 'v17.5-10' : 'v17.4-10',
        rc: decoded.rc,
        owner: decoded.owner,
        ticketAddress: friendlyTicketAddr,
        ticketAddressRaw: derivedTicketAddr,
        roundId: decoded.roundId,
        amountRaw: decoded.amountRaw.toString(),
        earlyAmountRaw: decoded.earlyAmountRaw.toString(),
        lateAmountRaw: decoded.lateAmountRaw.toString(),
        weightRaw: decoded.amountRaw.toString(),
        principalDone: decoded.principalDone,
        rewardClaimedRaw: decoded.rewardClaimedRaw.toString(),
        exited: decoded.exited,
        pending: decoded.pending,
      };
    } catch (err) {
      if (err?.isTvmError) {
        const info = await this.fetchWalletAccountState(derivedTicketAddr);
        if (info?.state === 'uninitialized') return null;
      }
      throw err;
    }
  }

  /** Resolve a user's StakeTicket address & on-chain state for a given roundId. */
  async fetchUserTicket(roundControllerAddress, ownerAddress, roundId, options = {}) {
    if (this.protocolVersion === 'v17.5' || options?.protocolVersion === 'v17.5') {
      return this.fetchScheduledTicket(roundControllerAddress, ownerAddress, roundId, options, true);
    }
    if (isV174VersionFlag(options?.protocolVersion)) {
      return this.fetchV174UserTicket(roundControllerAddress, ownerAddress, roundId, options);
    }
    const strictV17 = options?.strictV17 === true;
    if (strictV17) assertV17RoundId(roundId);
    const ownerBoc = encodeAddressSliceBoc(ownerAddress);
    const s = await this.runGetMethod(roundControllerAddress, 'get_ticket_address', [
      ['tvm.Slice', ownerBoc],
      ['num', String(roundId)],
    ]);
    if (!Array.isArray(s) || s.length < 1) throw new Error('get_ticket_address returned empty stack');
    if (strictV17 && s.length !== 1) throw new Error('get_ticket_address must return one address');
    const ticketAddr = strictV17 ? v17Address(s[0], 'ticket') : decodeAddressFromStackItem(s[0], { testnet: this.testnet });
    if (!ticketAddr) throw new Error('get_ticket_address returned invalid address');
    try {
      const td = await this.runGetMethod(ticketAddr, 'get_ticket_data');
      if (!Array.isArray(td) || td.length < 9) {
        throw new Error('get_ticket_data returned incomplete stack');
      }
      if (strictV17 && (td.length !== 12 || td.some(item => !Array.isArray(item) || item.length !== 2))) {
        throw new Error('get_ticket_data requires the 12-field v17 TicketView');
      }
      // Only the 9-field historical and 12-field frozen layouts belong here.
      // A 10-field C ticket would otherwise be silently read as an old ticket.
      if (td.length !== 9 && td.length !== 12) throw new Error('Unsupported get_ticket_data layout');
      const isV17Ticket = td.length === 12;
      const parsedRoundId = TonCenterClient.parseStrictNum(td[2], { allowNegative: false });
      const amountRaw = TonCenterClient.parseStrictNum(td[3], { allowNegative: false });
      if (isV17Ticket) {
        const earlyAmountRaw = TonCenterClient.parseStrictNum(td[4], { allowNegative: false });
        const lateAmountRaw = TonCenterClient.parseStrictNum(td[5], { allowNegative: false });
        const principalDone = TonCenterClient.parseStrictNum(td[6], { allowNegative: true });
        const immediateClaimed = TonCenterClient.parseStrictNum(td[7], { allowNegative: true });
        const lockedClaimedRaw = TonCenterClient.parseStrictNum(td[8], { allowNegative: false });
        const exited = TonCenterClient.parseStrictNum(td[9], { allowNegative: true });
        const forfeited = TonCenterClient.parseStrictNum(td[10], { allowNegative: true });
        const pending = TonCenterClient.parseStrictNum(td[11], { allowNegative: true });
        if (
          parsedRoundId === null || amountRaw === null || earlyAmountRaw === null || lateAmountRaw === null ||
          principalDone === null || immediateClaimed === null || lockedClaimedRaw === null ||
          exited === null || forfeited === null || pending === null
        ) {
          throw new Error('get_ticket_data returned malformed field types');
        }
        const rc = v17Address(td[0], 'controller');
        const owner = v17Address(td[1], 'owner');
        if (rc !== addressKey(roundControllerAddress) || owner !== addressKey(ownerAddress)
            || parsedRoundId !== BigInt(roundId)) {
          throw new Error('get_ticket_data v17 controller, owner or roundId mismatch');
        }
        if ([amountRaw, earlyAmountRaw, lateAmountRaw, lockedClaimedRaw].some(v => v >= (1n << 128n))
            || earlyAmountRaw + lateAmountRaw !== amountRaw) {
          throw new Error('get_ticket_data invalid v17 amount or early/late split');
        }
        // TVM encodes a Tolk bool as 0 (false) or -1 (true).
        if ([principalDone, immediateClaimed, exited, forfeited, pending].some(v => v !== 0n && v !== -1n)
            || (exited !== 0n) !== (amountRaw === 0n)) {
          throw new Error('get_ticket_data invalid v17 flags or exit balance');
        }
        return {
          ...(strictV17 ? { rc, owner } : {}),
          ticketAddress: ticketAddr,
          roundId: Number(parsedRoundId),
          amountRaw: amountRaw.toString(),
          earlyAmountRaw: earlyAmountRaw.toString(),
          lateAmountRaw: lateAmountRaw.toString(),
          weightRaw: amountRaw.toString(),
          principalDone: principalDone !== 0n,
          immediateClaimed: immediateClaimed !== 0n,
          lockedClaimedRaw: lockedClaimedRaw.toString(),
          exited: exited !== 0n,
          forfeited: forfeited !== 0n,
          pending: pending !== 0n,
        };
      }
      const weightRaw = TonCenterClient.parseStrictNum(td[4], { allowNegative: false });
      const principalDone = TonCenterClient.parseStrictNum(td[5], { allowNegative: true });
      const immediateClaimed = TonCenterClient.parseStrictNum(td[6], { allowNegative: true });
      const lockedClaimedRaw = TonCenterClient.parseStrictNum(td[7], { allowNegative: false });
      const pending = TonCenterClient.parseStrictNum(td[8], { allowNegative: true });
      if (
        parsedRoundId === null || amountRaw === null || weightRaw === null ||
        principalDone === null || immediateClaimed === null || lockedClaimedRaw === null || pending === null
      ) {
        throw new Error('get_ticket_data returned malformed field types');
      }
      return {
        ticketAddress: ticketAddr,
        roundId: Number(parsedRoundId),
        amountRaw: amountRaw.toString(),
        earlyAmountRaw: '0',
        lateAmountRaw: amountRaw.toString(),
        weightRaw: weightRaw.toString(),
        principalDone: principalDone !== 0n,
        immediateClaimed: immediateClaimed !== 0n,
        lockedClaimedRaw: lockedClaimedRaw.toString(),
        exited: false,
        forfeited: false,
        pending: pending !== 0n,
      };
    } catch (err) {
      if (err?.isTvmError) {
        const info = await this.fetchWalletAccountState(ticketAddr);
        if (info?.state === 'uninitialized') return null; // 该轮凭证合约确实未部署
      }
      throw err;
    }
  }

  /**
   * 读取用户链上 JettonWallet、A9 余额与活跃 StakeTicket（P0-G）。
   * 链上未配置或请求失败时严格返回 null 与不可用标记，绝不将查询失败显示为余额 0。
   */
  async fetchUserPortfolio(ownerAddress, { jettonMasterAddress = null, roundControllerAddress = null, roundIds = [], strictV17 = false, protocolVersion = null, verifyTicketCode = true } = {}) {
    const e1 = this.protocolVersion === 'v17.5' || protocolVersion === 'v17.5';
    const isV174 = isV174VersionFlag(protocolVersion);
    let jettonWallet = null;
    let a9BalanceRaw = null;
    let balanceAvailable = false;
    const ids = roundControllerAddress && Array.isArray(roundIds) ? roundIds : [];
    let ticketsAvailable = Boolean(roundControllerAddress);
    const results = new Array(ids.length);
    // Share the same four RPC slots across both balances and ordered tickets.
    let gramNano = null;
    let cursor = -2;
    const worker = async () => {
      while (cursor < ids.length) {
        const index = cursor++;
        if (index === -2) {
          try {
            const balance = await this.fetchAccountBalanceNano(ownerAddress);
            if (typeof balance === 'bigint' && balance >= 0n) gramNano = balance.toString();
          } catch { /* native balance unavailable, independent of A9 and tickets */ }
          continue;
        }
        if (index === -1) {
          if (!jettonMasterAddress) continue;
          try {
            const jw = await this.fetchUserJettonWallet(jettonMasterAddress, ownerAddress);
            jettonWallet = jw.jettonWallet;
            a9BalanceRaw = jw.a9BalanceRaw;
            balanceAvailable = Boolean(jw.balanceAvailable);
          } catch { /* keep unavailable */ }
          continue;
        }
        try {
          const ticket = await this.fetchUserTicket(roundControllerAddress, ownerAddress, ids[index], {
            strictV17,
            ...(e1 ? { protocolVersion: 'v17.5' } : isV174 ? { protocolVersion, verifyCodeHash: verifyTicketCode } : {}),
          });
          if (ticket && BigInt(ticket.amountRaw) > 0n) results[index] = ticket;
        } catch {
          ticketsAvailable = false;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, ids.length - cursor) }, worker));
    const tickets = results.filter(Boolean);
    const onchainAvailable = Boolean(
      (jettonMasterAddress || roundControllerAddress) &&
      (!jettonMasterAddress || balanceAvailable) &&
      (!roundControllerAddress || ticketsAvailable),
    );
    return {
      ...(e1 ? { protocolVersion: 'v17.5' } : isV174 ? { protocolVersion: 'v17.4-c' } : {}),
      jettonWallet,
      a9BalanceRaw,
      balanceAvailable,
      gramNano,
      gramBalanceAvailable: gramNano !== null,
      tickets,
      ticketsAvailable,
      onchainAvailable,
    };
  }
}

// ---------------------------------------------------------------------------
// Zero-dependency TON Address <-> 1-Cell BOC helpers (for TonCenter runGetMethod)
// ---------------------------------------------------------------------------
function crc16Ccitt(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xffff) : ((crc << 1) & 0xffff);
    }
  }
  return crc;
}

export function parseTonAddress(addr) {
  const s = String(addr || '').trim();
  if (/^-?\d+:[0-9a-fA-F]{64}$/.test(s)) {
    const [wcStr, hex] = s.split(':');
    return { wc: Number(wcStr), hash: Buffer.from(hex, 'hex') };
  }
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== 36) throw new Error(`Invalid TON address: ${addr}`);
  const expected = crc16Ccitt(raw.subarray(0, 34));
  const actual = (raw[34] << 8) | raw[35];
  if (expected !== actual) throw new Error(`Invalid TON address CRC: ${addr}`);
  const wc = raw[1] > 127 ? raw[1] - 256 : raw[1];
  return { wc, hash: raw.subarray(2, 34) };
}

export function formatFriendlyAddress(wc, hash, { bounceable = true, testnet = false } = {}) {
  const out = Buffer.alloc(36);
  out[0] = (bounceable ? 0x11 : 0x51) | (testnet ? 0x80 : 0x00);
  out[1] = wc & 0xff;
  hash.copy(out, 2, 0, 32);
  const crc = crc16Ccitt(out.subarray(0, 34));
  out[34] = (crc >> 8) & 0xff;
  out[35] = crc & 0xff;
  return out.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

export function encodeAddressSliceBoc(addr) {
  const { wc, hash } = parseTonAddress(addr);
  const wcByte = wc & 0xff;
  const data = Buffer.alloc(34);
  data[0] = 0x80 | ((wcByte >>> 3) & 0x1f);
  data[1] = ((wcByte & 0x07) << 5) | (hash[0] >>> 3);
  for (let i = 0; i < 31; i += 1) {
    data[i + 2] = ((hash[i] & 0x07) << 5) | (hash[i + 1] >>> 3);
  }
  data[33] = ((hash[31] & 0x07) << 5) | 0x10;
  // Single-cell BOC: magic(4) + flags(1) + offBytes(1) + cells(1) + roots(1) + absent(1) + totSize(1) + rootIdx(1) + cell(2+34)
  const header = Buffer.from([0xb5, 0xee, 0x9c, 0x72, 0x01, 0x01, 0x01, 0x01, 0x00, 0x24, 0x00, 0x00, 0x43]);
  return Buffer.concat([header, data]).toString('base64');
}

export function decodeAddressFromCellBoc(b64, { testnet = false } = {}) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 15 || buf[0] !== 0xb5 || buf[1] !== 0xee || buf[2] !== 0x9c || buf[3] !== 0x72) {
    return null;
  }
  const flags = buf[4];
  const hasIdx = (flags & 0x80) !== 0;
  const sizeBytes = flags & 0x07;
  const offBytes = buf[5];
  let pos = 6;
  const readUint = (n) => {
    let v = 0;
    for (let i = 0; i < n; i += 1) v = (v << 8) | buf[pos + i];
    pos += n;
    return v;
  };
  const cells = readUint(sizeBytes);
  const roots = readUint(sizeBytes);
  readUint(sizeBytes); // absent
  readUint(offBytes);  // totCellsSize
  pos += roots * sizeBytes;
  if (hasIdx) pos += cells * offBytes;
  if (pos + 2 >= buf.length) return null;
  const d2 = buf[pos + 1];
  const dataLen = Math.ceil(d2 / 2);
  const data = buf.subarray(pos + 2, pos + 2 + dataLen);
  if (data.length < 34 || (data[0] >>> 5) !== 0b100) return null;
  const wcByte = ((data[0] & 0x1f) << 3) | (data[1] >>> 5);
  const wc = wcByte > 127 ? wcByte - 256 : wcByte;
  const hash = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    hash[i] = ((data[i + 1] & 0x1f) << 3) | (data[i + 2] >>> 5);
  }
  return formatFriendlyAddress(wc, hash, { bounceable: true, testnet });
}

function decodeAddressFromStackItem(item, opts = {}) {
  if (!Array.isArray(item)) return null;
  if ((item[0] === 'cell' || item[0] === 'slice') && item[1]?.bytes) {
    return decodeAddressFromCellBoc(item[1].bytes, opts);
  }
  return null;
}
