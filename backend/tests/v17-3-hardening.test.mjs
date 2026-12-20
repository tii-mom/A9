#!/usr/bin/env node
import { seedBronzeOrder } from './helpers/chest-order.mjs';
// A9 v17.3 Phase 0 & Phase 1 安全、并发、幂等、权限与预言机加固全量回归测试。
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApiRouter } from '../src/api.mjs';
import cfWorker from '../src/cf-worker.mjs';
import { AuditLog } from '../src/audit-log.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { CHEST_MALL_CATALOG, ChestEngine } from '../src/chest-engine.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { createD1HttpClient, createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { D1PredictionEngine, D1PresaleRepo, D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { PresaleEngine, REFUND_GAS_FEE_NANO, retryPaidChestCardJobs } from '../src/presale-hotwallet.mjs';
import { makeCheckoutQuote } from '../src/presale-checkout-quote.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { QuestCardEngine, buildChestDropPlanSlots } from '../src/quest-card-engine.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { allowedBrowserOrigin } from '../src/wallet-sessions.mjs';
import {
  createSqliteD1,
  MIGRATIONS,
  makeV4R2Wallet,
  proveWalletSession,
  TEST_APP_ORIGIN,
  TEST_BOT_TOKEN,
} from './helpers/test-env.mjs';
import { collectMarketOnce } from './helpers/ops/lib/market-collector.mjs';
import { normalizeGeckoTerminalTrades, normalizePriceSamples } from './helpers/ops/lib/market-oracle.mjs';
import { runBackupDrill } from './helpers/ops/d1-backup-drill.mjs';
import { checkUptime } from './helpers/ops/external-uptime-check.mjs';

const A9_RAW = 1_000_000_000n;
const MARKET_FIXTURE = JSON.parse(
  readFileSync(new URL('./helpers/ops/fixtures/market-provider-sanitized-fixture.json', import.meta.url), 'utf8'),
);

test('免费箱并发 openChest（D1 + Memory）仅放行 1 次，且发卡异常时自动回滚 OPENING 锁', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const wallet = (await makeV4R2Wallet()).address;
  const uid = wallet;
  const qce = new D1QuestCardEngine({ db });
  let failOnce = false;
  let calls = 0;
  const flakyQce = {
    getPromoQuota: (channel, tier) => qce.getPromoQuota(channel, tier),
    async issuePromoCards(args, nowSec) {
      calls += 1;
      await Promise.resolve();
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated transient mint failure');
      }
      return qce.issuePromoCards(args, nowSec);
    },
  };
  const d1Chest = new D1ChestEngine({ db, questCardEngine: flakyQce });
  const starter = await d1Chest.claimStarterBronzeChests({ userId: uid, walletAddress: wallet }, 1000);
  const bronzeId = starter.chests[0].chestId;

  // 1) 失败时 OPENING 状态必须回滚至 READY，允许后续重开
  failOnce = true;
  await assert.rejects(
    () => d1Chest.openChest({ chestId: bronzeId, userId: uid, walletAddress: wallet, questCardEngine: flakyQce }, 1001),
    /simulated transient mint failure/,
  );
  assert.equal((await d1Chest.getChest(bronzeId)).status, 'READY');
  calls = 0;

  // 2) 并发竞态仅允许 1 次开箱发卡
  const race = await Promise.allSettled([
    d1Chest.openChest({ chestId: bronzeId, userId: uid, walletAddress: wallet, questCardEngine: flakyQce }, 1002),
    d1Chest.openChest({ chestId: bronzeId, userId: uid, walletAddress: wallet, questCardEngine: flakyQce }, 1002),
  ]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(race.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(calls, 1);
  assert.equal((await d1Chest.getChest(bronzeId)).status, 'OPENED');

  // 3) 内存引擎同样具备异步重入互斥锁
  const memQce = new QuestCardEngine({ db: null });
  const slowedMemQce = {
    getPromoQuota: (channel, tier) => memQce.getPromoQuota(channel, tier),
    async issuePromoCards(args, nowSec) {
      await new Promise((r) => setTimeout(r, 10));
      return memQce.issuePromoCards(args, nowSec);
    },
  };
  const memChest = new ChestEngine({ questCardEngine: slowedMemQce });
  const memStarter = await memChest.claimStarterBronzeChests({ userId: uid, walletAddress: wallet }, 2000);
  const memRace = await Promise.allSettled([
    memChest.openChest({ chestId: memStarter.chests[0].chestId, userId: uid, walletAddress: wallet, questCardEngine: slowedMemQce }, 2001),
    memChest.openChest({ chestId: memStarter.chests[0].chestId, userId: uid, walletAddress: wallet, questCardEngine: slowedMemQce }, 2001),
  ]);
  assert.equal(memRace.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(memRace.filter((r) => r.status === 'rejected').length, 1);
});

test('legacy chest rolls use fresh secure randomness even for the same order', (t) => {
  const values = [0xffffffff, 0, 9999];
  let calls = 0;
  t.mock.method(globalThis.crypto, 'getRandomValues', (buffer) => {
    buffer[0] = values[calls++];
    return buffer;
  });
  const args = { skuId: 'chest_legendary', chestRewardVersion: 'legacy-random-v1', inFirst6h: true, roundId: 1, orderId: 'ord_det_001' };
  const first = buildChestDropPlanSlots(args);
  const second = buildChestDropPlanSlots(args);
  assert.equal(calls, 3, 'discard a sample outside the unbiased range');
  assert.equal(first.filter((slot) => slot.isBonus).length, 1);
  assert.equal(second.filter((slot) => slot.isBonus).length, 0);
});

test('retryPaidChestCardJobs 支持租约、波次 2 无轮次兜底与 20 次死信', async () => {

  const db = createSqliteD1(MIGRATIONS);
  await seedBronzeOrder(db, 'ord_wave2', { user: 'buyer_w2', status: 'COMPLETED' });
  await seedBronzeOrder(db, 'ord_dead', { user: 'buyer_dl', status: 'COMPLETED' });
  await db.batch([
    db.prepare("UPDATE quest_card_chest_jobs SET attempts=19 WHERE order_id='ord_dead'"),
    // 已占用未过期租约的任务不可被第二个 worker 重复抢占
    db.prepare(`INSERT INTO presale_orders(order_id, wallet_address, tg_user_id, ton_nano, a9_amount_raw, memo, status, sku_id, created_at, updated_at)
                VALUES('ord_leased', 'w_3', 'buyer_ls', '990000000', '1', 'm3', 'COMPLETED', 'chest_bronze', 100, 100)`),
    db.prepare(`INSERT INTO quest_card_chest_jobs(order_id, completed_at, next_attempt_at, status, lease_owner, lease_until)
                VALUES('ord_leased', 100, 100, 'PENDING', 'other-worker', 99999)`),
  ]);

  const qce = new D1QuestCardEngine({ db });
  const mintedCalls = [];
  await retryPaidChestCardJobs({
    db,
    questCardEngine: {
      async mintChestCards(args, nowSec) {
        mintedCalls.push(args);
        if (args.orderId === 'ord_dead') throw Object.assign(new Error('persistent fault'), { code: 'TEMP_ERR' });
        return qce.mintChestCards(args, nowSec);
      },
    },
    nowSec: 5000,
    ownerId: 'worker-a',
  });

  // ord_leased 未被执行；ord_wave2 在无轮次时以 roundId=0, inFirst6h=false 成功履约；ord_dead 第 20 次失败进入 DEAD_LETTER
  assert.equal(mintedCalls.some((x) => x.orderId === 'ord_leased'), false);
  const w2Call = mintedCalls.find((x) => x.orderId === 'ord_wave2');
  assert.equal(w2Call.roundId, 0);
  assert.equal(w2Call.inFirst6h, false);
  assert.equal((await db.prepare("SELECT status FROM quest_card_chest_jobs WHERE order_id = 'ord_wave2'").first()).status, 'DONE');

  const deadRow = await db.prepare("SELECT status, attempts, dead_lettered_at, lease_owner FROM quest_card_chest_jobs WHERE order_id = 'ord_dead'").first();
  assert.equal(deadRow.status, 'DEAD_LETTER');
  assert.equal(deadRow.attempts, 20);
  assert.equal(deadRow.dead_lettered_at, 5000);
  assert.equal(deadRow.lease_owner, null);
});

function fixturePayoutOrder(db, checkout, { id, buyer, ref = null, inbound, updatedAt }) {
  // Use the same canonical checkout snapshot as production; the recipient receipt is a separate fixture.
  const bronze = CHEST_MALL_CATALOG.chest_bronze;
  const order = { orderId: id, walletKey: buyer, skuId: bronze.skuId, openMode: 'INSTANT',
    memo: `buy:${id}`, createdAt: updatedAt - 20, expiresAt: updatedAt + 600,
    tonNano: BigInt(bronze.priceNano), a9AmountRaw: BigInt(bronze.baseA9Raw) };
  const quote = makeCheckoutQuote(order, { ...checkout, deliveryFeeNano: BigInt(bronze.deliveryFeeNano),
    refundFeeNano: REFUND_GAS_FEE_NANO, userFaultFeeNano: null });
  return [
    db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,order_id,sender,value_nano,memo,decision,reason,created_at)
      VALUES(?,?,?,?,?,'CONFIRM','valid',?)`)
      .bind(inbound, id, buyer, String(order.tonNano + BigInt(bronze.deliveryFeeNano)), order.memo, updatedAt),
    db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,referrer_id,sku_id,
    open_mode,ton_nano,a9_amount_raw,memo,status,inbound_tx_hash,expires_at,created_at,updated_at,checkout_quote_json)
    VALUES(?,?,?,?,?,?,?,?,?,'PAYOUT_PENDING',?,?,?,?,?)`)
    .bind(id, buyer, buyer, ref, order.skuId, order.openMode, String(order.tonNano), String(order.a9AmountRaw),
      order.memo, inbound, order.expiresAt, order.createdAt, updatedAt, quote),
  ];
}

test('processPayouts 强制 runner_leases 单活防重与 expectAttempts/expectQueryId 乐观锁', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const repo = new D1PresaleRepo({ db });
  const hot = (await makeV4R2Wallet()).address;
  const buyer = (await makeV4R2Wallet()).address;
  const checkout = { hotWalletAddress: hot, network: 'testnet', jettonMasterAddress: '0:' + 'a2'.repeat(32) };
  const engineA = new PresaleEngine({ repo, ...checkout, requireRunnerLease: true });
  const engineB = new PresaleEngine({ repo, ...checkout, requireRunnerLease: true });

  await db.batch([
    ...fixturePayoutOrder(db, checkout, { id: 'ord_lock', buyer, inbound: 'in_lock_1', updatedAt: 100 }),
    db.prepare(`INSERT INTO presale_payouts(payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, created_at, updated_at)
                VALUES('a9:ord_lock', 'ord_lock', 'in_lock_1', 'A9', ?, ?, '777', 'PENDING', 0, 0, 100, 100)`)
      .bind(buyer, CHEST_MALL_CATALOG.chest_bronze.baseA9Raw),
  ]);

  // 1) 已被另一实例持有未过期 runner_leases 时，第二实例直接 skipped
  assert.equal(await repo.acquireRunnerLease(`presale_payout:${hot}`, 'other-holder', 120, 1000), true);
  const skippedRes = await engineB.processPayouts(1050, {
    a9Broadcaster: async () => { throw new Error('must not broadcast when lease held'); },
  });
  assert.equal(skippedRes.skipped, true);
  assert.equal(skippedRes.broadcast, 0);

  // 2) 陈旧 expectAttempts / expectQueryId 必须被乐观锁拒绝
  assert.equal(await repo.markPayoutSent('a9:ord_lock', 'A9', 'ord_lock', 'in_lock_1', 'tx1', 1060, { expectAttempts: 99, expectQueryId: '777' }), false);
  assert.equal(await repo.markPayoutSent('a9:ord_lock', 'A9', 'ord_lock', 'in_lock_1', 'tx1', 1060, { expectAttempts: 0, expectQueryId: '999' }), false);

  // 3) 若结算记录在返回期间因并发更新改变了 attempts/queryId，engineA 在 markPayoutSent 时必须触发 PAYOUT_CONFLICT
  await repo.releaseRunnerLease(`presale_payout:${hot}`, 'other-holder');
  const conflictRes = await engineA.processPayouts(1200, {
    a9Broadcaster: async () => {
      await db.prepare("UPDATE presale_payouts SET attempts = 9 WHERE payout_id = 'a9:ord_lock'").run();
      return { txHash: 'tx_conflict_1' };
    },
  });
  assert.equal(conflictRes.errors[0].code, 'PAYOUT_CONFLICT');
});

