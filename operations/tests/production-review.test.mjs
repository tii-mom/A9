import { freshSchema } from '../../backend/db/build-fresh.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cp, unlink, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeCheckoutQuote } from '../../backend/src/presale-checkout-quote.mjs';
import { formatTonAddress } from '../../backend/src/ton-address.mjs';
import { STANDALONE_RELEASE_MIGRATIONS } from '../../backend/src/v175/database.mjs';
import { preflight } from '../preflight.mjs';
import { reconcile } from '../reconcile.mjs';
import { APPROVED_ROUTES, REQUIRED_PRODUCTION_SECRET_NAMES, validateConfig } from '../lib/config.mjs';
import { LEGACY_CONTRACT_ADDRESSES, buildProductionDraft } from '../lib/production-env.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = join(REPO, 'operations/config/mainnet.example.json');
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

test('init-local creates a new SQLite baseline once and --prepare writes baseline plus incremental release migrations', async () => {
  const dir = await tempDir();
  const file = join(dir, 'new.sqlite');
  const run = (args, cwd = REPO) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
  const first = run(['backend/db/init-local.mjs', '--out', file]);
  assert.equal(first.status, 0, first.stderr);
  const before = createHash('sha256').update(await readFile(file)).digest('hex');
  const db = new DatabaseSync(file, { readOnly: true });
  const migrations = db.prepare('SELECT name FROM d1_migrations').all();
  assert.deepEqual(migrations.map(r => r.name), STANDALONE_RELEASE_MIGRATIONS);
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
  await mkdir(join(copyRoot, 'backend/migrations'), { recursive: true });
  for (const name of ['init-local.mjs', 'build-baseline.mjs', 'seed.sql']) {
    await cp(join(REPO, 'backend/db', name), join(copyRoot, 'backend/db', name));
  }
  const incrementalSources = [
    ['0002_presale_inbound_to_address.sql', '0047_presale_inbound_to_address.sql'],
    ['0003_auth_session_tg_user_id.sql', '0048_auth_session_tg_user_id.sql'],
    ['0004_presale_gram_and_card_a9_reserves.sql', '0049_presale_gram_and_card_a9_reserves.sql'],
  ];
  for (const [, sourceName] of incrementalSources) {
    await cp(join(REPO, 'backend/migrations', sourceName), join(copyRoot, 'backend/migrations', sourceName));
  }
  await cp(join(REPO, 'backend/src/v175'), join(copyRoot, 'backend/src/v175'), { recursive: true });
  // The v17.5 catalog verifier imports these versioned reward and schema definitions.
  for (const file of ['paid-chest-rewards.mjs','direct-schema.mjs','money.mjs','finite-pool.mjs','genesis-gates.mjs']) {
    await cp(join(REPO, 'backend/src', file), join(copyRoot, 'backend/src', file));
  }
  const [BASELINE_MIGRATION] = STANDALONE_RELEASE_MIGRATIONS;
  await mkdir(join(copyRoot,'backend/db/release'));
  const frozen = join(REPO,'backend/db/release',BASELINE_MIGRATION);
  await cp(frozen,join(copyRoot,'backend/db/release',BASELINE_MIGRATION));
  const prepared = run([join(copyRoot, 'backend/db/init-local.mjs'), '--prepare']);
  assert.equal(prepared.status, 0, prepared.stderr);
  const releaseFile = join(copyRoot, 'backend/db/release', BASELINE_MIGRATION);
  assert.ok(existsSync(releaseFile));
  assert.equal(await readFile(releaseFile, 'utf8'),
    await readFile(frozen,'utf8'));
  assert.deepEqual((await readdir(join(copyRoot, 'backend/db/release'))).sort(),
    [BASELINE_MIGRATION, ...incrementalSources.map(([releaseName]) => releaseName)].sort());
  for (const [releaseName, sourceName] of incrementalSources) {
    assert.equal(await readFile(join(copyRoot, 'backend/db/release', releaseName), 'utf8'),
      await readFile(join(REPO, 'backend/migrations', sourceName), 'utf8'));
  }
  // No wrangler/local config/remote release artifacts are created by --prepare.
  const backendEntries = await readdir(join(copyRoot, 'backend'));
  assert.deepEqual(backendEntries.sort(), ['db', 'migrations', 'src']);
  assert.deepEqual((await readdir(join(copyRoot, 'backend/db'))).sort(), ['build-baseline.mjs', 'init-local.mjs', 'release', 'seed.sql']);
  const extra = join(copyRoot,'backend/db/release/0006_unreviewed.sql');
  await writeFile(extra,'SELECT 1');
  assert.notEqual(run([join(copyRoot,'backend/db/init-local.mjs'),'--prepare']).status,0);
  await unlink(extra);
  // Idempotent when the generated content matches; refuses a modified incremental release file.
  assert.equal(run([join(copyRoot, 'backend/db/init-local.mjs'), '--prepare']).status, 0);
  await writeFile(join(copyRoot, 'backend/db/release', '0002_presale_inbound_to_address.sql'), 'tampered');
  assert.notEqual(run([join(copyRoot, 'backend/db/init-local.mjs'), '--prepare']).status, 0);
});

async function openSchemaDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(freshSchema());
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
    (tx_hash, order_id, sender, value_nano, memo, decision, reason, created_at, anomaly_status, refund_to, fee_nano, to_address)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(row.txHash, row.orderId ?? null, row.sender, row.valueNano, row.memo ?? null, row.decision,
      row.reason ?? null, row.createdAt ?? 1, row.anomalyStatus ?? null, row.refundTo ?? null, row.feeNano ?? null, HOT);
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
    db.prepare("UPDATE presale_inbound_txs SET to_address=? WHERE tx_hash='in:o1'").run(USER);
    assert.ok(reconcile(db, { nowMs }).anomalies.some(a => a.code === 'INBOUND_TO_ADDRESS_MISMATCH'));
    db.prepare("UPDATE presale_inbound_txs SET to_address=? WHERE tx_hash='in:o1'").run(HOT);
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

