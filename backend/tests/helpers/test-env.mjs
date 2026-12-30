import { freshSchema } from '../../db/build-fresh.mjs';
import { confirmedA9Fixture } from './a9-receipt.mjs';
import assert from 'node:assert/strict';
// Test helpers: a real-SQLite Cloudflare D1 adapter (node:sqlite) and Telegram auth headers.
// Using real SQLite means UNIQUE constraints, conditional UPDATEs and batch rollback are
// exercised exactly as D1 would run them, instead of a string-matching mock.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signTelegramInitData } from '../../src/auth.mjs';
import { cellFromBits, serializeBoc, parseBoc, V5R1_BASE_WALLET_ID } from '../../src/ton-cell.mjs';

const require = createRequire(import.meta.url);

export const TEST_BOT_TOKEN = '123456:TEST_BOT_TOKEN_FOR_UNIT_TESTS';

const norm = (args) => args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a));
const plain = (row) => (row ? { ...row } : null);

export function createSqliteD1(sqlFiles = [], db = new DatabaseSync(':memory:')) {
  for (const f of sqlFiles) db.exec(fixtureSql(f));
  const prepare = (sql) => {
    let args = [];
    const stmt = {
      _sql: sql,
      _args: () => args,
      bind(...a) { args = a; return stmt; },
      async first() { return plain(db.prepare(sql).get(...norm(args))); },
      async all() { return { results: db.prepare(sql).all(...norm(args)).map(plain) }; },
      async run() { const r = db.prepare(sql).run(...norm(args)); return { success: true, meta: { changes: Number(r.changes) } }; },
    };
    return stmt;
  };
  return {
    prepare,
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => {
          const statement = db.prepare(s._sql);
          if (/^\s*SELECT\b/i.test(s._sql)) {
            return { success: true, results: statement.all(...norm(s._args())).map(plain), meta: { changes: 0 } };
          }
          const r = statement.run(...norm(s._args()));
          return { success: true, meta: { changes: Number(r.changes) } };
        });
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    exec: (sql) => db.exec(sql),
    /** Full dump of every table, for "dry-run writes nothing" assertions. */
    dump() {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
      return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map(plain)]));
    },
  };
}

function fixtureSql(file) {
  return file === freshSchema ? freshSchema() : readFileSync(new URL(file, import.meta.url), 'utf8');
}

