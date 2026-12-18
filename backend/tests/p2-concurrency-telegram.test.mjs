import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter, createIdempotencyRunner } from '../src/api.mjs';
import { D1IdentityStore, MemoryIdentityStore, signTelegramInitData } from '../src/auth.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { SocialStore } from '../src/social-store.mjs';
import { TelegramBroadcaster, D1BroadcastLog, MemoryBroadcastLog } from '../src/tg-broadcaster.mjs';
import { buildReadiness } from '../src/readiness.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import worker from '../src/cf-worker.mjs';
import { checkUptime } from './helpers/ops/external-uptime-check.mjs';
import { createMigratedSqliteD1, createSqliteD1, FRESH_SCHEMA, TEST_BOT_TOKEN, TEST_APP_ORIGIN, makeV5R1Wallet, proveWalletSession } from './helpers/test-env.mjs';

const NOW = 1700000000, TEAM = '0:' + '44'.repeat(32);
const quiet = { error() {}, log() {} };
const env = { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17', A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
  A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_PILOT_MODE: 'public', A9_CARD_MARKET_ENABLED: '1', A9_TG_WEBHOOK_SECRET: 'fixture-secret' };
const stateStore = { getTiming: () => ({}), getProtocolState: () => ({ currentRoundId: 0 }), listRounds: () => [] };
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

async function listingFixture() {
  const db = createSqliteD1(FRESH_SCHEMA), identityStore = new D1IdentityStore({ db }), wallet = await makeV5R1Wallet();
  const engine = new D1QuestCardEngine({ db, teamWalletAddress: TEAM });
  const route = () => createApiRouter({ env, stateStore, identityStore, questCardEngine: engine });
  const a = route(), b = route(), headers = await proveWalletSession(a, wallet, { nowSec: NOW });
  const cards = [];
  for (let i = 0; i < 2; i++) cards.push(await engine.mintCard({ userId: wallet.address, walletAddress: wallet.address, tier: 'T2' }, NOW));
  const request = (router, card = cards[0]) => router({ method: 'POST', pathname: '/api/market/listings', nowSec: NOW + 1,
    headers: { ...headers, 'x-idempotency-key': 'same-listing-key' }, body: { cardId: card.cardId, askA9Raw: '100000000000' } });
  return { db, engine, a, b, cards, request };
}

test('P2-6: two D1 routers atomically claim one key before listing either card; same payload waits and different payload conflicts', async () => {
  const f = await listingFixture(), entered = deferred(), resume = deferred();
  const create = f.engine.createListing.bind(f.engine); let calls = 0;
  f.engine.createListing = async (...args) => { calls++; entered.resolve(); await resume.promise; return create(...args); };
  const first = f.request(f.a); await entered.promise;
  try {
    const conflict = await f.request(f.b, f.cards[1]);
    assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
    const waiting = await f.request(f.b);
    assert.equal(waiting.status, 409); assert.equal(waiting.body.error.code, 'IN_PROGRESS');
    assert.equal(calls, 1);
  } finally { resume.resolve(); }
  const result = await first; assert.equal(result.status, 200);
  assert.deepEqual((await f.request(f.b)).body, result.body);
  assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM quest_card_listings').first()).n, 1);
});

test('P2-6: thrown business failure releases the placeholder; a retry can execute and cache success', async () => {
  const f = await listingFixture(), create = f.engine.createListing.bind(f.engine); let calls = 0;
  f.engine.createListing = (...args) => { if (++calls === 1) throw new Error('fixture failure'); return create(...args); };
  assert.equal((await f.request(f.a)).status, 500);
  assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM api_idempotency_keys WHERE status_code=0').first()).n, 0);
  assert.equal((await f.request(f.b)).status, 200); assert.equal(calls, 2);
});

for (const kind of ['memory','sqlite']) {
test(`P2-6 ${kind}: non-2xx releases its claim and successful response is replayed without executing again`, async () => {
  const db = kind === 'sqlite' ? createSqliteD1(FRESH_SCHEMA) : null, run = createIdempotencyRunner(db); let calls = 0;
  const args = { scope: 'fixture', userId: 'u', headers: { 'x-idempotency-key': 'retry-key' }, payload: { a: 1 }, nowSec: NOW,
    run: async () => { calls++; return calls === 1 ? { status: 503, body: { ok: false } } : { status: 201, body: { ok: true, data: 'once' } }; } };
  assert.equal((await run(args)).status, 503);
  assert.equal((await run(args)).status, 201); assert.equal((await run(args)).status, 201); assert.equal(calls, 2);
});
}

test('P2-6: response persistence failure keeps the successful business reserved rather than executing it twice', async () => {
  const db = createSqliteD1(FRESH_SCHEMA), prepare = db.prepare.bind(db); let calls = 0;
  db.prepare = (sql) => { if (sql.startsWith('UPDATE api_idempotency_keys SET status_code')) throw new Error('database temporarily unavailable'); return prepare(sql); };
  const run = createIdempotencyRunner(db), args = { scope: 'fixture', userId: 'u', headers: { 'x-idempotency-key': 'once-key' },
    payload: {}, nowSec: NOW, run: async () => { calls++; return { status: 200, body: { ok: true } }; } };
  await assert.rejects(run(args));
  assert.equal((await run(args)).body.error.code, 'IN_PROGRESS'); assert.equal(calls, 1);
});

