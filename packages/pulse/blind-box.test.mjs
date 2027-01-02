// All browser requests are intercepted by the candidate fixture. An actual
// Worker + isolated SQLite run lives in blind-checkout.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {POOL_CATALOG,REALM_S53_CATALOG} from '../../backend/src/chest-engine.mjs';
import {BLIND_CHEST_CATALOG,ALL_CHEST_CATALOG,CHEST_MALL_CATALOG} from '../../backend/src/chest-engine.mjs';
import {CHEST_REFERRAL_CARD_REWARDS} from '../../backend/src/quest-card-engine.mjs';
import {fixture,payableOrder,openCandidate,wallet} from './candidate-fixture.mjs';
import {isBlind,cardValue,blindResult,tierOdds,blindLabel,orderSku} from './js/blind-box.js';
import {checkedBoxes,boxTotals} from './js/box-shelf.js';
import {blindRewardAt} from '../../backend/src/paid-chest-rewards.mjs';
import {checkoutPricing,verifyOrder,stockRejection,reviewOrder} from './transactions/checkout.js';
import {failureNotice} from './transactions/notices.js';
import {failureNotice as miniNotice} from './transactions/notices-mini.js';
import {deliveryState} from './transactions/delivery.js';
import {receiptSku,shareableSku} from './transactions/milestones.js';
import {chestLink,readChestLaunch} from './transactions/launch.js';
import {posterOffer} from './transactions/poster.js';
import {raw} from './js/money.js';

const skus=Object.values(BLIND_CHEST_CATALOG);
const retired=Object.values(ALL_CHEST_CATALOG).filter(s=>!skus.includes(s) && !Object.hasOwn(REALM_S53_CATALOG,s.skuId) && !Object.hasOwn(POOL_CATALOG,s.skuId));
function configure(state) {
  const {config}=state;
  config.chestMall={enabled:true,skus,legacySkus:retired,chestRewardVersion:'blind-box-v3'};
  config.presaleHotWallet.allowedSkus=skus.map(s=>s.skuId);
  config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
  return state;
}
test('new-intent inventory errors separate buyer, inviter, bonus and principal with exact status',()=>{
  const sku=BLIND_CHEST_CATALOG.chest_v3_shift;
  for (const [status,code,copy] of [[503,'CARD_SUPPLY_EXHAUSTED',/赠卡|冲关卡/],
    [400,'PROMO_CARD_QUOTA_EXHAUSTED',/邀请奖励/],[503,'PROMO_BUDGET_EXHAUSTED',/加赠/],
    [400,'EXCEEDS_POOL',/可用额度/],[400,'SOLD_OUT',/可用额度/]]) {
    const translated=stockRejection({status,code},sku);
    for (const notice of [failureNotice,miniNotice]) assert.match(notice({code:translated},zh=>zh),copy);
    for (const other of [400,409,500,503].filter(n=>n!==status))
      assert.equal(stockRejection({status:other,code},sku),null);
  }
});
const completed={
  status:'COMPLETED',paymentAvailable:false,inboundTxHash:'a1'.repeat(32),payoutTxHash:'b2'.repeat(32),
  cardDeliveryStatus:'DONE',refundTonNano:'0',
};
function given(order,reward) {
  return {...order,...completed,blindReward:reward,bonusRolled:true,
    totalA9Raw:reward.a9Raw,bonusA9Raw:String(BigInt(reward.a9Raw)-BigInt(order.baseA9Raw)),
    cardQuotaA9Raw:String(cardValue(reward.cards)),
    issuedCards:reward.cards.flatMap(({tier,count})=>Array.from({length:count},()=>({tier})))};
}
const expected=[[2000,2000,3000,3000,10000],[11000,12000,20000,21000,30000,30000],
  [30000,30000,100000,110000,120000,120000,120000],[120000,120000,120000,120000,210000,210000,1100000]];

