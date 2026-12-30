import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRunnerD1Client,createSqliteFileD1} from '../../../backend/src/d1-http-client.mjs';
import {D1PresaleRepo} from '../../../backend/src/d1-presale-repo.mjs';
import {PresaleEngine} from '../../../backend/src/presale-hotwallet.mjs';
import {D1PromoBudgetLedger} from '../../../backend/src/promo-budget.mjs';
import {BLIND_CHEST_VERSION,blindRewardForBonus} from '../../../backend/src/paid-chest-rewards.mjs';
import {bridge} from '../d1-bridge.mjs';
import {checkStandaloneD1} from '../../../backend/src/v175/database.mjs';
import {reviewedScripts} from '../../../backend/db/init-local.mjs';
import {upgrade,switchDirect} from '../../../backend/db/drafts/direct-upgrade.mjs';
import {leadership} from '../runtime.mjs';
import {createPayoutDaemon} from '../../../backend/src/payout-daemon.mjs';
import {formatTonAddress,normalizeTonAddress} from '../../../backend/src/ton-address.mjs';
import {pinnedWalletAddress} from '../../../backend/src/v175/address.mjs';

const raw = n=>'0:'+n.repeat(64);
const friendly = n=>formatTonAddress(0,Buffer.from(n.repeat(64),'hex'),{bounceable:n==='5'});
const wallet=raw('3'), session='a'.repeat(64);
async function fixture(t,{migrate=true,alias=false,denied=false,blind=false}={}) {
  const db=createSqliteFileD1(':memory:');
  t.after(()=>db.close());
  t.mock.method(globalThis,'fetch',()=>assert.fail('external IO forbidden'));
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
  for(const {name,sql} of reviewedScripts(4)){
    db.exec(sql);
    await db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind(name).run();
  }
  if(migrate){await upgrade(db);await switchDirect(db,0,true);}
  assert.deepEqual(await checkStandaloneD1(db),[]);
  const failures=[];
  const client=createRunnerD1Client(async(url,options)=>{
    if(denied && options.body.includes('direct_') && options.body.includes('sqlite_master'))
      return Response.json({success:false,errors:[{message:'STATEMENT_DENIED'}]},{status:403});
    const res=await bridge(new Request(url,options),db,'live','mainnet');
    if(!res.ok)failures.push([res.status,(await res.clone().json()).errors[0].message]);
    return res;
  },'mainnet');
  const addr=alias?friendly:raw;
  const sale=addr('4'),master=addr('5'),hot=addr('7'),now=Math.floor(Date.now()/1000);
  const direct=new D1PresaleRepo({db});
  const engine=new PresaleEngine({network:'mainnet',open:true,hotWalletAddress:hot,
    ...(blind?{chestRewardVersion:BLIND_CHEST_VERSION,budgetLedger:new D1PromoBudgetLedger({db})}:{}),
    saleWalletAddress:sale,jettonMasterAddress:master,repo:direct});
  await db.prepare("INSERT INTO auth_wallet_sessions(token_hash,wallet_address,wallet_key,network,created_at,expires_at) VALUES(?,?,?,'-239',?,?)")
    .bind(session,wallet,wallet,now,now+500).run();
  const env={OPS_CONFIRM:'YES',OPS_CONFIRM_MAINNET:'YES',OPS_EXECUTE:'1',A9_NETWORK:'mainnet',
    A9_ENVIRONMENT:'production',A9_RUNNER_ID:'a9-v175-prod-runner',A9_PROTOCOL_VERSION:'v17.5',
    A9_TEAM_WALLET_ADDRESS:sale,A9_PRESALE_SALE_WALLET_ADDRESS:sale,A9_PRESALE_HOT_WALLET_ADDRESS:hot,
    A9_PRESALE_HOT_WALLET_NAME:'isolated-fake',A9_JETTON_MASTER_ADDRESS:master,
    TONCENTER_API_BASE:'https://toncenter.com/api/v2',TONCENTER_V3_API_BASE:'https://toncenter.com/api/v3',
    A9_PRESALE_SCAN_START_UTIME:String(now-300),A9_PRESALE_OPEN:'1'};
  const txs=[], sends=[];
  const jettonWallet=await pinnedWalletAddress({owner:hot,jettonMaster:master});
  const recipientWallet=await pinnedWalletAddress({owner:wallet,jettonMaster:master});
  const leader=leadership(client,{runnerId:env.A9_RUNNER_ID});
  assert.equal(await leader.acquire(),true);
  t.after(()=>leader.drain());
  const daemon=createPayoutDaemon({db:client,env,checkoutTerm:leader.checkoutTerm,executeFlag:true,logger:{error(){}},
    signerCheck:async()=>({signerReady:true,walletMatched:true,actonVersion:'1.1.0'}),
    tonCenter:{
      fetchInboundTransfersSince:async address=>{
        const list=normalizeTonAddress(address)===raw('4')?txs:[];
        return {transfers:list,reachedCursor:true,scanComplete:true,verifiedHead:4,canAdvanceCursor:true,
          ...(list.length?{nextCursor:{lt:'20',hash:list[0].txHash},highestBlock:2}:{})};
      },
      fetchAccountBalanceNano:async()=>10000000000n,
      fetchHotWalletInventoryState:async()=>({jettonWallet,walletLt:'99',a9BalanceRaw:'10000000000000000'}),
      fetchHotWalletPayoutDebitLt:async()=>'98'},
    presaleA9Broadcaster:async p=>{sends.push(p);return {txHash:'ab'.repeat(32)};},
    presaleRefundBroadcaster:async()=>assert.fail('no refund'),
    payoutVerifier:async (p,opts)=>opts?.preflight?{state:'NOT_FOUND',scanComplete:true}:
      {state:'CONFIRMED',scanComplete:true,matchedQueryId:String(p.queryId),txHash:'de'.repeat(32),
        a9Receipt:{chainId:'-239',master:raw('5'),senderOwner:raw('7'),recipientOwner:wallet,senderWallet:jettonWallet,
          recipientWallet,queryId:String(p.queryId),amountRaw:p.amount.toString(),messageHash:'34'.repeat(32),
          senderTxHash:'ab'.repeat(32),recipientTxHash:'de'.repeat(32)}}});
  for(const w of [sale,hot])await direct.saveScanCursor(w,{lt:'10',hash:'22'.repeat(32)},now-1);
  const tick=async offset=>{
    const result=await daemon.runOnce(now+offset);
    const heartbeat=JSON.parse((await db.prepare('SELECT meta_json FROM runner_heartbeats').first()).meta_json);
    return {heartbeat,errors:[...result.errors,...result.presale.errors]};
  };
  return {db,engine,tick,now,txs,sends,failures,client};
}

