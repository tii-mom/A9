// Offline visual QA. Run from the repository root. Both hosts and every API
// response are intercepted. The only wallet implementation is a local fixture.
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile,mkdtemp} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {transactions} from './transactions.mjs';
import {openCandidate,payableOrder,wallet,card,skus} from './candidate-fixture.mjs';
import {CHEST_REFERRAL_CARD_REWARDS,QUEST_CARD_TIERS} from '../../backend/src/quest-card-engine.mjs';

const {webkit}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const out=resolve('output/flagship-v5');
const base=process.argv.includes('--before');
const shots=join(out,base?'original':'v51');
await mkdir(shots,{recursive:true});
const build=base?join(out,'base'):join(await mkdtemp(join(out,'local-')),'clients');
const surfaces=['web','mini'];
if(!base)await transactions({surface:'both',out:build});
const screens=[[390,844],[375,812],[320,568],[430,932],[1280,900],[390,664]];
const matrix=[];
for(const [width,height] of screens)for(const surface of surfaces)
  for(const [lang,theme] of [['zh','dark'],['en','light'],['zh','light'],['en','dark']])
    matrix.push({width,height,surface,lang,theme});
if(!base)for(const [width,height] of [screens[0],screens[1],screens[5]])
  matrix.push({width,height,surface:'web',lang:'zh',theme:'dark',safari:true});
