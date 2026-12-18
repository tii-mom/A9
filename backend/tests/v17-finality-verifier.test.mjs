// A9 v17 任务 B 专项测试：返佣与空投链上终局核验、防篡改、原子批次预算一致性与主网 503 门禁保留。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { D1PromoBudgetLedger } from '../src/promo-budget.mjs';
import { D1PromoStore } from '../src/d1-promo-store.mjs';
import { D1V17RewardEngine } from '../src/v17-rewards.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import {
  buildVerifiedRoundFinalitySnapshot,
  mainnetReceipts,
  settleVerifiedStakeReferralsBatch,
  drawVerifiedRoundAirdrop,
  persistOrVerifyFinalitySnapshot,
  RC_STATUS_ACTIVE,
  RC_STATUS_ABORTED,
  RC_STATUS_FAILED,
  RC_STATUS_SUCCEEDED,
} from '../src/v17-finality-verifier.mjs';
import { mainnetFixture, controller } from './helpers/mainnet-settlement.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

const MIGRATIONS_WITH_0016 = [
  ...MIGRATIONS,
  '../../migrations/0016_v17_finality_snapshots.sql',
];

const RC_ADDR = '0:' + 'aa'.repeat(32);
const HOT_WALLET = '0:' + 'bb'.repeat(32);
const REFERRER_1 = '0:' + '11'.repeat(32);
const REFERRER_2 = '0:' + '22'.repeat(32);
const USER_A = '0:' + '33'.repeat(32);
const USER_B = '0:' + '44'.repeat(32);
const USER_EXITED = '0:' + '55'.repeat(32);

const CANDLE_HASH = '0x' + 'ab'.repeat(32);
const SETTLE_TX_HASH = '0x' + 'cd'.repeat(32);

function makeValidChainReader(overrides = {}) {
  const round = {
    status: RC_STATUS_SUCCEEDED,
    stakeOpenAt: 1700000000,
    stakeCloseAt: 1700086400,
    settledAt: 1700130000,
    totalStakeRaw: '300000000000000', // 300,000 A9
    rewardBudgetRaw: '600000000000000', // 600,000 A9（每人 2x）
    qualifiedCandles: 9,
    candleHash: CANDLE_HASH,
    ...(overrides.round || {}),
  };
  const events = {
    complete: true,
    settlementEvent: {
      txHash: SETTLE_TX_HASH,
      roundId: 1,
      status: round.status,
      qualifiedCandles: round.qualifiedCandles,
      candleHash: round.candleHash,
      totalStakeRaw: round.totalStakeRaw,
      rewardBudgetRaw: round.rewardBudgetRaw,
    },
    depositEvents: [
      { roundId: 1, owner: USER_A, initiator: USER_A, queryKey: '000000000123', amountRaw: '100000000000000', timestamp: 1700000100, lt: '1500' },
      { roundId: 1, owner: USER_B, initiator: USER_B, queryKey: '000000000125', amountRaw: '200000000000000', timestamp: 1700000200, lt: '1600' },
      { roundId: 1, owner: USER_EXITED, amountRaw: '50000000000000' },
      // 重复入金事件应被自动去重并以 StakeTicket 最终状态为准
      { roundId: 1, owner: USER_A, amountRaw: '100000000000000' },
    ],
    earlyExitEvents: [
      { roundId: 1, owner: USER_EXITED, refundRaw: '42500000000000', burnedRaw: '7500000000000' },
    ],
    ...(overrides.events || {}),
  };
  const tickets = {
    [USER_A]: { roundId: 1, owner: USER_A, amountRaw: '100000000000000', exited: false },
    [USER_B]: { roundId: 1, owner: USER_B, amountRaw: '200000000000000', exited: false },
    [USER_EXITED]: { roundId: 1, owner: USER_EXITED, amountRaw: '0', exited: true },
    ...(overrides.tickets || {}),
  };
  return {
    getRound: async () => round,
    getRoundEvents: async () => events,
    getTicketState: async (_rc, owner) => tickets[owner] || null,
  };
}

test('B-01 链上终局快照严格重建参与者、排除提前解押、校验守恒并派生可复算空投种子', async () => {
  const snap = await buildVerifiedRoundFinalitySnapshot({
    network: 'testnet',
    roundController: RC_ADDR,
    roundId: 1,
    chainReader: makeValidChainReader(),
  });

  assert.equal(snap.roundId, 1);
  assert.equal(snap.statusCode, RC_STATUS_SUCCEEDED);
  assert.equal(snap.participantCount, 2); // USER_EXITED 已排除
  assert.deepEqual(snap.participants.map((p) => p.walletKey), [USER_A, USER_B]);
  // USER_A: 100k/300k * 600k = 200k A9；USER_B: 200k/300k * 600k = 400k A9
  assert.equal(snap.participants[0].computedRewardRaw, '200000000000000');
  assert.equal(snap.participants[1].computedRewardRaw, '400000000000000');
  assert.match(snap.airdropSeedHash, /^0x[0-9a-f]{64}$/);
  assert.match(snap.evidenceHash, /^0x[0-9a-f]{64}$/);
});

test('B-02 缺少终局、事件分页不完整、守恒不符、事件与getter冲突一律 fail-closed', async () => {
  // 未终局（ACTIVE）
  await assert.rejects(
    () => buildVerifiedRoundFinalitySnapshot({
      network: 'testnet',
      roundController: RC_ADDR,
      roundId: 1,
      chainReader: makeValidChainReader({ round: { status: RC_STATUS_ACTIVE } }),
    }),
    /ROUND_NOT_FINAL|not in final status/,
  );

  // 历史分页不完整（complete=false）
  await assert.rejects(
    () => buildVerifiedRoundFinalitySnapshot({
      network: 'testnet',
      roundController: RC_ADDR,
      roundId: 1,
      chainReader: makeValidChainReader({ events: { complete: false } }),
    }),
    /incomplete/,
  );

  // 参与者锁仓总和与链上 totalStakeRaw 不符（缺漏某参与者）
  await assert.rejects(
    () => buildVerifiedRoundFinalitySnapshot({
      network: 'testnet',
      roundController: RC_ADDR,
      roundId: 1,
      chainReader: makeValidChainReader({
        tickets: { [USER_B]: { roundId: 1, owner: USER_B, amountRaw: '199999999999999', exited: false } },
      }),
    }),
    /stake sum.*!= on-chain/,
  );

  // EvRoundSettled 缺少或篡改
  await assert.rejects(
    () => buildVerifiedRoundFinalitySnapshot({
      network: 'testnet',
      roundController: RC_ADDR,
      roundId: 1,
      chainReader: makeValidChainReader({ events: { settlementEvent: null } }),
    }),
    /EvRoundSettled missing/,
  );
});

