import test from 'node:test';
import assert from 'node:assert/strict';
import { SocialStore } from '../src/social-store.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { createApiRouter } from '../src/api.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

for (const [name, buildStore] of [
  ['memory', () => new SocialStore()],
  ['D1', () => new D1SocialStore({ db: createSqliteD1(MIGRATIONS) })],
]) {
  test(`${name}: unavailable capital count differs from a known empty purchase set`, async () => {
    const store = buildStore();
    assert.equal((await store.getWarmupAdminSummary(1)).readyCapitalCount, null);
    assert.equal((await store.getWarmupAdminSummary(1, { readyWalletSet: new Set() })).readyCapitalCount, 0);
  });
}

test('warmup admin API preserves unknown count when the wallet lookup is missing or fails', async () => {
  for (const [repo, expected] of [
    [{}, null],
    [{ listCompletedWalletKeys: async () => { throw new Error('lookup unavailable'); } }, null],
    [{ listCompletedWalletKeys: async () => [] }, 0],
  ]) {
    const router = createApiRouter({
      env: { A9_ADMIN_READ_TOKEN: 'unit-test-read-token' },
      stateStore: { getRound: () => null },
      socialStore: new SocialStore(),
      presaleEngine: { hasCompletedPurchase: async () => false, repo },
    });
    const response = await router({
      method: 'GET',
      pathname: '/api/admin/warmup/summary',
      query: { roundId: '1' },
      headers: { 'x-a9-admin-token': 'unit-test-read-token' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.data.readyCapitalCount, expected);
  }
});
