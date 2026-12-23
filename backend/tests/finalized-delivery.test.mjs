import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {deliveryWake,finalizedDelivery,limitedTransport,readFinalizedSSE,retryDeadline} from '../src/finalized-delivery.mjs';
import {createPayoutDaemon} from '../src/payout-daemon.mjs';
import {createSqliteFileD1} from '../src/d1-http-client.mjs';
import {pinnedWalletAddress} from '../src/v175/address.mjs';
import {TonCenterClient} from '../src/toncenter.mjs';
import {confirmedA9Fixture} from './helpers/a9-receipt.mjs';
import {supervise} from '../../runner/containers/runtime.mjs';

const addr=x=>'0:'+x.repeat(64);
const hot=addr('1'),sale=addr('2'),master=addr('3'),buyer=addr('4');
const sender=await pinnedWalletAddress({owner:hot,jettonMaster:master});
const receiver=await pinnedWalletAddress({owner:buyer,jettonMaster:master});
const apiBase='https://testnet.toncenter.com/api/v2';
const client={testnet:true,apiBase,v3ApiBase:apiBase.slice(0,-1)+'3'};
const frame=(account=sale,source=buyer,hash='ab'.repeat(32))=>({
  type:'transactions',finality:'finalized',transactions:[
    {account,hash,mc_block_seqno:12,in_msg:{destination:account,source,bounced:false}}]});
const response=body=>new Response(body,{headers:{'Content-Type':'text/event-stream; charset=utf-8'}});
const bytes=obj=>new TextEncoder().encode('data: '+JSON.stringify(obj)+'\r\n\r\n');
const flush=()=>new Promise(r=>setImmediate(r));
async function until(check){
  for(let i=0;i<200&&!check();i++) await flush();
  assert.ok(check());
}
const healthy={presale:{},errors:[]};

test('SSE chunk boundaries, comments, malformed frames, duplicate and rejected finalities',async()=>{
  const one=frame(),raw=bytes(one),accepted=[];
  const stream=new ReadableStream({start(c){
    c.enqueue(new TextEncoder().encode(': keepalive\n\ndata: invalid\n\n'));
    c.enqueue(raw.slice(0,-1));c.enqueue(raw.slice(-1));c.enqueue(raw);c.close();
  }});
  const gate=deliveryWake({network:'testnet',accounts:[sale,hot]});
  await readFinalizedSSE(response(stream),event=>accepted.push(gate.accept(event)),new AbortController().signal);
  assert.deepEqual(accepted,[true,false]);
  await assert.rejects(readFinalizedSSE(response('x'.repeat(300000)),()=>{},new AbortController().signal),/FRAME_LIMIT/);
  for(const changes of [{network:'mainnet'},{finality:'pending'},{finality:'confirmed'},{emulated:true},
    {type:'trace_invalidated'},{trace_incomplete:true},{type:'actions'}])
    assert.equal(gate.accept({...frame(hot),...changes,transactions:frame(hot,buyer,'11'.repeat(32)).transactions}),false);
  const incoming=frame(hot,buyer,'12'.repeat(32));
  for (const bad of [{account:buyer},{hash:'bad'},{aborted:true},{in_msg:{bounced:true}},
    {finality:'confirmed'},{mc_block_seqno:0},{description:{aborted:true}},{emulated:true}])
    assert.equal(gate.accept({...incoming,transactions:[{...incoming.transactions[0],...bad}]}),false);
  assert.equal(gate.accept(incoming),true);
  gate.recipients(sender,[receiver]);
  assert.equal(gate.accept(frame(sender,hot,'22'.repeat(32))),false);
  assert.equal(gate.accept(frame(receiver,sale,'22'.repeat(32))),false);
  assert.equal(gate.accept(frame(receiver,sender,'22'.repeat(32))),true);
});

