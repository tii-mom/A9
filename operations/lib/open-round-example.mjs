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
const WINDOW_START_SEC = EXAMPLE_WINDOW_END_SEC - 86400 - 3600; // see buildHourRows below
const STAKE_CLOSE_SEC = 1797508800; // 12h before observation end (regular profile)
const STAKE_OPEN_SEC = STAKE_CLOSE_SEC - 86400;
const OBSERVATION_END_SEC = STAKE_CLOSE_SEC + 43200; // == EXAMPLE_WINDOW_END_SEC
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
const TEAM_FUNDED = ROUND_TEAM_POOL_RAW;
const FIXTURE_ROLE_TIMELOCK = 172800;

function hourRows(prices) {
  const n = prices.length;
  const end0 = EXAMPLE_WINDOW_END_SEC - (n - 1) * 3600;
  return prices.map((price, i) => [end0 + i * 3600, String(price)]);
}

function seriesFirst() {
  const primary = hourRows(Array.from({ length: 24 }, () => 116000));
  const secondary = hourRows(Array.from({ length: 24 }, () => 116001));
  return { primary, secondary };
}

function seriesSecond() {
  const primary = hourRows([
    ...Array.from({ length: 12 }, () => 170001),
    ...Array.from({ length: 4 }, () => 172001),
    ...Array.from({ length: 8 }, () => 174001),
  ]);
  // Same pass/fail classification as primary (172101 < 174000 <= 174101), within 1% gap.
  const secondary = hourRows([
    ...Array.from({ length: 12 }, () => 170101),
    ...Array.from({ length: 4 }, () => 172101),
    ...Array.from({ length: 8 }, () => 174101),
  ]);
  return { primary, secondary };
}

function unopenedRound() {
  return {
    status: 0,
    targetPriceUsdE8: '0',
    twap24hUsdE8: '0',
    stakeOpenAt: 0,
    stakeCloseAt: 0,
    settledAt: 0,
    totalStakeRaw: '0',
    earlyStakeRaw: '0',
    rewardBudgetRaw: '0',
    qualifiedCandles: 0,
    candleHash: '0x' + '00'.repeat(32),
    immediateBps: 0,
    vestingSeconds: EXAMPLE_TIMING.vestingSeconds,
    earlyWindowSeconds: EXAMPLE_TIMING.earlyWindowSeconds,
    lockedTotalRaw: '0',
    stakeCount: 0,
    pendingDeposits: 0,
  };
}