test('25 joint rewards, exact outcome boundaries, max first stake and validated receipts',()=>{
  const state=configure(fixture({surface:'web',writeEnabled:true,channels:{mini:true}}));
  const {config}=state;
  let found=0;
  for (const [i,sku] of skus.entries()) {
    assert.equal(isBlind(sku),true);
    const order=payableOrder(state,sku);
    const purchase={wallet,order,sku,config};
    for (const channel of ['web','mini']) {
      assert.equal(verifyOrder(order,sku,config,wallet,channel),order);
      const {rows}=reviewOrder({...purchase,channel,t:(zh,en)=>en});
      assert.equal(rows.some(([label])=>label==='A9 needed for entry'),false);
      assert.match(rows.find(([label])=>label==='Risk')[1],/One realm per payment/);
    }
    assert.equal(deliveryState(order,purchase),'checking');
    assert.equal(blindResult(order,sku),null);
    const first=given(order,sku.blindRewards[0]);
    let ticket=0;
    for (const [j,reward] of sku.blindRewards.entries()) {
      assert.equal(blindRewardAt(sku.skuId,ticket),reward);
      ticket+=reward.weightBps;
      assert.equal(blindRewardAt(sku.skuId,ticket-1),reward);
      assert.equal(reward.rewardId,i?j+1:undefined);
      const o=given(order,reward);
      const twin=sku.blindRewards.find(r=>r!==reward&&r.a9Raw===reward.a9Raw);
      if(twin) {
        assert.equal(deliveryState(o,{...purchase,order:given(order,twin)}),'review');
        assert.equal(blindResult({...o,blindReward:{...reward,rewardId:twin.rewardId}},sku),null);
        assert.equal(blindResult({...o,blindReward:{...reward,cards:twin.cards}},sku),null);
      }
      assert.equal(deliveryState(o,purchase),'done');
      assert.equal(shareableSku(o,wallet,{config,skus}),sku);
      assert.equal(blindResult(o,sku).stakeRaw,BigInt(expected[i][j])*1000000000n);
      assert.equal(deliveryState({...o,issuedCards:o.issuedCards.slice(1)},purchase),'credit');
      for (const patch of [{blindReward:{...reward,rewardId:i?undefined:1}},{blindReward:null},{bonusRolled:false},{bonusA9Raw:'1'},{cardQuotaA9Raw:'0'},
          {blindReward:{...reward,weightBps:1}},{blindReward:{...reward,cards:[{tier:'T5',count:10}]}}]) {
        assert.equal(deliveryState({...o,...patch},purchase),'review');
        assert.equal(receiptSku({...o,...patch},wallet,{config,skus}),null);
      }
      if (j) assert.equal(deliveryState(o,{...purchase,order:first}),'review');
      found++;
    }
    assert.equal(ticket,10000);
    for (const patch of [{bonusRolled:true},{blindReward:sku.blindRewards[0]},{cardQuotaA9Raw:'1'}])
      assert.throws(()=>verifyOrder({...order,...patch},sku,config,wallet),/QUOTE_CHANGED/);
    for(const mutate of [s=>s.blindRewards[0].rewardId=42,s=>s.blindRewards.pop(),s=>s.blindRewards[0].weightBps++,
      s=>s.blindRewards[0].cards[0].count++,s=>s.maxA9Raw='100',s=>s.guaranteedCardsZh='99×T5']){
      const changed=structuredClone(sku);
      mutate(changed);
      assert.equal(isBlind(changed),false);
      assert.throws(()=>checkoutPricing(config,changed),/QUOTE_CHANGED/);
      assert.equal(posterOffer(zh=>zh,changed),null);
    }
  }
  assert.equal(found,25);
});

