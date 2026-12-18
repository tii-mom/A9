import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { buildChainCacheKey, isFreshRound } from '../src/cf-worker.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { TelegramBroadcaster } from '../src/tg-broadcaster.mjs';
import { createSqliteD1, MIGRATIONS, TEST_APP_ORIGIN } from './helpers/test-env.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeRound(status, overrides = {}) {
  return {
    status,
    targetPriceUsdE8: '130000',
    twap24hUsdE8: '100000',
    stakeOpenAt: 100,
    stakeCloseAt: 200,
    settledAt: status === 1 ? 0 : 250,
    totalStakeRaw: '1000',
    earlyStakeRaw: '500',
    totalWeightRaw: '1000',
    rewardBudgetRaw: '700000000000000000',
    qualifiedCandles: status === 2 ? 8 : 0,
    candleHash: '0x0',
    immediateBps: 2000,
    vestingSeconds: 1209600,
    earlyWindowSeconds: 21600,
    lockedTotalRaw: '0',
    stakeCount: 1,
    ...overrides,
  };
}

async function seedRoundsCache(db, rows) {
  for (const row of rows) {
    await db.prepare(
      `INSERT INTO rounds_cache (
         round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at,
         settled_at, total_stake_raw, early_stake_raw, total_weight_raw, reward_budget_raw,
         qualified_candles, candle_hash, immediate_bps, vesting_seconds, early_window_seconds,
         unlock_model, locked_slices, unlocked_slices, burned_slices, locked_total_raw,
         stake_count, updated_at
       ) VALUES (?, ?, '130000', '100000', 100, 200, ?, ?, '0', ?, '0', 8, '0x0', 2000, 1209600, 21600,
         'LINEAR_14D', 0, 0, 0, '0', 1, ?)`,
    ).bind(
      row.roundId,
      row.status,
      row.status === 'ACTIVE' ? 0 : 250,
      String(row.totalStakeRaw ?? '1000'),
      String(row.totalStakeRaw ?? '1000'),
      row.updatedAt,
    ).run();
  }
}

test('chain cache key isolates network, v2/v3 base, RoundController, JettonMaster, and D1 instances', async (t) => {
  const db1 = createSqliteD1(MIGRATIONS);
  const db2 = createSqliteD1(MIGRATIONS);
  const rc = '0:' + 'e1'.repeat(32);
  const jm1 = '0:' + 'e2'.repeat(32);
  const jm2 = '0:' + 'e3'.repeat(32);
  const base = `https://cache-iso-${Date.now()}.invalid/api/v2`;

  assert.notEqual(
    buildChainCacheKey({ A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc, A9_JETTON_MASTER_ADDRESS: jm1, DB: db1 }),
    buildChainCacheKey({ A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc, A9_JETTON_MASTER_ADDRESS: jm2, DB: db1 }),
  );
  assert.notEqual(
    buildChainCacheKey({ A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc, A9_JETTON_MASTER_ADDRESS: jm1, DB: db1 }),
    buildChainCacheKey({ A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc, A9_JETTON_MASTER_ADDRESS: jm1, DB: db2 }),
    'distinct D1 instances must not collide through Object stringification',
  );
  assert.notEqual(
    buildChainCacheKey({ A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, TONCENTER_V3_API_BASE: 'https://v3-a.invalid', A9_ROUND_CONTROLLER_ADDRESS: rc }),
    buildChainCacheKey({ A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, TONCENTER_V3_API_BASE: 'https://v3-b.invalid', A9_ROUND_CONTROLLER_ADDRESS: rc }),
  );

  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({
    currentRoundId: 1, successCount: 0, poolRemainingRaw: '7000000000000000000',
    carryRaw: '0', teamPoolRemainingRaw: '1200000000000000000', teamCarryRaw: '0',
  }));
  t.mock.method(TonCenterClient.prototype, 'fetchJettonMasterState', async (addr) => ({
    adminRenounced: addr === jm1,
  }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => makeRound(1));

  const env1 = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc, A9_JETTON_MASTER_ADDRESS: jm1 };
  const env2 = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc, A9_JETTON_MASTER_ADDRESS: jm2 };
  const r1 = await (await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/config`), env1)).json();
  const r2 = await (await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/config`), env2)).json();
  assert.equal(r1.data.contracts.adminRenounced, true);
  assert.equal(r2.data.contracts.adminRenounced, false);
});

