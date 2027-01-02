import {handleChestPresaleRoutes} from '../src/routes/chest-presale-routes.mjs';
import {seedHistory,seedNewcomers} from './helpers/period-history.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ready,network,round,setup,seller,buyer,policy,checkBusiness,issue,enact,proposal,trust,pressure} from './inventory-fixture.mjs';
import {signed} from './helpers/continuity.mjs';
import {importDecision} from '../db/business/inventory-governance.mjs';
import {upgradeProtectedPool} from '../db/business/continuity-upgrade.mjs';
import {poolPolicy} from '../db/business/pool-policy.mjs';
import {POOL_TIERS as packs} from '../src/paid-chest-rewards.mjs';
import {operations,progress} from '../src/continuity.mjs';
import {poolSummary} from '../src/finite-pool.mjs';
import {cardPeriod,cardOffers} from '../src/card-period.mjs';
const id=n=>'0:'+n.repeat(32),price=1990000000;
async function prep(t,active=true){
 const db=await ready(t,1);
 db.exec('UPDATE p0_season SET accepting=0');
 await upgradeProtectedPool(db,network);
 const doc={...policy,...await poolPolicy()};
 if(active){
  await (await signed(db,doc)).apply();
  db.exec('UPDATE p0_season SET accepting=1');
 }
 return db;
}
const q={poolRevision:0};
const get=(db,s)=>db.prepare(s).first();
const audit=async db=>assert.deepEqual(await checkBusiness(db,network,true),[]);
test('proof requires 2 different authorized signers, independent witness, scoped publication, final anchor and complete notice',async t=>{
 const db=await prep(t,false),p={...policy,...await poolPolicy()};
 const r=await signed(db,p);
 const bad=mut=>{const a=JSON.parse(r.proof);mut(a);return importDecision(db,r.doc,JSON.stringify(a),r.opts)};
 await assert.rejects(bad(a=>a.signatures.pop()),/WITNESS/);
 await assert.rejects(bad(a=>a.signatures[1]=a.signatures[0]),/SIGNATURE/);
 await assert.rejects(bad(a=>a.independent=a.signatures[0].sig),/WITNESS/);
 await assert.rejects(bad(a=>a.receipt.network='testnet'),/GOVERNANCE/);
 r.ledger.revoked=true;await assert.rejects(r.apply(),/ANCHOR/);r.ledger.revoked=false;
 r.ledger.final=false;await assert.rejects(r.apply(),/ANCHOR/);r.ledger.final=true;
 await assert.rejects((await signed(db,{...p,announced:17201})).apply(),/NOT_EFFECTIVE/);
 assert.equal(await r.apply(),true);assert.equal(await r.apply(),false);
 await audit(db);
});
test('locked cohort cannot draw before everyone pays, closes new offers, recovers immutable snapshot after reverse settlement',async t=>{
 const db=await prep(t),p=packs[2],x=setup(db,()=>.99999,'f40'),y=setup(db,()=>0,'f40',id('41'));
 const a=await x.buy(p.skuId,1,'cohort-one',q),b=await y.buy(p.skuId,1,'cohort-two',q);
 const pay=(u,o,from,n)=>u.runner.ingestInbound({txHash:n.repeat(32),finality:'finalized',from,to:seller,valueNano:o.payTonNano,memo:o.memo},200101);
 await pay(y,b,id('41'),'fe');
 assert.equal(await y.runner.queueConfirmedPayouts(200102),0);
 await assert.rejects(y.runner.repo.sealOnce(b.orderId,p.skuId,null,1,()=>0),/COHORT_WAIT/);
 assert.equal((await poolSummary(db))[p.skuId].active,false);
 assert.equal((await get(db,'SELECT count(*) n FROM inv_seals')).n,0);
 const z=setup(db,()=>0,'f40',id('53'));
 await assert.rejects(z.buy(p.skuId,1,'cohort-block',q));
 const independent=await z.buy(packs[0].skuId,1,'other-sku',q);
 await z.pay(independent,'93');
 await pay(x,a,buyer,'fd');
 assert.equal(await x.runner.queueConfirmedPayouts(200103),2);
 const snapshots=(await db.prepare('SELECT counts FROM c17_quotes WHERE sku=?').bind(p.skuId).all()).results;
 assert.deepEqual(snapshots[0],snapshots[1]);assert.equal(JSON.parse(snapshots[0].counts).at(-1),1);
 assert.throws(()=>db.exec('UPDATE c17_quotes SET revision=5'),/IMMUTABLE/);
 assert.equal((await poolSummary(db))[p.skuId].remaining,198);
 assert.equal((await operations(db)).unopenedA9,Number((await get(db,'SELECT SUM(CAST(a9_raw AS INTEGER)) n FROM presale_box_items')).n)/1e9);
 await audit(db);
});
test('strict rare caps reject a risky bundle before funding and carry old entitlements across rounds',async t=>{
 const db=await prep(t),u=setup(db,()=>.99999,'f40'),p=packs[3];
 await assert.rejects(u.buy(p.skuId,10,'strict-ten',q),{code:'CARD_SUPPLY_EXHAUSTED'});
 const a=await u.buy(p.skuId,8,'strict-eight',q);
 await u.pay(a);
 const after=await get(db,'SELECT * FROM c17_load');
 assert.equal(after.t5,8);assert.equal(after.t4,16);
 await assert.rejects(u.buy(p.skuId,1,'ninth-blocked',{poolRevision:8}),{code:'CARD_SUPPLY_EXHAUSTED'});
 await round(db,2);
 const b=await u.buy(p.skuId,1,'next-round',{poolRevision:8});
 await u.pay(b,'ba');await round(db,54);await u.deliver(a.orderId,1,p.blindRewards.at(-1));
 await audit(db);
});
test('40 percent protected invitation supply prevents activity cannibalization, including T3',async t=>{
 const db=await prep(t),snapshot=await operations(db);
 assert.deepEqual(snapshot.channels.map(r=>r.floor),[40400,38000,1680]);
 await assert.rejects(pressure(db,{T3:1679}),/INVITE_FLOOR/);
 await pressure(db,{T3:1680});
 const x=setup(db,()=>0,'f40');
 const a=await x.buy(packs[3].skuId,1,'t3-redeem',{...q,referrerId:id('43')});
 await x.pay(a);
 assert.equal((await operations(db)).channels[2].floor,1674);
 await audit(db);
});
const period=(extra={})=>issue('batch_cards',[40,0,0,0,0],{buyer:{T1:20,T2:0,T3:0,T4:0,T5:0},
 referral:{T1:20,T2:0,T3:0,T4:0,T5:0},first:11,last:15,ends:null,
 period:{number:2,basis:'SIX_AND_DUAL',offers:[{sku:packs[0].tier,price,units:10,cards:{T1:2}}]},...extra});
