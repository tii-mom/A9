import assert from 'node:assert/strict';
import test from 'node:test';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import { createApiRouter } from '../src/api.mjs';
import { buildReadiness } from '../src/readiness.mjs';
import { checkUptime } from './helpers/ops/external-uptime-check.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

const nowSec = 1800000000;
const env = { A9_NETWORK: 'testnet', A9_PRESALE_OPEN: '1', A9_REQUIRE_RUNNER_HEARTBEAT: '1' };
const ps = { currentRoundId: 1, syncedAt: nowSec * 1000, dataAvailable: true };
async function publicHealth(queue) {
  const beat = { runnerId: 'fixture', network: 'testnet', role: 'payout_daemon', lastSeenAt: nowSec,
    meta: { executeLive: true, status: 'ok', queue, inventory: { privateData: true }, lastError: 'fixture-error' } };
  const checks = buildReadiness({ env, ps, nowSec, dbOk: true, dbBound: true, heartbeats: [beat] });
  const router = createApiRouter({ env, healthChecker: async () => ({ ...checks, runnerHeartbeats: [beat] }) });
  const response = await router({ method: 'GET', pathname: '/api/health', nowSec });
  assert.equal(response.status, 200);
  return response.body;
}
function check(health) {
  const config = { ok: true, data: { network: 'testnet', protocolVersion: 'v17', syncedAt: ps.syncedAt, poolState: ps } };
  return checkUptime({ baseUrl: 'https://fixture.invalid', expectedNetwork: 'testnet', expectedPhase: 'funds', nowSec,
    fetchImpl: async url => Response.json(url.endsWith('/api/health') ? health : config) });
}

for (const stage of ['payout', 'confirmed']) {
  test('D1 ' + stage + ' age reaches the uptime check and clears after recovery', async () => {
    const db = createSqliteD1(MIGRATIONS);
    const repo = new D1PresaleRepo({ db });
    const payout = stage === 'payout';
    const table = payout ? 'presale_payouts' : 'presale_orders';
    const insert = payout
      ? "INSERT INTO presale_payouts(payout_id,kind,recipient,amount,query_id,status,created_at,updated_at) VALUES('p','A9','buyer','1','1','SENT',?,?)"
      : "INSERT INTO presale_orders(order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at) VALUES('o','buyer','1','1','memo','PAYMENT_CONFIRMED',?,?)";
    await db.prepare(insert).bind(nowSec - 601, nowSec).run();
    const health = await publicHealth(await repo.getQueueMetrics(nowSec));
    await assert.rejects(check(health), /backlog age exceeded 600s/);
    const meta = health.data.checks.runnerHeartbeats[0].meta;
    assert.deepEqual(meta.queue, { oldestOpenPayoutAgeSec: payout ? 601 : 0, oldestPendingConfirmAgeSec: payout ? 0 : 601 });
    assert.doesNotMatch(JSON.stringify(meta), /privateData|fixture-error|Count|inventory/);
    await db.prepare('UPDATE ' + table + ' SET created_at=?').bind(nowSec - 600).run();
    assert.equal((await check(await publicHealth(await repo.getQueueMetrics(nowSec)))).ok, true);
    await db.prepare('UPDATE ' + table + ' SET status=?').bind(payout ? 'CONFIRMED' : 'PAYOUT_PENDING').run();
    const clear = await publicHealth(await repo.getQueueMetrics(nowSec));
    assert.equal((await check(clear)).ok, true);
    assert.deepEqual(clear.data.checks.runnerHeartbeats[0].meta.queue, { oldestOpenPayoutAgeSec: 0, oldestPendingConfirmAgeSec: 0 });
  });
}

test('funds monitoring requires explicit execution and both measured queue ages', async () => {
  const queue = { oldestOpenPayoutAgeSec: 0, oldestPendingConfirmAgeSec: 0 };
  for (const value of [null, undefined, -1, 0.5, '0', 'unknown', false]) {
    const health = await publicHealth({ ...queue, oldestPendingConfirmAgeSec: value });
    await assert.rejects(check(health), /queue metrics unavailable/);
    const other = await publicHealth(queue);
    other.data.checks.runnerHeartbeats[0].meta.executeLive = value;
    await assert.rejects(check(other), /runner not ready/);
  }
});
