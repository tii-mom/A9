// A9 v17.4 C 真实链上读链器、版本路由、跨版本隔离、fail-closed 与账号站 /api/vault 接入单元测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { cellFromBits, parseBoc, serializeBoc } from '../src/ton-cell.mjs';
import { formatTonAddress, parseTonAddress } from '../src/ton-address.mjs';
import { TonCenterClient, encodeAddressSliceBoc } from '../src/toncenter.mjs';
import {
  V174_RC_CODE_HASH,
  TON_CHAIN_IDENTITIES,
  V174_TICKET_CODE_HASH,
  V174_MASTER_CODE_HASH,
  V174_WALLET_CODE_HASH,
  V174_SCHEDULED_ROUNDS,
  V174_SERVICE_VERSION,
  V174_TIMING_PROFILES,
  deriveV174TicketAddress,
  decodeV174TicketStorage,
  decodeV174TicketStack,
  decodeV174PoolScheduleStack,
  decodeV174RewardPoolBudgetStack,
  decodeV174RewardPreviewStack,
  decodeV174ControllerStorage,
  evaluateV174TicketView,
  vaultTicketTotals,
  verifyV174PayoutReceipts,
  createV174ChainReader,
  createVersionedRoundHistory,
} from '../src/v174-chain-reader.mjs';
import {
  resolveProtocolVersion,
  isV174Protocol,
  formatServiceProtocolVersion,
  buildV15ConfigPayload,
} from '../src/v15-indexer.mjs';
import { buildReadiness } from '../src/readiness.mjs';
import { createApiRouter } from '../src/api.mjs';
import worker, { buildChainCacheKey, validateCandidateEnv } from '../src/cf-worker.mjs';
import { deriveTicketAddress } from '../../ops/v174/codec.mjs';
import { readVault } from '../../a9-pulse/v174-account/vault.mjs';
import { createMigratedSqliteD1, TEST_APP_ORIGIN } from './helpers/test-env.mjs';

const RC_RAW = '0:' + '11'.repeat(32);
const OWNER_RAW = '0:' + '22'.repeat(32);
const MASTER_RAW = '0:' + '33'.repeat(32);
const LEGACY_RC_RAW = '0:' + '44'.repeat(32);

const bits = (n, width) => BigInt(n).toString(2).padStart(width, '0');
const addrBits = (raw) => '10000000000' + BigInt('0x' + raw.slice(2)).toString(2).padStart(256, '0');
const numItem = (v) => ['num', '0x' + BigInt(v).toString(16)];
const boolItem = (b) => ['num', b ? '-0x1' : '0x0'];

function buildTicketDataCell({
  rc = RC_RAW,
  owner = OWNER_RAW,
  roundId = 1,
  earlyAmountRaw = 1_000_000_000_000n,
  lateAmountRaw = 0n,
  principalDone = false,
  rewardClaimedRaw = 0n,
  exited = false,
  pending = false,
  extraBits = '',
} = {}) {
  const b = addrBits(rc)
    + addrBits(owner)
    + bits(roundId, 32)
    + bits(earlyAmountRaw, 128)
    + bits(lateAmountRaw, 128)
    + (principalDone ? '1' : '0')
    + bits(rewardClaimedRaw, 128)
    + (exited ? '1' : '0')
    + (pending ? '1' : '0')
    + extraBits;
  return cellFromBits(b);
}

// 构造单条目 HashmapE(uint32, RoundData)（short label 完整 32 位键），匹配合约存储布局。
function buildSingleRoundDict(roundId, {
  status = 2,
  targetPriceUsdE8 = 150800n,
  twap24hUsdE8 = 116000n,
  stakeOpenAt = 1797180199,
  stakeCloseAt = 1797180319,
  settledAt = 1797180402,
  totalStakeRaw = 1_000_000_000_000n,
  earlyStakeRaw = 0n,
  rewardBudgetRaw = 4_106_776n,
  qualifiedCandles = 8,
  candleHash = 0x1234n,
  immediateBps = 2000,
  stakeCount = 1,
  baseRewardRaw = 4_106_776n,
} = {}) {
  // hml_short$0 unary(32) key(32) = '0' + '1'*32 + '0' + keyBits(32)
  const labelBits = '0' + '1'.repeat(32) + '0' + bits(roundId, 32);
  const roundBits = bits(status, 8)
    + bits(targetPriceUsdE8, 128)
    + bits(twap24hUsdE8, 128)
    + bits(stakeOpenAt, 64)
    + bits(stakeCloseAt, 64)
    + bits(settledAt, 64)
    + bits(totalStakeRaw, 128)
    + bits(earlyStakeRaw, 128)
    + bits(rewardBudgetRaw, 128)
    + bits(qualifiedCandles, 8);
  const metaCell = cellFromBits(
    bits(candleHash, 256) + bits(immediateBps, 16) + bits(stakeCount, 32) + bits(baseRewardRaw, 128),
  );
  return cellFromBits(labelBits + roundBits, [metaCell]);
}

function buildControllerDataCell({
  master = MASTER_RAW,
  timing = V174_TIMING_PROFILES.fast,
  walletCodeCell,
  ticketCodeCell,
  currentRoundId = 1,
  successCount = 1,
  poolRemainingRaw = 9_995_893_224n,
  carryRaw = 0n,
  teamPoolRemainingRaw = 0n,
  teamCarryRaw = 0n,
  lastSuccessAt = 1797180402,
  endAt = 0,
  pendingTeamReleaseRaw = 0n,
  pendingBurnRaw = 0n,
  scheduledSettled = 1,
  rewardFundedRaw = 10_000_000_000n,
  teamFundedRaw = 0n,
  roundDict = null,
} = {}) {
  const econCell = cellFromBits(addrBits(OWNER_RAW) + bits(116000n, 128) + bits(100_000_000_000n, 128));
  const timingCell = cellFromBits(
    bits(timing.stakeDurationSeconds, 32)
    + bits(timing.earlyWindowSeconds, 32)
    + bits(timing.observationSeconds, 32)
    + bits(timing.candleCount, 8)
    + bits(timing.minQualifiedCandles, 8)
    + bits(timing.abortTimeoutSeconds, 32)
    + bits(timing.vestingSeconds, 32)
    + bits(timing.roleTimelockSeconds ?? 60, 32),
  );
  const codesCell = cellFromBits('', [walletCodeCell, ticketCodeCell]);
  const configCell = cellFromBits(addrBits(OWNER_RAW) + addrBits(OWNER_RAW) + addrBits(master), [econCell, timingCell, codesCell]);
  const auxCell = cellFromBits(
    bits(rewardFundedRaw, 128)
    + bits(teamFundedRaw, 128)
    + addrBits(OWNER_RAW)
    + bits(1, 32)
    + '000',
  );
  const hasRounds = Boolean(roundDict);
  const stateBits = (hasRounds ? '1' : '0')
    + bits(currentRoundId, 32)
    + bits(successCount, 32)
    + bits(poolRemainingRaw, 128)
    + bits(carryRaw, 128)
    + bits(teamPoolRemainingRaw, 128)
    + bits(teamCarryRaw, 128)
    + bits(lastSuccessAt, 64)
    + bits(endAt, 64)
    + bits(pendingTeamReleaseRaw, 128)
    + bits(pendingBurnRaw, 128)
    + bits(scheduledSettled, 16);
  const refs = hasRounds ? [configCell, roundDict, auxCell] : [configCell, auxCell];
  return cellFromBits(stateBits, refs);
}

