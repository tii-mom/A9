import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate, card, seller, wallet} from '../candidate-fixture.mjs';

for (const surface of ['web','mini']) {
  test(surface+' · fusion exposes all IDs, preserves the chosen cards across disclosures and reviews them in inventory order',async t=>{
    const {page,state,login,errors,button}=await openCandidate(t,surface,{channels:{mini:surface==='mini'}});
    const cards=Array.from({length:500},(_,i)=>card('qc_'+i.toString(16).padStart(12,'0'),'T1'));
    state.cards=[card('qc_aaaaaaaaaaaa','T1',seller),card('qc_bbbbbbbbbbbb','T1',wallet,{status:'LISTED'}),
      card('qc_cccccccccccc','T1',wallet,{fusable:false}),...cards];
    await login();
    await page.evaluate(()=>location.hash='/market?tab=fusion');
    await button('Fuse now').click();
    const sheet=page.locator('.workbench');
    const summary=sheet.locator('summary');
    const review=button('Review fusion');
    const ids=cards.map(c=>c.cardId);
    assert.deepEqual(await sheet.locator('label').allTextContents(),ids);
    assert.equal(await sheet.locator('input').count(),10);
    assert.equal(await sheet.locator('input:checked').count(),10);
    assert.ok(await review.isEnabled());
    if (surface==='web') await summary.press('Enter');
    else await sheet.locator('details').evaluate(el=>el.open=true);
    const first=sheet.getByLabel(ids[0]);
    const last=sheet.getByLabel(ids.at(-1));
    await last.waitFor();
    assert.equal(await sheet.locator('input:disabled').count(),490);
    await first.uncheck();
    assert.ok(await review.isDisabled());
    assert.ok(await last.isEnabled());
    await last.check();
    assert.ok(await first.isDisabled());
    await summary.click();
    await summary.click();
    assert.equal(await sheet.locator('input').count(),cards.length);
    assert.ok(await last.isChecked());
    await summary.click();
    await review.click();
    const list=page.locator('.tx-dialog .review-cards');
    assert.equal(await list.evaluate(d=>d.open),false);
    const chosen=list.locator('li');
    assert.ok(await chosen.first().isHidden());
    await list.locator('summary').click();
    assert.ok(await chosen.last().isVisible());
    assert.deepEqual(await chosen.allInnerTexts(),[...ids.slice(1,10),ids.at(-1)]);
    assert.ok(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}
