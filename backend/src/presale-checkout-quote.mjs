import {POOL_SKUS} from './paid-chest-rewards.mjs';
import { addressKey, parseTonAddress, normalizeTonAddress } from './ton-address.mjs';
import { parseDecimalUnits } from './money.mjs';
import { hasRewardIds, BLIND_CHEST_VERSION, blindChestSpec, FIXED_CHEST_VERSION, LEGACY_CHEST_VERSION } from './paid-chest-rewards.mjs';

const VERSION = 2;
// Older workers cannot treat a direct quote as a new payment authorization.
const DIRECT_VERSION = 3;

// Version 2 requires an explicit offer. A damaged v2 must never fall back to v1,
// and v1-only checkout readers must not accept a v2 order.
export function chestRewardVersion(quote) {
  const spec = blindChestSpec(quote?.skuId);
  if(POOL_SKUS.includes(quote?.skuId)&&(!Number.isSafeInteger(quote.poolRevision)||quote.poolRevision<0))return null;
  if (hasRewardIds(quote?.skuId) && !Object.hasOwn(quote,'quantity')) return null;
  if (quote && Object.hasOwn(quote,'quantity') &&
      (!spec || !Number.isInteger(quote.quantity) || quote.quantity < 1 || quote.quantity > 10 ||
       quote.deliveryFeeNano !== '60000000')) return null;
  if (spec) {
    const count = BigInt(quote.quantity ?? 1);
    const base = parseDecimalUnits(spec.baseA9);
    return quote.chestRewardVersion === BLIND_CHEST_VERSION &&
      ((quote.version === VERSION && !Object.hasOwn(quote, 'entry')) ||
       (quote.version === DIRECT_VERSION && quote.entry === 'direct-v1')) &&
      quote.openMode === 'INSTANT' && quote.baseA9Raw === String(base * count) &&
      quote.maxBoostA9Raw === String((parseDecimalUnits(spec.maxA9) - base) * count) &&
      quote.principalNano === String(parseDecimalUnits(spec.priceGram) * count) ? BLIND_CHEST_VERSION : null;
  }
  if (quote?.version === 1 && !Object.hasOwn(quote, 'chestRewardVersion')) return LEGACY_CHEST_VERSION;
  if (quote?.version === DIRECT_VERSION && quote.entry === 'direct-v1' &&
      quote.chestRewardVersion === FIXED_CHEST_VERSION) return FIXED_CHEST_VERSION;
  if (quote?.version === VERSION && quote.chestRewardVersion === FIXED_CHEST_VERSION) return FIXED_CHEST_VERSION;
  return null;
}
const REFUND_POLICY = 'return-gas-minimum-v1';
const validNat = value => typeof value === 'string' && /^(0|[1-9]\d{0,35})$/.test(value);
const net = value => value === null || value === 'testnet' || value === 'mainnet';
const identity = (order) => ({
  orderId: order.orderId,
  walletKey: order.walletKey,
  skuId: order.skuId,
  openMode: order.openMode,
  baseA9Raw: String(order.a9AmountRaw),
  memo: order.memo,
  createdAt: order.createdAt,
  expiresAt: order.expiresAt,
  principalNano: String(order.tonNano),
});

// `saleWalletAddress` is the wallet that receives new chest-sales GRAM
// (owner decision 2026-12-18: teamWallet). `hotWalletAddress` is kept as the
// legacy fallback/old-order payTo and as the refund/fulfilment gas wallet.
export function makeCheckoutQuote(order, { network, jettonMasterAddress, saleWalletAddress, hotWalletAddress, deliveryFeeNano, refundFeeNano, userFaultFeeNano }) {
  let payTo = saleWalletAddress || hotWalletAddress;
  if (order.direct) {
    for (const value of [payTo, jettonMasterAddress]) {
      const parsed = parseTonAddress(value);
      if (network !== 'mainnet' || parsed?.workchain !== 0 || parsed.testOnly)
        throw new TypeError('INVALID_CHECKOUT_QUOTE');
    }
    payTo = normalizeTonAddress(payTo);
    jettonMasterAddress = normalizeTonAddress(jettonMasterAddress);
  }
  const spec = blindChestSpec(order.skuId);
  const draft = {
    ...(order.direct ? {version:DIRECT_VERSION,entry:'direct-v1'} : {version:VERSION}),
    chestRewardVersion: spec ? BLIND_CHEST_VERSION : FIXED_CHEST_VERSION,
    ...(spec ? { maxBoostA9Raw: String((parseDecimalUnits(spec.maxA9) - parseDecimalUnits(spec.baseA9)) * BigInt(order.quantity ?? 1)) } : {}),
    ...(order.poolRevision!==undefined?{poolRevision:order.poolRevision}:{}),
    ...(order.quantity !== undefined ? {quantity:order.quantity} : {}),
    policy: REFUND_POLICY,
    ...identity(order),
    network,
    jettonMasterAddress,
    payTo,
    deliveryFeeNano: String(deliveryFeeNano),
    payTonNano: String(BigInt(order.tonNano) + deliveryFeeNano),
    refundFeeNano: String(refundFeeNano),
    userFaultFeeNano: userFaultFeeNano === null ? null : String(userFaultFeeNano),
  };
  const serialized = JSON.stringify(draft);
  if (!readCheckoutQuote({ ...order, checkoutQuoteJson: serialized })) throw new TypeError('INVALID_CHECKOUT_QUOTE');
  return serialized;
}

export function readCheckoutQuote(order) {
  if (typeof order?.checkoutQuoteJson !== 'string' || order.checkoutQuoteJson.length > 4096) return null;
  try {
    const quote = JSON.parse(order.checkoutQuoteJson);
    if (typeof order.direct === 'boolean' && order.direct !== (quote.version === DIRECT_VERSION)) return null;
    if (!chestRewardVersion(quote) || quote.policy !== REFUND_POLICY ||
        !net(quote.network) || typeof quote.payTo !== 'string' || !addressKey(quote.payTo) ||
        !(quote.jettonMasterAddress === null || (typeof quote.jettonMasterAddress === 'string' && addressKey(quote.jettonMasterAddress))) ||
        !Object.entries(identity(order)).every(([key, value]) => key === 'expiresAt'
          ? Number.isSafeInteger(quote.expiresAt) && Number.isSafeInteger(value) && quote.expiresAt >= value
          : quote[key] === value) ||
        ![quote.principalNano, quote.baseA9Raw, quote.deliveryFeeNano, quote.payTonNano, quote.refundFeeNano].every(validNat) ||
        !(quote.userFaultFeeNano === null || validNat(quote.userFaultFeeNano)) ||
        BigInt(quote.principalNano) === 0n ||
        BigInt(quote.principalNano) + BigInt(quote.deliveryFeeNano) !== BigInt(quote.payTonNano)) return null;
    return quote;
  } catch {
    return null;
  }
}

// A quote stays source-available only while its immutable snapshot payTo is a
// recognised recipient: the current sale wallet (new orders) or presaleHotWallet
// (orders quoted before the sale-wallet switch, kept for verification/retry).
// Nothing else is accepted, and a new order can never be re-pointed at hot wallet.
export function checkoutSourceAvailable(quote, { network, hotWalletAddress, saleWalletAddress, jettonMasterAddress }) {
  if (!quote || quote.network !== network
      || addressKey(quote.jettonMasterAddress) !== addressKey(jettonMasterAddress)) return false;
  const payTo = addressKey(quote.payTo);
  return Boolean((hotWalletAddress && payTo === addressKey(hotWalletAddress))
    || (saleWalletAddress && payTo === addressKey(saleWalletAddress)));
}
