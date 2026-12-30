#!/usr/bin/env node
/**
 * A9 D1 灾备与完整性恢复演练脚本（纯本地 SQLite 演练，绝不操作 --remote 生产库）。
 * 用法：
 *   node ops/scripts/d1-backup-drill.mjs              # 从候选版本 0001..0046 重建临时库，并演练非空账本恢复对账
 *   node ops/scripts/d1-backup-drill.mjs --db path    # 在隔离副本只读检查完整性、迁移记录、结构和核心表计数
 */

import { freshSchema } from '../../../db/build-fresh.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createSqliteFileD1 } from '../../../src/d1-http-client.mjs';
import { D1PresaleStore } from '../../../src/d1-growth-store.mjs';
import { migrationFiles, inspectSqliteMigrationState } from './migration-audit.mjs';

const ROOT_DIR = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const WORKER_DIR = ROOT_DIR;
const CORE_TABLES = [
  'presale_orders',
  'presale_payouts',
  'presale_inbound_txs',
  'hot_wallet_payout_debits',
  'quest_cards',
  'quest_card_listings',
  'quest_card_chest_jobs',
  'auth_wallet_sessions',
  'admin_audit_logs',
  'runner_leases',
  'api_idempotency_keys',
  'admin_sessions',
  'admin_auth_failures',
  'cron_stage_leases',
  'cron_stage_runs',
  'hot_wallet_inventory_cursors',
  'wallet_payment_intents',
  'rate_limit_counters',
];

function collectLedgerCounts(db) {
  const counts = {};
  for (const table of CORE_TABLES) {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get();
    counts[table] = Number(row?.n || 0);
  }
  return counts;
}

// table_info omits UNIQUE, CHECK and REFERENCES. Split only top-level
// declarations: ALTER TABLE may change column positions, but key order,
// nested expressions and whitespace inside SQL strings must stay intact.
function tableDefinition(sql) {
  const tokens = sql.match(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w$]+|\S/g)
    .filter(t => !t.startsWith('--') && !t.startsWith('/*'));
  const clauses = [];
  let depth = 0, clause = [];
  for (const token of tokens.slice(tokens.indexOf('(') + 1)) {
    if (depth === 0 && (token === ',' || token === ')')) {
      clauses.push(JSON.stringify(clause));
      clause = [];
      if (token === ')') break;
      continue;
    }
    if (token === '(') depth++;
    if (token === ')') depth--;
    clause.push(/^[a-z]/i.test(token) ? token.toLowerCase() : token);
  }
  return clauses.sort();
}

export function schemaMap(db) {
  // Column position can differ after ALTER TABLE. Compare named columns, their
  // types, defaults and constraints, plus the DDL of every named index/trigger.
  const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND name NOT GLOB 'sqlite_*' AND name <> 'd1_migrations'").all();
  const columns = db.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY name');
  return new Map(rows.map(({type, name, sql}) => [
    type + ':' + name,
    type === 'table' ? JSON.stringify([columns.all(name), tableDefinition(sql)]) : sql.replace(/\s+/g, ' ').trim(),
  ]));
}

export function verifyDatabase(db, { exact = false } = {}) {
  const integrity = db.prepare('PRAGMA integrity_check').all().map(r => Object.values(r)[0]);
  assert.deepEqual(integrity, ['ok'], 'SQLite integrity_check failed');
  const audit = inspectSqliteMigrationState(db);
  const fresh = new DatabaseSync(':memory:');
  try {
    fresh.exec(freshSchema());
    fresh.exec(readFileSync(join(WORKER_DIR, 'migrations/0050_v175_round_oracle.sql'), 'utf8'));
    fresh.exec(readFileSync(join(WORKER_DIR, 'migrations/0051_presale_box_vault.sql'), 'utf8'));
    fresh.exec(readFileSync(join(WORKER_DIR, 'migrations/0052_presale_box_reward_id.sql'), 'utf8'));
    const expected = schemaMap(fresh);
    const actual = schemaMap(db);
    const missingObjects = [...expected.keys()].filter(k => !actual.has(k));
    const mismatchedObjects = [...expected.keys()].filter(k => actual.has(k) && expected.get(k) !== actual.get(k));
    // A real D1 snapshot can include additional Cloudflare bookkeeping objects.
    const unexpectedObjects = exact ? [...actual.keys()].filter(k => !expected.has(k)) : [];
    const ok = audit.ok && !missingObjects.length && !mismatchedObjects.length && !unexpectedObjects.length;
    return { ok, integrity, objectsCount:actual.size, audit, missingObjects, mismatchedObjects, unexpectedObjects,
      latestMigration:audit.latestMigration, counts:ok ? collectLedgerCounts(db) : null };
  } finally { fresh.close(); }
}

