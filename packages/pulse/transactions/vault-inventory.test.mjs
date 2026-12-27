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