export const FRESH_SCHEMA = [freshSchema,'../../migrations/0050_v175_round_oracle.sql', '../../migrations/0051_presale_box_vault.sql', '../../migrations/0052_presale_box_reward_id.sql'];
export const MIGRATIONS = [
  '../../migrations/0001_baseline_v15.sql',
  '../../migrations/0002_p0_identity_presale_state.sql',
  '../../migrations/0003_anomalies_and_rebind.sql',
  '../../migrations/0004_presale_payouts_uniqueness.sql',
  '../../migrations/0005_phase3_progression_stamps.sql',
  '../../migrations/0006_phase4_6_sticker_packs_inventory.sql',
  '../../migrations/0007_tg_broadcast_events.sql',
  '../../migrations/0008_prediction_activations.sql',
  '../../migrations/0009_chest_mall_and_assists.sql',
  '../../migrations/0010_w2_runner_cursors_and_promo_payouts.sql',
  '../../migrations/0011_warmup_reservations_v2.sql',
  '../../migrations/0012_actuarial_hardening.sql',
  '../../migrations/0013_user_notification_prefs.sql',
  '../../migrations/0014_v17_price_unlock.sql',
  '../../migrations/0015_v17_1_chest_direct_payout.sql',
  '../../migrations/0016_v17_finality_snapshots.sql',
  '../../migrations/0017_actuarial_reservations_and_vouchers.sql',
  '../../migrations/0018_hot_wallet_payout_debits.sql',
  '../../migrations/0019_quest_cards_and_market.sql',
  '../../migrations/0020_quest_card_hardening.sql',
  '../../migrations/0021_quest_card_exact_price_indexes.sql',
  '../../migrations/0022_quest_card_stake_signing.sql',
  '../../migrations/0023_quest_card_chest_jobs.sql',
  '../../migrations/0024_quest_card_paid_intents.sql',
  '../../migrations/0025_promo_to_quest_cards_v2.sql',
  '../../migrations/0026_wallet_sessions.sql',
  '../../migrations/0027_admin_audit_logs.sql',
  '../../migrations/0028_payout_and_chest_job_leases.sql',
  '../../migrations/0029_query_indexes_and_cleanup.sql',
  '../../migrations/0030_market_orders_created_at_indexes.sql',
  '../../migrations/0031_quest_card_batch_supply_and_anchors.sql',
  '../../migrations/0032_reconcile_genesis_card_counts.sql',
  '../../migrations/0033_market_trade_history_index.sql',
  '../../migrations/0034_cleanup_indexes.sql',
  '../../migrations/0035_phase3_hotspot_indexes.sql',
  '../../migrations/0036_transparency_rollup_cache.sql',
  '../../migrations/0037_vault_activity_indexes.sql',
  '../../migrations/0038_warmup_reward_ledger.sql',
  '../../migrations/0039_iframe_bearer_sessions.sql',
  '../../migrations/0040_admin_session_audit.sql',
  '../../migrations/0041_lease_fencing_cron.sql',
  '../../migrations/0042_inventory_cursor_payment_intents.sql',
  '../../migrations/0043_shared_rate_limit_counters.sql',
  '../../migrations/0044_presale_checkout_quote.sql',
  '../../migrations/0045_market_fee_wallet_snapshot.sql',
  '../../migrations/0046_stake_review_queue.sql',
  '../../migrations/0047_presale_inbound_to_address.sql',
  '../../migrations/0048_auth_session_tg_user_id.sql',
  '../../migrations/0049_presale_gram_and_card_a9_reserves.sql',
  '../../migrations/0050_v175_round_oracle.sql',
  '../../migrations/0051_presale_box_vault.sql', '../../migrations/0052_presale_box_reward_id.sql',
];
export async function createMigratedSqliteD1() {
  const db = createSqliteD1(MIGRATIONS);
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
  await db.batch(MIGRATIONS.map((file) =>
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(file.split('/').at(-1))));
  return db;
}
export const WAVE1A_MIGRATIONS = MIGRATIONS.slice(0, 15);
export const PRE_0017_MIGRATIONS = MIGRATIONS.slice(0, 16);

/** Async dump of every user table; works for the SQLite adapter and for real (Miniflare) D1. */
export async function dumpDb(db) {
  const t = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all();
  const out = [];
  for (const { name } of t.results) out.push([name, (await db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()).results]);
  return JSON.stringify(out);
}

let cachedMiniflareClass;
let cachedMiniflareConverter;
async function resolveMiniflareClass() {
  if (cachedMiniflareClass !== undefined) return cachedMiniflareClass;
  const override = process.env.MINIFLARE_MODULE;
  if (override === 'none') {
    cachedMiniflareClass = null;
    return null;
  }
  if (override) {
    try {
      const mod = await import(override);
      cachedMiniflareClass = mod.Miniflare || mod.default?.Miniflare || null;
      cachedMiniflareConverter = mod.convertV4MiniflareOptions || mod.default?.convertV4MiniflareOptions || null;
      return cachedMiniflareClass;
    } catch {
      try {
        const mod = require(override);
        cachedMiniflareClass = mod.Miniflare || null;
        cachedMiniflareConverter = mod.convertV4MiniflareOptions || null;
        return cachedMiniflareClass;
      } catch {
        cachedMiniflareClass = null;
        return null;
      }
    }
  }
  try {
    const mod = require('miniflare');
    if (mod?.Miniflare) {
      cachedMiniflareClass = mod.Miniflare;
      cachedMiniflareConverter = mod.convertV4MiniflareOptions || null;
      return cachedMiniflareClass;
    }
  } catch {}
  try {
    const cache = resolve(homedir(), '.npm/_npx');
    const found = [];
    if (existsSync(cache)) {
      for (const folder of readdirSync(cache)) {
        const pkgPath = resolve(cache, folder, 'node_modules', 'miniflare', 'package.json');
        if (!existsSync(pkgPath)) continue;
        const info = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (typeof info?.version === 'string' && !info.version.includes('-')) {
          found.push({ version: info.version, path: dirname(pkgPath) });
        }
      }
    }
    found.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
    if (found.length) {
      const mod = require(found[0].path);
      cachedMiniflareClass = mod?.Miniflare || null;
      cachedMiniflareConverter = mod?.convertV4MiniflareOptions || null;
      return cachedMiniflareClass;
    }
  } catch {}
  cachedMiniflareClass = null;
  return null;
}

