// Isolated, exampleOnly fixtures for the D-04 open-round read-only preview.
//
// EVERYTHING HERE IS FICTIONAL SAMPLE DATA:
//   * addresses are synthetic raw addresses (0:1111..., 0:2222..., ...), not deployed keys/contracts;
//   * market series, GRAM/USD, pool reserves and thresholds are illustrative only;
//   * no production threshold is implied or defaulted from these values.
// The real operator must supply its own live config (exampleOnly:false) and confirm source/pool facts.
//
// Scenario (aligned with docs/25 and RoundController.tolk):
//   first round  : base 116000 E8 = 0.00116 USD, target 174000 E8 = 0.00174 USD (fixed rule)
//   later round  : primary 24h hourly TWAP sum = 12*170001 + 4*172001 + 8*174001 = 4,120,024
//                  mean floor = 171667 E8; target = ceil(3*mean/2) = 257501 E8 (0.00257501 USD)

export const EXAMPLE_ADDRESSES = Object.freeze({
  roundController: '0:' + '11'.repeat(32),
  jettonMaster: '0:' + '22'.repeat(32),
  pool: '0:' + '33'.repeat(32),
  teamWallet: '0:' + '44'.repeat(32),
  roundOpener: '0:' + '55'.repeat(32),
  keeper: '0:' + '66'.repeat(32),
  treasury: '0:' + '77'.repeat(32),
});

export const EXAMPLE_AS_OF_SEC = 1797552060; // 2026-12-18T00:01:00Z (fixture clock, not current time)
export const EXAMPLE_WINDOW_END_SEC = 1797552000; // 2026-12-18T00:00:00Z (hour-aligned end of TWAP window)
const STAKE_CLOSE_SEC = 1797508800; // 12h before observation end (regular profile)
const STAKE_OPEN_SEC = STAKE_CLOSE_SEC - 86400;
const SETTLED_AT_SEC = 1797552030;

export const EXAMPLE_TIMING = Object.freeze({
  stakeDurationSeconds: 86400,
  observationSeconds: 43200,
  abortTimeoutSeconds: 604800,
  candleCount: 12,
  minQualifiedCandles: 8,
  vestingSeconds: 1209600,
  earlyWindowSeconds: 21600,
});

/**
 * EXAMPLE ONLY thresholds. Every value is illustrative (see docs/85); none is a production default.
 *  - TWAP: 24 hourly buckets covering 24h; full coverage required.
 *  - sources: 2 independent sources, per-hour gap <= 100 bps, adjacent hour jump <= 1200 bps,
 *    snapshot age <= 120s, pool spot gap <= 500 bps. (docs/25 "暂定" values are examples.)
 *  - depth: lower pool side >= $1,000 (100000000000 E8); A9 reserve >= 1,000,000 A9;
 *    GRAM reserve >= 580 GRAM; reference sell 1,000 A9; fee 30 bps; slippage <= 300 bps.
 *  - validitySeconds: 300 (docs/25 "观察结束后 300 秒内复核").
 */
export const EXAMPLE_POLICY = Object.freeze({
  twap: {
    windowSeconds: 86400,
    bucketSeconds: 3600,
    minSamples: 24,
    firstRoundEndLagSeconds: 0,
  },
  sources: {
    minIndependentSources: 2,
    minIndependentGramSources: 2,
    maxSourceGapBps: 100,
    maxGramSourceGapBps: 100,
    maxAdjacentJumpBps: 1200,
    maxSampleAgeSeconds: 120,
    maxFutureSkewSeconds: 0,
    maxPoolSpotGapBps: 500,
  },
  depth: {
    minSideUsdE8: '100000000000', // $1,000.00 example warning line
    minPoolA9Raw: '1000000000000000', // 1,000,000 A9
    minPoolGramNano: '580000000000', // 580 GRAM
    referenceSellA9Raw: '1000000000000', // 1,000 A9
    maxSlippageBps: 300,
    swapFeeBps: 30,
  },
  timing: { ...EXAMPLE_TIMING },
  validitySeconds: 300,
  requirePreviousRoundSucceeded: true,
});