test('candle write bumps cache generation so an older in-flight refresh cannot overwrite new candles', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  const rc = '0:' + 'e4'.repeat(32);
  const base = `https://candle-race-${Date.now()}.invalid/api/v2`;
  const firstReadStarted = deferred();
  const releaseFirstRead = deferred();
  let roundCallCount = 0;

  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({
    currentRoundId: 1, successCount: 0, poolRemainingRaw: '7000000000000000000',
    carryRaw: '0', teamPoolRemainingRaw: '1200000000000000000', teamCarryRaw: '0',
  }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => {
    roundCallCount += 1;
    if (roundCallCount === 1) {
      firstReadStarted.resolve();
      await releaseFirstRead.promise;
    }
    return makeRound(1);
  });

  const env = {
    DB: db,
    A9_NETWORK: 'testnet',
    TONCENTER_API_BASE: base,
    A9_ROUND_CONTROLLER_ADDRESS: rc,
    A9_ADMIN_TOKEN: 'candle-race-admin-token-123456',
  };

  const staleRead = worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env);
  await firstReadStarted.promise;

  const writeRes = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/admin/rounds/1/candles`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-a9-admin-token': env.A9_ADMIN_TOKEN },
    body: JSON.stringify({
      candles: [{ candleIndex: 1, periodStart: 200, periodEnd: 3800, twapPriceUsdE8: '150000', qualified: true }],
    }),
  }), env);
  assert.equal(writeRes.status, 200);

  releaseFirstRead.resolve();
  assert.equal((await staleRead).status, 200);

  const afterRes = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds/1`), env);
  assert.equal(afterRes.status, 200);
  const afterBody = await afterRes.json();
  assert.equal(afterBody.data.candles.length, 1, 'new candle must be visible after stale in-flight refresh completes');
  assert.equal(afterBody.data.candles[0].twapPriceUsdE8, '150000');
});

test('public reads observe candles written through a separate D1 binding', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 1 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => makeRound(1));
  const base = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://candle-cross-instance.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'b1'.repeat(32), A9_ADMIN_TOKEN: 'cross-instance-admin-token-123456' };
  let failCandles = false;
  const readerEnv = { ...base, DB: { ...db, prepare(sql) {
    if (failCandles && sql.includes('FROM round_candles')) throw new Error('fixture D1 unavailable');
    return db.prepare(sql);
  } } };
  const writerEnv = { ...base, DB: { ...db } };
  const read = () => worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds/1`), readerEnv);
  assert.equal((await (await read()).json()).data.candles.length, 0);
  const write = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/admin/rounds/1/candles`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-a9-admin-token': base.A9_ADMIN_TOKEN },
    body: JSON.stringify({ candles: [{ candleIndex: 1, periodStart: 200, periodEnd: 3800, twapPriceUsdE8: '150000', qualified: true }] }),
  }), writerEnv);
  assert.equal(write.status, 200);
  const after = await (await read()).json();
  assert.equal(after.data.candles.length, 1);
  assert.equal(after.data.candles[0].twapPriceUsdE8, '150000');
  failCandles = true;
  const failed = await read();
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
});

test('older Cron sync cannot overwrite a newer public request snapshot and records completion time', async (t) => {
  const rc = '0:' + 'e5'.repeat(32);
  const base = `https://cron-monotonic-${Date.now()}.invalid/api/v2`;
  let nowMs = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => nowMs);

  const cronReadStarted = deferred();
  const releaseCronRead = deferred();
  let callIndex = 0;

  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => {
    callIndex += 1;
    if (callIndex === 1) {
      cronReadStarted.resolve();
      await releaseCronRead.promise;
      return { currentRoundId: 1, successCount: 0, poolRemainingRaw: '100', carryRaw: '0', teamPoolRemainingRaw: '0', teamCarryRaw: '0' };
    }
    return { currentRoundId: 1, successCount: 1, poolRemainingRaw: '200', carryRaw: '0', teamPoolRemainingRaw: '0', teamCarryRaw: '0' };
  });
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => (
    callIndex === 1 ? makeRound(1, { totalStakeRaw: '111' }) : makeRound(1, { totalStakeRaw: '999' })
  ));

  const env = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc };

  // Cron 先在 t=0 启动并挂起读链
  const cronWork = worker.scheduled({}, env);
  await cronReadStarted.promise;

  // 普通请求在 t+5s 启动并读到更新数据（totalStakeRaw=999）写入缓存
  nowMs += 5_000;
  const newerRes = await (await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env)).json();
  assert.equal(newerRes.data[0].totalAcceptedStakeRaw, '999');

  // Cron 拖到 t+10s 才完成，不得用 t=0 的旧快照覆盖 t+5s 的缓存
  nowMs += 5_000;
  releaseCronRead.resolve();
  await cronWork;

  const verifyRes = await (await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env)).json();
  assert.equal(verifyRes.data[0].totalAcceptedStakeRaw, '999', 'stale Cron write must not overwrite newer cache entry');
});

