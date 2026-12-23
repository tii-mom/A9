import test from 'node:test';
import assert from 'node:assert/strict';
import { TonCenterClient } from '../src/toncenter.mjs';
import { MemoryPresaleRepo } from '../src/presale-hotwallet.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';

const hot='0:'+'1'.repeat(64), buyer='0:'+'2'.repeat(64);
const hash=n=>n.toString(16).padStart(64,'0');
const root='gj+B8wb/AmlPk1z1AhVI484rhrUpgSr2oSFIh56VoSg=';
function row(n=7) {
  return { account:hot, hash:hash(n), lt:String(n), now:1700000000, utime:1700000000,
    transaction_id:{hash:hash(n),lt:String(n)}, mc_block_seqno:12, finality:'finalized',
    description:{aborted:false,compute_ph:{success:true},action:{success:true}},
    in_msg:{source:buyer,destination:hot,bounced:false,value:'100',message:'buy:x',comment:'buy:x'} };
}
function harness(mode='v3', events=false) {
  const s={data:[row()],direct:12,index:12,network:-3,root,checks:0,prior:0,ingested:0,sends:0,saves:0,releases:0,pages:0};
  const tc=new TonCenterClient({apiBase:'https://offline.invalid/api/v2',protocolVersion:'v17.5',
    testnet:true,verifyDeliveryPayments:events,preferV3Inbound:mode==='v3',maxRetries:0});
  tc._request=async path=>{
    if(path.startsWith('/getMasterchainInfo')){
      s.checks++;
      if(s.offline)throw Error('HTTP 503');
      return {ok:true,result:{init:{workchain:-1,root_hash:s.root},last:{workchain:-1,seqno:s.direct}}};
    }
    if(mode==='fallback' && path.includes('&lt='))throw Error('HTTP 500');
    s.pages++;return {ok:true,result:[...s.data].reverse()};
  };
  tc._requestV3=async path=>{
    if(path.startsWith('/masterchainInfo'))return {last:{workchain:-1,seqno:s.index,global_id:s.network}};
    if(s.noV3)throw Error('HTTP 503');
    s.pages++;
    const q=new URL(path,'https://offline.invalid').searchParams;
    return {transactions:s.data.filter(x=>+x.lt>=+q.get('start_lt')).slice(0,+q.get('limit'))};
  };
  // An authorized fallback needs a pinned V2 first page before the 500.
  if(mode==='fallback'){
    const scan=tc.fetchInboundTransfersSince.bind(tc);
    tc.fetchInboundTransfersSince=(w,opts)=>scan(w,{...opts,pageSize:1});
  }
  const repo=new MemoryPresaleRepo(),save=repo.saveScanCursor.bind(repo);
  repo.saveScanCursor=async(w,...args)=>{if(w===hot)s.saves++;return save(w,...args);};
  const engine={hotWalletAddress:hot,repo,ingestInbound:async()=>{s.ingested++;return {action:'CONFIRM'}},
    queueConfirmedPayouts:async()=>1,releaseExpiredOrRefundedReservations:async()=>{s.releases++},
    processPayouts:async(_,opts)=>{
      s.prior++;
      if(opts.a9Broadcaster)await opts.a9Broadcaster();
      return {broadcast:opts.a9Broadcaster?1:0,review:0,retry:0,errors:[]};
    },processReferralCredits:async()=>({credited:0,review:0})};
  const runner=new PresalePayoutRunner({tonCenter:tc,execute:true,engine,logger:{},a9Broadcaster:async()=>{s.sends++}});
  return Object.assign(s,{tc,runner});
}
async function blocked(s) {
  const r=await s.runner.tick(1700000001);
  assert.deepEqual([s.ingested,r.confirmed,s.sends,s.releases,s.saves,s.prior],[0,0,0,0,0,1]);
  assert.equal(r.reconcileOnly,true);
}
for(const mode of ['v3','v2','fallback']){
  for(const enabled of [false,true])test(mode+' verified independently of event setting '+enabled,async()=>{
    for(const patch of [{network:-239},{root:hash(90)},{offline:true},{direct:11},{index:11},{index:0},
      {direct:true},{index:1.5},{index:'Infinity'},{direct:undefined},{direct:2**32}]){
      const s=harness(mode,enabled);
      Object.assign(s,patch);
      await blocked(s);
    }
    const valid=harness(mode,enabled);
    await valid.runner.tick(1700000001);
    assert.deepEqual([valid.ingested,valid.sends,valid.saves],[1,1,1]);
    assert.equal(valid.checks,mode==='fallback'?2:1);
  });
  test(mode+' broken head on empty history cannot release reservations or send pending work',async()=>{
    await blocked(Object.assign(harness(mode),{data:[],network:-239}));
  });
  test(mode+' invalid sequence evidence cannot be replaced by a finalized label',async()=>{
    for(const n of [true,false,1.2,Infinity,NaN,'Infinity','12','1.1',[],[12],null,undefined,0,-1,2**32,2**53]){
      const s=harness(mode);s.data[0].mc_block_seqno=n;
      await blocked(s);
      for(const parse of ['_normalizeInboundTx','_normalizeV3InboundTx'])
        assert.notEqual(s.tc[parse](s.data[0],hot)?.finality,'finalized');
    }
  });
  test(mode+' failed execution, mismatched memo or bounce proof fails closed',async()=>{
    for(const change of [r=>r.description.compute_ph.success=false,r=>r.description.action.success=false,
      r=>r.in_msg.bounced=undefined,r=>r.in_msg.comment='buy:other',r=>r.transaction_aborted=true]){
      const s=harness(mode);change(s.data[0]);await blocked(s);
    }
  });
}
test('bounded descending backlog re-anchors on ascending history, never pays on unavailable continuation',async()=>{
  for(const noV3 of [true,false]){
    const s=harness('v2');
    s.data=[row(1),row(2)];s.noV3=noV3;
    const scan=()=>s.tc.fetchInboundTransfersSince(hot,{pageSize:2,maxPages:1,requireCursorMatch:true});
    if(noV3) await assert.rejects(scan(),/UNAVAILABLE/);
    else {
      const r=await scan();
      assert.equal(r.scanComplete,false);
      assert.equal(r.truncated,true);
      assert.equal(r.nextCursor.lt,'2');
      assert.equal(r.reachedCursor,true);
      const more=await s.tc.fetchInboundTransfersSince(hot,{cursorLt:'2',cursorHash:hash(2),requireCursorMatch:true});
      assert.equal(more.scanComplete,true);
      assert.equal(more.transfers.length,0);
    }
    assert.ok(s.pages<=3);
  }
});

