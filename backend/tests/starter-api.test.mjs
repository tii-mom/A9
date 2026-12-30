import {test} from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {migrateClosed} from '../db/business/migrate.mjs';
import {BLIND_CHEST_VERSION} from '../src/paid-chest-rewards.mjs';
import {TonCenterClient} from '../src/toncenter.mjs';
import {privateClient as web} from '../../packages/pulse/transactions/client.js';
import {privateClient as mini} from '../../packages/pulse/transactions/client-mini.js';

for (const workerd of [false,true]) test('Web and Mini clients, isolated A9 Worker and 0013 '+(workerd?'Miniflare D1':'SQLite'),async t=>{
  const h=await guardedCheckout(t,workerd,false,true,{chestRewardVersion:BLIND_CHEST_VERSION});
  const {DB,env,wallet}=h;
  const run=q=>DB.prepare(q).run();
  const one=q=>DB.prepare(q).first();
  await run('UPDATE direct_control SET enabled=0');
  await run('UPDATE runner_leases SET lease_until=1');
  await migrateClosed(DB,'mainnet');
  Object.assign(env,{A9_BUSINESS_VERSION:'S53-v1',A9_T9_INTAKE:'0',A9_STARTER_BALANCE:'wallet-v1',
    A9_CARD_MARKET_ENABLED:'1',A9_TELEGRAM_GRAM_CHECKOUT_APPROVED:'1',A9_PILOT_MODE:'public',A9_ORDINARY_ORDER_GUARD:'1'});
  await run('UPDATE p0_market SET active=1');
  let amount='99999999999',n=0;
  t.mock.method(TonCenterClient.prototype,'fetchStarterBalance',async (m,w)=>{
    assert.equal(m,env.A9_JETTON_MASTER_ADDRESS);assert.equal(w,wallet);
    return {amount,lt:String(++n),at:Math.floor(Date.now()/1000)};
  });
  const clients=[];
  for(const [client,surface,origin] of [[web,'web','https://a9.lat'],[mini,'mini','https://app.a9.lat']]){
    const c=client({surface,origin,request:h.transport(origin)});
    t.after(()=>c.clear());
    assert.equal((await c.login(h.connect(origin))).walletKey,wallet);
    clients.push(c);
  }
  const [a,b]=clients;
  const claimed=await a.post('/api/cards/claim-newbie',{});
  assert.equal(claimed.cards.length,20);
  const cardId=claimed.cards[0].cardId;
  const path='/api/market/listings';
  const sell=(client,key=crypto.randomUUID())=>client.post(path,{cardId,walletAddress:wallet,askA9Raw:'1000000000'},key);
  for(const client of clients) await assert.rejects(sell(client),{code:'STARTER_MINIMUM'});
  amount='100000000000';
  const key=crypto.randomUUID();
  const sale=await sell(a,key);
  assert.equal(sale.status,'OPEN');
  assert.equal((await sell(a,key)).listingId,sale.listingId);
  assert.equal((await b.get(path+'?view=page')).items[0].starter,true);
  await b.post(path+'/'+sale.listingId+'/cancel',{});
  const other=await sell(b);
  await a.post(path+'/'+other.listingId+'/cancel',{});
  assert.equal((await one("SELECT count(*) n FROM quest_cards WHERE status='OWNED'")).n,20);
  assert.equal((await one('SELECT COUNT(*) n FROM p0_fills')).n,0);
  assert.equal((await one('SELECT enabled FROM p3_scope')).enabled,0);
  for(const client of clients) assert.ok((await client.logout()).revoked);
});