test('same-millisecond chain reads keep the newer in-memory snapshot', async (t) => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const started = deferred();
  const release = deferred();
  let protocolCalls = 0;
  let oldReleased = false;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => {
    protocolCalls += 1;
    if (protocolCalls === 1) { started.resolve(); await release.promise; oldReleased = true; }
    return { currentRoundId: 1 };
  });
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => makeRound(1, { totalStakeRaw: oldReleased ? '111' : '222' }));
  const env = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://same-ms-order.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'a5'.repeat(32) };
  const oldCron = worker.scheduled({}, env);
  await started.promise;
  try {
    const current = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env);
    assert.equal((await current.json()).data[0].totalAcceptedStakeRaw, '222');
  } finally {
    release.resolve();
    await oldCron;
  }
  const after = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env);
  assert.equal((await after.json()).data[0].totalAcceptedStakeRaw, '222');
});

test('12 historical D1 rounds only refresh the newest 6 on-chain and tolerate bounded clock skew', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = Math.floor(Date.now() / 1000);
  await seedRoundsCache(
    db,
    Array.from({ length: 12 }, (_, idx) => ({
      roundId: idx + 1,
      status: idx + 1 < 12 ? 'SUCCEEDED' : 'ACTIVE',
      totalStakeRaw: String((idx + 1) * 100),
      updatedAt: nowSec - 65,
    })),
  );
  const rc = '0:' + 'e6'.repeat(32);
  const base = `https://d1-12-rounds-${Date.now()}.invalid/api/v2`;
  const fetchedIds = [];

  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 12 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => {
    fetchedIds.push(id);
    return makeRound(id < 12 ? 2 : 1, { totalStakeRaw: String(id * 1000) });
  });

  const env = { DB: db, A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc };
  const res = await (await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env)).json();
  assert.deepEqual(fetchedIds.sort((a, b) => a - b), [7, 8, 9, 10, 11, 12], 'must only refresh newest 6 rounds on-chain');
  assert.equal(res.data.length, 12);
  assert.equal(res.data[0].totalAcceptedStakeRaw, null, 'expired historical totals must not appear current');
  assert.equal(res.data[0].snapshotStale, true);
  assert.equal(res.data[11].totalAcceptedStakeRaw, '12000', 'recent rounds use fresh chain data');

  // 时钟漂移边界：允许 +1..+5 秒，拒绝 +6 秒以上与明显过期记录
  assert.equal(isFreshRound(1, nowSec + 1, nowSec), true);
  assert.equal(isFreshRound(2, nowSec + 5, nowSec), true);
  assert.equal(isFreshRound(2, nowSec + 6, nowSec), false);
  assert.equal(isFreshRound(1, nowSec - 16, nowSec), false);
  assert.equal(isFreshRound(2, nowSec - 61, nowSec), false);

  const dbSkew = createSqliteD1(MIGRATIONS);
  await seedRoundsCache(
    dbSkew,
    Array.from({ length: 6 }, (_, idx) => ({
      roundId: idx + 1,
      status: idx + 1 < 6 ? 'SUCCEEDED' : 'ACTIVE',
      totalStakeRaw: '500',
      updatedAt: nowSec + 2,
    })),
  );
  let skewRoundCalls = 0;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 6 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => {
    skewRoundCalls += 1;
    return makeRound(1);
  });
  const skewEnv = { DB: dbSkew, A9_NETWORK: 'testnet', TONCENTER_API_BASE: `https://skew-${Date.now()}.invalid/api/v2`, A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'e7'.repeat(32) };
  const skewRes = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), skewEnv);
  assert.equal(skewRes.status, 200);
  assert.equal(skewRoundCalls, 0, '+2s D1 updated_at must not penetrate cache');
});

