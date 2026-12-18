// Immutable product data shared with the offline Pulse demo. No wallet or database code.
export const FIXED_CHEST_VERSION = 'fixed-2x-v1';
export const LEGACY_CHEST_VERSION = 'legacy-random-v1';

function fixedCards(counts) {
  const guaranteed = Object.freeze(Object.entries(counts).map(([tier, count]) => Object.freeze({ tier, count })));
  return Object.freeze({ guaranteed });
}

// Never edit an already quoted version. Add a version for future changes.
export const FIXED_CHEST_REWARDS = Object.freeze({
  chest_bronze: fixedCards({ T2: 3 }),
  chest_silver: fixedCards({ T3: 1, T2: 6 }),
  chest_gold: fixedCards({ T3: 3, T2: 5 }),
  chest_platinum: fixedCards({ T3: 7, T2: 4 }),
  chest_diamond: fixedCards({ T4: 3, T3: 9 }),
  chest_legendary: fixedCards({ T4: 20, T3: 5 }),
});

export function fixedChestDetails(skuId, baseA9Raw, tiers) {
  const { guaranteed } = FIXED_CHEST_REWARDS[skuId];
  const quota = guaranteed.reduce((sum, {tier, count}) => sum + BigInt(tiers[tier].faceValueRaw) * BigInt(count), 0n);
  if (quota !== 2n * BigInt(baseA9Raw)) throw new Error('Invalid fixed chest quota for ' + skuId);
  const label = guaranteed.map(({tier, count}) => count + '×' + tier).join(' + ');
  return {
    chestRewardVersion: FIXED_CHEST_VERSION,
    cardQuotaA9Raw: quota.toString(),
    guaranteedCardsZh: label,
    guaranteedCardsEn: label,
  };
}