const ROUND_REWARD_POOL_RAW = 7_000_000_000_000_000_000n; // 7,000,000,000 A9 (example pool)
const ROUND_TEAM_POOL_RAW = 1_200_000_000_000_000_000n; // 1,200,000,000 A9 (example team pool)
const SCHEDULED_ROUNDS = 2435n;
const BASE_REWARD_1 = ROUND_REWARD_POOL_RAW / SCHEDULED_ROUNDS;
const REM_A9_POOL_AFTER_R1 = ROUND_REWARD_POOL_RAW - BASE_REWARD_1;
const BASE_REWARD_2 = REM_A9_POOL_AFTER_R1 / (SCHEDULED_ROUNDS - 1n);
const TEAM_BASE_REWARD_1 = ROUND_TEAM_POOL_RAW / SCHEDULED_ROUNDS;
const TEAM_POOL_AFTER_R1 = ROUND_TEAM_POOL_RAW - TEAM_BASE_REWARD_1;
const FIXTURE_ROLE_TIMELOCK = 172800;

function hourRows(prices) {
  const n = prices.length;
  const end0 = EXAMPLE_WINDOW_END_SEC - (n - 1) * 3600;
  return prices.map((price, i) => [end0 + i * 3600, String(price)]);
}

// Each scenario starts before the first round, during it, or after settlement.
const CURRENT_ROUND_STATUS = { first: 0, second: 2, active: 1, 'no-pool': 0 };
export const EXAMPLE_KINDS = Object.freeze(Object.keys(CURRENT_ROUND_STATUS));

function roundView(status) {
  const opened = status !== 0;
  const settled = status === 2;
  const stake = settled ? '1000000000000000' : '500000000000000';
  return {
    status,
    targetPriceUsdE8: opened ? '174000' : '0',
    twap24hUsdE8: opened ? '116000' : '0',
    stakeOpenAt: opened ? STAKE_OPEN_SEC : 0,
    stakeCloseAt: opened ? STAKE_CLOSE_SEC : 0,
    settledAt: settled ? SETTLED_AT_SEC : 0,
    totalStakeRaw: opened ? stake : '0',
    earlyStakeRaw: opened ? '200000000000000' : '0',
    rewardBudgetRaw: opened ? BASE_REWARD_1.toString() : '0',
    qualifiedCandles: settled ? 8 : 0,
    candleHash: '0x' + (settled ? 'ab' : '00').repeat(32),
    immediateBps: settled ? 2000 : 0,
    vestingSeconds: EXAMPLE_TIMING.vestingSeconds,
    earlyWindowSeconds: EXAMPLE_TIMING.earlyWindowSeconds,
    lockedTotalRaw: settled ? (BASE_REWARD_1 - (BASE_REWARD_1 * 2000n) / 10000n).toString() : '0',
    stakeCount: opened ? 25 : 0,
    pendingDeposits: 0,
  };
}

function governance() {
  return {
    keeper: EXAMPLE_ADDRESSES.keeper,
    roundOpener: EXAMPLE_ADDRESSES.roundOpener,
    teamWallet: EXAMPLE_ADDRESSES.teamWallet,
    treasury: EXAMPLE_ADDRESSES.treasury,
    roleTimelockSeconds: FIXTURE_ROLE_TIMELOCK,
    abortTimeoutSeconds: EXAMPLE_TIMING.abortTimeoutSeconds,
  };
}

function fixtureConfig(kind) {
  const poolConfigured = kind !== 'no-pool';
  return {
    schema: 'a9-open-round-config/1',
    exampleOnly: true,
    network: 'testnet',
    contracts: {
      roundController: EXAMPLE_ADDRESSES.roundController,
      jettonMaster: EXAMPLE_ADDRESSES.jettonMaster,
      poolAddress: poolConfigured ? EXAMPLE_ADDRESSES.pool : null,
      teamWallet: EXAMPLE_ADDRESSES.teamWallet,
    },
    expected: {
      roundOpener: EXAMPLE_ADDRESSES.roundOpener,
      keeper: EXAMPLE_ADDRESSES.keeper,
    },
    ...(poolConfigured ? { pool: { getter: { method: 'get_reserves', a9Slot: 0, gramSlot: 1 } } } : {}),
    policy: structuredClone(EXAMPLE_POLICY),
    sources: [],
    label: `isolated-example:${kind}`,
    _note: 'EXAMPLE ONLY — not production data or production thresholds',
  };
}

