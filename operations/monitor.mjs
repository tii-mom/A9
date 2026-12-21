#!/usr/bin/env node
// A9 监控/告警：离线可测的单人运营哨兵。全部输入来自本地文件/本地库；只有显式 --send 才发 Webhook。
// 告警去重写入 --state；同一告警冷却期内不重复发送，恢复时发送一次已恢复通知。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDecimalUnits } from '../backend/src/money.mjs';
import { loadConfig } from './lib/config.mjs';
import { openReadOnly } from './lib/db.mjs';
import { evaluateRunnerHeartbeat, resolveRunnerHeartbeatMaxAgeSec } from '../backend/src/readiness.mjs';
import { assessInventory, refundCoverage } from '../backend/src/operator-overview.mjs';
import { computeRefundReserve, formatGramNano } from '../backend/src/refund-reserve.mjs';
import { reconcile } from './reconcile.mjs';

function unsigned(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
  if (!/^(0|[1-9]\d{0,38})$/.test(String(value))) return null;
  const n = BigInt(value);
  return n < (1n << 128n) ? n : null;
}

function payoutSignals(chain) {
  return ['failedPayouts', 'pendingTeamReleaseRaw', 'pendingBurnRaw'].map(field => unsigned(chain?.[field]));
}

export function evaluateMonitor(input) {
  return inspectMonitor(input).alerts;
}

