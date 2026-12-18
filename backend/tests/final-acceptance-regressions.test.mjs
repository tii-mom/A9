import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createApiRouter } from '../src/api.mjs';
import { AuditLog } from '../src/audit-log.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = '0:' + '11'.repeat(32);
const WALLET = '0:' + 'ab'.repeat(32);
const NOW = 1_700_000_000;

for (const backend of ['memory', 'd1']) {
  test(`${backend}: a same-second ambiguous failure cannot be reclaimed by an old runner snapshot`, async () => {
    const engine = backend === 'memory'
      ? new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true })
      : new D1PresaleStore({ db: createSqliteD1(FRESH_SCHEMA), hotWalletAddress: HOT, open: true });
    // Exercise the payout CAS independently of the outer runner lease (legacy mode).
    engine.repo.acquireRunnerLease = undefined;
    engine.repo.renewRunnerLease = undefined;
    engine.repo.releaseRunnerLease = undefined;
    const order = await engine.createOrderIntent(WALLET, null, NOW, { skuId: 'chest_bronze' });
    await engine.ingestInbound({ txHash: 'same-second-in', finality: 'finalized', from: WALLET,
      to: HOT, valueNano: order.payTonNano, memo: order.memo }, NOW + 1);
    await engine.queueConfirmedPayouts(NOW + 2);
    const [payout] = await engine.repo.listOpenPayouts();
    const list = engine.repo.listOpenPayouts.bind(engine.repo);
    const claim = engine.repo.claimPayout.bind(engine.repo);
    const retry = engine.repo.markPayoutRetry.bind(engine.repo);
    let releaseReads;
    let releaseRetry;
    const bothRead = new Promise(resolve => { releaseReads = resolve; });
    const firstRetried = new Promise(resolve => { releaseRetry = resolve; });
    let reads = 0;
    let claims = 0;
    engine.repo.listOpenPayouts = async () => {
      const rows = await list();
      if (++reads === 2) releaseReads();
      await bothRead;
      return rows;
    };
    engine.repo.claimPayout = async (...args) => {
      if (++claims === 2) await firstRetried;
      return claim(...args);
    };
    engine.repo.markPayoutRetry = async (...args) => {
      const result = await retry(...args);
      releaseRetry();
      return result;
    };
    let broadcasts = 0;
    const broadcaster = async () => {
      broadcasts += 1;
      throw Object.assign(new Error('transport lost after possible submission'), { notSent: false });
    };
    await Promise.all([
      engine.processPayouts(NOW + 2, { a9Broadcaster: broadcaster }),
      engine.processPayouts(NOW + 2, { a9Broadcaster: broadcaster }),
    ]);
    const row = await engine.repo.getPayout(payout.payoutId);
    assert.equal(broadcasts, 1);
    assert.equal(row.attempts, 1);
    assert.equal(row.ambiguous, true);
  });
}

test('production wallet proof origins cover both official hosts and the mini app', async () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const section = toml.split('[env.production.vars]')[1].split('[env.candidate')[0];
  const keys = ['A9_NETWORK', 'A9_PUBLIC_ORIGIN', 'A9_ALLOWED_ORIGINS', 'A9_TON_PROOF_DOMAINS'];
  const env = Object.fromEntries(keys.map(key => [key, section.match(new RegExp(`^${key} = "([^"]*)"`, 'm'))?.[1]]));
  const route = createApiRouter({ env, stateStore: {} });
  for (const origin of ['https://a9.lat', 'https://www.a9.lat', 'https://app.a9.lat']) {
    const result = await route({ method: 'POST', pathname: '/api/auth/ton-proof/payload', headers: { origin } });
    assert.equal(result.status, 200, origin);
  }
  const blocked = await route({ method: 'POST', pathname: '/api/auth/ton-proof/payload', headers: { origin: 'https://unknown.example' } });
  assert.equal(blocked.status, 403);
});

test('existing admin endpoints audit both rejected and successful writes', async () => {
  const auditLog = new AuditLog();
  const route = createApiRouter({ env: { A9_ADMIN_TOKEN: 'test-admin' }, stateStore: {}, auditLog, candleWriter: async () => {} });
  const request = { method: 'POST', pathname: '/api/admin/rounds/7/candles',
    body: { candles: [{ candleIndex: 0, periodStart: 1000, periodEnd: 4600, twapPriceUsdE8: '3450000', qualified: true }] } };
  assert.equal((await route(request)).status, 401);
  assert.equal((await route({ ...request, headers: { 'x-a9-admin-token': 'test-admin' } })).status, 200);
  const rows = await auditLog.listRecent();
  assert.deepEqual(rows.map(row => row.statusCode), [200, 401]);
  assert.ok(rows.every(row => row.path === request.pathname));
  assert.ok(!JSON.stringify(rows).includes('test-admin'));
});
