import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import {upgrade,switchDirect} from '../db/drafts/direct-upgrade.mjs';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {pinnedWalletAddress} from '../src/v175/address.mjs';
import {normalizeFixture} from './helpers/direct-preflight.mjs';
const ddl=readFileSync(new URL('../db/drafts/direct-wallet-v1.sql',import.meta.url),'utf8');
async function historical(t,encoded=null,registered=false){
  const target='0:'+'a9'.repeat(32);
  const f=await isolatedCheckout(t,encoded?{teamAddress:target,formatTransfer:tx=>({...tx,
    txHash:encoded.hash,from:tx.from.toUpperCase(),to:target.toUpperCase()})}:{}),{DB,wallet,env}=f,origin='https://a9.lat';
  if(encoded)env.A9_TEAM_WALLET_ADDRESS=friendlyWallet(target);
  const c=privateClient({surface:'web',origin,request:f.transport(origin)});
  t.after(()=>c.clear());await c.login(f.connect(origin));
  const body={walletAddress:wallet,skuId:encoded?.skuId||'chest_silver',openMode:'INSTANT'};
  const o=await c.post('/api/presale/intent',body,'before-direct');
  if(encoded){
    assert.equal(o.payTo,friendlyWallet(target));
    await c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,
      transaction:buildV15PresaleTx({payTo:o.payTo,tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})});
  }
  await f.settle(o);
  const p=await DB.prepare('SELECT * FROM presale_payouts').first();
  const i=await DB.prepare('SELECT * FROM presale_inbound_txs').first();
  const master=env.A9_JETTON_MASTER_ADDRESS,hot=env.A9_PRESALE_HOT_WALLET_ADDRESS;
  const token=owner=>pinnedWalletAddress({owner,jettonMaster:master});
  const inbound={txHash:i.tx_hash,from:wallet,to:o.payTo,valueNano:o.payTonNano,utime:i.created_at,
    memo:o.memo,finality:'finalized',mcBlockSeqno:2};
  const proof={state:'CONFIRMED',scanComplete:true,matchedQueryId:p.query_id,txHash:'de'.repeat(32),
    a9Receipt:{chainId:'-239',master,senderOwner:hot,recipientOwner:wallet,
      senderWallet:await token(hot),recipientWallet:await token(wallet),queryId:p.query_id,amountRaw:p.amount,
      messageHash:'34'.repeat(32),senderTxHash:'ab'.repeat(32),recipientTxHash:'de'.repeat(32)}};
  if(encoded){
    assert.deepEqual([i.sender,i.to_address,i.tx_hash],[wallet.toUpperCase(),target.toUpperCase(),encoded.hash]);
    assert.equal((await DB.prepare('SELECT target_address FROM wallet_payment_intents').first()).target_address,target);
  }
  if(encoded||registered){
    assert.equal(await upgrade(DB),true);
    assert.equal(await switchDirect(DB,0,true),1);
  }else{
    await DB.batch(ddl.split('-- statement').map(s=>DB.prepare(s.trim())));
    await DB.prepare('INSERT INTO direct_control VALUES(1,1,1)').run();
  }
  // After the historical replay, simulate draining the retired daemon and
  // starting the existing isolated Worker heartbeat fixture at its own clock.
  await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1 WHERE runner_id<>'isolated'").run();
  await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.directV3',json('true'),'$.directSale',?,'$.directHot',?,'$.directMaster',?) WHERE runner_id='isolated'")
    .bind(encoded?target:env.A9_TEAM_WALLET_ADDRESS,env.A9_PRESALE_HOT_WALLET_ADDRESS,env.A9_JETTON_MASTER_ADDRESS).run();
  env.A9_DIRECT_V1='1';
  const post=()=>c.post('/api/presale/direct-intent',body,'after-direct');
  await assert.rejects(post(),/DIRECT_ORDER_UNRESOLVED/);
  const migrate=async (scan,verify)=> {
    const {restoreReceipt}=await import('../db/drafts/direct-history.mjs');
    return restoreReceipt(DB,o.orderId,{hot,master,sale:encoded?target:o.payTo,scan,verify});
  };
  const scan=async()=>({transfers:[inbound],scanComplete:true,reachedCursor:true,verifiedHead:5});
  const verify=async()=>proof;
  return {DB,o,wallet,post,migrate,scan,verify,inbound,proof,target};
}
test('pre-V3 completion requires independent incoming and outgoing proof; rerun is idempotent',async t=>{
  const f=await historical(t);
  assert.equal(await f.migrate(f.scan,f.verify),true);
  assert.equal(await f.migrate(f.scan,f.verify),true);
  assert.equal((await f.DB.prepare('SELECT count(*) n FROM direct_receipts').first()).n,1);
  assert.equal((await f.post()).paymentAction,'START');
});
test('unproven historical receipt, duplicate memo, wrong wallet or changed payout remains locked',async t=>{
  const f=await historical(t),page=await f.scan();
  for(const pageChange of [{transfers:[]},{scanComplete:false},{reachedCursor:false},{verifiedHead:1},
    {transfers:[f.inbound,f.inbound]},{transfers:[{...f.inbound,finality:'pending'}]}]){
    assert.equal(await f.migrate(async()=>({...page,...pageChange}),f.verify),false);
  }
  for(const change of [{senderWallet:f.wallet},{recipientOwner:f.o.payTo},{amountRaw:'1'},{senderTxHash:f.inbound.txHash}]){
    assert.equal(await f.migrate(f.scan,async()=>({...f.proof,a9Receipt:{...f.proof.a9Receipt,...change}})),false);
  }
  assert.equal(await f.migrate(f.scan,async()=>{
    await f.DB.prepare('UPDATE presale_payouts SET ambiguous=1').run();
    return f.proof;
  }),false);
  assert.equal((await f.DB.prepare('SELECT count(*) n FROM direct_receipts').first()).n,0);
  await assert.rejects(f.post());
});
test('historical alias with conflicting authenticated payer cannot be normalized',async t=>{
  const f=await historical(t);
  await f.DB.prepare('UPDATE presale_orders SET wallet_address=?,wallet_key=NULL').bind(friendlyWallet(f.wallet)).run();
  await f.DB.prepare('UPDATE presale_inbound_txs SET sender=?').bind(f.o.payTo).run();
  await assert.rejects(normalizeFixture(f.DB),/UNVERIFIED_HISTORY/);
  assert.equal((await f.DB.prepare('SELECT wallet_key FROM presale_orders').first()).wallet_key,null);
});

