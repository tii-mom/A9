// D-03 refund reserve / hot-wallet funds-safety accounting.
//
// The hot wallet (presaleHotWallet) is the wallet that signs every A9 delivery
// and every GRAM refund. New chest sales are paid into teamWallet (D-03 owner
// decision), so the hot wallet must hold enough GRAM for ALL of:
//
//   (a) refund principal still owed (pending + in-flight / broadcast-unknown)
//   (b) refund gas: one CHEST_REFUND_GAS_NANO (0.03 GRAM) per refund obligation
//   (c) delivery gas for paid-but-not-yet-broadcast orders: one
//       JETTON_TRANSFER_GAS_NANO (0.05 GRAM) per pending A9 delivery
//   (d) already-broadcast, unconfirmed spend: one delivery gas per A9 payout
//       that may have landed but is not CONFIRMED yet (BROADCASTING / SENT /
//       ambiguous / NEEDS_REVIEW with a tx hash). In-flight REFUND principal
//       and its gas are already inside (a)+(b); they are reported separately
//       as `unconfirmedCommitmentNano` for visibility, never double counted.
//   (+) a configurable safety buffer (A9_REFUND_RESERVE_BUFFER_NANO, default
//       0.1 GRAM).
//
// All amounts are integer strings in nanoGRAM (1 GRAM = 1e9 nanoGRAM) so the
// values survive D1/SQLite/JSON without float rounding. This module is pure
// (no I/O) and is shared by the payout daemon, operator-overview and the
// operations CLI. It NEVER signs, transfers or mutates state.
//
// IMPORTANT: the "suggestion table" at the bottom is advisory only. It is not
// a production rule and no wallet is topped up automatically. Card A9
// liabilities (D-10) are tracked separately and are NOT part of this GRAM
// reserve.
import { getChestCatalog, CHEST_REFUND_GAS_NANO } from './chest-engine.mjs';
import { JETTON_TRANSFER_GAS_NANO } from './presale-hotwallet.mjs';

export const REFUND_RESERVE_BUFFER_ENV = 'A9_REFUND_RESERVE_BUFFER_NANO';
export const DEFAULT_REFUND_RESERVE_BUFFER_NANO = 100_000_000n; // 0.1 GRAM
export const MIN_GRAM_FLOOR_ENV = 'A9_HOT_WALLET_MIN_GRAM_NANO';
export const DEFAULT_MIN_GRAM_FLOOR_NANO = 100_000_000n; // 0.1 GRAM

// Read from code constants; never invent values.
export const REFUND_GAS_RESERVE_NANO = BigInt(CHEST_REFUND_GAS_NANO); // 30_000_000 = 0.03 GRAM
export const FULFILLMENT_GAS_RESERVE_NANO = BigInt(JETTON_TRANSFER_GAS_NANO); // 50_000_000 = 0.05 GRAM

export const RESERVE_SCHEMA = 'a9-refund-reserve/1';

export class RefundReserveConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const unsigned = (value) => {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    try { return BigInt(value); } catch { return null; }
  }
  return null;
};

function parseEnvAmount(env, name, fallback, code) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new RefundReserveConfigError(code, `${name} must be a non-negative integer string of nanoGRAM`);
  }
  return BigInt(s);
}

/**
 * Resolve reserve configuration. Throws on malformed env so callers can fail
 * closed instead of silently using the default (which could under-reserve).
 */
export function resolveRefundReserveConfig(env = {}) {
  return {
    refundGasPerRefundNano: REFUND_GAS_RESERVE_NANO,
    fulfillmentGasPerOrderNano: FULFILLMENT_GAS_RESERVE_NANO,
    safetyBufferNano: parseEnvAmount(env, REFUND_RESERVE_BUFFER_ENV, DEFAULT_REFUND_RESERVE_BUFFER_NANO,
      'REFUND_RESERVE_BUFFER_INVALID'),
    minGramFloorNano: parseEnvAmount(env, MIN_GRAM_FLOOR_ENV, DEFAULT_MIN_GRAM_FLOOR_NANO,
      'REFUND_RESERVE_MIN_GRAM_INVALID'),
    sources: {
      refundGasPerRefundNano: 'CHEST_REFUND_GAS_NANO (chest-engine.mjs)',
      fulfillmentGasPerOrderNano: 'JETTON_TRANSFER_GAS_NANO (presale-hotwallet.mjs)',
      safetyBufferNano: REFUND_RESERVE_BUFFER_ENV,
      minGramFloorNano: MIN_GRAM_FLOOR_ENV,
    },
  };
}