test('B-03 返佣与空投：同轮重放零增量、冲突证据拒绝、并发不双发、超预算整批原子失败', async () => {
  const db = createSqliteD1(MIGRATIONS_WITH_0016);
  await db.batch([USER_A, USER_B].map((wallet, index) => db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,free_card_count,highest_tier,total_face_raw,
     stake_tx_hash,card_verified,status,created_at,updated_at,expires_at,baseline_stake_raw,signing_prepared_at)
     VALUES (?,?,?,?,?,'["card"]',1,0,'T2',?,?,1,'VERIFIED',?,?,?,?,?)`)
    .bind(`qsi_reward_${index}`, 1, wallet, wallet, wallet, index === 1 ? '200000000000000' : '100000000000000', 'a'.repeat(64), 1700000000, 1700000000, 1700200000, index === 1 ? '200000000000000' : '100000000000000', 1700000000)));
  const budgetLedger = new D1PromoBudgetLedger({ db });
  const promoStore = new D1PromoStore({ db, hotWalletAddress: HOT_WALLET });
  const snap = await buildVerifiedRoundFinalitySnapshot({
    network: 'testnet',
    roundController: RC_ADDR,
    roundId: 1,
    chainReader: makeValidChainReader(),
  });

  const referrerMap = new Map([
    [USER_A, REFERRER_1],
    [USER_B, REFERRER_2],
  ]);

  // 1) 首次整批原子结算返佣：USER_A 200k*8%=16k A9, USER_B 400k*8%=32k A9, 合计 48k A9
  const first = await settleVerifiedStakeReferralsBatch({
    db,
    budgetLedger,
    expectedNetwork: 'testnet',
    expectedRoundController: RC_ADDR,
    snapshot: snap,
    resolveReferrerWallet: (w) => referrerMap.get(w) || null,
    nowSec: 1700130100,
  });
  assert.equal(first.creditedCount, 2);
  assert.equal(first.totalCommissionRaw, '48000000000000');

  const bal1 = await promoStore.getBalance(REFERRER_1);
  const bal2 = await promoStore.getBalance(REFERRER_2);
  assert.equal(bal1.claimableRaw, '16000000000000');
  assert.equal(bal2.claimableRaw, '32000000000000');

  // 2) 同一轮相同证据重启/重复执行：零增量
  const replay = await settleVerifiedStakeReferralsBatch({
    db,
    budgetLedger,
    expectedNetwork: 'testnet',
    expectedRoundController: RC_ADDR,
    snapshot: snap,
    resolveReferrerWallet: (w) => referrerMap.get(w) || null,
    nowSec: 1700130200,
  });
  assert.equal(replay.creditedCount, 0);
  assert.equal(replay.duplicate, true);
  assert.equal((await promoStore.getBalance(REFERRER_1)).claimableRaw, '16000000000000');

  // 3) 冲突证据（篡改结算哈希生成不同 evidenceHash）必须拒绝
  const conflictingSnap = await buildVerifiedRoundFinalitySnapshot({
    network: 'testnet',
    roundController: RC_ADDR,
    roundId: 1,
    chainReader: makeValidChainReader({
      events: {
        settlementEvent: {
          txHash: '0x' + 'ee'.repeat(32),
          roundId: 1,
          status: RC_STATUS_SUCCEEDED,
          qualifiedCandles: 9,
          candleHash: CANDLE_HASH,
          totalStakeRaw: '300000000000000',
          rewardBudgetRaw: '600000000000000',
        },
      },
    }),
  });
  await assert.rejects(
    () => settleVerifiedStakeReferralsBatch({
      db,
      budgetLedger,
      expectedNetwork: 'testnet',
      expectedRoundController: RC_ADDR,
      snapshot: conflictingSnap,
      resolveReferrerWallet: (w) => referrerMap.get(w) || null,
    }),
    /already locked with evidence/,
  );

  // 4) 并发执行空投抽奖：同一轮仅发放一次、零双发
  const [draw1, draw2] = await Promise.all([
    drawVerifiedRoundAirdrop({ db, budgetLedger, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR, snapshot: snap, nowSec: 1700130300 }),
    drawVerifiedRoundAirdrop({ db, budgetLedger, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR, snapshot: snap, nowSec: 1700130300 }),
  ]);
  assert.equal(draw1.winnerWallet, draw2.winnerWallet);
  assert.equal(draw1.seedHash, snap.airdropSeedHash);
  assert.equal(Number(draw1.duplicate) + Number(draw2.duplicate), 1);
  const bucketAfterDraw = await budgetLedger.getBucket('round_airdrop');
  assert.equal(bucketAfterDraw.spentRaw, '100000000000000'); // 严格只扣一次 100,000 A9

  // 5) 超预算整批原子失败测试（新开干净库，把 stake_referral 预算调低至只够第 1 笔但不够整批 2 笔）
  const dbLow = createSqliteD1(MIGRATIONS_WITH_0016);
  const lowLedger = new D1PromoBudgetLedger({ db: dbLow });
  const lowPromo = new D1PromoStore({ db: dbLow, hotWalletAddress: HOT_WALLET });
  await dbLow.batch([USER_A, USER_B].map((wallet, index) => dbLow.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,free_card_count,highest_tier,total_face_raw,
     stake_tx_hash,card_verified,status,created_at,updated_at,expires_at,baseline_stake_raw,signing_prepared_at)
    VALUES (?,?,?,?,?,'["card"]',1,0,'T2',?,?,1,'VERIFIED',?,?,?,?,?)`)
    .bind(`qsi_reward_low_${index}`, 1, wallet, wallet, wallet, index === 1 ? '200000000000000' : '100000000000000', 'c'.repeat(64), 1700000000, 1700000000, 1700200000, index === 1 ? '200000000000000' : '100000000000000', 1700000000)));
  // 整批需要 48,000 A9，故意设为仅剩 20,000 A9（足够第 1 笔 16,000 A9，但不够整批）
  await dbLow
    .prepare("UPDATE promo_budget_ledger SET cap_raw = '20000000000000', spent_raw = '0' WHERE bucket_key = 'stake_referral'")
    .run();

  await assert.rejects(
    () => settleVerifiedStakeReferralsBatch({
      db: dbLow,
      budgetLedger: lowLedger,
      expectedNetwork: 'testnet',
      expectedRoundController: RC_ADDR,
      snapshot: snap,
      resolveReferrerWallet: (w) => referrerMap.get(w) || null,
      nowSec: 1700130400,
    }),
    (err) => err?.code === 'PROMO_BUDGET_EXHAUSTED',
  );
  // 断言零部分记账：stake_referral_credits 0 行、预算 spent_raw 仍为 0、两位推荐人余额仍为 0
  const creditRows = await dbLow.prepare('SELECT COUNT(*) AS c FROM stake_referral_credits').first();
  assert.equal(Number(creditRows.c), 0);
  assert.equal((await lowLedger.getBucket('stake_referral')).spentRaw, '0');
  assert.equal((await lowPromo.getBalance(REFERRER_1)).claimableRaw, '0');
  assert.equal((await lowPromo.getBalance(REFERRER_2)).claimableRaw, '0');
});

test('B-04 主网 V17_CHAIN_SETTLEMENT_UNAVAILABLE 503 保护门禁保持有效（未删除或绕过）', async () => {
  const db = createSqliteD1(MIGRATIONS_WITH_0016);
  const router = createApiRouter({
    env: { A9_NETWORK: 'mainnet', A9_ADMIN_TOKEN: 'secret-token' },
    stateStore: { getTiming: () => ({}), getProtocolState: () => ({}), listRounds: () => [], getRound: () => null },
    promoEngine: new D1PromoStore({ db, hotWalletAddress: HOT_WALLET }),
    budgetLedger: new D1PromoBudgetLedger({ db }),
    v17RewardEngine: new D1V17RewardEngine({ db }),
  });

  const r1 = await router({
    method: 'POST',
    pathname: '/api/admin/v17/stake-referral/settle',
    headers: { 'x-a9-admin-token': 'secret-token' },
    body: { roundId: 1, referrerWallet: REFERRER_1, refereeWallet: USER_A, refereeRewardRaw: '100000000000000' },
  });
  assert.equal(r1.status, 503);
  assert.equal(r1.body.error.code, 'V17_CHAIN_SETTLEMENT_UNAVAILABLE');

  const r2 = await router({
    method: 'POST',
    pathname: '/api/admin/v17/airdrop/draw',
    headers: { 'x-a9-admin-token': 'secret-token' },
    body: { roundId: 1, participants: [USER_A], seedHash: 'fake' },
  });
  assert.equal(r2.status, 503);
  assert.equal(r2.body.error.code, 'V17_CHAIN_SETTLEMENT_UNAVAILABLE');
});

