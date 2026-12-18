// Liveness only proves the handler is running. Readiness also needs verified, fresh chain data.
import { V174_RC_CODE_HASH, V174_SERVICE_VERSION } from './v174-chain-reader.mjs';
import { V175_CODE, V175_PROTOCOL_VERSION, V175_ROUND_CONTROLLER_VERSION } from './v175/constants.mjs';

const READY_PROTOCOLS = new Set(['v17', 'v17.4', 'v17.4-c', V175_PROTOCOL_VERSION]);

export function resolveRunnerHeartbeatMaxAgeSec(env = {}) {
  const configuredAge = Number(env?.A9_RUNNER_HEARTBEAT_MAX_STALE_SEC || 120);
  return Number.isFinite(configuredAge) ? Math.min(180, Math.max(30, configuredAge)) : 120;
}

/**
 * 统一心跳有效性校验（/api/health 就绪探针与下单门禁共用）：
 * - 严格匹配 role 与 network（若已配置）；
 * - 严格要求 status === 'ok' 且 meta.executeLive === true（拒绝干跑及缺少 executeLive 的旧记录）；
 * - 严格要求时间戳为正数、不晚于当前时间（拒绝未来时间戳）且未超过 maxAgeSec。
 */
export function evaluateRunnerHeartbeat(row, { roles = ['payout_daemon'], expectedNetwork = '', nowSec, maxAgeSec = 120 } = {}) {
  if (!row || typeof row !== 'object') return { ok: false, reason: 'INVALID_ROW', ts: 0, meta: null };
  const role = String(row.role || '').trim().toLowerCase();
  if (!roles.includes(role)) return { ok: false, reason: 'ROLE_MISMATCH', ts: 0, meta: null };
  const rowNet = String(row.network || '').trim().toLowerCase();
  const wantNet = String(expectedNetwork || '').trim().toLowerCase();
  if (wantNet && rowNet !== wantNet) return { ok: false, reason: 'NETWORK_MISMATCH', ts: 0, meta: null };
  let meta = row.meta && typeof row.meta === 'object' ? row.meta : null;
  if (!meta && typeof row.meta_json === 'string' && row.meta_json.trim()) {
    try { meta = JSON.parse(row.meta_json); } catch { return { ok: false, reason: 'INVALID_META', ts: 0, meta: null }; }
  }
  const ts = Number(row.lastSeenAt ?? row.last_seen_at ?? row.lastOkAt ?? row.last_ok_at ?? row.lastTickAt ?? 0);
  if (!Number.isFinite(ts) || ts <= 0) return { ok: false, reason: 'INVALID_TIMESTAMP', ts: 0, meta };
  if (ts > nowSec) return { ok: false, reason: 'FUTURE_TIMESTAMP', ts, meta };
  if (nowSec - ts > maxAgeSec) return { ok: false, reason: 'STALE_HEARTBEAT', ts, meta };
  if (meta?.executeLive !== true) return { ok: false, reason: 'EXECUTE_LIVE_REQUIRED', ts, meta };
  const status = String(row.status ?? meta?.status ?? '').trim().toLowerCase();
  if (status !== 'ok') return { ok: false, reason: 'STATUS_NOT_OK', ts, meta };
  return { ok: true, reason: null, ts, meta };
}

export function buildReadiness({
  env,
  ps,
  dbOk,
  dbBound,
  heartbeats = [],
  pendingOrders = false,
  chainError = false,
  missingMigrations = [],
  nowSec,
}) {
  const network = String(env.A9_NETWORK || '').toLowerCase();
  const protocolVersion = String(env.A9_PROTOCOL_VERSION || 'v17').toLowerCase();
  const isV174 = protocolVersion === 'v17.4' || protocolVersion === 'v17.4-c';
  const serviceVersion = isV174 ? V174_SERVICE_VERSION : (protocolVersion === V175_PROTOCOL_VERSION ? V175_ROUND_CONTROLLER_VERSION : '17.3.0');
  const funds = ['PRESALE_OPEN','CHEST_OPEN_ENABLED','CARD_MARKET_ENABLED','CARD_FUSE_ENABLED','CARD_OFFICIAL_CAP_ENABLED','CARD_STAKE_ENABLED']
    .some((key) => env[`A9_${key}`] === '1');
  const phase = funds || pendingOrders ? 'funds' : 'readonly';
  const required = phase === 'funds';
  const maxAgeSec = resolveRunnerHeartbeatMaxAgeSec(env);
  const heartbeatOk = heartbeats.some((r) => evaluateRunnerHeartbeat(r, {
    roles: ['payout_daemon'],
    expectedNetwork: network,
    nowSec,
    maxAgeSec,
  }).ok);
  const syncedAt = Number(ps?.syncedAt);
  const ageSec = syncedAt > 0 ? (nowSec * 1000 - syncedAt) / 1000 : null;
  const e1 = protocolVersion === V175_PROTOCOL_VERSION;
  const codeMismatch = e1 ? (
    ps?.protocolMismatch === true || ps?.codeVerified !== true
    || ps.protocolVersion !== protocolVersion || ps.serviceVersion !== serviceVersion
    || ps.codeHash !== V175_CODE.roundController
  ) : isV174 && (
    ps?.protocolMismatch === true
    || ps?.codeVerified === false
    || (typeof ps?.codeHash === 'string' && ps.codeHash.length > 0 && ps.codeHash.toLowerCase() !== V174_RC_CODE_HASH)
  );
  const chainOk = ps?.dataAvailable === true && Number.isSafeInteger(ps.currentRoundId) && ps.currentRoundId >= 0
    && ageSec !== null && ageSec >= -5 && ageSec <= 60 && !chainError && !codeMismatch;
  const reasons = [];
  if (!['mainnet','testnet'].includes(network)) reasons.push('NETWORK_UNCONFIGURED');
  if (!READY_PROTOCOLS.has(protocolVersion) || codeMismatch) reasons.push('PROTOCOL_MISMATCH');
  if (!dbBound || !dbOk) reasons.push('DATABASE_UNAVAILABLE');
  for (const code of Array.isArray(missingMigrations) ? missingMigrations : []) {
    if (typeof code === 'string' && code && !reasons.includes(code)) reasons.push(code);
  }
  if (!chainOk) reasons.push('CHAIN_UNAVAILABLE');
  if (required && !heartbeatOk) reasons.push('RUNNER_UNAVAILABLE');
  if (required && env.A9_REQUIRE_RUNNER_HEARTBEAT !== '1') reasons.push('HEARTBEAT_GUARD_DISABLED');
  const chainInfo = {
    dataAvailable: Boolean(chainOk),
    state: chainOk ? (ps.currentRoundId === 0 ? 'NO_ROUND' : 'AVAILABLE') : 'UNAVAILABLE',
    syncedAt: syncedAt > 0 ? syncedAt : null,
    ageSec,
    ...((isV174 || e1) && chainOk && ps?.poolSchedule ? { poolSchedule: ps.poolSchedule } : {}),
    ...((isV174 || e1) && chainOk && ps?.rewardPoolBudget ? { rewardPoolBudget: ps.rewardPoolBudget } : {}),
  };
  return { alive: true, ready: reasons.length === 0, network, protocolVersion, serviceVersion, phase, reasons,
    chain: chainInfo,
    runner: { required, status: heartbeatOk ? 'READY' : required ? 'UNAVAILABLE' : 'NOT_REQUIRED', maxAgeSec } };
}
