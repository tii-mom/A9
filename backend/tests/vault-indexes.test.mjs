import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {initLocal, reviewedScripts} from '../db/init-local.mjs';
import {upgrade} from '../db/drafts/direct-upgrade.mjs';
import {directScripts} from '../db/drafts/direct-scripts.mjs';
import {createSqliteFileD1} from '../src/d1-http-client.mjs';
import {checkStandaloneD1, DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION} from '../src/v175/database.mjs';
import {verifyLedger} from '../../runner/containers/mainnet-guard.mjs';
import {DATABASE_ID} from '../../runner/containers/production.mjs';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';

const sql = readFileSync(new URL('../db/drafts/vault-order-indexes.sql', import.meta.url), 'utf8');
const statements = sql.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
const names = ['idx_vault_inbound_order', 'idx_vault_inbound_memo', 'idx_vault_payout_order'];
const rollback = names.map(name => 'DROP INDEX ' + name);
const batch = (db, items = statements) => db.batch(items.map(item => db.prepare(item)));

function fixture(t, version) {
  const dir = mkdtempSync(join(tmpdir(), 'vault-index-'));
  const path = join(dir, 'db.sqlite');
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  initLocal(path);
  const db = createSqliteFileD1(path);
  t.after(() => db.close());
  if (version === 5) {
    const {sql, name} = reviewedScripts(5)[4];
    db.exec(sql);
    db.exec(`INSERT INTO d1_migrations(name) VALUES ('${name}')`);
  }
  return {db, path};
}

async function check(db, valid) {
  assert.deepEqual(await checkStandaloneD1(db), valid ? [] : ['MIGRATION_SCHEMA_MISMATCH']);
  const verify = verifyLedger({DB:db, A9_NETWORK:'mainnet', LEDGER_ID:DATABASE_ID});
  if (valid) await verify;
  else await assert.rejects(verify, /MAINNET_MIGRATIONS_REQUIRED/);
}

function checkCli(path, valid, equal = valid) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname,'../db/check-schema.mjs'), '--db', path], {encoding:'utf8'});
  assert.equal(result.status, valid ? 0 : 1, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, valid);
  assert.equal(report.file.equal, equal);
  return report.file;
}

for (const version of [4,5]) for (const direct of [null,DIRECT_MIGRATION,DIRECT_BLIND_MIGRATION]) {
  test(`vault indexes · exact catalog with ${version} releases, direct=${direct || 'none'}`, async t => {
    const {db, path} = fixture(t, version);
    if (direct === DIRECT_MIGRATION) {
      db.exec(directScripts().original);
      db.exec('INSERT INTO direct_control VALUES(1,0,0)');
      await db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(direct).run();
    } else if (direct) await upgrade(db);
    const tracking = () => db.prepare('SELECT * FROM d1_migrations ORDER BY id').all();
    const baseline = await tracking();
    await check(db, true);
    checkCli(path, true);
    await batch(db);
    await batch(db);
    await check(db, true);
    assert.deepEqual(await tracking(), baseline);
    checkCli(path, true);
    // Even an otherwise valid catalog must not admit a partial or divergent set.
    db.exec(rollback[0]);
    await check(db, false);
    checkCli(path, false);
    db.exec('CREATE INDEX idx_vault_inbound_order ON presale_inbound_txs(memo)');
    await check(db, false);
    checkCli(path, false);
    await batch(db, rollback);
    await check(db, true);
    if (direct !== DIRECT_BLIND_MIGRATION) {
      await batch(db);
      assert.equal(await upgrade(db), true);
      await check(db, true);
      checkCli(path, true);
    } else {
      await batch(db);
      // A matching schema cannot override a missing Direct predecessor.
      await db.prepare('DELETE FROM d1_migrations WHERE name=?').bind(DIRECT_MIGRATION).run();
      assert.deepEqual(await checkStandaloneD1(db), ['MIGRATION_LATEST_MISMATCH']);
      assert.deepEqual(checkCli(path, false, true).missing, ['MIGRATION_LATEST_MISMATCH']);
    }
  });
}

