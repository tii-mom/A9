import test from 'node:test';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {openCandidate, payableOrder, skus, team, wallet} from '../candidate-fixture.mjs';
import {friendlyWallet} from './session.js';

for (const surface of ['web','mini']) {
  test(surface+' · folded receipts keep their IDs and links, then reveal accessible copy controls once',async t=>{
    const {page,state,login,errors,button}=await openCandidate(t,surface);
    const inbound='1e'.repeat(32),outbound='2f'.repeat(32);
    state.orders=[{...payableOrder(state,skus[0]),paymentAvailable:false,status:'PAYOUT_SENT',inboundTxHash:inbound,payoutTxHash:outbound}];
    Object.assign(state.listings[0],{buyerWalletKey:wallet,status:'FILLED',buyTxHash:inbound,feeTxHash:outbound});
    await login();
    await page.evaluate(()=>{
      location.hash='/rewards';
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.lastCopy=value;}}});
    });
    for(const market of [false,true]){
      if(market){
        await page.evaluate(()=>location.hash='/market?tab=trade&view=orders');
        await button('History').click();
      }
      const refs=page.locator(market?'.exchange .collection details.refs':'#chest-orders details.refs');
      const link=refs.locator('a[href="https://tonviewer.com/transaction/'+inbound+'"]');
      const copy=refs.locator('[data-copy-ref="'+inbound+'"]');
      const summary=refs.locator('summary');
      await link.waitFor({state:'attached'});
      assert.equal(await link.getAttribute('rel'),'noopener noreferrer');
      assert.ok(await copy.getAttribute('aria-label'));
      assert.ok((await refs.textContent()).includes('1e1e1e…1e1e1e'));
      assert.equal(await refs.locator('svg').count(),0);
      // Long histories need no separator text nodes between flex children.
      assert.equal(await refs.locator('.verify-row,.verify-tools').evaluateAll(rows=>
        rows.every(row=>[...row.childNodes].every(n=>n.nodeType===Node.ELEMENT_NODE))),true);
      if(market)await refs.evaluate(el=>el.open=true);
      else await summary.press('Enter');
      await link.locator('svg').waitFor();
      await summary.click();
      await summary.click();
      assert.equal(await refs.locator('svg').count(),market?5:7);
      await page.evaluate(()=>window.lastCopy=null);
      await copy.click();
      assert.equal(await page.evaluate(()=>window.lastCopy),inbound);
    }
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