function openedRoundView(status) {
  const isActive = status === 1;
  const totalStake = '1000000000000000'; // 1,000,000 A9 example stake
  const earlyStake = '200000000000000'; // 200,000 A9 early
  const rewardBudgetRaw = BASE_REWARD_1.toString(); // full budget reserved/available
  return {
    status,
    targetPriceUsdE8: '174000',
    twap24hUsdE8: '116000',
    stakeOpenAt: STAKE_OPEN_SEC,
    stakeCloseAt: STAKE_CLOSE_SEC,
    settledAt: isActive ? 0 : SETTLED_AT_SEC,
    totalStakeRaw: isActive ? '500000000000000' : totalStake,
    earlyStakeRaw: isActive ? '200000000000000' : earlyStake,
    rewardBudgetRaw,
    qualifiedCandles: isActive ? 0 : 8,
    candleHash: isActive ? '0x' + '00'.repeat(32) : '0x' + 'ab'.repeat(32),
    immediateBps: isActive ? 0 : 2000,
    vestingSeconds: EXAMPLE_TIMING.vestingSeconds,
    earlyWindowSeconds: EXAMPLE_TIMING.earlyWindowSeconds,
    lockedTotalRaw: isActive ? '0' : (BASE_REWARD_1 - (BASE_REWARD_1 * 2000n) / 10000n).toString(),
    stakeCount: isActive ? 25 : 25,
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

function chainFirst() {
  return {
    block: { seqno: 1000001 },
    observedAtSec: EXAMPLE_AS_OF_SEC - 5,
    protocolState: {
      currentRoundId: 0,
      successCount: 0,
      poolRemainingRaw: ROUND_REWARD_POOL_RAW.toString(),
      carryRaw: '0',
      teamPoolRemainingRaw: ROUND_TEAM_POOL_RAW.toString(),
      teamCarryRaw: '0',
      lastSuccessAt: 0,
      endAt: 0,
      pendingTeamReleaseRaw: '0',
      pendingBurnRaw: '0',
    },
    poolSchedule: {
      scheduledRounds: 2435, scheduledSettled: 0, remainingSlots: 2435, roundActive: false, carryOnly: false,
    },
    rewardPoolBudget: {
      rewardFundedRaw: ROUND_REWARD_POOL_RAW.toString(),
      teamFundedRaw: TEAM_FUNDED.toString(),
      baseRaw: BASE_REWARD_1.toString(),
      carryRaw: '0',
    },
    currentRound: unopenedRound(),
    governanceConfig: governance(),
  };
}

function chainSecond() {
  const chain = chainFirst();
  chain.observedAtSec = EXAMPLE_AS_OF_SEC - 5;
  chain.protocolState = {
    currentRoundId: 1,
    successCount: 1,
    poolRemainingRaw: REM_A9_POOL_AFTER_R1.toString(),
    carryRaw: '0',
    teamPoolRemainingRaw: TEAM_POOL_AFTER_R1.toString(),
    teamCarryRaw: '0',
    lastSuccessAt: SETTLED_AT_SEC,
    endAt: 0,
    pendingTeamReleaseRaw: '0',
    pendingBurnRaw: '0',
  };
  chain.poolSchedule = { scheduledRounds: 2435, scheduledSettled: 1, remainingSlots: 2434, roundActive: false, carryOnly: false };
  chain.rewardPoolBudget = {
    rewardFundedRaw: ROUND_REWARD_POOL_RAW.toString(),
    teamFundedRaw: TEAM_FUNDED.toString(),
    baseRaw: BASE_REWARD_2.toString(),
    carryRaw: '0',
  };
  chain.currentRound = openedRoundView(2);
  return chain;
}

function chainActive() {
  const chain = chainFirst();
  chain.observedAtSec = EXAMPLE_AS_OF_SEC - 5;
  chain.protocolState = {
    currentRoundId: 1,
    successCount: 0,
    poolRemainingRaw: REM_A9_POOL_AFTER_R1.toString(),
    carryRaw: '0',
    teamPoolRemainingRaw: ROUND_TEAM_POOL_RAW.toString(),
    teamCarryRaw: '0',
    lastSuccessAt: 0,
    endAt: 0,
    pendingTeamReleaseRaw: '0',
    pendingBurnRaw: '0',
  };
  chain.poolSchedule = { scheduledRounds: 2435, scheduledSettled: 0, remainingSlots: 2435, roundActive: true, carryOnly: false };
  chain.rewardPoolBudget = {
    rewardFundedRaw: ROUND_REWARD_POOL_RAW.toString(),
    teamFundedRaw: TEAM_FUNDED.toString(),
    baseRaw: BASE_REWARD_1.toString(),
    carryRaw: '0',
  };
  chain.currentRound = openedRoundView(1);
  return chain;
}

function poolFirst() {
  return {
    configured: true,
    address: EXAMPLE_ADDRESSES.pool,
    deployed: true,
    observedAtSec: EXAMPLE_AS_OF_SEC - 10,
    reserveA9Raw: '1000000000000000',
    reserveGramNano: '580000000000',
    method: 'get_reserves',
    blockSeqno: 1000001,
  };
}

function poolSecond() {
  return {
    configured: true,
    address: EXAMPLE_ADDRESSES.pool,
    deployed: true,
    observedAtSec: EXAMPLE_AS_OF_SEC - 10,
    reserveA9Raw: '1000000000000000',
    reserveGramNano: '870005000000', // implied 174001 E8 with GRAM at 2 USD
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

function marketFirst() {
  const s = seriesFirst();
  return {
    generatedAtSec: EXAMPLE_AS_OF_SEC - 15,
    sources: [
      marketSource('fixture-primary', 'fixture://isolated/primary', EXAMPLE_AS_OF_SEC - 15, s.primary, '200000000'),
      marketSource('fixture-secondary', 'fixture://isolated/secondary', EXAMPLE_AS_OF_SEC - 14, s.secondary, '200100000'),
    ],
    sourceErrors: [],
  };
}

function marketSecond() {
  const s = seriesSecond();
  const gen = EXAMPLE_AS_OF_SEC - 15;
  return {
    generatedAtSec: gen,
    sources: [
      marketSource('fixture-primary', 'fixture://isolated/primary', gen, s.primary, '200000000'),
      marketSource('fixture-secondary', 'fixture://isolated/secondary', gen + 1, s.secondary, '200200000'),
    ],
    sourceErrors: [],
  };
}

function buildFixture(kind) {
  const base = {
    schema: 'a9-open-round-fixture/1',
    exampleOnly: true,
    mode: 'fixture-example',
    label: `docs/25 isolated example (${kind})`,
    asOfSec: EXAMPLE_AS_OF_SEC,
    config: fixtureConfig(kind === 'no-pool' ? 'no-pool' : kind),
  };
  if (kind === 'first' || kind === 'no-pool') {
    return {
      ...base,
      chain: chainFirst(),
      pool: kind === 'no-pool'
        ? { configured: false, address: null, deployed: false, observedAtSec: EXAMPLE_AS_OF_SEC - 10, note: 'POOL_NOT_CONFIGURED_EXAMPLE' }
        : poolFirst(),
      market: marketFirst(),
    };
  }
  if (kind === 'second') {
    return { ...base, chain: chainSecond(), pool: poolSecond(), market: marketSecond() };
  }
  if (kind === 'active') {
    return { ...base, chain: chainActive(), pool: poolSecond(), market: marketSecond() };
  }
  throw new Error(`unknown example fixture kind: ${kind}`);
}

/** Deep-cloned, isolated example fixture: kind = first | second | active | no-pool. */
export function makeExampleFixture(kind = 'first') {
  return structuredClone(buildFixture(kind));
}

export const EXAMPLE_FIXTURES = Object.freeze({
  first: buildFixture('first'),
  second: buildFixture('second'),
  active: buildFixture('active'),
  'no-pool': buildFixture('no-pool'),
});

export const EXAMPLE_KINDS = Object.freeze(['first', 'second', 'active', 'no-pool']);