test('V10 · no odds rounded or backfilled into the 10 previous products',()=>{
  const state=configure(fixture({surface:'web',writeEnabled:true}));
  const {config}=state;
  assert.equal(retired.length,10);
  assert.deepEqual(skus.map(s=>s.skuId),['chest_v3_bronze','chest_v3_resonance','chest_v3_shift','chest_v3_prism']);
  assert.deepEqual(skus.map(s=>tierOdds(s,'T5')),[0,.1,.5,3]);
  assert.deepEqual(skus.map(s=>tierOdds(s,'T4')),[0,0,50,100]);
  assert.equal(tierOdds(skus[3],'T4',2),5);
  assert.deepEqual(skus.map(s=>blindLabel(s,zh=>zh)),['1% 开出 T3','保底 T3 · 0.1% T5','50% 开出 T4 · 0.5% T5','保底 T4 · 3% T5']);
  for (const sku of retired.filter(isBlind)) {
    assert.equal(tierOdds(sku,'T5'),sku.skuId==='chest_v3_singularity'?1:0);
    const order=payableOrder(state,sku);
    for (const reward of sku.blindRewards) {
      assert.equal(Object.hasOwn(reward,'rewardId'),false);
      const o=given(order,reward);
      assert.equal(orderSku(config,o.skuId),sku);
      assert.equal(receiptSku(o,wallet,{config,skus}),sku);
      assert.equal(shareableSku(o,wallet,{config,skus}),null);
      assert.throws(()=>verifyOrder(order,sku,config,wallet),/QUOTE_CHANGED/);
    }
  }
});

test('V9.1 · authenticated quotes bind one delivery fee, the chosen quantity and the full floor',()=>{
  const state=configure(fixture({surface:'web',writeEnabled:true,channels:{mini:true}}));
  const {config}=state;
  for (const sku of skus) {
    for (const bad of [null,'2',false,-1,0,1.5,11,99,NaN])
      assert.throws(()=>checkoutPricing(config,sku,bad),/QUOTE_CHANGED/);
    for (let quantity=1;quantity<=10;quantity++) {
      const q=checkoutPricing(config,sku,quantity);
      assert.equal(q.totalPayNano,BigInt(sku.priceNano)*BigInt(quantity)+60000000n);
      const floor=String(BigInt(sku.baseA9Raw)*BigInt(quantity));
      const order={...payableOrder(state,sku),quantity,tonNano:String(q.priceNano),
        payTonNano:String(q.totalPayNano),baseA9Raw:floor,totalA9Raw:floor};
      for(const channel of ['web','mini']){
        assert.equal(verifyOrder(order,sku,config,wallet,channel,quantity),order);
        for(const patch of [{quantity:undefined},{quantity:quantity+1},{payTonNano:'1'},
          {deliveryFeeNano:'120000000'},{baseA9Raw:'1'},{bonusRolled:true}])
          assert.throws(()=>verifyOrder({...order,...patch},sku,config,wallet,channel,quantity),/QUOTE_CHANGED/);
      }
      const paid={...order,status:'BOX_STORED',sealedCount:quantity,openedCount:0,
        paymentAvailable:false,inboundTxHash:'a1'.repeat(32),refundTonNano:'0',bonusRolled:true};
      const purchase={wallet,order,config,sku};
      assert.equal(deliveryState(paid,purchase),'stored');
      for(const patch of [{quantity:quantity+1},{bonusRolled:false},{sealedCount:quantity+1},
        {inboundTxHash:null},{deliveryFeeNano:'120000000'},{bonusA9Raw:'1'},{blindReward:sku.blindRewards[0]}])
        assert.equal(deliveryState({...paid,...patch},purchase),'review');
    }
  }
});

