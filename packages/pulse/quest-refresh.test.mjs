import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {openCandidate} from './candidate-fixture.mjs';
import './js/route-metadata.js';

test('historical links preserve deep links, query overrides and Telegram launch privacy',()=>{
  const {matchRouteMeta:match,resolveRouteAlias:alias,ROUTE_ALIASES,ROUTE_META}=globalThis.__A9_ROUTE_METADATA__;
  for (const [from,spec] of Object.entries(ROUTE_ALIASES)) {
    assert.ok(Object.isFrozen(spec));
    assert.ok(Object.isFrozen(ROUTE_META[spec.target]));
    assert.equal(match('#'+from).route,ROUTE_META[spec.target]);
    assert.equal(alias('#'+from).target,spec.target);
    assert.equal(alias('#'+spec.target),null);
  }
  assert.equal(match('#/gallery/42').route.path,'/profile');
  assert.equal(match('#/market/history/42').param,'42');
  assert.equal(match('#/ledger?type=other').query.type,'other');
  assert.equal(alias('#/warmup/rank?tab=1&tab=2#test').to,'#/round?stage=warmup&tab=2#test');
  assert.equal(alias('#/risk/matrix').to,'#/rules#matrix');
  assert.equal(match('constructor').route.path,'/404');
  assert.equal(alias('__proto__'),null);
  assert.deepEqual(match('#tgWebAppData=private&tgWebAppVersion=1'),match('#/round'));
});

for (const surface of ['web','mini']) test(surface+' · verified totals keep Quest focus and cards, Details reads current values',async t=>{
  const {page,origin,state,errors}=await openCandidate(t,surface,{deferNavigation:true});
  await page.goto(origin+'/#/round');
  const guide=page.locator('#app [data-action=guide]');
  await guide.focus();
  const card=await page.locator('.fan .pass').first().elementHandle();
  const refresh=()=>page.evaluate(()=>window.dispatchEvent(new Event('online')));
  const round=state.rounds.at(-1);
  // Advance the visible timer as a deterministic signal that this poll was applied.
  round.stakeCloseAt+=60;
  round.observationStart+=60;
  round.secondsRemaining+=60;
  round.totalAcceptedStakeRaw='123000000000';
  state.config.poolState.poolRemainingRaw='987000000000';
  await refresh();
  await page.waitForFunction(()=>document.querySelector('#timer')?.textContent>'00:05:30');
  assert.ok(await card.evaluate(node=>node.isConnected));
  assert.ok(await guide.evaluate(node=>node===document.activeElement));
  await page.locator('[data-action=round-info]').click();
  const facts=await page.locator('.quest-facts').innerText();
  assert.match(facts,/123 A9/);
  assert.match(facts,/987 A9/);
  await page.keyboard.press('Escape');
  round.targetPriceUsdE8='185600';
  await refresh();
  await page.locator('.scale-values b:visible,.phone-goal strong:visible').filter({hasText:'$0.001856'}).waitFor();
  assert.equal(await card.evaluate(node=>node.isConnected),false);
  round.chainReadStale=true;
  await refresh();
  await page.locator('.quest-notice').waitFor();
  assert.equal(await guide.count(),0);
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors,[]);
});

const {chromium,webkit}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
for (const [engine,surface] of [[chromium,'web'],[webkit,'mini']]) {
  test(engine.name()+' · reduced motion has no active animation, delay or transition events',async t=>{
    const {page,origin,state,errors}=await openCandidate(t,surface,{engine,deferNavigation:true,motion:'reduce'});
    await page.addInitScript(()=>{
      window.motionEvents=[];
      for (const name of ['animationstart','animationend','transitionrun','transitionstart','transitionend'])
        document.addEventListener(name,event=>motionEvents.push(event.type),true);
    });
    await page.goto(origin+'/#/round');
    await page.locator('[data-action=guide]').waitFor();
    const observations=await page.evaluate(async()=>{
      const errors=[];
      async function check() {
        await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
        for (const node of document.querySelectorAll('.fan .pass,.quest-entry .btn,#header .circle,#modal,.start-guide button')) {
          for (const part of [null,'::before','::after']) {
            const css=getComputedStyle(node,part);
            if (css.animationName!=='none' || ['animationDelay','animationDuration','transitionDelay','transitionDuration']
              .some(key=>css[key]!=='0s')) errors.push([node.className,part,css.animation,css.transition]);
          }
        }
        if (document.getAnimations().length) errors.push('active animation');
      }
      await check();
      document.querySelector('[data-action=theme]').click();
      document.querySelector('[data-action=guide]').click();
      await check();
      document.querySelector('[data-guide="1"]').click();
      await check();
      return [...motionEvents,...errors];
    });
    assert.deepEqual(observations,[]);
    assert.ok(await page.locator('article[aria-labelledby=guide-pool]').isVisible());
    assert.deepEqual(errors,[]);
    assert.deepEqual(state.submissions,[]);
  });
}
