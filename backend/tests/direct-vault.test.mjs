import assert from 'node:assert/strict';
import test from 'node:test';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {upgrade,upgradeVault,shadowRollbackPreflight} from '../db/drafts/direct-upgrade.mjs';
import {directScripts} from '../db/drafts/direct-scripts.mjs';
import {checkStandaloneD1,DIRECT_MIGRATION,DIRECT_BLIND_MIGRATION,VAULT_MIGRATION,DIRECT_VAULT_MIGRATION} from '../src/v175/database.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import {PresaleEngine} from '../src/presale-hotwallet.mjs';
import {D1PresaleRepo} from '../src/d1-presale-repo.mjs';
import {D1PromoBudgetLedger} from '../src/promo-budget.mjs';
import {BLIND_CHEST_VERSION} from '../src/paid-chest-rewards.mjs';

async function setup(t,direct,workerd=false) {
  const api=await guardedCheckout(t,workerd,!direct,direct,{chestRewardVersion:BLIND_CHEST_VERSION,
    simulatedBlockTime:workerd ? ()=>Math.floor(Date.now()/1000) : undefined});
  const {DB,env,wallet}=api;
  if (!direct) await upgradeVault(DB);
  env.A9_ORDINARY_ORDER_GUARD='1';
  const origin='https://a9.lat';
  const client=privateClient({surface:'web',origin,request:api.transport(origin)});
  t.after(()=>client.clear());
  await client.login(api.connect(origin));
  const post=(quantity,key='vault-checkout-001',skuId='chest_v3_bronze')=>client.post(
    '/api/presale/'+(direct?'direct-intent':'intent'),{walletAddress:wallet,skuId,openMode:'INSTANT',quantity},key);
  const sign=(order,tonNano=order.payTonNano)=>client.post('/api/wallet/signing-review',
    {action:'presale',queryId:'0',refId:order.orderId,...(direct?{startProof:order.startProof}:{}),
     transaction:buildV15PresaleTx({payTo:direct?friendlyWallet(order.payTo):order.payTo,
        tonNano,memo:order.memo,network:'mainnet',expiresAt:order.expiresAt})});
  const engine=new PresaleEngine({repo:new D1PresaleRepo({db:DB}),open:true,network:'mainnet',
    saleWalletAddress:env.A9_TEAM_WALLET_ADDRESS,hotWalletAddress:env.A9_PRESALE_HOT_WALLET_ADDRESS,
    jettonMasterAddress:env.A9_JETTON_MASTER_ADDRESS,budgetLedger:new D1PromoBudgetLedger({db:DB}),
    randomFn:()=>0.55,chestRewardVersion:BLIND_CHEST_VERSION});
  let seq=0;
  const store=async order=>{
    const now=Math.floor(Date.now()/1000);
    const tx={txHash:(++seq).toString(16).padStart(64,'0'),from:wallet,to:order.payTo,valueNano:order.payTonNano,
      utime:now,finality:'finalized',mcBlockSeqno:2,memo:order.memo};
    assert.equal((await engine.ingestInbound(tx,now,{requireIndexedTime:true})).action,'CONFIRM');
    await assert.rejects(DB.prepare("UPDATE presale_orders SET status='PAYOUT_PENDING' WHERE order_id=?")
      .bind(order.orderId).run(),/BOX_OPENING_REQUIRED/);
    await assert.rejects(DB.prepare(`INSERT INTO presale_payouts(payout_id,order_id,kind,recipient,amount,query_id,status,created_at,updated_at)
      VALUES(?,?,'A9',?,'1','1','PENDING',1,1)`).bind('a9:'+order.orderId,order.orderId,wallet).run(),/BOX_OPENING_REQUIRED/);
    await engine.queueConfirmedPayouts(now+1);
    assert.equal((await engine.repo.getOrder(order.orderId)).status,'BOX_STORED');
  };
  return {...api,post,sign,store,engine,
    open:(items,key='vault-open-001')=>client.post('/api/presale/boxes/open',{walletAddress:wallet,items},key)};
}

