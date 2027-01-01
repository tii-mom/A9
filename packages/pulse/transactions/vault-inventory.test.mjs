import test from 'node:test';
import assert from 'node:assert/strict';
import {vaultInventory, newbieOffer, inventoryTiles} from './panels.js';
import {openCandidate, card, wallet, seller} from '../candidate-fixture.mjs';

test('Vault retains five detail counts, keeps server totals independent and leaves the shared response intact',()=>{
  const cards=Object.freeze(Array.from({length:4000},(_,i)=>Object.freeze({
    tier:['T1','T2','T3','T4','T5','constructor',null][i%7],
    tradable:[true,false,1,null][i%4],status:i%3?'OWNED':'LISTED',
  })));
  const mine=Object.freeze({cards,summaryByTier:{T1:{owned:99}},newbieClaimed:false,
    newbieQuota:{perUserCount:20,claimable:true},pendingStakeIntents:[{}]});
  const saved=vaultInventory(mine);
  assert.equal(saved.breakdown.size,5);
  assert.equal('cards' in saved || 'pendingStakeIntents' in saved,false);
  assert.equal(newbieOffer(saved),20);
  assert.equal(inventoryTiles(zh=>zh,saved.summaryByTier),inventoryTiles(zh=>zh,mine.summaryByTier));
  for(const [tier,counts] of saved.breakdown){
    const owned=cards.filter(c=>c.status==='OWNED' && c.tier===tier);
    assert.deepEqual(counts,{tradable:owned.filter(c=>c.tradable===true).length,bound:owned.filter(c=>c.tradable===false).length});
  }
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
  const info=await cards.evaluateAll(nodes=>nodes.map(el=>{
    const image=getComputedStyle(el.querySelector('.emblem'));
    return [el.querySelector('.pass-tier').textContent,image.backgroundImage,image.backgroundPosition];
  }));
  assert.equal(new Set(info.map(a=>a[2])).size,5);
  const prints=await page.locator('script[data-art][data-rare]').evaluate(el=>
    [el.dataset.art,el.dataset.rare].map(path=>new URL(path,document.baseURI).href));
  assert.match(prints[0],/\/foil\/deal\.webp\?v=[a-f0-9]{16}$/);
  assert.match(prints[1],/\/foil\/rare\.webp\?v=[a-f0-9]{16}$/);
  const artwork=css=>[...css.matchAll(/url\("([^"]+)"\)/g)].map(match=>match[1]);
  const compact=artwork(info[3][1]);
  assert.equal(compact.length,2);
  assert.match(compact[0],/\/foil\/rare-2x\.avif\?v=[a-f0-9]{16}$/);
  assert.match(compact[1],/\/foil\/rare-2x\.webp\?v=[a-f0-9]{16}$/);
  for(const [i,[grade,image]] of info.entries()){
    assert.equal(grade,'T'+(i+1));
    assert.deepEqual(artwork(image),i>=3?compact:[prints[0]]);
  }
  for(const tier of [5,4,3,2,1]){
    await page.locator('.member-tier[data-tier=T'+tier+']').click();
    const face=page.locator('.detail-face .pass');
    await face.locator('canvas').waitFor();
    const detail=await face.locator('.emblem').evaluate(el=>getComputedStyle(el).backgroundImage);
    if(tier>=4){
      assert.equal(artwork(detail).length,1);
      const url=new URL(artwork(detail)[0]);
      assert.equal(url.pathname,'/foil/rare-t'+tier+'.webp');
      assert.match(url.search,/^\?v=[a-f0-9]{16}$/);
    }else assert.deepEqual(artwork(detail),[prints[0]]);
    assert.equal(await face.locator('canvas').count(),1);
    const label=(10**(tier+1)).toLocaleString('en-US')+' A9';
    assert.equal(await face.locator('b').innerText(),label);
    await face.evaluate(el=>{window.currentLens=el.querySelector('canvas')});
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!currentLens.isConnected && !currentLens.width);
  }
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.locator('.member-tier[data-tier=T5]').click();
  await page.locator('.detail-face .pass').waitFor();
  assert.equal(await page.locator('.detail-face canvas').count(),0);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});
