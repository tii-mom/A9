import {readFile} from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import {quote,scale,raw,overview,roundAmount,usdtEstimate,fullAmount} from './js/money.js';

async function setup(label) {
  // Use a fresh instance of both linked modules for every in-memory session.
  const dataUrl=new URL('./js/demo-data.js?test='+label,import.meta.url).href;
  const market=(await readFile(new URL('./js/demo-market.js',import.meta.url),'utf8')).replaceAll('./demo-data.js',dataUrl);
  const db = {...await import(dataUrl),...await import('data:text/javascript;base64,'+Buffer.from(market).toString('base64'))};
  const state = {round:{},market:{records:[]},user:{}};
  db.applyDemoInitialState(state);
  return {db,state,amount:()=>db.demoGetAvailableRaw(state.user)};
}

test('reward budget, cap, first six hours, early exit and full precision',()=>{
  const q = quote(100n*scale,100n*scale,400n*scale,true,5n);
  assert.deepEqual(q,{prize:200n*scale, immediate:40n*scale,locked:160n*scale,failLoss:5n*scale,exitLoss:15n*scale});
  assert.equal(quote(100n*scale,0n,1000n*scale,false,5n).prize,500n*scale);
  assert.equal(quote(100n*scale,0n,1000n*scale,false,5n).failLoss,10n*scale);
  assert.equal(raw('1234567890123456789'),'1,234,567,890.123456789');
});

test('v17.4 C demo reconciles its reports, vault pass and active budget with the offline ledger',async()=>{
  const {PoolLedger}=await import('../../backend/src/v174-pool.mjs');
  const {db,state}=await setup('pool');
  const {config,detail}=db.demoFixture();
  const ledger=new PoolLedger();
  ledger.fund(7_000_000_000n*scale,1_200_000_000n*scale);
  const certificate=state.certificates[0];
  for(const [index,stakes] of [[1_000_000n],[497_000n,3_000n]].entries()){
    const roundId=ledger.open(1+index*129600);
    const history=db.demoRoundReport(roundId);
    const {baseRaw,budgetCarryRaw}=ledger.views();
    assert.equal(history.reservedRaw,String(baseRaw+budgetCarryRaw));
    assert.equal(history.totalAcceptedStakeRaw,String(stakes.reduce((a,b)=>a+b)*scale));
    const row=ledger.settle({roundId,at:1+roundId*129600,candles:history.qualifiedCandles,
      tickets:stakes.map(amount=>[amount*scale,0n])});
    assert.equal(history.allocatedRaw,String(row.allocatedRaw));
    assert.equal(history.carryAfterRaw,String(ledger.views().carryRaw));
    if(roundId===2){
      assert.equal(certificate.round,roundId);
      assert.equal(certificate.amountRaw,String(stakes[1]*scale));
      assert.equal(certificate.totalRewardRaw,String(row.shares[1].rewardRaw));
      assert.equal(certificate.immediateRewardRaw,String(row.shares[1].immediateRaw));
      assert.equal(certificate.vestingPrincipalRaw,String(row.shares[1].lockedRaw));
    }
  }
  assert.equal(detail.roundId,ledger.open(259201));
  const active=ledger.views();
  assert.equal(config.scheduledRounds,active.scheduledRounds);
  assert.equal(detail.scheduledSettled,active.scheduledSettled);
  assert.equal(detail.remainingSlots,active.remainingSlots);
  assert.equal(detail.baseRaw,String(active.baseRaw));
  assert.equal(detail.budgetCarryRaw,String(active.budgetCarryRaw));
  assert.equal(detail.rewardBudgetRaw,String(active.baseRaw+active.budgetCarryRaw));
  const stake=11_100n*scale, current=BigInt(detail.totalAcceptedStakeRaw);
  const projection=quote(stake,current,BigInt(detail.rewardBudgetRaw),true,BigInt(config.maxRewardCapMultiplier));
  const {shares}=ledger.settle({roundId:3,at:388801,candles:8,tickets:[[current,0n],[stake,0n]]});
  assert.deepEqual([projection.prize,projection.immediate,projection.locked],
    [shares[1].rewardRaw,shares[1].immediateRaw,shares[1].lockedRaw]);
});