/**
 * Real Cloudflare D1 (workerd SQLite via Miniflare), auto-discovering local node_modules
 * or cached stable `~/.npm/_npx` Miniflare (same resolution as ops/scripts/local-v17-candidate.mjs).
 * Returns null only when Miniflare is unavailable or MINIFLARE_MODULE=none.
 */
export async function createMiniflareD1(sqlFiles = FRESH_SCHEMA) {
  const Miniflare = await resolveMiniflareClass();
  if (!Miniflare) return null;
  const options = { modules: true, script: 'export default { fetch() { return new Response(null); } }', d1Databases: ['DB'] };
  const mf = new Miniflare(cachedMiniflareConverter ? cachedMiniflareConverter(options) : options);
  const db = await mf.getD1Database('DB');
  for (const f of sqlFiles) {
    const sql = fixtureSql(f).replace(/--[^\n]*/g, '');
    const stmts = sql.split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean);
    await db.batch(stmts.map((x) => db.prepare(x)));
  }
  return { db, dispose: () => mf.dispose() };
}

/** Authorization header carrying correctly signed initData for a Telegram user id. */
export const TEST_APP_ORIGIN = 'https://app.a9.lat';

export async function proveWalletSession(router, wallet, { nowSec = 1000, origin = TEST_APP_ORIGIN, network = '-3' } = {}) {
  const issue = await router({ method: 'POST', pathname: '/api/auth/ton-proof/payload', headers: { origin }, nowSec });
  assert.equal(issue.status, 200, JSON.stringify(issue.body));
  const proof = await signTonProof(wallet, { payload: issue.body.data.payload, domain: new URL(origin).host, timestamp: nowSec });
  const login = await router({
    method: 'POST', pathname: '/api/auth/ton-proof/verify', nowSec,
    headers: { origin, cookie: issue.cookies[0].split(';')[0] },
    body: { address: wallet.address, network, publicKey: wallet.pubHex, proof },
  });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { origin, cookie: login.cookies[0].split(';')[0] };
}

export async function tgHeaders(userId, { botToken = TEST_BOT_TOKEN, authDate = null, nowSec = 1000, extra = {} } = {}) {
  const initData = await signTelegramInitData({
    auth_date: String(authDate ?? nowSec),
    query_id: 'AAE-test',
    user: { id: Number(userId), first_name: `u${userId}`, username: `u${userId}` },
    ...extra,
  }, botToken);
  return { authorization: `tma ${initData}` };
}

/** Drive one presale order all the way to COMPLETED with fake broadcaster + verifier. */
export async function completePurchase(engine, wallet, gram, nowSec, { txHash = `in-${wallet}-${nowSec}` } = {}) {
  const order = await engine.createOrderIntent(wallet, gram, nowSec);
  const res = await engine.ingestInbound({ txHash, finality: 'finalized', to: engine.hotWalletAddress, from: wallet, valueNano: order.payTonNano, memo: order.memo }, nowSec + 1);
  if (res.action !== 'CONFIRM') throw new Error(`expected CONFIRM, got ${res.action}/${res.reason}`);
  await engine.queueConfirmedPayouts(nowSec + 2);
  await engine.processPayouts(nowSec + 3, {
    a9Broadcaster: async () => ({ txHash: `out-${txHash}` }),
    verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, engine.hotWalletAddress, { master: engine.jettonMasterAddress || undefined, chainId: engine.network === 'mainnet' ? '-239' : '-3' }),
  });
  return engine.getOrder(order.orderId);
}