test('REST blocks network during Retry-After and stream retries are bounded even after repeated 429',async()=>{
  let now=1700000000000, calls=0;
  assert.equal(retryDeadline(new Date(now+70000).toUTCString(),now),now+70000);
  const send=limitedTransport(async()=>{calls++;return new Response('',{status:429,headers:{'Retry-After':'60'}})},()=>now);
  await send();now+=59999;
  await assert.rejects(send(),/COOLDOWN/);assert.equal(calls,1);now++;await send();assert.equal(calls,2);
  const delays=[];
  const source=finalizedDelivery({network:'testnet',master,client,engine:{network:'testnet',hotWalletAddress:hot,saleWalletAddress:sale},
    clock:()=>now,random:()=>0,pause:async ms=>{delays.push(ms);now+=ms;if(delays.length===6)source.stop()},
    connect:async()=>new Response('',{status:429,headers:{'Retry-After':'60'}})});
  source.start();await until(()=>delays.length===6);
  assert.deepEqual(delays,[60000,60000,60000,60000,120000,120000]);
});

test('disconnected adapter falls back, reconnect wakes a cursor sweep, wrong chain never connects',async t=>{
  const opts={network:'testnet',client,master,engine:{network:'testnet',hotWalletAddress:hot,saleWalletAddress:sale}};
  for(const bad of [{network:'mainnet'},{client:{...client,testnet:false}},{client:{...client,apiBase:'https://offline.invalid'}}])
    assert.equal(finalizedDelivery({...opts,...bad}),null);
  let now=1700000000000,calls=0;
  const delays=[];
  const source=finalizedDelivery({...opts,clock:()=>now,random:()=>0,
    pause:async ms=>{delays.push(ms);now+=ms},
    connect:async()=>++calls===1?response(''):response(new ReadableStream())});
  t.after(source.stop);
  source.start();await until(()=>calls===2);
  assert.deepEqual(delays,[2000]);
  await source.wait({state:{},config:{intervalMs:10000}},healthy,{signal:AbortSignal.timeout(1000)});
  const start=performance.now();
  await source.wait({state:{},config:{intervalMs:30}},healthy);
  assert.ok(performance.now()-start>=24);
});

test('coalesced hints cannot bypass leader fencing, overlap or shorten a degraded cooldown',async()=>{
  const stop=new AbortController();
  const gate=deliveryWake({network:'testnet',accounts:[sale]});
  let active=0,runs=0,closed=0,checks=0;
  const daemon={state:{},config:{intervalMs:10000},
    deliveryEvents:{start(){},stop(){},wait:gate.wait},
    runOnce:async()=>{
      assert.equal(++active,1);runs++;
      for(let i=0;i<50;i++)gate.accept(frame(sale,buyer,i.toString(16).padStart(64,'1')));
      await flush();active--;return healthy;
    }};
  const leader={acquire:async()=>true,assertOwner:async()=>{if(++checks===2)throw Error('RUNNER_FENCED')},
    drain(){},close:async()=>{closed++}};
  await assert.rejects(supervise({daemon,leader,signal:stop.signal,report(){}}),/RUNNER_FENCED/);
  assert.deepEqual([runs,closed],[1,1]);
  gate.signal();
  const start=performance.now();
  await gate.wait(daemon,{presale:{},errors:['failed']},{idle:35});
  assert.ok(performance.now()-start>=29);
});