for(const opt of [{migrate:false},{denied:true}]) test('no direct capability without authorized ledger '+JSON.stringify(opt),async t=>{
  const f=await fixture(t,opt);
  const {heartbeat}=await f.tick(0);
  assert.equal(heartbeat.directV3,false);
  assert.equal(heartbeat.status,'ok','ordinary ledger must keep running');
  assert.equal(f.sends.length,0);
});
for(const alias of [false,true])test('private bridge processes an in-flight direct payment once after disable, friendly='+alias,async t=>{
  const f=await fixture(t,{alias});
  const {heartbeat,errors}=await f.tick(0);
  assert.deepEqual(errors,[]);
  assert.equal(heartbeat.directV3,true);
  const row=await f.db.prepare("SELECT owner_id,lease_epoch FROM runner_leases WHERE lease_key LIKE 'container:%'").first();
  assert.equal(heartbeat.checkoutLeaseEpoch,row.lease_epoch);
  assert.equal(heartbeat.checkoutRunnerVersion,'a9-v175-r4-lease-v1');
  assert.equal(JSON.stringify(heartbeat).includes(row.owner_id),false);
  assert.ok(await f.db.prepare('SELECT 1 FROM direct_runner_ready').first());
  const o=await f.engine.createOrderIntent(wallet,null,f.now,{skuId:'chest_silver',openMode:'INSTANT',
    idempotencyKey:'fake-001',direct:true,directSession:session});
  assert.equal(o.paymentAction,'START');
  assert.equal(o.payTo,raw('4'));
  await switchDirect(f.db,1,false);
  f.txs.push({txHash:'bc'.repeat(32),from:wallet,to:raw('4'),valueNano:o.payTonNano,utime:f.now,lt:'20',
    finality:'finalized',mcBlockSeqno:2,memo:o.memo});
  for(const at of [1,21,41]){
    const tick=await f.tick(at);
    assert.deepEqual(f.failures,[]);
    assert.deepEqual(tick.errors,[]);
    f.txs.length=0;
  }
  assert.equal(f.sends.length,1);
  assert.equal((await f.db.prepare('SELECT status FROM presale_orders').first()).status,'COMPLETED');
  assert.equal((await f.db.prepare('SELECT count(*) n FROM direct_receipts').first()).n,1);
  assert.equal((await f.db.prepare('SELECT direct_reader FROM presale_inbound_txs').first()).direct_reader,3);
  assert.equal((await f.db.prepare('SELECT status FROM quest_card_chest_jobs').first()).status,'DONE');
});
test('private bridge denies arbitrary direct reads, evidence edits and control changes',async t=>{
  const {client}=await fixture(t);
  for(const sql of ['SELECT * FROM direct_authorizations','UPDATE direct_control SET enabled=1',
    'UPDATE direct_scan_proofs SET through_sec=123','INSERT INTO direct_refunds DEFAULT VALUES',
    'INSERT INTO direct_receipts DEFAULT VALUES','SELECT * FROM direct_closures'])
    await assert.rejects(client.prepare(sql).all(),/STATEMENT_DENIED/);
});