test('confirmListingTrade 拦截越权 IDOR（禁止读 FILLED/写入 REFUND_QUEUE）且强制前置 prepareListingPayment', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const team = (await makeV4R2Wallet()).address;
  const seller = (await makeV4R2Wallet()).address;
  const buyer = (await makeV4R2Wallet()).address;
  const attacker = (await makeV4R2Wallet()).address;

  const verifier = async () => ({ verified: true, txHash: 'tx_mkt_1', feeTxHash: 'tx_mkt_1', txHashes: ['tx_mkt_1'], matchedTransfers: [] });
  const d1Engine = new D1QuestCardEngine({ db, teamWalletAddress: team, requireOnchainVerification: true, onchainTransferVerifier: verifier });
  const memEngine = new QuestCardEngine({ db: null, teamWalletAddress: team, requireOnchainVerification: true, onchainTransferVerifier: verifier });

  for (const engine of [d1Engine, memEngine]) {
    const card = await engine.mintCard({ userId: seller, walletAddress: seller, tier: 'T2', tradable: true }, 1000);
    const listed = await engine.createListing({ userId: seller, walletAddress: seller, cardId: card.cardId, askA9Raw: String(100n * A9_RAW) }, 1001);
    const locked = await engine.lockListingForBuy({ listingId: listed.listingId, buyerUserId: buyer, buyerWalletAddress: buyer }, 1002);
    const memo = locked.dualTransferPlan.memo;

    // 1) 未先调用 prepareListingPayment 直接传 paymentSubmitted: true -> 409 PAYMENT_PREPARATION_REQUIRED
    await assert.rejects(
      () => engine.confirmListingTrade({ listingId: listed.listingId, buyerUserId: buyer, memo, paymentSubmitted: true }, 1003),
      { code: 'PAYMENT_PREPARATION_REQUIRED', status: 409 },
    );

    // 2) 非买家确认 LOCKED 挂单 -> 403 FORBIDDEN 且不写 REFUND_QUEUE
    await assert.rejects(
      () => engine.confirmListingTrade({ listingId: listed.listingId, buyerUserId: attacker, memo, paymentSubmitted: true }, 1004),
      { code: 'FORBIDDEN', status: 403 },
    );

    // 3) 正主调用 prepareListingPayment 后确认成交，attacker 再查询已 FILLED 挂单 -> 403 FORBIDDEN
    await engine.prepareListingPayment({ listingId: listed.listingId, buyerUserId: buyer, walletAddress: buyer, memo }, 1005);
    const filled = await engine.confirmListingTrade({ listingId: listed.listingId, buyerUserId: buyer, memo, paymentSubmitted: true }, 1006);
    assert.equal(filled.listing.status, 'FILLED');

    await assert.rejects(
      () => engine.confirmListingTrade({ listingId: listed.listingId, buyerUserId: attacker, memo }, 1007),
      { code: 'FORBIDDEN', status: 403 },
    );
  }
  const rqCount = await db.prepare("SELECT COUNT(*) AS c FROM quest_card_events WHERE event_type = 'REFUND_QUEUE'").first();
  assert.equal(Number(rqCount.c), 0);
});

