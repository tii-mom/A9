import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewWalletTransaction } from '../src/wallet-signing-review.mjs';
import {
  buildV15ClaimTx, buildV175ClaimTx, buildV17EarlyExitTx, buildV15StakeTx, buildV15PresaleTx,
} from '../src/vendor/v15-tx.js';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';
import { pinnedTicketAddress, pinnedWalletAddress } from '../src/v175/address.mjs';
import { V175_CODE } from '../src/v175/constants.mjs';
import { parseBoc } from '../src/ton-cell.mjs';
import { makeCheckoutQuote } from '../src/presale-checkout-quote.mjs';
import { CHEST_MALL_CATALOG } from '../src/chest-engine.mjs';
import { checkoutStateFresh, hasUnresolvedReceipts } from '../src/v175/checkout.mjs';

const [owner, rc, master, hot] = ['1','2','3','4'].map(c => '0:' + c.repeat(64));
const protocolVersion = 'v17.5';
const network = 'mainnet';
const amount = '1000000000000';
const maxId = 0xffffffffffffffffn;
const jetton = await pinnedWalletAddress({ owner, jettonMaster: master });
const ticketAddress = await pinnedTicketAddress({ rc, owner, roundId: 1 });
const stakeInput = { userJettonWallet: jetton, userAddress: owner, roundController: rc, amountA9Raw: amount,
  protocolVersion, network, roundId: 1, queryId: 7n };
const base = () => ({
  nowSec: Math.floor(Date.now() / 1000), db: createSqliteD1(FRESH_SCHEMA),
  wallet: { walletKey: owner, walletAddress: owner, accountId: owner, network: '-239', purpose: 'cookie' },
  env: { A9_NETWORK: network, A9_PROTOCOL_VERSION: protocolVersion, A9_CARD_STAKE_ENABLED: '1',
    A9_ROUND_CONTROLLER_ADDRESS: rc, A9_JETTON_MASTER_ADDRESS: master, A9_PRESALE_HOT_WALLET_ADDRESS: hot,
    A9_WEB_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: '1' },
});

test('new checkout API requires a fresh verified protocol snapshot', () => {
  const now = 1_800_000_000;
  const store = ps => ({ getProtocolState: () => ps });
  assert.equal(checkoutStateFresh(store({ dataAvailable: true, syncedAt: now * 1000 }), now), true);
  for (const [ps, at] of [
    [{ dataAvailable: false, syncedAt: now * 1000 }, now],
    [{ dataAvailable: true, syncedAt: now * 1000 - 60_001 }, now],
    [{ dataAvailable: true, syncedAt: now * 1000 + 5_001 }, now],
    [{ dataAvailable: true, syncedAt: 'invalid' }, now],
    [{ dataAvailable: true }, now],
  ]) assert.equal(checkoutStateFresh(store(ps), at), false);
  assert.equal(checkoutStateFresh(null, now), false);
});

