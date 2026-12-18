import test from 'node:test';
import assert from 'node:assert/strict';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { handleChestPresaleRoutes } from '../src/routes/chest-presale-routes.mjs';
import { handleSocialPredictionRoutes } from '../src/routes/social-prediction-routes.mjs';
import { WalletSessions } from '../src/wallet-sessions.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { createApiRouter } from '../src/api.mjs';
import { D1PresaleStore, D1SocialStore } from '../src/d1-growth-store.mjs';
import { createMigratedSqliteD1, makeV4R2Wallet, proveWalletSession, TEST_APP_ORIGIN } from './helpers/test-env.mjs';
import { SocialStore } from '../src/social-store.mjs';
import { normalizeTonAddress } from '../src/ton-address.mjs';

const now = 1700000000;
const address = n => '0:' + n.repeat(64);
const buyer = address('1'), first = address('2'), second = address('3');
const key = 'fixture-order-key';
const skuId = 'chest_bronze';

async function fixture(t) {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const walletSessions = new WalletSessions();
  const socialStore = new SocialStore();
  const presaleEngine = new PresaleHotWalletEngine({ hotWalletAddress:address('5'),open:true });
  const identity = wallet => ({walletKey:wallet,walletAddress:wallet,accountId:wallet,network:'-3'});
  const code = wallet => walletSessions.referralCode(identity(wallet),'-3',now);
  const firstCode = await code(first), secondCode = await code(second);
  assert.match(firstCode,/^[A-Z2-9]{6}$/);
  const resolveReferrer = async (ref, chain) =>
    (await walletSessions.resolveReferralCode(String(ref || '').toUpperCase(),chain)) || normalizeTonAddress(ref);
  const base = { env:{}, method:'POST', browserOrigin:'https://offline.invalid',
    ok:data=>data,err:code=>{throw Error(code);},resolveReferrer,walletSessions,socialStore };
  const bind = ref => handleSocialPredictionRoutes({ ...base,pathname:'/api/referral/attribution',
    body:{ref},nowSec:now+1,auth:{wallet:async()=>identity(buyer)} });
  let checks = 0;
  const buy = (body = {}, when = now, orderKey = key, wallet = buyer) => handleChestPresaleRoutes({
    ...base,pathname:'/api/presale/intent',nowSec:when,body:{skuId,...body},presaleEngine,
    walletAccount:async()=>({identity:identity(wallet),walletAddress:wallet}),pilotAllows:()=>true,
    extractHeader:()=>orderKey,checkRunnerHeartbeatGate:async()=>{checks++;return {ok:true};},
    resolveRequestedChestSku:()=>null,
  });
  return { buy,bind,firstCode,secondCode,checks:()=>checks,presaleEngine,socialStore };
}

test('an uninvited order keeps its original attribution and reservation through a later six-character binding',async t=>{
  const f = await fixture(t);
  const initial = await f.buy();
  assert.equal(initial.referrerId,null);
  const reservation = await f.presaleEngine.getOrderReservation(initial.orderId);
  const quota = await f.presaleEngine.getQuota(buyer,now);
  await f.bind(f.firstCode);
  assert.equal(f.socialStore.getReferrer(buyer),first);
  for (const body of [{},{referrerId:''},{referrerId:null}]) {
    const retry = await f.buy(body,now+2);
    assert.equal(retry.orderId,initial.orderId);
    assert.equal(retry.referrerId,null);
    assert.equal(retry.memo,initial.memo);
  }
  assert.equal(f.checks(),1);
  assert.equal((await f.presaleEngine.getOrder(initial.orderId)).referrerId,null);
  assert.deepEqual(await f.presaleEngine.getOrderReservation(initial.orderId),reservation);
  assert.deepEqual(await f.presaleEngine.getQuota(buyer,now+2),quota);
  const fresh = await f.buy({},now+3,'fixture-new-order-key');
  assert.notEqual(fresh.orderId,initial.orderId);
  assert.equal(fresh.referrerId,first);
});

test('a later binding never permits a changed explicit referrer, SKU, price or opening mode on the original key',async t=>{
  const f = await fixture(t);
  await f.buy();
  await f.bind(f.firstCode);
  for (const patch of [
    {referrerId:f.firstCode},{referrerId:f.secondCode},{skuId:'chest_silver'},
    {tonAmount:'4.99'},{gramAmount:'bad'},{openMode:'BOOST'},
  ]) await assert.rejects(f.buy(patch,now+2),{code:'IDEMPOTENCY_CONFLICT'});
  assert.equal(f.checks(),1);
  const other = await f.buy({},now+2,key,address('4'));
  assert.equal(other.walletAddress,address('4'));
  assert.equal(other.referrerId,null);
});

test('an attributed order keeps its inviter on an exact retry and rejects conflicting referral values',async t=>{
  const f = await fixture(t);
  const initial = await f.buy({referrerId:f.firstCode});
  assert.equal(initial.referrerId,first);
  const same = await f.buy({referrerId:f.firstCode},now+2);
  assert.equal(same.orderId,initial.orderId);
  assert.equal(same.referrerId,first);
  await assert.rejects(f.presaleEngine.getIdempotentOrder(buyer,{skuId,idempotencyKey:key,referrerId:second}),
    {code:'IDEMPOTENCY_CONFLICT'});
  assert.equal(f.checks(),1);
});

test('D1 router recovers the original order after restart, only the next order gets the new referral', async () => {
  const db = await createMigratedSqliteD1();
  const env = { A9_PUBLIC_ORIGIN:TEST_APP_ORIGIN, A9_NETWORK:'testnet', A9_PILOT_MODE:'public' };
  const router = () => createApiRouter({
    env, identityStore:new D1IdentityStore({db}), socialStore:new D1SocialStore({db}),
    presaleEngine:new D1PresaleStore({db,network:'testnet',hotWalletAddress:address('5'),open:true}),
  });
  const wallet = await makeV4R2Wallet();
  const headers = await proveWalletSession(router(),wallet,{nowSec:now});
  const code = await new WalletSessions(db).referralCode({walletKey:first,walletAddress:first},'-3',now);
  const buy = (orderKey, at, extra = {}) => router()({
    method:'POST', pathname:'/api/presale/intent', headers:{...headers,'x-idempotency-key':orderKey},
    body:{skuId,...extra}, nowSec:at,
  });
  const initial = await buy(key,now);
  assert.equal(initial.status,200);
  const binding = await router()({
    method:'POST', pathname:'/api/referral/attribution', headers, body:{ref:code}, nowSec:now+1,
  });
  assert.equal(binding.body.data.referrerId,first);
  const retry = await buy(key,now+2);
  assert.equal(retry.status,200);
  assert.equal(retry.body.data.orderId,initial.body.data.orderId);
  assert.equal(retry.body.data.referrerId,null);
  assert.equal((await buy(key,now+3,{referrerId:code})).status,409);
  const next = await buy('second-order-key',now+4);
  assert.equal(next.body.data.referrerId,first);
  assert.deepEqual((await db.prepare('SELECT referrer_id FROM presale_orders ORDER BY created_at').all()).results,
    [{referrer_id:null},{referrer_id:first}]);
});
