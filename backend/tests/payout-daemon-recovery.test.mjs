// Normal recurring runner, using a shared migrated in-memory ledger and synthetic chain results.
import test from 'node:test';
import { TonCenterClient } from '../src/toncenter.mjs';
import assert from 'node:assert/strict';
import { createPayoutDaemon, evaluateDaemonReadiness, recordRunnerHeartbeat } from '../src/payout-daemon.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';

const address = n => '0:' + n.repeat(64);
const hot = address('1'), master = address('2'), buyer = address('3'), now = 1700000000;
async function fixture(t) {
  const db = createSqliteD1(MIGRATIONS);
  const noNetwork = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(noNetwork.mock.callCount(),0));
  const env = {
    A9_SQLITE_PATH:':memory:', A9_NETWORK:'testnet', TONCENTER_API_BASE:'https://offline.invalid/api/v2',
    A9_PRESALE_OPEN:'1', A9_PRESALE_HOT_WALLET_NAME:'fixture', A9_PRESALE_HOT_WALLET_ADDRESS:hot,
    A9_JETTON_MASTER_ADDRESS:master, OPS_EXECUTE:'1', OPS_CONFIRM:'YES',
  };
  const f = {db, transfers:[], sends:0, refunds:0, scans:0, confirmed:false, outage:false};
  const inventory = {jettonWallet:address('4'),walletLt:'100',a9BalanceRaw:'9000000000000'};
  f.tc = {
    async fetchInboundTransfersSince() {
      f.scans++;
      if (f.outage) throw Error('OFFLINE_SCAN');
      return {transfers:f.transfers,scanComplete:true,reachedCursor:true};
    },
    fetchAccountBalanceNano:async()=>2000000000n,
    fetchHotWalletInventoryState:async()=>inventory,
    fetchHotWalletPayoutDebitLt:async()=>'99',
  };
  f.restart = (executeFlag = true) => createPayoutDaemon({
    db,env,tonCenter:f.tc,executeFlag,logger:{error(){}},
    presaleA9Broadcaster:async()=>{ f.sends++; return {txHash:'ab'.repeat(32)}; },
    presaleRefundBroadcaster:async()=>{ f.refunds++; throw Error('unexpected refund'); },
    payoutVerifier:async(p,opts)=>f.confirmed ? confirmedA9Fixture(p,hot,{master})
      : opts?.preflight ? {state:'NOT_FOUND',scanComplete:true} : {state:'PENDING'},
  });
  f.first = f.restart();
  f.order = await f.first.presaleEngine.createOrderIntent(buyer,null,now,{skuId:'chest_bronze',idempotencyKey:'offline-idem'});
  f.transfers = [{txHash:'bc'.repeat(32),from:buyer,to:hot,valueNano:f.order.payTonNano,
    utime:now+1,finality:'finalized',mcBlockSeqno:2,memo:f.order.memo}];
  f.cards = async()=> (await db.prepare('SELECT card_id FROM quest_cards ORDER BY card_id').all()).results;
  f.beat = ()=>db.prepare('SELECT last_seen_at,meta_json FROM runner_heartbeats').first();
  return f;
}

async function broadcast(f) {
  const first = await f.first.runOnce(now+2);
  assert.deepEqual(first.presale.errors,[]);
  assert.equal(first.presale.paid,1);
  assert.equal(f.sends,1);
  assert.deepEqual(await f.cards(),[]);
  f.transfers=[];
}

function guardOutbound(t,d) {
  const engine = d.presaleEngine;
  const guards = [
    [engine,'queueConfirmedPayouts'],[engine,'releaseExpiredOrRefundedReservations'],
    [engine,'processReferralCredits'],[engine.repo,'saveScanCursor'],
  ].map(([owner,method])=>t.mock.method(owner,method));
  return () => guards.forEach(g=>assert.equal(g.mock.callCount(),0,g.name));
}

