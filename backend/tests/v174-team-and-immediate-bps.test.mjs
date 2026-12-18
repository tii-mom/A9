import test from 'node:test';
import assert from 'node:assert/strict';

import { createApiRouter } from '../src/api.mjs';
import { PoolLedger } from '../src/v174-pool.mjs';
import {
  buildV15ConfigPayload,
  mapV15RoundDetail,
  parseImmediateBps,
  resolveRoundImmediateBps,
} from '../src/v15-indexer.mjs';

const UNIT = 10n ** 9n;
const USER_CAP = 7_000_000_000n * UNIT;
const TEAM_CAP = 1_200_000_000n * UNIT;
const STAKE_100 = 100n * UNIT;
const CONTROLLER = '0:' + '1'.repeat(64);
const T0 = 1797000000;
const SETTLED = T0 + 129600;
const NOW_AFTER = SETTLED + 60;

const ENV_C = {
  A9_NETWORK: 'mainnet',
  A9_PROTOCOL_VERSION: 'v17.4-c',
  A9_ROUND_CONTROLLER_ADDRESS: CONTROLLER,
};

const ENV_V173 = {
  A9_NETWORK: 'mainnet',
  A9_PROTOCOL_VERSION: 'v17',
  A9_ROUND_CONTROLLER_ADDRESS: CONTROLLER,
};

const ENV_V16 = {
  A9_NETWORK: 'mainnet',
  A9_PROTOCOL_VERSION: 'v16',
  A9_ROUND_CONTROLLER_ADDRESS: CONTROLLER,
};

const ENV_FAST_V173 = {
  A9_NETWORK: 'testnet',
  A9_PROTOCOL_VERSION: 'v17',
  A9_ENVIRONMENT: 'candidate',
  A9_JETTON_MASTER_ADDRESS: 'kQADOkFa-DzTNOGulJOmJtqdbNpGMo5qWMhEANfkeh4_C1OT',
  A9_ROUND_CONTROLLER_ADDRESS: 'kQAzM96qmzNzSSms_V8JEviQ8OXpdDzuhW0flHzfKHT7OSHK',
  A9_STAKE_SECONDS: '120',
  A9_EARLY_WINDOW_SECONDS: '30',
  A9_OBS_SECONDS: '60',
  A9_ABORT_TIMEOUT_SECONDS: '120',
  A9_VESTING_SECONDS: '600',
};

function serializeResponse(res) {
  return JSON.parse(JSON.stringify(res.body));
}

function makeProtocolStateFromLedger(ledger, { roundId, settledCount, roundActive, syncedAtSec }) {
  const v = ledger.views();
  return {
    currentRoundId: roundId,
    syncedAt: syncedAtSec * 1000,
    poolRemainingRaw: v.poolRemainingRaw.toString(),
    carryRaw: v.carryRaw.toString(),
    teamPoolRemainingRaw: v.teamPoolRemainingRaw.toString(),
    teamCarryRaw: v.teamCarryRaw.toString(),
    pendingTeamReleaseRaw: v.pendingTeamReleaseRaw.toString(),
    pendingBurnRaw: v.pendingBurnRaw.toString(),
    poolSchedule: {
      scheduledRounds: 2435,
      scheduledSettled: settledCount,
      remainingSlots: 2435 - settledCount,
      roundActive,
      carryOnly: 2435 - settledCount === 0,
    },
    rewardPoolBudget: {
      rewardFundedRaw: USER_CAP.toString(),
      teamFundedRaw: TEAM_CAP.toString(),
      baseRaw: v.baseRaw.toString(),
      budgetCarryRaw: v.budgetCarryRaw.toString(),
      teamBaseRaw: v.teamBaseRaw.toString(),
    },
  };
}

