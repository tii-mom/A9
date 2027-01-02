import {buildV15PresaleTx} from '../../../backend/src/vendor/v15-tx.js';
import {mainnetKey,requireThat,friendlyWallet} from './client.js';
import {raw} from '../js/money.js';
import {isBlind,boxQuote,validQuantity,boxTerms} from '../js/blind-box.js';

const now = () => Math.floor(Date.now()/1000);
const fresh = (at, current) => Number.isSafeInteger(at) && at <= current + 5000 && current - at < 60000;
export const deliveryPath = id => {
  requireThat(/^[a-f0-9]{32}$/.test(id));
  return '/api/presale/delivery/'+id;
};
export const ordersPath = wallet => '/api/presale/orders/'+encodeURIComponent(wallet);

// Called on a freshly decoded, owner-checked response. Long histories can
// contain thousands of copies of the same addresses, terms and amounts.
// Share only identical primitive strings. Never cache orders between reads.
export function shareOrderStrings(list) {
  const samples=new Map();
  for (const order of list) {
    const sample=samples.get(order.skuId);
    if (!sample) samples.set(order.skuId,order);
    else for (const key of Object.keys(order)) {
      const value=order[key];
      if (typeof value==='string' && value===sample[key]) order[key]=sample[key];
    }
  }
}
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
//   * the expected total is `priceNano × quantity + deliveryFeeNano`.
// `chestMall.skus[].deliveryFeeNano/totalPayNano` and the top-level
// `chestMall.deliveryFeeNano/refundFeeNano` are display mirrors of the catalog;
// they are not used to accept an order (an env override can update the engine
// fee before the catalog mirror; the backend is expected to align them).
// Optional `chestMall.effectiveDeliveryFeeNano/effectiveRefundFeeNano`, if the
// server exposes them, must equal the engine values. If the required fields are
// missing, checkout is refused (fail-closed) until the server contract is met.
export function checkoutPricing(config, sku, quantity) {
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
    amountEquals(item.baseA9Raw, sku.baseA9Raw) &&
    (isBlind(item) ? isBlind(sku) : amountEquals(item.cardQuotaA9Raw, sku.cardQuotaA9Raw)) &&
    amountEquals(item.priceNano, sku.priceNano) && item.chestRewardVersion === sku.chestRewardVersion,
  'QUOTE_CHANGED');
  let userFaultFeeNano;
  if (hot.userFaultFeeNano === null) userFaultFeeNano = null;
  else if (hot.userFaultFeeNano !== undefined && hot.userFaultFeeNano !== '') {
    const fee = nano(hot.userFaultFeeNano);
    requireThat(fee !== null, 'QUOTE_CHANGED');
    userFaultFeeNano = String(fee);
  }
  requireThat(quantity===undefined || (isBlind(item) && validQuantity(quantity)), 'QUOTE_CHANGED');
  const totals=boxQuote({priceNano,deliveryFeeNano},quantity??1);
  requireThat(totals.totalPayNano<=MAX_NANO,'QUOTE_CHANGED');
  return {...totals,deliveryFeeNano,refundFeeNano,userFaultFeeNano};
}
function amountEquals(a, b) {
  const left = nano(a), right = nano(b);
  return left !== null && right !== null && left === right;
}

// A fresh intent can be retried only when the documented HTTP status and
// code agree. A timeout, ambiguous reply or replay must keep its recovery key.
export function stockRejection(error,sku) {
  if(error.status===409&&error.code==='POOL_CHANGED')return error.code;
  if (error.status===503 && error.code==='CARD_SUPPLY_EXHAUSTED') return 'CHEST_CARD_SHORTAGE';
  if (error.status===400 && error.code==='PROMO_CARD_QUOTA_EXHAUSTED')
    return isBlind(sku)?'BLIND_INVITE_SHORTAGE':'CHEST_CARD_SHORTAGE';
  if (error.status===503 && ['HOT_WALLET_LOW_INVENTORY','HOT_WALLET_BELOW_HARD_STOP','PROMO_BUDGET_EXHAUSTED'].includes(error.code))
    return error.code;
  if (error.status===400 && ['EXCEEDS_POOL','SOLD_OUT'].includes(error.code)) return error.code;
  return null;
}

