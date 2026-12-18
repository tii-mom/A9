#!/usr/bin/env node
// A9 单人运营日报：汇总本地账本/链快照/备份状态，生成简洁中文日报；
// 只有显式 --send 才发送 Telegram 或 Webhook。离线可用模拟接收端测试。
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { openReadOnly } from './lib/db.mjs';
import { reconcile } from './reconcile.mjs';
import { buildOperatorOverview, formatOperatorOverview } from '../backend/src/operator-overview.mjs';

export async function collectDailyReport({
  configPath, dbPath, chainStatePath = null, backupPath = null, nowMs = Date.now(), network = null,
} = {}) {
  const cfg = await loadConfig(resolve(configPath));
  if (!['mainnet','testnet'].includes(cfg.network) || (network && network !== cfg.network)) {
    throw new Error('REPORT_NETWORK_MISMATCH');
  }
  const db = openReadOnly(resolve(dbPath));
  let report;
  let overview;
  try {
    db.exec('BEGIN'); // reconciliation and dashboard must see a single ledger snapshot
    if (chainStatePath) {
      try { report = JSON.parse(await readFile(resolve(chainStatePath), 'utf8')); }
      catch { report = null; }
    }
    let backup = null;
    if (backupPath) {
      try {
        const resolved = resolve(backupPath);
        backup = resolved.endsWith('.json')
          ? JSON.parse(await readFile(resolved, 'utf8'))
          : JSON.parse(await readFile(resolve(resolved, 'metadata.json'), 'utf8'));
        backup = { ...backup, path: resolved };
      } catch { backup = null; }
    }
    const nowSec = Math.floor(nowMs / 1000);
    const reconcileReport = reconcile(db, { nowMs, network: network || cfg.network,
      stuckSec: Number(cfg.alerts?.stuckPayoutAfterSec || 900) });
    overview = await buildOperatorOverview({
      db, settings: cfg, nowSec, chainState: report, backup, reconcileReport,
    });
  } finally {
    db.close(); // release the read transaction
  }
  return { overview, text: formatOperatorOverview(overview) };
}

export async function sendDailyReport({ text, overview = null, webhookUrl = null, telegram = null,
  fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const doFetch = fetchImpl === globalThis.fetch && typeof globalThis.fetch === 'function'
    ? (...args) => globalThis.fetch(...args) : fetchImpl;
  if (telegram?.token && telegram?.chatId) {
    const apiBase = String(telegram.apiBase || 'https://api.telegram.org').replace(/\/+$/, '');
    const url = `${apiBase}/bot${encodeURIComponent(telegram.token)}/sendMessage`;
    const res = await doFetch(url, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: String(telegram.chatId), text: String(text).slice(0, 4096),
        disable_web_page_preview: true }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch(() => null);
    const ok = res.ok && body?.ok === true;
    return { sent: ok, channel: 'telegram', status: res.status,
      ...(ok ? {} : { error: body?.description || `telegram HTTP ${res.status}` }) };
  }
  if (webhookUrl) {
    const res = await doFetch(webhookUrl, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, overview }), signal: AbortSignal.timeout(timeoutMs),
    });
    return { sent: res.ok, channel: 'webhook', status: res.status };
  }
  return { sent: false, channel: null, reason: 'dry-run' };
}

export async function runDailyReport({
  configPath, dbPath, chainStatePath = null, backupPath = null, nowMs = Date.now(),
  send = false, webhookUrl = null, telegram = null, fetchImpl = globalThis.fetch, network = null,
} = {}) {
  const { overview, text } = await collectDailyReport({ configPath, dbPath, chainStatePath, backupPath, nowMs, network });
  const delivery = send
    ? await sendDailyReport({ text, overview, webhookUrl, telegram, fetchImpl })
    : { sent: false, channel: null, reason: 'dry-run' };
  return { ok: !send || delivery.sent, overview, text, delivery };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback = null) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; };
  const configPath = arg('--config', resolve(import.meta.dirname, 'config/mainnet.example.json'));
  const dbPath = arg('--db');
  if (!dbPath) { console.error('usage: node operations/daily-report.mjs --db <sqlite> [--config cfg] [--chain-state file] [--last-backup dir] [--send --webhook url | --telegram-chat-id id] [--json]'); process.exit(2); }
  const result = await runDailyReport({
    configPath, dbPath, chainStatePath: arg('--chain-state'), backupPath: arg('--last-backup'),
    nowMs: arg('--now') ? Number(arg('--now')) : Date.now(),
    send: process.argv.includes('--send'),
    webhookUrl: arg('--webhook', process.env.A9_DAILY_REPORT_WEBHOOK_URL || null),
    telegram: arg('--telegram-chat-id') ? {
      token: process.env.A9_REPORT_BOT_TOKEN || process.env.A9_BOT_TOKEN || '',
      chatId: arg('--telegram-chat-id'), apiBase: process.env.A9_TELEGRAM_API_BASE || 'https://api.telegram.org',
    } : null,
  });
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(result.text);
    console.log('投递:', JSON.stringify(result.delivery));
  }
  if (process.argv.includes('--send') && !result.delivery.sent) process.exitCode = 1;
}
