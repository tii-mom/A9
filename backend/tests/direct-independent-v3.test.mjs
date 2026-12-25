import {friendlyWallet} from '../../packages/pulse/transactions/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import {restoreReceipt} from '../db/drafts/direct-history.mjs';
import {pinnedWalletAddress} from '../src/v175/address.mjs';

async function login(t,a) {
  const origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear());
  await c.login(a.connect(origin));
  return {c,body:{walletAddress:a.wallet,skuId:'chest_silver',openMode:'INSTANT'}};
}
for (const d1 of [false,true]) test('independent: downgrade after review blocks SDK gate, leaves one review D1='+d1, async t=>{
  const a=await guardedCheckout(t,d1),{c,body}=await login(t,a);
  const path='/api/presale/direct-intent', key='independent-v3';
  const o=await c.post(path,body,key);
  const tx=buildV15PresaleTx({payTo:friendlyWallet(o.payTo),tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt});
  await c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,startProof:o.startProof,transaction:tx});
  const get=()=>c.get('/api/presale/delivery/'+o.orderId+'?review=1');
  assert.equal((await get()).reviewBound,true);
  await a.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.directV3',json('false')) WHERE runner_id='isolated'").run();
  assert.equal((await get()).reviewBound,false);
  const replay=await c.post(path,{...body,recoverOnly:true},key);
  assert.equal(replay.paymentAction,'RECOVER');
  assert.equal(replay.startProof,undefined);
  assert.equal((await a.DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,1);
});
test('independent: contradictory historical scan flags must not unlock prior orders',async t=>{
  const a=await isolatedCheckout(t),{c,body}=await login(t,a);
  const {DB,env,wallet}=a;
  const o=await c.post('/api/presale/intent',body,'independent-old');
  await a.settle(o);
  const p=await DB.prepare('SELECT * FROM presale_payouts').first();
  const i=await DB.prepare('SELECT * FROM presale_inbound_txs').first();
  const hot=env.A9_PRESALE_HOT_WALLET_ADDRESS,master=env.A9_JETTON_MASTER_ADDRESS;
  const address=owner=>pinnedWalletAddress({owner,jettonMaster:master});
  const page={scanComplete:true,scanIncomplete:true,reachedCursor:true,verifiedHead:5,transfers:[{
    txHash:i.tx_hash,from:wallet,to:o.payTo,valueNano:o.payTonNano,utime:i.created_at,memo:o.memo,finality:'finalized',mcBlockSeqno:2}]};
  const proof={state:'CONFIRMED',scanComplete:true,matchedQueryId:p.query_id,txHash:'de'.repeat(32),
    a9Receipt:{chainId:'-239',master,senderOwner:hot,recipientOwner:wallet,senderWallet:await address(hot),
      recipientWallet:await address(wallet),queryId:p.query_id,amountRaw:p.amount,messageHash:'34'.repeat(32),
      senderTxHash:'ab'.repeat(32),recipientTxHash:'de'.repeat(32)}};
  const sql=readFileSync(new URL('../db/drafts/direct-wallet-v1.sql',import.meta.url),'utf8');
  await DB.batch(sql.split('-- statement').map(s=>DB.prepare(s.trim())));
  const restored=await restoreReceipt(DB,o.orderId,{hot,master,sale:o.payTo,scan:async()=>page,verify:async()=>proof});
  const count=(await DB.prepare('SELECT count(*) n FROM direct_receipts').first()).n;
  assert.deepEqual({restored,count},{restored:false,count:0});
});
