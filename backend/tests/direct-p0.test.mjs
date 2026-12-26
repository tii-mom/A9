import {friendlyWallet} from '../../packages/pulse/transactions/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {normalizeFixture} from './helpers/direct-preflight.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';

async function setup(t,d1=false){
  const api=await guardedCheckout(t,d1);
  const {DB,wallet}=api,origin='https://a9.lat';
  async function login(){
    const c=privateClient({surface:'web',origin,request:api.transport(origin)});
    t.after(()=>c.clear());
    await c.login(api.connect(origin));
    return c;
  }
  const c=await login(),body={walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'};
  const post=(key='direct-next',client=c)=>client.post('/api/presale/direct-intent',body,key);
  const legacy=()=>c.post('/api/presale/intent',body,'legacy-first');
  const first=()=>post('direct-first');
  const cancel=o=>c.post('/api/presale/orders/'+o.orderId+'/cancel',{walletAddress:wallet});
  const sign=(o,client=c)=>client.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,startProof:o.startProof,
    transaction:buildV15PresaleTx({payTo:friendlyWallet(o.payTo),tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})});
  return {...api,client:c,login,post,legacy,first,cancel,sign};
}
for(const d1 of [false,true]){
  test('P0-1 review wins, cancellation must fail D1='+d1,async t=>{
    const a=await setup(t,d1),o=await a.first();
    await a.sign(o);
    await assert.rejects(a.cancel(o),/ORDER_NOT_CANCELLABLE/);
    await assert.rejects(a.DB.prepare("UPDATE presale_orders SET expires_at=1,status='EXPIRED'").run());
  });
  test('P0-1 cancel wins, preserve original cutoff D1='+d1,async t=>{
    const a=await setup(t,d1),o=await a.first();
    await a.cancel(o);
    const cancelled=await a.client.get('/api/presale/delivery/'+o.orderId);
    assert.equal(cancelled.directClosed,false);
    assert.equal((await a.DB.prepare('SELECT expires_at FROM presale_orders').first()).expires_at,o.expiresAt);
    await assert.rejects(a.sign(o));
    await assert.rejects(a.post(),/DIRECT_ORDER_UNRESOLVED/);
  });
}
for(const sql of ["UPDATE quest_cards SET source_ref='other'","UPDATE presale_orders SET payout_tx_hash=inbound_tx_hash",
  "UPDATE presale_orders SET payout_tx_hash=lower(hex(randomblob(32)))"]){
  test('P0-2 invalid delivery '+sql,async t=>{
    const a=await setup(t),o=await a.first();
    await a.settle(o);
    assert.ok((await a.DB.prepare(sql).run()).meta.changes);
    await assert.rejects(a.post(),/DIRECT_ORDER_UNRESOLVED/);
  });
}
for(const state of ['EXPIRED','REFUND_SENT','REFUNDED']){
  test('P0-3 status alone cannot release '+state,async t=>{
    const a=await setup(t);
    await a.first();
    if(state==='EXPIRED') await a.cancel(await a.first());
    else await a.DB.prepare('UPDATE presale_orders SET status=?').bind(state).run();
    await assert.rejects(a.post(),/DIRECT_ORDER_UNRESOLVED/);
  });
}
test('P0-4 same-name ineffective guard',async t=>{
  const a=await setup(t);
  const run=a.DB.batch.bind(a.DB);
  t.mock.method(a.DB,'batch',stmts=>{
    if(stmts[0].sql.includes('INSERT INTO presale_orders')){
      const s=stmts[0];
      stmts[0]=a.DB.prepare(s.sql.replaceAll('sqlite_master',"(SELECT name,type,tbl_name,'stub' AS sql FROM sqlite_master)")).bind(...s.args);
    }
    return run(stmts);
  });
  await assert.rejects(a.first());
});
test('P0-5 equal malformed addresses',async t=>{
  const a=await setup(t);
  await a.legacy();
  await a.DB.prepare("UPDATE presale_orders SET wallet_address='bad',wallet_key='bad'").run();
  await assert.rejects(normalizeFixture(a.DB),/UNVERIFIED_HISTORY/);
});
test('P0-5 old UPDATE cannot retag a live direct order',async t=>{
  const a=await setup(t);
  await a.first();
  await assert.rejects(a.DB.prepare('UPDATE presale_orders SET direct_entry=0').run());
});
test('P0-6 second authenticated session recovers but cannot sign',async t=>{
  const a=await setup(t),o=await a.first(),b=await a.login();
  const r=await a.post('direct-first',b);
  assert.equal(r.paymentAction,'RECOVER');
  assert.equal(r.startProof,undefined);
  await assert.rejects(a.sign(o,b),/SIGNING_INTENT_INVALID/);
  await a.sign(o);
  const path='/api/presale/delivery/'+o.orderId+'?review=1';
  assert.equal((await b.get(path)).reviewBound,false);
  assert.equal((await a.client.get(path)).reviewBound,true);
  a.env.A9_PUBLIC_READ_ONLY='1';
  await assert.rejects(a.client.get(path),/CHECKOUT_CHANNEL_CLOSED/);
  assert.equal((await a.client.get(path.split('?')[0])).paymentAvailable,false);
  a.env.A9_PUBLIC_READ_ONLY='0';
  await a.DB.prepare('UPDATE runner_heartbeats SET last_seen_at=1').run();
  await assert.rejects(a.client.get(path),/RUNNER_OFFLINE|HEARTBEAT|RUNNER_STALE/);
  assert.equal((await a.client.get(path.split('?')[0])).paymentAvailable,false);
});

