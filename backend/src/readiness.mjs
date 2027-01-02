// Liveness only proves the handler is running. Readiness also needs verified, fresh chain data.
import { V174_RC_CODE_HASH, V174_SERVICE_VERSION } from './v174-chain-reader.mjs';
import { V175_CODE, V175_PROTOCOL_VERSION, V175_ROUND_CONTROLLER_VERSION } from './v175/constants.mjs';
import { liveFundsEnabled } from './live-funds.mjs';

const READY_PROTOCOLS = new Set(['v17', 'v17.4', 'v17.4-c', V175_PROTOCOL_VERSION]);
const FUNDS_GATE_KEYS = Object.freeze([
  'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_CARD_MARKET_ENABLED', 'A9_CARD_FUSE_ENABLED',
  'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED', 'A9_WEB_CHECKOUT_APPROVED',
  'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED',
]);
const DIGITS = /^(0|[1-9][0-9]*)$/;

/**
 * D-07：是否需要一人值守告警/Webhook（pilot/public 或资金总闸开启；closed/只读阶段不要求）。
 * 旧（D-01 之前）环境没有 stage/live 开关时，只要存在任一资金业务闸门且不是只读，就视为需要。
 * 只用于健康可见性，不进入 `/api/health` 的 ready 原因列表——告警未配置不应把恢复流程锁死。
 */
export function operationsRequired(env = {}) {
  const live = liveFundsEnabled(env);
  if (live === true) return true;
  if (live === false) return false;
  const stage = String(env?.A9_LAUNCH_STAGE || '').trim().toLowerCase();
  if (stage === 'pilot' || stage === 'public') return true;
  if (stage === 'closed' || String(env?.A9_PUBLIC_READ_ONLY || '') === '1') return false;
  return FUNDS_GATE_KEYS.some((key) => env?.[key] === '1');
}

/**
 * D-07：运营密钥/告警/Webhook 的运行时可见状态。只报“已配置/缺失名称”，绝不返回任何密钥值。
 * missing 只列环境变量名称（不是值）。degraded 表示“当前阶段需要，但无法送达/接受 Telegram 更新”。
 */
export function buildOperationsReadiness(env = {}) {
  const required = operationsRequired(env);
  const alertChatConfigured = Boolean(String(env?.A9_ADMIN_ALERT_TG_ID || '').trim());
  const botTokenConfigured = Boolean(String(env?.A9_BOT_TOKEN || '').trim());
  const webhookSecretConfigured = Boolean(String(env?.A9_TG_WEBHOOK_SECRET || '').trim());
  const adminTokenConfigured = Boolean(String(env?.A9_ADMIN_TOKEN || '').trim());
  const adminReadTokenConfigured = Boolean(String(env?.A9_ADMIN_READ_TOKEN || '').trim());
  const adminOperatorsConfigured = Boolean(String(env?.A9_ADMIN_OPERATORS || '').trim());
  const alertMissing = [];
  if (!alertChatConfigured) alertMissing.push('A9_ADMIN_ALERT_TG_ID');
  if (!botTokenConfigured) alertMissing.push('A9_BOT_TOKEN');
  const webhookMissing = [];
  if (!webhookSecretConfigured) webhookMissing.push('A9_TG_WEBHOOK_SECRET');
  if (!botTokenConfigured) webhookMissing.push('A9_BOT_TOKEN');
  const alertsConfigured = alertMissing.length === 0;
  const alertsDegraded = required && !alertsConfigured;
  const webhookDegraded = required && webhookMissing.length > 0;
  return {
    required,
    alertsConfigured,
    alertDeliveryDegraded: alertsDegraded,
    webhookConfigured: webhookMissing.length === 0,
    alerts: {
      configured: alertsConfigured,
      required,
      degraded: alertsDegraded,
      missing: alertMissing,
      chatConfigured: alertChatConfigured,
      botTokenConfigured,
    },
    webhook: {
      configured: webhookMissing.length === 0,
      secretConfigured: webhookSecretConfigured,
      botTokenConfigured,
      required,
      degraded: webhookDegraded,
      missing: webhookMissing,
      path: '/api/telegram/webhook',
      url: String(env?.A9_TELEGRAM_WEBHOOK_URL || 'https://api.a9.lat/api/telegram/webhook'),
    },
    admin: {
      tokenConfigured: adminTokenConfigured,
      readTokenConfigured: adminReadTokenConfigured,
      operatorsConfigured: adminOperatorsConfigured,
    },
  };
}

