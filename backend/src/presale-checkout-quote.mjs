import { addressKey } from './ton-address.mjs';
import { FIXED_CHEST_VERSION, LEGACY_CHEST_VERSION } from './paid-chest-rewards.mjs';

const VERSION = 2;

// Version 2 requires an explicit offer. A damaged v2 must never fall back to v1,
// and v1-only checkout readers must not accept a v2 order.
export function chestRewardVersion(quote) {
  if (quote?.version === 1 && !Object.hasOwn(quote, 'chestRewardVersion')) return LEGACY_CHEST_VERSION;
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

export function makeCheckoutQuote(order, { network, jettonMasterAddress, hotWalletAddress, deliveryFeeNano, refundFeeNano, userFaultFeeNano }) {
  const draft = {
    version: VERSION,
    chestRewardVersion: FIXED_CHEST_VERSION,
    policy: REFUND_POLICY,
    ...identity(order),
    network,
    jettonMasterAddress,
    payTo: hotWalletAddress,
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

export function checkoutSourceAvailable(quote, { network, hotWalletAddress, jettonMasterAddress }) {
  return !!quote && quote.network === network && addressKey(quote.payTo) === addressKey(hotWalletAddress)
    && addressKey(quote.jettonMasterAddress) === addressKey(jettonMasterAddress);
}
