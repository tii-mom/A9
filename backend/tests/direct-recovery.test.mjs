import { buildV15PresaleTx } from '../src/vendor/v15-tx.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { guardedCheckout } from './helpers/direct-checkout.mjs';
import { friendlyWallet, privateClient, reviewAndSend } from '../../packages/pulse/transactions/client.js';
import { reviewOrder } from '../../packages/pulse/transactions/checkout.js';
import { loadPublicData } from '../../packages/pulse/js/public-data.js';

const direct = '/api/presale/direct-intent';
const web = 'https://a9.lat';
const key = 'recovery-ledger-001';
const inventory = {
  HOT_WALLET_LOW_INVENTORY: '1000000000000000', // above bronze, below legendary
  HOT_WALLET_BELOW_HARD_STOP: '999999999999999',
};
const setAvailable = (db, raw) => db.prepare(
  "UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.inventory.presale.a9AvailableRaw',?) WHERE runner_id='isolated'"
).bind(raw).run();

async function login(t, api, origin = web, request = api.transport(origin)) {
  const client = privateClient({ surface: origin === web ? 'web' : 'mini', origin, request });
  t.after(() => client.clear());
  await client.login(api.connect(origin));
  return client;
}

async function snapshot(db) {
  const tables = ['presale_orders', 'presale_order_reservations', 'direct_order_epoch',
    'wallet_payment_intents', 'direct_authorizations', 'presale_inbound_txs', 'presale_payouts'];
  const rows = await db.batch(tables.map(name => db.prepare('SELECT * FROM ' + name)));
  return rows.map(result => result.results);
}

for (const [code, raw] of Object.entries(inventory)) {
  test('D1 ' + code + ' rejects first attempt, but does not prove prior order absent', async t => {
    const api = await guardedCheckout(t, true, false, true);
    const { DB, wallet } = api;
    const body = { walletAddress: wallet, skuId: 'chest_legendary', openMode: 'INSTANT' };
    const transport = api.transport(web);
    let drop = false, action, orderId;
    const client = await login(t, api, web, async (url, opts) => {
      const response = await transport(url, opts);
      if (drop && response.ok && new URL(url, web).pathname === direct) {
        const { data } = await response.json();
        action = data.paymentAction;
        orderId = data.orderId;
        throw Error('Simulated response loss after Worker commit');
      }
      return response;
    });
    await setAvailable(DB, raw);
    const blocked = { code, status: 503 };
    await assert.rejects(client.post(direct, body, key), blocked);
    assert.deepEqual((await snapshot(DB)).map(r => r.length), [0, 0, 0, 0, 0, 0, 0]);

    await setAvailable(DB, '9000000000000000');
    drop = true;
    await assert.rejects(client.post(direct, body, key), { code: 'API_UNAVAILABLE' });
    assert.equal(action, 'START');
    const before = await snapshot(DB);
    assert.deepEqual(before.map(r => r.length), [1, 1, 1, 0, 0, 0, 0]);
    await setAvailable(DB, raw);
    const other = await login(t, api);
    await assert.rejects(other.post(direct, body, key), blocked);
    const read = { ...body, recoverOnly: true };
    const restored = await other.post(direct, read, key);
    assert.equal(restored.orderId, orderId);
    assert.equal(restored.paymentAction, 'RECOVER');
    assert.equal(restored.paymentAvailable, false);
    assert.equal(Object.hasOwn(restored, 'startProof'), false);
    await assert.rejects(other.post(direct, read, 'missing-original'), { code: 'ORDER_NOT_FOUND', status: 404 });
    await assert.rejects(other.post(direct, { ...read, skuId: 'chest_bronze' }, key), /IDEMPOTENCY_CONFLICT/);
    assert.deepEqual(await snapshot(DB), before);
  });
}

