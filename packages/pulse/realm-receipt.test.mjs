import assert from 'node:assert/strict';
import test from 'node:test';
import {checkedBoxes,sameOpening} from './js/box-shelf.js';
import {BLIND_CHEST_HISTORY} from '../../backend/src/paid-chest-rewards.mjs';
import {cardValue} from './js/blind-box.js';

const pack=BLIND_CHEST_HISTORY.find(s=>s.skuId==='chest_v3_bronze');
const pending={orderId:'a'.repeat(32),skuId:pack.skuId,reward:pack.blindRewards[1],number:1,quantity:1,
  status:'PENDING',openingId:'box_'+'b'.repeat(32),createdAt:1,openedAt:2,
  a9Delivered:false,cardsDelivered:false,payoutTxHash:null};
const paid={...pending,a9Delivered:true,payoutTxHash:'c'.repeat(64)};
const delivered={...paid,cardsDelivered:true,status:'DELIVERED'};
const valid=item=>checkedBoxes({boxes:[item]})[0];

test('receipt separates wallet and Vault facts and rejects absent or conflicting proof',()=>{
  assert.equal(valid(pending).reward.a9Raw,'2500000000000');
  assert.equal(cardValue(pending.reward.cards),3000000000000n);
  assert.equal(cardValue([{tier:pending.reward.cards[0].tier,count:1}]),1000000000000n);
  for(const row of [pending,{...pending,cardsDelivered:true},paid,{...paid,status:'REVIEW'},delivered])
    assert.equal(valid(row),row);
  for(const patch of [{cardsDelivered:false},{payoutTxHash:null},{payoutTxHash:[paid.payoutTxHash]},
    {a9Delivered:undefined},{status:'REVIEW'},{status:'PENDING'},{reward:{...pending.reward,cards:[]}}])
    assert.throws(()=>valid({...delivered,...patch}),/INVALID_BOX_RECEIPT/);
});

test('delivery progress is monotonic on the same paid serial only',()=>{
  for (const prior of [pending,paid,{...pending,cardsDelivered:true},delivered])assert.ok(sameOpening(valid(prior),valid(delivered)));
  for (const patch of [{orderId:'d'.repeat(32)},{openingId:'box_'+'e'.repeat(32)},
    {skuId:'chest_v3_prism'},{number:2},{quantity:2},{openedAt:3},{reward:pack.blindRewards[2]},
    {reward:{...delivered.reward,cards:[{tier:'T2',count:4}]}},{payoutTxHash:'e'.repeat(64)},
    {cardsDelivered:false},{a9Delivered:false}])assert.ok(!sameOpening(delivered,{...delivered,...patch}));
  assert.ok(!sameOpening(delivered,undefined));
});
