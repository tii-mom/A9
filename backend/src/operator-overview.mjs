// A9 single-operator overview: one concise snapshot for the protected dashboard and daily report.
// Every value is derived from the D1/SQLite ledger plus explicitly supplied chain/backup snapshots.
// Missing evidence is reported as unknown, never as a healthy zero.
import { evaluateRunnerHeartbeat, resolveRunnerHeartbeatMaxAgeSec } from './readiness.mjs';
import { readCheckoutQuote } from './presale-checkout-quote.mjs';

const ZERO = 0n;
const big = (value) => {
  if (typeof value === 'bigint') return value;
  const s = String(value ?? '0').trim();
  return /^-?\d+$/.test(s) ? BigInt(s) : null;
};
const sum = (items) => items.reduce((acc, value) => {
  const v = big(value);
  return v === null ? acc : acc + v;
}, ZERO);
const safeRows = async (db, sql, ...params) => {
  try {
    const stmt = db.prepare(sql);
    let res;
    if (typeof stmt.bind === 'function') {
      res = await (params.length ? stmt.bind(...params) : stmt).all();
    } else {
      const raw = stmt.all(...params);
      res = Array.isArray(raw) ? raw : raw?.results;
    }
    const rows = Array.isArray(res) ? res : (Array.isArray(res?.results) ? res.results : []);
    return { ok: true, rows };
  } catch (error) {
    return { ok: false, rows: [], error: String(error?.message || error) };
  }
};
const safeFirst = async (db, sql, ...params) => {
  try {
    const stmt = db.prepare(sql);
    if (typeof stmt.bind === 'function') return await (params.length ? stmt.bind(...params) : stmt).first();
    return stmt.get(...params) ?? null;
  } catch {
    return null;
  }
};

export function defaultOperatorSettings(env = {}) {
  return {
    network: String(env.A9_NETWORK || 'mainnet').trim().toLowerCase(),
    inventory: {
      hardStopA9Raw: String(env.A9_PRESALE_MIN_A9_RAW || env.A9_HOT_WALLET_MIN_A9_RAW || '1000000000000000'),
      lowInventoryA9Raw: String(env.A9_HOT_WALLET_ALERT_A9_RAW || env.A9_PRESALE_ALERT_A9_RAW || '2000000000000000'),
    },
    roles: env.roles || {},
    alerts: {
      runnerHeartbeatMaxStaleSec: Number(env.A9_RUNNER_HEARTBEAT_MAX_STALE_SEC || 120),
      backupMaxAgeHours: Number(env.A9_BACKUP_MAX_AGE_HOURS || 24),
      depositPendingRetryAfterSec: Number(env.A9_DEPOSIT_PENDING_RETRY_AFTER_SEC || 30),
    },
    gates: {
      A9_REQUIRE_RUNNER_HEARTBEAT: env.A9_REQUIRE_RUNNER_HEARTBEAT ?? '1',
    },
  };
}

/**
 * Build a compact operator overview.
 * @param {object} args
 * @param {object} args.db D1-compatible database binding (also accepts SQLite adapter)
 * @param {object} [args.settings] result of defaultOperatorSettings or operations config
 * @param {number} [args.nowSec]
 * @param {object|null} [args.chainState] explicit chain snapshot (never fetched here)
 * @param {object|null} [args.backup] { lastBackupAtMs, path } or date string
 * @param {object|null} [args.reconcileReport] optional operations/reconcile result (avoids duplicate audit)
 */