for (const events of ['0','1']) test('daemon constructs the same strict scanner with events='+events,async t=>{
  const {createPayoutDaemon}=await import('../src/payout-daemon.mjs');
  const {createSqliteD1,MIGRATIONS}=await import('./helpers/test-env.mjs');
  const db=createSqliteD1(MIGRATIONS);
  t.after(()=>db.close?.());
  const sale='0:'+'4'.repeat(64);
  const env={A9_NETWORK:'testnet',A9_PROTOCOL_VERSION:'v17.5',A9_SQLITE_PATH:':memory:',
    A9_PRESALE_OPEN:'1',A9_PRESALE_HOT_WALLET_NAME:'fixture',A9_PRESALE_HOT_WALLET_ADDRESS:hot,
    A9_PRESALE_SALE_WALLET_ADDRESS:sale,A9_JETTON_MASTER_ADDRESS:'0:'+'3'.repeat(64),
    OPS_EXECUTE:'1',OPS_CONFIRM:'YES',TONCENTER_API_BASE:'https://offline.invalid/api/v2',A9_DELIVERY_EVENTS_V2:events};
  let sends=0;
  const d=createPayoutDaemon({db,env,executeFlag:true,logger:{},deliveryConnect:async()=>{throw Error('offline')},
    presaleA9Broadcaster:async()=>{sends++;return {txHash:hash(90)}},
    presaleRefundBroadcaster:async()=>assert.fail('refund'),
    payoutVerifier:async(_,o)=>o?.preflight?{state:'NOT_FOUND',scanComplete:true}:{state:'PENDING'}});
  const tc=d.presaleRunner.tonCenter;
  const o=await d.presaleEngine.createOrderIntent(buyer,null,1700000000,{skuId:'chest_bronze',idempotencyKey:'negative'});
  const tx={...row(),now:1700000001,account:sale};
  tx.in_msg={source:buyer,destination:sale,bounced:false,value:o.payTonNano,comment:o.memo};
  let chain=-239;
  tc.preferV3Inbound=true;
  tc._request=async()=>({ok:true,result:{init:{workchain:-1,root_hash:root},last:{workchain:-1,seqno:12}}});
  tc._requestV3=async path=>path.includes('masterchainInfo')?{last:{workchain:-1,seqno:12,global_id:chain}}:
    {transactions:path.includes(encodeURIComponent(sale))?[tx]:[]};
  const blocked=await d.presaleRunner.tick(1700000002);
  assert.equal(blocked.reconcileOnly,true);
  assert.deepEqual([blocked.confirmed,sends,await d.presaleEngine.repo.getScanCursor(sale)],[0,0,null]);
  chain=-3;
  const good=await d.presaleRunner.tick(1700000003);
  assert.deepEqual([good.confirmed,sends,(await d.presaleEngine.getOrder(o.orderId)).issuedCards.length],[1,1,0]);
});

test('a regressed head cannot release an already buffered prefix',async()=>{
  const s=harness();
  let calls=0;
  s.tc.fetchInboundTransfersSince=async()=>++calls===1?
    {transfers:[{txHash:hash(1),lt:'1',finality:'finalized'}],nextCursor:{lt:'1',hash:hash(1)},
      verifiedHead:20,highestBlock:18,scanComplete:false,truncated:true,reachedCursor:true,canAdvanceCursor:true}:
    {transfers:[],verifiedHead:17,highestBlock:16,scanComplete:true,reachedCursor:true};
  await blocked(s);
  s.prior=0;
  await blocked(s);
});

test('oversized continuation stops rereading and cannot commit a high-water cursor',async()=>{
  const s=harness();
  let calls=0;
  s.tc.fetchInboundTransfersSince=async()=>{
    calls++;
    return {transfers:Array.from({length:10001},(_,i)=>({txHash:hash(i+1),lt:String(i+1),finality:'finalized'})),
      nextCursor:{lt:'10001',hash:hash(10001)},verifiedHead:20,highestBlock:18,
      scanComplete:false,truncated:true,reachedCursor:true,canAdvanceCursor:true};
  };
  await blocked(s);
  const later=await s.runner.tick(1700000002);
  assert.equal(later.errors[0].code,'INBOUND_BACKLOG_UNAVAILABLE');
  assert.deepEqual([calls,s.ingested,s.saves,s.sends,s.releases],[1,0,0,0,0]);
});
