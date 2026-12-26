// Synthetic RPC encodings. No credentials, real transfers or remote bindings.
import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import {D1PresaleRepo} from '../src/d1-presale-repo.mjs';
import {PresaleEngine} from '../src/presale-hotwallet.mjs';

const hex='fbff'.repeat(16);
const base64=Buffer.from(hex,'hex').toString('base64');
const sale='0:'+'a9'.repeat(32);
const formatTransfer=tx=>({...tx,txHash:base64,from:tx.from.toUpperCase(),to:tx.to.toUpperCase()});
async function setup(t){
  const a=await guardedCheckout(t,false,false,true,{formatTransfer,teamAddress:sale});
  const {DB,env,wallet}=a;
  env.A9_TEAM_WALLET_ADDRESS=friendlyWallet(sale);
  await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.directSale',?) WHERE runner_id='isolated'").bind(sale).run();
  const origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear());
  await c.login(a.connect(origin));
  const create=key=>c.post('/api/presale/direct-intent',{walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'},key);
  const o=await create('formatted-first');
  assert.equal(o.payTo,sale);
  await c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,startProof:o.startProof,
    transaction:buildV15PresaleTx({payTo:friendlyWallet(o.payTo),tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})});
  return {a,o,DB,wallet,create};
}
test('direct: uppercase raw transfer and padded Base64 inbound keep original hash and permit verified repeat',async t=>{
  const {a,o,DB,wallet,create}=await setup(t);
  await a.settle(o);
  const row=await DB.prepare(`SELECT i.sender,i.to_address,i.tx_hash,p.inbound_tx_hash,r.inbound,
    o.status,(SELECT count(*) FROM presale_inbound_txs) AS n
    FROM presale_orders o JOIN presale_inbound_txs i ON i.tx_hash=o.inbound_tx_hash
    JOIN presale_payouts p ON p.order_id=o.order_id JOIN direct_receipts r ON r.order_id=o.order_id`).first();
  assert.equal(row.status,'COMPLETED');
  assert.equal(row.n,1);
  assert.deepEqual([row.tx_hash,row.inbound_tx_hash,row.inbound],[base64,base64,base64]);
  const second=await create('formatted-next');
  assert.equal(second.paymentAction,'START');
  assert.notEqual(second.orderId,o.orderId);
  assert.equal(row.sender,wallet);
  assert.equal(row.to_address,sale);
});
test('direct: raw addresses preserve the original refund ID and do not permit alias replays',async t=>{
  const {a,o,DB,wallet}=await setup(t);
  const repo=new D1PresaleRepo({db:DB});
  const engine=new PresaleEngine({repo,network:'mainnet',open:true,
    hotWalletAddress:a.env.A9_PRESALE_HOT_WALLET_ADDRESS,saleWalletAddress:a.env.A9_TEAM_WALLET_ADDRESS,
    jettonMasterAddress:a.env.A9_JETTON_MASTER_ADDRESS});
  const now=o.expiresAt+5;
  const tx=formatTransfer({from:wallet,to:o.payTo,valueNano:o.payTonNano,memo:o.memo,
    finality:'finalized',mcBlockSeqno:2,utime:now-1});
  const ingest=hash=>engine.ingestInbound({...tx,txHash:hash},now,{requireIndexedTime:true});
  assert.equal((await ingest(base64.slice(0,-2)+'B=')).action,'REJECT');
  assert.equal((await ingest(base64)).action,'REFUND');
  for(const alias of [base64,hex,hex.toUpperCase(),Buffer.from(hex,'hex').toString('base64url')]){
    const result=await ingest(alias);
    assert.equal(result.action,'REPLAY');
    assert.equal(result.applied,false);
  }
  const payout=await repo.getPayout('refund:'+base64);
  assert.equal(payout.recipient,wallet);
  assert.equal(payout.inboundTxHash,base64);
  assert.equal(payout.amount,String(BigInt(o.payTonNano)-30000000n));
  const invalid=await engine._verifyReceipt(payout,async()=>({state:'CONFIRMED',txHash:hex,
    matchedQueryId:payout.queryId,scanComplete:true}),null,{preflight:false},true);
  assert.equal(invalid.state,'PENDING','same inbound bytes in another spelling cannot prove a refund');
  const credit='dc'.repeat(32);
  await engine._markConfirmed(payout,credit,now+1,null,null,null,
    {state:'CONFIRMED',txHash:credit,matchedQueryId:payout.queryId,scanComplete:true});
  assert.equal((await repo.getOrder(o.orderId)).status,'REFUNDED');
  const row=await DB.prepare(`SELECT i.sender,i.to_address,r.recipient,r.inbound,
    (SELECT count(*) FROM presale_payouts) AS payouts,(SELECT count(*) FROM presale_inbound_txs) AS inbounds
    FROM direct_refunds r JOIN presale_inbound_txs i ON r.inbound=i.tx_hash`).first();
  assert.deepEqual(row,{sender:wallet,to_address:sale,recipient:wallet,inbound:base64,payouts:1,inbounds:1});
});

test('an inbound hash cannot also prove the A9 debit, credit or message under another encoding',async()=>{
  const {validA9Receipt}=await import('../src/presale-hotwallet.mjs');
  const who=n=>'0:'+String(n).repeat(64);
  const r={chainId:'-239',master:who(1),senderOwner:who(2),recipientOwner:who(3),senderWallet:who(4),
    recipientWallet:who(5),amountRaw:'3',queryId:'123',senderTxHash:'ab'.repeat(32),
    recipientTxHash:'cd'.repeat(32),messageHash:'ef'.repeat(32)};
  const p={recipient:r.recipientOwner,amount:'3',inboundTxHash:base64};
  assert.equal(validA9Receipt(r,r.recipientTxHash,p),true);
  for(const key of ['senderTxHash','recipientTxHash','messageHash']){
    const changed={...r,[key]:hex};
    assert.equal(validA9Receipt(changed,changed.recipientTxHash,p),false);
  }
});