const sample=process.argv.includes('--sample');
const selected=sample?matrix.filter((_,i)=>[0,5,17,26,32,45,50].includes(i)):matrix;
const cases=[];
const makeId=(prefix,i)=>prefix+String(i).padStart(12,'0');
function prepare(s) {
  s.config.poolState.currentRoundId=0;
  s.config.chestMall.openEnabled=true;
  s.config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
  s.rounds=[];
  s.notifications={tgUserId:'fixture',settlementPush:true};
  s.gramNano='32061948273';
  s.balance='8245690135087';
  s.newbie={newbieClaimed:false,newbieQuota:{claimable:true,perUserCount:20}};
  s.starter=[{tier:'bronze',chestId:'ch_000000000011',labelZh:'免费青铜箱',labelEn:'Bronze',slotIndex:1,status:'READY',requiredAssists:0,currentAssists:0},
    {tier:'silver',chestId:'ch_000000000012',labelZh:'白银双人箱',labelEn:'Silver Co-Op',slotIndex:1,status:'LOCKED',requiredAssists:2,currentAssists:0}];
  Object.assign(s.tickets[0],{rewardClaimedRaw:'200000000000',claimableRewardRaw:'180000000000',lockedRemainingRaw:'620000000000'});
  s.cards.push(card(makeId('qc_',451),'T4'),card(makeId('qc_',452),'T3'));
  const now=Math.floor(Date.now()/1000);
  s.listings=['T1','T2','T2','T3','T4','T5'].map((tier,i)=>({...s.listingTemplate,
    listingId:makeId('qcl_',i+1),cardId:makeId('qc_',500+i),tier,faceValueRaw:QUEST_CARD_TIERS[tier].faceValueRaw,
    askA9Raw:String([10n,100n,125n,890n,10000n,85000n][i]*1000000000n),createdAt:now-i*10,
    ...(i===1?{sellerWalletKey:wallet,sellerWalletAddress:wallet}:{})}));
  const id=makeId('qcl_',101);
  const order={...s.listingTemplate,buyerWalletKey:wallet,buyerWalletAddress:wallet,listingId:id,
    orderMemo:'A9MKT:'+id+':1234abcd',status:'LOCKED',lockUntil:now+170};
  s.listings.push(order,{...order,listingId:makeId('qcl_',102),status:'FILLED',buyTxHash:'a2'.repeat(32),feeTxHash:'a3'.repeat(32)});
  s.pendingIntents=[{kind:'FUSE',tier:'T1',intentId:'qpi_'+'1'.repeat(24),expiresAt:now+255,amountRaw:'5000000000',status:'PENDING'}];
  const completed=payableOrder(s,skus[0]);
  s.orders=[{...completed,status:'COMPLETED',inboundTxHash:'4a'.repeat(32),payoutTxHash:'4b'.repeat(32),
    issuedCards:[{tier:'T2'},{tier:'T2'},{tier:'T2'}],paymentAvailable:false,cardDeliveryStatus:'DONE'}];
}
// Read the actual composited gradient under the glyphs, including the engraved
// rings and translucent action chips. Keep text in layout for the second shot.
async function vaultContrast(p){
  const vault=p.locator('.tx-vault .member-wallet');
  const selector='h2,.member-amount,.member-amount small,.gram,.wallet-line button';
  const areas=await vault.evaluate((card,selector)=>{
    const base=card.getBoundingClientRect(),result=[];
    for(const el of card.querySelectorAll(selector)){
      if(getComputedStyle(el).color!=='rgb(4, 9, 12)')throw Error('Wrong vault ink on '+el.className);
      for(const child of el.childNodes){
        if(child.nodeType!==Node.TEXT_NODE || !child.data.trim())continue;
        const range=document.createRange();
        range.selectNodeContents(child);
        for(const r of range.getClientRects())result.push([r.x-base.x,r.y-base.y,r.width,r.height]);
      }
    }
    return result;
  },selector);
  assert.ok(areas.length>=5);
  const png=await p.screenshot({type:'png',clip:await vault.boundingBox(),scale:'css',
    style:'.tx-vault .member-wallet :is('+selector+'){color:transparent!important;text-shadow:none!important}'});
  const min=await p.evaluate(async({areas,encoded})=>{
    const bitmap=await createImageBitmap(new Blob([Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))],{type:'image/png'}));
    const canvas=document.createElement('canvas');
    canvas.width=bitmap.width;canvas.height=bitmap.height;
    const ctx=canvas.getContext('2d');
    ctx.drawImage(bitmap,0,0);
    bitmap.close();
    const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data;
    const lin=Array.from({length:256},(_,i)=>i/255<=.04045?i/3294.6:((i/255+.055)/1.055)**2.4);
    const lum=(r,g,b)=>.2126*lin[r]+.7152*lin[g]+.0722*lin[b];
    let lowest=1;
    for(const [x,y,w,h] of areas)for(let v=Math.ceil(y);v<y+h;v++)for(let u=Math.ceil(x);u<x+w;u++){
      const i=4*(v*canvas.width+u);
      lowest=Math.min(lowest,lum(pixels[i],pixels[i+1],pixels[i+2]));
    }
    return (lowest+.05)/(lum(4,9,12)+.05);
  },{areas,encoded:png.toString('base64')});
  assert.ok(min>=4.5,'Vault text contrast '+min);
  return Math.floor(min*100)/100;
}
async function review(options){
  const {width,height,surface,lang,theme,safari}=options;
  const name=[surface,lang,theme,width+'x'+height,safari?'webkit':'chromium'].join('-');
  let cleanup;
  const visible=[];
  const {page:p,state:s,login,errors,origin}=await openCandidate({after:f=>cleanup=f},surface,{
    source:join(build,surface),viewport:{width,height},deferNavigation:true,channels:{web:true,mini:true},
    density:width<760?2:1.5,...(safari?{engine:webkit}:{})});
  prepare(s);
  const loc=q=>p.locator(q).first();
  const wait=q=>loc(q).waitFor();
  const click=q=>loc(q).click();
  const go=async (hash,selector)=>{
    await p.evaluate(h=>location.hash='/'+h,hash);
    await wait(selector);
  };
  const settle=()=>p.evaluate(async()=>{
    await document.fonts.ready;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  });
  const close=async()=>{await p.keyboard.press('Escape');await p.locator('dialog[open]').waitFor({state:'detached'});};
  const fresh=()=>s.requests.filter(r=>r.path.startsWith('/api/user/') && r.query.includes('view=balance') && r.query.includes('fresh=1')).length;
  const assertPage=async key=>{
    const failures=await p.evaluate(theme=>{
      const bad=[];
      const doc=document.documentElement;
      const root=getComputedStyle(doc);
      const palette=theme==='dark'?['#03090c','#31f92e','#112c1a']:['#f4f7f4','#08702d','#d5fbd4'];
      ['--bg','--accent','--limebg','--green'].forEach((token,i)=>{
        if(root.getPropertyValue(token).trim().toLowerCase()!==[...palette,'#31f92e'][i])bad.push(token);
      });
      for(const el of document.querySelectorAll('.quest-entry .primary,.exchange .primary,.gift-result .primary,.ratio,.tier-filter [aria-pressed=true],.price-chips [aria-pressed=true]')){
        const s=getComputedStyle(el);
        if(s.color!=='rgb(4, 9, 12)' || s.backgroundColor!=='rgb(49, 249, 46)' || Number(s.fontWeight)<600)
          bad.push([el.className,s.color,s.backgroundColor,s.fontWeight].join(' '));
      }
      if(matchMedia('(prefers-reduced-motion:reduce)').matches)
        for(const el of document.querySelectorAll('.scale-values i,.hour-track i:nth-child(8)'))
          if(getComputedStyle(el,'::before').animationName!=='none')bad.push('reduced motion');
      if(doc.scrollWidth>innerWidth || document.body.scrollWidth>innerWidth)bad.push('document width '+doc.scrollWidth);
      if(document.querySelector('main footer,.links,[data-practice],.try-round'))bad.push('obsolete entry');
      const selectors='.m-top,.m-tabs,.m-tabs a,.m-subtabs,.m-subtabs a,.m-sku,.m-wallet a,.m-grid,.chest-offer,.listing,.offer-grid,.sale-card,.forge-row,.exchange .panel,.exchange button,.exchange select,.exchange input,.m-live button,.tx-vault>.panel,.vault-tabs,.workbench .sheet,.workbench .btn,#modal[open] button';
      for(const el of document.querySelectorAll(selectors)){
        const b=el.getBoundingClientRect();
        if(!b.width || !b.height)continue;
        const edge=el.matches('.sheet')?0:5;
        if(b.right>innerWidth-edge+.1 || b.left<edge-.1 || el.clientWidth && el.scrollWidth>el.clientWidth+1)
          bad.push([el.tagName,el.className,Math.round(b.left),Math.round(b.right),el.scrollWidth,el.clientWidth].join(' '));
      }
      if(!document.querySelector('.book-link'))bad.push('missing header link');
      return bad;
    },theme);
    assert.deepEqual(failures,[],name+' '+key+' '+failures.slice(0,5).join(', '));
  };
  const shot=async(key,mask=[])=>{
    await p.mouse.move(0,0);
    await settle();
    if(!base)await assertPage(key);
    await p.screenshot({path:join(shots,name+'-'+key+'.jpg'),type:'jpeg',quality:94,animations:'disabled',mask});
    visible.push(key);
  };
  const positions=selectors=>p.evaluate(sel=>[...document.querySelectorAll(sel)].map(n=>{
    const {x,y,width,height}=n.getBoundingClientRect();
    return [x,y+scrollY,width,height];
  }),selectors);
  const quest='.quest-stage,.quest-scale,.quest-entry,.quest-tools,.quest-caution';
  const assets='.member-wallet,.member-locked,.member-dial,.member-assets,.member-tier,.vault-tabs';
  let shifts=0,heroContrast;
  try {
    await p.addInitScript(()=>{
      window.issues=[];
      window.addEventListener('securitypolicyviolation',e=>issues.push(e.violatedDirective));
      const original=Storage.prototype.setItem;
      Storage.prototype.setItem=function(...args){issues.push('storage write');return original.apply(this,args);};
    });
    const gate=Promise.withResolvers();
    s.configGate=gate.promise;
    await p.goto(origin+'/?lang='+lang+'&theme='+theme+'#/round',{waitUntil:'domcontentloaded'});
    await wait('[data-pending]');
    await wait('header nav');
    await shot('loading');
    const loading=await positions(quest);
    gate.resolve();
    await wait('.price-wait');
    await shot('quest');
    if(!base){
      assert.deepEqual(await positions(quest),loading,name+' quest loading layout');
      assert.equal(await p.locator('.hour-track i').count(),12);
      const price=await loc('.target-scale').innerText();
      assert.ok(price.includes('$0.00116') && price.includes('$0.00174') && price.includes('+50%'));
      assert.equal(await p.evaluate(()=>document.documentElement.scrollHeight<=innerHeight &&
        (innerWidth>760 || document.querySelector('.quest-caution').getBoundingClientRect().bottom<=document.querySelector('header nav').getBoundingClientRect().top)),true,name+' quest height');
      await click('[data-action=guide]');
      await shot('guide');
      await click('[data-guide="1"]');
      await shot('pool');
      assert.equal(await p.locator('.start-guide .resource-links>*').count(),4);
      await click('.start-guide [data-action=about]');
      await wait('.verify-project .genesis');
      await shot('proof');
      await close();
      await click('[data-action=expand-price]');
      await shot('prices');
      await close();
    }
    if(safari){
      assert.equal(errors.length,0,errors.join(',').slice(0,160));
      assert.deepEqual(await p.evaluate(()=>issues),[]);
      return;
    }
    if(!base){
      for (const [route,selector] of [['rewards','.tx-vault.tx-guest'],['team','.tx-squad.tx-guest'],
        ['market?tab=trade&view=buy','.m-live+.tx-list .primary'],
        ['market?tab=trade&view=sell','.m-live+.tx-list .primary'],
        ['market?tab=trade&view=orders','.m-live+.tx-list .primary'],
        ['market?tab=fusion','.m-live+.tx-list .primary']]){
        await go(route,selector);
        if(route.startsWith('market')) await wait('.m-live a[aria-current][href="#/'+route+'"]');
        await settle();
        await assertPage('guest '+route);
      }
    }
    await go('market','.m-sku');
    await login();
    await shot('chests');
    await click('[data-chest="chest_bronze"]');
    await wait('.buy-total');
    if(!base)await p.waitForFunction(()=>!!document.querySelector('.buy-total .m-chest-art')?.style.getPropertyValue('--atlas'));
    await shot('bronze');
    await close();
    const read=Promise.withResolvers();
    if(!base)s.balanceGate=read.promise;
    const balanceCount=()=>s.requests.filter(r=>r.path.startsWith('/api/user/') && r.query.includes('view=balance')).length;
    const atEntry=balanceCount();
    await go('rewards','.member-wallet');
    if(!base){
      await wait('.member-wallet .v-placeholder');
      const skeleton=await positions(assets);
      await shot('vaultLoading');
      read.resolve();
      await wait('.member-amount');
      assert.deepEqual(await positions(assets),skeleton,name+' vault slots');
      assert.equal(await loc('.gram').innerText(),'≈32.06 GRAM');
      assert.equal(await loc('.gram').getAttribute('title'),'32.061948273 GRAM');
      assert.ok(await loc('.wallet-line').evaluate(row=>{
        const [gram,address,invite]=Array.from(row.children,n=>n.getBoundingClientRect());
        return [address,invite].every(r=>r.width>=44 && r.height>=44) && gram.height<=24 && gram.right<=address.left && address.right<=invite.left && invite.right<=row.getBoundingClientRect().right+0.5;
      }),name+' GRAM and copy controls');
      assert.equal(await p.locator('.member-tier').count(),5);
    }
    await wait('#chest-orders .order-share button');
    await shot('vault');
    if(!base){
      assert.equal(balanceCount()-atEntry,1,name+' one initial balance read');
      heroContrast=await vaultContrast(p);
      if(width===390 && height===844 && lang==='zh'){
        // Keep the 895px budget for the original sections. This fixture now
        // also shows the pending shortcut and the empty, filterable ledger.
        const layout=await p.evaluate(()=>{
          const rect=q=>document.querySelector(q).getBoundingClientRect();
          const pending=rect('.vault-next'),ledger=rect('.vault-ledger');
          const gap=parseFloat(getComputedStyle(document.querySelector('.tx-vault')).rowGap);
          return {original:document.documentElement.scrollHeight-pending.height-ledger.height-2*gap,
            pending:pending.height,ledger:ledger.height,tabs:rect('.vault-tabs').bottom,
            edge:document.querySelector('header nav').getBoundingClientRect().top};
        });
        assert.ok(layout.original<=895 && layout.pending<=52 && layout.ledger<=112 &&
          layout.tabs<=layout.edge,name+' vault height '+JSON.stringify(layout));
      }
      await click('.member-tier');
      await shot('card');
      await close();
      const before=await positions(assets);
      await p.evaluate(()=>{
        window.cls=0;
        if(PerformanceObserver.supportedEntryTypes.includes('layout-shift')){
          window.observer=new PerformanceObserver(records=>{for(const r of records.getEntries())window.cls+=r.value;});
          observer.observe({type:'layout-shift'});
        }
        window.dial=document.querySelector('.member-dial');
      });
      const reload=Promise.withResolvers();
      s.balanceGate=reload.promise;
      const n=fresh();
      await click('.refresh-vault');
      await wait('.syncing');
      await shot('refresh');
      assert.equal(fresh(),n+1);
      assert.equal(await loc('.member-amount').getAttribute('title'),'8,245.690135087 A9');
      assert.deepEqual(await positions(assets),before);
      s.balance='8246690135087';
      reload.resolve();
      await wait('.member-amount[title="8,246.690135087 A9"]');
      await settle();
      assert.deepEqual(await positions(assets),before);
      assert.ok(await p.evaluate(()=>dial===document.querySelector('.member-dial')));
      shifts=await p.evaluate(()=>{window.observer?.disconnect();return cls;});
      assert.equal(shifts,0,name+' refresh CLS');
      await click('[data-view=settings]');
      await loc('.resource-links').scrollIntoViewIfNeeded();
      await shot('settings');
      const squad=loc('a.squad-link[href="#/team"]');
      assert.equal(await squad.locator('span').innerText(),lang==='zh'?'战队':'Squad');
      assert.equal(await squad.locator('strong').innerText(),lang==='zh'?'去查看':'View');
      assert.equal(await squad.locator('svg').count(),1);
      await click('[data-view=benefits]');
      await loc('.benefits').scrollIntoViewIfNeeded();
      await shot('gifts');
      await click('.newbie button');
      await wait('.newbie-result');
      assert.equal(await p.locator('.gift-card').count(),20);
      await shot('newbie');
      await close();
      await click('.starter button');
      await wait('.gift-result.delivery');
      assert.match(await loc('.moment-receipt').innerText(),/T1 × 2/);
      assert.match(await loc('.gift-result h2').innerText(),/^\+2/);
      assert.doesNotMatch(await loc('.gift-result').innerText(),/(?:^|\s)\+?0 A9\b/);
      assert.equal(await p.locator('.gift-result [title="0.000000000 A9"]').count(),0);
      assert.match(await loc('.gift-result .share-action').innerText(),/2/);
      await shot('opened');
      await close();
      await wait('.free-chain .share-action');
      await shot('assist');
      assert.ok(fresh()>=n+3);
    }
    await go('market?tab=trade&view=buy',base?'.tx-list .tx-block':'.listing');
    await shot('buy');
    if(!base){
      if(width===390)assert.equal(await p.locator('.listing').nth(3).evaluate(n=>n.getBoundingClientRect().bottom<=document.querySelector('header nav').getBoundingClientRect().top),true);
      await click('.listing .manage button');
      await shot('edit');
      await close();
      await click('.listing .btn.primary');
      await shot('purchase');
      assert.ok(!s.requests.some(r=>r.path.endsWith('/lock')));
      await close();
      await click('.tier-filter button:nth-child(3)');
      await loc('.buy-controls select').selectOption({index:1});
      // Tier changes fetch a fresh page. Check the resulting listings, not
      // the transient empty grid while the intercepted request is in flight.
      await wait('.offer-grid .listing');
      assert.equal(await p.locator('.listing').count(),2);
      for (const label of await p.locator('.listing .between>b').allTextContents())
        assert.match(label,/^T2 ·/);
      await shot('filter');
      await loc('.buy-controls select').selectOption({index:2});
      await assertPage('latest');
    }
    await go('market?tab=trade&view=sell','input[inputmode=decimal]');
    if(!base){
      assert.equal(await p.locator('.sale-card').count(),4);
      await loc('input[inputmode=decimal]').fill('12.5');
      assert.match(await loc('.proceeds').innerText(),/0\.5 A9[\s\S]*12 A9/);
    }
    await shot('sell');
    await go('market?tab=trade&view=orders','.exchange .clock, .tx-list .tx-item, .tx-list .tx-block h3');
    await shot('orders');
    if(!base){
      if(lang==='zh'){
        const stamp=await p.locator('.exchange .bill-row').filter({hasText:'锁单截止'}).locator('strong').innerText();
        assert.match(stamp,/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        assert.equal(await p.evaluate(value=>new Date(value.replace(' ','T')).getTime()/1000,stamp),
          s.listings.find(item=>item.status==='LOCKED').lockUntil);
      }
      await click('.exchange .segments button:nth-child(2)');
      await shot('mine');
      await click('.exchange .segments button:nth-child(3)');
      await shot('history');
      await click('.exchange .refs summary');
      await assertPage('hash');
    }
    await go('market?tab=fusion',base?'.tx-list .panel':'.forge-row');
    await shot('fusion');
    if(!base){
      assert.equal(await loc('.forge-row').evaluate(n=>n.classList.contains('ready')),true);
      const heights=await p.locator('.forge-row:not(.ready)').evaluateAll(rows=>rows.map(n=>n.getBoundingClientRect().height));
      assert.ok(heights.every(h=>h>=64 && h<=72),name+' row heights '+heights);
      await click('.forge-row.ready .primary');
      assert.equal(await p.locator('.workbench input:checked').count(),10);
      await shot('forge');
      await close();
      await click('.forge-row a');
      await wait('.tier-filter [aria-pressed=true]');
      assert.equal(await loc('.tier-filter [aria-pressed=true]').innerText(),'T2');
    }
    await go('team','.member-squad');
    await shot('team');
    if(base){
      // On main the chest receipt and notification settings are inline in
      // the long vault. Scroll to each feature for a like-for-like comparison.
      s.freeChests=s.starter;
      await go('rewards','.member-wallet');
      await wait('#chest-orders .order-share button');
      const chest=p.locator('.tx-item').filter({hasText:lang==='zh'?'免费青铜箱':'Bronze'}).filter({hasText:/0\/0/}).first();
      const center=el=>el.evaluate(n=>n.scrollIntoView({block:'center',behavior:'instant'}));
      await center(chest);
      await shot('gifts');
      await chest.getByRole('button',{name:lang==='zh'?'开箱':'Open',exact:true}).click();
      await chest.filter({hasText:lang==='zh'?'已开启':'Opened'}).waitFor({timeout:4500});
      await center(chest);
      await shot('opened');
      const alerts=p.getByRole('heading',{name:lang==='zh'?'结算通知':'Settlement alerts',exact:true});
      await center(alerts);
      await shot('settings');
    }
    assert.equal(errors.length,0,errors.map(e=>e.slice(0,60)).join(','));
    assert.deepEqual(await p.evaluate(()=>[...issues,localStorage.length,sessionStorage.length]),[0,0]);
    assert.equal(s.signingActions.length+s.submissions.length,0);
  } catch(error){
    console.error(name,'last:',visible.at(-1),error.message.split('\n').slice(0,10).join(' ').slice(0,450));
    await p.screenshot({path:join(out,'failure-'+name+'.png')}).catch(()=>{});
    throw error;
  } finally {
    cases.push({name,...options,visible,shifts,heroContrast});
    await cleanup();
  }
}
const queue=selected.slice();
let failed=0;
await Promise.all(Array.from({length:3},async()=>{
  while(queue.length){
    const entry=queue.shift();
    try {await review(entry);}
    catch {failed++;}
  }
}));
console.log({cases:cases.length,screenshots:cases.reduce((n,c)=>n+c.visible.length,0),failed});
if(failed)process.exitCode=1;
else if(!sample)await writeFile(join(out,base?'original.json':'v51.json'),JSON.stringify(cases));
