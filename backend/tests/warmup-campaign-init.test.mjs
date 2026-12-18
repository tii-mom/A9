import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, createMiniflareD1, MIGRATIONS } from './helpers/test-env.mjs';
import { activateCapRevision } from '../src/card-supply-revision.mjs';
import { initializeTestnetWarmupCampaign, setWarmupCampaignStatus } from '../src/warmup-campaign-init.mjs';
import { createApiRouter } from '../src/api.mjs';
import { issueAdminSession } from '../src/admin-session.mjs';

const signer = '0:' + '11'.repeat(32);
const args = db => ({ db, network: 'testnet', roundId: 5, nowSec: 100 });
const activate = db => activateCapRevision({ db, network: 'testnet', chainTxHash: 'a'.repeat(64),
  signerAddress: signer, verifier: async () => ({ verified: true, anchoredUtime: 99 }), nowSec: 100 });

test('initialization reserves all four prize tiers and leaves the campaign closed', async () => {
  const db = createSqliteD1(MIGRATIONS);
  await activate(db);
  const result = await initializeTestnetWarmupCampaign(args(db));
  assert.equal(result.status, 'CLOSED');
  assert.equal(result.capacity, 50000);
  const rows = await db.prepare(`SELECT pool_key,reserved_count FROM quest_card_supply_reservations
    WHERE owner_type='WARMUP_POOL' ORDER BY pool_key`).all();
  assert.deepEqual(rows.results.map(row => [row.pool_key, row.reserved_count]), [
    ['T1_TRADABLE', 40000], ['T2_TRADABLE', 7500], ['T3_TRADABLE', 2250], ['T4_TRADABLE', 250],
  ]);
  const state = db.dump();
  await assert.rejects(initializeTestnetWarmupCampaign(args(db)), error => error.code === 'WARMUP_INITIALIZATION_CONFLICT');
  assert.equal(db.dump(), state);
});

test('initialization rejects missing revision and mainnet without writing', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const state = db.dump();
  await assert.rejects(initializeTestnetWarmupCampaign(args(db)), error => error.code === 'WARMUP_INITIALIZATION_CONFLICT');
  await assert.rejects(initializeTestnetWarmupCampaign({ ...args(db), network: 'mainnet' }), error => error.code === 'INVALID_WARMUP_CAMPAIGN');
  assert.equal(db.dump(), state);
});

test('inventory and audit failures roll back the entire initialization', async () => {
  for (const fault of ['inventory', 'audit']) {
    const db = createSqliteD1(MIGRATIONS);
    await activate(db);
    if (fault === 'inventory') await db.prepare("UPDATE quest_card_batch_caps SET minted_count=max_supply WHERE pool_key='T3_TRADABLE'").run();
    else db.exec("CREATE TRIGGER reject_warmup_audit BEFORE INSERT ON admin_audit_logs BEGIN SELECT RAISE(ABORT,'audit rejected'); END;");
    const state = db.dump();
    await assert.rejects(initializeTestnetWarmupCampaign(args(db)));
    assert.equal(db.dump(), state);
  }
});

test('D1 serializes simultaneous initializations and reserves inventory once', async (t) => {
  const fixture = await createMiniflareD1(MIGRATIONS);
  if (!fixture) return t.skip('Miniflare is not installed');
  try {
    const { db } = fixture;
    await activate(db);
    const outcomes = await Promise.allSettled([
      initializeTestnetWarmupCampaign(args(db)), initializeTestnetWarmupCampaign(args(db)),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    const row = await db.prepare("SELECT SUM(reserved_count) AS n FROM quest_card_supply_reservations WHERE owner_type='WARMUP_POOL'").first();
    assert.equal(row.n, 50000);
  } finally {
    await fixture.dispose();
  }
});

test('setWarmupCampaignStatus opens only when prerequisites pass and records audit logs for open and close', async () => {
  const db = createSqliteD1(MIGRATIONS);
  // 未初始化前禁止开启
  await assert.rejects(
    setWarmupCampaignStatus({ db, network: 'testnet', status: 'OPEN', nowSec: 200 }),
    { code: 'WARMUP_STATUS_CONFLICT' },
  );
  await activate(db);
  await initializeTestnetWarmupCampaign(args(db));
  const opened = await setWarmupCampaignStatus({ db, network: 'testnet', status: 'OPEN', nowSec: 210 });
  assert.equal(opened.status, 'OPEN');
  assert.equal((await db.prepare('SELECT status FROM warmup_reward_campaigns LIMIT 1').first()).status, 'OPEN');

  const closed = await setWarmupCampaignStatus({ db, network: 'testnet', status: 'CLOSED', nowSec: 220 });
  assert.equal(closed.status, 'CLOSED');
  assert.equal((await db.prepare('SELECT status FROM warmup_reward_campaigns LIMIT 1').first()).status, 'CLOSED');
  const audits = await db.prepare("SELECT action FROM admin_audit_logs WHERE action IN ('admin.warmup.open','admin.warmup.close') ORDER BY created_at ASC").all();
  assert.deepEqual(audits.results.map(r => r.action), ['admin.warmup.open', 'admin.warmup.close']);
});

test('warmup administration records the authenticated operator in its atomic audit', async () => {
  const db = createSqliteD1(MIGRATIONS);
  await activate(db);
  await initializeTestnetWarmupCampaign(args(db));
  const session = await issueAdminSession(db, { operatorId: 'ops-one', scope: 'admin:write', nowSec: 100 });
  const router = createApiRouter({ env: { A9_NETWORK: 'testnet' }, identityStore: { db }, questCardEngine: { db },
    stateStore: { getProtocolState: () => ({}), listRounds: () => [], getTiming: () => ({}) } });
  const result = await router({ method: 'POST', pathname: '/api/admin/warmup/status', nowSec: 210,
    headers: { 'x-a9-admin-session': session.token }, body: { status: 'CLOSED', operatorId: 'forged' } });
  assert.equal(result.status, 200);
  assert.deepEqual(await db.prepare("SELECT operator_id,jti FROM admin_audit_logs WHERE action='admin.warmup.close'").first(),
    { operator_id: 'ops-one', jti: session.jti });
});