test('Cron isolates historical round failures to still settle previous/current rounds, and preserves retry on current failure', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  const rc = '0:' + 'e8'.repeat(32);
  const base = `https://cron-isolate-${Date.now()}.invalid/api/v2`;
  let failRoundId = 1;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 6 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => {
    if (id === failRoundId) throw new Error(`RPC error on round ${id}`);
    return makeRound(id < 6 ? 2 : 1, { qualifiedCandles: id === 5 ? 9 : 8 });
  });

  const env = { DB: db, A9_NETWORK: 'testnet', TONCENTER_API_BASE: base, A9_ROUND_CONTROLLER_ADDRESS: rc };
  await worker.scheduled({}, env);

  const cachedIds = (await db.prepare('SELECT round_id FROM rounds_cache ORDER BY round_id').all()).results.map((r) => Number(r.round_id));
  assert.deepEqual(cachedIds, [2, 3, 4, 5, 6], 'historical round #1 failure must not block rounds 5 and 6');

  failRoundId = -1;
  const missing = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds/1`), env);
  assert.equal(missing.status, 200, 'a previously skipped round must be read on demand');
  assert.equal((await missing.json()).data.roundId, 1);

  // 当前轮 #6 读取失败时，不得写入缺当前轮的内存缓存，且后续读取可重试
  const base2 = `https://cron-cur-fail-${Date.now()}.invalid/api/v2`;
  const env2 = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: base2, A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'e9'.repeat(32) };
  failRoundId = 6;
  await worker.scheduled({}, env2);

  // 恢复第 6 轮后再请求 /api/rounds，必须触发真实重读而非命中残缺缓存
  let recoveredCalls = 0;
  failRoundId = -1;
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => {
    recoveredCalls += 1;
    return makeRound(id < 6 ? 2 : 1, { totalStakeRaw: '777' });
  });
  const retried = await (await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env2)).json();
  assert.equal(recoveredCalls, 6, 'failed current round in Cron must leave cache retryable');
  assert.equal(retried.data[5].roundId, 6);
  assert.equal(retried.data[5].totalAcceptedStakeRaw, '777');
});

test('admin prediction settle extra historical round does not pollute or reorder public rounds cache', async (t) => {
  const rc = '0:' + 'ea'.repeat(32);
  const base = `https://settle-order-${Date.now()}.invalid/api/v2`;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 10 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => makeRound(id === 10 ? 2 : 2, { totalStakeRaw: String(id) }));

  const env = {
    A9_NETWORK: 'testnet',
    TONCENTER_API_BASE: base,
    A9_ROUND_CONTROLLER_ADDRESS: rc,
    A9_ADMIN_TOKEN: 'settle-order-admin-token-123456',
  };

  // 先预热公共缓存（最近 6 轮 5..10）
  const before = await (await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env)).json();
  assert.deepEqual(before.data.map((r) => r.roundId), [5, 6, 7, 8, 9, 10]);

  // 管理请求结算不在最近 6 轮的历史第 1 轮（需校验链上已终结且参数一致）
  const settleRes = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/admin/prediction/settle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-a9-admin-token': env.A9_ADMIN_TOKEN },
    body: JSON.stringify({ roundId: 1, passed: true, actualQualified: 8 }),
  }), env);
  assert.equal(settleRes.status, 200);

  // 普通公开 /api/rounds 必须维持原升序与范围，不能把第 1 轮挂到数组末尾
  const after = await (await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env)).json();
  assert.deepEqual(after.data.map((r) => r.roundId), [5, 6, 7, 8, 9, 10]);
});

test('late chain reads cannot replace a newer D1 round snapshot, even within one second', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  const started = deferred();
  const release = deferred();
  let calls = 0;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 1 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => {
    calls += 1;
    if (calls === 1) {
      started.resolve();
      await release.promise;
      return makeRound(1, { totalStakeRaw: '111' });
    }
    return makeRound(1, { totalStakeRaw: '222' });
  });
  const env = { DB: db, A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://d1-cas-race.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'a1'.repeat(32) };
  const oldRequest = worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env);
  await started.promise;
  try {
    await worker.scheduled({}, env);
    assert.equal((await db.prepare('SELECT total_stake_raw FROM rounds_cache WHERE round_id = 1').first()).total_stake_raw, '222');
  } finally {
    release.resolve();
    await oldRequest;
  }
  assert.equal((await db.prepare('SELECT total_stake_raw FROM rounds_cache WHERE round_id = 1').first()).total_stake_raw, '222');
});