function readiness(overrides = {}) {
  return buildReadiness({ env: { A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17', A9_REQUIRE_RUNNER_HEARTBEAT: '1' },
    ps: { dataAvailable: true, currentRoundId: 0, syncedAt: NOW * 1000 }, dbOk: true, dbBound: true, nowSec: NOW, ...overrides });
}
function uptimeFixture(checks = readiness(), heartbeats = []) {
  return { health: { alive: true, ready: checks.ready, version: '17.3.0', checks: { ...checks, runnerHeartbeats: heartbeats } },
    config: { network: checks.network, protocolVersion: checks.protocolVersion, syncedAt: NOW * 1000,
      poolState: { dataAvailable: true, currentRoundId: checks.chain.state === 'NO_ROUND' ? 0 : 1 } } };
}
async function probe(fixture) {
  return checkUptime({ baseUrl: 'https://fixture.invalid', nowSec: NOW,
    fetchImpl: async (url) => Response.json({ ok: true, data: url.endsWith('/api/health') ? fixture.health : fixture.config }) });
}
test('P2-8: external probe rejects wrong protocol/network, empty or stale chain data and missing funds heartbeat; verified unopened round is valid', async () => {
  assert.equal((await probe(uptimeFixture())).ok, true);
  for (const mutate of [
    (f) => { f.config.protocolVersion = 'wrong-version'; }, (f) => { f.config.network = 'testnet'; },
    (f) => { f.config.poolState.dataAvailable = false; }, (f) => { f.config.syncedAt = null; },
    (f) => { f.config.syncedAt -= 61000; }, (f) => { f.health.checks.chain.state = 'AVAILABLE'; },
    (f) => { f.health.checks.phase = 'funds'; f.health.checks.runner.required = true; f.health.checks.runner.status = 'READY'; },
  ]) { const f = uptimeFixture(); mutate(f); await assert.rejects(probe(f)); }
  const funds = readiness({ env: { A9_NETWORK: 'mainnet', A9_PRESALE_OPEN: '1', A9_REQUIRE_RUNNER_HEARTBEAT: '1' } });
  assert.equal(funds.ready, false); assert.ok(funds.reasons.includes('RUNNER_UNAVAILABLE'));
  assert.equal(readiness({ chainError: true }).ready, false);
  assert.equal(readiness({ env: { A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v16' } }).ready, false);
  const fundsEnv = { A9_NETWORK: 'mainnet', A9_PRESALE_OPEN: '1', A9_REQUIRE_RUNNER_HEARTBEAT: '1' };
  const heartbeat = { role: 'payout_daemon', network: 'mainnet', lastSeenAt: NOW - 5,
    meta: { status: 'ok', executeLive: true, queue: { oldestOpenPayoutAgeSec: 0, oldestPendingConfirmAgeSec: 0 } } };
  const healthyFunds = readiness({ env: fundsEnv, heartbeats: [heartbeat] });
  assert.equal((await probe(uptimeFixture(healthyFunds, [heartbeat]))).ok, true);
  for (const bad of [{ ...heartbeat, network: 'testnet' }, { ...heartbeat, lastSeenAt: NOW - 999 },
    { ...heartbeat, meta: { status: 'invalid' } }, { ...heartbeat, meta: { status: 'ok', executeLive: false } }]) {
    assert.equal(readiness({ env: fundsEnv, heartbeats: [bad] }).ready, false);
  }
});

test('cold Worker loads an existing round with an empty D1 round cache', async (t) => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const now = Math.floor(Date.now() / 1000);
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 1 }));
  t.mock.method(TonCenterClient.prototype, 'fetchJettonMasterState', async () => ({ adminRenounced: true }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => ({
    status: 1, targetPriceUsdE8: '130000', twap24hUsdE8: '100000',
    stakeOpenAt: now - 60, stakeCloseAt: now + 3600, settledAt: 0,
    totalStakeRaw: '0', earlyStakeRaw: '0', totalWeightRaw: '0', rewardBudgetRaw: '0',
  }));
  const response = await worker.fetch(new Request('https://fixture.invalid/api/rounds'), {
    DB: db, A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'cd'.repeat(32),
    A9_JETTON_MASTER_ADDRESS: TEAM, A9_TEAM_WALLET_ADDRESS: TEAM,
    A9_PRESALE_HOT_WALLET_ADDRESS: TEAM,
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_TON_PROOF_DOMAINS: 'app.a9.lat',
    A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    TONCENTER_API_BASE: 'https://cold-round-test.invalid/api/v2',
  });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.data[0].roundId, 1);
});

test('public chain snapshot shares one cold refresh across concurrent config and rounds reads', async (t) => {
  const rc = '0:' + 'd1'.repeat(32);
  const tonCenterBase = `https://concurrent-chain-${Date.now()}.invalid/api/v2`;
  const release = deferred();
  let protocolCalls = 0;
  let roundCalls = 0;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => {
    protocolCalls += 1;
    await release.promise;
    return {
      currentRoundId: 6,
      successCount: 0,
      poolRemainingRaw: '7000000000000000000',
      carryRaw: '0',
      teamPoolRemainingRaw: '1200000000000000000',
      teamCarryRaw: '0',
      lastSuccessAt: 0,
      endAt: 0,
      activeLockedRounds: 0,
    };
  });
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_address, roundId) => {
    roundCalls += 1;
    return {
      status: 1,
      targetPriceUsdE8: '130000',
      twap24hUsdE8: '100000',
      stakeOpenAt: 100,
      stakeCloseAt: 200,
      settledAt: 0,
      totalStakeRaw: '0',
      earlyStakeRaw: '0',
      totalWeightRaw: '0',
      rewardBudgetRaw: '0',
      qualifiedCandles: 0,
      candleHash: '0x0',
      immediateBps: 2000,
      vestingSeconds: 1209600,
      earlyWindowSeconds: 21600,
      lockedTotalRaw: '0',
      stakeCount: 0,
      roundId,
    };
  });

  const env = {
    A9_NETWORK: 'testnet',
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
    A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    A9_TON_PROOF_DOMAINS: 'app.a9.lat',
    TONCENTER_API_BASE: tonCenterBase,
    A9_ROUND_CONTROLLER_ADDRESS: rc,
  };
  const request = (path) => new Request(`${TEST_APP_ORIGIN}${path}`);
  const first = worker.fetch(request('/api/config'), env);
  for (let i = 0; i < 20 && protocolCalls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(protocolCalls, 1, 'the first public read should own the cold refresh');
  const second = worker.fetch(request('/api/rounds'), env);
  release.resolve();
  const [configResponse, roundsResponse] = await Promise.all([first, second]);
  assert.equal(configResponse.status, 200);
  assert.equal(roundsResponse.status, 200);
  assert.equal(protocolCalls, 1);
  assert.equal(roundCalls, 6);
});