test('B-05 复现修复：终局奖励入口必须拒绝伪造/篡改快照、缺失预算与跨库预算', async () => {
  const db = createSqliteD1(MIGRATIONS_WITH_0016);
  const otherDb = createSqliteD1(MIGRATIONS_WITH_0016);
  const budgetLedger = new D1PromoBudgetLedger({ db });
  const crossDbLedger = new D1PromoBudgetLedger({ db: otherDb });
  const snap = await buildVerifiedRoundFinalitySnapshot({
    network: 'testnet',
    roundController: RC_ADDR,
    roundId: 1,
    chainReader: makeValidChainReader(),
  });
  const referrerMap = new Map([[USER_A, REFERRER_1], [USER_B, REFERRER_2]]);

  // 1) 篡改参与者奖金或伪造 evidenceHash 必须被入口直接拒绝
  const tamperedSnap = structuredClone(snap);
  tamperedSnap.participants[0].computedRewardRaw = '999999999999999999';
  await assert.rejects(
    () => settleVerifiedStakeReferralsBatch({
      db,
      budgetLedger,
      expectedNetwork: 'testnet',
      expectedRoundController: RC_ADDR,
      snapshot: tamperedSnap,
      resolveReferrerWallet: (w) => referrerMap.get(w) || null,
    }),
    (err) => err?.code === 'UNTRUSTED_SNAPSHOT_ORIGIN' || err?.code === 'SNAPSHOT_TAMPERED',
  );
  await assert.rejects(
    () => drawVerifiedRoundAirdrop({ db, budgetLedger, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR, snapshot: tamperedSnap }),
    (err) => err?.code === 'UNTRUSTED_SNAPSHOT_ORIGIN' || err?.code === 'SNAPSHOT_TAMPERED',
  );

  // 2) 缺失 budgetLedger 必须拒绝（禁止静默跳过预算扣减）
  await assert.rejects(
    () => settleVerifiedStakeReferralsBatch({
      db,
      budgetLedger: null,
      expectedNetwork: 'testnet',
      expectedRoundController: RC_ADDR,
      snapshot: snap,
      resolveReferrerWallet: (w) => referrerMap.get(w) || null,
    }),
    (err) => err?.code === 'BUDGET_LEDGER_REQUIRED',
  );
  await assert.rejects(
    () => drawVerifiedRoundAirdrop({ db, budgetLedger: null, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR, snapshot: snap }),
    (err) => err?.code === 'BUDGET_LEDGER_REQUIRED',
  );

  // 3) 跨库 budgetLedger（budgetLedger.db !== db）必须拒绝
  await assert.rejects(
    () => settleVerifiedStakeReferralsBatch({
      db,
      budgetLedger: crossDbLedger,
      expectedNetwork: 'testnet',
      expectedRoundController: RC_ADDR,
      snapshot: snap,
      resolveReferrerWallet: (w) => referrerMap.get(w) || null,
    }),
    (err) => err?.code === 'CROSS_DB_BUDGET_FORBIDDEN',
  );
  await assert.rejects(
    () => drawVerifiedRoundAirdrop({ db, budgetLedger: crossDbLedger, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR, snapshot: snap }),
    (err) => err?.code === 'CROSS_DB_BUDGET_FORBIDDEN',
  );

  // 4) 预期网络/主控不匹配必须拒绝（防跨网/跨合约快照注入）
  await assert.rejects(
    () => settleVerifiedStakeReferralsBatch({
      db,
      budgetLedger,
      expectedNetwork: 'mainnet',
      expectedRoundController: RC_ADDR,
      snapshot: snap,
      resolveReferrerWallet: (w) => referrerMap.get(w) || null,
    }),
    (err) => err?.code === 'CHAIN_ORIGIN_MISMATCH',
  );
});

test('B-06 复现修复：正确支持提前解押后重新锁仓、对齐真实 get_ticket_data() 与真链事件分页适配器', async () => {
  // USER_EXITED 先提前解押，但在锁仓期内重新锁仓 50,000 A9（StakeTicket.tolk 合法复位 exited=false）
  const reStakeReader = makeValidChainReader({
    round: {
      totalStakeRaw: '350000000000000',
      rewardBudgetRaw: '700000000000000',
    },
    events: {
      complete: true,
      settlementEvent: {
        txHash: SETTLE_TX_HASH,
        roundId: 1,
        status: RC_STATUS_SUCCEEDED,
        qualifiedCandles: 9,
        candleHash: CANDLE_HASH,
        totalStakeRaw: '350000000000000',
        rewardBudgetRaw: '700000000000000',
      },
      depositEvents: [
        { roundId: 1, owner: USER_A, amountRaw: '100000000000000' },
        { roundId: 1, owner: USER_B, amountRaw: '200000000000000' },
        { roundId: 1, owner: USER_EXITED, amountRaw: '50000000000000' },
      ],
      earlyExitEvents: [
        { roundId: 1, owner: USER_EXITED, refundRaw: '42500000000000', burnedRaw: '7500000000000' },
      ],
    },
    tickets: {
      [USER_A]: { roundId: 1, owner: USER_A, amountRaw: '100000000000000', exited: false },
      [USER_B]: { roundId: 1, owner: USER_B, amountRaw: '200000000000000', exited: false },
      [USER_EXITED]: { roundId: 1, owner: USER_EXITED, amountRaw: '50000000000000', exited: false },
    },
  });

  const snap = await buildVerifiedRoundFinalitySnapshot({
    network: 'testnet',
    roundController: RC_ADDR,
    roundId: 1,
    chainReader: reStakeReader,
  });
  assert.equal(snap.participantCount, 3);
  assert.equal(snap.participants.find((p) => p.walletKey === USER_EXITED)?.stakeRaw, '50000000000000');

  // 断言真实链读取与事件分页适配器已导出并可解码真实 BoC 外部日志
  const mod = await import('../src/v17-finality-verifier.mjs');
  assert.equal(typeof mod.createTonCenterV17ChainReader, 'function');
  assert.equal(typeof mod.decodeRoundControllerEventBoc, 'function');
});