test('D1 hard stop keeps authentication, enrollment and all creation/signing gates', async t => {
  const api = await guardedCheckout(t, true, false, true);
  const { DB, env, wallet } = api;
  const client = await login(t, api);
  const body = { walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
  const read = { ...body, recoverOnly: true };
  const hardStop = { status: 503, code: 'HOT_WALLET_BELOW_HARD_STOP' };
  await setAvailable(DB, inventory.HOT_WALLET_LOW_INVENTORY);
  const order = await client.post(direct, body, key);
  assert.equal(order.paymentAction, 'START');
  const before = await snapshot(DB);
  await setAvailable(DB, inventory.HOT_WALLET_BELOW_HARD_STOP);
  for (const value of [false, 1, 'true', null, {}]) {
    await assert.rejects(client.post(direct, { ...body, recoverOnly: value }, key), hardStop);
  }
  await assert.rejects(client.post('/api/presale/intent', read, 'old-checkout'), hardStop);
  await assert.rejects(client.post('/api/wallet/signing-review',
    { action: 'presale', refId: order.orderId, recoverOnly: true }), hardStop);
  await assert.rejects(client.get('/api/presale/delivery/' + order.orderId + '?review=1'), hardStop);
  await assert.rejects(client.post(direct, { ...read, tonAmount: '1' }, key), /INVALID_DIRECT_INTENT/);
  await assert.rejects(client.post(direct, read, 'bad'), /INVALID_DIRECT_INTENT/);
  await assert.rejects(client.post(direct, { ...read, walletAddress: '0:' + 'a'.repeat(64) }, key), /FORBIDDEN/);
  const anonymous = await api.transport(web)(direct, { method: 'POST', body: JSON.stringify(read),
    headers: { 'content-type': 'application/json', 'x-idempotency-key': key } });
  assert.equal(anonymous.status, 401);
  env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '1';
  const mini = await login(t, api, 'https://app.a9.lat');
  await assert.rejects(mini.post(direct, read, key), /CHECKOUT_CHANNEL_CLOSED/);
  env.A9_PILOT_MODE = 'allowlist';
  env.A9_PILOT_ALLOWLIST_WALLETS = '0:' + 'a'.repeat(64);
  await assert.rejects(client.post(direct, read, key), /PILOT_ACCESS_DENIED/);
  env.A9_PILOT_ALLOWLIST_WALLETS = wallet;
  env.A9_WEB_CHECKOUT_APPROVED = '0';
  await assert.rejects(client.post(direct, read, key), /CHECKOUT_CHANNEL_CLOSED/);
  env.A9_WEB_CHECKOUT_APPROVED = '1';
  env.A9_DIRECT_V1 = '0';
  await assert.rejects(client.post(direct, read, key), /CHECKOUT_CHANNEL_CLOSED/);
  assert.equal((await client.get('/api/presale/delivery/' + order.orderId)).status, 'PENDING_PAYMENT');
  assert.deepEqual(await snapshot(DB), before);
});

// Independent frozen fixed-2x examples. Prices include each order's delivery fee.
const receipts = [
  ['bronze', '1050000000', '1500000000000', { T2: 3 }],
  ['silver', '5050000000', '8000000000000', { T3: 1, T2: 6 }],
  ['gold', '10050000000', '17500000000000', { T3: 3, T2: 5 }],
  ['platinum', '20050000000', '37000000000000', { T3: 7, T2: 4 }],
  ['diamond', '100050000000', '195000000000000', { T4: 3, T3: 9 }],
  ['legendary', '500060000000', '1025000000000000', { T4: 20, T3: 5 }],
];
for (const [name, price, raw, counts] of receipts) {
  test('V3 ' + name + ' one authorization, then drain in-flight order with checkout disabled', async t => {
    // The payout daemon uses the same isolated on-disk SQLite ledger as the Worker.
    const api = await guardedCheckout(t, false, false, true);
    const { DB, wallet } = api;
    const request = api.transport(web);
    t.mock.method(globalThis, 'fetch', request);
    const client = await login(t, api, web, request);
    const { config, skus } = await loadPublicData({ expectedNetwork: 'mainnet' });
    const body = { walletAddress: wallet, skuId: 'chest_' + name, openMode: 'INSTANT' };
    const sku = skus.find(item => item.skuId === body.skuId);
    const order = await client.post(direct, body, key);
    assert.equal(order.paymentAction, 'START');
    assert.equal(order.checkoutQuoteVersion, 3);
    assert.equal(order.payTonNano, price);
    assert.equal(order.totalA9Raw, raw);
    const replay = await client.post(direct, body, key);
    assert.equal(replay.paymentAction, 'RECOVER');
    assert.equal(replay.orderId, order.orderId);
    assert.equal(replay.paymentAvailable, false);
    assert.equal(replay.startProof, undefined);
    const intent = await reviewOrder({ order, client, wallet, t: (_, en) => en, sku, config }).prepare();
    intent.startProof = order.startProof;
    let sends = 0;
    const args = { client, wallet, current: () => api.account, intent, strictReview: true, send: async tx => {
      assert.equal(tx.from, wallet);
      assert.equal(tx.network, '-239');
      assert.equal(tx.messages.length, 1);
      assert.equal(tx.messages[0].address, friendlyWallet(api.env.A9_TEAM_WALLET_ADDRESS));
      assert.equal(tx.messages[0].amount, price);
      assert.ok(!JSON.stringify(tx).includes(order.startProof));
      sends++;
      return { boc: 'isolated' };
    } };
    await reviewAndSend(args);
    await assert.rejects(reviewAndSend(args), /SIGNING_ORDER_RECHECK_REQUIRED/);
    assert.equal(sends, 1);
    await DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
    api.env.A9_DIRECT_V1 = '0';
    await assert.rejects(client.post(direct, body, 'after-disable'), /CHECKOUT_CHANNEL_CLOSED/);
    const delivery = '/api/presale/delivery/' + order.orderId;
    const pending = await client.get(delivery);
    assert.equal(pending.status, 'PENDING_PAYMENT');
    assert.equal(pending.paymentAvailable, false);
    assert.equal(pending.directClosed, false);
    await api.settle(order);
    const done = await client.get(delivery);
    assert.equal(done.status, 'COMPLETED');
    assert.equal(done.directClosed, false);
    assert.equal(done.inboundTxHash, 'bc'.repeat(32));
    assert.equal(done.payoutTxHash, 'de'.repeat(32));
    assert.equal(done.totalA9Raw, raw);
    assert.equal(done.cardQuotaA9Raw, String(2n * BigInt(raw)));
    assert.equal(done.cardDeliveryStatus, 'DONE');
    const tiers = Object.entries(counts).flatMap(([tier, n]) => Array(n).fill(tier)).sort();
    assert.deepEqual(done.issuedCards.map(c => c.tier).sort(), tiers);
    const cards = (await client.get('/api/cards/mine')).cards;
    assert.deepEqual(cards.map(c => c.tier).sort(), tiers);
    assert.equal(new Set(cards.map(c => c.cardId)).size, tiers.length);
    assert.deepEqual(await client.get(delivery), done);
    assert.deepEqual((await snapshot(DB)).map(r => r.length), [1, 1, 1, 1, 1, 1, 1]);
    assert.equal((await DB.prepare('SELECT count(*) n FROM direct_receipts').first()).n, 1);
  });
}

test('direct session comparison is per-nonce, per-login, web only, never a login credential', async t => {
  const api=await guardedCheckout(t,true,false,true);
  const a=await login(t,api), b=await login(t,api), mini=await login(t,api,'https://app.a9.lat');
  const nonce='7'.repeat(32), path='/api/auth/session?directCheck='+nonce;
  const value=async(client,path)=> (await client.get(path)).directSessionCheck;
  const first=await value(a,path);
  assert.match(first,/^[a-f0-9]{64}$/);
  assert.equal(await value(a,path),first);
  assert.notEqual(await value(b,path),first);
  assert.notEqual(await value(a,path.replace(nonce,'8'.repeat(32))),first);
  for(const id of ['/api/auth/session',path+'0']) assert.equal(await value(a,id),undefined);
  assert.equal(await value(mini,path),undefined);
  const res=await api.http('https://api.a9.lat/api/auth/session',{method:'GET',headers:{origin:web,authorization:'Bearer '+first}});
  assert.notEqual((await res.json()).data?.authenticated,true);
});

for (const d1 of [false, true]) {
  test('R1 recover permits only authenticated, read-only V3 replay while new checkout is off, D1=' + d1, async t => {
    // A loaded Miniflare suite can outlive the original active-round block.
    // Serve successive simulated blocks while retaining the real age checks.
    const api = await guardedCheckout(t, d1, false, true,
      d1 ? {simulatedBlockTime:()=>Math.floor(Date.now()/1000)} : {});
    const { DB, env, wallet } = api;
    const owner = await login(t, api);
    const body = { walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
    const read = { ...body, recoverOnly: true };
    const closed = { code: 'CHECKOUT_CHANNEL_CLOSED', status: 403 };
    const original = await owner.post(direct, body, key);
    assert.equal(original.paymentAction, 'START');
    const before = await snapshot(DB);
    const second = await login(t, api);
    env.A9_DIRECT_V1 = 'recover';
    const lookup = () => second.post(direct, read, key);
    const check = result => {
      assert.equal(result.orderId, original.orderId);
      assert.equal(result.paymentAction, 'RECOVER');
      assert.equal(result.paymentAvailable, false);
      assert.equal(result.directClosed, false);
      assert.equal(result.checkoutQuoteVersion, 3);
      for (const field of ['startProof','sessionHash','directSessionCheck','reviewBound'])
        assert.equal(Object.hasOwn(result, field), false);
    };
    for (const result of await Promise.all([owner.post(direct, read, key), lookup(), lookup()])) check(result);
    await assert.rejects(owner.post(direct, body, key), closed);
    await assert.rejects(owner.post(direct, body, 'r1-not-an-order'), closed);
    for (const value of [false, 1, 'true', null, {}])
      await assert.rejects(owner.post(direct, { ...body, recoverOnly: value }, key), closed);
    await assert.rejects(owner.post(direct, { ...read, startProof: original.startProof }, key), /INVALID_DIRECT_INTENT/);
    await assert.rejects(owner.post(direct, { ...read, skuId: 'chest_gold' }, key), /IDEMPOTENCY_CONFLICT/);
    await assert.rejects(owner.post(direct, { ...read, walletAddress: '0:' + 'a'.repeat(64) }, key), /FORBIDDEN/);
    const anonymous = await api.transport(web)(direct, { method: 'POST', body: JSON.stringify(read),
      headers: { 'content-type': 'application/json', 'x-idempotency-key': key } });
    assert.equal(anonymous.status, 401);
    const delivery = '/api/presale/delivery/' + original.orderId;
    assert.equal((await second.get(delivery)).orderId, original.orderId);
    assert.equal((await owner.get(delivery + '?review=1')).reviewBound, false);
    await assert.rejects(owner.post('/api/wallet/signing-review', {
      action: 'presale', refId: original.orderId, queryId: '0', startProof: original.startProof,
      transaction: buildV15PresaleTx({ payTo: friendlyWallet(original.payTo), tonNano: original.payTonNano,
        memo: original.memo, network: 'mainnet', expiresAt: original.expiresAt }),
    }), /SIGNING_INTENT_INVALID/);
    assert.equal((await owner.get('/api/auth/session?directCheck=' + 'a'.repeat(32))).directSessionCheck, undefined);
    assert.deepEqual(await snapshot(DB), before);
    // A ledger stop prevents stale writers. No authorizations or orders can be reissued.
    await DB.prepare('UPDATE direct_control SET enabled=0, epoch=epoch+1').run();
    await setAvailable(DB, inventory.HOT_WALLET_BELOW_HARD_STOP);
    check(await lookup());
    await assert.rejects(second.post(direct, read, 'r1-not-an-order'), { code: 'ORDER_NOT_FOUND', status: 404 });
    env.A9_WEB_CHECKOUT_APPROVED = '0';
    await assert.rejects(lookup(), closed);
    env.A9_WEB_CHECKOUT_APPROVED = '1';
    env.A9_DIRECT_V1 = '0';
    assert.equal((await second.get(delivery)).orderId, original.orderId);
    assert.deepEqual(await snapshot(DB), before);
  });
}

test('R1 an empty key lookup is not a tombstone: a delayed creation still resolves exactly once', async t => {
  const api = await guardedCheckout(t, true, false, true);
  const client = await login(t, api);
  const body = { walletAddress: api.wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
  const lookup = () => client.post(direct, { ...body, recoverOnly:true }, key);
  await assert.rejects(lookup(), { code: 'ORDER_NOT_FOUND', status: 404 });
  assert.deepEqual((await snapshot(api.DB)).map(r => r.length), [0, 0, 0, 0, 0, 0, 0]);
  const original = await client.post(direct, body, key);
  api.env.A9_DIRECT_V1 = 'recover';
  const before = await snapshot(api.DB);
  const recovered = await lookup();
  assert.equal(recovered.orderId, original.orderId);
  assert.equal(recovered.paymentAction, 'RECOVER');
  assert.equal(recovered.paymentAvailable, false);
  assert.equal(Object.hasOwn(recovered, 'startProof'), false);
  assert.deepEqual(await snapshot(api.DB), before);
});

test('R1 lookup fails closed outside the exact Web recovery policy', async t => {
  const api = await guardedCheckout(t, false, false, true);
  const { DB, env, wallet } = api;
  const owner = await login(t, api);
  const body = { walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
  const read = { ...body, recoverOnly: true };
  const closed = { code: 'CHECKOUT_CHANNEL_CLOSED', status: 403 };
  await owner.post(direct, body, key);
  const before = await snapshot(DB);
  for (const value of ['0', undefined, 'RECOVER', 'recover ', true]) {
    env.A9_DIRECT_V1 = value;
    await assert.rejects(owner.post(direct, read, key), closed);
  }
  env.A9_DIRECT_V1 = 'recover';
  env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '1';
  const mini = await login(t, api, 'https://app.a9.lat');
  await assert.rejects(mini.post(direct, read, key), closed);
  env.A9_PILOT_MODE = 'allowlist';
  env.A9_PILOT_ALLOWLIST_WALLETS = '0:' + 'a'.repeat(64);
  await assert.rejects(owner.post(direct, read, key), /PILOT_ACCESS_DENIED/);
  assert.deepEqual(await snapshot(DB), before);
});

test('V1 intermediate delivery read compares only a matching authenticated Web session', async t => {
  const api = await guardedCheckout(t,true,false,true);
  const a = await login(t,api), b = await login(t,api);
  const order = await a.post(direct,{walletAddress:api.wallet,skuId:'chest_bronze',openMode:'INSTANT'},key);
  const path = '/api/presale/delivery/'+order.orderId;
  const nonce = '4'.repeat(32), query = '?directCheck='+nonce;
  const {directSessionCheck: tag} = await a.get('/api/auth/session'+query);
  assert.match(tag,/^[a-f0-9]{64}$/);
  const before = await snapshot(api.DB);
  const receipt = await a.get(path+query);
  assert.equal(receipt.directSessionCheck,tag);
  assert.equal(receipt.paymentAvailable,false);
  for (const field of ['sessionHash','startProof','paymentAction','reviewBound']) assert.ok(!(field in receipt));
  const other = await b.get(path+query);
  assert.notEqual(other.directSessionCheck,tag);
  for (const suffix of ['',query+'a',query+'&review=1','?directCheck=none']) {
    assert.equal((await a.get(path+suffix)).directSessionCheck,undefined);
  }
  api.env.A9_DIRECT_V1='recover';
  assert.equal((await a.get(path+query)).directSessionCheck,undefined);
  assert.deepEqual(await snapshot(api.DB),before);
});
