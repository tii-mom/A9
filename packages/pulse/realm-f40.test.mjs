import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate} from './candidate-fixture.mjs';
import {POOL_CATALOG,ALL_CHEST_CATALOG} from '../../backend/src/chest-engine.mjs';
import {CHEST_REFERRAL_CARD_REWARDS} from '../../backend/src/quest-card-engine.mjs';
import {chestLink,readChestLaunch} from './transactions/launch.js';
import {posterOffer} from './transactions/poster.js';
import {raw} from './js/money.js';
import {realmIndex} from './js/realm-art.js';
import {orderSku} from './js/blind-box.js';

const skus=Object.values(POOL_CATALOG).map(s=>({...s,pool:{total:s.lots,remaining:s.lots,pending:0,active:true,available:s.lots,
 revision:0,counts:s.blindRewards.map(r=>r.weightBps*s.lots/10000)}}));
for(const surface of ['web','mini'])test('F40 '+surface+' 34 rows, fees, old receipt lookup, imagery and share targets',async t=>{
 const {page,state,origin,login,errors}=await openCandidate(t,surface,{
   viewport:surface==='web'?{width:1280,height:900}:{width:320,height:568},
   deferNavigation:true,channels:{mini:true,web:true}
 });
 const {config}=state;
 const archived=Object.values(ALL_CHEST_CATALOG).filter(s=>!POOL_CATALOG[s.skuId]);
 config.chestMall={enabled:true,skus:[],realmSkus:skus,legacySkus:archived,chestRewardVersion:'blind-box-v3',
   storeInVault:true,feePerOrder:true,maxQuantity:10};
 config.presaleHotWallet.allowedSkus=skus.map(s=>s.skuId);
 config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
 for(const s of archived)assert.equal(orderSku(config,s.skuId),s);
 await page.goto(origin+'/?lang='+(surface==='mini'?'en':'zh')+'&theme=dark#/market');
 await login();
 await page.locator('[data-chest]').first().waitFor();
 assert.equal(await page.locator('[data-chest]').count(),4);
 for(const [i,s] of skus.entries()){
   const card=page.locator('[data-chest='+s.skuId+']');
   for(const value of [s.priceGram,raw(s.baseA9Raw),raw(s.maxA9Raw)])assert((await card.innerText()).includes(value));
   assert.equal(realmIndex(s.skuId),i);
   assert.equal(await card.locator('.m-chest-art').getAttribute('data-realm'),String(i));
   const link=new URL(chestLink({surface,code:'cand01',skuId:s.skuId}));
   const hash=surface==='web'?link.hash:'#tgWebAppStartParam='+link.searchParams.get('startapp');
   assert.equal(readChestLaunch({hash}).skuId,s.skuId);
   assert.equal(posterOffer(zh=>zh,s).amount.text,raw(s.baseA9Raw)+' – '+raw(s.maxA9Raw));
   await card.click();
   const modal=page.locator('#modal[open]');
   assert.match(await modal.innerText(),/第二期起仅含冲关卡|Later editions contain cards only/);
   await modal.locator('.box-pick').getByRole('button',{name:'10',exact:true}).click();
   assert.ok((await modal.innerText()).includes(raw(BigInt(s.priceNano)*10n+60000000n)));
   await modal.locator('#bo-tab-odds').click();
   const rows=modal.locator('.blind-odds tbody tr');
   const tiers=await modal.locator('.blind-odds thead .realm-tier').allTextContents();
   assert.equal(await rows.count(),s.blindRewards.length);
   for(const [j,r] of s.blindRewards.entries())assert.deepEqual(await rows.nth(j).locator('td').allTextContents(),
     [r.weightBps/100+'%'+s.pool.counts[j]+(surface==='mini'?' left':' 份'),raw(r.a9Raw),...tiers.map(tier=>String(r.cards.find(c=>c.tier===tier)?.count??'–'))]);
   assert(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
   if(process.env.A9_REALM_PROOF && i===2)await page.screenshot({path:process.env.A9_REALM_PROOF+'/f40-'+surface+'.png'});
   await page.keyboard.press('Escape');
 }
 assert.deepEqual(errors,[]);
});
test('F40 remaining odds, quantity ceiling, sold-out and temporary unavailability',async t=>{
 const {page,state,origin,login,errors}=await openCandidate(t,'web',{deferNavigation:true,channels:{web:true}});
 const {config}=state;
 const items=structuredClone(skus);
 for(const [i,s] of items.entries()){
  const counts=s.pool.counts.map((_,k)=>i===0&&k<2?k+1:0);
  s.pool={...s.pool,remaining:i===0?3:0,pending:i===0?1:0,available:i===0?2:0,revision:s.lots-(i===0?3:0),counts};
 }
 items[2].pool=null;
 config.chestMall={enabled:true,skus:[],realmSkus:items,legacySkus:[],chestRewardVersion:'blind-box-v3',storeInVault:true,feePerOrder:true,maxQuantity:10};
 config.presaleHotWallet.allowedSkus=items.map(s=>s.skuId);
 config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
 await page.goto(origin+'/?lang=zh&theme=dark#/market');await login();
 const modal=page.locator('#modal[open]');
 await page.locator('[data-chest]').nth(0).click();
 assert.match(await modal.innerText(),/可订 2 \/ 20200/);
 assert.match(await modal.innerText(),/下单锁定概率/);
 assert.ok(await modal.locator('.box-pick').getByRole('button',{name:'10',exact:true}).isDisabled());
 await modal.locator('#bo-tab-odds').click();
 assert.match(await modal.innerText(),/33.3333%/);assert.match(await modal.innerText(),/66.6667%/);
 await page.keyboard.press('Escape');
 for(const [i,msg] of [[1,/已售罄/],[2,/暂未开放/]]){
  await page.locator('[data-chest]').nth(i).click();
  assert.match(await modal.innerText(),msg);
  assert.equal(await modal.locator('.box-pick').count(),0);
  await page.keyboard.press('Escape');
 }
 assert.deepEqual(errors,[]);
});

test('card-only approved edition never exposes the prior payment action',async()=>{
 const {periodOverview}=await import('./js/live-market.js');
 const offer={number:2,kind:'CARDS_ONLY',a9:0,digest:'d'.repeat(64),price:1990000000,available:2,units:3,
   feeNano:60000000,sku:skus[0].tier,cards:{T1:2}};
 const render=(x,lang=0)=>periodOverview(skus,[x],(...v)=>v[lang]);
 assert.match(render(offer),/仅含冲关卡，不含 A9/);
 assert.match(render(offer,1),/Cards only, no A9/);
 assert.match(render(offer),/T1 × 2/);
 assert.doesNotMatch(render(offer),/data-chest=|data-buy/);
 assert.match(render({...offer,a9:500}),/待核验/);
 const approved={...offer,checkout:true,batch:'batch_2',currentRound:11,recipient:'0:'+'a'.repeat(64),tier:'T1',gift:5};
 assert.match(render(approved),/data-card-sale/);
 assert.doesNotMatch(render({...approved,currentRound:10}),/data-card-sale/);
 const detail=periodOverview(skus,[approved],x=>x,true);
 assert.match(detail,/不含 A9/);assert.match(detail,/T1 × 2/);
 assert.doesNotMatch(detail,/data-card-sale|data-chest|保底|最高/);
});
test('strict round cap on phone keeps the full prize table visible, switches off ten-pack',async t=>{
 const {page,state,origin,login,errors}=await openCandidate(t,'web',{
  viewport:{width:375,height:760},deferNavigation:true,channels:{web:true}});
 const {config}=state,items=structuredClone(skus);
 items[3].pool.maxQuantity=8;
 config.chestMall={enabled:true,skus:[],realmSkus:items,legacySkus:[],chestRewardVersion:'blind-box-v3',storeInVault:true,feePerOrder:true,maxQuantity:10};
 config.presaleHotWallet.allowedSkus=items.map(s=>s.skuId);
 config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
 await page.goto(origin+'/?lang=zh&theme=dark#/market');await login();
 await page.locator('[data-chest]').nth(3).click();
 const modal=page.locator('#modal[open]');
 assert.match(await modal.innerText(),/本单最多 8/);
 assert.ok(await modal.locator('.box-pick').getByRole('button',{name:'10',exact:true}).isDisabled());
 if(process.env.A9_REALM_PROOF)await page.screenshot({path:process.env.A9_REALM_PROOF+'/limit.png'});
 await modal.locator('#bo-tab-odds').click();
 assert.equal(await modal.locator('.blind-odds tbody tr').count(),8);
 assert.match(await modal.innerText(),/下单锁定下表概率/);
 if(process.env.A9_REALM_PROOF)await page.screenshot({path:process.env.A9_REALM_PROOF+'/odds.png'});
 assert.deepEqual(errors,[]);
});
