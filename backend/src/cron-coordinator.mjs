// A9 Cron 协调（迁移 0041）：全局租约 + 各阶段独立租约，保证同阶段不被两个 Cron 实例重入。
// 单阶段失败或超时绝不阻塞告警哨兵；每次执行都落耗时、成功/失败、积压数量。
// 阶段业务写入与租约检查使用同一个 D1 事务。
import { randomHex } from './auth.mjs';

const lastResults = new Map();
const changes = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);
const wallClockSec = () => Math.floor(Date.now() / 1000);

export function getLastCronStageResults() {
  return Object.fromEntries(lastResults);
}

export function resetCronStageResults() {
  lastResults.clear();
}

export async function acquireCronLease(db, stage, atSec, ttlSec = 300) {
  if (!db) return { key: stage, owner: `memory:${stage}`, epoch: 1, until: Number(atSec) + Number(ttlSec) };
  const owner = randomHex(16);
  const until = Number(atSec) + Math.max(10, Number(ttlSec || 300));
  const res = await db.prepare(`INSERT INTO cron_stage_leases(stage,owner_id,lease_epoch,lease_until,updated_at) VALUES(?,?,1,?,?)
    ON CONFLICT(stage) DO UPDATE SET owner_id=excluded.owner_id,lease_epoch=cron_stage_leases.lease_epoch+1,
      lease_until=excluded.lease_until,updated_at=excluded.updated_at
    WHERE cron_stage_leases.lease_until <= ?`)
    .bind(String(stage), owner, until, Number(atSec), Number(atSec)).run();
  if (changes(res) !== 1) return null;
  const row = await db.prepare('SELECT lease_epoch FROM cron_stage_leases WHERE stage = ?').bind(String(stage)).first();
  return { key: String(stage), owner, epoch: Number(row?.lease_epoch || 0), until };
}

/** 读取当前租约，用于 isActive  fencing 判定。 */
export async function getCronLease(db, stage) {
  if (!db) return null;
  const row = await db.prepare('SELECT stage,owner_id,lease_epoch,lease_until FROM cron_stage_leases WHERE stage = ?')
    .bind(String(stage)).first();
  if (!row) return null;
  return { key: String(row.stage), owner: String(row.owner_id), epoch: Number(row.lease_epoch), until: Number(row.lease_until) };
}

/** 带 epoch 守卫的续租：只有仍持有该租约的 owner 才能续期。 */
export async function renewCronLease(db, lease, ttlSec, atSec) {
  if (!db || !lease || lease.owner?.startsWith('memory:')) return false;
  const until = Number(atSec) + Math.max(10, Number(ttlSec || 300));
  const res = await db.prepare(
    `UPDATE cron_stage_leases SET lease_until = ?, updated_at = ? WHERE stage = ? AND owner_id = ?
       AND lease_epoch = ? AND lease_until > unixepoch('now')`,
  ).bind(until, Number(atSec), lease.key, lease.owner, Number(lease.epoch)).run();
  return changes(res) === 1;
}

export async function releaseCronLease(db, lease, atSec = 0) {
  if (!lease || lease.owner?.startsWith('memory:')) return;
  const releasedAt = Number(atSec) > 0 ? Number(atSec) : wallClockSec();
  await db.prepare("UPDATE cron_stage_leases SET owner_id = '', lease_until = 0, updated_at = ? WHERE stage = ? AND owner_id = ? AND lease_epoch = ?")
    .bind(releasedAt, lease.key, lease.owner, Number(lease.epoch)).run();
}

