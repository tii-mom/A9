// D-08: server-authoritative chest prices/fees and card market fees.
// Lightweight Node tests (no browser): import the pure checkout/cards helpers.
import assert from 'node:assert/strict';
import test from 'node:test';
import {CHEST_MALL_CATALOG} from '../../../backend/src/chest-engine.mjs';
import {QUEST_CARD_TIERS} from '../../../backend/src/quest-card-engine.mjs';
import {verifyOrder, checkoutPricing, checkoutAvailable} from './checkout.js';
import {marketFeeConfig, lockedPlan} from './cards.js';

const addr = char => '0:' + char.repeat(64);
const wallet = addr('3'), seller = addr('5'), team = addr('4'), hot = addr('7'), stranger = addr('9');
const TIERS = ['bronze','silver','gold','platinum','diamond','legendary'];

function configWith({deliveryFeeNano='60000000', refundFeeNano='30000000', prices={}, userFaultFeeNano,
  marketFeeBps=400, marketDiscountFeeBps=200, botHandle='A9_TonBot'} = {}) {
  const delivery = BigInt(deliveryFeeNano);
  const skus = Object.values(CHEST_MALL_CATALOG).map(item => {
    const price = BigInt(prices[item.tier] ?? item.priceNano).toString();
    return {...item, priceNano:price, deliveryFeeNano:String(delivery), totalPayNano:(BigInt(price)+delivery).toString()};
  });
  const presaleHotWallet = {enabled:true,address:hot,pricingModel:'CHEST_MALL_SKUS',
    deliveryFeeNano,refundFeeNano,open:true,launchOnly:false,allowedSkus:skus.map(item=>item.skuId)};
  if (userFaultFeeNano !== undefined) presaleHotWallet.userFaultFeeNano = userFaultFeeNano;
  return {
    network:'mainnet', protocolVersion:'v17.5', syncedAt:Date.now(),
    checkoutChannels:{web:true,mini:true}, botHandle,
    presaleHotWallet,
    presaleSaleWallet:{address:team,legacyHotWalletAddress:hot,sameAsHotWallet:false},
    chestMall:{enabled:true,deliveryFeeNano,refundFeeNano,skus},
    questCards:{enabled:true,marketEnabled:true,fuseEnabled:true,officialCapEnabled:true,stakeEnabled:true,
      tiers:QUEST_CARD_TIERS,marketFeeBps,marketDiscountFeeBps,marketLockSec:180,marketFrontendCountdownSec:120,
      teamWalletAddress:team},
  };
}

// Mirror what js/public-data.js catalog() hands to the page: numeric fields normalized to BigInt.
function skuOf(config, tier='bronze') {
  const item = config.chestMall.skus.find(entry => entry.tier === tier);
  return {...item, priceNano:BigInt(item.priceNano), deliveryFeeNano:BigInt(item.deliveryFeeNano),
    totalPayNano:BigInt(item.totalPayNano), baseA9Raw:BigInt(item.baseA9Raw), cardQuotaA9Raw:BigInt(item.cardQuotaA9Raw)};
}

function orderFor(config, sku, overrides={}) {
  const now = Math.floor(Date.now()/1000);
  const id = 'ab'.repeat(16);
  const price = BigInt(sku.priceNano);
  const delivery = BigInt(config.presaleHotWallet.deliveryFeeNano);
  const refund = BigInt(config.presaleHotWallet.refundFeeNano);
  return {
    orderId:id, walletKey:wallet, walletAddress:wallet, network:'mainnet', skuId:sku.skuId,
    payTo:config.presaleSaleWallet?.address || hot, memo:'buy:'+id, openMode:'INSTANT', quoteState:'LOCKED',
    status:'PENDING_PAYMENT', paymentAvailable:true, checkoutQuoteVersion:2, inboundTxHash:null, payoutTxHash:null,
    chestRewardVersion:'fixed-2x-v1', cardQuotaA9Raw:String(sku.cardQuotaA9Raw), baseA9Raw:String(sku.baseA9Raw),
    totalA9Raw:String(sku.baseA9Raw), bonusA9Raw:'0', tonNano:String(price), deliveryFeeNano:String(delivery),
    payTonNano:String(price+delivery), refundPolicyVersion:'return-gas-minimum-v1', refundFeeNano:String(refund),
    userFaultFeeNano:null, expiresAt:now+600, cardDeliveryStatus:'PENDING', refundTonNano:'0', ...overrides,
  };
}

