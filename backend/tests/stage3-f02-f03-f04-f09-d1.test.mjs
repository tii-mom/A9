import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initLocal } from '../db/init-local.mjs';
import { schemaSnapshot, compareSnapshots, migratedReferenceDb, baselineDb } from '../db/check-schema.mjs';
import { createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import {
  PresaleEngine,
  validateInventorySnapshot,
  DEFAULT_REFUND_RESERVE_BUFFER_NANO,
  DEFAULT_MIN_GRAM_FLOOR_NANO,
  JETTON_TRANSFER_GAS_NANO,
  DELIVERY_GAS_FEE_NANO,
  REFUND_GAS_FEE_NANO,
  LATE_PAYMENT_RESERVE_GRACE_SEC,
} from '../src/presale-hotwallet.mjs';
import { CHEST_MALL_CATALOG } from '../src/chest-engine.mjs';
import { makeCheckoutQuote } from '../src/presale-checkout-quote.mjs';
import {
  reserveCardA9LiabilityAtomic,
  transitionCardA9Liability,
  reconcileCardA9Reserve,
} from '../src/d1-card-liability-reserve.mjs';
import { isolatedCheckout } from './helpers/checkout-worker.mjs';
import { privateClient } from '../../packages/pulse/transactions/client.js';

const BACKEND_ROOT = resolve(import.meta.dirname, '..');
const HOT_WALLET = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
const USER_A = 'EQD__________________________________________0vo';
const USER_B = '0:1111111111111111111111111111111111111111111111111111111111111111';
const USER_B_KEY = '0:1111111111111111111111111111111111111111111111111111111111111111';
const USER_A_KEY = '0:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
const NOW = 1_800_000_000;

function makeOrder(id, memo, { skuId = 'chest_legendary', wallet = USER_A, walletKey = USER_A_KEY, now = NOW, expiresAt = NOW + 1800 } = {}) {
  const sku = CHEST_MALL_CATALOG[skuId];
  const priceNano = BigInt(sku.priceNano);
  const order = {
    orderId: id,
    walletAddress: wallet,
    walletKey,
    tgUserId: null,
    referrerId: null,
    skuId,
    openMode: 'INSTANT',
    tonNano: priceNano,
    a9AmountRaw: BigInt(sku.baseA9Raw),
    memo,
    status: 'PENDING_PAYMENT',
    expiresAt,
    createdAt: now,
    updatedAt: now,
  };
  order.checkoutQuoteJson = makeCheckoutQuote(order, {
    network: 'mainnet',
    jettonMasterAddress: null,
    saleWalletAddress: HOT_WALLET,
    hotWalletAddress: HOT_WALLET,
    deliveryFeeNano: DELIVERY_GAS_FEE_NANO,
    refundFeeNano: REFUND_GAS_FEE_NANO,
    userFaultFeeNano: null,
  });
  return order;
}

function makeResv(id, skuId = 'chest_legendary') {
  return {
    orderId: id,
    skuId,
    reservedBonusRaw: 0n,
    bonusStatus: 'SETTLED',
    referralStatus: 'NONE',
    promoCardTier: null,
    promoCardCount: 0,
    promoCardStatus: 'NONE',
  };
}

async function openFreshD1(t) {
  const dir = mkdtempSync(join(tmpdir(), 'a9-stage3-d1-'));
  const file = join(dir, 'db.sqlite');
  initLocal(file);
  const db = createSqliteFileD1(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, file, dir };
}

async function seedRound1(db) {
  await db.prepare(
    `INSERT OR IGNORE INTO rounds_cache (round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at)
     VALUES (1, 'OPEN', '174000', '116000', ?, ?)`,
  ).bind(NOW - 100, NOW + 86400).run();
}

test('F-02 D1: forced concurrent read-before-write allows ONLY ONE 500.06 GRAM order on 501 GRAM balance', async (t) => {
  const { db } = await openFreshD1(t);
  await seedRound1(db);

  // 制造并发屏障：两个请求必须都完成各自的前置查询后，才能同时进入 db.batch()。
  let entered = 0;
  let releaseBarrier;
  const barrier = new Promise((r) => { releaseBarrier = r; });
  const wrappedDb = {
    prepare: (...args) => db.prepare(...args),
    batch: async (stmts) => {
      entered += 1;
      if (entered === 2) releaseBarrier();
      if (entered < 2) await barrier;
      return db.batch(stmts);
    },
  };

  const repo = new D1PresaleRepo({ db: wrappedDb });
  const snap501 = {
    presale: {
      a9Raw: 100_000_000_000_000_000n,
      gramNano: 501_000_000_000n,
      gramAvailableNano: 501_000_000_000n,
      gramCapNano: 501_000_000_000n,
      gramBalanceBasis: 'total',
    },
  };
  const [r1, r2] = await Promise.all([
    repo.createOrderAtomic(
      makeOrder('ord_race_1', 'memo_race_1', { wallet: USER_A, walletKey: USER_A_KEY }),
      makeResv('ord_race_1'),
      { capA9Raw: 100_000_000_000_000_000n, userQuotaNano: null, nowSec: NOW, inventorySnapshot: snap501 },
    ),
    repo.createOrderAtomic(
      makeOrder('ord_race_2', 'memo_race_2', { wallet: USER_B, walletKey: USER_B_KEY }),
      makeResv('ord_race_2'),
      { capA9Raw: 100_000_000_000_000_000n, userQuotaNano: null, nowSec: NOW, inventorySnapshot: snap501 },
    ),
  ]);
  const okCount = [r1, r2].filter((r) => r.ok).length;
  const failCount = [r1, r2].filter((r) => !r.ok && r.code === 'HOT_WALLET_LOW_INVENTORY').length;
  assert.equal(okCount, 1, `expected exactly 1 success, got r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`);
  assert.equal(failCount, 1, `expected exactly 1 HOT_WALLET_LOW_INVENTORY rejection`);

  const orderCount = (await db.prepare('SELECT COUNT(*) AS n FROM presale_orders').first()).n;
  const resvCount = (await db.prepare("SELECT COUNT(*) AS n FROM presale_gram_reservations WHERE status = 'RESERVED'").first()).n;
  assert.equal(orderCount, 1);
  assert.equal(resvCount, 1);
});

test('F-02 D1: two independent SQLite clients racing on same physical DB file allow only one 500.06 GRAM order', async (t) => {
  const { file } = await openFreshD1(t);
  const db1 = createSqliteFileD1(file);
  const db2 = createSqliteFileD1(file);
  t.after(() => {
    db1.close();
    db2.close();
  });
  await seedRound1(db1);

  const repo1 = new D1PresaleRepo({ db: db1 });
  const repo2 = new D1PresaleRepo({ db: db2 });
  const snap501 = {
    presale: {
      a9Raw: 100_000_000_000_000_000n,
      gramNano: 501_000_000_000n,
      gramCapNano: 501_000_000_000n,
      gramBalanceBasis: 'total',
    },
  };
  const [r1, r2] = await Promise.all([
    repo1.createOrderAtomic(
      makeOrder('ord_cli_1', 'memo_cli_1', { wallet: USER_A, walletKey: USER_A_KEY }),
      makeResv('ord_cli_1'),
      { capA9Raw: 100_000_000_000_000_000n, userQuotaNano: null, nowSec: NOW, inventorySnapshot: snap501 },
    ),
    repo2.createOrderAtomic(
      makeOrder('ord_cli_2', 'memo_cli_2', { wallet: USER_B, walletKey: USER_B_KEY }),
      makeResv('ord_cli_2'),
      { capA9Raw: 100_000_000_000_000_000n, userQuotaNano: null, nowSec: NOW, inventorySnapshot: snap501 },
    ),
  ]);
  assert.equal([r1, r2].filter((r) => r.ok).length, 1);
  assert.equal([r1, r2].filter((r) => !r.ok && r.code === 'HOT_WALLET_LOW_INVENTORY').length, 1);
});

test('F-02: gramNano takes precedence over net gramAvailableNano (no double subtraction) and missing GRAM fails closed', async (t) => {
  const snap = validateInventorySnapshot(
    {
      presale: {
        fetchedAt: NOW,
        a9Raw: '10000000000000000',
        gramNano: '600000000000',
        gramAvailableNano: '99000000000', // net balance after subtracting obligations
      },
    },
    { nowSec: NOW, maxStaleSec: 120, requireGramBalance: true },
  );
  assert.equal(snap.presale.gramBalanceBasis, 'total');
  assert.equal(snap.presale.gramCapNano, 600_000_000_000n);
  assert.equal(snap.presale.gramNano, 600_000_000_000n);
  assert.equal(snap.presale.gramAvailableNano, 99_000_000_000n);

  assert.throws(
    () => validateInventorySnapshot(
      { presale: { fetchedAt: NOW, a9Raw: '10000000000000000' } },
      { nowSec: NOW, maxStaleSec: 120, requireGramBalance: true },
    ),
    /missing GRAM balance/,
  );

  const { db } = await openFreshD1(t);
  await seedRound1(db);
  const repo = new D1PresaleRepo({ db });

  // 第一单 500.06 GRAM 占用 500.11 GRAM；总余额 1001 GRAM 时（即使净余额报 500.89），
  // 若错误拿净余额再减一次已用责任会误拒第二单；用总余额 gramNano 则第二单正确通过！
  const snap1001 = {
    presale: {
      a9Raw: 100_000_000_000_000_000n,
      gramNano: 1001_000_000_000n,
      gramAvailableNano: 500_890_000_000n,
      gramCapNano: 1001_000_000_000n,
      gramBalanceBasis: 'total',
    },
  };
  const first = await repo.createOrderAtomic(
    makeOrder('ord_nd_1', 'memo_nd_1', { wallet: USER_A, walletKey: USER_A_KEY }),
    makeResv('ord_nd_1'),
    { capA9Raw: 100_000_000_000_000_000n, userQuotaNano: null, nowSec: NOW, inventorySnapshot: snap1001 },
  );
  const second = await repo.createOrderAtomic(
    makeOrder('ord_nd_2', 'memo_nd_2', { wallet: USER_B, walletKey: USER_B_KEY }),
    makeResv('ord_nd_2'),
    { capA9Raw: 100_000_000_000_000_000n, userQuotaNano: null, nowSec: NOW, inventorySnapshot: snap1001 },
  );
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
});

test('F-02 D1: late payment grace window retains reserve; past grace without inbound releases it; all 6 SKUs obey exact floors', async (t) => {
  const { db } = await openFreshD1(t);
  await seedRound1(db);
  const repo = new D1PresaleRepo({ db });

  // 1) 六档宝箱全部验证最低边界
  for (const [skuId, sku] of Object.entries(CHEST_MALL_CATALOG)) {
    const exactNeed = BigInt(sku.totalPayNano) + BigInt(JETTON_TRANSFER_GAS_NANO)
      + DEFAULT_REFUND_RESERVE_BUFFER_NANO + DEFAULT_MIN_GRAM_FLOOR_NANO;
    const shortRes = await repo.createOrderAtomic(
      makeOrder(`ord_s_${skuId}`, `memo_s_${skuId}`, { skuId }),
      makeResv(`ord_s_${skuId}`, skuId),
      {
        capA9Raw: 100_000_000_000_000_000n,
        userQuotaNano: null,
        nowSec: NOW,
        inventorySnapshot: { presale: { a9Raw: 100_000_000_000_000_000n, gramNano: exactNeed - 1n, gramCapNano: exactNeed - 1n, gramBalanceBasis: 'total' } },
      },
    );
    assert.equal(shortRes.ok, false, `${skuId} should reject 1 nano short`);
    assert.equal(shortRes.code, 'HOT_WALLET_LOW_INVENTORY');
  }

  // 2) 迟到付款宽限期内不得释放责任
  const legNeed = BigInt(CHEST_MALL_CATALOG.chest_legendary.totalPayNano) + BigInt(JETTON_TRANSFER_GAS_NANO)
    + DEFAULT_REFUND_RESERVE_BUFFER_NANO + DEFAULT_MIN_GRAM_FLOOR_NANO;
  const rOld = await repo.createOrderAtomic(
    makeOrder('ord_exp_1', 'memo_exp_1', { skuId: 'chest_legendary', expiresAt: NOW + 10 }),
    makeResv('ord_exp_1', 'chest_legendary'),
    {
      capA9Raw: 100_000_000_000_000_000n,
      userQuotaNano: null,
      nowSec: NOW,
      inventorySnapshot: { presale: { a9Raw: 100_000_000_000_000_000n, gramNano: legNeed, gramCapNano: legNeed, gramBalanceBasis: 'total' } },
    },
  );
  assert.equal(rOld.ok, true);
  await repo.releaseExpiredOrRefundedReservations(NOW + 11);
  assert.equal((await repo.getOrder('ord_exp_1')).status, 'EXPIRED');

  // 刚过期 100s，仍在 LATE_PAYMENT_RESERVE_GRACE_SEC 窗口内 -> 不可释放给新订单！
  const blockedDuringGrace = await repo.createOrderAtomic(
    makeOrder('ord_exp_2', 'memo_exp_2', { skuId: 'chest_legendary', wallet: USER_B, walletKey: USER_B_KEY, now: NOW + 110 }),
    makeResv('ord_exp_2', 'chest_legendary'),
    {
      capA9Raw: 100_000_000_000_000_000n,
      userQuotaNano: null,
      nowSec: NOW + 110,
      inventorySnapshot: { presale: { a9Raw: 100_000_000_000_000_000n, gramNano: legNeed, gramCapNano: legNeed, gramBalanceBasis: 'total' } },
    },
  );
  assert.equal(blockedDuringGrace.ok, false);
  assert.equal(blockedDuringGrace.code, 'HOT_WALLET_LOW_INVENTORY');

  // 超过宽限期且无入账 -> 可安全释放并接新单
  const afterGraceNow = NOW + 10 + LATE_PAYMENT_RESERVE_GRACE_SEC + 1;
  assert.equal(await repo.releaseExpiredGramReservations(afterGraceNow - 1), 0);
  assert.ok(await repo._presaleOutstandingGramNano(afterGraceNow) > 0n);
  const duringScan = await repo.createOrderAtomic(
    makeOrder('ord_exp_scan', 'memo_exp_scan', { wallet: USER_B, walletKey: USER_B_KEY, now: afterGraceNow, expiresAt: afterGraceNow + 1800 }),
    makeResv('ord_exp_scan'), { capA9Raw: 100_000_000_000_000_000n, nowSec: afterGraceNow,
      inventorySnapshot: { presale: { a9Raw: 100_000_000_000_000_000n, gramNano: legNeed, gramCapNano: legNeed } } });
  assert.equal(duringScan.code, 'HOT_WALLET_LOW_INVENTORY');
  assert.equal(await repo.releaseExpiredGramReservations(afterGraceNow), 1);
  assert.equal(await repo.releaseExpiredGramReservations(afterGraceNow + 1), 0);
  assert.equal(await repo._presaleOutstandingGramNano(afterGraceNow), 0n);
  const okAfterGrace = await repo.createOrderAtomic(
    makeOrder('ord_exp_3', 'memo_exp_3', { skuId: 'chest_legendary', wallet: USER_B, walletKey: USER_B_KEY, now: afterGraceNow, expiresAt: afterGraceNow + 1800 }),
    makeResv('ord_exp_3', 'chest_legendary'),
    {
      capA9Raw: 100_000_000_000_000_000n,
      userQuotaNano: null,
      nowSec: afterGraceNow,
      inventorySnapshot: { presale: { a9Raw: 100_000_000_000_000_000n, gramNano: legNeed, gramCapNano: legNeed, gramBalanceBasis: 'total' } },
    },
  );
  assert.equal(okAfterGrace.ok, true);
  assert.ok(REFUND_GAS_FEE_NANO > 0n);
});

test('F-03 D1: card A9 liability atomic reservation prevents concurrent over-commit and isolates escrow', async (t) => {
  const { db } = await openFreshD1(t);
  const avail = 100_000_000_000n; // 100 A9
  const req60 = 60_000_000_000n;  // 60 A9

  // 并发两笔 60 A9 抢占 100 A9 -> 仅 1 笔成功
  const [a, b] = await Promise.all([
    reserveCardA9LiabilityAtomic(db, {
      category: 'MARKET',
      ownerRef: 'listing:L1',
      sourceWallet: USER_A,
      recipientWallet: USER_B,
      amountA9Raw: req60,
      availableA9Raw: avail,
      nowSec: NOW,
    }),
    reserveCardA9LiabilityAtomic(db, {
      category: 'OFFICIAL_CAP',
      ownerRef: 'intent:I1',
      sourceWallet: USER_A,
      recipientWallet: USER_B,
      amountA9Raw: req60,
      availableA9Raw: avail,
      nowSec: NOW,
    }),
  ]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  assert.equal([a, b].filter((x) => !x.ok && x.code === 'CARD_A9_RESERVE_INSUFFICIENT').length, 1);
  assert.equal(a.reserveIncluded, false);
  assert.equal(b.reserveIncluded, false);

  const winner = a.ok ? a.reservation : b.reservation;
  // 幂等重放不重复锁定
  const replay = await reserveCardA9LiabilityAtomic(db, {
    category: winner.category,
    ownerRef: winner.ownerRef,
    sourceWallet: USER_A,
    recipientWallet: USER_B,
    amountA9Raw: req60,
    availableA9Raw: avail,
    nowSec: NOW,
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);

  // 托管资金单独记账，不重复占用 sourceWallet 的可用 A9
  const escrowed = await reserveCardA9LiabilityAtomic(db, {
    category: 'MARKET',
    ownerRef: 'listing:ESC1',
    sourceWallet: USER_A,
    amountA9Raw: 500_000_000_000n,
    escrowed: true,
    escrowRef: 'escrow-contract-1',
    nowSec: NOW,
  });
  assert.equal(escrowed.ok, true);
  assert.equal(escrowed.reservation.status, 'ESCROWED');

  // 独立对账：只扣非托管 60 A9，不扣托管 500 A9
  const rec = await reconcileCardA9Reserve(db, { sourceWallet: USER_A, onChainA9Raw: avail });
  assert.equal(rec.status, 'OK');
  assert.equal(rec.reserveIncluded, false);
  assert.equal(rec.activeReservedA9Raw, '60000000000');
  assert.equal(rec.escrowedA9Raw, '500000000000');
  assert.equal(rec.availableA9Raw, '40000000000');

  // 释放后可重新预留
  const tr = await transitionCardA9Liability(db, {
    ownerRef: winner.ownerRef,
    fromStatuses: ['RESERVED'],
    toStatus: 'RELEASED',
    reason: 'RESOLVED',
    nowSec: NOW + 10,
  });
  assert.equal(tr.ok, true);
  const recAfter = await reconcileCardA9Reserve(db, { sourceWallet: USER_A, onChainA9Raw: avail });
  assert.equal(recAfter.activeReservedA9Raw, '0');
  assert.equal(recAfter.availableA9Raw, '100000000000');
});

test('F-04: old prod release 0001 -> 0002 -> 0003 -> 0004 upgrade preserves data and matches baseline & migrations', () => {
  // 路径 A：模拟已有生产 D1（仅应用过旧版 0001_a9_v175_bootstrap.sql）
  const prod = new DatabaseSync(':memory:');
  prod.exec(readFileSync(join(BACKEND_ROOT, 'db/release/0001_a9_v175_bootstrap.sql'), 'utf8'));
  // 验证升级前确实缺新列
  const oldInboundCols = prod.prepare('PRAGMA table_info(presale_inbound_txs)').all().map((c) => c.name);
  assert.equal(oldInboundCols.includes('to_address'), false);
  // 写入一条历史数据，验证升级不丢数据
  prod.prepare(
    `INSERT INTO presale_inbound_txs (tx_hash, value_nano, decision, created_at) VALUES ('hist_tx_1', '1000000000', 'IGNORE_DUST', ?)`,
  ).run(NOW);

  // 执行增量升级 0002 -> 0003 -> 0004
  prod.exec(readFileSync(join(BACKEND_ROOT, 'db/release/0002_presale_inbound_to_address.sql'), 'utf8'));
  prod.exec(readFileSync(join(BACKEND_ROOT, 'db/release/0003_auth_session_tg_user_id.sql'), 'utf8'));
  prod.exec(readFileSync(join(BACKEND_ROOT, 'db/release/0004_presale_gram_and_card_a9_reserves.sql'), 'utf8'));
  // 重复执行 0004 必须幂等
  prod.exec(readFileSync(join(BACKEND_ROOT, 'db/release/0004_presale_gram_and_card_a9_reserves.sql'), 'utf8'));

  const histRow = prod.prepare("SELECT tx_hash, to_address FROM presale_inbound_txs WHERE tx_hash = 'hist_tx_1'").get();
  assert.equal(histRow.tx_hash, 'hist_tx_1');
  assert.equal(histRow.to_address, null); // 历史未知地址保持 NULL，绝不伪造！

  // Verify both frozen schemas before the isolated incremental migration.
  const { db: base } = baselineDb();
  assert.deepEqual(schemaSnapshot(prod), schemaSnapshot(base));
  const incremental = readFileSync(join(BACKEND_ROOT, 'migrations/0050_v175_round_oracle.sql'), 'utf8');
  prod.exec(incremental);
  base.exec(incremental);
  const vault = readFileSync(join(BACKEND_ROOT, 'migrations/0051_presale_box_vault.sql'), 'utf8') +
    readFileSync(join(BACKEND_ROOT, 'migrations/0052_presale_box_reward_id.sql'), 'utf8');
  prod.exec(vault);
  base.exec(vault);
  const { db: mig } = migratedReferenceDb(BACKEND_ROOT);

  const snapProd = schemaSnapshot(prod);
  const snapBase = schemaSnapshot(base);
  const snapMig = schemaSnapshot(mig);

  // 排除 0001 自带的 d1_migrations（若存在）后逐对象对比
  const stripMeta = (arr) => arr.filter((o) => o.name !== 'd1_migrations');
  const diffProdBase = compareSnapshots(stripMeta(snapBase), stripMeta(snapProd));
  const diffBaseMig = compareSnapshots(stripMeta(snapMig), stripMeta(snapBase));
  assert.equal(diffProdBase.equal, true, `prod upgrade != baseline: ${JSON.stringify(diffProdBase)}`);
  assert.equal(diffBaseMig.equal, true, `baseline != migrations: ${JSON.stringify(diffBaseMig)}`);

  prod.close();
  base.close();
  mig.close();
});

test('F-09 HTTP: /api/me and /api/auth/session distinguish current TG session auth from historical wallet link', async (t) => {
  const api = await isolatedCheckout(t);
  api.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '1';
  const app = 'https://app.a9.lat';
  const web = 'https://a9.lat';

  // 1) 先用 Telegram initData 登录建立钱包历史绑定
  const mini = privateClient({ surface: 'mini', origin: app, request: api.transport(app, { telegramUserId: '7001' }) });
  t.after(() => mini.clear());
  await mini.login(api.connect(app));
  const miniMe = await mini.get('/api/me');
  const miniSess = await mini.get('/api/auth/session');
  assert.equal(miniMe.telegramBound, true);
  assert.equal(miniMe.telegramSessionAuthenticated, true);
  assert.equal(miniMe.telegramWalletLinked, true);
  assert.equal(miniSess.telegramBound, true);
  assert.equal(miniSess.telegramSessionAuthenticated, true);
  assert.equal(miniSess.telegramWalletLinked, true);

  // 2) 同一个钱包在普通浏览器（无 initData）获取 mini Bearer 会话
  const browserMini = privateClient({ surface: 'mini', origin: app, request: api.transport(app, { telegramUserId: null }) });
  t.after(() => browserMini.clear());
  await browserMini.login(api.connect(app));
  const brMe = await browserMini.get('/api/me');
  const brSess = await browserMini.get('/api/auth/session');
  assert.equal(brMe.telegramBound, false, 'ordinary browser session must NOT claim telegramBound=true');
  assert.equal(brMe.telegramSessionAuthenticated, false);
  assert.equal(brMe.telegramWalletLinked, true, 'historical wallet link stays separately visible');
  assert.equal(brSess.telegramBound, false, '/api/auth/session must match /api/me and checkout gate');
  assert.equal(brSess.telegramSessionAuthenticated, false);
  assert.equal(brSess.telegramWalletLinked, true);

  // 支付门禁同样拒绝该无 TG 身份会话
  await assert.rejects(
    browserMini.post('/api/presale/intent', { walletAddress: api.wallet, skuId: 'chest_bronze', openMode: 'INSTANT' }, 'f09-browser-mini-denied'),
    (e) => e.code === 'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA',
  );

  // 普通网页渠道仍不受影响
  const webClient = privateClient({ surface: 'web', origin: web, request: api.transport(web) });
  t.after(() => webClient.clear());
  await webClient.login(api.connect(web));
  const webMe = await webClient.get('/api/me');
  assert.equal(webMe.telegramBound, false);
  assert.equal(webMe.telegramWalletLinked, true);
});

test('gas-only admits all six mainnet intents on a single 1 GRAM snapshot, reserves gas but preserves quotes', async t => {
  const {db}=await openFreshD1(t);
  const engine=new PresaleEngine({repo:new D1PresaleRepo({db}),network:'mainnet',hotWalletAddress:HOT_WALLET,
    saleWalletAddress:USER_B, open:true, gramReserveMode:'gas-only'});
  const snapshot={presale:{network:'mainnet',ok:true,fetchedAt:NOW,walletAddress:HOT_WALLET,
    gramNano:'1000000000',a9Raw:'10000000000000000'}};
  const entries=Object.entries(CHEST_MALL_CATALOG);
  assert.equal(entries.length,6);
  let i=0;
  for (const [skuId,sku] of entries) {
    const buyer='0:'+(++i+10).toString(16).repeat(64);
    const order=await engine.createOrderIntent(buyer,null,NOW,{skuId,inventorySnapshot:snapshot,idempotencyKey:'case-'+skuId});
    assert.equal(String(order.payTonNano),String(sku.totalPayNano));
    const row=await db.prepare('SELECT * FROM presale_gram_reservations WHERE order_id=?').bind(order.orderId).first();
    assert.equal(row.principal_nano,String(sku.totalPayNano));
    assert.equal(row.total_reserved_nano,'50000000');
    assert.equal(row.status,'RESERVED');
  }
  await assert.rejects(engine.createOrderIntent(USER_A,null,NOW,{skuId:'chest_bronze'}),{code:'INVENTORY_SNAPSHOT_UNAVAILABLE'});
  const strict=new PresaleEngine({repo:engine.repo,network:'mainnet',hotWalletAddress:HOT_WALLET,saleWalletAddress:USER_B,open:true});
  await assert.rejects(strict.createOrderIntent(USER_A,null,NOW,{skuId:'chest_legendary',inventorySnapshot:snapshot}),{code:'HOT_WALLET_LOW_INVENTORY'});
});

test('gas-only atomic race at the exact floor still counts open refunds and outstanding gas', async t=>{
  const {db}=await openFreshD1(t);
  const repo=new D1PresaleRepo({db});
  const place=(id,wallet,key,gram)=>repo.createOrderAtomic(makeOrder(id,'memo_'+id,{wallet,walletKey:key}),makeResv(id),
    {gasOnly:true,capA9Raw:100000000000000000n,userQuotaNano:null,nowSec:NOW,
      inventorySnapshot:{presale:{a9Raw:100000000000000000n,gramNano:gram}}});
  assert.equal((await place('below',USER_A,USER_A_KEY,249999999n)).ok,false);
  const results=await Promise.all([place('gas_a',USER_A,USER_A_KEY,250000000n),place('gas_b',USER_B,USER_B_KEY,250000000n)]);
  assert.equal(results.filter(r=>r.ok).length,1);
  await db.prepare("INSERT INTO presale_payouts(payout_id,kind,recipient,amount,query_id,status,created_at,updated_at) VALUES('refund','REFUND',?,'970000000','1','PENDING',?,?)").bind(USER_A,NOW,NOW).run();
  assert.equal((await place('blocked',USER_A,USER_A_KEY,1000000000n)).ok,false);
  assert.equal((await place('funded',USER_B,USER_B_KEY,1300000000n)).ok,true);
});