test('vault indexes · partial, divergent and unrelated DDL remain blocked in both guards', async t => {
  const {db, path} = fixture(t, 4);
  assert.equal(createHash('sha256').update(sql).digest('hex'), 'e2d147cd056fed42bbddf91da975d3f556a365db93579a18a1578b5d487ae02b');
  assert.equal(statements.length, 3);
  await batch(db);
  for (const name of names) {
    db.exec('SAVEPOINT bad; DROP INDEX ' + name);
    await check(db, false);
    db.exec('ROLLBACK TO bad; RELEASE bad');
  }
  for (const source of ['presale_payouts(order_id)', 'presale_inbound_txs(memo)',
    'presale_inbound_txs(order_id DESC)', 'presale_inbound_txs(order_id, memo)',
    'presale_inbound_txs(order_id) WHERE order_id IS NOT NULL']) {
    db.exec('SAVEPOINT bad; DROP INDEX idx_vault_inbound_order; CREATE INDEX idx_vault_inbound_order ON ' + source);
    db.exec(sql); // IF NOT EXISTS must never legitimize a wrong definition.
    await check(db, false);
    db.exec('ROLLBACK TO bad; RELEASE bad');
  }
  db.exec('CREATE INDEX idx_vault_other ON presale_orders(updated_at)');
  await check(db, false);
  checkCli(path, false);
});

for (const workerd of [false,true]) {
  test(`vault indexes · atomic apply, reversibility, payment evidence and safe actions, workerd=${workerd}`, async t => {
    const api = await guardedCheckout(t, workerd, true);
    const {DB, wallet} = api;
    const origin = 'https://a9.lat';
    const client = privateClient({surface:'web', origin, request:api.transport(origin)});
    t.after(() => client.clear());
    await client.login(api.connect(origin));
    const order = await client.post('/api/presale/intent', {walletAddress:wallet, skuId:'chest_silver', openMode:'INSTANT'}, 'vault-index-candidate');
    const list = async () => (await client.get('/api/presale/orders/' + encodeURIComponent(wallet)))[0];
    const flags = async expected => {
      const row = await list();
      assert.equal(row.canCancel, expected);
      assert.equal(row.paymentAvailable, expected);
      assert.equal(row.status, 'PENDING_PAYMENT');
    };
    const deposit = 'INSERT INTO presale_inbound_txs(tx_hash, value_nano, order_id, memo, decision, created_at) VALUES (?, ?, ?, ?, ?, ?)';
    await DB.prepare(deposit).bind('unrelated','1',null,null,'ANOMALY',1).run();
    await flags(false);
    await assert.rejects(batch(DB, [statements[0], "INSERT INTO presale_orders(order_id) VALUES('invalid')", statements[1]]));
    assert.equal((await DB.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name GLOB 'idx_vault_*'").first()).n, 0);
    await batch(DB);
    await batch(DB);
    assert.deepEqual(await checkStandaloneD1(DB), []);
    await flags(true);
    await batch(DB, rollback);
    await flags(false);
    await batch(DB);
    for (const [orderId,memo] of [[order.orderId,null],[null,order.memo]]) {
      await DB.prepare(deposit).bind('matched','1',orderId,memo,'ANOMALY',2).run();
      await flags(false);
      await DB.prepare("DELETE FROM presale_inbound_txs WHERE tx_hash='matched'").run();
      await flags(true);
    }
    await DB.prepare(`INSERT INTO presale_payouts(payout_id,order_id,kind,recipient,amount,query_id,status,created_at,updated_at)
      VALUES ('refund-test',?,'REFUND',?,'1','1','PENDING',1,1)`).bind(order.orderId,wallet).run();
    await flags(false);
    await assert.rejects(client.post('/api/presale/orders/'+order.orderId+'/cancel',{walletAddress:wallet}), /ORDER_NOT_CANCELLABLE/);
  });
}