test('D-08 default server config: all six SKUs pass using only server fields', () => {
  const config = configWith();
  assert.deepEqual(Object.keys(config.chestMall.skus).length, 6);
  for (const tier of TIERS) {
    const sku = skuOf(config, tier);
    const order = orderFor(config, sku);
    assert.equal(verifyOrder(order, sku, config, wallet, 'web').skuId, sku.skuId, tier);
    assert.equal(verifyOrder(order, sku, config, wallet, 'mini').skuId, sku.skuId, tier);
    const pricing = checkoutPricing(config, sku);
    assert.equal(pricing.priceNano, BigInt(CHEST_MALL_CATALOG[sku.skuId].priceNano));
    assert.equal(pricing.deliveryFeeNano, 60000000n);
    assert.equal(pricing.refundFeeNano, 30000000n);
    assert.equal(pricing.totalPayNano, pricing.priceNano + pricing.deliveryFeeNano);
  }
});

test('D-08 non-default box prices, delivery fee and refund fee are accepted without client literals', () => {
  const config = configWith({
    deliveryFeeNano:'70000000', refundFeeNano:'40000000',
    prices:{bronze:'1234567890',silver:'6000000000',gold:'11000000000',platinum:'25000000000',
      diamond:'120000000000',legendary:'650000000000'},
  });
  for (const tier of TIERS) {
    const sku = skuOf(config, tier);
    assert.notEqual(sku.priceNano, BigInt(CHEST_MALL_CATALOG[sku.skuId].priceNano), tier + ' price really changed');
    const order = orderFor(config, sku);
    assert.equal(verifyOrder(order, sku, config, wallet, 'web').skuId, sku.skuId, tier);
  }
  const bronze = skuOf(config, 'bronze');
  assert.equal(bronze.priceNano, 1234567890n);
  const order = orderFor(config, bronze);
  assert.equal(order.tonNano, '1234567890');
  assert.equal(order.deliveryFeeNano, '70000000');
  assert.equal(order.payTonNano, String(1234567890n + 70000000n));
  assert.equal(order.refundFeeNano, '40000000');
  // Both the new sale-wallet snapshot and a legacy hot-wallet snapshot stay valid.
  assert.equal(verifyOrder(orderFor(config, bronze, {payTo:team}), bronze, config, wallet, 'mini').skuId, 'chest_bronze');
  assert.equal(verifyOrder(orderFor(config, bronze, {payTo:hot}), bronze, config, wallet, 'mini').skuId, 'chest_bronze');
});

test('D-08 env-overridden effective fee is authoritative even before catalog mirrors are aligned', () => {
  const config = configWith({deliveryFeeNano:'70000000'});
  // Simulate the old/config-mirror drift: catalog mirrors still show 0.06 while
  // the engine effective fee (presaleHotWallet) is 0.07.
  for (const item of config.chestMall.skus) {
    item.deliveryFeeNano = '60000000';
    item.totalPayNano = String(BigInt(item.priceNano) + 60000000n);
  }
  config.chestMall.deliveryFeeNano = '60000000';
  const sku = skuOf(config, 'bronze'); // normalized page sku carries the stale mirror
  assert.equal(sku.deliveryFeeNano, 60000000n);
  const order = orderFor(config, sku); // snapshot follows the effective engine fee
  assert.equal(order.deliveryFeeNano, '70000000');
  assert.equal(order.payTonNano, String(BigInt(sku.priceNano) + 70000000n));
  assert.equal(verifyOrder(order, sku, config, wallet, 'web').skuId, 'chest_bronze');
  // A snapshot that still uses the stale 0.06 mirror is refused.
  assert.throws(() => verifyOrder(orderFor(config, sku, {deliveryFeeNano:'60000000',
    payTonNano:String(BigInt(sku.priceNano) + 60000000n)}), sku, config, wallet, 'web'), /QUOTE_CHANGED/);
  // An explicit effective field, when the server exposes it, must agree.
  config.chestMall.effectiveDeliveryFeeNano = '60000000';
  assert.throws(() => verifyOrder(order, sku, config, wallet, 'web'), /QUOTE_CHANGED/);
  config.chestMall.effectiveDeliveryFeeNano = '70000000';
  assert.equal(verifyOrder(order, sku, config, wallet, 'web').skuId, 'chest_bronze');
});