test('V2 indexed payment requires successful transaction and matching direct/indexed chain heads',async()=>{
  const tc=new TonCenterClient({apiBase,protocolVersion:'v17.5',testnet:true,verifyDeliveryPayments:true});
  const tx=frame().transactions[0];
  Object.assign(tx,{lt:'42',now:1700000000,description:{aborted:false,compute_ph:{success:true},action:{success:true}}});
  Object.assign(tx.in_msg,{value:'100',comment:'buy:'+'b'.repeat(32)});
  let chain=-3,top=12;
  tc._request=async()=>({ok:true,result:{init:{workchain:-1,root_hash:'gj+B8wb/AmlPk1z1AhVI484rhrUpgSr2oSFIh56VoSg='},last:{workchain:-1,seqno:top}}});
  tc._requestV3=async path=>path.includes('masterchainInfo')?{last:{workchain:-1,seqno:12,global_id:chain}}:{transactions:[tx]};
  const scan=()=>tc.fetchInboundTransfersSince(sale);
  assert.equal((await scan()).transfers.length,1);
  chain=-239;await assert.rejects(scan(),/UNVERIFIED/);
  chain=-3;top=10;await assert.rejects(scan(),/UNVERIFIED/);
  top=12;tx.description.action.success=false;await assert.rejects(scan(),/UNVERIFIED/);
  tx.description.action.success=true;tx.description.compute_ph.success=false;await assert.rejects(scan(),/UNVERIFIED/);
});

test('actual leader wait → dual cursor ingestion → single broadcast → verified receiver → mint once, including restart',async t=>{
  const db=createSqliteFileD1(':memory:');
  db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>db.close());
  const base=Math.floor(Date.now()/1000)-30;
  let streams=0,wire,transfer,confirmed=false,sends=0,credited=false,scanned=0;
  const env={A9_NETWORK:'testnet',A9_PROTOCOL_VERSION:'v17.5',A9_SQLITE_PATH:':memory:',
    A9_PRESALE_OPEN:'1',A9_PRESALE_HOT_WALLET_NAME:'fixture',A9_PRESALE_HOT_WALLET_ADDRESS:hot,
    A9_PRESALE_SALE_WALLET_ADDRESS:sale,A9_JETTON_MASTER_ADDRESS:master,OPS_EXECUTE:'1',OPS_CONFIRM:'YES',TONCENTER_API_BASE:apiBase};
  const tc={...client,fetchInboundTransfersSince:async(account,options)=>{
    scanned++;
    const included=account===sale&&transfer;
    return {transfers:included?[transfer,transfer]:[],reachedCursor:true,scanComplete:true,
      nextCursor:included&&!options.cursorLt?{lt:'12',hash:transfer.txHash}:null};
  },fetchAccountBalanceNano:async()=>600000000000n,
    fetchHotWalletInventoryState:async()=>({jettonWallet:sender,walletLt:'100',a9BalanceRaw:'9000000000000000'}),
    fetchHotWalletPayoutDebitLt:async()=>'99'};
  const init=()=>createPayoutDaemon({db,env,logger:{},tonCenter:tc,executeFlag:true,
    deliveryConnect:async(url,opts)=>{
      assert.equal(url,'https://testnet.toncenter.com/api/streaming/v2/sse');
      const sub=JSON.parse(opts.body);
      assert.equal(sub.min_finality,'finalized');
      assert.ok([hot,sale,sender].every(a=>sub.addresses.includes(a)));
      if(streams)assert.ok(sub.addresses.includes(receiver));
      streams++;
      return response(new ReadableStream({start(c){wire=c;}}));
    },
    presaleA9Broadcaster:async i=>{
      assert.equal(++sends,1);
      const stored=await db.prepare('SELECT status,inbound_tx_hash FROM presale_orders WHERE order_id=?').bind(i.orderId).first();
      assert.equal(stored.inbound_tx_hash,transfer.txHash);
      assert.ok(stored.status.startsWith('PAYOUT_'));
      return {txHash:'cd'.repeat(32)};
    },
    presaleRefundBroadcaster:()=>assert.fail('refund'),
    payoutVerifier:async(p,opts)=>{
      if(confirmed){credited=true;return confirmedA9Fixture(p,hot,{master});}
      return opts?.preflight?{state:'NOT_FOUND',scanComplete:true}:{state:'PENDING'};
    }});
  assert.equal(init().deliveryEvents,undefined);
  env.A9_DELIVERY_EVENTS_V2='1';
  const d=init(),events=d.deliveryEvents;
  t.after(events.stop);
  const order=await d.presaleEngine.createOrderIntent(buyer,null,base,{skuId:'chest_bronze',idempotencyKey:'event-test'});
  const read=()=>d.presaleEngine.getOrder(order.orderId);
  const tick=async now=>{const r=await d.runOnce(now);assert.deepEqual(r.errors,[]);assert.deepEqual(r.presale.errors,[]);return r;};
  events.start();events.start();await until(()=>streams===1);
  const first=await tick(base);
  const hint=(f)=>wire.enqueue(bytes(f));
  const wake=async(r,f)=>{
    const guard=AbortSignal.timeout(1400);
    const waiting=events.wait(d,r,{signal:guard});
    hint(f);hint(f);
    await waiting;assert.equal(guard.aborted,false);
  };
  await wake(first,frame(sale,buyer,'ab'.repeat(32)));
  const empty=await tick(base+2);
  assert.equal(sends,0);
  transfer={from:buyer,to:sale,txHash:'bc'.repeat(32),memo:order.memo,valueNano:order.payTonNano,
    utime:base+3,finality:'finalized',mcBlockSeqno:12};
  await wake(empty,frame(sale,buyer,transfer.txHash));
  const sent=await tick(base+4);
  assert.equal(sends,1);assert.equal(credited,false);
  assert.equal((await read()).issuedCards.length,0);
  assert.equal((await d.presaleEngine.repo.getScanCursor(sale)).lt,'12');
  const wait=events.wait(d,sent,{idle:4000});
  await new Promise(r=>setTimeout(r,2150));
  await wait;
  assert.equal(streams,2);
  const notYet=await tick(base+7);
  assert.equal((await read()).issuedCards.length,0);
  confirmed=true;
  await wake(notYet,frame(receiver,sender,'ef'.repeat(32)));
  await tick(base+9);
  assert.equal((await read()).issuedCards.length,3);
  assert.equal((await read()).cardDeliveryStatus,'DONE');
  events.stop();
  delete env.A9_DELIVERY_EVENTS_V2;
  const fresh=init();
  assert.equal(fresh.deliveryEvents,undefined);
  await fresh.runOnce(base+12);
  assert.ok(scanned>=12);
  assert.equal(sends,1);assert.equal((await read()).issuedCards.length,3);
});

