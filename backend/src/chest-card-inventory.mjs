import { FIXED_CHEST_VERSION } from './paid-chest-rewards.mjs';
import { chestRewardSpec, QuestCardError, TIER_ORDER } from './quest-card-engine.mjs';

// Historical quotes reserved every possible bonus. New orders reserve exactly their fixed cards.
export function maximumChestCardRequirements(skuId, version = FIXED_CHEST_VERSION) {
  const { guaranteed, bonusDrops = [] } = chestRewardSpec(skuId, version);
  const counts = Object.fromEntries(TIER_ORDER.map(tier => [tier, 0]));
  for (const item of [...guaranteed, ...bonusDrops]) {
    if (!Object.hasOwn(counts, item.tier) || !Number.isSafeInteger(item.count) || item.count < 1) {
      throw new QuestCardError('INVALID_CHEST_INVENTORY', 'invalid chest card inventory', 503);
    }
    counts[item.tier] += item.count;
  }
  return counts;
}
