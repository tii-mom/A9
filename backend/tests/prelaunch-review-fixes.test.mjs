import assert from 'node:assert/strict';
import test from 'node:test';
import { TonCenterClient } from '../src/toncenter.mjs';
import { buildReadiness, evaluateRunnerHeartbeat } from '../src/readiness.mjs';
import { createApiRouter } from '../src/api.mjs';
import worker from '../src/cf-worker.mjs';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { createSqliteD1 } from './helpers/test-env.mjs';

const ADDR_NONE_SLICE_BOC = await serializeBoc(cellFromBits('00'));
const ACTIVE_ADMIN_SLICE_BOC = await serializeBoc(cellFromBits(`10000000000${'1010'.repeat(64)}`));

test('fetchJettonMasterState parses renounced TVM empty list, addr_none, active admin, and rejects malformed items', async () => {
  const makeClient = (stack) => new TonCenterClient({
    apiBase: 'https://testnet.toncenter.com/api/v2',
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { exit_code: 0, stack } }), { status: 200 }),
  });

  // 1) Real testnet renounced JettonMaster response: mintable=0, admin=["list", {"@type":"tvm.list","elements":[]}]
  const renouncedList = await makeClient([
    ['num', '0x7f37ba1238486817'],
    ['num', '0x0'],
    ['list', { '@type': 'tvm.list', elements: [] }],
  ]).fetchJettonMasterState('kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw');
  assert.equal(renouncedList.mintable, false);
  assert.equal(renouncedList.adminAddress, null);
  assert.equal(renouncedList.adminRenounced, true);

  // 2) Legacy addr_none$00 slice also yields renounced
  const renouncedSlice = await makeClient([
    ['num', '10000000000000000000'],
    ['num', '0x0'],
    ['slice', { bytes: ADDR_NONE_SLICE_BOC }],
  ]).fetchJettonMasterState('kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw');
  assert.equal(renouncedSlice.adminAddress, null);
  assert.equal(renouncedSlice.adminRenounced, true);

  // 3) Active admin (not renounced) even if mintable=0 must NOT infer renounced
  const activeAdmin = await makeClient([
    ['num', '10000000000000000000'],
    ['num', '0x0'],
    ['slice', { bytes: ACTIVE_ADMIN_SLICE_BOC }],
  ]).fetchJettonMasterState('kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw');
  assert.ok(activeAdmin.adminAddress && activeAdmin.adminAddress.length > 20);
  assert.equal(activeAdmin.adminRenounced, false);

  // 4) Non-empty list or unsupported stack item must throw (never infer renounced from mintable=0)
  await assert.rejects(
    () => makeClient([
      ['num', '10000000000000000000'],
      ['num', '0x0'],
      ['list', { '@type': 'tvm.list', elements: [['num', '0x1']] }],
    ]).fetchJettonMasterState('kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw'),
    /empty TVM null list/,
  );
  await assert.rejects(
    () => makeClient([
      ['num', '10000000000000000000'],
      ['num', '0x0'],
      ['num', '0x0'],
    ]).fetchJettonMasterState('kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw'),
    /unsupported admin_address stack type/,
  );
});