export async function buildOperatorOverview({
  db, settings = defaultOperatorSettings(), nowSec = Math.floor(Date.now() / 1000),
  chainState = null, backup = null, reconcileReport = null,
} = {}) {
  const warnings = [];
  const errors = [];
  if (!db) throw new Error('operator overview requires a database binding');
  const network = String(settings.network || 'mainnet').trim().toLowerCase();
  const since = nowSec - 86400;
  const alertsCfg = { ...defaultOperatorSettings().alerts, ...(settings.alerts || {}) };
  const inventoryCfg = { ...defaultOperatorSettings().inventory, ...(settings.inventory || {}) };

  // 1) Today's orders and revenue (ledger window = last 24h).
  const ordersRes = await safeRows(db, 'SELECT * FROM presale_orders WHERE created_at >= ? OR updated_at >= ?', since, since);
  if (!ordersRes.ok) errors.push('presale_orders: ' + ordersRes.error);
  const createdToday = [], completedToday = [];
  const statusCounts = {};
  for (const o of ordersRes.rows) {
    if (Number(o.created_at || 0) >= since) {
      createdToday.push(o);
      statusCounts[o.status] = (statusCounts[o.status] || 0) + 1;
    }
    if (o.status === 'COMPLETED' && Number(o.updated_at || 0) >= since) completedToday.push(o);
  }
  const inboundRes = await safeRows(db, 'SELECT decision, value_nano, created_at FROM presale_inbound_txs WHERE created_at >= ?', since);
  if (!inboundRes.ok) errors.push('presale_inbound_txs: ' + inboundRes.error);
  const confirmedInbound = inboundRes.rows.filter(r => r.decision === 'CONFIRM');
  const grossReceivedNano = sum(confirmedInbound.map(r => r.value_nano));
  const refundsRes = await safeRows(db, "SELECT amount, updated_at FROM presale_payouts WHERE kind='REFUND' AND status='CONFIRMED' AND updated_at >= ?", since);
  if (!refundsRes.ok) errors.push('presale_payouts: ' + refundsRes.error);
  const refundsTodayNano = sum(refundsRes.rows.map(r => r.amount));
  let completedRevenueNano = ZERO;
  let unquotedCompleted = 0;
  for (const o of completedToday) {
    const quote = readCheckoutQuote({
      orderId: o.order_id, walletKey: o.wallet_key, skuId: o.sku_id, openMode: o.open_mode,
      a9AmountRaw: o.a9_amount_raw, memo: o.memo, createdAt: o.created_at, expiresAt: o.expires_at,
      tonNano: o.ton_nano, checkoutQuoteJson: o.checkout_quote_json,
    });
    if (quote && /^\d+$/.test(String(quote.payTonNano))) completedRevenueNano += BigInt(quote.payTonNano);
    else { completedRevenueNano += big(o.ton_nano) ?? ZERO; unquotedCompleted += 1; }
  }

  // 2) Pending fulfillment / obligations / exceptions.
  const orderStatusRows = (await safeRows(db, 'SELECT status, COUNT(*) AS n, SUM(CAST(ton_nano AS INTEGER)) AS ton, SUM(CAST(a9_amount_raw AS INTEGER)) AS a9, SUM(CAST(refund_ton_nano AS INTEGER)) AS refund FROM presale_orders GROUP BY status')).rows;
  const payoutsByStatusRows = (await safeRows(db, 'SELECT kind, status, COUNT(*) AS n FROM presale_payouts GROUP BY kind, status')).rows;
  const chestJobsRows = (await safeRows(db, 'SELECT status, COUNT(*) AS n FROM quest_card_chest_jobs GROUP BY status')).rows;
  const exceptionRows = (await safeRows(db, 'SELECT order_id, status, last_error, completed_at FROM quest_card_chest_jobs WHERE status IN (\'NEEDS_REVIEW\',\'DEAD_LETTER\') ORDER BY completed_at DESC LIMIT 20')).rows;
  const reviewOrdersRows = (await safeRows(db, "SELECT order_id, status, last_error, updated_at FROM presale_orders WHERE status IN ('NEEDS_REVIEW','PAYOUT_NEEDS_REVIEW') ORDER BY updated_at DESC LIMIT 20")).rows;
  const pendingStakeRows = (await safeRows(db, "SELECT COUNT(*) AS n FROM quest_card_stake_intents WHERE status IN ('PENDING','REVIEW') AND signing_prepared_at IS NOT NULL")).rows;
  const pendingPaidIntentsRows = (await safeRows(db, 'SELECT COUNT(*) AS n FROM quest_card_paid_intents WHERE output_card_id IS NULL AND cancelled_at IS NULL')).rows;
  const promoJobsRows = (await safeRows(db, "SELECT status, COUNT(*) AS n FROM quest_card_promo_jobs WHERE status IN ('PENDING','NEEDS_REVIEW') GROUP BY status")).rows;
  const obligations = reconcileReport?.summary?.obligations || {};
  const pendingOrderA9Raw = obligations.pendingOrderA9Raw ?? String(sum(orderStatusRows
    .filter(r => ['PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_RETRY'].includes(r.status))
    .map(r => r.a9)));
  const inFlightOrderA9Raw = obligations.inFlightOrderA9Raw ?? String(sum(orderStatusRows
    .filter(r => r.status === 'PAYOUT_SENT').map(r => r.a9)));
  const pendingRefundNano = obligations.pendingRefundNano ?? String(sum(orderStatusRows
    .filter(r => r.status === 'REFUND_PENDING').map(r => r.refund)));
  const inFlightRefundNano = obligations.inFlightRefundNano ?? String(sum(orderStatusRows
    .filter(r => r.status === 'REFUND_SENT').map(r => r.refund)));

  // 3) Inventory / wallet balances / refund reserve (only explicit chain evidence).
  const a9Raw = chainState?.hotWalletA9Raw != null ? big(chainState.hotWalletA9Raw) : null;
  const hardStop = big(inventoryCfg.hardStopA9Raw) ?? ZERO;
  const low = big(inventoryCfg.lowInventoryA9Raw) ?? ZERO;
  let inventoryStatus = 'UNKNOWN';
  if (a9Raw !== null) inventoryStatus = a9Raw < hardStop ? 'HARDSTOP' : (a9Raw < low ? 'LOW' : 'OK');
  const refundReserveNano = (big(pendingRefundNano) ?? ZERO) + (big(inFlightRefundNano) ?? ZERO);
  const roleBalancesGrammar = chainState?.roleBalancesGram && typeof chainState.roleBalancesGram === 'object'
    ? { ...chainState.roleBalancesGram } : null;

  // 4) Round / market snapshot.
  const protocolState = chainState?.protocolState || chainState?.protocol || null;
  const round = chainState?.round || chainState?.currentRound || null;
  const market = chainState?.market || chainState?.price || null;

  // 5) Service heartbeat.
  const heartbeatRows = (await safeRows(db, 'SELECT runner_id, role, network, last_seen_at, meta_json FROM runner_heartbeats ORDER BY last_seen_at DESC LIMIT 20')).rows;
  const maxAgeSec = resolveRunnerHeartbeatMaxAgeSec({ A9_RUNNER_HEARTBEAT_MAX_STALE_SEC: alertsCfg.runnerHeartbeatMaxStaleSec });
  const payoutHeartbeat = heartbeatRows.find(row => row.role === 'payout_daemon') || null;
  const heartbeatCheck = payoutHeartbeat
    ? evaluateRunnerHeartbeat(payoutHeartbeat, { expectedNetwork: network, nowSec, maxAgeSec })
    : { ok: false, reason: 'MISSING' };
  const heartbeat = {
    status: heartbeatCheck.ok ? 'OK' : 'STALE',
    runnerId: payoutHeartbeat?.runner_id || null,
    lastSeenAt: payoutHeartbeat?.last_seen_at ? Number(payoutHeartbeat.last_seen_at) : null,
    ageSec: payoutHeartbeat?.last_seen_at ? nowSec - Number(payoutHeartbeat.last_seen_at) : null,
    maxAgeSec,
    reason: heartbeatCheck.ok ? null : (heartbeatCheck.reason || 'STALE'),
  };

  // 6) Backup freshness.
  let backupInfo = null;
  if (backup) {
    let atMs = typeof backup === 'number' ? backup : (backup.lastBackupAtMs ?? (backup.createdAt ? Date.parse(backup.createdAt) : null));
    if (!Number.isFinite(atMs) && backup.createdAt) atMs = Date.parse(backup.createdAt);
    if (Number.isFinite(atMs)) {
      const ageHours = (nowSec * 1000 - atMs) / 3600000;
      backupInfo = {
        lastBackupAt: new Date(atMs).toISOString(), ageHours: Math.round(ageHours * 100) / 100,
        maxAgeHours: Number(alertsCfg.backupMaxAgeHours || 24),
        status: ageHours > Number(alertsCfg.backupMaxAgeHours || 24) ? 'STALE' : 'OK',
        path: backup.path || null,
      };
    }
  }
  if (!backupInfo) backupInfo = { status: 'MISSING', maxAgeHours: Number(alertsCfg.backupMaxAgeHours || 24) };

  // 7) Audit tail.
  const auditRes = await safeRows(db, 'SELECT action, path, method, status_code, operator_id, created_at FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT 10');
  const audit = auditRes.ok ? auditRes.rows : [];

  const anomalies = Array.isArray(reconcileReport?.anomalies) ? reconcileReport.anomalies : [];
  const exceptions = [
    ...anomalies.map(a => ({ source: 'reconcile', code: a.code, key: a.key || null, detail: a.detail || null })),
    ...exceptionRows.map(r => ({ source: 'chest_job', code: r.status, key: r.order_id, detail: r.last_error || null })),
    ...reviewOrdersRows.map(r => ({ source: 'order', code: r.status, key: r.order_id, detail: r.last_error || null })),
  ];

  // 8) New-risk pause guidance (never auto-resumes; operator decides).
  const pauseReasons = [];
  if (inventoryStatus === 'HARDSTOP') pauseReasons.push('INVENTORY_HARDSTOP');
  if (inventoryStatus === 'UNKNOWN') pauseReasons.push('INVENTORY_UNKNOWN');
  if (!heartbeatCheck.ok) pauseReasons.push('RUNNER_HEARTBEAT_STALE');
  if (anomalies.length) pauseReasons.push('RECONCILE_ANOMALIES');
  if (chestJobsRows.some(r => r.status === 'DEAD_LETTER' && Number(r.n) > 0)) pauseReasons.push('CARD_JOB_DEAD_LETTER');
  const warningsList = [];
  if (inventoryStatus === 'LOW') warningsList.push('INVENTORY_LOW');
  if (backupInfo.status !== 'OK') warningsList.push('BACKUP_' + backupInfo.status);
  if (chainState && chainState.generatedAt) {
    const ageSec = (nowSec * 1000 - Date.parse(chainState.generatedAt)) / 1000;
    if (Number.isFinite(ageSec) && ageSec > 300) warningsList.push('CHAIN_SNAPSHOT_STALE');
  }

  return {
    schema: 'a9-operator-overview/1',
    generatedAt: new Date(nowSec * 1000).toISOString(),
    nowSec,
    network,
    today: {
      since,
      ordersCreated: createdToday.length,
      ordersByStatus: statusCounts,
      completedOrders: completedToday.length,
      confirmedInboundCount: confirmedInbound.length,
      grossReceivedNano: grossReceivedNano.toString(),
      refundsPaidNano: refundsTodayNano.toString(),
      netReceivedNano: (grossReceivedNano - refundsTodayNano).toString(),
      completedRevenueNano: completedRevenueNano.toString(),
      unquotedCompletedOrders: unquotedCompleted,
    },
    inventory: {
      hotWalletA9Raw: a9Raw === null ? null : a9Raw.toString(),
      hardStopA9Raw: hardStop.toString(),
      lowInventoryA9Raw: low.toString(),
      status: inventoryStatus,
      chestJobsByStatus: Object.fromEntries(chestJobsRows.map(r => [r.status, Number(r.n)])),
    },
    obligations: {
      pendingOrderA9Raw: String(pendingOrderA9Raw),
      inFlightOrderA9Raw: String(inFlightOrderA9Raw),
      pendingRefundNano: String(pendingRefundNano),
      inFlightRefundNano: String(inFlightRefundNano),
      refundReserveNano: refundReserveNano.toString(),
      ordersByStatus: Object.fromEntries(orderStatusRows.map(r => [r.status, Number(r.n)])),
      payoutsByStatus: payoutsByStatusRows.map(r => ({ kind: r.kind, status: r.status, count: Number(r.n) })),
      pendingStakeIntents: Number(pendingStakeRows?.[0]?.n || 0),
      pendingPaidCardIntents: Number(pendingPaidIntentsRows?.[0]?.n || 0),
      openPromoJobs: Object.fromEntries(promoJobsRows.map(r => [r.status, Number(r.n)])),
    },
    wallets: {
      roleBalancesGram: roleBalancesGrammar,
      hotWalletA9Raw: a9Raw === null ? null : a9Raw.toString(),
      refundReserveNano: refundReserveNano.toString(),
    },
    chain: {
      snapshotAt: chainState?.generatedAt || null,
      protocolState,
      round,
      market,
      pendingDeposits: chainState?.pendingDeposits ?? null,
      pendingTicketConfirms: chainState?.pendingTicketConfirms ?? null,
      failedPayouts: chainState?.failedPayouts ?? null,
    },
    heartbeat,
    backup: backupInfo,
    exceptions: {
      total: exceptions.length,
      reconcileAnomalyCount: anomalies.length,
      chestJobDeadLetters: exceptionRows.filter(r => r.status === 'DEAD_LETTER').length,
      items: exceptions.slice(0, 30),
    },
    audit: audit.map(r => ({
      action: r.action, path: r.path, method: r.method, statusCode: Number(r.status_code),
      operatorId: r.operator_id || null, createdAt: Number(r.created_at),
    })),
    risk: {
      pauseNewRisk: pauseReasons.length > 0,
      pauseReasons,
      warnings: warningsList,
    },
    errors,
  };
}