test('a restarted daemon reconciles delayed receipts despite scan outage and blocks new activity',async t=>{
  const f = await fixture(t);
  await broadcast(f);
  const d = f.restart();
  f.outage=true;
  const unchanged = guardOutbound(t,d);
  const pending = await d.runOnce(now+8);
  assert.ok(pending.presale.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  assert.equal(pending.presale.completed,0);
  assert.deepEqual(await f.cards(),[]);
  f.confirmed=true;
  const done = await d.runOnce(now+22);
  assert.equal(done.presale.completed,1);
  assert.ok(done.presale.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  assert.equal(JSON.parse((await f.beat()).meta_json).status,'degraded');
  assert.equal(evaluateDaemonReadiness(d.state,d.config,now+22).ready,false);
  const received = await d.presaleEngine.getOrder(f.order.orderId);
  assert.equal(received.status,'COMPLETED');
  assert.equal(received.cardDeliveryStatus,'DONE');
  const ids = await f.cards();
  assert.equal(ids.length,3);
  await d.runOnce(now+40);
  unchanged();
  f.outage=false;
  const normal = await f.restart().runOnce(now+100);
  assert.deepEqual(normal.presale.errors,[]);
  assert.equal(JSON.parse((await f.beat()).meta_json).status,'ok');
  assert.deepEqual(await f.cards(),ids);
  assert.equal(f.sends,1);
  assert.equal(f.refunds,0);
});

test('a paid buyer card job recovers independently of an unavailable inbound index',async t=>{
  const f = await fixture(t);
  await broadcast(f);
  f.confirmed=true;
  const d = f.restart();
  const cards=d.presaleEngine.questCardEngine;
  const interrupted=t.mock.method(cards,'mintChestCards',async()=>{throw Error('offline interrupted job');});
  await d.runOnce(now+20);
  assert.equal(interrupted.mock.callCount(),1);
  const order = await d.presaleEngine.getOrder(f.order.orderId);
  assert.equal(order.status,'COMPLETED');
  assert.equal(order.cardDeliveryStatus,'PENDING');
  f.outage=true;
  const restarted = f.restart();
  const unchanged = guardOutbound(t,restarted);
  const retry = await restarted.runOnce(now+100);
  assert.ok(retry.presale.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  assert.equal((await restarted.presaleEngine.getOrder(f.order.orderId)).cardDeliveryStatus,'DONE');
  const ids = await f.cards();
  assert.equal(ids.length,3);
  await restarted.runOnce(now+200);
  assert.deepEqual(await f.cards(),ids);
  unchanged();
  assert.equal(f.sends,1);
  assert.equal(f.refunds,0);
});

test('a dry-run scan outage never writes a receipt or completes a card job',async t=>{
  const f = await fixture(t);
  await broadcast(f);
  f.confirmed=true;
  f.outage=true;
  const dry = f.restart(false);
  const before=f.db.dump();
  const result=await dry.presaleRunner.tick(now+22);
  assert.ok(result.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  assert.equal(f.db.dump(),before);
});

test('reentry during inventory cannot restart the scan or publish a competing heartbeat',async t=>{
  const f = await fixture(t);
  const d = f.first;
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const original = f.tc.fetchHotWalletInventoryState;
  let calls = 0;
  f.tc.fetchHotWalletInventoryState=async()=>{
    if (++calls===1) { entered.resolve(); await gate.promise; }
    return original();
  };
  const first=d.runOnce(now+2);
  await Promise.race([entered.promise,first.then(()=>assert.fail('inventory stage did not run'))]);
  try {
    const second = await d.runOnce(now+12);
    assert.equal(second.skipped,true);
    assert.equal(f.scans,1);
    assert.equal(await f.beat(),null);
  } finally { gate.resolve(); await first; }
  assert.equal((await f.beat()).last_seen_at,now+2);
  assert.equal(d.state.ticks,1);
  f.transfers=[];
  await d.runOnce(now+20);
  assert.equal(d.state.ticks,2);
  assert.equal((await f.beat()).last_seen_at,now+20);
  assert.equal(f.sends,1);
});

async function queueA9AndRefund(f) {
  const e=f.first.presaleEngine;
  const [tx] = f.transfers;
  assert.equal((await e.ingestInbound(tx,now+2,{requireIndexedTime:true})).action,'CONFIRM');
  assert.equal(await e.queueConfirmedPayouts(now+2),1);
  const other=address('5');
  const cancelled=await e.createOrderIntent(other,null,now+3,{skuId:'chest_bronze',idempotencyKey:'cancelled-1'});
  await e.cancelUnpaidOrder(other,cancelled.orderId,now+4);
  const late = {...tx,txHash:'ef'.repeat(32),from:other,memo:cancelled.memo,utime:now+8};
  assert.equal((await e.ingestInbound(late,now+9,{requireIndexedTime:true})).action,'REFUND');
  const read=async()=>(await f.db.prepare('SELECT kind,status,attempts FROM presale_payouts ORDER BY kind').all()).results;
  const initial = await read();
  assert.deepEqual(initial,[{kind:'A9',status:'PENDING',attempts:0},{kind:'REFUND',status:'PENDING',attempts:0}]);
  return async()=>assert.deepEqual(await read(),initial);
}

test('an inbound outage leaves unsent A9 and refunds queued for a healthy scan',async t=>{
  const f = await fixture(t);
  const stillQueued=await queueA9AndRefund(f);
  f.outage=true;
  const d=f.restart();
  const unchanged=guardOutbound(t,d);
  const r=await d.runOnce(now+16);
  assert.ok(r.presale.errors.some(e=>e.message.includes('OFFLINE_SCAN')));
  await stillQueued();
  unchanged();
  assert.equal(f.sends,0);
  assert.equal(f.refunds,0);
});

test('an incomplete delayed receipt cannot unlock a buyer card job during an outage',async t=>{
  const f = await fixture(t);
  await broadcast(f);
  f.outage=true;
  const d=f.restart();
  let verified = 0;
  d.presaleRunner.payoutVerifier=async p=>{
    verified++;
    const receipt=confirmedA9Fixture(p,hot,{master});
    receipt.a9Receipt.recipientOwner=address('7');
    return receipt;
  };
  await d.runOnce(now+22);
  assert.equal(verified,1);
  assert.notEqual((await d.presaleEngine.getOrder(f.order.orderId)).status,'COMPLETED');
  assert.deepEqual(await f.cards(),[]);
  assert.equal(f.sends,1);
});

test('newer delivery receipts remain reachable behind an entire unsent batch',async t=>{
  const f=await fixture(t);
  await broadcast(f);
  // The normal batch contains 50 rows. During a scan outage none of these
  // earlier unsent rows can progress, so filtering must happen before LIMIT.
  const pending = Array.from({length:51},(_,i)=>f.db.prepare(
    "INSERT INTO presale_payouts (payout_id,kind,recipient,amount,query_id,status,created_at,updated_at) VALUES (?,'A9',?,'1',?,'PENDING',?,?)",
  ).bind('fixture-'+i,buyer,String(i+1),now-1,now-1));
  await f.db.batch(pending);
  f.outage=true;
  f.confirmed=true;
  const d=f.restart();
  const result=await d.runOnce(now+32);
  assert.equal(result.presale.completed,1);
  assert.equal((await f.db.prepare("SELECT count(*) AS n FROM presale_payouts WHERE status='PENDING' AND attempts=0").first()).n,51);
  assert.equal((await d.presaleEngine.getOrder(f.order.orderId)).cardDeliveryStatus,'DONE');
  assert.equal(f.sends,1);
  assert.equal(f.refunds,0);
});

for (const [label,page,failIngest] of [
  ['null transfer', {transfers:[null]}],
  ['empty transfer', {transfers:[{}]}],
  ['bare list instead of a scan page', [{}]],
  ['string scan flags', {transfers:[],scanComplete:'false',canAdvanceCursor:'false'}],
  ['failed ingest', {scanComplete:true,canAdvanceCursor:true}, true],
]) {
  test(label+' blocks sends, capacity release and cursor advancement',async t=>{
    const f=await fixture(t);
    const d=f.first;
    const e=d.presaleEngine;
    const [tx]=f.transfers;
    const stillQueued=await queueA9AndRefund(f);
    const unchanged=guardOutbound(t,d);
    const nextCursor={lt:'900',hash:'cd'.repeat(32)};
    f.tc.fetchInboundTransfersSince=async()=>Array.isArray(page) ? page : {transfers:[tx],nextCursor,...page};
    const ingest=failIngest && t.mock.method(e,'ingestInbound',async()=>{throw Error('OFFLINE_INGEST');});
    const result=await d.runOnce(now+15);
    if (failIngest) assert.equal(ingest.mock.callCount(),1);
    assert.equal(f.sends,0);
    assert.equal(f.refunds,0);
    assert.equal(result.presale.paid,0);
    unchanged();
    assert.equal(await e.repo.getScanCursor(hot),null);
    await stillQueued();
    assert.ok(result.presale.errors.length>0);
    assert.equal(JSON.parse((await f.beat()).meta_json).status,'degraded');
  });
}

test('two instances sharing a runner ID keep a degraded heartbeat until a later healthy second',async()=>{
  const db=createSqliteD1(MIGRATIONS);
  const runnerId='fixture-shared';
  const instance=source=>(nowSec,status)=>recordRunnerHeartbeat(db,{
    runnerId,network:'testnet',nowSec,meta:{source,status,executeLive:true},
  });
  const first=instance('first'), second=instance('second');
  const heartbeat=async()=>{
    const row=await db.prepare('SELECT last_seen_at,meta_json FROM runner_heartbeats WHERE runner_id=?').bind(runnerId).first();
    return {time:row.last_seen_at,...JSON.parse(row.meta_json)};
  };
  await first(now,'ok');
  await second(now,'degraded');
  const failure={time:now,source:'second',status:'degraded',executeLive:true};
  assert.deepEqual(await heartbeat(),failure);
  await first(now-1,'ok');
  assert.deepEqual(await heartbeat(),failure);
  await first(now,'ok');
  assert.deepEqual(await heartbeat(),failure);
  await first(now+1,'ok');
  assert.deepEqual(await heartbeat(),{time:now+1,source:'first',status:'ok',executeLive:true});
});

test('a receipt crossing a second makes its buyer cards due in the same tick', async t => {
  const f=await fixture(t);
  await broadcast(f);
  f.confirmed=true;
  const d=f.restart();
  const wall=t.mock.method(Date,'now',()=>1700000070000);
  const verify=d.presaleRunner.payoutVerifier;
  d.presaleRunner.payoutVerifier=async (...args)=>{
    wall.mock.mockImplementation(()=>1700000071000);
    return verify(...args);
  };
  const result=await d.runOnce(now+70);
  assert.equal(result.presale.completed,1);
  assert.equal((await d.presaleEngine.getOrder(f.order.orderId)).cardDeliveryStatus,'DONE');
  assert.equal(f.sends,1);
});

test('v2 distinguishes a real empty history from a malformed scan response', async () => {
  let page;
  const client = new TonCenterClient({
    apiBase:'https://offline.invalid/api/v2',minIntervalMs:0,
    fetchImpl:async()=>({ok:true, json:async()=>page}),
  });
  for (const fetchPage of [()=>client.fetchInboundTransfers(hot), ()=>client.fetchInboundTransfersSince(hot)]) {
    for (const result of [null, {}, [null], [{}]]) {
      page={ok:true,result};
      await assert.rejects(fetchPage(), /Invalid inbound transaction/);
    }
    page={ok:true,result:[]};
    const empty=await fetchPage();
    assert.deepEqual(empty.transfers ?? empty,[]);
  }
});
