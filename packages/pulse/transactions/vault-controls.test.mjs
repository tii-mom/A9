import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate} from '../candidate-fixture.mjs';

test('Vault copy feedback stays in place and keeps keyboard focus on success and fallback failure',async t=>{
  const {page,login,state,errors}=await openCandidate(t,'mini');
  await login();
  await page.evaluate(()=>{
    window.copies=[];
    Object.defineProperty(navigator,'clipboard',{value:{
      async writeText(text){
        copies.push(text);
        if(copies.length>1)throw Error('Permission denied');
      }
    }});
    document.execCommand=()=>false;
    location.hash='/rewards';
  });
  const slots=()=>page.locator('.wallet-line button').evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().toJSON()));
  await page.locator('.member-amount').waitFor();
  const before=await slots();
  for(const [name,status] of [['address','Copied'],['invite-code','Copy failed']]){
    const chip=page.locator('.wallet-line .'+name);
    await chip.focus();
    await page.keyboard.press('Enter');
    await chip.evaluate(n=>n.click());
    await page.locator('.wallet-line .'+name+'[aria-label="'+status+'"]').waitFor();
    assert.equal(await chip.evaluate(n=>document.activeElement===n),true);
    assert.deepEqual(await slots(),before);
  }
  assert.deepEqual(await page.evaluate(()=>window.copies),await page.locator('.wallet-line [data-copy-ref]').evaluateAll(nodes=>nodes.map(n=>n.dataset.copyRef)));
  await page.locator('.wallet-line [aria-disabled=true]').first().waitFor({state:'detached'});
  assert.equal(await page.locator('.wallet-line [data-feedback],.wallet-line .copy-failed').count(),0);
  assert.deepEqual(state.signingActions,[]);
  assert.deepEqual(errors,[]);
});

test('Vault keeps the active help and tier controls mounted through delayed private updates',async t=>{
  const {page,login,state,errors}=await openCandidate(t,'web',{viewport:{width:390,height:844}});
  await login();
  await page.evaluate(()=>location.hash='/rewards');
  const tile=page.locator('.member-tier[data-tier=T1]');
  await page.locator('.member-tier[data-tier=T1]:enabled').waitFor();
  await page.locator('.member-wallet.syncing').waitFor({state:'detached'});
  const balance=Promise.withResolvers(),inventory=Promise.withResolvers();
  state.balanceGate=balance.promise;
  await page.route('**/api/cards/mine*',async route=>{await inventory.promise;await route.fallback()},{times:1});
  state.cards=state.cards.filter(c=>c.tier!=='T1');
  state.balance='2345678912345';
  const refresh=page.locator('.refresh-vault');
  await refresh.click();
  assert.equal(await refresh.getAttribute('aria-busy'),'true');
  const help=page.locator('.unlock-help');
  await help.focus();
  balance.resolve();
  await page.locator('.member-amount[title="2,345.678912345 A9"]').waitFor();
  assert.equal(await help.evaluate(n=>n===document.activeElement),true);
  await tile.focus();
  inventory.resolve();
  await page.locator('.member-tier[aria-label="T1 · None"]').waitFor();
  assert.equal(await tile.evaluate(n=>n===document.activeElement),true);
  await page.keyboard.press('Enter');
  const rows=page.locator('dialog.workbench .bill-row strong');
  await rows.first().waitFor();
  assert.deepEqual((await rows.allTextContents()).slice(0,2),['0','0']);
  await page.keyboard.press('Escape');
  await page.locator('.member-wallet .privacy').click();
  assert.equal(await page.locator('.member-locked strong[title],.member-amount[title],.gram[title]').count(),0);
  assert.equal(await refresh.getAttribute('aria-busy'),null);
  assert.deepEqual(state.signingActions,[]);
  assert.deepEqual(errors,[]);
});