/**
 * D-03/D-10（消费方）：把 Runner 心跳 `inventory.presale` 中的退款准备金字段归一为可判定状态。
 * 字段来自 d03-reserve 的约定：refundReserveOk / refundReserveStatus / refundReserveShortfallNano / reserve。
 * 旧心跳完全没有这些字段时返回 observed:false / status:'UNKNOWN'（绝不当成 0 或健康）。
 */
export function evaluateRefundReserveState(inv = null) {
  if (!inv || typeof inv !== 'object') return { status: 'UNKNOWN', observed: false, ok: null, shortfallNano: null, coverage: 'UNKNOWN' };
  const observed = Object.hasOwn(inv, 'refundReserveOk') || Object.hasOwn(inv, 'refundReserveStatus')
    || Object.hasOwn(inv, 'refundReserveShortfallNano') || Object.hasOwn(inv, 'reserve');
  if (!observed) return { status: 'UNKNOWN', observed: false, ok: null, shortfallNano: null, coverage: 'UNKNOWN' };
  const rawStatus = String(inv.refundReserveStatus || inv.reserve?.status || '').trim().toUpperCase();
  const rawShortfall = inv.refundReserveShortfallNano ?? inv.reserve?.gapGramNano ?? null;
  const shortfallValid = typeof rawShortfall === 'string' && DIGITS.test(rawShortfall);
  const shortfallNano = shortfallValid ? rawShortfall : null;
  let status;
  if (inv.refundReserveOk === false || rawStatus === 'SHORTFALL' || rawStatus === 'GAS_FLOOR_LOW'
      || (shortfallValid && BigInt(rawShortfall) > 0n)) {
    status = rawStatus === 'GAS_FLOOR_LOW' ? 'GAS_FLOOR_LOW' : 'SHORTFALL';
  } else if (inv.refundReserveOk === true || rawStatus === 'OK' || (shortfallValid && BigInt(rawShortfall) === 0n)) {
    status = 'OK';
  } else {
    status = 'UNKNOWN';
  }
  return {
    status,
    observed: true,
    ok: status === 'OK',
    shortfallNano,
    coverage: String(inv.refundReserveCoverage || inv.reserve?.coverage || '').trim().toUpperCase() || 'UNKNOWN',
  };
}

/** 取最新一条 payout_daemon 心跳里的准备金状态（用于健康可见性，不参与 ready 判定）。 */
export function latestRefundReserveState(heartbeats = []) {
  let newest = null;
  for (const row of Array.isArray(heartbeats) ? heartbeats : []) {
    if (!row || String(row.role || '').trim().toLowerCase() !== 'payout_daemon') continue;
    const ts = Number(row.lastSeenAt ?? row.last_seen_at ?? 0);
    if (!newest || ts > newest.ts) newest = { ts, row };
  }
  if (!newest) return evaluateRefundReserveState(null);
  let meta = newest.row.meta;
  if (!meta && typeof newest.row.meta_json === 'string') {
    try { meta = JSON.parse(newest.row.meta_json); } catch { meta = null; }
  }
  return evaluateRefundReserveState(meta?.inventory?.presale || null);
}

/**
 * 汇总 `admin_alert_state`（只读）用于 health / alerts/status：
 * - firing：当前 status='FIRING' 的告警数
 * - lastSentAt：最近一次成功发送时间（0 表示从未）
 * - stuckClaims：detail_json 中 deliveryClaim 已过期仍未完成落盘（发送卡住/失败）的数量
 */