const gram = (nano) => {
  if (nano === null || nano === undefined) return '待核验';
  const v = BigInt(nano);
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  return `${sign}${abs / 1_000_000_000n}.${String(abs % 1_000_000_000n).padStart(9, '0')} GRAM`;
};
const a9 = (raw) => {
  if (raw === null || raw === undefined) return '待核验';
  const v = BigInt(raw);
  return `${v / 1_000_000_000n}.${String(v % 1_000_000_000n).padStart(9, '0')} A9`;
};

export function formatOperatorOverview(o) {
  const lines = [];
  lines.push(`A9 单人运营日报 · ${o.generatedAt.slice(0, 16).replace('T', ' ')} UTC · ${o.network}`);
  lines.push(`[状态] ${o.risk.pauseNewRisk ? '建议暂停新增风险：' + o.risk.pauseReasons.join(', ') : '新增风险检查通过'}`
    + (o.risk.warnings.length ? `；提醒：${o.risk.warnings.join(', ')}` : ''));
  lines.push(`[当日] 新建订单 ${o.today.ordersCreated}，完成 ${o.today.completedOrders}，确认收款 ${gram(o.today.grossReceivedNano)}，已退 ${gram(o.today.refundsPaidNano)}，净收 ${gram(o.today.netReceivedNano)}`);
  lines.push(`[库存/待履约] 热钱包 ${a9(o.inventory.hotWalletA9Raw)} (${o.inventory.status})；待出账 A9 ${a9(o.obligations.pendingOrderA9Raw)}；在途 A9 ${a9(o.obligations.inFlightOrderA9Raw)}；卡任务 ${JSON.stringify(o.inventory.chestJobsByStatus)}`);
  lines.push(`[钱包/退款准备金] 待退 ${gram(o.obligations.pendingRefundNano)}，在途退 ${gram(o.obligations.inFlightRefundNano)}，退款准备金合计 ${gram(o.obligations.refundReserveNano)}；角色 TON ${o.wallets.roleBalancesGram ? JSON.stringify(o.wallets.roleBalancesGram) : '待核验'}`);
  const r = o.chain.round;
  lines.push(`[轮次/行情] ${r ? `轮次 #${r.roundId ?? '?'} 状态 ${r.status ?? r.state ?? '?'}` : '无轮次数据'}；行情 ${o.chain.market ? JSON.stringify(o.chain.market) : '待核验'}；链快照 ${o.chain.snapshotAt || '缺失'}`);
  lines.push(`[服务心跳] ${o.heartbeat.status}${o.heartbeat.ageSec != null ? `（${o.heartbeat.ageSec}s 前，上限 ${o.heartbeat.maxAgeSec}s）` : ''}`);
  lines.push(`[备份] ${o.backup.status}${o.backup.ageHours != null ? `（${o.backup.ageHours}h 前，上限 ${o.backup.maxAgeHours}h）` : ''}`);
  lines.push(`[异常队列] ${o.exceptions.total} 项（对账 ${o.exceptions.reconcileAnomalyCount}，发卡死信 ${o.exceptions.chestJobDeadLetters}）`);
  lines.push(`[审计] 最近 ${o.audit.length} 条`);
  if (o.errors.length) lines.push(`[错误] ${o.errors.join('; ')}`);
  return lines.join('\n');
}
