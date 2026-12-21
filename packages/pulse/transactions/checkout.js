import {buildV15PresaleTx} from '../../../backend/src/vendor/v15-tx.js';
import {mainnetKey,requireThat} from './client.js';
import {raw,a9Line} from '../js/money.js';

const now = () => Math.floor(Date.now()/1000);
const fresh = (at, current) => Number.isSafeInteger(at) && at <= current + 5000 && current - at < 60000;
export const ordersPath = wallet => '/api/presale/orders/'+encodeURIComponent(wallet);
export function checkoutAvailable(config, channel, current = Date.now()) {
  return ['web','mini'].includes(channel) && config?.checkoutChannels?.[channel] === true &&
    config.network === 'mainnet' && config.protocolVersion === 'v17.5' && fresh(config.syncedAt, current);
}

// D-08: there are no client-side chest prices or delivery/refund fee constants.
// Amounts are non-negative nano strings (or BigInt in the normalized public
// catalog). Values that are missing, malformed or out of range are rejected
// instead of falling back to a literal.
const MAX_NANO = (1n << 120n) - 1n;
function nano(value) {
  if (typeof value === 'bigint') return value >= 0n && value <= MAX_NANO ? value : null;
  if (typeof value === 'string' && /^(0|[1-9]\d{0,35})$/.test(value)) {
    try { const parsed = BigInt(value); return parsed <= MAX_NANO ? parsed : null; } catch { return null; }
  }
  return null;
}

// The server's `/api/config` is the only pricing source:
//   * `chestMall.skus[].priceNano` is the authoritative chest principal for the
//     sku (looked up by skuId here; a caller-supplied price is never trusted);
//   * `presaleHotWallet.deliveryFeeNano` / `.refundFeeNano` are the engine's
//     effective fees, i.e. the values actually used by quotes and refunds
//     (they follow the server's env overrides);
//   * the expected total is derived as `priceNano + deliveryFeeNano`.
// `chestMall.skus[].deliveryFeeNano/totalPayNano` and the top-level
// `chestMall.deliveryFeeNano/refundFeeNano` are display mirrors of the catalog;
// they are not used to accept an order (an env override can update the engine
// fee before the catalog mirror; the backend is expected to align them).
// Optional `chestMall.effectiveDeliveryFeeNano/effectiveRefundFeeNano`, if the
// server exposes them, must equal the engine values. If the required fields are
// missing, checkout is refused (fail-closed) until the server contract is met.
export function checkoutPricing(config, sku) {
  const hot = config?.presaleHotWallet;
  const mall = config?.chestMall;
  const deliveryFeeNano = nano(hot?.deliveryFeeNano);
  const refundFeeNano = nano(hot?.refundFeeNano);
  requireThat(hot && deliveryFeeNano !== null && refundFeeNano !== null, 'QUOTE_CHANGED');
  if (mall?.effectiveDeliveryFeeNano !== undefined) {
    requireThat(nano(mall.effectiveDeliveryFeeNano) === deliveryFeeNano, 'QUOTE_CHANGED');
  }
  if (mall?.effectiveRefundFeeNano !== undefined) {
    requireThat(nano(mall.effectiveRefundFeeNano) === refundFeeNano, 'QUOTE_CHANGED');
  }
  requireThat(Array.isArray(mall?.skus), 'QUOTE_CHANGED');
  const item = mall.skus.find(entry => entry?.skuId === sku?.skuId);
  requireThat(item, 'QUOTE_CHANGED');
  const priceNano = nano(item.priceNano);
  requireThat(priceNano !== null && priceNano > 0n, 'QUOTE_CHANGED');
  // The normalized sku handed in by the page must describe the same server
  // catalog row for every field the review and order checks rely on.
  requireThat(item.tier === sku.tier && item.skuId === sku.skuId &&
    amountEquals(item.baseA9Raw, sku.baseA9Raw) && amountEquals(item.cardQuotaA9Raw, sku.cardQuotaA9Raw) &&
    amountEquals(item.priceNano, sku.priceNano) && item.chestRewardVersion === sku.chestRewardVersion,
  'QUOTE_CHANGED');
  let userFaultFeeNano;
  if (hot.userFaultFeeNano === null) userFaultFeeNano = null;
  else if (hot.userFaultFeeNano !== undefined && hot.userFaultFeeNano !== '') {
    const fee = nano(hot.userFaultFeeNano);
    requireThat(fee !== null, 'QUOTE_CHANGED');
    userFaultFeeNano = String(fee);
  }
  return {priceNano, deliveryFeeNano, refundFeeNano, totalPayNano: priceNano + deliveryFeeNano, userFaultFeeNano};
}
function amountEquals(a, b) {
  const left = nano(a), right = nano(b);
  return left !== null && right !== null && left === right;
}