function inspectMonitor({ cfg, db, chainState, lastBackupAtMs, nowMs }) {
  const alerts = [];
  const push = (key, severity, title, detail) => alerts.push({ key, severity, title, detail });
  const alertsCfg = cfg.alerts || {};
  const nowSec = Math.floor(nowMs / 1000);
  let obligations = null;
  let obligationsComplete = false;
  let cardLiability = null;
  let reportReserve = null;

  // 1. Runner heartbeat (any runner row older than max stale blocks new risk upstream).
  if (db) {
    try {
      const maxAgeSec = resolveRunnerHeartbeatMaxAgeSec({ A9_RUNNER_HEARTBEAT_MAX_STALE_SEC: alertsCfg.runnerHeartbeatMaxStaleSec });
      const rows = db.prepare('SELECT role, network, last_seen_at, meta_json FROM runner_heartbeats WHERE network = ? AND role = ?')
        .all(cfg.network, 'payout_daemon');
      if (!rows.some(row => evaluateRunnerHeartbeat(row, { expectedNetwork: cfg.network, nowSec, maxAgeSec }).ok)) {
        push('runner:heartbeat', 'critical', '发货程序不可用',
          `未找到 ${cfg.network} 最近 ${maxAgeSec} 秒的有效实盘心跳。暂停新单，检查 Mac 进程和未结订单`);
      }
    } catch (error) { push('db:heartbeat', 'critical', '心跳表不可读', String(error.message || error)); }
    try {
      const report = reconcile(db, { nowMs, network: cfg.network, stuckSec: Number(alertsCfg.stuckPayoutAfterSec || 900) });
      if (report.schemaIncomplete?.length) push('db:schema', 'critical', '数据库缺表', report.schemaIncomplete.join(','));
      if (report.anomalies.length) {
        const codes = [...new Set(report.anomalies.map(a => a.code))].sort().join(', ');
        push('reconcile:anomalies', 'critical', '对账异常', `${report.anomalies.length} 项异常：${codes}`);
      }
      const pending = report.summary?.obligations;
      obligations = pending;
      cardLiability = report.summary?.cardLiability || null;
      reportReserve = report.summary?.reserve || null;
      obligationsComplete = report.ok && ['pendingOrderA9Raw','inFlightOrderA9Raw','pendingRefundNano','inFlightRefundNano',
        'pendingRefundCount','inFlightRefundCount','pendingOrderCount','inFlightOrderCount']
        .every(k => unsigned(pending?.[k]) !== null);
      if (pending && (BigInt(pending.pendingOrderA9Raw) > 0n || BigInt(pending.pendingRefundNano) > 0n || BigInt(pending.inFlightOrderA9Raw) > 0n || BigInt(pending.inFlightRefundNano) > 0n)) {
        push('obligations:info', 'info', '待履约与在途', `待出账订单 A9 ${pending.pendingOrderA9Raw} raw；待退 GRAM ${pending.pendingRefundNano} nano；在途 GRAM ${pending.inFlightRefundNano} nano`);
      }
      if (cardLiability?.status === 'ACTION_REQUIRED') {
        const c = cardLiability.counts || {};
        push('card:liability', 'warn', '卡类 A9 责任待处置',
          `市场待处置 ${c.marketOpen ?? '?'}（部分付款 ${c.marketPartialPayment ?? '?'}，退款核对 ${c.marketRefundReview ?? '?'}，REFUND_QUEUE ${c.marketRefundQueueUnresolved ?? '?'}）；付费卡单复核 ${c.paidIntentReview ?? '?'}、过期未核验 ${c.paidIntentOverdue ?? '?'}；锁仓 REVIEW ${c.stakeReview ?? '?'}；A9 在险 ${cardLiability.a9AtRiskRaw} raw；未纳入统一 GRAM 准备金；仅人工处置，默认卡类开关关闭`);
      } else if (cardLiability?.status === 'UNKNOWN') {
        // A completely absent card schema is a legacy/minimal ledger (nothing
        // to account); a partial schema or malformed amounts is not healthy.
        const missing = cardLiability.missingTables || [];
        if (missing.length === 0 || missing.length < 4) {
          push('card:liability', 'critical', '卡类 A9 责任无法核算', `卡表/字段异常（${missing.join(',') || '金额字段非法'}），按未知处理；保持卡类开关关闭`);
        }
      }
    } catch (error) { push('reconcile:error', 'critical', '对账执行失败', String(error.message || error)); }
  }

  // 2. Chain/inventory snapshot (produced by the chain reader; optional in offline drills).
  if (chainState) {
    const inv = cfg.inventory || {};
    const inventory = assessInventory(chainState, cfg.network, nowMs, inv, obligations);
    if (inventory.issue) {
      push('chain:stale', 'critical', '无法核验链快照', inventory.issue + '，禁止据此开轮或结算');
    } else if (inventory.status === 'UNKNOWN') {
      push('inventory:unknown', 'critical', '库存待核验', '余额或待履约记录不完整，暂停新单');
    }
    // Even without the ledger, a gross balance below the hard stop is unsafe.
    // A gross balance above the stop can never prove recovery.
    const a9 = inventory.availableA9Raw === null ? unsigned(inventory.hotWalletA9Raw) : BigInt(inventory.availableA9Raw);
    const hardStop = unsigned(inv.hardStopA9Raw);
    const low = unsigned(inv.lowInventoryA9Raw);
    if (a9 !== null && hardStop !== null && low !== null) {
      const basis = inventory.availableA9Raw === null ? '未扣待履约与在途的' : '扣除待履约与在途后';
      if (a9 < hardStop) push('inventory:hardstop', 'critical', '库存低于硬停线', `${basis} A9 库存 ${a9} raw < ${inv.hardStopA9Raw}：立即停止新增付费箱订单`);
      else if (a9 < low) push('inventory:low', 'warn', '库存偏低', `${basis} A9 库存 ${a9} raw < ${inv.lowInventoryA9Raw}：从 treasury 补库存`);
    }
    for (const [role, gram] of Object.entries(inventory.issue ? {} : chainState.roleBalancesGram || {})) {
      const threshold = cfg.roles?.[role]?.alertBelowGram ?? 0;
      let short;
      try { short = parseDecimalUnits(gram) < parseDecimalUnits(threshold); }
      catch {
        push(`ton:${role}`, 'critical', `${role} GRAM 余额待核验`, '余额或阈值格式错误');
        continue;
      }
      if (short) {
        push(`ton:${role}`, 'warn', `${role} GRAM 余额偏低`, `${role} 余额 ${gram} GRAM < 告警线 ${threshold} GRAM，请及时充值以免冻结`);
      }
    }
    if (obligations?.pendingRefundNano != null && !inventory.issue) {
      // D-03 total reserve: refund principal + refund gas + pending delivery
      // gas + unconfirmed-broadcast spend + safety buffer. Live chain snapshot
      // balance wins; if absent, fall back to the fresh heartbeat reserve.
      let hotGram = null;
      try { hotGram = parseDecimalUnits(chainState.roleBalancesGram?.presaleHotWallet).toString(); } catch { hotGram = null; }
      let reserve = null;
      if (hotGram !== null) reserve = computeRefundReserve({ obligations, hotGramNano: hotGram, env: process.env });
      else if (reportReserve?.hotWalletGramNano != null) reserve = reportReserve;
      if (reserve && (reserve.status === 'SHORTFALL' || reserve.status === 'GAS_FLOOR_LOW' || reserve.status === 'UNKNOWN')) {
        push('refund:reserve', 'critical', '退款准备金不足/待核验',
          `所需总储备 ${formatGramNano(reserve.requiredTotalGramNano)}（待退本金 ${formatGramNano(reserve.refundPrincipalNano)} + 退款gas ${formatGramNano(reserve.refundGasReserveNano)} + 待履约发货gas ${formatGramNano(reserve.fulfillmentGasReserveNano)} + 已广播未确认支出 ${formatGramNano(reserve.unconfirmedSpendNano)} + buffer ${formatGramNano(reserve.safetyBufferNano)}）；hot ${formatGramNano(reserve.hotWalletGramNano)}；缺口 ${formatGramNano(reserve.gapGramNano)}；建议补足 ${formatGramNano(reserve.suggestedTopUpGramNano)}；${reserve.status}，暂停新单`);
      }
    }
    if (!inventory.issue && Number(chainState.pendingDeposits || 0) > 0) {
      const age = Number(chainState.pendingDepositsOldestAgeSec ?? 0);
      const stuck = age > Number(alertsCfg.depositPendingRetryAfterSec || 30);
      push('chain:depositPending', stuck ? 'critical' : 'warn', '存在未确认入金', `pendingDeposits=${chainState.pendingDeposits} 最旧 ${age}s：${stuck ? '用 RetryDepositAck 重试，阻塞结算/中止' : '观察'}`);
    }
    if (!inventory.issue && Number(chainState.pendingTicketConfirms || 0) > 0) {
      push('chain:ticketConfirmPending', 'warn', '存在未确认票据操作', `pendingTicketConfirms=${chainState.pendingTicketConfirms}：用 RetryTicketConfirm 重试（queryId 取 getter）`);
    }
    const signals = payoutSignals(chainState);
    if (!inventory.issue && signals.some(n => n > 0n)) {
      const [failed, team, burn] = signals.map(n => n ?? '待核验');
      push('chain:failedPayouts', 'warn', '链上失败出账/滞留待重试', `failedPayouts=${failed}, pendingTeamReleaseRaw=${team}, pendingBurnRaw=${burn}`);
    }
  }

  // 3. Backup freshness.
  if (Number.isFinite(lastBackupAtMs) && lastBackupAtMs <= nowMs + 999) {
    const ageH = (nowMs - lastBackupAtMs) / 3600000;
    if (ageH > Number(alertsCfg.backupMaxAgeHours || 24)) {
      push('backup:stale', 'warn', '备份过期', `最近备份在 ${ageH.toFixed(1)} 小时前（上限 ${alertsCfg.backupMaxAgeHours}h），先备份再继续`);
    }
  } else {
    push('backup:missing', 'warn', '未发现备份', '未提供最近备份时间：请按 operations 手册执行备份');
  }
  return { alerts, obligationsComplete };
}

