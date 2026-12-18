import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import worker from '../src/cf-worker.mjs';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { D1PresaleStore, D1SocialStore } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { WalletSessions } from '../src/wallet-sessions.mjs';
import { buildReadiness } from '../src/readiness.mjs';
import { readTransparency } from '../src/card-supply-transparency.mjs';
import { checkUptime } from './helpers/ops/external-uptime-check.mjs';
import {
  createSqliteD1,
  MIGRATIONS,
  TEST_APP_ORIGIN,
  TEST_BOT_TOKEN,
  makeV5R1Wallet,
  proveWalletSession,
} from './helpers/test-env.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const NOW = 1796000000;
const HOT = '0:' + '11'.repeat(32);
const TEAM = '0:' + '44'.repeat(32);

test('Phase3-1: 0035 hotspot indexes eliminate all 11 large-table full scans and recent-filled temp sort', () => {
  const db = new DatabaseSync(':memory:');
  for (const rel of MIGRATIONS) {
    db.exec(readFileSync(join(__dir, 'helpers', rel), 'utf8'));
  }
  db.exec(`PRAGMA foreign_keys = OFF; BEGIN;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO presale_payouts(payout_id,order_id,kind,recipient,amount,query_id,status,attempts,created_at,updated_at)
    SELECT 'a9:o'||i,'o'||i,'A9','0:'||printf('%064x',i),'100',CAST(i AS TEXT),CASE WHEN i<=10 THEN 'PENDING' ELSE 'CONFIRMED' END,1,${NOW}-i,${NOW}-i FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at,sku_id,open_mode,bonus_rolled)
    SELECT 'o'||i,'0:'||printf('%064x',i),'0:'||printf('%064x',i),'990000000','100','m'||i,'COMPLETED',${NOW}-i,${NOW}-i,'chest_bronze',CASE WHEN i<=5 THEN 'BOOST' ELSE 'INSTANT' END,CASE WHEN i<=5 THEN 0 ELSE 1 END FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
    INSERT INTO presale_referral_credits(order_id,referrer,amount_raw,status,created_at,updated_at)
    SELECT 'o'||i,'0:'||printf('%064x',i),'100',CASE WHEN i<=5 THEN 'PENDING' ELSE 'CREDITED' END,${NOW}-i,${NOW}-i FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
    INSERT INTO team_members(wallet_address,team_id,joined_at)
    SELECT '0:'||printf('%064x',i),'t'||(i%300),${NOW}-i FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1500)
    INSERT INTO team_groups(team_id,name,captain_wallet,bind_status,tg_chat_id,created_at,updated_at)
    SELECT 't'||i,'T'||i,'0:'||printf('%064x',i),CASE WHEN i<=300 THEN 'bound' ELSE 'unbound' END,CASE WHEN i<=300 THEN '-100'||i ELSE NULL END,${NOW}-i,${NOW}-i FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
    INSERT INTO api_idempotency_keys(scope,user_id,idempotency_key,request_hash,status_code,response_json,created_at,expires_at)
    SELECT CASE WHEN i<=20 THEN 'tg_delivery' ELSE 'POST:/api/market/listings' END,'u'||i,'k'||i,'h'||i,CASE WHEN i<=20 THEN 0 ELSE 200 END,'{}',${NOW}-i,${NOW}+86400 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    INSERT INTO quest_card_paid_intents(intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,card_ids_json,output_card_id)
    SELECT 'qpi_'||i,'u'||i,'w'||i,'w'||i,'FUSE','T2','pm'||i,'100','r',${NOW}-i,${NOW}-10,'[]',CASE WHEN i<=10 THEN NULL ELSE 'c'||i END FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
    INSERT INTO wallet_bindings(tg_user_id,wallet_address,wallet_key,bound_at,updated_at,pending_wallet_key,pending_effective_at)
    SELECT 'tg'||i,'w'||i,'w'||i,${NOW}-i,${NOW}-i,CASE WHEN i<=5 THEN 'pw'||i ELSE NULL END,CASE WHEN i<=5 THEN ${NOW}-1 ELSE NULL END FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO quest_card_listings(listing_id,card_id,seller_user_id,seller_wallet_key,seller_wallet_address,tier,face_value_raw,ask_a9_raw,status,created_at,updated_at)
    SELECT 'l'||i,'c'||i,'u'||i,'w'||i,'w'||i,'T1','100','100',CASE WHEN i<=2500 THEN 'FILLED' ELSE 'OPEN' END,${NOW}-i,${NOW}-i FROM n;
  COMMIT; ANALYZE;`);

  const queries = [
    ["listOpenPayouts", "SELECT * FROM presale_payouts WHERE status IN ('PENDING','BROADCASTING','RETRY','SENT') ORDER BY created_at ASC LIMIT 50"],
    ["boostNeedingChest", "SELECT * FROM presale_orders WHERE status = 'COMPLETED' AND open_mode = 'BOOST' AND bonus_rolled = 0 ORDER BY created_at ASC LIMIT 100"],
    ["completedWallets", "SELECT DISTINCT wallet_key FROM presale_orders WHERE status = 'COMPLETED' AND wallet_key IS NOT NULL"],
    ["listCredits", "SELECT * FROM presale_referral_credits WHERE status = 'PENDING'"],
    ["teamMembersCount", "SELECT COUNT(*) AS cnt FROM team_members WHERE team_id = 't1'"],
    ["teamMembersList", "SELECT wallet_address, joined_at FROM team_members WHERE team_id = 't1'"],
    ["teamGroupChatConflict", "SELECT team_id FROM team_groups WHERE tg_chat_id = '-1001' AND bind_status = 'bound' AND team_id != 't2' LIMIT 1"],
    ["teamGroupsBound", "SELECT * FROM team_groups WHERE bind_status = 'bound' AND tg_chat_id IS NOT NULL AND tg_chat_id != '' ORDER BY created_at ASC"],
    ["tgDeliveryDeadLetter", "UPDATE api_idempotency_keys SET status_code=410 WHERE scope='tg_delivery' AND status_code=0 AND created_at <= 1796000000"],
    ["tgDeliveryRetryUpdate", "UPDATE api_idempotency_keys SET status_code=200 WHERE scope='tg_delivery' AND idempotency_key='k1' AND status_code=0"],
    ["expiredPaidIntents", "SELECT * FROM quest_card_paid_intents WHERE output_card_id IS NULL AND cancelled_at IS NULL AND expires_at <= 1796000000 ORDER BY last_check_at, expires_at, intent_id LIMIT 20"],
    ["pendingWalletBind", "SELECT tg_user_id FROM wallet_bindings WHERE pending_wallet_key = 'pw1' AND tg_user_id != 'tg9' AND pending_effective_at <= 1796000000 LIMIT 1"],
    ["marketRecentFilled120", "SELECT listing_id, tier, ask_a9_raw, updated_at FROM quest_card_listings WHERE status = 'FILLED' ORDER BY updated_at DESC, listing_id DESC LIMIT 120"],
    ["marketOpenAll", "SELECT * FROM quest_card_listings WHERE status = 'OPEN' ORDER BY LENGTH(ask_a9_raw), ask_a9_raw, created_at, listing_id LIMIT 51 OFFSET 0"],
  ];

  for (const [name, sql] of queries) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');
    assert.ok(!/^SCAN\s+[a-z_]+$/i.test(plan), `${name} must not full-table SCAN: ${plan}`);
    assert.ok(/USING (?:COVERING )?INDEX/i.test(plan), `${name} must use an index: ${plan}`);
    if (name === 'boostNeedingChest' || name === 'marketRecentFilled120' || name === 'marketOpenAll' || name === 'teamGroupsBound') {
      assert.ok(!/USE TEMP B-TREE FOR ORDER BY/i.test(plan), `${name} must not use TEMP B-TREE sort: ${plan}`);
    }
  }
  db.close();
});

