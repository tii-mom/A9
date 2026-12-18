import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initLocal } from '../db/init-local.mjs';
import { createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { checkStandaloneD1 } from '../src/v175/database.mjs';
import { validateDaemonConfig } from '../src/payout-daemon.mjs';

test('standalone DB checks schema and actual seed identities, preserving operational limits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-db-release-'));
  const file = join(dir, 'isolated.sqlite');
  initLocal(file);
  const db = createSqliteFileD1(file);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const cli = () => spawnSync(process.execPath, [resolve(import.meta.dirname, '../db/check-schema.mjs'), '--db', file], { encoding: 'utf8' });
  const fresh = cli();
  assert.equal(fresh.status, 0, fresh.stderr + fresh.stdout);
  assert.deepEqual(JSON.parse(fresh.stdout).file.diff.unexpected, []);
  db.exec("UPDATE quest_card_promo_quotas SET cap_count=50 WHERE channel='FREE_CHEST'");
  assert.deepEqual(await checkStandaloneD1(db), []);
  for (const sql of [
    "UPDATE quest_card_batch_caps SET batch_id='next' WHERE pool_key='T1_NEWBIE_BOUND'",
    "UPDATE quest_card_promo_quotas SET channel='other' WHERE channel='PREDICTION'",
    "UPDATE promo_budget_ledger SET bucket_key='new' WHERE bucket_key='presale_promo'",
    "UPDATE quest_card_transparency_state SET batch_id='next'",
  ]) {
    db.exec('SAVEPOINT probe');
    db.exec(sql);
    assert.deepEqual(await checkStandaloneD1(db), ['BASELINE_SEED_MISSING']);
    db.exec('ROLLBACK TO probe; RELEASE probe');
  }
  db.exec("INSERT INTO d1_migrations(name) VALUES ('unknown.sql')");
  assert.match(cli().stdout, /MIGRATION_LATEST_MISMATCH/);
  db.exec('DROP TABLE d1_migrations');
  assert.match(cli().stdout, /MIGRATION_TRACKING_MISSING/);
});

test('daemon mainnet execution requires shared D1, matching network, reviewed version and dedicated wallet', () => {
  // Configuration only. No daemon, transaction, indexer, or network is started.
  const base = {
    A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.5',
    A9_PRESALE_HOT_WALLET_ADDRESS: '0:' + 'a'.repeat(64), A9_JETTON_MASTER_ADDRESS: '0:' + 'b'.repeat(64),
    A9_PRESALE_HOT_WALLET_NAME: 'isolated', TONCENTER_API_BASE: 'https://offline.invalid/api/v2',
    CLOUDFLARE_ACCOUNT_ID: 'mock', CLOUDFLARE_D1_DATABASE_ID: 'mock', CLOUDFLARE_API_TOKEN: 'mock',
    OPS_EXECUTE: '1', OPS_CONFIRM: 'YES', OPS_CONFIRM_MAINNET: 'YES',
  };
  const check = changes => validateDaemonConfig({ ...base, ...changes }, { executeFlag: true });
  assert.equal(validateDaemonConfig(base).executeLive, false);
  assert.equal(check({}).executeLive, true);
  assert.throws(() => check({ A9_SQLITE_PATH: ':memory:' }), /shared D1/);
  assert.throws(() => check({ A9_PROTOCOL_VERSION: undefined }), /v17.5/);
  assert.throws(() => check({ A9_PRESALE_HOT_WALLET_NAME: 'promoHotWallet' }), /retired promo/);
  assert.throws(() => check({ A9_PRESALE_HOT_WALLET_ADDRESS: base.A9_JETTON_MASTER_ADDRESS }), /distinct/);
  assert.throws(() => check({ TONCENTER_V3_API_BASE: 'https://testnet.toncenter.com/api/v3' }), /TONCENTER_V3/);
  assert.throws(() => check({ TONCENTER_API_BASE: 'http://offline.invalid/api/v2' }), /HTTPS/);
  assert.throws(() => check({ TONCENTER_API_BASE: 'invalid-private-input' }), error =>
    error.message === 'Invalid URL for TONCENTER_API_BASE' && !('input' in error));
  assert.throws(() => check({ A9_DAEMON_HEALTH_PORT: 70000 }), /HEALTH_PORT/);
});
