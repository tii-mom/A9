import assert from 'node:assert/strict';
import test from 'node:test';
import {openCandidate} from '../candidate-fixture.mjs';
import {pricePanel} from './dashboard.js';

test('quest reports cumulative hits without inventing a result for a pending or aborted round',()=>{
  const panel=(state,qualifiedCandles)=>pricePanel(zh=>zh,{roundId:1,state,qualifiedCandles});
  for(const [state,n] of [['OBSERVING',0],['OBSERVING',8],['FAILED_PERMANENT',7],['SUCCEEDED',12]]){
    const html=panel(state,n);
    assert.equal((html.match(/class="hit"/g)||[]).length,n);
    const track=html.match(/class="hour-track"[^>]*>(.*?)<\/div>/)[1];
    assert.equal(track.match(/<\/i>/g).length,12);
    assert.ok(html.includes('累计达标 '+n));
    assert.match(html,/A9 开轮价/);
    assert.match(html,/aria-label="12 小时中至少 8 小时达标即可通关">12 小时中至少 8 小时达标</);
    assert.doesNotMatch(html,/已通关/);
  }
  for(const n of [null,undefined,-1,13,1.5,'3']){
    assert.match(panel('OBSERVING',n),/待确认/);
    assert.doesNotMatch(panel('OBSERVING',n),/累计达标|class="hit"/);
  }
  for(const state of ['UNOPENED','STAKING_OPEN','TECHNICAL_ABORTED']){
    assert.doesNotMatch(panel(state,0),/累计达标|class="hit"/);
  }
});

test('small screens keep the full opening price and aggregate score in both quest views',async t=>{
  const {page,state,origin,errors}=await openCandidate(t,'mini',{deferNavigation:true,viewport:{width:320,height:568}});
  const round=state.rounds.at(-1);
  const close=round.updatedAt/1000-5*3600;
  Object.assign(round,{state:'OBSERVING',stakeOpenAt:close-86400,stakeCloseAt:close,observationStart:close,
    secondsRemaining:state.config.observationSeconds-5*3600,candlesSeen:5,qualifiedCandles:3,
    priceUsdE8:'123456789000001',targetPriceUsdE8:'185185183500001'});
  await page.goto(origin+'/?lang=en&theme=light#/round');
  const summary=page.locator('.quest-scale .phone-goal');
  await summary.waitFor();
  await page.evaluate(()=>document.fonts.ready);
  assert.match(await summary.innerText(),/A9 target[\s\S]*Open[\s\S]*No live quote[\s\S]*Hits 3[\s\S]*8 hourly averages on target in 12 hours/);
  const prices=['$1,234,567.89000001','$1,851,851.83500001'];
  const exactLines=async nodes=>nodes.evaluateAll(elements=>elements.map(el=>{
    const match=/\$[\d,.]+/.exec(el.textContent);
    const range=document.createRange();
    range.setStart(el.firstChild,match.index);
    range.setEnd(el.firstChild,match.index+match[0].length);
    return [match[0],range.getClientRects().length];
  }));
  // The phone summary leads with the target, while Prices leads with the opening value.
  assert.deepEqual(await exactLines(summary.locator('strong, small:first-of-type')),[[prices[1],1],[prices[0],1]]);
  assert.ok(await summary.evaluate(el=>el.scrollHeight<=el.clientHeight && el.scrollWidth<=el.clientWidth));
  const scale=page.locator('.quest-scale .target-scale');
  assert.equal(await scale.isVisible(),false);
  await page.locator('[data-action=expand-price]').click();
  const detail=page.locator('dialog[open] .target-scale');
  await detail.waitFor();
  for(const card of [scale,detail]){
    assert.equal(await card.locator('.hour-track i').count(),12);
    assert.equal(await card.locator('.hit').count(),3);
    assert.match(await card.innerText(),/A9 opening price[\s\S]*Hits 3[\s\S]*Pass 8 of 12 hours/);
    assert.deepEqual(await card.locator('.scale-values :is(strong,b)').allTextContents(),prices);
  }
  assert.deepEqual(await exactLines(detail.locator('.scale-values :is(strong,b)')),prices.map(price=>[price,1]));
  assert.ok(await detail.evaluate(el=>el.scrollHeight<=el.clientHeight && el.scrollWidth<=el.clientWidth));
  assert.deepEqual(errors,[]);
});