test('B-07 真实链适配器契约：BoC 事件逐 bit 解码、多页分页扫描与分页截断 fail-closed', async () => {
  const { cellFromBits, serializeBoc } = await import('../src/ton-cell.mjs');
  const {
    createTonCenterV17ChainReader,
    decodeRoundControllerEventBoc,
    EV_DEPOSIT_ACCEPTED_OP,
    EV_ROUND_SETTLED_OP,
  } = await import('../src/v17-finality-verifier.mjs');

  // 辅助：按 types.tolk 位布局构造真实外部日志 BoC
  function addrBits(rawAddr) {
    const [wcStr, hex] = rawAddr.split(':');
    const wc = Number(wcStr) & 0xff;
    return [
      [2n, 2],
      [0n, 1],
      [BigInt(wc), 8],
      [BigInt(`0x${hex}`), 256],
    ];
  }
  async function packBits(fields) {
    let bits = '';
    for (const [val, len] of fields) {
      bits += BigInt(val).toString(2).padStart(len, '0');
    }
    const boc = await serializeBoc(cellFromBits(bits));
    return typeof boc === 'string' ? boc : Buffer.from(boc).toString('base64');
  }

  const depositBocA = await packBits([
    [EV_DEPOSIT_ACCEPTED_OP, 32],
    [1, 32],
    ...addrBits(USER_A),
    [100000000000000n, 128],
    [1, 1],
  ]);
  const transferNotification = await packBits([
    [0x7362d09c, 32], [0x123, 64], [6, 4], [100000000000000n, 48], ...addrBits(USER_A),
  ]);
  const settledBoc = await packBits([
    [EV_ROUND_SETTLED_OP, 32],
    [1, 32],
    [RC_STATUS_SUCCEEDED, 8],
    [9, 8],
    [BigInt(CANDLE_HASH), 256],
    [100000000000000n, 128],
    [200000000000000n, 128],
    [0n, 128],
    [0n, 128],
    [0n, 128],
  ]);

  const decDep = decodeRoundControllerEventBoc(depositBocA);
  assert.equal(decDep.type, 'EvDepositAccepted');
  assert.equal(decDep.owner, USER_A);
  assert.equal(decDep.amountRaw, '100000000000000');

  const decSettle = decodeRoundControllerEventBoc(settledBoc);
  assert.equal(decSettle.type, 'EvRoundSettled');
  assert.equal(decSettle.candleHash, CANDLE_HASH);

  // 多页分页模拟：第 1 页返回结算交易，第 2 页返回入金交易且数量 < pageLimit（到达历史起点）
  let v3Calls = 0;
  const mockTonCenter = {
    fetchRound: async (_rc, _round, options) => {
      assert.deepEqual(options, { strictV17: true });
      return {
        status: RC_STATUS_SUCCEEDED,
        stakeOpenAt: 1700000000,
        stakeCloseAt: 1700086400,
        settledAt: 1700130000,
        totalStakeRaw: '100000000000000',
        rewardBudgetRaw: '200000000000000',
        qualifiedCandles: 9,
        candleHash: CANDLE_HASH,
      };
    },
    fetchUserTicket: async (_rc, owner, _round, options) => {
      assert.deepEqual(options, { strictV17: true });
      return {
        rc: RC_ADDR,
        ticketAddress: '0:' + '99'.repeat(32),
        owner,
        roundId: 1,
        amountRaw: '100000000000000',
        exited: false,
      };
    },
    _requestV3: async (path) => {
      v3Calls += 1;
      if (!path.includes('end_lt=')) {
        return {
          transactions: [
            {
              hash: SETTLE_TX_HASH,
              lt: '2000',
              now: 1700130000,
              account: RC_ADDR, mc_block_seqno: 100, description: { aborted: false, action: { success: true } },
              out_msgs: [{ destination: null, message_content: { body: settledBoc } }],
            },
          ],
        };
      }
      return {
        transactions: [
          {
            hash: '0x' + '11'.repeat(32),
            lt: '1500',
            now: 1700000100,
            account: RC_ADDR, mc_block_seqno: 100, description: { aborted: false, action: { success: true } },
            in_msg: { message_content: { body: transferNotification } },
            out_msgs: [{ destination: null, message_content: { body: depositBocA } }],
          },
          {
            hash: '0x' + '00'.repeat(32),
            lt: '1000',
            now: 1699999000, // < stakeOpenAt，证明已完整扫描覆盖
            account: RC_ADDR, mc_block_seqno: 100, description: { aborted: false, action: { success: true } },
            out_msgs: [],
          },
        ],
      };
    },
  };

  const reader = createTonCenterV17ChainReader({ tonCenter: mockTonCenter, pageLimit: 1, maxPages: 5 });
  const snap = await buildVerifiedRoundFinalitySnapshot({
    network: 'testnet',
    roundController: RC_ADDR,
    roundId: 1,
    chainReader: reader,
  });
  assert.equal(v3Calls, 2);
  assert.equal(snap.participantCount, 1);
  assert.equal(snap.participants[0].walletKey, USER_A);
  for (const mismatch of [{ rc: REFERRER_1 }, { owner: REFERRER_2 }, { owner: undefined }]) {
    const invalid = createTonCenterV17ChainReader({ tonCenter: { ...mockTonCenter,
      fetchUserTicket: async (...args) => ({ ...await mockTonCenter.fetchUserTicket(...args), ...mismatch }),
    } });
    await assert.rejects(invalid.getTicketData(RC_ADDR, USER_A, 1), { code: 'CHAIN_EVIDENCE_MISMATCH' });
  }

  // Drive the real paginated reader through both candidate HTTP paths and
  // the local D1 card ledger with synthetic RPC, identity and verified stake data.
  const db = createSqliteD1(MIGRATIONS);
  const cards = new D1QuestCardEngine({ db });
  await db.prepare(`INSERT INTO referral_short_codes(code, wallet_key, network, wallet_address, created_at)
    VALUES ('ABC123', ?, '-3', ?, 1)`).bind(REFERRER_1, REFERRER_1).run();
  await db.prepare('INSERT INTO referrals(subject_key,referrer_id,bound_at) VALUES (?,?,?)').bind(USER_A, 'ABC123', 1700000100).run();
  await db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id, round_id, user_id, wallet_key, wallet_address, card_ids_json, card_count, highest_tier,
     total_face_raw, stake_tx_hash, card_verified, status, signing_prepared_at, created_at, updated_at)
    VALUES ('qsi_000000000123',1,?,?,?,'["card"]',1,'T2','100000000000000',?,1,'VERIFIED',1,1,1)`)
    .bind(USER_A, USER_A, USER_A, '11'.repeat(32)).run();
  const route = createApiRouter({
    env: { A9_ENVIRONMENT: 'candidate', A9_NETWORK: 'testnet', A9_ADMIN_TOKEN: 'fixture', A9_ROUND_CONTROLLER_ADDRESS: RC_ADDR },
    questCardEngine: cards, identityStore: { db }, socialStore: { getReferrer: async () => 'ABC123' },
    rewardChainReader: reader,
  });
  const call = action => route({ method: 'POST', pathname: '/api/admin/v17/' + action,
    body: { roundId: 1 }, headers: { 'x-a9-admin-token': 'fixture' } });
  for (const duplicate of [false, true]) {
    const referral = await call('stake-referral/settle');
    const draw = await call('airdrop/draw');
    for (const result of [referral, draw]) {
      assert.equal(result.status, 200);
      assert.equal(result.body.data.evidenceHash, snap.evidenceHash);
    }
    assert.equal(referral.body.data.creditedCount, duplicate ? 0 : 1);
    assert.equal(referral.body.data.duplicateCount, duplicate ? 1 : 0);
    assert.equal(draw.body.data.winnerWallet, USER_A);
    assert.equal(draw.body.data.duplicate, duplicate);
    assert.equal((await cards.listUserCards(REFERRER_1)).cards.length, 1);
    assert.equal((await cards.listUserCards(USER_A)).cards.length, 1);
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM v17_round_finality_snapshots').first()).n, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_card_promo_jobs WHERE status = ?').bind('COMPLETED').first()).n, 2);

  const depositTx = (await mockTonCenter._requestV3('end_lt=1500')).transactions[0];
  for (const missing of ['in_msg', 'mc_block_seqno', 'out_msgs', 'description']) {
    const incomplete = { ...depositTx };
    delete incomplete[missing];
    const reader = createTonCenterV17ChainReader({ tonCenter: { ...mockTonCenter,
      _requestV3: async () => ({ transactions: [incomplete] }),
    } });
    assert.equal((await reader.getRoundEvents(RC_ADDR, 1, { stakeOpenAt: 1700000000 })).complete, false, missing);
  }

  // 分页截断（maxPages=1 无法扫到 stakeOpenAt 之前）必须返回 complete=false 并 fail-closed
  const truncatedReader = createTonCenterV17ChainReader({ tonCenter: mockTonCenter, pageLimit: 1, maxPages: 1 });
  await assert.rejects(
    () => buildVerifiedRoundFinalitySnapshot({
      network: 'testnet',
      roundController: RC_ADDR,
      roundId: 1,
      chainReader: truncatedReader,
    }),
    (err) => err?.code === 'INCOMPLETE_CHAIN_HISTORY',
  );
});

test('B-08 反例复现：外部伪造数据并重算全部哈希的自洽快照必须被拒绝（区分哈希完整性与可信链来源）', async () => {
  const db = createSqliteD1(MIGRATIONS_WITH_0016);
  const budgetLedger = new D1PromoBudgetLedger({ db });
  const referrerMap = new Map([[USER_A, REFERRER_1]]);

  // 外部攻击者完全伪造一套数据，并按照公开算法重新计算 airdropSeedHash 和 evidenceHash，做到 100% 哈希自洽
  async function sha256HexLocal(str) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return `0x${Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  function canon(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  }

  const fakeSeed = await sha256HexLocal(`a9-v17-airdrop-seed:testnet:${RC_ADDR}:99:${SETTLE_TX_HASH}:${CANDLE_HASH}`);
  const fakeCore = {
    version: 'a9-v17-chain-finality-v1',
    network: 'testnet',
    roundController: RC_ADDR,
    roundId: 99,
    statusCode: RC_STATUS_SUCCEEDED,
    settledAt: 1700130000,
    settlementTxHash: SETTLE_TX_HASH,
    candleHash: CANDLE_HASH,
    totalStakeRaw: '100000000000000',
    rewardBudgetRaw: '500000000000000',
    participantCount: 1,
    participants: [
      { walletKey: USER_A, walletAddress: USER_A, stakeRaw: '100000000000000', computedRewardRaw: '500000000000000' },
    ],
    airdropSeedHash: fakeSeed,
  };
  const selfConsistentForgedSnapshot = {
    ...fakeCore,
    evidenceHash: await sha256HexLocal(canon(fakeCore)),
  };

  // 即使哈希全部自洽，非服务端可信链读取生成的外部快照必须被拒绝
  await assert.rejects(
    () => settleVerifiedStakeReferralsBatch({
      db,
      budgetLedger,
      expectedNetwork: 'testnet',
      expectedRoundController: RC_ADDR,
      snapshot: selfConsistentForgedSnapshot,
      resolveReferrerWallet: (w) => referrerMap.get(w) || null,
    }),
    (err) => err?.code === 'UNTRUSTED_SNAPSHOT_ORIGIN',
  );
  await assert.rejects(
    () => drawVerifiedRoundAirdrop({
      db,
      budgetLedger,
      expectedNetwork: 'testnet',
      expectedRoundController: RC_ADDR,
      snapshot: selfConsistentForgedSnapshot,
    }),
    (err) => err?.code === 'UNTRUSTED_SNAPSHOT_ORIGIN',
  );
});

