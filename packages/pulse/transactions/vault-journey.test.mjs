import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openCandidate,wallet,team} from '../candidate-fixture.mjs';
import {transactions} from '../transactions.mjs';
import {friendlyWallet} from './client.js';
const {webkit,chromium}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');

for(const [engine,surface] of [[webkit,'web'],[chromium,'web'],[chromium,'mini']]){
  test(engine.name()+' '+surface+' · touch both vault chips, reject, timeout, retry, invalidate late results',async t=>{
    const {page,origin,state,errors}=await openCandidate(t,surface,{engine,hasTouch:true,deferNavigation:true,viewport:{width:393,height:710}});
    await page.addInitScript(()=>{
      window.calls=[];
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText(text){
        calls.push(text);
        if(window.behavior==='hang')return new Promise(resolve=>window.finish=resolve);
        if(window.behavior==='reject')return Promise.reject(new Error());
        if(window.behavior==='throw')throw Error();
        return Promise.resolve();
      }}});
    });
    await page.goto(origin+'/?lang=zh&theme=dark#/rewards');
    await page.locator('.guest-card [data-connect]').tap();
    const field=page.locator('.vault-copy textarea');
    const address=page.locator('.wallet-line .address');
    const invite=page.locator('.wallet-line .invite-code');
    await page.locator('.member-amount').waitFor();
    for(const chip of [address,invite]){
      assert.ok(await chip.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.width>=44 && r.height>=44 && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
      }));
      await chip.tap();
      await page.locator('.vault-copy').filter({hasText:'已复制'}).waitFor();
    }
    assert.deepEqual(await page.evaluate(()=>calls),[friendlyWallet(wallet),'CAND01']);
    await page.evaluate(()=>window.behavior='reject');
    await address.tap();
    await field.waitFor();
    assert.equal(await field.inputValue(),friendlyWallet(wallet));
    await field.tap();
    assert.ok(await field.evaluate(e=>e.selectionStart===0 && e.selectionEnd===e.value.length));
    await page.evaluate(()=>window.behavior='hang');
    await invite.tap();
    await page.locator('.wallet-line button[aria-busy=true]').waitFor();
    await field.waitFor();
    assert.equal(await field.inputValue(),'CAND01');
    await page.evaluate(()=>window.behavior='throw');
    await address.tap();
    await page.evaluate(()=>window.finish());
    assert.equal(await field.inputValue(),friendlyWallet(wallet));
    await page.evaluate(()=>window.behavior='ok');
    await invite.press('Enter');
    await page.locator('.vault-copy').filter({hasText:'已复制'}).waitFor();
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:undefined}));
    await address.tap();
    await field.waitFor();
    assert.equal(await field.inputValue(),friendlyWallet(wallet));
    await page.evaluate(()=>{
      window.old=document.querySelector('.wallet-line .invite-code');
      location.hash='/round';
    });
    await field.waitFor({state:'detached'});
    await page.evaluate(()=>old.click());
    assert.equal(await page.evaluate(()=>calls.length),6);
    assert.deepEqual(state.submissions,[]);
    assert.deepEqual(errors,[]);
  });
}

