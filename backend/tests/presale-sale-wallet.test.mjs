// D-03: new paid chest GRAM sales go to teamWallet (saleWalletAddress); presaleHotWallet
// keeps fulfilment/refund gas duties. Old orders keep verifying against their immutable
// quote snapshot (payTo=presaleHotWallet). No network / no real funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMigratedSqliteD1, createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { makeCheckoutQuote, checkoutSourceAvailable, readCheckoutQuote } from '../src/presale-checkout-quote.mjs';
import { reviewWalletTransaction } from '../src/wallet-signing-review.mjs';
import { buildV15PresaleTx } from '../src/vendor/v15-tx.js';
import { CHEST_MALL_CATALOG } from '../src/chest-engine.mjs';
import { addressKey, normalizeTonAddress } from '../src/ton-address.mjs';
import { verifyOrder } from '../../packages/pulse/transactions/checkout.js';
import { privateClient } from '../../packages/pulse/transactions/client.js';
import { reviewOrder } from '../../packages/pulse/transactions/checkout.js';
import { loadPublicData } from '../../packages/pulse/js/public-data.js';
import { isolatedCheckout } from './helpers/checkout-worker.mjs';

const addr = c => '0:' + c.repeat(64);
const HOT = addr('1');
const TEAM = addr('2');
const BUYER = addr('3');
const MASTER = addr('4');
const BUYER2 = addr('5');
const REFERRER = addr('6');
const RC = addr('7');
const OTHER = addr('8');

const baseOpts = { network: 'testnet', jettonMasterAddress: MASTER, open: true, deliveryFeeNano: 60000000n, refundFeeNano: 30000000n };
const store = (db, over = {}) => new D1PresaleStore({ db, hotWalletAddress: HOT, saleWalletAddress: TEAM, ...baseOpts, ...over });
// Engine without an explicit sale wallet = legacy wiring (sales paid to hot wallet).
const legacyStore = (db, over = {}) => new D1PresaleStore({ db, hotWalletAddress: HOT, ...baseOpts, ...over });
const receipt = (order, over = {}) => ({
  txHash: 'a1'.repeat(32), from: order.walletAddress, to: order.payTo,
  valueNano: order.payTonNano, memo: order.memo, utime: 1_800_000_100, finality: 'finalized', ...over,
});

