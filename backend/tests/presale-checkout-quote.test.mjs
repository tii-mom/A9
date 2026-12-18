import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';

const wallet = n => '0:' + n.repeat(64);
const HOT_A = wallet('1');
const HOT_B = wallet('2');
const BUYER = wallet('3');
const MASTER = wallet('4');
const CREATED = 1_700_000_000;
const options = { hotWalletAddress: HOT_A, network: 'testnet', jettonMasterAddress: MASTER, open: true };
const create = (engine, args = {}) => engine.createOrderIntent(BUYER, null, CREATED, { skuId: 'chest_bronze', ...args });
const receipt = (order, options = {}) => ({
  txHash: 'synthetic-quote-receipt', from: BUYER, to: HOT_A, memo: order.memo,
  valueNano: order.payTonNano, finality: 'finalized', utime: CREATED + 1, ...options,
});

for (const schema of [FRESH_SCHEMA, MIGRATIONS]) {
  const name = schema === FRESH_SCHEMA ? 'schema' : 'migrations';
  test(name + ': one immutable order preserves price, fees, and recipient while fresh orders use new configuration', async () => {
    const db = createSqliteD1(schema);
    const one = new D1PresaleStore({ ...options, db, deliveryFeeNano: 777n, refundFeeNano: 333n, userFaultFeeNano: 444n });
    const old = await create(one, { idempotencyKey: 'quote-original' });
    assert.equal(old.checkoutQuoteVersion, 2);
    assert.equal(old.chestRewardVersion, 'fixed-2x-v1');
    assert.equal(old.cardQuotaA9Raw, '3000000000000');
    assert.equal(old.deliveryFeeNano, '777');
    assert.equal(old.refundFeeNano, '333');
    assert.equal(old.payTonNano, String(BigInt(old.tonNano) + 777n));
    assert.equal(old.payTo, HOT_A);
    assert.throws(() => db.exec("UPDATE presale_orders SET checkout_quote_json = NULL"), /PRESALE_CHECKOUT_QUOTE_IMMUTABLE/);

    const next = new D1PresaleStore({ ...options, db, deliveryFeeNano: 1000n, refundFeeNano: 600n, userFaultFeeNano: 900n });
    const original = await create(next, { idempotencyKey: 'quote-original' });
    assert.equal(original.orderId, old.orderId);
    assert.equal(original.payTonNano, old.payTonNano);
    assert.equal(original.refundFeeNano, '333');
    const newOrder = await create(next, { idempotencyKey: 'quote-new' });
    assert.equal(newOrder.deliveryFeeNano, '1000');
    assert.equal((await next.planInbound(receipt(old), CREATED + 2)).action, 'CONFIRM');
    assert.equal((await next.planInbound(receipt(old, { valueNano: newOrder.payTonNano }), CREATED + 2)).reason, 'amount_mismatch');

    const late = await next.planInbound(receipt(old, { utime: old.expiresAt + 1 }), old.expiresAt + 2);
    assert.equal(late.action, 'REFUND');
    assert.equal(late.refundNano, BigInt(old.payTonNano) - 333n);
    const short = receipt(old, { txHash: 'synthetic-short-payment', valueNano: String(BigInt(old.payTonNano) - 1n) });
    assert.equal((await next.ingestInbound(short, CREATED + 2)).action, 'ANOMALY');
    const deduction = await next.resolveAnomaly(short.txHash, { decision: 'REFUND', faultParty: 'USER', operator: 'fixture' }, CREATED + 3);
    assert.equal(deduction.feeNano, '444');

    const changedSource = new D1PresaleStore({ ...options, db, hotWalletAddress: HOT_B });
    const oldAfterRotation = await changedSource.getOrder(newOrder.orderId);
    assert.equal(oldAfterRotation.payTonNano, newOrder.payTonNano);
    assert.equal(oldAfterRotation.payTo, null);
    assert.equal(oldAfterRotation.paymentAvailable, false);
    assert.equal(oldAfterRotation.quoteState, 'SOURCE_UNAVAILABLE');
    assert.equal((await changedSource.planInbound(receipt(newOrder, { to: HOT_B }), CREATED + 2)).reason, 'quote_source_unavailable');
    assert.equal((await changedSource.planInbound(receipt(newOrder), CREATED + 2)).reason, 'wrong_destination');
    assert.equal((await create(changedSource, { idempotencyKey: 'quote-office' })).payTo, HOT_B);
  });
}

test('legacy order has no payable quote and does not use current fees for fulfillment or refund', async () => {
  const engine = new PresaleHotWalletEngine(options);
  const legacy = await create(engine);
  const row = engine.repo.orders.get(legacy.orderId);
  delete row.checkoutQuoteJson; // historical fixture predating the column
  const details = await engine.getOrder(legacy.orderId);
  assert.equal(details.quoteState, 'REVIEW_REQUIRED');
  assert.equal(details.payTonNano, null);
  assert.equal(details.payTo, null);
  assert.equal(details.refundFeeNano, null);
  assert.equal(details.paymentAvailable, false);
  const accepted = await engine.ingestInbound(receipt(legacy), CREATED + 2);
  assert.equal(accepted.action, 'ANOMALY');
  assert.equal(accepted.reason, 'quote_review_required');
  await assert.rejects(engine.resolveAnomaly(accepted.txHash, { decision: 'REFUND', faultParty: 'USER', operator: 'fixture' }, CREATED + 3),
    { code: 'QUOTE_REVIEW_REQUIRED' });
  assert.deepEqual(await engine.repo.listOpenPayouts(), []);
});

test('worker with rotated source does not send a pre-existing payout against a different wallet', async () => {
  const before = new PresaleHotWalletEngine(options);
  const order = await create(before);
  assert.equal((await before.ingestInbound(receipt(order), CREATED + 2)).action, 'CONFIRM');
  await before.queueConfirmedPayouts(CREATED + 3);
  assert.equal((await before.repo.listOpenPayouts()).length, 1);
  before.hotWalletAddress = HOT_B;
  const stats = await before.processPayouts(CREATED + 4, {
    a9Broadcaster: async () => assert.fail('rotated source must not send'),
    refundBroadcaster: async () => assert.fail('rotated source must not send'),
  });
  assert.equal(stats.review, 1);
  assert.equal(stats.broadcast, 0);
});

test('0044 upgrade preserves historical rows without backfilling fee, payee or policy', async () => {
  const quoteIndex = MIGRATIONS.findIndex((path) => path.endsWith('/0044_presale_checkout_quote.sql'));
  assert.ok(quoteIndex >= 0);
  const db = createSqliteD1(MIGRATIONS.slice(0, quoteIndex));
  await db.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at,expires_at)
    VALUES ('old-order',?,?,'1000000000','100','buy:old-order','PENDING_PAYMENT',?,?,?)`)
    .bind(BUYER,BUYER,CREATED,CREATED,CREATED+100).run();
  db.exec(readFileSync(new URL('../migrations/0044_presale_checkout_quote.sql', import.meta.url),'utf8'));
  const engine = new D1PresaleStore({ ...options, db });
  const order = await engine.getOrder('old-order');
  assert.equal(order.tonNano, '1000000000');
  assert.equal(order.payTo, null);
  assert.equal(order.quoteState, 'REVIEW_REQUIRED');
  assert.throws(() => db.exec("UPDATE presale_orders SET checkout_quote_json = '{}'"), /PRESALE_CHECKOUT_QUOTE_IMMUTABLE/);
});
