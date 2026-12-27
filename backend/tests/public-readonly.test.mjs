import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { checkEdgeRateLimitAsync, resetEdgeRateLimitBuckets } from '../src/cf-worker.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { PresaleEngine } from '../src/presale-hotwallet.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const origin = 'https://a9-shadow.invalid';
const uid = `0:${'ab'.repeat(32)}`;
const token = '0'.repeat(64);
const headers = { origin, cookie: `__Host-a9_session=${token}`, 'cf-connecting-ip': '192.0.2.5' };
const envFor = (DB) => ({ DB,
  A9_PUBLIC_READ_ONLY: '1', A9_ENVIRONMENT: 'candidate', A9_PROTOCOL_VERSION: 'v17', A9_NETWORK: 'testnet',
  A9_PUBLIC_ORIGIN: origin, A9_ALLOWED_ORIGINS: origin, A9_TON_PROOF_DOMAINS: 'a9-shadow.invalid',
  A9_JETTON_MASTER_ADDRESS: `0:${'11'.repeat(32)}`, A9_ROUND_CONTROLLER_ADDRESS: `0:${'22'.repeat(32)}`,
  A9_PRESALE_HOT_WALLET_ADDRESS: `0:${'33'.repeat(32)}`, A9_TG_BOT_HANDLE: 'a9_fixture_bot',
  A9_STAKE_SECONDS: '120', A9_EARLY_WINDOW_SECONDS: '30', A9_OBS_SECONDS: '60',
  A9_ABORT_TIMEOUT_SECONDS: '180', A9_VESTING_SECONDS: '600',
  A9_REQUIRE_SHARED_RATE_LIMIT: '1', A9_SHARED_RATE_LIMIT_D1: '1', A9_REQUIRE_LATEST_MIGRATION: '1',
  TONCENTER_API_BASE: 'https://rpc.invalid/fixture',
});
const request = (path, env, options = {}, ctx = null) => worker.fetch(new Request(`${origin}${path}`, options), env, ctx);

async function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  db.exec("CREATE TABLE d1_migrations(name TEXT PRIMARY KEY); INSERT INTO d1_migrations VALUES ('0032_reconcile_genesis_card_counts.sql'),('0044_presale_checkout_quote.sql'),('0045_market_fee_wallet_snapshot.sql'),('0046_stake_review_queue.sql');");
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(`INSERT INTO auth_wallet_sessions(token_hash,wallet_address,wallet_key,network,created_at,expires_at,purpose)
    VALUES (?,?,?,'-3',?,?,'cookie')`).bind(createHash('sha256').update(token).digest('hex'), uid, uid, now, now + 600).run();
  const calls = [];
  const DB = {
    prepare(sql) { calls.push(sql); return db.prepare(sql); },
    batch(stmts) { return db.batch(stmts); },
  };
  return { env: envFor(DB), db, calls, now };
}

test('shadow API serves cold and warm reads without changing any fixture table or invoking asset jobs', async ({ mock }) => {
  resetEdgeRateLimitBuckets();
  const { env, db, calls, now } = await fixture();
  const snapshot = db.dump();
  mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network call'); });
  mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 10, poolRemainingRaw: '10000' }));
  mock.method(TonCenterClient.prototype, 'fetchJettonMasterState', async () => ({ adminRenounced: true }));
  const readRound = mock.method(TonCenterClient.prototype, 'fetchRound', async () => ({ status: 2, stakeCount: 4, stakeOpenAt: now - 180, stakeCloseAt: now - 60, targetPriceUsdE8: '100' }));
  const promo = mock.method(D1QuestCardEngine.prototype, 'claimPendingWalletPromoJobs', async () => assert.fail('shadow GET must not grant a reward'));
  const boost = mock.method(PresaleEngine.prototype, 'ensureShopBoostChests', async () => assert.fail('shadow GET must not create a chest'));
  const delayed = [];
  const ctx = { waitUntil(promise) { delayed.push(promise); } };
  const expectRead = async (path, hdr = headers) => {
    const result = await request(path, env, { headers: hdr }, ctx);
    const body = await result.json();
    assert.equal(result.status, 200, `${path}: ${JSON.stringify(body)}`);
    return body.data;
  };
  Object.assign(env, { A9_CHEST_OPEN_ENABLED: '1', A9_PRESALE_OPEN: '1', A9_CARD_MARKET_ENABLED: '1' });
  const cfg = await expectRead('/api/config', {});
  assert.equal(cfg.chestMall.openEnabled, false);
  assert.equal(cfg.presaleHotWallet.open, false);
  assert.equal(cfg.questCards.marketEnabled, false);
  assert.equal((await request('/api/config', env)).headers.get('x-a9-public-mode'), 'readonly');
  await expectRead('/api/health', {});
  const cold = await expectRead('/api/rounds/1?fresh=1', {});
  assert.equal(cold.roundId, 1);
  assert.equal(cold.entryCount, 4);
  assert.ok(readRound.mock.calls.length > 0);
  await expectRead('/api/rounds', {});
  await expectRead('/api/warmup/current', {});
  assert.equal((await expectRead('/api/warmup/current')).inviteDeepLink, null);
  assert.equal((await expectRead('/api/me')).referralCode, null);
  assert.equal((await expectRead('/api/auth/session')).authenticated, true);
  await expectRead('/api/cards/mine');
  await expectRead('/api/chests/me');
  await expectRead('/api/market/listings', {});
  await expectRead('/api/market/listings?view=page', {});
  await expectRead('/api/market/listings?view=floors', {});
  await expectRead('/api/market/orders/mine');
  const transparency = await expectRead('/api/cards/supply-transparency', {});
  assert.ok(transparency.liveSnapshotDigest);
  const head = await request('/api/config', env, { method: 'HEAD' }, ctx);
  // HEAD retains the original router's unsupported-route behavior, but never writes.
  assert.equal(head.status, 404);
  await Promise.all(delayed);
  assert.equal(promo.mock.calls.length, 0);
  assert.equal(boost.mock.calls.length, 0);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(sql => /^(SELECT\b|PRAGMA table_info\()/i.test(sql.trim())));
  assert.equal(db.dump(), snapshot);
});

