import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate, card, seller, wallet} from '../candidate-fixture.mjs';

test('stake slots preserve the inventory order and release only the right cards on a change', async t=>{
  const {page,state,login,errors,button}=await openCandidate(t,'web');
  const owned=Array.from({length:500},(_,i)=>card('qc_'+i.toString(16).padStart(12,'0'),i===499?'T2':'T1',wallet,
    i===0 || i===250 ? {sourceKind:'NEWBIE_FREE',tradable:false}:{}));
  state.cards=[card('qc_111111111111','T1',seller),...owned,card('qc_222222222222','T1',wallet,{status:'LISTED'})];
  await login();
  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').click();
  const slots=page.locator('.stake-slot select');
  await slots.first().waitFor();
  const values=owned.map(c=>c.cardId);
  assert.deepEqual(await slots.evaluateAll(nodes=>nodes.map(s=>Array.from(s.options,o=>o.value))),
    Array.from({length:3},()=>['',...values]));
  const disabled=()=>slots.evaluateAll(nodes=>nodes.map(s=>Array.from(s.querySelectorAll(':disabled'),o=>o.value)));
  const review=button('Review stake');
  assert.ok(await review.isDisabled());
  const first=values[0],other=values[250],last=values.at(-1);
  await slots.nth(2).selectOption(last);
  await slots.first().selectOption(other);
  assert.deepEqual(await disabled(),[[first,last],[first,other,last],[first,other]]);
  assert.ok(await review.isEnabled());
  await slots.nth(1).selectOption(values[1]);
  assert.ok(await review.isDisabled());
  assert.match(await page.locator('.stake-gap').innerText(),/Short by 100 A9/);
  await slots.first().selectOption('');
  assert.deepEqual(await disabled(),[[values[1],last],[last],[values[1]]]);
  assert.ok(await review.isEnabled());
  await slots.nth(2).selectOption(first);
  assert.deepEqual(await disabled(),[[first,values[1],other],[first,other],[values[1],other]]);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});

test('a repeated eligible card blocks staking until the inventory is refreshed',async t=>{
  const {page,state,login,errors}=await openCandidate(t,'web');
  const first=card('qc_111111111111','T1',wallet);
  state.cards=[first,{...first,tier:'T2',faceValueRaw:'1000000000000'}];
  await login();
  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').click();
  await page.getByText('Duplicate card records. Refresh and try again.').waitFor();
  assert.equal(await page.locator('.stake-slot select').count(),0);
  state.cards=[first];
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await page.locator('.stake-slot select').first().waitFor();
  assert.equal(await page.locator('.stake-slot select').count(),3);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});