const bindingAt = (boundAt, wallet = REFERRER_1) => (_db, participants) =>
  new Map(participants.map(p => [p.walletKey, { wallet, boundAt }]));

test('controller receipts keep only integer deposit times within the staking window', async () => {
  const { chainReader, transactions, round } = await mainnetFixture();
  let firstHash;
  for (const now of [round.stakeOpenAt, round.stakeCloseAt - 1, round.stakeOpenAt - 1, round.stakeCloseAt, round.settledAt]) {
    transactions[1].now = now;
    const snapshot = await buildVerifiedRoundFinalitySnapshot({ network: 'mainnet', roundController: controller, roundId: 1, chainReader });
    const [receipt] = mainnetReceipts(snapshot).deposits;
    assert.equal(receipt.timestamp, now >= round.stakeOpenAt && now < round.stakeCloseAt ? now : null);
    assert.ok(Object.isFrozen(receipt));
    firstHash ??= snapshot.evidenceHash;
    assert.equal(snapshot.evidenceHash, firstHash);
  }
  for (const now of [0, -1, undefined, round.stakeOpenAt + 0.5, String(round.stakeOpenAt)]) {
    transactions[1].now = now;
    await assert.rejects(buildVerifiedRoundFinalitySnapshot({ network: 'mainnet', roundController: controller, roundId: 1, chainReader }),
      { code: 'INCOMPLETE_CHAIN_HISTORY' });
  }
});