test('TonCenterClient.verifyMarketNoPayment：空钱包 lt=0 返回 FINAL_NO_PAYMENT 且窗外 out_msgs 不再卡死释放', async () => {
  const wallet = (await makeV4R2Wallet()).address;
  const blockHash = 'aa'.repeat(32);
  const headHash = 'bb'.repeat(32);
  const client = new TonCenterClient({ apiBase: 'https://fixture.invalid', minIntervalMs: 0 });
  let headLt = '0';
  let txs = [];
  client._request = async (path) => path.startsWith('/getBlockHeader')
    ? { ok: true, result: { id: { root_hash: blockHash }, gen_utime: 1500 } }
    : { ok: true, result: { last_transaction_id: { lt: headLt, hash: headHash }, block_id: { workchain: 0, shard: '-9223372036854775808', seqno: 10, root_hash: blockHash } } };
  client._requestV3 = async () => ({ transactions: txs });

  // 1) 空钱包 lt=0
  assert.deepEqual(
    await client.verifyMarketNoPayment({ senderAddress: wallet, minUtime: 1000, expiresAt: 1200 }),
    { state: 'FINAL_NO_PAYMENT', coveredThrough: 1500 },
  );

  // 2) 锁单彻底过期（> expiresAt + 60）之后的无关 out_msgs 应放行前向回溯并最终确认窗口内无付款
  headLt = '30';
  txs = [
    { account: wallet, lt: '30', hash: headHash, now: 1400, mc_block_seqno: 12, out_msgs: [{}], prev_trans_lt: '20', prev_trans_hash: 'cc'.repeat(32) },
    { account: wallet, lt: '20', hash: 'cc'.repeat(32), now: 900, mc_block_seqno: 9, out_msgs: [], prev_trans_lt: '0', prev_trans_hash: '00'.repeat(32) },
  ];
  assert.deepEqual(
    await client.verifyMarketNoPayment({ senderAddress: wallet, minUtime: 1000, expiresAt: 1200 }),
    { state: 'FINAL_NO_PAYMENT', coveredThrough: 1500 },
  );
});