test('private bridge honors a paid realm with referral after Direct and new sales stop',async t=>{
  const f=await fixture(t,{blind:true});
  await f.tick(0);
  const o=await f.engine.createOrderIntent(wallet,null,f.now,{skuId:'chest_v3_bronze',openMode:'INSTANT',
    idempotencyKey:'blind-001',direct:true,directSession:session,referrerId:raw('6')});
  await switchDirect(f.db,1,false);
  f.txs.push({txHash:'bc'.repeat(32),from:wallet,to:raw('4'),valueNano:o.payTonNano,utime:f.now,lt:'20',
    finality:'finalized',mcBlockSeqno:2,memo:o.memo});
  for(const at of [1,21,41]){
    const result=await f.tick(at);
    assert.deepEqual(f.failures,[]);
    assert.deepEqual(result.errors,[]);
    f.txs.length=0;
  }
  assert.equal(f.sends.length,1);
  const drawn=await f.db.prepare("SELECT * FROM presale_orders WHERE status='COMPLETED' AND bonus_rolled=1").first();
  const award=blindRewardForBonus(drawn.sku_id,drawn.bonus_a9_raw);
  assert.equal((await f.db.prepare('SELECT amount FROM direct_receipts').first()).amount,award.a9Raw);
  assert.equal((await f.db.prepare("SELECT spent_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo'").first()).spent_raw,
    drawn.bonus_a9_raw);
  assert.equal((await f.db.prepare('SELECT status FROM quest_card_chest_jobs').first()).status,'DONE');
  const referral=await f.db.prepare("SELECT cards_json FROM quest_card_promo_jobs WHERE channel='CHEST_REFERRAL'").first();
  assert.deepEqual(JSON.parse(referral.cards_json),[{tier:'T1',count:2,tradable:true,fusable:true}]);
});

