import assert from 'node:assert/strict';
import test from 'node:test';
import {openCandidate} from './candidate-fixture.mjs';
import {guide,pricePanel} from './transactions/dashboard.js';

const en=(_,value)=>value;

test('round guide uses the configured starter count and never invents progress',t=>{
  globalThis.document={documentElement:{dataset:{theme:'dark'}}};
  t.after(()=>delete globalThis.document);
  const config={questCards:{enabled:true,newbieFreeCount:7}};
  assert.match(guide(en,config),/Claim 7 free T1 cards/);
  for(const count of [undefined,-1,0,'7',1.5,'<img src=x>']){
    config.questCards.newbieFreeCount=count;
    assert.doesNotMatch(guide(en,config),/Claim .* free T1 cards|<img src=x>/);
  }
  assert.match(guide(en),/Check starter cards in Vault/);
  const phone=(state,qualifiedCandles)=>pricePanel(en,{roundId:1,state,qualifiedCandles},true);
  for(const [state,hits] of [['STAKING_OPEN',0],['OBSERVING',null],['OBSERVING',13],['TECHNICAL_ABORTED',8]])
    assert.doesNotMatch(phone(state,hits),/--hits:/);
  for(const hits of [0,3,8,12])assert.ok(phone('OBSERVING',hits).includes('--hits:'+hits+'"'));
});

test('phone quest keeps the card fan and review button clear of clipping and navigation',async t=>{
  const {page,login,state,button,errors}=await openCandidate(t,'mini',{
    channels:{web:true,mini:true},viewport:{width:390,height:844}
  });
  await login();
  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').waitFor();
  await page.evaluate(()=>document.fonts.ready);
  for (const [width,height] of [[390,844],[430,932],[356,730]]){
    await page.setViewportSize({width,height});
    assert.equal(await page.locator('.quest-stage').evaluate(stage=>{
      const {left,right,top,bottom}=stage.getBoundingClientRect();
      const cards=Array.from(stage.querySelectorAll('.fan .pass'));
      return cards.length===3 && cards.every(card=>{
        const rect=card.getBoundingClientRect();
        return rect.left>=left && rect.right<=right && rect.top>=top && rect.bottom<=bottom;
      });
    }),true,'all three cards fit '+width);
  }
  await page.setViewportSize({width:568,height:320});
  await page.evaluate(()=>window.scrollTo(0,document.scrollingElement.scrollHeight));
  await page.locator('[data-action=guide]').click();
  await page.locator('.start-guide').waitFor();
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:356,height:730});
  await page.locator('[data-action=my-stakes]').click();
  await page.getByRole('combobox',{name:'Slot 1'}).selectOption('qc_000000000101');
  const review=button('Review stake');
  assert.equal(await review.isEnabled(),true);
  assert.match(await page.locator('.stake-picker .stake-total').innerText(),/1\/3[\s\S]*1,000 A9/);
  assert.equal(await review.evaluate(control=>{
    const rect=control.getBoundingClientRect();
    return rect.bottom<=document.querySelector('header nav').getBoundingClientRect().top &&
      control.contains(document.elementFromPoint(rect.x+rect.width/2,rect.bottom-2));
  }),true);
  await page.getByRole('combobox',{name:'Slot 2'}).selectOption('qc_000000000102');
  assert.equal(await review.isDisabled(),true);
  assert.match(await page.locator('.stake-gap[role=status]').innerText(),/Short by 900 A9/);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});

test('failed, aborted and unresolved stakes retain separate balances and no false reward or receipt',async t=>{
  const {page,login,state,button,errors}=await openCandidate(t,'web');
  const ticket=state.tickets[0];
  Object.assign(ticket,{roundState:'FAILED_PERMANENT',burnedPrincipalRaw:'50000000000',claimableRewardRaw:'0',
    claimablePrincipalRaw:'950000000000',claimableTotalRaw:'950000000000',actionableClaimRaw:'950000000000'});
  await login();
  await page.evaluate(()=>location.hash='/round?view=stakes');
  const record=page.locator('.stake-ticket');
  await record.waitFor();
  assert.match(await record.innerText(),/Failed[\s\S]*Principal lost[\s\S]*50 A9[\s\S]*Total available[\s\S]*950 A9/);
  assert.doesNotMatch(await record.innerText(),/unlock over time|delivered/i);
  await button('Claim unlocked A9').click();
  assert.match(await page.locator('.tx-review').innerText(),/950 A9[\s\S]*0.22 GRAM/);
  await page.keyboard.press('Escape');
  Object.assign(ticket,{roundState:'TECHNICAL_ABORTED',burnedPrincipalRaw:'0',claimablePrincipalRaw:'1000000000000',
    claimableTotalRaw:'1000000000000',actionableClaimRaw:'1000000000000'});
  await button('Refresh').click();
  await record.filter({hasText:'Aborted'}).waitFor();
  assert.equal(await button('Claim unlocked A9').count(),1);
  assert.doesNotMatch(await record.innerText(),/Principal lost|unlock over time|delivered/i);
  ticket.pending=true;
  await button('Refresh').click();
  await record.filter({hasText:'Waiting for confirmation'}).waitFor();
  assert.equal(await button('Claim unlocked A9').count(),0);
  state.tickets.push({...ticket,pending:false});
  await button('Refresh').click();
  await page.getByText('Some stake records conflict. Refresh to check them.').waitFor();
  assert.equal(await record.count(),0);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});