// Only for disposable rehearsal databases, never the source file.
export function applyMigrations(db, files) {
  const record = db.prepare('INSERT INTO d1_migrations(name) VALUES (?)');
  for (const file of files) {
    db.exec(readFileSync(join(WORKER_DIR, 'migrations', file), 'utf8'));
    record.run(file);
  }
}

function rehearseUpgrade(dir) {
  const files = migrationFiles();
  const pending = files.slice(43);
  const source = join(dir, '0043.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const old = new DatabaseSync(source);
  try {
    old.exec('CREATE TABLE d1_migrations(name TEXT PRIMARY KEY)');
    applyMigrations(old, files.slice(0, 43));
    old.exec("INSERT INTO presale_orders (order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at) VALUES ('old','buyer','100050000000','195000000000000','drill','PENDING_PAYMENT',1,1)");
    old.exec("INSERT INTO quest_card_listings (listing_id,card_id,seller_user_id,seller_wallet_key,seller_wallet_address,tier,face_value_raw,ask_a9_raw,status,created_at,updated_at) VALUES ('locked','card','seller','key','wallet','T1','100','101','LOCKED',1,1)");
    old.exec("INSERT INTO quest_card_stake_intents (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,total_face_raw,status,created_at,updated_at,signing_prepared_at) VALUES ('review',1,'user','key','wallet','[]',1,'T1','100','REVIEW',1,1,1)");
    const prior = inspectSqliteMigrationState(old);
    assert.equal(prior.ok, false);
    assert.deepEqual(prior.missingRecords, pending);
  } finally { old.close(); }

  copyFileSync(source, restored);
  const db = new DatabaseSync(restored);
  try {
    applyMigrations(db, pending);
    const report = verifyDatabase(db, { exact:true });
    assert.ok(report.ok, JSON.stringify(report));
    // Existing orders must retain exact amounts. Missing historical snapshots
    // may not be inferred from current product or fee configuration.
    assert.deepEqual({...db.prepare("SELECT ton_nano,a9_amount_raw,checkout_quote_json FROM presale_orders WHERE order_id='old'").get()},
      {ton_nano:'100050000000',a9_amount_raw:'195000000000000',checkout_quote_json:null});
    assert.deepEqual({...db.prepare("SELECT status,ask_a9_raw,team_fee_wallet_address FROM quest_card_listings WHERE listing_id='locked'").get()},
      {status:'LOCKED',ask_a9_raw:'101',team_fee_wallet_address:null});
    assert.throws(() => db.exec("UPDATE presale_orders SET checkout_quote_json='{}' WHERE order_id='old'"), /PRESALE_CHECKOUT_QUOTE_IMMUTABLE/);
    assert.throws(() => db.exec("UPDATE quest_card_listings SET team_fee_wallet_address='changed' WHERE listing_id='locked'"), /MARKET_FEE_WALLET_SNAPSHOT_IMMUTABLE/);
    const review = db.prepare("SELECT intent_id FROM quest_card_stake_intents INDEXED BY idx_stake_queue_review WHERE status='REVIEW' AND signing_prepared_at IS NOT NULL ORDER BY updated_at,intent_id").all();
    assert.deepEqual(review.map(r => r.intent_id), ['review']);
    return { ...report, mode:'migration_parity_drill', migrationsCount:files.length,
      upgrade:{ from:files[42], applied:pending, historicalSnapshotsNull:true, immutableGuards:2, reviewRows:review.length } };
  } finally { db.close(); }
}

export function runBackupDrill({ dbPath = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'a9-d1-drill-'));
  try {
    if (dbPath === null) return rehearseUpgrade(dir);
    const absPath = resolve(dbPath);
    if (!dbPath || !existsSync(absPath)) throw new Error('Backup SQLite file not found');
    // A raw copy of a live WAL database can silently lose committed pages.
    if (existsSync(absPath + '-wal') || existsSync(absPath + '-journal')) {
      throw new Error('Expected a standalone SQLite backup without WAL or rollback journal');
    }
    const copyPath = join(dir, 'backup-copy.sqlite');
    copyFileSync(absPath, copyPath);
    const db = new DatabaseSync(copyPath, { readOnly:true });
    try {
      return { ...verifyDatabase(db), mode:'snapshot_verify', dbPath:absPath };
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive:true, force:true });
  }
}