test('preflight accepts two verified mainnet aliases of the quoted payer',async t=>{
  const f=await historical(t);
  const alias=friendlyWallet(f.wallet);
  await f.DB.prepare('UPDATE presale_orders SET wallet_address=?,wallet_key=?').bind(alias,alias).run();
  await normalizeFixture(f.DB);
  const row=await f.DB.prepare('SELECT wallet_key,wallet_address FROM presale_orders').first();
  assert.deepEqual(row,{wallet_key:f.wallet,wallet_address:f.wallet});
  assert.equal(await f.migrate(f.scan,f.verify),true);
  assert.equal((await f.post()).paymentAction,'START');
});
test('payer changes between preflight and batch cause rollback before normalization',async t=>{
  const f=await historical(t);
  await f.DB.prepare('UPDATE presale_orders SET wallet_address=?,wallet_key=NULL').bind(friendlyWallet(f.wallet)).run();
  const batch=f.DB.batch.bind(f.DB);
  t.mock.method(f.DB,'batch',async stmts=>{
    await f.DB.prepare('UPDATE presale_inbound_txs SET sender=?').bind(f.o.payTo).run();
    return batch(stmts);
  });
  await assert.rejects(normalizeFixture(f.DB));
  assert.equal((await f.DB.prepare('SELECT wallet_key FROM presale_orders').first()).wallet_key,null);
});
test('historical evidence rejects contradictory payout and inbound pages',async t=>{
  const f=await historical(t);
  for(const extra of [{canAdvanceCursor:false},{scanIncomplete:true},{hasUnfinalized:true},{truncated:true}]){
    assert.equal(await f.migrate(async()=>({...await f.scan(),...extra}),f.verify),false);
    assert.equal(await f.migrate(f.scan,async()=>({...f.proof,...extra})),false);
  }
  assert.equal((await f.DB.prepare('SELECT count(*) n FROM direct_receipts').first()).n,0);
});

