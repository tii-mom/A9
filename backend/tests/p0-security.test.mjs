#!/usr/bin/env node
// Phase 1 / P0 security & money-safety tests (task book §10.2: identity + A9 fixed exchange).
// Run: node worker/tests/p0-security.test.mjs   (Node >= 22.5 for node:sqlite)
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createApiRouter } from '../src/api.mjs';
import { MemoryIdentityStore, D1IdentityStore, signTelegramInitData, verifyTelegramInitData } from '../src/auth.mjs';
import { PresaleHotWalletEngine, PRESALE_STATUS, STALE_BROADCAST_SEC, MAX_UNPAID_ORDERS_PER_WALLET } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore, D1SocialStore, D1PredictionEngine, D1ProgressionEngine } from '../src/d1-growth-store.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { PromoHotWalletEngine } from '../src/promo-hotwallet.mjs';
import { D1PromoStore } from '../src/d1-promo-store.mjs';
import { SocialStore, parseStartAppParam, createTelegramBotGroupVerifier } from '../src/social-store.mjs';
import { PredictionEngine, ProgressionEngine, VOUCHER_TTL_MS } from '../src/growth-engine.mjs';
import { TelegramBroadcaster, MemoryBroadcastLog, D1BroadcastLog, buildTeamDeepLink } from '../src/tg-broadcaster.mjs';
import { parseDecimalUnits, formatUnits } from '../src/money.mjs';
import { normalizeTonAddress, formatTonAddress, parseTonAddress } from '../src/ton-address.mjs';
import { TEST_BOT_TOKEN, tgHeaders, createSqliteD1, FRESH_SCHEMA, MIGRATIONS, completePurchase, dumpDb, createMiniflareD1, makeV4R2Wallet, makeV5R1Wallet, signTonProof, PROOF_FIXTURES, TEST_APP_ORIGIN, proveWalletSession } from './helpers/test-env.mjs';
import { verifyTonProof, REBIND_DELAY_SEC, TON_PROOF_MAX_SKEW_SEC } from '../src/auth.mjs';
import { inspectWalletStateInit, cellFromBits, serializeBoc, WALLET_TG_TRAMPOLINE_HASH } from '../src/ton-cell.mjs';
import { TonCenterClient, encodeAddressSliceBoc, decodeAddressFromCellBoc } from '../src/toncenter.mjs';
import cfWorker from '../src/cf-worker.mjs';

let passed = 0;
// The runner measures timeout from the persisted failure, which can be later
// than the tick start when real workerd/D1 is busy.
async function ambiguousDeadline(engine, payoutId) {
  const row = await engine.repo.getPayout(payoutId);
  assert.equal(row.status, 'RETRY');
  assert.ok(row.ambiguous);
  assert.ok(Number.isSafeInteger(row.updatedAt));
  return row.updatedAt + STALE_BROADCAST_SEC;
}

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

// Offline recipient-side receipts, independent of the broadcaster's send hash.
// Only the explicitly listed refund IDs have a receipt in this fixture.
const recipientReceiptHash = id => createHash('sha256').update('p0:refund-recipient:' + id).digest('hex');
function mockRefundReceipts(...ids) {
  const receipts = new Map(ids.map(id => [id, recipientReceiptHash(id)]));
  return async (p, options) => {
    if (options?.preflight) return { state: 'NOT_FOUND' };
    if (p.kind !== 'REFUND' || !receipts.has(p.payoutId)) return { state: 'PENDING' };
    return { state: 'CONFIRMED', txHash: receipts.get(p.payoutId) };
  };
}

const HOT = '0:' + 'fa'.repeat(32);
const stateStore = {
  getTiming: () => ({ observationSeconds: 86400 }),
  getProtocolState: () => ({ currentRoundId: 1, successCount: 0 }),
  listRounds: () => [],
  getRound: () => null,
};
const ENV = { A9_PILOT_MODE: 'public', A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet', A9_ADMIN_TOKEN: 'adm-p0' };

function buildRouter(extra = {}) {
  const identityStore = extra.identityStore || new MemoryIdentityStore();
  const promoEngine = extra.promoEngine || new PromoHotWalletEngine({ hotWalletAddress: HOT });
  const progressionEngine = extra.progressionEngine || new ProgressionEngine();
  const presaleEngine = extra.presaleEngine || new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true });
  const socialStore = extra.socialStore || new SocialStore();
  const predictionEngine = extra.predictionEngine || new PredictionEngine();
  const route = createApiRouter({ env: ENV, stateStore, identityStore, promoEngine, presaleEngine, socialStore, predictionEngine, progressionEngine, ...extra });
  return { route, identityStore, promoEngine, presaleEngine, socialStore, predictionEngine, progressionEngine };
}

/** Both storage backends must behave identically (explicit open:true for order-flow suites; default closed tested separately). */
const BACKENDS = [
  ['memory', async (opts = {}) => new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true, ...opts })],
  ['d1-sqlite', async (opts = {}) => {
    const db = opts.db || createSqliteD1(FRESH_SCHEMA);
    const e = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true, ...opts });
    e._db = db;
    return e;
  }],
];
const MF_DISPOSE = [];
if (await createMiniflareD1().then((mf) => { if (mf) MF_DISPOSE.push(mf.dispose); return Boolean(mf); })) {
  BACKENDS.push(['d1-miniflare', async (opts = {}) => {
    const mf = await createMiniflareD1();
    MF_DISPOSE.push(mf.dispose);
    const e = new D1PresaleStore({ db: mf.db, hotWalletAddress: HOT, open: true, ...opts });
    e._db = mf.db;
    return e;
  }]);
} else {
  console.log('  SKIP  [d1-miniflare] backend: `miniflare` not installed (npm i -D miniflare to run against real D1/workerd)');
}
const dumpOf = async (e) => (e._db ? dumpDb(e._db) : e.repo.snapshot());
const inbound = (order, extra = {}) => ({ txHash: `in-${order.orderId}`, finality: 'finalized', to: HOT, from: order.walletAddress, valueNano: order.payTonNano, memo: order.memo, ...extra });

console.log('Running phase-1 P0 security tests...');

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------
await test('valid, invalid and expired Telegram credentials cannot establish an API session', async () => {
  const { route } = buildRouter();
  const valid = await tgHeaders(1, { nowSec: 1000 });
  const forged = await tgHeaders(1, { botToken: '999:WRONG', nowSec: 1000 });
  const expired = await tgHeaders(1, { authDate: 1000 - 86401, nowSec: 1000 });
  for (const headers of [valid, forged, expired]) {
    const me = await route({ method: 'GET', pathname: '/api/me', headers, nowSec: 1000 });
    assert.equal(me.status, 401);
    assert.equal(me.body.error.code, 'AUTH_REQUIRED');
  }
  const init = await signTelegramInitData({ auth_date: '1000', start_param: 'round_1', user: { id: 9 } }, TEST_BOT_TOKEN);
  const decoded = await verifyTelegramInitData(init, TEST_BOT_TOKEN, { nowSec: 1000 });
  assert.equal(decoded.startParam, 'round_1');
  await assert.rejects(
    verifyTelegramInitData(init.replace('round_1', 'round_2'), TEST_BOT_TOKEN, { nowSec: 1000 }),
    { code: 'AUTH_INVALID' },
  );
});

await test('client-supplied userId never selects the account (prediction bet / record / activation)', async () => {
  const { route, predictionEngine } = buildRouter();
  const wallet = await makeV4R2Wallet();
  const h = await proveWalletSession(route, wallet);
  const spoof = await route({ method: 'POST', pathname: '/api/prediction/bet', body: { roundId: 1, userId: '4002', side: 'PASS' }, headers: h, nowSec: 1000 });
  assert.equal(spoof.status, 403);
  const real = await route({ method: 'POST', pathname: '/api/prediction/bet', body: { roundId: 1, side: 'PASS' }, headers: h, nowSec: 1000 });
  assert.equal(real.status, 200);
  assert.equal(real.body.data.userId, wallet.address);
  assert.equal(predictionEngine.getUserSummary('4002', 1).currentBet, null);
  const peek = await route({ method: 'GET', pathname: '/api/prediction/user/4002', headers: h, nowSec: 1000 });
  assert.equal(peek.status, 403);
  const anonBet = await route({ method: 'POST', pathname: '/api/prediction/bet', body: { roundId: 1, userId: '4003', side: 'PASS' }, headers: { origin: TEST_APP_ORIGIN }, nowSec: 1000 });
  assert.equal(anonBet.status, 401);
});

await test('unverified wallet cannot read or act on private assets; public on-chain view hides private parts', async () => {
  const { route, promoEngine } = buildRouter();
  promoEngine.creditReward('EQ_VICTIM', 5_000_000_000_000n);
  const h = { ...await tgHeaders(5001, { nowSec: 1000 }), origin: TEST_APP_ORIGIN };
  for (const path of ['/api/presale/orders/EQ_VICTIM', '/api/presale/quota/EQ_VICTIM', '/api/promo/balance/EQ_VICTIM']) {
    const r = await route({ method: 'GET', pathname: path, headers: h, nowSec: 1000 });
    assert.equal(r.status, 401, path);
    assert.equal(r.body.error.code, 'AUTH_REQUIRED');
  }
  const anon = await route({ method: 'GET', pathname: '/api/promo/balance/EQ_VICTIM', nowSec: 1000 });
  assert.equal(anon.status, 401);
  const pub = await route({ method: 'GET', pathname: '/api/user/EQ_VICTIM', headers: h, nowSec: 1000 });
  assert.equal(pub.status, 200);
  assert.equal(pub.body.data.privateDataVisible, false);
  assert.equal(pub.body.data.promo, null);
  const intent = await route({ method: 'POST', pathname: '/api/promo/intent', body: { walletAddress: 'EQ_VICTIM' }, headers: h, nowSec: 1000 });
  assert.equal(intent.status, 401);
});

await test('user A cannot read, claim or order with user B\'s wallet (body / path wallet ignored)', async () => {
  const { route, promoEngine, presaleEngine } = buildRouter();
  const a = await makeV4R2Wallet();
  const b = await makeV4R2Wallet();
  promoEngine.creditReward(b.address, 7_000_000_000_000n);
  const hA = await proveWalletSession(route, a);
  assert.equal((await route({ method: 'GET', pathname: `/api/promo/balance/${encodeURIComponent(b.address)}`, headers: hA, nowSec: 1000 })).status, 403);
  assert.equal((await route({ method: 'GET', pathname: `/api/presale/orders/${encodeURIComponent(b.address)}`, headers: hA, nowSec: 1000 })).status, 403);
  assert.equal((await route({ method: 'POST', pathname: '/api/presale/intent', body: { walletAddress: b.address, skuId: 'chest_silver' }, headers: hA, nowSec: 1000 })).status, 403);
  assert.equal((await route({ method: 'POST', pathname: '/api/promo/intent', body: { walletAddress: b.address }, headers: hA, nowSec: 1000 })).status, 403);
  // B's historical claim id is not visible to A, and POST /api/promo/intent is retired (410 PROMO_A9_RETIRED)
  const hB = await proveWalletSession(route, b);
  const retiredB = await route({ method: 'POST', pathname: '/api/promo/intent', body: {}, headers: hB, nowSec: 1000 });
  assert.equal(retiredB.status, 410);
  assert.equal(retiredB.body.error.code, 'PROMO_A9_RETIRED');
  const legacyClaimB = promoEngine.createClaimIntent(b.address, 950);
  const peek = await route({ method: 'GET', pathname: `/api/promo/claim/${legacyClaimB.claimId}`, headers: hA, nowSec: 1000 });
  assert.equal(peek.status, 404);
  // A's own order goes to A's bound wallet even with no wallet in the body
  const own = await route({ method: 'POST', pathname: '/api/presale/intent', body: { skuId: 'chest_silver' }, headers: hA, nowSec: 1000 });
  assert.equal(own.status, 200);
  assert.equal(own.body.data.walletAddress, a.address);
  assert.equal((await presaleEngine.listOrders(b.address)).length, 0);
});

