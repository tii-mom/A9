import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/cf-worker.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import {
  acquireCronLease, getLastCronStageResults, releaseCronLease,
  resetCronStageResults, runCronStage,
} from '../src/cron-coordinator.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

test('同一阶段不能被两个 Cron 实例同时执行', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  resetCronStageResults();
  let releaseFirst = null;
  const first = runCronStage({
    db, stage: 'cleanup', nowSec: 1000, run: async () => {
      await new Promise((resolve) => { releaseFirst = resolve; });
      return { backlog: 1 };
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  const second = await runCronStage({ db, stage: 'cleanup', nowSec: 1000, run: async () => ({ backlog: 0 }) });
  assert.equal(second.status, 'SKIPPED_REENTRY');
  releaseFirst();
  const firstResult = await first;
  assert.equal(firstResult.status, 'OK');
  assert.equal(firstResult.backlog, 1);
  const rows = (await db.prepare('SELECT * FROM cron_stage_runs WHERE stage = ?').bind('cleanup').all()).results;
  assert.equal(rows.length, 1);
  assert.ok(rows[0].duration_ms >= 0);
  assert.equal(rows[0].status, 'OK');
});

test('阶段超时不会抛错；旧任务结束前禁止接管，结束后下一轮可执行', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  resetCronStageResults();
  let finishOldWork = null;
  let probeOldActivity = null;
  const timedOut = await runCronStage({
    db, stage: 'round_sync', nowSec: 2000, timeoutSec: 0.02, ttlSec: 300,
    run: async (ctx) => { probeOldActivity = ctx.isActive; await new Promise((r) => { finishOldWork = r; }); return { backlog: 0 }; },
  });
  assert.equal(timedOut.status, 'FAILED');
  assert.match(timedOut.error, /CRON_STAGE_TIMEOUT/);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(typeof probeOldActivity, 'function');
  // timeoutSec 触发后立刻撤销写权限，不必等到 hardDeadlineSec。
  assert.equal(await probeOldActivity(), false, '阶段超时后旧任务不得再写入');
  // 关键回归：超时但旧任务仍在写，租约不得被释放/接管。
  const during = await runCronStage({ db, stage: 'round_sync', nowSec: 2001, run: async () => ({ backlog: 3 }) });
  assert.equal(during.status, 'SKIPPED_REENTRY', '旧任务结束前禁止接管同一阶段');
  // 旧任务真正结束后释放租约，下一轮可执行。
  finishOldWork();
  await new Promise((r) => setTimeout(r, 20));
  const next = await runCronStage({ db, stage: 'round_sync', nowSec: 2002, run: async () => ({ backlog: 3 }) });
  assert.equal(next.status, 'OK');
  assert.equal(next.backlog, 3);
});

test('timed-out stage defers lease cleanup until the old work settles', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const deferred = [];
  let finish;
  const result = await runCronStage({ db, stage: 'deferred-cleanup', timeoutSec: 0.02,
    defer: promise => deferred.push(promise),
    run: async () => { await new Promise(resolve => { finish = resolve; }); } });
  assert.equal(result.status, 'FAILED');
  assert.equal(deferred.length, 1);
  let complete = false;
  deferred[0].then(() => { complete = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(complete, false);
  finish();
  await deferred[0];
  assert.equal((await db.prepare('SELECT lease_until FROM cron_stage_leases WHERE stage = ?').bind('deferred-cleanup').first()).lease_until, 0);
});

test('deferred cleanup waits for in-memory work after the deadline', async () => {
  const deferred = [];
  let finish;
  const result = await runCronStage({ stage: 'hung-memory', timeoutSec: 0.02, hardDeadlineSec: 0.08,
    defer: promise => deferred.push(promise), run: () => new Promise(resolve => { finish = resolve; }) });
  assert.equal(result.status, 'FAILED');
  assert.equal(deferred.length, 1);
  let complete = false;
  deferred[0].then(() => { complete = true; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(complete, false);
  finish();
  await deferred[0];
});

test('正常运行必须记录真实耗时（不为 0ms）', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  resetCronStageResults();
  const result = await runCronStage({
    db, stage: 'warmup_reward', nowSec: 3000,
    run: async () => { await new Promise((r) => setTimeout(r, 25)); return { backlog: 2 }; },
  });
  assert.equal(result.status, 'OK');
  assert.ok(result.durationMs >= 15, `正常耗时应反映真实墙钟时间，实际 ${result.durationMs}ms`);
  const row = await db.prepare('SELECT duration_ms FROM cron_stage_runs WHERE stage = ?').bind('warmup_reward').first();
  assert.ok(Number(row.duration_ms) >= 15, '落盘 duration_ms 不得为 0');
});

test('租约失效（epoch 被接管）时旧 owner 无法释放新租约', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const lease = await acquireCronLease(db, 'market_reconcile', 3000, 300);
  await db.prepare('UPDATE cron_stage_leases SET owner_id = ?, lease_epoch = lease_epoch + 1 WHERE stage = ?')
    .bind('new-owner', 'market_reconcile').run();
  await releaseCronLease(db, lease, 3000);
  const current = await db.prepare('SELECT owner_id,lease_epoch FROM cron_stage_leases WHERE stage = ?').bind('market_reconcile').first();
  assert.equal(current.owner_id, 'new-owner');
  assert.equal(Number(current.lease_epoch), 2);
});

test('released cron leases retain their epoch and stale owners cannot release the next holder', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const first = await acquireCronLease(db, 'epoch-test', 1000, 30);
  await releaseCronLease(db, first, 1001);
  const released = await db.prepare('SELECT owner_id,lease_epoch,lease_until FROM cron_stage_leases WHERE stage = ?').bind('epoch-test').first();
  assert.deepEqual(released, { owner_id: '', lease_epoch: 1, lease_until: 0 });
  const second = await acquireCronLease(db, 'epoch-test', 1002, 30);
  assert.equal(second.epoch, 2);
  await releaseCronLease(db, first, 1003);
  const held = await db.prepare('SELECT owner_id,lease_epoch FROM cron_stage_leases WHERE stage = ?').bind('epoch-test').first();
  assert.deepEqual(held, { owner_id: second.owner, lease_epoch: 2 });
});

test('单阶段失败不阻塞后续告警哨兵阶段', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  resetCronStageResults();
  await runCronStage({ db, stage: 'telegram_retry', nowSec: 4000, run: async () => { throw new Error('tg down'); } });
  const sentinel = await runCronStage({ db, stage: 'alert_sentinel', nowSec: 4000, run: async () => ({ backlog: 2 }) });
  assert.equal(sentinel.status, 'OK');
  assert.equal(getLastCronStageResults().telegram_retry.status, 'FAILED');
  assert.equal(getLastCronStageResults().alert_sentinel.status, 'OK');
});