test('Phase3-2: >100 completed orders no longer truncate ensureShopBoostChests(null) or admin warmup summary', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const identityStore = new D1IdentityStore({ db });
  const walletSessions = new WalletSessions(db);
  const socialStore = new D1SocialStore({ db });
  const chestEngine = new D1ChestEngine({ db });
  const questCardEngine = new D1QuestCardEngine({ db, teamWalletAddress: TEAM });
  const presaleEngine = new D1PresaleStore({ db, hotWalletAddress: HOT, network: 'testnet', open: true, chestEngine, questCardEngine });
  const env = {
    A9_NETWORK: 'testnet', A9_ENVIRONMENT: 'candidate', A9_PROTOCOL_VERSION: 'v17',
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    A9_TON_PROOF_DOMAINS: new URL(TEST_APP_ORIGIN).host,
    A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_PILOT_MODE: 'public',
    A9_ADMIN_READ_TOKEN: 'phase3-read-token',
  };
  const stateStore = { getTiming: () => ({}), getProtocolState: () => ({ currentRoundId: 1 }), listRounds: () => [], getRound: () => null };
  const router = createApiRouter({ env, stateStore, identityStore, walletSessions, socialStore, chestEngine, questCardEngine, presaleEngine });

  const lateWallet = await makeV5R1Wallet();
  const sess = await proveWalletSession(router, lateWallet, { nowSec: NOW });

  for (let i = 1; i <= 125; i++) {
    const isLateBoost = i === 120;
    const addr = isLateBoost ? lateWallet.address : `0:${String(i).padStart(64, '0')}`;
    await db.prepare(`INSERT INTO presale_orders
      (order_id, wallet_address, wallet_key, ton_nano, a9_amount_raw, memo, status, created_at, updated_at, sku_id, open_mode, bonus_rolled, tg_user_id)
      VALUES (?, ?, ?, '990000000', '1500000000000', ?, 'COMPLETED', ?, ?, 'chest_bronze', ?, 0, ?)`)
      .bind(`ord_${i}`, addr, addr, `memo_${i}`, NOW - 1000 + i, NOW - 1000 + i, isLateBoost ? 'BOOST' : 'INSTANT', addr)
      .run();
  }
  const reg = await router({ method: 'POST', pathname: '/api/warmup/register', headers: sess, body: { roundId: 1, intentBucket: '1000' }, nowSec: NOW + 1 });
  assert.equal(reg.status, 200);

  const recovered = await presaleEngine.ensureShopBoostChests(null, NOW + 2);
  assert.equal(recovered.length, 1, 'late BOOST order #120 must be recovered even when >100 completed orders exist');
  assert.equal(recovered[0].orderId, 'ord_120');

  const summary = await router({
    method: 'GET',
    pathname: '/api/admin/warmup/summary',
    query: { roundId: '1' },
    headers: { 'x-a9-admin-token': 'phase3-read-token' },
    nowSec: NOW + 2,
  });
  assert.equal(summary.status, 200);
  assert.equal(summary.body.data.readyCapitalCount, 1, 'late buyer #120 must be counted in warmup readyCapitalCount');
});

