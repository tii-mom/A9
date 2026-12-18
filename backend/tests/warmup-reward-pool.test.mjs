import test from 'node:test';
import assert from 'node:assert/strict';
import { selectWarmupPrize, WARMUP_REWARD_CAMPAIGN, PROPOSED_BATCH_1_TRADABLE_CAPS, PROPOSED_BATCH_1_CHANNEL_BUDGETS } from '../src/warmup-reward-pool.mjs';

test('proposed budgets account for every tradable card without oversubscribing a tier', () => {
  assert.equal(Object.values(PROPOSED_BATCH_1_TRADABLE_CAPS).reduce((sum, n) => sum + n, 0), 500000);
  assert.equal(PROPOSED_BATCH_1_TRADABLE_CAPS.T5, 200);
  for (const [tier, cap] of Object.entries(PROPOSED_BATCH_1_TRADABLE_CAPS)) {
    const allocated = Object.values(PROPOSED_BATCH_1_CHANNEL_BUDGETS).reduce((sum, budget) => sum + budget[tier], 0);
    assert.equal(allocated, cap, `${tier} budgets must equal the cap`);
    if (tier !== 'T5') assert.ok(WARMUP_REWARD_CAMPAIGN.prizes[tier] <= PROPOSED_BATCH_1_CHANNEL_BUDGETS.warmup[tier]);
  }
});

test('warmup campaign has the agreed finite inventory and limits', () => {
  assert.equal(Object.values(WARMUP_REWARD_CAMPAIGN.prizes).reduce((a, b) => a + b, 0), 50000);
  assert.equal(WARMUP_REWARD_CAMPAIGN.confirmationSeconds, 1800);
  assert.equal(WARMUP_REWARD_CAMPAIGN.perRoundLimit, 5);
  assert.equal(WARMUP_REWARD_CAMPAIGN.campaignLimit, 20);
});

test('prize selection uses remaining stock and preserves tier boundaries', () => {
  const remaining = { T1: 2, T2: 1, T3: 1, T4: 1 };
  assert.deepEqual([0, 1, 2, 3, 4].map(n => selectWarmupPrize(remaining, () => n)), ['T1', 'T1', 'T2', 'T3', 'T4']);
  assert.equal(selectWarmupPrize({ T1: 0, T2: 0, T3: 0, T4: 0 }), null);
  assert.throws(() => selectWarmupPrize({ ...remaining, T4: -1 }), RangeError);
  assert.throws(() => selectWarmupPrize(remaining, () => -1), RangeError);
});

test('prize selection rejects biased random values', () => {
  const remaining = { T1: 2, T2: 1, T3: 0, T4: 0 };
  const draws = [0xffffffff, 2];
  assert.equal(selectWarmupPrize(remaining, () => draws.shift()), 'T2');
  assert.equal(draws.length, 0);
});