test('API 阶段 0/1 加固总测：幂等键、读写 admin 鉴权与审计、health 去提权、安全解码、503 脱敏、Webhook 去重、预测 fail-closed 与 origin 白名单', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const wallet = await makeV4R2Wallet();
  const teamWallet = (await makeV4R2Wallet()).address;
  const cards = new D1QuestCardEngine({ db, teamWalletAddress: teamWallet });
  const chests = new D1ChestEngine({ db, questCardEngine: cards });
  const pred = new D1PredictionEngine({ db, defaultPoolA9Raw: String(1000n * A9_RAW) });
  const route = createApiRouter({
    env: {
      A9_BOT_TOKEN: TEST_BOT_TOKEN,
      A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
      A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
      A9_NETWORK: 'testnet',
      A9_PILOT_MODE: 'public',
      A9_ADMIN_TOKEN: 'adm_write_1',
      A9_ADMIN_READ_TOKEN: 'adm_read_1',
      A9_TG_WEBHOOK_SECRET: 'tg_wh_secret_123456',
      A9_CARD_MARKET_ENABLED: '1',
    },
    stateStore: {
      getTiming: () => ({ observationSeconds: 43200 }),
      getProtocolState: () => ({ currentRoundId: 1, dataAvailable: false }),
      listRounds: () => [],
      getRound: () => null,
    },
    identityStore: new D1IdentityStore({ db }),
    chestEngine: chests,
    questCardEngine: cards,
    predictionEngine: pred,
    auditLog: new AuditLog({ db }),
    healthChecker: async () => ({ ok: true, db: { bound: true, ok: true, error: 'secret-db-err' }, runnerHeartbeats: [] }),
    broadcaster: { sendBotReply: async () => ({ sent: true }) },
  });
  const hdr = await proveWalletSession(route, wallet, { nowSec: 5000 });

  // 1) POST /api/chests/starter 持久化 X-Idempotency-Key 重放与 409 冲突
  const st1 = await route({
    method: 'POST', pathname: '/api/chests/starter',
    headers: { ...hdr, 'x-idempotency-key': 'starter-k1' }, body: { a: 1 }, nowSec: 5001,
  });
  const st2 = await route({
    method: 'POST', pathname: '/api/chests/starter',
    headers: { ...hdr, 'x-idempotency-key': 'starter-k1' }, body: { a: 1 }, nowSec: 5002,
  });
  const stConflict = await route({
    method: 'POST', pathname: '/api/chests/starter',
    headers: { ...hdr, 'x-idempotency-key': 'starter-k1' }, body: { a: 2 }, nowSec: 5003,
  });
  assert.equal(st1.status, 200);
  assert.deepEqual(st2.body.data, st1.body.data);
  assert.equal(stConflict.status, 409);
  assert.equal(stConflict.body.error.code, 'IDEMPOTENCY_CONFLICT');

  // 2) /api/health 永不向 admin token 提权；/api/admin/health 支持只读 token 并写审计日志；POST 拒绝只读 token
  const pubH = await route({ method: 'GET', pathname: '/api/health', headers: { 'x-a9-admin-token': 'adm_write_1' }, nowSec: 5004 });
  assert.equal(pubH.body.data.checks.db.error, undefined);
  const roH = await route({ method: 'GET', pathname: '/api/admin/health', headers: { 'x-a9-admin-token': 'adm_read_1' }, nowSec: 5005 });
  assert.equal(roH.status, 200);
  assert.equal(roH.body.data.checks.db.error, 'secret-db-err');
  const roPostBlocked = await route({
    method: 'POST', pathname: '/api/admin/prediction/settle',
    headers: { 'x-a9-admin-token': 'adm_read_1' },
    body: { roundId: 1, passed: true, actualQualified: 8 }, nowSec: 5006,
  });
  assert.equal(roPostBlocked.status, 401);
  const audits = (await db.prepare("SELECT action, actor_hint, status_code FROM admin_audit_logs WHERE path = '/api/admin/health'").all()).results;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor_hint, 'admin_ro');

  // 3) 预测结算在链上数据不可用（dataAvailable=false）时 fail-closed 返回 503
  const settleBlocked = await route({
    method: 'POST', pathname: '/api/admin/prediction/settle',
    headers: { 'x-a9-admin-token': 'adm_write_1' },
    body: { roundId: 1, passed: true, actualQualified: 8 }, nowSec: 5007,
  });
  assert.equal(settleBlocked.status, 503);
  assert.equal(settleBlocked.body.error.code, 'CHAIN_STATE_UNAVAILABLE');

  // 4) 畸形 URI 返回 400 而非 500
  const badUri = await route({ method: 'GET', pathname: '/api/user/%E0%A4%A', nowSec: 5008 });
  assert.equal(badUri.status, 400);
  assert.equal(badUri.body.error.code, 'INVALID_URI_ENCODING');

  // 5) 503 错误消息脱敏（绝不泄露 SQLITE 表名或具体余额）
  const routeLeak = createApiRouter({
    env: {
      A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet',
      A9_PILOT_MODE: 'public', A9_REQUIRE_RUNNER_HEARTBEAT: '1',
    },
    stateStore: { getTiming: () => ({}), getProtocolState: () => ({ currentRoundId: 1 }), listRounds: () => [], getRound: () => null },
    identityStore: new D1IdentityStore({ db }),
    presaleEngine: new PresaleEngine({ repo: new D1PresaleRepo({ db }), hotWalletAddress: wallet.address, open: true }),
    runnerHeartbeatReader: async () => ([{
      runnerId: 'r1', role: 'presale', network: 'testnet', lastSeenAt: 5008,
      meta: { executeLive: true, status: 'ok', inventory: { presale: { ok: true, a9AvailableRaw: '123456', gramAvailableNano: '999999999', fetchedAt: 5008 } } },
    }]),
  });
  const hdrLeak = await proveWalletSession(routeLeak, wallet, { nowSec: 5009 });
  const lowInv = await routeLeak({
    method: 'POST', pathname: '/api/presale/intent',
    headers: hdrLeak, body: { skuId: 'chest_bronze' }, nowSec: 5009,
  });
  assert.equal(lowInv.status, 503);
  assert.equal(lowInv.body.error.code, 'HOT_WALLET_LOW_INVENTORY');
  assert.equal(lowInv.body.error.message.includes('123456'), false);

  // 6) Telegram Webhook 按 update_id 幂等去重
  const wh1 = await route({
    method: 'POST', pathname: '/api/telegram/webhook',
    headers: { 'x-telegram-bot-api-secret-token': 'tg_wh_secret_123456' },
    body: { update_id: 90001, message: { text: '/rules', chat: { id: 111, type: 'private' } } },
    nowSec: 5010,
  });
  const whDup = await route({
    method: 'POST', pathname: '/api/telegram/webhook',
    headers: { 'x-telegram-bot-api-secret-token': 'tg_wh_secret_123456' },
    body: { update_id: 90001, message: { text: '/rules', chat: { id: 111, type: 'private' } } },
    nowSec: 5011,
  });
  assert.equal(wh1.body.data.handled, true);
  assert.equal(whDup.body.data.duplicate, true);
  assert.equal(whDup.body.data.handled, false);

  // 7) allowedBrowserOrigin 不再硬编码放行 https://app.a9.lat
  assert.equal(allowedBrowserOrigin('https://app.a9.lat', {}), null);
  assert.equal(allowedBrowserOrigin('https://app.a9.lat', { A9_PUBLIC_ORIGIN: 'https://app.a9.lat' }), 'https://app.a9.lat');
});

