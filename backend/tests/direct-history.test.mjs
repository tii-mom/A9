import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {pinnedWalletAddress} from '../src/v175/address.mjs';
import {normalizeFixture} from './helpers/direct-preflight.mjs';
const ddl=readFileSync(new URL('../db/drafts/direct-wallet-v1.sql',import.meta.url),'utf8');
async function historical(t){
  const f=await isolatedCheckout(t),{DB,wallet,env}=f,origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:f.transport(origin)});
  t.after(()=>c.clear());await c.login(f.connect(origin));
  const body={walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'};
  const o=await c.post('/api/presale/intent',body,'before-direct');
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
  await DB.batch(ddl.split('-- statement').map(s=>DB.prepare(s.trim())));
  await DB.prepare('INSERT INTO direct_control VALUES(1,1,1)').run();
  // After the historical replay, simulate draining the retired daemon and
  // starting the existing isolated Worker heartbeat fixture at its own clock.
  await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1 WHERE runner_id<>'isolated'").run();
  await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.directV3',json('true'),'$.directSale',?,'$.directHot',?,'$.directMaster',?) WHERE runner_id='isolated'")
    .bind(env.A9_TEAM_WALLET_ADDRESS,env.A9_PRESALE_HOT_WALLET_ADDRESS,env.A9_JETTON_MASTER_ADDRESS).run();
  env.A9_DIRECT_V1='1';
  const post=()=>c.post('/api/presale/direct-intent',body,'after-direct');
  await assert.rejects(post(),/DIRECT_ORDER_UNRESOLVED/);
  const migrate=async (scan,verify)=> {
    const {restoreReceipt}=await import('../db/drafts/direct-history.mjs');
    return restoreReceipt(DB,o.orderId,{hot,master,sale:o.payTo,scan,verify});
  };
  const scan=async()=>({transfers:[inbound],scanComplete:true,reachedCursor:true,verifiedHead:5});
  const verify=async()=>proof;
  return {DB,o,wallet,post,migrate,scan,verify,inbound,proof};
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
