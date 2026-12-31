import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ALL_CHEST_CATALOG,BLIND_CHEST_CATALOG} from '../../backend/src/chest-engine.mjs';
import {QUEST_CARD_TIERS,CHEST_REFERRAL_CARD_REWARDS} from '../../backend/src/quest-card-engine.mjs';
import {boxOffer,outcomes} from './js/box-offer.js';
import {raw} from './js/money.js';
import {openCandidate} from './candidate-fixture.mjs';
import {transactions} from './transactions.mjs';

const zh=text=>text;
const skus=Object.values(BLIND_CHEST_CATALOG);
const legacySkus=Object.values(ALL_CHEST_CATALOG).filter(s=>!skus.includes(s));
const prism=skus.at(-1);

test('realm odds compare only the same-price verified fixed offer',()=>{
  const prior=legacySkus.find(s=>s.priceNano===prism.priceNano && s.chestRewardVersion==='fixed-2x-v1');
  const odds=outcomes(prism,zh,legacySkus);
  assert.ok(odds.includes('以下不是保底'));
  assert.ok(odds.includes(raw(prior.baseA9Raw)+' A9'));
  assert.match(odds,/按选用卡片的面额锁仓/);
  for (const patch of [{priceNano:'1'},{baseA9Raw:'0'},{cardQuotaA9Raw:'1'},
      {guaranteedCardsEn:'T5'},{guaranteedCardsZh:'<b>wrong</b>'},{maxBoostA9Raw:'1'}]) {
    assert.doesNotMatch(outcomes(prism,zh,[{...prior,...patch}]),/blind-change|wrong/);
  }
  assert.match(outcomes(prism,zh),/旧版奖励不作为本次保底/);
});

test('fusion example tracks its card combination and supplied fees',()=>{
  const sku=structuredClone(prism);
  const example=sku.blindRewards.find(r=>r.cards.some(c=>c.tier==='T3' && c.count===9));
  const tiers=structuredClone(QUEST_CARD_TIERS);
  tiers.T3.fusionFeeA9Raw='90000000000';
  example.weightBps=1550;
  const amount=raw(BigInt(tiers.T2.fusionFeeA9Raw)+BigInt(tiers.T3.fusionFeeA9Raw));
  assert.match(boxOffer(sku,zh,tiers),/以 15\.5% 这组为例/);
  assert.ok(boxOffer(sku,zh,tiers).includes('共需 '+amount+' A9'));
  example.cards=[];
  assert.doesNotMatch(boxOffer(sku,zh,tiers),/这组为例/);
});

test('realm overview, keyboard quantity and direct payment summary stay in sync without placing an order',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'a9-realm-ux-'));
  const source=join(dir,'web');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await transactions({surface:'web',direct:true,out:source});
  const {page,state,origin,errors}=await openCandidate(t,'web',{
    source,viewport:{width:320,height:568},deferNavigation:true,channels:{web:true,mini:true},
  });
  state.config.chestMall={enabled:true,skus:[],realmSkus:skus,legacySkus,chestRewardVersion:prism.chestRewardVersion,
    feePerOrder:true,storeInVault:true,maxQuantity:10};
  state.config.presaleHotWallet.allowedSkus=skus.map(s=>s.skuId);
  state.config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
  await page.goto(origin+'/?lang=en&theme=dark#/market');
  await page.locator('[data-chest="'+prism.skuId+'"]').click();
  const preset=page.locator('.box-pick [aria-pressed]').nth(1);
  await preset.click();
  await preset.press('ArrowRight');
  const total=raw(6n*BigInt(prism.priceNano)+BigInt(prism.deliveryFeeNano))+' GRAM';
  const overview=page.locator('#bo-buy');
  assert.equal(await overview.locator('output').innerText(),'6');
  assert.ok((await overview.locator('.primary').innerText()).includes(total));
  for(const key of ['odds','invite','bill']) {
    await page.locator('#bo-tab-'+key).click();
    assert.equal(await page.getByRole('tabpanel').count(),1);
    assert.equal(await overview.isVisible(),false);
    assert.equal(await overview.evaluate(p=>{
      p.querySelector('.primary').focus();
      return p.contains(document.activeElement);
    }),false);
    assert.equal(await page.locator('#modal').evaluate(m=>m.scrollWidth<=m.clientWidth+1),true);
  }
  assert.equal(await page.locator('.bo-due b').innerText(),total);
  await page.locator('.bo-back').click();
  assert.equal(await overview.locator('output').innerText(),'6');
  await preset.press('End');
  assert.equal(await overview.locator('output').innerText(),'10');
  await preset.press('Home');
  assert.equal(await overview.locator('output').innerText(),'1');
  await page.setViewportSize({width:568,height:320});
  assert.equal(await page.locator('#bo-odds').evaluate(e=>e.getClientRects().length),0,
    'a short screen must not reserve checkout space for inactive odds');
  await overview.locator('.primary').scrollIntoViewIfNeeded();
  await overview.locator('.primary').click({trial:true,timeout:2500});
  await page.setViewportSize({width:320,height:568});
  assert.equal(await overview.locator('output').innerText(),'1');
  assert.equal(state.requests.some(r=>r.method==='POST'),false);
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors,[]);
});
