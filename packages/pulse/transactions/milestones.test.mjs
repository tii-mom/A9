import test from 'node:test';
import assert from 'node:assert/strict';
import {receiptTracker,nextFusion,newbieReceipt,chestReceipt} from './milestones.js';
import {verifiedPools} from './supply.js';

const pending={network:'mainnet',orderId:'90'.repeat(16),skuId:'chest_bronze',status:'PAYOUT_PENDING'};
const receipt={...pending,status:'COMPLETED',inboundTxHash:'21'.repeat(32),payoutTxHash:'32'.repeat(32),
  totalA9Raw:'1567000000001',refundTonNano:'0',cardDeliveryStatus:'DONE',
  issuedCards:[{tier:'T2'},{tier:'T3'},{tier:'T2'}]};

test('V4 · only same-owner paid-to-delivered transitions and actual ledger amounts, once',()=>{
  for(const status of ['PAYMENT_CONFIRMED','PAYOUT_PENDING','PAYOUT_SENT']){
    const observe=receiptTracker();
    assert.deepEqual(observe('guest',[receipt]),[]);
    assert.deepEqual(observe('owner',[{...pending,status}]),[]);
    assert.deepEqual(observe('other',[receipt]),[]);
    assert.deepEqual(observe('owner',[receipt,receipt]),[
      {skuId:pending.skuId,amount:'≈1,567',exact:'1,567.000000001 A9',cards:[['T2',2],['T3',1]]},
    ]);
    assert.deepEqual(observe('owner',[pending,receipt]),[]);
  }
});

test('V4 · no celebration for partial, refunded, mismatched, malformed or unverified records',()=>{
  for(const patch of [
    {inboundTxHash:null},{payoutTxHash:'x'},{totalA9Raw:0},{totalA9Raw:'0'},{orderId:'bad'},
    {refundTonNano:'1'},{cardDeliveryStatus:'PENDING'},{network:'testnet'},{skuId:'chest_gold'},
    {issuedCards:[]},{issuedCards:[{tier:'T6'}]},{issuedCards:null},{status:'PAYOUT_RETRY'},
  ]) assert.deepEqual(receiptTracker()('owner',[pending,{...receipt,...patch}]),[]);
  for(const status of ['REFUNDED','CANCELLED','PENDING_PAYMENT','ANOMALY']){
    assert.deepEqual(receiptTracker()('owner',[pending,{...pending,status},receipt]),[]);
  }
});

test('V4 · fusion counts unique eligible held cards, never guessed progress',()=>{
  const recipe={fromTier:'T2',toTier:'T3',requiredCount:10,recipeVersion:'v3'};
  const cards=Array.from({length:10},(_,i)=>({tier:'T2',cardId:'qc_00000000000'+i,ownerWalletKey:'owner',
    tradable:true,fusable:true,status:'OWNED'}));
  const out=cards[0];
  const unavailable=[{tradable:false},{fusable:false},{status:'LISTED'},{ownerWalletKey:'other'},
    {cardId:'malformed'},{tier:'T4'}].map((props,i)=>({...cards[i+1],...props}));
  assert.equal(nextFusion([out,out,...unavailable],out,'owner',recipe),9);
  assert.equal(nextFusion(cards,out,'owner',recipe),0);
  const late={...out,cardId:'qc_00000000ffff',tradable:false};
  assert.equal(nextFusion(cards,late,'owner',recipe),null);
  assert.equal(nextFusion([...cards,late],late,'owner',recipe),0);
  assert.equal(nextFusion([],out,'owner',recipe),null);
  assert.equal(nextFusion(cards,out,'owner',{...recipe,requiredCount:9}),null);
  assert.equal(nextFusion(cards,out,'other',recipe),null);
  assert.equal(nextFusion(undefined,out,'owner',recipe),null);
});