test('scheduled 全局租约拒绝重入', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const env = {
    DB: db, A9_ENVIRONMENT: 'testnet', A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17',
    A9_PUBLIC_ORIGIN: 'https://test.example', A9_TON_PROOF_DOMAINS: 'test.example',
    A9_ALLOWED_ORIGINS: 'https://test.example', A9_PRESALE_HOT_WALLET_ADDRESS: '0:' + '1'.repeat(64),
    A9_JETTON_MASTER_ADDRESS: '0:' + '2'.repeat(64), A9_ROUND_CONTROLLER_ADDRESS: '0:' + '3'.repeat(64),
  };
  const first = worker.scheduled(null, env);
  const second = await worker.scheduled(null, env);
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'CRON_REENTRY');
  await first.catch(() => {});
});

test('scheduled runs the alert sentinel when chain configuration is missing', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const deferred = [];
  resetCronStageResults();
  await worker.scheduled(null, { DB: db, A9_NETWORK: 'testnet' }, { waitUntil: promise => deferred.push(promise) });
  assert.equal(getLastCronStageResults().alert_sentinel?.status, 'OK');
  assert.ok(deferred.length > 0);
  await Promise.all(deferred);
});

test('scheduled runs the alert sentinel before rejecting incomplete candidate configuration', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const deferred = [];
  resetCronStageResults();
  // A known network can safely run its sentinel while non-routing config is
  // still incomplete. Missing/mismatched network is rejected before DB access.
  await assert.rejects(worker.scheduled(null, { DB: db, A9_ENVIRONMENT: 'candidate', A9_NETWORK: 'testnet' },
    { waitUntil: promise => deferred.push(promise) }), /Candidate scheduled job aborted/);
  assert.equal(getLastCronStageResults().alert_sentinel?.status, 'OK');
  await Promise.all(deferred);
});

test('deadline revokes writes while heartbeat retains the lease until work settles', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const deferred = [];
  let finish;
  let active;
  const result = await runCronStage({ db, stage: 'heartbeat-after-deadline', timeoutSec: 0.02,
    hardDeadlineSec: 0.05, renewIntervalSec: 0.02, ttlSec: 10,
    defer: promise => deferred.push(promise),
    run: async ctx => { await new Promise(resolve => { finish = resolve; }); active = await ctx.isActive(); } });
  assert.equal(result.status, 'FAILED');
  await new Promise(resolve => setTimeout(resolve, 150));
  const during = await runCronStage({ db, stage: 'heartbeat-after-deadline', run: async () => ({}) });
  assert.equal(during.status, 'SKIPPED_REENTRY');
  finish();
  await deferred[0];
  assert.equal(active, false);
  const next = await runCronStage({ db, stage: 'heartbeat-after-deadline', run: async () => ({}) });
  assert.equal(next.status, 'OK');
});