test('staking consumes the card and prevents re-entry after exit',async()=>{
  const {state,db,amount}=await setup('stake');
  const ids=db.demoQuestCardsMine().cards.slice(0,2).map(c=>c.cardId);
  db.demoFundsStake(state,100,{cardIds:[ids[0]]});
  assert.equal(amount(),48100n*scale);
  assert.equal(db.demoQuestCardsMine().summaryByTier.T1.owned,11);
  assert.equal(db.demoEarlyExit(state,3),85);
  assert.equal(amount(),48185n*scale);
  assert.throws(()=>db.demoFundsStake(state,100,{cardIds:[ids[1]]}));
});

test('claim only once and separate vesting',async()=>{
  const {state,db,amount}=await setup('claim');
  const start=state.certificates[0].vestingStartAt;
  const t=db.demoBuildVaultTickets(state,start)[0];
  assert.equal(t.lockedRemainingRaw,String(12000n*scale));
  assert.equal(t.principalDone,false);
  assert.equal(t.immediateClaimed,false);
  assert.equal(t.claimablePrincipalRaw,String(3000n*scale));
  assert.equal(t.claimableRewardRaw,String(3000n*scale));
  assert.equal(db.demoFundsClaim(state,t.ticketAddress,start),6000);
  assert.equal(db.demoFundsClaim(state,t.ticketAddress,start),0);
  assert.equal(amount(),54200n*scale);
  const paid=db.demoBuildVaultTickets(state,start)[0];
  assert.equal(paid.principalDone,true);
  assert.equal(paid.immediateClaimed,true);
  assert.equal(paid.claimableTotalRaw,'0');
  assert.equal(db.demoFundsClaim(state,t.ticketAddress,start+7*86400),6000);
  assert.equal(amount(),60200n*scale);
});

test('each blind box delivers the exact joint reward with or without an early round',async()=>{
  const {state,db,amount}=await setup('chest');
  assert.equal(db.DEMO_CHEST_SKUS.length,4);
  state.user.tonBalance='5000';
  for(const early of [0,1,2]) for(const item of db.DEMO_CHEST_SKUS){
    state.round=early ? {earlyCloseAt: Math.floor(Date.now()/1000)+(early===1?1:-1)} : null;
    const before=amount();
    const cost=db.demoParseA9ToRaw(item.priceGram)+60000000n;
    assert.equal(db.demoParseA9ToRaw(item.totalPayGram),cost);
    const gramBefore=db.demoParseA9ToRaw(state.user.tonBalance);
    const order=db.demoBuyChest(state,item.skuId,1);
    assert.equal(amount(),before);
    assert.equal(order.boxes[0].reward,null);
    const result=db.demoOpenBoxes(state,order.boxes);
    assert.equal(db.demoParseA9ToRaw(state.user.tonBalance),gramBefore-cost);
    // Equal A9 amounts may have different card bundles. Verify the exact reward.
    const reward=item.blindRewards.find(r=>BigInt(r.a9Raw)===amount()-before && r.rewardId===result.boxes[0].reward.rewardId);
    assert.ok(reward);
    assert.deepEqual(result.boxes[0].reward,reward);
    assert.equal(BigInt(result.boxes[0].reward.a9Raw),amount()-before);
    assert.equal(BigInt(state.market.records[0].cardQuotaA9Raw),result.issuedCards.reduce((n,c)=>n+BigInt(c.faceValueRaw),0n));
    assert.ok(result.issuedCards.every(c=>c.tradable && c.fusable===(c.tier!=='T5') && ['T1','T2','T3','T4','T5'].includes(c.tier)));
    for(const {tier,count} of reward.cards){
      assert.equal(result.issuedCards.filter(card=>card.tier===tier).length, Number(count));
    }
  }
});

