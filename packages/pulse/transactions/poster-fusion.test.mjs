import test from 'node:test';
import assert from 'node:assert/strict';
import {card,openCandidate,wallet,team} from '../candidate-fixture.mjs';
import {decodeJettonTransferBoc,V15_GAS} from '../../../backend/src/vendor/v15-tx.js';
import {FUSION_RECIPES} from '../../../backend/src/quest-card-engine.mjs';

import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');

const switchable=`export function walletProvider(change){
  let account;
  window.changeWallet=key=>change(account={address:key,chain:'-239'});
  return {async connect(payload){
    const result=await window.candidateConnect(payload);
    change(account=result.account);return result;
  },current:()=>account,async disconnect(){account=null;change(null)},send:tx=>window.candidateSend(tx)}
}`;

for(const surface of ['web','mini']) {
  test(surface+' · full PNG, native save, cancellation, rejection, reshare and no stale export',async t=>{
    const {page,login,state,errors,expectNoOverflow}=await openCandidate(t,surface,{
      viewport:surface==='web'?{width:393,height:710}:{width:320,height:568},deferNavigation:true,
    });
    const mini=surface==='mini',origin=mini?'https://app.a9.lat':'https://a9.lat';
    await page.route('**/wallet.js*',route=>route.fulfill({contentType:'text/javascript',body:switchable}));
    await page.addInitScript(ua=>{
      Object.defineProperty(navigator,'userAgent',{value:ua});
      window.sent=[];
      Object.defineProperties(navigator,{
        canShare:{value:({files})=>{
          if(window.unavailable)throw Error('Unavailable');
          return files?.[0]?.type==='image/png';
        }},
        share:{value:async({files})=>{
          window.sent.push(files[0]);
          if(window.behaviour==='wait')await new Promise(resolve=>window.endShare=resolve);
          if(window.behaviour==='cancel')throw new DOMException('','AbortError');
          if(window.behaviour==='denied')throw new DOMException('','NotAllowedError');
        }},
      });
    },mini?'Android Mobile Telegram':'iPhone Safari');
    await page.goto(origin+'/?lang='+(mini?'en':'zh')+'&theme=dark#/market');
    await login();
    await page.evaluate(()=>location.hash='/team');
    const trigger=page.locator('.make-poster').first(),poster=page.locator('.poster[open]');
    const save=poster.locator('button.primary'),send=poster.locator('button.btn:not(.primary)'),hint=poster.locator('[role=status]');
    const press=el=>mini?el.tap():el.click();
    await press(trigger);
    await poster.waitFor();
    assert.equal(await save.innerText(),mini?'Save to Photos':'保存到相册');
    assert.equal(await send.innerText(),mini?'Share poster':'分享海报');
    assert.match(await hint.innerText(),mini?/gallery/:/存储图像/);
    assert.equal(await poster.locator('a[download]').count(),0);
    const png=poster.locator('img');
    assert.deepEqual(await png.evaluate(i=>[i.naturalWidth,i.naturalHeight,i.src.startsWith('data:image/png;base64,')]),[1080,1440,true]);
    await expectNoOverflow('photo');
    for(const b of [save,send])assert.ok(await b.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return r.height>=44 && r.width>=44 && r.bottom<=innerHeight && r.right<=innerWidth;
    }));
    await page.evaluate(()=>window.behaviour='cancel');
    await press(save);
    assert.match(await hint.innerText(),mini?/Canceled/:/取消/);
    await page.evaluate(()=>window.behaviour='denied');
    await press(send);
    assert.match(await hint.innerText(),mini?/hold/i:/长按/);
    await page.evaluate(()=>window.behaviour='wait');
    await press(save);await press(send);
    assert.equal(await page.evaluate(()=>window.sent.length),3);
    await page.evaluate(()=>window.endShare());
    assert.doesNotMatch(await hint.innerText(),/已保存|saved/i);
    assert.equal(await png.evaluate(async image=>{
      const blob=window.sent.at(-1),data=new Uint8Array(await blob.arrayBuffer());
      const size=new DataView(data.buffer);
      return blob.type==='image/png' && size.getUint32(16)===1080 && size.getUint32(20)===1440 &&
        await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result===image.src);reader.readAsDataURL(blob);});
    }),true);
    await png.evaluate(i=>window.previous=i);
    await press(poster.locator('.moment-close'));
    await page.waitForFunction(()=>!window.previous.isConnected&&!window.previous.hasAttribute('src'));
    await page.evaluate(()=>window.unavailable=true);
    await press(trigger);await press(save);
    assert.match(await hint.innerText(),mini?/browser/i:/系统浏览器/);
    await press(send);
    assert.match(await hint.innerText(),mini?/hold/i:/长按/);
    assert.equal(await page.evaluate(()=>window.sent.length),3);
    const hold=Promise.withResolvers();
    await page.route('**/api/auth/logout',async r=>{if(r.request().method()==='POST')await hold.promise;return r.fallback();});
    try {
      await save.evaluate((button,key)=>{window.stale=button;window.changeWallet(key);},team);
      await poster.waitFor({state:'detached'});
      await page.evaluate(()=>window.stale.click());
      assert.equal(await page.evaluate(()=>window.sent.length),3);
    } finally {hold.resolve();}
    assert.equal(state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

for (const [surface,tiers] of [['web',['T1','T4']],['mini',['T2','T3']]]) {
  test(surface+' · each quoted fusion matches the wallet transfer and an issue needs confirmation',async t=>{
    const mini=surface==='mini';
    const {page,login,state,errors,button,origin,expectNoOverflow}=await openCandidate(t,surface,{
      channels:{mini},deferNavigation:true,viewport:mini?{width:320,height:568}:{width:393,height:710}
    });
    const lang=mini?'en':'zh';
    await page.goto(origin+'/?lang='+lang+'&theme=dark#/market');
    await login();
    for(const tier of tiers){
      const recipe=FUSION_RECIPES[tier];
      state.cards=Array.from({length:recipe.requiredCount},(_,i)=>card('qc_'+String(i+1).padStart(12,'0'),tier));
      await page.evaluate(()=>location.hash='/market?tab=fusion');
      await button(mini?'Fuse now':'立即合成').click();
      const gas=String(Number(V15_GAS.A9_JETTON_TRANSFER_NANO)/1e9)+' GRAM';
      const amount=String(BigInt(recipe.feeA9Raw)/1000000000n).replace('1000','1,000')+' A9';
      const pre=await page.locator('.workbench').innerText();
      assert.ok(pre.includes(gas)&&pre.includes(amount));
      const paid=state.submissions.length;
      await button(mini?'Review fusion':'核对合成').click();
      const review=page.locator('dialog.tx-review[open]');
      const copy=await review.innerText();
      for(const item of [tier+' × '+recipe.requiredCount,recipe.toTier+' × 1',gas,amount])assert.ok(copy.includes(item),item);
      assert.match(copy,mini?/plus network fees/:/另付网络费/);
      assert.match(copy,mini?/team on-chain.*may return.*top up/:/链上转给团队.*可能退回.*补足/);
      await expectNoOverflow('fusion');
      assert.equal(state.submissions.length,paid);
      const send=review.locator('.primary.wide');
      await send.evaluate(b=>{b.click();b.click();});
      await page.locator('.tx-status').filter({hasText:(mini?'Verified and issued ':'已确认并发卡 ')+recipe.toTier}).waitFor();
      // This fixture reuses one output ID. A duplicate ID must not replay the animation.
      if(!paid)await page.locator('.fusion-result').waitFor();
      else assert.equal(await page.locator('.fusion-result[open]').count(),0);
      assert.equal(state.submissions.length,paid+1);
      assert.equal(state.signingActions.at(-1),'card_fuse');
      const tx=state.submissions.at(-1);
      assert.equal(tx.messages.length,1);
      const [message]=tx.messages;
      assert.equal(message.amount,V15_GAS.A9_JETTON_TRANSFER_NANO);
      const transfer=decodeJettonTransferBoc(message.payload);
      assert.equal(transfer.destination,team);
      assert.equal(transfer.responseDestination,wallet);
      assert.equal(transfer.amountA9Raw.toString(),recipe.feeA9Raw);
      assert.match(transfer.memo,new RegExp('^fuse:'+tier+':'));
      assert.equal(state.cards.length,1);
      assert.equal(state.cards[0].tier,recipe.toTier);
      if(!paid) await page.locator('.fusion-result .moment-close').click();
      await page.evaluate(()=>location.hash='/market');
      await page.locator('[data-chest]').first().waitFor();
    }
    assert.deepEqual(errors,[]);
  });
}

for(const problem of ['refusal','timeout','pending']) {
  test('fusion · '+problem+' leaves one original order without a second wallet action',async t=>{
    const {page,state,login,button,errors}=await openCandidate(t,'web');
    await login();
    await page.evaluate(()=>location.hash='/market?tab=fusion');
    state.balance='0';
    const send=async()=>{
      await button('Fuse now').click();
      await button('Review fusion').click();
      await button('Verify and open wallet').click();
    };
    await send();
    await page.locator('.tx-status').filter({hasText:/Top up/}).waitFor();
    assert.equal(state.submissions.length+state.signingActions.length+state.pendingIntents.length,0);
    state.balance='1100000000000';
    if(problem==='refusal') {
      const path=/\/api\/user\/[^?]+$/;
      const lowGram=route=>route.request().method()!=='GET'?route.fallback():route.fulfill({
        status:200,contentType:'application/json',headers:{
          'access-control-allow-origin':'https://a9.lat','access-control-allow-credentials':'true'},
        body:JSON.stringify({ok:true,data:{walletAddress:wallet,privateDataVisible:true,jettonWallet:team,
          balanceAvailable:true,a9BalanceRaw:state.balance,gramBalanceAvailable:true,gramNano:'0'}})
      });
      await page.route(path,lowGram);
      await send();
      await page.locator('.tx-status').filter({hasText:/Add GRAM for the transfer and network fees/}).waitFor();
      assert.equal(state.submissions.length+state.signingActions.length+state.pendingIntents.length,0);
      await page.unroute(path,lowGram);
    }
    if(problem!=='pending'){
      await page.evaluate(kind=>{
        window.walletCalls=0;
        window.candidateSend=async()=>{
          window.walletCalls++;
          throw new DOMException('mock',kind==='refusal'?'AbortError':'TimeoutError');
        };
      },problem);
    }else{
      await page.route('**/api/cards/payment-intents/*/confirm',async r=>{
        if(r.request().method()!=='POST')return r.fallback();
        await r.fulfill({status:200,contentType:'application/json',headers:{
          'access-control-allow-origin':'https://a9.lat','access-control-allow-credentials':'true'},
          body:JSON.stringify({ok:true,data:{status:'PENDING'}})});
      },{times:2});
    }
    await send();
    await page.locator('.tx-status').filter({hasText:/Do not sign again/}).waitFor();
    assert.deepEqual(state.signingActions,['card_fuse']);
    assert.equal(state.pendingIntents.length,1);
    assert.equal(state.cards.filter(c=>c.status==='LOCKED_FOR_FUSION').length,10);
    assert.equal(await page.locator('.fusion-result').count(),0);
    assert.equal(await button('Fuse now').count(),0);
    assert.equal(problem==='pending'?state.submissions.length:await page.evaluate(()=>window.walletCalls),1);
    await page.locator('.forge-row a[href="#/market/history"]').click();
    await page.locator('.payment-order').waitFor();
    assert.equal(state.pendingIntents.length,1);
    assert.deepEqual(state.signingActions,['card_fuse']);
    assert.deepEqual(errors,[]);
  });
}

for(const surface of ['web','mini']) {
  test(surface+' · load poster art on demand, fail closed and retry the exact pinned resource',async t=>{
    const {page,login,state,origin,errors}=await openCandidate(t,surface,{deferNavigation:true,
      viewport:{width:393,height:710},hasTouch:true,engine:surface==='web'?webkit:chromium});
    const reads=[];
    await page.route('**/poster-art.js*',r=>{
      const req=r.request();
      reads.push({method:req.method(),url:req.url()});
      return reads.length===1 ? r.fulfill({status:503,contentType:'text/plain',body:'unavailable'}) : r.fallback();
    });
    await page.goto(origin+'/?lang=en#/market');
    await login();
    await page.evaluate(()=>location.hash='/team');
    const trigger=page.locator('.make-poster').first();
    await trigger.waitFor();
    assert.equal(reads.length,0);
    await trigger.tap();
    await page.getByText('Retry poster',{exact:true}).first().waitFor();
    assert.equal(await page.locator('.poster[open]').count(),0);
    assert.equal(reads.length,1);
    assert.equal(reads[0].method,'GET');
    const u=new URL(reads[0].url);
    assert.equal(u.origin,origin);
    assert.equal(u.pathname,'/poster-art.js');
    assert.match(u.search,/^\?v=[0-9a-f]{16}$/);
    const unexpected=()=>errors.filter(x=>!/poster-art\.js|503|Service Unavailable/.test(x));
    assert.deepEqual(unexpected(),[]);
    await trigger.tap();
    const img=page.locator('.poster[open] img');
    await img.waitFor();
    assert.equal(await img.evaluate(i=>i.naturalWidth),1080);
    assert.equal(reads.length,2);
    assert.equal(reads[1].url,reads[0].url);
    await page.locator('.poster[open] .moment-close').tap();
    await trigger.tap();
    await img.waitFor();
    assert.equal(reads.length,2);
    assert.deepEqual(unexpected(),[]);
    assert.deepEqual(state.submissions,[]);
  });
}

test('a late poster module cannot paint or export an earlier account after switching',async t=>{
  const {page,login,state,origin,errors}=await openCandidate(t,'web',{deferNavigation:true});
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  await page.route('**/wallet.js*',r=>r.fulfill({contentType:'text/javascript',body:switchable}));
  await page.route('**/poster-art.js*',async r=>{started.resolve();await hold.promise;return r.fallback();});
  await page.goto(origin+'/?lang=en#/market');
  await login();
  await page.evaluate(()=>location.hash='/team');
  const trigger=page.locator('.make-poster').first();
  await trigger.waitFor();
  await page.evaluate(()=>{
    const draw=CanvasRenderingContext2D.prototype.fillText;
    window.painted=false;
    CanvasRenderingContext2D.prototype.fillText=function(...args){
      if(this.canvas.width===1080 && this.canvas.height===1440)window.painted=true;
      return draw.apply(this,args);
    };
  });
  try {
    await trigger.evaluate(b=>{window.heldButton=b;b.click();b.click();});
    await started.promise;
    await page.evaluate(key=>window.changeWallet(key),team);
    await page.locator('.guest-card').waitFor();
  } finally {hold.resolve();}
  await page.waitForFunction(()=>!window.heldButton.disabled);
  assert.equal(await page.evaluate(()=>window.painted),false);
  assert.equal(await page.locator('.poster').count(),0);
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors,[]);
});