test('旧任务超过硬期限：撤销写入，但结束前新实例仍不得接管', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  resetCronStageResults();
  let finishOldWork = null;
  let oldActiveAfterDeadline = null;
  let oldWrites = 0;
  const timedOut = await runCronStage({
    db, stage: 'stake_reconcile', nowSec: 5000, timeoutSec: 0.02,
    ttlSec: 300, hardDeadlineSec: 0.06,
    run: async (ctx) => {
      await new Promise((r) => { finishOldWork = r; });
      oldActiveAfterDeadline = await ctx.isActive();
      if (oldActiveAfterDeadline) oldWrites += 1; // 模拟一次写操作
      return { backlog: 0 };
    },
  });
  assert.equal(timedOut.status, 'FAILED');
  await new Promise((r) => setTimeout(r, 100));
  const next = await runCronStage({ db, stage: 'stake_reconcile', nowSec: 5001,
    run: async () => ({ backlog: 7 }) });
  assert.equal(next.status, 'SKIPPED_REENTRY', '旧任务结束前不得接管');
  finishOldWork();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(oldActiveAfterDeadline, false, '硬期限后旧任务不得写入');
  assert.equal(oldWrites, 0);
  const recovered = await runCronStage({ db, stage: 'stake_reconcile', nowSec: 5002,
    run: async () => ({ backlog: 7 }) });
  assert.equal(recovered.status, 'OK');
  assert.equal(recovered.backlog, 7);
});

test('租约被新实例接管（续租失败等价路径）：旧任务 isActive() 立即 false', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  resetCronStageResults();
  let finishOldWork = null;
  let oldActive = null;
  const timedOut = await runCronStage({
    db, stage: 'market_reconcile', nowSec: 6000, timeoutSec: 0.02, ttlSec: 300,
    run: async (ctx) => {
      await new Promise((r) => { finishOldWork = r; });
      oldActive = await ctx.isActive();
      return { backlog: 0 };
    },
  });
  assert.equal(timedOut.status, 'FAILED');
  // 等价于心跳续租失败：owner 与 epoch 已被新实例取代
  await db.prepare('UPDATE cron_stage_leases SET owner_id = ?, lease_epoch = lease_epoch + 1 WHERE stage = ?')
    .bind('new-owner', 'market_reconcile').run();
  finishOldWork();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(oldActive, false, '旧任务不得在新实例接管后继续写');
  const cur = await db.prepare('SELECT owner_id, lease_epoch FROM cron_stage_leases WHERE stage = ?')
    .bind('market_reconcile').first();
  assert.equal(cur.owner_id, 'new-owner', '旧任务退出不得删除新实例的租约');
  assert.equal(Number(cur.lease_epoch), 2);
});

test('旧实例正常退出后租约释放，任务可恢复；告警哨兵独立运行', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  resetCronStageResults();
  let finishOldWork = null;
  const first = runCronStage({
    db, stage: 'warmup_reward', nowSec: 7000, timeoutSec: 5, ttlSec: 300,
    run: async () => { await new Promise((r) => { finishOldWork = r; }); return { backlog: 1 }; },
  });
  await new Promise((r) => setTimeout(r, 20));
  const during = await runCronStage({ db, stage: 'warmup_reward', nowSec: 7001,
    run: async () => ({ backlog: 0 }) });
  assert.equal(during.status, 'SKIPPED_REENTRY');
  finishOldWork();
  assert.equal((await first).status, 'OK');
  await new Promise((r) => setTimeout(r, 20));
  const recovered = await runCronStage({ db, stage: 'warmup_reward', nowSec: 7002,
    run: async () => ({ backlog: 4 }) });
  assert.equal(recovered.status, 'OK');
  assert.equal(recovered.backlog, 4);
  const sentinel = await runCronStage({ db, stage: 'alert_sentinel', nowSec: 7002,
    run: async () => ({ backlog: 1 }) });
  assert.equal(sentinel.status, 'OK');
});