async function cardReferralFixture(count = 1) {
  const db = createSqliteD1(MIGRATIONS);
  const amountRaw = '100000000000000';
  const depositEvents = Array.from({ length: count }, (_, i) => ({
    roundId: 1, owner: USER_A, initiator: USER_A, amountRaw, queryKey: (0x123 + i).toString(16).padStart(12, '0'),
    timestamp: 1700000100 + i, lt: String(1500 + i),
  }));
  await db.batch(depositEvents.map(({ queryKey }, i) => db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,total_face_raw,
     stake_tx_hash,card_verified,status,created_at,updated_at,signing_prepared_at)
    VALUES (?,1,?,?,?,?,1,'T4',?,?,1,'VERIFIED',1700000000,1700090000,1700000000)`)
    .bind('qsi_' + queryKey, USER_A, USER_A, USER_A, JSON.stringify(['card' + i]), amountRaw, queryKey.padStart(64, '0'))));
  const questCardEngine = new D1QuestCardEngine({ db });
  const input = (boundAt, { earlyExitEvents = [], active = count, round = {} } = {}) => {
    const totalStakeRaw = (BigInt(amountRaw) * BigInt(active)).toString();
    return {
      db, questCardEngine, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR, roundId: 1,
      chainReader: makeValidChainReader({
        round: { totalStakeRaw, rewardBudgetRaw: totalStakeRaw, ...round }, events: { depositEvents, earlyExitEvents },
        tickets: { [USER_A]: { roundId: 1, owner: USER_A, amountRaw: totalStakeRaw, exited: false } },
      }),
      resolveReferrerBindings: bindingAt(boundAt), resolveReferrerWallet: () => REFERRER_1,
    };
  };
  return { input, db, depositEvents, questCardEngine };
}

test('card referrals count each verified deposit from the binding second onwards and preserve prior credits', async () => {
  const { input, db, questCardEngine } = await cardReferralFixture(3);
  const request = input(1700000101);
  const first = await settleVerifiedStakeReferralsBatch(request);
  assert.deepEqual(first.items.map(x => x.stakeRaw), ['200000000000000']);
  const prior = await db.prepare('SELECT * FROM stake_referral_credits').first();
  assert.equal(prior.referee_reward_raw, '200000000000000');
  const replay = await settleVerifiedStakeReferralsBatch(request);
  assert.equal(replay.duplicateCount, 1);
  const revised = await settleVerifiedStakeReferralsBatch(input(1700000102));
  assert.equal(revised.duplicateCount, 1);
  assert.equal(revised.items[0].stakeRaw, prior.referee_reward_raw);
  await settleVerifiedStakeReferralsBatch(input(1700000103));
  assert.deepEqual(await db.prepare('SELECT * FROM stake_referral_credits').first(), prior);
  assert.equal((await questCardEngine.listUserCards(REFERRER_1)).cards.length, 2);
});

test('a later binding or missing time evidence never earns cards or changes airdrop eligibility', async () => {
  const { input, db, depositEvents } = await cardReferralFixture();
  const [deposit] = depositEvents;
  assert.equal((await settleVerifiedStakeReferralsBatch(input(1700000101))).creditedCount, 0);
  assert.equal((await settleVerifiedStakeReferralsBatch({ ...input(1), resolveReferrerBindings: () => new Map() })).creditedCount, 0);
  for (const boundAt of [0, -1, null, undefined, 1700000000.5, '1700000000', true]) {
    await assert.rejects(settleVerifiedStakeReferralsBatch(input(boundAt)), { code: 'REFERRAL_CONFLICT' });
  }
  await assert.rejects(settleVerifiedStakeReferralsBatch({ ...input(1), resolveReferrerBindings: undefined }),
    { code: 'REFERRER_RESOLVER_REQUIRED' });
  for (const timestamp of [1699999999, 1700086400, 1700130000, 1700000000.5, '1700000100', 0, undefined, null]) {
    deposit.timestamp = timestamp;
    await assert.rejects(settleVerifiedStakeReferralsBatch(input(1)), { code: 'INVALID_STAKE_EVIDENCE' });
  }
  deposit.timestamp = 1700000100;
  for (const round of [{ stakeCloseAt: undefined }, { stakeOpenAt: 0 }, { stakeCloseAt: 1700130001 }]) {
    await assert.rejects(settleVerifiedStakeReferralsBatch(input(1, { round })), { code: 'INVALID_STAKE_EVIDENCE' });
  }
  assert.equal((await db.prepare('SELECT count(*) n FROM stake_referral_credits').first()).n, 0);
  deposit.timestamp = null;
  assert.equal((await drawVerifiedRoundAirdrop(input(1))).winnerWallet, USER_A);
});

test('only unique self-deposits matching verified intent, amount and transaction order are accepted', async () => {
  const { input, db, depositEvents } = await cardReferralFixture(2);
  const original = depositEvents[0];
  for (const patch of [{ initiator: USER_B }, { amountRaw: '99999999999999' }, { queryKey: '000000000999' },
    { queryKey: depositEvents[1].queryKey }, { lt: undefined }, { timestamp: undefined }]) {
    depositEvents[0] = { ...original, ...patch };
    await assert.rejects(settleVerifiedStakeReferralsBatch(input(1)), { code: 'INVALID_STAKE_EVIDENCE' });
  }
  depositEvents[0] = original;
  await assert.rejects(settleVerifiedStakeReferralsBatch(input(1, { earlyExitEvents: [{ roundId: 1, owner: USER_A }] })),
    { code: 'INVALID_STAKE_EVIDENCE' });
  assert.equal((await db.prepare('SELECT count(*) n FROM stake_referral_credits').first()).n, 0);
});

test('only deposits after the last exit count, even with same-second re-entry and a missing time on an exited stake', async () => {
  const { input, depositEvents } = await cardReferralFixture(3);
  const exit = lt => ({ roundId: 1, owner: USER_A, lt });
  const options = { earlyExitEvents: [exit('1503'), exit('1501')], active: 1 };
  depositEvents[0].timestamp = null;
  depositEvents[1].lt = '1502';
  depositEvents[2].lt = '1504';
  depositEvents[2].timestamp = depositEvents[1].timestamp;
  const result = await settleVerifiedStakeReferralsBatch(input(1700000101, options));
  assert.deepEqual(result.items.map(x => x.stakeRaw), ['100000000000000']);
});

test('a historical pending credit cannot replace the eligible stake or change recipients', async () => {
  const { input, db } = await cardReferralFixture(2);
  const id = 'stake_ref:1:' + USER_A;
  await db.prepare(`INSERT INTO stake_referral_credits
    (credit_id, round_id, referrer_wallet, referee_wallet, referee_reward_raw, commission_raw, status, created_at)
    VALUES (?, 1, ?, ?, '200000000000000', '0', 'PENDING_BIND', 1)`).bind(id, REFERRER_1, USER_A).run();
  for (const request of [input(1700000101), input(1700000102),
    { ...input(1), resolveReferrerBindings: bindingAt(1, REFERRER_2) }]) {
    await assert.rejects(settleVerifiedStakeReferralsBatch(request), { code: 'REFERRAL_CONFLICT' });
  }
  assert.equal((await db.prepare('SELECT status FROM stake_referral_credits').first()).status, 'PENDING_BIND');
  assert.equal((await db.prepare('SELECT count(*) n FROM quest_cards').first()).n, 0);
  assert.equal((await settleVerifiedStakeReferralsBatch(input(1700000100))).creditedCount, 1);
});

test('Verified Quest Card rewards use wallet delivery and the shared stake cap', async () => {
  const db = createSqliteD1(MIGRATIONS);
  await db.batch([USER_A, USER_B].map((wallet, index) => db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,free_card_count,highest_tier,total_face_raw,
     stake_tx_hash,card_verified,status,created_at,updated_at,expires_at,baseline_stake_raw,signing_prepared_at)
     VALUES (?,?,?,?,?,'["card"]',1,0,'T2',?,?,1,'VERIFIED',?,?,?,?,?)`)
    .bind(index ? 'qsi_000000000125' : 'qsi_000000000123', 1, wallet, wallet, wallet, index === 1 ? '200000000000000' : '100000000000000', 'b'.repeat(64), 1700000000, 1700000000, 1700200000, index === 1 ? '200000000000000' : '100000000000000', 1700000000)));
  const questCardEngine = new D1QuestCardEngine({ db });
  const input = { db, questCardEngine, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR };
  const snapshot = await buildVerifiedRoundFinalitySnapshot({
    network: input.expectedNetwork, roundController: RC_ADDR, roundId: 1, chainReader: makeValidChainReader(),
  });
  const settled = await settleVerifiedStakeReferralsBatch({ ...input, snapshot, resolveReferrerBindings: bindingAt(1700000100) });
  assert.deepEqual(settled.items.map((item) => item.status), ['CREDITED', 'CREDITED']);
  assert.equal((await questCardEngine.listUserCards(REFERRER_1)).cards.length, 3);
  const claim = await questCardEngine.claimPendingWalletPromoJobs({ userId: REFERRER_1, walletAddress: REFERRER_1 });
  assert.equal(claim.claimed, 0);

  const draw = await drawVerifiedRoundAirdrop({ ...input, snapshot });
  assert.equal(draw.status, 'CREDITED');
  assert.equal(draw.evidenceHash, snapshot.evidenceHash);
  assert.equal((await questCardEngine.listUserCards(draw.winnerWallet)).cards.length, 1);
  const replay = await drawVerifiedRoundAirdrop({ ...input, snapshot });
  assert.equal(replay.status, 'CREDITED');
  assert.equal(replay.duplicate, true);
});