test('checkout ledger gate rejects CONFIRM and REFUND rows linked to the wrong order status', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const owner = '0:' + '1'.repeat(64);
  const hash = 'a'.repeat(64);
  await db.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,inbound_tx_hash,created_at,updated_at,expires_at)
    VALUES('ledger-order',?,?,'1000000000','1500000000000','buy:ledger-order','PENDING_PAYMENT',?,1,1,9999999999)`)
    .bind(owner, owner, hash).run();
  await db.prepare(`INSERT INTO presale_inbound_txs
    (tx_hash,order_id,sender,value_nano,memo,decision,created_at)
    VALUES(?,'ledger-order',?,'1000000000','buy:ledger-order','CONFIRM',1)`)
    .bind(hash, owner).run();

  assert.equal(await hasUnresolvedReceipts(db, 'testnet'), true);
  for (const status of ['PENDING_TON','EXPIRED','CANCELLED','PAYMENT_EXCEPTION','REFUND_PENDING']) {
    await db.prepare('UPDATE presale_orders SET status = ? WHERE order_id = ?').bind(status, 'ledger-order').run();
    assert.equal(await hasUnresolvedReceipts(db, 'testnet'), true, `CONFIRM must reject order status ${status}`);
  }
  for (const status of ['PAYMENT_CONFIRMED','PAYOUT_PENDING','PAYOUT_RETRY','PAYOUT_SENT','PAYOUT_FAILED','COMPLETED','PAID_A9']) {
    await db.prepare('UPDATE presale_orders SET status = ? WHERE order_id = ?').bind(status, 'ledger-order').run();
    assert.equal(await hasUnresolvedReceipts(db, 'testnet'), false, `CONFIRM must accept order status ${status}`);
  }

  await db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,attempts,ambiguous,created_at,updated_at)
    VALUES('refund-ledger','ledger-order',?,'REFUND',?,'1000000000','1','PENDING',0,0,1,1)`)
    .bind(hash, owner).run();
  await db.prepare("UPDATE presale_inbound_txs SET decision='REFUND' WHERE tx_hash=?").bind(hash).run();
  for (const status of ['PENDING_PAYMENT','PENDING_TON','PAYMENT_CONFIRMED','PAYOUT_SENT','COMPLETED','CANCELLED','EXPIRED','PAID_A9']) {
    await db.prepare('UPDATE presale_orders SET status = ? WHERE order_id = ?').bind(status, 'ledger-order').run();
    assert.equal(await hasUnresolvedReceipts(db, 'testnet'), true, `REFUND must reject order status ${status}`);
  }
  for (const status of ['REFUND_PENDING','REFUND_SENT','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE']) {
    await db.prepare('UPDATE presale_orders SET status = ? WHERE order_id = ?').bind(status, 'ledger-order').run();
    assert.equal(await hasUnresolvedReceipts(db, 'testnet'), true, `unverified REFUND payout or quote must block ${status}`);
  }
});

test('checkout ledger gate allows a finalized zero-due refund without a payout but blocks positive due', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const owner = '0:' + '1'.repeat(64);
  const make = (orderId, principalNano, status = 'REFUNDED_FREE') => {
    const order = {
      orderId, walletKey: owner, skuId: 'chest_bronze', openMode: 'INSTANT',
      a9AmountRaw: '1000000000000', memo: 'buy:' + orderId, createdAt: 1, expiresAt: 9999999999,
      tonNano: principalNano,
    };
    const quote = makeCheckoutQuote(order, {
      network: 'testnet', jettonMasterAddress: master, hotWalletAddress: hot,
      deliveryFeeNano: 0n, refundFeeNano: 30_000_000n, userFaultFeeNano: null,
    });
    return { ...order, status, quote };
  };
  const insertOrder = async (row, hash) => {
    await db.prepare(`INSERT INTO presale_orders
      (order_id,wallet_address,wallet_key,sku_id,ton_nano,a9_amount_raw,memo,status,inbound_tx_hash,
       checkout_quote_json,created_at,updated_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,1,1,9999999999)`)
      .bind(row.orderId, owner, owner, row.skuId, row.tonNano, row.a9AmountRaw, row.memo, row.status, hash, row.quote).run();
    await db.prepare(`INSERT INTO presale_inbound_txs
      (tx_hash,order_id,sender,value_nano,memo,decision,created_at)
      VALUES(?,?,?,?,?,'REFUND',1)`)
      .bind(hash, row.orderId, owner, JSON.parse(row.quote).payTonNano, row.memo).run();
  };

  await insertOrder(make('zero-refund', '10000000'), 'b'.repeat(64));
  assert.equal(await hasUnresolvedReceipts(db, 'testnet'), false);
  await db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,tx_hash,attempts,ambiguous,created_at,updated_at)
    VALUES('unexpected-zero-refund','zero-refund',?,'REFUND',?,'1','1','PENDING',null,0,0,1,1)`)
    .bind('b'.repeat(64), owner).run();
  assert.equal(await hasUnresolvedReceipts(db, 'testnet'), true);
  await db.prepare("DELETE FROM presale_payouts WHERE payout_id='unexpected-zero-refund'").run();
  assert.equal(await hasUnresolvedReceipts(db, 'testnet'), false);

  await insertOrder(make('positive-refund', '40000000', 'REFUNDED'), 'c'.repeat(64));
  assert.equal(await hasUnresolvedReceipts(db, 'testnet'), true);
  await db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,tx_hash,attempts,ambiguous,created_at,updated_at)
    VALUES('verified-positive-refund','positive-refund',?,'REFUND',?,'10000000','1','CONFIRMED',?,0,0,1,1)`)
    .bind('c'.repeat(64), owner, 'd'.repeat(64)).run();
  await db.prepare('UPDATE presale_orders SET payout_tx_hash=? WHERE order_id=?')
    .bind('d'.repeat(64), 'positive-refund').run();
  assert.equal(await hasUnresolvedReceipts(db, 'testnet'), false);
  for (const [column, bad, good] of [
    ['amount', '99999999', '10000000'],
    ['recipient', '0:' + '9'.repeat(64), owner],
    ['order_id', 'wrong-order', 'positive-refund'],
    ['ambiguous', 1, 0],
  ]) {
    await db.prepare(`UPDATE presale_payouts SET ${column}=? WHERE payout_id='verified-positive-refund'`)
      .bind(bad).run();
    assert.equal(await hasUnresolvedReceipts(db, 'testnet'), true, `wrong refund ${column} must block`);
    await db.prepare(`UPDATE presale_payouts SET ${column}=? WHERE payout_id='verified-positive-refund'`)
      .bind(good).run();
  }
  await db.prepare('UPDATE presale_orders SET payout_tx_hash=? WHERE order_id=?')
    .bind('e'.repeat(64), 'positive-refund').run();
  assert.equal(await hasUnresolvedReceipts(db, 'testnet'), true);
});

