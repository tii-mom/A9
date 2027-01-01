// A9 Protocol v17.3 — Chest Mall hot-wallet payout & refund runner.
//
// One tick = (1) read finalized inbound transfers, (2) persist each decision idempotently,
// (3) move PAYMENT_CONFIRMED orders to PAYOUT_PENDING, (4) drive persisted payouts
// (broadcast / verify / retry), (5) run buyer chest card & referral promo card jobs
// (independent of A9_PRESALE_OPEN).
import { retryPaidChestCardJobs, fullChainHash, conflictingScan } from './presale-hotwallet.mjs';
import { randomHex } from './auth.mjs';
import { addressKey } from './ton-address.mjs';
import {
  runSingleCaseRefundTick,
  createSingleCaseGuardedRefundBroadcaster,
  listSingleCaseRefundApprovedOrderIds,
  createOldPathEngineView,
} from './single-case-refund-runner.mjs';

// Only normalized transactions from the chain reader enter this runner. Never substitute tick time.
const INBOUND_SCAN_OPTIONS = Object.freeze({ requireIndexedTime: true });

export const UNKNOWN_HISTORY = 'INBOUND_HISTORY_UNKNOWN_REVIEW_REQUIRED';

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
    this.running = false;
    // An ascending page may be safe to continue reading but NOT safe to pay.
    // Keep its rows with the read position. Only a fully consumed batch can
    // move the durable position. A restart simply rereads the old prefix.
    this.scanPrefixes = new Map();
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
      const txs = [];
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
      let gapPending = false;
      for (const address of scanTargets) {
        let nonce = null;
        try {
          if (!canUseCursor && scanTargets.length > 1) throw new Error('Dual scan requires per-wallet cursors');
          const repo = this.engine.repo;
          let gap = await repo?.getInboundGap?.(address);
          // A previous attempt's nonce is never a capability for this tick.
          // No reader can infer the lost upper bound from a later snapshot.
          if (gap?.lt === '0') {
            gapPending = true;
            this.scanPrefixes.delete(address);
            throw Object.assign(Error(UNKNOWN_HISTORY), { code:UNKNOWN_HISTORY });
          }
          const beginV2 = this.execute ? async () => {
            gapPending = true;
            if (!repo?.getInboundGap || !repo.saveScanCursor) throw Error('Inbound scan storage unavailable');
            nonce = randomHex(32);
            await repo.beginInboundScan(address,nonce,currentSec());
            const check = await repo.getInboundGap(address);
            if (check?.lt !== '0' || check.hash !== nonce) throw Error('Unverified inbound scan intent');
          } : null;
          if (gap) {
            gapPending = true;
            if (!/^[1-9]\d*$/.test(gap.lt) || !fullChainHash(gap.hash)) throw Error('Invalid inbound gap');
          }
          const rememberGap = async target => {
            if (gap) return;
            gapPending = true;
            gap = target;
            if (this.execute) await repo.rememberInboundGap(address,target,currentSec(),nonce);
            nonce = null;
          };
          const anchor = canUseCursor ? await this.engine.repo.getScanCursor(address) : null;
          if (anchor && (!fullChainHash(anchor.hash) || !/^[1-9]\d*$/.test(anchor.lt))) throw new Error('Invalid stored cursor');
          if (gap && (!canUseCursor || BigInt(anchor?.lt || 0) >= BigInt(gap.lt))) throw Error('Invalid inbound gap anchor');
          const prefix = this.scanPrefixes.get(address);
          const resume = prefix && prefix.anchor?.lt === anchor?.lt && prefix.anchor?.hash === anchor?.hash
            ? prefix : null;
          if (resume?.blocked)
            throw Object.assign(Error('INBOUND_BACKLOG_UNAVAILABLE'), { code:'INBOUND_BACKLOG_UNAVAILABLE' });
          this.scanPrefixes.delete(address);
          const cur = resume?.next || anchor;
          const page = canUseCursor
            ? await this.tonCenter.fetchInboundTransfersSince(address, {
                cursorLt: cur?.lt || null, cursorHash: cur?.hash || null, startUtime: this.startUtime,
                requireCursorMatch: true, requireMasterchainFinality: true,
                gap, beginV2, rememberGap, coveredGap: resume?.coveredGap,
              })
            : { transfers: await this.tonCenter.fetchInboundTransfers(address), scanComplete: true };
          const flags = ['canAdvanceCursor', 'scanComplete', 'reachedCursor', 'truncated', 'hasUnfinalized'];
          if (flags.some(k => page?.[k] !== undefined && typeof page[k] !== 'boolean'))
            throw new Error('Invalid inbound scan flags');
          if (page?.rpcError || page?.error || page?.ambiguous || (page?.scanComplete===true && conflictingScan(page)))
            throw new Error('Conflicting inbound coverage evidence');
          const rows = page?.transfers;
          if (!Array.isArray(rows)) throw new Error('Invalid inbound transfer list');
          if (rows.some(tx => !fullChainHash(tx?.txHash))) {
            summary.rejected++;
            throw Object.assign(new Error('Invalid inbound hash'), { code: 'INBOUND_HASH_ENCODING_REQUIRES_RECONCILIATION' });
          }
          // Check every row BEFORE deduplication. A pending copy must not be
          // hidden behind an earlier finalized transaction with the same hash.
          if (page.reachedCursor === false || page.canAdvanceCursor === false || page.hasUnfinalized
              || rows.some(tx => tx.finality !== 'finalized' || tx.emulated || tx.trace_incomplete))
            throw new Error('Unverified inbound scan');
          const next = page.nextCursor;
          if (next != null && (!fullChainHash(next.hash) || !/^[1-9]\d*$/.test(next.lt)
              || (cur && (BigInt(next.lt) < BigInt(cur.lt) || (next.lt === cur.lt
                && fullChainHash(next.hash) !== fullChainHash(cur.hash)))))) throw new Error('Invalid next cursor');
          if (resume && rows.length && (!next || rows.some(tx => !/^[1-9]\d*$/.test(tx.lt)
              || BigInt(tx.lt) <= BigInt(cur.lt) || BigInt(tx.lt) > BigInt(next.lt))))
            throw new Error('Invalid continued page');
          const pending = resume?.txs || [];
          const highestBlock = Math.max(resume?.highestBlock || 0, page.highestBlock || 0);
          if (highestBlock && (!Number.isSafeInteger(page.verifiedHead) || highestBlock > page.verifiedHead))
            throw new Error('Inbound prefix above verified head');
          if (page.truncated) {
            // Only an explicitly continuous, strictly advancing ASC prefix.
            if (page.canAdvanceCursor && page.reachedCursor && page.scanComplete === false
                && next
                && BigInt(next.lt) > BigInt(cur?.lt || 0)
                && rows.every(tx => /^[1-9]\d*$/.test(tx.lt) && BigInt(tx.lt) > BigInt(cur?.lt || 0)
                  && BigInt(tx.lt) <= BigInt(next.lt))) {
              if (pending.length + rows.length > 10000) {
                // Drop buffered rows and stop unbounded rereads until an operator
                // restores the bounded source or the durable anchor changes.
                this.scanPrefixes.set(address, { anchor, blocked:true });
                throw Object.assign(Error('INBOUND_BACKLOG_UNAVAILABLE'), { code:'INBOUND_BACKLOG_UNAVAILABLE' });
              }
              for (const tx of rows) pending.push(tx);
              this.scanPrefixes.set(address, { anchor, next, txs: pending, highestBlock, coveredGap: page.coveredGap });
            }
            throw new Error('Incomplete inbound scan');
          }
          if (page.scanComplete !== true || (resume && page.reachedCursor !== true)) throw new Error('Incomplete inbound scan');
          if (gap && (page.coveredGap?.lt !== gap.lt || page.coveredGap.hash !== gap.hash
              || BigInt((next || resume?.next)?.lt || 0) < BigInt(gap.lt))) throw Error('Missing inbound gap proof');
          // Only an uninterrupted V2 read with no change can retire its own
          // intent without a cursor write. Inherited intents never reach here.
          if (nonce && !gap) {
            if (!page.emptyV2 || next || rows.length || resume) throw Error('Unresolved inbound scan');
            await repo.finishEmptyScan(address,nonce);
          }
          // Keep a completed wallet's prefix while another wallet catches up.
          // The final page is always fetched again against the same boundary.
          if (resume) this.scanPrefixes.set(address, resume);
          scanResults.push({ address, gap, anchor, anchored: Boolean(anchor && (!this.startUtime || this.startUtime <= anchor.updatedAt) && page.reachedCursor && !page.hasUnfinalized), ok: true, highestBlock, verifiedHead:page.verifiedHead, txs: pending.concat(rows), nextCursor: next || resume?.next });
        } catch (e) {
          // A failed write or lost acknowledgement is uncertain until reread.
          scanResults.push({ address, ok: false, error:e, uncertain:Boolean(nonce) });
        }
      }
      // A later wallet can expose a regressed or inconsistent chain head.
      const lastHead = scanResults.at(-1)?.verifiedHead;
      if (scanResults.some(r => r.highestBlock && !(r.highestBlock <= lastHead)))
        scanResults.push({ ok:false, error:Error('Inconsistent batch head') });
      if (!scanResults.length || scanResults.some(result => !result.ok)) {
        // A failed scan cannot authorize sends or free reservations. Outbound
        // receipts and buyer jobs for already completed orders are independent.
        for (const failed of scanResults.filter(result => !result.ok)) {
          summary.errors.push({ code: failed.error?.code || 'INBOUND_SCAN_FAILED',
            message: failed.error?.message || String(failed.error), wallet: failed.address });
        }
        if (scanResults.some(result => result.uncertain)) summary.errors.push({ code:UNKNOWN_HISTORY });
        if (!scanResults.length) summary.errors.push({ code: 'NO_INBOUND_WALLET' });
        reconcileOnly = true;
        summary.reconcileOnly = true;
      } else {
        this.scanPrefixes.clear();
        const seenHashes = new Set();
        for (const result of scanResults) {
          for (const tx of result.txs) {
            const key = fullChainHash(tx.txHash);
            if (seenHashes.has(key)) continue;
            seenHashes.add(key);
            txs.push(tx);
          }
        }
      }
      // The index can return transactions finalized during a slow scan. Move the observation/capacity
      // clock up to when results arrived; only each transaction's indexed time classifies its lateness.
      nowSec = currentSec();
      // 所有到达热钱包的入账均交由引擎统一分类与持久化（不再提前按 buy: 前缀静默丢弃），
      // 以确保无备注、错备注、错金额、错地址、推广流程与粉尘入账均按规则留痕防重放。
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
            if (res.reason === 'not_finalized') reconcileOnly = true;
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
      if (!reconcileOnly && typeof this.engine.repo?.saveScanCursor === 'function') {
        try {
          for (const result of scanResults) {
            if (result.ok && result.nextCursor) {
              await this.engine.repo.saveScanCursor(result.address, result.nextCursor, nowSec, result.gap);
            }
          }
        } catch (e) {
          reconcileOnly = summary.reconcileOnly = true;
          summary.errors.push({ code:'INBOUND_CURSOR_COMMIT_UNCERTAIN', message:e.message });
        }
      }
      if (!reconcileOnly) {
        gapPending = false;
        if (typeof this.engine.releaseExpiredOrRefundedReservations === 'function') {
          // Scans that cross a deadline do not prove coverage past their start.
          summary.reservationsReleased = await this.engine.releaseExpiredOrRefundedReservations(baseSec, {
            scanThroughSec:canUseCursor && !summary.anomalies && !summary.rejected && !summary.errors.length &&
              scanResults.length && scanResults.every(r=>r.ok&&r.anchored&&!r.gap&&r.verifiedHead>0)?baseSec:0,
            budgetLedger: this.engine.budgetLedger || null,
          });
          if (canUseCursor) {
            const repo = this.engine.repo;
            summary.gramReleased = await repo.releaseExpiredGramReservations?.(baseSec) ?? 0;
            if (!summary.anomalies && !summary.rejected && !summary.errors.length)
              await repo.closeDirectScans?.(scanResults, baseSec, {
                hot:this.engine.hotWalletAddress, sale:this.engine.saleWalletAddress,
              });
            if (baseSec >= this.nextErrorSweep && repo.clearCompletedPayoutErrors) {
              summary.errorsCleared = await repo.clearCompletedPayoutErrors();
              this.nextErrorSweep = baseSec + 3600;
            }
          }
        }
      }
      // Keep scanning, recording receipts and resolving previous sends during signer outages.
      if (!reconcileOnly && beforeSend && !await beforeSend()) reconcileOnly = true;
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
        afterCredit: !gapPending && db && this.engine.questCardEngine ? (onlyOrderId, at) =>
          retryPaidChestCardJobs({ db, questCardEngine:this.engine.questCardEngine,
            onlyOrderId, nowSec:at, limit:1 }) : null,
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
      if (!gapPending && this.engine.repo?.db && this.engine.questCardEngine) {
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
