import test from 'node:test';
import assert from 'node:assert/strict';
import {newbieOffer, inventoryTiles} from './panels.js';
import {tradeInventory} from './trade-inventory.js';
import {QUEST_CARD_TIERS as tiers} from '../../../backend/src/quest-card-engine.mjs';
import {openCandidate, card, wallet, seller} from '../candidate-fixture.mjs';

test('Vault and Sell use the same unique IDs, retain only counts in Vault and reject conflicting revisions',()=>{
  const cards=Object.freeze(Array.from({length:4000},(_,i)=>Object.freeze(
    card('qc_'+i.toString(16).padStart(12,'0'),'T'+(i%5+1),wallet,{
      tradable:i%2===0,status:i%3?'OWNED':'LISTED',sourceKind:i%20===0?'NEWBIE_FREE':'CHEST',
    }))));
  const summaryByTier=Object.fromEntries(Object.keys(tiers).map(tier=>[tier,{owned:cards.filter(c=>c.status==='OWNED' && c.tier===tier).length}]));
  const mine=Object.freeze({cards,summaryByTier,newbieClaimed:false,
    newbieQuota:{perUserCount:20,claimable:true},pendingStakeIntents:[{}]});
  const read=(input=mine,sale=false)=>tradeInventory(input,wallet,{tiers},sale);
  const saved=read();
  assert.equal(saved.breakdown.size,5);
  assert.equal('cards' in saved || 'pendingStakeIntents' in saved,false);
  assert.deepEqual(Object.keys(saved.groups),[]);
  assert.equal(newbieOffer(saved),20);
  assert.equal(inventoryTiles(zh=>zh,saved.summaryByTier),inventoryTiles(zh=>zh,mine.summaryByTier));
  const sale=read({...mine,cards:[...cards,cards[20]]},true);
  for(const [tier,counts] of saved.breakdown){
    const owned=cards.filter(c=>c.status==='OWNED' && c.tier===tier);
    assert.equal(counts.tradable,owned.filter(c=>c.tradable).length);
    assert.equal(counts.bound,owned.filter(c=>!c.tradable).length);
    assert.equal(sale.groups[tier].length,counts.regular);
    assert.equal(counts.starter,tier==='T1'?sale.groups.starter.length:0);
  }
  for(const bad of [{status:'LISTED'},{sourceKind:'CHEST'},{tradable:false},{ownerUserId:seller},{faceValueRaw:'1'},{lockedRoundId:1}]){
    assert.throws(()=>read({...mine,cards:[...cards,{...cards[20],...bad}]}),{code:'CARD_CHANGED'});
  }
  const invalidSummary={...summaryByTier,T1:{...summaryByTier.T1,tradableOwned:0}};
  for(const bad of [{cards:null},{summaryByTier:null},{cards:cards.slice(3)},{summaryByTier:invalidSummary},{stale:true}])assert.throws(()=>read({...mine,...bad}),{code:'CARD_CHANGED'});
});

for(const surface of ['web','mini']){
  test(surface+' · Vault refresh replaces the breakdown only after the whole wallet check succeeds',async t=>{
    const {page,state,login,errors}=await openCandidate(t,surface);
    const owned=Array.from({length:500},(_,i)=>card('qc_'+i.toString(16).padStart(12,'0'),'T1',wallet,{tradable:i%2===0}));
    state.cards=owned;
    await login();
    await page.locator('header nav a[href="#/rewards"]').click();
    const tile=page.locator('.member-tier[data-tier=T1]');
    const details=async(n,a,b)=>{
      await page.locator('.member-tier[aria-label="T1 · Owned × '+n+'"]').waitFor();
      await tile.click();
      const rows=page.locator('dialog.workbench .bill-row strong');
      assert.deepEqual((await rows.allTextContents()).slice(0,2),[String(a),String(b)]);
      await page.keyboard.press('Escape');
    };
    await details(500,250,250);
    state.cards=[owned[1],card('qc_ffffffffffff','T1',seller)];
    await page.locator('.refresh-vault').click();
    await page.locator('.tx-status').filter({hasText:'Sync failed'}).waitFor();
    await details(500,250,250);
    state.cards=[owned[1]];
    await page.locator('.refresh-vault').click();
    await details(1,0,1);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

for(const surface of ['mini','web'])test(surface+' · Crystal tiles share a compact print, reveal a full-resolution lens on demand and release it on close',async t=>{
  const {page,state,login,errors}=await openCandidate(t,surface,{motion:'no-preference'});
  await login();
  await page.evaluate(()=>location.hash='/rewards');
  await page.locator('.member-tier:enabled').first().waitFor();
  const cards=page.locator('.member-tier .pass');
  assert.equal(await cards.count(),5);
  assert.equal(await cards.locator('canvas').count(),0);
  await page.waitForFunction(()=>document.querySelectorAll('.member-tier .emblem[data-print]').length===5);
  const info=await cards.evaluateAll(nodes=>nodes.map(el=>{
    const image=el.querySelector('.emblem');
    return [el.querySelector('.pass-tier').textContent,image.dataset.print,image.style.getPropertyValue('--card-print')];
  }));
  assert.equal(new Set(info.map(a=>a[2])).size,5);
  for(const [i,[grade,width,image]] of info.entries()){
    assert.equal(grade,'T'+(i+1));
    assert.equal(width,'144');
    assert.match(image,/^url\("blob:/);
  }
  for(const tier of [5,4,3,2,1]){
    await page.locator('.member-tier[data-tier=T'+tier+']').click();
    const face=page.locator('.detail-face .pass');
    await face.locator('canvas').waitFor();
    const detail=face.locator('.emblem[data-print="432"]');
    await detail.waitFor();
    const ink=await detail.evaluate(el=>el.style.getPropertyValue('--card-print'));
    assert.match(ink,/^url\("blob:/);
    assert.notEqual(ink,info[tier-1][2]);
    assert.equal(await face.locator('canvas').count(),1);
    const label=(10**(tier+1)).toLocaleString('en-US')+' A9';
    assert.equal(await face.locator('b').innerText(),label);
    await face.evaluate(el=>{window.currentLens=el.querySelector('canvas')});
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!currentLens.isConnected && !currentLens.width);
  }
  assert.equal(await page.evaluate(()=>performance.getEntriesByType('resource').filter(e=>
    /\/foil\/(deal|rare|crystal)/.test(e.name)).length),0);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.locator('.member-tier[data-tier=T5]').click();
  await page.locator('.detail-face .pass').waitFor();
  assert.equal(await page.locator('.detail-face canvas').count(),0);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});