test('V4 · supply requires batch 1, counts net of holds, verified totals, five unique tradable pools',()=>{
  const pools=Array.from({length:5},(_,i)=>({tier:'T'+(i+1),poolKey:'T'+(i+1)+'_TRADABLE',
    tradable:true,maxSupply:100,mintedCount:70,reservedCount:3,remainingCount:30,availableCount:27}));
  const data={migrationRequired:false,batch:{batchId:'batch_1'},pools,
    conservation:{tradableMaxSupplyCards:500,tradableOriginalMintedCards:350,tradableRemainingCards:150}};
  assert.deepEqual(verifiedPools({...data,pools:[{tradable:false},...pools]}),pools);
  for (const patch of [{stale:true},{degraded:true},{migrationRequired:true},{batch:{batchId:'other'}},{conservation:{}},
    {batch:{batchId:'batch_1',capRevision:{network:'testnet'}}},{pools:pools.slice(1)},{pools:pools.concat(pools[0])}]){
    assert.equal(verifiedPools({...data,...patch}),null);
  }
  for (const patch of [{tier:'T2'},{maxSupply:0},{availableCount:30},{availableCount:undefined},
    {reservedCount:-1},{poolKey:'T3_TRADABLE'},{mintedCount:1.5},{remainingCount:27},{tradable:false}]) {
    assert.equal(verifiedPools({...data,pools:[{...pools[0],...patch},...pools.slice(1)]}),null);
  }
  assert.equal(verifiedPools(null),null);
});

test('only a unique, registered batch_1 genesis execution is shown',async()=>{
  const {genesisReference}=await import('./supply.js');
  const {encodeAnchor,genesisPayload}=await import('../../../backend/src/card-supply-anchor.mjs');
  const payload=genesisPayload();
  const {payloadSha256,destination}=await encodeAnchor(payload);
  const row={...payload,payloadSha256,anchorAddress:destination,anchoredAt:100,chainTxHash:'a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f'};
  const render=(anchors,extra)=>genesisReference({batch:{batchId:'batch_1'},anchors,...extra},(_,en)=>en);
  const proof=render([row]);
  assert.match(proof,/First batch card limits.*360,880.*1,000,000/);
  assert.doesNotMatch(proof,/A9_CARD_V1|batch_1|SHA-256/);
  assert.ok(proof.includes(payloadSha256) && proof.includes(row.chainTxHash));
  for(const anchors of [[],null,[row,row],[null]]) assert.equal(render(anchors),'');
  for(const patch of [{batchId:'batch_2'},{anchorKind:'SUPPLY_SNAPSHOT'},{chainTxHash:'javascript:bad'},{chainTxHash:'ab'.repeat(32)},
    {snapshotSeq:1},{anchorAddress:'other'},{payloadSha256:'b'.repeat(64)},{anchoredAt:0},{roundId:1}])
    assert.equal(render([{...row,...patch}]),'');
  for(const extra of [{stale:true},{degraded:true},{batch:{batchId:'batch_2'}}]) assert.equal(render([row],extra),'');
});

test('newbie receipt rejects stale, duplicate, partial and foreign cards',()=>{
  const card={tier:'T1',status:'OWNED',ownerWalletKey:'owner',sourceKind:'NEWBIE_FREE',faceValueRaw:'100000000000'};
  const cards=Array.from({length:20},(_,i)=>({...card,cardId:'qc_'+String(i).padStart(12,'0')}));
  const data={claimed:true,count:20,cards};
  assert.deepEqual(newbieReceipt(data,'owner'),{count:20,limit:{text:'2,000',exact:'2,000.000000000 A9'}});
  for(const result of [null,{}, {...data,alreadyClaimed:true},{...data,count:21},{...data,claimed:false},
    {...data,cards:cards.map(()=>cards[0])}])assert.equal(newbieReceipt(result,'owner'),null);
  assert.equal(newbieReceipt(data,'other'),null);
});

test('starter receipt binds chest and wallet and requires actual amounts',()=>{
  const result={chest:{chestId:'ch_000000000011',status:'OPENED',ownerWalletKey:'owner'},
    issuedCards:[{tier:'T1'},{tier:'T1'}],rewardA9Raw:'0'};
  const read=r=>chestReceipt(r,result.chest.chestId,'owner');
  assert.equal(read(result).counts.get('T1'),2);
  assert.equal(read({...result,rewardA9Raw:'1000000001'}).amount.exact,'1.000000001 A9');
  for(const r of [null,{}, {...result,rewardA9Raw:null},{...result,issuedCards:null},
    {...result,chest:{...result.chest,status:'READY'}},{...result,issuedCards:[{tier:'T7'}]}])assert.equal(read(r),null);
  assert.equal(chestReceipt(result,'other','owner'),null);
  assert.equal(chestReceipt(result,result.chest.chestId,'other'),null);
});