for (const surface of ['web','mini']) {
  test(surface+' · individual card, buy and cancel dialogs show one copy icon without signing',async t=>{
    const {page,state,login,errors,button}=await openCandidate(t,surface,{channels:{mini:surface==='mini'}});
    const listing=state.listings[0];
    const mine={...listing,cardId:'qc_abcdef000001',listingId:'qcl_abcdef000001',
      sellerUserId:wallet,sellerWalletKey:wallet,sellerWalletAddress:wallet};
    state.listings.push(mine);
    await login();
    state.requests.length=0;
    await page.evaluate(()=>location.hash='/market?tab=trade&view=buy');
    for (const [opener,card] of [[page.locator('.listing-info').first(),listing],[button('Buy'),listing],[button('Cancel listing'),mine]]){
      await opener.click();
      const dialog=page.locator('dialog.workbench[open]');
      const copy=dialog.locator('[data-copy-ref="'+card.cardId+'"]');
      await copy.waitFor({state:'attached'});
      // Dialogs carry their own icon before opening the disclosure, even
      // without any parent list handling the activation.
      assert.equal(await copy.locator('svg').count(),1);
      await dialog.locator('summary').press('Enter');
      await copy.locator('svg').waitFor();
      assert.equal(await copy.locator('svg').count(),1);
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'detached'});
    }
    assert.equal(state.requests.some(r=>r.method!=='GET'),false);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

for (const surface of ['web','mini']) {
  test(surface+' · repeated chest tools stay scoped to verified orders across refresh',async t=>{
    const {page,state,login,errors,origin}=await openCandidate(t,surface,{deferNavigation:true});
    state.config.presaleSaleWallet={address:team,legacyHotWalletAddress:state.config.presaleHotWallet.address};
    state.orders=[skus[0],skus[0],skus[1],skus[0],skus[0]].map((sku,i)=>{
      const orderId=String(i+1).repeat(32);
      const issuedCards=sku.guaranteedCardsEn.split(' + ').flatMap(part=>{
        const [count,tier]=part.split('×');
        return Array.from({length:Number(count)},()=>({tier}));
      });
      return {...payableOrder(state,sku),orderId,memo:'buy:'+orderId,status:'COMPLETED',
        cardDeliveryStatus:'DONE',paymentAvailable:false,inboundTxHash:(i+'a').repeat(32),
        payoutTxHash:(i+'b').repeat(32),issuedCards:i===3 ? [] : issuedCards};
    });
    state.orders[4].payTo=team;
    await page.goto(origin+'/?lang=en&theme=dark#/market');
    await login();
    await page.evaluate(()=>{
      window.shares=[];
      Object.defineProperty(navigator,'share',{value:async ({url})=>window.shares.push(url)});
      location.hash='/rewards';
    });
    const host=page.locator('#chest-orders');
    const shares=host.locator('.share-action');
    await shares.first().waitFor({state:'attached'});
    const summaries=host.locator('.order-compact details.refs > summary');
    assert.equal(await summaries.count(),4,'only verified deliveries should collapse');
    for (const summary of await summaries.all()) await summary.click();
    await shares.first().waitFor();
    assert.equal(await shares.count(),4);
    assert.equal(await host.locator('.make-poster').count(),4);
    const rows=host.locator('article');
    assert.deepEqual(await rows.evaluateAll(items=>items.map(item=>
      [...item.querySelectorAll('[data-copy-ref]')].map(b=>b.dataset.copyRef))),
      state.orders.map(o=>[o.orderId,friendlyWallet(o.payTo),o.inboundTxHash,o.payoutTxHash]));
    const amounts=await rows.evaluateAll(items=>items.map(item=>item.querySelector('.bill-row strong').textContent));
    assert.equal(amounts[0],amounts[1]);
    assert.notEqual(amounts[1],amounts[2]);
    assert.equal(amounts[0],amounts[4]);
    await shares.nth(1).press('Enter');
    await shares.nth(2).locator('svg').click();
    assert.deepEqual(await page.evaluate(()=>window.shares),skus.slice(0,2).map(({skuId})=>surface==='mini'
      ? 'https://t.me/A9_TonBot?startapp=shop_'+skuId+'_CAND01'
      : 'https://a9.lat/#/market?sku='+skuId+'&ref=CAND01'));
    await host.locator('.make-poster').nth(1).press('Enter');
    const poster=page.locator('dialog.poster[open]');
    await poster.waitFor({timeout:15000});
    await poster.locator('.moment-close').click();
    await shares.first().evaluate(el=>window.previousShare=el);
    state.orders=state.orders.map(o=>({...o,issuedCards:[]}));
    await page.locator('.refresh-vault').click();
    await shares.first().waitFor({state:'detached'});
    await page.evaluate(()=>window.previousShare.click());
    assert.equal(await page.evaluate(()=>window.shares.length),2);
    const previous=await rows.allTextContents();
    state.orders=[state.orders[0],{...state.orders[1],walletAddress:team,orderId:'f'.repeat(32)}];
    await page.locator('.refresh-vault').click();
    await host.locator(':scope > p:not(.loading-sheen)').waitFor();
    assert.deepEqual(await rows.allTextContents(),previous);
    assert.equal(await host.locator('[data-copy-ref="'+'f'.repeat(32)+'"]').count(),0);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

for (const surface of ['web','mini']) {
  test(surface+' · late payment feed and next page preserve the open receipt and copy focus',async t=>{
    const {page,state,login,button,errors}=await openCandidate(t,surface,{
      viewport:{width:320,height:568},channels:{web:true,mini:true},
    });
    await login();
    const trade='1d'.repeat(32),fee='2f'.repeat(32);
    const sale={...state.listingTemplate,role:'buyer',buyerWalletKey:wallet,status:'FILLED',buyTxHash:trade,feeTxHash:fee};
    const listed={...state.listingTemplate,role:'seller',sellerWalletKey:wallet,listingId:'qcl_000000000002'};
    const later=Promise.withResolvers();
    t.after(()=>later.resolve());
    await page.route('**/api/cards/payment-intents',async route=>{
      if(route.request().method()==='GET') await later.promise;
      return route.fallback();
    });
    await page.route('**/api/market/orders/mine*',route=>{
      const req=route.request();
      if(req.method()!=='GET')return route.fallback();
      const next=new URL(req.url()).searchParams.get('cursor');
      const data=next ? {items:[{...sale,listingId:'qcl_000000000003',status:'CANCELLED'}]} :
        {items:[listed,sale],nextCursor:'more'};
      return route.fulfill({headers:{'access-control-allow-origin':req.headers().origin||'*',
        'access-control-allow-credentials':'true'},json:{ok:true,data}});
    });
    await page.evaluate(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async v=>window.copies.push(v)}});
      window.copies=[];
      location.hash='/market?tab=trade&view=orders';
    });
    await button('My listings').click();
    const controls=page.locator('.trade-order .manage button');
    await controls.first().waitFor();
    await page.evaluate(()=>document.fonts.ready);
    assert.deepEqual(await controls.evaluateAll(nodes=>nodes.map(node=>{
      const {left,right,top,bottom}=node.getBoundingClientRect();
      return [top+3,bottom-3].every(y=>node.contains(document.elementFromPoint((left+right)/2,y)));
    })),[true,true]);
    await button('History').click();
    const refs=page.locator('.trade-order .refs').first();
    await refs.locator('summary').press('Enter');
    await refs.getByText('Updated',{exact:true}).waitFor();
    const copy=button('Copy Fee receipt');
    await copy.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>window.copies.length);
    const response=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().endsWith('/api/cards/payment-intents'));
    later.resolve();
    await (await response).finished();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.deepEqual(await page.evaluate(()=>window.copies),[fee]);
    assert.equal(await refs.evaluate(n=>n.open && n.contains(document.activeElement)),true);
    await button('Load more').click();
    await page.locator('.trade-order').nth(1).waitFor();
    assert.equal(await refs.evaluate(n=>n.open),true);
    assert.equal(await refs.locator('a').count(),2);
    assert.equal(await refs.getByText('Updated',{exact:true}).count(),1);
    assert.equal(await refs.locator('[data-copy-ref="'+trade+'"]').getAttribute('aria-label'),'Copy Trade receipt');
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

const {chromium,webkit}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');
for (const engine of [chromium,webkit]) {
  test(engine.name()+' · long history keeps the last keyboard receipt reachable without moving the folded list',async t=>{
    const {page,state,button,login,errors}=await openCandidate(t,'mini',{engine,viewport:{width:320,height:568}});
    state.listings=Array.from({length:50},(_,i)=>({...state.listingTemplate,listingId:'qcl_'+String(i+1).padStart(12,'0'),
      buyerWalletKey:wallet,status:'FILLED',buyTxHash:(i+1).toString(16).padStart(64,'0')}));
    await login();
    await page.evaluate(()=>location.hash='/market?tab=trade&view=orders');
    await button('History').click();
    const cards=page.locator('.collection .trade-order');
    await cards.nth(49).waitFor({state:'attached'});
    await page.evaluate(()=>document.fonts.ready);
    const height=()=>cards.evaluateAll(nodes=>nodes[0].parentElement.offsetHeight);
    const folded=await height();
    const refs=cards.last().locator('details');
    const toggle=refs.locator('summary');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await refs.locator('a svg').first().waitFor();
    assert.ok(await height()>folded);
    assert.ok(await refs.evaluate(el=>el.open && el.contains(document.activeElement)));
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.equal(await cards.last().evaluate(n=>getComputedStyle(n).contentVisibility),'visible');
    await toggle.press('Enter');
    await cards.first().locator('summary').focus();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.equal(await cards.last().evaluate(n=>getComputedStyle(n).contentVisibility),'visible');
    assert.equal(await height(),folded);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

for (const surface of ['web','mini']) {
  test(surface+' · new guest prompt can sign in on Orders and private lists detach on navigation',async t=>{
    const {page,state,errors,button}=await openCandidate(t,surface);
    await page.locator('[data-chest]').first().waitFor();
    const visit=async view=>{
      await page.evaluate(view=>location.hash='/market?tab=trade&view='+view,view);
      await page.locator('.m-subtabs a[aria-current][href$="view='+view+'"]').waitFor();
    };
    await visit('buy');
    const prompt=await page.locator('#app > .tx-list').elementHandle();
    const signIn=await page.locator('#app > .tx-list button').elementHandle();
    await visit('sell');
    await visit('orders');
    assert.equal(await prompt.evaluate(el=>el.isConnected),true);
    assert.equal(await signIn.evaluate(el=>el.isConnected),false);
    const current=await page.locator('#app > .tx-list button').elementHandle();
    await current.click();
    await button('History').waitFor();
    assert.equal(await prompt.evaluate(el=>el.isConnected),false);
    assert.equal(await current.evaluate(el=>el.isConnected),false);
    const orders=await page.locator('#app > .tx-list').elementHandle();
    await visit('buy');
    await page.locator('.buy-controls').waitFor();
    assert.equal(await orders.evaluate(el=>el.isConnected),false);
    assert.equal(await page.locator('#app > .tx-list').count(),1);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}