await test('pilot gates new intents by signed identity while existing orders settle and refund', async () => {
  const account = await makeV4R2Wallet();
  const wallet = account.address;
  const env = { ...ENV, A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: wallet };
  const { route, presaleEngine, promoEngine } = buildRouter({ env });

  promoEngine.creditReward(wallet, 7000000000000n);
  const headers = await proveWalletSession(route, account);
  const call = (pathname, body = {}) => route({ method: 'POST', pathname, headers, body, nowSec: 1000 });
  const buy = () => call('/api/presale/intent', { skuId: 'chest_silver', telegramUserId: '6002' });
  const paid = await buy();
  const late = await buy();
  assert.equal(paid.status, 200);
  assert.equal(late.status, 200);
  assert.equal((await call('/api/promo/intent')).status, 410);
  for (const [mode, ids] of [[undefined, '6001'], ['invalid', '6001'], ['allowlist', ''],
    ['allowlist', `${wallet},broken`], ['allowlist', '60010,6002']]) {
    env.A9_PILOT_MODE = mode;
    env.A9_PILOT_ALLOWLIST_WALLETS = ids;
    assert.equal((await buy()).body.error.code, 'PILOT_ACCESS_DENIED');
    assert.equal((await call('/api/promo/intent', { telegramUserId: '6002' })).body.error.code, 'PROMO_A9_RETIRED');
  }
  const orders = await route({ method: 'GET', pathname: '/api/presale/orders/' + wallet, headers, nowSec: 1000 });
  assert.equal(orders.body.data.length, 2);
  await presaleEngine.ingestInbound(inbound(paid.body.data), 1001);
  await presaleEngine.queueConfirmedPayouts(1002);
  await presaleEngine.processPayouts(1003, { a9Broadcaster: async () => ({ txHash: 'pilot-pay' }),
    verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
  assert.equal((await presaleEngine.getOrder(paid.body.data.orderId)).status, PRESALE_STATUS.COMPLETED);
  const refund = await presaleEngine.ingestInbound(inbound(late.body.data), 3000);
  assert.equal(refund.action, 'REFUND');
  await presaleEngine.processPayouts(3001, { refundBroadcaster: async () => ({ txHash: 'pilot-refund' }),
    verifier: mockRefundReceipts(`refund:in-${late.body.data.orderId}`) });
  assert.equal((await presaleEngine.getOrder(late.body.data.orderId)).status, PRESALE_STATUS.REFUNDED);
  assert.equal((await presaleEngine.getOrder(late.body.data.orderId)).payoutTxHash, recipientReceiptHash(`refund:in-${late.body.data.orderId}`));
  env.A9_PILOT_MODE = 'public';
  env.A9_PILOT_ALLOWLIST_WALLETS = '';
  assert.equal((await buy()).status, 200);
});

await test('an idempotent order retry survives a later runner outage while new intents stay blocked', async () => {
  const env = { ...ENV };
  const { route } = buildRouter({ env });
  const account = await makeV4R2Wallet();
  const session = await proveWalletSession(route, account);
  const headers = { ...session, 'x-idempotency-key': 'retry-order-key-123' };
  const request = (body, h = headers) => route({ method: 'POST', pathname: '/api/presale/intent', headers: h, body, nowSec: 1000 });
  const original = await request({ skuId: 'chest_bronze' });
  assert.equal(original.status, 200);
  env.A9_REQUIRE_RUNNER_HEARTBEAT = '1';
  const retry = await request({ skuId: 'chest_bronze' });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.orderId, original.body.data.orderId);
  const conflict = await request({ skuId: 'chest_silver' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  const fresh = await request({ skuId: 'chest_bronze' }, { ...session, 'x-idempotency-key': 'new-order-key-456' });
  assert.equal(fresh.status, 503);
  assert.equal(fresh.body.error.code, 'PAYOUT_RUNNER_OFFLINE');
});

await test('repeated referral submissions keep the first-touch referrer; self-referral ignored', async () => {
  const { route, socialStore } = buildRouter();
  const wallets = await Promise.all([makeV4R2Wallet(), makeV4R2Wallet(), makeV4R2Wallet()]);
  const [guest, first, second] = await Promise.all(wallets.map((wallet) => proveWalletSession(route, wallet)));
  const me = async (headers) => (await route({ method: 'GET', pathname: '/api/me', headers, nowSec: 1000 })).body.data;
  const attribute = (headers, ref) => route({ method: 'POST', pathname: '/api/referral/attribution', headers, body: { ref }, nowSec: 1000 });
  assert.equal((await attribute(second, (await me(second)).referralCode)).body.data.referrerId, null);
  await attribute(guest, (await me(first)).referralCode);
  await attribute(guest, (await me(second)).referralCode);
  assert.equal(socialStore.getReferrer(wallets[0].address), wallets[1].address);
});

await test('non-captain cannot bind a team group; a typed @handle is reported as verifying, never bound', async () => {
  const { route } = buildRouter();
  const captain = await makeV4R2Wallet();
  const intruder = await makeV4R2Wallet();
  const captainHeaders = await proveWalletSession(route, captain);
  const intruderHeaders = await proveWalletSession(route, intruder);
  const cap = await route({ method: 'POST', pathname: '/api/team/bind-tg', body: { teamId: 'T1', name: 'Alpha', tgGroupHandle: '@alpha' }, headers: captainHeaders, nowSec: 1000 });
  assert.equal(cap.status, 200);
  assert.equal(cap.body.data.bindStatus, 'verifying');
  assert.equal(cap.body.data.captainWallet, captain.address);
  const intr = await route({ method: 'POST', pathname: '/api/team/bind-tg', body: { teamId: 'T1', captainWallet: captain.address, tgGroupHandle: '@evil' }, headers: intruderHeaders, nowSec: 1000 });
  assert.notEqual(intr.status, 200);
  const intr2 = await route({ method: 'POST', pathname: '/api/team/bind-tg', body: { teamId: 'T1', tgGroupHandle: '@evil' }, headers: intruderHeaders, nowSec: 1000 });
  assert.notEqual(intr2.status, 200);
});

// ---------------------------------------------------------------------------
// ton_proof (acceptance item 1): StateInit, address, public key source, network, format
// ---------------------------------------------------------------------------
await test('ton_proof: 4 REAL wallet replies (v3r1/v4r2 mainnet, v4r2/v5beta testnet) verify: StateInit hash == address, key from StateInit == reported key', async () => {
  for (const v of PROOF_FIXTURES.vectors) {
    const info = await inspectWalletStateInit(v.proof.state_init);
    assert.equal(info.addressHashHex, v.address.split(':')[1], v.name);
    assert.equal(info.publicKeyHex, v.publicKey, v.name);
    const r = await verifyTonProof({
      address: v.address, network: v.network, publicKey: v.publicKey, proof: v.proof,
      expectedNetwork: v.network, allowedDomains: [v.proof.domain.value], nowSec: v.proof.timestamp,
    });
    assert.equal(r.keySource, 'state_init', v.name);
    assert.ok(['v3r1', 'v4r2', 'v5beta'].includes(r.walletVersion), v.name);
  }
  // Official @ton/ton wallet code BoCs hash to the published code hashes used for detection.
  const { parseBoc } = await import('../src/ton-cell.mjs');
  for (const k of ['v3r2', 'v4r2', 'v5r1']) {
    const [c] = parseBoc(PROOF_FIXTURES.walletCodes[k]);
    assert.equal(await c.hashHex(), PROOF_FIXTURES.expectedCodeHashes[k], k);
  }
});

await test('ton_proof negatives on real vectors: wrong network, tampered signature/payload/timestamp, swapped StateInit, wrong reported key, chain key mismatch, foreign domain', async () => {
  const [v, v2] = PROOF_FIXTURES.vectors;
  const base = { address: v.address, network: v.network, publicKey: v.publicKey, proof: v.proof, expectedNetwork: v.network, allowedDomains: [v.proof.domain.value], nowSec: v.proof.timestamp };
  const code = async (over) => { try { await verifyTonProof({ ...base, ...over }); return 'OK'; } catch (e) { return e.code; } };
  assert.equal(await code({}), 'OK');
  assert.equal(await code({ expectedNetwork: '-3' }), 'PROOF_WRONG_NETWORK');
  assert.equal(await code({ network: undefined }), 'PROOF_WRONG_NETWORK');
  assert.equal(await code({ expectedNetwork: undefined }), 'AUTH_UNCONFIGURED');
  const sig = Buffer.from(v.proof.signature, 'base64'); sig[5] ^= 1;
  assert.equal(await code({ proof: { ...v.proof, signature: sig.toString('base64') } }), 'PROOF_INVALID');
  assert.equal(await code({ proof: { ...v.proof, payload: v.proof.payload + 'x' } }), 'PROOF_INVALID');
  assert.equal(await code({ proof: { ...v.proof, timestamp: v.proof.timestamp + 1 } }), 'PROOF_INVALID');
  assert.equal(await code({ proof: { ...v.proof, state_init: v2.proof.state_init } }), 'PROOF_INVALID');
  assert.equal(await code({ proof: { ...v.proof, state_init: undefined } }), 'PROOF_INVALID');
  assert.equal(await code({ publicKey: v2.publicKey.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) }), 'PROOF_INVALID');
  assert.equal(await code({ chainPublicKeyResolver: async () => 'ab'.repeat(32) }), 'PROOF_INVALID');
  assert.equal(await code({ chainPublicKeyResolver: async () => v.publicKey }), 'OK');
  assert.equal(await code({ allowedDomains: ['a9.example'] }), 'PROOF_INVALID');
  assert.equal(await code({ nowSec: v.proof.timestamp + TON_PROOF_MAX_SKEW_SEC + 1 }), 'PROOF_EXPIRED');
  assert.equal(await code({ nowSec: v.proof.timestamp - TON_PROOF_MAX_SKEW_SEC - 1 }), 'PROOF_EXPIRED');
  assert.equal(await code({ nowSec: v.proof.timestamp + TON_PROOF_MAX_SKEW_SEC - 1 }), 'OK');
  assert.equal(TON_PROOF_MAX_SKEW_SEC, 600);
});

await test('ton_proof W5 (v5r1): enforces wallet_id networkGlobalId (-239 vs -3) and is_signature_allowed == 1', async () => {
  const nowSec = 1_765_000_000;
  const wTest = await makeV5R1Wallet({ network: '-3', subwallet: 0, isSignatureAllowed: true });
  const wMainSub1 = await makeV5R1Wallet({ network: '-239', subwallet: 1, isSignatureAllowed: true });
  const wDisabled = await makeV5R1Wallet({ network: '-3', subwallet: 0, isSignatureAllowed: false });

  const infoTest = await inspectWalletStateInit(wTest.stateInit);
  assert.equal(infoTest.version, 'v5r1');
  assert.equal(infoTest.isSignatureAllowed, true);
  assert.equal(infoTest.chainId, '-3');
  assert.equal(infoTest.subwalletNumber, 0);

  const infoMain = await inspectWalletStateInit(wMainSub1.stateInit);
  assert.equal(infoMain.chainId, '-239');
  assert.equal(infoMain.subwalletNumber, 1);

  const okTestProof = await signTonProof(wTest, { payload: 'w5-challenge-1', timestamp: nowSec });
  const rTest = await verifyTonProof({
    address: wTest.address, network: '-3', publicKey: wTest.pubHex, proof: okTestProof,
    expectedNetwork: '-3', allowedDomains: ['a9.example'], nowSec,
  });
  assert.equal(rTest.walletVersion, 'v5r1');
  assert.equal(rTest.keySource, 'state_init');

  const okMainProof = await signTonProof(wMainSub1, { payload: 'w5-challenge-2', timestamp: nowSec });
  const rMain = await verifyTonProof({
    address: wMainSub1.address, network: '-239', publicKey: wMainSub1.pubHex, proof: okMainProof,
    expectedNetwork: '-239', allowedDomains: ['a9.example'], nowSec,
  });
  assert.equal(rMain.walletVersion, 'v5r1');

  // Testnet W5 StateInit disguised with raw/UQ address claiming network: '-239' on mainnet -> PROOF_WRONG_NETWORK
  await assert.rejects(
    verifyTonProof({
      address: wTest.address, network: '-239', publicKey: wTest.pubHex, proof: okTestProof,
      expectedNetwork: '-239', allowedDomains: ['a9.example'], nowSec,
    }),
    { code: 'PROOF_WRONG_NETWORK' },
  );

  // Signature-disabled W5 StateInit -> PROOF_SIGNATURE_DISABLED
  const disabledProof = await signTonProof(wDisabled, { payload: 'w5-challenge-3', timestamp: nowSec });
  await assert.rejects(
    verifyTonProof({
      address: wDisabled.address, network: '-3', publicKey: wDisabled.pubHex, proof: disabledProof,
      expectedNetwork: '-3', allowedDomains: ['a9.example'], nowSec,
    }),
    { code: 'PROOF_SIGNATURE_DISABLED' },
  );
});

await test('wallet proof is tied to the browser attempt and a new login revokes only that browser session', async () => {
  for (const backend of ['memory', 'd1-sqlite']) {
    const identityStore = backend === 'memory' ? new MemoryIdentityStore() : new D1IdentityStore({ db: createSqliteD1(FRESH_SCHEMA) });
    const { route } = buildRouter({ identityStore });
    const first = await makeV4R2Wallet();
    const second = await makeV4R2Wallet();
    const nowSec = 10_000;
    const origin = TEST_APP_ORIGIN;
    const issue = (headers = { origin }) => route({ method: 'POST', pathname: '/api/auth/ton-proof/payload', headers, nowSec });
    const verify = (headers, body) => route({ method: 'POST', pathname: '/api/auth/ton-proof/verify', headers, body, nowSec });
    const a = await issue();
    const b = await issue();
    const attempt = (response) => response.cookies[0].split(';')[0];
    const hA = { origin, cookie: attempt(a) };
    const hB = { origin, cookie: attempt(b) };
    const payload = a.body.data.payload;
    const proof = await signTonProof(first, { payload, domain: 'app.a9.lat', timestamp: nowSec });
    const input = { address: first.address, network: '-3', proof, publicKey: first.pubHex };
    assert.equal((await verify(hB, input)).body.error.code, 'PROOF_INVALID');
    const wrongKey = await signTonProof(first, { payload, domain: 'app.a9.lat', timestamp: nowSec, key: second.kp.privateKey });
    assert.equal((await verify(hA, { ...input, proof: wrongKey })).body.error.code, 'PROOF_INVALID');
    assert.equal((await verify(hA, { ...input, network: '-239' })).body.error.code, 'PROOF_WRONG_NETWORK');
    const login = await verify(hA, input);
    assert.equal(login.status, 200);
    assert.equal((await verify(hA, input)).body.error.code, 'PROOF_INVALID');

    const sessionA = { origin, cookie: attempt(login) };
    const sessionB = await proveWalletSession(route, first, { nowSec });
    const rotate = await issue(sessionA);
    const rotatedProof = await signTonProof(second, { payload: rotate.body.data.payload, domain: 'app.a9.lat', timestamp: nowSec });
    const rotated = await verify({ origin, cookie: `${sessionA.cookie}; ${attempt(rotate)}` }, {
      address: second.address, network: '-3', proof: rotatedProof,
    });
    assert.equal(rotated.status, 200);
    const me = (headers) => route({ method: 'GET', pathname: '/api/me', headers, nowSec });
    assert.equal((await me(sessionA)).status, 401);
    assert.equal((await me(sessionB)).body.data.walletAddress, first.address);
    assert.equal((await me({ origin, cookie: attempt(rotated) })).body.data.walletAddress, second.address);
    assert.equal((await route({ method: 'POST', pathname: '/api/auth/wallet/unbind', headers: sessionB, nowSec })).status, 404);
  }
});

// ---------------------------------------------------------------------------
// A9 fixed exchange (presale) — both storage backends
// ---------------------------------------------------------------------------
await test('exact decimal money: 1.99 / 5.99 / 13.99 GRAM x 2,002 = 3,983.98 / 11,991.98 / 28,007.98 A9', async () => {
  const e = new PresaleHotWalletEngine({ hotWalletAddress: HOT });
  const cases = [['1.99', '3983.98'], ['5.99', '11991.98'], ['13.99', '28007.98'], [5.99, '11991.98'], ['200', '400400']];
  for (const [gram, a9] of cases) assert.equal(formatUnits(e.quoteA9Raw(parseDecimalUnits(gram)), 9), a9, String(gram));
  assert.equal(parseDecimalUnits('5.990000000'), 5_990_000_000n);
  for (const bad of ['5.9900000001', '-5', '1e3', 'abc', '', NaN, Infinity]) {
    assert.throws(() => parseDecimalUnits(bad), undefined, String(bad));
  }
});

for (const [name, make] of BACKENDS) {
  await test(`[${name}] unpaid order limit and concurrent idempotent order creation`, async () => {
    const e = await make({});
    const wallet = 'EQ_ORDER_DEDUP';
    const options = { skuId: 'chest_bronze', idempotencyKey: 'same-order-key-123' };
    const same = await Promise.all(Array.from({ length: 8 }, () => e.createOrderIntent(wallet, null, 1000, options)));
    assert.equal(new Set(same.map((order) => order.orderId)).size, 1);
    assert.equal((await e.listOrders(wallet)).length, 1);
    await assert.rejects(e.createOrderIntent(wallet, null, 1000, { ...options, skuId: 'chest_silver' }), { code: 'IDEMPOTENCY_CONFLICT' });
    const others = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => e.createOrderIntent(wallet, null, 1000, {
      skuId: 'chest_bronze', idempotencyKey: `different-order-${i}`,
    })));
    // 每个钱包最多 MAX_UNPAID_ORDERS_PER_WALLET 张有效未支付订单；同键重放不占额度。
    assert.equal(others.filter((item) => item.status === 'fulfilled').length, MAX_UNPAID_ORDERS_PER_WALLET - 1);
    assert.ok(others.filter((item) => item.status === 'rejected').every((item) => item.reason.code === 'PENDING_ORDER_LIMIT'));
    assert.equal((await e.listOrders(wallet)).length, MAX_UNPAID_ORDERS_PER_WALLET);
    const replay = await e.createOrderIntent(wallet, null, 1001, options);
    assert.equal(replay.orderId, same[0].orderId);
    await e.createOrderIntent(wallet, null, 2801, { skuId: 'chest_bronze' });
    assert.equal((await e.listOrders(wallet)).length, MAX_UNPAID_ORDERS_PER_WALLET + 1);
  });

  await test(`[${name}] strict 6-tier SKU boundaries: non-SKU amounts rejected with UNKNOWN_SKU; valid SKU amounts stored exactly`, async () => {
    const e = await make({});
    const W = 'EQ_BOUNDS';
    await assert.rejects(e.createOrderIntent(W, '1.99', 1000), { code: 'UNKNOWN_SKU' });
    await assert.rejects(e.createOrderIntent(W, '4.999999999', 1000), { code: 'UNKNOWN_SKU' });
    await assert.rejects(e.createOrderIntent(W, '5', 1000), { code: 'UNKNOWN_SKU' });
    await assert.rejects(e.createOrderIntent(W, '500.000000001', 1000), { code: 'UNKNOWN_SKU' });
    const o1 = await e.createOrderIntent(W, '4.99', 1000);
    assert.equal(o1.skuId, 'chest_silver');
    assert.equal(o1.tonNano, '4990000000');
    assert.equal(o1.a9AmountRaw, '8000000000000');
    const o2 = await e.createOrderIntent('EQ_BOUNDS_2', '19.99', 1000);
    assert.equal(o2.skuId, 'chest_platinum');
    assert.equal(o2.a9AmountRaw, '37000000000000');
    const o3 = await e.createOrderIntent('EQ_BOUNDS_3', '500', 1000);
    assert.equal(o3.skuId, 'chest_legendary');
    assert.equal(o3.tonNano, '500000000000');
    await assert.rejects(e.createOrderIntent('EQ_BOUNDS_4', '4.99', 1000, {}).then(() => { e.open = false; return e.createOrderIntent('EQ_BOUNDS_4', '4.99', 1000); }), { code: 'PRESALE_CLOSED' });
  });

  await test(`[${name}] duplicate inbound tx is a no-op; memo alone (wrong sender / wrong amount) never confirms`, async () => {
    const e = await make({});
    const o = await e.createOrderIntent('EQ_BUYER_1', '9.99', 1000);
    const first = await e.ingestInbound(inbound(o), 1001);
    assert.equal(first.action, 'CONFIRM');
    const again = await e.ingestInbound(inbound(o), 1002);
    assert.equal(again.action, 'REPLAY');
    assert.equal(await e.queueConfirmedPayouts(1003), 1);
    assert.equal(await e.queueConfirmedPayouts(1004), 0);
    assert.equal((await e.repo.listOpenPayouts()).length, 1);

    const o2 = await e.createOrderIntent('EQ_BUYER_2', '9.99', 1000);
    const thief = await e.ingestInbound(inbound(o2, { txHash: 'thief', from: 'EQ_SOMEONE_ELSE' }), 1005);
    assert.equal(thief.action, 'ANOMALY');
    assert.equal(thief.reason, 'sender_mismatch');
    assert.equal((await e.getOrder(o2.orderId)).status, PRESALE_STATUS.PENDING_PAYMENT);
    const under = await e.ingestInbound(inbound(o2, { txHash: 'under', valueNano: '9000000000' }), 1006);
    assert.equal(under.action, 'ANOMALY');
    assert.equal(under.reason, 'amount_mismatch');
    assert.equal((await e.getOrder(o2.orderId)).status, PRESALE_STATUS.PAYMENT_EXCEPTION);
    assert.equal((await e.repo.listOpenPayouts()).length, 1); // no automatic refund, no automatic fee
    const anomalies = await e.listAnomalies();
    assert.deepEqual(anomalies.map((a) => [a.txHash, a.reason, a.refundTo, a.valueNano]).sort(), [
      ['thief', 'sender_mismatch', 'EQ_SOMEONE_ELSE', '10050000000'],
      ['under', 'amount_mismatch', 'EQ_BUYER_2', '9000000000'],
    ]);
    const wrongDest = await e.planInbound(inbound(o, { txHash: 'x', to: 'EQ_OTHER_WALLET' }), 1007);
    assert.equal(wrongDest.action, 'REJECT');
    const unfinal = await e.planInbound(inbound(o, { txHash: 'y', finality: 'confirmed' }), 1007);
    assert.equal(unfinal.action, 'REJECT');
  });

  await test(`[${name}] without final proof a broadcast failure is held for review`, async () => {
    const e = await make({});
    const o = await e.createOrderIntent('0:' + '70'.repeat(32), '4.99', 1000);
    await e.ingestInbound(inbound(o), 1001);
    await e.queueConfirmedPayouts(1002);
    let calls = 0;
    const failing = async () => { calls += 1; throw Object.assign(new Error('liteserver unavailable'), { notSent: true }); };
    const s1 = await e.processPayouts(1003, { a9Broadcaster: failing });
    assert.equal(s1.retry, 1);
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.PAYOUT_RETRY);
    assert.equal((await e.repo.listOpenPayouts())[0].attempts, 1);
    const secondBroadcast = async () => { calls += 1; return { txHash: 'out-ok' }; };
    const callbacks = { a9Broadcaster: secondBroadcast, verifier: async () => ({ state: 'NOT_FOUND', scanComplete: true }) };
    await e.processPayouts(1004, callbacks);
    await e.processPayouts(1033, callbacks);
    assert.equal(calls, 1);
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.PAYOUT_RETRY);
    await e.processPayouts(4704, callbacks);
    assert.equal(calls, 1);
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.NEEDS_REVIEW);
  });

  await test(`[${name}] ambiguous broadcast failure is never blindly re-sent (verifier or manual review)`, async () => {
    const e = await make({});
    const o = await e.createOrderIntent('EQ_AMBIG', '4.99', 1000);
    await e.ingestInbound(inbound(o), 1001);
    await e.queueConfirmedPayouts(1002);
    let calls = 0;
    await e.processPayouts(1003, { a9Broadcaster: async () => { calls += 1; throw new Error('timeout after submit'); } });
    // No verifier configured -> after the stale window it goes to manual review, no second send.
    await e.processPayouts(await ambiguousDeadline(e, 'a9:' + o.orderId), { a9Broadcaster: async () => { calls += 1; return { txHash: 'dup' }; } });
    assert.equal(calls, 1);
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.NEEDS_REVIEW);

    const e2 = await make({});
    const o2 = await e2.createOrderIntent('0:' + '71'.repeat(32), '4.99', 1000);
    await e2.ingestInbound(inbound(o2), 1001);
    await e2.queueConfirmedPayouts(1002);
    await e2.processPayouts(1003, { a9Broadcaster: async () => { throw new Error('timeout after submit'); } });
    let sends = 0;
    await e2.processPayouts(await ambiguousDeadline(e2, 'a9:' + o2.orderId), {
      a9Broadcaster: async () => { sends += 1; return { txHash: 'dup' }; },
      verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT),
    });
    assert.equal(sends, 0);
    const d2 = await e2.getOrder(o2.orderId);
    assert.equal(d2.status, PRESALE_STATUS.COMPLETED);
    assert.equal(d2.payoutTxHash, confirmedA9Fixture(await e2.repo.getPayout('a9:' + o2.orderId), HOT).txHash);
  });

  await test(`[${name}] dry-run runner writes nothing and never calls a broadcaster`, async () => {
    const e = await make({});
    const o = await e.createOrderIntent('EQ_DRY', '4.99', 1000);
    const before = await dumpOf(e);
    let calls = 0;
    const runner = new PresalePayoutRunner({
      engine: e,
      tonCenter: { fetchInboundTransfers: async () => [inbound(o, { txHash: '1a'.repeat(32), utime: 1001 }), { ...inbound(o), txHash: '1b'.repeat(32), memo: 'buy:unknown', valueNano: '7000000000' }] },
      execute: false,
      a9Broadcaster: async () => { calls += 1; return { txHash: 'nope' }; },
      logger: { log: () => {} },
    });
    const s = await runner.tick(1001);
    assert.equal(s.dryRun, 2);
    assert.deepEqual(s.plans.map((p) => p.action), ['CONFIRM', 'ANOMALY']);
    assert.equal(calls, 0);
    assert.equal(await dumpOf(e), before);
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.PENDING_PAYMENT);
  });

  await test(`[${name}] concurrent orders cannot oversell wallet quota or pool cap`, async () => {
    // 配额 12 GRAM、单箱 4.99 GRAM -> 只能放行 2 单（未支付上限 3 不是此处的约束）
    const e = await make({ defaultQuotaTon: 12n });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => e.createOrderIntent('EQ_RUSH', '4.99', 1000)));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'OVER_QUOTA'));

    const pool = await make({ totalCapA9Raw: 3n * 17_500n * 1_000_000_000n });
    const res2 = await Promise.allSettled(['EQ_P1', 'EQ_P2', 'EQ_P3', 'EQ_P4', 'EQ_P5'].map((w) => pool.createOrderIntent(w, '9.99', 1000)));
    assert.equal(res2.filter((r) => r.status === 'fulfilled').length, 3);
    // Unpaid reservations expire and free capacity again.
    const later = 1000 + 31 * 60;
    await pool.createOrderIntent('EQ_P6', '9.99', later);
  });

  await test(`[${name}] expired order paid late -> passive refund minus 0.03 GRAM gas; refund broadcast failure retries then confirms`, async () => {
    const e = await make({});
    const o = await e.createOrderIntent('EQ_LATE', '4.99', 1000);
    const late = await e.ingestInbound(inbound(o), 1000 + 31 * 60);
    assert.equal(late.action, 'REFUND');
    assert.equal(late.reason, 'expired');
    assert.equal(late.refundNano, 5_020_000_000n);
    const t = 1000 + 32 * 60;
    let n = 0;
    const flaky = async (inst) => { n += 1; if (n === 1) throw Object.assign(new Error('rpc down'), { notSent: true }); assert.equal(inst.tonNano, '5020000000'); return { txHash: 'refund-tx' }; };
    await e.processPayouts(t, { refundBroadcaster: flaky });
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.REFUND_PENDING);
    await e.processPayouts(t + 1, { refundBroadcaster: flaky });
    assert.equal(n, 1);
    await e.processPayouts(t + 30, { refundBroadcaster: flaky });
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.REFUND_SENT);
    await e.processPayouts(t + 31, { refundBroadcaster: flaky, verifier: mockRefundReceipts(`refund:in-${o.orderId}`) });
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.REFUNDED);
    assert.equal(n, 2);
  });

  await test(`[${name}] anomaly resolution (P0-D): 0.03 GRAM base refund gas deducted for USER/SYSTEM/UNKNOWN; higher userFaultFeeNano applies only to USER; resolves once`, async () => {
    const e = await make({});
    const o = await e.createOrderIntent('EQ_ANOM', '9.99', 1000);
    await e.ingestInbound(inbound(o, { txHash: 'short', valueNano: '9000000000' }), 1001);
    await e.ingestInbound({ txHash: 'stray', finality: 'finalized', to: HOT, from: 'EQ_STRANGER', valueNano: '3000000000', memo: 'hello' }, 1002);
    await e.ingestInbound({ txHash: 'user-nofee', finality: 'finalized', to: HOT, from: 'EQ_USER_FAULT', valueNano: '4000000000', memo: '' }, 1002);
    await e.ingestInbound({ txHash: 'unk-nofee', finality: 'finalized', to: HOT, from: 'EQ_UNK_FAULT', valueNano: '2000000000', memo: '' }, 1002);
    // 缺少操作人仍拒绝
    await assert.rejects(e.resolveAnomaly('short', { decision: 'REFUND', faultParty: 'SYSTEM' }, 1003), { code: 'BAD_REQUEST' });
    // 未配置额外 userFaultFeeNano 时，USER / SYSTEM / UNKNOWN 三种责任方均扣除 0.03 GRAM 链上退回 Gas 成本
    const uRes = await e.resolveAnomaly('user-nofee', { decision: 'REFUND', faultParty: 'USER', operator: 'ops', note: 'base refund gas' }, 1003);
    assert.equal(uRes.feeNano, '30000000');
    assert.equal(uRes.refundNano, '3970000000');
    const unkRes = await e.resolveAnomaly('unk-nofee', { decision: 'REFUND', faultParty: 'UNKNOWN', operator: 'ops', note: 'unknown' }, 1003);
    assert.equal(unkRes.feeNano, '30000000');
    assert.equal(unkRes.refundNano, '1970000000');

    const both = await Promise.allSettled([
      e.resolveAnomaly('short', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops', note: 'system' }, 1004),
      e.resolveAnomaly('short', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops2', note: 'dup' }, 1004),
    ]);
    assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(both.find((r) => r.status === 'fulfilled').value.refundNano, '8970000000');
    assert.equal((await e.getOrder(o.orderId)).status, PRESALE_STATUS.REFUND_PENDING);
    const shortRefund = await e.repo.getPayout('refund:short');
    assert.equal(shortRefund.recipient, 'EQ_ANOM');
    assert.equal(shortRefund.amount, '8970000000');

    // 配置更高 userFaultFeeNano (0.05 GRAM) 后：仅 USER 扣 0.05 GRAM，SYSTEM 与 UNKNOWN 仅扣 0.03 GRAM 链上退回 Gas
    const published = await make({ userFaultFeeNano: '50000000' });
    await published.ingestInbound({ txHash: 'stray2', finality: 'finalized', to: HOT, from: 'EQ_STRANGER', valueNano: '3000000000', memo: '' }, 1002);
    await published.ingestInbound({ txHash: 'stray-sys', finality: 'finalized', to: HOT, from: 'EQ_SYS', valueNano: '3000000000', memo: '' }, 1002);
    await published.ingestInbound({ txHash: 'stray-unk', finality: 'finalized', to: HOT, from: 'EQ_UNK', valueNano: '3000000000', memo: '' }, 1002);
    const r = await published.resolveAnomaly('stray2', { decision: 'REFUND', faultParty: 'USER', operator: 'ops', note: 'no memo' }, 1005);
    assert.equal(r.feeNano, '50000000');
    assert.equal(r.refundNano, '2950000000');
    assert.equal(r.recipient, 'EQ_STRANGER');
    const rSys = await published.resolveAnomaly('stray-sys', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops' }, 1005);
    assert.equal(rSys.feeNano, '30000000');
    assert.equal(rSys.refundNano, '2970000000');
    const rUnk = await published.resolveAnomaly('stray-unk', { decision: 'REFUND', faultParty: 'UNKNOWN', operator: 'ops' }, 1005);
    assert.equal(rUnk.feeNano, '30000000');
    assert.equal(rUnk.refundNano, '2970000000');
    await assert.rejects(published.resolveAnomaly('stray2', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops' }, 1006), { code: 'ALREADY_RESOLVED' });
    await assert.rejects(e.resolveAnomaly('stray', { decision: 'CLOSE_NO_REFUND', faultParty: 'UNKNOWN', operator: 'ops' }, 1007), { code: 'BAD_REQUEST' });
    assert.equal((await e.resolveAnomaly('stray', { decision: 'CLOSE_NO_REFUND', faultParty: 'UNKNOWN', operator: 'ops', note: 'refunded off-band tx X' }, 1007)).status, 'CLOSED_NO_REFUND');
  });

  await test(`[${name}] referral cash reward retired: processReferralCredits never credits promo A9 balance`, async () => {
    const promo = new PromoHotWalletEngine({ hotWalletAddress: HOT });
    const e = await make({ promoEngine: promo });
    const o = await e.createOrderIntent('0:' + '72'.repeat(32), '9.99', 1000, { referrerId: 'EQ_INVITER' });
    await e.ingestInbound(inbound(o), 1001);
    await e.queueConfirmedPayouts(1002);
    await e.processPayouts(1003, { a9Broadcaster: async () => ({ txHash: 'p' }) });
    await e.processReferralCredits(1004);
    assert.equal(promo.getBalance('EQ_INVITER').claimableRaw, '0');
    await e.processPayouts(1005, { verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
    await e.processReferralCredits(1006);
    await e.processReferralCredits(1007);
    assert.equal(promo.getBalance('EQ_INVITER').claimableRaw, '0');
  });

  // -------------------------------------------------------------------------
  // P0-A (D3): PresalePayoutRunner.tick() 全入账分类与防重放（不静默丢弃、不误归推广交易、有效领取单不能掩盖错额/错人/异钱包/过期转账）
  // -------------------------------------------------------------------------
  await test(`[${name}] P0-A: PresalePayoutRunner.tick() classifies all inbound types and never lets a valid promo claim mask wrong-amount/wrong-sender/wrong-wallet/expired transfers`, async () => {
    const hashOf = label => Buffer.from(label).toString('hex').padStart(64, '0');
    const promo = new PromoHotWalletEngine({ hotWalletAddress: HOT });
    promo.creditReward('EQ_PROMO_USER', '5000000000000');
    const claim = promo.createClaimIntent('EQ_PROMO_USER', 1000);
    // 再构造一个已完成（已消费另一笔 txHash）和一个已过期的推广领取单，用于验证旧单号不能掩盖新入账
    promo.creditReward('EQ_PROMO_DONE', '5000000000000');
    const claimDone = promo.createClaimIntent('EQ_PROMO_DONE', 900);
    promo.verifyInboundFeeTx({ txHash: hashOf('promo-already-consumed'), finality: 'finalized', to: HOT, from: 'EQ_PROMO_DONE', valueNano: '60000000', memo: claimDone.memo }, 905);
    promo.creditReward('EQ_PROMO_EXP', '5000000000000');
    const claimExp = promo.createClaimIntent('EQ_PROMO_EXP', 10); // 10 + 900 = 910 < 1010 已过期

    const e = await make({ promoEngine: promo });
    const validOrder = await e.createOrderIntent('0:' + '36'.repeat(32), '9.99', 1000);
    const wrongAmtOrder = await e.createOrderIntent('EQ_BADAMT', '9.99', 1000);
    const wrongSenderOrder = await e.createOrderIntent('EQ_OWNER_A', '9.99', 1000);
    const doneOrder = await completePurchase(e, '0:' + '73'.repeat(32), '4.99', 900, { txHash: 'done-first' });

    const txs = [
      { txHash: 'tx-valid', finality: 'finalized', to: HOT, from: '0:' + '36'.repeat(32), valueNano: validOrder.payTonNano, memo: validOrder.memo, utime: 1009 },
      { txHash: 'tx-nomemo', finality: 'finalized', to: HOT, from: 'EQ_NO_MEMO', valueNano: '7000000000', memo: '' },
      { txHash: 'tx-badmemo', finality: 'finalized', to: HOT, from: 'EQ_BAD_MEMO', valueNano: '6000000000', memo: 'hello-world' },
      { txHash: 'tx-badorder', finality: 'finalized', to: HOT, from: 'EQ_BAD_ORD', valueNano: '5000000000', memo: 'buy:doesnotexist' },
      { txHash: 'tx-wrongsender', finality: 'finalized', to: HOT, from: 'EQ_THIEF_B', valueNano: wrongSenderOrder.tonNano, memo: wrongSenderOrder.memo },
      { txHash: 'tx-wrongamt', finality: 'finalized', to: HOT, from: 'EQ_BADAMT', valueNano: '8000000000', memo: wrongAmtOrder.memo },
      { txHash: 'tx-dup', finality: 'finalized', to: HOT, from: '0:' + '73'.repeat(32), valueNano: doneOrder.tonNano, memo: doneOrder.memo },
      // 合法推广费（同钱包、本人、精确 0.06 GRAM、未过期 PENDING_FEE）-> OTHER_FLOW
      { txHash: 'tx-promo-valid', finality: 'finalized', to: HOT, from: 'EQ_PROMO_USER', valueNano: '60000000', memo: claim.memo },
      // 同一笔 txHash 已被推广侧先消费 -> OTHER_FLOW（避免先后扫描误报）
      { txHash: 'promo-already-consumed', finality: 'finalized', to: HOT, from: 'EQ_PROMO_DONE', valueNano: '60000000', memo: claimDone.memo },
      // 反例 1：合法领取单号 + 8 GRAM 错误大额付款 -> 必须进 ANOMALY，绝不能归为 OTHER_FLOW
      { txHash: 'tx-valid-claim-8gram', finality: 'finalized', to: HOT, from: 'EQ_PROMO_USER', valueNano: '8000000000', memo: claim.memo },
      // 反例 2：合法领取单号 + 错付款人转 8 GRAM -> 必须进 ANOMALY
      { txHash: 'tx-valid-claim-wrong-sender', finality: 'finalized', to: HOT, from: 'EQ_STRANGER_Z', valueNano: '8000000000', memo: claim.memo },
      // 反例 3：已消费的旧领取单号 + 新交易 8 GRAM -> 必须进 ANOMALY
      { txHash: 'tx-done-claim-new-8gram', finality: 'finalized', to: HOT, from: 'EQ_PROMO_DONE', valueNano: '8000000000', memo: claimDone.memo },
      // 反例 4：已过期的领取单号 + 8 GRAM -> 必须进 ANOMALY
      { txHash: 'tx-expired-claim-8gram', finality: 'finalized', to: HOT, from: 'EQ_PROMO_EXP', valueNano: '8000000000', memo: claimExp.memo },
      // 反例 5：不存在的领取单号 + 8 GRAM -> 必须进 ANOMALY
      { txHash: 'tx-fake-claim-large', finality: 'finalized', to: HOT, from: 'EQ_MISTAKE', valueNano: '8000000000', memo: 'claim:nonexistent' },
      { txHash: 'tx-dust', finality: 'finalized', to: HOT, from: 'EQ_DUST', valueNano: '100000000', memo: '' },
    ].map(tx => ({ ...tx, txHash: hashOf(tx.txHash) }));
    let a9Sends = 0;
    const runner = new PresalePayoutRunner({
      engine: e,
      tonCenter: { fetchInboundTransfers: async () => txs },
      execute: true,
      a9Broadcaster: async () => { a9Sends += 1; return { txHash: `a9-out-${a9Sends}` }; },
      payoutVerifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT),
      logger: { log() {} },
    });

    const s1 = await runner.tick(1010);
    assert.equal(s1.confirmed, 1);
    assert.equal(s1.anomalies, 11);
    assert.equal(s1.otherFlow, 2);
    assert.equal(s1.dust, 1);
    assert.equal(s1.paid, 1);
    assert.equal(s1.completed, 1);
    assert.equal(a9Sends, 1);

    const promoRec = await e.repo.getInbound(hashOf('tx-promo-valid'));
    assert.equal(promoRec.decision, 'OTHER_FLOW');
    assert.equal(promoRec.reason, 'promo_claim');
    assert.equal(promoRec.anomalyStatus, null);
    assert.equal((await e.repo.getInbound(hashOf('promo-already-consumed'))).decision, 'OTHER_FLOW');
    const dustRec = await e.repo.getInbound(hashOf('tx-dust'));
    assert.equal(dustRec.decision, 'IGNORE_DUST');
    const anomalies = await e.listAnomalies('OPEN');
    assert.equal(anomalies.length, 11);
    for (const mustBeAnomaly of ['tx-valid-claim-8gram', 'tx-valid-claim-wrong-sender', 'tx-done-claim-new-8gram', 'tx-expired-claim-8gram', 'tx-fake-claim-large', 'tx-nomemo']) {
      assert.equal(anomalies.some((a) => a.txHash === hashOf(mustBeAnomaly)), true, `${mustBeAnomaly} must be in OPEN anomalies`);
    }
    assert.equal(anomalies.some((a) => a.txHash === hashOf('tx-promo-valid')), false);
    // 确认合法领取单号误转 8 GRAM 可以正常走人工退款（扣除 0.03 GRAM 链上退回 Gas）
    const res8g = await e.resolveAnomaly(hashOf('tx-valid-claim-8gram'), { decision: 'REFUND', faultParty: 'USER', operator: 'ops' }, 1015);
    assert.equal(res8g.status, 'REFUND_QUEUED');
    assert.equal(res8g.refundNano, '7970000000');

    // 反例 6：推广钱包与兑换钱包已分离，有效领取单打到兑换热钱包（8 GRAM 与 0.06 GRAM）均绝不能归类为 OTHER_FLOW
    const separatePromo = new PromoHotWalletEngine({ hotWalletAddress: 'EQ_SEPARATE_PROMO_WALLET' });
    separatePromo.creditReward('EQ_SEP_USER', '5000000000000');
    const sepClaim = separatePromo.createClaimIntent('EQ_SEP_USER', 1000);
    const eSep = await make({ promoEngine: separatePromo });
    const sepLarge = await eSep.ingestInbound({ txHash: 'tx-sep-8gram', finality: 'finalized', to: HOT, from: 'EQ_SEP_USER', valueNano: '8000000000', memo: sepClaim.memo }, 1010);
    assert.equal(sepLarge.action, 'ANOMALY');
    assert.equal((await eSep.listAnomalies('OPEN')).some((a) => a.txHash === 'tx-sep-8gram'), true);
    const sepSmall = await eSep.ingestInbound({ txHash: 'tx-sep-006gram', finality: 'finalized', to: HOT, from: 'EQ_SEP_USER', valueNano: '60000000', memo: sepClaim.memo }, 1011);
    assert.equal(sepSmall.action, 'IGNORE_DUST');

    // 重复扫描全部交易 -> 零重复记录、零重复发币
    const s2 = await runner.tick(1020);
    assert.equal(s2.confirmed, 0);
    assert.equal(s2.anomalies, 0);
    assert.equal(s2.paid, 0);
    assert.equal(s2.ignored, txs.length);
    assert.equal(a9Sends, 1);
    assert.equal((await e.listAnomalies('OPEN')).length, 10);
  });

  // -------------------------------------------------------------------------
  // P0-B (D1 + D2) & P0-C (D4): 异常退款所有权隔离、已完成订单不可变、多笔异常退款并发/独立处理
  // -------------------------------------------------------------------------
  await test(`[${name}] P0-B & P0-C: B/C wrong-payer refunds never touch A's order or quota; duplicate refund never alters COMPLETED order`, async () => {
    const e = await make({ defaultQuotaTon: 20n });
    const aOrder = await e.createOrderIntent('0:' + '35'.repeat(32), '9.99', 1000);
    assert.equal((await e.getQuota('0:' + '35'.repeat(32), 1000)).usedQuotaNano, '9990000000');

    // B 和 C 两人分别错用 A 的订单号付款
    const bIn = await e.ingestInbound({ txHash: 'b-wrong', finality: 'finalized', to: HOT, from: 'EQ_USER_B', valueNano: aOrder.payTonNano, memo: aOrder.memo }, 1001);
    const cIn = await e.ingestInbound({ txHash: 'c-wrong', finality: 'finalized', to: HOT, from: 'EQ_USER_C', valueNano: aOrder.payTonNano, memo: aOrder.memo }, 1002);
    assert.equal(bIn.action, 'ANOMALY');
    assert.equal(cIn.action, 'ANOMALY');

    // 两笔误付均独立审核退款成功（扣 0.03 GRAM 链上退回 Gas），且 A 的订单和额度丝毫不受影响
    const rB = await e.resolveAnomaly('b-wrong', { decision: 'REFUND', faultParty: 'UNKNOWN', operator: 'ops' }, 1003);
    const rC = await e.resolveAnomaly('c-wrong', { decision: 'REFUND', faultParty: 'USER', operator: 'ops' }, 1004);
    assert.equal(rB.status, 'REFUND_QUEUED');
    assert.equal(rC.status, 'REFUND_QUEUED');
    assert.equal(rB.refundNano, '10020000000');
    assert.equal(rC.refundNano, '10020000000');
    assert.equal((await e.repo.getPayout('refund:b-wrong')).orderId, null);
    assert.equal((await e.repo.getPayout('refund:c-wrong')).orderId, null);

    // 同一笔入账二次 resolve 必须被拒绝
    await assert.rejects(e.resolveAnomaly('b-wrong', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops' }, 1004), { code: 'ALREADY_RESOLVED' });

    // 执行 B 和 C 的退款广播与链上确认（含模拟 B 首次广播失败进入重试）
    let refundAttempt = 0;
    await e.processPayouts(1005, {
      refundBroadcaster: async (inst) => {
        refundAttempt += 1;
        if (inst.payoutId === 'refund:b-wrong' && refundAttempt === 1) throw Object.assign(new Error('rpc hiccup'), { notSent: true });
        return { txHash: `rf-${inst.payoutId}` };
      },
      verifier: mockRefundReceipts('refund:b-wrong', 'refund:c-wrong'),
    });
    await e.processPayouts(1035, {
      refundBroadcaster: async (inst) => ({ txHash: `rf-${inst.payoutId}` }),
      verifier: mockRefundReceipts('refund:b-wrong', 'refund:c-wrong'),
    });
    assert.equal((await e.repo.getPayout('refund:b-wrong')).status, 'CONFIRMED');
    assert.equal((await e.repo.getPayout('refund:c-wrong')).status, 'CONFIRMED');

    // 验证 A 的订单仍为 PENDING_PAYMENT，额度仍精确占用 10 GRAM，随后 A 仍能正常付款成交
    assert.equal((await e.getOrder(aOrder.orderId)).status, PRESALE_STATUS.PENDING_PAYMENT);
    assert.equal((await e.getQuota('0:' + '35'.repeat(32), 1007)).usedQuotaNano, '9990000000');
    const aPay = await e.ingestInbound({ txHash: 'a-real-pay', finality: 'finalized', to: HOT, from: '0:' + '35'.repeat(32), valueNano: aOrder.payTonNano, memo: aOrder.memo }, 1008);
    assert.equal(aPay.action, 'CONFIRM');
    await e.queueConfirmedPayouts(1009);
    await e.processPayouts(1010, { a9Broadcaster: async () => ({ txHash: 'a9-for-a' }), verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
    assert.equal((await e.getOrder(aOrder.orderId)).status, PRESALE_STATUS.COMPLETED);
    assert.equal(await e.hasCompletedPurchase('0:' + '35'.repeat(32)), true);

    // D2: A 的订单已经 COMPLETED，再次收到两笔重复付款（来自 A 和 B），退款或 NEEDS_REVIEW 均不改动 A 订单
    await e.ingestInbound({ txHash: 'dup-by-a', finality: 'finalized', to: HOT, from: '0:' + '35'.repeat(32), valueNano: aOrder.payTonNano, memo: aOrder.memo }, 1020);
    await e.ingestInbound({ txHash: 'dup-by-b', finality: 'finalized', to: HOT, from: 'EQ_USER_B', valueNano: aOrder.payTonNano, memo: aOrder.memo }, 1021);
    await e.resolveAnomaly('dup-by-a', { decision: 'REFUND', faultParty: 'UNKNOWN', operator: 'ops' }, 1022);
    await e.resolveAnomaly('dup-by-b', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops' }, 1023);
    await e.processPayouts(1024, {
      refundBroadcaster: async (inst) => {
        if (inst.payoutId === 'refund:dup-by-b') throw new Error('ambiguous timeout');
        return { txHash: 'rf-dup-a' };
      },
      verifier: mockRefundReceipts('refund:dup-by-a'),
    });
    await e.processPayouts(await ambiguousDeadline(e, 'refund:dup-by-b'), { verifier: null });
    assert.equal((await e.repo.getPayout('refund:dup-by-a')).status, 'CONFIRMED');
    assert.equal((await e.repo.getPayout('refund:dup-by-b')).status, 'NEEDS_REVIEW');
    assert.equal((await e.getOrder(aOrder.orderId)).status, PRESALE_STATUS.COMPLETED);
    assert.equal(await e.hasCompletedPurchase('0:' + '35'.repeat(32)), true);
    assert.equal((await e.getQuota('0:' + '35'.repeat(32), 1200)).usedQuotaNano, '9990000000');

    // 错额订单叠加第二笔误付：退第二笔不改订单，退错额本人这笔才将 PAYMENT_EXCEPTION -> REFUNDED
    const oExc = await e.createOrderIntent('EQ_EXC', '9.99', 1300);
    await e.ingestInbound({ txHash: 'exc-short', finality: 'finalized', to: HOT, from: 'EQ_EXC', valueNano: '9000000000', memo: oExc.memo }, 1301);
    assert.equal((await e.getOrder(oExc.orderId)).status, PRESALE_STATUS.PAYMENT_EXCEPTION);
    assert.equal((await e.getQuota('EQ_EXC', 1302)).usedQuotaNano, '0');
    await e.ingestInbound({ txHash: 'exc-stray', finality: 'finalized', to: HOT, from: 'EQ_OTHER', valueNano: '10000000000', memo: oExc.memo }, 1303);
    await e.resolveAnomaly('exc-stray', { decision: 'REFUND', faultParty: 'UNKNOWN', operator: 'ops' }, 1304);
    await e.processPayouts(1305, { refundBroadcaster: async () => ({ txHash: 'rf-exc-stray' }), verifier: mockRefundReceipts('refund:exc-stray') });
    assert.equal((await e.getOrder(oExc.orderId)).status, PRESALE_STATUS.PAYMENT_EXCEPTION);
    await e.resolveAnomaly('exc-short', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops' }, 1306);
    assert.equal((await e.getOrder(oExc.orderId)).status, PRESALE_STATUS.REFUND_PENDING);
    await e.processPayouts(1307, { refundBroadcaster: async () => ({ txHash: 'rf-exc-short' }), verifier: mockRefundReceipts('refund:exc-short') });
    assert.equal((await e.getOrder(oExc.orderId)).status, PRESALE_STATUS.REFUNDED);
  });

  // -------------------------------------------------------------------------
  // P0-I: 过期与到账时间竞争守卫 + NEEDS_REVIEW 不可被自动恢复误处理 + 账本守恒不变量
  // -------------------------------------------------------------------------
  await test(`[${name}] P0-I: expiry-vs-arrival race cannot oversell pool; NEEDS_REVIEW is never auto-retried; ledger balances exactly`, async () => {
    const pool = await make({ totalCapA9Raw: 17_500n * 1_000_000_000n });
    const oA = await pool.createOrderIntent('EQ_RACE_A', '9.99', 1000);
    const oB = await pool.createOrderIntent('EQ_RACE_B', '9.99', 2801);
    assert.ok(oB.orderId);
    const raceRes = await pool.repo.commitInbound({
      inbound: { txHash: 'late-race-a', orderId: oA.orderId, sender: 'EQ_RACE_A', valueNano: oA.tonNano, memo: oA.memo, decision: 'CONFIRM', reason: 'valid', createdAt: 2801 },
      orderUpdate: { orderId: oA.orderId, from: [PRESALE_STATUS.PENDING_PAYMENT], notExpiredAt: 2801, patch: { status: PRESALE_STATUS.PAYMENT_CONFIRMED, inboundTxHash: 'late-race-a', updatedAt: 2801 } },
      payout: null,
    });
    assert.equal(raceRes, 'ORDER_RACE');
    assert.equal((await pool.getOrder(oA.orderId)).status, PRESALE_STATUS.PENDING_PAYMENT);
    const raceAnom = await pool.repo.getInbound('late-race-a');
    assert.equal(raceAnom.decision, 'ANOMALY');
    assert.equal(raceAnom.anomalyStatus, 'OPEN');

    const e2 = await make({});
    const oRev = await e2.createOrderIntent('EQ_REV', '4.99', 1000);
    await e2.ingestInbound(inbound(oRev), 1001);
    await e2.queueConfirmedPayouts(1002);
    let sends = 0;
    await e2.processPayouts(1003, { a9Broadcaster: async () => { sends += 1; throw new Error('ambiguous'); } });
    await e2.processPayouts(await ambiguousDeadline(e2, 'a9:' + oRev.orderId), { verifier: null });
    assert.equal((await e2.getOrder(oRev.orderId)).status, PRESALE_STATUS.NEEDS_REVIEW);
    assert.equal(sends, 1);
    const runner = new PresalePayoutRunner({
      engine: e2,
      tonCenter: { fetchInboundTransfers: async () => [] },
      execute: true,
      a9Broadcaster: async () => { sends += 1; return { txHash: 'should-not-send' }; },
      payoutVerifier: async (_p, options) => options?.preflight ? { state: 'NOT_FOUND' } : ({ state: 'CONFIRMED' }),
      logger: { log() {} },
    });
    await runner.tick(5000);
    await runner.tick(6000);
    assert.equal(sends, 1);
    assert.equal((await e2.getOrder(oRev.orderId)).status, PRESALE_STATUS.NEEDS_REVIEW);

    // 账本守恒不变量
    const e3 = await make({ userFaultFeeNano: '50000000' });
    const oOk = await completePurchase(e3, '0:' + '76'.repeat(32), '9.99', 1000, { txHash: 'c-ok' });
    await e3.ingestInbound({ txHash: 'c-dup', finality: 'finalized', to: HOT, from: 'EQ_CON_2', valueNano: '8000000000', memo: oOk.memo }, 1010);
    await e3.resolveAnomaly('c-dup', { decision: 'REFUND', faultParty: 'USER', operator: 'ops' }, 1011);
    await e3.processPayouts(1012, { refundBroadcaster: async () => ({ txHash: 'rf-c-dup' }), verifier: mockRefundReceipts('refund:c-dup') });
    await e3.ingestInbound({ txHash: 'c-offband', finality: 'finalized', to: HOT, from: 'EQ_CON_3', valueNano: '6000000000', memo: '' }, 1013);
    await e3.resolveAnomaly('c-offband', { decision: 'CLOSE_NO_REFUND', faultParty: 'UNKNOWN', operator: 'ops', note: 'off-band refunded' }, 1014);
    await e3.ingestInbound({ txHash: 'c-open', finality: 'finalized', to: HOT, from: 'EQ_CON_4', valueNano: '4000000000', memo: 'bad' }, 1015);
    await e3.ingestInbound({ txHash: 'c-dust', finality: 'finalized', to: HOT, from: 'EQ_CON_5', valueNano: '50000000', memo: '' }, 1016);

    const totalIn = 10_050_000_000n + 8_000_000_000n + 6_000_000_000n + 4_000_000_000n + 50_000_000n;
    const okOrd = await e3.getOrder(oOk.orderId);
    const completedGram = BigInt(okOrd.tonNano) + BigInt(okOrd.deliveryFeeNano);
    const refundedGram = BigInt((await e3.repo.getPayout('refund:c-dup')).amount);
    const feeGram = BigInt((await e3.repo.getInbound('c-dup')).feeNano);
    const closedNoRefundGram = BigInt((await e3.repo.getInbound('c-offband')).valueNano);
    const pendingAnomGram = BigInt((await e3.repo.getInbound('c-open')).valueNano);
    const dustGram = BigInt((await e3.repo.getInbound('c-dust')).valueNano);
    assert.equal(completedGram + refundedGram + feeGram + closedNoRefundGram + pendingAnomGram + dustGram, totalIn);
  });
}

await test('[d1-sqlite] restart after broadcast: new process resumes from DB, confirms without re-sending', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const e1 = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true });
  const o = await e1.createOrderIntent('0:' + '74'.repeat(32), '4.99', 1000);
  await e1.ingestInbound(inbound(o), 1001);
  await e1.queueConfirmedPayouts(1002);
  await e1.processPayouts(1003, { a9Broadcaster: async () => ({ txHash: 'sent-before-crash' }) });
  assert.equal((await e1.getOrder(o.orderId)).status, PRESALE_STATUS.PAYOUT_SENT);

  const e2 = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true });
  let resend = 0;
  await e2.processPayouts(1010, { a9Broadcaster: async () => { resend += 1; return { txHash: 'x' }; }, verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
  assert.equal(resend, 0);
  assert.equal((await e2.getOrder(o.orderId)).status, PRESALE_STATUS.COMPLETED);

  // Crash between "BROADCASTING" persisted and broadcast result recorded
  const o2 = await e2.createOrderIntent('0:' + '75'.repeat(32), '4.99', 2000);
  await e2.ingestInbound(inbound(o2), 2001);
  await e2.queueConfirmedPayouts(2002);
  const [p] = await e2.repo.listOpenPayouts();
  assert.ok(await e2.repo.claimPayout(p.payoutId, ['PENDING'], { status: 'BROADCASTING', attempts: 1, updatedAt: 2003 }));
  const e3 = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true });
  let sends = 0;
  const bc = async () => { sends += 1; return { txHash: 'resent' }; };
  await e3.processPayouts(2010, { a9Broadcaster: bc, verifier: async () => ({ state: 'NOT_FOUND' }) });
  assert.equal(sends, 0);
  await e3.processPayouts(2003 + STALE_BROADCAST_SEC, { a9Broadcaster: bc, verifier: async (q) => (q.txHash ? { state: 'CONFIRMED' } : { state: 'NOT_FOUND' }) });
  assert.equal(sends, 0, 'index absence cannot authorize resending an uncertain transfer');
  assert.equal((await e3.repo.getPayout(p.payoutId)).status, 'BROADCASTING');
  // A bare index error still cannot authorize resending. Reconcile only with final receipt.
  await e3.processPayouts(2004 + STALE_BROADCAST_SEC, { a9Broadcaster: bc, verifier: async () => ({ state: 'FAILED' }) });
  assert.equal(sends, 0);
  await e3.processPayouts(2005 + STALE_BROADCAST_SEC, { a9Broadcaster: bc, verifier: async (p) => confirmedA9Fixture(p, HOT) });
  assert.equal(sends, 0);
  assert.equal((await e3.getOrder(o2.orderId)).status, PRESALE_STATUS.COMPLETED);
});

// ---------------------------------------------------------------------------
// P0-E: 退款确认原子性与各关键写入点崩溃恢复测试
// ---------------------------------------------------------------------------
await test('[d1-sqlite] P0-E: refund confirmation is atomic; crash at every write point recovers without double-send or orphaned state', async () => {
  const rawDb = createSqliteD1(FRESH_SCHEMA);
  let failRefundOrderCommitOnce = false;
  const flakyDb = {
    prepare: (sql) => rawDb.prepare(sql),
    exec: (sql) => rawDb.exec(sql),
    async batch(stmts) {
      if (failRefundOrderCommitOnce && stmts.some((s) => /UPDATE presale_orders SET status = 'REFUNDED'/.test(s._sql))) {
        failRefundOrderCommitOnce = false;
        const sabotaged = [stmts[0], rawDb.prepare('UPDATE __nonexistent_crash_table SET x = 1')];
        return rawDb.batch(sabotaged);
      }
      return rawDb.batch(stmts);
    },
  };

  const e1 = new D1PresaleStore({ db: flakyDb, hotWalletAddress: HOT, open: true });
  const untouched = await e1.createOrderIntent('EQ_INNOCENT', '9.99', 1000);

  const oLate = await e1.createOrderIntent('EQ_CRASH_REFUND', '4.99', 1000);
  await e1.ingestInbound(inbound(oLate), 1000 + 31 * 60);
  assert.equal((await e1.getOrder(oLate.orderId)).status, PRESALE_STATUS.REFUND_PENDING);

  // 崩溃点 1：BROADCASTING 落库后、广播前崩溃（钱尚未发出）
  const pId = `refund:in-${oLate.orderId}`;
  assert.ok(await e1.repo.claimPayout(pId, ['PENDING'], { status: 'BROADCASTING', attempts: 1, updatedAt: 3000 }));
  const eAfterCrash1 = new D1PresaleStore({ db: flakyDb, hotWalletAddress: HOT, open: true });
  let refundSends = 0;
  await eAfterCrash1.processPayouts(3010, { refundBroadcaster: async () => { refundSends += 1; return { txHash: 'x' }; }, verifier: async () => ({ state: 'NOT_FOUND' }) });
  assert.equal(refundSends, 0);
  assert.equal((await eAfterCrash1.getOrder(oLate.orderId)).status, PRESALE_STATUS.REFUND_PENDING);

  // 超时后 NOT_FOUND 仍不自动重发，避免索引延迟造成重复退款。
  await eAfterCrash1.processPayouts(3000 + STALE_BROADCAST_SEC, {
    refundBroadcaster: async () => { refundSends += 1; return { txHash: 'rf-tx-1' }; },
    verifier: async (p) => (p.txHash ? { state: 'PENDING' } : { state: 'NOT_FOUND' }),
  });
  assert.equal(refundSends, 0);
  assert.equal((await eAfterCrash1.repo.getPayout(pId)).status, 'BROADCASTING');
  // 只有明确的链上失败证据才恢复自动重试。
  await eAfterCrash1.processPayouts(3001 + STALE_BROADCAST_SEC, {
    refundBroadcaster: async () => { refundSends += 1; return { txHash: 'rf-tx-1' }; },
    verifier: async (p) => (p.txHash ? { state: 'PENDING' } : { state: 'FAILED' }),
  });
  assert.equal(refundSends, 1);
  assert.equal((await eAfterCrash1.getOrder(oLate.orderId)).status, PRESALE_STATUS.REFUND_SENT);

  // 崩溃点 4：在确认退款提交 completeRefund 时第二条语句崩溃 -> 整批回滚，绝不产生孤儿态
  failRefundOrderCommitOnce = true;
  const sCrash = await eAfterCrash1.processPayouts(3500, {
    refundBroadcaster: async () => { refundSends += 1; return { txHash: 'dup' }; },
    verifier: mockRefundReceipts(pId),
  });
  assert.equal(sCrash.errors.length, 1);
  assert.equal((await eAfterCrash1.repo.getPayout(pId)).status, 'SENT');
  assert.equal((await eAfterCrash1.getOrder(oLate.orderId)).status, PRESALE_STATUS.REFUND_SENT);
  assert.equal(refundSends, 1);

  // 重启恢复后再次核验 -> 原子提交 CONFIRMED + REFUNDED，不重发
  const eRecovered = new D1PresaleStore({ db: flakyDb, hotWalletAddress: HOT, open: true });
  await eRecovered.processPayouts(3510, {
    refundBroadcaster: async () => { refundSends += 1; return { txHash: 'dup2' }; },
    verifier: mockRefundReceipts(pId),
  });
  assert.equal(refundSends, 1);
  assert.equal((await eRecovered.repo.getPayout(pId)).status, 'CONFIRMED');
  assert.equal((await eRecovered.getOrder(oLate.orderId)).status, PRESALE_STATUS.REFUNDED);

  // 崩溃点 2：已广播退款但回写 SENT 前崩溃 -> 重启超时查链返回 CONFIRMED -> 原子完成，不重发
  const oLate2 = await eRecovered.createOrderIntent('EQ_CRASH_REFUND_2', '4.99', 4000);
  await eRecovered.ingestInbound(inbound(oLate2), 4000 + 31 * 60);
  const pId2 = `refund:in-${oLate2.orderId}`;
  assert.ok(await eRecovered.repo.claimPayout(pId2, ['PENDING'], { status: 'BROADCASTING', attempts: 1, updatedAt: 6000 }));
  let sends2 = 0;
  const eRec2 = new D1PresaleStore({ db: flakyDb, hotWalletAddress: HOT, open: true });
  await eRec2.processPayouts(6000 + STALE_BROADCAST_SEC, {
    refundBroadcaster: async () => { sends2 += 1; return { txHash: 'dup3' }; },
    verifier: mockRefundReceipts(pId2),
  });
  assert.equal(sends2, 0);
  assert.equal((await eRec2.repo.getPayout(pId2)).status, 'CONFIRMED');
  assert.equal((await eRec2.getOrder(oLate2.orderId)).status, PRESALE_STATUS.REFUNDED);
  assert.equal((await eRec2.getOrder(untouched.orderId)).status, PRESALE_STATUS.PENDING_PAYMENT);
});

// ---------------------------------------------------------------------------
// D5 + P0-C 增量迁移验证：真实合法友好地址旧数据兼容 + 0004 保留历史 payout 行
// ---------------------------------------------------------------------------
await test('[d1-sqlite] migration 0001->0004 (D5 & P0-C): real friendly-address legacy orders stay visible, count quota (OVER_QUOTA), and preserve payout rows', async () => {
  const { readFileSync } = await import('node:fs');
  const rawAddr = `0:${'ab'.repeat(32)}`;
  const parsed = parseTonAddress(rawAddr);
  const eqFriendly = formatTonAddress(parsed.workchain, parsed.hash, { bounceable: true, testOnly: false });
  const uqFriendly = formatTonAddress(parsed.workchain, parsed.hash, { bounceable: false, testOnly: false });

  const db = createSqliteD1([MIGRATIONS[0]]);
  await db.prepare(`INSERT INTO presale_orders (order_id, wallet_address, referrer_id, ton_nano, a9_amount_raw, memo, status, inbound_tx_hash, payout_tx_hash, refund_ton_nano, created_at, updated_at)
    VALUES ('legacy-paid', ?, NULL, '195000000000', '390390000000000', 'buy:legacy-paid', 'PAID_A9', 'in-leg-1', 'out-leg-1', '0', 100, 100)`).bind(eqFriendly).run();
  await db.prepare(`INSERT INTO presale_orders (order_id, wallet_address, referrer_id, ton_nano, a9_amount_raw, memo, status, inbound_tx_hash, payout_tx_hash, refund_ton_nano, created_at, updated_at)
    VALUES ('legacy-nohash', 'EQ_LEGACY', NULL, '5000000000', '10010000000000', 'buy:legacy-nohash', 'PAID_A9', 'in-leg-2', NULL, '0', 101, 101)`).run();

  for (const m of MIGRATIONS.slice(1, 3)) db.exec(readFileSync(new URL(m, new URL('./helpers/test-env.mjs', import.meta.url)), 'utf8'));
  await db.prepare(`INSERT INTO presale_payouts (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, last_error, created_at, updated_at)
    VALUES ('a9:legacy-paid', 'legacy-paid', 'in-leg-1', 'A9', ?, '390390000000000', '1', 'SENT', 1, 0, 'out-leg-1', NULL, 100, 100)`).bind(eqFriendly).run();
  db.exec(readFileSync(new URL(MIGRATIONS[3], new URL('./helpers/test-env.mjs', import.meta.url)), 'utf8'));

  const e = new D1PresaleStore({ db, hotWalletAddress: HOT, defaultQuotaTon: 200n, open: true });
  assert.equal((await e.repo.getPayout('a9:legacy-paid')).txHash, 'out-leg-1');
  // 缺 0017 迁移时拒绝新建可付款订单（fail-closed），同时保留历史读路径
  assert.equal((await e.getQuota(uqFriendly, 200)).usedQuotaTon, 195);
  await assert.rejects(e.createOrderIntent(uqFriendly, '9.99', 200), { code: 'MIGRATION_0017_REQUIRED' });

  // 装齐 0005..0017 迁移后，历史额度与退款路径完全正常
  for (const m of MIGRATIONS.slice(4)) db.exec(readFileSync(new URL(m, new URL('./helpers/test-env.mjs', import.meta.url)), 'utf8'));

  for (const form of [eqFriendly, uqFriendly, rawAddr]) {
    const orders = await e.listOrders(form);
    assert.equal(orders.length, 1, form);
    assert.equal(orders[0].legacyStatus, 'PAID_A9');
    assert.equal(orders[0].status, PRESALE_STATUS.PAYOUT_SENT);
    assert.equal(await e.hasCompletedPurchase(form), false);
    assert.equal((await e.getQuota(form, 200)).usedQuotaTon, 195);
    await assert.rejects(e.createOrderIntent(form, '9.99', 200), { code: 'OVER_QUOTA' });
  }
  const [noHash] = await e.listOrders('EQ_LEGACY');
  assert.equal(noHash.status, PRESALE_STATUS.NEEDS_REVIEW);

  assert.equal(await e.backfillLegacyWalletKeys(), 2);
  assert.equal(await e.backfillLegacyWalletKeys(), 0);
  assert.equal((await e.listOrders(uqFriendly)).length, 1);

  const oNew = await e.createOrderIntent('EQ_MIG_A', '9.99', 300);
  await e.ingestInbound({ txHash: 'm-s1', finality: 'finalized', to: HOT, from: 'EQ_MIG_B', valueNano: oNew.tonNano, memo: oNew.memo }, 301);
  await e.ingestInbound({ txHash: 'm-s2', finality: 'finalized', to: HOT, from: 'EQ_MIG_C', valueNano: oNew.tonNano, memo: oNew.memo }, 302);
  assert.equal((await e.resolveAnomaly('m-s1', { decision: 'REFUND', faultParty: 'UNKNOWN', operator: 'ops' }, 303)).status, 'REFUND_QUEUED');
  assert.equal((await e.resolveAnomaly('m-s2', { decision: 'REFUND', faultParty: 'UNKNOWN', operator: 'ops' }, 304)).status, 'REFUND_QUEUED');
});

// ---------------------------------------------------------------------------
// P0-I: D1 commitInbound 订单竞争必须在单次 db.batch() 事务内原子落库，零崩溃恢复窗口
// ---------------------------------------------------------------------------
await test('[d1-sqlite] P0-I: commitInbound order-race commits ANOMALY in ONE db.batch() with zero post-batch write window and crash recovery', async () => {
  const rawDb = createSqliteD1(FRESH_SCHEMA);
  let batchCalls = 0;
  let postBatchWrites = 0;
  let crashAfterCommit = false;
  let inCommit = false;
  const wrapStmt = (rawStmt, sql) => ({
    _sql: sql,
    _raw: rawStmt,
    bind(...a) { return wrapStmt(rawStmt.bind(...a), sql); },
    first(...a) { return rawStmt.first(...a); },
    all(...a) { return rawStmt.all(...a); },
    run(...a) {
      if (inCommit && /UPDATE|INSERT|DELETE/i.test(sql)) postBatchWrites += 1;
      return rawStmt.run(...a);
    },
  });
  const monitoredDb = {
    prepare(sql) { return wrapStmt(rawDb.prepare(sql), sql); },
    async batch(stmts) {
      if (inCommit) batchCalls += 1;
      const out = await rawDb.batch(stmts.map((s) => s?._raw || s));
      if (crashAfterCommit) {
        crashAfterCommit = false;
        throw new Error('SIMULATED_CRASH_IMMEDIATELY_AFTER_BATCH_COMMIT');
      }
      return out;
    },
  };

  const e = new D1PresaleStore({ db: monitoredDb, hotWalletAddress: HOT, open: true });
  const o = await e.createOrderIntent('EQ_RACE_A', '9.99', 1000);
  // 模拟 planInbound 时订单有效，随后在 commitInbound 前订单刚过期释放
  const plan = await e.planInbound({ txHash: 'tx-race-atomic', finality: 'finalized', to: HOT, from: 'EQ_RACE_A', valueNano: o.payTonNano, memo: o.memo }, 1005);
  assert.equal(plan.action, 'CONFIRM');
  await rawDb.prepare('UPDATE presale_orders SET expires_at = 1001 WHERE order_id = ?').bind(o.orderId).run();

  // 场景 1：db.batch() 刚提交进程即崩溃退出 -> 数据库必须已直接是最终 ANOMALY/OPEN 状态，且没有任何 batch 后的二次写库
  inCommit = true;
  crashAfterCommit = true;
  await assert.rejects(
    e.repo.commitInbound({
      inbound: { txHash: 'tx-race-atomic', orderId: o.orderId, sender: 'EQ_RACE_A', valueNano: o.payTonNano, memo: o.memo, decision: plan.action, reason: plan.reason, createdAt: 1005 },
      orderUpdate: { orderId: o.orderId, from: [PRESALE_STATUS.PENDING_PAYMENT, PRESALE_STATUS.PENDING_TON], notExpiredAt: 1005, patch: { status: PRESALE_STATUS.PAYMENT_CONFIRMED, inboundTxHash: 'tx-race-atomic', updatedAt: 1005 } },
      payout: null,
    }),
    /SIMULATED_CRASH_IMMEDIATELY_AFTER_BATCH_COMMIT/,
  );
  inCommit = false;
  assert.equal(batchCalls, 1);
  assert.equal(postBatchWrites, 0);

  // 重启新建引擎实例：无需二次修补，异常队列已可靠记录该笔入账；重扫同一 txHash 返回 REPLAY；人工可退款（扣除 0.03 GRAM 链上退回 Gas）
  const restarted = new D1PresaleStore({ db: rawDb, hotWalletAddress: HOT, open: true });
  const row = await restarted.repo.getInbound('tx-race-atomic');
  assert.equal(row.decision, 'ANOMALY');
  assert.equal(row.reason, 'order_state_race');
  assert.equal(row.anomalyStatus, 'OPEN');
  assert.equal(row.refundTo, 'EQ_RACE_A');
  assert.equal((await restarted.getOrder(o.orderId)).status, PRESALE_STATUS.PENDING_PAYMENT);
  assert.equal((await restarted.listAnomalies('OPEN')).length, 1);
  const rescan = await restarted.ingestInbound({ txHash: 'tx-race-atomic', finality: 'finalized', to: HOT, from: 'EQ_RACE_A', valueNano: o.payTonNano, memo: o.memo }, 1010);
  assert.equal(rescan.action, 'REPLAY');
  const resolved = await restarted.resolveAnomaly('tx-race-atomic', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops' }, 1015);
  assert.equal(resolved.status, 'REFUND_QUEUED');
  assert.equal(resolved.refundNano, (BigInt(o.payTonNano) - 30_000_000n).toString());
  await restarted.processPayouts(1020, { refundBroadcaster: async () => ({ txHash: 'rf-race-1' }), verifier: mockRefundReceipts('refund:tx-race-atomic') });
  assert.equal((await restarted.repo.getPayout('refund:tx-race-atomic')).status, 'CONFIRMED');

  // 场景 2：batch 提交前中途失败整批回滚 -> 零残留记录 -> 重启重扫正常处理
  const o2 = await restarted.createOrderIntent('EQ_RACE_B', '4.99', 2000);
  let failBatchOnce = true;
  const rollbackDb = {
    prepare(sql) { return wrapStmt(rawDb.prepare(sql), sql); },
    async batch(stmts) {
      if (failBatchOnce) {
        failBatchOnce = false;
        return rawDb.batch([...stmts.map((s) => s?._raw || s), rawDb.prepare('UPDATE __nonexistent_inbound_crash SET x = 1')]);
      }
      return rawDb.batch(stmts.map((s) => s?._raw || s));
    },
  };
  const eFail = new D1PresaleStore({ db: rollbackDb, hotWalletAddress: HOT, open: true });
  await assert.rejects(
    eFail.ingestInbound({ txHash: 'tx-rollback-then-recover', finality: 'finalized', to: HOT, from: 'EQ_RACE_B', valueNano: o2.payTonNano, memo: o2.memo }, 2005),
  );
  assert.equal(await restarted.repo.getInbound('tx-rollback-then-recover'), null);
  assert.equal((await restarted.getOrder(o2.orderId)).status, PRESALE_STATUS.PENDING_PAYMENT);
  const recovered = await restarted.ingestInbound({ txHash: 'tx-rollback-then-recover', finality: 'finalized', to: HOT, from: 'EQ_RACE_B', valueNano: o2.payTonNano, memo: o2.memo }, 2006);
  assert.equal(recovered.action, 'CONFIRM');
  assert.equal((await restarted.getOrder(o2.orderId)).status, PRESALE_STATUS.PAYMENT_CONFIRMED);
});

// 若环境安装了 miniflare，则在真实 Cloudflare D1 (workerd) 上实测 0001->0004 增量迁移、D5 历史友好地址、P0-C 与 P0-E 事务回滚！
if (BACKENDS.some(([n]) => n === 'd1-miniflare')) {
  await test('[d1-miniflare] real Cloudflare D1: migration 0001->0004 (D5 & P0-C) + atomic completeRefund rollback (P0-E)', async () => {
    const { readFileSync } = await import('node:fs');
    const rawAddr = `0:${'cd'.repeat(32)}`;
    const parsed = parseTonAddress(rawAddr);
    const eqFriendly = formatTonAddress(parsed.workchain, parsed.hash, { bounceable: true, testOnly: false });
    const uqFriendly = formatTonAddress(parsed.workchain, parsed.hash, { bounceable: false, testOnly: false });

    const mf = await createMiniflareD1([MIGRATIONS[0]]);
    MF_DISPOSE.push(mf.dispose);
    const db = mf.db;
    const applyMigration = async (rel) => {
      const sql = readFileSync(new URL(rel, new URL('./helpers/test-env.mjs', import.meta.url)), 'utf8').replace(/--[^\n]*/g, '');
      const stmts = sql.split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean);
      await db.batch(stmts.map((x) => db.prepare(x)));
    };

    await db.prepare(`INSERT INTO presale_orders (order_id, wallet_address, referrer_id, ton_nano, a9_amount_raw, memo, status, inbound_tx_hash, payout_tx_hash, refund_ton_nano, created_at, updated_at)
      VALUES ('mf-leg-1', ?, NULL, '195000000000', '390390000000000', 'buy:mf-leg-1', 'PAID_A9', 'in-mf-1', 'out-mf-1', '0', 100, 100)`).bind(eqFriendly).run();
    await applyMigration(MIGRATIONS[1]);
    await applyMigration(MIGRATIONS[2]);
    await db.prepare(`INSERT INTO presale_payouts (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, last_error, created_at, updated_at)
      VALUES ('a9:mf-leg-1', 'mf-leg-1', 'in-mf-1', 'A9', ?, '390390000000000', '1', 'SENT', 1, 0, 'out-mf-1', NULL, 100, 100)`).bind(eqFriendly).run();
    await applyMigration(MIGRATIONS[3]);

    const e = new D1PresaleStore({ db, hotWalletAddress: HOT, defaultQuotaTon: 200n, open: true });
    assert.equal((await e.repo.getPayout('a9:mf-leg-1')).txHash, 'out-mf-1');
    assert.equal((await e.listOrders(uqFriendly)).length, 1);
    assert.equal((await e.getQuota(uqFriendly, 200)).usedQuotaTon, 195);
    // 缺 0017 迁移时拒绝新建可付款订单（fail-closed）
    await assert.rejects(e.createOrderIntent(uqFriendly, '9.99', 200), { code: 'MIGRATION_0017_REQUIRED' });

    // 装齐 0005..0017 迁移后，历史额度与退款路径完全正常
    for (const m of MIGRATIONS.slice(4)) await applyMigration(m);
    await assert.rejects(e.createOrderIntent(uqFriendly, '9.99', 200), { code: 'OVER_QUOTA' });
    assert.equal(await e.backfillLegacyWalletKeys(), 1);
    // Complete the legacy ledger row before the unrelated atomic refund crash drill.
    await db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,order_id,sender,value_nano,memo,decision,reason,created_at)
      VALUES ('in-mf-1','mf-leg-1',?,'195000000000','buy:mf-leg-1','CONFIRM','valid',100)`).bind(eqFriendly).run();

    // 真实 D1 上验证多笔错付同一订单均可独立退款
    const oA = await e.createOrderIntent('EQ_MF_A', '9.99', 300);
    await e.ingestInbound({ txHash: 'mf-b', finality: 'finalized', to: HOT, from: 'EQ_MF_B', valueNano: oA.payTonNano, memo: oA.memo }, 301);
    await e.ingestInbound({ txHash: 'mf-c', finality: 'finalized', to: HOT, from: 'EQ_MF_C', valueNano: oA.payTonNano, memo: oA.memo }, 302);
    assert.equal((await e.resolveAnomaly('mf-b', { decision: 'REFUND', faultParty: 'USER', operator: 'ops' }, 303)).refundNano, '10020000000');
    assert.equal((await e.resolveAnomaly('mf-c', { decision: 'REFUND', faultParty: 'UNKNOWN', operator: 'ops' }, 304)).refundNano, '10020000000');

    // 真实 D1 上验证 db.batch() 崩溃回滚原子性（P0-E）
    let crashOnce = true;
    const wrapStmt = (rawStmt, sql) => ({
      _sql: sql,
      _raw: rawStmt,
      bind(...a) { return wrapStmt(rawStmt.bind(...a), sql); },
      first(...a) { return rawStmt.first(...a); },
      all(...a) { return rawStmt.all(...a); },
      run(...a) { return rawStmt.run(...a); },
    });
    const wrappedDb = {
      prepare(sql) { return wrapStmt(db.prepare(sql), sql); },
      async batch(stmts) {
        if (crashOnce && stmts.some((s) => /UPDATE presale_orders SET status = 'REFUNDED'/.test(s?._sql || ''))) {
          crashOnce = false;
          return db.batch([stmts[0]._raw || stmts[0], db.prepare('UPDATE __mf_nonexistent_crash SET a = 1')]);
        }
        return db.batch(stmts.map((s) => s?._raw || s));
      },
    };
    const oLate = await e.createOrderIntent('EQ_MF_LATE', '4.99', 400);
    await e.ingestInbound(inbound(oLate), 400 + 31 * 60);
    await e.processPayouts(400 + 32 * 60, { refundBroadcaster: async (inst) => ({ txHash: `mf-rf-${inst.payoutId}` }) });
    const eCrash = new D1PresaleStore({ db: wrappedDb, hotWalletAddress: HOT, open: true });
    const sFail = await eCrash.processPayouts(400 + 33 * 60, {
      verifier: mockRefundReceipts(`refund:in-${oLate.orderId}`),
    });
    assert.equal(sFail.errors.length, 1);
    assert.equal((await e.repo.getPayout(`refund:in-${oLate.orderId}`)).status, 'SENT');
    assert.equal((await e.getOrder(oLate.orderId)).status, PRESALE_STATUS.REFUND_SENT);
    // 恢复后原子提交完成
    await e.processPayouts(400 + 34 * 60, {
      verifier: mockRefundReceipts(`refund:in-${oLate.orderId}`),
    });
    assert.equal((await e.repo.getPayout(`refund:in-${oLate.orderId}`)).status, 'CONFIRMED');
    assert.equal((await e.getOrder(oLate.orderId)).status, PRESALE_STATUS.REFUNDED);
    assert.equal((await e.getOrder(oA.orderId)).status, PRESALE_STATUS.PENDING_PAYMENT);

    // 真实 Cloudflare D1 上验证 commitInbound 单事务竞态无崩溃窗口（P0-I）
    const oRaceMf = await e.createOrderIntent('EQ_MF_RACE', '4.99', 500);
    await db.prepare('UPDATE presale_orders SET expires_at = 501 WHERE order_id = ?').bind(oRaceMf.orderId).run();
    let mfBatchCalls = 0;
    let mfPostWrites = 0;
    let mfCrashNow = true;
    const raceDb = {
      prepare(sql) {
        const w = wrapStmt(db.prepare(sql), sql);
        const origRun = w.run;
        w.run = (...a) => {
          if (/UPDATE|INSERT|DELETE/i.test(sql)) mfPostWrites += 1;
          return origRun(...a);
        };
        return w;
      },
      async batch(stmts) {
        mfBatchCalls += 1;
        const out = await db.batch(stmts.map((s) => s?._raw || s));
        if (mfCrashNow) {
          mfCrashNow = false;
          throw new Error('MF_CRASH_AFTER_BATCH');
        }
        return out;
      },
    };
    const eRaceMf = new D1PresaleStore({ db: raceDb, hotWalletAddress: HOT, open: true });
    await assert.rejects(
      eRaceMf.repo.commitInbound({
        inbound: { txHash: 'mf-race-tx', orderId: oRaceMf.orderId, sender: 'EQ_MF_RACE', valueNano: oRaceMf.payTonNano, memo: oRaceMf.memo, decision: 'CONFIRM', reason: 'valid', createdAt: 505 },
        orderUpdate: { orderId: oRaceMf.orderId, from: [PRESALE_STATUS.PENDING_PAYMENT, PRESALE_STATUS.PENDING_TON], notExpiredAt: 505, patch: { status: PRESALE_STATUS.PAYMENT_CONFIRMED, inboundTxHash: 'mf-race-tx', updatedAt: 505 } },
        payout: null,
      }),
      /MF_CRASH_AFTER_BATCH/,
    );
    assert.equal(mfBatchCalls, 1);
    assert.equal(mfPostWrites, 0);
    const mfRow = await e.repo.getInbound('mf-race-tx');
    assert.equal(mfRow.decision, 'ANOMALY');
    assert.equal(mfRow.reason, 'order_state_race');
    assert.equal(mfRow.anomalyStatus, 'OPEN');
    assert.equal(mfRow.refundTo, 'EQ_MF_RACE');
    assert.equal((await e.ingestInbound({ txHash: 'mf-race-tx', finality: 'finalized', to: HOT, from: 'EQ_MF_RACE', valueNano: oRaceMf.payTonNano, memo: oRaceMf.memo }, 510)).action, 'REPLAY');
    assert.equal((await e.resolveAnomaly('mf-race-tx', { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops' }, 512)).refundNano, (BigInt(oRaceMf.payTonNano) - 30_000_000n).toString());
  });
}

// ---------------------------------------------------------------------------
// D6: 服务端兑换开关默认关闭且不回退复用推广热钱包
// ---------------------------------------------------------------------------
await test('D6: PresaleEngine defaults to closed; cf-worker refuses orders unless A9_PRESALE_OPEN=1 and never falls back to promo hot wallet', async () => {
  const memClosed = new PresaleHotWalletEngine({ hotWalletAddress: HOT });
  assert.equal(memClosed.open, false);
  await assert.rejects(memClosed.createOrderIntent('EQ_X', '4.99', 1000), { code: 'PRESALE_CLOSED' });

  const d1Closed = new D1PresaleStore({ db: createSqliteD1(FRESH_SCHEMA), hotWalletAddress: HOT });
  assert.equal(d1Closed.open, false);
  await assert.rejects(d1Closed.createOrderIntent('EQ_X', '4.99', 1000), { code: 'PRESALE_CLOSED' });

  const rNoPresale = await cfWorker.fetch(new Request('https://a9.example/api/config'), {
    A9_PROMO_HOT_WALLET_ADDRESS: 'EQ_PROMO_ONLY',
  });
  const cfg1 = await rNoPresale.json();
  assert.equal(cfg1.data.presaleHotWallet.enabled, false);
  assert.equal(cfg1.data.presaleHotWallet.open, false);

  const db = createSqliteD1(FRESH_SCHEMA);
  const idStore = new D1IdentityStore({ db });
  const buyer = await makeV4R2Wallet();
  const envClosed = { ...ENV,
    A9_PILOT_MODE: 'public',
    DB: db,
    A9_BOT_TOKEN: TEST_BOT_TOKEN,
    A9_PRESALE_HOT_WALLET_ADDRESS: 'EQ_PRESALE_ONLY',
  };
  const cfg2 = await (await cfWorker.fetch(new Request('https://a9.example/api/config'), envClosed)).json();
  assert.equal(cfg2.data.presaleHotWallet.enabled, true);
  assert.equal(cfg2.data.presaleHotWallet.open, false);

  const nowSec = Math.floor(Date.now() / 1000);
  const hdrs = await proveWalletSession(buildRouter({ env: envClosed, identityStore: idStore }).route, buyer, { nowSec });
  const orderTry = await cfWorker.fetch(
    new Request('https://a9.example/api/presale/intent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hdrs },
      body: JSON.stringify({ skuId: 'chest_silver' }),
    }),
    envClosed,
  );
  const orderBody = await orderTry.json();
  assert.equal(orderTry.status, 400);
  assert.equal(orderBody.error.code, 'PRESALE_CLOSED');
});

// ---------------------------------------------------------------------------
// P0-F: 收紧 ton_proof 公钥信任边界（未知合约拒绝 + WalletTg 完整校验）
// ---------------------------------------------------------------------------
await test('P0-F: unknown non-standard contract with chain get_public_key is REJECTED; WalletTg requires active state + trampoline code + get_public_key', async () => {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const pubHex = Array.from(pub, (b) => b.toString(16).padStart(2, '0')).join('');
  const unknownCode = cellFromBits('1010101010101010');
  const unknownData = cellFromBits('00000000');
  const unknownRoot = cellFromBits('00110', [unknownCode, unknownData]);
  const unknownWallet = { kp, pubHex, stateInit: await serializeBoc(unknownRoot), address: `0:${await unknownRoot.hashHex()}` };
  const unknownProof = await signTonProof(unknownWallet, { payload: 'p-unk', domain: 'a9.example', timestamp: 1000 });

  let chainGetterCalled = false;
  await assert.rejects(
    verifyTonProof({
      address: unknownWallet.address,
      network: '-3',
      publicKey: pubHex,
      proof: unknownProof,
      expectedNetwork: '-3',
      allowedDomains: ['a9.example'],
      chainPublicKeyResolver: async () => { chainGetterCalled = true; return pubHex; },
      walletStateResolver: async () => ({ state: 'active', codeBoc: await serializeBoc(unknownCode) }),
      nowSec: 1000,
    }),
    { code: 'PROOF_UNSUPPORTED_WALLET' },
  );
  assert.equal(chainGetterCalled, false);

  const trampolineHashBits = BigInt(`0x${WALLET_TG_TRAMPOLINE_HASH}`).toString(2).padStart(256, '0');
  const libTypeBits = '00000010';
  const tgCodeCell = cellFromBits(libTypeBits + trampolineHashBits, [], true);
  const tgCodeBoc = await serializeBoc(tgCodeCell);
  const tgDataCell = cellFromBits('00000000');
  const tgRoot = cellFromBits('00110', [tgCodeCell, tgDataCell]);
  const rotatedKp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const rotatedPub = new Uint8Array(await crypto.subtle.exportKey('raw', rotatedKp.publicKey));
  const rotatedPubHex = Array.from(rotatedPub, (b) => b.toString(16).padStart(2, '0')).join('');
  const tgWallet = { kp: rotatedKp, pubHex: rotatedPubHex, stateInit: await serializeBoc(tgRoot), address: `0:${await tgRoot.hashHex()}` };
  const tgProof = await signTonProof(tgWallet, { payload: 'p-tg', domain: 'a9.example', timestamp: 1000 });

  await assert.rejects(
    verifyTonProof({
      address: tgWallet.address, network: '-3', publicKey: rotatedPubHex, proof: tgProof,
      expectedNetwork: '-3', allowedDomains: ['a9.example'],
      walletStateResolver: async () => ({ state: 'uninitialized', codeBoc: null }),
      chainPublicKeyResolver: async () => rotatedPubHex,
      nowSec: 1000,
    }),
    { code: 'PROOF_WALLET_NOT_ACTIVE' },
  );
  await assert.rejects(
    verifyTonProof({
      address: tgWallet.address, network: '-3', publicKey: rotatedPubHex, proof: tgProof,
      expectedNetwork: '-3', allowedDomains: ['a9.example'],
      walletStateResolver: async () => ({ state: 'active', codeBoc: await serializeBoc(unknownCode) }),
      chainPublicKeyResolver: async () => rotatedPubHex,
      nowSec: 1000,
    }),
    { code: 'PROOF_CODE_MISMATCH' },
  );
  await assert.rejects(
    verifyTonProof({
      address: tgWallet.address, network: '-3', publicKey: rotatedPubHex, proof: tgProof,
      expectedNetwork: '-3', allowedDomains: ['a9.example'],
      walletStateResolver: async () => ({ state: 'active', codeBoc: tgCodeBoc }),
      chainPublicKeyResolver: async () => null,
      nowSec: 1000,
    }),
    { code: 'WALLET_PUBKEY_UNAVAILABLE' },
  );
  const tgOk = await verifyTonProof({
    address: tgWallet.address, network: '-3', publicKey: rotatedPubHex, proof: tgProof,
    expectedNetwork: '-3', allowedDomains: ['a9.example'],
    walletStateResolver: async () => ({ state: 'active', codeBoc: tgCodeBoc }),
    chainPublicKeyResolver: async () => rotatedPubHex,
    nowSec: 1000,
  });
  assert.equal(tgOk.walletVersion, 'wallet_tg');
  assert.equal(tgOk.keySource, 'wallet_tg_chain');
  assert.equal(tgOk.publicKeyHex, rotatedPubHex);
});

// ---------------------------------------------------------------------------
// P0-G: 无链上数据源时绝不伪造轮次、价格、奖池或人数（API + OG HTML/SVG/PNG）
// ---------------------------------------------------------------------------
await test('P0-G: without chain data source, cf-worker config/rounds/OG cards return unavailable/pending with zero fabricated numbers', async () => {
  const cfgRes = await cfWorker.fetch(new Request('https://a9.example/api/config'), {});
  const cfg = await cfgRes.json();
  assert.equal(cfg.data.poolState.dataAvailable, false);
  assert.equal(cfg.data.poolState.poolRemainingRaw, null);
  assert.equal(cfg.data.poolState.currentRoundId, null);

  const roundsRes = await cfWorker.fetch(new Request('https://a9.example/api/rounds'), {});
  assert.equal(roundsRes.status, 503);
  const rounds = await roundsRes.json();
  assert.equal(rounds.error?.code, 'CHAIN_UNAVAILABLE');

  const ogHtml = await (await cfWorker.fetch(new Request('https://a9.example/c/round/1'), { A9_PUBLIC_ORIGIN: 'https://a9.example' })).text();
  assert.equal(ogHtml.includes('700,000,000'), false);
  assert.ok(ogHtml.includes('pending verification'));

  const ogSvg = await (await cfWorker.fetch(new Request('https://a9.example/c/img/round/1.svg'), {})).text();
  assert.equal(ogSvg.includes('700,000,000'), false);
  assert.equal(ogSvg.includes('0/24'), false);
  assert.ok(ogSvg.includes('DATA PENDING'));

  const ogPngRes = await cfWorker.fetch(new Request('https://a9.example/c/img/round/1.png'), {});
  assert.equal(ogPngRes.status, 200);
  assert.equal(ogPngRes.headers.get('content-type'), 'image/png');
  const pngBytes = new Uint8Array(await ogPngRes.arrayBuffer());
  assert.deepEqual(Array.from(pngBytes.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

// ---------------------------------------------------------------------------
// P0-G (补强): 已配置链上数据源但 TonCenter 请求失败时绝不把余额显示为 0
// ---------------------------------------------------------------------------
await test('P0-G: configured TonCenter failure or active-contract getter error returns a9BalanceRaw=null & balanceAvailable=false (never fake 0); uninitialized JettonWallet returns true 0', async () => {
  const rawAddr = `0:${'22'.repeat(32)}`;
  const boc = encodeAddressSliceBoc(rawAddr);
  const decoded = decodeAddressFromCellBoc(boc);

  // 1) get_wallet_address 成功，但 get_wallet_data HTTP 500（例如用户实际有 10,000 A9 但节点临时失败）-> a9BalanceRaw = null
  const tcDataFail = new TonCenterClient({
    apiBase: 'http://mock-toncenter.local',
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async (_url, opts) => {
      const req = JSON.parse(opts.body);
      if (req.method === 'get_wallet_address') {
        return { ok: true, json: async () => ({ ok: true, result: { exit_code: 0, stack: [['cell', { bytes: boc }]] } }) };
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });
  const pfDataFail = await tcDataFail.fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded, roundControllerAddress: decoded, roundIds: [1] });
  assert.equal(pfDataFail.a9BalanceRaw, null);
  assert.equal(pfDataFail.balanceAvailable, false);
  assert.equal(pfDataFail.ticketsAvailable, false);
  assert.equal(pfDataFail.onchainAvailable, false);

  // 2) get_wallet_address 本身网络抛错 -> a9BalanceRaw = null, balanceAvailable = false
  const tcNetFail = new TonCenterClient({
    apiBase: 'http://mock-toncenter.local',
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async () => { throw new Error('ECONNRESET'); },
  });
  const pfNetFail = await tcNetFail.fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded });
  assert.equal(pfNetFail.jettonWallet, null);
  assert.equal(pfNetFail.a9BalanceRaw, null);
  assert.equal(pfNetFail.balanceAvailable, false);
  assert.equal(pfNetFail.onchainAvailable, false);

  // 3) get_wallet_data TVM 异常，但 /getAddressInformation 显示该合约为 active（并非未部署）-> 仍必须返回 null
  const tcActiveErr = new TonCenterClient({
    apiBase: 'http://mock-toncenter.local',
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async (url, opts) => {
      if (url.includes('/getAddressInformation')) {
        return { ok: true, json: async () => ({ ok: true, result: { state: 'active', code: 'te6ccg==' } }) };
      }
      const req = JSON.parse(opts.body);
      if (req.method === 'get_wallet_address') {
        return { ok: true, json: async () => ({ ok: true, result: { exit_code: 0, stack: [['cell', { bytes: boc }]] } }) };
      }
      return { ok: true, json: async () => ({ ok: true, result: { exit_code: -13, stack: [] } }) };
    },
  });
  const pfActiveErr = await tcActiveErr.fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded });
  assert.equal(pfActiveErr.a9BalanceRaw, null);
  assert.equal(pfActiveErr.balanceAvailable, false);

  // 4) get_wallet_data TVM -13 且 /getAddressInformation 明确确认合约 uninitialized -> 真实 0 余额
  const tcUninit = new TonCenterClient({
    apiBase: 'http://mock-toncenter.local',
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async (url, opts) => {
      if (url.includes('/getAddressInformation')) {
        return { ok: true, json: async () => ({ ok: true, result: { state: 'uninitialized', code: '' } }) };
      }
      const req = JSON.parse(opts.body);
      if (req.method === 'get_wallet_address') {
        return { ok: true, json: async () => ({ ok: true, result: { exit_code: 0, stack: [['cell', { bytes: boc }]] } }) };
      }
      return { ok: true, json: async () => ({ ok: true, result: { exit_code: -13, stack: [] } }) };
    },
  });
  const pfUninit = await tcUninit.fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded });
  assert.equal(pfUninit.a9BalanceRaw, '0');
  assert.equal(pfUninit.balanceAvailable, true);
  assert.equal(pfUninit.onchainAvailable, true);

  // 5) API 端到端验证：GET /api/user/:wallet 在配置了 userReader 但链上请求失败时返回 a9BalanceRaw = null 且 balanceAvailable = false
  const { route } = buildRouter({ userReader: (w) => tcDataFail.fetchUserPortfolio(w, { jettonMasterAddress: decoded }) });
  const rApi = await route({ method: 'GET', pathname: `/api/user/${encodeURIComponent(rawAddr)}`, query: {}, body: null, headers: {} });
  assert.equal(rApi.status, 200);
  assert.equal(rApi.body.data.a9BalanceRaw, null);
  assert.equal(rApi.body.data.balanceAvailable, false);
  assert.equal(rApi.body.data.onchainAvailable, false);

  // 6) 若 userReader 自身直接抛异常，GET /api/user/:wallet 同样安全降级为 a9BalanceRaw = null, balanceAvailable = false
  const { route: routeThrow } = buildRouter({ userReader: async () => { throw new Error('UPSTREAM_TIMEOUT'); } });
  const rThrow = await routeThrow({ method: 'GET', pathname: `/api/user/${encodeURIComponent(rawAddr)}`, query: {}, body: null, headers: {} });
  assert.equal(rThrow.status, 200);
  assert.equal(rThrow.body.data.a9BalanceRaw, null);
  assert.equal(rThrow.body.data.balanceAvailable, false);
});

// ---------------------------------------------------------------------------
// 第一阶段遗留小修复（第二阶段任务书 §5）：TonCenter 严格结构验证反例
// ---------------------------------------------------------------------------
await test('TonCenter strict schema validation: empty/malformed stack, missing/wrong-type/negative balance, missing account state never become fake 0', async () => {
  const rawAddr = `0:${'33'.repeat(32)}`;
  const boc = encodeAddressSliceBoc(rawAddr);
  const decoded = decodeAddressFromCellBoc(boc);

  const mkClient = (walletDataResp, addrInfoResp = null, ticketDataResp = null) => new TonCenterClient({
    apiBase: 'http://mock-toncenter.local',
    minIntervalMs: 0,
    maxRetries: 0,
    fetchImpl: async (url, opts) => {
      if (url.includes('/getAddressInformation')) {
        return { ok: true, json: async () => addrInfoResp };
      }
      const req = JSON.parse(opts.body);
      if (req.method === 'get_wallet_address' || req.method === 'get_ticket_address') {
        return { ok: true, json: async () => ({ ok: true, result: { exit_code: 0, stack: [['cell', { bytes: boc }]] } }) };
      }
      if (req.method === 'get_wallet_data') {
        return { ok: true, json: async () => walletDataResp };
      }
      if (req.method === 'get_ticket_data' && ticketDataResp) {
        return { ok: true, json: async () => ticketDataResp };
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });

  // 1) 接口成功(exit_code=0)但结果栈为空 [] -> 绝不能解释为 0
  const pfEmptyStack = await mkClient({ ok: true, result: { exit_code: 0, stack: [] } }).fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded });
  assert.equal(pfEmptyStack.a9BalanceRaw, null);
  assert.equal(pfEmptyStack.balanceAvailable, false);
  assert.equal(pfEmptyStack.onchainAvailable, false);

  // 2) 接口成功但 stack 字段缺失（非数组）-> 绝不能解释为 0
  const pfNoStack = await mkClient({ ok: true, result: { exit_code: 0 } }).fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded });
  assert.equal(pfNoStack.a9BalanceRaw, null);
  assert.equal(pfNoStack.balanceAvailable, false);

  // 3) 接口成功但余额字段类型错误（cell、非数值字符串、空串、负数、null）-> 一律返回不可用
  for (const badItem of [
    ['cell', { bytes: boc }],
    ['num', 'not-a-number'],
    ['num', ''],
    ['num', '-0x1'],
    ['num', null],
    null,
    '0x10',
  ]) {
    const pfBad = await mkClient({ ok: true, result: { exit_code: 0, stack: [badItem] } }).fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded });
    assert.equal(pfBad.a9BalanceRaw, null, `bad balance item ${JSON.stringify(badItem)} must yield null`);
    assert.equal(pfBad.balanceAvailable, false);
  }

  // 4) get_wallet_data TVM 错误，且 /getAddressInformation 缺少 state 字段或 state 非法 -> 绝不能默认当 uninitialized 返回 0
  for (const badAddrInfo of [
    { ok: true, result: {} },
    { ok: true, result: { state: '' } },
    { ok: true, result: { state: null } },
    { ok: true, result: { state: 'unknown_status' } },
  ]) {
    const tcMissingState = mkClient({ ok: true, result: { exit_code: -13, stack: [] } }, badAddrInfo);
    await assert.rejects(tcMissingState.fetchWalletAccountState(decoded), /missing or invalid account state/);
    const pfMissingState = await tcMissingState.fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded });
    assert.equal(pfMissingState.a9BalanceRaw, null);
    assert.equal(pfMissingState.balanceAvailable, false);
    assert.equal(pfMissingState.onchainAvailable, false);
  }

  // 5) get_ticket_data 结果栈不完整（长度 < 9）或字段类型损坏 -> ticketsAvailable=false, onchainAvailable=false
  const pfBadTicket = await mkClient(
    { ok: true, result: { exit_code: 0, stack: [['num', '0x10']] } },
    null,
    { ok: true, result: { exit_code: 0, stack: [['cell', { bytes: boc }], ['cell', { bytes: boc }], ['num', '0x1']] } },
  ).fetchUserPortfolio(rawAddr, { jettonMasterAddress: decoded, roundControllerAddress: decoded, roundIds: [1] });
  assert.equal(pfBadTicket.a9BalanceRaw, '16');
  assert.equal(pfBadTicket.balanceAvailable, true);
  assert.equal(pfBadTicket.ticketsAvailable, false);
  assert.equal(pfBadTicket.onchainAvailable, false);
});

// ---------------------------------------------------------------------------
// P0-H: 商会访问边界（匿名拒绝、跨用户拒绝、成员不泄 tgChatId、会长本人可见）
// ---------------------------------------------------------------------------
await test('P0-H: GET /api/team/:wallet blocks anonymous & cross-user; hides tgChatId from non-captain members', async () => {
  const { route } = buildRouter();
  const [captain, member, outsider] = await Promise.all([makeV4R2Wallet(), makeV4R2Wallet(), makeV4R2Wallet()]);

  const hCap = await proveWalletSession(route, captain);
  const hMem = await proveWalletSession(route, member);
  const hOut = await proveWalletSession(route, outsider);
  const hUnbound = await tgHeaders(8104, { nowSec: 1000 });

  await route({
    method: 'POST',
    pathname: '/api/team/bind-tg',
    body: { teamId: 'G-PRIV', name: 'Private Guild', tgGroupHandle: '@priv_guild', tgChatId: '-100999888777' },
    headers: hCap,
    nowSec: 1000,
  });
  const joinRes = await route({
    method: 'POST',
    pathname: '/api/team/join',
    body: { teamId: 'G-PRIV' },
    headers: hMem,
    nowSec: 1001,
  });
  assert.equal(joinRes.status, 200);
  assert.equal('tgChatId' in joinRes.body.data, false);

  assert.equal((await route({ method: 'GET', pathname: `/api/team/${encodeURIComponent(captain.address)}`, nowSec: 1002 })).status, 401);
  assert.equal((await route({ method: 'GET', pathname: `/api/team/${encodeURIComponent(captain.address)}`, headers: hUnbound, nowSec: 1002 })).status, 401);
  assert.equal((await route({ method: 'GET', pathname: `/api/team/${encodeURIComponent(captain.address)}`, headers: hOut, nowSec: 1002 })).status, 403);
  assert.equal((await route({ method: 'GET', pathname: `/api/team/${encodeURIComponent(captain.address)}`, headers: hMem, nowSec: 1002 })).status, 403);

  const memView = await route({ method: 'GET', pathname: `/api/team/${encodeURIComponent(member.address)}`, headers: hMem, nowSec: 1002 });
  assert.equal(memView.status, 200);
  assert.equal(memView.body.data.teamId, 'G-PRIV');
  assert.equal(memView.body.data.role, 'member');
  assert.equal('tgChatId' in memView.body.data, false);

  const memUserView = await route({ method: 'GET', pathname: `/api/user/${encodeURIComponent(member.address)}`, headers: hMem, nowSec: 1002 });
  assert.equal('tgChatId' in memUserView.body.data.team, false);

  const capView = await route({ method: 'GET', pathname: `/api/team/${encodeURIComponent(captain.address)}`, headers: hCap, nowSec: 1002 });
  assert.equal(capView.status, 200);
  assert.equal(capView.body.data.role, 'captain');
  assert.equal(capView.body.data.tgChatId, '-100999888777');
});

await test('a submitted checkout does not reactivate the retired A9 prediction reward', async () => {
  const pred = new PredictionEngine({ defaultPoolA9Raw: '10000000000000' });
  const presale = new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true });
  const { route } = buildRouter({ predictionEngine: pred, presaleEngine: presale });
  const wallet = await makeV4R2Wallet();
  pred.placeBet({ roundId: 1, userId: wallet.address, side: 'PASS' }, 1000);
  await pred.settleRoundBets(1, true, 18, '10000000000000', 1_000_000);
  const o = await presale.createOrderIntent(wallet.address, '4.99', 1000);
  await presale.ingestInbound(inbound(o), 1001);
  await presale.queueConfirmedPayouts(1002);
  await presale.processPayouts(1003, { a9Broadcaster: async () => ({ txHash: 'sent' }) });
  assert.equal((await presale.getOrder(o.orderId)).status, PRESALE_STATUS.PAYOUT_SENT);
  const r = await route({ method: 'POST', pathname: '/api/prediction/activate', body: {}, headers: await proveWalletSession(route, wallet, { nowSec: 1100 }), nowSec: 1100 });
  assert.equal(r.status, 410);
  assert.equal(r.body.error.code, 'PROMO_A9_RETIRED');
});

await test('D1 social store: typed group handle stays verifying (no fake "bound")', async () => {
  const social = new D1SocialStore({ db: createSqliteD1(FRESH_SCHEMA) });
  const t = await social.createOrBindTeamGroup({ teamId: 'T9', name: 'N', captainWallet: 'EQ_C', tgGroupHandle: '@x' }, 100);
  assert.equal(t.bindStatus, 'verifying');
});

await test('admin anomaly API requires the admin token and resolves with an audit trail', async () => {
  const presale = new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true });
  const { route } = buildRouter({ presaleEngine: presale });
  await presale.ingestInbound({ txHash: 'adm-1', finality: 'finalized', to: HOT, from: 'EQ_PAYER', valueNano: '7000000000', memo: 'buy:nope' }, 100);
  assert.equal((await route({ method: 'GET', pathname: '/api/admin/presale/anomalies', nowSec: 101 })).status, 401);
  const list = await route({ method: 'GET', pathname: '/api/admin/presale/anomalies', headers: { 'x-a9-admin-token': 'adm-p0' }, nowSec: 101 });
  assert.equal(list.body.data.length, 1);
  const res = await route({ method: 'POST', pathname: '/api/admin/presale/anomalies/adm-1/resolve', headers: { 'x-a9-admin-token': 'adm-p0' }, body: { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'ops-alice', note: 'memo typo by our UI' }, nowSec: 102 });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.refundNano, '6970000000');
  const [row] = await presale.listAnomalies(null);
  assert.equal(row.resolvedBy, 'emergency-backdoor', 'body.operator 不得被信任；操作人只能来自已验证身份');
  assert.equal(row.faultParty, 'SYSTEM');
});

// ---------------------------------------------------------------------------
// Phase 3: Handbook Stamp & Non-Financial Progression Loop (Memory + SQLite D1 + Miniflare D1)
// ---------------------------------------------------------------------------
await test('Phase 3: Handbook Stamp progression loop (new user, consecutive check-ins, UTC boundary, idempotency, cross-user auth & strict asset isolation)', async () => {
  const runSuite = async (label, makeEngines) => {
    const { predictionEngine, progressionEngine, presaleEngine } = await makeEngines();
    const { route } = buildRouter({ predictionEngine, progressionEngine, presaleEngine });

    // Day 1: 2026-11-20 23:59:50 UTC
    const day1Sec = Math.floor(Date.UTC(2026, 10, 20, 23, 59, 50) / 1000);
    // Day 2: 2026-11-21 00:00:05 UTC (15 seconds later, crosses UTC midnight!)
    const day2Sec = Math.floor(Date.UTC(2026, 10, 21, 0, 0, 5) / 1000);
    // Day 3: 2026-11-22 12:00:00 UTC
    const day3Sec = Math.floor(Date.UTC(2026, 10, 22, 12, 0, 0) / 1000);
    // Day 5 (missed Day 4!): 2026-11-24 08:00:00 UTC
    const day5Sec = Math.floor(Date.UTC(2026, 10, 24, 8, 0, 0) / 1000);

    const [alice, bob] = await Promise.all([makeV4R2Wallet(), makeV4R2Wallet()]);
    const hAlice1 = await proveWalletSession(route, alice, { nowSec: day1Sec });
    const hBob1 = await proveWalletSession(route, bob, { nowSec: day1Sec });

    // 1. 新用户初始状态
    const initRes = await route({ method: 'GET', pathname: '/api/progression/me', headers: hAlice1, nowSec: day1Sec });
    assert.equal(initRes.status, 200, label);
    assert.equal(initRes.body.data.exp, 0);
    assert.equal(initRes.body.data.level, 1);
    assert.equal(initRes.body.data.checkinStreak, 0);
    assert.equal(initRes.body.data.assetNature, 'NON_FINANCIAL_GAME_PROGRESSION');
    assert.equal(initRes.body.data.tradable, false);
    assert.equal(initRes.body.data.convertibleToA9, false);

    // 2. 越权防护：Bob 不能读取 Alice 的进度，也不能通过 body.userId 冒充 Alice 盖章
    const bobPeek = await route({ method: 'GET', pathname: `/api/progression/user/${encodeURIComponent(alice.address)}`, headers: hBob1, nowSec: day1Sec });
    assert.equal(bobPeek.status, 403);
    const bobSpoof = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hBob1, body: { userId: alice.address, taskKey: 'daily_checkin' }, nowSec: day1Sec });
    assert.equal(bobSpoof.status, 403);

    // 3. 未参与 0 GRAM 竞猜前，不可盖 daily_prediction 章，也不可领 ach_first_stamp
    const prePredFail = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'daily_prediction', roundId: 1 }, nowSec: day1Sec });
    assert.equal(prePredFail.status, 400);
    assert.equal(prePredFail.body.error.code, 'TASK_PREREQUISITE_UNMET');
    const preAchFail = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'ach_first_stamp' }, nowSec: day1Sec });
    assert.equal(preAchFail.status, 400);
    assert.equal(preAchFail.body.error.code, 'TASK_PREREQUISITE_UNMET');

    // 4. Day 1 打卡盖章 (+30 EXP, streak=1)，同日重复提交必须幂等拒绝 (ALREADY_CLAIMED)
    const c1 = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'daily_checkin' }, nowSec: day1Sec });
    assert.equal(c1.status, 200);
    assert.equal(c1.body.data.expAwarded, 30);
    assert.equal(c1.body.data.progression.exp, 30);
    assert.equal(c1.body.data.progression.checkinStreak, 1);
    assert.equal(c1.body.data.progression.totalStamps, 1);
    assert.ok(c1.body.data.progression.unlockableAchievements.includes('ach_first_stamp'));

    const c1Dup = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'daily_checkin' }, nowSec: day1Sec });
    assert.equal(c1Dup.status, 400);
    assert.equal(c1Dup.body.error.code, 'ALREADY_CLAIMED');

    // 5. 参与 0 GRAM 12H 达标竞猜后，可盖 daily_prediction (+50 EXP)，再盖 daily_observe (+30 EXP) & daily_share (+40 EXP)，集齐 4 章后领取 daily_full_bonus (+80 EXP)
    const betRes = await route({ method: 'POST', pathname: '/api/prediction/bet', headers: hAlice1, body: { roundId: 1, side: 'PASS', guessSlots: 10 }, nowSec: day1Sec });
    assert.equal(betRes.status, 200);

    // 尚未集齐 4 章时不可领 daily_full_bonus
    assert.equal((await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'daily_full_bonus' }, nowSec: day1Sec })).body.error.code, 'TASK_PREREQUISITE_UNMET');

    assert.equal((await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'daily_prediction', roundId: 1 }, nowSec: day1Sec })).status, 200);
    assert.equal((await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'daily_observe' }, nowSec: day1Sec })).status, 200);
    assert.equal((await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'daily_share' }, nowSec: day1Sec })).status, 200);

    const fullBonus = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'daily_full_bonus' }, nowSec: day1Sec });
    assert.equal(fullBonus.status, 200);
    // 30 + 50 + 30 + 40 + 80 = 230 EXP -> Level 2!
    assert.equal(fullBonus.body.data.progression.exp, 230);
    assert.equal(fullBonus.body.data.progression.level, 2);
    assert.equal(fullBonus.body.data.progression.dailyDoneCount, 4);
    assert.equal(fullBonus.body.data.progression.dailyFullBonusClaimed, true);

    // 6. 领取一次性成就 ach_first_stamp (+50 EXP) 与 ach_pred_pioneer (+100 EXP)，重复领取被拒绝
    assert.equal((await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'ach_first_stamp' }, nowSec: day1Sec })).status, 200);
    assert.equal((await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'ach_pred_pioneer', roundId: 1 }, nowSec: day1Sec })).status, 200);
    assert.equal((await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice1, body: { taskKey: 'ach_first_stamp' }, nowSec: day1Sec })).body.error.code, 'ALREADY_CLAIMED');

    // 7. 跨 UTC 午夜边界（Day 2）+ 连续第 3 天（Day 3）解锁 ach_streak_3 (+120 EXP)
    const hAlice2 = await proveWalletSession(route, alice, { nowSec: day2Sec });
    const d2View = await route({ method: 'GET', pathname: '/api/progression/me', headers: hAlice2, nowSec: day2Sec });
    assert.equal(d2View.body.data.dailyDoneCount, 0); // 新的一天日常印章重置
    assert.equal(d2View.body.data.checkinStreak, 1);  // 昨日已签，连签保持 1
    assert.ok(d2View.body.data.achievementsClaimed.includes('ach_first_stamp')); // 一次性成就跨日保留

    const c2 = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice2, body: { taskKey: 'daily_checkin' }, nowSec: day2Sec });
    assert.equal(c2.body.data.progression.checkinStreak, 2);

    const hAlice3 = await proveWalletSession(route, alice, { nowSec: day3Sec });
    const c3 = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice3, body: { taskKey: 'daily_checkin' }, nowSec: day3Sec });
    assert.equal(c3.body.data.progression.checkinStreak, 3);
    assert.ok(c3.body.data.progression.unlockableAchievements.includes('ach_streak_3'));

    const achStreak = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice3, body: { taskKey: 'ach_streak_3' }, nowSec: day3Sec });
    assert.equal(achStreak.status, 200);
    assert.equal(achStreak.body.data.expAwarded, 120);

    // 8. 断签测试（跳过 Day 4，在 Day 5 打卡时连签重置为 1）
    const hAlice5 = await proveWalletSession(route, alice, { nowSec: day5Sec });
    const d5Before = await route({ method: 'GET', pathname: '/api/progression/me', headers: hAlice5, nowSec: day5Sec });
    assert.equal(d5Before.body.data.checkinStreak, 0);
    const c5 = await route({ method: 'POST', pathname: '/api/progression/claim', headers: hAlice5, body: { taskKey: 'daily_checkin' }, nowSec: day5Sec });
    assert.equal(c5.body.data.progression.checkinStreak, 1);

    // 9. 成长等级和成就不会激活历史 A9 竞猜奖励券。
    await predictionEngine.settleRoundBets(1, true, 10, '10000000000000', day1Sec * 1000);
    const actFail = await route({ method: 'POST', pathname: '/api/prediction/activate', headers: hAlice1, body: {}, nowSec: day1Sec + 10 });
    assert.equal(actFail.status, 410);
    assert.equal(actFail.body.error.code, 'PROMO_A9_RETIRED');
  };

  await runSuite('memory', async () => ({
    predictionEngine: new PredictionEngine({ defaultPoolA9Raw: '10000000000000' }),
    progressionEngine: new ProgressionEngine(),
    presaleEngine: new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true }),
  }));

  await runSuite('d1-sqlite', async () => {
    const db = createSqliteD1(MIGRATIONS);
    return {
      predictionEngine: new D1PredictionEngine({ db, defaultPoolA9Raw: '10000000000000' }),
      progressionEngine: new D1ProgressionEngine({ db }),
      presaleEngine: new D1PresaleStore({ db, hotWalletAddress: HOT, open: true }),
    };
  });

  const mf = await createMiniflareD1();
  if (mf) {
    MF_DISPOSE.push(mf.dispose);
    await runSuite('d1-miniflare', async () => ({
      predictionEngine: new D1PredictionEngine({ db: mf.db, defaultPoolA9Raw: '10000000000000' }),
      progressionEngine: new D1ProgressionEngine({ db: mf.db }),
      presaleEngine: new D1PresaleStore({ db: mf.db, hotWalletAddress: HOT, open: true }),
    }));
  }
});

// ---------------------------------------------------------------------------
// Step 0 & Knife 2: Pure Fixed-Rate Exchange (Zero Item Shop) + Rookie First-Loss 500 A9 Floor (Memory + SQLite D1 + Miniflare D1)
// ---------------------------------------------------------------------------
await test('Step 0 & Knife 2: Item shop/inventory fully removed (404), pure 1 GRAM=2,002 A9 (5..200 GRAM) enforced, rookie first-loss 500 A9 bonus + anti-sybil activation', async () => {
  const runSuite = async (label, makeEngines) => {
    const { predictionEngine, presaleEngine, promoEngine, socialStore, identityStore } = await makeEngines();
    const { route } = buildRouter({ predictionEngine, presaleEngine, promoEngine, socialStore, identityStore });

    const nowSec = 1_760_000_000;
    const [rookie, winner] = await Promise.all([makeV4R2Wallet(), makeV4R2Wallet()]);
    const hRookie = await proveWalletSession(route, rookie, { nowSec });
    const hWinner = await proveWalletSession(route, winner, { nowSec });

    // 1. 确认所有商品道具与装扮匣接口均已彻底移除（404），/api/config 无 stickerPacks / cosmeticCatalog
    const cfg = await route({ method: 'GET', pathname: '/api/config', nowSec });
    assert.equal(cfg.status, 200, label);
    assert.equal('stickerPacks' in cfg.body.data.presaleHotWallet, false);
    assert.equal('cosmeticCatalog' in cfg.body.data, false);
    assert.equal((await route({ method: 'GET', pathname: '/api/inventory/me', headers: hRookie, nowSec })).status, 404);
    assert.equal((await route({ method: 'POST', pathname: '/api/inventory/sandbox-open', headers: hRookie, body: { skuId: 'pack_basic' }, nowSec })).status, 404);
    assert.equal((await route({ method: 'POST', pathname: '/api/inventory/equip', headers: hRookie, body: { category: 'frame', itemId: 'frame_cotton' }, nowSec })).status, 404);

    // 2. 确认严格六档 SKU 边界：无效 skuId 与非六档金额均返回 UNKNOWN_SKU
    assert.equal((await route({ method: 'POST', pathname: '/api/presale/intent', headers: hRookie, body: { skuId: 'pack_basic' }, nowSec })).status, 400);
    const reject199 = await route({ method: 'POST', pathname: '/api/presale/intent', headers: hRookie, body: { gramAmount: '1.99' }, nowSec });
    assert.equal(reject199.status, 400);
    assert.equal(reject199.body.error.code, 'UNKNOWN_SKU');

    // 3. 新人首轮竞猜押错：自动获得 500 A9 保底待激活奖励（48h 有效），且不占赢家主奖池
    await route({ method: 'POST', pathname: '/api/prediction/bet', headers: hWinner, body: { roundId: 1, side: 'PASS' }, nowSec });
    await route({ method: 'POST', pathname: '/api/prediction/bet', headers: hRookie, body: { roundId: 1, side: 'BURN' }, nowSec });

    const settle1 = await route({
      method: 'POST',
      pathname: '/api/admin/prediction/settle',
      headers: { 'x-a9-admin-token': 'adm-p0' },
      body: { roundId: 1, passed: true, actualQualified: 10 },
      nowSec: nowSec + 100,
    });
    assert.equal(settle1.status, 200);
    assert.equal(settle1.body.data.distributedRaw, '1600000000000'); // M-3: 2 注 × 800 A9 = 1,600 A9 动态奖池
    assert.equal(settle1.body.data.firstLossBonusCount, 1);
    assert.equal(settle1.body.data.firstLossBonusDistributedRaw, '500000000000');

    const rookieView1 = await route({ method: 'GET', pathname: '/api/prediction/user/me', query: { roundId: '1' }, headers: hRookie, nowSec: nowSec + 105 });
    assert.equal(rookieView1.body.data.pendingActivationRaw, '500000000000');
    assert.equal(rookieView1.body.data.pendingExpiresAt, (nowSec + 100) * 1000 + VOUCHER_TTL_MS);
    assert.equal(rookieView1.body.data.currentBet.status, 'LOST_FIRST_BONUS');

    // 4. 旧券保留为历史记录。
    const actBlocked = await route({ method: 'POST', pathname: '/api/prediction/activate', headers: hRookie, body: {}, nowSec: nowSec + 110 });
    assert.equal(actBlocked.status, 410);
    assert.equal(actBlocked.body.error.code, 'PROMO_A9_RETIRED');

    // 5. 第 2 轮新人再次押错不再给保底
    await route({ method: 'POST', pathname: '/api/prediction/bet', headers: hRookie, body: { roundId: 2, side: 'BURN' }, nowSec: nowSec + 120 });
    const settle2 = await route({
      method: 'POST',
      pathname: '/api/admin/prediction/settle',
      headers: { 'x-a9-admin-token': 'adm-p0' },
      body: { roundId: 2, passed: true, actualQualified: 11 },
      nowSec: nowSec + 130,
    });
    assert.equal(settle2.body.data.firstLossBonusCount, 0);
    const rookieView2 = await route({ method: 'GET', pathname: '/api/prediction/user/me', query: { roundId: '2' }, headers: hRookie, nowSec: nowSec + 135 });
    assert.equal(rookieView2.body.data.pendingActivationRaw, '500000000000');
    assert.equal(rookieView2.body.data.currentBet.status, 'LOST');

    // 6. 银箱固定 A9 正常发放，旧券仍保留原状态。
    const ord = (await route({ method: 'POST', pathname: '/api/presale/intent', headers: hRookie, body: { skuId: 'chest_silver' }, nowSec: nowSec + 140 })).body.data;
    assert.equal(ord.a9AmountRaw, '8000000000000');
    assert.equal(ord.skuId, 'chest_silver');
    await presaleEngine.ingestInbound({ txHash: 'tx-k2-5g', finality: 'finalized', to: HOT, from: rookie.address, valueNano: ord.payTonNano, memo: ord.memo }, nowSec + 145);
    await presaleEngine.queueConfirmedPayouts(nowSec + 146);
    await presaleEngine.processPayouts(nowSec + 147, { a9Broadcaster: async () => ({ txHash: 'out-k2-5g' }), verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
    const actOk = await route({ method: 'POST', pathname: '/api/prediction/activate', headers: hRookie, body: {}, nowSec: nowSec + 150 });
    assert.equal(actOk.status, 410);
    assert.equal(actOk.body.error.code, 'PROMO_A9_RETIRED');
    assert.equal((await promoEngine.getBalance(rookie.address)).claimableRaw, '0');
  };

  await runSuite('memory', async () => ({
    predictionEngine: new PredictionEngine({ defaultPoolA9Raw: '10000000000000' }),
    presaleEngine: new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true }),
    promoEngine: new PromoHotWalletEngine({ hotWalletAddress: HOT }),
    socialStore: new SocialStore(),
    identityStore: new MemoryIdentityStore(),
  }));

  await runSuite('d1-sqlite', async () => {
    const db = createSqliteD1(MIGRATIONS);
    return {
      predictionEngine: new D1PredictionEngine({ db, defaultPoolA9Raw: '10000000000000' }),
      presaleEngine: new D1PresaleStore({ db, hotWalletAddress: HOT, open: true }),
      promoEngine: new D1PromoStore({ db, hotWalletAddress: HOT }),
      socialStore: new D1SocialStore({ db }),
      identityStore: new D1IdentityStore({ db }),
    };
  });

  const mf = await createMiniflareD1(MIGRATIONS);
  if (mf) {
    MF_DISPOSE.push(mf.dispose);
    await runSuite('d1-miniflare', async () => ({
      predictionEngine: new D1PredictionEngine({ db: mf.db, defaultPoolA9Raw: '10000000000000' }),
      presaleEngine: new D1PresaleStore({ db: mf.db, hotWalletAddress: HOT, open: true }),
      promoEngine: new D1PromoStore({ db: mf.db, hotWalletAddress: HOT }),
      socialStore: new D1SocialStore({ db: mf.db }),
      identityStore: new D1IdentityStore({ db: mf.db }),
    }));
  }
});

// ---------------------------------------------------------------------------
// Phase 5: Guild Telegram Group Real Permission Verification & startapp Deep-link First-Touch Attribution
// ---------------------------------------------------------------------------
await test('Phase 5: Guild TG group real permission verification (captain, bot-in-group, admin check, hijack prevention, expiry) & startapp attribution', async () => {
  // 1. startapp 深链解析单元测试
  assert.deepEqual(parseStartAppParam('invite_7101'), { raw: 'invite_7101', kind: 'invite', teamId: null, targetId: null, referrerId: '7101' });
  assert.deepEqual(parseStartAppParam('invite_G-PAPER_7101'), { raw: 'invite_G-PAPER_7101', kind: 'invite', teamId: 'G-PAPER', targetId: 'G-PAPER', referrerId: '7101' });
  assert.deepEqual(parseStartAppParam('invite_TM-0001_489f'), { raw: 'invite_TM-0001_489f', kind: 'invite', teamId: 'TM-0001', targetId: 'TM-0001', referrerId: '489f' });
  assert.deepEqual(parseStartAppParam('round_1_7101'), { raw: 'round_1_7101', kind: 'round', teamId: null, targetId: '1', referrerId: '7101' });
  assert.equal(parseStartAppParam('bad param with spaces!'), null);

  const runSuite = async (label, makeSocialAndIdentity) => {
    const { socialStore, identityStore } = await makeSocialAndIdentity();
    let mockTgState = {
      botInGroup: true,
      operatorIsAdmin: true,
      chatId: '-100555666777',
      groupHandle: '@warm_paper_guild',
    };
    const telegramGroupVerifier = async ({ tgChatId, tgGroupHandle }) => ({
      botInGroup: mockTgState.botInGroup,
      operatorIsAdmin: mockTgState.operatorIsAdmin,
      chatId: mockTgState.botInGroup ? (mockTgState.chatId || tgChatId || '-100555666777') : null,
      groupHandle: mockTgState.groupHandle || tgGroupHandle || null,
      reason: !mockTgState.botInGroup ? 'BOT_NOT_IN_GROUP' : (mockTgState.operatorIsAdmin ? 'OK' : 'NOT_GROUP_ADMIN'),
    });

    const { route } = buildRouter({ socialStore, identityStore, telegramGroupVerifier });
    const nowSec = 1_760_100_000;
    const [captain, member, captain2] = await Promise.all([makeV4R2Wallet(), makeV4R2Wallet(), makeV4R2Wallet()]);
    await identityStore.bindWallet('5501', captain.address, nowSec);
    await identityStore.bindWallet('5502', member.address, nowSec);
    await identityStore.bindWallet('5503', captain2.address, nowSec);

    const hCap = await proveWalletSession(route, captain, { nowSec });
    const hMem = await proveWalletSession(route, member, { nowSec });
    const hCap2 = await proveWalletSession(route, captain2, { nowSec });

    // 2. startapp 邀请归因：跨钱包别名自邀拦截、首次有效归因锁定、互邀环路拦截
    // 5501 尝试用自己的 TG ID 或自己已绑定的钱包 EQ_CAP_P5 自邀 -> bound 为 null, referrerId 为 null
    const selfTry1 = await route({ method: 'POST', pathname: '/api/referral/attribution', headers: hCap, body: { startapp: 'invite_5501' }, nowSec });
    assert.equal(selfTry1.body.data.bound, null, label);
    assert.equal(selfTry1.body.data.referrerId, null);

    const selfTry2 = await route({ method: 'POST', pathname: '/api/referral/attribution', headers: hCap, body: { referrerId: captain.address }, nowSec });
    assert.equal(selfTry2.body.data.bound, null);
    assert.equal(selfTry2.body.data.referrerId, null);

    // 5502 首次通过 startapp: 'invite_G-P5_5501' 归因到 5501 -> 成功并同步绑定到 5502 及其钱包别名
    const attrOk = await route({ method: 'POST', pathname: '/api/referral/attribution', headers: hMem, body: { startapp: 'invite_G-P5_5501' }, nowSec });
    assert.equal(attrOk.status, 200);
    assert.equal(attrOk.body.data.referrerId, captain.address);
    assert.equal(attrOk.body.data.parsed.teamId, 'G-P5');

    // 5502 再次点击 5503 的邀请链接 -> 保持首次归因 5501 不变
    const attrSecond = await route({ method: 'POST', pathname: '/api/referral/attribution', headers: hMem, body: { startapp: 'invite_5503' }, nowSec });
    assert.equal(attrSecond.body.data.referrerId, captain.address);

    // 5501 尝试反向归因给 5502 -> 防环路拦截，bound 为 null, referrerId 保持 null
    const mutualTry = await route({ method: 'POST', pathname: '/api/referral/attribution', headers: hCap, body: { startapp: 'invite_5502' }, nowSec });
    assert.equal(mutualTry.body.data.bound, null);
    assert.equal(mutualTry.body.data.referrerId, null);

    // 3. 商会 TG 群绑定与真实权限核验
    // 会长 5501 提交 @warm_paper_guild -> 初始状态必须为 verifying（绝不直接 bound）
    const bindInit = await route({
      method: 'POST',
      pathname: '/api/team/bind-tg',
      headers: hCap,
      body: { teamId: 'G-P5', name: '暖棉纸冒险团', tgGroupHandle: '@warm_paper_guild' },
      nowSec,
    });
    assert.equal(bindInit.status, 200);
    assert.equal(bindInit.body.data.bindStatus, 'verifying');

    // 普通成员 5502 尝试触发核验 -> 403 NOT_CAPTAIN
    await route({ method: 'POST', pathname: '/api/team/join', headers: hMem, body: { teamId: 'G-P5' }, nowSec });
    const memVerify = await route({ method: 'POST', pathname: '/api/team/verify-tg', headers: hMem, body: { teamId: 'G-P5' }, nowSec });
    assert.equal(memVerify.status, 403);
    assert.equal(memVerify.body.error.code, 'NOT_CAPTAIN');

    // 场景 A：Bot 尚未进群 -> 400 BOT_NOT_IN_GROUP，状态仍为 verifying
    mockTgState.botInGroup = false;
    const botMissingRes = await route({ method: 'POST', pathname: '/api/team/verify-tg', headers: hCap, body: { teamId: 'G-P5' }, nowSec });
    assert.equal(botMissingRes.status, 400);
    assert.equal(botMissingRes.body.error.code, 'BOT_NOT_IN_GROUP');

    // 场景 B：Bot 在群内，但会长在群内不是管理员 -> 400 NOT_GROUP_ADMIN
    mockTgState.botInGroup = true;
    mockTgState.operatorIsAdmin = false;
    const notAdminRes = await route({ method: 'POST', pathname: '/api/team/verify-tg', headers: hCap, body: { teamId: 'G-P5' }, nowSec });
    assert.equal(notAdminRes.status, 400);
    assert.equal(notAdminRes.body.error.code, 'NOT_GROUP_ADMIN');

    // 场景 C：Bot 在群内且会长是管理员 -> 核验通过，转为 bound
    mockTgState.operatorIsAdmin = true;
    const verifyOk = await route({ method: 'POST', pathname: '/api/team/verify-tg', headers: hCap, body: { teamId: 'G-P5' }, nowSec });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.body.data.bindStatus, 'bound');
    assert.equal(verifyOk.body.data.tgChatId, '-100555666777');

    // 场景 D：另一商会 G-OTHER 尝试冒用同一个 Telegram 群 (-100555666777) -> 400 GROUP_ALREADY_BOUND
    await route({
      method: 'POST',
      pathname: '/api/team/bind-tg',
      headers: hCap2,
      body: { teamId: 'G-OTHER', name: '冒用测试商会', tgGroupHandle: '@warm_paper_guild' },
      nowSec,
    });
    const hijackTry = await route({ method: 'POST', pathname: '/api/team/verify-tg', headers: hCap2, body: { teamId: 'G-OTHER' }, nowSec });
    assert.equal(hijackTry.status, 400);
    assert.equal(hijackTry.body.error.code, 'GROUP_ALREADY_BOUND');

    // 场景 E：已绑定群后续 Bot 被移出群或会长失去管理员权限 -> 重新核验将已绑定状态自动降级为 expired
    mockTgState.botInGroup = false;
    const lostPermRes = await route({ method: 'POST', pathname: '/api/team/verify-tg', headers: hCap, body: { teamId: 'G-P5' }, nowSec: nowSec + 60 });
    assert.equal(lostPermRes.status, 400);
    const teamAfterLost = await route({ method: 'GET', pathname: `/api/team/${encodeURIComponent(captain.address)}`, headers: hCap, nowSec: nowSec + 61 });
    assert.equal(teamAfterLost.body.data.bindStatus, 'expired');
  };

  await runSuite('memory', async () => ({
    socialStore: new SocialStore(),
    identityStore: new MemoryIdentityStore(),
  }));

  await runSuite('d1-sqlite', async () => {
    const db = createSqliteD1(MIGRATIONS);
    return {
      socialStore: new D1SocialStore({ db }),
      identityStore: new D1IdentityStore({ db }),
    };
  });

  const mf = await createMiniflareD1();
  if (mf) {
    MF_DISPOSE.push(mf.dispose);
    await runSuite('d1-miniflare', async () => ({
      socialStore: new D1SocialStore({ db: mf.db }),
      identityStore: new D1IdentityStore({ db: mf.db }),
    }));
  }
});

// ---------------------------------------------------------------------------
// Knife 3: Telegram Squad Broadcast Bot + D1 Deduplication (0007) + >= 50 GRAM Pure Exchange Whale Alert
// ---------------------------------------------------------------------------
await test('Knife 3: TG squad broadcaster (disabled by default, bound-only targets, short startapp <=64B, D1 dedup, 4 climax events, whale >=50 GRAM only, non-blocking on API failure)', async () => {
  // 1. 短 ID startapp 深链绝不超 Telegram 64 字节上限
  const linkShort = buildTeamDeepLink({ botHandle: 'A9Bot', teamId: 'TM-0001', captainTgUserId: '880123456' });
  assert.ok(linkShort.includes('startapp=invite_TM-0001_880123456'));
  const startParamVal = new URL(linkShort).searchParams.get('startapp');
  assert.ok(startParamVal.length <= 64);
  assert.deepEqual(parseStartAppParam(startParamVal), {
    raw: 'invite_TM-0001_880123456',
    kind: 'invite',
    teamId: 'TM-0001',
    targetId: 'TM-0001',
    referrerId: '880123456',
  });
  const longTeamId = 'TEAM-' + 'X'.repeat(32);
  const longCaptainId = '12345678901234567890';
  const longLink = buildTeamDeepLink({ botHandle: 'A9Bot', teamId: longTeamId, captainTgUserId: longCaptainId });
  const compactParam = new URL(longLink).searchParams.get('startapp');
  assert.ok(compactParam.length <= 64);
  assert.equal(parseStartAppParam(compactParam).teamId, longTeamId);
  assert.equal(parseStartAppParam(compactParam).referrerId, longCaptainId);
  assert.deepEqual(parseStartAppParam('invite_TM-LEGACY'), {
    raw: 'invite_TM-LEGACY', kind: 'invite', teamId: 'TM-LEGACY', targetId: 'TM-LEGACY', referrerId: null,
  });

  const runSuite = async (label, makeDeps) => {
    const sentCalls = [];
    let failTelegramApi = false;
    const mockFetch = async (url, opts) => {
      if (failTelegramApi) throw new Error('TG_NETWORK_TIMEOUT');
      const body = JSON.parse(opts.body);
      sentCalls.push({ url, body });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: sentCalls.length } }) };
    };

    const { socialStore, identityStore, dedupLog, makePresale } = await makeDeps();
    const nowSec = 1_760_300_000;
    await identityStore.bindWallet('7701', 'EQ_CAP_BOUND', nowSec);
    await identityStore.bindWallet('7702', '0:' + '62'.repeat(32), nowSec);
    await identityStore.bindWallet('7703', 'EQ_CAP_UNVERIFIED', nowSec);

    // 建 2 个战队：TM-BOUND（四重核验通过 bound）与 TM-VERIFYING（未核验 verifying）
    await socialStore.createOrBindTeamGroup({ teamId: 'TM-BOUND', name: '金箔战队', captainWallet: 'EQ_CAP_BOUND', tgGroupHandle: '@bound_guild' }, nowSec);
    await socialStore.verifyTeamGroupBinding({
      teamId: 'TM-BOUND',
      captainWallet: 'EQ_CAP_BOUND',
      telegramUserId: '7701',
      telegramVerifier: async () => ({ botInGroup: true, operatorIsAdmin: true, chatId: '-100888999', groupHandle: '@bound_guild' }),
    }, nowSec);
    await socialStore.joinTeam({ teamId: 'TM-BOUND', walletAddress: '0:' + '62'.repeat(32) }, nowSec);

    await socialStore.createOrBindTeamGroup({ teamId: 'TM-VERIFYING', name: '待核验战队', captainWallet: 'EQ_CAP_UNVERIFIED', tgGroupHandle: '@unverified_guild' }, nowSec);

    // 默认关闭开关（enabled: false）时绝不发送任何网络请求
    const disabledBot = new TelegramBroadcaster({
      enabled: false,
      botToken: TEST_BOT_TOKEN,
      socialStore,
      identityStore,
      dedupLog,
      fetchImpl: mockFetch,
      delayMs: 0,
    });
    const offRes = await disabledBot.broadcastRoundOpen({ roundId: 1, round: { status: 1, stakeCloseAt: nowSec + 3600 }, nowSec });
    assert.equal(offRes.skipped, true, label);
    assert.equal(sentCalls.length, 0);

    // 开启播报器
    const bot = new TelegramBroadcaster({
      enabled: true,
      botToken: TEST_BOT_TOKEN,
      botHandle: 'A9Bot',
      publicOrigin: 'https://a9.example',
      officialChannelId: '-100111222',
      whaleMinGram: 50,
      socialStore,
      identityStore,
      dedupLog,
      fetchImpl: mockFetch,
      delayMs: 0,
      logger: { error() {} },
    });

    // 事件 ①：新轮开启（2.0x 早鸟），仅发给 bound 群 (-100888999) + 官方频道 (-100111222)，绝不发给 verifying 群
    const open1 = await bot.processRoundSnapshot({
      roundId: 3,
      round: { status: 1, stakeCloseAt: nowSec + 43200, targetPriceUsdE8: '18500000', rewardBudgetRaw: '700000000000000000' },
      nowSec,
    });
    assert.equal(open1[0].sentCount, 2);
    assert.equal(sentCalls.length, 2);
    const guildMsg = sentCalls.find((c) => c.body.chat_id === '-100888999');
    assert.ok(guildMsg.body.reply_markup.inline_keyboard[0][0].url.includes('startapp=invite_TM-BOUND_7701'));

    // 多实例重复巡检同一轮次 -> D1 去重表直接拦截，sentCalls 不增加
    const bot2 = new TelegramBroadcaster({
      enabled: true,
      botToken: TEST_BOT_TOKEN,
      botHandle: 'A9Bot',
      publicOrigin: 'https://a9.example',
      officialChannelId: '-100111222',
      socialStore,
      identityStore,
      dedupLog,
      fetchImpl: mockFetch,
      delayMs: 0,
    });
    const openDup = await bot2.processRoundSnapshot({
      roundId: 3,
      round: { status: 1, stakeCloseAt: nowSec + 43200, targetPriceUsdE8: '18500000', rewardBudgetRaw: '700000000000000000' },
      nowSec: nowSec + 10,
    });
    assert.equal(openDup[0].skipped, true);
    assert.equal(openDup[0].reason, 'DUPLICATE');
    assert.equal(sentCalls.length, 2);

    // 事件 ③：最后 4 小时警报（时间驱动，无实时 K 线也可触发，每轮最多推 1 次）
    const sprintRes = await bot.processRoundSnapshot({
      roundId: 3,
      round: { status: 1, stakeCloseAt: nowSec - 75600, targetPriceUsdE8: '18500000' }, // 距 24H 结束还剩 3 小时 (10800s <= 14400s)
      candles: [],
      nowSec,
      observationSeconds: 86400,
    });
    assert.equal(sprintRes[0].eventKey, 'sprint:3');
    assert.equal(sprintRes[0].sentCount, 2);
    assert.equal(sentCalls.length, 4);

    // 事件 ④：结算战报（未通关销毁 BURN），附带 /c/img/burn/3.png 动态图
    const settleRes = await bot.processRoundSnapshot({
      roundId: 3,
      round: { status: 3, qualifiedCandles: 7, totalStakeRaw: '100000000000', rewardBudgetRaw: '700000000000000000' },
      nowSec: nowSec + 12000,
    });
    assert.equal(settleRes[0].eventKey, 'settle:3');
    assert.equal(settleRes[0].sentCount, 2);
    assert.ok(sentCalls[sentCalls.length - 1].url.endsWith('/sendPhoto'));
    assert.equal(sentCalls[sentCalls.length - 1].body.photo, 'https://a9.example/c/img/burn/3.png');

    // 事件 ②：纯内盘大额兑换确认成交（< 50 GRAM 不推；>= 50 GRAM 仅推买家所属 bound 群；TG 故障绝不阻塞主链路）
    const presale = makePresale(bot);
    // 9.99 GRAM 小单 -> 不推送
    const oSmall = await presale.createOrderIntent('0:' + '62'.repeat(32), '9.99', nowSec);
    await presale.ingestInbound({ txHash: 'tx-small-10', finality: 'finalized', to: HOT, from: '0:' + '62'.repeat(32), valueNano: oSmall.payTonNano, memo: oSmall.memo }, nowSec + 1);
    await presale.queueConfirmedPayouts(nowSec + 2);
    await presale.processPayouts(nowSec + 3, { a9Broadcaster: async () => ({ txHash: 'out-small-10' }), verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
    const countBeforeWhale = sentCalls.length;

    // 99.99 GRAM 大单 (chest_diamond -> 195,000 A9) -> 仅向买家所属战队群 (-100888999) 推 1 条捷报
    const oWhale = await presale.createOrderIntent('0:' + '62'.repeat(32), '99.99', nowSec + 10);
    await presale.ingestInbound({ txHash: 'tx-whale-50', finality: 'finalized', to: HOT, from: '0:' + '62'.repeat(32), valueNano: oWhale.payTonNano, memo: oWhale.memo }, nowSec + 11);
    await presale.queueConfirmedPayouts(nowSec + 12);
    await presale.processPayouts(nowSec + 13, { a9Broadcaster: async () => ({ txHash: 'out-whale-50' }), verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
    assert.equal(sentCalls.length, countBeforeWhale + 1);
    const whaleCall = sentCalls[sentCalls.length - 1];
    assert.equal(whaleCall.body.chat_id, '-100888999');
    assert.ok(whaleCall.body.text.includes('99.99 GRAM'));
    assert.ok(whaleCall.body.text.includes('195,000 A9'));

    // Telegram API 故障时绝不阻塞主链路的 COMPLETED 状态确认
    failTelegramApi = true;
    const oFailPush = await presale.createOrderIntent('0:' + '62'.repeat(32), '99.99', nowSec + 20);
    await presale.ingestInbound({ txHash: 'tx-whale-60', finality: 'finalized', to: HOT, from: '0:' + '62'.repeat(32), valueNano: oFailPush.payTonNano, memo: oFailPush.memo }, nowSec + 21);
    await presale.queueConfirmedPayouts(nowSec + 22);
    await presale.processPayouts(nowSec + 23, { a9Broadcaster: async () => ({ txHash: 'out-whale-60' }), verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
    assert.equal((await presale.getOrder(oFailPush.orderId)).status, PRESALE_STATUS.COMPLETED);
  };

  await runSuite('memory', async () => {
    const socialStore = new SocialStore();
    const identityStore = new MemoryIdentityStore();
    const dedupLog = new MemoryBroadcastLog();
    return {
      socialStore,
      identityStore,
      dedupLog,
      makePresale: (broadcaster) => new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true, socialStore, broadcaster }),
    };
  });

  await runSuite('d1-sqlite', async () => {
    const db = createSqliteD1(MIGRATIONS);
    const socialStore = new D1SocialStore({ db });
    const identityStore = new D1IdentityStore({ db });
    const dedupLog = new D1BroadcastLog({ db });
    return {
      socialStore,
      identityStore,
      dedupLog,
      makePresale: (broadcaster) => new D1PresaleStore({ db, hotWalletAddress: HOT, open: true, socialStore, broadcaster }),
    };
  });

  const mf = await createMiniflareD1(MIGRATIONS);
  if (mf) {
    MF_DISPOSE.push(mf.dispose);
    await runSuite('d1-miniflare', async () => {
      const socialStore = new D1SocialStore({ db: mf.db });
      const identityStore = new D1IdentityStore({ db: mf.db });
      const dedupLog = new D1BroadcastLog({ db: mf.db });
      return {
        socialStore,
        identityStore,
        dedupLog,
        makePresale: (broadcaster) => new D1PresaleStore({ db: mf.db, hotWalletAddress: HOT, open: true, socialStore, broadcaster }),
      };
    });
  }
});

// ---------------------------------------------------------------------------
// Batch 1 (D1 SQLite + Miniflare/workerd): Atomic activateToPromo rollback & same-DB ledger guard
// ---------------------------------------------------------------------------
await test('Batch 1 (SQLite + workerd D1): activateToPromo rejects missing/cross-ledger promo before write and rolls back all 3 tables on last-write failure', async () => {
  const runAtomicSuite = async (label, rawDb) => {
    const hash = new Uint8Array(32).fill(0x44);
    const wBounce = formatTonAddress(0, hash, { bounceable: true, testOnly: false });
    const wRaw = `0:${'44'.repeat(32)}`;
    const promo = new D1PromoStore({ db: rawDb, hotWalletAddress: HOT });
    const memPromo = new PromoHotWalletEngine({ hotWalletAddress: HOT });
    const pred = new D1PredictionEngine({ db: rawDb, defaultPoolA9Raw: '15000000000000000000' });

    await pred.creditPendingBonus('u_b1', '15000000000000000000', 1_100_000);

    // 1) Missing or cross-ledger promo -> fails BEFORE any write; all 3 tables untouched
    await assert.rejects(() => pred.activateToPromo('u_b1', wBounce, null, { qualified: true, nowMs: 1_150_000, activationId: 'b1-no-promo' }), { code: 'PROMO_LEDGER_UNAVAILABLE' }, label);
    await assert.rejects(() => pred.activateToPromo('u_b1', wBounce, memPromo, { qualified: true, nowMs: 1_150_000, activationId: 'b1-cross' }), { code: 'PROMO_LEDGER_UNAVAILABLE' }, label);
    assert.equal((await pred.getUserSummary('u_b1', 1)).pendingActivationRaw, '15000000000000000000', label);
    assert.equal(Number((await rawDb.prepare('SELECT COUNT(*) AS c FROM prediction_activations').first()).c), 0, label);
    assert.equal(Number((await rawDb.prepare('SELECT COUNT(*) AS c FROM promo_balances').first()).c), 0, label);

    // 2) Sabotage the 3rd statement (UPDATE promo_balances) AFTER stmts[0] and stmts[1] execute -> ALL 3 tables roll back
    await promo.creditReward(wRaw, '1000000000000', 900);
    let sabotageOnce = true;
    const flakyDb = {
      prepare: (sql) => rawDb.prepare(sql),
      async batch(stmts) {
        if (sabotageOnce && stmts.length >= 3) {
          sabotageOnce = false;
          return rawDb.batch([stmts[0], stmts[1], rawDb.prepare('UPDATE __nonexistent_b1_crash SET x = 1'), ...stmts.slice(3)]);
        }
        return rawDb.batch(stmts);
      },
    };
    const flakyPred = new D1PredictionEngine({ db: flakyDb, defaultPoolA9Raw: '15000000000000000000' });
    const flakyPromo = new D1PromoStore({ db: flakyDb, hotWalletAddress: HOT });
    await assert.rejects(
      () => flakyPred.activateToPromo('u_b1', wBounce, flakyPromo, { qualified: true, nowMs: 1_200_000, activationId: 'b1-rollback-1' }),
      /__nonexistent_b1_crash|no such table/i,
      label,
    );
    assert.equal((await pred.getUserSummary('u_b1', 1)).pendingActivationRaw, '15000000000000000000', label);
    assert.equal((await pred.getUserSummary('u_b1', 1)).activatedRaw, '0', label);
    assert.equal(Number((await rawDb.prepare('SELECT COUNT(*) AS c FROM prediction_activations WHERE activation_id = ?').bind('b1-rollback-1').first()).c), 0, label);
    assert.equal((await promo.getBalance(wRaw)).claimableRaw, '1000000000000', label);

    // 3) Retry succeeds ONCE and duplicate retry returns idempotent: true with zero extra credit
    const ok1 = await pred.activateToPromo('u_b1', wBounce, promo, { qualified: true, nowMs: 1_205_000, activationId: 'b1-rollback-1' });
    assert.equal(ok1.activatedRaw, '15000000000000000000', label);
    assert.equal(ok1.idempotent, false, label);
    assert.equal((await pred.getUserSummary('u_b1', 1)).pendingActivationRaw, '0', label);
    assert.equal((await promo.getBalance(wBounce)).claimableRaw, '15000001000000000000', label);
    const ok2 = await pred.activateToPromo('u_b1', wBounce, promo, { qualified: true, nowMs: 1_206_000, activationId: 'b1-rollback-1' });
    assert.equal(ok2.idempotent, true, label);
    assert.equal((await promo.getBalance(wBounce)).claimableRaw, '15000001000000000000', label);
  };

  await runAtomicSuite('d1-sqlite', createSqliteD1(MIGRATIONS));
  const mf = await createMiniflareD1(MIGRATIONS);
  if (mf) {
    MF_DISPOSE.push(mf.dispose);
    await runAtomicSuite('d1-miniflare', mf.db);
  }
});

for (const d of MF_DISPOSE) await d();
console.log(`All ${passed} phase-1 P0 security tests passed.`);