test('requesting an old terminal round refreshes an expired snapshot without fetching every old round', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = Math.floor(Date.now() / 1000);
  await seedRoundsCache(db, Array.from({ length: 12 }, (_, i) => ({
    roundId: i + 1, status: i === 11 ? 'ACTIVE' : 'SUCCEEDED', totalStakeRaw: '111', updatedAt: nowSec - 3600,
  })));
  const fetched = [];
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 12 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => {
    fetched.push(id);
    return makeRound(id === 12 ? 1 : 2, { totalStakeRaw: '999' });
  });
  const env = { DB: db, A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://historical-recheck.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'a2'.repeat(32) };
  const res = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds/1`), env);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).data.totalAcceptedStakeRaw, '999');
  assert.ok(fetched.includes(1));
  assert.ok(!fetched.includes(2));
  const again = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds/1`), env);
  assert.equal((await again.json()).data.totalAcceptedStakeRaw, '999');
  assert.equal(fetched.filter((id) => id === 1).length, 1, 'fresh history is shared by subsequent requests');
});

test('an uncached historical detail does not expand the shared round list', async (t) => {
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 10 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => makeRound(id === 10 ? 1 : 2));
  const env = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://historical-list-bound.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'a8'.repeat(32) };
  const list = () => worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), env);
  const before = await (await list()).json();
  assert.deepEqual(before.data.map((item) => item.roundId), [5, 6, 7, 8, 9, 10]);
  const detail = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds/1`), env);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).data.roundId, 1);
  const after = await (await list()).json();
  assert.deepEqual(after.data.map((item) => item.roundId), [5, 6, 7, 8, 9, 10]);
});

test('D1 conditional writes protect an existing row across separate cache namespaces', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  const now = Math.floor(Date.now() / 1000);
  t.mock.method(Date, 'now', () => now * 1000);
  await seedRoundsCache(db, [{ roundId: 1, status: 'ACTIVE', totalStakeRaw: '100', updatedAt: now - 30 }]);
  const started = deferred();
  const release = deferred();
  let calls = 0;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 1 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => {
    calls += 1;
    if (calls === 1) { started.resolve(); await release.promise; return makeRound(1, { totalStakeRaw: '111' }); }
    return makeRound(1, { totalStakeRaw: '222' });
  });
  const base = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://separate-cache-cas.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'a4'.repeat(32) };
  const slow = worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), { ...base, DB: { ...db } });
  await started.promise;
  try {
    const fast = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), { ...base, DB: { ...db } });
    assert.equal((await fast.json()).data[0].totalAcceptedStakeRaw, '222');
  } finally {
    release.resolve();
    await slow;
  }
  assert.equal((await db.prepare('SELECT total_stake_raw FROM rounds_cache WHERE round_id = 1').first()).total_stake_raw, '222');
});

test('expired historical detail fails closed if its chain refresh fails', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  const now = Math.floor(Date.now() / 1000);
  await seedRoundsCache(db, Array.from({ length: 8 }, (_, i) => ({
    roundId: i + 1, status: i === 7 ? 'ACTIVE' : 'SUCCEEDED', totalStakeRaw: '111', updatedAt: now - 3600,
  })));
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 8 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => {
    if (id === 1) throw new Error('fixture historical RPC unavailable');
    return makeRound(id === 8 ? 1 : 2);
  });
  const env = { DB: db, A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://historical-failure.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'a6'.repeat(32) };
  const res = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds/1`), env);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal((await res.json()).error.code, 'CHAIN_UNAVAILABLE');
});