test('market-collector 僵尸锁自愈 & market-oracle 粉尘过滤与毛刺拦截', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a9-oracle-lock-'));
  try {
    const archivePath = join(dir, 'archive.json');
    const binding = MARKET_FIXTURE.binding;
    const item = structuredClone(MARKET_FIXTURE.trades.data[0]);
    const t0 = 1795700000;
    item.attributes.block_timestamp = new Date((t0 - 10) * 1000).toISOString();
    // 写入死 PID 僵尸锁
    writeFileSync(`${archivePath}.collect.lock`, JSON.stringify({ pid: 999999999, startedAt: Date.now() - 1000, token: 'stale' }));
    const res = await collectMarketOnce({
      archivePath,
      binding,
      start: t0,
      nowSec: t0 + 300,
      settlementLagSeconds: 0,
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        json: async () => (url.includes('api.ston.fi') ? MARKET_FIXTURE.poolMetadata : { data: [item] }),
      }),
    });
    assert.equal(res.ok, true);

    // 粉尘成交过滤（$0.00 / $0.05 忽略，$1.20 保留）
    const dust = structuredClone(item);
    dust.attributes.volume_in_usd = '0.05';
    dust.attributes.tx_hash = '0xdust';
    const valid = structuredClone(item);
    valid.attributes.volume_in_usd = '1.20';
    valid.attributes.tx_hash = '0xvalid';
    const parsed = normalizeGeckoTerminalTrades({ data: [dust, valid] }, binding);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].txHash, '0xvalid');

    // >50x 单步异常毛刺拦截
    assert.throws(
      () => normalizePriceSamples([
        { ts: 1000, priceUsdE8: '100000' },
        { ts: 1010, priceUsdE8: '6000000' },
      ]),
      /OUTLIER_PRICE_SPIKE_DETECTED/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('阶段 2（Phase 2）回归：0029 索引、SQLite RETURNING、D1 HTTP 重试/防重放、TonCenter 跨实例节流与多页退款、Keyset 游标分页', async () => {
  // 1) 0029 新增 8 个索引已落库且冗余旧索引 idx_quest_card_listings_open_tier_price 已清理
  const db = createSqliteD1(MIGRATIONS);
  const idxNames = new Set(
    (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all()).results.map((r) => r.name),
  );
  assert.equal(idxNames.has('idx_quest_card_listings_open_tier_price'), false);
  for (const name of [
    'idx_presale_orders_wallet_status_expires',
    'idx_presale_payouts_kind_status_updated',
    'idx_hot_wallet_payout_debits_tx',
    'idx_quest_card_listings_status_lock_reconcile',
    'idx_quest_card_listings_seller_updated',
    'idx_quest_card_listings_buyer_updated',
    'idx_auth_wallet_sessions_wallet_net_active',
    'idx_quest_cards_source_ref',
  ]) {
    assert.equal(idxNames.has(name), true, `missing index ${name}`);
  }

  // 2) createSqliteFileD1 支持 RETURNING 语句返回 rows
  const dir = mkdtempSync(join(tmpdir(), 'a9-sqlite-ret-'));
  try {
    const fileDb = createSqliteFileD1(join(dir, 't.sqlite'));
    await fileDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val INTEGER NOT NULL)');
    const ret = await fileDb
      .prepare('INSERT INTO items (id, val) VALUES (?, ?) RETURNING id, val')
      .bind('k1', 42)
      .first();
    assert.deepEqual(ret, { id: 'k1', val: 42 });
    fileDb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3) createD1HttpClient：429/503 自动指数退避重试；TimeoutError 绝不盲目重发
  let attempts = 0;
  const okClient = createD1HttpClient({
    accountId: 'acc',
    databaseId: 'db',
    apiToken: 'tok',
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 503, async json() { return null; } };
      return {
        ok: true,
        status: 200,
        async json() { return { success: true, result: [{ success: true, results: [{ x: 1 }], meta: { changes: 0 } }] }; },
      };
    },
  });
  assert.deepEqual(await okClient.prepare('SELECT 1 AS x').first(), { x: 1 });
  assert.equal(attempts, 2);

  let timeoutAttempts = 0;
  const timeoutClient = createD1HttpClient({
    accountId: 'acc',
    databaseId: 'db',
    apiToken: 'tok',
    fetchImpl: async () => {
      timeoutAttempts += 1;
      const err = new Error('aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    },
  });
  await assert.rejects(() => timeoutClient.prepare('UPDATE t SET a = 1').run(), /timeout/i);
  assert.equal(timeoutAttempts, 1);

  // 4) TonCenterClient：相同 apiBase 跨实例共享节流间隔 + REFUND 支持 >= 2 页（实际支持至 5 页）扫描
  const times = [];
  const sharedBase = 'https://shared-throttle.invalid/api/v2';
  const tcA = new TonCenterClient({
    apiBase: sharedBase,
    minIntervalMs: 60,
    fetchImpl: async () => {
      times.push(Date.now());
      return { ok: true, status: 200, async json() { return { ok: true, result: { balance: '1000', state: 'active' } }; } };
    },
  });
  const tcB = new TonCenterClient({
    apiBase: sharedBase,
    minIntervalMs: 60,
    fetchImpl: async () => {
      times.push(Date.now());
      return { ok: true, status: 200, async json() { return { ok: true, result: { balance: '1000', state: 'active' } }; } };
    },
  });
  await Promise.all([tcA.fetchAccountBalanceNano('0:' + '11'.repeat(32)), tcB.fetchAccountBalanceNano('0:' + '22'.repeat(32))]);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 45, `expected shared interval throttle across instances, got ${times[1] - times[0]}ms`);

  const hotW = (await makeV4R2Wallet()).address;
  const buyerW = (await makeV4R2Wallet()).address;
  const tcRefund = new TonCenterClient({ apiBase: 'https://refund-pages.invalid/api/v2', minIntervalMs: 0 });
  const pagesCalled = [];
  tcRefund._requestV3 = async (path) => {
    const qs = new URLSearchParams(path.split('?')[1] || '');
    if (path.startsWith('/transactions?')) {
      assert.equal(qs.get('account'), buyerW);
      assert.equal(qs.get('hash'), 'ff'.repeat(32));
      return { transactions: [{
        hash: 'ff'.repeat(32), account: buyerW, mc_block_seqno: 21,
        description: { aborted: false, action: { success: true } },
        in_msg: { hash: 'ee'.repeat(32), source: hotW, destination: buyerW, value: '960000000', bounced: false },
      }] };
    }
    assert.ok(path.startsWith('/messages?'));
    const off = Number(qs.get('offset') || 0);
    pagesCalled.push(off);
    if (off === 0) {
      return {
        messages: Array.from({ length: 2 }, () => ({
          destination: buyerW,
          value: '1000000',
          in_msg_tx_hash: 'aa'.repeat(32),
          comment: 'refund:other',
        })),
      };
    }
    return {
      messages: [
        {
          destination: buyerW,
          value: '960000000',
          hash: 'ee'.repeat(32), bounced: false, aborted: false, trace_incomplete: false,
          in_msg_tx_hash: 'ff'.repeat(32),
          comment: 'refund:778899',
        },
      ],
    };
  };
  const refundRes = await tcRefund.verifyOutboundPayout(
    hotW,
    { kind: 'REFUND', recipient: buyerW, amount: '960000000', queryId: '778899', createdAt: 1700000000 },
    { limit: 2, nowSec: 1700000500 },
  );
  assert.equal(refundRes.state, 'CONFIRMED');
  assert.deepEqual(pagesCalled, [0, 2]);

  // 5) 挂单与我的订单 Keyset 游标分页（D1 + Memory）与 offset <= 2000 夹紧
  const team = (await makeV4R2Wallet()).address;
  const seller = (await makeV4R2Wallet()).address;
  const d1Cards = new D1QuestCardEngine({ db, teamWalletAddress: team });
  const memCards = new QuestCardEngine({ db: null, teamWalletAddress: team });
  for (const engine of [d1Cards, memCards]) {
    const createdIds = [];
    for (let i = 0; i < 5; i += 1) {
      const c = await engine.mintCard({ userId: seller, walletAddress: seller, tier: 'T2', tradable: true }, 1000 + i);
      const l = await engine.createListing(
        { userId: seller, walletAddress: seller, cardId: c.cardId, askA9Raw: String(BigInt(10 + i) * A9_RAW) },
        2000 + i,
      );
      createdIds.push(l.listingId);
    }
    const page1 = await engine.listMarketListings({ tier: 'T2', limit: 2 }, 3000);
    assert.equal(page1.items.length, 2);
    assert.ok(page1.nextCursor);
    const page2 = await engine.listMarketListings({ tier: 'T2', limit: 2, cursor: page1.nextCursor }, 3000);
    assert.equal(page2.items.length, 2);
    assert.ok(page2.nextCursor);
    const page3 = await engine.listMarketListings({ tier: 'T2', limit: 2, cursor: page2.nextCursor }, 3000);
    assert.equal(page3.items.length, 1);
    assert.equal(page3.nextCursor, null);
    assert.deepEqual(
      [...page1.items, ...page2.items, ...page3.items].map((x) => x.listingId),
      createdIds,
    );

    const o1 = await engine.listUserMarketOrders({ userId: seller, limit: 2 }, 3000);
    const o2 = await engine.listUserMarketOrders({ userId: seller, limit: 2, cursor: o1.nextCursor }, 3000);
    assert.equal(o1.items.length, 2);
    assert.equal(o2.items.length, 2);
    assert.notEqual(o1.items[0].listingId, o2.items[0].listingId);

    // offset 超出 2000 时严格夹紧至 2000
    const clamped = await engine.listMarketListings({ tier: 'T2', limit: 2, offset: 99999 }, 3000);
    assert.equal(clamped.offset, 2000);
  }
});