test('C 版 /api/config 实际序列化：清除顶层旧固定 1.2 亿团队值，区分满池基础额、低参与计提、结转与实收未知', async () => {
  const ledger = new PoolLedger();
  ledger.fund(USER_CAP, TEAM_CAP);
  ledger.open(T0);

  // 1) 满池开轮首轮快照
  const psOpen = makeProtocolStateFromLedger(ledger, {
    roundId: 1,
    settledCount: 0,
    roundActive: true,
    syncedAtSec: T0 + 30,
  });
  const routerOpen = createApiRouter({ env: ENV_C, stateStore: { getProtocolState: () => psOpen } });
  const resOpen = await routerOpen({ method: 'GET', pathname: '/api/config', nowSec: T0 + 30 });
  assert.equal(resOpen.status, 200);
  const cfgOpen = serializeResponse(resOpen).data;

  assert.equal(cfgOpen.protocolVersion, 'v17.4-c');
  assert.equal(cfgOpen.teamRoundRaw, null, 'C 版顶层旧 teamRoundRaw 必须清除，不得输出 120000000000000000 或基础额');
  assert.equal(cfgOpen.poolState.rewardPoolBudget.teamBaseRaw, '492813141683778');
  assert.deepEqual(cfgOpen.teamAllocation, {
    model: 'PROPORTIONAL_WITH_CARRYOVER',
    roundBaseRaw: '492813141683778',
    carryRaw: '0',
    pendingAccruedReleaseRaw: '0',
    actualReceivedRaw: null,
    receiptStatus: 'UNVERIFIED_WALLET_RECEIPT',
    legacyTeamRoundRaw: null,
    legacyTeamRoundRawMeaning: 'DEPRECATED_IN_V174_C_DO_NOT_SUBSTITUTE_BASE_OR_RECEIPT',
  });
  assert.deepEqual(cfgOpen.poolState.teamAllocation, cfgOpen.teamAllocation);
  assert.equal(cfgOpen.instantCashoutEnabled, false);
  assert.equal(cfgOpen.legacyCompatibilityFields.teamRoundRaw, 'deprecated_null_in_v174_c');

  // 2) 低参与通关（100 A9 锁仓）：当轮计提 85.714285714 A9，余额 492,727.427398064 A9 结转
  const r1 = ledger.settle({ roundId: 1, at: SETTLED, candles: 8, tickets: [[STAKE_100, 0n]] });
  assert.equal(r1.teamReleasedRaw, 85_714_285_714n);
  const psAfterLowPass = {
    ...makeProtocolStateFromLedger(ledger, {
      roundId: 1,
      settledCount: 1,
      roundActive: false,
      syncedAtSec: NOW_AFTER,
    }),
    // 模拟链上合约协议级 pendingTeamReleaseRaw 记录本轮计提额
    pendingTeamReleaseRaw: r1.teamReleasedRaw.toString(),
  };
  const routerLow = createApiRouter({ env: ENV_C, stateStore: { getProtocolState: () => psAfterLowPass } });
  const resLow = await routerLow({ method: 'GET', pathname: '/api/config', nowSec: NOW_AFTER });
  const cfgLow = serializeResponse(resLow).data;

  assert.equal(cfgLow.teamRoundRaw, null);
  assert.equal(cfgLow.teamAllocation.roundBaseRaw, '492813141683778');
  assert.equal(cfgLow.teamAllocation.carryRaw, '492727427398064');
  assert.equal(cfgLow.teamAllocation.pendingAccruedReleaseRaw, '85714285714');
  assert.equal(cfgLow.teamAllocation.actualReceivedRaw, null, '合约计提额绝不可当成团队钱包实收');
  assert.equal(cfgLow.poolState.pendingTeamReleaseRaw, '85714285714');

  // 3) 带结转开第二轮并再次低参与通关，确认结转并入计提基数
  const t2Open = SETTLED + 3600;
  const t2Settle = t2Open + 129600;
  ledger.open(t2Open);
  const r2 = ledger.settle({ roundId: 2, at: t2Settle, candles: 8, tickets: [[STAKE_100, 0n]] });
  assert.ok(r2.teamReleasedRaw > 0n);
  const psRound2 = {
    ...makeProtocolStateFromLedger(ledger, {
      roundId: 2,
      settledCount: 2,
      roundActive: false,
      syncedAtSec: t2Settle + 30,
    }),
    pendingTeamReleaseRaw: (r1.teamReleasedRaw + r2.teamReleasedRaw).toString(),
  };
  const routerR2 = createApiRouter({ env: ENV_C, stateStore: { getProtocolState: () => psRound2 } });
  const cfgR2 = serializeResponse(await routerR2({ method: 'GET', pathname: '/api/config', nowSec: t2Settle + 30 })).data;
  assert.equal(cfgR2.teamAllocation.pendingAccruedReleaseRaw, String(r1.teamReleasedRaw + r2.teamReleasedRaw));
  assert.equal(cfgR2.teamAllocation.actualReceivedRaw, null);
  assert.notEqual(cfgR2.teamAllocation.carryRaw, '0');
});