test('reward freeze waits for a matching deposit and includes its later card verification', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const intentId = 'qsi_000000000123';
  let verified = false;
  const questCardEngine = new D1QuestCardEngine({ db, requireOnchainVerification: true,
    stakeDepositVerifier: async () => verified ? { verified, txHash: 'd'.repeat(64) } : { verified } });
  const card = await questCardEngine.mintCard({ userId: USER_A, walletAddress: USER_A, tier: 'T2' }, 1700000000);
  await db.prepare("UPDATE quest_cards SET status='LOCKED_IN_ROUND', locked_round_id=1 WHERE card_id=?").bind(card.cardId).run();
  await db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,total_face_raw,
     status,created_at,updated_at,signing_prepared_at)
    VALUES (?,1,?,?,?,?,1,'T2','100000000000000','REVIEW',1700000000,1700000000,1700000000)`)
    .bind(intentId, USER_A, USER_A, USER_A, JSON.stringify([card.cardId])).run();
  const network = 'testnet';
  const snapshot = await buildVerifiedRoundFinalitySnapshot({
    network, roundController: RC_ADDR, roundId: 1, chainReader: makeValidChainReader(),
  });
  const input = { db, questCardEngine, expectedNetwork: network, expectedRoundController: RC_ADDR, snapshot };
  await assert.rejects(drawVerifiedRoundAirdrop(input), { code: 'STAKE_RECONCILIATION_PENDING' });
  assert.equal(await db.prepare("SELECT 1 FROM quest_card_events WHERE event_id='v17_reward_eligibility:1'").first(), null);
  verified = true;
  assert.equal((await drawVerifiedRoundAirdrop(input)).winnerWallet, USER_A);
  assert.equal((await db.prepare("SELECT status FROM quest_cards WHERE card_id=?").bind(card.cardId).first()).status, 'CONSUMED');
});

test('candidate reward HTTP endpoints require server evidence and reject request-supplied allocations', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const questCardEngine = new D1QuestCardEngine({ db });
  await db.prepare(`INSERT INTO referral_short_codes(code, wallet_key, network, wallet_address, created_at)
    VALUES ('ABC123', ?, '-3', ?, 1)`).bind(REFERRER_1, REFERRER_1).run();
  await db.prepare('INSERT INTO referrals(subject_key,referrer_id,bound_at) VALUES (?,?,?)').bind(USER_A, 'ABC123', 1700000100).run();
  await db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id, round_id, user_id, wallet_key, wallet_address, card_ids_json, card_count, highest_tier,
     total_face_raw, stake_tx_hash, card_verified, status, signing_prepared_at, created_at, updated_at)
    VALUES ('qsi_000000000123',1,?,?,?,'["card"]',1,'T2','100000000000000',?,1,'VERIFIED',1,1,1)`)
    .bind(USER_A, USER_A, USER_A, 'a'.repeat(64)).run();
  let reads = 0;
  const reader = makeValidChainReader();
  const router = createApiRouter({
    env: { A9_ENVIRONMENT: 'candidate', A9_NETWORK: 'testnet', A9_ADMIN_TOKEN: 'fixture',
      A9_ROUND_CONTROLLER_ADDRESS: RC_ADDR },
    questCardEngine, identityStore: { db }, socialStore: { getReferrer: async (wallet) => wallet === USER_A ? 'ABC123' : null },
    rewardChainReader: { ...reader, getRound: async (...args) => { reads++; return reader.getRound(...args); } },
  });
  const call = (action, body) => router({ method: 'POST', pathname: '/api/admin/v17/' + action,
    body, headers: { 'x-a9-admin-token': 'fixture' } });
  assert.equal((await call('airdrop/draw', { roundId: 1, participants: [USER_A] })).status, 400);
  assert.equal((await call('stake-referral/settle', { roundId: 1, entries: [] })).status, 400);
  assert.equal(reads, 0);
  const result = await call('stake-referral/settle', { roundId: 1 });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.creditedCount, 1);
  assert.equal(reads, 1);
});