test('阶段 4（Phase 4）运维脚本：d1-backup-drill 迁移一致性演练与 external-uptime-check 探活校验', async () => {
  const drill = runBackupDrill();
  assert.equal(drill.ok, true);
  assert.equal(drill.latestMigration, MIGRATIONS.at(-1).split('/').at(-1));
  assert.deepEqual(drill.integrity, ['ok']);
  assert.ok(drill.objectsCount >= 139);

  const upRes = await checkUptime({
    baseUrl: 'https://uptime-probe.invalid',
    maxMs: 2000,
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      async json() {
        const syncedAt = Date.now();
        if (url.endsWith('/api/health')) return { ok: true, data: { status: 'ok', version: '17.3.0', alive: true, ready: true,
          checks: { ready: true, network: 'mainnet', protocolVersion: 'v17', phase: 'readonly',
            chain: { dataAvailable: true, state: 'NO_ROUND', syncedAt }, runner: { required: false, status: 'NOT_REQUIRED' }, runnerHeartbeats: [] } } };
        return { ok: true, data: { network: 'mainnet', protocolVersion: 'v17', syncedAt, poolState: { dataAvailable: true, currentRoundId: 0 } } };
      },
    }),
  });
  assert.equal(upRes.ok, true);
  assert.equal(upRes.health.version, '17.3.0');
  assert.equal(upRes.config.dataAvailable, true);

  await assert.rejects(
    () => checkUptime({
      baseUrl: 'https://uptime-probe.invalid',
      fetchImpl: async () => ({ ok: false, status: 503, async json() { return { ok: false }; } }),
    }),
    /503/,
  );
});