import {D1PresaleRepo} from '../src/d1-presale-repo.mjs';
test('P0-3 cancellation needs both committed cursors beyond grace, late memo relocks',async t=>{
  const a=await setup(t),o=await a.first(),repo=new D1PresaleRepo({db:a.DB});
  await a.cancel(o);
  const through=o.expiresAt+3601;
  const scans=[a.env.A9_TEAM_WALLET_ADDRESS,a.env.A9_PRESALE_HOT_WALLET_ADDRESS].map((address,i)=>{
    const hash=String(i+1).repeat(64);
    return {address,ok:true,anchored:true,anchor:{updatedAt:1,lt:'10',hash:'f'.repeat(64)},verifiedHead:10,nextCursor:{hash,lt:'20'},txs:[
      {utime:through,finality:'finalized',mcBlockSeqno:8,to:address,lt:'20',txHash:hash}]};
  });
  const targets={sale:a.env.A9_TEAM_WALLET_ADDRESS,hot:a.env.A9_PRESALE_HOT_WALLET_ADDRESS};
  await seedCoverage(repo,scans,Math.floor(Date.now()/1000)-60,targets,false);
  const check=async()=>assert.rejects(a.post(),/DIRECT_ORDER_UNRESOLVED/);
  await repo.closeDirectScans(scans,through,targets);
  await check();
  for(const s of scans) await repo.saveScanCursor(s.address,s.nextCursor,through);
  await repo.closeDirectScans(scans.slice(0,1),through,targets);
  await check();
  await repo.closeDirectScans(scans,through-1,targets);
  await check();
  await repo.closeDirectScans(scans,through,targets);
  assert.equal((await a.DB.prepare('SELECT count(*) n FROM direct_closures').first()).n,1);
  await a.DB.prepare(`INSERT INTO presale_inbound_txs(tx_hash,sender,to_address,value_nano,memo,decision,created_at,direct_reader)
    VALUES (?,?,?,'1',?,'ANOMALY',?,3)`).bind('e'.repeat(64),a.wallet,o.payTo,o.memo,through).run();
  assert.equal((await a.DB.prepare('SELECT count(*) n FROM direct_closed').first()).n,0);
  await assert.rejects(a.post(),/RECONCILIATION_REQUIRED|DIRECT_ORDER_UNRESOLVED/);
});

import {PresaleEngine} from '../src/presale-hotwallet.mjs';
import {makeCheckoutQuote} from '../src/presale-checkout-quote.mjs';
test('P0-1 Miniflare concurrent cancellation and signing linearize',async t=>{
  const a=await setup(t,true),o=await a.first();
  const [sign,cancel]=await Promise.allSettled([a.sign(o),a.cancel(o)]);
  assert.equal([sign,cancel].filter(x=>x.status==='fulfilled').length,1);
  const row=await a.DB.prepare(`SELECT status,expires_at,(SELECT count(*) FROM wallet_payment_intents) n FROM presale_orders`).first();
  assert.equal(row.n,Number(sign.status==='fulfilled'));
  assert.equal(row.status,row.n?'PENDING_PAYMENT':'EXPIRED');
  assert.equal(row.expires_at,o.expiresAt);
});