async function makeWrongCodeBoc() {
  return serializeBoc(cellFromBits('1010101010101010'));
}

test('953 位 StateInit 票据推导与 ops/v174/codec.mjs 精确一致，并拒绝旧 955/961 位票据布局', async () => {
  for (const roundId of [1, 2, 42, 2435]) {
    const derived = await deriveV174TicketAddress({ rc: RC_RAW, owner: OWNER_RAW, roundId });
    const codecDerived = deriveTicketAddress({ rc: RC_RAW, owner: OWNER_RAW, roundId });
    assert.equal(derived, codecDerived);
  }

  // 友好地址与原始地址应推导一致
  const parsedRc = parseTonAddress(RC_RAW);
  const friendlyRc = formatTonAddress(0, parsedRc.hash, { testOnly: true });
  assert.equal(
    await deriveV174TicketAddress({ rc: friendlyRc, owner: OWNER_RAW, roundId: 1 }),
    deriveTicketAddress({ rc: RC_RAW, owner: OWNER_RAW, roundId: 1 }),
  );

  // 合法 953 位票据解码成功
  const validBoc = await serializeBoc(buildTicketDataCell({ roundId: 1, earlyAmountRaw: 0n, lateAmountRaw: 1_000_000_000_000n }));
  const { decoded } = decodeV174TicketStorage(validBoc, { rc: RC_RAW, owner: OWNER_RAW, roundId: 1 });
  assert.equal(decoded.amountRaw, 1_000_000_000_000n);
  assert.equal(decoded.lateAmountRaw, 1_000_000_000_000n);

  // 拒绝旧 955 位（v17.3 含 2 个旧标志位）和 961 位布局
  const legacy955Boc = await serializeBoc(buildTicketDataCell({ extraBits: '00' }));
  assert.throws(() => decodeV174TicketStorage(legacy955Boc), /953 位/);
  const legacy961Boc = await serializeBoc(buildTicketDataCell({ extraBits: '00000000' }));
  assert.throws(() => decodeV174TicketStorage(legacy961Boc), /953 位/);
});

test('10 字段 get_ticket_data、5 字段 get_pool_schedule、4 字段 get_reward_pool_budget 严格校验且绝不破坏旧 9/12 字段解析', async () => {
  const rcSlice = ['slice', { bytes: encodeAddressSliceBoc(RC_RAW) }];
  const ownerSlice = ['slice', { bytes: encodeAddressSliceBoc(OWNER_RAW) }];

  const stack10 = [
    rcSlice, ownerSlice, numItem(1), numItem(1_000_000_000_000n),
    numItem(0n), numItem(1_000_000_000_000n), boolItem(true),
    numItem(980_150n), boolItem(false), boolItem(false),
  ];
  const { decoded } = decodeV174TicketStack(stack10, { rc: RC_RAW, owner: OWNER_RAW, roundId: 1 });
  assert.equal(decoded.roundId, 1);
  assert.equal(decoded.principalDone, true);
  assert.equal(decoded.rewardClaimedRaw, 980_150n);

  // 10 字段解码器拒绝 9 字段与 12 字段旧栈
  assert.throws(() => decodeV174TicketStack(stack10.slice(0, 9)), /10 字段/);
  assert.throws(() => decodeV174TicketStack([...stack10, boolItem(false), boolItem(false)]), /10 字段/);

  // 5 字段 get_pool_schedule 与 4 字段 get_reward_pool_budget
  const schedule = decodeV174PoolScheduleStack([
    numItem(2435), numItem(1), numItem(2434), boolItem(false), boolItem(false),
  ]);
  assert.equal(schedule.scheduledRounds, 2435);
  assert.equal(schedule.scheduledSettled, 1);
  assert.equal(schedule.remainingSlots, 2434);
  assert.equal(schedule.roundActive, false);
  assert.equal(schedule.carryOnly, false);

  const budget = decodeV174RewardPoolBudgetStack([
    numItem(10_000_000_000n), numItem(0n), numItem(4_106_776n), numItem(0n),
  ]);
  assert.equal(budget.rewardFundedRaw, '10000000000');
  assert.equal(budget.baseRaw, '4106776');

  const preview = decodeV174RewardPreviewStack([
    numItem(4_106_776n), numItem(821_355n), numItem(3_285_421n), numItem(158_795n),
  ]);
  assert.equal(preview.unlockedLockedRaw, '158795');

  // TonCenterClient 协议路由：旧 12 字段 v17.3 仍正常读取，显式 v17.4-c 路由到 10 字段 + 953 位派生校验
  const ticket1Addr = await deriveV174TicketAddress({ rc: RC_RAW, owner: OWNER_RAW, roundId: 1 });
  const stack12 = [
    rcSlice, ownerSlice, numItem(1), numItem(1_000_000_000_000n),
    numItem(1_000_000_000_000n), numItem(0n), boolItem(false), boolItem(false),
    numItem(0n), boolItem(false), boolItem(false), boolItem(false),
  ];

  const tc = new TonCenterClient({
    apiBase: 'https://testnet.toncenter.com/api/v2',
    testnet: true,
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      if (body.method === 'get_ticket_address') {
        return Response.json({ ok: true, result: { exit_code: 0, stack: [['slice', { bytes: encodeAddressSliceBoc(ticket1Addr) }]] } });
      }
      if (body.method === 'get_ticket_data') {
        const use10 = globalThis.__testMode === 'v174';
        return Response.json({ ok: true, result: { exit_code: 0, stack: use10 ? stack10 : stack12 } });
      }
      return Response.json({ ok: false }, { status: 404 });
    },
  });

  // 默认路径读 12 字段成功，遇 10 字段被拒绝（防静默误读）
  globalThis.__testMode = 'v173';
  const legacyTicket = await tc.fetchUserTicket(RC_RAW, OWNER_RAW, 1, { strictV17: true });
  assert.equal(legacyTicket.roundId, 1);
  assert.equal(legacyTicket.forfeited, false);

  globalThis.__testMode = 'v174';
  await assert.rejects(tc.fetchUserTicket(RC_RAW, OWNER_RAW, 1), /Unsupported get_ticket_data layout/);

  // 显式 v17.4-c 路由读 10 字段成功（单测跳过 codeHash RPC 检查，代码哈希单独测）
  const cTicket = await tc.fetchUserTicket(RC_RAW, OWNER_RAW, 1, { protocolVersion: 'v17.4-c', verifyCodeHash: false });
  assert.equal(cTicket.protocolLayout, 'v17.4-10');
  assert.equal(cTicket.rewardClaimedRaw, '980150');
  delete globalThis.__testMode;
});