test('neither first-batch reservations nor round 11 authorize an issue, even with valid signatures',async t=>{
 const db=await prep(t);
 const r=await signed(db,period());await assert.rejects(r.apply(),/CONSUMPTION/);
 const altered=period();altered.period.offers[0].a9=1;
 await assert.rejects((await signed(db,altered)).apply(),/PERIOD_DOCUMENT/);
 await assert.rejects(enact(db,issue('batch_shortcut',[0,1,0,0,0])),/GOVERNANCE/);
 await round(db,11);await assert.rejects(r.apply(),/PERIOD_WINDOW/);
 assert.deepEqual(await cardOffers(db,200100),[]);await audit(db);
});
// Historical fixture only: a prior operator ledger with actual original counts, no pending sales.
// No shortcut in the issuance gate and no fake live transfer. Do not infer that F40 sold out.
test('290880 simulated originals, separate signatures, phase 2 cards and invite delivered once after R53',async t=>{
 const db=await prep(t,false);
 seedHistory(db);
 await audit(db);
 const metrics=progress((await db.prepare('SELECT * FROM inv_balance').all()).results);
 assert.equal(metrics.count,290880);assert.equal(metrics.dual,true);assert.equal(metrics.allPass,false);
 const both=period();both.period.basis='SIX_AND_DUAL';
 await assert.rejects((await signed(db,both)).apply(),/CONSUMPTION/);
 const obsolete=period();obsolete.period.basis='TRADABLE_DUAL';
 await assert.rejects((await signed(db,obsolete)).apply(),/GOVERNANCE|PERIOD_DOCUMENT/);
 seedNewcomers(db);
 const approval=await signed(db,period());await approval.apply();assert.equal(await approval.apply(),false);
 assert.deepEqual(await cardOffers(db,200100),[]);
 await round(db,11);
 const [product]=await cardOffers(db,200100);assert.equal(product.a9,0);
 let clock=200101;
 const auth={owner:'member',wallet:buyer,inviter:'friend',inviteWallet:id('77')};
 const adapter=cardPeriod(db,{identify:async a=>a,now:()=>clock,network,recipient:seller,
  inspect:async({order:o,reference})=>({verified:true,network,final:true,kind:'PAID',id:o.id,reference,sender:o.wallet,
    recipient:seller,receivedAt:200102,amountNano:reference==='00'.repeat(32)?'1':String(o.total)})});
 const fields={...product,id:'p2-direct',qty:4,expires:200200};
 const order=await adapter.reserve(auth,fields);
 assert.deepEqual(await adapter.reserve(auth,fields),order);assert.equal(order.total,8020000000);
 await assert.rejects(adapter.reserve(auth,{...fields,id:'over',qty:1}),/PERIOD_INVENTORY/);
 await assert.rejects(adapter.open(auth,order.id,1),/NOT_ENTITLED/);
 clock=200103;
 await assert.rejects(adapter.settle(order.id,'00'.repeat(32)),/REVIEW_PAYMENT/);
 await adapter.settle(order.id,'21'.repeat(32));
 await adapter.settle(order.id,'21'.repeat(32));
 await assert.rejects(adapter.settle(order.id,'23'.repeat(32)),/RECEIPT_CONFLICT/);
 await round(db,54);
 assert.deepEqual(await cardOffers(db,clock),[]);
 await assert.rejects(adapter.open({...auth,wallet:id('12')},order.id,1),/NOT_ENTITLED/);
 db.exec("CREATE TRIGGER interrupt_period BEFORE INSERT ON c17_grants BEGIN SELECT RAISE(ABORT,'POWER_LOSS'); END");
 await assert.rejects(adapter.open(auth,order.id,1),/POWER_LOSS/);
 assert.equal((await get(db,'SELECT count(*) n FROM c17_opens')).n,0);
 db.exec('DROP TRIGGER interrupt_period');
 const viaVault=(member,body)=>handleChestPresaleRoutes({method:body?'POST':'GET',pathname:'/api/presale/boxes'+(body?'/open':''),
  env:{A9_REALM_EDITION:'f40'},nowSec:clock,body,query:{},presaleEngine:setup(db,()=>0,'f40').sales,
  walletAccount:async()=>({identity:{accountId:member.owner,network:'-239',walletKey:member.wallet}}),
  ok:data=>data,err:code=>({code})});
 const selection={periodOrder:order.id,number:4};
 assert.equal((await viaVault({...auth,owner:'other'},selection)).code,'PERIOD_REVIEW');
 assert.equal((await viaVault(auth,{...selection,paid:true})).code,'INVALID_BOX_SELECTION');
 assert.deepEqual((await viaVault(auth,selection)).cards,['T1','T1']);
 assert.deepEqual((await viaVault(auth)).cardOrders[0].opened,[4]);
 for(const box of [4,2,3,1]){
  const [x,y]=await Promise.all([adapter.open(auth,order.id,box),adapter.open(auth,order.id,box)]);
  assert.equal(x.length,7);assert.deepEqual(x,y);
 }
 const [invite]=await adapter.invitations({owner:auth.inviter,wallet:auth.inviteWallet});
 assert.equal(invite.delivered,20);
 assert.deepEqual(await adapter.invitations(auth),[]);
 const [entry]=await adapter.list(auth);assert.equal(entry.opened.length,4);assert.equal(entry.a9,0);
 assert.equal((await get(db,"SELECT count(*) n FROM quest_cards WHERE owner_user_id='friend'")).n,20);
 assert.equal((await get(db,"SELECT count(*) n FROM quest_cards WHERE owner_user_id='member'")).n,8);
 assert.equal((await get(db,"SELECT count(*) n FROM presale_payouts")).n,0);
 await audit(db);
});
test('legacy T4 counter and 2 possible T4 on one ticket stop overbooking without changing the advertised odds',async t=>{
 const db=await prep(t),p=packs[3],u=setup(db,()=>0,'f40');
 db.exec("INSERT INTO round_card_supply_caps VALUES(1,'T4',80,79,1)");
 const odds=(await poolSummary(db))[p.skuId];
 assert.equal(odds.maxQuantity,0);
 assert.equal(odds.counts.at(-1),6);
 await assert.rejects(u.buy(p.skuId,1,'t4-oversell',q),{code:'CARD_SUPPLY_EXHAUSTED'});
 assert.equal((await get(db,'SELECT count(*) n FROM presale_orders')).n,0);
 await round(db,2);
 assert.equal((await poolSummary(db))[p.skuId].maxQuantity,8);
 db.exec("INSERT INTO round_card_supply_caps VALUES(2,'T4',80,78,1)");
 assert.equal((await poolSummary(db))[p.skuId].maxQuantity,1);
 const order=await u.buy(p.skuId,1,'t4-accept',q);await u.pay(order);
 assert.equal((await get(db,'SELECT t4 FROM c17_limits WHERE round=2')).t4,1);
 await audit(db);
});
test('concentrated singularity referrals cannot take the 240 T3 reserved for shift; ten-pack rollback',async t=>{
 const db=await prep(t,false);
 await (await signed(db,{...policy,...await poolPolicy('LEGACY_ONLY')})).apply();
 db.exec('UPDATE p0_season SET accepting=1');
 const opts={...q,referrerId:id('ef')};
 const make=i=>setup(db,()=>0,'f40',id(i.toString(16).padStart(2,'0')));
 for(let i=1;i<=29;i++){
  const u=make(i),o=await u.buy(packs[3].skuId,10,'concentrated-'+i,{...opts,poolRevision:(i-1)*10});
  await u.pay(o,(100+i).toString(16));
 }
 const later={...opts,poolRevision:290};
 assert.equal((await operations(db)).channels[2].state,'WARN');
 await assert.rejects(make(30).buy(packs[3].skuId,10,'concentrated-30',later),{code:'CARD_SUPPLY_EXHAUSTED'});
 assert.equal((await poolSummary(db))[packs[3].skuId].pending,0);
 await make(31).buy(packs[3].skuId,6,'concentrated-31',later);
 await assert.rejects(make(32).buy(packs[3].skuId,1,'concentrated-32',later));
 for(let i=33;i<41;i++)await make(i+40).buy(packs[2].skuId,10,'protected-'+i,opts);
 const totals=(await operations(db)).channels[2];
 assert.equal(totals.reserved_count,2016);assert.equal(totals.remaining,4);assert.equal(totals.state,'LIMIT');
 await audit(db);
});
test('0017 interrupted upgrade leaves 0016 schema and historical data in place for safe retry',async t=>{
 const db=await ready(t);
 const {upgradePool}=await import('../db/business/pool-upgrade.mjs');
 db.exec('UPDATE p0_season SET accepting=0');await upgradePool(db,network);
 const snap=()=>get(db,"SELECT sql FROM sqlite_master WHERE name='inv_nonseason'");
 const before=await snap();
 const broken={prepare:sql=>db.prepare(sql),batch:statements=>db.batch([...statements,db.prepare('INSERT INTO p3_guard VALUES(0)')])};
 await assert.rejects(upgradeProtectedPool(broken,network),/CHECK/);
 assert.deepEqual(await snap(),before);await audit(db);
 assert.equal(await upgradeProtectedPool(db,network),true);
 assert.equal(await upgradeProtectedPool(db,network),false);await audit(db);
});
test('legacy counters cannot overwrite rare commitments after a sale; the last planned slot counts once',async t=>{
 const db=await prep(t),u=setup(db,()=>.99999,'f40'),p=packs[3];
 const o=await u.buy(p.skuId,7,'protect-legacy',q);
 await u.pay(o);
 assert.throws(()=>db.exec("INSERT INTO round_card_supply_caps VALUES(1,'T4',80,67,1)"),/RARE_ROUND_REVIEW/);
 db.exec("INSERT INTO round_card_supply_caps VALUES(1,'T5',8,0,1)");
 db.exec("INSERT INTO quest_card_chest_drop_plans VALUES('old',1,'old',NULL,'old','T5',1,1,1,'PLANNED',NULL,1,1)");
 assert.equal((await get(db,'SELECT t5 FROM c17_limits WHERE round=1')).t5,0);
 await assert.rejects(u.buy(p.skuId,1,'old-protected',{poolRevision:7}),{code:'CARD_SUPPLY_EXHAUSTED'});
 await db.batch([db.prepare("UPDATE round_card_supply_caps SET minted_count=1 WHERE tier='T5'"),
  db.prepare("UPDATE quest_card_chest_drop_plans SET status='MINTED',card_id='old-card' WHERE order_id='old'")]);
 assert.equal((await get(db,'SELECT t5 FROM c17_limits WHERE round=1')).t5,0);
 assert.throws(()=>db.exec("UPDATE round_card_supply_caps SET minted_count=2 WHERE tier='T5'"),/RARE_ROUND_REVIEW/);
 assert.equal((await get(db,"SELECT minted_count n FROM round_card_supply_caps WHERE tier='T5'")).n,1);
 await audit(db);
});
test('pure-card orders and old counters draw on the same rare capacity in either order',async t=>{
 const db=await prep(t,false);seedHistory(db);seedNewcomers(db);
 const doc=issue('batch_rare',[0,0,0,0,10],{buyer:{T1:0,T2:0,T3:0,T4:0,T5:10},
  referral:{T1:0,T2:0,T3:0,T4:0,T5:0},first:11,last:15,ends:null,
  period:{number:2,basis:'SIX_AND_DUAL',offers:[{sku:packs[0].tier,price,units:10,cards:{T5:1}}]}});
 await (await signed(db,doc)).apply();await round(db,11);
 db.exec("INSERT INTO round_card_supply_caps VALUES(11,'T5',8,1,1)");
 const [offer]=await cardOffers(db,200101);
 const adapter=cardPeriod(db,{identify:async()=>({owner:'buyer',wallet:buyer}),now:()=>200101,network,
  recipient:seller,inspect:async()=>{}});
 const buy=(id,qty)=>adapter.reserve(null,{...offer,id,qty,expires:200201});
 await assert.rejects(buy('eight',8),/RARE_ROUND_FULL/);
 await buy('seven',7);
 assert.equal((await get(db,'SELECT t5 FROM c17_limits WHERE round=11')).t5,0);
 assert.throws(()=>db.exec("UPDATE round_card_supply_caps SET minted_count=2 WHERE tier='T5'"),/RARE_ROUND_REVIEW/);
 await assert.rejects(buy('last',1),/RARE_ROUND_FULL/);
 assert.equal((await get(db,'SELECT count(*) n FROM c17_live')).n,1);await audit(db);
});