test('v17.5 ticket payloads contain exactly the opcode and uint64 query ID, with no discount bit', () => {
  const nowSec = 1800000000;
  for (const [builder, op, cost] of [[buildV175ClaimTx, 0x52540403n, '220000000'], [buildV17EarlyExitTx, 0x52540306n, '340000000']]) {
    for (const q of [0n, 7n, maxId]) {
      const tx = builder(ticketAddress, q, { network, nowSec });
      assert.equal(tx.validUntil, nowSec + 300);
      assert.equal(tx.messages.length, 1);
      assert.equal(tx.messages[0].address, ticketAddress);
      assert.equal(tx.messages[0].amount, cost);
      const [cell] = parseBoc(tx.messages[0].payload);
      assert.equal(cell.bits, 96);
      assert.equal(cell.refs.length, 0);
      assert.equal(cell.readBits(0, 32), op);
      assert.equal(cell.readBits(32, 64), q);
    }
  }
  for (const invalid of [undefined, null, -1n, 1.2, 2 ** 53, '07', maxId + 1n]) {
    assert.throws(() => buildV175ClaimTx(ticketAddress, invalid, { network, nowSec }));
  }
});

test('v17.5 stake uses a TEP-74 transfer and 66-bit round reference, with the required gas', () => {
  const [msg] = buildV15StakeTx(stakeInput).messages;
  assert.equal(msg.address, jetton);
  assert.equal(msg.amount, '300000000');
  const [root] = parseBoc(msg.payload);
  assert.equal(root.readBits(0, 32), 0x0f8a7ea5n);
  assert.equal(root.readBits(32, 64), 7n);
  assert.equal(root.readBits(96, 4), 5n);
  assert.equal(root.readBits(100, 40), BigInt(amount));
  assert.equal(root.readBits(root.bits - 38, 5), 4n); // no custom payload + four bytes
  assert.equal(root.readBits(root.bits - 33, 32), 150000000n);
  assert.equal(root.readBits(root.bits - 1, 1), 1n);
  assert.equal(root.refs.length, 1);
  const [child] = root.refs;
  assert.equal(child.bits, 66);
  assert.equal(child.refs.length, 0);
  assert.equal(child.readBits(0, 32), 0x52540010n);
  assert.equal(child.readBits(32, 32), 1n);
  assert.equal(child.readBits(64, 2), 0n);
  for (const amountA9Raw of [99999999999n, maxId + 1n]) assert.throws(() => buildV15StakeTx({ ...stakeInput, amountA9Raw }));
});