for (const direct of [false,true]) {
  test('V9.1 signature binds 10 units, one fee and a vault-capable runner. Direct='+direct,async t=>{
    const {DB,post,sign}=await setup(t,direct);
    await DB.prepare(`UPDATE runner_heartbeats SET meta_json=json_set(meta_json,
      '$.inventory.presale.a9Raw','22000000000000000','$.inventory.presale.a9AvailableRaw','22000000000000000')`).run();
    const key='ten-legendary-boxes',sku='chest_v3_prism';
    const order=await post(10,key,sku);
    assert.equal(order.payTonNano,'999960000000');
    assert.equal(order.quantity,10);
    assert.equal((await post(10,key,sku)).orderId,order.orderId);
    await assert.rejects(post(9,key,sku),{code:'IDEMPOTENCY_CONFLICT'});
    for (const wrong of ['999900000000','1000500000000','100050000000']) {
      await assert.rejects(sign(order,wrong),{code:'SIGNING_TRANSACTION_MISMATCH'});
    }
    await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.blindBoxVaultV1')").run();
    await assert.rejects(sign(order),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
    await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.blindBoxVaultV1',json('true'))").run();
    if (direct) assert.equal((await shadowRollbackPreflight(DB)).mode,'RETAIN_V3');
    await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.singularityT5')").run();
    if (direct) assert.equal((await shadowRollbackPreflight(DB)).mode,'BLOCKED');
    await assert.rejects(sign(order),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
    await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.singularityT5',json('true'))").run();
    await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.realmRewardsV10')").run();
    await assert.rejects(sign(order),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
    await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.realmRewardsV10',json('true'))").run();
    await sign(order);
    await assert.rejects(sign(order),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
    const row=await DB.prepare('SELECT count(*) n, min(amount) amount FROM wallet_payment_intents').first();
    assert.deepEqual(row,{n:1,amount:order.payTonNano});
  });

  test('V9.1 Miniflare guards payments, openings and repeat purchases. Direct='+direct,async t=>{
    const {DB,post,sign,store,open}=await setup(t,direct,true);
    const order=await post(10);
    await sign(order);
    const next=()=>post(1,'vault-checkout-002');
    await assert.rejects(next(),{code:'DIRECT_ORDER_UNRESOLVED'});
    await store(order);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,0);
    await open([{orderId:order.orderId,number:1}]);
    await DB.prepare('UPDATE presale_payouts SET ambiguous=1').run();
    await assert.rejects(next(),{code:'DIRECT_ORDER_UNRESOLVED'});
    await DB.prepare('UPDATE presale_payouts SET ambiguous=0').run();
    const second=await next();
    await sign(second);
    await store(second);
    const pair=[{orderId:order.orderId,number:2},{orderId:second.orderId,number:1}];
    await assert.rejects(open(pair,'cross-order-open'),{code:'INVALID_BOX_SELECTION',status:400});
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,1);
    for (const [index,item] of pair.entries()){
      const result=await open([item],'single-vault-'+index);
      assert.equal(result.boxes.length,1);
      assert.equal(result.boxes[0].orderId,item.orderId);
    }
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,3);
    assert.equal((await post(2,'vault-checkout-003')).quantity,2);
    if (direct) {
      const rollback=await shadowRollbackPreflight(DB);
      assert.equal(rollback.oldRunnerCanWrite,false);
    }
  });

  test('V9.1 repeat checkout requires intact payment, reservation and opening receipts. Direct='+direct,async t=>{
    const api=await setup(t,direct);
    const {DB,post,sign,open}=api;
    const buy=async(quantity,key)=>{
      const order=await post(quantity,key);
      await sign(order);
      await api.settle(order);
      return order.orderId;
    };
    const first=await buy(1,'first-vault-order');
    const next=()=>post(2,'second-vault-order');
    await DB.prepare("UPDATE presale_inbound_txs SET anomaly_status='OPEN'").run();
    await assert.rejects(next(),{code:'DIRECT_ORDER_UNRESOLVED'});
    await DB.prepare("UPDATE presale_inbound_txs SET anomaly_status=NULL").run();
    await DB.prepare("UPDATE presale_order_reservations SET released_bonus_raw='1'").run();
    await assert.rejects(next(),{code:'DIRECT_ORDER_UNRESOLVED'});
    await DB.prepare("UPDATE presale_order_reservations SET released_bonus_raw=CAST(reserved_bonus_raw-settled_bonus_raw AS TEXT)").run();
    const second=await buy(2,'second-vault-order');
    for (const item of [{orderId:first,number:1},{orderId:second,number:1},{orderId:second,number:2}]) {
      await open([item],'single-'+item.orderId+'-'+item.number);
      await api.deliverBoxes();
    }
    assert.equal((await DB.prepare("SELECT count(*) n FROM presale_orders WHERE status='COMPLETED'").first()).n,2);
    const third=()=>post(1,'third-vault-order');
    const {payout_tx_hash:hash}=await DB.prepare('SELECT payout_tx_hash FROM presale_orders WHERE order_id=?').bind(second).first();
    await DB.prepare("UPDATE presale_orders SET payout_tx_hash='bad' WHERE order_id=?").bind(second).run();
    await assert.rejects(third(),{code:'DIRECT_ORDER_UNRESOLVED'});
    await DB.prepare("UPDATE presale_orders SET payout_tx_hash=? WHERE order_id=?").bind(hash,second).run();
    assert.equal((await third()).quantity,1);
  });
}

test('V9.1 receipt cannot reuse any parent payment, including a Base64 alias',async t=>{
  const {engine,wallet,env}=await setup(t,true);
  const orderId='box_'+'1'.repeat(32);
  const p={orderId,payoutId:'a9:'+orderId,kind:'A9',recipient:wallet,amount:'123',queryId:'17',inboundTxHash:null};
  const proof={senderTxHash:'aa'.repeat(32),recipientTxHash:'bb'.repeat(32),messageHash:'cc'.repeat(32),
    master:env.A9_JETTON_MASTER_ADDRESS,chainId:'-239',queryId:'17',amountRaw:p.amount,
    recipientOwner:wallet,senderOwner:env.A9_PRESALE_HOT_WALLET_ADDRESS,
    recipientWallet:'0:'+'d'.repeat(64),senderWallet:'0:'+'e'.repeat(64)};
  const verify=hash=>engine._verifyReceipt(p,async()=>({state:'CONFIRMED',txHash:proof.recipientTxHash,
    a9Receipt:proof,matchedQueryId:'17',scanComplete:true}),null,undefined,true,
    {orderId,parents:[{hash:'11'.repeat(32)},{hash}]});
  assert.equal((await verify('22'.repeat(32))).state,'CONFIRMED');
  for(const hash of [null,'broken','11'.repeat(32),proof.messageHash,proof.senderTxHash,
    Buffer.from(proof.recipientTxHash,'hex').toString('base64')]) {
    assert.equal((await verify(hash)).state,'PENDING');
  }
});

test('a standalone vault can acquire Direct protection without replaying its DDL',async t=>{
  const {DB}=await guardedCheckout(t,false,true);
  assert.equal(await upgradeVault(DB),true);
  assert.equal(await upgradeVault(DB),false);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  assert.equal(await upgrade(DB),true);
  assert.equal(await upgrade(DB),false);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
});

test('0007 upgrade refuses an enabled ledger and never resets the Direct epoch',async t=>{
  const {DB}=await guardedCheckout(t,false,true);
  const {original,blind}=directScripts();
  await DB.batch([...[original,blind].flatMap(source=>source.split('-- statement').map(sql=>DB.prepare(sql.trim()))),
    DB.prepare('INSERT INTO direct_control VALUES (1,1,7)'),
    DB.prepare('INSERT INTO d1_migrations(name) VALUES(?),(?)').bind(DIRECT_MIGRATION,DIRECT_BLIND_MIGRATION)]);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  await assert.rejects(upgradeVault(DB),/DIRECT_UPGRADE_REQUIRED/);
  await assert.rejects(upgrade(DB),/UNIQUE/);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  await DB.prepare('UPDATE direct_control SET enabled=0,epoch=8').run();
  assert.equal(await upgrade(DB),true);
  assert.deepEqual(await DB.prepare('SELECT enabled,epoch FROM direct_control').first(),{enabled:0,epoch:8});
  assert.deepEqual(await checkStandaloneD1(DB),[]);
});

test('Direct upgrade rechecks existing sealed and delivered orders without rewriting them',async t=>{
  const api=await setup(t,false);
  const {DB,post,sign,open}=api;
  const buy=async key=>{
    const order=await post(1,key);
    await sign(order);
    await api.settle(order);
    return order.orderId;
  };
  const first=await buy('before-direct-1');
  await open([{orderId:first,number:1}]);
  await assert.rejects(upgrade(DB),/UNIQUE/);
  await api.deliverBoxes();
  const second=await buy('before-direct-2');
  const snapshot=async()=>Promise.all(['presale_box_items','presale_box_openings','presale_payouts'].map(
    async name=>(await DB.prepare('SELECT * FROM '+name).all()).results));
  const before=await snapshot();
  await DB.prepare("UPDATE presale_inbound_txs SET anomaly_status='OPEN' WHERE order_id=?").bind(second).run();
  await assert.rejects(upgrade(DB),/CHECK constraint/);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  assert.deepEqual(await snapshot(),before);
  await DB.prepare('UPDATE presale_inbound_txs SET anomaly_status=NULL WHERE order_id=?').bind(second).run();
  assert.equal(await upgrade(DB),true);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  assert.deepEqual(await snapshot(),before);
});

test('0009 to 0012 is disabled-only and retains the old 32-card reward alongside the new 33-card reward',async t=>{
  const {DB}=await guardedCheckout(t,false,true);
  const {original,blind,vault,guard}=directScripts();
  await DB.batch([...[original,blind,vault,guard].flatMap(source=>source.split('-- statement').map(sql=>DB.prepare(sql.trim()))),
    DB.prepare('INSERT INTO direct_control VALUES (1,1,7)'),
    DB.prepare('INSERT INTO d1_migrations(name) VALUES(?),(?),(?),(?)')
      .bind(DIRECT_MIGRATION,DIRECT_BLIND_MIGRATION,VAULT_MIGRATION,DIRECT_VAULT_MIGRATION)]);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  await assert.rejects(upgrade(DB),/UNIQUE/);
  await DB.prepare('UPDATE direct_control SET enabled=0,epoch=8').run();
  assert.equal(await upgrade(DB),true);
  assert.equal(await upgrade(DB),false);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  const result=await DB.prepare("SELECT sku,cards FROM direct_blind_rewards WHERE bonus='950000000000000' ORDER BY sku").all();
  assert.deepEqual(result.results.map(r=>[r.sku,JSON.parse(r.cards)]),[
    ['chest_v3_legendary',{T4:2,T3:20,T2:10}],['chest_v3_prism',{T5:1,T4:2,T3:20,T2:10}],['chest_v3_singularity',{T5:1,T4:2,T3:20,T2:10}]]);
});

for (const direct of [false,true]) test('V10 equal-amount Prism reveals and manual next via API. Direct='+direct,async t=>{
  const {DB,post,sign,store,open,engine}=await setup(t,direct);
  const samples=[0.96,0.98];
  engine.randomFn=()=>samples.shift();
  const sku='chest_v3_prism';
  const order=await post(2,'prism-order-1',sku);
  await sign(order);
  await store(order);
  assert.equal(samples.length,0);
  assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,0);
  const box=number=>[{orderId:order.orderId,number}];
  const one=await open(box(1),'prism-next-1');
  assert.equal(one.boxes[0].reward.rewardId,5);
  assert.equal(one.boxes[0].reward.cards[0].tier,'T4');
  assert.equal((await DB.prepare('SELECT count(*) n FROM presale_box_items WHERE opening_id IS NULL').first()).n,1);
  const [a,b]=await Promise.all([open(box(2),'prism-next-2'),open(box(2),'prism-next-2')]);
  assert.equal(a.openingId,b.openingId);
  assert.notEqual(a.openingId,one.openingId);
  assert.equal(a.boxes[0].reward.a9Raw,one.boxes[0].reward.a9Raw);
  assert.equal(a.boxes[0].reward.rewardId,6);
  assert.equal(a.boxes[0].reward.cards[0].tier,'T5');
  assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,2);
  assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,1);
  assert.notEqual((await post(1,'prism-order-2',sku)).orderId,order.orderId);
});

test('V10 upgrades registered 0010 without replaying 0010 or enabling Direct',async t=>{
  const {DB}=await guardedCheckout(t,false,true);
  const {original,blind,vault,guard,prism}=directScripts();
  const {SINGULARITY_MIGRATION}=await import('../src/v175/database.mjs');
  await DB.batch([...[original,blind,vault,guard,prism].flatMap(s=>s.split('-- statement').map(q=>DB.prepare(q.trim()))),
    DB.prepare('INSERT INTO direct_control VALUES (1,0,8)'),
    DB.prepare('INSERT INTO d1_migrations(name) VALUES(?),(?),(?),(?),(?)')
      .bind(DIRECT_MIGRATION,DIRECT_BLIND_MIGRATION,VAULT_MIGRATION,DIRECT_VAULT_MIGRATION,SINGULARITY_MIGRATION)]);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  assert.equal(await upgrade(DB),true);
  assert.equal(await upgrade(DB),false);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  assert.deepEqual(await DB.prepare('SELECT enabled,epoch FROM direct_control').first(),{enabled:0,epoch:8});
});