test('C 版读取失败（dataAvailable=false / ps=null / 字段缺失）严格返回 null，不回落 0 或旧固定值', async () => {
  for (const ps of [null, { dataAvailable: false }]) {
    const router = createApiRouter({ env: ENV_C, stateStore: { getProtocolState: () => ps } });
    const cfg = serializeResponse(await router({ method: 'GET', pathname: '/api/config', nowSec: T0 })).data;
    assert.equal(cfg.teamRoundRaw, null);
    assert.equal(cfg.poolState.dataAvailable, false);
    assert.equal(cfg.poolState.pendingTeamReleaseRaw, null);
    assert.equal(cfg.teamAllocation.roundBaseRaw, null);
    assert.equal(cfg.teamAllocation.carryRaw, null);
    assert.equal(cfg.teamAllocation.pendingAccruedReleaseRaw, null);
    assert.equal(cfg.teamAllocation.actualReceivedRaw, null);
  }

  // dataAvailable=true 但 pendingTeamReleaseRaw 缺失时，C 版保留 null 区分未知与零
  const cfgMissingPending = buildV15ConfigPayload(ENV_C, {
    currentRoundId: 1,
    poolRemainingRaw: '100',
    teamPoolRemainingRaw: '100',
    teamCarryRaw: '0',
    rewardPoolBudget: { teamBaseRaw: '50' },
  });
  assert.equal(cfgMissingPending.teamAllocation.roundBaseRaw, '50');
  assert.equal(cfgMissingPending.teamAllocation.carryRaw, '0');
  assert.equal(cfgMissingPending.teamAllocation.pendingAccruedReleaseRaw, null);
  assert.equal(cfgMissingPending.poolState.pendingTeamReleaseRaw, null);

  // /api/rounds 在 dataAvailable=false 时返回 503
  const routerFail = createApiRouter({
    env: ENV_C,
    stateStore: {
      getProtocolState: () => ({ dataAvailable: false }),
      listRounds: () => [],
      getTiming: () => ({}),
    },
  });
  const roundsRes = await routerFail({ method: 'GET', pathname: '/api/rounds', nowSec: NOW_AFTER });
  assert.equal(roundsRes.status, 503);
});

