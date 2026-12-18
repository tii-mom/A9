import test from 'node:test';
import assert from 'node:assert/strict';
import { maximumChestCardRequirements } from '../src/chest-card-inventory.mjs';
import { CHEST_QUEST_CARD_DROPS, buildChestDropPlanSlots } from '../src/quest-card-engine.mjs';

test('inventory reservation covers every possible paid-chest drop', () => {
  for (const skuId of Object.keys(CHEST_QUEST_CARD_DROPS)) {
    const required = maximumChestCardRequirements(skuId);
    for (const inFirst6h of [false, true]) {
      const plan = buildChestDropPlanSlots({ skuId, inFirst6h, randomFn: () => assert.fail("unexpected roll"), roundId: 1 });
      for (const tier of Object.keys(required)) {
        assert.equal(required[tier], plan.filter(slot => slot.tier === tier).length, `${skuId} ${tier}`);
      }
    }
  }
  assert.deepEqual(maximumChestCardRequirements('chest_legendary'), { T1: 0, T2: 0, T3: 5, T4: 20, T5: 0 });
  assert.deepEqual(maximumChestCardRequirements('chest_legendary', 'legacy-random-v1'), { T1: 0, T2: 0, T3: 0, T4: 5, T5: 1 });
  assert.throws(() => maximumChestCardRequirements('unknown'), { code: 'UNKNOWN_SKU' });
});