test('expired public snapshots reuse terminal rounds and refresh the active round', async (t) => {
  const rc = '0:' + 'd2'.repeat(32);
  const tonCenterBase = `https://terminal-chain-${Date.now()}.invalid/api/v2`;
  let nowMs = Date.now();
  let protocolCalls = 0;
  let roundCalls = 0;
  t.mock.method(Date, 'now', () => nowMs);
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => {
    protocolCalls += 1;
    return {
      currentRoundId: 6,
      successCount: 5,
      poolRemainingRaw: '7000000000000000000',
      carryRaw: '0',
      teamPoolRemainingRaw: '1200000000000000000',
      teamCarryRaw: '0',
      lastSuccessAt: 100,
      endAt: 0,
      activeLockedRounds: 0,
    };
  });
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_address, roundId) => {
    roundCalls += 1;
    return {
      status: roundId < 6 ? 2 : 1,
      targetPriceUsdE8: '130000',
      twap24hUsdE8: '100000',
      stakeOpenAt: 100,
      stakeCloseAt: 200,
      settledAt: roundId < 6 ? 150 : 0,
      totalStakeRaw: '0',
      earlyStakeRaw: '0',
      totalWeightRaw: '0',
      rewardBudgetRaw: '0',
      qualifiedCandles: 0,
      candleHash: '0x0',
      immediateBps: 2000,
      vestingSeconds: 1209600,
      earlyWindowSeconds: 21600,
      lockedTotalRaw: '0',
      stakeCount: 0,
      roundId,
    };
  });

  const env = {
    A9_NETWORK: 'testnet',
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
    A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    A9_TON_PROOF_DOMAINS: 'app.a9.lat',
    TONCENTER_API_BASE: tonCenterBase,
    A9_ROUND_CONTROLLER_ADDRESS: rc,
  };
  const request = () => new Request(`${TEST_APP_ORIGIN}/api/rounds`);
  assert.equal((await worker.fetch(request(), env)).status, 200);
  assert.equal(protocolCalls, 1);
  assert.equal(roundCalls, 6);

  nowMs += 16_000;
  assert.equal((await worker.fetch(request(), env)).status, 200);
  assert.equal(protocolCalls, 2);
  assert.equal(roundCalls, 7, 'only the active round should be read after the cache expires');
});

test('terminal rounds are rechecked after 60 seconds without refreshing their D1 timestamps on reuse', async (t) => {
  const db = createSqliteD1(FRESH_SCHEMA);
  let nowMs = Date.now();
  const firstSec = Math.floor(nowMs / 1000);
  const calls = [];
  t.mock.method(Date, 'now', () => nowMs);
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 6 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_address, roundId) => {
    calls.push(roundId);
    return {
      status: roundId < 6 ? 2 : 1, targetPriceUsdE8: '130000', twap24hUsdE8: '100000',
      stakeOpenAt: 100, stakeCloseAt: 200, settledAt: roundId < 6 ? 150 : 0,
      totalStakeRaw: nowMs - firstSec * 1000 > 60_000 ? '99' : '100',
      earlyStakeRaw: '0', totalWeightRaw: '100', rewardBudgetRaw: '0',
      qualifiedCandles: 0, candleHash: '0x0', immediateBps: 2000,
      vestingSeconds: 1209600, earlyWindowSeconds: 21600, lockedTotalRaw: '0', stakeCount: 0,
    };
  });
  const workerEnv = {
    DB: db, A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
    A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN, A9_TON_PROOF_DOMAINS: 'app.a9.lat',
    TONCENTER_API_BASE: `https://bounded-terminal-${firstSec}.invalid/api/v2`,
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'd3'.repeat(32),
  };
  const request = () => worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), workerEnv);
  assert.equal((await request()).status, 200);
  assert.equal(calls.length, 6);
  nowMs += 16_000;
  assert.equal((await request()).status, 200);
  assert.deepEqual(calls.slice(6), [6]);
  const timestamps = (await db.prepare('SELECT round_id, updated_at FROM rounds_cache ORDER BY round_id').all()).results;
  assert.equal(Number(timestamps[0].updated_at), firstSec);
  assert.equal(Number(timestamps[5].updated_at), firstSec + 16);
  nowMs += 46_000;
  const response = await request();
  assert.equal(response.status, 200);
  assert.deepEqual(calls.slice(7).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  const payload = await response.json();
  assert.equal(payload.data[0].totalAcceptedStakeRaw, '99');
});

