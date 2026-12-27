import { freshSchema } from '../../backend/db/build-fresh.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeCheckoutQuote } from '../../backend/src/presale-checkout-quote.mjs';
import { preflight } from '../preflight.mjs';
import { validateConfig } from '../lib/config.mjs';
import { verifyArtifacts } from '../lib/contracts.mjs';
import { backup, remoteBackupPlan } from '../backup.mjs';
import { restore } from '../restore.mjs';
import { reconcile } from '../reconcile.mjs';
import { evaluateMonitor, dedupeAlerts, runMonitor } from '../monitor.mjs';
import { scanForSecrets } from '../secret-scan.mjs';
import { getRunbook, listActions } from '../emergency.mjs';
import { computeBudget, LAUNCH_SEQUENCE } from '../launch-budget.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = join(REPO, 'operations/config/mainnet.example.json');

async function tempDir(prefix = 'a9-ops-') { return mkdtemp(join(tmpdir(), prefix)); }

async function openSchemaDb(path) {
  const db = new DatabaseSync(path);
  const sql = freshSchema();
  db.exec(sql);
  return db;
}

test('preflight passes on example config + pinned v17.5 artifacts', async () => {
  const report = await preflight({ configPath: EXAMPLE });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.manifest.contracts.RoundController.codeHash, '64DF8BD5D023739DB055679DF7FBD951D7D8C68FAA7C4D131DAAF0ABD24E129F');
  assert.equal(report.manifest.contracts.StakeTicket.version, '17.5.0');
  assert.ok(report.warnings.some(w => w.includes('example config')));
});

test('preflight --production rejects placeholder example config', async () => {
  const report = await preflight({ configPath: EXAMPLE, requireProduction: true });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some(e => e.includes('non-example') || e.includes('placeholder')));
});

test('config validation rejects opened gates, wrong multiplier and secret-like fields', async () => {
  const cfg = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  const openGate = structuredClone(cfg); openGate.gates.A9_PRESALE_OPEN = '1';
  assert.equal(validateConfig(openGate).ok, false);
  const badMult = structuredClone(cfg); badMult.economics.targetMultiplierBps = 13000;
  assert.equal(validateConfig(badMult).ok, false);
  const leak = structuredClone(cfg); leak.extra = { private_key: 'abc' };
  assert.equal(validateConfig(leak).ok, false);
  const dup = structuredClone(cfg); dup.roles.keeper.address = dup.roles.deployer.address;
  assert.ok(validateConfig(dup).errors.some(e => e.includes('duplicates')));
  const ok = structuredClone(cfg); ok.exampleOnly = false; ok.roles.multisig.placeholder = false;
  assert.equal(validateConfig(ok).ok, true, JSON.stringify(validateConfig(ok).errors));
});

test('artifact verification detects tampering and ignores swapped manifest', async () => {
  const ok = await verifyArtifacts(join(REPO, 'contracts/v17.5'));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const dir = await tempDir();
  const copy = join(dir, 'v17.5');
  await cp(join(REPO, 'contracts/v17.5'), copy, { recursive: true });
  const abiPath = join(copy, 'build/abi/StakeTicket.json');
  await writeFile(abiPath, (await readFile(abiPath, 'utf8')).replace('17.5.0', '17.5.9'));
  const tampered = await verifyArtifacts(copy);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.errors.some(e => e.includes('artifact hash mismatch')));
});

test('backup + restore roundtrip, tamper detection and no-overwrite', async () => {
  const dir = await tempDir();
  const dbPath = join(dir, 'src.sqlite');
  const db = await openSchemaDb(dbPath);
  db.exec("INSERT INTO runner_heartbeats (runner_id, role, network, last_seen_at) VALUES ('r1','payout','mainnet',1)");
  db.close();
  const backupDir = join(dir, 'backup-1');
  const meta = await backup({ dbPath, outDir: backupDir });
  assert.equal(meta.schema, 'a9-backup/1');
  assert.ok(meta.snapshotSha256.length === 64);
  assert.ok(Object.keys(meta.counts).includes('presale_orders'));
  const restored = await restore({ backupDir, toPath: join(dir, 'restored.sqlite') });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  await assert.rejects(() => restore({ backupDir, toPath: join(dir, 'restored.sqlite') }), /RESTORE_TARGET_EXISTS/);
  // Tamper snapshot -> sha mismatch
  await writeFile(join(backupDir, 'snapshot.sqlite'), 'corrupted');
  await assert.rejects(() => restore({ backupDir, toPath: join(dir, 'restored2.sqlite') }), /BACKUP_SHA256_MISMATCH/);
});

