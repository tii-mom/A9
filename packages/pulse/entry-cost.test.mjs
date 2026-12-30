import assert from 'node:assert/strict';
import test from 'node:test';
import { cardCost, chestPlan, netChange, principalGap } from './js/entry-cost.js';
import { quote, raw, scale } from './js/money.js';
import { applyDemoInitialState, demoFixture, demoFundsStake, demoGetAvailableRaw,
  ensureDemoQuestCards } from './js/demo-data.js';
import { CHEST_MALL_CATALOG } from '../../backend/src/chest-engine.mjs';
import { FIXED_CHEST_REWARDS } from '../../backend/src/paid-chest-rewards.mjs';
import { DEMO_QC_TIERS, demoBuyQuestCardListing,
  demoMarketUserOrders, marketFee } from './js/demo-market.js';

const legacy=Object.values(CHEST_MALL_CATALOG);
test('six historical chests distinguish cumulative capacity from playable combinations using only the delivery', () => {
  const expected = [
    ['T2', 1000, 500, 2], ['T2 T2 T2', 3000, 5000, 4],
    ['T3 T2 T2', 12000, 5500, 5], ['T3 T3 T3', 30000, 7000, 8],
    ['T4 T3 T3', 120000, 75000, 9], ['T4 T4 T4', 300000, 725000, 22],
  ];
  assert.equal(legacy.length, expected.length);
  for (const [index, sku] of legacy.entries()) {
    const base = BigInt(sku.baseA9) * scale;
    const [cards, stake, left, cardsLeft] = expected[index];
    const plan = chestPlan(base, FIXED_CHEST_REWARDS[sku.skuId].guaranteed, DEMO_QC_TIERS);
    assert.equal(BigInt(sku.cardQuotaA9Raw), base * 2n);
    assert.deepEqual(plan, {
      cards: cards.split(' '), stakeRaw: BigInt(stake) * scale, leftRaw: BigInt(left) * scale, cardsLeft,
    });
  }
});

test('a card can be affordable while a matching stake is not', () => {
  assert.equal(principalGap(48200n * scale, 1980n * scale, 100000n * scale), 53780n * scale);
  assert.equal(principalGap(1045n * scale, 45n * scale, 1000n * scale), 0n);
  assert.equal(principalGap(1045n * scale - 1n, 45n * scale, 1000n * scale), 1n);
  assert.equal(principalGap(44n * scale, 45n * scale, 1000n * scale), null);
  assert.equal(principalGap(null, 45n * scale, 1000n * scale), null);
});

test('unverified costs and duplicate cards never turn into a zero price or partial net', () => {
  const paid = { cardId: 'paid', purchase: { cardId: 'paid', listingId: 'sale1', paidRaw: '5' } };
  const free = { cardId: 'free', purchase: { cardId: 'free', listingId: 'sale2', paidRaw: '0' } };
  const unknown = { cardId: 'included', sourceKind: 'CHEST' };
  assert.equal(cardCost([free]), 0n);
  assert.equal(cardCost([unknown]), null);
  assert.equal(cardCost([paid, unknown]), null);
  assert.equal(cardCost([paid, paid]), null);
  assert.equal(cardCost([paid, { ...free, purchase: { ...free.purchase, listingId: 'sale1' } }]), null);
  assert.equal(cardCost([paid, free]), 5n);
  assert.equal(cardCost([{ ...paid, cardId: 'other' }]), null);
  assert.equal(cardCost([]), null);
  assert.equal(netChange(100n, null), null);
  assert.equal(netChange('', '9'), null);
  assert.equal(netChange('100', '0'), 100n);
  assert.equal(netChange('100', '-1'), null);
});

test('four one-card estimates subtract the all-in ask once and exclude principal and GRAM', () => {
  const { detail, config } = demoFixture();
  const quotes = [
    ['T2', 45, '−36.586022168'], ['T3', 380, '−295.862182415'],
    ['T4', 1980, '−1,138.817848052'], ['T5', 18500, '−10,107.730751608'],
  ];
  for (const [tier, price, net] of quotes) {
    const amount = BigInt(DEMO_QC_TIERS[tier].faceValueRaw);
    const sample = quote(amount, BigInt(detail.totalAcceptedStakeRaw), BigInt(detail.rewardBudgetRaw),
      true, BigInt(config.maxRewardCapMultiplier));
    const spent = BigInt(price) * scale;
    assert.equal(raw(netChange(sample.prize, spent)), net);
    if (tier === 'T2') {
      assert.equal(raw(netChange(sample.immediate, spent)), '−43.317204434');
      assert.equal(raw(netChange(-sample.failLoss, spent)), '−95');
      assert.equal(raw(netChange(-sample.exitLoss, spent)), '−195');
    }
  }
});

test('an immutable purchase snapshot follows the card through staking even if a quote changes', () => {
  const state = { round: {}, market: { records: [] }, user: {} };
  applyDemoInitialState(state);
  const before = demoGetAvailableRaw(state.user);
  const { card } = demoBuyQuestCardListing('qcl_demo_1', state);
  assert.equal(before - demoGetAvailableRaw(state.user), 45n * scale);
  assert.equal(cardCost([card]), 45n * scale);
  assert.equal(card.purchase.feeRaw, '1800000000');
  assert.ok(Object.isFrozen(card.purchase));
  const original = ensureDemoQuestCards().listings.find(l => l.listingId === card.purchase.listingId);
  original.askA9Raw = '1000000000';
  original.feeBps = 200;
  const cert = demoFundsStake(state, null, { cardIds: [card.cardId], amountRaw: card.faceValueRaw });
  assert.equal(cert.cardCostRaw, String(45n * scale));
  const [order] = demoMarketUserOrders({ role: 'buy' }).items;
  assert.equal(order.askA9Raw, String(45n * scale));
  assert.equal(order.feeBps, 400);
  assert.equal(order.feeRaw, '1800000000');
  assert.equal(raw(BigInt(order.askA9Raw) - BigInt(order.feeRaw)), '43.2');
  assert.equal(marketFee('1234567890123456789', 200), 24691357802469135n);
  assert.equal(marketFee('1234567890123456789', null), null);
  assert.equal(marketFee(null, 400), null);
  assert.equal(marketFee('', 400), null);
  assert.equal(marketFee(0n, 0), 0n);
});
