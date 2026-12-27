import test from 'node:test';
import assert from 'node:assert/strict';
import { CHEST_MALL_CATALOG, CHEST_MALL_NANO_TO_SKU, shopChestSpec } from '../src/chest-engine.mjs';
import { QUEST_CARD_TIERS, FUSION_RECIPES } from '../src/quest-card-engine.mjs';

test('chest lookup uses principal only and keeps the fixed double card quota', () => {
  const principals = [99, 499, 999, 1999, 9999, 50000].map(cents => BigInt(cents) * 10_000_000n);
  const products = Object.values(CHEST_MALL_CATALOG);
  assert.deepEqual(products.map(s => BigInt(s.priceNano)), principals);
  for (const sku of products) {
    assert.equal(shopChestSpec(sku.tier), sku);
    assert.equal(CHEST_MALL_NANO_TO_SKU[sku.priceNano], sku.skuId);
    assert.equal(CHEST_MALL_NANO_TO_SKU[sku.totalPayNano], undefined);
    assert.equal(BigInt(sku.totalPayNano), BigInt(sku.priceNano) + 60_000_000n);
    assert.equal(BigInt(sku.cardQuotaA9Raw), 2n * BigInt(sku.baseA9Raw));
    assert.ok(Object.isFrozen(sku));
  }
});

test('v3 fusion costs and the two official caps remain exact across the five tiers', () => {
  const tiers = Object.values(QUEST_CARD_TIERS);
  assert.deepEqual(tiers.map(t => t.officialCapPriceRaw), [null,null,null,'2500000000000','25000000000000']);
  assert.equal(FUSION_RECIPES.T5, undefined);
  for (const [i, fee] of [5n, 20n, 200n, 1000n].entries()) {
    const r = FUSION_RECIPES[tiers[i].tier];
    assert.deepEqual(r, { fromTier: tiers[i].tier, toTier: tiers[i+1].tier, requiredCount: 10,
      feeA9Raw: String(fee * 1_000_000_000n), recipeVersion: 'v3' });
    assert.ok(Object.isFrozen(r));
  }
});
