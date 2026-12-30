import { FIXED_CHEST_VERSION, BLIND_CHEST_VERSION, blindChestSpec } from './paid-chest-rewards.mjs';
import { chestRewardSpec, QuestCardError, TIER_ORDER } from './quest-card-engine.mjs';

// Reserve the component-wise maximum across mutually exclusive outcomes.
export function maximumChestCardRequirements(skuId, version = FIXED_CHEST_VERSION, quantity = 1) {
  const counts = Object.fromEntries(TIER_ORDER.map(tier => [tier, 0]));
  if (version === BLIND_CHEST_VERSION) {
    const spec = blindChestSpec(skuId);
    if (!spec) throw new QuestCardError('UNKNOWN_SKU', 'unknown realm', 503);
    for (const row of spec.blindRewards) {
      for (const { tier, count } of row.cards) counts[tier] = Math.max(counts[tier], count * quantity);
    }
    return counts;
  }
  const { guaranteed, bonusDrops = [] } = chestRewardSpec(skuId, version);
  for (const item of [...guaranteed, ...bonusDrops]) {
    if (!Object.hasOwn(counts, item.tier) || !Number.isSafeInteger(item.count) || item.count < 1) {
      throw new QuestCardError('INVALID_CHEST_INVENTORY', 'invalid chest card inventory', 503);
    }
    counts[item.tier] += item.count;
  }
  return counts;
}
