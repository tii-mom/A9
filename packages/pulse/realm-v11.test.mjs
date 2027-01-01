import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate} from './candidate-fixture.mjs';
import {REALM_S53_CATALOG,ALL_CHEST_CATALOG} from '../../backend/src/chest-engine.mjs';
import {CHEST_REFERRAL_CARD_REWARDS} from '../../backend/src/quest-card-engine.mjs';
import {chestLink,readChestLaunch} from './transactions/launch.js';
import {posterOffer} from './transactions/poster.js';
import {raw} from './js/money.js';
import {realmIndex} from './js/realm-art.js';
import {orderSku} from './js/blind-box.js';

const skus=Object.values(REALM_S53_CATALOG);
for(const surface of ['web','mini'])test('V11 '+surface+' 25 rows, fees, old receipt lookup, imagery and share targets',async t=>{
 const {page,state,origin,login,errors}=await openCandidate(t,surface,{
   viewport:surface==='web'?{width:1280,height:900}:{width:320,height:568},
   deferNavigation:true,channels:{mini:true,web:true}
 });
 const {config}=state;
 const archived=Object.values(ALL_CHEST_CATALOG).filter(s=>!skus.includes(s));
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
   await modal.locator('.box-pick').getByRole('button',{name:'10',exact:true}).click();
   assert.ok((await modal.innerText()).includes(raw(BigInt(s.priceNano)*10n+60000000n)));
   await modal.locator('#bo-tab-odds').click();
   const rows=modal.locator('.blind-odds tbody tr');
   const tiers=await modal.locator('.blind-odds thead .realm-tier').allTextContents();
   assert.equal(await rows.count(),s.blindRewards.length);
   for(const [j,r] of s.blindRewards.entries())assert.deepEqual(await rows.nth(j).locator('td').allTextContents(),
     [r.weightBps/100+'%',raw(r.a9Raw),...tiers.map(tier=>String(r.cards.find(c=>c.tier===tier)?.count??'–'))]);
   assert(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
   if(process.env.A9_REALM_PROOF && i===2)await page.screenshot({path:process.env.A9_REALM_PROOF+'/'+surface+'.png'});
   await page.keyboard.press('Escape');
 }
 assert.deepEqual(errors,[]);
});
