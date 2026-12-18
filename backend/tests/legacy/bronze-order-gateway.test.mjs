// Gateway contract tests for worker/src/bronze-order-gateway.mjs.
// Drives the real gateway handler (Request/Response) against the real SQLite D1 +
// PresaleEngine/D1QuestCardEngine runtime in local-lab mode (no network, no real chain).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createBronzeLabRuntime } from '../../ops/bronze-lab/server.mjs';
import { signLabTonProof } from '../src/bronze-lab-chain.mjs';
import {
  RELEASE,
  BUILD_ID,
  PAIR_ID,
  SHOP_RAW,
  SHOP_FRIENDLY,
  MASTER,
  CONTROLLER,
  BRONZE_SKU,
} from '../src/bronze-order-gateway.mjs';
import {
  validCreation,
  payableHold,
  validPreparedPayment,
} from '../../a9-pulse/testnet-web/src/lib/checkout.mjs';

const BASE = 'http://127.0.0.1:4400';
const NOW = () => Math.floor(Date.now() / 1000);

async function call(runtime, method, pathname, { body, headers = {}, jar = null, a9 = true } = {}) {
  const h = new Headers();
  if (a9 && pathname !== '/api/bootstrap') {
    h.set('x-a9-release', RELEASE);
    h.set('x-a9-pair', PAIR_ID);
  }
  if (body !== undefined) h.set('content-type', 'application/json');
  if (jar) {
    const cookies = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookies) h.set('cookie', cookies);
  }
  for (const [k, v] of Object.entries(headers)) h.set(k, v);
  const res = await runtime.gateway.handle(
    new Request(BASE + pathname, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  if (jar) {
    for (const sc of setCookies) {
      const first = sc.split(';')[0];
      const idx = first.indexOf('=');
      const name = first.slice(0, idx);
      const value = first.slice(idx + 1);
      if (!value || /max-age=0/i.test(sc)) jar.delete(name);
      else jar.set(name, value);
    }
  }
  const payload = await res.json();
  return { status: res.status, headers: res.headers, payload };
}

async function login(runtime, jar) {
  const ch = await call(runtime, 'POST', '/api/auth/challenge', { jar, body: {} });
  assert.equal(ch.status, 200);
  assert.equal(ch.payload.ok, true);
  const { payload: challengePayload, domain } = ch.payload.data;
  const proof = await signLabTonProof(runtime.wallet, {
    payload: challengePayload,
    domain,
    timestamp: runtime.nowSec(),
  });
  const verify = await call(runtime, 'POST', '/api/auth/verify', {
    jar,
    body: {
      address: runtime.wallet.address,
      network: '-3',
      publicKey: runtime.wallet.pubHex,
      walletStateInit: runtime.wallet.stateInit,
      proof,
    },
  });
  assert.equal(verify.status, 200, JSON.stringify(verify.payload));
  assert.equal(verify.payload.data.authenticated, true);
  assert.equal(verify.payload.data.walletKey, runtime.wallet.address);
  return verify.payload.data;
}

async function newRuntime() {
  return createBronzeLabRuntime({ backgroundTick: false });
}

test('bootstrap/snapshot identity, pair header guard and unlaunched gates', async () => {
  const runtime = await newRuntime();
  try {
    const boot = await call(runtime, 'GET', '/api/bootstrap', { a9: false });
    assert.equal(boot.status, 200);
    assert.equal(boot.headers.get('x-a9-release'), RELEASE);
    assert.equal(boot.headers.get('x-a9-pair'), PAIR_ID);
    assert.equal(boot.headers.get('cache-control'), 'no-store');
    const b = boot.payload.data;
    assert.equal(b.release, RELEASE);
    assert.equal(b.buildId, BUILD_ID);
    assert.equal(b.pairId, PAIR_ID);
    assert.match(b.productManifestSha256, /^[a-f0-9]{64}$/);
    assert.equal(b.chainId, -3);
    assert.equal(b.network, 'testnet');
    assert.equal(b.protocol, 'v17.4-c');
    assert.equal(b.serviceVersion, '17.4.0');
    assert.equal(b.controller, CONTROLLER);
    assert.equal(b.master, MASTER);
    assert.equal(b.shopAddress, SHOP_RAW);
    assert.equal(b.shopFriendly, SHOP_FRIENDLY);
    assert.equal(b.origin, BASE);
    assert.equal(b.apiBase, '/api/');
    assert.equal(b.labLocal, true);

    const bad = await call(runtime, 'GET', '/api/snapshot', { headers: { 'x-a9-release': 'wrong' } });
    assert.equal(bad.status, 403);
    assert.equal(bad.payload.code, 'FORBIDDEN_HEADER_OR_ORIGIN');

    const snap = await call(runtime, 'GET', '/api/snapshot');
    assert.equal(snap.status, 200);
    const s = snap.payload.data;
    assert.equal(s.productManifestSha256, b.productManifestSha256);
    assert.equal(s.labLocal, true);
    assert.equal(s.funds, true);
    assert.equal(s.health.runnerReady, true);
    assert.equal(s.health.watchOnline, true);
    assert.equal(s.health.hasCriticalAlert, false);
    assert.deepEqual(s.skus, [{ ...BRONZE_SKU, guaranteedCards: [{ ...BRONZE_SKU.guaranteedCards[0] }] }]);
    assert.deepEqual(s.gates, {
      funds: true, presale: true, stake: false, claim: false, freeChestOpen: false,
      cardMarket: false, cardFuse: false, officialCap: false, telegramBroadcast: false,
    });
    assert.equal(s.effectiveGates.checkoutProtocol, 'R39-admission-v1');
    assert.equal(s.effectiveGates.paymentReady, true);
    assert.equal(s.effectiveGates.presaleReady, true);
    assert.deepEqual(s.effectiveGates.eligibleSkus, ['chest_bronze']);
    assert.equal(s.effectiveGates.availability, 'OK');

    const stake = await call(runtime, 'POST', '/api/stakes/reserve', { body: { roundId: 10, cardIds: [] } });
    assert.equal(stake.status, 403);
    assert.equal(stake.payload.code, 'NOT_LAUNCHED');
    const claim = await call(runtime, 'POST', '/api/claims/prepare', { body: { roundId: 10 } });
    assert.equal(claim.status, 403);
    assert.equal(claim.payload.code, 'NOT_LAUNCHED');

    const unauth = await call(runtime, 'GET', '/api/account');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.payload.code, 'UNAUTHENTICATED');
  } finally {
    await runtime.close();
  }
});

