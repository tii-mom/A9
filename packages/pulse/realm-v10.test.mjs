import assert from 'node:assert/strict';
import test from 'node:test';
import {readdir,readFile} from 'node:fs/promises';
import {checkedBoxes,remainingInOrder} from './js/box-shelf.js';
import {realmClips} from './box-film-assets.mjs';
import {cutFor} from './js/realm-clips.js';
import {BLIND_CHEST_HISTORY as history,BLIND_CHEST_TIERS as current} from '../../backend/src/paid-chest-rewards.mjs';

test('V10 · exact current and historical receipts have matching fast-start MP4s and no private URL fields',async()=>{
  assert.equal(realmClips.filter(n=>n.includes('/v10-')).length,29);
  assert.equal(realmClips.filter(n=>n.includes('/v11-')).length,25);
  const names=await readdir(new URL('./realm-clips/',import.meta.url));
  assert.deepEqual(names.filter(n=>n.endsWith('.mp4')).sort(),realmClips.map(n=>n.split('/')[1]));
  const seen=new Set();
  for(const {skuId,blindRewards} of history)for(const reward of blindRewards) {
    const item={skuId,reward,number:1,quantity:1,status:'PENDING',orderId:'b'.repeat(32),createdAt:1,
      openingId:'box_'+'c'.repeat(32),openedAt:2,cardsDelivered:false,a9Delivered:false};
    const result={boxes:[item],openingId:item.openingId};
    const selection=[{...item,status:'SEALED'}];
    assert.equal(checkedBoxes(result,selection)[0],item);
    const path=cutFor(item);
    assert.ok(realmClips.includes(path));
    assert.ok(!path.includes(item.orderId) && !path.includes(item.openingId) && !path.includes('?'));
    assert.equal(path.includes('t5x'),reward.cards.some(c=>c.tier==='T5'));
    const invalid={...item,reward:{...reward,rewardId:reward.rewardId?undefined:1}};
    assert.throws(()=>checkedBoxes({...result,boxes:[invalid]},selection),/INVALID_BOX_RECEIPT/);
    assert.equal(cutFor(invalid),undefined);
    for(const twin of blindRewards.filter(r=>r!==reward && r.a9Raw===reward.a9Raw)){
      assert.notEqual(cutFor({...item,reward:twin}),path);
      const swapped={...item,reward:{...reward,cards:twin.cards}};
      assert.throws(()=>checkedBoxes({...result,boxes:[swapped]},selection),/INVALID_BOX_RECEIPT/);
      assert.equal(cutFor(swapped),undefined);
    }
    if(seen.has(path))continue;
    seen.add(path);
    const bytes=await readFile(new URL(path,import.meta.url));
    assert.equal(bytes.toString('ascii',4,8),'ftyp');
    assert.ok(bytes.indexOf('moov')>0 && bytes.indexOf('moov')<bytes.indexOf('mdat'));
    assert.ok(bytes.includes('avc1') && bytes.includes('mp4a') && bytes.length<12000000);
  }
  assert.equal([...seen].filter(n=>!n.includes('/f40-')).length,54);
  assert.equal([...seen].filter(n=>n.includes('/f40-')).length,34);
  assert.equal(seen.size,88);
});

test('V10 · the next serial never switches orders, duplicates or advances a collected item',()=>{
  const skuId=current.at(-1).skuId;
  const order=Array.from({length:10},(_,i)=>({number:i+1,status:'SEALED',quantity:10,skuId,orderId:'one'}));
  order[8].status='PENDING';
  order[0].status='DELIVERED';
  order.push({...order[9],orderId:'two'},{...order[9],skuId:current[0].skuId});
  const remaining=remainingInOrder(order,order[7]);
  assert.deepEqual(remaining.map(r=>r.number),[10,2,3,4,5,6,7]);
  assert.deepEqual(remainingInOrder(order.slice(-2),order[7]),[]);
});