test('scheduled round sync prioritizes critical rounds, bounds reads and keeps output ordered', async (t) => {
  const release = deferred();
  const firstBatch = deferred();
  const started = [];
  let active = 0;
  let maximum = 0;
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 6 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_address, roundId) => {
    started.push(roundId);
    active += 1;
    maximum = Math.max(maximum, active);
    if (started.length === 2) firstBatch.resolve();
    await release.promise;
    active -= 1;
    return { status: 1, targetPriceUsdE8: '130000', twap24hUsdE8: '100000',
      stakeOpenAt: 100, stakeCloseAt: 200, totalStakeRaw: '0', earlyStakeRaw: '0',
      rewardBudgetRaw: '0', qualifiedCandles: 0 };
  });
  const workerEnv = { A9_NETWORK: 'testnet', TONCENTER_API_BASE: `https://cron-parallel-${Date.now()}.invalid/api/v2`,
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'd4'.repeat(32) };
  const work = worker.scheduled({}, workerEnv);
  try {
    await Promise.race([firstBatch.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('round reads did not run concurrently')), 1000))]);
    assert.deepEqual(started, [5, 6]);
  } finally {
    release.resolve();
  }
  await work;
  assert.equal(maximum, 3);
  assert.deepEqual(started, [5, 6, 1, 2, 3, 4]);
  const response = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), workerEnv);
  const payload = await response.json();
  assert.deepEqual(payload.data.map((round) => round.roundId), [1, 2, 3, 4, 5, 6]);
});

test('older terminal D1 history beyond the newest six rounds is reused without amplifying chain reads', async (t) => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const now = Math.floor(Date.now() / 1000);
  for (let id = 1; id <= 8; id += 1) {
    await db.prepare(`INSERT INTO rounds_cache (round_id, status, target_price_usd_e8, twap_24h_usd_e8,
      stake_open_at, stake_close_at, total_stake_raw, updated_at) VALUES (?, ?, '130000', '100000', 100, 200, ?, ?)`)
      .bind(id, id === 8 ? 'ACTIVE' : 'SUCCEEDED', String(id * 100), now - 61).run();
  }
  const calls = [];
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 8 }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async (_address, id) => {
    calls.push(id);
    return { status: id === 8 ? 1 : 2, targetPriceUsdE8: '130000', twap24hUsdE8: '100000',
      stakeOpenAt: 100, stakeCloseAt: 200, totalStakeRaw: String(id), earlyStakeRaw: '0',
      rewardBudgetRaw: '0', qualifiedCandles: 0 };
  });
  const workerEnv = { DB: db, A9_NETWORK: 'testnet', TONCENTER_API_BASE: `https://old-history-${now}.invalid/api/v2`,
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'd5'.repeat(32) };
  const response = await worker.fetch(new Request(`${TEST_APP_ORIGIN}/api/rounds`), workerEnv);
  assert.equal(response.status, 200);
  assert.deepEqual(calls.sort((a, b) => a - b), [3, 4, 5, 6, 7, 8]);
  const payload = await response.json();
  assert.deepEqual(payload.data.map((round) => round.roundId), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(payload.data[0].totalAcceptedStakeRaw, null, 'expired historical totals must not appear current');
  assert.equal(payload.data[0].snapshotStale, true);
  assert.equal(payload.data[2].totalAcceptedStakeRaw, '3', 'recent six rounds refresh on-chain after TTL');
});

test('P2-8: actual Worker reports alive but HTTP 503 and ok=false on unavailable chain or wrong protocol', async (t) => {
  const db = await createMigratedSqliteD1();
  t.mock.method(TonCenterClient.prototype, 'fetchJettonMasterState', async () => ({ adminRenounced: true }));
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 0, poolRemainingRaw: '1', successCount: 0 }));
  const args = { DB: db, A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17', A9_ROUND_CONTROLLER_ADDRESS: '0:' + 'ab'.repeat(32),
    A9_JETTON_MASTER_ADDRESS: TEAM, A9_TEAM_WALLET_ADDRESS: TEAM, A9_PRESALE_HOT_WALLET_ADDRESS: TEAM,
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_TON_PROOF_DOMAINS: 'app.a9.lat', A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    TONCENTER_API_BASE: 'https://health-fixture.invalid/api/v2' };
  const healthy = await worker.fetch(new Request('https://fixture.invalid/api/health'), args);
  assert.equal(healthy.status, 200); assert.equal((await healthy.json()).data.checks.chain.state, 'NO_ROUND');
  const wrong = await worker.fetch(new Request('https://fixture.invalid/api/health'), { ...args, A9_PROTOCOL_VERSION: 'v16' });
  assert.equal(wrong.status, 503); assert.equal((await wrong.json()).ok, false);
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => { throw new Error('RPC failed'); });
  const bad = await worker.fetch(new Request('https://fixture.invalid/api/health'), { ...args, A9_ROUND_CONTROLLER_ADDRESS: TEAM });
  const body = await bad.json(); assert.equal(bad.status, 503); assert.equal(body.ok, false); assert.equal(body.data.alive, true);
});