export const PROOF_FIXTURES = JSON.parse(readFileSync(new URL('../fixtures/ton-proof-fixtures.json', import.meta.url), 'utf8'));

const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** A synthetic but structurally real wallet v4r2 (official code BoC + data with our key). */
export async function makeV4R2Wallet() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const [code] = parseBoc(PROOF_FIXTURES.walletCodes.v4r2);
  const bitsOf = (n, w) => BigInt(n).toString(2).padStart(w, '0');
  const data = cellFromBits(bitsOf(0, 32) + bitsOf(698983191, 32) + Array.from(pub, (b) => b.toString(2).padStart(8, '0')).join('') + '0');
  const root = cellFromBits('00110', [code, data]);
  const stateInit = await serializeBoc(root);
  return { kp, pubHex: toHex(pub), stateInit, address: `0:${await root.hashHex()}` };
}

/** A synthetic but structurally real W5 (v5r1) wallet using official @ton/ton v5r1 code BoC. */
export async function makeV5R1Wallet({ network = '-3', subwallet = 0, isSignatureAllowed = true, walletId = null } = {}) {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const [code] = parseBoc(PROOF_FIXTURES.walletCodes.v5r1);
  const baseId = V5R1_BASE_WALLET_ID[String(network)];
  if (walletId === null && baseId === undefined) throw new Error(`Unsupported W5 network: ${network}`);
  const resolvedWalletId = walletId !== null ? (Number(walletId) >>> 0) : ((baseId ^ Number(subwallet)) >>> 0);
  const bitsOf = (n, w) => BigInt(n >>> 0).toString(2).padStart(w, '0');
  const data = cellFromBits(
    (isSignatureAllowed ? '1' : '0')
    + bitsOf(0, 32)
    + bitsOf(resolvedWalletId, 32)
    + Array.from(pub, (b) => b.toString(2).padStart(8, '0')).join('')
    + '0',
  );
  const root = cellFromBits('00110', [code, data]);
  const stateInit = await serializeBoc(root);
  return { kp, pubHex: toHex(pub), walletId: resolvedWalletId, network: String(network), isSignatureAllowed, stateInit, address: `0:${await root.hashHex()}` };
}

/** Sign a ton-proof-item-v2 exactly as a wallet does. */
export async function signTonProof(w, { payload, domain = 'a9.example', timestamp, address = w.address, key = w.kp.privateKey }) {
  const enc = new TextEncoder();
  const cat = (...p) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
  const [wcStr, hashHex] = address.split(':');
  const wc = new Uint8Array(4); new DataView(wc.buffer).setInt32(0, Number(wcStr), false);
  const hash = new Uint8Array(hashHex.match(/../g).map((h) => parseInt(h, 16)));
  const db = enc.encode(domain);
  const dl = new Uint8Array(4); new DataView(dl.buffer).setUint32(0, db.length, true);
  const ts = new Uint8Array(8); new DataView(ts.buffer).setBigUint64(0, BigInt(timestamp), true);
  const msg = cat(enc.encode('ton-proof-item-v2/'), wc, hash, dl, db, ts, enc.encode(payload));
  const full = cat(new Uint8Array([0xff, 0xff]), enc.encode('ton-connect'), new Uint8Array(await crypto.subtle.digest('SHA-256', msg)));
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key, new Uint8Array(await crypto.subtle.digest('SHA-256', full))));
  return { timestamp, domain: { lengthBytes: db.length, value: domain }, payload, signature: btoa(String.fromCharCode(...sig)), state_init: w.stateInit };
}