test('V9.1 · reject early reveals, duplicate boxes, missing items, unrelated results and unverified receipts',()=>{
  const sku=skus[3], orderId='12'.repeat(16);
  const boxes=[1,2].map(number=>({orderId,skuId:sku.skuId,quantity:2,number,status:'SEALED',
    createdAt:100,openedAt:null,openingId:null,reward:null,a9Delivered:false,cardsDelivered:false}));
  assert.deepEqual(checkedBoxes({boxes}),boxes);
  const openingId='box_'+'cd'.repeat(16);
  const reward=sku.blindRewards.at(-1);
  const opened={...boxes[0],openingId,openedAt:102,reward,status:'PENDING'};
  assert.equal(checkedBoxes({openingId,boxes:[opened]},[boxes[0]])[0],opened);
  for(const list of [[boxes[0]],[boxes[0],boxes[0]],[{...boxes[0],reward},boxes[1]]])
    assert.throws(()=>checkedBoxes({boxes:list}),/INVALID_BOX_RECEIPT/);
  for(const patch of [{number:2},{quantity:1},{orderId:'ae'.repeat(16)},{status:'DELIVERED'},
    {openingId:null},{reward:{...reward,a9Raw:'999'}},{a9Delivered:true},
    {reward:{...reward,rewardId:undefined}},{reward:{...reward,rewardId:0}},
    {reward:{...reward,cards:[{tier:'T5',count:10}]}}])
    assert.throws(()=>checkedBoxes({openingId,boxes:[{...opened,...patch}]},[boxes[0]]),/INVALID_BOX_RECEIPT/);
  const next={...opened,number:2,reward:sku.blindRewards[0]};
  const shuffled={openingId,boxes:[next,opened]};
  // A historical multi-receipt is readable from the vault but cannot be
  // accepted as a response to a new open action.
  assert.deepEqual(checkedBoxes(shuffled),[next,opened]);
  assert.throws(()=>checkedBoxes(shuffled,boxes),/INVALID_BOX_RECEIPT/);
  assert.throws(()=>checkedBoxes(shuffled,[boxes[0]]),/INVALID_BOX_RECEIPT/);
  for(const bad of [null,opened,{...boxes[0],number:'1'},{...boxes[0],quantity:1},{...boxes[0],orderId:'ea'.repeat(16)}])
    assert.throws(()=>checkedBoxes({openingId,boxes:[opened]},[bad]),/INVALID_BOX_RECEIPT/);
  assert.deepEqual(shuffled.boxes,[next,opened]);
  for (const selection of [null,{},[],[boxes[0],boxes[0]],[null,boxes[1]],[opened,boxes[1]],
    [{...boxes[0],number:'1'},boxes[1]],[{...boxes[0],orderId:'ea'.repeat(16)},boxes[1]]])
    assert.throws(()=>checkedBoxes(shuffled,selection),/INVALID_BOX_RECEIPT/);
  const result=boxTotals([opened,{...opened,number:2}]);
  assert.equal(result.amount,2n*BigInt(reward.a9Raw));
  assert.deepEqual(result.cards,reward.cards.map(({tier,count})=>({tier,count:2*count})));
});

test('a halted channel or removed tier can still reveal a previously paid blind box',()=>{
  const state=configure(fixture({surface:'web',writeEnabled:true}));
  const {config}=state;
  const sku=BLIND_CHEST_CATALOG.chest_v3_prism;
  const order=payableOrder(state,sku);
  const o=given(order,sku.blindRewards.at(-1));
  config.presaleHotWallet.open=false;
  config.checkoutChannels.web=false;
  config.presaleHotWallet.allowedSkus=[];
  assert.throws(()=>verifyOrder(order,sku,config,wallet),/QUOTE_CHANGED/);
  assert.equal(orderSku(config,o.skuId),sku);
  assert.equal(deliveryState(o,{config,wallet,order,sku}),'done');
  assert.equal(receiptSku(o,wallet,{config,skus}),sku);
  assert.equal(shareableSku(o,wallet,{config,skus}),null);
});

test('same-price retired orders verify and recover without enabling retired checkout or shares',()=>{
  const state=configure(fixture({surface:'web',writeEnabled:true}));
  const {config}=state;
  for(const sku of [CHEST_MALL_CATALOG.chest_gold,CHEST_MALL_CATALOG.chest_diamond]){
    assert.ok(skus.some(s=>s.priceNano===sku.priceNano && s.skuId!==sku.skuId));
    const order=payableOrder(state,sku);
    const o={...order,...completed,issuedCards:sku.guaranteedCardsZh.split(' + ').flatMap(group=>{
      const [n,tier]=group.split('×');
      return Array.from({length:Number(n)},()=>({tier}));
    })};
    assert.equal(orderSku(config,o.skuId),sku);
    assert.equal(deliveryState(o,{config,wallet,order,sku}),'done');
    assert.equal(receiptSku(o,wallet,{config,skus}),sku);
    assert.equal(shareableSku(o,wallet,{config,skus}),null);
    assert.throws(()=>verifyOrder(order,sku,config,wallet),/QUOTE_CHANGED/);
  }
});