for (const kind of ['memory','sqlite']) {
test(`P2-9 ${kind}: new wallet links only signed Telegram identity, then saves alerts and verifies captain admin membership`, async () => {
  const identityStore = kind === 'sqlite' ? new D1IdentityStore({ db: createSqliteD1(FRESH_SCHEMA) }) : new MemoryIdentityStore();
  const socialStore = new SocialStore(), wallet = await makeV5R1Wallet(); let verifiedId;
  const route = createApiRouter({ env, stateStore, identityStore, socialStore, telegramGroupVerifier: async ({ telegramUserId }) => {
    verifiedId = telegramUserId; return { botInGroup: true, operatorIsAdmin: true, chatId: '-100123', tgMemberCount: 100 };
  } });
  const headers = await proveWalletSession(route, wallet, { nowSec: NOW });
  const link = (body, hdr = headers) => route({ method: 'POST', pathname: '/api/me/telegram', headers: hdr, body, nowSec: NOW });
  assert.equal(await identityStore.getTelegramUserIdByWallet(wallet.address), null);
  assert.notEqual((await link({ telegramUserId: '123' })).status, 200);
  const initData = await signTelegramInitData({ auth_date: NOW, user: { id: 123, first_name: 'fixture' } }, TEST_BOT_TOKEN);
  assert.notEqual((await link({ initData }, { origin: TEST_APP_ORIGIN })).status, 200);
  assert.notEqual((await link({ initData: initData.replace('123','999') })).status, 200);
  const expired = await signTelegramInitData({ auth_date: NOW - 90000, user: { id: 123 } }, TEST_BOT_TOKEN);
  assert.notEqual((await link({ initData: expired })).status, 200);
  assert.equal((await link({ initData, telegramUserId: '999' })).body.data.tgUserId, '123');
  assert.equal((await link({ initData })).status, 200);
  const pref = await route({ method: 'POST', pathname: '/api/me/notifications', headers, nowSec: NOW, body: { settlementPush: false } });
  assert.equal(pref.status, 200); assert.equal(pref.body.data.settlementPush, false);
  await socialStore.createOrBindTeamGroup({ teamId: 'T-fixture', captainWallet: wallet.address, tgGroupHandle: '@fixture_group' }, NOW);
  const group = await route({ method: 'POST', pathname: '/api/team/verify-tg', headers, nowSec: NOW,
    body: { teamId: 'T-fixture', captainWallet: wallet.address, telegramUserId: '999' } });
  assert.equal(group.status, 200); assert.equal(verifiedId, '123');
  const other = await makeV5R1Wallet(), otherHeaders = await proveWalletSession(route, other, { nowSec: NOW });
  assert.equal((await link({ initData }, otherHeaders)).body.error.code, 'TELEGRAM_LINK_CONFLICT');
  assert.equal(await identityStore.getTelegramUserIdByWallet(other.address), null);
  assert.equal((await identityStore.getBinding('123', NOW, { promotePending: false })).walletKey, wallet.address);
});

test(`P2-10 ${kind}: webhook reply failure and handler exception release claims; same update can recover and then deduplicate`, async () => {
  const identityStore = kind === 'sqlite' ? new D1IdentityStore({ db: createSqliteD1(FRESH_SCHEMA) }) : new MemoryIdentityStore();
  let fail = true, calls = 0;
  const broadcaster = new TelegramBroadcaster({ botToken: 'fixture', logger: quiet, fetchImpl: async () => {
    calls++; return Response.json(fail ? { ok: false } : { ok: true, result: { message_id: 1 } }, { status: fail ? 503 : 200 });
  } });
  const reply = broadcaster.sendBotReply.bind(broadcaster);
  broadcaster.sendBotReply = async (args) => {
    if (fail === 'throw') { calls++; throw new Error('handler failed'); }
    return reply(args);
  };
  const route = createApiRouter({ env, stateStore, identityStore, broadcaster });
  const send = (id) => route({ method: 'POST', pathname: '/api/telegram/webhook', nowSec: NOW,
    headers: { 'x-telegram-bot-api-secret-token': 'fixture-secret' },
    body: { update_id: id, message: { text: '/help', chat: { id: 123 }, from: { id: 123 } } } });
  assert.equal((await send(1)).status, 503); fail = false;
  assert.equal((await send(1)).body.data.replied, true);
  assert.equal((await send(1)).body.data.duplicate, true); assert.equal(calls, 2);
  fail = 'throw'; assert.equal((await send(2)).status, 500); fail = false;
  assert.equal((await send(2)).body.data.replied, true); assert.equal(calls, 4);
});

test(`P2-10 ${kind}: per-target outbox survives broadcaster restart and retries only failed chat after the original event ends`, async () => {
  const db = kind === 'sqlite' ? createSqliteD1(FRESH_SCHEMA) : null;
  const log = db ? new D1BroadcastLog({ db }) : new MemoryBroadcastLog(), counts = {}; let fail = true;
  const make = () => new TelegramBroadcaster({ enabled: true, botToken: 'fixture', dedupLog: db ? new D1BroadcastLog({ db }) : log,
    delayMs: 0, logger: quiet, fetchImpl: async (_url, init) => {
      const id = JSON.parse(init.body).chat_id; counts[id] = (counts[id] || 0) + 1;
      return Response.json(fail && id === '2' ? { ok: false } : { ok: true, result: { message_id: 1 } }, { status: fail && id === '2' ? 503 : 200 });
    } });
  const first = await make()._broadcastToTargets({ eventKey: 'round-open:1', eventType: 'ROUND_OPEN',
    targets: [1,2,3].map((chatId) => ({ chatId })), buildPayload: async () => ({ text: 'fixture' }), nowSec: NOW });
  assert.equal(first.sentCount, 2); assert.equal(first.pendingTargets, 1);
  fail = false; assert.equal((await make().retryPendingDeliveries({ nowSec: NOW + 60 })).sentCount, 1);
  assert.deepEqual(counts, { 1: 1, 2: 2, 3: 1 });
  assert.equal((await make().retryPendingDeliveries({ nowSec: NOW + 120 })).sentCount, 0);
});
}