function gramString(v) { return v === null ? null : v.toString(); }

function unknownReserve(reason, extra = {}) {
  return {
    schema: RESERVE_SCHEMA,
    status: 'UNKNOWN',
    coverage: 'UNKNOWN',
    gateOk: false,
    reason,
    hotWalletGramNano: null,
    requiredTotalGramNano: null,
    refundReserveNano: null,
    refundPrincipalNano: null,
    refundPrincipalPendingNano: null,
    refundPrincipalInFlightNano: null,
    refundGasReserveNano: null,
    refundGasPerRefundNano: REFUND_GAS_RESERVE_NANO.toString(),
    refundCount: null,
    pendingRefundCount: null,
    inFlightRefundCount: null,
    fulfillmentGasReserveNano: null,
    fulfillmentGasPerOrderNano: FULFILLMENT_GAS_RESERVE_NANO.toString(),
    pendingOrderCount: null,
    unconfirmedSpendNano: null,
    unconfirmedDeliveryGasNano: null,
    unconfirmedOrderCount: null,
    unconfirmedA9Raw: null,
    unconfirmedRefundPrincipalNano: null,
    unconfirmedRefundGasNano: null,
    unconfirmedCommitmentNano: null,
    safetyBufferNano: null,
    minGramFloorNano: null,
    surplusGramNano: null,
    gapGramNano: null,
    enabledGramNano: null,
    minGramFloor: null,
    suggestedTopUpGramNano: null,
    advisoryOnly: true,
    ...extra,
  };
}

/**
 * Compute the full GRAM reserve from ledger obligations + the hot wallet's
 * actual GRAM balance.
 *
 * `obligations` must be the output of ledgerObligations() (which now carries
 * the obligation counts required to budget per-item gas). Missing counts or
 * amounts yield status UNKNOWN — never a healthy zero.
 */