test('same wallet and amount with a different query ID does not stall reward settlement', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const questCardEngine = new D1QuestCardEngine({ db, requireOnchainVerification: true,
    stakeDepositVerifier: () => assert.fail('an unrelated deposit cannot verify the abandoned intent') });
  await db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,total_face_raw,
     status,created_at,updated_at,signing_prepared_at)
    VALUES ('qsi_000000000124',1,?,?,?,'["card"]',1,'T2','100000000000000','REVIEW',1,1,1)`)
    .bind(USER_A, USER_A, USER_A).run();
  const input = { db, questCardEngine, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR,
    chainReader: makeValidChainReader(), roundId: 1 };
  assert.equal((await settleVerifiedStakeReferralsBatch({ ...input, resolveReferrerBindings: bindingAt(1700000100) })).creditedCount, 0);
  await assert.rejects(drawVerifiedRoundAirdrop(input), { code: 'NO_PARTICIPANTS' });
});

test('finality rejects incomplete or inconsistent evidence before freezing eligibility or writing rewards', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const questCardEngine = new D1QuestCardEngine({ db });
  const { settlementEvent } = await makeValidChainReader().getRoundEvents();
  const cases = [
    [{ round: { rewardBudgetRaw: '1500000000000001' } }, 'CHAIN_EVIDENCE_MISMATCH'],
    [{ round: { totalStakeRaw: '300000000000000.0' } }, 'INVALID_CHAIN_EVIDENCE'],
    [{ round: { rewardBudgetRaw: null } }, 'INVALID_CHAIN_EVIDENCE'],
    [{ round: { rewardBudgetRaw: 2 ** 60 } }, 'INVALID_CHAIN_EVIDENCE'],
    [{ round: { rewardBudgetRaw: (1n << 128n).toString() } }, 'INVALID_CHAIN_EVIDENCE'],
    [{ events: { settlementEvent: { ...settlementEvent, qualifiedCandles: 7 } } }, 'CHAIN_EVIDENCE_MISMATCH'],
    [{ tickets: { [USER_A]: { roundId: 1, owner: USER_A, amountRaw: '100000000000000' } } }, 'INVALID_CHAIN_EVIDENCE'],
    [{ tickets: { [USER_EXITED]: { roundId: 1, owner: USER_EXITED, amountRaw: '-1', exited: true } } }, 'INVALID_CHAIN_EVIDENCE'],
  ];
  for (const [overrides, code] of cases) {
    const input = { db, questCardEngine, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR,
      chainReader: makeValidChainReader(overrides), roundId: 1, resolveReferrerBindings: bindingAt(1700000100) };
    await assert.rejects(settleVerifiedStakeReferralsBatch(input), { code });
    await assert.rejects(drawVerifiedRoundAirdrop(input), { code });
  }
  for (const table of ['v17_round_finality_snapshots', 'quest_card_events', 'stake_referral_credits', 'round_jackpot_draws', 'quest_card_promo_jobs']) {
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM ' + table).first()).n, 0, table);
  }
});

test('trusted snapshots bind all persisted evidence and card delivery to the same database', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const input = { db, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR, resolveReferrerBindings: bindingAt(1700000100) };
  const snapshot = await buildVerifiedRoundFinalitySnapshot({ network: 'testnet', roundController: RC_ADDR,
    roundId: 1, chainReader: makeValidChainReader({ round: { rewardBudgetRaw: '1500000000000000' } }) });
  assert.equal(snapshot.participants[0].computedRewardRaw, '500000000000000');
  await assert.rejects(persistOrVerifyFinalitySnapshot(db, structuredClone(snapshot)), { code: 'UNTRUSTED_SNAPSHOT_ORIGIN' });
  const other = new D1QuestCardEngine({ db: createSqliteD1(MIGRATIONS) });
  for (const settle of [settleVerifiedStakeReferralsBatch, drawVerifiedRoundAirdrop]) {
    await assert.rejects(settle({ ...input, snapshot, questCardEngine: other }), { code: 'CROSS_DB_REWARD_FORBIDDEN' });
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM v17_round_finality_snapshots').first()).n, 0);
  const questCardEngine = new D1QuestCardEngine({ db });
  await persistOrVerifyFinalitySnapshot(db, snapshot);
  await db.prepare("UPDATE v17_round_finality_snapshots SET reward_budget_raw='1' WHERE round_id=1").run();
  await assert.rejects(settleVerifiedStakeReferralsBatch({ ...input, snapshot, questCardEngine }), { code: 'FINALITY_EVIDENCE_CONFLICT' });
  await db.prepare("UPDATE v17_round_finality_snapshots SET reward_budget_raw=?, snapshot_json='{}' WHERE round_id=1")
    .bind(snapshot.rewardBudgetRaw).run();
  await assert.rejects(drawVerifiedRoundAirdrop({ ...input, snapshot, questCardEngine }), { code: 'FINALITY_EVIDENCE_CONFLICT' });
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_card_events').first()).n, 0);
});

test('empty success, missed targets and aborted rounds never credit cards or draw a winner', async () => {
  for (const status of [RC_STATUS_SUCCEEDED, RC_STATUS_FAILED, RC_STATUS_ABORTED]) {
    const db = createSqliteD1(MIGRATIONS);
    const questCardEngine = new D1QuestCardEngine({ db });
    const empty = status === RC_STATUS_SUCCEEDED;
    const round = empty
      ? { status, totalStakeRaw: '0', rewardBudgetRaw: '0' }
      : { status, qualifiedCandles: status === RC_STATUS_FAILED ? 7 : 0, rewardBudgetRaw: '1500000000000001',
          candleHash: status === RC_STATUS_ABORTED ? '0x' + '00'.repeat(32) : CANDLE_HASH };
    const chainReader = makeValidChainReader({ round, events: empty ? { depositEvents: [] } : {} });
    const input = { db, questCardEngine, expectedNetwork: 'testnet', expectedRoundController: RC_ADDR, roundId: 1, chainReader };
    const result = await settleVerifiedStakeReferralsBatch({ ...input, resolveReferrerBindings: () => assert.fail('no eligible stake') });
    assert.equal(result.creditedCount, 0);
    await assert.rejects(drawVerifiedRoundAirdrop(input), { code: empty ? 'NO_PARTICIPANTS' : 'ROUND_NOT_SUCCEEDED' });
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_card_promo_jobs').first()).n, 0);
  }
});

test('settled results match the pinned mainnet timing and independently supplied testnet timing', async () => {
  const read = (network, status, qualifiedCandles, timing) => buildVerifiedRoundFinalitySnapshot({
    network, roundController: RC_ADDR, roundId: 1,
    chainReader: { ...makeValidChainReader({ round: { status, qualifiedCandles } }), timing },
  });
  const shortTiming = { candleCount: 3, minQualifiedCandles: 2 };
  const { EXPECTED_CANDIDATE } = await import('./helpers/ops/verify-candidate-config.mjs');
  const { PROFILES } = await import('./helpers/ops/lib/v15-core.mjs');
  const { minQualifiedCandles, candleCount } = PROFILES['testnet-fast'].timing;
  const candidate = qualifiedCandles => buildVerifiedRoundFinalitySnapshot({
    network: 'testnet', roundController: EXPECTED_CANDIDATE.vars.A9_ROUND_CONTROLLER_ADDRESS, roundId: 1,
    chainReader: makeValidChainReader({ round: { qualifiedCandles } }),
  });
  assert.equal((await candidate(minQualifiedCandles)).statusCode, RC_STATUS_SUCCEEDED);
  await assert.rejects(candidate(minQualifiedCandles - 1), { code: 'CHAIN_EVIDENCE_MISMATCH' });
  await assert.rejects(candidate(candleCount + 1), { code: 'CHAIN_EVIDENCE_MISMATCH' });
  for (const [status, count] of [[RC_STATUS_SUCCEEDED, 7], [RC_STATUS_SUCCEEDED, 13], [RC_STATUS_FAILED, 8]]) {
    await assert.rejects(read('mainnet', status, count, shortTiming), { code: 'CHAIN_EVIDENCE_MISMATCH' });
  }
  for (const [status, count] of [[RC_STATUS_SUCCEEDED, 8], [RC_STATUS_SUCCEEDED, 12], [RC_STATUS_FAILED, 7]]) {
    assert.equal((await read('mainnet', status, count, shortTiming)).statusCode, status);
  }
  assert.equal((await read('testnet', RC_STATUS_SUCCEEDED, 2, shortTiming)).statusCode, RC_STATUS_SUCCEEDED);
  assert.equal((await read('testnet', RC_STATUS_FAILED, 1, shortTiming)).statusCode, RC_STATUS_FAILED);
  for (const [status, count] of [[RC_STATUS_SUCCEEDED, 1], [RC_STATUS_SUCCEEDED, 4], [RC_STATUS_FAILED, 2]]) {
    await assert.rejects(read('testnet', status, count, shortTiming), { code: 'CHAIN_EVIDENCE_MISMATCH' });
  }
  await assert.rejects(read('testnet', RC_STATUS_SUCCEEDED, 2, { candleCount: 1, minQualifiedCandles: 2 }),
    { code: 'INVALID_CHAIN_EVIDENCE' });
});

test('abort zero evidence, empty-round accounting and exited tickets cannot contradict the contract', async () => {
  const zero = '0x' + '00'.repeat(32);
  const aborted = { status: RC_STATUS_ABORTED, qualifiedCandles: 0, candleHash: zero };
  const empty = { totalStakeRaw: '0', rewardBudgetRaw: '1' };
  const build = overrides => buildVerifiedRoundFinalitySnapshot({
    network: 'testnet', roundController: RC_ADDR, roundId: 1, chainReader: makeValidChainReader(overrides),
  });
  const { settlementEvent } = await makeValidChainReader({round: aborted}).getRoundEvents();
  for (const overrides of [
    { round: { ...aborted, qualifiedCandles: 1 } },
    { round: { ...aborted, candleHash: CANDLE_HASH }, events: { settlementEvent } },
    { round: aborted, events: { settlementEvent: { ...settlementEvent, candleHash: CANDLE_HASH } } },
    { round: { ...aborted, candleHash: null } },
    { round: { ...empty, status: RC_STATUS_FAILED, qualifiedCandles: 7 }, events: { depositEvents: [] } },
    { round: { ...empty, status: RC_STATUS_SUCCEEDED }, events: { depositEvents: [] } },
    { tickets: { [USER_EXITED]: { roundId: 1, owner: USER_EXITED, amountRaw: '1', exited: true } } },
  ]) {
    await assert.rejects(build(overrides), { code: 'CHAIN_EVIDENCE_MISMATCH' });
  }
  const cancelled = await build({ round: { ...empty, ...aborted }, events: { depositEvents: [] } });
  assert.equal(cancelled.candleHash, '0x0');
  assert.equal(cancelled.rewardBudgetRaw, '1');
  assert.equal(cancelled.participantCount, 0);
});
