import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRunnerD1Client,createSqliteFileD1} from '../src/d1-http-client.mjs';
import {bridge} from '../../runner/containers/d1-bridge.mjs';
import {D1PresaleStore} from '../src/d1-growth-store.mjs';
import {deliveryDue,waitForDelivery} from '../src/delivery-schedule.mjs';
import {createApiRouter} from '../src/api.mjs';
import {checkEdgeRateLimitAsync} from '../src/cf-worker.mjs';
import {createD1RateLimitAdapter} from '../src/rate-limit.mjs';

const now=1800000000, buyer='0:'+'3'.repeat(64);
function fixture(t) {
  const db=createSqliteFileD1(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  const engine=new D1PresaleStore({db,hotWalletAddress:'0:'+'1'.repeat(64),network:'testnet',open:true});
  const ledger=createRunnerD1Client((url,options)=>bridge(new Request(url,options),db,'live'));
  const quote=()=>engine.createOrderIntent(buyer,null,now,{skuId:'chest_bronze',idempotencyKey:'instant-isolated'});
  return {engine,db,ledger,quote};
}

test('idle wake via private D1 bridge, due card job and healthy/exhausted queue',async t=>{
  const {db,ledger,quote}=fixture(t);
  assert.equal(await deliveryDue(ledger,now),false);
  let ms=now*1000;
  const daemon={ledger,config:{intervalMs:10000},state:{}};
  const result={presale:{},queue:{}};
  const wait=async(when=Infinity)=>{
    const start=ms;
    await waitForDelivery(daemon,result,{clock:()=>ms,pause:async n=>{
      ms+=n;
      if(ms-start===when) await quote();
    }});
    return ms-start;
  };
  assert.equal(await wait(),10000);
  assert.equal(await wait(4000),4000);
  assert.equal(await deliveryDue(ledger,now),true);
  await db.prepare("UPDATE presale_orders SET status='COMPLETED',updated_at=?").bind(now).run();
  assert.equal(await deliveryDue(ledger,now+1),true);
  await db.prepare("UPDATE quest_card_chest_jobs SET next_attempt_at=?").bind(now+100).run();
  assert.equal(await deliveryDue(ledger,now),false);
  assert.equal(await deliveryDue(ledger,now+100),true);
  await db.prepare("UPDATE quest_card_chest_jobs SET status='DONE'").run();
  assert.equal(await wait(),10000);
  result.queue.openPayoutCount=1;
  assert.equal(await wait(),2000);
  daemon.state.lastError='degraded';
  assert.equal(await wait(),10000);
  daemon.state.lastError=null;
  result.queue.openPayoutCount=0;
  daemon.ledger=null;
  assert.equal(await wait(),10000);
});

test('one order only, authenticated owner, transport and network bound, no referrer disclosure',async t=>{
  const {engine,quote}=fixture(t);
  const order=await quote();
  engine.listOrders=()=>assert.fail('history read');
  let walletKey=buyer;
  const router=createApiRouter({env:{A9_NETWORK:'testnet'},presaleEngine:engine,
    walletSessions:{get:async(value,network,_time,{purpose})=>value && network==='-3' && purpose==='cookie' ?
      {walletKey,walletAddress:walletKey,network,purpose}:null}});
  const path='/api/presale/delivery/'+order.orderId;
  const get=(pathname,headers={cookie:'__Host-a9_session='+'b'.repeat(64)})=>router({method:'GET',pathname,headers,nowSec:now});
  assert.equal((await get(path,{})).status,401);
  const result=await get(path);
  assert.equal(result.status,200);
  assert.equal(result.body.data.orderId,order.orderId);
  assert.equal('referrerId' in result.body.data,false);
  walletKey='0:'+'9'.repeat(64);
  const foreign=await get(path);
  assert.equal(foreign.status,404);
  assert.deepEqual(foreign.body.error,(await get('/api/presale/delivery/'+'f'.repeat(32))).body.error);
});

test('shared networks keep the existing 60/minute general limit across different ids',async t=>{
  const {db}=fixture(t);
  const hit=i=>checkEdgeRateLimitAsync('GET','/api/presale/delivery/'+i.toString(16).padStart(32,'0'),
    '192.0.2.201',now,{A9_RATE_LIMIT_ADAPTER:createD1RateLimitAdapter(db)});
  const results=await Promise.all(Array.from({length:65},(_,i)=>hit(i)));
  assert.equal(results.filter(r=>r.allowed).length,60);
  assert.equal(results.filter(r=>!r.allowed && r.retryAfter>0).length,5);
});