// ---------------------------------------------------------------------------------------
// D-01 launch stages: closed (default) / pilot (controlled minimal live test) / public.
// These fixtures use friendly mainnet synthetic addresses and build the candidate Wrangler
// through buildProductionDraft(), so generator -> preflight round-trips are exercised.
// ---------------------------------------------------------------------------------------
const ALL_GATES = [
  'A9_WEB_CHECKOUT_APPROVED', 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED',
  'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED',
  'A9_CARD_MARKET_ENABLED', 'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED',
];
const STAGED_D1_ID = '12345678-1234-4234-8234-123456789abc';
const friendly = tag => formatTonAddress(0, createHash('sha256').update(`a9-stage-fixture:${tag}`).digest(), {
  bounceable: true, testOnly: false,
});

async function stagedFixture({
  stage = 'public',
  pilotGateNames = ['A9_WEB_CHECKOUT_APPROVED', 'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED'],
  omitLaunch = false,
} = {}) {
  const dir = await tempDir('a9-stage-');
  const cfg = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  delete cfg.exampleOnly;
  delete cfg._note;
  const treasury = friendly('treasury');
  const teamWallet = friendly('teamWallet');
  const multisig = friendly('multisig');
  const signerOne = friendly('signer-one');
  const addresses = {
    deployer: friendly('deployer'), treasury, multisig,
    presaleHotWallet: friendly('presale-hot'), teamWallet, keeper: multisig, roundOpener: multisig,
  };
  for (const [name, address] of Object.entries(addresses)) {
    cfg.roles[name].address = address;
    delete cfg.roles[name].placeholder;
  }
  cfg.roles.multisig = {
    ...cfg.roles.multisig, scheme: '2-of-3', threshold: 2, signerCount: 3,
    signers: [signerOne, treasury, teamWallet],
  };
  cfg.routes = { ...APPROVED_ROUTES };
  const allowlist = `${friendly('pilot-wallet-a')}, ${friendly('pilot-wallet-b')}`;
  cfg.gates = {
    liveFundsEnabled: false,
    A9_WEB_CHECKOUT_APPROVED: '0', A9_TELEGRAM_GRAM_CHECKOUT_APPROVED: '0',
    A9_PRESALE_OPEN: '0', A9_CHEST_OPEN_ENABLED: '0', A9_BROADCAST_ENABLED: '0',
    A9_CARD_MARKET_ENABLED: '0', A9_CARD_FUSE_ENABLED: '0',
    A9_CARD_OFFICIAL_CAP_ENABLED: '0', A9_CARD_STAKE_ENABLED: '0',
    A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: '',
    A9_BRONZE_LAUNCH_ONLY: '0', A9_REQUIRE_RUNNER_HEARTBEAT: '1',
  };
  delete cfg.launch;
  let launch = null;
  if (stage === 'public') {
    cfg.gates.liveFundsEnabled = true;
    cfg.gates.A9_PILOT_MODE = 'public';
    for (const gate of ALL_GATES) cfg.gates[gate] = '1';
    cfg.launch = {
      stage: 'public', approvalRef: 'owner-approval-20261219-001',
      requiredSecrets: [...REQUIRED_PRODUCTION_SECRET_NAMES],
    };
  } else if (stage === 'pilot') {
    cfg.gates.liveFundsEnabled = true;
    cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = allowlist;
    for (const gate of pilotGateNames) cfg.gates[gate] = '1';
    cfg.launch = {
      stage: 'pilot', approvalRef: 'owner-approval-20261219-001',
      requiredSecrets: [...REQUIRED_PRODUCTION_SECRET_NAMES],
    };
    launch = { allowlistWallets: allowlist, gates: Object.fromEntries(pilotGateNames.map(name => [name, '1'])) };
  } else if (!omitLaunch) {
    cfg.launch = { stage: 'closed' };
  }
  const configPath = join(dir, 'mainnet.json');
  await writeFile(configPath, JSON.stringify(cfg, null, 2));
  const master = friendly('jetton-master');
  const controller = friendly('round-controller');
  const rolesConfig = {
    schema: 'a9-mainnet-roles/1', network: 'mainnet', protocolVersion: 'v17.5', metadataUri: APPROVED_ROUTES.metadataUri,
    roles: {
      deployer: addresses.deployer, treasury: addresses.treasury, multisig: addresses.multisig,
      presaleHotWallet: addresses.presaleHotWallet, teamWallet: addresses.teamWallet,
      keeper: addresses.keeper, roundOpener: addresses.roundOpener,
    },
    multisig: { address: addresses.multisig, scheme: '2-of-3', threshold: 2, signers: cfg.roles.multisig.signers },
  };
  const draft = buildProductionDraft({
    templateText: await readFile(TEMPLATE_WRANGLER, 'utf8'), rolesConfig, d1Id: STAGED_D1_ID,
    jettonMaster: master, roundController: controller, stage, launch,
  });
  assert.equal(draft.ok, true, draft.errors.join('; '));
  const wranglerPath = join(dir, 'wrangler.production.toml');
  await writeFile(wranglerPath, draft.toml);
  return { dir, cfg, configPath, wranglerPath, wranglerText: draft.toml, master, controller, allowlist, draft, rolesConfig };
}

let stagedMutationSeq = 0;
async function preflightWithConfig(f, mutate) {
  const cfg = structuredClone(f.cfg);
  mutate(cfg);
  const path = join(f.dir, `config-mut-${++stagedMutationSeq}.json`);
  await writeFile(path, JSON.stringify(cfg, null, 2));
  return preflight({ configPath: path, requireProduction: true, wranglerPath: f.wranglerPath });
}
async function preflightWithWrangler(f, mutate) {
  const path = join(f.dir, `wrangler-mut-${++stagedMutationSeq}.toml`);
  await writeFile(path, mutate(f.wranglerText));
  return preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: path });
}