test('D-03 quote/order snapshot: new orders pay teamWallet, legacy orders keep hot snapshot, both stay verifiable', async () => {
  const db = await createMigratedSqliteD1();
  const NOW = 1_800_000_000;
  const old = legacyStore(db, { open: true });
  const legacy = await old.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
  assert.equal(legacy.payTo, HOT);

  const engine = store(db, { open: true });
  const fresh = await engine.createOrderIntent(BUYER2, null, NOW + 1, { skuId: 'chest_bronze' });
  assert.equal(fresh.payTo, TEAM);
  assert.equal(engine.saleWalletAddress, TEAM);
  assert.equal(engine.hotWalletAddress, HOT);
  assert.equal(engine.saleWalletIsLegacyHotWallet, false);
  assert.equal((await engine.getQuota(BUYER2)).payTo, TEAM);

  const storedQuote = JSON.parse((await db.prepare('SELECT checkout_quote_json FROM presale_orders WHERE order_id = ?')
    .bind(fresh.orderId).first()).checkout_quote_json);
  assert.equal(storedQuote.payTo, TEAM);
  assert.equal(storedQuote.principalNano, CHEST_MALL_CATALOG.chest_bronze.priceNano);

  // New order paid to teamWallet confirms; paid to the old hot wallet is an anomaly, never a payment.
  const baseTx = receipt(fresh, { utime: NOW + 2 });
  assert.equal((await engine.planInbound(baseTx, NOW + 10)).action, 'CONFIRM');
  const wrongRecipient = await engine.planInbound(receipt(fresh, { to: HOT, txHash: 'a2'.repeat(32), utime: NOW + 2 }), NOW + 10);
  assert.equal(wrongRecipient.action, 'ANOMALY');
  assert.equal(wrongRecipient.reason, 'recipient_mismatch');
  assert.equal(wrongRecipient.touchesOrder, false);
  // Wrong sender / wrong amount / wrong network / duplicate never confirm.
  assert.equal((await engine.planInbound(receipt(fresh, { from: REFERRER, txHash: 'a3'.repeat(32), utime: NOW + 2 }), NOW + 10)).reason, 'sender_mismatch');
  assert.equal((await engine.planInbound(receipt(fresh, { valueNano: String(BigInt(fresh.payTonNano) - 1n), txHash: 'a4'.repeat(32), utime: NOW + 2 }), NOW + 10)).reason, 'amount_mismatch');
  const wrongNetwork = store(db, { open: true, network: 'mainnet' });
  assert.equal((await wrongNetwork.getOrder(fresh.orderId)).quoteState, 'SOURCE_UNAVAILABLE');
  assert.equal((await wrongNetwork.planInbound(receipt(fresh, { txHash: 'a5'.repeat(32), utime: NOW + 2 }), NOW + 10)).reason, 'quote_source_unavailable');
  // Duplicate receipt is a replay; only one confirmation is ever stored.
  assert.equal((await engine.ingestInbound(baseTx, NOW + 10)).action, 'CONFIRM');
  assert.equal((await engine.ingestInbound(baseTx, NOW + 11)).action, 'REPLAY');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM presale_inbound_txs').first()).n, 1);
  assert.equal((await engine.getOrder(fresh.orderId)).status, 'PAYMENT_CONFIRMED');

  // Legacy order: still verifies against its snapshot payTo=presaleHotWallet, and now rejects teamWallet.
  const legacyView = await engine.getOrder(legacy.orderId);
  assert.equal(legacyView.payTo, HOT);
  assert.equal(legacyView.quoteState, 'LOCKED');
  assert.equal(legacyView.paymentAvailable, true);
  assert.equal((await engine.planInbound(receipt(legacy, { txHash: 'b1'.repeat(32), to: HOT, utime: NOW + 3 }), NOW + 10)).action, 'CONFIRM');
  const legacyToTeam = await engine.planInbound(receipt(legacy, { txHash: 'b2'.repeat(32), to: TEAM, utime: NOW + 3 }), NOW + 10);
  assert.equal(legacyToTeam.action, 'ANOMALY');
  assert.equal(legacyToTeam.reason, 'recipient_mismatch');

  // A quote whose payTo is neither the configured sale wallet nor the hot wallet is unusable.
  const legacyRow = await db.prepare('SELECT * FROM presale_orders WHERE order_id = ?').bind(legacy.orderId).first();
  const legacyQuote = readCheckoutQuote({ orderId: legacyRow.order_id, walletKey: legacyRow.wallet_key,
    skuId: legacyRow.sku_id, openMode: legacyRow.open_mode, a9AmountRaw: legacyRow.a9_amount_raw,
    memo: legacyRow.memo, createdAt: legacyRow.created_at, expiresAt: legacyRow.expires_at,
    tonNano: legacyRow.ton_nano, checkoutQuoteJson: legacyRow.checkout_quote_json });
  assert.ok(legacyQuote);
  const tampered = { ...legacyQuote, payTo: OTHER };
  assert.equal(checkoutSourceAvailable(tampered, engine), false);
  assert.equal(checkoutSourceAvailable(legacyQuote, engine), true);
});

