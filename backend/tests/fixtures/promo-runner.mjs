// Archived legacy promo runner, retained only for historical regression tests.
// 推广热钱包直接出账与旧领币签名已在 v17.3 退役；本夹具不得用于生产。
//
// Safe by default: `execute` defaults to false (strictly read-only DRY-RUN, zero DB/balance writes).
// When backed by D1PromoStore (persistent promo_payouts + chain_scan_cursors), drives a full
// crash-recoverable state machine:
//   (1) cursor-paginated inbound fee scan -> verifyInboundFeeTx (atomic rollback-safe deduction + promo_payouts insert)
//   (2) backfill any legacy FEE_CONFIRMED claims into promo_payouts
//   (3) multi-instance atomic claim lock (PENDING/RETRY -> BROADCASTING) -> broadcast -> SENT
//   (4) downstream verifier check (by queryId) -> CONFIRMED + COMPLETED (never blind-resends uncertain broadcasts).

import { deriveClaimQueryId } from '../../src/promo-hotwallet.mjs';

const STALE_BROADCAST_SEC = 240;
const UNCONFIRMED_REVIEW_SEC = 3600;
const MAX_PROMO_ATTEMPTS = 5;
const DETERMINISTIC_PROMO_SKIP_CODES = new Set([
  'REPLAY_TX',
  'INVALID_STATE',
  'UNKNOWN_MEMO',
  'INSUFFICIENT_FEE',
  'CLAIM_EXPIRED',
  'INSUFFICIENT_BALANCE',
  'WRONG_DEST',
  'WRONG_PAYER',
]);

export class PromoPayoutRunner {
  constructor({
    engine,
    tonCenter,
    broadcaster = null,
    payoutVerifier = null,
    execute = false,
    logger = console,
  }) {
    if (!engine) throw new Error('PromoHotWalletEngine or D1PromoStore is required');
    if (!tonCenter) throw new Error('TonCenterClient is required');
    this.engine = engine;
    this.tonCenter = tonCenter;
    this.broadcaster = broadcaster; // async (payoutInstruction) => { txHash }
    this.payoutVerifier = payoutVerifier; // async (payout) => { state, txHash? }
    this.execute = Boolean(execute);
    this.logger = logger;
    this.running = false;
  }