test('D-01 closed stage is the default and keeps every prior all-closed constraint', async () => {
  const f = await stagedFixture({ stage: 'closed' });
  const report = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.manifest.launchStage, 'closed');
  assert.deepEqual(report.manifest.requiredSecrets, []);
  assert.equal(f.draft.initialReadOnly, true);
  assert.match(f.wranglerText, /^A9_LAUNCH_STAGE = "closed"$/m);
  assert.match(f.wranglerText, /^A9_LIVE_FUNDS_ENABLED = "0"$/m);
  assert.match(f.wranglerText, /^A9_PUBLIC_READ_ONLY = "1"$/m);
  assert.match(f.wranglerText, /^A9_PILOT_ALLOWLIST_WALLETS = ""$/m);

  // No launch / no stage at all is still closed and valid with the closed Wrangler.
  const noLaunch = structuredClone(f.cfg);
  delete noLaunch.launch;
  assert.equal(validateConfig(noLaunch).ok, true, JSON.stringify(validateConfig(noLaunch).errors));
  const noLaunchPath = join(f.dir, 'no-launch.json');
  await writeFile(noLaunchPath, JSON.stringify(noLaunch));
  const noLaunchReport = await preflight({ configPath: noLaunchPath, requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(noLaunchReport.ok, true, JSON.stringify(noLaunchReport.errors));
  assert.equal(noLaunchReport.manifest.launchStage, 'closed');

  // Opening any gate, live funds, allowlist or public mode under closed fails.
  const opened = structuredClone(f.cfg);
  for (const gate of ALL_GATES) opened.gates[gate] = '1';
  opened.gates.liveFundsEnabled = true;
  opened.gates.A9_PILOT_MODE = 'public';
  const openedValidation = validateConfig(opened);
  assert.equal(openedValidation.ok, false);
  assert.ok(openedValidation.errors.some(error => error.includes('must default to "0" in closed stage')));
  const openedReport = await preflightWithConfig(f, (cfg) => {
    Object.assign(cfg.gates, { A9_WEB_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: '1', liveFundsEnabled: true });
  });
  assert.equal(openedReport.ok, false);
  const allowReport = await preflightWithConfig(f, (cfg) => {
    cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = f.allowlist;
  });
  assert.equal(allowReport.ok, false);
  assert.ok(allowReport.errors.some(error => error.includes('A9_PILOT_ALLOWLIST_WALLETS must be empty in closed stage')));
  // Even with a matching Wrangler that was hand-edited open, a closed config is rejected.
  const handOpened = f.wranglerText
    .replace('A9_LIVE_FUNDS_ENABLED = "0"', 'A9_LIVE_FUNDS_ENABLED = "1"')
    .replace('A9_PUBLIC_READ_ONLY = "1"', 'A9_PUBLIC_READ_ONLY = "0"')
    .replace('A9_PILOT_MODE = "allowlist"', 'A9_PILOT_MODE = "public"');
  const openedPath = join(f.dir, 'opened.toml');
  await writeFile(openedPath, handOpened);
  const handReport = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: openedPath });
  assert.equal(handReport.ok, false);
  assert.ok(handReport.errors.some(error => error.includes('for stage closed')));
});

test('D-01 valid pilot candidate passes preflight, validateConfig and generator round-trip', async () => {
  const f = await stagedFixture({ stage: 'pilot' });
  const validation = validateConfig(f.cfg);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.equal(validation.summary.launchStage, 'pilot');
  const report = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.manifest.launchStage, 'pilot');
  assert.deepEqual(report.manifest.requiredSecrets, [...REQUIRED_PRODUCTION_SECRET_NAMES]);
  const local = await preflight({ configPath: f.configPath });
  assert.equal(local.ok, true, JSON.stringify(local.errors));

  assert.equal(f.draft.stage, 'pilot');
  assert.equal(f.draft.initialReadOnly, false);
  assert.equal(f.draft.readyForReviewedDeploy, true);
  assert.equal(f.draft.gates.A9_WEB_CHECKOUT_APPROVED, 1);
  assert.equal(f.draft.gates.A9_PRESALE_OPEN, 1);
  assert.equal(f.draft.gates.A9_CHEST_OPEN_ENABLED, 1);
  assert.equal(f.draft.gates.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED, 0);
  assert.equal(f.draft.gates.A9_CARD_STAKE_ENABLED, 0);
  assert.ok(f.wranglerText.includes(`A9_PILOT_ALLOWLIST_WALLETS = "${f.allowlist}"`));
  for (const pattern of [/^A9_LAUNCH_STAGE = "pilot"$/m, /^A9_LIVE_FUNDS_ENABLED = "1"$/m,
    /^A9_PUBLIC_READ_ONLY = "0"$/m, /^A9_PILOT_MODE = "allowlist"$/m, /^A9_REQUIRE_RUNNER_HEARTBEAT = "1"$/m]) {
    assert.match(f.wranglerText, pattern);
  }

  // Pilot may keep the bronze-only restriction explicitly (more restrictive, not an opening).
  const bronzeCfg = structuredClone(f.cfg);
  bronzeCfg.gates.A9_BRONZE_LAUNCH_ONLY = '1';
  const bronzeConfigPath = join(f.dir, 'pilot-bronze.json');
  await writeFile(bronzeConfigPath, JSON.stringify(bronzeCfg, null, 2));
  const bronzeWranglerPath = join(f.dir, 'pilot-bronze.toml');
  await writeFile(bronzeWranglerPath, f.wranglerText.replace('A9_BRONZE_LAUNCH_ONLY = "0"', 'A9_BRONZE_LAUNCH_ONLY = "1"'));
  const bronzeReport = await preflight({ configPath: bronzeConfigPath, requireProduction: true, wranglerPath: bronzeWranglerPath });
  assert.equal(bronzeReport.ok, true, JSON.stringify(bronzeReport.errors));
});