test('remote D1 backup plan stays outside the repository and keeps environment selection optional', () => {
  const defaultPlan = remoteBackupPlan({ database: 'a9-old' });
  const defaultText = defaultPlan.steps.join('\n');
  assert.equal(defaultPlan.authorized, false);
  assert.match(defaultText, /~\/A9-release-evidence\/d1-backups\/<timestamp>/);
  assert.doesNotMatch(defaultText, /--env/);
  assert.equal(defaultPlan.steps.some(s => s.startsWith('mkdir -p backups/')), false);

  const custom = remoteBackupPlan({
    database: 'a9-old', env: 'staging', outDir: '/tmp/a9-release-evidence/run-1',
  });
  const customText = custom.steps.join('\n');
  assert.match(customText, /--env staging --remote/);
  assert.match(customText, /\/tmp\/a9-release-evidence\/run-1\/d1\.sql/);
  assert.throws(() => remoteBackupPlan({
    database: 'a9-old', outDir: join(REPO, 'backups', 'run-1'),
  }), /REMOTE_BACKUP_OUT_INSIDE_REPOSITORY/);

  const cli = spawnSync(process.execPath, [
    'operations/backup.mjs', '--remote-plan', '--database', 'a9-old', '--env', 'staging',
  ], { cwd: REPO, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /--env staging --remote/);
  assert.doesNotMatch(cli.stdout, /--env production/);
});

function minimalDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE presale_inbound_txs (tx_hash TEXT PRIMARY KEY, order_id TEXT, sender TEXT, value_nano TEXT, decision TEXT, anomaly_status TEXT, fee_nano TEXT);
    CREATE TABLE presale_orders (order_id TEXT PRIMARY KEY, wallet_address TEXT, ton_nano TEXT, a9_amount_raw TEXT, status TEXT, inbound_tx_hash TEXT, payout_tx_hash TEXT, refund_ton_nano TEXT DEFAULT '0', created_at INTEGER, updated_at INTEGER);
    CREATE TABLE presale_payouts (payout_id TEXT PRIMARY KEY, order_id TEXT, inbound_tx_hash TEXT, kind TEXT, recipient TEXT, amount TEXT, query_id TEXT, status TEXT, attempts INTEGER DEFAULT 0, ambiguous INTEGER DEFAULT 0, tx_hash TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE hot_wallet_payout_debits (network TEXT, jetton_master TEXT, jetton_wallet TEXT, tx_hash TEXT, debit_lt TEXT);
    CREATE TABLE presale_order_reservations (order_id TEXT PRIMARY KEY);
    CREATE TABLE quest_card_chest_jobs (order_id TEXT, status TEXT, last_error TEXT);
    CREATE TABLE runner_heartbeats (runner_id TEXT PRIMARY KEY, role TEXT, network TEXT, last_seen_at INTEGER, meta_json TEXT);
  `);
  return db;
}

test('reconcile clean vs anomalies', () => {
  const db = minimalDb();
  const now = 1_800_000_000_000;
  db.exec(`INSERT INTO presale_orders VALUES ('o1','w','1000000000','100000000000','COMPLETED','in1','tx1','0',1,1);
            INSERT INTO presale_payouts VALUES ('a9:o1','o1','in1','A9','w','100000000000','q1','CONFIRMED',1,0,'tx1',1,1);
            INSERT INTO hot_wallet_payout_debits VALUES ('mainnet','m','w','tx1','1');
            INSERT INTO quest_card_chest_jobs VALUES ('o1','DONE',NULL);`);
  db.exec(`INSERT INTO presale_inbound_txs VALUES ('in1','o1','w','1000000009','CONFIRM',NULL,NULL);
    ALTER TABLE presale_orders ADD COLUMN checkout_quote_json TEXT;
    ALTER TABLE presale_orders ADD COLUMN wallet_key TEXT DEFAULT 'w';
    ALTER TABLE presale_orders ADD COLUMN expires_at INTEGER DEFAULT 100;`);
  const quote = makeCheckoutQuote({orderId:'o1',walletKey:'w',tonNano:'1000000000',a9AmountRaw:'100000000000',createdAt:1,expiresAt:100},
    {network:'mainnet',jettonMasterAddress:'m',hotWalletAddress:'h',deliveryFeeNano:9n,refundFeeNano:1n,userFaultFeeNano:null});
  db.prepare('UPDATE presale_orders SET checkout_quote_json=?').run(quote);
  const clean = reconcile(db, { nowMs: now, stuckSec: 900 });
  assert.equal(clean.ok, true, JSON.stringify(clean.anomalies));
  // missing debit -> anomaly
  db.exec("DELETE FROM hot_wallet_payout_debits");
  const bad = reconcile(db, { nowMs: now });
  assert.ok(bad.anomalies.some(a => a.code === 'PAYOUT_DEBIT_MISSING'));
  // stuck pending payout + refund without record + completed without chest job
  db.exec(`INSERT INTO presale_orders VALUES ('o2','w','1000000000','100000000000','PAYMENT_CONFIRMED','in2',NULL,'0',1,1,NULL,'w',100);
            INSERT INTO presale_payouts VALUES ('a9:o2','o2','in2','A9','w','100000000000','q2','BROADCASTING',1,1,NULL,1,1);
            INSERT INTO presale_orders VALUES ('o3','w','1000000000','100000000000','REFUND_PENDING','in3',NULL,'30000000',1,1,NULL,'w',100);`);
  const report = reconcile(db, { nowMs: now, stuckSec: 900 });
  const codes = new Set(report.anomalies.map(a => a.code));
  assert.ok(codes.has('ORDER_STUCK_PENDING_PAYOUT'));
  assert.ok(codes.has('PAYOUT_STUCK_BROADCASTING'));
  assert.ok(codes.has('PAYOUT_AMBIGUOUS_BROADCAST'));
  assert.ok(codes.has('REFUND_RECORD_MISSING'));
  assert.equal(report.summary.obligations.pendingRefundNano, '30000000');
  // schema incomplete
  const empty = new DatabaseSync(':memory:');
  const inc = reconcile(empty, { nowMs: now });
  assert.equal(inc.ok, false);
  assert.ok(inc.schemaIncomplete.includes('presale_orders'));
});

test('monitor: heartbeat, inventory, ton balances, deposit pending and dedupe/resolved', async () => {
  const cfg = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  const now = 1_800_000_000_000;
  const db = minimalDb();
  db.exec("INSERT INTO runner_heartbeats VALUES ('r1','payout_daemon','mainnet',1799999900,'{\"executeLive\":true,\"status\":\"ok\"}')"); // 100s ago (<120 ok)
  const okAlerts = evaluateMonitor({ cfg, db, chainState: null, lastBackupAtMs: now - 3600_000, nowMs: now });
  assert.equal(okAlerts.length, 0, JSON.stringify(okAlerts));
  db.exec("UPDATE runner_heartbeats SET last_seen_at = 1799998000"); // 200s ago > 120
  const chainState = {
    network: 'mainnet', generatedAt: new Date(now - 10_000).toISOString(),
    hotWalletA9Raw: '900000000000000', // < hardStop 1e15
    roleBalancesGram: { presaleHotWallet: 0.05, multisig: 0.1 },
    pendingDeposits: 1, pendingDepositsOldestAgeSec: 60,
    pendingTicketConfirms: 0, failedPayouts: 0,
  };
  const alerts = evaluateMonitor({ cfg, db, chainState, lastBackupAtMs: now - 48 * 3600_000, nowMs: now });
  const keys = alerts.map(a => a.key);
  for (const k of ['runner:heartbeat', 'inventory:hardstop', 'ton:presaleHotWallet', 'ton:multisig', 'chain:depositPending', 'backup:stale']) {
    assert.ok(keys.includes(k), `missing ${k} in ${keys}`);
  }
  // dedupe: same alerts inside cooldown suppressed
  const first = dedupeAlerts({ alerts, state: {}, nowMs: now, cooldownSec: 3600 });
  assert.equal(first.toSend.length, alerts.length);
  const second = dedupeAlerts({ alerts, state: first.state, nowMs: now + 60_000, cooldownSec: 3600 });
  assert.equal(second.toSend.length, 0);
  assert.equal(second.suppressed.length, alerts.length);
  const third = dedupeAlerts({ alerts, state: first.state, nowMs: now + 7200_000, cooldownSec: 3600 });
  assert.equal(third.toSend.length, alerts.length);
  // resolved alerts reported once
  const cleared = dedupeAlerts({ alerts: [], state: first.state, nowMs: now + 60_000, cooldownSec: 3600 });
  assert.equal(cleared.resolved.length, alerts.length);
});

test('monitor webhook sends once, and failed webhook is retried next tick', async () => {
  const dir = await tempDir();
  const received = [];
  let failNext = true;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (failNext) { failNext = false; res.writeHead(500); res.end('err'); return; }
      received.push(JSON.parse(body)); res.writeHead(200); res.end('ok');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const statePath = join(dir, 'state.json');
  const chainStatePath = join(dir, 'chain.json');
  await writeFile(chainStatePath, JSON.stringify({ network: 'mainnet', generatedAt: new Date().toISOString(), hotWalletA9Raw: '0' }));
  const base = { configPath: EXAMPLE, dbPath: null, chainStatePath, backupPath: null, statePath, webhookUrl: `http://127.0.0.1:${port}/hook`, send: true, cooldownSec: 3600 };
  const r1 = await runMonitor({ ...base, nowMs: Date.now() });
  assert.equal(r1.delivery.sent, false); // 500 → not consumed
  const r2 = await runMonitor({ ...base, nowMs: Date.now() + 1000 });
  assert.equal(r2.delivery.sent, true);
  assert.ok(received.length === 1);
  assert.ok(received[0].alerts.some(a => a.key === 'inventory:hardstop'));
  const r3 = await runMonitor({ ...base, nowMs: Date.now() + 2000 });
  assert.equal(r3.toSend.length, 0);
  assert.equal(received.length, 1);
  await new Promise(r => server.close(r));
});