test('shadow mode denies mutation early, respects read quotas and skips background work', async () => {
  resetEdgeRateLimitBuckets();
  const { env, db, calls, now } = await fixture();
  const snapshot = db.dump();
  for (const path of ['/api/auth/ton-proof/payload', '/api/admin/warmup/initialize', '/api/cards/claim-newbie', '/api/telegram/webhook']) {
    const res = await request(path, env, { method: 'POST', headers, body: '{}' });
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'PUBLIC_READ_ONLY');
  }
  assert.deepEqual(await worker.scheduled({}, env), { skipped: true, reason: 'PUBLIC_READ_ONLY' });
  for (let i = 0; i < 60; i++) assert.equal((await checkEdgeRateLimitAsync('GET', '/api/config', '192.0.2.1', now, env)).allowed, true);
  assert.equal((await checkEdgeRateLimitAsync('GET', '/api/config', '192.0.2.1', now, env)).reason, 'LIMIT_REACHED');
  assert.deepEqual(calls, []);
  assert.equal(db.dump(), snapshot);
  // An ordinary mutation still requires shared rate limiting when its backend is unavailable.
  const liveLimit = await checkEdgeRateLimitAsync('POST', '/api/cards/claim-newbie', '192.0.2.1', now,
    { ...env, A9_PUBLIC_READ_ONLY: '0', DB: null });
  assert.equal(liveLimit.reason, 'SHARED_RATE_LIMIT_REQUIRED');
  assert.equal(liveLimit.allowed, false);
});

test('shadow health fails closed on a missing 0045/0046 record or index or fee-wallet column without writes', async ({ mock }) => {
  mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network call'); });
  mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 10, poolRemainingRaw: '10000' }));
  mock.method(TonCenterClient.prototype, 'fetchJettonMasterState', async () => ({ adminRenounced: true }));
  mock.method(TonCenterClient.prototype, 'fetchRound', async () => ({
    status: 2, stakeCount: 0, stakeOpenAt: Math.floor(Date.now() / 1000) - 180,
    stakeCloseAt: Math.floor(Date.now() / 1000) - 60, targetPriceUsdE8: '100',
  }));
  for (const [fixtureSql, expectedReasons] of [
    ["DELETE FROM d1_migrations WHERE name = '0045_market_fee_wallet_snapshot.sql'", ['MIGRATION_0045_MISSING']],
    ["DELETE FROM d1_migrations WHERE name = '0046_stake_review_queue.sql'", ['MIGRATION_0046_MISSING', 'MIGRATION_LATEST_MISMATCH']],
    ["DROP INDEX idx_stake_queue_review", ['MIGRATION_0046_INVALID_INDEX:idx_stake_queue_review']],
    ["DROP INDEX idx_stake_queue_review; CREATE INDEX idx_stake_queue_review ON quest_card_stake_intents(status)", ['MIGRATION_0046_INVALID_INDEX:idx_stake_queue_review']],
    ["DROP TRIGGER trg_quest_card_market_fee_wallet_immutable; ALTER TABLE quest_card_listings DROP COLUMN team_fee_wallet_address",
      ['MIGRATION_0045_MISSING_COLUMN:quest_card_listings.team_fee_wallet_address']],
  ]) {
    resetEdgeRateLimitBuckets();
    const { env, db, calls } = await fixture();
    db.exec(fixtureSql);
    const snapshot = db.dump();
    const result = await request('/api/health', env);
    assert.equal(result.status, 503);
    const { data } = await result.json();
    for (const reason of expectedReasons) assert.ok(data.checks.reasons.includes(reason), JSON.stringify(data));
    assert.ok(calls.every(sql => /^(SELECT\b|PRAGMA table_info\()/i.test(sql.trim())));
    assert.equal(db.dump(), snapshot);
  }
});