test('P1-1：续租失租立即中止后续出账广播，且 completeA9 / markPayoutNeedsReview 乐观锁冲突不撕裂订单与返佣表', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const repo = new D1PresaleRepo({ db });
  const hot = (await makeV4R2Wallet()).address;
  const buyer = (await makeV4R2Wallet()).address;
  const ref = (await makeV4R2Wallet()).address;

  const checkout = { hotWalletAddress: hot, network: 'testnet', jettonMasterAddress: '0:' + 'a2'.repeat(32) };
  const amount = CHEST_MALL_CATALOG.chest_bronze.baseA9Raw;
  await db.batch([
    ...fixturePayoutOrder(db, checkout, { id: 'ord_c1', buyer, ref, inbound: 'in_c1', updatedAt: 100 }),
    db.prepare(`INSERT INTO presale_payouts(payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, created_at, updated_at)
                VALUES('a9:ord_c1', 'ord_c1', 'in_c1', 'A9', ?, ?, '701', 'SENT', 1, 0, 100, 100)`).bind(buyer, amount),
    ...fixturePayoutOrder(db, checkout, { id: 'ord_c2', buyer, inbound: 'in_c2', updatedAt: 101 }),
    db.prepare(`INSERT INTO presale_payouts(payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, created_at, updated_at)
                VALUES('a9:ord_c2', 'ord_c2', 'in_c2', 'A9', ?, ?, '702', 'PENDING', 0, 0, 101, 101)`).bind(buyer, amount),
  ]);

  // 1) completeA9 与 markPayoutNeedsReview 乐观锁失配时，presale_orders 必须保持原状，且不入队返佣/发卡任务
  const proof = confirmedA9Fixture(await repo.getPayout('a9:ord_c1'), hot, { master: checkout.jettonMasterAddress });
  const okComplete = await repo.completeA9(
    'a9:ord_c1',
    'ord_c1',
    proof.txHash,
    { orderId: 'ord_c1', referrer: ref, amountRaw: '10', status: 'PENDING', createdAt: 200, updatedAt: 200 },
    200,
    { expectAttempts: 99, expectQueryId: '701', a9Receipt: proof.a9Receipt },
  );
  assert.equal(okComplete, false);
  const okReview = await repo.markPayoutNeedsReview('a9:ord_c1', 'A9', 'ord_c1', 'in_c1', 'stale', 200, { expectAttempts: 99, expectQueryId: '701' });
  assert.equal(okReview, false);
  assert.equal((await db.prepare("SELECT status FROM presale_orders WHERE order_id = 'ord_c1'").first()).status, 'PAYOUT_PENDING');
  assert.equal(await db.prepare("SELECT order_id FROM presale_referral_credits WHERE order_id = 'ord_c1'").first(), null);
  assert.equal(await db.prepare("SELECT order_id FROM quest_card_chest_jobs WHERE order_id = 'ord_c1'").first(), null);

  // 2) renewRunnerLease 返回 false（已被接管失租）时立即置 skipped=true 并中止后续广播
  let renewCalls = 0;
  let broadcastCalls = 0;
  const origRenew = repo.renewRunnerLease.bind(repo);
  repo.renewRunnerLease = async (...args) => {
    renewCalls += 1;
    if (renewCalls >= 2) return false;
    return origRenew(...args);
  };
  const engine = new PresaleEngine({ repo, ...checkout, requireRunnerLease: true });
  const res = await engine.processPayouts(300, {
    a9Broadcaster: async () => {
      broadcastCalls += 1;
      return { txHash: 'tx_should_not_run' };
    },
    verifier: async () => ({ state: 'PENDING' }),
  });
  assert.equal(res.skipped, true);
  assert.equal(res.review, 0, 'the valid quote must not divert the payout into review');
  assert.equal((await repo.getPayout('a9:ord_c1')).status, 'SENT');
  assert.equal((await repo.getPayout('a9:ord_c2')).status, 'PENDING');
  assert.equal(broadcastCalls, 0);
});

