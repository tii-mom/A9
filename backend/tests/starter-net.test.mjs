import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1 } from './helpers/test-env.mjs';
import { reviewedScripts } from '../db/init-local.mjs';
import { directScripts } from '../db/drafts/direct-scripts.mjs';
import { VAULT_MIGRATION, REALM_MIGRATION } from '../src/v175/database.mjs';
import { migrateClosed } from '../db/business/migrate.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { walletMarket } from '../src/starter-balance.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { pinnedWalletAddress } from '../src/v175/address.mjs';

const addr = digit => '0:'+digit.repeat(64);
const seller=addr('1'), buyer=addr('2'), team=addr('3'), master=addr('4');
const now = () => Math.floor(Date.now()/1000);
const env = {A9_STARTER_BALANCE:'wallet-v1',A9_T9_INTAKE:'0',A9_BUSINESS_VERSION:'S53-v1',
  A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5',A9_JETTON_MASTER_ADDRESS:master};
const floor=100000000000n, low=floor-1n;
const give = wallet => ({userId:wallet,walletAddress:wallet});
const request = (cardId, wallet=seller, amount='1000000000') => ({...give(wallet),cardId,askA9Raw:amount});
const lock = listingId => ({listingId,buyerUserId:buyer,buyerWalletAddress:buyer});
const proof = ({expectedTransfers}) => {
  const txHashes=['5'.repeat(64),'6'.repeat(64)];
  return {verified:true,txHash:txHashes[0],txHashes,matchedTransfers:expectedTransfers.map((leg,i)=>({
    txHash:txHashes[i],destination:leg.destination,amountRaw:leg.minAmountRaw}))};
};

async function setup(t,{legacy=false}={}) {
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  sql.exec('PRAGMA foreign_keys=ON; CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT UNIQUE)');
  const {vault,realm}=directScripts();
  for (const {name,sql:ddl} of [...reviewedScripts(4),{name:VAULT_MIGRATION,sql:vault},{name:REALM_MIGRATION,sql:realm}]) {
    sql.exec(ddl);
    sql.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(name);
  }
  const db=createSqliteD1([],sql);
  const funds = new Map();
  let seq=1;
  const put=(wallet,amount,opts={})=>funds.set(wallet,{amount:String(amount),lt:String(seq++),at:now(),...opts});
  put(seller,floor);put(buyer,floor);
  const tc={async fetchStarterBalance(m,w){assert.equal(m,master);return funds.get(w)}};
  const engine=new D1QuestCardEngine({db,teamWalletAddress:team,requireOnchainVerification:true,
    onchainTransferVerifier:proof,starterFunds:walletMarket(env,tc)});
  if (legacy) await engine.claimNewbieCards(give(seller));
  await migrateClosed(db,'mainnet');
  const claim=await engine.claimNewbieCards(give(seller));
  assert.equal(claim.alreadyClaimed,legacy);
  assert.equal(claim.cards.length,20);
  assert.ok(claim.cards.every(c=>c.tradable && c.sourceKind==='NEWBIE_FREE'));
  const one=(q,...v)=>sql.prepare(q).get(...v);
  const ids=claim.cards.map(x=>x.cardId);
  await assert.rejects(engine.createListing(request(ids[0])),{code:'BALANCE_PENDING'});
  sql.exec('UPDATE p0_market SET active=1 WHERE id=1');
  return {put,one,sql,db,engine,tc,ids};
}

test('new and historical gifts retain original quota, all 20 can list at 100, cancel even below or offline', async t=>{
  for (const legacy of [false,true]) {
    const {put,one,engine,tc,ids}=await setup(t,{legacy});
    put(seller,low);
    await assert.rejects(engine.createListing(request(ids[0])),{code:'STARTER_MINIMUM'});
    put(seller,floor);
    const sales=[];
    for (const id of ids) sales.push(await engine.createListing(request(id)));
    assert.equal(one("SELECT COUNT(*) n FROM quest_card_listings WHERE status='OPEN'").n,20);
    assert.equal(one("SELECT minted_count n FROM quest_card_promo_quotas WHERE channel='NEWBIE_FREE'").n,20);
    assert.equal((await engine.claimNewbieCards(give(seller))).alreadyClaimed,true);
    assert.equal(one('SELECT count(*) n FROM quest_cards').n,20);
    const edit={listingId:sales[0].listingId,userId:seller,askA9Raw:'2000000000'};
    put(seller,floor+1n);await engine.updateListingPrice(edit);
    put(seller,low);
    await assert.rejects(engine.updateListingPrice(edit),{code:'STARTER_MINIMUM'});
    assert.equal(one('SELECT COUNT(*) n FROM p0_paused').n,20);
    tc.fetchStarterBalance=async()=>{throw Error('offline')};
    for(const {listingId} of sales) await engine.cancelListing({listingId,userId:seller});
    assert.equal(one("SELECT COUNT(*) n FROM quest_cards WHERE status='OWNED'").n,20);
    assert.equal(one('SELECT enabled FROM p3_scope').enabled,0);
  }
});

test('both parties checked again before payment, finalization survives a lower balance and retries',async t=>{
  const {engine,one,ids,put,tc}=await setup(t);
  const {listingId}=await engine.createListing(request(ids[0]));
  put(seller,low);
  await assert.rejects(engine.lockListingForBuy(lock(listingId)),{code:'STARTER_MINIMUM'});
  put(seller,floor);put(buyer,low);
  await assert.rejects(engine.lockListingForBuy(lock(listingId)),{code:'STARTER_MINIMUM'});
  put(buyer,floor);
  const buy=await engine.lockListingForBuy(lock(listingId));
  const pay={listingId,buyerUserId:buyer,walletAddress:buyer,memo:buy.dualTransferPlan.memo};
  await assert.rejects(engine.confirmListingTrade(pay,now()),{code:'PAYMENT_PREPARATION_REQUIRED'});
  put(seller,low);
  await assert.rejects(engine.prepareListingPayment(pay,now()),{code:'STARTER_MINIMUM'});
  put(seller,floor);put(buyer,low);
  await assert.rejects(engine.prepareListingPayment(pay,now()),{code:'STARTER_MINIMUM'});
  put(buyer,floor);
  assert.ok((await engine.prepareListingPayment(pay,now())).prepared);
  put(buyer,99000000000n);put(seller,100950000000n);
  await assert.rejects(engine.createListing(request(ids[1])),{code:'BALANCE_PENDING'});
  const read=tc.fetchStarterBalance;
  tc.fetchStarterBalance=async()=>{throw Error('offline')};
  const confirm=()=>engine.confirmListingTrade({...pay,paymentSubmitted:true},now());
  assert.equal((await confirm()).listing.status,'FILLED');
  assert.ok((await confirm()).alreadyFilled);
  assert.equal(one('SELECT count(*) n FROM p0_fills').n,1);
  assert.equal(one('SELECT owner_user_id id FROM quest_cards WHERE card_id=?',ids[0]).id,buyer);
  tc.fetchStarterBalance=read;
  await assert.rejects(engine.createListing(request(ids[0],buyer)),{code:'STARTER_MINIMUM'});
  put(buyer,floor);
  assert.equal((await engine.createListing(request(ids[0],buyer))).status,'OPEN');
  assert.equal(one('SELECT available FROM p0_balances WHERE wallet=?',buyer).available,String(floor));
});

test('stale readings, in-flight payments, racing sellers and ordinary cards',async t=>{
  const {db,engine,tc,one,sql,ids,put}=await setup(t);
  const create=()=>engine.createListing(request(ids[0]));
  for(const invalid of [{at:now()-33},{at:now()+10},{amount:'1e14'},{amount:'100000000000.1'},{lt:'-1'}]){
    put(seller,floor,invalid);
    await assert.rejects(create(),{code:'BALANCE_PENDING'});
  }
  put(seller,floor);
  sql.exec(`INSERT INTO quest_card_paid_intents(intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,card_ids_json)
    VALUES('qpi_test','u','${seller}','${seller}','FUSE','T1','memo','1000','${team}',1,2,'[]')`);
  await assert.rejects(create(),{code:'BALANCE_PENDING'});
  sql.exec('UPDATE quest_card_paid_intents SET cancelled_at=3');
  const sales=await Promise.allSettled([create(),create()]);
  assert.equal(sales.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(one('SELECT count(*) n FROM quest_card_listings').n,1);
  const listed=(await engine.listMarketListings({view:'page'})).items[0];
  assert.equal(listed.starter,true);
  const bound = await engine._starterChecks(ids[1],seller);
  put(seller,low);
  await assert.rejects(engine.createListing(request(ids[1])),{code:'STARTER_MINIMUM'});
  await assert.rejects(db.batch(bound),/constraint/i);
  put(seller,floor,{lt:'1'});
  await assert.rejects(engine.createListing(request(ids[1])),{code:'BALANCE_PENDING'});
  assert.equal(one("SELECT count(*) n FROM quest_cards WHERE status='LISTED'").n,1);
  tc.fetchStarterBalance=()=>{throw Error('offline')};
  await assert.rejects(engine.createListing(request(ids[1])),{code:'BALANCE_PENDING'});
  const card=await engine.mintCard({...give(seller),tier:'T1',sourceKind:'CHEST',tradable:true});
  assert.equal((await engine.createListing(request(card.cardId))).status,'OPEN');
});

test('v17.5 binds holder, jetton, indexed balance, direct wallet head and block time',async()=>{
  const jettonWallet=await pinnedWalletAddress({owner:seller,jettonMaster:master});
  const tc=new TonCenterClient({protocolVersion:'v17.5',apiBase:'https://offline.invalid/api/v2',testnet:false});
  const hash='6'.repeat(64),at=now();
  const index={address:jettonWallet,owner:seller,jetton:master,balance:String(floor),last_transaction_lt:'1001'};
  tc.fetchUserJettonWallet=async()=>({jettonWallet,balanceAvailable:true,a9BalanceRaw:String(floor)});
  tc._requestV3=async()=>({jetton_wallets:[index]});
  tc._request=async path=>path.startsWith('/getAddressInformation?')
    ? {ok:true,result:{state:'active',last_transaction_id:{lt:'1001'},block_id:{root_hash:hash,workchain:0,shard:'1',seqno:3}}}
    : {ok:true,result:{gen_utime:at,id:{root_hash:hash}}};
  const read=()=>tc.fetchStarterBalance(master,seller);
  assert.deepEqual(await read(),{amount:String(floor),at,lt:'1001'});
  for(const [key,value] of Object.entries({address:team,jetton:team,owner:buyer,balance:String(low),last_transaction_lt:'999'})){
    const old=index[key];index[key]=value;await assert.rejects(read);index[key]=old;
  }
  tc.testnet=true;
  await assert.rejects(read,/STARTER_NETWORK/);
});

test('zero, stale after zero, recovery, high price, inactive market and original cancellations',async t=>{
  const {engine,put,ids,sql,one}=await setup(t);
  const sale=await engine.createListing(request(ids[0],seller,'101000000000'));
  const item=lock(sale.listingId);
  await assert.rejects(engine.lockListingForBuy(item),{code:'INSUFFICIENT_A9'});
  const edit={listingId:sale.listingId,userId:seller,askA9Raw:'2000000000'};
  put(seller,0n,{lt:'0'});
  await assert.rejects(engine.updateListingPrice(edit),{code:'STARTER_MINIMUM'});
  assert.equal(one('SELECT COUNT(*) n FROM p0_paused').n,1);
  put(seller,floor,{lt:'1'});
  await assert.rejects(engine.updateListingPrice(edit),{code:'BALANCE_PENDING'});
  put(seller,floor);
  await engine.updateListingPrice(edit);
  assert.equal(one('SELECT COUNT(*) n FROM p0_paused').n,0);
  sql.exec('UPDATE p0_market SET active=0');
  await assert.rejects(engine.lockListingForBuy(item),{code:'BALANCE_PENDING'});
  await engine.cancelListing(edit);
  assert.equal(one('SELECT count(*) n FROM quest_cards').n,20);
});

test('signed private ledger remains separate from wallet-only mode',async t=>{
  const {db,tc,ids}=await setup(t);
  const {ledgerService}=await import('../src/ledger-service.mjs');
  const {awardSigning}=await import('../src/award-signing.mjs');
  const {ensureOpeningBalance}=await import('../src/business-balance.mjs');
  const key=await crypto.subtle.generateKey('Ed25519',false,['sign','verify']);
  const {sign}=awardSigning({role:'BOOK',network:'mainnet',privateKey:key.privateKey});
  const book=ledgerService({network:'mainnet',sign,readNet:async q=>({...q,available:String(floor),at:now(),seq:1,reconciled:true})});
  const config={...env,A9_LEDGER:book,A9_BOOK_VERIFY_KEY:(await crypto.subtle.exportKey('jwk',key.publicKey)).x};
  await assert.rejects(walletMarket(config,tc)(db,ids[0],seller),{code:'BALANCE_PENDING'});
  assert.equal(await ensureOpeningBalance(db,config,seller,'mainnet',now()),true);
  const bad={...config,A9_LEDGER:{async snapshot(q){const row=await book.snapshot(q);return {...row,raw:row.raw+' '}}}};
  assert.equal(await ensureOpeningBalance(db,bad,seller,'mainnet',now()),false);
  assert.equal(await ensureOpeningBalance(db,{...config,A9_LEDGER:null},seller,'mainnet',now()),false);
});
