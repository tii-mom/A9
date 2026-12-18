import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openingNotice, targetPrice, exactAmount, purchaseNotice, roundStatus, ruleNotice, settlementNotice } from '../src/notification-view.mjs';
import { makeCheckoutQuote } from '../src/presale-checkout-quote.mjs';
import { TelegramBroadcaster } from '../src/tg-broadcaster.mjs';
import { CHEST_MALL_CATALOG } from '../src/chest-engine.mjs';

const round = { stakeOpenAt: 1000, stakeCloseAt: 87400, earlyWindowSeconds: 21600,
  status: 1, totalStakeRaw: '100000000000', rewardBudgetRaw: '999999999999999999', targetPriceUsdE8: '1234' };

test('Exact prices and A9 budget survive round presentation without float rounding', () => {
  assert.equal(targetPrice('1'), '$0.00000001');
  assert.equal(targetPrice('1234'), '$0.00001234');
  assert.equal(targetPrice('123456789012345678'), '$1234567890.12345678');
  assert.equal(targetPrice(0), '待核验');
  assert.equal(targetPrice(Number.MAX_SAFE_INTEGER + 1), '待核验');
  assert.equal(exactAmount(null), null);
  assert.equal(exactAmount(round.rewardBudgetRaw), '999,999,999.999999999');
});

test('Lock period is half-open and neither side promises a return', () => {
  assert.match(openingNotice(1, round, 22599), /现在锁仓，未通关损失本金的 5%/);
  for (const t of [22600, 22601, 29800]) {
    const msg = openingNotice(1, round, t, 'demo');
    assert.match(msg, /现在锁仓，未通关损失本金的 10%/);
    assert.doesNotMatch(msg, /头矿|止损|返佣|秒提|自动退/);
    assert.match(roundStatus(1, round, t, true), /loses 10%/);
  }
  assert.match(openingNotice(1, round, 87400), /已封盘/);
  assert.match(openingNotice(1, {}, 1000), /时间待核验/);
  assert.match(settlementNotice(1, {...round, status:2, qualifiedCandles:8}, true, 8), /20% 可立即领取.*80%.*14 天内逐秒解锁/);
  assert.match(settlementNotice(1, {...round, status:3, qualifiedCandles:7}, false, 7), /剩余本金需主动领取/);
  assert.match(settlementNotice(1, {status:2, totalStakeRaw:'1', qualifiedCandles:8, vestingSeconds:600}, true, 8), /600 秒内逐秒解锁/);
  assert.match(settlementNotice(1, {...round, status:2, qualifiedCandles:7}, true, 7), /结算结果待核验/);
  assert.match(settlementNotice(1, {...round, status:3, qualifiedCandles:8}, false, 8), /结算结果待核验/);
  assert.match(settlementNotice(1, {...round, status:2, qualifiedCandles:13}, true, 13), /结算结果待核验/);
  assert.match(settlementNotice(1, {status:4, totalStakeRaw:'0', qualifiedCandles:0}, false, 0), /无有效锁仓/);
});

test('Status distinguishes incomplete data, empty rounds and confirmed aborts', () => {
  const settled = { state: 'SUCCEEDED', qualifiedCandles: 8, totalAcceptedStakeRaw: '0' };
  assert.match(roundStatus(1, settled, 1000), /空轮.*不分配奖金/);
  assert.match(roundStatus(1, { ...settled, totalAcceptedStakeRaw: null }, 1000), /结算结果待核验/);
  assert.match(roundStatus(1, { ...settled, qualifiedCandles: null }, 1000, true), /Settlement pending verification/);
  const aborted = { state: 'TECHNICAL_ABORTED', totalAcceptedStakeRaw: '0' };
  assert.match(roundStatus(1, aborted, 1000), /已中止.*无有效锁仓/);
  assert.match(roundStatus(1, { ...aborted, totalAcceptedStakeRaw: '1' }, 1000), /已中止.*有效本金可全额申请领回/);
  assert.match(roundStatus(1, { ...aborted, totalAcceptedStakeRaw: null }, 1000), /结算结果待核验/);
});

test('Rules use the configured fast-test timing only when it is explicitly identified', () => {
  const fast = {stakeDurationSeconds:120, earlyWindowSeconds:30, observationSeconds:60, vestingSeconds:600};
  assert.match(ruleNotice(false, fast), /快速测试轮.*120 秒.*60 秒/);
  assert.match(ruleNotice(true, fast), /Fast test round.*120 seconds.*60 seconds/);
  assert.match(ruleNotice(false), /常规规则.*24 小时.*12 小时/);
  assert.doesNotMatch(ruleNotice(false), /120 秒/);
});

test('A delayed opening notification rechecks the window before retrying', async () => {
  const messages = [];
  const bot = new TelegramBroadcaster({ enabled:true, botToken:'fixture', officialChannelId:'local', delayMs:0, logger:{error(){}} });
  bot._sendTelegram = async ({text}) => {
    messages.push(text);
    if (messages.length === 1) throw Error('interrupted');
  };
  await bot.broadcastRoundOpen({roundId:1,round,nowSec:22599});
  await bot.retryPendingDeliveries({nowSec:22660});
  assert.equal(messages.length, 2);
  assert.match(messages[0], /现在锁仓，未通关损失本金的 5%/);
  assert.match(messages[1], /现在锁仓，未通关损失本金的 10%/);
});

test('All six prices use the original quote. Missing quote never implies payment', () => {
  const wallet = '0:' + 'ab'.repeat(32);
  const skus = Object.values(CHEST_MALL_CATALOG);
  assert.equal(skus.length, 6);
  for (const sku of skus) {
    const order = { orderId:'fixture', walletKey:wallet, skuId:sku.skuId, openMode:'INSTANT', memo:'fixture',
      createdAt:100,expiresAt:200,tonNano:sku.priceNano,a9AmountRaw:sku.baseA9Raw };
    assert.match(purchaseNotice(order), /合计待核验/);
    order.checkoutQuoteJson = makeCheckoutQuote(order, {network:'testnet',jettonMasterAddress:null,
      hotWalletAddress:wallet,deliveryFeeNano:60000000n,refundFeeNano:30000000n,userFaultFeeNano:null});
    const message = purchaseNotice(order);
    assert.ok(message.includes(`标价 ${sku.priceGram} GRAM`));
    assert.ok(message.includes(`订单合计 ${exactAmount(sku.totalPayNano)} GRAM`));
    assert.doesNotMatch(message, /随机|已到账|实付/);
    if (sku.skuId === 'chest_diamond') assert.match(message, /订单合计 100\.05 GRAM/);
  }
});
