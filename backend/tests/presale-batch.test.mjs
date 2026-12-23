import test from 'node:test';
import assert from 'node:assert/strict';
import {createPayoutDaemon} from '../src/payout-daemon.mjs';
import {retryPaidChestCardJobs} from '../src/presale-hotwallet.mjs';
import {TonCenterClient} from '../src/toncenter.mjs';
import {createSqliteD1, MIGRATIONS} from './helpers/test-env.mjs';
import {confirmedA9Fixture} from './helpers/a9-receipt.mjs';

const addr=n=>'0:'+String(n).repeat(64), hash=n=>n.toString(16).padStart(64,'b');
const hot=addr(1),sale=addr(2),master=addr(3),buyer=addr(4),now=1800000000;
const env={A9_NETWORK:'testnet',A9_PROTOCOL_VERSION:'v17.5',A9_SQLITE_PATH:':memory:',
  A9_PRESALE_OPEN:'1',A9_PRESALE_HOT_WALLET_NAME:'fixture',A9_PRESALE_HOT_WALLET_ADDRESS:hot,
  A9_PRESALE_SALE_WALLET_ADDRESS:sale,A9_JETTON_MASTER_ADDRESS:master,OPS_EXECUTE:'1',
  OPS_CONFIRM:'YES',TONCENTER_API_BASE:'https://offline.invalid/api/v2'};
const complete=transfers=>({transfers,scanComplete:true,canAdvanceCursor:true,reachedCursor:true});
async function fixture(t){
  const db=createSqliteD1(MIGRATIONS);
  t.after(()=>db.close?.());
  const f={sends:0,refunds:0,credit:false};
  const client={fetchInboundTransfersSince:(...args)=>f.read(...args),
    fetchAccountBalanceNano:async()=>600000000000n,
    fetchHotWalletInventoryState:async()=>({jettonWallet:addr(5),walletLt:'100',a9BalanceRaw:'9000000000000000'}),
    fetchHotWalletPayoutDebitLt:async()=>'99'};
  f.start=()=>createPayoutDaemon({db,env,tonCenter:client,logger:{},executeFlag:true,
    presaleA9Broadcaster:async()=>{f.sends++;return {txHash:hash(80)};},
    presaleRefundBroadcaster:async()=>{f.refunds++;throw Error('unexpected refund');},
    payoutVerifier:async(p,o)=>f.credit?confirmedA9Fixture(p,hot,{master}):
      o?.preflight?{state:'NOT_FOUND',scanComplete:true}:{state:'PENDING'}});
  f.d=f.start();
  const e=f.d.presaleEngine;
  const o=await e.createOrderIntent(buyer,null,now,{skuId:'chest_bronze',idempotencyKey:'batch-p1'});
  f.tx={txHash:hash(9),lt:'9',finality:'finalized',to:sale,from:buyer,utime:now+1,valueNano:o.payTonNano,memo:o.memo};
  f.order=()=>e.getOrder(o.orderId);
  f.sale={...complete([f.tx]),nextCursor:{lt:'9',hash:hash(9)}};
  f.read=async w=>w===sale?f.sale:complete([]);
  f.hold=async()=> (await db.prepare('SELECT status FROM presale_gram_reservations WHERE order_id=?').bind(o.orderId).first())?.status;
  return f;
}