  /** Execute one idempotent poll-verify-payout cycle. */
  async tick(nowSec = Math.floor(Date.now() / 1000)) {
    const summary = {
      skipped: false,
      processed: 0,
      broadcast: 0,
      confirmed: 0,
      retry: 0,
      review: 0,
      waiting: 0,
      dryRun: 0,
      ignored: 0,
      errors: [],
    };
    if (this.running) return { ...summary, skipped: true };
    this.running = true;
    try {
      let txs = [];
      let nextCursor = null;
      let cursorComplete = true;
      const canUseCursor = typeof this.tonCenter.fetchInboundTransfersSince === 'function'
        && typeof this.engine.getScanCursor === 'function';
      if (canUseCursor) {
        const cur = await this.engine.getScanCursor(this.engine.hotWalletAddress);
        const pageRes = await this.tonCenter.fetchInboundTransfersSince(this.engine.hotWalletAddress, {
          cursorLt: cur?.lt || null,
          cursorHash: cur?.hash || null,
        });
        txs = Array.isArray(pageRes?.transfers) ? pageRes.transfers : [];
        nextCursor = pageRes?.nextCursor || null;
        cursorComplete = pageRes?.canAdvanceCursor !== undefined
          ? Boolean(pageRes.canAdvanceCursor)
          : (pageRes?.reachedCursor !== false && !pageRes?.truncated);
      } else {
        txs = await this.tonCenter.fetchInboundTransfers(this.engine.hotWalletAddress);
      }

      const persistentPayouts = typeof this.engine.listOpenPromoPayouts === 'function';
      let inboundFailed = false;

      for (const tx of txs) {
        if (tx.bounced || tx.aborted || !tx.memo || !tx.memo.startsWith('claim:')) {
          summary.ignored += 1;
          continue;
        }
        try {
          if (!this.execute) {
            const planner = typeof this.engine.planInboundFeeTx === 'function'
              ? this.engine.planInboundFeeTx.bind(this.engine)
              : null;
            if (!planner) {
              throw new Error('promo engine missing read-only planInboundFeeTx for dry-run');
            }
            const { claim, payoutInstruction } = await planner(tx, nowSec);
            summary.dryRun += 1;
            this.logger.log?.(`[promo-runner][DRY-RUN] Verified ${claim.claimId} -> would send ${payoutInstruction.jettonAmountRaw} raw A9 to ${payoutInstruction.recipient}`);
            continue;
          }
          if (!persistentPayouts && typeof this.broadcaster !== 'function') {
            throw new Error('broadcaster callback is required when execute=true');
          }
          const { claim, payoutInstruction } = await this.engine.verifyInboundFeeTx(tx, nowSec);
          if (!persistentPayouts) {
            // 内存版 PromoHotWalletEngine 兼容路径
            const sent = await this.broadcaster(payoutInstruction);
            await this.engine.markPayoutCompleted(claim.claimId, sent.txHash, nowSec);
            summary.broadcast += 1;
            summary.confirmed += 1;
            summary.processed += 1;
            this.logger.log?.(`[promo-runner] Paid ${claim.claimId} tx=${sent.txHash} (excesses -> ${payoutInstruction.sendExcessesTo})`);
          }
        } catch (e) {
          if (e?.code === 'NOT_FINALIZED') {
            inboundFailed = true;
            summary.waiting += 1;
          } else if (DETERMINISTIC_PROMO_SKIP_CODES.has(e?.code)) {
            summary.ignored += 1;
            if (e?.code !== 'REPLAY_TX' && e?.code !== 'UNKNOWN_MEMO') {
              this.logger.log?.(`[promo-runner] Skipped deterministic business error ${e.code} tx=${tx.txHash}: ${e.message}`);
            }
          } else {
            inboundFailed = true;
            summary.errors.push({ txHash: tx.txHash, code: e?.code || 'ERR', message: e?.message || String(e) });
          }
        }
      }

      if (!this.execute) return summary;
      if (!inboundFailed && cursorComplete && nextCursor && typeof this.engine.saveScanCursor === 'function') {
        await this.engine.saveScanCursor(this.engine.hotWalletAddress, nextCursor, nowSec);
      }

      // 推广热钱包已正式下线：存量未终局旧单（已缴 0.06 GRAM 或已广播待确认）一律停留在对账队列 / NEEDS_REVIEW 人工核查，
      // 严禁发起任何新的推广热钱包自动广播。
      summary.retired = true;
      summary.markedNeedsReview = 0;
      if (persistentPayouts) {
        if (typeof this.engine.queueConfirmedPromoPayouts === 'function') {
          await this.engine.queueConfirmedPromoPayouts(nowSec);
        }
        const openPayouts = await this.engine.listOpenPromoPayouts();
        for (const p of openPayouts) {
          try {
            if (p.status === 'SENT' && typeof this.payoutVerifier === 'function') {
              const v = await this.payoutVerifier(p);
              if (v?.state === 'CONFIRMED') {
                await this.engine.completePromoPayout(p.payoutId, p.claimId, v.txHash || p.txHash, nowSec);
                summary.confirmed += 1;
                summary.processed += 1;
                continue;
              }
            }
            await this.engine.markPromoPayoutNeedsReview(
              p.payoutId,
              'PROMO_HOT_WALLET_RETIRED: legacy promo payout frozen for manual reconciliation',
              nowSec,
            );
            summary.review += 1;
            summary.markedNeedsReview += 1;
          } catch (e) {
            summary.errors.push({ payoutId: p.payoutId, code: e?.code || 'ERR', message: e?.message || String(e) });
          }
        }
      }
    } finally {
      this.running = false;
    }
    return summary;
  }
}