test('D-03 inbound runner scans saleWallet and hotWallet with independent cursors and deduplicates', async t => {
  const db = await createMigratedSqliteD1();
  const NOW = 1_800_000_000;
  await legacyStore(db).createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
  const engine = store(db);
  const fresh = await engine.createOrderIntent(BUYER2, null, NOW + 1, { skuId: 'chest_bronze' });
  const legacy = (await engine.listOrders(BUYER))[0];
  assert.equal(fresh.payTo, TEAM);
  assert.equal(legacy.payTo, HOT);

  const teamTx = { txHash: 'c1'.repeat(32), from: BUYER2, to: TEAM, valueNano: fresh.payTonNano,
    memo: fresh.memo, utime: NOW + 2, finality: 'finalized' };
  const hotTx = { txHash: 'c2'.repeat(32), from: BUYER, to: HOT, valueNano: legacy.payTonNano,
    memo: legacy.memo, utime: NOW + 3, finality: 'finalized' };
  const HASH_A = 'd1'.repeat(32), HASH_B = 'd2'.repeat(32);
  const calls = [];
  const instructions = [];
  let degraded = false;
  const tonCenter = {
    async fetchInboundTransfersSince(address, opts = {}) {
      const key = addressKey(address);
      calls.push({ address: key, cursorLt: opts.cursorLt || null, cursorHash: opts.cursorHash || null });
      if (key === addressKey(TEAM)) {
        if (degraded) throw Object.assign(new Error('synthetic team scan outage'), { code: 'RPC_UNAVAILABLE' });
        return { transfers: [teamTx, teamTx], nextCursor: { lt: '200', hash: HASH_A }, scanComplete: true, canAdvanceCursor: true };
      }
      return { transfers: [hotTx], nextCursor: { lt: '100', hash: HASH_B }, scanComplete: true, canAdvanceCursor: true };
    },
  };
  const runner = () => new PresalePayoutRunner({
    engine, tonCenter, execute: true, singleCaseRefund: false, clockMs: () => 0, logger: { log() {}, error() {} },
    a9Broadcaster: async instruction => { instructions.push(instruction); return { txHash: 'e1'.repeat(32) }; },
    // Chain receipt not observable in this fixture: payouts queue and wait, no send.
    payoutVerifier: async () => ({ state: 'PENDING', scanComplete: false }),
  });

  // One healthy tick: both wallets are scanned, each with its own cursor key; the
  // duplicated team transfer returned twice is only ingested once.
  await db.prepare('INSERT INTO chain_scan_cursors(wallet_address,last_lt,last_hash,updated_at) VALUES(?,?,?,?)')
    .bind(addressKey(HOT), '50', 'f1'.repeat(32), NOW).run();
  const first = await runner().tick(NOW + 20);
  assert.deepEqual(first.errors, []);
  assert.equal(first.confirmed, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.address).sort(), [addressKey(HOT), addressKey(TEAM)].sort());
  assert.equal(calls.find(call => call.address === addressKey(HOT)).cursorLt, '50');
  assert.equal(calls.find(call => call.address === addressKey(TEAM)).cursorLt, null);
  const cursors = await db.prepare('SELECT wallet_address, last_lt FROM chain_scan_cursors ORDER BY wallet_address').all();
  const cursorMap = Object.fromEntries(cursors.results.map(row => [row.wallet_address, row.last_lt]));
  assert.equal(cursorMap[addressKey(HOT)], '100');
  assert.equal(cursorMap[addressKey(TEAM)], '200');
  // Both orders confirmed; fulfilment A9 transfers still come from the hot wallet float.
  const orderRows = await db.prepare('SELECT order_id, status FROM presale_orders').all();
  assert.equal(orderRows.results.filter(row => row.status !== 'PENDING_PAYMENT').length, 2);
  const queuedPayouts = (await db.prepare("SELECT * FROM presale_payouts WHERE kind='A9' ORDER BY payout_id").all()).results;
  assert.equal(queuedPayouts.length, 2);
  const built = queuedPayouts.map(row => engine.buildInstruction({
    payoutId: row.payout_id, orderId: row.order_id, kind: 'A9', queryId: row.query_id,
    recipient: row.recipient, amount: row.amount,
  }));
  assert.equal(instructions.length, 0);
  assert.ok(built.every(instruction => instruction.fromHotWallet === HOT && instruction.sendExcessesTo === HOT));
  assert.deepEqual(built.map(instruction => addressKey(instruction.recipient)).sort(), [BUYER, BUYER2].sort());

  // Second healthy tick uses the independently persisted cursors and replays nothing.
  calls.length = 0;
  const second = await runner().tick(NOW + 30);
  assert.deepEqual(second.errors, []);
  assert.equal(second.confirmed, 0);
  assert.equal(second.ignored, 2);
  assert.equal(calls.find(call => call.address === addressKey(HOT)).cursorLt, '100');
  assert.equal(calls.find(call => call.address === addressKey(TEAM)).cursorLt, '200');
});