test('evaluateRunnerHeartbeat & readiness reject future timestamps, stale heartbeats, missing executeLive, and accept valid live heartbeats', () => {
  const nowSec = 1_800_000_000;
  const baseEnv = {
    A9_NETWORK: 'testnet',
    A9_PROTOCOL_VERSION: 'v17',
    A9_PRESALE_OPEN: '1',
    A9_REQUIRE_RUNNER_HEARTBEAT: '1',
  };
  const ps = { dataAvailable: true, currentRoundId: 1, syncedAt: nowSec * 1000 };

  // Future timestamp rejected
  const futureHb = { role: 'payout_daemon', network: 'testnet', lastSeenAt: nowSec + 10, meta: { status: 'ok', executeLive: true } };
  assert.equal(evaluateRunnerHeartbeat(futureHb, { expectedNetwork: 'testnet', nowSec }).ok, false);
  assert.equal(buildReadiness({ env: baseEnv, ps, dbOk: true, dbBound: true, heartbeats: [futureHb], nowSec }).ready, false);

  // Stale heartbeat rejected
  const staleHb = { role: 'payout_daemon', network: 'testnet', lastSeenAt: nowSec - 180, meta: { status: 'ok', executeLive: true } };
  assert.equal(evaluateRunnerHeartbeat(staleHb, { expectedNetwork: 'testnet', nowSec, maxAgeSec: 120 }).ok, false);
  assert.equal(buildReadiness({ env: baseEnv, ps, dbOk: true, dbBound: true, heartbeats: [staleHb], nowSec }).ready, false);

  // Missing executeLive rejected
  const missingLiveHb = { role: 'payout_daemon', network: 'testnet', lastSeenAt: nowSec - 5, meta: { status: 'ok' } };
  assert.equal(evaluateRunnerHeartbeat(missingLiveHb, { expectedNetwork: 'testnet', nowSec }).ok, false);
  assert.equal(buildReadiness({ env: baseEnv, ps, dbOk: true, dbBound: true, heartbeats: [missingLiveHb], nowSec }).ready, false);

  // Valid live heartbeat accepted
  const okHb = { role: 'payout_daemon', network: 'testnet', lastSeenAt: nowSec - 5, meta: { status: 'ok', executeLive: true } };
  assert.equal(evaluateRunnerHeartbeat(okHb, { expectedNetwork: 'testnet', nowSec }).ok, true);
  assert.equal(buildReadiness({ env: baseEnv, ps, dbOk: true, dbBound: true, heartbeats: [okHb], nowSec }).ready, true);
});

