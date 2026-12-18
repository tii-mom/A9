// LOCAL-ONLY isolated chain / receipt simulator for the Bronze lab.
//
// !!! LAB ONLY: this module is never imported by the production Worker bundle. !!!
// It never contacts a real TON node, RPC, indexer or signer. Every "chain" effect is a
// deterministic, in-memory / SQLite-ledger simulation:
//   - the test wallet is derived from a fixed seed (stable across restarts)
//   - inbound payments are simulated transfers queued by /__lab/wallet/send
//   - A9 / refund broadcasts return deterministic sha256 hashes and never go out
//   - receipts are synthetic fixtures shaped exactly like the real verifier contracts
// Balances are reconstructed from the real SQLite ledger tables on every read, so a
// new runtime instance on the same database sees consistent simulated balances.

import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  parseBoc,
  cellFromBits,
  serializeBoc,
  V5R1_BASE_WALLET_ID,
} from './ton-cell.mjs';
import { addressKey, formatTonAddress, parseTonAddress } from './ton-address.mjs';
import { encodeTextCommentBoc } from './vendor/v15-tx.js';
import {
  SHOP_RAW,
  SHOP_FRIENDLY,
  SHOP_JETTON_RAW,
  MASTER,
} from './bronze-order-gateway.mjs';
import { MIGRATIONS } from '../tests/helpers/test-env.mjs';

export const LAB_LOCAL_ONLY = true;

const TEST_ENV_URL = new URL('../tests/helpers/test-env.mjs', import.meta.url);
const PROOF_FIXTURES = JSON.parse(readFileSync(new URL('../tests/fixtures/ton-proof-fixtures.json', import.meta.url), 'utf8'));
const encoder = new TextEncoder();

export const INITIAL_BALANCES = Object.freeze({
  buyerGramNano: 5_000_000_000n,
  buyerA9Raw: 5_000_000_000_000n,
  shopGramNano: 50_000_000_000n,
  shopA9Raw: 100_000_000_000_000n,
});

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');
const bytesHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const hexBytes = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
const changesOf = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);
const isHex64 = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) && !/^0+$/.test(value);

export function friendlyTestnet(raw) {
  const p = parseTonAddress(raw);
  if (!p) return raw;
  return formatTonAddress(p.workchain, p.hash, { bounceable: false, testOnly: true });
}

function canonicalOrNull(value) {
  try {
    return addressKey(value);
  } catch {
    return null;
  }
}

/** Stable test wallet derived from a fixed seed (V5R1, testnet -3, subwallet 0). */
export async function deriveDeterministicLabWallet() {
  const seed = createHash('sha256').update('a9-bronze-lab-test-wallet-v1').digest();
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const privateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const pub = new Uint8Array(spki.subarray(spki.length - 32));
  const [code] = parseBoc(PROOF_FIXTURES.walletCodes.v5r1);
  const baseId = V5R1_BASE_WALLET_ID['-3'];
  if (baseId === undefined) throw new Error('Unsupported W5 testnet network');
  const walletId = (baseId ^ 0) >>> 0;
  const bitsOf = (n, w) => BigInt(n >>> 0).toString(2).padStart(w, '0');
  const data = cellFromBits(
    '1' +
      bitsOf(0, 32) +
      bitsOf(walletId, 32) +
      Array.from(pub, (b) => b.toString(2).padStart(8, '0')).join('') +
      '0',
  );
  const root = cellFromBits('00110', [code, data]);
  const stateInit = await serializeBoc(root);
  const address = `0:${await root.hashHex()}`;
  return {
    address,
    friendly: friendlyTestnet(address),
    pubHex: bytesHex(pub),
    privateKey,
    walletId,
    network: '-3',
    stateInit,
  };
}