async function roundFixture(action) {
  const ctx = base();
  const now = ctx.nowSec;
  const ps = { controller: rc, protocolVersion, codeHash: V175_CODE.roundController, codeVerified: true,
    dataAvailable: true, currentRoundId: 1, syncedAt: now * 1000 };
  const round = { status: 3, stakeOpenAt: now - 129610, stakeCloseAt: now - 43210, settledAt: now - 10,
    pendingDeposits: 0, targetPriceUsdE8: '174000', twap24hUsdE8: '0', earlyWindowSeconds: 21600,
    vestingSeconds: 1209600, qualifiedCandles: 7, totalStakeRaw: amount, earlyStakeRaw: amount,
    rewardBudgetRaw: amount, immediateBps: 0, lockedTotalRaw: '0' };
  if (action !== 'claim') Object.assign(round, { status: 1, stakeOpenAt: now - 100, stakeCloseAt: now + 86300, settledAt: 0 });
  const entry = { round, roundId: 1, controller: rc, protocolVersion };
  ctx.stateStore = {
    getProtocolState: () => ps, getRound: () => entry, isRoundCountFresh: () => true, isRoundReadDegraded: () => false,
    getTiming: () => ({ stakeDurationSeconds: 86400, observationSeconds: 43200, earlyWindowSeconds: 21600,
      vestingSeconds: 1209600, abortTimeoutSeconds: 604800 }),
  };
  const ticket = { roundId: 1, rc, owner, protocolVersion, ticketAddress, ticketAddressRaw: ticketAddress, amountRaw: amount,
    earlyAmountRaw: amount, lateAmountRaw: '0', principalDone: false, rewardClaimedRaw: '0', exited: false, pending: false };
  const portfolio = { protocolVersion, ticketsAvailable: true, tickets: [ticket],
    balanceAvailable: true, jettonWallet: jetton, a9BalanceRaw: amount };
  ctx.userReader = async (address, options) => {
    assert.equal(address, owner);
    assert.deepEqual(options, { roundIds: [ctx.body.roundId], fresh: true });
    return portfolio;
  };
  if (action === 'stake') await ctx.db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,total_face_raw,
     created_at,updated_at,expires_at,signing_prepared_at)
    VALUES ('qsi_07',1,?,?,?,'["test"]',1,'T2',?,?,?,?,?)`)
    .bind(owner, owner, owner, amount, now, now, now + 900, now).run();
  const transaction = action === 'stake' ? buildV15StakeTx({ ...stakeInput, nowSec: now })
    : (action === 'claim' ? buildV175ClaimTx : buildV17EarlyExitTx)(ticketAddress, 7n, { network, nowSec: now });
  ctx.body = { action, roundId: 1, refId: 'qsi_07', queryId: '7', transaction };
  return { ctx, ps, round, ticket, portfolio, entry };
}

test('v17.5 signing requires fresh, pinned protocol and round data after the live wallet read', async () => {
  for (const action of ['claim','early_exit','stake']) {
    const { ctx, ps, entry, portfolio } = await roundFixture(action);
    assert.ok((await reviewWalletTransaction(ctx)).intentId);
    for (const [obj, key, value] of [
      [ps,'codeHash',V175_CODE.stakeTicket], [ps,'syncedAt',ps.syncedAt - 61000], [entry,'controller',master],
      [entry,'roundId',2], [ctx.stateStore,'isRoundCountFresh',() => false], [ctx.stateStore,'isRoundReadDegraded',() => true],
      [portfolio,'protocolVersion','v17.4-c'], [ctx.body,'roundId',2], [ctx.body,'queryId','07'],
      [ctx.body.transaction.messages[0],'amount','1'], [ctx.body.transaction.messages[0],'address',master],
    ]) {
      const saved = obj[key];
      obj[key] = value;
      await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_/);
      obj[key] = saved;
    }
  }
});

test('v17.5 issues one signing intent per business state and rejects every duplicate or replacement', async () => {
  for (const action of ['claim','early_exit','stake']) {
    const { ctx } = await roundFixture(action);
    const first = await reviewWalletTransaction(ctx);
    assert.match(first.intentId, /^review:/);
    await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_ORDER_RECHECK_REQUIRED/);
    const changed = structuredClone(ctx.body.transaction);
    changed.validUntil -= 1;
    const changedContext = { ...ctx, body: { ...ctx.body, transaction: changed } };
    await assert.rejects(reviewWalletTransaction(changedContext), /SIGNING_ORDER_RECHECK_REQUIRED/);
    assert.equal((await ctx.db.prepare('SELECT COUNT(*) AS total FROM wallet_payment_intents').first()).total, 1);
    await ctx.db.prepare('UPDATE wallet_payment_intents SET expires_at = ? WHERE intent_id = ?')
      .bind(ctx.nowSec - 1, first.intentId).run();
    await assert.rejects(reviewWalletTransaction(changedContext), /SIGNING_ORDER_RECHECK_REQUIRED/);
    assert.equal((await ctx.db.prepare('SELECT COUNT(*) AS total FROM wallet_payment_intents').first()).total, 1);
  }
});

test('v17.5 claim and early exit reject forged, pending, exited and spent tickets, and old-style claims', async () => {
  for (const action of ['claim','early_exit']) {
    const { ctx, ticket, round } = await roundFixture(action);
    for (const patch of [{ owner: hot }, { rc: hot }, { pending: true }, { exited: true }, { principalDone: true },
      { ticketAddress: hot, ticketAddressRaw: hot }, { protocolVersion: 'v17.4-c' }]) {
      const original = { ...ticket };
      Object.assign(ticket, patch);
      await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_/);
      Object.assign(ticket, original);
    }
    if (action === 'claim') {
      ctx.body.instantDiscount = true;
      await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_ACTION_DISABLED/);
      ctx.body.instantDiscount = false;
      round.pendingDeposits = 1;
      await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_INTENT_INVALID/);
      round.pendingDeposits = 0;
      ctx.body.transaction.messages[0].payload = buildV15ClaimTx(ticketAddress, 7n, { network }).messages[0].payload;
      await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_TRANSACTION_MISMATCH/);
    } else {
      round.stakeCloseAt = ctx.nowSec + 329;
      await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_INTENT_EXPIRED/);
    }
  }
});

test('v17.5 stake binds actual token wallet, balance, query ID and unchanged intent', async () => {
  const { ctx, portfolio } = await roundFixture('stake');
  portfolio.a9BalanceRaw = (BigInt(amount) - 1n).toString();
  await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_INTENT_INVALID/);
  portfolio.a9BalanceRaw = amount;
  ctx.env.A9_JETTON_MASTER_ADDRESS = hot;
  await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_INTENT_INVALID/);
  ctx.env.A9_JETTON_MASTER_ADDRESS = master;
  ctx.body.queryId = '8';
  await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_INTENT_INVALID/);
  ctx.body.queryId = '7';
  ctx.userReader = async () => {
    await ctx.db.prepare("UPDATE quest_card_stake_intents SET stake_tx_hash='late' WHERE intent_id='qsi_07'").run();
    return portfolio;
  };
  await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_INTENT_INVALID/);
});

async function checkout(skuId = 'chest_bronze', quotePatch = {}) {
  const ctx = base();
  const now = ctx.nowSec, orderId = 'a'.repeat(32), memo = 'buy:' + orderId, expiresAt = now + 600;
  const sku = CHEST_MALL_CATALOG[skuId];
  const order = { orderId, walletKey: owner, skuId, openMode: 'INSTANT', a9AmountRaw: sku.baseA9Raw,
    memo, createdAt: now, expiresAt, tonNano: sku.priceNano };
  const raw = makeCheckoutQuote(order, { network, jettonMasterAddress: master, hotWalletAddress: hot,
    deliveryFeeNano: 60000000n, refundFeeNano: 30000000n, userFaultFeeNano: null });
  const snapshot = quotePatch === null ? null : JSON.stringify({ ...JSON.parse(raw), ...quotePatch });
  await ctx.db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,
    memo,status,created_at,updated_at,expires_at,sku_id,open_mode,checkout_quote_json)
    VALUES(?,?,?,?,?,?,'PENDING_PAYMENT',?,?,?,?,'INSTANT',?)`)
    .bind(orderId, owner, owner, sku.priceNano, sku.baseA9Raw, memo, now, now, expiresAt, skuId, snapshot).run();
  const transaction = buildV15PresaleTx({ payTo: hot, tonNano: sku.totalPayNano, memo, expiresAt, network, nowSec: now });
  ctx.body = { action: 'presale', refId: orderId, queryId: '0', transaction };
  return ctx;
}

