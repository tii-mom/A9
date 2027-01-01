// Isolated HTTPS origins and production CSP. Only synthetic user state, no live wallet or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile,mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {transactions} from './transactions.mjs';
import {buildV15ConfigPayload} from '../../backend/src/v15-indexer.mjs';
import {CHEST_MALL_CATALOG} from '../../backend/src/chest-engine.mjs';
import {friendlyWallet,shortWallet} from './transactions/client.js';

const {chromium}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const evidence=resolve('output/playwright/mobile-ux');
const capture=process.env.A9_MOBILE_SHOTS==='1';
const mime={js:'text/javascript',css:'text/css',svg:'image/svg+xml',html:'text/html',avif:'image/avif',
  webp:'image/webp',woff2:'font/woff2',png:'image/png',webmanifest:'application/manifest+json',json:'application/json',ico:'image/x-icon'};
const account=n=>'0:'+n.repeat(64);
const controller='EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J';
const master='EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT';
const tx='a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f';
const safari='Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148 Safari/604.1';

function config(){
  const c=buildV15ConfigPayload({A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5',A9_OBS_SECONDS:'43200',
    A9_ROUND_CONTROLLER_ADDRESS:controller,A9_JETTON_MASTER_ADDRESS:master},
    {syncedAt:Date.now(),currentRoundId:0,poolRemainingRaw:'7000000000000000000'});
  c.contracts={...c.contracts,jettonMaster:master,roundController:controller,adminRenounced:true};
  c.chestMall={enabled:true,skus:Object.values(CHEST_MALL_CATALOG)};
  c.questCards={enabled:true};
  return c;
}