/** Sign ton-proof-item-v2 exactly like the reference wallet (same bytes as auth.mjs). */
export async function signLabTonProof(wallet, { payload, domain, timestamp }) {
  const concat = (...parts) => {
    const total = parts.reduce((n, a) => n + a.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };
  const [wcStr, hashHex] = wallet.address.split(':');
  const wc = new Uint8Array(4);
  new DataView(wc.buffer).setInt32(0, Number(wcStr), false);
  const hash = hexBytes(hashHex);
  const domainBytes = encoder.encode(domain);
  const domainLen = new Uint8Array(4);
  new DataView(domainLen.buffer).setUint32(0, domainBytes.length, true);
  const ts = new Uint8Array(8);
  new DataView(ts.buffer).setBigUint64(0, BigInt(timestamp), true);
  const msg = concat(
    encoder.encode('ton-proof-item-v2/'),
    wc,
    hash,
    domainLen,
    domainBytes,
    ts,
    encoder.encode(String(payload)),
  );
  const msgDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', msg));
  const full = concat(new Uint8Array([0xff, 0xff]), encoder.encode('ton-connect'), msgDigest);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', full));
  const signature = cryptoSign(null, Buffer.from(digest), wallet.privateKey);
  return {
    timestamp,
    domain: { lengthBytes: domainBytes.length, value: domain },
    payload,
    signature: Buffer.from(signature).toString('base64'),
    stateInit: wallet.stateInit,
    state_init: wallet.stateInit,
  };
}

// ---------------------------------------------------------------------------
// Persistent SQLite D1 adapter (optional LAB_DB_FILE support)
// ---------------------------------------------------------------------------
function makeSqliteD1(raw) {
  const norm = (args) => args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a));
  const plain = (row) => (row ? { ...row } : null);
  const prepare = (sql) => {
    let args = [];
    const stmt = {
      _sql: sql,
      _args: () => args,
      bind(...values) {
        args = values;
        return stmt;
      },
      async first() {
        return plain(raw.prepare(sql).get(...norm(args)));
      },
      async all() {
        return { results: raw.prepare(sql).all(...norm(args)).map(plain) };
      },
      async run() {
        const r = raw.prepare(sql).run(...norm(args));
        return { success: true, meta: { changes: Number(r.changes) } };
      },
    };
    return stmt;
  };
  return {
    prepare,
    async batch(stmts) {
      raw.exec('BEGIN');
      try {
        const out = stmts.map((s) => {
          const statement = raw.prepare(s._sql);
          if (/^\s*SELECT\b/i.test(s._sql)) {
            return { success: true, results: statement.all(...norm(s._args())).map(plain), meta: { changes: 0 } };
          }
          const r = statement.run(...norm(s._args()));
          return { success: true, meta: { changes: Number(r.changes) } };
        });
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
    exec: (sql) => raw.exec(sql),
  };
}

/** File-backed SQLite with the real worker migrations (idempotent on reopen). */
export function openPersistentD1(filePath) {
  const raw = new DatabaseSync(filePath);
  raw.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
  const applied = new Set(raw.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name));
  for (const rel of MIGRATIONS) {
    const name = String(rel).split('/').at(-1);
    if (applied.has(name)) continue;
    const sql = readFileSync(new URL(rel, TEST_ENV_URL), 'utf8');
    try {
      raw.exec(sql);
      raw.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').run(name);
    } catch (e) {
      throw new Error(`LAB_DB_FILE migration failed (${name}): ${e?.message || e}`);
    }
  }
  return makeSqliteD1(raw);
}