export function computeRefundReserve({ obligations, hotGramNano, env = {}, config = null } = {}) {
  let cfg;
  try { cfg = config || resolveRefundReserveConfig(env); }
  catch (error) {
    return unknownReserve(error?.code || 'REFUND_RESERVE_CONFIG_INVALID', { detail: error?.message || String(error) });
  }
  const hot = unsigned(hotGramNano);
  const pendingRefund = unsigned(obligations?.pendingRefundNano);
  const inFlightRefund = unsigned(obligations?.inFlightRefundNano);
  const pendingRefundCount = Number.isSafeInteger(obligations?.pendingRefundCount) && obligations.pendingRefundCount >= 0
    ? obligations.pendingRefundCount : null;
  const inFlightRefundCount = Number.isSafeInteger(obligations?.inFlightRefundCount) && obligations.inFlightRefundCount >= 0
    ? obligations.inFlightRefundCount : null;
  const pendingOrderCount = Number.isSafeInteger(obligations?.pendingOrderCount) && obligations.pendingOrderCount >= 0
    ? obligations.pendingOrderCount : null;
  const inFlightOrderCount = Number.isSafeInteger(obligations?.inFlightOrderCount) && obligations.inFlightOrderCount >= 0
    ? obligations.inFlightOrderCount : null;
  const inFlightOrderA9 = obligations?.inFlightOrderA9Raw == null ? 0n : unsigned(obligations.inFlightOrderA9Raw);
  if (hot === null || pendingRefund === null || inFlightRefund === null || pendingRefundCount === null
      || inFlightRefundCount === null || pendingOrderCount === null || inFlightOrderCount === null
      || inFlightOrderA9 === null) {
    return unknownReserve('RESERVE_OBLIGATIONS_INCOMPLETE', {
      hotWalletGramNano: gramString(hot),
      safetyBufferNano: cfg.safetyBufferNano.toString(),
      minGramFloorNano: cfg.minGramFloorNano.toString(),
    });
  }

  const refundPrincipalNano = pendingRefund + inFlightRefund;
  const refundCount = pendingRefundCount + inFlightRefundCount;
  const refundGasReserveNano = BigInt(refundCount) * cfg.refundGasPerRefundNano;
  const refundReserveNano = refundPrincipalNano + refundGasReserveNano;
  const fulfillmentGasReserveNano = BigInt(pendingOrderCount) * cfg.fulfillmentGasPerOrderNano;
  // Already-broadcast/ambiguous A9 deliveries: their jetton amount is A9 (not
  // GRAM) and remains in the A9 inventory reserve; GRAM gas may still leave the
  // hot wallet, so it is reserved here.
  const unconfirmedDeliveryGasNano = BigInt(inFlightOrderCount) * cfg.fulfillmentGasPerOrderNano;
  const unconfirmedRefundGasNano = BigInt(inFlightRefundCount) * cfg.refundGasPerRefundNano;
  const unconfirmedSpendNano = unconfirmedDeliveryGasNano;
  const requiredTotalGramNano = refundReserveNano + fulfillmentGasReserveNano
    + unconfirmedSpendNano + cfg.safetyBufferNano;

  const surplus = hot - requiredTotalGramNano;
  const gap = surplus < 0n ? -surplus : 0n;
  const afterReserve = surplus < 0n ? 0n : surplus;
  const minFloorShort = surplus < cfg.minGramFloorNano;
  const gateOk = !minFloorShort; // hot >= requiredTotal + minGramFloor
  const suggestedTopUp = gateOk ? 0n : (requiredTotalGramNano + cfg.minGramFloorNano - hot);
  const status = gap > 0n ? 'SHORTFALL' : minFloorShort ? 'GAS_FLOOR_LOW' : 'OK';
  const coverage = gap > 0n ? 'SHORTFALL' : 'COVERED';

  return {
    schema: RESERVE_SCHEMA,
    status,
    coverage,
    gateOk,
    reason: status === 'OK' ? null : status === 'SHORTFALL' ? 'HOT_WALLET_GRAM_BELOW_REQUIRED_RESERVE' : 'HOT_WALLET_GRAM_BELOW_MIN_FLOOR_AFTER_RESERVE',
    hotWalletGramNano: hot.toString(),
    requiredTotalGramNano: requiredTotalGramNano.toString(),
    refundReserveNano: refundReserveNano.toString(),
    refundPrincipalNano: refundPrincipalNano.toString(),
    refundPrincipalPendingNano: pendingRefund.toString(),
    refundPrincipalInFlightNano: inFlightRefund.toString(),
    refundGasReserveNano: refundGasReserveNano.toString(),
    refundGasPerRefundNano: cfg.refundGasPerRefundNano.toString(),
    refundCount,
    pendingRefundCount,
    inFlightRefundCount,
    fulfillmentGasReserveNano: fulfillmentGasReserveNano.toString(),
    fulfillmentGasPerOrderNano: cfg.fulfillmentGasPerOrderNano.toString(),
    pendingOrderCount,
    unconfirmedSpendNano: unconfirmedSpendNano.toString(),
    unconfirmedDeliveryGasNano: unconfirmedDeliveryGasNano.toString(),
    unconfirmedOrderCount: inFlightOrderCount,
    unconfirmedA9Raw: inFlightOrderA9.toString(),
    unconfirmedRefundPrincipalNano: inFlightRefund.toString(),
    unconfirmedRefundGasNano: unconfirmedRefundGasNano.toString(),
    // Informational non-GRAM total of everything unconfirmed; overlaps (a)/(b)
    // for in-flight refunds, so NEVER add this to requiredTotalGramNano.
    unconfirmedCommitmentNano: (inFlightRefund + unconfirmedRefundGasNano + unconfirmedDeliveryGasNano).toString(),
    safetyBufferNano: cfg.safetyBufferNano.toString(),
    minGramFloorNano: cfg.minGramFloorNano.toString(),
    surplusGramNano: surplus.toString(),
    gapGramNano: gap.toString(),
    availableAfterReserveGramNano: afterReserve.toString(),
    suggestedTopUpGramNano: suggestedTopUp.toString(),
    advisoryOnly: true,
    sources: cfg.sources,
  };
}

