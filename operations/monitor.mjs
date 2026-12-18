#!/usr/bin/env node
// A9 监控/告警：离线可测的单人运营哨兵。全部输入来自本地文件/本地库；只有显式 --send 才发 Webhook。
// 告警去重写入 --state；同一告警冷却期内不重复发送，恢复时发送一次已恢复通知。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { openReadOnly } from './lib/db.mjs';
import { evaluateRunnerHeartbeat, resolveRunnerHeartbeatMaxAgeSec } from '../backend/src/readiness.mjs';
import { reconcile } from './reconcile.mjs';

const gwei = (v) => BigInt(v);

export function evaluateMonitor({ cfg, db, chainState, lastBackupAtMs, nowMs }) {
  const alerts = [];
  const push = (key, severity, title, detail) => alerts.push({ key, severity, title, detail });
  const alertsCfg = cfg.alerts || {};
  const nowSec = Math.floor(nowMs / 1000);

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
      if (pending && (BigInt(pending.pendingOrderA9Raw) > 0n || BigInt(pending.pendingRefundNano) > 0n || BigInt(pending.inFlightOrderA9Raw) > 0n || BigInt(pending.inFlightRefundNano) > 0n)) {
        push('obligations:info', 'info', '待履约与在途', `待出账订单 A9 ${pending.pendingOrderA9Raw} raw；待退 GRAM ${pending.pendingRefundNano} nano；在途 GRAM ${pending.inFlightRefundNano} nano`);
      }
    } catch (error) { push('reconcile:error', 'critical', '对账执行失败', String(error.message || error)); }
  }

  // 2. Chain/inventory snapshot (produced by the chain reader; optional in offline drills).
  if (chainState) {
    const inv = cfg.inventory || {};
    const a9 = chainState.hotWalletA9Raw != null ? gwei(chainState.hotWalletA9Raw) : null;
    if (a9 !== null) {
      if (a9 < gwei(inv.hardStopA9Raw || '0')) push('inventory:hardstop', 'critical', '库存低于硬停线', `热钱包 A9 库存 ${a9} raw < ${inv.hardStopA9Raw}：立即停止新增付费箱订单`);
      else if (a9 < gwei(inv.lowInventoryA9Raw || '0')) push('inventory:low', 'warn', '库存偏低', `热钱包 A9 库存 ${a9} raw < ${inv.lowInventoryA9Raw}：从 treasury 补库存`);
    }
    for (const [role, gram] of Object.entries(chainState.roleBalancesGram || {})) {
      const threshold = Number(cfg.roles?.[role]?.alertBelowGram ?? 0);
      if (threshold > 0 && Number(gram) < threshold) {
        push(`ton:${role}`, 'warn', `${role} TON 余额偏低`, `${role} 余额 ${gram} GRAM < 告警线 ${threshold} GRAM，请及时充值以免冻结`);
      }
    }
    if (Number(chainState.pendingDeposits || 0) > 0) {
      const age = Number(chainState.pendingDepositsOldestAgeSec ?? 0);
      const stuck = age > Number(alertsCfg.depositPendingRetryAfterSec || 30);
      push('chain:depositPending', stuck ? 'critical' : 'warn', '存在未确认入金', `pendingDeposits=${chainState.pendingDeposits} 最旧 ${age}s：${stuck ? '用 RetryDepositAck 重试，阻塞结算/中止' : '观察'}`);
    }
    if (Number(chainState.pendingTicketConfirms || 0) > 0) {
      push('chain:ticketConfirmPending', 'warn', '存在未确认票据操作', `pendingTicketConfirms=${chainState.pendingTicketConfirms}：用 RetryTicketConfirm 重试（queryId 取 getter）`);
    }
    if (Number(chainState.failedPayouts || 0) > 0 || (gwei(chainState.pendingTeamReleaseRaw || '0') > 0n) || (gwei(chainState.pendingBurnRaw || '0') > 0n)) {
      push('chain:failedPayouts', 'warn', '链上失败出账/滞留待重试', `failedPayouts=${chainState.failedPayouts || 0}, pendingTeamReleaseRaw=${chainState.pendingTeamReleaseRaw || 0}, pendingBurnRaw=${chainState.pendingBurnRaw || 0}`);
    }
    const snapAge = chainState.generatedAt ? (nowMs - Date.parse(chainState.generatedAt)) / 1000 : 0;
    if (snapAge > 300) push('chain:stale', 'warn', '链上快照过期', `快照 ${Math.round(snapAge)}s 前生成，行情/状态可能过期，禁止据此开轮或结算`);
  }

  // 3. Backup freshness.
  if (lastBackupAtMs != null) {
    const ageH = (nowMs - lastBackupAtMs) / 3600000;
    if (ageH > Number(alertsCfg.backupMaxAgeHours || 24)) {
      push('backup:stale', 'warn', '备份过期', `最近备份在 ${ageH.toFixed(1)} 小时前（上限 ${alertsCfg.backupMaxAgeHours}h），先备份再继续`);
    }
  } else {
    push('backup:missing', 'warn', '未发现备份', '未提供最近备份时间：请按 operations 手册执行备份');
  }
  return alerts;
}