// ---------------------------------------------------------------------------
// Chain simulator
// ---------------------------------------------------------------------------
export function createLabChainSimulator({ db, wallet, state, nowSec, queueFile = null }) {
  const counts = {
    inboundsSubmitted: 0,
    a9Broadcasts: 0,
    refundBroadcasts: 0,
    a9Verifications: 0,
    refundVerifications: 0,
    replayConfirms: 0,
  };
  let inboundQueue = [];
  if (queueFile && existsSync(queueFile)) {
    try {
      const parsed = JSON.parse(readFileSync(queueFile, 'utf8'));
      if (Array.isArray(parsed)) inboundQueue = parsed;
    } catch {
      inboundQueue = [];
    }
  }
  const persistQueue = () => {
    if (!queueFile) return;
    try {
      writeFileSync(queueFile, JSON.stringify(inboundQueue, null, 2));
    } catch {
      /* lab queue persistence is best-effort */
    }
  };

  const jettonWalletRawFor = (ownerKey) => `0:${sha256Hex('lab-jetton-wallet:' + ownerKey)}`;

  /** Rebuild simulated balances from the real ledger rows (restart-safe). */
  async function ledger() {
    let buyerGram = INITIAL_BALANCES.buyerGramNano;
    let buyerA9 = INITIAL_BALANCES.buyerA9Raw;
    let shopGram = INITIAL_BALANCES.shopGramNano;
    let shopA9 = INITIAL_BALANCES.shopA9Raw;
    const inbound = await db.prepare(
      "SELECT value_nano FROM presale_inbound_txs WHERE decision = 'CONFIRM'",
    ).all();
    for (const row of inbound?.results || []) {
      const value = BigInt(row.value_nano || '0');
      buyerGram -= value;
      shopGram += value;
    }
    const payouts = await db.prepare(
      "SELECT kind, amount FROM presale_payouts WHERE status = 'CONFIRMED'",
    ).all();
    for (const row of payouts?.results || []) {
      const amount = BigInt(row.amount || '0');
      if (row.kind === 'A9') {
        shopA9 -= amount;
        buyerA9 += amount;
      } else if (row.kind === 'REFUND') {
        shopGram -= amount;
        buyerGram += amount;
      }
    }
    return {
      buyerGramNano: buyerGram.toString(),
      buyerA9Raw: buyerA9.toString(),
      shopGramNano: shopGram.toString(),
      shopA9Raw: shopA9.toString(),
    };
  }

  async function portfolio(ownerKey, now) {
    const balances = await ledger();
    const isLabWallet = ownerKey === wallet.address;
    const jwRaw = jettonWalletRawFor(ownerKey);
    return {
      owner: ownerKey,
      block: 104550000,
      blockRootHash: 'N9Kjez8FxVkoKVwF8cz8fV7Cqah9SljmO59q7CTw/X4=',
      blockTime: now - 1,
      observedAtMs: Date.now(),
      currentRoundId: 10,
      walletState: 'active',
      gramNano: isLabWallet ? balances.buyerGramNano : '0',
      a9Raw: isLabWallet ? balances.buyerA9Raw : '0',
      jettonWalletRaw: jwRaw,
      jettonWalletFriendly: friendlyTestnet(jwRaw),
      jettonWalletActive: true,
      balanceAvailable: true,
      ticketsAvailable: false,
      tickets: [],
      roundIds: [],
      roundRange: { from: 0, to: 0, count: 0 },
      scanComplete: true,
    };
  }

  // --- Simulated wallet payment send -------------------------------------
  async function walletSend(transactionInput, now) {
    const tx = transactionInput;
    if (!tx || typeof tx !== 'object' || Array.isArray(tx)) {
      return { ok: false, status: 400, code: 'INVALID_TRANSACTION' };
    }
    if (tx.network !== undefined && String(tx.network) !== '-3') {
      return { ok: false, status: 400, code: 'WRONG_NETWORK' };
    }
    if (tx.from !== undefined && canonicalOrNull(tx.from) !== wallet.address) {
      return { ok: false, status: 400, code: 'WRONG_SENDER' };
    }
    const messages = tx.messages;
    if (!Array.isArray(messages) || messages.length !== 1) {
      return { ok: false, status: 400, code: 'INVALID_TRANSACTION' };
    }
    const message = messages[0];
    if (!message || typeof message !== 'object' || message.address !== SHOP_FRIENDLY) {
      return { ok: false, status: 400, code: 'WRONG_DESTINATION' };
    }
    if (typeof message.amount !== 'string' || !/^(0|[1-9][0-9]*)$/.test(message.amount)) {
      return { ok: false, status: 400, code: 'INVALID_AMOUNT' };
    }
    if (typeof message.payload !== 'string') {
      return { ok: false, status: 400, code: 'INVALID_PAYLOAD' };
    }
    const validUntil = tx.validUntil;
    if (!Number.isSafeInteger(validUntil) || validUntil <= now) {
      return { ok: false, status: 409, code: 'TRANSACTION_EXPIRED' };
    }
    const normalized = JSON.stringify({
      validUntil,
      messages: [{ address: message.address, amount: message.amount, payload: message.payload }],
    });
    const txDigest = sha256Hex(normalized);
    const intents = await db.prepare(
      "SELECT * FROM wallet_payment_intents WHERE action = 'web17-presale' AND status = 'VERIFIED' AND consumed_at IS NULL ORDER BY created_at ASC",
    ).all();
    const matches = (intents?.results || []).filter((i) => i.payload_hash === txDigest);
    if (matches.length !== 1) {
      return {
        ok: false,
        status: 409,
        code: matches.length > 1 ? 'AMBIGUOUS_PAYMENT_INTENT' : 'PAYMENT_INTENT_MISMATCH',
      };
    }
    const intent = matches[0];
    if (!String(intent.intent_id).startsWith('web17-pay:')) {
      return { ok: false, status: 409, code: 'PAYMENT_INTENT_MISMATCH' };
    }
    const orderId = String(intent.intent_id).slice('web17-pay:'.length);
    const order = await db.prepare(
      'SELECT * FROM presale_orders WHERE order_id = ? AND wallet_key = ? LIMIT 1',
    ).bind(orderId, wallet.address).first();
    if (!order) return { ok: false, status: 409, code: 'ORDER_NOT_PAYABLE' };
    const memo = 'buy:' + orderId;
    if (message.payload !== encodeTextCommentBoc(memo)) {
      return { ok: false, status: 400, code: 'MEMO_MISMATCH' };
    }
    if (message.amount !== String(intent.amount)) {
      return { ok: false, status: 400, code: 'AMOUNT_MISMATCH' };
    }
    if (Number(intent.expires_at) <= now) {
      return { ok: false, status: 409, code: 'PAYMENT_INTENT_EXPIRED' };
    }
    if (order.status !== 'PENDING_PAYMENT' || order.inbound_tx_hash) {
      return { ok: false, status: 409, code: 'ORDER_NOT_PAYABLE' };
    }
    const consume = await db.prepare(
      "UPDATE wallet_payment_intents SET consumed_at = ?, status = 'CONSUMED' WHERE intent_id = ? AND status = 'VERIFIED' AND consumed_at IS NULL",
    ).bind(now, intent.intent_id).run();
    if (changesOf(consume) !== 1) {
      return { ok: false, status: 409, code: 'PAYMENT_INTENT_CONSUMED' };
    }
    // Deterministic txHash = sha256('lab-inbound:'+orderId+':'+nonce) (nonce starts at 1).
    let nonce = 1;
    let txHash;
    for (;;) {
      txHash = sha256Hex(`lab-inbound:${orderId}:${nonce}`);
      const inQueue = inboundQueue.some((q) => q.txHash === txHash);
      const inDb = await db.prepare('SELECT 1 AS x FROM presale_inbound_txs WHERE tx_hash = ?').bind(txHash).first();
      if (!inQueue && !inDb) break;
      nonce += 1;
    }
    const inbound = {
      txHash,
      from: wallet.address,
      to: SHOP_RAW,
      valueNano: String(intent.amount),
      memo,
      finality: 'finalized',
      utime: now,
      nonce,
      localOnly: true,
    };
    inboundQueue.push(inbound);
    counts.inboundsSubmitted += 1;
    persistQueue();
    return { ok: true, boc: 'lab-simulated', txHash };
  }

  /** Deliver every queued simulated inbound tx to the real engine (replays are idempotent). */
  async function deliverInbounds(engine, now) {
    const delivered = [];
    for (const tx of inboundQueue) {
      try {
        const res = await engine.ingestInbound(tx, now, { requireIndexedTime: true });
        delivered.push({
          txHash: tx.txHash,
          action: res.action,
          reason: res.reason || null,
          applied: Boolean(res.applied),
        });
      } catch (e) {
        delivered.push({
          txHash: tx.txHash,
          action: 'ERROR',
          reason: e?.code || 'INGEST_ERROR',
          message: String(e?.message || e),
          applied: false,
        });
      }
    }
    return delivered;
  }

  // --- Simulated A9 payout broadcast + verification ------------------------
  async function a9Broadcast(instruction) {
    counts.a9Broadcasts += 1;
    const payoutId = String(instruction?.payoutId || '');
    let attempt = 1;
    try {
      const row = await db.prepare('SELECT attempts FROM presale_payouts WHERE payout_id = ?').bind(payoutId).first();
      attempt = Math.max(1, Number(row?.attempts || 1));
    } catch {
      attempt = 1;
    }
    const txHash = sha256Hex(`lab-a9:${payoutId}:${attempt}`);
    return { txHash };
  }

  async function a9Verify(payout, options = {}) {
    counts.a9Verifications += 1;
    if (options?.preflight) return { state: 'NOT_FOUND', scanComplete: true };
    const attempts = Math.max(1, Number(payout?.attempts || 1));
    const status = String(payout?.status || '');
    if (!(Number(payout?.attempts || 0) > 0 || payout?.txHash || status === 'SENT' || status === 'BROADCASTING')) {
      return { state: 'NOT_FOUND', scanComplete: true };
    }
    const payoutId = String(payout.payoutId);
    const queryId = String(payout.queryId);
    const recipientOwner = addressKey(payout.recipient);
    // Sender/broadcast txHash matches a9Broadcaster: sha256('lab-a9:'+payoutId+':'+attempt).
    const senderTxHash = sha256Hex(`lab-a9:${payoutId}:${attempts}`);
    const recipientTxHash = sha256Hex(`lab-a9-recipient:${payoutId}:${attempts}`);
    const a9Receipt = {
      chainId: '-3',
      master: MASTER,
      senderOwner: SHOP_RAW,
      recipientOwner,
      senderWallet: SHOP_JETTON_RAW,
      recipientWallet: jettonWalletRawFor(recipientOwner),
      amountRaw: String(payout.amount),
      queryId,
      messageHash: sha256Hex(`lab-a9-msg:${payoutId}:${queryId}`),
      senderTxHash,
      recipientTxHash,
    };
    return {
      state: 'CONFIRMED',
      txHash: recipientTxHash,
      matchedQueryId: queryId,
      scanComplete: true,
      a9Receipt,
    };
  }

  // --- Simulated single-case refund broadcast + exact receipt -------------
  async function refundBroadcast(instruction) {
    counts.refundBroadcasts += 1;
    if (state.faults?.refundBroadcastUnknownOnce) {
      state.faults.refundBroadcastUnknownOnce = false;
      throw new Error('simulated refund broadcast timeout');
    }
    const payoutId = String(instruction?.payoutId || '');
    const queryId = String(instruction?.queryId || '');
    return { txHash: sha256Hex(`lab-refund:${payoutId}:${queryId}`) };
  }

  function refundReceiptFor(payout) {
    const mode = state.refundReceipt || 'complete';
    if (mode === 'pending') return { state: 'PENDING', scanComplete: true };
    const receipt = {
      state: 'CONFIRMED',
      txHash: sha256Hex(`lab-refund-receipt:${payout.payoutId}:${payout.queryId}`),
      scanComplete: true,
      // Current single-case executor evidence contract: sender/source must be the
      // configured hot wallet (refund origin); recipient is the original payer.
      sender: SHOP_RAW,
      from: SHOP_RAW,
      source: SHOP_RAW,
      payer: payout.recipient,
      recipient: payout.recipient, // 原付款钱包
      amount: String(payout.amount),
      queryId: String(payout.queryId),
      memo: 'refund:' + payout.queryId,
    };
    if (mode === 'missing-scanComplete') delete receipt.scanComplete;
    if (mode === 'missing-sender') delete receipt.sender;
    if (mode === 'missing-recipient') delete receipt.recipient;
    return receipt;
  }

  async function refundVerify(payout) {
    counts.refundVerifications += 1;
    const raw = refundReceiptFor(payout);
    // Strict local completeness gate: executor.validateReceipt treats some fields
    // (scanComplete/sender) as optional, so the lab verifier refuses to hand it an
    // under-evidenced receipt; incomplete receipts become RECEIPT_UNKNOWN (pending).
    const problems = [];
    if (!raw || raw.state !== 'CONFIRMED') problems.push('state');
    if (!isHex64(raw?.txHash)) problems.push('txHash');
    if (raw?.scanComplete !== true) problems.push('scanComplete');
    if (typeof raw?.sender !== 'string' || canonicalOrNull(raw.sender) !== canonicalOrNull(SHOP_RAW)) problems.push('sender');
    if (typeof raw?.recipient !== 'string' || canonicalOrNull(raw.recipient) !== canonicalOrNull(payout.recipient)) problems.push('recipient');
    if (String(raw?.amount ?? '') !== String(payout.amount)) problems.push('amount');
    if (String(raw?.queryId ?? '') !== String(payout.queryId)) problems.push('queryId');
    if (raw?.memo !== 'refund:' + payout.queryId) problems.push('memo');
    if (canonicalOrNull(raw?.from) !== canonicalOrNull(SHOP_RAW)) problems.push('from');
    if (canonicalOrNull(raw?.source) !== canonicalOrNull(SHOP_RAW)) problems.push('source');
    if (problems.length) {
      return {
        state: 'PENDING',
        scanIncomplete: true,
        scanComplete: false,
        reason: 'LAB_REFUND_RECEIPT_INCOMPLETE:' + problems.join(','),
        incomplete: problems,
      };
    }
    return raw;
  }

  /** Re-feed the exact same confirmed A9 receipt through the engine (idempotency probe). */
  async function replayConfirm(engine, orderId, now) {
    counts.replayConfirms += 1;
    const row = await db.prepare(
      "SELECT * FROM presale_payouts WHERE order_id = ? AND kind = 'A9' ORDER BY created_at ASC LIMIT 1",
    ).bind(orderId).first();
    if (!row) return { ok: false, code: 'PAYOUT_NOT_FOUND' };
    const payout = {
      payoutId: row.payout_id,
      orderId: row.order_id,
      kind: 'A9',
      recipient: row.recipient,
      amount: String(row.amount),
      queryId: String(row.query_id),
      attempts: Number(row.attempts || 0),
      status: row.status,
      txHash: row.tx_hash || null,
    };
    const receipt = await a9Verify(payout, {});
    if (receipt.state !== 'CONFIRMED') return { ok: false, code: 'NOT_CONFIRMED' };
    try {
      await engine._markConfirmed(payout, receipt.txHash, now, null, null, receipt.a9Receipt);
    } catch (e) {
      return { ok: false, code: e?.code || 'REPLAY_ERROR', message: String(e?.message || e) };
    }
    return { ok: true, txHash: receipt.txHash, idempotent: true };
  }

  return {
    localOnly: true,
    counts,
    countsSnapshot: () => ({ ...counts, queuedInbounds: inboundQueue.length }),
    queueSnapshot: () => inboundQueue.map((tx) => ({ ...tx })),
    ledger,
    portfolio,
    walletSend,
    deliverInbounds,
    a9Broadcast,
    a9Verify,
    refundBroadcast,
    refundVerify,
    refundReceiptFor,
    replayConfirm,
    jettonWalletRawFor,
  };
}