test('all six checkout tiers can prepare one payment per immutable order even across concurrent tabs', async () => {
  assert.equal(Object.keys(CHEST_MALL_CATALOG).length, 6);
  for (const skuId of Object.keys(CHEST_MALL_CATALOG)) {
    const ctx = await checkout(skuId);
    const attempts = await Promise.allSettled([reviewWalletTransaction(ctx), reviewWalletTransaction(ctx)]);
    const good = attempts.filter(item => item.status === 'fulfilled');
    assert.equal(good.length, 1);
    assert.deepEqual(good[0].value, { intentId: 'web17-pay:' + ctx.body.refId, expiresAt: ctx.body.transaction.validUntil });
    assert.equal(attempts.find(item => item.status === 'rejected').reason.message, 'SIGNING_ORDER_RECHECK_REQUIRED');
    const stored = await ctx.db.prepare('SELECT * FROM wallet_payment_intents').all();
    assert.equal(stored.results.length, 1);
    assert.equal(stored.results[0].amount, CHEST_MALL_CATALOG[skuId].totalPayNano);
    assert.equal(stored.results[0].target_address, hot);
    assert.equal(stored.results[0].action, 'presale');
    assert.match(stored.results[0].payload_hash, /^[0-9a-f]{64}$/);
  }
});