/** Non-empty ledger -> backup -> mock chain pays -> restore old backup -> reconcile without sending again. */
export async function runPayoutRestoreDrill() {
  const dir = mkdtempSync(join(tmpdir(), 'a9-funded-restore-'));
  const livePath = join(dir, 'ledger.sqlite');
  const backupPath = join(dir, 'before-payment.sqlite');
  const restoredPath = join(dir, 'restored.sqlite');
  let db;
  try {
    db = createSqliteFileD1(livePath);
    db.exec(freshSchema());
    db.exec(readFileSync(join(WORKER_DIR, 'migrations/0050_v175_round_oracle.sql'), 'utf8'));
    db.exec(readFileSync(join(WORKER_DIR, 'migrations/0051_presale_box_vault.sql'), 'utf8'));
    db.exec(readFileSync(join(WORKER_DIR, 'migrations/0052_presale_box_reward_id.sql'), 'utf8'));
    const hotWalletAddress = '0:' + '11'.repeat(32);
    const buyer = '0:' + '22'.repeat(32);
    const now = 1700000000;
    const makeEngine = () => new D1PresaleStore({ db, hotWalletAddress, open: true });
    let engine = makeEngine();
    const order = await engine.createOrderIntent(buyer, null, now, { skuId: 'chest_bronze' });
    await engine.ingestInbound({ txHash: 'drill-inbound', from: buyer, to: hotWalletAddress,
      valueNano: order.payTonNano, memo: order.memo, finality: 'finalized', utime: now + 1 }, now + 1);
    await engine.queueConfirmedPayouts(now + 2);
    const before = await db.prepare('SELECT status FROM presale_payouts').first();
    assert.equal(before.status, 'PENDING');
    db.close(); db = null;
    copyFileSync(livePath, backupPath);

    const paidOnChain = new Map();
    let broadcasts = 0;
    // Synthetic receipts for this local-only drill; real evidence is verified separately by TonCenter.
    const verifier = async (p) => {
      const senderTxHash = paidOnChain.get(p.queryId);
      if (!senderTxHash) return { state: 'NOT_FOUND', scanComplete: true };
      const txHash = 'bb'.repeat(32);
      return { state: 'CONFIRMED', txHash, matchedQueryId: p.queryId, scanComplete: true,
        a9Receipt: { chainId: '-3', master: '0:' + '33'.repeat(32), senderOwner: hotWalletAddress,
          recipientOwner: buyer, senderWallet: '0:' + '44'.repeat(32), recipientWallet: '0:' + '55'.repeat(32),
          amountRaw: p.amount, queryId: p.queryId, messageHash: 'cc'.repeat(32), senderTxHash, recipientTxHash: txHash } };
    };
    const broadcaster = async (instruction) => {
      broadcasts += 1;
      const txHash = 'aa'.repeat(32);
      paidOnChain.set(instruction.queryId, txHash);
      return { txHash };
    };
    db = createSqliteFileD1(livePath); engine = makeEngine();
    await engine.processPayouts(now + 600, { a9Broadcaster: broadcaster, verifier });
    assert.equal((await engine.getOrder(order.orderId)).status, 'COMPLETED');
    db.close(); db = null;

    copyFileSync(backupPath, restoredPath);
    db = createSqliteFileD1(restoredPath); engine = makeEngine();
    const restoredCounts = {};
    for (const table of ['presale_orders', 'presale_payouts', 'presale_inbound_txs']) {
      restoredCounts[table] = Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n);
      assert.ok(restoredCounts[table] > 0);
    }
    const result = await engine.processPayouts(now + 1200, { a9Broadcaster: broadcaster, verifier });
    assert.equal(result.broadcast, 0);
    assert.equal(result.confirmed, 1);
    assert.equal(broadcasts, 1, 'restoring the old snapshot must not broadcast the already-paid payout');
    assert.equal((await engine.getOrder(order.orderId)).status, 'COMPLETED');
    assert.equal((await db.prepare('SELECT status FROM presale_payouts').first()).status, 'CONFIRMED');
    return { ok: true, mode: 'isolated_funded_restore', chainEvidence: 'local_mock_only', restoredCounts,
      originalBroadcasts: 1, broadcastsAfterRestore: result.broadcast, reconciled: result.confirmed };
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    let dbPath = null;
    if (args.length === 2 && args[0] === '--db') dbPath = args[1];
    else if (args.length === 1 && args[0].startsWith('--db=')) dbPath = args[0].slice(5);
    if (args.length && (!dbPath || dbPath.startsWith('--'))) throw new Error('Usage: d1-backup-drill.mjs [--db path]');
    const report = runBackupDrill({ dbPath });
    if (!dbPath) report.fundedRestore = await runPayoutRestoreDrill();
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({ ok:false, error:error.message }));
    process.exitCode = 1;
  }
}
