import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeCheckoutQuote } from '../../backend/src/presale-checkout-quote.mjs';
import { formatTonAddress } from '../../backend/src/ton-address.mjs';
import { BASELINE_MIGRATION } from '../../backend/src/v175/database.mjs';
import { preflight } from '../preflight.mjs';
import { reconcile } from '../reconcile.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = join(REPO, 'operations/config/mainnet.example.json');
const SCHEMA = join(REPO, 'backend/schema.sql');
const TEMPLATE_WRANGLER = join(REPO, 'backend/wrangler.toml');

const tempDir = (prefix = 'a9-review-') => mkdtemp(join(tmpdir(), prefix));
const synth = tag => '0:' + createHash('sha256').update(String(tag)).digest('hex');

async function productionFixture() {
  const dir = await tempDir();
  const cfg = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  delete cfg.exampleOnly;
  delete cfg._note;
  const roleTags = ['deployer', 'treasury', 'multisig', 'presaleHotWallet', 'teamWallet', 'keeper', 'roundOpener'];
  for (const role of roleTags) {
    cfg.roles[role].address = synth('role:' + role);
    delete cfg.roles[role].placeholder;
  }
  const master = synth('contract:master');
  const controller = synth('contract:controller');
  const configPath = join(dir, 'mainnet.json');
  await writeFile(configPath, JSON.stringify(cfg, null, 2));

  const replacements = new Map([
    ['name = "a9-unconfigured"', 'name = "a9-prod-synth"'],
    ['database_name = "REPLACE_NEW_A9_D1"', 'database_name = "a9-prod-synth"'],
    ['database_id = "REPLACE_NEW_A9_D1_ID"', 'database_id = "12345678-1234-1234-1234-123456789abc"'],
    ['A9_JETTON_MASTER_ADDRESS = ""', `A9_JETTON_MASTER_ADDRESS = "${master}"`],
    ['A9_ROUND_CONTROLLER_ADDRESS = ""', `A9_ROUND_CONTROLLER_ADDRESS = "${controller}"`],
    ['A9_PRESALE_HOT_WALLET_ADDRESS = ""', `A9_PRESALE_HOT_WALLET_ADDRESS = "${cfg.roles.presaleHotWallet.address}"`],
    ['A9_TEAM_WALLET_ADDRESS = ""', `A9_TEAM_WALLET_ADDRESS = "${cfg.roles.teamWallet.address}"`],
  ]);
  const templateLines = (await readFile(TEMPLATE_WRANGLER, 'utf8')).split('\n');
  const used = new Set();
  const lines = templateLines.map(line => {
    if (!replacements.has(line) || used.has(line)) return line;
    used.add(line);
    return replacements.get(line);
  });
  assert.equal(used.size, replacements.size, 'all template placeholders replaced');
  const wranglerText = lines.join('\n');
  const wranglerPath = join(dir, 'wrangler.production.toml');
  await writeFile(wranglerPath, wranglerText);
  return { dir, cfg, master, controller, configPath, wranglerPath, wranglerText, templateLines };
}

test('production preflight accepts a private Wrangler + config built from synthetic addresses', async () => {
  const f = await productionFixture();
  const report = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.manifest.network, 'mainnet');
  assert.equal(report.manifest.protocolVersion, 'v17.5');
  assert.equal(report.manifest.contracts.RoundController.codeHash, '64DF8BD5D023739DB055679DF7FBD951D7D8C68FAA7C4D131DAAF0ABD24E129F');
});

