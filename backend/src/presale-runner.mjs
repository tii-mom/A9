// A9 Protocol v17.3 — Chest Mall hot-wallet payout & refund runner.
//
// One tick = (1) read finalized inbound transfers, (2) persist each decision idempotently,
// (3) move PAYMENT_CONFIRMED orders to PAYOUT_PENDING, (4) drive persisted payouts
// (broadcast / verify / retry), (5) run buyer chest card & referral promo card jobs
// (independent of A9_PRESALE_OPEN).
import { retryPaidChestCardJobs, fullChainHash } from './presale-hotwallet.mjs';
import { addressKey } from './ton-address.mjs';
import {
  runSingleCaseRefundTick,
  createSingleCaseGuardedRefundBroadcaster,
  listSingleCaseRefundApprovedOrderIds,
  createOldPathEngineView,
} from './single-case-refund-runner.mjs';

// Only normalized transactions from the chain reader enter this runner. Never substitute tick time.
const INBOUND_SCAN_OPTIONS = Object.freeze({ requireIndexedTime: true });

export class PresalePayoutRunner {
  constructor({
    engine,
    tonCenter,
    a9Broadcaster = null,
    tonRefundBroadcaster = null,
    payoutVerifier = null,
    promoEngine = null,
    execute = false,
    startUtime = 0,
    logger = console,
    clockMs = () => Date.now(),
    singleCaseRefund = undefined,
    deliverySignal = null,
  }) {
    if (!engine) throw new Error('PresaleEngine is required');
    if (!tonCenter) throw new Error('TonCenterClient is required');
    this.engine = engine;
    this.tonCenter = tonCenter;
    this.a9Broadcaster = a9Broadcaster; // async (instruction) => { txHash }
    this.tonRefundBroadcaster = tonRefundBroadcaster; // async (instruction) => { txHash }
    this.payoutVerifier = payoutVerifier; // async (payout) => { state, txHash? }
    this.promoEngine = promoEngine;
    this.execute = Boolean(execute);
    if (!Number.isSafeInteger(startUtime) || startUtime < 0) throw new Error('startUtime must be a non-negative epoch second');
    this.startUtime = startUtime;
    this.logger = logger;
    this.clockMs = clockMs;
    // undefined/true => 自动接线（execute 且有 db 时）；false => 关闭；对象 => { executor, approvals, verifier, broadcaster, ... }
    this.singleCaseRefundConfig = singleCaseRefund === false ? null
      : (singleCaseRefund && typeof singleCaseRefund === 'object' ? { ...singleCaseRefund } : {});
    this.deliverySignal=deliverySignal;
    this.running = false;
    this.nextErrorSweep = 0;
  }