test('P2-10: concurrent webhook delivery waits on its lease; an abandoned lease expires without swallowing the update', async () => {
  const db = createSqliteD1(FRESH_SCHEMA), entered = deferred(), resume = deferred(); let calls = 0;
  const route = createApiRouter({ env, stateStore, identityStore: new D1IdentityStore({ db }), broadcaster: { sendBotReply: async () => {
    calls++; entered.resolve(); await resume.promise; return { sent: true };
  } } });
  const request = (id, time = NOW) => route({ method: 'POST', pathname: '/api/telegram/webhook', nowSec: time,
    headers: { 'x-telegram-bot-api-secret-token': 'fixture-secret' }, body: { update_id: id, message: { text: '/help', chat: { id: 123 } } } });
  const first = request(5); await entered.promise;
  try { assert.equal((await request(5)).status, 503); assert.equal(calls, 1); } finally { resume.resolve(); }
  assert.equal((await first).status, 200);
  await db.prepare('INSERT INTO runner_leases(lease_key,owner_id,lease_until,updated_at,lease_epoch) VALUES(?,?,?,?,1)').bind('telegram:webhook:6','dead-worker',NOW+120,NOW).run();
  assert.equal((await request(6, NOW + 1)).status, 503);
  assert.equal((await request(6, NOW + 121)).status, 200);
});

test('P2-10: Cron recovers an old failed target even without a current chain snapshot', async (t) => {
  const db = createSqliteD1(FRESH_SCHEMA), log = new D1BroadcastLog({ db }), now = Math.floor(Date.now() / 1000);
  const key = 'delivery:cron-fixture';
  await log.enqueueDelivery(key, { eventKey: 'old-settlement:1', eventType: 'ROUND_SETTLE', chatId: '123', text: 'fixture' }, now);
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async () => { sends++; return Response.json({ ok: true, result: { message_id: 1 } }); });
  await worker.scheduled({}, { DB: db, A9_NETWORK: 'testnet', A9_BROADCAST_ENABLED: '1', A9_BOT_TOKEN: 'fixture' });
  assert.equal(sends, 1); assert.equal(await log.has(key), true);
  assert.equal((await log.listPendingDeliveries(now, 10)).length, 0);
});

test('P2-10: targets failing for a full day become durable dead letters rather than disappearing during expiry cleanup', async () => {
  const db = createSqliteD1(FRESH_SCHEMA), log = new D1BroadcastLog({ db });
  await log.enqueueDelivery('delivery:dead-fixture', { eventKey: 'old:1', eventType: 'ROUND_OPEN', chatId: '1', text: 'fixture' }, NOW);
  await log.failDelivery('delivery:dead-fixture', { status: 503 }, NOW);
  assert.equal((await log.listPendingDeliveries(NOW + 86401, 10)).length, 0);
  await db.prepare('DELETE FROM api_idempotency_keys WHERE expires_at <= ?').bind(NOW + 86401).run();
  const row = await db.prepare("SELECT status_code,response_json FROM api_idempotency_keys WHERE scope='tg_delivery'").first();
  assert.equal(row.status_code, 410); assert.equal(JSON.parse(row.response_json).lastStatus, 503);
});