export function dedupeAlerts({ alerts, state = {}, nowMs, cooldownSec = 3600, canResolve = () => true }) {
  const next = { alerts: { ...(state.alerts || {}) }, updatedAt: new Date(nowMs).toISOString() };
  const toSend = [];
  const suppressed = [];
  const activeKeys = new Set(alerts.map(a => a.key));
  for (const alert of alerts) {
    const prev = next.alerts[alert.key];
    const lastSentAt = prev?.lastSentAt ? Date.parse(prev.lastSentAt) : 0;
    // A new age every tick is not a new incident. Escalations always bypass cooldown.
    const fingerprint = ['chain:depositPending','backup:stale'].includes(alert.key) ? alert.title : alert.detail;
    if (prev && nowMs >= lastSentAt && nowMs - lastSentAt < cooldownSec * 1000 &&
        prev.severity === alert.severity && prev.fingerprint === fingerprint) {
      suppressed.push(alert.key);
    } else {
      toSend.push(alert);
      next.alerts[alert.key] = { lastSentAt: new Date(nowMs).toISOString(), fingerprint, severity: alert.severity };
    }
  }
  // Recovery notices for alerts that disappeared.
  const resolved = [];
  for (const key of Object.keys(next.alerts)) {
    if (!activeKeys.has(key) && canResolve(key)) {
      resolved.push(key);
      delete next.alerts[key];
    }
  }
  return { toSend, suppressed, resolved, state: next };
}

export async function notify(webhookUrl, payload) {
  if (!webhookUrl) return { sent: false, reason: 'no-webhook' };
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(5000),
    });
    return { sent: res.ok, status: res.status };
  } catch (error) {
    return { sent: false, error: String(error.message || error) };
  }
}