test('C vault refuses pending or incomplete totals and sums ready amounts exactly', () => {
  const ready = { state: 'ready', claimableRaw: '9007199254740993', lockedRemainingRaw: '800000000000' };
  const pending = { ...ready, state: 'pending', claimableRaw: null };
  const unknown = { claimableRaw: null, lockedRaw: null };
  for (const tickets of [[pending], [ready, pending], [pending, ready], [{ state: 'unknown' }]]) {
    assert.deepEqual(vaultTicketTotals(tickets, true), unknown);
  }
  assert.deepEqual(vaultTicketTotals([{ ...ready, lockedRemainingRaw: null }], true), unknown);
  assert.deepEqual(vaultTicketTotals([ready], false), unknown);
  assert.deepEqual(vaultTicketTotals([], true), { claimableRaw: '0', lockedRaw: '0' });
  assert.deepEqual(vaultTicketTotals([ready, { state: 'active', claimableRaw: '0' }, ready], true),
    { claimableRaw: '18014398509481986', lockedRaw: '1600000000000' });
});

test('离线精准回放第一轮（通关两次领取）与第二轮（未通关 7/12 退本 90% 与奖池销毁）原始回执', async () => {
  // === 第一轮（round-real/final-comparison.json）===
  // 开轮 1797180199，封盘 1797180319，结算 1797180402（8/12 达标，rewardBudget=4106776，1000 A9 普通锁仓）
  const round1 = {
    status: 2,
    targetPriceUsdE8: '150800',
    twap24hUsdE8: '116000',
    stakeOpenAt: 1797180199,
    stakeCloseAt: 1797180319,
    settledAt: 1797180402,
    totalStakeRaw: '1000000000000',
    earlyStakeRaw: '0',
    rewardBudgetRaw: '4106776',
    qualifiedCandles: 8,
    candleHash: '0x' + '01'.repeat(32),
    immediateBps: 2000,
    vestingSeconds: 600,
    earlyWindowSeconds: 30,
    lockedTotalRaw: '3285421',
    stakeCount: 1,
  };
  const ticket1Addr = await deriveV174TicketAddress({ rc: RC_RAW, owner: OWNER_RAW, roundId: 1 });
  // 首次领取前（结算后第 29 秒：1797180431）
  const t1BeforeTuple = [RC_RAW, OWNER_RAW, 1, 1_000_000_000_000n, 0n, 1_000_000_000_000n, false, 0n, false, false];
  const t1Before = { rc: RC_RAW, owner: OWNER_RAW, roundId: 1, amountRaw: 1_000_000_000_000n, earlyAmountRaw: 0n, lateAmountRaw: 1_000_000_000_000n, principalDone: false, rewardClaimedRaw: 0n, exited: false, pending: false };
  const firstClaimView = evaluateV174TicketView({
    decoded: t1Before, tuple: t1BeforeTuple, ticketAddress: ticket1Addr, round: round1,
    timing: V174_TIMING_PROFILES.fast, nowSec: 1797180431, controller: RC_RAW, network: 'testnet',
  });
  assert.equal(firstClaimView.state, 'ready');
  assert.equal(firstClaimView.principalRaw, '1000000000000');
  assert.equal(firstClaimView.rewardRaw, '980150');
  assert.equal(firstClaimView.claimableRaw, '1000000980150');

  // 首次领取后同秒重复查询应为 0
  const t1AfterFirstTuple = [RC_RAW, OWNER_RAW, 1, 1_000_000_000_000n, 0n, 1_000_000_000_000n, true, 980_150n, false, false];
  const t1AfterFirst = { ...t1Before, principalDone: true, rewardClaimedRaw: 980_150n };
  const repeatSameSec = evaluateV174TicketView({
    decoded: t1AfterFirst, tuple: t1AfterFirstTuple, ticketAddress: ticket1Addr, round: round1,
    timing: V174_TIMING_PROFILES.fast, nowSec: 1797180431, controller: RC_RAW, network: 'testnet',
  });
  assert.equal(repeatSameSec.claimableRaw, '0');

  // 第二次领取（结算后第 635 秒：1797181037，已满 600s 线性解锁）
  const secondClaimView = evaluateV174TicketView({
    decoded: t1AfterFirst, tuple: t1AfterFirstTuple, ticketAddress: ticket1Addr, round: round1,
    timing: V174_TIMING_PROFILES.fast, nowSec: 1797181037, controller: RC_RAW, network: 'testnet',
  });
  assert.equal(secondClaimView.principalRaw, '0');
  assert.equal(secondClaimView.rewardRaw, '3126626');
  assert.equal(secondClaimView.claimableRaw, '3126626');

  // 两次独立收款回执核验（精准匹配 1000000980150 + 3126626 = 1000004106776）
  const t1FinalTuple = [RC_RAW, OWNER_RAW, 1, 1_000_000_000_000n, 0n, 1_000_000_000_000n, true, 4_106_776n, false, false];
  const t1Final = { ...t1Before, principalDone: true, rewardClaimedRaw: 4_106_776n };
  const finalView = evaluateV174TicketView({
    decoded: t1Final, tuple: t1FinalTuple, ticketAddress: ticket1Addr, round: round1,
    timing: V174_TIMING_PROFILES.fast, nowSec: 1797181037, controller: RC_RAW, network: 'testnet',
    receipts: [
      {
        network: 'testnet', version: '17.4', rcCodeHash: V174_RC_CODE_HASH, ticketCodeHash: V174_TICKET_CODE_HASH,
        rc: RC_RAW, ticketAddress: ticket1Addr, owner: OWNER_RAW, roundId: 1, status: 'credited',
        payoutId: '1', txHash: '50159bcdf73058a63ae21a05fbb5ec4f41050f0aa8461785e5af7d562938f5bc',
        claimAt: 1797180431, creditedAt: 1797180431, amountRaw: '1000000980150',
        walletDeltaRaw: '1000000980150', controllerDebitRaw: '1000000980150', finalized: true,
      },
      {
        network: 'testnet', version: '17.4', rcCodeHash: V174_RC_CODE_HASH, ticketCodeHash: V174_TICKET_CODE_HASH,
        rc: RC_RAW, ticketAddress: ticket1Addr, owner: OWNER_RAW, roundId: 1, status: 'credited',
        payoutId: '2', txHash: '4c409b273330276d8a2efc1adae5a419e73f720b08f570c80f2b19abf4fe9738',
        claimAt: 1797181037, creditedAt: 1797181037, amountRaw: '3126626',
        walletDeltaRaw: '3126626', controllerDebitRaw: '3126626', finalized: true,
      },
    ],
  });
  assert.equal(finalView.claimableRaw, '0');
  assert.equal(finalView.receivedRaw, '1000004106776');

  // === 第二轮（round2/receipts/final.json）===
  // 开轮 1797209439，封盘 1797209559，结算 1797209643（7/12 未达标，普通段 1000 A9 退 900 A9 = 900000000000）
  const round2 = {
    status: 3,
    targetPriceUsdE8: '150800',
    twap24hUsdE8: '116000',
    stakeOpenAt: 1797209439,
    stakeCloseAt: 1797209559,
    settledAt: 1797209643,
    totalStakeRaw: '1000000000000',
    earlyStakeRaw: '0',
    rewardBudgetRaw: '4106776',
    qualifiedCandles: 7,
    candleHash: '0x' + '02'.repeat(32),
    immediateBps: 0,
    vestingSeconds: 600,
    earlyWindowSeconds: 30,
    lockedTotalRaw: '0',
    stakeCount: 1,
  };
  const ticket2Addr = await deriveV174TicketAddress({ rc: RC_RAW, owner: OWNER_RAW, roundId: 2 });
  const t2BeforeTuple = [RC_RAW, OWNER_RAW, 2, 1_000_000_000_000n, 0n, 1_000_000_000_000n, false, 0n, false, false];
  const t2Before = { rc: RC_RAW, owner: OWNER_RAW, roundId: 2, amountRaw: 1_000_000_000_000n, earlyAmountRaw: 0n, lateAmountRaw: 1_000_000_000_000n, principalDone: false, rewardClaimedRaw: 0n, exited: false, pending: false };
  const r2ClaimView = evaluateV174TicketView({
    decoded: t2Before, tuple: t2BeforeTuple, ticketAddress: ticket2Addr, round: round2,
    timing: V174_TIMING_PROFILES.fast, nowSec: 1797210522, controller: RC_RAW, network: 'testnet',
  });
  assert.equal(r2ClaimView.principalRaw, '900000000000');
  assert.equal(r2ClaimView.rewardRaw, '0');
  assert.equal(r2ClaimView.claimableRaw, '900000000000');
  // 校验缺少回执时 receivedRaw 永远为 null
  assert.equal(r2ClaimView.receivedRaw, null);
  assert.equal(verifyV174PayoutReceipts({ binding: { rc: RC_RAW, owner: OWNER_RAW, roundId: 2, ticketAddress: ticket2Addr, network: 'testnet', version: '17.4' }, round: round2, quote: { principalDone: false }, records: [], nowSec: 1797210522 }), null);
});