export function dedupeAlerts({ alerts, state = {}, nowMs, cooldownSec = 3600 }) {
  const next = { alerts: { ...(state.alerts || {}) }, updatedAt: new Date(nowMs).toISOString() };
  const toSend = [];
  const suppressed = [];
  const activeKeys = new Set(alerts.map(a => a.key));
  for (const alert of alerts) {
    const prev = next.alerts[alert.key];
    const lastSentAt = prev?.lastSentAt ? Date.parse(prev.lastSentAt) : 0;
    if (prev && nowMs - lastSentAt < cooldownSec * 1000 && prev.fingerprint === alert.detail) {
      suppressed.push(alert.key);
    } else {
      toSend.push(alert);
      next.alerts[alert.key] = { lastSentAt: new Date(nowMs).toISOString(), fingerprint: alert.detail, severity: alert.severity };
    }
  }
  // Recovery notices for alerts that disappeared.
  const resolved = [];
  for (const key of Object.keys(next.alerts)) {
    if (!activeKeys.has(key)) {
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
      method: 'POST', headers: { 'content-type': 'application/json' },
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
  if (dbPath) db = openReadOnly(resolve(dbPath));
  let chainState = null;
  if (chainStatePath) chainState = JSON.parse(await readFile(resolve(chainStatePath), 'utf8'));
  let lastBackupAtMs = null;
  if (backupPath) {
    try {
      const resolved = resolve(backupPath);
      const meta = resolved.endsWith('.json') ? JSON.parse(await readFile(resolved, 'utf8')) : JSON.parse(await readFile(resolve(resolved, 'metadata.json'), 'utf8'));
      lastBackupAtMs = Date.parse(meta.createdAt);
    } catch { lastBackupAtMs = null; }
  }
  const alerts = evaluateMonitor({ cfg, db, chainState, lastBackupAtMs, nowMs });
  if (db) db.close();
  let state = {};
  if (statePath) { try { state = JSON.parse(await readFile(resolve(statePath), 'utf8')); } catch { state = {}; } }
  const dd = dedupeAlerts({ alerts, state, nowMs, cooldownSec: cooldownSec ?? 3600 });
  const payload = {
    text: dd.toSend.map(a => `[${a.severity}] ${a.title}: ${a.detail}`).join('\n') || 'A9 无新告警',
    alerts: dd.toSend,
    suppressed: dd.suppressed,
    resolved: dd.resolved,
  };
  let delivery = { sent: false, reason: 'dry-run' };
  if (send && dd.toSend.length) {
    delivery = await notify(webhookUrl, payload);
    if (!delivery.sent) {
      // Failed webhook must not consume the alert: restore lastSentAt so the next tick retries.
      for (const a of dd.toSend) {
        if (state.alerts?.[a.key]) dd.state.alerts[a.key] = state.alerts[a.key];
        else delete dd.state.alerts[a.key];
      }
    }
  }
  if (statePath) {
    await mkdir(dirname(resolve(statePath)), { recursive: true });
    await writeFile(resolve(statePath), JSON.stringify(dd.state, null, 2) + '\n');
  }
  return { ok: true, active: alerts, toSend: dd.toSend, suppressed: dd.suppressed, resolved: dd.resolved, delivery };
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
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.toSend.length ? `待发送告警 ${report.toSend.length} 条` : '无新告警');
    for (const a of report.toSend) console.log(`  [${a.severity}] ${a.title} — ${a.detail}`);
    for (const r of report.resolved) console.log(`  resolved: ${r}`);
    if (report.delivery?.reason) console.log('  投递:', JSON.stringify(report.delivery));
  }
}