async function scenario(browser,out,surface,width,lang,theme,old){
  const mini=surface==='mini',origin=mini?'https://app.a9.lat':'https://a9.lat';
  const page=await browser.newPage({viewport:{width,height:width===320?650:width<=390?844:1000},
    userAgent:mini?undefined:safari,serviceWorkers:'block',reducedMotion:'reduce',isMobile:width<760,hasTouch:width<760});
  page.setDefaultTimeout(5000);
  const tag=[surface,width,lang,theme].join('-');
  const errors=[],requests=[];
  const loc=sel=>page.locator(sel);
  const user=()=>({walletKey:wallet,network:'-239',transport:mini?'bearer':'cookie'});
  let wallet=account('3'),loggedIn=false,imports=0,issued=0;
  const ledger=capture ? JSON.parse(await readFile('output/mobile-ux/public.json','utf8')) : null;
  const csp=JSON.parse((await readFile(join(out,'_worker.js'),'utf8')).match(/^const CSP = (".*");$/m)[1]);
  page.on('pageerror',e=>errors.push(e.name));
  page.on('console',e=>{if(e.type()==='error')errors.push('console');});
  await page.addInitScript(()=>{
    window.violations=0;
    window.requestIdleCallback = fn=>setTimeout(fn,0);
    addEventListener('securitypolicyviolation',()=>window.violations++);
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}});
  });
  await page.exposeFunction('pick',()=>wallet);
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    const refuse=()=>{errors.push('unexpected request');return route.abort();};
    if (![origin,'https://api.a9.lat'].includes(url.origin)) return refuse();
    if(path.startsWith('/api/')){
      const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true',
        'access-control-allow-headers':'content-type,authorization','access-control-allow-methods':'GET,POST,OPTIONS'};
      const reply=data=>route.fulfill({headers,json:{ok:true,data,ts:Date.now()}});
      if(req.method()==='OPTIONS') return route.fulfill({status:204,headers});
      requests.push([req.method(),path]);
      if(req.method()==='GET'){
        if(path==='/api/config') return reply(config());
        if(path==='/api/rounds') return reply([]);
        if(path==='/api/cards/supply-transparency') return reply(ledger);
        if(path==='/api/auth/session') return reply(loggedIn ? {...user(),authenticated:true} : {authenticated:false});
        if(!loggedIn) return refuse();
        if(path==='/api/me') return reply({...user(),purpose:user().transport,referralCode:null});
        if(path==='/api/user/'+encodeURIComponent(wallet)) return reply({walletAddress:wallet,privateDataVisible:true,
          balanceAvailable:true,a9BalanceRaw:'0',ticketsAvailable:true,tickets:[],lockedRaw:'0',claimableRaw:'0'});
        if(path==='/api/cards/mine') return reply({cards:[],newbieClaimed:true,pendingStakeIntents:[]});
        if(path==='/api/chests/me') return reply({freeChests:[]});
        if(path==='/api/cards/activity') return reply({walletKey:wallet,items:[],nextCursor:null});
        if(path==='/api/me/notifications'||path==='/api/presale/orders/'+encodeURIComponent(wallet)) return reply([]);
      }
      if(req.method()==='POST'){
        const expiresAt=Math.floor(Date.now()/1000)+600;
        if(path==='/api/auth/ton-proof/payload') {
          issued++;
          return reply({payload:'local',attemptToken:req.postDataJSON().attempt,expiresAt});
        }
        if(path==='/api/auth/ton-proof/verify'){
          loggedIn=true;
          return reply({...user(),expiresAt,...(mini?{bearerToken:'12'.repeat(32)}:{})});
        }
        if(path==='/api/auth/logout'){loggedIn=false;return reply({revoked:true,transport:mini?'bearer':'cookie'});}
      }
      return refuse();
    }
    if(url.origin!==origin||req.method()!=='GET') return refuse();
    if(path==='/wallet.js'){
      imports++;
      return route.fulfill({contentType:mime.js,body:`
        export function walletProvider(onChange){
          window.created=true;
          let account;
          return {current:()=>account,disconnect:async()=>{account=null;onChange(null)},
            begin(){window.begun=true},
            async connect(payload){
              account={address:await window.pick(),chain:'-239'};
              onChange(account);
              return {account,connectItems:{tonProof:{proof:{payload}}}};
            },send(){throw Error('blocked')}
          }
        }`});
    }
    const file=path==='/'?'index.html':path.slice(1);
    const body=await readFile(join(out,file)).catch(()=>null);
    if(!body) return refuse();
    return route.fulfill({body,contentType:mime[file.split('.').at(-1)]||'application/octet-stream',
      headers:path==='/'?{'content-security-policy':csp}:{}});
  });
  const shot=async(name,element)=>{
    await page.evaluate(()=>document.fonts.ready);
    if (!old) {
      const bad=await page.evaluate(()=>[document.documentElement,document.body,...document.querySelectorAll(
        '.gift-banner,.start-guide,.wallet-line,.guide-actions,dialog[open],dialog[open] .sheet,.full-wallet,.verify-tools')]
        .filter(n=>n.clientWidth && n.scrollWidth>n.clientWidth+1).map(n=>n.className));
      assert.deepEqual(bad,[],tag+' '+name);
      assert.equal(await page.evaluate(()=>window.violations),0);
    }
    if(capture && width===390) {
      const path=join(evidence,old?'before':'after',tag+'-'+name+'.png');
      if (element && old) {
        // Capture the old guide without the fixed navigation obscuring the edges.
        const viewport=page.viewportSize();
        await page.setViewportSize({width,height:1520});
        await element.evaluate(n=>window.scrollTo(0,n.getBoundingClientRect().top+scrollY-100));
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        const clip=await element.evaluate(n=>{
          const top=n.getBoundingClientRect().top;
          const bottom=n.getBoundingClientRect().bottom;
          return {x:0,y:Math.floor(top)-6,width:document.documentElement.clientWidth,height:Math.ceil(bottom-top)+12};
        });
        assert.ok(clip.y>50 && clip.y+clip.height<1470,tag+' guide capture clear of navigation');
        await page.screenshot({path,clip,animations:'disabled'});
        await page.setViewportSize(viewport);
      } else await page.screenshot({path,animations:'disabled'});
    }
  };
  try {
    await page.goto(origin+'/?lang='+lang+'&theme='+theme+'#/round');
    if(!old){
      // No trustworthy date or target is present in this public response.
      await loc('.first-prep .plan-clock[data-phase=pending]').waitFor();
      assert.equal(await loc('.first-target b').innerText(),lang==='zh'?'待公布':'Pending');
      assert.equal(await loc('.first-count,.price-wait').count(),0);
      assert.equal(await loc('[data-plan-start]').getAttribute('href'),'#/round?plan=edit');
    }else await loc('.price-wait').waitFor();
    if(!old) await loc('[data-action=guide]').click();
    const guide=loc(old?'main .verify-project':'.start-guide');
    await guide.waitFor();
    if(!old) {
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(imports,0,'guide readers do not need a wallet SDK');
      assert.equal(await page.evaluate(()=>!!window.created),false);
      assert.ok(requests.every(([m])=>m==='GET'));
      assert.equal(requests.filter(([,p])=>p==='/api/auth/session').length,mini?0:1);
      assert.equal(await loc('main .verify-project').count(),0);
      assert.equal(await guide.locator('li').count(),3);
      assert.equal(await guide.locator('article[aria-labelledby="guide-cards"] li:visible').count(),3);
    }
    if (old && ledger) {
      await guide.scrollIntoViewIfNeeded();
      await guide.locator('.genesis').waitFor();
      await page.evaluate(()=>window.scrollTo(0,0));
    }
    await shot('guide',guide);
    if(!old) {
      await guide.locator('[data-guide="1"]').click();
      assert.equal(await guide.locator('li').count(),6);
      assert.equal(await guide.locator('article[aria-labelledby="guide-pool"] li:visible').count(),3);
      await guide.locator('[data-guide="0"]').click();
      assert.equal(await guide.locator('article[aria-labelledby="guide-cards"] li:visible').count(),3);
      assert.equal(imports,0,'both guide tabs are available without loading the wallet SDK');
    }
    await loc('[data-action=about]').first().click();
    const proof=loc('#modal .genesis');
    if(!old || ledger) {
      await proof.waitFor();
      assert.ok(await proof.locator('a[href$="'+tx+'"]').count());
      if(!old) {
        await proof.locator('[data-match='+Boolean(ledger)+']').waitFor();
        if(!ledger) await proof.locator('.ledger-status button').click();
      }
      await proof.scrollIntoViewIfNeeded();
      await shot('proof');
    }
    await page.keyboard.press('Escape');
    await page.evaluate(()=>location.hash='/rewards');
    await loc('.tx-private [data-connect]').waitFor();
    const capsule=loc('[data-wallet]');
    if(!old){
      assert.equal(imports,0,'reading public information does not prefetch the wallet');
      await capsule.focus();
      await page.waitForFunction(()=>performance.getEntriesByType('resource').some(r=>r.name.includes('/wallet.js')));
      assert.equal(imports,1);
      assert.equal(await page.evaluate(()=>!!window.created),false);
    }
    await capsule.click();
    if(!old) await loc('[data-view=benefits]').click();
    const starter=loc('.gift-banner.starter button');
    await starter.waitFor();
    await loc('.member-amount').waitFor();
    await shot('vault');
    if(!old){
      assert.equal(await capsule.innerText(),shortWallet(wallet));
      assert.equal(await page.evaluate(()=>!!window.begun),true);
      assert.ok(await starter.evaluate(b=>{
        const range=document.createRange();
        range.selectNodeContents(b);
        const css=getComputedStyle(b);
        return range.getBoundingClientRect().height<=parseFloat(css.lineHeight)+1 &&
          css.whiteSpace==='nowrap' && css.flexShrink==='0' && b.scrollWidth<=b.clientWidth+1;
      }),tag+' single line');
      assert.equal(await loc('.member-id').count(),0);
      assert.ok(await loc('.wallet-line .address').evaluate((b,a)=>b.dataset.copyRef===a,friendlyWallet(wallet)));
      await loc('.wallet-line .address').click();
      assert.ok(await page.evaluate(value=>window.copied===value,friendlyWallet(wallet)));
    }
    await capsule.click();
    if(old) await loc('.tx-private [data-connect]').waitFor();
    else {
      await loc('.wallet-menu[open]').waitFor();
      assert.equal(requests.filter(([,p])=>p==='/api/auth/logout').length,0);
      assert.ok(await loc('.full-wallet b').evaluate((b,full)=>b.textContent===full,friendlyWallet(wallet)));
      await shot('menu');
      await loc('.wallet-copy').click();
      assert.ok(await page.evaluate(value=>window.copied===value,friendlyWallet(wallet)));
    }
    if(old) await shot('menu');
    if(!old){
      wallet=account('7');
      await loc('.wallet-menu .primary').click();
      await capsule.filter({hasText:shortWallet(wallet)}).waitFor();
      assert.equal(issued,2);
      assert.equal(requests.filter(([,p])=>p==='/api/auth/logout').length,1);
      await capsule.click();
      await loc('.wallet-menu .disconnect').click();
      await loc('.tx-private [data-connect]').waitFor();
      assert.equal(loggedIn,false);
      assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length,window.violations]),[0,0,0]);
    }
    assert.deepEqual(errors,[],tag);
  } finally { await page.close(); }
}

for(const surface of ['web','mini']) test(surface+' · wallet-intent preload, guide, verification, private wallet menu and mobile layout',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'a9-mobile-'));
  const out=join(dir,surface);
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await transactions({surface,out});
  const browser=await chromium.launch({args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  if(capture) for (const mode of ['before','after']) await mkdir(join(evidence,mode),{recursive:true});
  const views=capture?[320,375,390,760,1380].flatMap(w=>['zh','en'].flatMap(l=>['dark','light'].map(c=>[w,l,c]))):
    [[320,'en','light'],[375,'zh','dark'],[390,'zh','light']];
  for(const args of views){
    await scenario(browser,out,surface,...args,false);
    if(capture && args[0]===390) await scenario(browser,resolve('output/mobile-ux/before',surface),surface,...args,true);
  }
});