test('C 版 /api/rounds 与 /api/rounds/:id 实际序列化：保留未通关/空轮/中止 0，区分未知、零和默认值', async () => {
  const baseRound = {
    stakeOpenAt: T0,
    stakeCloseAt: T0 + 86400,
    settledAt: SETTLED,
    targetPriceUsdE8: '174000',
    twap24hUsdE8: '116000',
    earlyWindowSeconds: 21600,
    vestingSeconds: 1209600,
  };

  const items = [
    // #1 通关有锁仓（低参与）
    {
      controller: CONTROLLER,
      protocolVersion: 'v17.4-c',
      roundId: 1,
      chainFetchedAt: NOW_AFTER,
      candles: [],
      round: {
        ...baseRound,
        status: 2,
        totalStakeRaw: String(STAKE_100),
        earlyStakeRaw: String(STAKE_100),
        qualifiedCandles: 8,
        rewardBudgetRaw: String(5n * STAKE_100),
        immediateBps: 2000,
        lockedTotalRaw: String(4n * STAKE_100),
        stakeCount: 1,
        teamBaseRaw: '492813141683778',
        teamReleasedRaw: '85714285714',
        teamBurnRaw: '0',
      },
    },
    // #2 未通关：合约 immediateBps = 0 必须保留，不得回退 2000
    {
      controller: CONTROLLER,
      protocolVersion: 'v17.4-c',
      roundId: 2,
      chainFetchedAt: NOW_AFTER,
      candles: [],
      round: {
        ...baseRound,
        status: 3,
        totalStakeRaw: String(STAKE_100),
        earlyStakeRaw: String(STAKE_100),
        qualifiedCandles: 7,
        rewardBudgetRaw: '2874743326488706',
        immediateBps: 0,
        lockedTotalRaw: '0',
        stakeCount: 1,
        teamBaseRaw: '492813141683778',
        teamReleasedRaw: '0',
        teamBurnRaw: '492813141683778',
      },
    },
    // #3 空轮正常结算：immediateBps = 0 保留
    {
      controller: CONTROLLER,
      protocolVersion: 'v17.4-c',
      roundId: 3,
      chainFetchedAt: NOW_AFTER,
      candles: [],
      round: {
        ...baseRound,
        status: 2,
        totalStakeRaw: '0',
        earlyStakeRaw: '0',
        qualifiedCandles: 8,
        rewardBudgetRaw: '0',
        immediateBps: 0,
        lockedTotalRaw: '0',
        stakeCount: 0,
      },
    },
    // #4 中止轮：immediateBps = 0 保留
    {
      controller: CONTROLLER,
      protocolVersion: 'v17.4-c',
      roundId: 4,
      chainFetchedAt: NOW_AFTER,
      candles: [],
      round: {
        ...baseRound,
        status: 4,
        totalStakeRaw: String(STAKE_100),
        earlyStakeRaw: String(STAKE_100),
        qualifiedCandles: 0,
        rewardBudgetRaw: '2874743326488706',
        immediateBps: 0,
        lockedTotalRaw: '0',
        stakeCount: 1,
      },
    },
    // #5 读链字段缺失（未知）：C 版返回 null 而非 0 或 2000
    {
      controller: CONTROLLER,
      protocolVersion: 'v17.4-c',
      roundId: 5,
      chainFetchedAt: NOW_AFTER,
      candles: [],
      round: {
        ...baseRound,
        status: 3,
        totalStakeRaw: String(STAKE_100),
        earlyStakeRaw: String(STAKE_100),
        qualifiedCandles: 7,
        rewardBudgetRaw: '2874743326488706',
        lockedTotalRaw: '0',
        stakeCount: 1,
      },
    },
    // #6 非法值（越界 / 非数字）：返回 null
    {
      controller: CONTROLLER,
      protocolVersion: 'v17.4-c',
      roundId: 6,
      chainFetchedAt: NOW_AFTER,
      candles: [],
      round: {
        ...baseRound,
        status: 2,
        totalStakeRaw: String(STAKE_100),
        earlyStakeRaw: String(STAKE_100),
        qualifiedCandles: 8,
        rewardBudgetRaw: String(5n * STAKE_100),
        immediateBps: 'bad-bps',
        lockedTotalRaw: String(4n * STAKE_100),
        stakeCount: 1,
      },
    },
  ];

  const byId = new Map(items.map((it) => [it.roundId, it]));
  const router = createApiRouter({
    env: ENV_C,
    stateStore: {
      getTiming: () => ({}),
      getProtocolState: () => ({ currentRoundId: 6, dataAvailable: true }),
      listRounds: () => items,
      getRound: (id) => byId.get(id) || null,
    },
  });

  const listRes = await router({ method: 'GET', pathname: '/api/rounds', nowSec: NOW_AFTER });
  assert.equal(listRes.status, 200);
  const rows = serializeResponse(listRes).data;
  assert.equal(rows.length, 6);

  assert.equal(rows[0].state, 'SUCCEEDED');
  assert.equal(rows[0].unlock.immediateBps, 2000);
  assert.equal(rows[0].unlock.immediateBpsSource, 'onchain');
  assert.deepEqual(rows[0].teamAllocation, {
    roundBaseRaw: '492813141683778',
    roundAccruedReleaseRaw: '85714285714',
    roundBurnRaw: '0',
    actualReceivedRaw: null,
    receiptStatus: 'UNVERIFIED_WALLET_RECEIPT',
  });

  assert.equal(rows[1].state, 'FAILED_PERMANENT');
  assert.equal(rows[1].unlock.immediateBps, 0);
  assert.equal(rows[1].unlock.immediateBpsSource, 'onchain');
  assert.equal(rows[1].teamAllocation.roundAccruedReleaseRaw, '0');
  assert.equal(rows[1].teamAllocation.roundBurnRaw, '492813141683778');
  assert.equal(rows[1].teamAllocation.actualReceivedRaw, null);

  assert.equal(rows[2].state, 'SUCCEEDED');
  assert.equal(rows[2].totalAcceptedStakeRaw, '0');
  assert.equal(rows[2].unlock.immediateBps, 0);
  assert.equal(rows[2].unlock.immediateBpsSource, 'onchain');

  assert.equal(rows[3].state, 'TECHNICAL_ABORTED');
  assert.equal(rows[3].unlock.immediateBps, 0);
  assert.equal(rows[3].unlock.immediateBpsSource, 'onchain');

  assert.equal(rows[4].state, 'FAILED_PERMANENT');
  assert.equal(rows[4].unlock.immediateBps, null);
  assert.equal(rows[4].unlock.immediateBpsSource, 'unknown');

  assert.equal(rows[5].unlock.immediateBps, null);
  assert.equal(rows[5].unlock.immediateBpsSource, 'unknown');

  // /api/rounds/2 单轮接口保持一致
  const singleRes = await router({ method: 'GET', pathname: '/api/rounds/2', nowSec: NOW_AFTER });
  assert.equal(singleRes.status, 200);
  const singleRow = serializeResponse(singleRes).data;
  assert.equal(singleRow.unlock.immediateBps, 0);
  assert.equal(singleRow.teamAllocation.actualReceivedRaw, null);
});