test('P1-3：免费箱 OPENING 在 60 秒活跃期内拒并发，超过 60 秒支持超时接管并完成发卡', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const wallet = (await makeV4R2Wallet()).address;
  const qce = new D1QuestCardEngine({ db });
  const chests = new D1ChestEngine({ db, questCardEngine: qce });
  const starter = await chests.claimStarterBronzeChests({ userId: wallet, walletAddress: wallet }, 1000);
  const chestId = starter.chests[0].chestId;

  // 模拟在 2000s 陷入孤儿 OPENING 状态
  await db.prepare("UPDATE user_chests SET status = 'OPENING', updated_at = 2000 WHERE chest_id = ?").bind(chestId).run();

  await assert.rejects(
    () => chests.openChest({ chestId, userId: wallet, walletAddress: wallet, questCardEngine: qce }, 2030),
    (e) => e?.code === 'CONCURRENT_OPEN',
  );

  const recovered = await chests.openChest({ chestId, userId: wallet, walletAddress: wallet, questCardEngine: qce }, 2061);
  assert.equal(recovered.chest.status, 'OPENED');
  assert.equal(recovered.issuedCards.length, 2);
});

test('P2-3/P2-4/P2-5：D1 HTTP 写 SQL 禁重放、Cron 清理 0028 幂等与去重表、0030 索引、Runner 仅消费 1 次返佣并传完整订单', async () => {
  // 1) P2-3: 写 SQL 遇到 HTTP 502 不得重放，只读 SELECT 允许重试
  let writeAttempts = 0;
  const writeClient = createD1HttpClient({
    accountId: 'acc',
    databaseId: 'db',
    apiToken: 'tok',
    fetchImpl: async () => {
      writeAttempts += 1;
      return { ok: false, status: 502, async json() { return null; } };
    },
  });
  await assert.rejects(() => writeClient.prepare('INSERT INTO t VALUES (1)').run(), /D1 HTTP 502/);
  assert.equal(writeAttempts, 1);

  let readAttempts = 0;
  const readClient = createD1HttpClient({
    accountId: 'acc',
    databaseId: 'db',
    apiToken: 'tok',
    fetchImpl: async () => {
      readAttempts += 1;
      if (readAttempts === 1) return { ok: false, status: 502, async json() { return null; } };
      return { ok: true, status: 200, async json() { return { success: true, result: [{ success: true, results: [{ ok: 1 }], meta: { changes: 0 } }] }; } };
    },
  });
  assert.deepEqual(await readClient.prepare('SELECT 1 AS ok').first(), { ok: 1 });
  assert.equal(readAttempts, 2);

  // 2) P2-4: cfWorker.scheduled 清理过期 api_idempotency_keys 与超期 telegram_webhook_updates，保留新鲜行；校验 0030 索引
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare('INSERT INTO api_idempotency_keys(scope, user_id, idempotency_key, request_hash, status_code, response_json, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?)')
      .bind('s1', 'u1', 'old_k', 'h1', 200, '{}', 100, 100),
    db.prepare('INSERT INTO api_idempotency_keys(scope, user_id, idempotency_key, request_hash, status_code, response_json, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?)')
      .bind('s1', 'u1', 'fresh_k', 'h2', 200, '{}', nowSec, nowSec + 3600),
    db.prepare('INSERT INTO telegram_webhook_updates(update_id, received_at) VALUES(?, ?)').bind(101, 100),
    db.prepare('INSERT INTO telegram_webhook_updates(update_id, received_at) VALUES(?, ?)').bind(102, nowSec),
  ]);
  await cfWorker.scheduled({}, { DB: db, A9_NETWORK: 'testnet' });
  assert.equal(await db.prepare("SELECT idempotency_key FROM api_idempotency_keys WHERE idempotency_key = 'old_k'").first(), null);
  assert.ok(await db.prepare("SELECT idempotency_key FROM api_idempotency_keys WHERE idempotency_key = 'fresh_k'").first());
  assert.equal(await db.prepare('SELECT update_id FROM telegram_webhook_updates WHERE update_id = 101').first(), null);
  assert.ok(await db.prepare('SELECT update_id FROM telegram_webhook_updates WHERE update_id = 102').first());
  assert.ok(await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_quest_card_listings_seller_created'").first());
  assert.ok(await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_quest_card_listings_buyer_created'").first());

  // 3) P2-5: D1 模式下 PresalePayoutRunner.tick() 仅通过 processReferralCredits 消费 1 次，且传入完整 orderLookup
  const hot = (await makeV4R2Wallet()).address;
  const buyer = (await makeV4R2Wallet()).address;
  const ref = (await makeV4R2Wallet()).address;
  const qce = new D1QuestCardEngine({ db });
  const notices = [];
  const presale = new D1PresaleStore({
    db,
    hotWalletAddress: hot,
    open: true,
    questCardEngine: qce,
    broadcaster: {
      async notifyReferralCardReward(evt) {
        notices.push(evt);
      },
    },
  });
  await db.prepare(
    `INSERT INTO presale_orders(order_id, wallet_address, wallet_key, referrer_id, ton_nano, a9_amount_raw, memo, status, inbound_tx_hash, sku_id, created_at, updated_at)
     VALUES('ord_ref_single', ?, ?, ?, '990000000', '1500000000000', 'buy:rs', 'PAYOUT_PENDING', 'in_rs', 'chest_bronze', ?, ?)`,
  ).bind(buyer, buyer, ref, nowSec - 10, nowSec - 10).run();
  await db.prepare(
    `UPDATE presale_orders SET status = 'COMPLETED', updated_at = ? WHERE order_id = 'ord_ref_single'`,
  ).bind(nowSec).run();

  const runner = new PresalePayoutRunner({
    engine: presale,
    tonCenter: { fetchInboundTransfersSince: async () => ({ transfers: [], nextCursor: null, scanComplete: true }) },
    a9Broadcaster: async () => ({ txHash: 'unused' }),
    execute: true,
    logger: { log() {}, error() {} },
  });
  const tickRes = await runner.tick(nowSec + 1);
  assert.deepEqual(tickRes.errors, []);
  assert.equal(tickRes.credited, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].order.walletAddress, buyer);
});