const cursorCases=['cursor-base64','friendly-v2','cursor-duplicate','cursor-padding','cursor-mismatch','cursor-emulated','cursor-gap'];
const base64Hash=hex=>Buffer.from(hex,'hex').toString('base64');
for (const mode of [...cursorCases,'expired','refund','unverified','timely-seen-late','missing-prefix','continued','forged','uncommitted','wrong-target','clock-backdated']) test('P0-3 historical '+mode,async t=>{
  const a=await setup(t,mode==='refund'),repo=new D1PresaleRepo({db:a.DB});
  const hotWalletAddress=a.env.A9_PRESALE_HOT_WALLET_ADDRESS,saleWalletAddress=a.env.A9_TEAM_WALLET_ADDRESS;
  const settings={hotWalletAddress,saleWalletAddress,network:'mainnet',jettonMasterAddress:a.env.A9_JETTON_MASTER_ADDRESS};
  const engine=new PresaleEngine({repo,...settings,open:true});
  const now=Math.floor(Date.now()/1000),orderId='7'.repeat(32),memo='buy:'+orderId;
  const ordinary=mode==='friendly-v2';
  const order={direct:!ordinary,orderId,walletKey:a.wallet,skuId:'chest_bronze',openMode:'INSTANT',a9AmountRaw:'2002000000000',
    memo,createdAt:now-6000,expiresAt:now-5000,tonNano:'1000000000'};
  const quote=makeCheckoutQuote(order,{...settings,saleWalletAddress:ordinary?friendlyWallet(saleWalletAddress):saleWalletAddress,
    deliveryFeeNano:100000000n,refundFeeNano:30000000n,userFaultFeeNano:null});
  if(ordinary){
    assert.equal(JSON.parse(quote).payTo,friendlyWallet(saleWalletAddress));
    assert.equal(JSON.parse(quote).version,2);
  }
  await a.DB.prepare(`INSERT INTO presale_orders(order_id,wallet_key,wallet_address,sku_id,open_mode,a9_amount_raw,
    memo,created_at,updated_at,expires_at,ton_nano,checkout_quote_json,status,refund_ton_nano,direct_entry,direct_proof,direct_session)
    SELECT ?,?,?,'chest_bronze','INSTANT',?,?,?,?,?,?,?,'EXPIRED','0',?,?,CASE WHEN ?=1 THEN token_hash END FROM auth_wallet_sessions`)
    .bind(orderId,a.wallet,a.wallet,order.a9AmountRaw,memo,order.createdAt,order.expiresAt,order.expiresAt,
      order.tonNano,quote,Number(!ordinary),ordinary?null:'e'.repeat(64),Number(!ordinary)).run();
  const scans=[saleWalletAddress,hotWalletAddress].map((address,i)=>{
    const hash=String(i+1).repeat(64);
    return {address,ok:true,anchored:true,anchor:{updatedAt:1,lt:'10',hash:'f'.repeat(64)},verifiedHead:10,nextCursor:{hash,lt:'20'},txs:[
      {utime:now-10,finality:'finalized',mcBlockSeqno:8,to:address,lt:'20',txHash:hash}]};
  });
  const targets={sale:saleWalletAddress,hot:hotWalletAddress};
  if(mode==='wrong-target')scans[1].address=scans[1].txs[0].to='0:'+'6'.repeat(64);
  if(mode==='missing-prefix')scans[0].anchor.updatedAt=order.createdAt+10;
  const mixed=cursorCases.includes(mode);
  if(mixed){
    for(const s of scans)s.nextCursor.hash=s.txs[0].txHash=base64Hash(s.nextCursor.hash);
    if(mode==='cursor-duplicate')scans[1].nextCursor.hash=scans[1].txs[0].txHash='1'.repeat(64);
    if(mode==='cursor-padding')scans[0].nextCursor.hash=scans[0].txs[0].txHash='A'.repeat(42)+'B=';
    if(mode==='cursor-mismatch')scans[1].txs[0].txHash=base64Hash('3'.repeat(64));
    if(mode==='cursor-emulated')scans[1].txs[0].emulated=true;
  }
  if(mode!=='uncommitted'&&mode!=='cursor-gap')await seedCoverage(repo,scans,order.createdAt,targets,mode==='clock-backdated',mixed);
  for(const s of scans) await repo.saveScanCursor(s.address,s.nextCursor,now);
  await assert.rejects(a.post(),/DIRECT_ORDER_UNRESOLVED/);
  if(mode==='continued'){
    const prefix=structuredClone(scans);
    prefix[1].txs[0].utime=order.expiresAt+1;
    await repo.closeDirectScans(prefix,now,targets);
    assert.equal(await repo.directClosed(orderId),false);
    for(const s of scans)s.anchor={...s.nextCursor,updatedAt:now};
    scans[0].nextCursor=null;
    scans[0].txs=[];
    scans[1].nextCursor={lt:'30',hash:'3'.repeat(64)};
    Object.assign(scans[1].txs[0],{lt:'30',txHash:scans[1].nextCursor.hash});
    await repo.saveScanCursor(scans[1].address,scans[1].nextCursor,now);
  }
  if(!mixed&&!['expired','missing-prefix','continued','forged','uncommitted','wrong-target','clock-backdated'].includes(mode)){
    const txHash='b'.repeat(64);
    const result=await engine.ingestInbound({txHash,from:a.wallet,to:saleWalletAddress,valueNano:'1100000000',
      utime:order.expiresAt+(mode==='timely-seen-late'?-1:1),memo,finality:'finalized',mcBlockSeqno:4},now-30,{requireIndexedTime:true});
    if(mode==='timely-seen-late'){
      assert.equal(result.action,'ANOMALY');
    } else {
      assert.equal(result.action,'REFUND');
      const payout=await repo.getPayout('refund:'+txHash);
      const credit='c'.repeat(64);
      await engine._markConfirmed(payout,credit,now-20,null,null,null,
        {state:'CONFIRMED',txHash:credit,matchedQueryId:payout.queryId,scanComplete:mode==='refund'});
    }
  }
  await repo.closeDirectScans(scans,now,targets);
  if(mode==='forged')await a.DB.prepare("UPDATE direct_closures SET witnesses='[]'").run();
  const allow=['expired','refund','continued','cursor-base64','friendly-v2'].includes(mode);
  assert.equal(await repo.directClosed(orderId),allow);
  if(ordinary){
    assert.equal((await a.post()).paymentAction,'START');
    return;
  }
  const delivery=await a.client.get('/api/presale/delivery/'+orderId);
  assert.equal(delivery.checkoutQuoteVersion,3);
  assert.equal(delivery.directClosed,allow);
  assert.equal(delivery.paymentAvailable,false);
  assert.equal(Object.hasOwn(delivery,'startProof'),false);
  assert.equal((await a.DB.prepare('SELECT count(*) n FROM direct_closed').first()).n,Number(allow));
  if(allow)assert.equal((await a.post()).paymentAction,'START');
  else await assert.rejects(a.post(),/RECONCILIATION_REQUIRED|DIRECT_ORDER_UNRESOLVED/);
});