test('V9.1 · ten separate demo openings charge once, issue once, and reject overlap atomically',async()=>{
  const {state,db,amount}=await setup('ten');
  const sku=db.DEMO_CHEST_SKUS[0];
  const before=amount(),gram=db.demoParseA9ToRaw(state.user.tonBalance);
  const inventory=()=>db.demoQuestCardsMine().cards.length;
  const initial=inventory();
  for (const invalid of [0,1.1,'2',11]) assert.ok(db.demoBuyChest(state,sku.skuId,invalid).error);
  const batch=db.demoBuyChest(state,sku.skuId,10);
  for(const selection of [null,[],batch.boxes.slice(0,2),batch.boxes])
    assert.throws(()=>db.demoOpenBoxes(state,selection),/INVALID_BOX_SELECTION/);
  assert.ok(db.demoBoxes(state).every(box=>box.status==='SEALED'));
  assert.equal(amount(),before);
  assert.equal(inventory(),initial);
  assert.equal(batch.priceRaw,19960000000n);
  const balance=gram-batch.priceRaw;
  let a9=before, count=initial;
  for (const [index,box] of batch.boxes.entries()) {
    assert.equal(box.reward,null);
    const receipt=db.demoOpenBoxes(state,[box]);
    a9+=BigInt(receipt.boxes[0].reward.a9Raw);
    count+=receipt.issuedCards.length;
    assert.throws(()=>db.demoOpenBoxes(state,[box,...batch.boxes.slice(index+1)]));
    assert.equal(amount(),a9);
    assert.equal(inventory(),count);
    assert.equal(db.demoParseA9ToRaw(state.user.tonBalance),balance);
    assert.equal(db.demoBoxes(state).filter(item=>item.status==='SEALED').length,9-index);
  }
});

test('list, cancel, fuse, buy and reconcile',async()=>{
  const {state,db,amount}=await setup('trade');
  const ids=db.demoQuestCardsMine().cards.slice(0,10).map(c=>c.cardId);
  const order=db.demoListQuestCard(ids[0],45000000001n);
  assert.throws(()=>db.demoFuseQuestCards(state,ids));
  db.demoCancelQuestCardListing(order.listingId);
  assert.equal(db.demoFuseQuestCards(state,ids).outputCard.tier,'T2');
  assert.equal(amount(),48195n*scale);
  db.demoBuyQuestCardListing('qcl_demo_1',state);
  assert.equal(amount(),48150n*scale);
  assert.equal(db.demoQuestCardsMine().summaryByTier.T2.owned,5);
  assert.equal(db.demoMarketUserOrders().total,2);
});

test('hourly records reflect actual demo slots',async()=>{
  const {db}=await setup('history');
  for(const id of [1,2]){
    const report=await db.demoRoundReport(id);
    assert.equal(report.candles.length,12);
    assert.equal(report.candles.filter(c=>BigInt(c.twapPriceUsdE8)>=BigInt(report.targetPriceUsdE8)).length,report.qualifiedCandles);
  }
});

test('release preview includes previously claimed funds without moving the balance',async()=>{
  const {releasedAt}=await import('./js/money.js');
  const {state,db,amount}=await setup('vest');
  const t=db.demoBuildVaultTickets(state)[0];
  const before=amount();
  assert.equal(releasedAt(t,-1).unlocked,3000n*scale);
  assert.deepEqual(releasedAt(t,7*86400),{unlocked:9000n*scale,remaining:6000n*scale});
  assert.equal(releasedAt(t,14*86400+1).remaining,0n);
  assert.equal(amount(),before);
  assert.equal(db.demoFundsClaim(state,'wrong-ticket'),0);
  assert.equal(amount(),before);
  db.demoFundsClaim(state,t.ticketAddress,t.vestingStartAt);
  assert.equal(releasedAt(db.demoBuildVaultTickets(state)[0],7*86400).unlocked,9000n*scale);
  assert.equal(amount(),before+6000n*scale);
});

test('the demo ledger reconciles all actions, in both currencies, once',async()=>{
  const {state,db,amount}=await setup('movement');
  const a=amount(),g=db.demoParseA9ToRaw(state.user.tonBalance);
  const cards=db.demoQuestCardsMine().cards.map(x=>x.cardId);
  db.demoFundsStake(state,100,{cardIds:[cards[0]]});
  db.demoEarlyExit(state,3);
  db.demoEarlyExit(state,3);
  const ticket=db.demoBuildVaultTickets(state)[0];
  db.demoFundsClaim(state,ticket.ticketAddress,ticket.asOf);
  db.demoFundsClaim(state,ticket.ticketAddress,ticket.asOf);
  db.demoBuyChest(state,'chest_v3_resonance2');
  db.demoBuyQuestCardListing('qcl_demo_1',state);
  db.demoFuseQuestCards(state,cards.slice(1,11));
  assert.deepEqual(state.movements.map(m=>m.kind),['fuse','buy','chest','claim','exit','stake']);
  const sum=k=>state.movements.reduce((s,m)=>s+BigInt(m[k]),0n);
  assert.equal(sum('amount'),amount()-a);
  assert.equal(sum('gram'),db.demoParseA9ToRaw(state.user.tonBalance)-g);
});