test('D-03 a single failed wallet scan aborts the whole inbound batch (no false confirmation, no cursor advance)', async t => {
  const db = await createMigratedSqliteD1();
  const NOW = 1_800_000_000;
  const engine = store(db);
  const fresh = await engine.createOrderIntent(BUYER2, null, NOW + 1, { skuId: 'chest_bronze' });
  await legacyStore(db).createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
  const legacy = (await engine.listOrders(BUYER))[0];
  const teamTx = { txHash: 'c3'.repeat(32), from: BUYER2, to: TEAM, valueNano: fresh.payTonNano,
    memo: fresh.memo, utime: NOW + 2, finality: 'finalized' };
  const hotTx = { txHash: 'c4'.repeat(32), from: BUYER, to: HOT, valueNano: legacy.payTonNano,
    memo: legacy.memo, utime: NOW + 3, finality: 'finalized' };
  let teamDown = true;
  const instructions = [];
  const runner = () => new PresalePayoutRunner({
    engine, execute: true, singleCaseRefund: false, clockMs: () => 0, logger: { log() {}, error() {} },
    a9Broadcaster: async instruction => { instructions.push(instruction); return { txHash: 'e2'.repeat(32) }; },
    payoutVerifier: async () => ({ state: 'PENDING', scanComplete: false }),
    tonCenter: {
      async fetchInboundTransfersSince(address) {
        if (addressKey(address) === addressKey(TEAM)) {
          if (teamDown) throw Object.assign(new Error('synthetic team scan outage'), { code: 'RPC_UNAVAILABLE' });
          return { transfers: [teamTx], nextCursor: { lt: '200', hash: 'd3'.repeat(32) }, scanComplete: true, canAdvanceCursor: true };
        }
        // The hot-wallet scan succeeds and returns a real legacy payment for a legacy order.
        return { transfers: [hotTx], nextCursor: { lt: '100', hash: 'd4'.repeat(32) }, scanComplete: true, canAdvanceCursor: true };
      },
    },
  });
  const failed = await runner().tick(NOW + 20);
  assert.equal(failed.errors.length, 1);
  assert.equal(failed.errors[0].code, 'RPC_UNAVAILABLE');
  assert.equal(failed.errors[0].wallet, TEAM);
  assert.equal(failed.confirmed, 0);
  assert.equal(failed.anomalies, 0);
  assert.equal(instructions.length, 0);
  // Neither the healthy legacy payment nor the failed team scan may move money or cursors.
  for (const id of [fresh.orderId, legacy.orderId]) {
    assert.equal((await engine.getOrder(id)).status, 'PENDING_PAYMENT');
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM presale_inbound_txs').first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM chain_scan_cursors').first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM presale_payouts').first()).n, 0);

  // Recovery: both wallets scanned, both payments confirmed, cursors advance.
  teamDown = false;
  const recovered = await runner().tick(NOW + 40);
  assert.deepEqual(recovered.errors, []);
  assert.equal(recovered.confirmed, 2);
  assert.equal((await engine.getOrder(fresh.orderId)).status === 'PENDING_PAYMENT', false);
  assert.equal((await engine.getOrder(legacy.orderId)).status === 'PENDING_PAYMENT', false);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM presale_inbound_txs').first()).n, 2);
  const cursors = await db.prepare('SELECT wallet_address, last_lt FROM chain_scan_cursors').all();
  assert.equal(cursors.results.length, 2);
});

test('D-03 new order paid to the old hot wallet is recorded as an anomaly and never dispatched', async t => {
  const db = await createMigratedSqliteD1();
  const NOW = 1_800_000_000;
  const engine = store(db);
  const fresh = await engine.createOrderIntent(BUYER2, null, NOW + 1, { skuId: 'chest_bronze' });
  const wrongTx = { txHash: 'c5'.repeat(32), from: BUYER2, to: HOT, valueNano: fresh.payTonNano,
    memo: fresh.memo, utime: NOW + 2, finality: 'finalized' };
  const instructions = [];
  const runner = new PresalePayoutRunner({
    engine, execute: true, singleCaseRefund: false, clockMs: () => 0, logger: { log() {}, error() {} },
    a9Broadcaster: async instruction => { instructions.push(instruction); return { txHash: 'e3'.repeat(32) }; },
    payoutVerifier: async () => ({ state: 'PENDING', scanComplete: false }),
    tonCenter: { async fetchInboundTransfersSince(address) {
      return addressKey(address) === addressKey(HOT)
        ? { transfers: [wrongTx], nextCursor: { lt: '100', hash: 'd5'.repeat(32) }, scanComplete: true, canAdvanceCursor: true }
        : { transfers: [], scanComplete: true, canAdvanceCursor: true };
    } },
  });
  const summary = await runner.tick(NOW + 20);
  assert.deepEqual(summary.errors, []);
  assert.equal(summary.confirmed, 0);
  assert.equal(summary.anomalies, 1);
  assert.equal(instructions.length, 0);
  const order = await engine.getOrder(fresh.orderId);
  assert.equal(order.status, 'PENDING_PAYMENT');
  assert.equal(order.inboundTxHash, null);
  assert.equal(order.payoutTxHash, null);
  const inbound = await db.prepare('SELECT decision, reason, order_id FROM presale_inbound_txs').first();
  assert.equal(inbound.decision, 'ANOMALY');
  assert.equal(inbound.reason, 'recipient_mismatch');
  assert.equal(inbound.order_id, fresh.orderId);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM presale_payouts').first()).n, 0);
});