test('secret scan flags fake tokens and passes clean tree', async () => {
  const clean = await scanForSecrets(join(REPO, 'operations'), { useGit: false });
  assert.equal(clean.ok, true, JSON.stringify(clean.findings));
  const dir = await tempDir();
  await writeFile(join(dir, 'leak.env'), 'A9_BOT_TOKEN="123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi"\n');
  const dirty = await scanForSecrets(dir, { useGit: false });
  assert.equal(dirty.ok, false);
  assert.ok(dirty.findings.some(f => f.rule === 'telegram-bot-token'));
  await writeFile(join(dir, 'leak.env'), 'note: okay\n');
  const cleared = await scanForSecrets(dir, { useGit: false });
  assert.equal(cleared.ok, true);
});

test('emergency runbooks are plans only and cover key incidents', () => {
  const actions = listActions();
  for (const a of ['pause-new-orders', 'pause-all', 'resume', 'runner-restart', 'deposit-stuck', 'ticket-confirm-stuck', 'payout-stuck', 'inventory-refill']) {
    assert.ok(actions.includes(a), `missing action ${a}`);
    const book = getRunbook(a);
    assert.equal(book.executed, false);
    assert.ok(book.steps.length >= 3);
  }
  assert.equal(getRunbook('unknown'), null);
  const deposit = getRunbook('deposit-stuck');
  assert.ok(deposit.steps.join(' ').includes('RetryDepositAck') && deposit.steps.join(' ').includes('0.05'));
  const pauseNew = getRunbook('pause-new-orders');
  const pauseNewText = [...pauseNew.steps, ...pauseNew.commands].join('\n');
  for (const key of ['A9_WEB_CHECKOUT_APPROVED', 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED']) {
    assert.ok(pauseNewText.includes(key), `pause-new-orders missing ${key}`);
  }
  assert.match(pauseNewText, /POST \/api\/presale\/intent/);
  assert.ok(pauseNewText.includes('POST /api/presale/direct-intent'));
  assert.match(pauseNewText, /已鉴权.*原幂等键.*recoverOnly === true.*不得转为新单/);
  assert.match(pauseNewText, /LAUNCH_STAGE_GATES_INCOMPLETE/);
  assert.match(pauseNewText, /保留生产 Container Runner/);

  const pauseAll = getRunbook('pause-all');
  const pauseAllText = [...pauseAll.steps, ...pauseAll.commands].join('\n');
  for (const key of [
    'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED',
    'A9_CARD_MARKET_ENABLED', 'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED',
    'A9_CARD_STAKE_ENABLED', 'A9_WEB_CHECKOUT_APPROVED', 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED',
  ]) {
    assert.ok(pauseAllText.includes(key), `pause-all missing ${key}`);
  }
  assert.match(pauseAll.steps[1], /7 个业务开关.*全部置 "0".*A9_WEB_CHECKOUT_APPROVED 与 A9_TELEGRAM_GRAM_CHECKOUT_APPROVED 置 "0"/);
  assert.match(pauseAllText, /a9-v175-prod-runner.*RUNNER_MODE=off/);
  assert.doesNotMatch(pauseAllText, /a9-runner\.mjs stop/);
  assert.ok(pauseAllText.indexOf('验证 API 已只读') >= 0
    && pauseAllText.indexOf('验证 API 已只读') < pauseAllText.indexOf('RUNNER_MODE=off'));
  for (const text of [pauseNewText, pauseAllText]) {
    for (const expected of ['A9_LAUNCH_STAGE=closed', 'A9_LIVE_FUNDS_ENABLED=0', 'A9_PUBLIC_READ_ONLY=1',
      'A9_PILOT_MODE=allowlist', 'A9_REQUIRE_RUNNER_HEARTBEAT=1']) assert.ok(text.includes(expected));
  }
});

test('GRAM shortfall guidance restricts P0-1 to the sale wallet and keeps refunds pending', () => {
  const book = getRunbook('refund-reserve-shortfall');
  const text = book.steps.join('\n');
  assert.equal(book.executed, false);
  assert.match(text, /唯一授权补款源为 teamWallet/);
  assert.match(text, /presaleHotWallet.*A9:TOPUP:YYYYMMDD:NNN/);
  assert.match(text, /OTHER_FLOW.*authorized_internal_topup/);
  assert.match(text, /暂停新单.*A9 发货.*保留待处理退款/);
  assert.doesNotMatch(text, /treasury|多签/);
});

test('launch budget computes minimum GRAM and full launch sequence', async () => {
  const cfg = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  const budget = computeBudget(cfg);
  assert.equal(budget.planRequirement.totalRecommendedGram, '4.5');
  const hot = budget.addressPlan.find(a => a.roles.includes('presaleHotWallet'));
  assert.equal(hot.requiredStartGram, '0.2');
  const note = '旧最低底线 0.2 GRAM，主网实际启动计划 1 GRAM';
  assert.ok(hot.reasons.some(reason => reason.includes(note)));
  assert.ok(budget.rows.find(row => row.role === 'presaleHotWallet').note.includes(note));
  const cli = spawnSync(process.execPath, ['operations/launch-budget.mjs'], {cwd: REPO, encoding: 'utf8'});
  assert.equal(cli.status, 0);
  assert.ok(cli.stdout.includes(note));
  assert.match(cli.stdout, /旧底线合计 4\.5 GRAM/);
  assert.doesNotMatch(cli.stdout, /wrangler\.production\.toml/);
  assert.equal(budget.execution.senders.deployer.minimumStartNano, '2121579413');
  assert.equal(budget.execution.senders.deployer.recommendedStartNano, '2200000000');
  assert.equal(budget.execution.senders.treasury.minimumStartNano, '1050979810');
  assert.equal(budget.execution.senders.treasury.recommendedStartNano, '1100000000');
  assert.equal(budget.execution.deployment.netCostNano, '2577433336');
  assert.equal(budget.execution.deployment.feesBurnedNano, '28264052');
  assert.equal(budget.execution.deployment.retainedInNewAccountsNano, '2549169284');
  // 多签/keeper/roundOpener 同址只计一次
  const shared = budget.addressPlan.find((a) => a.roles.includes('multisig'));
  assert.deepEqual(shared.roles.sort(), ['keeper', 'multisig', 'roundOpener']);
  assert.equal(shared.requiredStartNano, '1000000000');
  assert.equal(budget.addressPlan.filter((a) => a.roles.includes('keeper')).length, 1);
  assert.equal(budget.addressPlan.every((a) => a.configMatchesBudget), true);
  assert.equal(LAUNCH_SEQUENCE.length, 11);
  assert.ok(LAUNCH_SEQUENCE[0][0].includes('本地候选'));
});

test('refund must return to the actual sender even without an order', () => {
  const db = minimalDb();
  db.exec("INSERT INTO presale_payouts VALUES ('r',NULL,'in','REFUND','w','90','q','CONFIRMED',1,0,'tx',1,1)");
  assert.equal(reconcile(db).ok,false);
  db.exec("INSERT INTO presale_inbound_txs VALUES ('in',NULL,'w','100','ANOMALY','REFUND_QUEUED','10')");
  assert.equal(reconcile(db).ok,true);
  db.exec("UPDATE presale_payouts SET recipient='other'");
  assert.equal(reconcile(db).ok,false);
  db.close();
});

test('production rejects stripped example and unconfigured Worker', async () => {
  const cfg = JSON.parse(await readFile(EXAMPLE,'utf8'));
  delete cfg.exampleOnly;
  for (const role of Object.values(cfg.roles)) delete role.placeholder;
  const configPath = join(await tempDir(),'cfg.json');
  await writeFile(configPath,JSON.stringify(cfg));
  const result = await preflight({configPath,requireProduction:true,wranglerPath:join(REPO,'backend/wrangler.toml')});
  assert.ok(result.errors.some(e=>e.includes('placeholder')));
  assert.ok(result.errors.some(e=>e.includes('--wrangler')));
});
