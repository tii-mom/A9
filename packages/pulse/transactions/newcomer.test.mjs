import test from 'node:test';
import assert from 'node:assert/strict';
import {starterRoute,eligibility,newStarterBatch} from './newcomer.js';
import {newbieReceipt} from './milestones.js';

const config={questCards:{enabled:true,newbieFreeCount:20}};
const quota={channel:'NEWBIE_FREE',tier:'T1',perUserCount:20,remainingCount:20,remainingClaims:1,claimable:true};
const mine={newbieClaimed:false,newbieQuota:quota};
const wallet='0:'+'f'.repeat(64);
function starter(i) {
  return {cardId:'qc_'+String(i).padStart(12,'0'),ownerWalletKey:wallet,ownerUserId:wallet,
    sourceKind:'NEWBIE_FREE',status:'OWNED',tier:'T1',faceValueRaw:'100000000000'};
}
const issue={claimed:true,count:20,cards:Array.from({length:20},(_,i)=>starter(i))};

test('Starter path is distinct from the default Vault, tab restore and chest links',()=>{
  const gift='#/rewards?view=benefits&gift=starter';
  for(const hash of [gift,gift+'&from=plan'])assert.equal(starterRoute(hash),true);
  for(const hash of ['#/rewards','#/rewards?view=orders','#/rewards?view=benefits','#/team',gift+'&chestId=other',
    '#/rewards?gift=starter&view=orders',gift+'&gift=starter'])assert.equal(starterRoute(hash),false);
});

test('Starter claim requires all eligibility facts and current supply',()=>{
  assert.equal(eligibility(mine,config),20);
  assert.equal(eligibility({...mine,newbieClaimed:true},config),'claimed');
  assert.equal(eligibility(mine,{questCards:{enabled:false}}),'disabled');
  for(const changed of [{},{...mine,stale:true},{...mine,snapshotStale:true},{...mine,degraded:true},
    {newbieClaimed:false},{newbieQuota:quota}])assert.equal(eligibility(changed,config),'unknown');
  for(const changed of [{},null,{...config,stale:true},{questCards:{enabled:1}},
    {questCards:{enabled:true,newbieFreeCount:19}}])assert.equal(eligibility(mine,changed),'unknown');
  const status=change=>eligibility({...mine,newbieQuota:{...quota,...change}},config);
  for(const patch of [{claimable:1},{perUserCount:null},{perUserCount:19},{perUserCount:'20'},
    {remainingCount:19},{remainingClaims:0},{exhausted:true},{channel:'OTHER'},{tier:'T2'}])assert.equal(status(patch),'unknown');
  for(const patch of [{remainingCount:0},{remainingCount:19},{remainingClaims:0},{exhausted:true}])
    assert.equal(status({...patch,claimable:false}),'empty');
  assert.equal(status({claimable:false}),'ineligible');
});

test('A starter receipt is a unique, validated increase of exactly 20 cards',()=>{
  const verify=(result,prior=[])=>newbieReceipt(newStarterBatch(result,prior),wallet);
  assert.equal(verify(issue).count,20);
  for(const patch of [{claimed:false},{alreadyClaimed:true},{count:21},{cards:[]},{cards:null}])
    assert.equal(verify({...issue,...patch}),null);
  for(const patch of [{cardId:'bad'},{status:'LISTED'},{tier:'T2'},{sourceKind:'CHEST'},
    {ownerUserId:'other'},{ownerWalletKey:'other'},{lockedRoundId:10},{faceValueRaw:'1'},{cardId:issue.cards[1].cardId}])
    assert.equal(verify({...issue,cards:[{...issue.cards[0],...patch},...issue.cards.slice(1)]}),null);
  assert.equal(verify(issue,[issue.cards[0]]),null);
  // An acquired starter can precede the owner's own first issue in the D1 response.
  const existing=starter(100);
  const all={...issue,count:21,cards:[existing,...issue.cards]};
  assert.equal(verify(all,[existing]).count,20);
  assert.equal(verify(all),null);
  assert.equal(verify(all,[{...existing,sourceKind:'CHEST'}]),null);
  assert.equal(verify({...all,count:22,cards:[existing,...all.cards]},[existing]),null);
});