async function signingFixture({ quotePayTo = TEAM, env = {}, txTo = undefined } = {}) {
  const db = createSqliteD1(FRESH_SCHEMA);
  const nowSec = Math.floor(Date.now() / 1000);
  const orderId = 'f1'.repeat(16);
  const memo = 'buy:' + orderId;
  const expiresAt = nowSec + 600;
  const sku = CHEST_MALL_CATALOG.chest_bronze;
  const order = { orderId, walletKey: BUYER, skuId: 'chest_bronze', openMode: 'INSTANT',
    a9AmountRaw: sku.baseA9Raw, memo, createdAt: nowSec, expiresAt, tonNano: sku.priceNano };
  const quote = makeCheckoutQuote(order, { network: 'mainnet', jettonMasterAddress: MASTER,
    saleWalletAddress: quotePayTo, hotWalletAddress: HOT, deliveryFeeNano: 60000000n, refundFeeNano: 30000000n, userFaultFeeNano: null });
  await db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,
    memo,status,created_at,updated_at,expires_at,sku_id,open_mode,checkout_quote_json)
    VALUES(?,?,?,?,?,?,'PENDING_PAYMENT',?,?,?,?,'INSTANT',?)`)
    .bind(orderId, BUYER, BUYER, sku.priceNano, sku.baseA9Raw, memo, nowSec, nowSec, expiresAt, 'chest_bronze', quote).run();
  const transaction = buildV15PresaleTx({ payTo: txTo || quotePayTo, tonNano: sku.totalPayNano, memo, expiresAt, network: 'mainnet', nowSec });
  return {
    db, nowSec, orderId,
    ctx: {
      db,
      nowSec,
      env: { A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.5', A9_CARD_STAKE_ENABLED: '1',
        A9_ROUND_CONTROLLER_ADDRESS: RC, A9_JETTON_MASTER_ADDRESS: MASTER,
        A9_PRESALE_HOT_WALLET_ADDRESS: HOT, A9_TEAM_WALLET_ADDRESS: TEAM,
        A9_WEB_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: '1', ...env },
      wallet: { walletKey: BUYER, walletAddress: BUYER, accountId: BUYER, network: '-239', purpose: 'cookie' },
      body: { action: 'presale', refId: orderId, queryId: '0', transaction },
    },
  };
}

test('D-03 signing review: new teamWallet quotes prepare only against teamWallet; legacy hot quotes still retry', async () => {
  // New quote payTo=teamWallet -> target teamWallet.
  const fresh = await signingFixture();
  const saved = await reviewWalletTransaction(fresh.ctx);
  assert.equal(saved.intentId, 'web17-pay:' + fresh.orderId);
  const intent = await fresh.db.prepare('SELECT * FROM wallet_payment_intents').first();
  assert.equal(intent.target_address, TEAM);
  assert.equal(intent.status, 'VERIFIED');

  // Same new quote but wallet tries to send to the old hot wallet -> rejected before any intent.
  const tampered = await signingFixture({ txTo: HOT });
  await assert.rejects(reviewWalletTransaction(tampered.ctx), /SIGNING_TRANSACTION_MISMATCH/);
  assert.equal((await tampered.db.prepare('SELECT COUNT(*) AS n FROM wallet_payment_intents').first()).n, 0);

  // Legacy quote payTo=presaleHotWallet is still verifiable/retryable under the new teardown.
  const legacy = await signingFixture({ quotePayTo: HOT, txTo: HOT });
  await reviewWalletTransaction(legacy.ctx);
  assert.equal((await legacy.db.prepare('SELECT target_address FROM wallet_payment_intents').first()).target_address, HOT);

  // Legacy quote must not be paid to teamWallet.
  await assert.rejects(reviewWalletTransaction((await signingFixture({ quotePayTo: HOT, txTo: TEAM })).ctx), /SIGNING_TRANSACTION_MISMATCH/);

  // Any other recipient in the immutable quote is rejected.
  await assert.rejects(reviewWalletTransaction((await signingFixture({ quotePayTo: OTHER })).ctx), /SIGNING_INTENT_INVALID/);

  // A new quote frozen to the old team wallet is rejected once the configured team changes.
  await assert.rejects(reviewWalletTransaction((await signingFixture({
    quotePayTo: TEAM, env: { A9_TEAM_WALLET_ADDRESS: OTHER }, txTo: OTHER,
  })).ctx), /SIGNING_INTENT_INVALID/);

  // Sale-wallet override must equal teamWallet; mismatch is fail-closed.
  await assert.rejects(reviewWalletTransaction((await signingFixture({
    env: { A9_PRESALE_SALE_WALLET_ADDRESS: OTHER },
  })).ctx), /SIGNING_STATE_UNAVAILABLE/);
  // Explicit override equal to teamWallet is accepted.
  await reviewWalletTransaction((await signingFixture({
    env: { A9_PRESALE_SALE_WALLET_ADDRESS: TEAM },
  })).ctx);
});

test('D-03 frontend verifyOrder trusts the quote payTo (teamWallet) and accepts legacy hot snapshots', () => {
  const raw = CHEST_MALL_CATALOG.chest_bronze;
  const sku = { ...raw, priceNano: BigInt(raw.priceNano), deliveryFeeNano: BigInt(raw.deliveryFeeNano),
    totalPayNano: BigInt(raw.totalPayNano), baseA9Raw: BigInt(raw.baseA9Raw), cardQuotaA9Raw: BigInt(raw.cardQuotaA9Raw) };
  const now = Math.floor(Date.now() / 1000);
  const config = {
    network: 'mainnet', protocolVersion: 'v17.5', syncedAt: Date.now(), checkoutChannels: { web: true, mini: false },
    presaleHotWallet: { enabled: true, address: HOT, deliveryFeeNano: '60000000', refundFeeNano: '30000000',
      open: true, allowedSkus: sku.skuId ? [sku.skuId] : Object.values(CHEST_MALL_CATALOG).map(item => item.skuId) },
    presaleSaleWallet: { address: TEAM, legacyHotWalletAddress: HOT, sameAsHotWallet: false },
    // D-08: the real /api/config carries the server SKU catalog; verifyOrder now
    // reads the authoritative chest price from it instead of a client price table.
    chestMall: { skus: Object.values(CHEST_MALL_CATALOG) },
  };
  const order = {
    orderId: 'a'.repeat(32), skuId: 'chest_bronze', network: 'mainnet', walletAddress: BUYER,
    payTo: TEAM, memo: 'buy:' + 'a'.repeat(32), openMode: 'INSTANT', quoteState: 'LOCKED',
    status: 'PENDING_PAYMENT', paymentAvailable: true, checkoutQuoteVersion: 2, inboundTxHash: null,
    payoutTxHash: null, chestRewardVersion: 'fixed-2x-v1', cardQuotaA9Raw: String(sku.cardQuotaA9Raw),
    baseA9Raw: String(sku.baseA9Raw), totalA9Raw: String(sku.baseA9Raw), bonusA9Raw: '0',
    tonNano: String(sku.priceNano), deliveryFeeNano: '60000000', payTonNano: String(sku.totalPayNano),
    refundPolicyVersion: 'return-gas-minimum-v1', refundFeeNano: '30000000', userFaultFeeNano: null,
    expiresAt: now + 600,
  };
  // New order pays the configured sale wallet (teamWallet) — accepted.
  assert.equal(verifyOrder(order, sku, config, BUYER, 'web').payTo, TEAM);
  // Old pending order snapshot still showing presaleHotWallet — accepted for retry.
  assert.equal(verifyOrder({ ...order, payTo: HOT }, sku, config, BUYER, 'web').payTo, HOT);
  // Any other recipient is rejected; the client never assumes a wallet on its own.
  assert.throws(() => verifyOrder({ ...order, payTo: OTHER }, sku, config, BUYER, 'web'), /QUOTE_CHANGED/);
  // The configured sale wallet, not the hot wallet, is authoritative for a new order.
  assert.throws(() => verifyOrder({ ...order, payTo: TEAM }, sku,
    { ...config, presaleSaleWallet: { address: OTHER, legacyHotWalletAddress: null } }, BUYER, 'web'), /QUOTE_CHANGED/);
});

test('D-03 e2e: hot-wallet refund float shortfall keeps blocking new orders / signing; paid order targets teamWallet', async t => {
  const api = await isolatedCheckout(t);
  const web = 'https://a9.lat';
  const request = api.transport(web);
  const client = privateClient({ surface: 'web', origin: web, request });
  t.after(() => client.clear());
  await client.login(api.connect(web));
  const input = { walletAddress: api.wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
  const team = api.env.A9_TEAM_WALLET_ADDRESS;
  const hot = api.env.A9_PRESALE_HOT_WALLET_ADDRESS;
  assert.notEqual(addressKey(team), addressKey(hot));

  const original = await api.DB.prepare("SELECT meta_json FROM runner_heartbeats WHERE runner_id='isolated'").first();
  const setInventory = async patch => {
    const meta = JSON.parse(original.meta_json);
    meta.inventory.presale = { ...meta.inventory.presale, ...patch };
    await api.DB.prepare("UPDATE runner_heartbeats SET meta_json=? WHERE runner_id='isolated'").bind(JSON.stringify(meta)).run();
  };

  // presaleHotWallet can no longer cover its reserved refund float / gas: heartbeat is
  // not ok and the existing gate must stop new orders even though teamWallet may be rich.
  await setInventory({ ok: false, gramAvailableNano: '0', reason: 'LOW_GRAM_GAS' });
  await assert.rejects(client.post('/api/presale/intent', input, 'd03-low-float'), /HOT_WALLET_LOW_INVENTORY/);
  await setInventory({});
  const order = await client.post('/api/presale/intent', input, 'd03-ok-float');
  assert.equal(addressKey(order.payTo), addressKey(team));
  assert.notEqual(addressKey(order.payTo), addressKey(hot));

  t.mock.method(globalThis, 'fetch', request);
  const { config, skus } = await loadPublicData({ expectedNetwork: 'mainnet' });
  const sku = skus.find(item => item.skuId === input.skuId);
  assert.equal(addressKey(config.presaleSaleWallet.address), addressKey(team));
  assert.equal(addressKey(config.presaleHotWallet.address), addressKey(hot));
  assert.equal(addressKey(config.presaleSaleWallet.legacyHotWalletAddress), addressKey(hot));
  // The client-side order is validated against the quote's teamWallet payTo.
  const draft = reviewOrder({ order, client, wallet: api.wallet, t: (_, en) => en, sku, config });

  const intent = await draft.prepare();
  assert.equal(addressKey(intent.transaction.messages[0].address), addressKey(team));
  assert.equal(String(intent.transaction.messages[0].amount), String(sku.totalPayNano));

  // The signing gate uses the same hot-wallet refund float check: no intent while short.
  await setInventory({ ok: false, gramAvailableNano: '0', reason: 'LOW_GRAM_GAS' });
  await assert.rejects(client.post('/api/wallet/signing-review', intent),
    /HOT_WALLET_LOW_INVENTORY|PAYOUT_RUNNER_OFFLINE|INVENTORY_SNAPSHOT_UNAVAILABLE/);
  assert.equal((await api.DB.prepare('SELECT COUNT(*) AS n FROM wallet_payment_intents').first()).n, 0);
  await setInventory({});
  const accepted = await client.post('/api/wallet/signing-review', intent);
  assert.equal(accepted.intentId, 'web17-pay:' + order.orderId);
  const storedIntent = await api.DB.prepare('SELECT target_address, amount FROM wallet_payment_intents').first();
  assert.equal(addressKey(storedIntent.target_address), addressKey(team));
  assert.equal(storedIntent.amount, String(sku.totalPayNano));
});