/** Legacy helper: coverage of the GRAM balance against an arbitrary reserve. */
export function reserveCoverage(hotGramNano, reserveNano) {
  const hot = unsigned(hotGramNano);
  const reserve = unsigned(reserveNano);
  if (hot === null || reserve === null) return 'UNKNOWN';
  if (reserve === 0n) return 'NONE_DUE';
  return hot < reserve ? 'SHORTFALL' : 'COVERED';
}

/**
 * Advisory per-tier table: "one refund pending + one delivery pending + safety
 * buffer" for each active SKU. NOT a production hard-coded
 * rule; the real reserve is always computed from live obligations.
 */
export function buildReserveSuggestionTable({ env = {}, config = null } = {}) {
  const cfg = config || resolveRefundReserveConfig(env);
  const tiers = [];
  for (const [skuId, sku] of Object.entries(getChestCatalog(env.A9_CHEST_REWARD_VERSION,env.A9_REALM_EDITION))) {
    const priceNano = BigInt(sku.priceNano);
    const deliveryFeeNano = BigInt(sku.deliveryFeeNano);
    const totalPayNano = priceNano + deliveryFeeNano;
    // A refund returns the received payment minus the published refund fee/gas
    // (0.03 GRAM). The retained fee is what pays the refund gas; the reserve
    // still budgets both explicitly so the total equals the full receipt.
    const refundPrincipalNano = totalPayNano - REFUND_GAS_RESERVE_NANO;
    const refundGasNano = cfg.refundGasPerRefundNano;
    const deliveryGasNano = cfg.fulfillmentGasPerOrderNano;
    const bufferNano = cfg.safetyBufferNano;
    const totalNano = refundPrincipalNano + refundGasNano + deliveryGasNano + bufferNano;
    tiers.push({
      skuId, tier: sku.tier, label: sku.zh,
      priceNano: priceNano.toString(),
      priceGram: sku.priceGram,
      totalPayNano: totalPayNano.toString(),
      totalPayGram: sku.totalPayGram,
      refundPrincipalNano: refundPrincipalNano.toString(),
      refundGasNano: refundGasNano.toString(),
      deliveryGasNano: deliveryGasNano.toString(),
      bufferNano: bufferNano.toString(),
      totalNano: totalNano.toString(),
      totalGram: gramToDecimal(totalNano),
      note: '建议值：1 笔待退(本金+退款 gas) + 1 笔待履约(发货 gas) + 1 份安全 buffer；以实际 obligations 实时计算为准',
    });
  }
  return {
    schema: 'a9-refund-reserve-suggestion/1',
    advisoryOnly: true,
    productionRule: false,
    note: '仅为业主决定补足金额的参考测算，不是生产写死规则；实际储备 = 实时待退/在途本金 + 退款 gas + 待履约发货 gas + 已广播未确认 gas + buffer。',
    assumptions: {
      perTier: '1 笔待退 + 1 笔待履约 + 1 份安全 buffer',
      refundGasPerRefundNano: cfg.refundGasPerRefundNano.toString(),
      deliveryGasPerOrderNano: cfg.fulfillmentGasPerOrderNano.toString(),
      safetyBufferNano: cfg.safetyBufferNano.toString(),
      sources: cfg.sources,
    },
    tiers,
  };
}

export function gramToDecimal(nano) {
  if (nano === null || nano === undefined) return null;
  let v;
  try { v = BigInt(nano); } catch { return null; }
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  const whole = abs / 1_000_000_000n;
  const frac = (abs % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${sign}${whole}${frac ? '.' + frac : ''}`;
}

export function formatGramNano(nano) {
  const s = gramToDecimal(nano);
  return s === null ? '待核验' : `${s} GRAM`;
}

export function formatA9Raw(raw) {
  if (raw === null || raw === undefined) return '待核验';
  let v;
  try { v = BigInt(raw); } catch { return '待核验'; }
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  const whole = abs / 1_000_000_000n;
  const frac = (abs % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${sign}${whole}${frac ? '.' + frac : ''} A9`;
}