test('live reward ticks reconcile through partial claims, day 7 and maturity',async()=>{
  const {state,db,amount}=await setup('seconds');
  const {vestingStartAt:start,id}=state.certificates[0];
  assert.ok(Number.isSafeInteger(start) && start>0);
  const initial=amount();
  const at=seconds=>db.demoBuildVaultTickets(state,start+seconds)[0];
  assert.equal(at(1).claimableTotalRaw,'6000009920634');
  assert.equal(at(2).claimableTotalRaw,'6000019841269');
  assert.equal(at(604800).claimableTotalRaw,'12000000000000');
  assert.equal(amount(),initial);
  for(const seconds of [1,2,314159,604800,1209599,1209600]){
    const bill=at(seconds);
    assert.ok(bill.dynamicVesting);
    const before=amount();
    db.demoFundsClaim(state,id,bill.asOf);
    assert.equal(amount()-before,BigInt(bill.claimableTotalRaw));
    assert.equal(state.movements[0].amount,bill.claimableTotalRaw);
    assert.equal(state.ledger[0].amount,'+'+raw(bill.claimableTotalRaw)+' A9');
    assert.equal(at(seconds).claimableTotalRaw,'0');
    assert.equal(db.demoFundsClaim(state,id,bill.asOf),0);
    assert.equal(amount()-initial+BigInt(at(seconds).lockedRemainingRaw),18000n*scale);
  }
  assert.equal(at(1209601).canClaim,false);
  assert.equal(amount(),initial+18000n*scale);
});

test('A9 overview never overstates claimable units or hides a positive amount as zero',()=>{
  for (const [value,expected] of [
    [0n,'0.00'],[1n,'<0.01'],[9999n,'<0.01'],[10000n,'<0.01'],
    [9_920_634n,'<0.01'],[9_999_999n,'<0.01'],[10_000_000n,'0.01'],
    [10_000_001n,'≈0.01'],[scale-1n,'≈0.99'],[scale,'1.00'],
    [3_000_267_857_142n,'≈3,000.26'],[1_000_000n*scale-1n,'≈999,999.99'],
    [1_000_000n*scale,'1,000,000.00'],[3_286_548_297_654_321n,'≈3,286,548.29'],
    [1_234_567_890_123_456_789n,'≈1,234,567,890.12']
  ])assert.equal(overview(value).text,expected);
  assert.equal(fullAmount(1234567890123456789n),'1,234,567,890.123456789');
  assert.equal(fullAmount(0n),'0.000000000');
  assert.equal(overview(48200n*scale).text,'48,200.00');
  assert.equal(overview(null).text,'—');
  assert.equal(roundAmount(48200n*scale),'48,200');
  assert.equal(roundAmount(48200n*scale+1n),'≈48,200.00');
  assert.equal(roundAmount(1n),'<0.01');
  assert.throws(()=>overview(-1n),RangeError);
});

test('USDT estimates use the full available amount and both positive sample prices',()=>{
  const price='485900',peg='100000000';
  assert.equal(usdtEstimate(48200n*scale,price,peg),'≈ 234.20 USDT');
  assert.equal(usdtEstimate(0n,price,peg),'≈ 0.00 USDT');
  assert.equal(usdtEstimate(1n,price,peg),'<0.01 USDT');
  assert.equal(usdtEstimate(9_999_999n,peg,peg),'<0.01 USDT');
  assert.equal(usdtEstimate(15_000_000n,peg,peg),'≈ 0.02 USDT');
  assert.equal(usdtEstimate(12345n*scale,peg,'200000000'),'≈ 6,172.50 USDT');
  assert.equal(usdtEstimate(14_973_096_718_765_431n,price,peg),'≈ 72,754.28 USDT');
  for(const bad of [undefined,null,'0','','-1',1.5,'1e8',NaN]){
    assert.equal(usdtEstimate(scale,bad,peg),null);
    assert.equal(usdtEstimate(scale,price,bad),null);
    assert.equal(usdtEstimate(bad,price,peg),null);
  }
});