test('D-01 valid public candidate passes preflight, validateConfig and generator round-trip', async () => {
  const f = await stagedFixture({ stage: 'public' });
  const validation = validateConfig(f.cfg);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.equal(validation.summary.launchStage, 'public');
  assert.equal(validation.summary.gatesClosed, false);
  const report = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.manifest.launchStage, 'public');
  assert.deepEqual(report.manifest.requiredSecrets, [...REQUIRED_PRODUCTION_SECRET_NAMES]);
  const local = await preflight({ configPath: f.configPath });
  assert.equal(local.ok, true, JSON.stringify(local.errors));

  const draft = f.draft;
  assert.equal(draft.stage, 'public');
  assert.equal(draft.initialReadOnly, false);
  assert.equal(draft.readyForReviewedDeploy, true);
  for (const gate of ALL_GATES) assert.equal(draft.gates[gate], 1, gate);
  for (const pattern of [
    /^A9_LAUNCH_STAGE = "public"$/m, /^A9_LIVE_FUNDS_ENABLED = "1"$/m,
    /^A9_PUBLIC_READ_ONLY = "0"$/m, /^A9_PILOT_MODE = "public"$/m,
    /^A9_PILOT_ALLOWLIST_WALLETS = ""$/m, /^A9_BRONZE_LAUNCH_ONLY = "0"$/m,
    /^A9_REQUIRE_RUNNER_HEARTBEAT = "1"$/m, /^A9_PUBLIC_ORIGIN = "https:\/\/app\.a9\.lat"$/m,
    /^A9_API_ORIGIN = "https:\/\/api\.a9\.lat"$/m,
    /^A9_TON_PROOF_DOMAINS = "app\.a9\.lat,a9\.lat,www\.a9\.lat"$/m,
    /^A9_ALLOWED_ORIGINS = "https:\/\/app\.a9\.lat,https:\/\/a9\.lat,https:\/\/www\.a9\.lat"$/m,
  ]) assert.match(f.wranglerText, pattern);
  for (const gate of ALL_GATES) assert.match(f.wranglerText, new RegExp('^' + gate + ' = "1"$', 'm'));
  assert.ok(f.wranglerText.includes(`A9_JETTON_MASTER_ADDRESS = "${f.master}"`));
  assert.ok(f.wranglerText.includes(`A9_ROUND_CONTROLLER_ADDRESS = "${f.controller}"`));
  assert.ok(f.wranglerText.includes(`A9_PRESALE_HOT_WALLET_ADDRESS = "${f.cfg.roles.presaleHotWallet.address}"`));
  assert.ok(f.wranglerText.includes(`A9_TEAM_WALLET_ADDRESS = "${f.cfg.roles.teamWallet.address}"`));
});