test('all invite deep links and poster labels bind to the right product version',()=>{
  const zh=text=>text;
  for (const sku of skus) {
    const target={skuId:sku.skuId,ref:'CAND01'};
    const link=surface=>new URL(chestLink({surface,code:'cand01',skuId:sku.skuId}));
    assert.deepEqual(readChestLaunch({hash:link('web').hash}),target);
    assert.deepEqual(readChestLaunch({hash:'#tgWebAppStartParam='+link('mini').searchParams.get('startapp')}),target);
    assert.equal(posterOffer(zh,sku).cards,blindLabel(sku,zh));
    assert.equal(posterOffer(zh,sku).amount.text,raw(sku.baseA9Raw)+' – '+raw(sku.maxA9Raw));
  }
  assert.equal(chestLink({surface:'web',code:'cand01',skuId:'chest_v3_silver'}),null);
});

for(const [surface,lang,width,height] of [['web','zh',1380,1000],['mini','zh',390,844],['mini','en',320,568]]) {
  test('realms · '+surface+' '+lang+' '+width+' · clean catalog, complete odds, history and sharing',async t=>{
    const pools=Array.from({length:5},(_,i)=>({tier:'T'+(i+1),poolKey:'T'+(i+1)+'_TRADABLE',
      tradable:true,maxSupply:100,mintedCount:89,reservedCount:4,remainingCount:11,availableCount:7}));
    const supply={migrationRequired:false,batch:{batchId:'batch_1'},pools,conservation:{
      tradableMaxSupplyCards:500,tradableOriginalMintedCards:445,tradableRemainingCards:55}};
    const {page,state,origin,login,errors,expectNoOverflow}=await openCandidate(t,surface,{
      viewport:{width,height},deferNavigation:true,channels:{mini:true,web:true},supply,
    });
    configure(state);
    const legend=BLIND_CHEST_CATALOG.chest_v3_prism;
    state.orders=legend.blindRewards.slice(3,6).map((reward,index)=>{
      const orderId=String(index+1).repeat(32);
      return given({...payableOrder(state,legend),orderId,memo:'buy:'+orderId},reward);
    });
    await page.goto(origin+'/?lang='+lang+'&theme=dark#/market');
    await login();
    const output=resolve('output/v100/market');
    await mkdir(output,{recursive:true});
    const capture=async name=>{
      await page.evaluate(()=>document.fonts.ready);
      await expectNoOverflow(name);
      await page.screenshot({path:resolve(output,surface+'-'+lang+'-'+name+'.png'),animations:'disabled'});
    };
    const catalog=page.locator('[data-chest]');
    assert.equal(await catalog.count(),4);
    assert.deepEqual(await catalog.locator('.m-title').allTextContents(),lang==='zh'?
      ['脉冲','共振','跃迁','奇点']:['Pulse','Resonance','Shift','Singularity']);
    assert.equal(await page.locator('.m-tabs a').first().innerText(),lang==='zh'?'秘境':'Realms');
    assert.doesNotMatch(await page.locator('main').innerText(),/盲盒|blind box|my boxes/i);
    assert.equal(await page.locator('.m-live :is(.blind-fee,.blind-tier,.catalog-filter,.referral-strip,.share-action,.m-caption)').count(),0);
    assert.doesNotMatch(await page.locator('.blind-grid').innerText(),/%|发货费|邀请|邀购|分享|delivery|invite|share/i);
    await capture('catalog');
    if (surface==='mini') {
      const panel=await page.locator('.blind-grid').evaluate(el=>({
        bottom:el.getBoundingClientRect().bottom,
        rowCount:new Set([...document.querySelectorAll('.blind-grid .m-sku')].map(b=>b.getBoundingClientRect().top)).size,
        overflow:document.documentElement.scrollHeight-innerHeight
      }));
      assert.equal(panel.rowCount,2);
      assert.ok(panel.bottom<=height-52 && panel.overflow<=1,JSON.stringify(panel));
      assert.equal(await page.locator('#app .m-live>.supply').isVisible(),false);
      await page.locator('[data-action=chest-info]').click();
      await page.locator('#modal [data-action=box-supply]').click();
      const stock=page.locator('#modal .supply');
      await stock.locator('progress').first().waitFor();
      assert.equal(await stock.locator('progress[value="7"]').count(),5);
      await page.locator('#modal [data-action=chest-info]').click();
      await page.locator('#modal .chest-info').waitFor();
      await page.keyboard.press('Escape');
    }
    for(const sku of skus){
      const card=page.locator('.blind-grid [data-chest='+sku.skuId+']');
      const label=await card.innerText();
      for(const n of [sku.priceGram,raw(sku.baseA9Raw),raw(sku.maxA9Raw)]) assert.ok(label.includes(n),label);
      const accessible=await card.getAttribute('aria-label');
      assert.ok(accessible.includes(sku[lang]));
      assert.ok(accessible.includes(sku.totalPayGram+' GRAM'));
      await card.click();
      const modal=page.locator('#modal[open]');
      assert.doesNotMatch(accessible,/%/);
      const overview=modal.locator('#bo-buy');
      assert.doesNotMatch(await overview.locator('.bo-hero').innerText(),/%/);
      assert.match(await overview.locator('.bo-pricing').innerText(),/0\.06 GRAM/);
      const invite=modal.locator('#bo-invite');
      assert.equal(await overview.locator('.realm-share,.realm-earn,.make-poster').count(),0);
      assert.doesNotMatch(await overview.innerText(),/邀请|分享|Invite|Share|Telegram/i);
      assert.equal(await invite.isVisible(),false);
      const share=new URL(await invite.locator('.realm-send').getAttribute('href'));
      assert.equal(share.origin+share.pathname,'https://t.me/share/url');
      assert.equal(share.searchParams.get('url'),chestLink({surface:'mini',code:'CAND01',skuId:sku.skuId}));
      const fit=async view=>{
        const layout=await modal.evaluate(el=>[el.scrollWidth-el.clientWidth,el.scrollHeight-el.clientHeight,el.scrollTop]);
        assert.ok(layout.every(n=>n<=1),sku.tier+' '+view+' overflow '+layout);
      };
      await modal.locator('.box-pick').getByRole('button',{name:'10',exact:true}).click();
      if (sku.tier==='bronze') await capture('overview');
      await fit('purchase');
      await modal.locator('#bo-tab-buy').press('End');
      assert.ok(await invite.locator('.realm-earn strong').isVisible());
      assert.ok(await invite.locator('.make-poster').isVisible());
      assert.equal(await overview.isVisible(),false);
      assert.equal(await modal.locator('button.primary.wide:visible').count(),0);
      assert.deepEqual(await invite.locator('.realm-card').allTextContents(),
        state.config.questCards.chestReferralDrops[sku.skuId].map(c=>c.tier+' × '+c.count));
      await fit('invite');
      if (sku.tier==='bronze') await capture('invite');
      await modal.locator('#bo-tab-invite').press('Home');
      assert.equal(await overview.locator('output').innerText(),'10');
      assert.equal(await modal.locator('.blind-odds').isVisible(),false);
      await modal.locator('#bo-tab-odds').click();
      assert.ok(await modal.locator('.blind-odds').isVisible());
      await fit('odds');
      const rows=modal.locator('.blind-odds tbody tr');
      assert.equal(await rows.count(),sku.blindRewards.length);
      assert.equal(await modal.locator('.blind-odds tbody .has-t5').count(),sku.blindRewards.filter(r=>r.cards.some(c=>c.tier==='T5')).length);
      const tiers=await modal.locator('.blind-odds thead .realm-tier').allTextContents();
      assert.deepEqual(tiers,[...new Set(sku.blindRewards.flatMap(r=>r.cards.map(c=>c.tier)))].sort().reverse());
      for(const [i,r] of sku.blindRewards.entries()){
        assert.deepEqual(await rows.nth(i).locator('td').allTextContents(),[
          r.weightBps/100+'%',raw(r.a9Raw),...tiers.map(tier=>String(r.cards.find(c=>c.tier===tier)?.count??'–')),
        ]);
      }
      if (sku.tier==='legendary') await capture('odds');
      await modal.locator('#bo-tab-odds').press('ArrowRight');
      assert.equal(await modal.locator('#bo-tab-rules').getAttribute('aria-selected'),'true');
      await fit('rules');
      if (sku.tier==='legendary') await capture('rules');
      const guides=modal.locator('.realm-rules details');
      assert.equal(await modal.locator('.rule-fees').isVisible(),false);
      await guides.nth(1).locator('summary').click();
      const fees=modal.locator('.rule-fees>div');
      assert.deepEqual(await fees.locator('b').allTextContents(),['5 A9','20 A9','200 A9','1,000 A9']);
      assert.deepEqual(await fees.last().locator('.realm-tier').allTextContents(),['T4','T5']);
      assert.match(await modal.innerText(),/10 张 T4 可合成 1 张 T5|Fuse 10 T4s into a T5/);
      await guides.nth(2).locator('summary').click();
      const cardRules=await guides.nth(2).innerText();
      if (tierOdds(sku,'T5')){
        assert.ok(cardRules.includes(tierOdds(sku,'T5')+'%'));
        assert.match(cardRules,/1,000,000 A9/);
      } else assert.match(cardRules,/本档不直接开出 T5|does not drop T5/);
      if (sku.tier==='legendary') {
        assert.match(await modal.innerText(),/220 A9/);
        assert.equal(await modal.locator('.rule-fees').isVisible(),false);
      }
      assert.equal(await modal.locator('.blind-change').count(),['diamond','legendary'].includes(sku.tier)?1:0);
      assert.ok(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth));
      await modal.locator('.bo-back').click();
      assert.equal(await modal.locator('.box-pick output').innerText(),'10');
      if (['gold','legendary'].includes(sku.tier)) await capture(sku.tier);
      await page.keyboard.press('Escape');
    }
    await page.locator('.m-wallet a[href*="orders"]').click();
    const order=page.locator('#chest-orders article').first();
    await order.locator('summary').click();
    // Same price and same A9. Reusing the wrong receipt shell could silently
    // remove the T5 or add one to a different order.
    const siblings=page.locator('#chest-orders article');
    assert.equal(await siblings.count(),3);
    for (const [index,cards] of [[1,['T4 × 2','T3 × 5','T2 × 10']],[2,['T5 × 1','T4 × 2','T3 × 5','T2 × 10']]]) {
      const details=siblings.nth(index).locator('.refs');
      assert.match(await details.textContent(),/350,000/);
      assert.deepEqual(await details.locator('.realm-card').allTextContents(),cards);
    }
    assert.match((await order.innerText()).replace(/\s+/g,' '),/150,000 A9[\s\S]*55,000 A9[\s\S]*205,000 A9[\s\S]*200,000 A9[\s\S]*120,000 A9/);
    assert.deepEqual(await order.locator('.realm-card').allTextContents(),['T4 × 1','T3 × 9','T2 × 10']);
    await order.getByRole('button',{name:lang==='en'?'View receipt':'查看收据',exact:true}).click();
    await page.locator('dialog.delivery[open]').waitFor();
    assert.deepEqual(await page.locator('dialog.delivery .moment-receipt .realm-card').allTextContents(),['T4 × 1','T3 × 9','T2 × 10']);
    await capture('receipt');
    await page.keyboard.press('Escape');
    await order.locator('.make-poster').click();
    await page.locator('dialog.poster[open]').waitFor();
    await capture('poster');
    assert.deepEqual(errors,[]);
    assert.equal(state.submissions.length,0);
  });
}