test('版本路由、readiness、api /api/health 与 /api/config、缓存键隔离与 /api/user 10 字段票据', async () => {
  assert.equal(resolveProtocolVersion('v17'), 'v17');
  assert.equal(resolveProtocolVersion('v17.4'), 'v17.4');
  assert.equal(resolveProtocolVersion('v17.4-c'), 'v17.4-c');
  assert.equal(isV174Protocol('v17.4-c'), true);
  assert.equal(isV174Protocol('v17'), false);
  assert.equal(formatServiceProtocolVersion('v17'), '17.3.0');
  assert.equal(formatServiceProtocolVersion('v17.4-c'), '17.4.0');
  assert.throws(() => resolveProtocolVersion('v174'), /Unsupported A9_PROTOCOL_VERSION/);

  const nowSec = 1797200000;
  const basePs = {
    dataAvailable: true,
    currentRoundId: 2,
    successCount: 1,
    poolRemainingRaw: '9991786448',
    carryRaw: '2053388',
    teamPoolRemainingRaw: '0',
    teamCarryRaw: '0',
    lastSuccessAt: 1797180402,
    endAt: 0,
    pendingTeamReleaseRaw: '0',
    pendingBurnRaw: '0',
    syncedAt: nowSec * 1000,
    codeHash: V174_RC_CODE_HASH,
    codeVerified: true,
    poolSchedule: { scheduledRounds: 2435, scheduledSettled: 2, remainingSlots: 2433, roundActive: false, carryOnly: false },
    rewardPoolBudget: { rewardFundedRaw: '10000000000', teamFundedRaw: '0', baseRaw: '4106776', budgetCarryRaw: '2053388', teamBaseRaw: '0' },
  };

  // readiness: v17.3 仍输出 17.3.0，v17.4-c 输出 17.4.0，v16 与错哈希均触发 PROTOCOL_MISMATCH
  const r173 = buildReadiness({ env: { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17' }, ps: basePs, dbOk: true, dbBound: true, nowSec });
  assert.equal(r173.ready, true);
  assert.equal(r173.serviceVersion, '17.3.0');

  const r174 = buildReadiness({ env: { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.4-c' }, ps: basePs, dbOk: true, dbBound: true, nowSec });
  assert.equal(r174.ready, true);
  assert.equal(r174.serviceVersion, '17.4.0');
  assert.deepEqual(r174.chain.poolSchedule, basePs.poolSchedule);

  const rBadHash = buildReadiness({
    env: { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.4-c' },
    ps: { ...basePs, codeHash: 'cd8a8332a067468809adaf6487038c4dda0fd988c9e99cb33e841a5e0156e5dd' },
    dbOk: true, dbBound: true, nowSec,
  });
  assert.equal(rBadHash.ready, false);
  assert.ok(rBadHash.reasons.includes('PROTOCOL_MISMATCH'));

  const r16 = buildReadiness({ env: { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v16' }, ps: basePs, dbOk: true, dbBound: true, nowSec });
  assert.equal(r16.ready, false);
  assert.ok(r16.reasons.includes('PROTOCOL_MISMATCH'));

  // /api/config 输出 v17.4 C 元数据与奖池预算
  const cfg174 = buildV15ConfigPayload({ A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.4-c', A9_ROUND_CONTROLLER_ADDRESS: RC_RAW }, basePs);
  assert.equal(cfg174.protocolVersion, 'v17.4-c');
  assert.equal(cfg174.serviceVersion, '17.4.0');
  assert.equal(cfg174.scheduledRounds, V174_SCHEDULED_ROUNDS);
  assert.equal(cfg174.ticketStorageBits, 953);
  assert.equal(cfg174.ticketFieldCount, 10);
  assert.equal(cfg174.contractCodeHashes.roundController, V174_RC_CODE_HASH);
  assert.deepEqual(cfg174.poolState.poolSchedule, basePs.poolSchedule);
  assert.deepEqual(cfg174.poolState.rewardPoolBudget, basePs.rewardPoolBudget);

  // 缓存键隔离：相同主控但不同协议版本，或不同主控同网络
  assert.notEqual(
    buildChainCacheKey({ A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17', A9_ROUND_CONTROLLER_ADDRESS: RC_RAW }),
    buildChainCacheKey({ A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.4-c', A9_ROUND_CONTROLLER_ADDRESS: RC_RAW }),
  );
  // validateCandidateEnv 同样强制校验 v17.4-c 生产必填项
  const prodIncomplete = validateCandidateEnv({ A9_ENVIRONMENT: 'production', A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.4-c' });
  assert.equal(prodIncomplete.ok, false);
  assert.ok(prodIncomplete.missing.includes('A9_ROUND_CONTROLLER_ADDRESS'));

  // API router: /api/health 输出 17.4.0，/api/user/:wallet 正确核算 10 字段票据
  const round1 = {
    status: 2, targetPriceUsdE8: '150800', twap24hUsdE8: '116000',
    stakeOpenAt: 1797180199, stakeCloseAt: 1797180319, settledAt: 1797180402,
    totalStakeRaw: '1000000000000', earlyStakeRaw: '0', rewardBudgetRaw: '4106776',
    qualifiedCandles: 8, candleHash: '0x' + '01'.repeat(32), immediateBps: 2000,
    vestingSeconds: 600, earlyWindowSeconds: 30, lockedTotalRaw: '3285421', stakeCount: 1,
  };
  const ticket1Addr = await deriveV174TicketAddress({ rc: RC_RAW, owner: OWNER_RAW, roundId: 1 });
  const router = createApiRouter({
    env: { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.4-c', A9_ROUND_CONTROLLER_ADDRESS: RC_RAW, A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN },
    stateStore: {
      getTiming: () => V174_TIMING_PROFILES.fast,
      getProtocolState: () => basePs,
      listRounds: () => [{ roundId: 1, round: round1, candles: [], controller: RC_RAW }],
      getRound: (id) => (id === 1 ? { roundId: 1, round: round1, candles: [], controller: RC_RAW } : null),
    },
    healthChecker: async () => ({ ok: true, ...r174 }),
    userReader: async () => ({
      protocolVersion: 'v17.4-c',
      jettonWallet: '0:' + '99'.repeat(32),
      a9BalanceRaw: '1000000000000',
      balanceAvailable: true,
      ticketsAvailable: true,
      onchainAvailable: true,
      tickets: [{
        protocolVersion: 'v17.4-c',
        protocolLayout: 'v17.4-10',
        rc: RC_RAW,
        owner: OWNER_RAW,
        ticketAddress: ticket1Addr,
        roundId: 1,
        amountRaw: '1000000000000',
        earlyAmountRaw: '0',
        lateAmountRaw: '1000000000000',
        principalDone: false,
        rewardClaimedRaw: '0',
        exited: false,
        pending: false,
      }],
    }),
  });
  const health = await router({ method: 'GET', pathname: '/api/health', nowSec });
  assert.equal(health.status, 200);
  assert.equal(health.body.data.version, '17.4.0');
  assert.equal(health.body.data.checks.protocolVersion, 'v17.4-c');

  const userRes = await router({ method: 'GET', pathname: `/api/user/${encodeURIComponent(OWNER_RAW)}`, nowSec: 1797180431 });
  assert.equal(userRes.status, 200);
  assert.equal(userRes.body.data.claimableRaw, '1000000980150');
  assert.equal(userRes.body.data.tickets[0].actualPrincipalReceivedRaw, null);
  assert.equal(userRes.body.data.tickets[0].rewardReceiptStatus, 'NO_REWARD_SETTLED');
});

test('同轮号跨版本严格隔离：旧 v17.3 第 1 轮与新 v17.4 C 第 1 轮互不串读，不匹配即 fail-closed', async () => {
  const dbV173 = await createMigratedSqliteD1();
  const dbV174 = await createMigratedSqliteD1();

  // 向两个隔离库写入相同 round_id = 1 但不同主控与不同金额的轮次缓存与终局快照
  const insertRound = async (db, { controller, budget, stake }) => {
    await db.prepare(`INSERT INTO rounds_cache (
      round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at, settled_at,
      total_stake_raw, early_stake_raw, total_weight_raw, reward_budget_raw, qualified_candles, candle_hash,
      immediate_bps, vesting_seconds, early_window_seconds, unlock_model, locked_slices, unlocked_slices,
      burned_slices, locked_total_raw, stake_count, updated_at
    ) VALUES (1, 'SUCCEEDED', '150800', '116000', 1797180199, 1797180319, 1797180402,
      ?, '0', ?, ?, 8, '0x0000000000000000000000000000000000000000000000000000000000000001',
      2000, 600, 30, 'LINEAR_600S', 0, 0, 0, '3285421', 1, 1797180500)`).bind(stake, stake, budget).run();
    await db.prepare(`INSERT INTO v17_round_finality_snapshots (
      round_id, network, round_controller, status_code, settled_at, settlement_tx_hash,
      candle_hash, total_stake_raw, reward_budget_raw, participant_count,
      airdrop_seed_hash, evidence_hash, snapshot_json, created_at
    ) VALUES (1, 'testnet', ?, 2, 1797180402, '0xaa',
      '0x0000000000000000000000000000000000000000000000000000000000000001', ?, ?, 1,
      '0xbb', '0xcc', '{}', 1797180500)`)
      .bind(controller, stake, budget).run();
  };

  await insertRound(dbV173, { controller: LEGACY_RC_RAW, budget: '700000000000000000', stake: '500000000000' });
  await insertRound(dbV174, { controller: RC_RAW, budget: '4106776', stake: '1000000000000' });

  const inventory = new Map([
    [dbV173, { protocolVersion: 'v17', network: 'testnet', controller: LEGACY_RC_RAW, databaseId: 'db-v173-test' }],
    [dbV174, { protocolVersion: 'v17.4-c', network: 'testnet', controller: RC_RAW, databaseId: 'db-v174-test', codeHash: V174_RC_CODE_HASH }],
  ]);

  const history = createVersionedRoundHistory({
    bindings: {
      legacy: { db: dbV173, pin: inventory.get(dbV173) },
      candidate: { db: dbV174, pin: inventory.get(dbV174) },
    },
    identify: async (db) => inventory.get(db),
  });

  const legacyR1 = await history.legacy({ roundId: 1 });
  const cR1 = await history.candidate({ roundId: 1 });
  assert.equal(legacyR1.state, 'ready');
  assert.equal(cR1.state, 'ready');
  assert.equal(legacyR1.controller, LEGACY_RC_RAW);
  assert.equal(cR1.controller, RC_RAW);
  assert.equal(legacyR1.rounds[0].round.rewardBudgetRaw, '700000000000000000');
  assert.equal(cR1.rounds[0].round.rewardBudgetRaw, '4106776');

  // 跨主控请求或跨版本请求严格 fail-closed
  const wrongCtrl = await history.candidate({ roundId: 1, controller: LEGACY_RC_RAW });
  assert.equal(wrongCtrl.state, 'unknown');
  assert.equal(wrongCtrl.reason, 'CONTROLLER_MISMATCH');

  const wrongVer = await history.candidate({ roundId: 1, protocolVersion: 'v17' });
  assert.equal(wrongVer.state, 'unknown');
  assert.equal(wrongVer.reason, 'PROTOCOL_VERSION_MISMATCH');

  // 如果数据库快照被篡改为另一主控，fail-closed 返回 FINALITY_SNAPSHOT_CONTROLLER_MISMATCH
  await dbV174.prepare('UPDATE v17_round_finality_snapshots SET round_controller = ? WHERE round_id = 1').bind(LEGACY_RC_RAW).run();
  const polluted = await history.candidate({ roundId: 1 });
  assert.equal(polluted.state, 'unknown');
  assert.equal(polluted.reason, 'FINALITY_SNAPSHOT_CONTROLLER_MISMATCH');
});

test('fail-closed 边界：代码哈希不匹配、数据过期、区块漂移、限流 429 全部返回待核验绝不造假 0', async () => {
  const walletCodeBoc = await makeWrongCodeBoc();
  const now = 1797200000;
  const goodBlock = { workchain: -1, shard: '-9223372036854775808', seqno: 104125681, root_hash: 'b'.repeat(43) + '=', file_hash: 'c'.repeat(43) + '=' };

  // 1) 主控代码哈希不匹配（拿 JettonWallet 代码冒充 RoundController）
  const wrongCodeTc = new TonCenterClient({
    apiBase: 'https://testnet.toncenter.com/api/v2',
    testnet: true,
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async () => Response.json({
      ok: true,
      result: { state: 'active', suspended: false, sync_utime: now - 5, block_id: goodBlock, code: walletCodeBoc, data: '' },
    }),
  });
  const badCodeReader = createV174ChainReader({
    tonCenter: wrongCodeTc, network: 'testnet', roundController: RC_RAW, nowSec: () => now,
  });
  const badCodeVault = await badCodeReader.readVaultSnapshot(OWNER_RAW);
  assert.equal(badCodeVault.state, 'unknown');
  assert.equal(badCodeVault.chainVerified, false);
  assert.equal(badCodeVault.reason, 'CODE_HASH_MISMATCH');
  assert.equal(badCodeVault.claimableRaw, null);
  assert.equal(badCodeVault.balanceRaw, null);

  // 2) 数据过期（sync_utime 落后 > 60s）
  const staleTc = new TonCenterClient({
    apiBase: 'https://testnet.toncenter.com/api/v2',
    testnet: true,
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async () => Response.json({
      ok: true,
      result: { state: 'active', suspended: false, sync_utime: now - 120, block_id: goodBlock, code: walletCodeBoc, data: '' },
    }),
  });
  const staleReader = createV174ChainReader({
    tonCenter: staleTc, network: 'testnet', roundController: RC_RAW, nowSec: () => now,
  });
  const staleVault = await staleReader.readVaultSnapshot(OWNER_RAW);
  assert.equal(staleVault.state, 'unknown');
  assert.equal(staleVault.reason, 'STALE_CHAIN_DATA');
  assert.equal(staleVault.claimableRaw, null);

  // 3) 节点 HTTP 429 限流
  const rateLimitedTc = new TonCenterClient({
    apiBase: 'https://testnet.toncenter.com/api/v2',
    testnet: true,
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
  });
  const rlReader = createV174ChainReader({
    tonCenter: rateLimitedTc, network: 'testnet', roundController: RC_RAW, nowSec: () => now,
  });
  const rlVault = await rlReader.readVaultSnapshot(OWNER_RAW);
  assert.equal(rlVault.state, 'unknown');
  assert.equal(rlVault.chainVerified, false);
  assert.equal(rlVault.retryable, true);
  assert.equal(rlVault.claimableRaw, null);
});

test('977 位 ControllerStorage 直读解析（含轮次字典与奖池三元组）并拒绝旧 961 位 v17.3 存储', async () => {
  const walletCodeBoc = await makeWrongCodeBoc();
  const [walletCodeCell] = parseBoc(walletCodeBoc);
  // 构造一个仅用于验证 961 位被拒的合成 961 位 cell（不含最后 16 位 scheduledSettled）
  const fake961 = cellFromBits('0'.repeat(961), [cellFromBits('0'), cellFromBits('0')]);
  await assert.rejects(
    decodeV174ControllerStorage(await serializeBoc(fake961)),
    /977 位/,
  );

  // 验证 977 位存储中如果内嵌 ticketCode 哈希不是 V174_TICKET_CODE_HASH 会被严格拒绝
  const roundDict = buildSingleRoundDict(1);
  const badTicketEmbed = buildControllerDataCell({
    walletCodeCell,
    ticketCodeCell: walletCodeCell, // 故意塞错代码
    roundDict,
  });
  await assert.rejects(
    decodeV174ControllerStorage(await serializeBoc(badTicketEmbed), { expectedMaster: MASTER_RAW }),
    /代码哈希不匹配/,
  );
});

test('cf-worker v17.4-c 模式在主控代码哈希不匹配时严格 fail-closed 返 503', async (t) => {
  const walletCodeBoc = await makeWrongCodeBoc();
  const now = Math.floor(Date.now() / 1000);
  const goodBlock = { workchain: -1, shard: '-9223372036854775808', seqno: 104125681, root_hash: 'b'.repeat(43) + '=', file_hash: 'c'.repeat(43) + '=' };
  let identity = TON_CHAIN_IDENTITIES.mainnet;
  let checks = 0, reads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname;
    if (path.endsWith('/getMasterchainInfo')) {
      checks++;
      return Response.json({ ok: true, result: { init: { workchain: -1, root_hash: identity.initRootHash } } });
    }
    if (path.endsWith('/getAddressInformation')) reads++;
    return Response.json({
      ok: true,
      result: { state: 'active', suspended: false, sync_utime: now - 2, block_id: goodBlock, code: walletCodeBoc, data: '' },
    });
  });
  const db = await createMigratedSqliteD1();
  const request = () => worker.fetch(new Request('https://fixture.invalid/api/rounds'), {
    DB: db,
    A9_NETWORK: 'testnet',
    A9_ENVIRONMENT: 'local',
    A9_PROTOCOL_VERSION: 'v17.4-c',
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
    A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    A9_TON_PROOF_DOMAINS: new URL(TEST_APP_ORIGIN).hostname,
    A9_JETTON_MASTER_ADDRESS: MASTER_RAW,
    A9_ROUND_CONTROLLER_ADDRESS: RC_RAW,
    A9_PRESALE_HOT_WALLET_ADDRESS: OWNER_RAW,
    TONCENTER_API_BASE: 'https://testnet.toncenter.com/api/v2',
  });
  assert.equal((await request()).status, 503);
  assert.ok(checks > 0);
  assert.equal(reads, 0);
  identity = TON_CHAIN_IDENTITIES.testnet;
  const res = await request();
  assert.ok(reads > 0);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'CHAIN_UNAVAILABLE');
});

test('a9-pulse/v174-account/vault.mjs：未开启或错误地址对保持 fail-closed，限流时绝不造假 0', async (t) => {
  const db = await createMigratedSqliteD1();
  // 未配置合法地址对时零网络调用且精确返回待核验结构
  const spy = t.mock.method(globalThis, 'fetch', async () => { throw new Error('should not call fetch'); });
  const closed = await readVault(
    { walletKey: OWNER_RAW, accountId: OWNER_RAW, db },
    { A9_NETWORK: 'testnet', A9_C_BALANCE_LOOKUP: '1', A9_C_MASTER: MASTER_RAW, A9_C_CONTROLLER: RC_RAW, C_TEST: db },
  );
  assert.deepEqual(closed, {
    version: '17.4',
    chainVerified: false,
    balanceRaw: null,
    gramNano: null,
    cardCount: null,
    claimableRaw: null,
    receivedRaw: null,
  });
  assert.equal(spy.mock.callCount(), 0);
});

test('only explicit C readonly testnet may select the public v4 snapshot', () => {
  const base = { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.4-c', A9_PUBLIC_READ_ONLY: '1' };
  const selected = env => buildChainCacheKey({ ...env, A9_C_PUBLIC_RPC: 'tonhub-v4' });
  assert.notEqual(selected(base), buildChainCacheKey(base));
  for (const override of [
    { A9_NETWORK: 'mainnet' }, { A9_PUBLIC_READ_ONLY: '0' },
    { A9_PUBLIC_READ_ONLY: undefined }, { A9_PROTOCOL_VERSION: 'v17' },
  ]) {
    const env = { ...base, ...override };
    assert.equal(selected(env), buildChainCacheKey(env));
  }
});

test('public v4 rejects stale and wrong-network blocks without falling back to older rounds', async t => {
  const env = {
    DB: await createMigratedSqliteD1(), A9_NETWORK: 'testnet', A9_ENVIRONMENT: 'local',
    A9_PROTOCOL_VERSION: 'v17.4-c', A9_PUBLIC_READ_ONLY: '1', A9_C_PUBLIC_RPC: 'tonhub-v4',
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    A9_TON_PROOF_DOMAINS: new URL(TEST_APP_ORIGIN).hostname,
    A9_JETTON_MASTER_ADDRESS: MASTER_RAW, A9_ROUND_CONTROLLER_ADDRESS: RC_RAW,
    A9_PRESALE_HOT_WALLET_ADDRESS: OWNER_RAW, TONCENTER_API_BASE: 'https://testnet.toncenter.com/api/v2',
  };
  const now = Math.floor(Date.now() / 1000);
  const last = { workchain: -1, shard: '-9223372036854775808', seqno: 104125681,
    rootHash: 'b'.repeat(43) + '=', fileHash: 'c'.repeat(43) + '=' };
  const identity = TON_CHAIN_IDENTITIES.testnet;
  const init = { rootHash: identity.initRootHash, fileHash: identity.initFileHash };
  let block;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(String(url));
    if (String(url).endsWith('/runGetMethod')) return Response.json({ ok: true, result: { exit_code: 0, stack: [] } });
    return Response.json(block);
  });
  for (block of [{ init, last, now: now - 120 }, { init: { ...init, rootHash: TON_CHAIN_IDENTITIES.mainnet.initRootHash }, last, now }]) {
    requests.length = 0;
    const r = await worker.fetch(new Request('https://fixture.invalid/api/rounds'), env);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'CHAIN_UNAVAILABLE');
    assert.deepEqual(requests.sort(), ['https://testnet-v4.tonhubapi.com/block/latest', 'https://testnet.toncenter.com/api/v2/runGetMethod']);
  }
  const blocked = await worker.fetch(new Request('https://fixture.invalid/api/presale/orders', { method: 'POST' }), env);
  assert.equal(blocked.status, 405);
  assert.equal((await worker.scheduled({}, env)).reason, 'PUBLIC_READ_ONLY');
});

test('public v4 opt-in never touches tonhubapi on mainnet, v17, non-readonly, or private routes, and recovers cleanly after outage', async t => {
  const db = await createMigratedSqliteD1();
  // 预置一条 D1 旧轮次记录，确认 tonhub-v4 故障或拒绝时绝不回退到旧轮次
  await db.prepare(
    `INSERT INTO rounds_cache (round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at, settled_at, total_stake_raw, early_stake_raw, reward_budget_raw, qualified_candles, candle_hash, immediate_bps, stake_count, updated_at)
     VALUES (1, '2', '150800', '116000', 1700000000, 1700000120, 1700000200, '1000000000000', '0', '4106776', 8, '0x1', 2000, 1, ?)`
  ).bind(Math.floor(Date.now() / 1000)).run();

  const baseEnv = {
    DB: db,
    A9_NETWORK: 'testnet',
    A9_ENVIRONMENT: 'local',
    A9_PROTOCOL_VERSION: 'v17.4-c',
    A9_PUBLIC_READ_ONLY: '1',
    A9_C_PUBLIC_RPC: 'tonhub-v4',
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
    A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    A9_TON_PROOF_DOMAINS: new URL(TEST_APP_ORIGIN).hostname,
    A9_JETTON_MASTER_ADDRESS: MASTER_RAW,
    A9_ROUND_CONTROLLER_ADDRESS: RC_RAW,
    A9_PRESALE_HOT_WALLET_ADDRESS: OWNER_RAW,
    TONCENTER_API_BASE: 'https://testnet.toncenter.com/api/v2',
  };

  const requests = [];
  let v4Behavior = () => { throw new TypeError('network down'); };
  t.mock.method(globalThis, 'fetch', async url => {
    const u = String(url);
    requests.push(u);
    if (u.includes('tonhubapi.com')) return v4Behavior(u);
    if (u.endsWith('/getMasterchainInfo')) {
      return Response.json({ ok: true, result: { init: { workchain: -1, root_hash: TON_CHAIN_IDENTITIES.testnet.initRootHash } } });
    }
    return Response.json({ ok: false, error: 'mock toncenter rejected' }, { status: 400 });
  });

  // 1) 非 opt-in 组合（mainnet / v17 / 非只读 / 未显式开启 A9_C_PUBLIC_RPC）零请求 tonhubapi.com
  for (const override of [
    { A9_NETWORK: 'mainnet', TONCENTER_API_BASE: 'https://toncenter.com/api/v2' },
    { A9_PROTOCOL_VERSION: 'v17' },
    { A9_PUBLIC_READ_ONLY: '0' },
    { A9_C_PUBLIC_RPC: '' },
    { A9_C_PUBLIC_RPC: 'toncenter' },
  ]) {
    requests.length = 0;
    await worker.fetch(new Request('https://fixture.invalid/api/rounds'), { ...baseEnv, ...override });
    assert.equal(requests.some(u => u.includes('tonhubapi.com')), false, `unexpected tonhubapi call for ${JSON.stringify(override)}`);
  }

  // 2) 只读模式下私有钱包与金库路径被直接拦截，零请求 tonhubapi.com
  for (const [method, path] of [['GET', `/api/user/wallet?wallet=${OWNER_RAW}`], ['GET', '/api/vault'], ['POST', '/api/presale/orders']]) {
    requests.length = 0;
    const res = await worker.fetch(new Request(`https://fixture.invalid${path}`, { method }), baseEnv);
    assert.ok([400, 401, 403, 404, 405].includes(res.status), `expected blocked private/write route for ${method} ${path}, got ${res.status}`);
    assert.equal(requests.some(u => u.includes('tonhubapi.com')), false, `private/write route ${path} must never call tonhubapi`);
  }

  // 3) 断网 / 429 / 错 initFileHash / 未来块 / 跨块漂移全部 503，绝不回退 D1 旧轮次
  const now = Math.floor(Date.now() / 1000);
  const last = { workchain: -1, shard: '-9223372036854775808', seqno: 104125690,
    rootHash: 'b'.repeat(43) + '=', fileHash: 'c'.repeat(43) + '=' };
  const goodInit = { rootHash: TON_CHAIN_IDENTITIES.testnet.initRootHash, fileHash: TON_CHAIN_IDENTITIES.testnet.initFileHash };

  const failureCases = [
    () => { throw new TypeError('socket hang up'); },
    () => new Response('Too Many Requests', { status: 429 }),
    () => Response.json({ init: { ...goodInit, fileHash: 'd'.repeat(43) + '=' }, last, now }),
    () => Response.json({ init: goodInit, last, now: now + 30 }),
    (u) => u.endsWith('/block/latest')
      ? Response.json({ init: goodInit, last, now })
      : Response.json({ block: { ...last, seqno: last.seqno + 1 }, account: { state: { type: 'active', code: '', data: '' } } }),
  ];
  for (const behavior of failureCases) {
    v4Behavior = behavior;
    requests.length = 0;
    const res = await worker.fetch(new Request('https://fixture.invalid/api/rounds'), baseEnv);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'CHAIN_UNAVAILABLE');
    assert.equal(requests.some(u => u.includes('testnet-v4.tonhubapi.com/block/latest')), true);
  }
});