function createStageDatabase(db, lease, deadlineMs, canWrite) {
  if (!db) return db;
  const statements = new WeakMap();
  const writeBatch = async (batch) => {
    if (!canWrite()) throw new Error('CRON_LEASE_REVOKED');

    // A failed assertion aborts the D1 transaction. A SELECT keeps changes()
    // semantics intact for business statements that depend on earlier writes.
    const assertion = db.prepare(`
      SELECT CASE WHEN (julianday('now') - 2440587.5) * 86400000 < ?
        AND EXISTS (
          SELECT 1 FROM cron_stage_leases
          WHERE stage = ? AND owner_id = ? AND lease_epoch = ? AND lease_until > unixepoch('now')
        ) THEN 1 ELSE abs(-9223372036854775808) END
    `).bind(deadlineMs, lease.key, lease.owner, lease.epoch);
    const [, ...results] = await db.batch([assertion, ...batch]);
    return results;
  };

  const wrap = (statement, isSelect) => {
    const execute = async (method, ...args) => {
      if (isSelect) return statement[method](...args);
      const [result] = await writeBatch([statement]);
      if (method !== 'first') return result;
      const row = result.results?.[0] ?? null;
      return row && args.length ? row[args[0]] : row;
    };
    const wrapped = {
      bind: (...args) => wrap(statement.bind(...args), isSelect),
      run: () => execute('run'),
      all: () => execute('all'),
      first: (...args) => execute('first', ...args),
    };
    statements.set(wrapped, statement);
    return wrapped;
  };
  return {
    prepare: (sql) => wrap(db.prepare(sql), /^\s*SELECT\b/i.test(sql)),
    batch: (batch) => writeBatch(batch.map((statement) => statements.get(statement))),
  };
}

async function recordRun(db, { stage, owner, startedAt, finishedAt, status, backlog, error, durationMs: exactMs = null }) {
  // 必须用真实墙钟毫秒；用整秒 finishedAt-startedAt 会把亚秒阶段错误记成 0ms。
  const durationMs = exactMs !== null
    ? Math.max(0, Math.round(Number(exactMs)))
    : Math.max(0, Number(finishedAt - startedAt) * 1000);
  lastResults.set(stage, { stage, status, durationMs, backlog: backlog == null ? null : Number(backlog), error: error || null });
  if (!db) return;
  try {
    await db.prepare(`INSERT INTO cron_stage_runs(stage,owner_id,started_at,finished_at,duration_ms,status,backlog,detail_json)
      VALUES(?,?,?,?,?,?,?,?)`)
      .bind(String(stage), owner || null, startedAt, finishedAt, durationMs, String(status),
        backlog == null ? null : Number(backlog), error ? JSON.stringify({ error: String(error).slice(0, 500) }) : null).run();
  } catch {
    // 运行记录失败不改变阶段业务结果；租约释放仍由 finally 保证。
  }
}

/**
 * 执行单个 Cron 阶段。永不抛错：返回结构化结果，调用方据此决定是否继续告警哨兵。
 * run({ nowSec, batchLimit, lease, isActive }) 可返回 { backlog } 供监控。
 * isActive() 是唯一合法的写入前置条件：租约被接管/续租失败/实例退出后立即返回 false。
 */