export async function runMonitor({ configPath, dbPath, chainStatePath, backupPath, statePath, webhookUrl, send = false, nowMs = Date.now(), cooldownSec }) {
  const cfg = await loadConfig(configPath);
  let db = null;
  let chainState = null;
  if (chainStatePath) {
    try { chainState = JSON.parse(await readFile(resolve(chainStatePath), 'utf8')); }
    catch { chainState = null; }
  }
  let lastBackupAtMs = null;
  if (backupPath) {
    try {
      const resolved = resolve(backupPath);
      const meta = resolved.endsWith('.json') ? JSON.parse(await readFile(resolved, 'utf8')) : JSON.parse(await readFile(resolve(resolved, 'metadata.json'), 'utf8'));
      lastBackupAtMs = Date.parse(meta.createdAt);
    } catch { lastBackupAtMs = null; }
  }
  let alerts, obligationsComplete;
  try {
    if (dbPath) {
      try {
        db = openReadOnly(resolve(dbPath));
        db.exec('BEGIN');
      } catch {
        db?.close();
        db = null;
      }
    }
    ({ alerts, obligationsComplete } = inspectMonitor({ cfg, db, chainState, lastBackupAtMs, nowMs }));
    if (dbPath && !db) alerts.push({ key: 'db:offline', severity: 'critical', title: '数据库不可用', detail: '无法核验对账和心跳，暂停新单' });
    if (chainStatePath && !chainState) alerts.push({ key: 'chain:stale', severity: 'critical', title: '快照读取失败', detail: '无法核验库存与链上状态，暂停新单' });
  } finally { db?.close(); }
  let state = {};
  if (statePath) { try { state = JSON.parse(await readFile(resolve(statePath), 'utf8')); } catch { state = {}; } }
  // Missing evidence cannot resolve earlier alerts, including when a partial
  // offline check shares its state file with the scheduled full check.
  const dbOK = !!db && !alerts.some(a => /^(db:|reconcile:error)/.test(a.key));
  const chainOK = !!chainState && !alerts.some(a => a.key === 'chain:stale');
  const canResolve = key => {
    if (key.startsWith('backup:')) return Number.isFinite(lastBackupAtMs);
    if (key.startsWith('inventory:') || key.startsWith('refund:')) {
      return chainOK && dbOK && obligationsComplete && !alerts.some(a => a.key === 'inventory:unknown');
    }
    if (key.startsWith('ton:')) return chainOK && chainState.roleBalancesGram?.[key.slice(4)] != null;
    if (key === 'chain:depositPending') return chainOK && unsigned(chainState.pendingDeposits) === 0n;
    if (key === 'chain:ticketConfirmPending') return chainOK && unsigned(chainState.pendingTicketConfirms) === 0n;
    if (key === 'chain:failedPayouts') return chainOK && payoutSignals(chainState).every(n => n === 0n);
    if (key.startsWith('chain:')) return chainOK;
    return dbOK;
  };
  const dd = dedupeAlerts({ alerts, state, nowMs, cooldownSec: cooldownSec ?? 3600, canResolve });
  const payload = {
    text: [...dd.toSend.map(a => `[${a.severity}] ${a.title} · ${a.detail}`),
      ...dd.resolved.map(key => `[恢复] ${key}`)].join('\n') || 'A9 无新告警',
    alerts: dd.toSend,
    suppressed: dd.suppressed,
    resolved: dd.resolved,
  };
  const needed = dd.toSend.length > 0 || dd.resolved.length > 0;
  const delivery = send && needed
    ? await notify(webhookUrl, payload)
    : { sent: false, reason: send ? 'no-changes' : 'dry-run' };
  // Dry-run, suppression and failed delivery cannot consume an alert or a recovery.
  if (delivery.sent && statePath) {
    await mkdir(dirname(resolve(statePath)), { recursive: true });
    await writeFile(resolve(statePath), JSON.stringify(dd.state, null, 2) + '\n', { mode: 0o600 });
  }
  return { ok: !send || !needed || delivery.sent, active: alerts, toSend: dd.toSend, suppressed: dd.suppressed, resolved: dd.resolved, delivery };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback = null) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; };
  const report = await runMonitor({
    configPath: arg('--config', resolve(import.meta.dirname, 'config/mainnet.example.json')),
    dbPath: arg('--db'),
    chainStatePath: arg('--chain-state'),
    backupPath: arg('--last-backup'),
    statePath: arg('--state'),
    webhookUrl: arg('--webhook', process.env.A9_ALERT_WEBHOOK_URL || null),
    send: process.argv.includes('--send'),
    nowMs: arg('--now') ? Number(arg('--now')) : Date.now(),
    cooldownSec: arg('--cooldown-sec') ? Number(arg('--cooldown-sec')) : undefined,
  });
  if (!report.ok) process.exitCode = 1;
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.toSend.length ? `待发送告警 ${report.toSend.length} 条` : '无新告警');
    for (const a of report.toSend) console.log(`  [${a.severity}] ${a.title} — ${a.detail}`);
    for (const r of report.resolved) console.log(`  resolved: ${r}`);
    if (report.delivery?.reason || !report.ok) console.log('  投递:', JSON.stringify(report.delivery));
  }
}