export function summarizeAdminAlertState(rows = [], nowSec = Math.floor(Date.now() / 1000)) {
  let firing = 0;
  let lastSentAt = 0;
  let stuckClaims = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    if (String(row.status || '') === 'FIRING') firing += 1;
    const sent = Number(row.last_sent_at || 0);
    if (Number.isFinite(sent) && sent > lastSentAt) lastSentAt = sent;
    if (typeof row.detail_json === 'string' && row.detail_json) {
      try {
        const detail = JSON.parse(row.detail_json);
        if (detail?.deliveryClaim && Number(detail.until || 0) > 0 && Number(detail.until) <= nowSec) stuckClaims += 1;
      } catch { /* legacy detail */ }
    }
  }
  return { firing, lastSentAt: lastSentAt || null, stuckClaims };
}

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
  alertState = null,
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
  // D-07/D-10/F-10：不锁死运行时故障恢复（ready 保持原语义），但显式区分「关闭态可部署」与「正式营业就绪」。
  const ops = buildOperationsReadiness(env);
  const alertDeliveryDegraded = ops.alertDeliveryDegraded || alertState?.unavailable === true || alertState?.stuckClaims > 0;
  const refundReserve = latestRefundReserveState(heartbeats);
  const publicBlockers = [...reasons];
  // An older healthy sender can still service existing orders. New V3 sales
  // require every live sender to understand the joint reward format.
  if (env.A9_PRESALE_OPEN === '1' && env.A9_CHEST_REWARD_VERSION === 'blind-box-v3') {
    const runners = heartbeats.map(row => evaluateRunnerHeartbeat(row, {
      roles: ['payout_daemon'], expectedNetwork: network, nowSec, maxAgeSec,
    })).filter(h => h.ok || h.reason === 'STATUS_NOT_OK');
    if (!heartbeatOk || runners.some(h=>h.meta?.singularityT5 !== true)) publicBlockers.push('SINGULARITY_T5_RUNNER_UNAVAILABLE');
    if (env.A9_REALM_EDITION==='f40' && (!heartbeatOk || runners.some(h=>h.meta?.realmF40!==true))) publicBlockers.push('REALM_POOL_RUNNER_UNAVAILABLE');
    if (env.A9_REALM_EDITION==='v11' && (!heartbeatOk || runners.some(h=>h.meta?.realmRewardsV11 !== true))) publicBlockers.push('REALM_V11_RUNNER_UNAVAILABLE');
    if (!heartbeatOk || runners.some(h=>h.meta?.realmRewardsV10 !== true)) publicBlockers.push('REALM_V10_RUNNER_UNAVAILABLE');
    if (!heartbeatOk || runners.some(h=>h.meta?.blindBoxVaultV1 !== true)) publicBlockers.push('BLIND_BOX_VAULT_RUNNER_UNAVAILABLE');
    if (!heartbeatOk || runners.some(h => h.meta?.blindBoxV3 !== true)) publicBlockers.push('BLIND_BOX_RUNNER_UNAVAILABLE');
  }
  if (!ops.alertsConfigured) publicBlockers.push('ALERTS_NOT_CONFIGURED');
  if (alertDeliveryDegraded) publicBlockers.push('ALERT_DELIVERY_DEGRADED');
  if (!ops.webhookConfigured) publicBlockers.push('WEBHOOK_NOT_CONFIGURED');
  if (refundReserve?.status !== 'OK') {
    publicBlockers.push(refundReserve?.status === 'SHORTFALL' ? 'REFUND_RESERVE_SHORTFALL' : 'REFUND_RESERVE_NOT_OK');
  }
  const uniquePublicBlockers = [...new Set(publicBlockers)];
  const publicReady = uniquePublicBlockers.length === 0;
  const stage = String(env?.A9_LAUNCH_STAGE || '').trim().toLowerCase();
  const readinessTier = publicReady
    ? 'public-ready'
    : (stage === 'pilot' && reasons.length === 0 && ops.alertsConfigured && !alertDeliveryDegraded && ops.webhookConfigured)
      ? 'pilot-ready'
      : (stage === 'closed' || env?.A9_PUBLIC_READ_ONLY === '1') && reasons.length === 0
        ? 'closed-deployable'
        : 'not-ready';
  return { alive: true, ready: reasons.length === 0, publicReady, readinessTier, publicBlockers: uniquePublicBlockers,
    network, protocolVersion, serviceVersion, phase, reasons,
    chain: chainInfo,
    runner: { required, status: heartbeatOk ? 'READY' : required ? 'UNAVAILABLE' : 'NOT_REQUIRED', maxAgeSec },
    alertsConfigured: ops.alertsConfigured,
    alertDeliveryDegraded,
    webhookConfigured: ops.webhookConfigured,
    alerts: ops.alerts,
    webhook: ops.webhook,
    refundReserve };
}
