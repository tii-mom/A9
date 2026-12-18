import test from 'node:test';
import assert from 'node:assert/strict';
import * as demo from './js/demo-data.js';
import {demoBuyQuestCardListing} from './js/demo-market.js';
import {netChange} from './js/entry-cost.js';
import {scale} from './js/money.js';

function setup(scene,db=demo) {
  const state={round:{},user:{}};
  const saved=globalThis.location;
  try {
    globalThis.location={search:'?scene='+scene};
    db.applyDemoInitialState(state);
    if(scene==='empty-vault')assert.equal(db.demoQuestCardsMine().cards.length,0);
  } finally {
    if(saved===undefined)delete globalThis.location;
    else globalThis.location=saved;
  }
  return {
    state,
    ticket:(id,at)=>db.demoTicket(state,at,id),
    claim:(id,at)=>db.demoFundsClaim(state,id,at),
    balance:()=>db.demoGetAvailableRaw(state.user)
  };
}

test('empty vault has no pass, no cards and no manufactured payment',async()=>{
  const db=await import('./js/demo-data.js?empty');
  const {state,ticket,claim,balance}=setup('empty-vault',db);
  assert.equal(ticket(),undefined);
  assert.equal(balance(),0n);
  assert.equal(state.user.tonBalance,0);
  assert.equal(claim(),0);
  assert.equal(state.movements.length,0);
});

test('the second pass pays 110, never the first pass’s 3,200, including after reordering',()=>{
  const {state,ticket,claim,balance}=setup('multi-vault');
  const [{id:first},{id:second}]=state.certificates;
  assert.equal(ticket().ticketAddress,first);
  const start=balance();
  for(const missing of [undefined,null,'','unknown'])assert.equal(claim(missing),0);
  const review=ticket(second);
  assert.equal(review.claimablePrincipalRaw,'100000000000');
  assert.equal(review.claimableRewardRaw,'10000000000');
  state.certificates.reverse();
  assert.equal(ticket('unknown'),undefined);
  assert.equal(claim(second,review.asOf),110);
  assert.equal(claim(second,review.asOf),0);
  assert.equal(balance()-start,110n*scale);
  assert.equal(state.movements[0].ticketAddress,second);
  assert.equal(state.movements[0].amount,review.claimableTotalRaw);
  assert.equal(ticket(second).claimedPrincipalRaw,'100000000000');
  assert.equal(ticket(second).claimedRewardRaw,'10000000000');
  assert.equal(ticket(second).receivedRaw,null);
  assert.equal(ticket().ticketAddress,first);
  assert.equal(ticket(first).claimableTotalRaw,'3200000000000');
  assert.equal(claim(first),3200);
  assert.equal(balance()-start,3310n*scale);
});

test('an in-flight request has neither a second claim nor evidence of wallet receipt',()=>{
  const {state,ticket,claim,balance}=setup('pending');
  const start=balance();
  const id=ticket().ticketAddress;
  assert.equal(ticket(id).pendingRaw,'110000000000');
  assert.equal(state.user.a9ClaimableRaw,null);
  for(const key of ['claimableTotalRaw','claimableRewardRaw','claimablePrincipalRaw','receivedRaw'])
    assert.equal(ticket(id)[key],null);
  state.certificates[0].pendingRaw=null;
  assert.equal(ticket(id).pendingRaw,null);
  assert.equal(ticket(id).canClaim,false);
  assert.equal(claim(id),0);
  assert.equal(balance(),start);
  assert.equal(state.movements.length,0);
});

test('a pending pass cannot borrow another pass’s available claim',()=>{
  const {state,ticket,claim}=setup('multi-vault');
  const [first,second]=state.certificates;
  first.pending=true;
  assert.equal(ticket().ticketAddress,second.id);
  assert.equal(ticket(first.id).claimableTotalRaw,null);
  assert.equal(claim(first.id),0);
  assert.equal(claim(second.id),110);
  assert.equal(ticket().ticketAddress,first.id);
});