test('ton_proof login, session, wallet recheck and logout (fixed local wallet allowlist)', async () => {
  const runtime = await newRuntime();
  try {
    const jar = new Map();
    const verified = await login(runtime, jar);
    assert.equal(verified.chainId, -3);
    assert.equal(verified.walletVersion, 'v5r1');
    assert.equal(verified.allowlisted, true);

    const session = await call(runtime, 'GET', '/api/session', { jar });
    assert.equal(session.status, 200);
    assert.equal(session.payload.data.authenticated, true);
    assert.equal(session.payload.data.walletKey, runtime.wallet.address);

    const recheck = await call(runtime, 'POST', '/api/wallet/recheck', {
      jar,
      body: { address: runtime.wallet.address, chain: '-3', walletStateInit: runtime.wallet.stateInit },
    });
    assert.equal(recheck.status, 200);
    assert.equal(recheck.payload.data.matched, true);

    const acct = await call(runtime, 'GET', '/api/account', { jar });
    assert.equal(acct.status, 200);
    assert.equal(acct.payload.data.chainPortfolio.gramNano, '5000000000');
    assert.equal(acct.payload.data.chainPortfolio.a9Raw, '5000000000000');
    assert.equal(acct.payload.data.allowlisted, true);
    assert.deepEqual(acct.payload.data.cards, []);
    assert.deepEqual(acct.payload.data.orders, []);

    const logout = await call(runtime, 'POST', '/api/auth/logout', { jar, body: {} });
    assert.equal(logout.status, 200);
    assert.equal(logout.payload.data.authenticated, false);
    const after = await call(runtime, 'GET', '/api/account', { jar });
    assert.equal(after.status, 401);
  } finally {
    await runtime.close();
  }
});

