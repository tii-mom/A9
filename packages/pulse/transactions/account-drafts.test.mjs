import assert from 'node:assert/strict';
import test from 'node:test';
import {openCandidate} from '../candidate-fixture.mjs';

for (const surface of ['web','mini']) test(surface+' · language changes keep the selected serial and its price, never sign or join', async t=>{
  const {page,login,state,errors}=await openCandidate(t,surface,{viewport:{width:375,height:740},channels:{web:true,mini:true}});
  await login();
  const route=hash=>page.evaluate(h=>location.hash=h,hash);
  await route('#/market?tab=trade&view=sell');
  const card=page.locator('select[data-draft="sale-card:T1"]');
  await card.waitFor();
  const id=await card.locator('option').last().getAttribute('value');
  const input=page.locator('.sale-card').filter({has:card}).locator('input[data-draft]');
  await card.selectOption(id);
  await input.fill('37.000000001');
  await page.locator('[data-action=language]').click();
  await page.waitForFunction(id=>document.querySelector('select[data-draft="sale-card:T1"]')?.value===id,id);
  assert.equal(await input.inputValue(),'37.000000001');
  assert.ok((await input.getAttribute('data-draft')).includes(id));
  await route('#/team');
  await page.locator('.squad-jump').click();
  assert.equal(await page.evaluate(()=>document.activeElement.name),'teamId');
  assert.ok(!state.requests.some(({path})=>path==='/api/team/join'||path==='/api/wallet/signing-review'));
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors,[]);
});