test('Phase3-3: GET /api/cards/supply-transparency uses short public cache only when unauthenticated', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const env = {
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
    A9_PRESALE_HOT_WALLET_ADDRESS: 'kQD_atnwZbQa7ww2Ev2eLM2qCyPEMkXtVNyT1FOEsSLczEra',
  };
  const pubRes = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/cards/supply-transparency'), env);
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.headers.get('cache-control'), 'public, max-age=5, s-maxage=5, stale-while-revalidate=15');

  const privRes = await worker.fetch(
    new Request('https://a9-v17-testnet-candidate.pages.dev/api/cards/supply-transparency', { headers: { cookie: '__Host-a9_session=secret' } }),
    env,
  );
  assert.equal(privRes.status, 200);
  assert.equal(privRes.headers.get('cache-control'), 'no-store');
});

test('Phase3-4: external-uptime-check enforces queue backlog age budget and optional daemon /readyz probe', async () => {
  const checks = buildReadiness({
    env: { A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17', A9_REQUIRE_RUNNER_HEARTBEAT: '1', A9_PRESALE_OPEN: '1' },
    ps: { dataAvailable: true, currentRoundId: 1, syncedAt: NOW * 1000 },
    dbOk: true,
    dbBound: true,
    nowSec: NOW,
    heartbeats: [{ role: 'payout_daemon', network: 'mainnet', lastSeenAt: NOW - 5, meta: { status: 'ok', executeLive: true } }],
  });
  const makeFetch = (queueAgeSec, daemonReady = true) => async (url) => {
    if (url.endsWith('/readyz')) {
      return Response.json({ ok: daemonReady, ready: daemonReady, reasons: daemonReady ? [] : ['TICK_STALE'] }, { status: daemonReady ? 200 : 503 });
    }
    if (url.endsWith('/api/health')) {
      return Response.json({
        ok: true,
        data: {
          alive: true,
          ready: true,
          version: '17.3.0',
          checks: {
            ...checks,
            runnerHeartbeats: [{
              role: 'payout_daemon',
              network: 'mainnet',
              lastSeenAt: NOW - 5,
              meta: { status: 'ok', executeLive: true, queue: { oldestOpenPayoutAgeSec: queueAgeSec, oldestPendingConfirmAgeSec: 0 } },
            }],
          },
        },
      });
    }
    return Response.json({
      ok: true,
      data: { network: 'mainnet', protocolVersion: 'v17', syncedAt: NOW * 1000, poolState: { dataAvailable: true, currentRoundId: 1 } },
    });
  };

  // 正常队列 + daemon /readyz=200 通过
  const okRes = await checkUptime({
    baseUrl: 'https://fixture.invalid',
    daemonUrl: 'http://127.0.0.1:9999',
    maxQueueAgeSec: 600,
    nowSec: NOW,
    fetchImpl: makeFetch(30, true),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.daemon.ready, true);

  // 队列积压超限 -> 失败告警
  await assert.rejects(
    () => checkUptime({ baseUrl: 'https://fixture.invalid', maxQueueAgeSec: 600, nowSec: NOW, fetchImpl: makeFetch(900, true) }),
    /payout queue backlog age exceeded 600s budget/,
  );

  // daemon /readyz 返回 503 -> 失败告警
  await assert.rejects(
    () => checkUptime({ baseUrl: 'https://fixture.invalid', daemonUrl: 'http://127.0.0.1:9999', nowSec: NOW, fetchImpl: makeFetch(10, false) }),
    /Probe daemon \/readyz failed: status=503/,
  );
});

test('Phase3-5: 0036 transparency covering index and trigger-versioned cache stay strictly consistent across writes and degrade cleanly on pre-0036 DBs', async () => {
  // 1) 0036 覆盖索引必须零 TEMP B-TREE 且走 COVERING INDEX
  const rawDb = new DatabaseSync(':memory:');
  for (const rel of MIGRATIONS) rawDb.exec(readFileSync(join(__dir, 'helpers', rel), 'utf8'));
  rawDb.exec(`BEGIN;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO quest_cards(card_id,serial_no,owner_user_id,owner_wallet_key,tier,face_value_raw,tradable,fusable,source_kind,source_ref,status,created_at,updated_at)
    SELECT 'qc_'||i,i,'u'||(i%500),'0:'||printf('%064x',(i%500)+1),'T2','100000000000',1,1,'CHEST','o'||i,'OWNED',${NOW}-i,${NOW}-i FROM n;
  COMMIT; ANALYZE;`);
  const plan = rawDb.prepare(`EXPLAIN QUERY PLAN
    SELECT owner_wallet_key AS walletKey, tier, tradable, source_kind AS sourceKind, status, COUNT(*) AS n
    FROM quest_cards GROUP BY owner_wallet_key, tier, tradable, source_kind, status`).all().map((r) => r.detail).join(' | ');
  assert.match(plan, /USING COVERING INDEX idx_quest_cards_transparency_cover/i);
  assert.doesNotMatch(plan, /USE TEMP B-TREE/i);
  rawDb.close();

  // 2) 版本化缓存：首次计算写入 cached_seq；二次命中 O(1)；发新卡后触发器立即推进 ledger_seq 并算出新 Merkle Root
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db, teamWalletAddress: TEAM });
  const w1 = '0:' + 'aa'.repeat(32);
  const w2 = '0:' + 'bb'.repeat(32);
  await engine.mintCard({ userId: w1, walletAddress: w1, tier: 'T2', sourceKind: 'CHEST', tradable: true }, NOW);

  const first = await readTransparency(engine, 1);
  const st1 = await db.prepare("SELECT ledger_seq, cached_seq, cached_json FROM quest_card_transparency_state WHERE batch_id='batch_1'").first();
  assert.equal(Number(st1.cached_seq), Number(st1.ledger_seq));
  assert.ok(st1.cached_json);

  // 二次读取走缓存，结果与首次完全逐位一致
  const second = await readTransparency(engine, 1);
  assert.equal(second.currentMerkleRoot, first.currentMerkleRoot);
  assert.equal(second.liveSnapshotDigest, first.liveSnapshotDigest);

  // 新发一张卡 -> 触发器立即递增 ledger_seq，使缓存立刻失效并重算新 Merkle Root
  await engine.mintCard({ userId: w2, walletAddress: w2, tier: 'T3', sourceKind: 'CHEST', tradable: true }, NOW + 1);
  const stAfterMint = await db.prepare("SELECT ledger_seq, cached_seq FROM quest_card_transparency_state WHERE batch_id='batch_1'").first();
  assert.ok(Number(stAfterMint.ledger_seq) > Number(stAfterMint.cached_seq), 'trigger must advance ledger_seq immediately on card mint');

  const third = await readTransparency(engine, 1);
  assert.notEqual(third.currentMerkleRoot, first.currentMerkleRoot);
  assert.equal(third.conservation.activeCirculatingCards, 2);
  const stAfterRefresh = await db.prepare("SELECT ledger_seq, cached_seq FROM quest_card_transparency_state WHERE batch_id='batch_1'").first();
  assert.equal(Number(stAfterRefresh.cached_seq), Number(stAfterRefresh.ledger_seq));

  // 3) 兼容未应用 0036 的 0035 旧库：平滑回退实时查询不报错
  const dbPre0036 = createSqliteD1([...MIGRATIONS.slice(0, 35), MIGRATIONS.find((m) => m.includes('0038_warmup_reward_ledger.sql'))]);
  const oldEngine = new D1QuestCardEngine({ db: dbPre0036, teamWalletAddress: TEAM });
  await oldEngine.mintCard({ userId: w1, walletAddress: w1, tier: 'T2', sourceKind: 'CHEST', tradable: true }, NOW);
  const fallback = await readTransparency(oldEngine, 1);
  assert.equal(fallback.migrationRequired, false);
  assert.equal(fallback.conservation.activeCirculatingCards, 1);
});