test('D-01 public stage rejects unapproved gate, mode, allowlist, role, domain and secret combinations', async () => {
  const f = await stagedFixture({ stage: 'public' });
  const cases = [
    ['gate off', cfg => { cfg.gates.A9_WEB_CHECKOUT_APPROVED = '0'; }, 'A9_WEB_CHECKOUT_APPROVED must be "1" in public stage'],
    ['telegram gate off', cfg => { cfg.gates.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '0'; }, 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED must be "1" in public stage'],
    ['non-binary gate', cfg => { cfg.gates.A9_BROADCAST_ENABLED = 'true'; }, 'gate A9_BROADCAST_ENABLED must be the string "0" or "1"'],
    ['pilot allowlist mode', cfg => { cfg.gates.A9_PILOT_MODE = 'allowlist'; }, 'A9_PILOT_MODE must be "public" in public stage'],
    ['allowlist non-empty', cfg => { cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = friendly('public-allow'); }, 'A9_PILOT_ALLOWLIST_WALLETS must be empty in public stage'],
    ['bronze only on', cfg => { cfg.gates.A9_BRONZE_LAUNCH_ONLY = '1'; }, 'A9_BRONZE_LAUNCH_ONLY must be "0" in public stage'],
    ['live funds off', cfg => { cfg.gates.liveFundsEnabled = false; }, 'liveFundsEnabled must be true in public stage'],
    ['heartbeat off', cfg => { cfg.gates.A9_REQUIRE_RUNNER_HEARTBEAT = '0'; }, 'A9_REQUIRE_RUNNER_HEARTBEAT must be "1"'],
    ['placeholder role', cfg => { cfg.roles.deployer.placeholder = true; }, 'role deployer must not be a placeholder in public stage'],
    ['raw/non-friendly role', cfg => { cfg.roles.deployer.address = '0:' + 'ab'.repeat(32); }, 'role deployer must be a friendly mainnet basechain TON address in public stage'],
    ['placeholder multisig', cfg => { cfg.roles.multisig.placeholder = true; }, 'role multisig must not be a placeholder in public stage'],
    ['duplicate multisig signers', cfg => { cfg.roles.multisig.signers[1] = cfg.roles.multisig.signers[0]; }, 'multisig signers must be three distinct wallets'],
    ['treasury missing from signers', cfg => { cfg.roles.multisig.signers[1] = friendly('not-treasury'); }, 'treasury must remain one of the three multisig signers'],
    ['team wallet missing from signers', cfg => { cfg.roles.multisig.signers[2] = friendly('not-team'); }, 'teamWallet must remain one of the three multisig signers'],
    ['keeper not multisig', cfg => { cfg.roles.keeper.address = friendly('other-keeper'); }, 'role keeper must use the same 2/3 multisig address as multisig'],
    ['roundOpener not multisig', cfg => { cfg.roles.roundOpener.address = friendly('other-opener'); }, 'role roundOpener must use the same 2/3 multisig address as multisig'],
    ['multisig threshold not 2', cfg => { cfg.roles.multisig.threshold = 3; }, 'multisig.threshold must be 2 for the 2-of-3 scheme'],
    ['multisig signer count not 3', cfg => { cfg.roles.multisig.signerCount = 2; }, 'multisig.signerCount must be 3'],
    ['non-https route', cfg => { cfg.routes.web = 'http://a9.lat'; }, 'routes.web must be https'],
    ['wrong api domain', cfg => { cfg.routes.api = 'https://api.example.com'; }, 'routes.api must be exactly https://api.a9.lat in public stage'],
    ['wrong web domain', cfg => { cfg.routes.web = 'https://www.a9.lat'; }, 'routes.web must be exactly https://a9.lat in public stage'],
    ['wrong metadata uri', cfg => { cfg.routes.metadataUri = 'https://app.a9.lat/other.json'; }, 'routes.metadataUri must be exactly https://app.a9.lat/a9.json in public stage'],
    ['missing approval ref', cfg => { delete cfg.launch.approvalRef; }, 'launch.approvalRef must be a non-empty owner authorization reference in public stage'],
    ['placeholder approval ref', cfg => { cfg.launch.approvalRef = 'TBD'; }, 'launch.approvalRef must be a real authorization reference, not a placeholder'],
    ['missing required secret name', cfg => { cfg.launch.requiredSecrets = REQUIRED_PRODUCTION_SECRET_NAMES.slice(1); }, `missing required production secret name(s): ${REQUIRED_PRODUCTION_SECRET_NAMES[0]}`],
    ['unknown secret name entry', cfg => { cfg.launch.requiredSecrets = [...REQUIRED_PRODUCTION_SECRET_NAMES, 'NotARealSecretValue_1234567890']; }, 'launch.requiredSecrets entry 6 must be a known production secret name'],
    ['requiredSecrets not array', cfg => { cfg.launch.requiredSecrets = REQUIRED_PRODUCTION_SECRET_NAMES[0]; }, 'launch.requiredSecrets must be an array of production secret names'],
    ['unknown launch field', cfg => { cfg.launch.extraNote = 'note'; }, 'launch.extraNote is not a recognized launch field'],
    ['unknown launch stage', cfg => { cfg.launch.stage = 'staging'; }, 'launch.stage must be one of "closed", "pilot", "public"'],
    ['launch not an object', cfg => { cfg.launch = 'public'; }, 'launch must be an object with stage "closed", "pilot" or "public"'],
    ['missing live mode', cfg => { delete cfg.gates.A9_PILOT_MODE; }, 'A9_PILOT_MODE must be allowlist or public'],
  ];
  for (const [name, mutate, expected] of cases) {
    const report = await preflightWithConfig(f, mutate);
    assert.equal(report.ok, false, `expected public config rejection for ${name}`);
    assert.ok(report.errors.some(error => error.includes(expected)),
      `${name}: missing error "${expected}" in ${JSON.stringify(report.errors)}`);
  }
  // Pasted secret-like entries are never echoed in validation errors.
  const leakReport = await preflightWithConfig(f, cfg => {
    cfg.launch.requiredSecrets = [...REQUIRED_PRODUCTION_SECRET_NAMES, 'NotARealSecretValue_1234567890'];
  });
  assert.ok(!leakReport.errors.join(' ').includes('NotARealSecretValue_1234567890'));
  // A genuine secret-looking field value is still rejected by the existing secret heuristic.
  const secretField = await preflightWithConfig(f, cfg => { cfg.launch.approvalRef = 'seed_phrase=abc'; });
  assert.equal(secretField.ok, false);
  assert.ok(secretField.errors.some(error => error.includes('secret-like fields')));
});

test('D-01 public Wrangler candidate drift is rejected (read-only, gates, allowlist, heartbeat, contracts, bindings)', async () => {
  const f = await stagedFixture({ stage: 'public' });
  const wallet = friendly('wrangler-allow');
  const cases = [
    ['read-only left on', t => t.replace('A9_PUBLIC_READ_ONLY = "0"', 'A9_PUBLIC_READ_ONLY = "1"'), 'A9_PUBLIC_READ_ONLY must be "0" for stage public'],
    ['pilot mode left allowlist', t => t.replace('A9_PILOT_MODE = "public"', 'A9_PILOT_MODE = "allowlist"'), 'A9_PILOT_MODE must be "public" for stage public'],
    ['live funds left off', t => t.replace('A9_LIVE_FUNDS_ENABLED = "1"', 'A9_LIVE_FUNDS_ENABLED = "0"'), 'A9_LIVE_FUNDS_ENABLED must be "1" for stage public'],
    ['bronze restriction on', t => t.replace('A9_BRONZE_LAUNCH_ONLY = "0"', 'A9_BRONZE_LAUNCH_ONLY = "1"'), 'A9_BRONZE_LAUNCH_ONLY must be "0" for stage public'],
    ['gate left off', t => t.replace('A9_CARD_STAKE_ENABLED = "1"', 'A9_CARD_STAKE_ENABLED = "0"'), 'A9_CARD_STAKE_ENABLED must be "1" for stage public'],
    ['allowlist non-empty', t => t.replace('A9_PILOT_ALLOWLIST_WALLETS = ""', `A9_PILOT_ALLOWLIST_WALLETS = "${wallet}"`), 'A9_PILOT_ALLOWLIST_WALLETS must match the config allowlist for stage public'],
    ['stage label closed', t => t.replace('A9_LAUNCH_STAGE = "public"', 'A9_LAUNCH_STAGE = "closed"'), 'A9_LAUNCH_STAGE must be "public" for stage public'],
    ['heartbeat off', t => t.replace('A9_REQUIRE_RUNNER_HEARTBEAT = "1"', 'A9_REQUIRE_RUNNER_HEARTBEAT = "0"'), 'differs from the reviewed template'],
    ['extra flag', t => t.replace('[env.production.vars]', '[env.production.vars]\nA9_EXTRA_FLAG = "1"'), 'differs from the reviewed template'],
    ['extra comment', t => t.replace('[env.production.vars]', '[env.production.vars]\n# unreviewed edit'), 'differs from the reviewed template'],
    ['worker name unconfigured', t => t.replace('name = "a9-v175-prod-api"', 'name = "a9-unconfigured"'), 'candidate Worker name is missing or invalid'],
    ['worker name legacy', t => t.replace('name = "a9-v175-prod-api"', 'name = "a9-mini-app"'), 'candidate Worker name is missing or invalid'],
    ['missing jetton master', t => t.replace(`A9_JETTON_MASTER_ADDRESS = "${f.master}"`, 'A9_JETTON_MASTER_ADDRESS = ""'), 'A9_JETTON_MASTER_ADDRESS binding is missing or invalid for stage public'],
    ['sentinel jetton master', t => t.replace(`A9_JETTON_MASTER_ADDRESS = "${f.master}"`, 'A9_JETTON_MASTER_ADDRESS = "REPLACE_AFTER_V175_JETTON_MASTER_DEPLOY"'), 'A9_JETTON_MASTER_ADDRESS binding is missing or invalid for stage public'],
    ['empty round controller', t => t.replace(`A9_ROUND_CONTROLLER_ADDRESS = "${f.controller}"`, 'A9_ROUND_CONTROLLER_ADDRESS = ""'), 'A9_ROUND_CONTROLLER_ADDRESS binding is missing or invalid for stage public'],
    ['legacy contract address', t => t.replace(`A9_JETTON_MASTER_ADDRESS = "${f.master}"`, `A9_JETTON_MASTER_ADDRESS = "${LEGACY_CONTRACT_ADDRESSES[0]}"`), 'A9_JETTON_MASTER_ADDRESS binding is missing or invalid for stage public'],
    ['raw mainnet contract address', t => t.replace(`A9_JETTON_MASTER_ADDRESS = "${f.master}"`, `A9_JETTON_MASTER_ADDRESS = "0:${'ab'.repeat(32)}"`), 'A9_JETTON_MASTER_ADDRESS binding is missing or invalid for stage public'],
    ['testnet contract address', t => t.replace(`A9_JETTON_MASTER_ADDRESS = "${f.master}"`, `A9_JETTON_MASTER_ADDRESS = "${formatTonAddress(0, Buffer.from('cd'.repeat(32), 'hex'), { bounceable: true, testOnly: true })}"`), 'A9_JETTON_MASTER_ADDRESS binding is missing or invalid for stage public'],
    ['contract reuses role address', t => t.replace(`A9_JETTON_MASTER_ADDRESS = "${f.master}"`, `A9_JETTON_MASTER_ADDRESS = "${f.cfg.roles.teamWallet.address}"`), 'A9_JETTON_MASTER_ADDRESS binding is missing or invalid for stage public'],
    ['duplicate contracts', t => t.replace(`A9_ROUND_CONTROLLER_ADDRESS = "${f.controller}"`, `A9_ROUND_CONTROLLER_ADDRESS = "${f.master}"`), 'A9_ROUND_CONTROLLER_ADDRESS binding is missing or invalid for stage public'],
    ['presale hot wallet mismatch', t => t.replace(`A9_PRESALE_HOT_WALLET_ADDRESS = "${f.cfg.roles.presaleHotWallet.address}"`, `A9_PRESALE_HOT_WALLET_ADDRESS = "${friendly('wrong-presale')}"`), 'A9_PRESALE_HOT_WALLET_ADDRESS binding is missing or invalid for stage public'],
    ['team wallet mismatch', t => t.replace(`A9_TEAM_WALLET_ADDRESS = "${f.cfg.roles.teamWallet.address}"`, `A9_TEAM_WALLET_ADDRESS = "${friendly('wrong-team')}"`), 'A9_TEAM_WALLET_ADDRESS binding is missing or invalid for stage public'],
    ['domain changed in wrangler', t => t.replace('A9_API_ORIGIN = "https://api.a9.lat"', 'A9_API_ORIGIN = "https://api.example.com"'), 'differs from the reviewed template'],
  ];
  for (const [name, mutate, expected] of cases) {
    const report = await preflightWithWrangler(f, mutate);
    assert.equal(report.ok, false, `expected Wrangler rejection for ${name}`);
    assert.ok(report.errors.some(error => error.includes(expected)),
      `${name}: missing error "${expected}" in ${JSON.stringify(report.errors)}`);
  }
  // Allowlist contents are never echoed in preflight errors.
  const allowReport = await preflightWithWrangler(f, t => t.replace('A9_PILOT_ALLOWLIST_WALLETS = ""', `A9_PILOT_ALLOWLIST_WALLETS = "${wallet}"`));
  assert.ok(!allowReport.errors.join(' ').includes(wallet));
});

test('D-01 pilot stage rejects missing approvals, allowlist/heartbeat/domain drift and unapproved combinations', async () => {
  const f = await stagedFixture({ stage: 'pilot' });
  const badAllow = 'not-a-wallet';
  const testnetWallet = formatTonAddress(0, createHash('sha256').update('a9-stage:testnet').digest(), { bounceable: true, testOnly: true });
  const cases = [
    ['no payment approval', cfg => { cfg.gates.A9_WEB_CHECKOUT_APPROVED = '0'; }, 'pilot stage requires at least one explicitly approved payment channel'],
    ['approval but no business gate', cfg => {
      for (const gate of ['A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED', 'A9_CARD_MARKET_ENABLED',
        'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED']) cfg.gates[gate] = '0';
    }, 'pilot stage requires at least one explicit business gate set to "1"'],
    ['empty allowlist', cfg => { cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = ''; }, 'A9_PILOT_ALLOWLIST_WALLETS to be a non-empty comma-separated list'],
    ['whitespace allowlist', cfg => { cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = ' , '; }, 'A9_PILOT_ALLOWLIST_WALLETS to be a non-empty comma-separated list'],
    ['malformed allowlist entry', cfg => { cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = badAllow; }, 'pilot allowlist entry 1 must be a mainnet basechain TON wallet address'],
    ['testnet allowlist entry', cfg => { cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = testnetWallet; }, 'pilot allowlist entry 1 must be a mainnet basechain TON wallet address'],
    ['pilot mode public', cfg => { cfg.gates.A9_PILOT_MODE = 'public'; }, 'A9_PILOT_MODE must be "allowlist" in pilot stage'],
    ['live funds off', cfg => { cfg.gates.liveFundsEnabled = false; }, 'liveFundsEnabled must be true in pilot stage'],
    ['bronze invalid value', cfg => { cfg.gates.A9_BRONZE_LAUNCH_ONLY = '2'; }, 'A9_BRONZE_LAUNCH_ONLY must be "0" or "1" in pilot stage'],
    ['heartbeat off', cfg => { cfg.gates.A9_REQUIRE_RUNNER_HEARTBEAT = '0'; }, 'A9_REQUIRE_RUNNER_HEARTBEAT must be "1"'],
    ['placeholder role', cfg => { cfg.roles.deployer.placeholder = true; }, 'role deployer must not be a placeholder in pilot stage'],
    ['wrong app domain', cfg => { cfg.routes.app = 'https://preview.a9.lat'; }, 'routes.app must be exactly https://app.a9.lat in pilot stage'],
    ['missing approval ref', cfg => { delete cfg.launch.approvalRef; }, 'launch.approvalRef must be a non-empty owner authorization reference in pilot stage'],
    ['missing required secret name', cfg => { cfg.launch.requiredSecrets = REQUIRED_PRODUCTION_SECRET_NAMES.slice(0, -1); }, `missing required production secret name(s): ${REQUIRED_PRODUCTION_SECRET_NAMES.at(-1)}`],
    ['unknown launch field', cfg => { cfg.launch.extraNote = 'note'; }, 'launch.extraNote is not a recognized launch field'],
  ];
  for (const [name, mutate, expected] of cases) {
    const report = await preflightWithConfig(f, mutate);
    assert.equal(report.ok, false, `expected pilot config rejection for ${name}`);
    assert.ok(report.errors.some(error => error.includes(expected)),
      `${name}: missing error "${expected}" in ${JSON.stringify(report.errors)}`);
  }
  const badAllowReport = await preflightWithConfig(f, cfg => { cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = badAllow; });
  assert.ok(!badAllowReport.errors.join(' ').includes(badAllow), 'malformed allowlist entry is not echoed');
  const testnetReport = await preflightWithConfig(f, cfg => { cfg.gates.A9_PILOT_ALLOWLIST_WALLETS = testnetWallet; });
  assert.ok(!testnetReport.errors.join(' ').includes(testnetWallet), 'testnet allowlist entry is not echoed');

  const wallet = friendly('pilot-other-wallet');
  const wranglerCases = [
    ['read-only on', t => t.replace('A9_PUBLIC_READ_ONLY = "0"', 'A9_PUBLIC_READ_ONLY = "1"'), 'A9_PUBLIC_READ_ONLY must be "0" for stage pilot'],
    ['allowlist changed', t => t.replace(/A9_PILOT_ALLOWLIST_WALLETS = "[^"]*"/, `A9_PILOT_ALLOWLIST_WALLETS = "${wallet}"`), 'A9_PILOT_ALLOWLIST_WALLETS must match the config allowlist for stage pilot'],
    ['allowlist emptied', t => t.replace(/A9_PILOT_ALLOWLIST_WALLETS = "[^"]*"/, 'A9_PILOT_ALLOWLIST_WALLETS = ""'), 'A9_PILOT_ALLOWLIST_WALLETS must match the config allowlist for stage pilot'],
    ['pilot mode public in wrangler', t => t.replace('A9_PILOT_MODE = "allowlist"', 'A9_PILOT_MODE = "public"'), 'A9_PILOT_MODE must be "allowlist" for stage pilot'],
    ['live funds off in wrangler', t => t.replace('A9_LIVE_FUNDS_ENABLED = "1"', 'A9_LIVE_FUNDS_ENABLED = "0"'), 'A9_LIVE_FUNDS_ENABLED must be "1" for stage pilot'],
    ['bronze switched on in wrangler', t => t.replace('A9_BRONZE_LAUNCH_ONLY = "0"', 'A9_BRONZE_LAUNCH_ONLY = "1"'), 'A9_BRONZE_LAUNCH_ONLY must be "0" for stage pilot'],
    ['unlisted telegram approval on', t => t.replace('A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = "0"', 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = "1"'), 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED must be "0" for stage pilot'],
    ['unlisted card stake gate on', t => t.replace('A9_CARD_STAKE_ENABLED = "0"', 'A9_CARD_STAKE_ENABLED = "1"'), 'A9_CARD_STAKE_ENABLED must be "0" for stage pilot'],
    ['heartbeat off in wrangler', t => t.replace('A9_REQUIRE_RUNNER_HEARTBEAT = "1"', 'A9_REQUIRE_RUNNER_HEARTBEAT = "0"'), 'differs from the reviewed template'],
    ['missing jetton master', t => t.replace(`A9_JETTON_MASTER_ADDRESS = "${f.master}"`, 'A9_JETTON_MASTER_ADDRESS = ""'), 'A9_JETTON_MASTER_ADDRESS binding is missing or invalid for stage pilot'],
  ];
  for (const [name, mutate, expected] of wranglerCases) {
    const report = await preflightWithWrangler(f, mutate);
    assert.equal(report.ok, false, `expected pilot Wrangler rejection for ${name}`);
    assert.ok(report.errors.some(error => error.includes(expected)),
      `${name}: missing error "${expected}" in ${JSON.stringify(report.errors)}`);
  }
  const allowReport = await preflightWithWrangler(f, t => t.replace(/A9_PILOT_ALLOWLIST_WALLETS = "[^"]*"/, `A9_PILOT_ALLOWLIST_WALLETS = "${wallet}"`));
  assert.ok(!allowReport.errors.join(' ').includes(wallet), 'Wrangler allowlist mismatch does not echo addresses');
});

// ---------------------------------------------------------------------------------------
// D-05 inventory thresholds in preflight / config validation.
// ---------------------------------------------------------------------------------------
test('D-05 preflight: hard stop must match config and satisfy the reviewed contract; pilot/public config must be explicit', async () => {
  const f = await stagedFixture({ stage: 'public' });
  const base = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: f.wranglerPath });
  assert.equal(base.ok, true, JSON.stringify(base.errors));

  // Candidate hard stop drift (e.g. hand-edited 900,000 A9) is rejected even though the
  // template/config pair otherwise matches.
  const driftPath = join(f.dir, 'hardstop-drift.toml');
  await writeFile(driftPath, f.wranglerText.replace('A9_HARD_STOP_A9_RAW = "1000000000000000"', 'A9_HARD_STOP_A9_RAW = "900000000000000"'));
  const drift = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: driftPath });
  assert.equal(drift.ok, false);
  assert.ok(drift.errors.some(error => /A9_HARD_STOP_A9_RAW must equal config inventory\.hardStopA9Raw/.test(error)));

  // A hard stop below the Runner executable floor (1,000 A9 < 2,500 A9) fails config
  // validation and the candidate check, even when candidate and config agree.
  const lowCfg = structuredClone(f.cfg);
  lowCfg.inventory.hardStopA9Raw = '1000000000000';
  const lowCfgPath = join(f.dir, 'low-hardstop.json');
  await writeFile(lowCfgPath, JSON.stringify(lowCfg, null, 2));
  const lowWranglerPath = join(f.dir, 'low-hardstop.toml');
  await writeFile(lowWranglerPath, f.wranglerText.replace('A9_HARD_STOP_A9_RAW = "1000000000000000"', 'A9_HARD_STOP_A9_RAW = "1000000000000"'));
  const low = await preflight({ configPath: lowCfgPath, requireProduction: true, wranglerPath: lowWranglerPath });
  assert.equal(low.ok, false);
  assert.ok(low.errors.some(error => /A9_HARD_STOP_A9_RAW/.test(error)));

  // public config must carry the hard stop explicitly (no silent default).
  const missingCfg = structuredClone(f.cfg);
  delete missingCfg.inventory.hardStopA9Raw;
  const missingCfgPath = join(f.dir, 'missing-hardstop.json');
  await writeFile(missingCfgPath, JSON.stringify(missingCfg, null, 2));
  const missing = await preflight({ configPath: missingCfgPath });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some(error => /A9_HARD_STOP_A9_RAW/.test(error)));

  // hardStop above lowInventoryA9Raw is rejected.
  const orderCfg = structuredClone(f.cfg);
  orderCfg.inventory.hardStopA9Raw = '4000000000000000';
  const orderCfgPath = join(f.dir, 'order-hardstop.json');
  await writeFile(orderCfgPath, JSON.stringify(orderCfg, null, 2));
  const order = await preflight({ configPath: orderCfgPath });
  assert.equal(order.ok, false);
  assert.ok(order.errors.some(error => /<= lowInventoryA9Raw/.test(error)));

  // Candidate min above the hard stop is rejected.
  const badMinPath = join(f.dir, 'bad-min.toml');
  await writeFile(badMinPath, f.wranglerText.replace('A9_PRESALE_MIN_A9_RAW = "2500000000000"', 'A9_PRESALE_MIN_A9_RAW = "2000000000000000"'));
  const badMin = await preflight({ configPath: f.configPath, requireProduction: true, wranglerPath: badMinPath });
  assert.equal(badMin.ok, false);
  assert.ok(badMin.errors.some(error => /A9_PRESALE_MIN_A9_RAW/.test(error)));

  // Operator-tunable reviewed values: raise the hard stop in BOTH config and candidate
  // (generator override) and the round-trip passes.
  const raisedCfg = structuredClone(f.cfg);
  raisedCfg.inventory.hardStopA9Raw = '2000000000000000';
  const raisedCfgPath = join(f.dir, 'raised-hardstop.json');
  await writeFile(raisedCfgPath, JSON.stringify(raisedCfg, null, 2));
  const raisedDraft = buildProductionDraft({
    templateText: await readFile(TEMPLATE_WRANGLER, 'utf8'),
    rolesConfig: f.rolesConfig,
    d1Id: STAGED_D1_ID,
    jettonMaster: f.master,
    roundController: f.controller,
    stage: 'public',
    hardStopA9Raw: '2000000000000000',
    presaleMinA9Raw: '2500000000000',
  });
  assert.equal(raisedDraft.ok, true, raisedDraft.errors.join('; '));
  const raisedPath = join(f.dir, 'raised-hardstop.toml');
  await writeFile(raisedPath, raisedDraft.toml);
  const raised = await preflight({ configPath: raisedCfgPath, requireProduction: true, wranglerPath: raisedPath });
  assert.equal(raised.ok, true, JSON.stringify(raised.errors));
});