test('D-08 quote must match the authoritative server price/fees and all D-03 recipient checks', () => {
  const config = configWith({deliveryFeeNano:'70000000', refundFeeNano:'40000000', prices:{bronze:'1234567890'}});
  const sku = skuOf(config, 'bronze');
  const bad = {
    wrongDelivery:{deliveryFeeNano:'60000000'},
    wrongPrice:{tonNano:String(CHEST_MALL_CATALOG.chest_bronze.priceNano)},
    wrongTotal:{payTonNano:String(1234567890n + 60000000n)},
    wrongRefund:{refundFeeNano:'30000000'},
    wrongPayTo:{payTo:stranger},
    selfPayTo:{payTo:wallet},
    wrongNetwork:{network:'testnet'},
    wrongWallet:{walletAddress:stranger},
    wrongMemo:{memo:'buy:'+'cd'.repeat(16)},
    duplicateReceipt:{inboundTxHash:'90'.repeat(32)},
    duplicatePayout:{payoutTxHash:'91'.repeat(32)},
    wrongBonus:{bonusA9Raw:'1'},
    wrongTotalA9:{totalA9Raw:String(sku.baseA9Raw + 1n)},
    wrongQuota:{cardQuotaA9Raw:'1'},
    wrongRewardVersion:{chestRewardVersion:'legacy'},
    wrongOpenMode:{openMode:'SLOW'},
    wrongPaymentFlag:{paymentAvailable:false},
    wrongQuoteVersion:{checkoutQuoteVersion:1},
    expired:{expiresAt:Math.floor(Date.now()/1000)+10},
    badUserFault:{userFaultFeeNano:'1e7'},
  };
  for (const [name, override] of Object.entries(bad)) {
    assert.throws(() => verifyOrder(orderFor(config, sku, override), sku, config, wallet, 'web'), /QUOTE_CHANGED/, name);
  }
  // A caller-supplied sku whose price differs from the server catalog is not trusted.
  const forged = {...sku, priceNano:sku.priceNano - 1n};
  assert.throws(() => verifyOrder(orderFor(config, sku), forged, config, wallet, 'web'), /QUOTE_CHANGED/);
  // Wrong channel and stale config remain rejected (channel binding unchanged).
  assert.throws(() => verifyOrder(orderFor(config, sku), sku, {...config, checkoutChannels:{web:true,mini:false}}, wallet, 'mini'), /QUOTE_CHANGED/);
  assert.throws(() => verifyOrder(orderFor(config, sku), sku, {...config, syncedAt:Date.now()-61000}, wallet, 'web'), /QUOTE_CHANGED/);
  assert.equal(checkoutAvailable(config, 'web'), true);
  assert.equal(checkoutAvailable({...config, checkoutChannels:{web:true,mini:false}}, 'mini'), false);
});

test('D-08 missing or malformed authoritative config fields fail closed (no literal fallback)', () => {
  const broken = [
    () => { const c = configWith(); delete c.presaleHotWallet.deliveryFeeNano; return c; },
    () => { const c = configWith(); delete c.presaleHotWallet.refundFeeNano; return c; },
    () => { const c = configWith(); c.presaleHotWallet.deliveryFeeNano = '0.07'; return c; },
    () => { const c = configWith(); c.presaleHotWallet.refundFeeNano = -1; return c; },
    () => { const c = configWith(); delete c.chestMall.skus; return c; },
    () => { const c = configWith(); c.chestMall.skus = []; return c; },
    () => { const c = configWith(); c.chestMall.skus.find(item => item.tier === 'bronze').priceNano = '0'; return c; },
    () => { const c = configWith(); c.chestMall.skus.find(item => item.tier === 'bronze').priceNano = '0.99'; return c; },
    () => { const c = configWith(); delete c.presaleHotWallet; return c; },
  ];
  for (const [i, make] of broken.entries()) {
    const config = make();
    const raw = CHEST_MALL_CATALOG.chest_bronze;
    const sku = {...raw, priceNano:BigInt(raw.priceNano), deliveryFeeNano:BigInt(raw.deliveryFeeNano),
      totalPayNano:BigInt(raw.totalPayNano), baseA9Raw:BigInt(raw.baseA9Raw), cardQuotaA9Raw:BigInt(raw.cardQuotaA9Raw)};
    const order = orderFor(configWith(), sku, {payTo:team});
    assert.throws(() => verifyOrder(order, sku, config, wallet, 'web'), /QUOTE_CHANGED/, 'broken config #'+i);
  }
});

