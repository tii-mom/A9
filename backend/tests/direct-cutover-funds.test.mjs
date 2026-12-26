import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {D1PresaleRepo} from '../src/d1-presale-repo.mjs';
import {PresaleEngine} from '../src/presale-hotwallet.mjs';
import {checkStandaloneD1} from '../src/v175/database.mjs';
import {upgrade} from '../db/drafts/direct-upgrade.mjs';
import {friendlyWallet} from '../../packages/pulse/transactions/client.js';

const sale='0:'+'a9'.repeat(32), hash=Buffer.from('fbff'.repeat(16),'hex').toString('base64');
const wire=tx=>({...tx,txHash:hash,from:tx.from.toUpperCase(),to:sale.toUpperCase()});

async function rejected(db,beforeBatch){
  let calls=0;
  await assert.rejects(upgrade({prepare:db.prepare.bind(db),batch:async statements=>{
    calls++;
    await beforeBatch();
    return db.batch(statements);
  }}),/UNIQUE constraint failed: d1_migrations.id/);
  assert.equal(calls,1);
  assert.deepEqual(await checkStandaloneD1(db),[]);
  assert.equal((await db.prepare('SELECT count(*) n FROM d1_migrations').first()).n,4);
  assert.equal((await db.prepare("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'direct_*'").first()).n,0);
}

for(const d1 of [false,true])test('cutover fences a late confirmed payment and a zero-attempt payout D1='+d1,async t=>{
  const f=await guardedCheckout(t,d1,true,false,{teamAddress:sale,formatTransfer:wire});
  const {DB,env,wallet}=f,repo=new D1PresaleRepo({db:DB}),now=Math.floor(Date.now()/1000);
  env.A9_TEAM_WALLET_ADDRESS=friendlyWallet(sale);
  const engine=new PresaleEngine({repo,open:true,network:'mainnet',saleWalletAddress:env.A9_TEAM_WALLET_ADDRESS,
    hotWalletAddress:env.A9_PRESALE_HOT_WALLET_ADDRESS,jettonMasterAddress:env.A9_JETTON_MASTER_ADDRESS});
  const o=await engine.createOrderIntent(wallet,null,now,{skuId:'chest_bronze',openMode:'INSTANT',idempotencyKey:'cutover-funds'});
  assert.equal(o.payTonNano,'1050000000');
  await rejected(DB,async()=>{
    const tx=wire({from:wallet,valueNano:o.payTonNano,memo:o.memo,utime:now,finality:'finalized',mcBlockSeqno:2});
    assert.equal((await engine.ingestInbound(tx,now,{requireIndexedTime:true})).action,'CONFIRM');
  });
  assert.equal((await repo.getOrder(o.orderId)).status,'PAYMENT_CONFIRMED');
  assert.equal(await repo.getPayout('a9:'+o.orderId),null);
  await rejected(DB,()=>engine.queueConfirmedPayouts(now));
  assert.deepEqual(await DB.prepare('SELECT status,attempts,inbound_tx_hash,tx_hash,recipient,amount FROM presale_payouts').first(),
    {status:'PENDING',attempts:0,inbound_tx_hash:hash,tx_hash:null,recipient:wallet,amount:'1500000000000'});
  assert.deepEqual(await DB.prepare('SELECT tx_hash,sender,to_address FROM presale_inbound_txs').first(),
    {tx_hash:hash,sender:wallet.toUpperCase(),to_address:sale.toUpperCase()});
  if(!d1){
    await f.settle(o);
    assert.equal(await upgrade(DB),true);
    assert.equal(await upgrade(DB),false);
    assert.equal((await repo.getOrder(o.orderId)).status,'COMPLETED');
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,1);
  }
});

for(const decision of ['CONFIRM','REFUND'])test('cutover rejects an unmatched '+decision+' arriving after inspection',async t=>{
  const {DB}=await guardedCheckout(t,false,true);
  await rejected(DB,()=>DB.prepare(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,decision,created_at)
    VALUES(?,'1050000000',?,unixepoch())`).bind(hash,decision).run());
  assert.deepEqual(await DB.prepare('SELECT tx_hash,decision FROM presale_inbound_txs').first(),{tx_hash:hash,decision});
});
