import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { readCachedRoundsFromD1 } from '../src/cf-worker.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { createApiRouter } from '../src/api.mjs';
import { SocialStore } from '../src/social-store.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { createSqliteD1, FRESH_SCHEMA, TEST_APP_ORIGIN } from './helpers/test-env.mjs';

const headers = { 'x-a9-admin-token': 'unit-test-read-token' };
const path = '/api/admin/warmup/summary';
test('raw diagnostic distinguishes fresh zero from unknown; neither implies a number of people', async () => {
  const socialStore = new SocialStore();
  socialStore.warmupReservations.set('1:fixture', { roundId: 1, tgUserId: 'fixture', status: 'ACTIVE' });
  for (const [value, fresh, expected] of [
    [null, true, null], [undefined, true, null], ['', true, null], [false, true, null],
    [' 0', true, null], ['1.2', true, null], [-1, true, null], [Infinity, true, null],
    ['9007199254740992', true, null], ['7', true, 7], [0, true, 0], ['0', true, 0],
    [7, false, null], [0, false, null], [7, undefined, null],
  ]) {
    const stateStore = { getRound: () => ({ round: { stakeCount: value } }),
      ...(fresh === undefined ? {} : { isRoundCountFresh: () => fresh }) };
    const router = createApiRouter({ env: { A9_ADMIN_READ_TOKEN: 'unit-test-read-token' }, stateStore, socialStore });
    const res = await router({ method: 'GET', pathname: path, query: { roundId: '1' }, headers });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.diagnostics.roundControllerStakeCount, expected, String(value));
    assert.equal(res.body.data.actualOnchainStakers, null);
    assert.equal(res.body.data.conversionRatePct, null);
  }
});

test('D1 funnel never derives unique people from a nonzero contract counter even when the pool is empty', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const socialStore = new D1SocialStore({ db });
  await db.prepare(`INSERT INTO warmup_reservations(round_id,tg_user_id,status,created_at,updated_at)
    VALUES(1,'fixture','ACTIVE',1,1)`).run();
  // Mirrors the frozen contract's two deposits, one full exit: stakeCount=1, totalStakeRaw=0.
  const stateStore = { getRound: () => ({ round: { stakeCount: 1, totalStakeRaw: '0' } }), isRoundCountFresh: () => true };
  const router = createApiRouter({ env: { A9_ADMIN_READ_TOKEN: 'unit-test-read-token' }, stateStore, socialStore });
  const res = await router({ method: 'GET', pathname: path, query: { roundId: '1' }, headers });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.totalActive, 1);
  assert.equal(res.body.data.diagnostics.roundControllerStakeCount, 1);
  assert.equal(res.body.data.actualOnchainStakers, null);
  assert.equal(res.body.data.conversionRatePct, null);
});

test('an incomplete round cannot be cached as a confirmed zero in D1', async (t) => {
  const db = createSqliteD1(FRESH_SCHEMA);
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 1 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => ({ status: 1, stakeCount: null }));
  const env = { DB: db, A9_ADMIN_READ_TOKEN: headers['x-a9-admin-token'], A9_NETWORK: 'testnet',
    TONCENTER_API_BASE: 'https://count-source.invalid/api/v2', A9_ROUND_CONTROLLER_ADDRESS: '0:' + '31'.repeat(32) };
  const response = await worker.fetch(new Request(TEST_APP_ORIGIN + path + '?roundId=1', { headers }), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.actualOnchainStakers, null);
  assert.equal(await db.prepare('SELECT stake_count FROM rounds_cache WHERE round_id = 1').first(), null);

  const corruptCacheAdapter = { prepare: () => ({ all: async () => ({ results: [{ round_id: 1,
    status: 'ACTIVE', stake_count: 'bad', updated_at: 100 }] }), bind() { return this; } }) };
  const cached = await readCachedRoundsFromD1(corruptCacheAdapter, 100);
  assert.equal(cached[0].round.stakeCount, null);
});