for (const [label,bad] of Object.entries({
  incomplete:{scanComplete:false},unfinalized:{hasUnfinalized:true},truncated:{truncated:true},
  missing:{scanComplete:undefined},gap:{reachedCursor:false},unsafe:{canAdvanceCursor:false},
  invalid:{scanComplete:'false'},boundary:{nextCursor:{lt:'4',hash:'short'}},
  pendingDuplicate:{},outage:null,
})) test('batch barrier before any payment write: '+label,async t=>{
  const f=await fixture(t), e=f.d.presaleEngine;
  const ingest=t.mock.method(e,'ingestInbound');
  const release=t.mock.method(e,'releaseExpiredOrRefundedReservations');
  const queue=t.mock.method(e,'queueConfirmedPayouts');
  const calls=[];
  f.read=async w=>{
    calls.push(w);
    if(label==='pendingDuplicate')return w===sale?complete([f.tx,{...f.tx,finality:'pending'}]):complete([]);
    if(w===sale)return f.sale;
    if(!bad)throw Error('offline');
    return {...complete([]),...bad};
  };
  const r=(await f.d.runOnce(now+2)).presale;
  assert.deepEqual(calls,[hot,sale]);
  assert.equal(r.reconcileOnly,true);
  assert.ok(r.errors.length>0);
  assert.deepEqual([ingest,release,queue].map(fn=>fn.mock.callCount()),[0,0,0]);
  assert.deepEqual([r.confirmed,f.sends,f.refunds,(await f.order()).issuedCards.length],[0,0,0,0]);
  assert.equal(await f.hold(),'RESERVED');
  assert.equal(await e.repo.getScanCursor(sale),null);
  assert.equal((await f.order()).status,'PENDING_PAYMENT');
});

test('finalized sale followed by a nonfinal row stays unpaid until recovery; reconcile a historical send during the next outage',async t=>{
  const f=await fixture(t), e=f.d.presaleEngine;
  const tc=new TonCenterClient({apiBase:env.TONCENTER_API_BASE,preferV3Inbound:true});
  let settled=false;
  tc._verifiedPaymentHead=async()=>20;
  tc._requestV3=async path=>({transactions:path.includes(encodeURIComponent(sale))?[
    {account:sale,lt:'9',hash:f.tx.txHash,now:f.tx.utime,mc_block_seqno:10,
      description:{aborted:false,compute_ph:{success:true},action:{success:true}},in_msg:{bounced:false,source:buyer,destination:sale,value:f.tx.valueNano,comment:f.tx.memo}},
    {account:sale,lt:'10',hash:hash(10),now:now+2,mc_block_seqno:settled?11:0}]:[]});
  f.read=tc.fetchInboundTransfersSince.bind(tc);
  const bad=(await f.d.runOnce(now+3)).presale;
  assert.equal(bad.reconcileOnly,true);assert.equal(bad.confirmed,0);
  assert.equal(await e.repo.getScanCursor(sale),null);
  assert.equal(f.sends,0);assert.equal(await f.hold(),'RESERVED');
  settled=true;
  const good=(await f.d.runOnce(now+4)).presale;
  assert.equal(good.confirmed,1);assert.equal(f.sends,1);
  assert.equal((await e.repo.getScanCursor(sale)).lt,'10');
  assert.equal((await f.order()).issuedCards.length,0);
  f.read=async()=>({...complete([]),scanComplete:false});
  const restarted=f.start();
  await restarted.runOnce(now+6);
  assert.equal((await f.order()).issuedCards.length,0);
  f.credit=true;
  const recovered=(await restarted.runOnce(now+8)).presale;
  assert.equal(recovered.reconcileOnly,true);
  assert.equal(recovered.completed,1);
  await f.start().runOnce(now+10);
  assert.deepEqual([f.sends,f.refunds,(await f.order()).issuedCards.length],[1,0,3]);
});