test('wallet change during an outstanding clipboard request erases private feedback and detached copy controls',async t=>{
  const {page,login,state}=await openCandidate(t,'web',{deferNavigation:true});
  await page.route('**/wallet.js*',r=>r.fulfill({contentType:'text/javascript',body:`
    export function walletProvider(onChange){let account;
      window.switchOwner=()=>onChange(account={address:'${team}',chain:'-239'});
      return {current:()=>account,disconnect:async()=>{},connect:async payload=>{
        const r=await window.candidateConnect(payload);account=r.account;onChange(account);return r;
      }};
    }
  `}));
  await page.goto('https://a9.lat/?lang=en#/market');
  await login();
  state.orders=Array.from({length:530},(_,i)=>({...state.orderTemplate,orderId:(1+i).toString(16).padStart(32,'0'),status:'EXPIRED'}));
  await page.evaluate(()=>{
    window.jobs=[];window.stopped=[];
    window.requestIdleCallback=cb=>jobs.push(cb);
    window.cancelIdleCallback=id=>stopped.push(id);
    location.hash='/rewards';window.copies=0;
    Object.defineProperty(navigator,'clipboard',{value:{writeText:()=>{copies++;return new Promise(r=>window.done=r);}}});
  });
  await page.waitForFunction(()=>jobs.length===1);
  assert.equal(await page.locator('#chest-orders article').count(),12);
  await page.evaluate(()=>jobs[0]());
  assert.equal(await page.evaluate(()=>jobs.length),2);
  await page.evaluate(()=>location.hash='/round');
  await page.waitForFunction(()=>stopped.includes(2));
  await page.evaluate(()=>location.hash='/rewards');
  await page.waitForFunction(()=>jobs.length===3);
  await page.evaluate(()=>jobs[1]()); // A cancelled job cannot take over the new list.
  await page.locator('.wallet-line .invite-code').click();
  await page.evaluate(()=>{
    window.old=document.querySelector('.address[data-copy-ref]');switchOwner();
  });
  await page.locator('.guest-card').waitFor();
  await page.evaluate(()=>{old.click();done();jobs[2]();});
  assert.deepEqual(await page.evaluate(()=>[jobs.length,stopped]),[3,[2,3]]);
  assert.equal(await page.evaluate(()=>copies),1);
  assert.equal(await page.locator('.vault-copy,.wallet-line').count(),0);
  assert.doesNotMatch(await page.locator('body').innerText(),/CAND01|Copied/);
  assert.equal(state.submissions.length,0);
});

test('ledger uses bounded personal pages, explicit chain reads and hides amounts across account or filter changes',async t=>{
  const {page,login,state}=await openCandidate(t,'web',{viewport:{width:320,height:568}});
  await login();
  const sample={id:'chest:1',time:1790000000,type:'purchase',status:'COMPLETED',flows:[
    {asset:'GRAM',direction:'out',raw:'5050000000'},{asset:'A9',direction:'in',raw:'8765000000000'}],detail:{deliveryStatus:'DONE',cardCount:2}};
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  let reads=0,chain=0;
  await page.route(/\/api\/cards\/(chain-)?activity\?view=ledger/,async route=>{
    const u=new URL(route.request().url()),cat=u.searchParams.get('category');
    if(route.request().method()!=='GET')return route.fallback();
    const data={walletKey:wallet,items:[sample],nextCursor:null};
    if(u.pathname.endsWith('chain-activity')){
      chain++;Object.assign(data,{status:'unavailable',items:[{...sample,id:'c',type:'claim',status:'SUBMITTED',flows:[],detail:{rewardRaw:'123000000000'}}]});
    }else if(cat==='cards') {
      started.resolve();await hold.promise;
    }else if(cat==='other')data.walletKey=team;
    else if(cat==='round')data.items=[];
    else if(u.searchParams.has('cursor')){
      assert.equal(u.searchParams.get('cursor'),'page & 2');
      const fusion={...sample,id:'fusion:2',type:'fuse',flows:[]};
      data.items=[sample,fusion,fusion];
      data.nextCursor='page & 2';
    }
    else {reads++;data.nextCursor='page & 2';}
    await route.fulfill({headers:{'access-control-allow-origin':'https://a9.lat','access-control-allow-credentials':'true'},json:{ok:true,data}});
  });
  await page.evaluate(()=>location.hash='/rewards');
  const entry=page.locator('.ledger-entry'),filter=page.locator('.ledger-filter');
  await entry.waitFor();
  assert.equal(reads,1);assert.equal(chain,0);
  assert.match(await entry.innerText(),/−5\.05 GRAM/);
  assert.match(await entry.innerText(),/\+8,765 A9/);
  await entry.locator('summary').click();
  await page.locator('.ledger-info').waitFor();
  await page.locator('.member-wallet .privacy').click();
  assert.doesNotMatch(await entry.innerHTML(),/8,765|5\.05/);
  await page.locator('.member-wallet .privacy').click();
  await page.locator('.vault-ledger').getByText('Next',{exact:true}).click();
  await entry.filter({hasText:'Fusion'}).waitFor();
  assert.doesNotMatch(await entry.innerText(),/0 A9|0 GRAM/);
  assert.equal(await entry.count(),1);
  assert.ok(await page.locator('.vault-ledger').getByText('Next',{exact:true}).isDisabled());
  await page.locator('.vault-ledger').getByText('Previous',{exact:true}).click();
  await entry.filter({hasText:'Chest purchase'}).waitFor();
  await page.locator('.vault-ledger').getByText('Next',{exact:true}).click();
  await entry.filter({hasText:'Fusion'}).waitFor();
  await filter.selectOption('cards');await started.promise;
  await filter.selectOption('round');
  await page.getByText('No matching records yet').waitFor();
  hold.resolve();
  await filter.selectOption('other');
  await page.locator('.ledger-note').filter({hasText:'Try again'}).waitFor();
  assert.equal(await entry.count(),0);
  await filter.selectOption('chain');
  await entry.locator('summary').click();
  await page.locator('.ledger-info').waitFor();
  assert.match(await entry.innerText(),/Receipt unverified/);
  assert.match(await entry.innerText(),/123 A9/);
  assert.equal(chain,1);
  assert.equal(state.submissions.length,0);
});