test('GET /api/rounds fails closed with 503 when chain is unavailable, and Bot /status distinguishes unavailable vs unopened', async () => {
  const mkRouter = (ps) => createApiRouter({
    env: { A9_NETWORK: 'testnet', A9_TG_BOT_HANDLE: 'A9_TestnetBot', A9_TG_WEBHOOK_SECRET: 'sec_test_1234567890' },
    stateStore: {
      getTiming: () => ({ observationSeconds: 43200 }),
      getProtocolState: () => ps,
      listRounds: () => [],
      getRound: () => null,
    },
  });

  // Chain unavailable -> /api/rounds returns 503
  const rDown = await mkRouter({ dataAvailable: false, currentRoundId: null })({
    method: 'GET',
    pathname: '/api/rounds',
    query: {},
    headers: {},
    nowSec: 1_800_000_000,
  });
  assert.equal(rDown.status, 503);
  assert.equal(rDown.body.error.code, 'CHAIN_UNAVAILABLE');

  // Chain verified unopened -> /api/rounds returns 200 []
  const rUnopened = await mkRouter({ dataAvailable: true, currentRoundId: 0 })({
    method: 'GET',
    pathname: '/api/rounds',
    query: {},
    headers: {},
    nowSec: 1_800_000_000,
  });
  assert.equal(rUnopened.status, 200);
  assert.deepEqual(rUnopened.body.data, []);

  // Bot /status distinguishes unavailable, missing/invalid roundId, unopened (0), and open-without-detail (>0)
  const sent = [];
  const callStatus = async (ps, updateId, lang = 'zh-hans') => {
    const router = createApiRouter({
      env: { A9_NETWORK: 'testnet', A9_TG_BOT_HANDLE: 'A9_TestnetBot', A9_TG_WEBHOOK_SECRET: 'sec_test_1234567890' },
      stateStore: {
        getTiming: () => ({ observationSeconds: 43200 }),
        getProtocolState: () => ps,
        listRounds: () => [],
        getRound: () => null,
      },
      broadcaster: {
        sendBotReply: async (payload) => { sent.push(payload); return { sent: true }; },
      },
    });
    const out = await router({
      method: 'POST',
      pathname: '/api/telegram/webhook',
      query: {},
      headers: { 'x-telegram-bot-api-secret-token': 'sec_test_1234567890' },
      body: { update_id: updateId, message: { chat: { id: 1 }, from: { id: 1, language_code: lang }, text: '/status' } },
      nowSec: 1_800_000_000,
    });
    assert.equal(out.status, 200);
  };
  await callStatus({ dataAvailable: false, currentRoundId: null }, 1001);
  await callStatus({ dataAvailable: true, currentRoundId: 0 }, 1002);
  await callStatus({ dataAvailable: true, currentRoundId: 8 }, 1003);
  assert.match(sent[0].text, /待核验/);
  assert.doesNotMatch(sent[0].text, /首轮尚未开启/);
  assert.equal(sent[0].buttonUrl, 'https://t.me/A9_TestnetBot?startapp=round');
  assert.match(sent[1].text, /首轮尚未开启/);
  assert.equal(sent[1].buttonUrl, 'https://t.me/A9_TestnetBot?startapp=round');
  assert.match(sent[2].text, /第 8 关详情待核验/);
  assert.doesNotMatch(sent[2].text, /首轮尚未开启/);
  assert.equal(sent[2].buttonUrl, 'https://t.me/A9_TestnetBot?startapp=round_8');

  // Missing or invalid round IDs while dataAvailable=true must fail closed to pending verification
  const invalidRoundIds = [null, undefined, '', '  ', -1, '-1', 1.5, '1.5', Number.NaN, Number.POSITIVE_INFINITY, 'abc', true, false, 0x100000000];
  let uid = 1100;
  for (const badId of invalidRoundIds) {
    const beforeLen = sent.length;
    await callStatus({ dataAvailable: true, currentRoundId: badId }, uid++);
    const reply = sent[beforeLen];
    assert.match(reply.text, /待核验/, `invalid currentRoundId=${String(badId)} should report pending`);
    assert.doesNotMatch(reply.text, /首轮尚未开启/, `invalid currentRoundId=${String(badId)} must not report unopened`);
    assert.doesNotMatch(reply.text, /第 .+ 关详情待核验/, `invalid currentRoundId=${String(badId)} must not interpolate stage id`);
    assert.equal(reply.buttonUrl, 'https://t.me/A9_TestnetBot?startapp=round');
  }
  // English invalid roundId check
  const enIdx = sent.length;
  await callStatus({ dataAvailable: true, currentRoundId: -3 }, uid++, 'en');
  assert.match(sent[enIdx].text, /pending verification/i);
  assert.doesNotMatch(sent[enIdx].text, /first round has not opened/i);
  assert.doesNotMatch(sent[enIdx].text, /Stage #-3/i);
  assert.equal(sent[enIdx].buttonUrl, 'https://t.me/A9_TestnetBot?startapp=round');

  // Valid numeric strings '0' and '8' still work cleanly
  const str0Idx = sent.length;
  await callStatus({ dataAvailable: true, currentRoundId: '0' }, uid++);
  assert.match(sent[str0Idx].text, /首轮尚未开启/);
  const str8Idx = sent.length;
  await callStatus({ dataAvailable: true, currentRoundId: '8' }, uid++);
  assert.match(sent[str8Idx].text, /第 8 关详情待核验/);
  assert.equal(sent[str8Idx].buttonUrl, 'https://t.me/A9_TestnetBot?startapp=round_8');
});

test('cf-worker /api/health returns 503 when d1_migrations, 0026, 0031, or 0032 migration is missing and 200 when complete', async () => {
  const mkEnv = async (setupFn) => {
    const db = await createMigratedSqliteD1();
    if (setupFn) await setupFn(db);
    return {
      DB: db,
      A9_NETWORK: 'testnet',
      A9_PROTOCOL_VERSION: 'v17',
      A9_PUBLIC_ORIGIN: 'https://a9-v17-testnet-candidate.pages.dev',
      A9_API_ORIGIN: 'https://a9-v17-testnet-candidate.pages.dev',
      A9_ALLOWED_ORIGINS: 'https://a9-v17-testnet-candidate.pages.dev',
      A9_TON_PROOF_DOMAINS: 'a9-v17-testnet-candidate.pages.dev',
      A9_TG_BOT_HANDLE: 'A9_TestnetBot',
      A9_JETTON_MASTER_ADDRESS: 'kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw',
      A9_ROUND_CONTROLLER_ADDRESS: 'kQBUhcSGhT-VNrkQP8DlmDWbdDt2YM6RpFdR0uONtBgqMCTk',
      A9_PRESALE_HOT_WALLET_ADDRESS: 'kQA0lNLvLrVVnmpwj6gkxOmKQX-TzGS5QrJZOYjOi4DWrA8A',
      A9_PRESALE_OPEN: '0',
      A9_CHEST_OPEN_ENABLED: '0',
      A9_BROADCAST_ENABLED: '0',
      A9_CARD_MARKET_ENABLED: '0',
      A9_CARD_FUSE_ENABLED: '0',
      A9_CARD_OFFICIAL_CAP_ENABLED: '0',
      A9_CARD_STAKE_ENABLED: '0',
      A9_REQUIRE_RUNNER_HEARTBEAT: '1',
      TONCENTER_API_BASE: 'https://testnet.toncenter.com/api/v2',
    };
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (body.method === 'get_jetton_data') {
      return new Response(JSON.stringify({
        ok: true,
        result: { exit_code: 0, stack: [['num', '10000000000000000000'], ['num', '0x0'], ['list', { '@type': 'tvm.list', elements: [] }]] },
      }), { status: 200 });
    }
    if (body.method === 'get_protocol_state') {
      return new Response(JSON.stringify({
        ok: true,
        result: { exit_code: 0, stack: [['num', '0'], ['num', '0'], ['num', '0'], ['num', '0'], ['num', '0'], ['num', '0'], ['num', '0'], ['num', '0'], ['num', '0'], ['num', '0'], ['num', '0']] },
      }), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    // Missing 0026
    const envNo26 = await mkEnv(async (db) => { await db.prepare('DROP TABLE auth_wallet_sessions').run(); });
    const r26 = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/health'), envNo26);
    assert.equal(r26.status, 503);
    const j26 = await r26.json();
    assert.ok(j26.data.checks.reasons.includes('MIGRATION_0026_MISSING'));

    // Missing 0031
    const envNo31 = await mkEnv(async (db) => { await db.prepare('DROP TABLE quest_card_batch_caps').run(); });
    const r31 = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/health'), envNo31);
    assert.equal(r31.status, 503);
    const j31 = await r31.json();
    assert.ok(j31.data.checks.reasons.includes('MIGRATION_0031_MISSING'));

    // Missing entire d1_migrations tracking table -> 503 MIGRATION_TRACKING_MISSING
    const envNoTrack = await mkEnv(async (db) => { await db.prepare('DROP TABLE d1_migrations').run(); });
    const rTrack = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/health'), envNoTrack);
    assert.equal(rTrack.status, 503);
    const jTrack = await rTrack.json();
    assert.ok(jTrack.data.checks.reasons.includes('MIGRATION_TRACKING_MISSING'));

    // Missing 0032
    const envNo32 = await mkEnv(async (db) => { await db.prepare("DELETE FROM d1_migrations WHERE name = '0032_reconcile_genesis_card_counts.sql'").run(); });
    const r32 = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/health'), envNo32);
    assert.equal(r32.status, 503);
    const j32 = await r32.json();
    assert.ok(j32.data.checks.reasons.includes('MIGRATION_0032_MISSING'));

    const envNo38 = await mkEnv(async (db) => { await db.prepare('DROP TABLE quest_card_supply_reservations').run(); });
    const r38 = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/health'), envNo38);
    assert.equal(r38.status, 503);
    assert.ok((await r38.json()).data.checks.reasons.includes('MIGRATION_0038_MISSING'));

    // Complete schema -> 200
    const envOk = await mkEnv();
    const rOk = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/health'), envOk);
    assert.equal(rOk.status, 200);
    const jOk = await rOk.json();
    assert.equal(jOk.data.ready, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});