  async tick(nowSec, { beforeSend = null } = {}) {
    const tickStartedSec = Math.floor(this.clockMs() / 1000);
    const baseSec = nowSec ?? tickStartedSec;
    const currentSec = () => baseSec + Math.max(0, Math.floor(this.clockMs() / 1000) - tickStartedSec);
    const summary = {
      skipped: false, dryRun: 0, confirmed: 0, refundQueued: 0, anomalies: 0,
      otherFlow: 0, dust: 0, ignored: 0, rejected: 0,
      queued: 0, paid: 0, refunded: 0, completed: 0, retry: 0, review: 0, credited: 0, plans: [], errors: [],
    };
    if (this.running) return { ...summary, skipped: true };
    this.running = true;
    try {
      if (this.execute && typeof this.a9Broadcaster !== 'function') {
        throw new Error('a9Broadcaster callback is required when execute=true');
      }
      let txs = [];
      let cursorComplete = true;
      let scanComplete = true;
      let verifiedScan = true;
      const canUseCursor = typeof this.tonCenter.fetchInboundTransfersSince === 'function'
        && typeof this.engine.repo?.getScanCursor === 'function';
      let reconcileOnly = false;
      // D-03: new orders pay the sale wallet (teamWallet); legacy pending orders
      // pay presaleHotWallet. Scan each tracked wallet with its OWN cursor and
      // merge/de-duplicate. A failure on either wallet aborts the whole inbound
      // batch: no cursor advances, no confirmations, no sends, no reservation
      // release — a partial scan can never mark an order paid.
      const scanTargets = [];
      for (const address of [this.engine.hotWalletAddress, this.engine.saleWalletAddress]) {
        if (!address) continue;
        if (scanTargets.some(seen => addressKey(seen) === addressKey(address))) continue;
        scanTargets.push(address);
      }
      const scanResults = [];
      for (const address of scanTargets) {
        try {
          let addressTxs;
          let nextCursor = null;
          let walletCursorsComplete = true;
          let walletScanComplete = true;
          if (canUseCursor) {
            const cur = await this.engine.repo.getScanCursor(address);
            const pageRes = await this.tonCenter.fetchInboundTransfersSince(address, {
              cursorLt: cur?.lt || null,
              cursorHash: cur?.hash || null,
              startUtime: this.startUtime,
            });
            const flags = ['canAdvanceCursor', 'scanComplete', 'reachedCursor', 'truncated', 'hasUnfinalized'];
            if (flags.some(k => pageRes?.[k] !== undefined && typeof pageRes[k] !== 'boolean')) {
              throw new Error('Invalid inbound scan flags');
            }
            addressTxs = pageRes?.transfers;
            nextCursor = pageRes?.nextCursor || null;
            walletCursorsComplete = pageRes?.canAdvanceCursor !== undefined
              ? Boolean(pageRes.canAdvanceCursor)
              : (pageRes?.reachedCursor !== false && !pageRes?.truncated);
            walletScanComplete = pageRes?.scanComplete !== false && pageRes?.reachedCursor !== false
              && !pageRes?.truncated && !pageRes?.hasUnfinalized;
            verifiedScan &&= pageRes?.scanComplete === true;
          } else {
            addressTxs = await this.tonCenter.fetchInboundTransfers(address);
          }
          if (!Array.isArray(addressTxs) || addressTxs.some(tx => typeof tx?.txHash !== 'string' || !tx.txHash.trim())) {
            throw new Error('Invalid inbound transfer list');
          }
          scanResults.push({ address, ok: true, txs: addressTxs, nextCursor,
            cursorComplete: walletCursorsComplete, scanComplete: walletScanComplete });
        } catch (e) {
          scanResults.push({ address, ok: false, error: e });
        }
      }
      if (scanResults.some(result => !result.ok)) {
        // A failed scan cannot authorize sends or free reservations. Outbound
        // receipts and buyer jobs for already completed orders are independent.
        for (const failed of scanResults.filter(result => !result.ok)) {
          summary.errors.push({ code: failed.error?.code || 'INBOUND_SCAN_FAILED',
            message: failed.error?.message || String(failed.error), wallet: failed.address });
        }
        reconcileOnly = true;
        txs = [];
      } else {
        const seenHashes = new Set();
        for (const result of scanResults) {
          for (const tx of result.txs) {
            const key = fullChainHash(tx.txHash) || String(tx.txHash).toLowerCase();
            if (seenHashes.has(key)) continue;
            seenHashes.add(key);
            txs.push(tx);
          }
        }
      }
      cursorComplete = scanResults.length > 0 && scanResults.every(result => result.ok && result.cursorComplete);
      scanComplete = scanResults.length > 0 && scanResults.every(result => result.ok && result.scanComplete);
      // The index can return transactions finalized during a slow scan. Move the observation/capacity
      // clock up to when results arrived; only each transaction's indexed time classifies its lateness.
      nowSec = currentSec();
      // 所有到达热钱包的入账均交由引擎统一分类与持久化（不再提前按 buy: 前缀静默丢弃），
      // 以确保无备注、错备注、错金额、错地址、推广流程与粉尘入账均按规则留痕防重放。
      let hasUnfinalized = false;
      for (const tx of txs) {
        try {
          if (!this.execute) {
            const plan = await this.engine.planInbound(tx, nowSec, INBOUND_SCAN_OPTIONS);
            if (plan.action === 'REPLAY') { summary.ignored += 1; continue; }
            if (plan.action === 'OTHER_FLOW') { summary.otherFlow += 1; summary.ignored += 1; continue; }
            summary.dryRun += 1;
            summary.plans.push({ txHash: tx.txHash, action: plan.action, reason: plan.reason });
            this.logger.log?.(`[presale-runner][DRY-RUN] ${plan.action} (${plan.reason}) tx=${tx.txHash}`);
            continue;
          }
          const res = await this.engine.ingestInbound(tx, nowSec, INBOUND_SCAN_OPTIONS);
          if (res.action === 'REPLAY') summary.ignored += 1;
          else if (res.action === 'IGNORE_DUST') { summary.dust += 1; summary.ignored += 1; }
          else if (res.action === 'OTHER_FLOW') { summary.otherFlow += 1; summary.ignored += 1; }
          else if (res.action === 'REJECT') {
            summary.rejected += 1;
            if (res.reason === 'not_finalized') hasUnfinalized = true;
            // A malformed but otherwise plausible hash can be corrected by a
            // later index page. Stop the contiguous prefix until that happens.
            if (res.reason === 'bad_tx_hash_encoding') {
              reconcileOnly = true;
              summary.errors.push({ txHash: tx?.txHash, code: 'INBOUND_HASH_ENCODING_REQUIRES_RECONCILIATION', message: res.reason });
            }
          }
          else if (res.action === 'ANOMALY') summary.anomalies += 1;
          else if (res.action === 'CONFIRM') summary.confirmed += 1;
          else if (res.action === 'REFUND') summary.refundQueued += 1;
        } catch (e) {
          reconcileOnly = true;
          summary.errors.push({ txHash: tx?.txHash, code: e?.code || 'ERR', message: e?.message || String(e) });
        }
      }
      if (!this.execute) return summary;
      // 全部返回入账持久化后保存连续安全前缀；追平历史且无未终局交易后才释放过期预留。
      if (!reconcileOnly && !hasUnfinalized && cursorComplete) {
        if (typeof this.engine.repo?.saveScanCursor === 'function') {
          for (const result of scanResults) {
            if (result.ok && result.nextCursor) {
              await this.engine.repo.saveScanCursor(result.address, result.nextCursor, nowSec);
            }
          }
        }
        if (scanComplete && typeof this.engine.releaseExpiredOrRefundedReservations === 'function') {
          summary.reservationsReleased = await this.engine.releaseExpiredOrRefundedReservations(nowSec, {
            budgetLedger: this.engine.budgetLedger || null,
          });
          if (canUseCursor && verifiedScan) {
            const repo = this.engine.repo;
            summary.gramReleased = await repo.releaseExpiredGramReservations?.(baseSec) ?? 0;
            if (baseSec >= this.nextErrorSweep && repo.clearCompletedPayoutErrors) {
              summary.errorsCleared = await repo.clearCompletedPayoutErrors();
              this.nextErrorSweep = baseSec + 3600;
            }
          }
        }
      }
      // Keep scanning, recording receipts and resolving previous sends during signer outages.
      if (beforeSend && !await beforeSend()) reconcileOnly = true;
      const db = this.engine.repo?.db || null;
      const singleCaseConfig = this.singleCaseRefundConfig;
      // 单案退款（已持久化审批）：在旧路径排队/广播前推进 prepare→send→reconcile，
      // 使单案订单先进入 REFUND_PENDING，旧 A9 出款/退款路径无法再占用同一订单。
      if (this.execute && db && typeof db.prepare === 'function' && singleCaseConfig
          && (singleCaseConfig.executor || singleCaseConfig.verifier || this.payoutVerifier)) {
        try {
          const sc = await runSingleCaseRefundTick({
            db,
            repo: this.engine.repo,
            executor: singleCaseConfig.executor || null,
            approvals: singleCaseConfig.approvals || null,
            nowSec: currentSec(),
            reconcileOnly,
            beforeRefund: this.engine.gasOnly ? beforeSend : null,
            verifier: singleCaseConfig.verifier || this.payoutVerifier || null,
            broadcaster: singleCaseConfig.broadcaster || this.tonRefundBroadcaster || null,
            hotWalletAddress: singleCaseConfig.hotWalletAddress || this.engine.hotWalletAddress || null,
            actor: singleCaseConfig.actor || 'presale-payout-runner',
            limit: singleCaseConfig.limit || 25,
            logger: this.logger,
          });
          summary.singleCaseRefund = {
            ok: sc.ok, processed: sc.processed, prepared: sc.prepared, sent: sc.sent,
            broadcastUnknown: sc.broadcastUnknown, refunded: sc.refunded, pending: sc.pending,
            blocked: sc.blocked, code: sc.code || null,
          };
          if (!sc.ok) {
            summary.errors.push({ code: sc.code || 'SINGLE_CASE_REFUND_TICK_FAILED', message: sc.message || sc.code });
          }
          if (Array.isArray(sc.errors)) summary.errors.push(...sc.errors);
          if (sc.errors?.some(e => e.code === 'ACTON_NOT_STARTED' || e.code === 'REFUND_CLAIM_CHANGED')) reconcileOnly = true;
        } catch (e) {
          summary.errors.push({ code: e?.code || 'SINGLE_CASE_REFUND_TICK_ERROR', message: e?.message || String(e) });
        }
      }
      if (!reconcileOnly) summary.queued = await this.engine.queueConfirmedPayouts(nowSec);
      const before = await this._countCompleted();
      const beforeRefunded = await this._countRefunded();
      // 新旧路径互斥：旧 refundBroadcaster 对单案审批订单拒绝；旧 processPayouts 不再看到单案订单的 payout。
      const legacyRefundBroadcaster = reconcileOnly ? null
        : (db ? createSingleCaseGuardedRefundBroadcaster({ db, broadcaster: this.tonRefundBroadcaster }) : this.tonRefundBroadcaster);
      let payoutEngine = this.engine;
      if (db && typeof this.engine?.repo?.listOpenPayouts === 'function') {
        const excluded = await listSingleCaseRefundApprovedOrderIds(db);
        if (excluded.size) payoutEngine = createOldPathEngineView(this.engine, excluded);
      }
      const ps = await payoutEngine.processPayouts(currentSec(), {
        reconcileOnly,
        beforeRefund: this.engine.gasOnly ? beforeSend : null,
        a9Broadcaster: reconcileOnly ? null : this.a9Broadcaster,
        refundBroadcaster: legacyRefundBroadcaster,
        // Prioritize this buyer even when the periodic recovery batch is full.
        afterCredit: db && this.engine.questCardEngine ? async (onlyOrderId, at) => {
          await retryPaidChestCardJobs({db,questCardEngine:this.engine.questCardEngine,
            onlyOrderId,nowSec:at,limit:1});
          // A wake carries no evidence. Even a failed card job requires a fresh snapshot.
          if (this.deliverySignal) {
            try {
              const key=this.engine.network+'/'+onlyOrderId;
              void Promise.resolve(this.deliverySignal.notify(key)).catch(()=>{});
            } catch { /* the observer will time out and reread */ }
          }
        } : null,
        verifier: this.payoutVerifier,
        logger: this.logger,
      });
      if (ps.skipped) summary.skipped = true;
      summary.paid = ps.broadcast;
      summary.retry = ps.retry;
      summary.review = ps.review;
      summary.completed = Math.max(0, (await this._countCompleted()) - before);
      summary.refunded = Math.max(0, (await this._countRefunded()) - beforeRefunded);
      summary.errors.push(...ps.errors);
      // Receipt checks may span seconds. The completion trigger schedules the
      // buyer job at the confirmation time, which can be later than scan time.
      nowSec = currentSec();
      if (this.engine.repo?.db && this.engine.questCardEngine) {
        await retryPaidChestCardJobs({
          db: this.engine.repo.db,
          questCardEngine: this.engine.questCardEngine,
          nowSec,
        }).catch((e) => {
          summary.errors.push({ code: e?.code || 'CHEST_JOB_ERR', message: e?.message || String(e) });
        });
      }
      if (reconcileOnly) return summary;
      const cs = await this.engine.processReferralCredits(nowSec, {
        identityStore: this.engine.identityStore || null,
        questCardEngine: this.engine.questCardEngine || null,
        broadcaster: this.engine.broadcaster || null,
        creditingStaleSec: 120,
      });
      summary.credited = cs.credited;
      summary.review += cs.review;
    } catch (e) {
      summary.errors.push({ code: e?.code || 'ERR', message: e?.message || String(e) });
    } finally {
      this.running = false;
    }
    return summary;
  }

  async _countCompleted() {
    if (typeof this.engine.repo?.countOrdersByStatus === 'function') {
      return this.engine.repo.countOrdersByStatus('COMPLETED');
    }
    const rows = await this.engine.repo.listOrdersByStatus('COMPLETED');
    return rows.length;
  }

  async _countRefunded() {
    if (typeof this.engine.repo?.countOrdersByStatus === 'function') {
      return this.engine.repo.countOrdersByStatus('REFUNDED');
    }
    const rows = await this.engine.repo.listOrdersByStatus('REFUNDED');
    return rows.length;
  }
}
