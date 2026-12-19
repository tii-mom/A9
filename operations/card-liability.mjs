#!/usr/bin/env node
// D-10 卡类 A9 责任只读核算 CLI。只读 SQLite；不退款、不转账、不改卡/开关。
// 输出：卡市场部分付款/退款核对/REFUND_QUEUE、合成/官方封顶已付款未履约、
// 锁仓失败（无 A9 转账）清单与金额；明确“未纳入统一 GRAM 准备金”。
// 退出码：0=CLEAR，1=ACTION_REQUIRED（有待处置/待业主决定项），2=UNKNOWN/用法错误。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openReadOnly } from './lib/db.mjs';
import { readCardLiability } from './lib/card-liability.mjs';
import { formatCardLiabilityReport } from '../backend/src/card-liability.mjs';

export function runCardLiabilityCli(argv = process.argv.slice(2)) {
  const arg = (name, fallback = null) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const dbPath = arg('--db');
  if (!dbPath) {
    console.error('usage: node operations/card-liability.mjs --db <sqlite file> [--now <ms>] [--json]');
    return 2;
  }
  const nowMs = arg('--now') ? Number(arg('--now')) : Date.now();
  if (!Number.isFinite(nowMs)) { console.error('--now must be epoch milliseconds'); return 2; }
  let db;
  try {
    db = openReadOnly(resolve(dbPath));
    const report = readCardLiability(db, { nowSec: Math.floor(nowMs / 1000) });
    if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else console.log(formatCardLiabilityReport(report));
    return report.status === 'CLEAR' ? 0 : report.status === 'ACTION_REQUIRED' ? 1 : 2;
  } catch (error) {
    console.error(JSON.stringify({ status: 'UNKNOWN', error: String(error?.message || error) }));
    return 2;
  } finally {
    try { db?.close(); } catch {}
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCardLiabilityCli();
}