test('existing ordinary friendly quotes remain reviewable with V3, wrong destinations remain blocked',async t=>{
  const f=await fixture(t,{alias:true});
  await f.tick(0);
  const body={skuId:'chest_silver',openMode:'INSTANT'};
  const ordinary=await f.engine.createOrderIntent(raw('8'),null,f.now,{...body,idempotencyKey:'existing-web'});
  assert.equal(ordinary.payTo,friendly('4'));
  await f.engine.createOrderIntent(wallet,null,f.now,{...body,idempotencyKey:'direct-now',direct:true,directSession:session});
  await switchDirect(f.db,1,false);
  const review=()=>f.db.prepare(`INSERT INTO wallet_payment_intents
    (intent_id,wallet_key,network,action,target_address,amount,payload_hash,expires_at,created_at)
    VALUES(?,?,'-239','presale',?,?,?, ?,?)`)
    .bind('web17-pay:'+ordinary.orderId,raw('8'),ordinary.payTo,ordinary.payTonNano,'ad'.repeat(32),f.now+100,f.now).run();
  const {meta_json:meta}=await f.db.prepare('SELECT meta_json FROM runner_heartbeats').first();
  for(const field of ['directSale','directMaster']){
    await f.db.prepare("UPDATE runner_heartbeats SET meta_json=json_set(?, ?, ?)").bind(meta,'$.'+field,raw('9')).run();
    await assert.rejects(review(),/DIRECT_RUNNER_REQUIRED/);
  }
  await f.db.prepare("UPDATE runner_heartbeats SET meta_json=?").bind(meta).run();
  await review();
});

test('old ordinary hot-wallet quotes survive V3, new direct cannot target hot wallet',async t=>{
  const f=await fixture(t,{alias:true});
  await f.tick(0);
  const body={skuId:'chest_silver',openMode:'INSTANT'};
  const old=new PresaleEngine({network:'mainnet',open:true,hotWalletAddress:friendly('7'),
    jettonMasterAddress:friendly('5'),repo:new D1PresaleRepo({db:f.db})});
  const prior=await old.createOrderIntent(raw('8'),null,f.now,{...body,idempotencyKey:'old-hot-01'});
  assert.equal(prior.payTo,friendly('7'));
  await assert.rejects(old.createOrderIntent(wallet,null,f.now,{...body,idempotencyKey:'hot-direct',
    direct:true,directSession:session}),{code:'CHECKOUT_CHANNEL_CLOSED'});
  await f.engine.createOrderIntent(wallet,null,f.now,{...body,idempotencyKey:'now-sale',direct:true,directSession:session});
  const review=()=>f.db.prepare(`INSERT INTO wallet_payment_intents
    (intent_id,wallet_key,network,action,target_address,amount,payload_hash,expires_at,created_at)
    VALUES(?,?,'-239','presale',?,?,?, ?,?)`)
    .bind('web17-pay:'+prior.orderId,raw('8'),prior.payTo,prior.payTonNano,'db'.repeat(32),f.now+100,f.now).run();
  const {meta_json:meta}=await f.db.prepare('SELECT meta_json FROM runner_heartbeats').first();
  await f.db.prepare("UPDATE runner_heartbeats SET meta_json=json_set(?, '$.directHot', ?, '$.inventory.presale.walletAddress', ?)").bind(meta,raw('1'),raw('1')).run();
  await assert.rejects(review(),/DIRECT_RUNNER_REQUIRED/);
  await f.db.prepare("UPDATE runner_heartbeats SET meta_json=?").bind(meta).run();
  await review();
});

test('V3 readiness probe pins the complete private statement set for mixed releases',async t=>{
  const {createHash}=await import('node:crypto');
  const {directRunnerStatements:{capability,...queries}}=await import('../../../backend/src/direct-runner-statements.mjs');
  const fingerprint=createHash('sha256').update(JSON.stringify(queries)).digest('hex');
  assert.ok(capability.includes(fingerprint),'bridge must explicitly accept this exact SQL revision');
  const {client}=await fixture(t);
  assert.equal((await client.prepare(capability).first()).n,5);
  await assert.rejects(client.prepare(capability.replace(fingerprint,'0'.repeat(64))).first(),/STATEMENT_DENIED/);
});