function chainSnapshot(status) {
  const opened = status !== 0;
  const settled = status === 2;
  const successCount = settled ? 1 : 0;
  const scheduledRounds = Number(SCHEDULED_ROUNDS);
  return {
    block: { seqno: 1000001 },
    observedAtSec: EXAMPLE_AS_OF_SEC - 5,
    protocolState: {
      currentRoundId: opened ? 1 : 0,
      successCount,
      poolRemainingRaw: (opened ? REM_A9_POOL_AFTER_R1 : ROUND_REWARD_POOL_RAW).toString(),
      carryRaw: '0',
      teamPoolRemainingRaw: (settled ? TEAM_POOL_AFTER_R1 : ROUND_TEAM_POOL_RAW).toString(),
      teamCarryRaw: '0',
      lastSuccessAt: settled ? SETTLED_AT_SEC : 0,
      endAt: 0,
      pendingTeamReleaseRaw: '0',
      pendingBurnRaw: '0',
    },
    poolSchedule: {
      scheduledRounds,
      scheduledSettled: successCount,
      remainingSlots: scheduledRounds - successCount,
      roundActive: status === 1,
      carryOnly: false,
    },
    rewardPoolBudget: {
      rewardFundedRaw: ROUND_REWARD_POOL_RAW.toString(),
      teamFundedRaw: ROUND_TEAM_POOL_RAW.toString(),
      baseRaw: (settled ? BASE_REWARD_2 : BASE_REWARD_1).toString(),
      carryRaw: '0',
    },
    currentRound: roundView(status),
    governanceConfig: governance(),
  };
}

function poolSnapshot(kind) {
  const observedAtSec = EXAMPLE_AS_OF_SEC - 10;
  if (kind === 'no-pool') {
    return { configured: false, address: null, deployed: false, observedAtSec, note: 'POOL_NOT_CONFIGURED_EXAMPLE' };
  }
  return {
    configured: true,
    address: EXAMPLE_ADDRESSES.pool,
    deployed: true,
    observedAtSec,
    reserveA9Raw: '1000000000000000',
    reserveGramNano: kind === 'first' ? '580000000000' : '870005000000', // later: 174001 E8 at $2/GRAM
    method: 'get_reserves',
    blockSeqno: 1000001,
  };
}

function marketSource(id, origin, generatedAtSec, hours, gramUsdE8) {
  return {
    id,
    provider: 'fixture',
    origin,
    generatedAtSec,
    label: 'ISOLATED_FIXTURE_NOT_PRODUCTION',
    hours,
    gramUsdE8,
  };
}

function marketSnapshot(status) {
  const first = status === 0;
  const prices = first ? Array(24).fill(116000) : [
    ...Array(12).fill(170001),
    ...Array(4).fill(172001),
    ...Array(8).fill(174001),
  ];
  // Both samples classify the same hours as passing (172101 < 174000 <= 174101).
  const offset = first ? 1 : 100;
  const primary = hourRows(prices);
  const secondary = hourRows(prices.map(price => price + offset));
  const generatedAtSec = EXAMPLE_AS_OF_SEC - 15;
  return {
    generatedAtSec,
    sources: [
      marketSource('fixture-primary', 'fixture://isolated/primary', generatedAtSec, primary, '200000000'),
      marketSource('fixture-secondary', 'fixture://isolated/secondary', generatedAtSec + 1, secondary,
        first ? '200100000' : '200200000'),
    ],
    sourceErrors: [],
  };
}

/** All nested sample objects are newly constructed. Only the shared policy needs a deep copy. */
export function makeExampleFixture(kind = 'first') {
  if (!EXAMPLE_KINDS.includes(kind)) throw new Error(`unknown example fixture kind: ${kind}`);
  const status = CURRENT_ROUND_STATUS[kind];
  return {
    schema: 'a9-open-round-fixture/1',
    exampleOnly: true,
    mode: 'fixture-example',
    label: `docs/25 isolated example (${kind})`,
    asOfSec: EXAMPLE_AS_OF_SEC,
    config: fixtureConfig(kind),
    chain: chainSnapshot(status),
    pool: poolSnapshot(kind),
    market: marketSnapshot(status),
  };
}

export const EXAMPLE_FIXTURES = Object.freeze(Object.fromEntries(
  EXAMPLE_KINDS.map(kind => [kind, makeExampleFixture(kind)]),
));