test('D-08 legacy payload without presaleSaleWallet still accepts only the hot wallet snapshot', () => {
  const config = configWith();
  delete config.presaleSaleWallet;
  const sku = skuOf(config);
  assert.equal(verifyOrder(orderFor(config, sku, {payTo:hot}), sku, config, wallet, 'web').skuId, 'chest_bronze');
  assert.throws(() => verifyOrder(orderFor(config, sku, {payTo:team}), sku, config, wallet, 'web'), /QUOTE_CHANGED/);
});

test('D-08 userFaultFee: format only by default, equals the server effective value when present', () => {
  const config = configWith();
  const sku = skuOf(config);
  assert.equal(verifyOrder(orderFor(config, sku, {userFaultFeeNano:null}), sku, config, wallet, 'web').userFaultFeeNano, null);
  assert.equal(verifyOrder(orderFor(config, sku, {userFaultFeeNano:'50000000'}), sku, config, wallet, 'web').userFaultFeeNano, '50000000');
  assert.throws(() => verifyOrder(orderFor(config, sku, {userFaultFeeNano:'1e7'}), sku, config, wallet, 'web'), /QUOTE_CHANGED/);

  const effective = configWith({userFaultFeeNano:'80000000'});
  const effSku = skuOf(effective);
  assert.equal(verifyOrder(orderFor(effective, effSku, {userFaultFeeNano:'80000000'}), effSku, effective, wallet, 'web').userFaultFeeNano, '80000000');
  assert.throws(() => verifyOrder(orderFor(effective, effSku, {userFaultFeeNano:'30000000'}), effSku, effective, wallet, 'web'), /QUOTE_CHANGED/);
  assert.throws(() => verifyOrder(orderFor(effective, effSku, {userFaultFeeNano:null}), effSku, effective, wallet, 'web'), /QUOTE_CHANGED/);
});

test('D-08 market fee pair is read from questCards config, validated as basis points', () => {
  assert.deepEqual(marketFeeConfig({marketFeeBps:400,marketDiscountFeeBps:200}), {feeBps:400,discountFeeBps:200});
  assert.deepEqual(marketFeeConfig({marketFeeBps:500,marketDiscountFeeBps:250}), {feeBps:500,discountFeeBps:250});
  assert.deepEqual(marketFeeConfig({marketFeeBps:500,marketDiscountFeeBps:500}), {feeBps:500,discountFeeBps:500});
  const bad = [null, {}, {marketFeeBps:0,marketDiscountFeeBps:0}, {marketFeeBps:400,marketDiscountFeeBps:0},
    {marketFeeBps:0,marketDiscountFeeBps:200}, {marketFeeBps:10001,marketDiscountFeeBps:200},
    {marketFeeBps:400.5,marketDiscountFeeBps:200}, {marketFeeBps:'400',marketDiscountFeeBps:'200'},
    {marketFeeBps:400,marketDiscountFeeBps:500}, {marketFeeBps:400,marketDiscountFeeBps:-1},
    {marketFeeBps:400,marketDiscountFeeBps:200.5}, {marketFeeBps:NaN,marketDiscountFeeBps:200}];
  for (const value of bad) assert.equal(marketFeeConfig(value), null, JSON.stringify(value));
});

