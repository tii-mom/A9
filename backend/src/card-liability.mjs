// D-10 card A9 liability accounting (read-only, pure).
//
// Covers the A9 liabilities that sit OUTSIDE the chest GRAM refund reserve:
//   * card market partial payments / refund review / unresolved REFUND_QUEUE
//     events (seller net + team fee paid to the seller/team wallets);
//   * paid-but-unfulfilled / disputed FUSE and OFFICIAL_CAP payment intents;
//   * unresolved stake intents (card-lock only; no A9 transfer is recorded by
//     this flow, so its A9 liability is 0 until a fee/deposit is introduced).
//
// This module NEVER signs, transfers, refunds or edits cards. It only reports
// what the existing ledger can prove and explicitly lists what needs an owner
// decision. Card A9 liabilities are NOT included in the unified GRAM refund
// reserve unless a future owner-approved policy says so; until then the safe
// default remains: all card market/fuse/official-cap/stake switches stay off.
import { addressKey } from './ton-address.mjs';

const big = (value) => {
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    try { return BigInt(value); } catch { return null; }
  }
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
};

function parseDetail(detailJson) {
  if (detailJson && typeof detailJson === 'object') return detailJson;
  if (typeof detailJson !== 'string' || !detailJson.trim()) return null;
  try {
    const value = JSON.parse(detailJson);
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

const sameAddress = (a, b) => {
  if (!a || !b) return false;
  try { return addressKey(a) === addressKey(b); } catch { return false; }
};

function eventTime(e) { return Number(e?.created_at || 0); }

function sortByTime(rows) { return [...rows].sort((a, b) => eventTime(a) - eventTime(b)); }

/**
 * Summarize card liabilities from plain rows.
 * `rows` = { listings, paidIntents, events, stakeIntents }
 * Missing arrays are treated as "no evidence" only when `tablesAvailable` is
 * true; callers that could not read a table must pass `tablesMissing` so the
 * report stays UNKNOWN instead of a healthy zero.
 */
export function summarizeCardLiability({
  listings = [], paidIntents = [], events = [], stakeIntents = [],
  nowSec = Math.floor(Date.now() / 1000), tablesMissing = [], tablesAvailable = true,
} = {}) {
  const anomalies = [];
  const items = [];
  const missing = Array.isArray(tablesMissing) ? [...tablesMissing] : [];
  if (!tablesAvailable || missing.length) {
    return {
      schema: 'a9-card-liability/1',
      status: 'UNKNOWN',
      generatedAt: new Date(nowSec * 1000).toISOString(),
      reason: 'CARD_LIABILITY_SCHEMA_MISSING',
      missingTables: missing,
      counts: {
        marketOpen: null, marketPartialPayment: null, marketRefundReview: null,
        marketRefundQueueUnresolved: null, paidIntentsOpen: null, paidIntentReview: null,
        paidIntentOverdue: null, stakeReview: null, stakePrepared: null,
      },
      a9AtRiskRaw: null,
      reserveIncluded: false,
      reservePolicy: 'NOT_IN_UNIFIED_GRAM_RESERVE',
      items: [], anomalies: [{ code: 'CARD_LIABILITY_SCHEMA_MISSING', detail: `missing tables: ${missing.join(',') || 'unknown'}` }],
      ownerDecisions: cardOwnerDecisions(),
      limitations: cardLimitations(),
    };
  }

  const listingById = new Map(listings.map(l => [l.listing_id, l]));
  const listingByCard = new Map(listings.filter(l => l.card_id).map(l => [l.card_id, l]));
  const eventsByListing = new Map();
  const eventsByIntent = new Map();
  for (const e of sortByTime(events)) {
    const detail = parseDetail(e.detail_json);
    const listingId = detail?.listingId || (e.card_id && listingByCard.get(e.card_id)?.listing_id) || null;
    if (listingId) {
      const list = eventsByListing.get(listingId) || [];
      list.push({ ...e, detail });
      eventsByListing.set(listingId, list);
    }
    const intentId = detail?.intentId || (typeof e.event_id === 'string' && e.event_id.startsWith('paid-review:')
      ? e.event_id.slice('paid-review:'.length) : null);
    if (intentId) {
      const list = eventsByIntent.get(intentId) || [];
      list.push({ ...e, detail });
      eventsByIntent.set(intentId, list);
    }
  }

  // ---------- 1) Card market: partial payment / refund review / REFUND_QUEUE
  let marketOpen = 0, marketPartial = 0, marketRefundReview = 0, marketRefundQueue = 0;
  let marketAtRisk = 0n;
  const seenListings = new Set();

  const addMarketItem = (listing, kind, data) => {
    marketOpen += 1;
    items.push({
      category: 'MARKET', kind, listingId: listing.listing_id, cardId: listing.card_id || null,
      tier: listing.tier || null, listingStatus: listing.status || null,
      reconcileStatus: listing.reconcile_status || null,
      sellerWallet: listing.seller_wallet_address || null,
      teamFeeWallet: listing.team_fee_wallet_address || null,
      buyerWallet: listing.buyer_wallet_address || null,
      ...data,
      reserveIncluded: false,
      fundingSource: 'ORIGINAL_RECIPIENT_WALLET',
      platformBackstop: 'UNDECIDED_OWNER_POLICY',
      requiresOwnerDecision: true,
    });
  };

  for (const listing of listings) {
    const evs = eventsByListing.get(listing.listing_id) || [];
    const partialEv = [...evs].reverse().find(e => e.event_type === 'PARTIAL_PAYMENT_RECONCILE');
    const prepareEv = [...evs].reverse().find(e => e.event_type === 'MARKET_REFUND_PREPARED');
    const resolutionEv = [...evs].reverse().find(e => ['MARKET_PARTIAL_RESOLVED', 'MARKET_REFUND_RELEASED', 'MARKET_ZERO_PAYMENT_RELEASED'].includes(e.event_type));
    // Replayed REFUND_QUEUE events for the same payment tx must not double the
    // exposure; keep the latest event per txHash (or event_id when no txHash).
    const queueByKey = new Map();
    for (const e of evs.filter(e => e.event_type === 'REFUND_QUEUE')) {
      queueByKey.set(e.detail?.txHash || e.event_id, { ...e });
    }
    const refundQueueEvents = [...queueByKey.values()];
    const inReview = listing.status === 'LOCKED' && ['PARTIAL_PAYMENT', 'REFUND_REVIEW'].includes(listing.reconcile_status);
    const paymentSubmitted = Number(listing.payment_submitted || 0) === 1;

    // Materialize a per-listing exposure from the best available evidence.
    let paidEvidence = null;
    if (partialEv) {
      const transfers = Array.isArray(partialEv.detail?.matchedTransfers) ? partialEv.detail.matchedTransfers : [];
      let total = 0n, valid = true;
      const legs = [];
      for (const t of transfers) {
        const amt = big(t?.amountRaw);
        if (amt === null) { valid = false; break; }
        total += amt;
        legs.push({ wallet: t.destination || null, amountRaw: amt.toString(), txHash: t.txHash || null });
      }
      if (!valid) anomalies.push({ code: 'CARD_MARKET_AMOUNT_INVALID', detail: 'PARTIAL_PAYMENT_RECONCILE matchedTransfers has invalid amountRaw', key: listing.listing_id });
      else if (transfers.length) paidEvidence = { total, legs };
    }
    let refundPlan = null;
    if (prepareEv && Array.isArray(prepareEv.detail?.plan) && prepareEv.detail.plan.length) {
      let total = 0n, valid = true;
      const legs = [];
      for (const leg of prepareEv.detail.plan) {
        const amt = big(leg?.amountRaw);
        if (amt === null) { valid = false; break; }
        total += amt;
        legs.push({ wallet: leg.senderAddress || null, amountRaw: amt.toString(), recipient: leg.recipient || null, txHash: leg.paymentTxHash || null });
      }
      if (!valid) anomalies.push({ code: 'CARD_MARKET_AMOUNT_INVALID', detail: 'MARKET_REFUND_PREPARED plan has invalid amountRaw', key: listing.listing_id });
      else refundPlan = { total, legs };
    }
    let queueTotal = 0n, queueValid = true;
    const queueLegs = [];
    for (const e of refundQueueEvents) {
      const s = big(e.detail?.sellerPaidA9Raw), t = big(e.detail?.teamFeePaidA9Raw);
      if (s === null || t === null) { queueValid = false; continue; }
      queueTotal += s + t;
      if (s > 0n) queueLegs.push({ wallet: listing.seller_wallet_address || null, amountRaw: s.toString(), source: 'seller_net' });
      if (t > 0n) queueLegs.push({ wallet: listing.team_fee_wallet_address || null, amountRaw: t.toString(), source: 'team_fee' });
    }
    if (!queueValid) anomalies.push({ code: 'CARD_REFUND_QUEUE_AMOUNT_INVALID', detail: 'REFUND_QUEUE event has invalid paid amount', key: listing.listing_id });
    const queueOpen = refundQueueEvents.length > 0 && !resolutionEv && !['FILLED'].includes(listing.status);

    const sellerNet = big(listing.seller_net_a9_raw);
    const teamFee = big(listing.team_fee_a9_raw);
    const contracted = sellerNet !== null && teamFee !== null ? sellerNet + teamFee : null;

    let exposure = 0n;
    let basis = null;
    if (inReview || (paymentSubmitted && !resolutionEv && listing.status === 'LOCKED')) {
      // Prefer the prepared refund plan (what was actually paid), then partial
      // evidence, then the contracted amount as a conservative ceiling.
      if (refundPlan) { exposure = refundPlan.total; basis = 'refund_plan'; }
      else if (paidEvidence) { exposure = paidEvidence.total; basis = 'partial_payment_evidence'; }
      else if (contracted !== null) { exposure = contracted; basis = 'contracted_max_no_payment_evidence'; }
      else { anomalies.push({ code: 'CARD_MARKET_AMOUNT_INVALID', detail: 'listing seller_net/team_fee invalid or missing', key: listing.listing_id }); }
      if (queueOpen && queueTotal > exposure) { exposure = queueTotal; basis = 'refund_queue_evidence'; }
      const kind = listing.reconcile_status === 'REFUND_REVIEW' ? 'REFUND_REVIEW'
        : listing.reconcile_status === 'PARTIAL_PAYMENT' ? 'PARTIAL_PAYMENT'
        : 'PAYMENT_SUBMITTED_UNVERIFIED';
      if (kind === 'REFUND_REVIEW') marketRefundReview += 1; else if (kind === 'PARTIAL_PAYMENT') marketPartial += 1;
      const sellerLeg = refundPlan?.legs?.find(l => sameAddress(l.wallet, listing.seller_wallet_address))
        || paidEvidence?.legs?.find(l => sameAddress(l.wallet, listing.seller_wallet_address));
      const teamLeg = refundPlan?.legs?.find(l => sameAddress(l.wallet, listing.team_fee_wallet_address))
        || paidEvidence?.legs?.find(l => sameAddress(l.wallet, listing.team_fee_wallet_address));
      addMarketItem(listing, kind, {
        exposureA9Raw: exposure.toString(),
        amountBasis: basis,
        paidEvidenceA9Raw: paidEvidence ? paidEvidence.total.toString() : null,
        refundPlanA9Raw: refundPlan ? refundPlan.total.toString() : null,
        contractedA9Raw: contracted !== null ? contracted.toString() : null,
        refundPlanLegs: refundPlan?.legs || [],
        paidEvidenceLegs: paidEvidence?.legs || [],
        refundQueueA9Raw: queueOpen ? queueTotal.toString() : null,
        responsibility: {
          sellerWallet: listing.seller_wallet_address || null,
          teamFeeWallet: listing.team_fee_wallet_address || null,
          sellerLegA9Raw: sellerLeg?.amountRaw ?? null,
          teamLegA9Raw: teamLeg?.amountRaw ?? null,
          note: '卖家净额由卖家原收款地址退；团队费由团队钱包退；平台兜底未定义',
        },
        recommendedAction: '按 market-resolution 既有流程：先 PREPARE_REFUND 登记协商记录与退款计划，核对每笔原收款方退款 txHash 后才释放；无自动退款/转账',
        agreementRef: prepareEv?.detail?.agreementRef || null,
      });
      marketAtRisk += exposure;
      seenListings.add(listing.listing_id);
    } else if (queueOpen) {
      exposure = queueTotal;
      basis = 'refund_queue_evidence';
      marketRefundQueue += 1;
      addMarketItem(listing, 'REFUND_QUEUE_UNRESOLVED', {
        exposureA9Raw: exposure.toString(), amountBasis: basis,
        refundQueueA9Raw: queueTotal.toString(),
        refundQueueLegs: queueLegs,
        refundQueueReasons: [...new Set(refundQueueEvents.map(e => e.detail?.reason).filter(Boolean))],
        paidEvidenceA9Raw: null, refundPlanA9Raw: null,
        contractedA9Raw: contracted !== null ? contracted.toString() : null,
        responsibility: {
          sellerWallet: listing.seller_wallet_address || null,
          teamFeeWallet: listing.team_fee_wallet_address || null,
          sellerLegA9Raw: queueLegs.filter(l => l.source === 'seller_net').reduce((s, l) => s + BigInt(l.amountRaw), 0n).toString(),
          teamLegA9Raw: queueLegs.filter(l => l.source === 'team_fee').reduce((s, l) => s + BigInt(l.amountRaw), 0n).toString(),
          note: 'REFUND_QUEUE 事件仅登记异常，尚无自动退款/核验闭环；需人工核对原收款方并补齐退款凭据',
        },
        recommendedAction: '人工核对 REFUND_QUEUE 事件对应付款；未结清前不得把该 listing 当作无责；不要自动重发',
      });
      marketAtRisk += exposure;
      seenListings.add(listing.listing_id);
    }
  }
  // Market events that reference a missing listing row cannot be reconciled.
  for (const listingId of eventsByListing.keys()) {
    if (!listingById.has(listingId)) {
      const evs = eventsByListing.get(listingId) || [];
      if (evs.some(e => ['PARTIAL_PAYMENT_RECONCILE', 'REFUND_QUEUE', 'MARKET_REFUND_PREPARED'].includes(e.event_type))) {
        anomalies.push({ code: 'CARD_MARKET_ORPHAN_EVENT', detail: 'market event references missing listing', key: listingId });
      }
    }
  }

  // ---------- 2) Paid card intents (FUSE / OFFICIAL_CAP)
  let paidOpen = 0, paidReview = 0, paidOverdue = 0;
  let paidReviewRisk = 0n, paidOverdueRisk = 0n, paidOpenRisk = 0n;
  for (const row of paidIntents) {
    if (row.output_card_id || row.cancelled_at != null) continue;
    paidOpen += 1;
    const amt = big(row.amount_raw);
    const evs = eventsByIntent.get(row.intent_id) || [];
    const reviewEv = evs.find(e => e.event_type === 'PAID_CARD_REVIEW' || e.event_id === 'paid-review:' + row.intent_id);
    const expired = Number(row.expires_at || 0) > 0 && nowSec >= Number(row.expires_at) + 86400;
    const kind = row.kind === 'OFFICIAL_CAP' ? 'OFFICIAL_CAP' : row.kind === 'FUSE' ? 'FUSE' : String(row.kind || 'UNKNOWN');
    if (amt === null) {
      anomalies.push({ code: 'CARD_PAID_INTENT_AMOUNT_INVALID', detail: 'quest_card_paid_intents.amount_raw invalid', key: row.intent_id });
    } else {
      paidOpenRisk += amt;
    }
    let status = reviewEv ? 'PAID_CARD_REVIEW' : expired ? 'PAID_INTENT_OVERDUE_UNVERIFIED' : 'PAYMENT_WINDOW_OPEN';
    if (reviewEv) {
      paidReview += 1;
      if (amt !== null) paidReviewRisk += amt;
    } else if (expired) {
      paidOverdue += 1;
      if (amt !== null) paidOverdueRisk += amt;
    }
    if (reviewEv || expired) {
      items.push({
        category: 'PAID_CARD_INTENT', kind: status,
        intentId: row.intent_id, cardKind: kind, tier: row.tier || null,
        userWallet: row.wallet_address || null,
        amountA9Raw: amt === null ? null : amt.toString(),
        recipientWallet: row.recipient || null,
        createdAt: Number(row.created_at || 0) || null,
        expiresAt: Number(row.expires_at || 0) || null,
        outputCardId: null,
        reviewFlagged: Boolean(reviewEv),
        reviewEventId: reviewEv?.event_id || null,
        // The store does not persist a dedicated "payment confirmed" flag for
        // FUSE/OFFICIAL_CAP: absence of output_card_id means "not fulfilled";
        // whether A9 actually arrived is only provable via on-chain evidence.
        paymentEvidencePersisted: false,
        fundingSource: 'TEAM_WALLET_A9_RECEIPT',
        responsibility: {
          recipientWallet: row.recipient || null,
          note: '合成费/官方封顶价由团队钱包收取；已付但未履约时由哪个钱包退、是否自动退尚无业主规则',
        },
        reserveIncluded: false,
        platformBackstop: 'UNDECIDED_OWNER_POLICY',
        requiresOwnerDecision: true,
        recommendedAction: '先按既有 resolvePaidCardIntent 复核链上付款/无付款；已付款未履约只能人工记录，不得自动退款；不要重新发货',
      });
    }
  }

  // ---------- 3) Stake intents (card-lock only)
  let stakeReview = 0, stakePrepared = 0;
  for (const row of stakeIntents) {
    const status = String(row.status || '');
    const prepared = row.signing_prepared_at != null;
    if (status === 'REVIEW') {
      stakeReview += 1;
      items.push({
        category: 'STAKE_INTENT', kind: 'STAKE_REVIEW',
        intentId: row.intent_id, roundId: row.round_id ?? null, userWallet: row.wallet_address || null,
        cardCount: Number(row.card_count || 0), highestTier: row.highest_tier || null,
        totalFaceRaw: row.total_face_raw || null, stakeTxHash: row.stake_tx_hash || null,
        cardVerified: Number(row.card_verified || 0) === 1,
        a9AmountRaw: '0',
        fundingSource: 'NO_A9_TRANSFER_IN_STAKE_FLOW',
        responsibility: { note: '锁仓意图只锁卡；现有表无 A9 付款字段。锁仓核验失败仅涉及卡状态释放，不构成 A9 退款义务' },
        reserveIncluded: false, requiresOwnerDecision: false,
        recommendedAction: '按既有 stake review 流程核验链上记录；无付款才释放卡；不得自动改 A9 资金',
      });
    } else if (status === 'PENDING' && prepared) {
      stakePrepared += 1;
    }
  }

  const hasOpen = marketOpen > 0 || paidReview > 0 || paidOverdue > 0 || stakeReview > 0;
  const invalid = anomalies.some(a => a.code.endsWith('_AMOUNT_INVALID') || a.code === 'CARD_LIABILITY_SCHEMA_MISSING');
  const status = invalid ? 'UNKNOWN' : hasOpen ? 'ACTION_REQUIRED' : 'CLEAR';
  const a9AtRiskRaw = marketAtRisk + paidReviewRisk + paidOverdueRisk;

  return {
    schema: 'a9-card-liability/1',
    status,
    generatedAt: new Date(nowSec * 1000).toISOString(),
    reserveIncluded: false,
    reservePolicy: 'NOT_IN_UNIFIED_GRAM_RESERVE',
    note: '卡类 A9 责任仅作核算展示，不自动退款/转账；默认卡类开关保持关闭，资金规则待业主决定',
    counts: {
      marketOpen, marketPartialPayment: marketPartial, marketRefundReview: marketRefundReview,
      marketRefundQueueUnresolved: marketRefundQueue,
      paidIntentsOpen: paidOpen, paidIntentReview: paidReview, paidIntentOverdue: paidOverdue,
      stakeReview, stakePrepared,
    },
    amounts: {
      marketExposureA9Raw: marketAtRisk.toString(),
      paidIntentReviewA9Raw: paidReviewRisk.toString(),
      paidIntentOverdueA9Raw: paidOverdueRisk.toString(),
      paidIntentsOpenA9Raw: paidOpenRisk.toString(),
      totalA9AtRiskRaw: a9AtRiskRaw.toString(),
    },
    a9AtRiskRaw: a9AtRiskRaw.toString(),
    items,
    anomalies,
    ownerDecisions: cardOwnerDecisions(),
    limitations: cardLimitations(),
  };
}

export function cardOwnerDecisions() {
  return [
    '卡市场部分付款/退款：由原收款方退回（卖家净额→卖家钱包，团队费→团队钱包）。卖家失联/不配合时平台是否用 teamWallet/treasury 垫付未定；当前默认不垫付、不自动转账。',
    '合成/官方购卡已付款未履约（PAID_CARD_REVIEW）：收费进入团队钱包；由哪个钱包、按何规则退款未定；当前无自动退款。',
    '是否把卡类 A9 退款义务纳入统一 reserve（以及用 GRAM 还是 A9 计提、计提比例、告警线）未定；当前明确不纳入统一 GRAM reserve。',
    '是否开设卡类专用 A9 退款准备金（钱包/金额/补足 SOP/告警）未定；未定前保持 A9_CARD_MARKET_ENABLED/A9_CARD_FUSE_ENABLED/A9_CARD_OFFICIAL_CAP_ENABLED/A9_CARD_STAKE_ENABLED 为 0。',
    '锁仓失败：当前锁仓仅锁卡、无 A9 资金流；若未来引入锁仓费/押金，需另立 A9 责任与退款规则。',
    '是否需要自动/半自动卡类退款工具（涉及签名授权）未定；任何自动退款/转账需另立授权。',
  ];
}

export function cardLimitations() {
  return [
    '合成/官方购卡付费单没有持久化“链上已付款”布尔字段；PAID_CARD_REVIEW/PAID_INTENT_UNRESOLVED 只说明“已付款或仍待核验”，未复核前不能当作确定已付。',
    'REFUND_QUEUE 事件只是异常登记，没有配对的退款凭据/状态字段；本报告按“未解决事件”计待退，可能含已线下处理但未回写凭据的项。',
    '卡市场退款计划读取 MARKET_REFUND_PREPARED 事件；实际退款核验结果只在 MARKET_PARTIAL_RESOLVED/链上凭据中，报告不重新扫链。',
    '未读取/不修改私钥、助记词、签名器；不产生任何链上或数据库写操作。',
  ];
}

export function formatCardLiabilityReport(report) {
  const lines = [];
  lines.push(`A9 卡类 A9 责任核算 · ${report.generatedAt?.slice(0, 16).replace('T', ' ')} UTC · ${report.status}`);
  if (report.status === 'UNKNOWN') {
    lines.push(`  [待核验] ${report.reason || report.anomalies?.[0]?.code || 'UNKNOWN'}${report.missingTables?.length ? '；缺表: ' + report.missingTables.join(', ') : ''}`);
  }
  const c = report.counts || {};
  lines.push(`  [市场] 待处置 ${c.marketOpen ?? '待核验'} 笔（部分付款 ${c.marketPartialPayment ?? '待核验'}，退款核对 ${c.marketRefundReview ?? '待核验'}，REFUND_QUEUE 未结 ${c.marketRefundQueueUnresolved ?? '待核验'}）；在险/待退 ${formatA9(report.amounts?.marketExposureA9Raw)}`);
  lines.push(`  [付费卡单] 未完成 ${c.paidIntentsOpen ?? '待核验'} 笔（复核标记 ${c.paidIntentReview ?? '待核验'}，过期未核验 ${c.paidIntentOverdue ?? '待核验'}）；复核/过期参考 ${formatA9(report.amounts?.paidIntentReviewA9Raw)} / ${formatA9(report.amounts?.paidIntentOverdueA9Raw)}`);
  lines.push(`  [锁仓] REVIEW ${c.stakeReview ?? '待核验'} 笔，待签名 ${c.stakePrepared ?? '待核验'} 笔；锁仓流程无 A9 转账，A9 责任 0`);
  lines.push(`  [统一准备金] ${report.reserveIncluded === true ? '是' : '否（待业主决定；不自动退款/转账，默认卡类开关关闭）'}`);
  if (report.items?.length) lines.push(`  [明细] ${report.items.length} 项（--json 查看）`);
  if (report.anomalies?.length) lines.push(`  [异常] ${report.anomalies.map(a => a.code).join(', ')}`);
  return lines.join('\n');
}

function formatA9(raw) {
  if (raw === null || raw === undefined) return '待核验';
  try {
    const v = BigInt(raw);
    const whole = v / 1_000_000_000n;
    const frac = (v % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
    return `${whole}${frac ? '.' + frac : ''} A9`;
  } catch { return '待核验'; }
}
