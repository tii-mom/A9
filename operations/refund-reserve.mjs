#!/usr/bin/env node
// D-03 退款准备金只读核算 CLI（单人运营）。可接 SQLite、链快照 JSON 或离线 JSON 快照；
// 只读、不转账、不签名、不改库。输出可复算的分项：待退本金、退款 gas、待履约发货 gas、
// 已广播未确认支出、安全 buffer、所需总储备、缺口、建议补足额；以及当前版本的建议金额表。
// 退出码：0=OK（且已满足最低 gas 底线）；1=SHORTFALL/GAS_FLOOR_LOW/UNKNOWN；2=用法/读取错误。
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openReadOnly } from './lib/db.mjs';
import { loadConfig } from './lib/config.mjs';
import { buildRefundReserveReport, formatRefundReserveReport } from './lib/refund-reserve.mjs';

const USAGE = [
  'usage: node operations/refund-reserve.mjs [--db <sqlite>] [--snapshot <json>] [--chain-state <json>]',
  '       [--config operations/config/mainnet.json] [--network mainnet|testnet] [--now <epoch-ms>]',
  '       [--max-age-sec 120] [--json]',
  '',
  '--db           只读 SQLite 账本（计算 obligations + 读最新 runner 心跳的 hot GRAM 余额）',
  '--snapshot     离线 JSON 快照：{network, hotWalletGramNano|roleBalancesGram, obligations|{orders,inbound,payouts}}',
  '--chain-state  链快照 JSON（roleBalancesGram.presaleHotWallet 或 hotWalletGramNano，需 generatedAt 新鲜）',
  '--config       读取 network（及可选 reserve 阈值不从此文件读取，统一走 env）',
  'env: A9_REFUND_RESERVE_BUFFER_NANO（默认 100000000=0.1 GRAM）、A9_HOT_WALLET_MIN_GRAM_NANO（默认 0.1 GRAM）',
  '只读工具；不会自动补款/转账/改业务开关。',
].join('\n');

export async function runRefundReserveCli(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); return 0; }
  const arg = (name, fallback = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
  const dbPath = arg('--db');
  const snapshotPath = arg('--snapshot');
  const chainStatePath = arg('--chain-state');
  const configPath = arg('--config');
  if (!dbPath && !snapshotPath) { console.error(USAGE); return 2; }
  let network = arg('--network');
  if (!network && configPath) {
    try { network = (await loadConfig(resolve(configPath))).network; } catch (e) { console.error('config load failed: ' + (e?.message || e)); return 2; }
  }
  network = String(network || 'mainnet').toLowerCase();
  if (!['mainnet', 'testnet'].includes(network)) { console.error('--network must be mainnet or testnet'); return 2; }
  const nowArg = arg('--now');
  const nowSec = nowArg ? Math.floor(Number(nowArg) / 1000) : Math.floor(Date.now() / 1000);
  if (!Number.isFinite(nowSec) || nowSec <= 0) { console.error('--now must be epoch milliseconds'); return 2; }
  let db = null;
  try {
    let snapshot = null;
    if (snapshotPath) snapshot = JSON.parse(await readFile(resolve(snapshotPath), 'utf8'));
    let chainState = null;
    if (chainStatePath) chainState = JSON.parse(await readFile(resolve(chainStatePath), 'utf8'));
    if (dbPath) db = openReadOnly(resolve(dbPath));
    const report = buildRefundReserveReport({
      db, snapshot, chainState, network, nowSec,
      env: process.env, maxAgeSec: arg('--max-age-sec') ? Number(arg('--max-age-sec')) : undefined,
    });
    if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else console.log(formatRefundReserveReport(report));
    return report.status === 'OK' ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({ status: 'UNKNOWN', error: String(error?.message || error) }));
    return 2;
  } finally {
    try { db?.close(); } catch {}
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runRefundReserveCli();
}