test('P1-1 & P2-3: Cron populates syncedAt + adminRenounced so /api/health, /api/config, and /api/admin/health all return 200 within 15s, and terminal review orders do not trigger false 503', async (t) => {
  const db = await createMigratedSqliteD1();
  const rcAddr = '0:' + 'aa'.repeat(32);
  const jmAddr = '0:' + 'bb'.repeat(32);
  const nowSec = Math.floor(Date.now() / 1000);

  // Insert terminal/review orders (DUST_IGNORED, PAYMENT_EXCEPTION, NEEDS_REVIEW) with NO active daemon heartbeat
  await db.prepare(`INSERT INTO presale_orders (order_id, wallet_address, ton_nano, a9_amount_raw, memo, status, created_at, updated_at)
    VALUES ('ord_dust', ?, '1000', '0', 'buy:dust', 'DUST_IGNORED', ?, ?),
           ('ord_exc',  ?, '1000', '0', 'buy:exc',  'PAYMENT_EXCEPTION', ?, ?),
           ('ord_rev',  ?, '1000', '0', 'buy:rev',  'NEEDS_REVIEW', ?, ?)`)
    .bind(TEAM, nowSec - 60, nowSec - 60, TEAM, nowSec - 60, nowSec - 60, TEAM, nowSec - 60, nowSec - 60).run();

  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({
    currentRoundId: 1,
    successCount: 0,
    poolRemainingRaw: '7000000000000000000',
    carryRaw: '0',
    teamPoolRemainingRaw: '1200000000000000000',
    teamCarryRaw: '0',
  }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => ({
    status: 'STAKING_OPEN',
    targetPriceUsdE8: '130000',
    twap24hUsdE8: '100000',
    stakeOpenAt: nowSec - 100,
    stakeCloseAt: nowSec + 86300,
    settledAt: 0,
    totalStakeRaw: '0',
    earlyStakeRaw: '0',
    totalWeightRaw: '0',
    rewardBudgetRaw: '700000000000000000',
    qualifiedCandles: 0,
    candleHash: '0x0',
    immediateBps: 2000,
    lockedSlices: 0,
    unlockedSlices: 0,
    burnedSlices: 0,
    lockedTotalRaw: '0',
    stakeCount: 0,
  }));
  t.mock.method(TonCenterClient.prototype, 'fetchJettonMasterState', async () => ({
    totalSupplyRaw: '10000000000000000000',
    mintable: false,
    adminAddress: null,
    adminRenounced: true,
  }));

  const workerEnv = {
    DB: db,
    A9_NETWORK: 'mainnet',
    A9_ENVIRONMENT: 'production',
    A9_PUBLIC_ORIGIN: 'https://app.a9.lat',
    A9_ALLOWED_ORIGINS: 'https://app.a9.lat',
    A9_TON_PROOF_DOMAINS: 'app.a9.lat',
    A9_BOT_TOKEN: '123:PROD_FIXTURE',
    A9_TG_WEBHOOK_SECRET: 'wh-sec-fixture',
    A9_ADMIN_TOKEN: 'adm-write-fixture',
    A9_ADMIN_READ_TOKEN: 'adm-read-fixture',
    TONCENTER_API_BASE: 'https://cron-cache-test.invalid/api/v2',
    TONCENTER_API_KEY: 'tc-key',
    A9_ROUND_CONTROLLER_ADDRESS: rcAddr,
    A9_JETTON_MASTER_ADDRESS: jmAddr,
    A9_TEAM_WALLET_ADDRESS: TEAM,
    A9_PRESALE_HOT_WALLET_ADDRESS: '0:' + 'cc'.repeat(32),
    A9_REQUIRE_RUNNER_HEARTBEAT: '1',
    A9_PRESALE_OPEN: '0',
    A9_CHEST_OPEN_ENABLED: '0',
    A9_BROADCAST_ENABLED: '0',
    A9_CARD_MARKET_ENABLED: '0',
    A9_CARD_FUSE_ENABLED: '0',
    A9_CARD_OFFICIAL_CAP_ENABLED: '0',
    A9_CARD_STAKE_ENABLED: '0',
    A9_PILOT_MODE: 'allowlist',
    A9_PILOT_ALLOWLIST_WALLETS: '',
  };

  // Run Cron first -> populates memChainCacheByTarget
  await worker.scheduled({}, workerEnv);

  // Within 15s after Cron, /api/health, /api/config, and /api/admin/health MUST all return 200!
  const healthRes = await worker.fetch(new Request('https://api.a9.lat/api/health'), workerEnv);
  const healthJson = await healthRes.json();
  assert.equal(healthRes.status, 200, JSON.stringify(healthJson));
  assert.equal(healthJson.ok, true);

  const configRes = await worker.fetch(new Request('https://api.a9.lat/api/config'), workerEnv);
  const configJson = await configRes.json();
  assert.equal(configRes.status, 200);
  assert.equal(configJson.data.contracts.adminRenounced, true);
  assert.ok(Number(configJson.data.syncedAt) > 0);

  const adminHealthRes = await worker.fetch(
    new Request('https://api.a9.lat/api/admin/health', { headers: { 'x-a9-admin-token': 'adm-read-fixture' } }),
    workerEnv,
  );
  const adminHealthJson = await adminHealthRes.json();
  assert.equal(adminHealthRes.status, 200, JSON.stringify(adminHealthJson));
  assert.equal(adminHealthJson.data.readiness?.checks?.pendingOrders ?? false, false);

  // Also verify cold-cache /api/admin/health (different cache target) fetches chain state and returns 200
  const coldEnv = { ...workerEnv, TONCENTER_API_BASE: 'https://cold-admin-health.invalid/api/v2' };
  const coldAdminHealth = await worker.fetch(
    new Request('https://api.a9.lat/api/admin/health', { headers: { 'x-a9-admin-token': 'adm-read-fixture' } }),
    coldEnv,
  );
  assert.equal(coldAdminHealth.status, 200);

  // Adding a genuinely active PAYOUT_PENDING order without daemon heartbeat must still trigger 503
  await db.prepare(`INSERT INTO presale_orders (order_id, wallet_address, ton_nano, a9_amount_raw, memo, status, created_at, updated_at)
    VALUES ('ord_live_pending', ?, '1050000000', '1500000000000', 'buy:live_p', 'PAYOUT_PENDING', ?, ?)`)
    .bind(TEAM, nowSec - 5, nowSec - 5).run();
  const degradedRes = await worker.fetch(new Request('https://api.a9.lat/api/health'), workerEnv);
  assert.equal(degradedRes.status, 503);
});