test('million demo transfers the complete amount even when the overview has two decimal places',async()=>{
  const prior=globalThis.location;
  try{
    globalThis.location={search:'?scene=million'};
    const {db,state,amount}=await setup('million');
    const t=db.demoBuildVaultTickets(state,state.certificates[0].vestingStartAt)[0];
    assert.equal(overview(t.claimableTotalRaw).text,'≈6,573,096.59');
    assert.equal(amount(),8_400_000_123_456_789n);
    db.demoFundsClaim(state,t.ticketAddress,t.asOf);
    assert.equal(amount(),14_973_096_718_765_431n);
    assert.equal(state.movements[0].amount,'6573096595308642');
    assert.equal(db.demoFundsClaim(state,t.ticketAddress,t.asOf),0);
  }finally{
    if(prior===undefined)delete globalThis.location;
    else globalThis.location=prior;
  }
});

test('missing exact amounts stay unavailable and USD differences keep all eight decimals',async()=>{
  const {usd}=await import('./js/money.js');
  assert.equal(fullAmount(null),'—');
  assert.equal(fullAmount(''),'—');
  assert.equal(usd(-1n),'−$0.00000001');
  assert.equal(usd(485900n),'$0.00485900');
});

test('a confirmation crossing a second credits the displayed amount and keeps the next second claimable',async()=>{
  const {db,state,amount}=await setup('cross-second');
  const {id,vestingStartAt:start}=state.certificates[0];
  const bill=s=>db.demoBuildVaultTickets(state,start+s)[0];
  const shown=bill(1),next=bill(2),initial=amount();
  assert.equal(bill(0).unlockedPctBps,2000);
  assert.equal(bill(604800).unlockedPctBps,6000);
  assert.equal(bill(1209600).unlockedPctBps,10000);
  db.demoFundsClaim(state,id,shown.asOf);
  assert.equal(amount()-initial,BigInt(shown.claimableTotalRaw));
  assert.equal(BigInt(bill(2).claimableTotalRaw),BigInt(next.claimableTotalRaw)-BigInt(shown.claimableTotalRaw));
  db.demoFundsClaim(state,id,next.asOf);
  assert.equal(bill(1).lockedRemainingRaw,bill(2).lockedRemainingRaw);
  assert.equal(db.demoFundsClaim(state,id,shown.asOf),0);
  assert.equal(amount()-initial,BigInt(next.claimableTotalRaw));
});

test('failed tickets return only the separately rounded early and ordinary principal',async()=>{
  const {db,state,amount}=await setup('failed');
  const c=state.certificates[0];
  Object.assign(c,{status:'failed',principalDone:false,isFirst6h:true});
  const bill=()=>db.demoBuildVaultTickets(state,c.vestingStartAt)[0];
  assert.equal(bill().claimableTotalRaw,String(2850n*scale));
  c.isFirst6h=false;
  assert.equal(bill().claimableTotalRaw,String(2700n*scale));
  Object.assign(c,{earlyAmountRaw:'1000000000001',lateAmountRaw:'1999999999999'});
  assert.equal(bill().claimableRewardRaw,'0');
  assert.equal(bill().lockedRemainingRaw,'0');
  assert.equal(bill().totalRewardRaw,'0');
  const expected=1000000000001n*95n/100n+1999999999999n*90n/100n;
  const before=amount();
  db.demoFundsClaim(state,c.id,bill().asOf);
  assert.equal(amount()-before,expected);
  assert.equal(c.principalDone,true);
  assert.equal(c.immediateClaimed,false);
  assert.equal(bill().canClaim,false);
});

