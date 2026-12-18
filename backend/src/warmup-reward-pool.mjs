// Proposed revision: this does not alter existing caps or historical commitments.
export const PROPOSED_BATCH_1_TRADABLE_CAPS = Object.freeze({
  T1: 400000, T2: 80000, T3: 18000, T4: 1800, T5: 200,
});

export const PROPOSED_BATCH_1_CHANNEL_BUDGETS = Object.freeze({
  chestBuyer: Object.freeze({ T1: 220000, T2: 42000, T3: 9000, T4: 900, T5: 120 }),
  warmup: Object.freeze({ T1: 50000, T2: 12000, T3: 3000, T4: 300, T5: 0 }),
  chestReferral: Object.freeze({ T1: 20000, T2: 8000, T3: 1000, T4: 100, T5: 0 }),
  freeChest: Object.freeze({ T1: 0, T2: 2000, T3: 100, T4: 0, T5: 0 }),
  captain: Object.freeze({ T1: 0, T2: 1000, T3: 0, T4: 0, T5: 0 }),
  stakeReferral: Object.freeze({ T1: 30000, T2: 5000, T3: 500, T4: 0, T5: 0 }),
  roundAirdrop: Object.freeze({ T1: 0, T2: 2000, T3: 200, T4: 10, T5: 0 }),
  reserve: Object.freeze({ T1: 80000, T2: 8000, T3: 4200, T4: 490, T5: 80 }),
});

// The first reward campaign is separate from the legacy bound-card chest.
export const WARMUP_REWARD_CAMPAIGN = Object.freeze({
  id: 'batch_1_stage_1',
  confirmationSeconds: 30 * 60,
  perRoundLimit: 5,
  campaignLimit: 20,
  prizes: Object.freeze({ T1: 40000, T2: 7500, T3: 2250, T4: 250 }),
});

const TIERS = Object.freeze(['T1', 'T2', 'T3', 'T4']);
const UINT32_RANGE = 0x100000000;

/** Select a prize from remaining stock without rounding or modulo bias. */
export function selectWarmupPrize(remaining, randomUint32 = secureUint32) {
  const weights = TIERS.map((tier) => {
    const count = remaining?.[tier];
    if (!Number.isSafeInteger(count) || count < 0 || count > WARMUP_REWARD_CAMPAIGN.prizes[tier]) {
      throw new RangeError(`invalid remaining inventory for ${tier}`);
    }
    return count;
  });
  const total = weights.reduce((sum, count) => sum + count, 0);
  if (!total) return null;
  const bound = UINT32_RANGE - (UINT32_RANGE % total);
  let value;
  do {
    value = randomUint32();
    if (!Number.isInteger(value) || value < 0 || value >= UINT32_RANGE) {
      throw new RangeError('random value must be an unsigned 32-bit integer');
    }
  } while (value >= bound);
  let position = value % total;
  for (let index = 0; index < TIERS.length; index += 1) {
    if (position < weights[index]) return TIERS[index];
    position -= weights[index];
  }
  throw new Error('unreachable prize selection');
}

function secureUint32() {
  const values = new Uint32Array(1);
  globalThis.crypto.getRandomValues(values);
  return values[0];
}
