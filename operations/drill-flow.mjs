#!/usr/bin/env node
// A9 离线全链路演练：本地空库 → 模拟下单 → 付款确认 → 发货 → 发卡 → 对账 → 故障与恢复 → 备份还原 → 日报。
// 不触网、不签名、不动资金；所有链上交互由显式构造的隔离适配器提供，用于演练运营与恢复流程。
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { initLocal } from '../backend/db/init-local.mjs';
import { createSqliteFileD1 } from '../backend/src/d1-http-client.mjs';
import { createPayoutDaemon } from '../backend/src/payout-daemon.mjs';
import { addressKey } from '../backend/src/ton-address.mjs';
import { backup } from './backup.mjs';
import { restore } from './restore.mjs';
import { reconcile } from './reconcile.mjs';
import { openReadOnly } from './lib/db.mjs';
import { collectDailyReport } from './daily-report.mjs';

const address = (n) => '0:' + n.repeat(64);

function syntheticReceipt(payout, hot, master) {
  const hash = (label) => createHash('sha256').update(label + ':' + payout.queryId).digest('hex');
  if (payout.kind === 'REFUND') return { state: 'CONFIRMED', txHash: hash('refund-recipient'), scanComplete: true };
  const txHash = hash('a9-recipient');
  return {
    state: 'CONFIRMED', txHash, matchedQueryId: String(payout.queryId), scanComplete: true,
    a9Receipt: {
      chainId: '-3', master: addressKey(master), senderOwner: addressKey(hot),
      recipientOwner: addressKey(payout.recipient), senderWallet: '0:' + hash('sender-wallet'),
      recipientWallet: '0:' + hash('recipient-wallet'), amountRaw: String(payout.amount),
      queryId: String(payout.queryId), messageHash: hash('a9-message'),
      senderTxHash: hash('a9-sender'), recipientTxHash: txHash,
    },
  };
}