test('P0-6 an old writer cannot recycle a consumed review id',async t=>{
  const a=await setup(t),o=await a.first();
  await a.sign(o);
  await assert.rejects(a.DB.prepare("UPDATE wallet_payment_intents SET intent_id='archived'").run(),/DIRECT_REVIEW_IMMUTABLE/);
  await assert.rejects(a.sign(o),/SIGNING_ORDER_RECHECK_REQUIRED/);
});
test('P0-6 lost START response gives read-only recovery until verified closing',async t=>{
  const a=await setup(t);
  await a.first();
  const retry=await a.first();
  assert.equal(retry.paymentAction,'RECOVER');
  assert.equal(retry.startProof,undefined);
  assert.equal(retry.directClosed,false);
  await a.cancel(retry);
  assert.equal((await a.first()).directClosed,false);
  assert.equal((await a.DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,0);
});

test('P0-6 recover-only can never allocate an order',async t=>{
  const a=await setup(t),c=await a.login();
  const read=()=>c.post('/api/presale/direct-intent',{walletAddress:a.wallet,skuId:'chest_silver',
    openMode:'INSTANT',recoverOnly:true},'direct-first');
  await assert.rejects(read(),/ORDER_NOT_FOUND/);
  assert.equal((await a.DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,0);
  const first=await a.first(),r=await read();
  assert.equal(r.orderId,first.orderId);
  assert.equal(r.paymentAction,'RECOVER');
  assert.equal(r.startProof,undefined);
});
test('P0-4 candidate ordinary entry denies inconsistent schema after cutover',async t=>{
  const a=await setup(t);
  const run=a.DB.batch.bind(a.DB);
  t.mock.method(a.DB,'batch',stmts=>{
    if(stmts[0].sql.includes('INSERT INTO presale_orders')){
      const s=stmts[0];
      stmts[0]=a.DB.prepare(s.sql.replaceAll('sqlite_master',"(SELECT name,type,tbl_name,'stub' AS sql FROM sqlite_master)")).bind(...s.args);
    }
    return run(stmts);
  });
  await assert.rejects(a.legacy());
});
test('P0-6 reject duplicate final review selectors in either order',async t=>{
  const a=await setup(t),o=await a.first();
  await a.sign(o);
  for(const qs of ['review=0&review=1','review=1&review=0']){
    await assert.rejects(a.client.get('/api/presale/delivery/'+o.orderId+'?'+qs),/INVALID_QUERY/);
  }
});
test('P0-6 route isolates historical hot payee after rotation',async t=>{
  const {handleChestPresaleRoutes}=await import('../src/routes/chest-presale-routes.mjs');
  const a=await setup(t),o=await a.first();
  const identity={walletKey:a.wallet,walletAddress:a.wallet,network:'-239',accountId:a.wallet,purpose:'cookie'};
  const engine={hotWalletAddress:o.payTo,saleWalletAddress:o.payTo,
    getOrder:async()=>({...o,paymentAvailable:false}),repo:{directReviewBound:async()=>true}};
  const read=()=>handleChestPresaleRoutes({env:a.env,method:'GET',pathname:'/api/presale/delivery/'+o.orderId,
    query:{review:'1'},walletAccount:async()=>({identity}),presaleEngine:engine,pilotAllows:()=>true,ok:x=>x});
  assert.equal((await read()).reviewBound,true);
  engine.saleWalletAddress='0:'+'6'.repeat(64);
  assert.equal((await read()).reviewBound,false);
});

async function seedCoverage(repo,scans,created,targets,backdate,mixed=false){
  const first=scans.map((s,i)=>{
    const encode=h=>mixed?base64Hash(h):h;
    const hash=encode((i?'e':'f').repeat(64)),anchor={updatedAt:1,hash:encode((i?'b':'c').repeat(64)),lt:'5'};
    const utime=backdate?created+30:created-1;
    s.anchor.hash=hash;
    if(s.anchor.updatedAt===1)s.anchor.updatedAt=backdate?created-1:utime;
    return {...s,anchor,nextCursor:{lt:'10',hash},txs:[{...s.txs[0],txHash:hash,lt:'10',utime,mcBlockSeqno:3}]};
  });
  for(const [i,s] of first.entries()){
    await repo.saveScanCursor(s.address,s.anchor,1);
    await repo.saveScanCursor(s.address,s.nextCursor,scans[i].anchor.updatedAt);
  }
  await repo.closeDirectScans(first,created+40,targets);
}

test('V3 cursor cannot regress or silently replace equal LT with another hash',async t=>{
  const a=await setup(t),repo=new D1PresaleRepo({db:a.DB}),address=a.env.A9_TEAM_WALLET_ADDRESS;
  await a.first();
  await repo.saveScanCursor(address,{lt:'200',hash:'e'.repeat(64)},100);
  for(const lt of ['199','200']){
    await assert.rejects(repo.saveScanCursor(address,{lt,hash:'f'.repeat(64)},110));
    assert.equal((await repo.getScanCursor(address)).hash,'e'.repeat(64));
  }
});

for(const signed of [true,false])test('cutover retired START cannot revive after resume signed='+signed,async t=>{
  const a=await setup(t),o=await a.first();
  const bound=async()=> (await a.client.get('/api/presale/delivery/'+o.orderId+'?review=1')).reviewBound;
  if(signed){await a.sign(o);assert.equal(await bound(),true);}
  await a.DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
  assert.equal(await bound(),false);
  await assert.rejects(a.sign(o));
  await a.DB.prepare('UPDATE direct_control SET enabled=1,epoch=epoch+1').run();
  assert.equal(await bound(),false);
  await assert.rejects(a.sign(o));
  assert.equal((await a.DB.prepare('SELECT count(*) n FROM direct_authorizations').first()).n,Number(signed));
});