function lockFixture({feeBps=250, marketFeeBps=500, marketDiscountFeeBps=250}={}) {
  const now = Math.floor(Date.now()/1000);
  const listingId = 'qcl_' + 'a'.repeat(12), cardId = 'qc_' + 'b'.repeat(12);
  const ask = 100000000000n;
  const teamFee = ask * BigInt(feeBps) / 10000n;
  const sellerNet = ask - teamFee;
  const memo = 'A9MKT:' + listingId + ':' + 'deadbeef';
  const lockUntil = now + 180;
  const original = {listingId, cardId, tier:'T2', askA9Raw:String(ask), faceValueRaw:QUEST_CARD_TIERS.T2.faceValueRaw,
    sellerWalletKey:seller};
  const listing = {...original, status:'LOCKED', paymentSubmitted:false, reconcileStatus:null,
    buyerWalletAddress:wallet, buyerWalletKey:wallet, sellerWalletAddress:seller, sellerWalletKey:seller,
    orderMemo:memo, lockUntil, feeBps, teamFeeA9Raw:String(teamFee), sellerNetA9Raw:String(sellerNet)};
  const response = {listing, dualTransferPlan:{memo,
    sellerTransfer:{to:seller,a9AmountRaw:String(sellerNet),memo},
    teamFeeTransfer:{to:team,a9AmountRaw:String(teamFee),memo}}, frontendCountdownSec:120, backendLockSec:180};
  const settings = {teamWalletAddress:team, marketFeeBps, marketDiscountFeeBps, marketLockSec:180, marketFrontendCountdownSec:120};
  return {original, response, settings};
}

test('D-08 card market lock accepts configured non-default fees and rejects drift/invalid settings', () => {
  // Non-default 5% / 2.5% config: previously the enabled gate required 400/200.
  const ok = lockFixture({feeBps:250, marketFeeBps:500, marketDiscountFeeBps:250});
  const plan = lockedPlan(ok.original, ok.response, wallet, ok.settings);
  assert.equal(plan.team.a9AmountRaw, '2500000000');
  assert.equal(plan.seller.a9AmountRaw, '97500000000');
  assert.equal(plan.memo, 'A9MKT:' + ok.original.listingId + ':deadbeef');

  // Default pair still works (feeBps 200 and 400 are the two accepted values).
  for (const feeBps of [200, 400]) {
    const base = lockFixture({feeBps, marketFeeBps:400, marketDiscountFeeBps:200});
    assert.equal(lockedPlan(base.original, base.response, wallet, base.settings).team.a9AmountRaw,
      (100000000000n * BigInt(feeBps) / 10000n).toString());
  }

  // A response fee that is not one of the configured pair is refused even if <= marketFeeBps.
  const drift = lockFixture({feeBps:400, marketFeeBps:500, marketDiscountFeeBps:250});
  assert.throws(() => lockedPlan(drift.original, drift.response, wallet, drift.settings), /CARD_ORDER_MISMATCH/);
  // Invalid configured pairs disable the lock path entirely (no hardcoded fallback).
  for (const [marketFeeBps, marketDiscountFeeBps] of [[0,0],[10001,250],[500,'250'],[250,500],[400.5,250]]) {
    const invalid = lockFixture({feeBps:250, marketFeeBps, marketDiscountFeeBps});
    assert.throws(() => lockedPlan(invalid.original, invalid.response, wallet, invalid.settings),
      /CARD_ORDER_MISMATCH/, String(marketFeeBps) + '/' + String(marketDiscountFeeBps));
  }
  // Existing amount/recipient tamper checks are preserved.
  const tampered = lockFixture({feeBps:250, marketFeeBps:500, marketDiscountFeeBps:250});
  tampered.response.dualTransferPlan.teamFeeTransfer.a9AmountRaw = '1';
  assert.throws(() => lockedPlan(tampered.original, tampered.response, wallet, tampered.settings), /CARD_ORDER_MISMATCH/);
  const wrongTeam = structuredClone(ok);
  wrongTeam.settings.teamWalletAddress = stranger;
  assert.throws(() => lockedPlan(wrongTeam.original, wrongTeam.response, wallet, wrongTeam.settings), /CARD_ORDER_MISMATCH/);
});