test('order create -> prepare -> simulated wallet send -> tick -> COMPLETED (3xT2, 1500 A9)', async () => {
  const runtime = await newRuntime();
  try {
    const jar = new Map();
    await login(runtime, jar);

    const idem = 'test-gateway-order-0001';
    const create = await call(runtime, 'POST', '/api/orders/create', {
      jar,
      headers: { 'x-idempotency-key': idem },
      body: { skuId: 'chest_bronze' },
    });
    assert.equal(create.status, 200, JSON.stringify(create.payload));
    assert.equal(create.headers.get('x-a9-build'), BUILD_ID);
    const created = create.payload.data;
    assert.equal(validCreation(created, 'chest_bronze', runtime.wallet.address, NOW()), true);
    assert.equal(created.memo, undefined);
    assert.equal(created.payToRaw, undefined);
    assert.equal(created.transaction, undefined);

    const replay = await call(runtime, 'POST', '/api/orders/create', {
      jar,
      headers: { 'x-idempotency-key': idem },
      body: { skuId: 'chest_bronze' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.payload.data.orderId, created.orderId);

    const acct0 = await call(runtime, 'GET', '/api/account', { jar });
    const hold = acct0.payload.data.orders[0];
    assert.equal(hold.payable, true);
    assert.equal(hold.paymentPrepared, false);
    assert.equal(hold.memo, null);
    assert.equal(payableHold(hold, NOW()), true);

    const prep = await call(runtime, 'POST', `/api/orders/${created.orderId}/prepare`, { jar, body: {} });
    assert.equal(prep.status, 200, JSON.stringify(prep.payload));
    assert.equal(prep.headers.get('x-a9-build'), BUILD_ID);
    const p = prep.payload.data;
    assert.equal(p.payToRaw, SHOP_RAW);
    assert.equal(p.payToFriendly, SHOP_FRIENDLY);
    assert.equal(p.memo, `buy:${created.orderId}`);
    assert.equal(validPreparedPayment(p, hold, runtime.wallet.address, NOW()), true);

    const again = await call(runtime, 'POST', `/api/orders/${created.orderId}/prepare`, { jar, body: {} });
    assert.equal(again.status, 409);
    assert.equal(again.payload.code, 'ORDER_RECHECK_REQUIRED');

    const sent = await runtime.chain.walletSend(p.transaction, runtime.nowSec());
    assert.equal(sent.ok, true);
    assert.equal(sent.txHash, (await import('node:crypto')).createHash('sha256')
      .update(`lab-inbound:${created.orderId}:1`).digest('hex'));

    const summary = await runtime.tick();
    assert.equal(summary.inbound[0].action, 'CONFIRM');
    assert.equal(summary.queued, 1);
    assert.equal(summary.payouts.errors.length, 0);

    const orderRes = await call(runtime, 'GET', `/api/orders/${created.orderId}`, { jar });
    assert.equal(orderRes.status, 200);
    const order = orderRes.payload.data.order;
    assert.equal(order.status, 'COMPLETED');
    assert.equal(order.fullyCompleted, true);
    assert.equal(order.stages.cardsDelivered, true);
    assert.equal(order.cardDeliveryStatus, 'DONE');
    assert.equal(order.issuedCardIds.length, 3);
    assert.equal(orderRes.payload.data.cards.length, 3);
    assert.ok(orderRes.payload.data.cards.every((c) => c.tier === 'T2' && c.faceValueRaw === '1000000000000'));

    const acct = await call(runtime, 'GET', '/api/account', { jar });
    assert.equal(acct.payload.data.chainPortfolio.gramNano, '3950000000');
    assert.equal(acct.payload.data.chainPortfolio.a9Raw, '6500000000000');
    assert.equal(acct.payload.data.cards.length, 3);

    const state = await runtime.labState();
    assert.equal(state.payouts.length, 1);
    assert.equal(state.payouts[0].kind, 'A9');
    assert.equal(state.payouts[0].status, 'CONFIRMED');
    assert.equal(state.payouts[0].amount, '1500000000000');
    assert.equal(state.cardJobs[0].status, 'DONE');
    assert.equal(state.broadcasts.a9Broadcasts, 1);
    assert.equal(state.paymentIntents.length, 1);

    // Replaying the inbound tx through another tick and the receipt through the engine is idempotent.
    const tick2 = await runtime.tick();
    assert.equal(tick2.inbound[0].action, 'REPLAY');
    const replayConfirm = await runtime.chain.replayConfirm(runtime.engine, created.orderId, runtime.nowSec());
    assert.equal(replayConfirm.ok, true);
    const state2 = await runtime.labState();
    assert.equal(state2.payouts.length, 1);
    assert.equal(state2.cards.length, 3);
    assert.equal(state2.broadcasts.a9Broadcasts, 1);
  } finally {
    await runtime.close();
  }
});

test('capability closed: snapshot gates off, create/prepare 503, no order or intent', async () => {
  const runtime = await newRuntime();
  try {
    const jar = new Map();
    await login(runtime, jar);
    runtime.applyScenario({ capability: false });

    const snap = await call(runtime, 'GET', '/api/snapshot');
    assert.equal(snap.payload.data.health.runnerReady, false);
    assert.equal(snap.payload.data.effectiveGates.paymentReady, false);
    assert.equal(snap.payload.data.effectiveGates.presaleReady, false);
    assert.deepEqual(snap.payload.data.effectiveGates.eligibleSkus, []);

    const create = await call(runtime, 'POST', '/api/orders/create', {
      jar,
      headers: { 'x-idempotency-key': 'capability-closed-0001' },
      body: { skuId: 'chest_bronze' },
    });
    assert.equal(create.status, 503);
    assert.equal(create.payload.code, 'CHECKOUT_UNAVAILABLE');

    const prepare = await call(runtime, 'POST', `/api/orders/${'a'.repeat(32)}/prepare`, { jar, body: {} });
    assert.equal(prepare.status, 503);
    assert.equal(prepare.payload.code, 'PAYMENT_UNAVAILABLE');

    const state = await runtime.labState();
    assert.equal(state.orders.length, 0);
    assert.equal(state.paymentIntents.length, 0);
  } finally {
    await runtime.close();
  }
});

test('refund scene routes through the single-case executor and never pays A9 or mints cards', async () => {
  const runtime = await newRuntime();
  try {
    const jar = new Map();
    await login(runtime, jar);
    runtime.applyScenario({ mode: 'refund' });

    const create = await call(runtime, 'POST', '/api/orders/create', {
      jar,
      headers: { 'x-idempotency-key': 'refund-gateway-order-0001' },
      body: { skuId: 'chest_bronze' },
    });
    assert.equal(create.status, 200);
    const orderId = create.payload.data.orderId;
    const prep = await call(runtime, 'POST', `/api/orders/${orderId}/prepare`, { jar, body: {} });
    assert.equal(prep.status, 200);
    const sent = await runtime.chain.walletSend(prep.payload.data.transaction, runtime.nowSec());
    assert.equal(sent.ok, true);

    const summary = await runtime.tick();
    assert.equal(summary.inbound[0].action, 'CONFIRM');
    assert.equal(summary.queued, 0);
    assert.equal(summary.payouts, null);
    assert.equal(summary.refund.prepared[0].ok, true);
    assert.equal(summary.refund.actions[0].reconcile.state, 'REFUNDED');

    const orderRes = await call(runtime, 'GET', `/api/orders/${orderId}`, { jar });
    const order = orderRes.payload.data.order;
    assert.equal(order.status, 'REFUNDED');
    assert.equal(order.refundStatus, 'REFUNDED');
    assert.equal(order.refundNano, '1050000000');
    assert.equal(order.refundReason, '系统原因');
    assert.deepEqual(order.issuedCardIds, []);
    assert.deepEqual(orderRes.payload.data.cards, []);

    const state = await runtime.labState();
    assert.equal(state.payouts.length, 1);
    assert.equal(state.payouts[0].kind, 'REFUND');
    assert.equal(state.payouts[0].status, 'CONFIRMED');
    assert.equal(state.payouts[0].amount, '1050000000');
    assert.equal(state.cardJobs.length, 0);
    assert.equal(state.cards.length, 0);
    assert.equal(state.balances.buyerGramNano, '5000000000');
    assert.equal(state.balances.buyerA9Raw, '5000000000000');
    assert.equal(state.broadcasts.a9Broadcasts, 0);
    assert.equal(state.broadcasts.refundBroadcasts, 1);
  } finally {
    await runtime.close();
  }
});