test('v16 与 v17.3 兼容行为完整保留（含显式 0 保留、缺失默认值、isolatedFast 与 D1 rounds_cache 0 不被改写）', async (t) => {
  // 1) v16 / v17.3 /api/config 兼容
  const psLegacy = { poolRemainingRaw: '1000', teamPoolRemainingRaw: '1000', teamCarryRaw: '0' };
  const cfgV173 = serializeResponse(
    await createApiRouter({ env: ENV_V173, stateStore: { getProtocolState: () => psLegacy } })({
      method: 'GET', pathname: '/api/config', nowSec: T0,
    }),
  ).data;
  assert.equal(cfgV173.teamRoundRaw, '120000000000000000');
  assert.equal(cfgV173.teamAllocation, undefined);

  const cfgV16 = serializeResponse(
    await createApiRouter({ env: ENV_V16, stateStore: { getProtocolState: () => psLegacy } })({
      method: 'GET', pathname: '/api/config', nowSec: T0,
    }),
  ).data;
  assert.equal(cfgV16.teamRoundRaw, '120000000000000000');
  assert.equal(cfgV16.roundRewardRaw, '700000000000000000');

  const cfgFastZero = buildV15ConfigPayload(ENV_FAST_V173, {
    poolRemainingRaw: '1000', teamPoolRemainingRaw: '0', teamCarryRaw: '0',
  });
  assert.equal(cfgFastZero.teamRoundRaw, '0');

  // 2) parseImmediateBps 与 resolveRoundImmediateBps 单元边界
  assert.deepEqual(parseImmediateBps(0), { state: 'known', value: 0 });
  assert.deepEqual(parseImmediateBps('0'), { state: 'known', value: 0 });
  assert.deepEqual(parseImmediateBps(2000), { state: 'known', value: 2000 });
  assert.deepEqual(parseImmediateBps(null), { state: 'missing', value: null });
  assert.deepEqual(parseImmediateBps(undefined), { state: 'missing', value: null });
  assert.deepEqual(parseImmediateBps(-1), { state: 'invalid', value: null });
  assert.deepEqual(parseImmediateBps(10001), { state: 'invalid', value: null });

  assert.deepEqual(resolveRoundImmediateBps({ status: 2 }, { protocolVersion: 'v17' }), { value: 2000, source: 'legacy_default' });
  assert.deepEqual(resolveRoundImmediateBps({ status: 3 }, { protocolVersion: 'v17' }), { value: 0, source: 'status_zero' });
  assert.deepEqual(resolveRoundImmediateBps({ status: 3, immediateBps: 0 }, { protocolVersion: 'v17' }), { value: 0, source: 'onchain' });
  assert.deepEqual(resolveRoundImmediateBps({ status: 2 }, { protocolVersion: 'v17.4-c' }), { value: null, source: 'unknown' });

  const legacyPassed = mapV15RoundDetail(1, { status: 2, totalStakeRaw: '100' }, [], NOW_AFTER, {});
  assert.equal(legacyPassed.unlock.immediateBps, 2000);
  const legacyFailedZero = mapV15RoundDetail(1, { status: 3, totalStakeRaw: '100', immediateBps: 0 }, [], NOW_AFTER, {});
  assert.equal(legacyFailedZero.unlock.immediateBps, 0);

  // 3) cf-worker.mjs D1 rounds_cache 写入与回读保留 immediate_bps = 0
  const { default: worker } = await import('../src/cf-worker.mjs');
  const { TonCenterClient } = await import('../src/toncenter.mjs');
  const { createSqliteD1, MIGRATIONS } = await import('./helpers/test-env.mjs');
  const DB = createSqliteD1(MIGRATIONS);
  t.mock.method(TonCenterClient.prototype, 'fetchJettonMasterState', async () => ({ adminRenounced: true }));
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({
    currentRoundId: 1, successCount: 0, poolRemainingRaw: '9000000000', carryRaw: '0',
    teamPoolRemainingRaw: '0', teamCarryRaw: '0',
  }));
  t.mock.method(TonCenterClient.prototype, 'fetchRound', async () => ({
    status: 3, stakeOpenAt: 1000, stakeCloseAt: 1120, settledAt: 1180, qualifiedCandles: 7,
    earlyWindowSeconds: 30, vestingSeconds: 600, stakeCount: 1,
    totalStakeRaw: '1000000000000', rewardBudgetRaw: '1000000000', immediateBps: 0,
  }));
  const envWithDb = {
    ...ENV_FAST_V173,
    DB,
    A9_PUBLIC_ORIGIN: 'https://drill.invalid',
    A9_ALLOWED_ORIGINS: 'https://drill.invalid',
    A9_TON_PROOF_DOMAINS: 'drill.invalid',
    A9_TG_BOT_HANDLE: 'A9_TestnetBot',
    A9_PRESALE_HOT_WALLET_ADDRESS: '0:' + 'cc'.repeat(32),
    TONCENTER_API_BASE: 'https://drill.invalid/api/v2',
  };
  const resp = await worker.fetch(new Request('https://drill.invalid/api/rounds'), envWithDb);
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.data[0].state, 'FAILED_PERMANENT');
  assert.equal(body.data[0].unlock.immediateBps, 0);
  const cached = await DB.prepare('SELECT immediate_bps FROM rounds_cache WHERE round_id = 1').first();
  assert.equal(cached.immediate_bps, 0, 'D1 rounds_cache 不得将 immediate_bps=0 改写为 2000');
});