export async function runSimulatedFlow({ workDir = null, keep = false } = {}) {
  const dir = workDir ? resolve(workDir) : await mkdtemp(join(tmpdir(), 'a9-drill-'));
  if (workDir) await mkdir(dir, { recursive: true });
  const dbFile = join(dir, 'ledger.sqlite');
  const now = Math.floor(Date.now() / 1000);
  const HOT = address('1'), MASTER = address('2'), BUYER = address('3'), TEAM = address('6');
  const stages = [];
  const fail = (stage, detail) => { throw Object.assign(new Error(`${stage}: ${detail}`), { stage }); };
  const reconcileFile = (file, nowMs) => {
    const ro = openReadOnly(file);
    try { return reconcile(ro, { nowMs, network: 'testnet' }); } finally { ro.close(); }
  };
  let DB = null;
  try {
    initLocal(dbFile);
    DB = createSqliteFileD1(dbFile);
    const state = { transfers: [], sends: 0, confirmed: false, outage: false };
    const tc = {
      async fetchInboundTransfersSince() {
        if (state.outage) throw new Error('OFFLINE_SCAN');
        return { transfers: state.transfers, scanComplete: true, reachedCursor: true };
      },
      fetchAccountBalanceNano: async () => 2_000_000_000n,
      fetchHotWalletInventoryState: async () => ({
        jettonWallet: address('4'), walletLt: '100', a9BalanceRaw: '9000000000000000',
      }),
      fetchHotWalletPayoutDebitLt: async () => '99',
    };
    const env = {
      A9_SQLITE_PATH: ':memory:', A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.5',
      TONCENTER_API_BASE: 'https://offline.invalid/api/v2',
      A9_PRESALE_OPEN: '1', A9_PRESALE_HOT_WALLET_NAME: 'drill',
      A9_PRESALE_HOT_WALLET_ADDRESS: HOT, A9_JETTON_MASTER_ADDRESS: MASTER,
      A9_TEAM_WALLET_ADDRESS: TEAM, OPS_EXECUTE: '1', OPS_CONFIRM: 'YES',
    };
    const makeDaemon = () => createPayoutDaemon({
      db: DB, env, tonCenter: tc, executeFlag: true, logger: { error() {} },
      presaleA9Broadcaster: async () => {
        state.sends += 1;
        if (state.sends > 1) fail('delivery', 'duplicate broadcast attempted');
        return { txHash: 'ab'.repeat(32) };
      },
      presaleRefundBroadcaster: async () => { fail('refund', 'unexpected refund in happy path'); },
      payoutVerifier: async (p, opts) => state.confirmed
        ? syntheticReceipt(p, HOT, MASTER)
        : opts?.preflight ? { state: 'NOT_FOUND', scanComplete: true } : { state: 'PENDING' },
    });

    // 1) 模拟下单 + 付款。
    const daemon = makeDaemon();
    const order = await daemon.presaleEngine.createOrderIntent(BUYER, null, now, {
      skuId: 'chest_bronze', idempotencyKey: 'drill-flow-001',
    });
    const inboundTx = {
      txHash: 'bc'.repeat(32), from: BUYER, to: HOT, valueNano: order.payTonNano,
      utime: now + 1, finality: 'finalized', mcBlockSeqno: 2, memo: order.memo,
    };
    state.transfers = [inboundTx];
    const tick1 = await daemon.runOnce(now + 2);
    if (tick1.presale.errors.length || tick1.presale.paid !== 1 || state.sends !== 1) {
      fail('order-payment-delivery', JSON.stringify({ errors: tick1.presale.errors, paid: tick1.presale.paid, sends: state.sends }));
    }
    stages.push('order_created', 'payment_confirmed', 'a9_payout_broadcast');

    // 2) 回执确认前设定故障：发卡任务中断；发货确认后订单 COMPLETED 但卡任务 PENDING。
    state.transfers = [];
    state.confirmed = true;
    const interrupted = makeDaemon();
    const originalMint = interrupted.presaleEngine.questCardEngine.mintChestCards;
    interrupted.presaleEngine.questCardEngine.mintChestCards = async () => { throw new Error('offline interrupted job'); };
    await interrupted.runOnce(now + 20);
    interrupted.presaleEngine.questCardEngine.mintChestCards = originalMint;
    const afterFail = await interrupted.presaleEngine.getOrder(order.orderId);
    if (afterFail.status !== 'COMPLETED' || afterFail.cardDeliveryStatus !== 'PENDING') {
      fail('card_failure_injection', JSON.stringify({ status: afterFail.status, cardDeliveryStatus: afterFail.cardDeliveryStatus }));
    }
    const failedReconcile = reconcileFile(dbFile, (now + 21) * 1000);
    if (!failedReconcile.anomalies.some(a => a.code === 'CHEST_JOB_NOT_DONE')) {
      fail('failure_reconcile', 'expected CHEST_JOB_NOT_DONE while card job is pending');
    }
    stages.push('failure_injected', 'failure_detected_by_reconcile');

    // 3) 恢复：重启后的进程完成发卡任务（同一已付款订单，不重复出账）。
    const recovered = makeDaemon();
    await recovered.runOnce(now + 100);
    const doneOrder = await recovered.presaleEngine.getOrder(order.orderId);
    const cards = (await DB.prepare('SELECT card_id FROM quest_cards ORDER BY card_id').all()).results;
    if (doneOrder.cardDeliveryStatus !== 'DONE' || cards.length !== 3 || state.sends !== 1) {
      fail('recovery', JSON.stringify({ cardDeliveryStatus: doneOrder.cardDeliveryStatus, cards: cards.length, sends: state.sends }));
    }
    const cleanReconcile = reconcileFile(dbFile, (now + 101) * 1000);
    if (!cleanReconcile.ok) fail('final_reconcile', JSON.stringify(cleanReconcile.anomalies));
    stages.push('recovered', 'cards_minted', 'reconcile_clean');

    // 4) 备份 → 破坏模拟 → 还原核对（失败恢复）。
    DB.close(); DB = null;
    const backupDir = join(dir, 'backup-1');
    const meta = await backup({ dbPath: dbFile, outDir: backupDir });
    const restoredFile = join(dir, 'restored.sqlite');
    await restore({ backupDir, toPath: restoredFile });
    const restoredDb = openReadOnly(restoredFile);
    const restoredReconcile = reconcile(restoredDb, { nowMs: (now + 102) * 1000, network: 'testnet' });
    const restoredOrder = restoredDb.prepare('SELECT status FROM presale_orders WHERE order_id = ?').get(order.orderId);
    const restoredCards = restoredDb.prepare('SELECT COUNT(*) AS n FROM quest_cards').get().n;
    restoredDb.close();
    if (!restoredReconcile.ok || restoredOrder?.status !== 'COMPLETED' || Number(restoredCards) !== 3) {
      fail('backup_restore', JSON.stringify({ ok: restoredReconcile.ok, order: restoredOrder, cards: restoredCards }));
    }
    stages.push('backup_verified', 'restore_verified');

    // 5) 单人运营日报（含心跳/备份/库存/异常）。
    const cfg = JSON.parse(await readFile(new URL('./config/mainnet.example.json', import.meta.url), 'utf8'));
    cfg.network = 'testnet';
    cfg.exampleOnly = false;
    for (const role of Object.values(cfg.roles)) delete role.placeholder;
    const cfgFile = join(dir, 'drill-config.json');
    await writeFile(cfgFile, JSON.stringify(cfg));
    const chainStateFile = join(dir, 'chain-state.json');
    await writeFile(chainStateFile, JSON.stringify({
      generatedAt: new Date().toISOString(), hotWalletA9Raw: '9000000000000000',
      roleBalancesGram: { presaleHotWallet: 1.0, multisig: 1.0 },
      protocolState: { currentRoundId: 1, status: 1 }, round: { roundId: 1, status: 1 },
      pendingDeposits: 0, pendingTicketConfirms: 0, failedPayouts: 0,
    }));
    const daily = await collectDailyReport({
      configPath: cfgFile, dbPath: dbFile, chainStatePath: chainStateFile,
      backupPath: backupDir, nowMs: (now + 101) * 1000, network: 'testnet',
    });
    if (!daily.text.includes('[当日]') || !daily.text.includes('[库存/待履约]') || !daily.text.includes('[钱包/退款准备金]')) {
      fail('daily_report', 'missing required report sections');
    }
    if (daily.overview.risk.pauseNewRisk) fail('daily_report', JSON.stringify(daily.overview.risk));
    if (daily.overview.exceptions.reconcileAnomalyCount !== 0) fail('daily_report', 'unexpected anomalies');
    if (daily.overview.today.ordersCreated < 1) fail('daily_report', 'expected today order count');
    stages.push('daily_report_generated');

    return {
      ok: true, dir, dbFile, backupDir, restoredFile, backupSha256: meta.snapshotSha256,
      stages, orderId: order.orderId, cards: cards.length, sends: state.sends,
      summary: { reconcile: cleanReconcile.summary, report: daily.text, failedAnomalies: failedReconcile.anomalies.map(a => a.code) },
    };
  } finally {
    try { DB?.close(); } catch {}
    if (!keep && !workDir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback = null) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; };
  const result = await runSimulatedFlow({ workDir: arg('--out'), keep: process.argv.includes('--keep') });
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.log('A9 离线全链路演练通过:', result.stages.join(' → '));
    console.log('订单:', result.orderId, '卡片:', result.cards, '出账广播次数:', result.sends);
    console.log('证据目录:', result.dir);
  }
  process.exit(result.ok ? 0 : 1);
}