export function verifyOrder(o,sku,config,wallet,channel = 'web') {
  const hot = config.presaleHotWallet;
  // The order snapshot (o.payTo) is authoritative. New orders are paid to the
  // configured sale wallet (teamWallet); orders pending from before the D-03
  // switch may still be paid to presaleHotWallet. Never assume hot wallet alone.
  const sale = config.presaleSaleWallet;
  const saleAddress = sale?.address || hot?.address;
  const legacyHotAddress = sale?.legacyHotWalletAddress || hot?.address;
  const payToAllowed = address => {
    try {
      const key = mainnetKey(address);
      return [saleAddress, legacyHotAddress].some(item => item && mainnetKey(item) === key);
    } catch { return false; }
  };
  const pricing = checkoutPricing(config, sku);
  requireThat(checkoutAvailable(config, channel) &&
    hot?.enabled && hot.open && hot.allowedSkus?.includes(sku.skuId) &&
    o?.skuId === sku.skuId && o.network === 'mainnet' && mainnetKey(o.walletAddress) === wallet &&
    payToAllowed(o.payTo) && mainnetKey(o.payTo) !== wallet &&
    /^[a-f0-9]{32}$/.test(o.orderId) && o.memo === 'buy:'+o.orderId && o.openMode === 'INSTANT' &&
    o.quoteState === 'LOCKED' && o.status === 'PENDING_PAYMENT' && o.paymentAvailable === true &&
    o.checkoutQuoteVersion === 2 && !o.inboundTxHash && !o.payoutTxHash &&
    o.chestRewardVersion === 'fixed-2x-v1' && sku.chestRewardVersion === o.chestRewardVersion &&
    o.cardQuotaA9Raw === String(sku.cardQuotaA9Raw) && o.baseA9Raw === String(sku.baseA9Raw) &&
    o.totalA9Raw === o.baseA9Raw && o.bonusA9Raw === '0' && o.tonNano === String(pricing.priceNano) &&
    o.deliveryFeeNano === String(pricing.deliveryFeeNano) &&
    o.payTonNano === String(pricing.totalPayNano) && o.refundPolicyVersion === 'return-gas-minimum-v1' &&
    o.refundFeeNano === String(pricing.refundFeeNano) &&
    (o.userFaultFeeNano === null || /^\d+$/.test(o.userFaultFeeNano)) &&
    (pricing.userFaultFeeNano === undefined || o.userFaultFeeNano === pricing.userFaultFeeNano) &&
    Number.isSafeInteger(o.expiresAt) && o.expiresAt > now()+30, 'QUOTE_CHANGED');
  return o;
}

export function deliveryStep(o) {
  if (o.status === 'PAYMENT_CONFIRMED') return 1;
  if (o.status === 'PAYOUT_PENDING' || o.status === 'PAYOUT_SENT') return 2;
  return o.status === 'COMPLETED' && o.inboundTxHash && o.payoutTxHash && o.cardDeliveryStatus === 'DONE' ? 3 : 0;
}

export function orderState(o,t) {
  const confirmed = deliveryStep(o) === 3;
  return ({
    PENDING_PAYMENT:t('待核对付款，请勿重复支付','Checking payment. Do not pay twice.'),
    PAYMENT_CONFIRMED:t('已收款，等待发货','Paid · Awaiting dispatch'),
    PAYOUT_PENDING:t('等待发货','Delivery queued'),
    PAYOUT_SENT:t('已发货，待确认实收','Sent · Receipt pending'),
    COMPLETED:confirmed ? t('已实收并发卡','Received · Cards issued') : t('待核对实收或发卡','Receipt or cards pending'),
    REFUND_PENDING:t('退款排队中','Refund queued'),REFUND_SENT:t('退款已发出，待核实','Refund sent · Verifying'),
    REFUNDED:t('系统已登记退款，请核对钱包','Refund recorded · Check your wallet'),
    CANCELLED:t('已撤单','Cancelled'),EXPIRED:t('已过期','Expired'),
  })[o.status] || t('待人工核对，请勿重付','Under review. Do not pay again.');
}

export function reviewOrder({order,sku,client,config,wallet,t,channel = 'web',observePending}) {
  const o = verifyOrder(order,sku,config,wallet,channel);
  const find = async () => (await client.get(ordersPath(wallet))).find(i=>i.orderId === o.orderId);
  const gram = v=>raw(v)+' GRAM';
  return {
    title:t('核对付款','Review payment'),
    rows:[[t('订单','Order'),o.orderId],[t('收款地址','Recipient'),o.payTo],
      [t('箱价','Chest'),gram(o.tonNano)],[t('配送费','Delivery'),gram(o.deliveryFeeNano)],
      [t('实付，另计网络费','Total + network fee'),gram(o.payTonNano)],
      [t('钱包实收目标','Expected in wallet'),...a9Line(o.totalA9Raw)],
      [t('金库赠卡','Vault cards'),t(sku.guaranteedCardsZh,sku.guaranteedCardsEn)],
      [t('被动退款扣费','Return fee'),gram(o.refundFeeNano)],
      ...(o.userFaultFeeNano === null ? [] : [[t('用户原因扣费','User error fee'),gram(o.userFaultFeeNano)]]),
      [t('付款时限','Expires'),new Date(o.expiresAt*1000).toISOString()],
      [t('风险','Risk'),t('自动开箱。链上转账不可撤销，请勿重复支付。','Opens automatically. Transfers are final. Never pay twice.')]],
    async prepare() {
      const checked = verifyOrder(await find(),sku,config,wallet,channel);
      requireThat(['payTo','expiresAt','userFaultFeeNano','memo'].every(k=>o[k]===checked[k]),'QUOTE_CHANGED');
      return {action:'presale',refId:o.orderId,queryId:'0',transaction:buildV15PresaleTx({
        payTo:o.payTo,tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})};
    },
    async after(){
      const item=await find();
      // A payout may finish between this first read and the next Vault poll.
      if ([1,2].includes(deliveryStep(item))) observePending?.(item);
      return orderState(item,t);
    },
  };
}