export function verifyOrder(o,sku,config,wallet,channel = 'web',quantity) {
  return checkSnapshot(o,sku,config,wallet,channel,false,quantity);
}

function checkSnapshot(o,sku,config,wallet,channel,directReadback,quantity) {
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
  const pricing = checkoutPricing(config, sku, quantity);
  requireThat(checkoutAvailable(config, channel) &&
    hot?.enabled && hot.open && hot.allowedSkus?.includes(sku.skuId) &&
    o?.skuId === sku.skuId && o.network === 'mainnet' && mainnetKey(o.walletAddress) === wallet &&
    payToAllowed(o.payTo) && mainnetKey(o.payTo) !== wallet &&
    /^[a-f0-9]{32}$/.test(o.orderId) && o.memo === 'buy:'+o.orderId && o.openMode === 'INSTANT' &&
    o.quoteState === 'LOCKED' && o.status === 'PENDING_PAYMENT' && o.paymentAvailable === !directReadback &&
    (directReadback ? o.checkoutQuoteVersion === 3 && !o.startProof && !o.paymentAction :
      o.checkoutQuoteVersion === 2 ? !o.paymentAction && !o.startProof :
      o.checkoutQuoteVersion === 3 && channel === 'web' && o.paymentAction === 'START' && /^[a-f0-9]{64}$/.test(o.startProof)) && !o.inboundTxHash && !o.payoutTxHash &&
    sku.chestRewardVersion === o.chestRewardVersion && o.quantity===quantity &&
    o.baseA9Raw === String(BigInt(sku.baseA9Raw)*BigInt(quantity??1)) &&
    (isBlind(sku) ? o.cardQuotaA9Raw === null && (quantity?o.blindReward==null:o.blindReward===null) && o.bonusRolled === false :
      o.chestRewardVersion === 'fixed-2x-v1' && o.cardQuotaA9Raw === String(sku.cardQuotaA9Raw)) &&
    o.totalA9Raw === o.baseA9Raw && o.bonusA9Raw === '0' && o.tonNano === String(pricing.priceNano) &&
    o.deliveryFeeNano === String(pricing.deliveryFeeNano) &&
    o.payTonNano === String(pricing.totalPayNano) && o.refundPolicyVersion === 'return-gas-minimum-v1' &&
    o.refundFeeNano === String(pricing.refundFeeNano) &&
    (o.userFaultFeeNano === null || /^\d+$/.test(o.userFaultFeeNano)) &&
    (pricing.userFaultFeeNano === undefined || o.userFaultFeeNano === pricing.userFaultFeeNano) &&
    Number.isSafeInteger(o.expiresAt) && o.expiresAt > now()+30, 'QUOTE_CHANGED');
  return o;
}

const transferHash = value => typeof value === 'string' && /^(?:[a-f\d]{64}|[a-z\d+/_-]{43}=?)$/i.test(value);
export function deliveryStep(o) {
  if (o.status === 'PAYMENT_CONFIRMED') return 1;
  if (o.status === 'PAYOUT_PENDING' || o.status === 'PAYOUT_SENT') return 2;
  return o.status === 'COMPLETED' && transferHash(o.inboundTxHash) && transferHash(o.payoutTxHash) &&
    o.inboundTxHash !== o.payoutTxHash && o.cardDeliveryStatus === 'DONE' ? 3 : 0;
}