test('a retained budget never becomes a reward for failures, aborts or a zero-reward pass',()=>{
  for(const [scene,refund] of [['failed-early',950n],['failed-late',900n],['aborted',1000n],['zero-reward',100n]]) {
    const {ticket,claim,balance}=setup(scene);
    const b=ticket();
    for(const key of ['totalRewardRaw','unlockedRewardRaw','lockedRemainingRaw','claimableRewardRaw','claimedRewardRaw'])
      assert.equal(b[key],'0',scene+' '+key);
    assert.equal(b.unlockedPctBps,0);
    assert.equal(b.claimablePrincipalRaw,String(refund*scale));
    if(scene.startsWith('failed'))
      assert.equal(netChange(refund*scale-BigInt(b.amountRaw),b.cardCostRaw),scene==='failed-early'?-95n*scale:-145n*scale);
    const start=balance();
    claim(b.ticketAddress);
    assert.equal(balance()-start,refund*scale);
    assert.equal(claim(b.ticketAddress),0);
    assert.equal(ticket().claimedPrincipalRaw,String(refund*scale));
    assert.equal(ticket().receivedRaw,null);
  }
});

test('missing or contradictory evidence and duplicated IDs cannot be claimed',()=>{
  const {state,ticket,claim,balance}=setup('multi-vault');
  const [first,second]=state.certificates;
  const start=balance();
  for(const fields of [
    {status:'failed'}, {status:'failed',earlyAmountRaw:'100'},
    {status:'failed',earlyAmountRaw:'100',lateAmountRaw:'100'},
    {amountRaw:null,stakeTon:100}, {totalRewardRaw:null,estRewardA9:50},
    {lockedClaimedRaw:'1'}, {immediateRewardRaw:'51'}, {immediateClaimed:true}, {principalDone:null},
    {cardCostRaw:null,id:second.id}
  ]) {
    const candidate={...first,...fields};
    state.certificates=[candidate,second];
    assert.equal(ticket(candidate.id),undefined);
    assert.equal(claim(candidate.id),0);
  }
  assert.equal(balance(),start);
  assert.equal(state.movements.length,0);
});

test('T2 distinguishes 20% at settlement, day 7 cumulative and next claim, and maturity',()=>{
  const start=setup('cost-t2-start').ticket();
  assert.equal(start.immediateRewardRaw,'1682795566');
  assert.equal(start.lockedRemainingRaw,'6731182266');
  assert.equal(start.claimableTotalRaw,'1001682795566');
  assert.equal(netChange(start.immediateRewardRaw,start.cardCostRaw),-43317204434n);
  const {state,ticket,claim,balance}=setup('cost-t2');
  const id=ticket().ticketAddress;
  const before=balance();
  assert.equal(ticket().claimedPrincipalRaw,'1000000000000');
  assert.equal(ticket().claimedRewardRaw,'1682795566');
  assert.equal(ticket().unlockedRewardRaw,'5048386699');
  assert.equal(ticket().claimableTotalRaw,'3365591133');
  claim(id);
  assert.equal(ticket().claimedRewardRaw,'5048386699');
  assert.equal(ticket().claimableTotalRaw,'0');
  state.certificates[0].vestingElapsedSec=14*86400;
  claim(id);
  assert.equal(balance()-before,6731182266n);
  assert.equal(ticket().claimedRewardRaw,'8413977832');
  assert.equal(netChange(ticket().claimedRewardRaw,ticket().cardCostRaw),-36586022168n);
  assert.equal(ticket().receivedRaw,null);
  const end=setup('cost-t2-end').ticket();
  assert.equal(end.unlockedRewardRaw,'8413977832');
  assert.equal(end.claimableRewardRaw,String(balance()-before));
});

test('a market card keeps the cost paid at purchase through staking and 85% exit',()=>{
  const {state,balance}=setup('ordinary');
  const initial=balance();
  const {card}=demoBuyQuestCardListing('qcl_demo_1',state);
  assert.equal(card.purchase.feeRaw,'1800000000');
  const c=demo.demoFundsStake(state,1000,{cardIds:[card.cardId]});
  assert.equal(c.cardCostRaw,'45000000000');
  assert.equal(balance()-initial,-1045n*scale);
  demo.demoEarlyExit(state,c.round);
  assert.equal(c.status,'exited');
  assert.equal(state.movements[0].amount,'850000000000');
  assert.equal(balance()-initial,-195n*scale);
  assert.equal(c.cardCostRaw,'45000000000');
  assert.equal(demo.demoTicket(state,undefined,c.id),undefined);
});

test('a chest card never implies a free purchase or a known net amount',async()=>{
  const db=await import('./js/demo-data.js?chest');
  const {state}=setup('ordinary',db);
  const [card]=db.demoQuestCardsMine().cards;
  const c=db.demoFundsStake(state,100,{cardIds:[card.cardId]});
  assert.equal(c.cardCostRaw,null);
  assert.equal(netChange('1000000000',c.cardCostRaw),null);
});