for (const surface of ['web','mini']) {
  test('realm link · '+surface+' · friend lands on the same offer, explicit login, copy and Telegram',async t=>{
    const mini=surface==='mini';
    const source=process.env.A9_REALM_TEST_SITE;
    const {page,state,origin,errors}=await openCandidate(t,surface,{
      ...(source && {source:resolve(source,mini?'Mini':'A9-first')}),
      viewport:{width:390,height:844},deferNavigation:true,channels:{mini:true,web:true},
    });
    configure(state);
    const sku=skus[2];
    const friend=chestLink({surface,code:'INV123',skuId:sku.skuId});
    const path=mini?'#tgWebAppStartParam='+new URL(friend).searchParams.get('startapp'):new URL(friend).hash;
    await page.addInitScript(()=>{
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
        writeText:async text=>{if(window.refuseCopy)throw Error('disabled');window.copied=text;},
      }});
      window.Telegram={WebApp:{openTelegramLink:url=>{window.shared=url;}}};
    });
    await page.goto(origin+'/?lang=zh&theme=dark'+path);
    const sheet=page.locator('#modal[open]');
    const overview=sheet.locator('#bo-buy');
    const capture=async name=>{
      const folder=resolve('output/v100/market');
      await mkdir(folder,{recursive:true});
      await page.evaluate(()=>document.fonts.ready);
      await page.screenshot({path:resolve(folder,surface+'-invite-'+name+'.png'),animations:'disabled'});
    };
    assert.equal(await sheet.locator('#modal-title').innerText(),sku.zh);
    await capture('guest');
    const orders=()=>state.requests.filter(r=>r.method==='POST' && r.path.startsWith('/api/presale/'));
    assert.deepEqual(orders(),[]);
    assert.equal(await overview.locator('.realm-send,.realm-link').count(),0);
    await overview.getByRole('button',{name:'5',exact:true}).click();
    const invite=sheet.locator('#bo-invite');
    await sheet.locator('#bo-tab-invite').click();
    await capture('invite-guest');
    await invite.getByRole('button',{name:'登录分享'}).click();
    await invite.locator('.realm-link').waitFor();
    await capture('member');
    assert.equal(await sheet.locator('#modal-title').innerText(),sku.zh);
    assert.equal(await overview.locator('.box-pick output').textContent(),'5');
    await invite.locator('.realm-link').click();
    const own=type=>chestLink({surface:type,code:'CAND01',skuId:sku.skuId});
    assert.equal(await page.evaluate(()=>window.copied),own('web'));
    const sender=invite.locator('.realm-send');
    const tg=await sender.getAttribute('href');
    if (mini) {
      await sender.click();
      assert.equal(await page.evaluate(()=>window.shared),tg);
    } else {
      assert.equal(await sender.getAttribute('target'),'_blank');
    }
    assert.equal(new URL(tg).searchParams.get('url'),own('mini'));
    assert.equal(await invite.locator('.realm-copy-note').innerText(),'邀请链接已复制');
    await page.evaluate(()=>{window.refuseCopy=true;});
    await invite.locator('.realm-link').click();
    assert.equal(await invite.locator('textarea').inputValue(),own('web'));
    await invite.locator('.realm-copy-note button').click();
    await sheet.locator('.bo-back').click();
    assert.equal(await overview.locator('.box-pick output').innerText(),'5');
    assert.equal(await sheet.locator('#bo-tab-buy').getAttribute('aria-selected'),'true');
    await capture('purchase');
    assert.deepEqual(state.requests.filter(r=>r.path==='/api/referral/attribution').map(r=>r.body),[{ref:'INV123'}]);
    assert.deepEqual(orders(),[]);
    assert.deepEqual(state.submissions,[]);
    await page.keyboard.press('Escape');
    await capture('market');
    assert.deepEqual(errors,[]);
  });
}

test('Web purchase login keeps the selected realm, shows sharing and never pays automatically', async t=>{
  const source=process.env.A9_REALM_TEST_SITE;
  const {page,state,origin}=await openCandidate(t,'web',{
    ...(source && {source:resolve(source,'A9-first')}),
    viewport:{width:430,height:790},deferNavigation:true,
  });
  configure(state);
  const sku=skus[0];
  const link=chestLink({surface:'web',code:'INV123',skuId:sku.skuId});
  await page.goto(origin+'/?lang=zh&theme=dark'+new URL(link).hash);
  const panel=page.locator('#modal[open] #bo-buy');
  await panel.locator('button.primary.wide').click();
  await page.locator('[data-wallet][data-linked]').waitFor();
  assert.equal(await panel.locator('.realm-link').count(),0);
  assert.equal(await page.locator('#bo-tab-buy').getAttribute('aria-selected'),'true');
  await page.locator('#bo-tab-invite').click();
  await page.locator('#bo-invite .realm-link').waitFor();
  assert.equal(await page.locator('#modal-title').innerText(),sku.zh);
  assert.equal(state.requests.some(r=>r.method==='POST' && r.path.startsWith('/api/presale/')),false);
  assert.deepEqual(state.submissions,[]);
});