test('two independent ASC backlogs: no durable advance on truncation, restart re-reads the prefix, no skipped payments',async t=>{
  const f=await fixture(t);
  const tc=new TonCenterClient({apiBase:env.TONCENTER_API_BASE,preferV3Inbound:true});
  const calls=[];
  tc._verifiedPaymentHead=async()=>20;
  tc._requestV3=async path=>{
    const u=new URL(path,'https://offline.invalid').searchParams;
    const w=u.get('account'),start=Number(u.get('start_lt'));calls.push([w,start]);
    const rows=Array.from({length:w===hot?7:15},(_,i)=>({account:w,lt:String(i+1),hash:hash(i+1+(w===hot?200:0)),
      now:now+1,mc_block_seqno:10,...(w===sale&&i===8?{description:{aborted:false,compute_ph:{success:true},action:{success:true}},in_msg:{bounced:false,source:buyer,destination:sale,value:f.tx.valueNano,comment:f.tx.memo}}:{})}));
    return {transactions:rows.filter(x=>Number(x.lt)>=start).slice(0,4)};
  };
  f.read=(w,o)=>tc.fetchInboundTransfersSince(w,{...o,pageSize:4,maxPages:1});
  let d=f.d;const e=d.presaleEngine;
  for(let i=0;i<5;i++){
    if(i===1)d=f.start();
    const r=(await d.runOnce(now+3+i)).presale;
    assert.equal(r.confirmed,0);
    assert.equal(r.reconcileOnly,true);
    assert.equal(f.sends,0);assert.equal(await f.hold(),'RESERVED');
    assert.equal(await e.repo.getScanCursor(hot),null);
    assert.equal(await e.repo.getScanCursor(sale),null);
  }
  const last=(await d.runOnce(now+10)).presale;
  assert.equal(last.confirmed,1);assert.equal(f.sends,1);
  assert.deepEqual(calls.filter(([w])=>w===sale).map(x=>x[1]),[0,0,4,7,10,13]);
  assert.equal((await e.repo.getScanCursor(hot)).lt,'7');
  assert.equal((await e.repo.getScanCursor(sale)).lt,'15');
  f.credit=true;await f.start().runOnce(now+12);
  assert.equal(f.sends,1);assert.equal((await f.order()).issuedCards.length,3);
});

for(const v3 of [true,false])test('strict v'+(v3?3:2)+' scans cannot mistake missing boundaries for complete history',async()=>{
  const tc=new TonCenterClient({apiBase:env.TONCENTER_API_BASE,preferV3Inbound:v3});
  const options={cursorLt:'7',cursorHash:hash(7),requireCursorMatch:true,requireMasterchainFinality:true};
  tc._verifiedPaymentHead=async()=>20;
  tc._requestV3=async()=>({transactions:[{lt:'8',hash:hash(8),mc_block_seqno:3}]});
  tc._request=async()=>({ok:true,result:[]});
  if(v3)await assert.rejects(tc.fetchInboundTransfersSince(hot,options),/not reached/);
  else {
    const result=await tc.fetchInboundTransfersSince(hot,options);
    assert.equal(result.scanComplete,false);assert.equal(result.canAdvanceCursor,false);
    const cold=await tc.fetchInboundTransfersSince(hot,{...options,cursorLt:null,cursorHash:null});
    assert.equal(cold.scanComplete,true);assert.equal(cold.canAdvanceCursor,true);
  }
});