test('production preflight rejects missing config, missing --wrangler, placeholders and template edits', async () => {
  const f = await productionFixture();
  // Missing real config file fails.
  const missing = await preflight({ configPath: join(f.dir, 'missing.json'), requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some(e => /cannot load config|missing configuration/.test(e)));
  // Missing --wrangler argument fails.
  const noWrangler = await preflight({ configPath: f.configPath, requireProduction: true });
  assert.equal(noWrangler.ok, false);
  assert.ok(noWrangler.errors.some(e => e.includes('--wrangler')));
  // Missing wrangler file fails.
  const noFile = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: join(f.dir, 'nope.toml') });
  assert.equal(noFile.ok, false);
  // Example config still fails even with a valid private Wrangler.
  const example = await preflight({ configPath: EXAMPLE, requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(example.ok, false);
  assert.ok(example.errors.some(e => /non-example|placeholder/.test(e)));

  const mutate = async (name, fn) => {
    const text = fn(f.wranglerText);
    const path = join(f.dir, name + '.toml');
    await writeFile(path, text);
    return preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: path });
  };
  const cases = [
    ['opened-gate', t => t.replace(/(\[env\.production\.vars\][\s\S]*?)A9_CARD_STAKE_ENABLED = "0"/, '$1A9_CARD_STAKE_ENABLED = "1"')],
    ['extra-line', t => t.replace('[env.production.vars]', '[env.production.vars]\nA9_EXTRA_FLAG = "1"')],
    ['worker-name', t => t.replace('name = "a9-prod-synth"', 'name = "a9-unconfigured"')],
    ['bad-uuid', t => t.replace('12345678-1234-1234-1234-123456789abc', '00000000-0000-0000-0000-000000000000')],
    ['placeholder-address', t => t.replace(f.master, '0:' + 'a'.repeat(64))],
    ['duplicate-contract', t => t.replace(f.controller, f.master)],
    ['role-mismatch', t => t.replace(f.cfg.roles.presaleHotWallet.address, synth('wrong-hot'))],
    ['testnet-friendly', t => t.replace(f.master, formatTonAddress(0, Buffer.from(f.master.slice(2), 'hex'), { testOnly: true }))],
  ];
  for (const [name, fn] of cases) {
    const report = await mutate(name, fn);
    assert.equal(report.ok, false, `expected rejection for ${name}`);
  }
  // Config-level negatives: opened gate and public pilot mode in production.
  const opened = structuredClone(f.cfg);
  opened.gates.A9_CARD_MARKET_ENABLED = '1';
  const openedPath = join(f.dir, 'opened.json');
  await writeFile(openedPath, JSON.stringify(opened));
  assert.equal((await preflight({ configPath: openedPath, requireProduction: true, wranglerPath: f.wranglerPath })).ok, false);
  const publicMode = structuredClone(f.cfg);
  publicMode.gates.A9_PILOT_MODE = 'public';
  const publicPath = join(f.dir, 'public.json');
  await writeFile(publicPath, JSON.stringify(publicMode));
  const publicReport = await preflight({ configPath: publicPath, requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(publicReport.ok, false);
  assert.ok(publicReport.errors.some(e => e.includes('allowlist')));
});

test('preflight CLI fails closed when the real private config and Wrangler are absent', async () => {
  const dir = await tempDir();
  const result = spawnSync(process.execPath, [
    'operations/preflight.mjs', '--production',
    '--config', join(dir, 'mainnet.json'),
    '--wrangler', join(dir, 'wrangler.production.toml'),
  ], { cwd: REPO, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /预检失败|error:/);
});

test('init-local creates a new SQLite baseline once and --prepare only writes the first migration', async () => {
  const dir = await tempDir();
  const file = join(dir, 'new.sqlite');
  const run = (args, cwd = REPO) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
  const first = run(['backend/db/init-local.mjs', '--out', file]);
  assert.equal(first.status, 0, first.stderr);
  const before = createHash('sha256').update(await readFile(file)).digest('hex');
  const db = new DatabaseSync(file, { readOnly: true });
  const migrations = db.prepare('SELECT name FROM d1_migrations').all();
  assert.deepEqual(migrations.map(r => r.name), [BASELINE_MIGRATION]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM promo_budget_ledger').get().n, 6);
  db.close();
  const second = run(['backend/db/init-local.mjs', '--out', file]);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /EEXIST/);
  assert.equal(createHash('sha256').update(await readFile(file)).digest('hex'), before);

  // Isolated copy so --prepare cannot touch the repository. Resolve macOS /var -> /private/var
  // so the script's realpath-based main-module check behaves as it does in the repository.
  const copyRoot = join(await realpath(dir), 'repo');
  await mkdir(join(copyRoot, 'backend/db'), { recursive: true });
  await mkdir(join(copyRoot, 'backend/src/v175'), { recursive: true });
  for (const name of ['init-local.mjs', 'baseline.sql', 'seed.sql']) {
    await cp(join(REPO, 'backend/db', name), join(copyRoot, 'backend/db', name));
  }
  await cp(join(REPO, 'backend/src/v175/database.mjs'), join(copyRoot, 'backend/src/v175/database.mjs'));
  const prepared = run([join(copyRoot, 'backend/db/init-local.mjs'), '--prepare']);
  assert.equal(prepared.status, 0, prepared.stderr);
  const releaseFile = join(copyRoot, 'backend/db/release', BASELINE_MIGRATION);
  assert.ok(existsSync(releaseFile));
  assert.equal(await readFile(releaseFile, 'utf8'),
    (await readFile(join(REPO, 'backend/db/baseline.sql'), 'utf8')) + '\n'
      + (await readFile(join(REPO, 'backend/db/seed.sql'), 'utf8')));
  assert.deepEqual(await readdir(join(copyRoot, 'backend/db/release')), [BASELINE_MIGRATION]);
  // No wrangler/local config/remote release artifacts are created by --prepare.
  const backendEntries = await readdir(join(copyRoot, 'backend'));
  assert.deepEqual(backendEntries.sort(), ['db', 'src']);
  assert.deepEqual((await readdir(join(copyRoot, 'backend/db'))).sort(), ['baseline.sql', 'init-local.mjs', 'release', 'seed.sql']);
  // Idempotent when the generated content matches; refuses a modified generated file.
  assert.equal(run([join(copyRoot, 'backend/db/init-local.mjs'), '--prepare']).status, 0);
  await writeFile(releaseFile, 'tampered');
  assert.notEqual(run([join(copyRoot, 'backend/db/init-local.mjs'), '--prepare']).status, 0);
});

async function openSchemaDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(await readFile(SCHEMA, 'utf8'));
  return db;
}

function addOrder(db, o) {
  const cols = ['order_id', 'wallet_address', 'wallet_key', 'tg_user_id', 'sku_id', 'open_mode', 'ton_nano',
    'a9_amount_raw', 'memo', 'status', 'inbound_tx_hash', 'payout_tx_hash', 'refund_ton_nano', 'refund_reason',
    'last_error', 'expires_at', 'created_at', 'updated_at', 'bonus_a9_raw', 'bonus_rolled', 'checkout_quote_json'];
  const row = {
    order_id: o.orderId,
    wallet_address: o.walletKey, wallet_key: o.walletKey, tg_user_id: null, sku_id: null, open_mode: 'INSTANT',
    ton_nano: '1000000000', a9_amount_raw: '100000000000', memo: `buy:${o.orderId}`, status: 'COMPLETED',
    inbound_tx_hash: `in:${o.orderId}`, payout_tx_hash: null, refund_ton_nano: '0', refund_reason: null,
    last_error: null, expires_at: 100, created_at: 1, updated_at: 1, bonus_a9_raw: '0', bonus_rolled: 0,
    checkout_quote_json: null, ...o,
  };
  db.prepare(`INSERT INTO presale_orders (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(...cols.map(c => row[c]));
}

function addInbound(db, row) {
  db.prepare(`INSERT INTO presale_inbound_txs
    (tx_hash, order_id, sender, value_nano, memo, decision, reason, created_at, anomaly_status, refund_to, fee_nano)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(row.txHash, row.orderId ?? null, row.sender, row.valueNano, row.memo ?? null, row.decision,
      row.reason ?? null, row.createdAt ?? 1, row.anomalyStatus ?? null, row.refundTo ?? null, row.feeNano ?? null);
}

function addPayout(db, p) {
  db.prepare(`INSERT INTO presale_payouts
    (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(p.payoutId, p.orderId ?? null, p.inboundTxHash ?? null, p.kind, p.recipient, p.amount,
      p.queryId ?? 'q', p.status, p.attempts ?? 0, p.ambiguous ?? 0, p.txHash ?? null, 1, p.updatedAt ?? 1);
}

function addDebit(db, network, txHash) {
  db.prepare('INSERT INTO hot_wallet_payout_debits VALUES (?,?,?,?,?)').run(network, '0:' + 'm'.repeat(64), '0:' + 'w'.repeat(64), txHash, '1');
}

const USER = synth('ops:user');
const HOT = synth('ops:hot');
const MASTER = synth('ops:master');
const quoteFor = (order, { network = 'mainnet', deliveryFeeNano = 50_000_000n, refundFeeNano = 30_000_000n, userFaultFeeNano = null } = {}) =>
  makeCheckoutQuote(order, { network, jettonMasterAddress: MASTER, hotWalletAddress: HOT, deliveryFeeNano, refundFeeNano, userFaultFeeNano });

test('reconcile verifies checkout snapshot, wrong network, refund fee and anomaly refunds', async () => {
  const nowMs = 1_800_000_000_000;
  const base = { orderId: 'o1', walletKey: USER, skuId: null, openMode: 'INSTANT', a9AmountRaw: '100000000000',
    memo: 'buy:o1', createdAt: 1, expiresAt: 100, tonNano: '1000000000' };

  // 1) Clean completed order with immutable quote snapshot and matching debit.
  {
    const db = await openSchemaDb();
    const quote = quoteFor(base);
    addOrder(db, { orderId: 'o1', walletKey: USER, status: 'COMPLETED', payout_tx_hash: 'out1', checkout_quote_json: quote });
    addInbound(db, { txHash: 'in:o1', orderId: 'o1', sender: USER, valueNano: String(1_050_000_000), decision: 'CONFIRM' });
    addPayout(db, { payoutId: 'a9:o1', orderId: 'o1', inboundTxHash: 'in:o1', kind: 'A9', recipient: USER,
      amount: '100000000000', status: 'CONFIRMED', txHash: 'out1' });
    addDebit(db, 'mainnet', 'out1');
    db.prepare("INSERT INTO quest_card_chest_jobs(order_id, completed_at, next_attempt_at, status) VALUES ('o1',1,1,'DONE')").run();
    const clean = reconcile(db, { nowMs });
    assert.equal(clean.ok, true, JSON.stringify(clean.anomalies));
    db.exec("DELETE FROM hot_wallet_payout_debits");
    assert.ok(reconcile(db, { nowMs }).anomalies.some(a => a.code === 'PAYOUT_DEBIT_MISSING'));
    // Debit on the wrong network must not satisfy the mainnet check.
    addDebit(db, 'testnet', 'out1');
    assert.ok(reconcile(db, { nowMs, network: 'mainnet' }).anomalies.some(a => a.code === 'PAYOUT_DEBIT_MISSING'));
    db.close();
  }

  // 2) Wrong network quote and tampered payment amount are rejected.
  {
    const db = await openSchemaDb();
    const wrongNetQuote = quoteFor(base, { network: 'testnet' });
    addOrder(db, { orderId: 'o1', walletKey: USER, status: 'COMPLETED', payout_tx_hash: 'out1', checkout_quote_json: wrongNetQuote });
    addInbound(db, { txHash: 'in:o1', orderId: 'o1', sender: USER, valueNano: String(1_050_000_000), decision: 'CONFIRM' });
    addPayout(db, { payoutId: 'a9:o1', orderId: 'o1', inboundTxHash: 'in:o1', kind: 'A9', recipient: USER,
      amount: '100000000000', status: 'CONFIRMED', txHash: 'out1' });
    addDebit(db, 'mainnet', 'out1');
    db.prepare("INSERT INTO quest_card_chest_jobs(order_id, completed_at, next_attempt_at, status) VALUES ('o1',1,1,'DONE')").run();
    assert.ok(reconcile(db, { nowMs }).anomalies.some(a => a.code === 'INBOUND_QUOTE_MISMATCH'));
    // The same database passes only under the matching testnet network.
    const onNet = reconcile(db, { nowMs, network: 'testnet' });
    assert.equal(onNet.anomalies.some(a => a.code === 'INBOUND_QUOTE_MISMATCH'), false);
    db.exec("UPDATE presale_inbound_txs SET value_nano='1050000001' WHERE tx_hash='in:o1'");
    assert.ok(reconcile(db, { nowMs, network: 'testnet' }).anomalies.some(a => a.code === 'INBOUND_QUOTE_MISMATCH'));
    db.close();
  }

  // 3) Refund fee: refund + quoted fee must equal the paid snapshot.
  {
    const db = await openSchemaDb();
    const quote = quoteFor(base);
    const pay = 1_050_000_000n;
    const fee = 30_000_000n;
    addOrder(db, { orderId: 'o1', walletKey: USER, status: 'REFUNDED_MINUS_FEE', refund_ton_nano: String(pay - fee),
      payout_tx_hash: 'refundtx', checkout_quote_json: quote });
    addInbound(db, { txHash: 'in:o1', orderId: 'o1', sender: USER, valueNano: String(pay), decision: 'REFUND' });
    addPayout(db, { payoutId: 'refund:in:o1', orderId: 'o1', inboundTxHash: 'in:o1', kind: 'REFUND', recipient: USER,
      amount: String(pay - fee), status: 'CONFIRMED', txHash: 'refundtx' });
    db.prepare("INSERT INTO quest_card_chest_jobs(order_id, completed_at, next_attempt_at, status) VALUES ('o1',1,1,'DONE')").run();
    const ok = reconcile(db, { nowMs });
    assert.equal(ok.ok, true, JSON.stringify(ok.anomalies));
    db.exec("UPDATE presale_orders SET refund_ton_nano='1050000001' WHERE order_id='o1'");
    const bad = reconcile(db, { nowMs });
    assert.ok(bad.anomalies.some(a => a.code === 'INBOUND_QUOTE_MISMATCH'));
    assert.ok(bad.anomalies.some(a => a.code === 'ORDER_PAYOUT_AMOUNT_MISMATCH'));
    db.close();
  }

  // 4) Anomaly refund keeps the recorded on-chain fee consistent with amount received.
  {
    const db = await openSchemaDb();
    addInbound(db, { txHash: 'anom1', orderId: null, sender: USER, valueNano: '1000', decision: 'ANOMALY',
      anomalyStatus: 'REFUND_QUEUED', feeNano: '30' });
    addPayout(db, { payoutId: 'refund:anom1', orderId: null, inboundTxHash: 'anom1', kind: 'REFUND', recipient: USER,
      amount: '970', status: 'CONFIRMED', txHash: 'rtx' });
    assert.equal(reconcile(db, { nowMs }).ok, true);
    db.exec("UPDATE presale_inbound_txs SET fee_nano='29' WHERE tx_hash='anom1'");
    assert.ok(reconcile(db, { nowMs }).anomalies.some(a => a.code === 'REFUND_INBOUND_MISMATCH'));
    db.close();
  }
});

test('reconcile reports chest card dead letters and counts each obligation exactly once', async () => {
  const nowMs = 1_800_000_000_000;
  const base = { orderId: 'o1', walletKey: USER, skuId: null, openMode: 'INSTANT', a9AmountRaw: '100000000000',
    memo: 'buy:o1', createdAt: 1, expiresAt: 100, tonNano: '1000000000' };
  {
    const db = await openSchemaDb();
    addOrder(db, { orderId: 'o1', walletKey: USER, status: 'COMPLETED', payout_tx_hash: 'out1', checkout_quote_json: quoteFor(base) });
    addInbound(db, { txHash: 'in:o1', orderId: 'o1', sender: USER, valueNano: '1050000000', decision: 'CONFIRM' });
    addPayout(db, { payoutId: 'a9:o1', orderId: 'o1', inboundTxHash: 'in:o1', kind: 'A9', recipient: USER,
      amount: '100000000000', status: 'CONFIRMED', txHash: 'out1' });
    addDebit(db, 'mainnet', 'out1');
    db.prepare("INSERT INTO quest_card_chest_jobs(order_id, completed_at, next_attempt_at, status, last_error) VALUES ('o1',1,1,'DEAD_LETTER','CHEST_JOB_ERROR')").run();
    const report = reconcile(db, { nowMs });
    assert.ok(report.anomalies.some(a => a.code === 'CHEST_JOB_DEAD_LETTER' && a.key === 'o1'));
    db.exec("UPDATE quest_card_chest_jobs SET status='NEEDS_REVIEW', last_error='CHEST_RECONCILIATION_REQUIRED' WHERE order_id='o1'");
    assert.ok(reconcile(db, { nowMs }).anomalies.some(a => a.code === 'CHEST_JOB_NEEDS_REVIEW'));
    db.exec("UPDATE quest_card_chest_jobs SET status='PENDING', last_error=NULL WHERE order_id='o1'");
    assert.ok(reconcile(db, { nowMs }).anomalies.some(a => a.code === 'CHEST_JOB_NOT_DONE'));
    db.exec("DELETE FROM quest_card_chest_jobs");
    assert.ok(reconcile(db, { nowMs }).anomalies.some(a => a.code === 'COMPLETED_WITHOUT_CHEST_JOB'));
    db.close();
  }
  {
    // Pending delivery: one obligation from order + payout, never double-counted.
    const db = await openSchemaDb();
    addOrder(db, { orderId: 'o1', walletKey: USER, status: 'PAYOUT_PENDING', checkout_quote_json: quoteFor(base) });
    addInbound(db, { txHash: 'in:o1', orderId: 'o1', sender: USER, valueNano: '1050000000', decision: 'CONFIRM' });
    addPayout(db, { payoutId: 'a9:o1', orderId: 'o1', inboundTxHash: 'in:o1', kind: 'A9', recipient: USER,
      amount: '100000000000', status: 'PENDING' });
    const pending = reconcile(db, { nowMs });
    assert.equal(pending.summary.obligations.pendingOrderA9Raw, '100000000000');
    assert.equal(pending.summary.obligations.inFlightOrderA9Raw, '0');
    // Duplicate payout row is reported but the obligation is still counted once.
    // Drop the production unique guard only inside this test to inject the corrupted state.
    db.exec('DROP INDEX idx_presale_payouts_a9_order');
    addPayout(db, { payoutId: 'a9:o1-dup', orderId: 'o1', inboundTxHash: 'in:o1', kind: 'A9', recipient: USER,
      amount: '100000000000', status: 'PENDING' });
    const dup = reconcile(db, { nowMs });
    assert.ok(dup.anomalies.some(a => a.code === 'PAYOUT_DUPLICATE_ORDER'));
    assert.equal(dup.summary.obligations.pendingOrderA9Raw, '100000000000');
    // Sent (unconfirmed) moves to in-flight once, not twice.
    db.exec("UPDATE presale_orders SET status='PAYOUT_SENT', payout_tx_hash='out1' WHERE order_id='o1'");
    db.exec("UPDATE presale_payouts SET status='SENT', tx_hash='out1' WHERE payout_id='a9:o1'");
    db.exec("DELETE FROM presale_payouts WHERE payout_id='a9:o1-dup'");
    const sent = reconcile(db, { nowMs });
    assert.equal(sent.summary.obligations.inFlightOrderA9Raw, '100000000000');
    assert.equal(sent.summary.obligations.pendingOrderA9Raw, '0');
    db.close();
  }
  {
    // Orphan refund payout counted once; duplicate refund rows flagged without doubling.
    const db = await openSchemaDb();
    addInbound(db, { txHash: 'anom2', orderId: null, sender: USER, valueNano: '1000', decision: 'ANOMALY',
      anomalyStatus: 'REFUND_QUEUED', feeNano: '30' });
    addPayout(db, { payoutId: 'refund:anom2', orderId: null, inboundTxHash: 'anom2', kind: 'REFUND', recipient: USER,
      amount: '970', status: 'PENDING' });
    const r1 = reconcile(db, { nowMs });
    assert.equal(r1.summary.obligations.pendingRefundNano, '970');
    db.exec('DROP INDEX idx_presale_payouts_refund_inbound');
    addPayout(db, { payoutId: 'refund:anom2-dup', orderId: null, inboundTxHash: 'anom2', kind: 'REFUND', recipient: USER,
      amount: '970', status: 'PENDING' });
    const r2 = reconcile(db, { nowMs });
    assert.ok(r2.anomalies.some(a => a.code === 'REFUND_DUPLICATE_INBOUND'));
    assert.equal(r2.summary.obligations.pendingRefundNano, '970');
    db.close();
  }
});