test('ticket previews refresh expired historical rounds and become unavailable on failure', async (t) => {
  const db = createSqliteD1(MIGRATIONS);
  const now = Math.floor(Date.now() / 1000);
  await seedRoundsCache(db, Array.from({ length: 8 }, (_, i) => ({
    roundId: i + 1, status: i === 7 ? 'ACTIVE' : 'SUCCEEDED', totalStakeRaw: '111', updatedAt: now - 3600,
  })));
  let failHistorical = false;
  // Match the validated v17 portfolio shape. A missing tranche or flag is
  // independently tested as unknown in claim-portfolio.test.mjs.
  const ticket = { roundId:1, amountRaw:'100', earlyAmountRaw:'100', lateAmountRaw:'0',
    principalDone:false, immediateClaimed:false, lockedClaimedRaw:'0', exited:false, forfeited:false, pending:false };
  const calls = [];
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 8 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => {
    calls.push(id);
    if (id === 1 && failHistorical) throw new Error('historical RPC unavailable');
    return makeRound(id === 8 ? 1 : 2, { totalStakeRaw: '1000' });
  });
  t.mock.method(TonCenterClient.prototype, 'fetchUserPortfolio', async () => ({
    onchainAvailable: true, ticketsAvailable: true, balanceAvailable: false, a9BalanceRaw: null,
    tickets: [ticket],
  }));
  const env = { DB: db, A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://ticket-history.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'a7'.repeat(32) };
  const url = `${TEST_APP_ORIGIN}/api/user/${encodeURIComponent('0:' + 'ab'.repeat(32))}?fromRound=1&toRound=1`;
  const first = await (await worker.fetch(new Request(url), env)).json();
  assert.ok(calls.includes(1));
  assert.equal(TonCenterClient.prototype.fetchUserPortfolio.mock.calls[0].arguments[1].strictV17, true);
  assert.equal(first.data.tickets[0].totalRewardRaw, '70000000000000000');
  failHistorical = true;
  const second = await (await worker.fetch(new Request(url), env)).json();
  assert.equal(second.data.ticketsAvailable, false);
  assert.equal(second.data.claimableRaw, null);
  failHistorical = false;
  t.mock.method(TonCenterClient.prototype, 'fetchUserPortfolio', async () => ({
    onchainAvailable: false, ticketsAvailable: true, balanceAvailable: false, a9BalanceRaw: null,
    tickets: [ticket],
  }));
  const partial = await (await worker.fetch(new Request(url, { headers: { 'cache-control': 'no-store' } }), env)).json();
  assert.equal(partial.data.tickets[0].totalRewardRaw, '70000000000000000');
});

test('Cron processes critical rounds before waiting on a slow historical read', async (t) => {
  const blocked = deferred();
  const release = deferred();
  const handled = [];
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 6 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_rc, id) => {
    if (id === 1) { blocked.resolve(); await release.promise; }
    return makeRound(id === 6 ? 1 : 2);
  });
  t.mock.method(TelegramBroadcaster.prototype, 'processRoundSnapshot', async ({ roundId }) => { handled.push(roundId); });
  const env = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://priority-rounds.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'a3'.repeat(32) };
  const cron = worker.scheduled({}, env);
  try {
    await blocked.promise;
    assert.deepEqual(handled, [5, 6]);
  } finally {
    release.resolve();
    await cron;
  }
});

test('a partial final round cannot become a fresh zero in D1 and is recoverable on the next read', async t => {
  let missing;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({currentRoundId:1}));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => makeRound(3, missing));
  for (const key of ['totalStakeRaw','qualifiedCandles']) {
    const db = createSqliteD1(MIGRATIONS);
    const env = { DB:db, A9_NETWORK:'testnet', A9_ROUND_CONTROLLER_ADDRESS:'0:' + 'a3'.repeat(32),
      TONCENTER_API_BASE:'https://partial-' + key + '.invalid/api/v2' };
    const get = () => worker.fetch(new Request(TEST_APP_ORIGIN+'/api/rounds'),env);
    missing = {[key]:null};
    const degraded = await get();
    assert.equal(degraded.status,200);
    const field = key === 'totalStakeRaw' ? 'totalAcceptedStakeRaw' : key;
    assert.equal((await degraded.json()).data[0][field],null);
    const cached = () => db.prepare('SELECT total_stake_raw, qualified_candles FROM rounds_cache WHERE round_id=1').first();
    assert.equal(await cached(),null);
    missing = {totalStakeRaw:'0',earlyStakeRaw:'0',totalWeightRaw:'0',qualifiedCandles:0,stakeCount:0};
    const verified = await get();
    assert.equal(verified.status,200);
    assert.equal((await verified.json()).data[0][field],field === 'qualifiedCandles' ? 0 : '0');
    const row = await cached();
    assert.equal(row.total_stake_raw,'0');
    assert.equal(row.qualified_candles,0);
  }
});
