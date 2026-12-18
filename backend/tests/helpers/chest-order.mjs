// Simulate a pre-cutover checkout at the repository boundary. No stored quote
// is changed. Reservations and subsequent fulfillment use the real D1 code.
import { D1PresaleStore } from '../../src/d1-growth-store.mjs';
import { makeCheckoutQuote } from '../../src/presale-checkout-quote.mjs';

export function legacyCheckout(store) {
  const create = store.repo.createOrderAtomic.bind(store.repo);
  store.repo.createOrderAtomic = (order, ...args) => {
    order.checkoutQuoteJson = v1(order.checkoutQuoteJson);
    return create(order, ...args);
  };
}

function v1(json) {
  const quote = JSON.parse(json);
  quote.version = 1;
  delete quote.chestRewardVersion;
  return JSON.stringify(quote);
}

export async function seedBronzeOrder(db, orderId, { wallet = '0:' + '12'.repeat(32), user = 'buyer',
  legacy = false, status = 'PAYOUT_SENT', createdAt = 99 } = {}) {
  const store = new D1PresaleStore({ db, hotWalletAddress: '0:' + '11'.repeat(32), open: true });
  const create = store.repo.createOrderAtomic.bind(store.repo);
  store.repo.createOrderAtomic = (order, reservation, options) => {
    order.orderId = reservation.orderId = orderId;
    order.memo = 'buy:' + orderId;
    order.checkoutQuoteJson = makeCheckoutQuote(order, store);
    if (legacy) order.checkoutQuoteJson = v1(order.checkoutQuoteJson);
    return create(order, reservation, options);
  };
  await store.createOrderIntent(wallet, null, createdAt, { skuId: 'chest_bronze', tgUserId: user });
  await db.prepare('UPDATE presale_orders SET status=?, updated_at=? WHERE order_id=?')
    .bind(status, createdAt + 1, orderId).run();
}