test('100 historical orders render at most 12 at once and pending jump finds a later page without another read',async t=>{
  const {page,state,login}=await openCandidate(t,'web');
  const now=Math.floor(Date.now()/1000);
  state.orders=Array.from({length:100},(_,i)=>({...state.orderTemplate,orderId:i.toString(16).padStart(32,'0'),
    status:i===72?'PENDING_PAYMENT':'CANCELLED',serverNow:now,expiresAt:now+10,canCancel:false,paymentAvailable:false,actionReason:'CHECKING'}));
  await login();
  await page.evaluate(()=>location.hash='/rewards');
  const host=page.locator('#chest-orders');
  await host.locator('article').first().waitFor();
  assert.equal(await host.locator('article').count(),12);
  await page.locator('.vault-next').click();
  await host.locator('article').first().getByText('Awaiting payment confirmation',{exact:true}).waitFor();
  await host.getByText('Next',{exact:true}).click();
  assert.equal(state.requests.filter(r=>r.path.startsWith('/api/presale/orders/')).length,1);
  assert.equal(state.submissions.length,0);
});

for (const extra of [null,'120000000']) test('direct review keeps applicable fee and zoomed controls reachable · '+extra,async t=>{
  const dir=await mkdtemp(join(tmpdir(),'a9-review-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=join(dir,'web');
  await transactions({surface:'web',out:source,direct:true});
  const {page,state,origin}=await openCandidate(t,'web',{source,viewport:{width:320,height:568},deferNavigation:true,hasTouch:true});
  state.loggedIn=true;
  state.config.presaleHotWallet.userFaultFeeNano=extra;
  await page.goto(origin+'/?lang=zh#/market');
  await page.locator('[data-chest=chest_silver]').tap();
  const root=page.locator('.direct-detail');
  await root.waitFor();
  const text=await root.innerText();
  assert.match(text,/5\.05 GRAM/);
  assert.match(text,/0\.06 GRAM/);
  assert.match(text,/0\.03 GRAM/);
  assert.equal(text.includes('0.12 GRAM'),!!extra);
  assert.match(text,/网络费另计/);
  await page.evaluate(()=>document.querySelectorAll('dialog[open] :is(p,span,button,summary,strong,small)').forEach(n=>n.style.fontSize='20px'));
  await root.locator('summary').tap();
  const info=await root.locator('details').innerText();
  if(extra)assert.match(info,/不叠加/);
  else assert.doesNotMatch(info,/用户原因|较高|个人操作/);
  for (const node of [root.locator('.buy-total strong'),page.locator('[data-direct="1"]')]){
    await node.scrollIntoViewIfNeeded();
    assert.ok(await node.evaluate(n=>{
      const r=n.getBoundingClientRect();
      return r.x>=0 && r.right<=innerWidth+1 && r.top>=0 && r.bottom<=innerHeight+1 &&
        n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }));
  }
  assert.equal(state.submissions.length,0);
});

for(const surface of ['web','mini']){
  test(surface+' · defer unopened vault panels, restore a hidden draft on repaint and isolate it by route',async t=>{
    const {page,origin,state,errors}=await openCandidate(t,surface,{deferNavigation:true,viewport:{width:393,height:710}});
    state.notifications={tgUserId:'mock',settlementPush:false};
    state.ledger=[{id:'1',time:8640000000001,type:'reward',status:'COMPLETED',
      flows:[{asset:'A9',direction:'in',raw:'7500000000'}]}];
    await page.goto(origin+'/?lang=en#/rewards');
    await page.locator('.guest-card [data-connect]').click();
    const draft=page.locator('.benefits input[data-draft]');
    const amount=page.locator('.member-amount');
    const entry=page.locator('.ledger-entry');
    const visits=()=>state.requests.filter(r=>r.path==='/api/me/notifications').length;
    await amount.waitFor();
    await entry.waitFor();
    assert.match(await entry.innerText(),/Time unknown/);
    assert.equal(await draft.count(),0);
    assert.equal(visits(),0);
    await entry.locator('summary').click();
    await page.locator('.ledger-info').waitFor();
    assert.doesNotMatch(await entry.innerText(),/Invalid Date/);
    await page.locator('.member-wallet .privacy').click();
    assert.match(await amount.innerText(),/••••/);
    assert.doesNotMatch(await entry.innerText(),/7\.5/);
    const tab=name=>page.locator('.vault-tabs [data-view='+name+']').click();
    await tab('benefits');
    await draft.fill('local-draft');
    await tab('orders');
    await page.locator('[data-action=language]').first().click();
    assert.equal(await draft.isVisible(),false);
    await tab('benefits');
    assert.equal(await draft.inputValue(),'local-draft');
    await tab('settings');
    await page.locator('.notification-settings [role=switch]').waitFor();
    await tab('orders');
    await tab('settings');
    assert.equal(visits(),1);
    await page.evaluate(()=>location.hash='/round');
    await page.locator('.tx-quest:not([data-pending])').waitFor();
    assert.equal(await page.evaluate(()=>window.scrollY),0);
    await page.evaluate(()=>location.hash='/rewards?view=benefits');
    await draft.waitFor();
    assert.equal(await draft.inputValue(),'');
    assert.deepEqual(state.submissions,[]);
    assert.deepEqual(errors,[]);
  });
}

for (const engine of [webkit,chromium]) test(engine.name()+' · received amount stays together when there is room, enlarged values still fit',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'a9-received-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=join(dir,'web');
  await transactions({surface:'web',out:source,direct:true});
  const {page,state,origin}=await openCandidate(t,'web',{engine,source,viewport:{width:393,height:710},deferNavigation:true,hasTouch:true});
  state.loggedIn=true;
  await page.goto(origin+'/?lang=zh#/market');
  await page.locator('[data-chest=chest_silver]').tap();
  const amount=page.locator('.direct-detail .buy-summary .buy-line strong[title]');
  await amount.waitFor();
  assert.match(await amount.innerText(),/8,000\s+A9/);
  for(const width of [393,320,430,393]){
    await page.setViewportSize({width,height:710});
    const rows=await page.locator('.direct-detail .buy-line strong').evaluateAll(async elements=>{
      await document.fonts.ready;
      return elements.map(el=>{
        const range=document.createRange();
        range.selectNodeContents(el);
        const lines=new Set(Array.from(range.getClientRects(),r=>Math.round(r.top)));
        return {lines:lines.size,space:el.clientWidth-range.getBoundingClientRect().width};
      });
    });
    assert.ok(rows.length>=8);
    assert.ok(rows.every(r=>r.lines===1 && r.space>0),JSON.stringify({width,rows}));
  }
  await page.setViewportSize({width:320,height:568});
  assert.ok(await amount.evaluate(el=>{
    el.style.fontSize='24px';
    el.textContent='888,888,888,888,888.88 A9';
    return el.scrollWidth<=el.clientWidth+1 && el.parentElement.scrollWidth<=el.parentElement.clientWidth+1;
  }));
  assert.equal(state.submissions.length,0);
});