test('a finalized hint can interrupt a stalled read-only idle probe without waiting for the full scan',async()=>{
  const wake=deliveryWake({network:'testnet',accounts:[sale]});
  let probes=0;
  const ledger={prepare:()=>({bind:()=>({first(){
    probes++;
    setImmediate(()=>wake.accept(frame()));
    return new Promise(()=>{});
  }})})};
  const deadline=AbortSignal.timeout(5000);
  await wake.wait({ledger,state:{},config:{intervalMs:10000}},healthy,{signal:deadline});
  assert.equal(probes,1);
  assert.equal(deadline.aborted,false);
});

test('disconnect, 60s reconnect limit, incomplete sweep and late duplicate: the timer keeps scanning and pays once',async t=>{
  const {waitForDelivery}=await import('../src/delivery-schedule.mjs');
  const db=createSqliteFileD1(':memory:');db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>db.close());
  const base=1800000000;
  let ms=base*1000,calls=0,wire,deadline,release,scans=0,sends=0,verified=false,partial=true,tx;
  const env={A9_NETWORK:'testnet',A9_PROTOCOL_VERSION:'v17.5',A9_SQLITE_PATH:':memory:',A9_PRESALE_OPEN:'1',
    A9_PRESALE_HOT_WALLET_NAME:'fixture',A9_PRESALE_HOT_WALLET_ADDRESS:hot,A9_PRESALE_SALE_WALLET_ADDRESS:sale,
    A9_JETTON_MASTER_ADDRESS:master,OPS_EXECUTE:'1',OPS_CONFIRM:'YES',TONCENTER_API_BASE:apiBase};
  const tc={...client,fetchInboundTransfersSince:async(w,opts)=>{
    scans++;
    const blocked=w===hot&&partial,include=w===sale&&tx&&!opts.cursorLt;
    return {transfers:include?[tx,tx]:[],reachedCursor:true,scanComplete:!blocked,canAdvanceCursor:!blocked,
      hasUnfinalized:blocked,nextCursor:include?{lt:'21',hash:tx.txHash}:null};
  },fetchAccountBalanceNano:async()=>600000000000n,
    fetchHotWalletInventoryState:async()=>({jettonWallet:sender,walletLt:'100',a9BalanceRaw:'9000000000000000'}),
    fetchHotWalletPayoutDebitLt:async()=>'99'};
  const d=createPayoutDaemon({db,env,executeFlag:true,tonCenter:tc,logger:{},
    presaleA9Broadcaster:async()=>{sends++;return {txHash:'ac'.repeat(32)};},
    presaleRefundBroadcaster:()=>assert.fail('refund'),
    payoutVerifier:async(p,o)=>verified?confirmedA9Fixture(p,hot,{master}):o?.preflight?{state:'NOT_FOUND',scanComplete:true}:{state:'PENDING'}});
  const e=d.presaleEngine,order=await e.createOrderIntent(buyer,null,base,{skuId:'chest_bronze',idempotencyKey:'reconnect-gap'});
  tx={txHash:'fa'.repeat(32),from:buyer,to:sale,valueNano:order.payTonNano,memo:order.memo,utime:base+1,finality:'finalized'};
  const source=finalizedDelivery({network:'testnet',engine:e,master,client:tc,clock:()=>ms,random:()=>0,
    pause:async delay=>{if(calls===1){ms+=delay;return;}deadline=ms+delay;await new Promise(r=>{release=r;});},
    connect:async()=>{
      calls++;
      if(calls===1)return response('');
      if(calls===2)return new Response('',{status:429,headers:{'Retry-After':'60'}});
      return response(new ReadableStream({start(c){wire=c;}}));
    }});
  t.after(source.stop);source.start();await until(()=>!!release);
  assert.equal(deadline-ms,60000);
  const tick=()=>d.runOnce(Math.floor(ms/1000));
  let result=await tick();
  for(let i=0;i<6;i++){
    assert.equal(result.presale.reconcileOnly,true);
    assert.equal(await e.repo.getScanCursor(sale),null);
    assert.equal((await e.getOrder(order.orderId)).status,'PENDING_PAYMENT');
    await waitForDelivery(d,result,{clock:()=>ms,idle:10000,pause:async n=>{ms+=Math.min(n,deadline-1-ms);}});
    if(i<5)result=await tick();
  }
  assert.deepEqual([ms,calls,scans,sends],[deadline-1,2,12,0]);
  ms++;release();await until(()=>!!wire);
  const hint=frame(sale,buyer,tx.txHash);
  wire.enqueue(bytes(hint));wire.enqueue(bytes(hint));await flush();
  const interrupted=await tick();
  assert.equal(interrupted.presale.confirmed,0);assert.equal(sends,0);
  assert.equal(await e.repo.getScanCursor(sale),null);
  partial=false;
  await waitForDelivery(d,interrupted,{clock:()=>ms,pause:async n=>{ms+=n;}});
  const healthy=await tick();
  assert.equal(healthy.presale.confirmed,1);assert.equal(sends,1);
  assert.equal((await e.repo.getScanCursor(sale)).lt,'21');
  assert.equal((await e.getOrder(order.orderId)).issuedCards.length,0);
  wire.enqueue(bytes(hint));await flush();
  verified=true;ms+=2000;
  assert.equal((await tick()).presale.completed,1);
  ms+=2000;assert.equal((await tick()).presale.confirmed,0);
  assert.equal(sends,1);assert.equal((await e.getOrder(order.orderId)).issuedCards.length,3);
});