export async function runCronStage({
  db = null, stage, nowSec = wallClockSec(), ttlSec = 300,
  batchLimit = 50, timeoutSec = 120, renewIntervalSec = null,
  hardDeadlineSec = null, defer = null, run,
} = {}) {
  const name = String(stage || '');
  if (!name || typeof run !== 'function') throw new Error('stage and run are required');
  const startedAt = Number(nowSec);
  // 按本阶段实际启动时间领租约，不复用整轮 cronNow。
  const startedMs = Date.now();
  let lease;
  try {
    lease = await acquireCronLease(db, name, startedAt, ttlSec);
  } catch (error) {
    const durationMs = Date.now() - startedMs;
    const result = { stage: name, status: 'FAILED', durationMs, backlog: null, error: error?.message || String(error) };
    await recordRun(db, { ...result, startedAt, finishedAt: startedAt + Math.floor(durationMs / 1000) });
    return result;
  }
  if (!lease) {
    const result = { stage: name, status: 'SKIPPED_REENTRY', durationMs: 0, backlog: 0, error: null };
    lastResults.set(name, result);
    return result;
  }

  // 硬期限撤销旧任务的写入能力；租约仍续期至任务结束，避免外部操作重叠。
  const hardMs = startedMs + Math.max(1,
    Number(hardDeadlineSec || Math.max(60, Number(ttlSec || 300) * 2)) * 1000);
  let timer = null;
  let hardTimer = null;
  let heartbeat = null;
  let timedOut = false;
  let workSettled = false;
  let revoked = false;
  let released = false;
  let finishRelease;
  const releaseDone = new Promise((resolve) => { finishRelease = resolve; });

  const releaseOnce = async () => {
    if (released) return;
    released = true;
    try { await releaseCronLease(db, lease, wallClockSec()); } catch { /* best effort */ }
    finally { finishRelease(); }
  };

  // fencing：旧任务只有持续持有租约才能写。
  const isActive = async () => {
    if (revoked || workSettled) return false;
    if (Date.now() >= hardMs) { revoked = true; return false; }
    if (!db || lease.owner?.startsWith('memory:')) return true;
    try {
      const cur = await getCronLease(db, name);
      if (!cur || cur.owner !== lease.owner || Number(cur.epoch) !== Number(lease.epoch) || Number(cur.until) <= wallClockSec()) {
        revoked = true;
        return false;
      }
      return true;
    } catch {
      revoked = true;
      return false;
    }
  };

  // 租约心跳：旧任务超过 timeout 仍在运行时，持续续租直到它真正结束。
  // 不再用「固定宽限期后放任过期」的写法——那会让宽限期结束后新实例接管而旧任务仍在写。
  const startHeartbeat = () => {
    if (hardTimer) return;
    hardTimer = setTimeout(() => {
      revoked = true;
    }, Math.max(1, hardMs - Date.now()));
    if (!db || lease.owner?.startsWith('memory:') || heartbeat) return;
    const intervalMs = Math.max(20, Number(renewIntervalSec || Math.max(1, Math.floor(Number(ttlSec || 300) / 3))) * 1000);
    heartbeat = setInterval(async () => {
      if (workSettled) return;
      let ok = false;
      try { ok = await renewCronLease(db, lease, ttlSec, wallClockSec()); } catch { ok = false; }
      if (!ok) {
        // 续租失败时不能再保证独占，立即撤销旧任务的写入能力。
        revoked = true;
        clearInterval(heartbeat);
      }
    }, intervalMs);
  };

  const stageDb = createStageDatabase(db, lease, hardMs, () => !revoked && !workSettled);
  const work = Promise.resolve().then(() => run({ nowSec: startedAt, batchLimit, lease, isActive, db: stageDb }));
  work.then(() => { workSettled = true; }, () => { workSettled = true; });
  try {
    const timeout = new Promise((_, reject) => {
      // 不 unref：阶段超时是执行本身的一部分，必须保证定时器被触发。
      timer = setTimeout(() => { timedOut = true; revoked = true; reject(new Error(`CRON_STAGE_TIMEOUT:${name}`)); },
        Math.max(0.01, Number(timeoutSec || 120)) * 1000);
    });
    startHeartbeat();
    const detail = await Promise.race([work, timeout]);
    const durationMs = Math.max(0, Date.now() - startedMs);
    const finishedAt = startedAt + Math.floor(durationMs / 1000);
    await recordRun(db, { stage: name, owner: lease.owner, startedAt, finishedAt, durationMs, status: 'OK', backlog: detail?.backlog ?? null });
    return { stage: name, status: 'OK', durationMs,
      backlog: detail?.backlog ?? null, error: null, detail };
  } catch (e) {
    // 阶段已经对调用方返回超时失败后，旧 work 即使仍在运行也不能继续
    // 写业务数据或发出资金/通知副作用。租约会继续续到 work settle，
    // 这样新实例不会与旧任务重叠，但旧任务的写入能力从超时瞬间撤销。
    if (timedOut) revoked = true;
    const durationMs = Math.max(0, Date.now() - startedMs);
    const finishedAt = startedAt + Math.floor(durationMs / 1000);
    const error = timedOut ? `CRON_STAGE_TIMEOUT:${name}` : (e?.message || String(e));
    await recordRun(db, { stage: name, owner: lease.owner, startedAt, finishedAt, durationMs, status: 'FAILED', backlog: null, error });
    return { stage: name, status: 'FAILED', durationMs, backlog: null, error };
  } finally {
    if (timer) clearTimeout(timer);
    if (typeof defer === 'function') {
      try { defer(releaseDone); } catch { /* lease expiry remains the fallback */ }
    }
    // 心跳持续到旧任务真正结束；结束后才释放租约，期间新实例无法接管。
    work.then(async () => {
      if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
      await releaseOnce();
    }, async () => {
      if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
      await releaseOnce();
    }).catch(() => {});
  }
}