test('checkout rejects changed checkout source, account, transaction and gates, and unexpected receipts', async () => {
  const ctx = await checkout();
  for (const [obj, key, value] of [
    [ctx.env,'A9_PRESALE_OPEN','0'], [ctx.env,'A9_WEB_CHECKOUT_APPROVED','0'], [ctx.env,'A9_NETWORK','testnet'],
    [ctx.env,'A9_PRESALE_HOT_WALLET_ADDRESS',rc], [ctx.env,'A9_JETTON_MASTER_ADDRESS',rc],
    [ctx.env,'A9_PRESALE_REFUND_FEE_NANO','1'], [ctx.wallet,'network','-3'], [ctx.wallet,'purpose','telegram'],
    [ctx.wallet,'accountId',rc], [ctx.wallet,'purpose',undefined], [ctx.body,'action',['presale']],
    [ctx.env,'A9_NETWORK','MAINNET'], [ctx.body,'queryId',0], [ctx.body,'refId','f'.repeat(32)],
    [ctx.body.transaction,'validUntil',ctx.nowSec + 301], [ctx.body.transaction.messages[0],'address',rc],
    [ctx.body.transaction.messages[0],'amount','1'], [ctx.body.transaction.messages[0],'payload',''],
    [ctx.body.transaction,'messages',[...ctx.body.transaction.messages, ...ctx.body.transaction.messages]],
  ]) {
    const saved = obj[key];
    obj[key] = value;
    await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_/);
    obj[key] = saved;
  }
  await ctx.db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,memo,value_nano,decision,created_at)
    VALUES('late',?,'1','ANOMALY',?)`).bind('buy:' + ctx.body.refId, ctx.nowSec).run();
  await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_ORDER_RECHECK_REQUIRED/);
  assert.equal(await ctx.db.prepare('SELECT * FROM wallet_payment_intents').first(), null);
});

test('checkout rejects missing, inconsistent and deprecated quotes and reduced order lifetimes', async () => {
  for (const patch of [null, { version: 1 }, { network: 'testnet' }, { payTo: rc }, { refundFeeNano: '1' },
    { jettonMasterAddress: hot }, { baseA9Raw: '1' }, { payTonNano: '1' }, { memo: 'buy:wrong' }]) {
    await assert.rejects(reviewWalletTransaction(await checkout('chest_bronze', patch)), /SIGNING_INTENT_INVALID/);
  }
  const ctx = await checkout();
  await ctx.db.prepare('UPDATE presale_orders SET expires_at=?').bind(ctx.nowSec + 329).run();
  await assert.rejects(reviewWalletTransaction(ctx), /SIGNING_INTENT_EXPIRED/);
});