const encodedOrders=['chest_bronze','chest_silver'].map((skuId,index)=>{
  const hex=(index?'fbff':'ffff').repeat(16);
  return {skuId,hex,hash:Buffer.from(hex,'hex').toString('base64')};
});
for(const encoded of encodedOrders)test('legacy review + raw upper + padded Base64 must bind without rewriting '+encoded.skuId,async t=>{
  const f=await historical(t,encoded);
  const snapshot=async()=>Promise.all(['presale_orders','wallet_payment_intents','presale_inbound_txs','presale_payouts']
    .map(name=>f.DB.prepare('SELECT * FROM '+name).first()));
  const before=await snapshot();
  assert.equal(await f.migrate(f.scan,f.verify),true);
  const alternate=async payTo=>{
    assert.equal(payTo,f.target);
    return {...await f.scan(),transfers:[{...f.inbound,from:f.wallet.toUpperCase(),to:f.target.toUpperCase(),txHash:encoded.hex}]};
  };
  assert.equal(await f.migrate(alternate,f.verify),true);
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual((await f.DB.prepare('SELECT inbound FROM direct_receipts').all()).results,[{inbound:encoded.hash}]);
  assert.equal((await f.post()).paymentAction,'START');
});
test('legacy receipt needs two distinct finalized reads and a unique full inbound hash',async t=>{
  const encoded=encodedOrders[1],f=await historical(t,encoded),page=await f.scan();
  for(const change of [{txHash:encoded.hash.toUpperCase()},{txHash:encoded.hash.slice(0,-2)+'9='},
    {txHash:encoded.hash+' '},{from:f.target},{to:f.wallet},{to:' '+f.target},{to:'00:'+f.target.slice(2)},
    {to:f.o.payTo.slice(0,-1)+(f.o.payTo.endsWith('x')?'y':'x')},{valueNano:'1'},{finality:'pending'}]){
    assert.equal(await f.migrate(async()=>({...page,transfers:[{...f.inbound,...change}]}),f.verify),false);
  }
  const alias={...f.inbound,memo:'unrelated',txHash:encoded.hex};
  assert.equal(await f.migrate(async()=>({...page,transfers:[f.inbound,alias]}),f.verify),false);
  assert.equal(await f.migrate(async()=>({...page,verifiedHead:1}),f.verify),false);
  for(const extra of [{scanComplete:false},{matchedQueryId:'0'},{a9Receipt:{...f.proof.a9Receipt,messageHash:encoded.hex}},
    {a9Receipt:{...f.proof.a9Receipt,recipientWallet:f.wallet}}]){
    assert.equal(await f.migrate(f.scan,async()=>({...f.proof,...extra})),false);
  }
  assert.equal(await f.migrate(f.scan,async()=>{
    await f.DB.prepare(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,memo,decision,created_at)
      VALUES(?,'1','unrelated','IGNORE_DUST',1)`).bind(encoded.hex.toUpperCase()).run();
    return f.proof;
  }),false);
  assert.equal((await f.DB.prepare('SELECT count(*) n FROM direct_receipts').first()).n,0);
  await assert.rejects(f.post(),/DIRECT_ORDER_UNRESOLVED/);
});
test('legacy review payload, identity, expiry and target must match even across slow verification',async t=>{
  const f=await historical(t,encodedOrders[1]);
  const intent=await f.DB.prepare('SELECT * FROM wallet_payment_intents').first();
  for(const [key,value] of [['target_address',f.wallet],['wallet_key',f.target],['network','-3'],['status','PENDING'],
    ['amount','1'],['payload_hash','00'.repeat(32)],['expires_at',intent.created_at]]){
    const update=v=>f.DB.prepare('UPDATE wallet_payment_intents SET '+key+'=?').bind(v).run();
    assert.equal(await f.migrate(f.scan,async()=>{await update(value);return f.proof;}),false);
    assert.equal(await f.migrate(f.scan,f.verify),false);
    await update(intent[key]);
  }
  assert.equal((await f.DB.prepare('SELECT count(*) n FROM direct_receipts').first()).n,0);
  assert.equal(await f.migrate(f.scan,f.verify),true);
  await assert.rejects(f.DB.prepare('UPDATE direct_receipts SET legacy_binding=NULL').run(),/DIRECT_RECEIPT_IMMUTABLE/);
  await f.DB.prepare('UPDATE wallet_payment_intents SET payload_hash=?').bind('ef'.repeat(32)).run();
  await assert.rejects(f.post(),/DIRECT_ORDER_UNRESOLVED/);
});
test('changing the original incoming wire spelling after verification locks legacy repurchase',async t=>{
  const f=await historical(t,encodedOrders[0]);
  assert.equal(await f.migrate(f.scan,f.verify),true);
  await f.DB.prepare('UPDATE presale_inbound_txs SET sender=?,to_address=?').bind(f.wallet,f.o.payTo).run();
  assert.equal(await f.migrate(f.scan,f.verify),false);
  await assert.rejects(f.post(),/DIRECT_ORDER_UNRESOLVED/);
});
test('legacy order fields changed before review or after proof never authorize repurchase',async t=>{
  const f=await historical(t,encodedOrders[1]);
  const prepare=f.DB.prepare.bind(f.DB);
  const previous=await prepare('SELECT ton_nano FROM presale_orders').first();
  let changed=false;
  t.mock.method(f.DB,'prepare',sql=>{
    const stmt=prepare(sql);
    if(!changed&&sql.includes('AS paid_at')){
      const bind=stmt.bind.bind(stmt);
      stmt.bind=(...args)=>({first:async()=>{
        changed=true;
        await prepare("UPDATE presale_orders SET ton_nano='1'").run();
        return bind(...args).first();
      }});
    }
    return stmt;
  });
  assert.equal(await f.migrate(f.scan,f.verify),false);
  assert.equal(changed,true);
  assert.equal((await prepare('SELECT count(*) n FROM direct_receipts').first()).n,0);
  await prepare('UPDATE presale_orders SET ton_nano=?').bind(previous.ton_nano).run();
  assert.equal(await f.migrate(f.scan,f.verify),true);
  await prepare("UPDATE presale_orders SET open_mode='BOOST'").run();
  await assert.rejects(f.post(),/DIRECT_ORDER_UNRESOLVED/);
});

const legacyEdits={
  'changed payout ID':db=>db.prepare("UPDATE presale_payouts SET payout_id='a9:other'").run(),
  'duplicate inbound hex':db=>db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,memo,decision,created_at)
    VALUES(?,'1','different','IGNORE_DUST',1)`).bind(encodedOrders[1].hex.toUpperCase()).run(),
  'duplicate payout Base64URL':db=>db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,tx_hash,created_at,updated_at)
    SELECT 'a9:other','other',?,kind,recipient,amount,'1',status,?,created_at,updated_at FROM presale_payouts`)
    .bind(Buffer.from(encodedOrders[1].hex,'hex').toString('base64url'),'fa'.repeat(32)).run(),
};
for(const [name,edit] of Object.entries(legacyEdits)){
  test('legacy recheck and purchase both reject '+name,async t=>{
    const f=await historical(t,encodedOrders[1]);
    assert.equal(await f.migrate(f.scan,f.verify),true);
    const before=await f.DB.prepare('SELECT * FROM direct_receipts').first();
    await edit(f.DB);
    assert.equal(await f.migrate(f.scan,f.verify),false);
    await assert.rejects(f.post(),/DIRECT_ORDER_UNRESOLVED/);
    assert.deepEqual(await f.DB.prepare('SELECT * FROM direct_receipts').first(),before);
  });
  test('legacy activation commit rejects concurrent '+name,async t=>{
    const f=await historical(t,encodedOrders[1]);
    assert.equal(await f.migrate(f.scan,f.verify),true);
    assert.equal(await switchDirect(f.DB,1,false),2);
    const raced={prepare:f.DB.prepare.bind(f.DB),batch:async statements=>{
      await edit(f.DB);
      return f.DB.batch(statements);
    }};
    await assert.rejects(switchDirect(raced,2,true),/CHECK constraint/);
    assert.deepEqual(await f.DB.prepare('SELECT enabled,epoch FROM direct_control').first(),{enabled:0,epoch:2});
  });
}
test('legacy binding preserves Base64 case for unrelated transfers',async t=>{
  const encoded=encodedOrders[1],f=await historical(t,encoded);
  assert.equal(await f.migrate(f.scan,f.verify),true);
  const other=encoded.hash.toUpperCase();
  assert.notDeepEqual(Buffer.from(other,'base64'),Buffer.from(encoded.hash,'base64'));
  await f.DB.prepare(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,memo,decision,created_at)
    VALUES(?,'1','different','IGNORE_DUST',1)`).bind(other).run();
  assert.equal(await f.migrate(f.scan,f.verify),true);
  assert.equal(await switchDirect(f.DB,1,false),2);
  assert.equal(await switchDirect(f.DB,2,true),3);
  assert.equal((await f.post()).paymentAction,'START');
});

for(const edit of ['payout ID','Base64 alias'])test('canonical hex recovery also binds '+edit,async t=>{
  const f=await historical(t,null,true);
  assert.equal(await f.migrate(f.scan,f.verify),true);
  assert.equal(await switchDirect(f.DB,1,false),2);
  assert.equal(await switchDirect(f.DB,2,true),3);
  if(edit==='payout ID')await legacyEdits['changed payout ID'](f.DB);
  else await f.DB.prepare(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,memo,decision,created_at)
    VALUES(?,'1','different','IGNORE_DUST',1)`).bind(Buffer.from(f.inbound.txHash,'hex').toString('base64')).run();
  assert.equal(await f.migrate(f.scan,f.verify),false);
  await assert.rejects(f.post(),/DIRECT_ORDER_UNRESOLVED/);
  assert.equal(await switchDirect(f.DB,3,false),4);
  await assert.rejects(switchDirect(f.DB,4,true),/CHECK constraint/);
});