export function orderState(o,t) {
  if (o.checkoutQuoteVersion===3 && ['EXPIRED','CANCELLED'].includes(o.status) && o.directClosed!==true)
    return t('付款已停止，等待核对','Payment stopped · Checking');
  const confirmed = deliveryStep(o) === 3;
  return ({
    BOX_STORED:o.sealedCount>0?t('已存入金库 · 待开 '+o.sealedCount+' 个','In Vault · '+o.sealedCount+' unopened'):t('已开启 · 等待发放','Opened · Dispatch pending'),
    PENDING_PAYMENT:o.paymentAvailable===true?t('等待付款 · 已提交请先查原单','Awaiting payment · Check any prior submission first'):t('付款待核对，请勿重复支付','Awaiting payment confirmation'),
    PAYMENT_CONFIRMED:t('已收款，等待发货','Paid · Awaiting dispatch'),
    PAYOUT_PENDING:t('等待发货','Delivery queued'),
    PAYOUT_SENT:t('已发货，等待确认到账','Sent · Receipt pending'),
    COMPLETED:confirmed ? t('已收到 A9 和冲关卡','Received · Cards issued') : t('等待确认 A9 和卡片到账','Receipt or cards pending'),
    REFUND_PENDING:t('退款排队中','Refund queued'),REFUND_SENT:t('退款已发出，待核实','Refund sent · Verifying'),
    REFUNDED:t('系统已登记退款，请核对钱包','Refund recorded · Check your wallet'),
    CANCELLED:t('已撤单','Cancelled'),EXPIRED:t('已关闭','Closed'),
  })[o.status] || t('等待人工核实','Under review.');
}

export function reviewOrder({order,sku,client,config,wallet,t,channel = 'web',quantity}) {
  const o = verifyOrder(order,sku,config,wallet,channel,quantity);
  const find = async () => {
    const item = await client.get(deliveryPath(o.orderId));
    requireThat(item?.orderId === o.orderId && mainnetKey(item.walletAddress) === wallet, 'SESSION_CHANGED');
    return item;
  };
  const gram = v=>raw(v)+' GRAM';
  return {
    title:t('核对付款','Review payment'),
    purchase:{sku,order:o,total:o.payTonNano,received:o.totalA9Raw},
    rows:[[t('订单','Order'),o.orderId],[t('收款地址','Recipient'),o.payTo,null,'wallet'],
      ...(quantity ? [[t('本单数量','Quantity'),t(quantity+' 个',String(quantity))]] : []),
      [quantity?t('秘境小计','Subtotal'):isBlind(sku)?t('单价','Unit price'):t('箱价','Chest'),gram(o.tonNano)],[quantity?t('发货费 · 每单一次','Delivery · once per order'):t('配送费','Delivery'),gram(o.deliveryFeeNano)],
      [t('退款扣费','Refund fee'),gram(o.refundFeeNano)],
      ...(o.userFaultFeeNano !== null && BigInt(o.userFaultFeeNano)>BigInt(o.refundFeeNano)
        ? [[t('因个人操作退款，改扣','Buyer error instead'),gram(o.userFaultFeeNano)]] : []),
      ...(isBlind(sku) ? [] : [[t('冲关所需 A9','A9 needed for entry'),raw(o.cardQuotaA9Raw)+' A9']]),
      [t('付款时限','Expires'),new Date(o.expiresAt*1000).toISOString()],
      [t('风险','Risk'),quantity ? boxTerms(t):isBlind(sku)
        ? t('每笔限一个，确认收款后自动开启，无法撤销。','One realm per payment. Opens after payment is verified. All sales are final.')
        : t('付款后自动开箱，转账一旦记入区块链就不能撤回。','Opens after payment. Transfers are final.')]],
    async prepare() {
      const checked = checkSnapshot(await find(),sku,config,wallet,channel,o.checkoutQuoteVersion===3,quantity);
      requireThat(checked.checkoutQuoteVersion===o.checkoutQuoteVersion,'QUOTE_CHANGED');
      requireThat(['payTo','expiresAt','userFaultFeeNano','memo'].every(k=>o[k]===checked[k]),'QUOTE_CHANGED');
      return {action:'presale',refId:o.orderId,queryId:'0',transaction:buildV15PresaleTx({
        payTo:o.checkoutQuoteVersion===3 ? friendlyWallet(o.payTo) : o.payTo,tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})};
    },
    async after(){
      return orderState(await find(),t);
    },
  };
}