test('阶段租约按各自启动时间领取，不复用整轮 cronNow', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const early = Math.floor(Date.now() / 1000) - 100;
  await runCronStage({ db, stage: 'phase_a', nowSec: early, ttlSec: 60, run: async ({ lease }) => {
    const row = await db.prepare('SELECT lease_until FROM cron_stage_leases WHERE stage = ?').bind('phase_a').first();
    assert.equal(Number(row.lease_until), early + 60, '租约到期必须基于本阶段启动时间');
    assert.equal(lease.until, early + 60);
    return { backlog: 0 };
  } });
  const before = Math.floor(Date.now() / 1000);
  await runCronStage({ db, stage: 'phase_b', ttlSec: 60, run: async ({ lease }) => {
    assert.ok(lease.until >= before + 60 - 1, '未显式传 nowSec 时必须取实际墙钟');
    return { backlog: 0 };
  } });
});

test('scheduled rejects stake writes after a suspended proof loses its lease', async (t) => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const walletAddress = '0:' + '4'.repeat(64);
  const engine = new D1QuestCardEngine({ db });
  const card = await engine.mintCard({ userId: '431', walletAddress, tier: 'T1' }, 100);
  const intent = await engine.createStakeIntent({ userId: '431', walletAddress, roundId: 7, cardIds: [card.cardId] }, 101);
  await engine.prepareStakeSigning({ intentId: intent.intentId, userId: '431', walletAddress }, 102);
  const { promise: entered, resolve: verifierEntered } = Promise.withResolvers();
  const { promise: proof, resolve: returnProof } = Promise.withResolvers();
  const txHash = 'b'.repeat(64);
  t.mock.method(TonCenterClient.prototype, 'verifyQuestCardStake', async () => {
    verifierEntered();
    return proof;
  });
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => null);
  t.mock.method(console, 'error', () => {});
  const env = {
    DB: db, TONCENTER_API_BASE: 'https://rpc.example',
    A9_ROUND_CONTROLLER_ADDRESS: '0:' + '3'.repeat(64),
    A9_JETTON_MASTER_ADDRESS: '0:' + '5'.repeat(64),
  };
  const readState = async () => ({
    intent: await db.prepare('SELECT status, stake_tx_hash, updated_at FROM quest_card_stake_intents WHERE intent_id = ?')
      .bind(intent.intentId).first(),
    card: await db.prepare('SELECT status, locked_round_id, updated_at FROM quest_cards WHERE card_id = ?')
      .bind(card.cardId).first(),
    events: (await db.prepare('SELECT * FROM quest_card_events ORDER BY event_id').all()).results,
  });
  const before = await readState();
  const old = worker.scheduled(null, env);
  await Promise.race([entered, old.then(() => assert.fail('scheduled never reached the stake verifier'))]);

  const now = Math.floor(Date.now() / 1000);
  await db.prepare('UPDATE cron_stage_leases SET lease_until = ? WHERE stage = ?').bind(now, 'market_reconcile').run();
  const replacement = await acquireCronLease(db, 'market_reconcile', now);
  assert.ok(replacement);
  returnProof({ verified: true, txHash });
  await old;
  assert.deepEqual(await readState(), before);
  assert.equal(getLastCronStageResults().alert_sentinel.status, 'OK');
  await releaseCronLease(db, replacement);

  await worker.scheduled(null, env);
  assert.deepEqual((await readState()).intent.status, 'VERIFIED');
  assert.equal((await readState()).intent.stake_tx_hash, txHash);
});

test('领租失败记录阶段失败，后续告警仍能运行', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await db.prepare(`CREATE TRIGGER reject_cleanup_lease BEFORE INSERT ON cron_stage_leases
    WHEN NEW.stage = 'cleanup' BEGIN SELECT RAISE(ABORT, 'transient lease error'); END`).run();
  await worker.scheduled({}, { DB: db });
  const stages = getLastCronStageResults();
  assert.equal(stages.cleanup.status, 'FAILED');
  assert.match(stages.cleanup.error, /transient lease error/);
  assert.equal(stages.alert_sentinel.status, 'OK');
  assert.ok(await db.prepare("SELECT 1 FROM cron_stage_runs WHERE stage='alert_sentinel' AND status='OK'").first());
});

test('全局领租失败时告警使用自己的阶段租约', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await db.prepare(`CREATE TRIGGER reject_global_lease BEFORE INSERT ON cron_stage_leases
    WHEN NEW.stage = 'cron:global' BEGIN SELECT RAISE(ABORT, 'global lease unavailable'); END`).run();
  await assert.rejects(worker.scheduled({}, { DB: db }), /global lease unavailable/);
  const rows = (await db.prepare('SELECT stage,status FROM cron_stage_runs').all()).results;
  assert.deepEqual(rows, [{ stage: 'alert_sentinel', status: 'OK' }]);
});