test('no early quote after hour six and no exit or fresh stake at hour 24',async t=>{
  const {db,state,amount}=await setup('boundary');
  let seconds=state.round.earlyCloseAt;
  t.mock.method(Date,'now',()=>seconds*1000);
  state.settings={language:'en-US'};
  const cardIds=[db.demoQuestCardsMine().cards[0].cardId];
  assert.equal(db.demoFundsStake(state,100,{cardIds,inFirst6h:true}),null);
  const cert=db.demoFundsStake(state,100,{cardIds,inFirst6h:false});
  assert.equal(cert.isFirst6h,false);
  assert.equal(cert.timestamp,new Date((seconds+28800)*1000).toISOString().slice(0,19).replace('T',' ')+' (UTC+8)');
  assert.doesNotMatch(state.ledger[0].type,/[一-龥]/);
  const before=amount();
  seconds=state.round.stakeCloseAt;
  assert.equal(db.demoEarlyExit(state,3),null);
  assert.equal(db.demoFundsStake(state,100,{cardIds}),null);
  assert.equal(amount(),before);
});

test('rare serials advance separately and survive transfer, listing and cancellation',async t=>{
  const {db,state,amount}=await setup('serial');
  t.mock.method(Math,'random',()=>0);
  state.user.tonBalance='100000000.000000001';
  t.mock.method(crypto,'getRandomValues',a=>a.fill(9999));
  const order=db.demoBuyChest(state,'chest_v3_prism2',1);
  const {issuedCards}=db.demoOpenBoxes(state,order.boxes);
  assert.equal(db.demoParseA9ToRaw(state.user.tonBalance),99999899950000001n);
  assert.deepEqual(issuedCards.map(c=>[c.tier,c.serialNo]),[
    ['T5',6], ...Array.from({length:2},(_,i)=>['T4',55+i]), ...Array.from({length:20},()=>['T3',null]), ...Array.from({length:10},()=>['T2',null])
  ]);
  assert.throws(()=>db.demoCancelQuestCardListing('qcl_demo_3'));
  assert.throws(()=>db.demoBuyQuestCardListing('qcl_demo_3'));
  const before=amount();
  const {listing,card}=db.demoBuyQuestCardListing('qcl_demo_3',state);
  assert.equal(card.cardId,listing.cardId);
  assert.equal(before-amount(),BigInt(listing.askA9Raw));
  assert.throws(()=>db.demoListQuestCard(card.cardId,scale-1n));
  const sale=db.demoListQuestCard(card.cardId,scale);
  assert.equal(sale.serialNo,19);
  db.demoCancelQuestCardListing(sale.listingId);
  assert.equal(db.demoQuestCardsMine().cards.find(c=>c.cardId===card.cardId).serialNo,19);
});

test('both large-number samples retain 20% initial release, 14-day vesting and exact ledger credits',async()=>{
  const prior=globalThis.location;
  try{
    for(const scene of ['million','whale']){
      globalThis.location={search:'?scene='+scene};
      const {db,state,amount}=await setup(scene+'-rules');
      state.settings={language:'en-US'};
      const c=state.certificates[0],start=c.vestingStartAt;
      const before=amount();
      assert.equal(BigInt(c.totalRewardRaw),BigInt(c.amountRaw)*5n);
      assert.equal(BigInt(c.immediateRewardRaw),BigInt(c.totalRewardRaw)/5n);
      const principal=BigInt(c.amountRaw);
      for(const day of [0,7,14]){
        const t=db.demoBuildVaultTickets(state,start+day*86400)[0];
        assert.equal(t.claimablePrincipalRaw,day===0?c.amountRaw:'0');
        assert.equal(t.claimableRewardRaw,String(day===0?principal:2n*principal));
        db.demoFundsClaim(state,c.id,t.asOf);
        assert.equal(state.movements[0].amount,String(2n*principal));
        assert.equal(state.ledger[0].status,'Demo complete');
        assert.equal(db.demoFundsClaim(state,c.id,t.asOf),0);
      }
      assert.equal(state.movements.length,3);
      assert.equal(amount()-before,principal+BigInt(c.totalRewardRaw));
      assert.equal(state.movements.reduce((sum,m)=>sum+BigInt(m.amount),0n),amount()-before);
    }
  }finally{
    if(prior===undefined)delete globalThis.location;
    else globalThis.location=prior;
  }
});