// V2 sees a finalized non-payment at LT 12. V3 may lag even on a successful short page.
async function backlog(t,{cold=false,paid=false}={}){
  const f=await fixture(t), repo=f.d.presaleEngine.repo;
  if(paid) await f.d.runOnce(now+2);
  if(!cold) await repo.saveScanCursor(hot,{lt:'6',hash:hash(6)},now);
  const row=n=>({account:hot,lt:String(n),hash:hash(n),mc_block_seqno:10});
  const s=Object.assign(f,{repo,row,history:[],v2:0,prior:0,releases:0});
  s.restart=()=>{
    const tc=new TonCenterClient({apiBase:env.TONCENTER_API_BASE,preferV3Inbound:false});
    tc._verifiedPaymentHead=async()=>20;
    tc._request=async()=>{
      s.v2++;
      return {ok:true,result:[12,11,10,9].map(n=>({...row(n),transaction_id:row(n)}))};
    };
    tc._requestV3=async path=>{
      if(s.history===null)throw Error('HTTP 503');
      const start=new URL(path,'https://offline.invalid').searchParams.get('start_lt');
      return {transactions:s.history.filter(x=>BigInt(x.lt)>=BigInt(start)).slice(0,4)};
    };
    f.read=(w,o)=>w===hot?tc.fetchInboundTransfersSince(w,{...o,pageSize:4,maxPages:1}):{...f.sale,verifiedHead:20};
    s.d=f.start();
    const e=s.d.presaleEngine;
    for(const [method,key] of [['processPayouts','prior'],['releaseExpiredOrRefundedReservations','releases']]){
      const original=e[method].bind(e);
      e[method]=(...args)=>{s[key]++;return original(...args);};
    }
  };
  s.restart();
  let time=now+3;
  s.tick=async()=> (await s.d.runOnce(time++)).presale;
  s.block=async history=>{
    s.history=history;
    const prior=s.prior, r=await s.tick();
    assert.deepEqual([r.confirmed,f.sends,f.refunds,s.releases,s.prior-prior,(await f.order()).issuedCards.length],
      [0,paid?1:0,0,0,1,0]);
    assert.equal(r.reconcileOnly,true);
    assert.equal((await repo.getScanCursor(hot))?.lt,cold?undefined:'6');
    const gap=await repo.getScanCursor('v2-gap:'+hot);
    assert.deepEqual([gap?.lt,gap?.hash],['12',hash(12)]);
    assert.equal(await repo.getScanCursor('v2-gap:'+sale),null);
    if(!paid)assert.equal(await f.hold(),'RESERVED');
    return r;
  };
  return s;
}

for(const [name,rows] of Object.entries({empty:[],anchor:[6],partial:[6,10],conflict:[6,12],skipped:[6,13]}))
  test('V2 gap blocks unrelated payment and release: '+name,async t=>{
    const s=await backlog(t,{cold:!rows.length});
    const history=rows.map(s.row);
    if(name==='conflict')history[1].hash=hash(99);
    await s.block(history);
  });

test('V2 gap survives disconnect, restart and ASC prefixes until exact LT and hash, then pays once',async t=>{
  const s=await backlog(t);
  await s.block(null);
  assert.equal(s.v2,1);
  s.restart();
  await s.block([6,7].map(s.row));
  await s.block([6,7,8,9].map(s.row));
  await s.block([s.row(9),{...s.row(12),hash:hash(98)}]);
  s.restart();
  await s.block([6,8,10,11].map(s.row));
  assert.equal(s.v2,1);
  s.history=[s.row(11),{...s.row(12),hash:Buffer.from(hash(12),'hex').toString('base64')},s.row(13)];
  assert.equal((await s.tick()).confirmed,1);
  assert.equal((await s.repo.getScanCursor(hot)).lt,'13');
  assert.equal(await s.repo.getScanCursor('v2-gap:'+hot),null);
  s.credit=true;
  await s.tick();await s.tick();
  assert.deepEqual([s.sends,(await s.order()).issuedCards.length],[1,3]);
});

test('V2 gap reconciles a previous send but defers card jobs until coverage',async t=>{
  const s=await backlog(t,{paid:true});
  s.credit=true;
  assert.equal((await s.block([s.row(6)])).completed,1);
  await retryPaidChestCardJobs({db:s.repo.db,questCardEngine:s.d.presaleEngine.questCardEngine,nowSec:now+10});
  assert.equal((await s.order()).issuedCards.length,0);
  s.restart();
  await s.block(null);
  s.history=[6,12].map(s.row);
  await s.tick();await s.tick();
  assert.deepEqual([s.sends,(await s.order()).issuedCards.length],[1,3]);
});

test('V2 gap requires a complete batch even after the target appeared in a truncated ASC prefix',async t=>{
  const s=await backlog(t);
  await s.block([6,10,12,13].map(s.row));
  s.restart();
  await s.block([6,13].map(s.row));
  await s.block([6,10,12,13].map(s.row));
  s.history=[13,14].map(s.row);
  assert.equal((await s.tick()).confirmed,1);
  assert.equal((await s.repo.getScanCursor(hot)).lt,'14');
  assert.equal(await s.repo.getScanCursor('v2-gap:'+hot),null);
});