test('P2-1: idempotency in-flight claim expires in 120s on crash, and extends to 86,400s upon 2xx completion', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const runIdem = createIdempotencyRunner(db);
  const headers = { 'x-idempotency-key': 'idem_crash_1' };
  const payload = { a: 1 };

  // Start an in-flight claim that hangs/crashes before completion -> inspect its DB TTL (must be +120s, not +86400s)
  let checkedInFlight = false;
  await assert.rejects(
    runIdem({
      scope: 'test_scope',
      userId: 'u_1',
      headers,
      payload,
      nowSec: NOW,
      run: async () => {
        const inFlightRow = await db.prepare("SELECT status_code, expires_at FROM api_idempotency_keys WHERE scope='test_scope' AND user_id='u_1' AND idempotency_key='idem_crash_1'").first();
        assert.equal(inFlightRow.status_code, 0);
        assert.equal(inFlightRow.expires_at, NOW + 120);
        checkedInFlight = true;
        throw new Error('simulated worker crash');
      },
    }),
    /simulated worker crash/,
  );
  assert.equal(checkedInFlight, true);

  // Now simulate hard isolate death where finally block never ran (abandoned status_code = 0 row at NOW + 120)
  let realHash = '';
  await runIdem({
    scope: 'test_scope',
    userId: 'u_1',
    headers: { 'x-idempotency-key': 'probe_hash' },
    payload,
    nowSec: NOW,
    run: async () => {
      const r = await db.prepare("SELECT request_hash FROM api_idempotency_keys WHERE idempotency_key='probe_hash'").first();
      realHash = r.request_hash;
      return { status: 200, body: { ok: true } };
    },
  });
  await db.prepare(`INSERT INTO api_idempotency_keys
    (scope, user_id, idempotency_key, request_hash, status_code, response_json, created_at, expires_at)
    VALUES ('test_scope', 'u_1', 'idem_crash_1', ?, 0, 'dead_owner', ?, ?)`)
    .bind(realHash, NOW, NOW + 120).run();

  // At NOW + 60 (< 120s), still locked 409 IN_PROGRESS
  const blocked = await runIdem({
    scope: 'test_scope',
    userId: 'u_1',
    headers,
    payload,
    nowSec: NOW + 60,
    run: async () => ({ status: 200, body: { ok: true, data: { done: 1 } } }),
  });
  assert.equal(blocked.status, 409);

  // At NOW + 121 (> 120s), stale in-flight lock is reclaimed and completed response extends TTL to +86400s!
  let executions = 0;
  const recovered = await runIdem({
    scope: 'test_scope',
    userId: 'u_1',
    headers,
    payload,
    nowSec: NOW + 121,
    run: async () => {
      executions += 1;
      return { status: 200, body: { ok: true, data: { done: 2 } } };
    },
  });
  assert.equal(recovered.status, 200);
  assert.equal(executions, 1);

  const savedRow = await db.prepare("SELECT status_code, expires_at FROM api_idempotency_keys WHERE scope='test_scope' AND user_id='u_1' AND idempotency_key='idem_crash_1'").first();
  assert.equal(savedRow.status_code, 200);
  assert.equal(savedRow.expires_at, NOW + 121 + 86400);

  // Replay at NOW + 3600 returns cached 200 without re-executing
  const replayed = await runIdem({
    scope: 'test_scope',
    userId: 'u_1',
    headers,
    payload,
    nowSec: NOW + 3600,
    run: async () => {
      executions += 1;
      return { status: 200, body: { ok: true, data: { done: 3 } } };
    },
  });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.body.data.done, 2);
  assert.equal(executions, 1);
});

test('a lost listing response cannot relist a cancelled card when the same key is retried', async () => {
  const f = await listingFixture();
  const first = await f.request(f.a);
  assert.equal(first.status, 200);
  await f.engine.cancelListing({ userId: f.cards[0].ownerUserId, listingId: first.body.data.listingId }, NOW + 2);
  // The business transaction committed, but the restored placeholder carries no successful response.
  await f.db.prepare("UPDATE api_idempotency_keys SET status_code=0, response_json='old', expires_at=?").bind(NOW).run();
  const retried = await f.request(f.b);
  assert.equal(retried.status, 409);
  assert.equal(retried.body.error.code, 'ALREADY_PROCESSED');
  assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM quest_card_listings').first()).n, 1);
  assert.equal((await f.db.prepare('SELECT status FROM quest_cards WHERE card_id=?').bind(f.cards[0].cardId).first()).status, 'OWNED');
});
