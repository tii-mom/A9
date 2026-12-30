// Real transaction bundles in Chromium, with all traffic intercepted. No provider, signing or live API.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFile,mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {transactions} from './transactions.mjs';
import {shareableSku} from './transactions/milestones.js';
import {readChestLaunch} from './transactions/launch.js';
import {buySummary} from './js/live-market.js';
import {CHEST_MALL_CATALOG} from '../../backend/src/chest-engine.mjs';
import {CHEST_REFERRAL_CARD_REWARDS} from '../../backend/src/quest-card-engine.mjs';
import {buildV15ConfigPayload} from '../../backend/src/v15-indexer.mjs';

const {chromium}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const shots=process.env.A9_CONVERSION_SHOTS==='1';
const evidence=resolve('output/playwright/conversion-a/after');
const address=digit=>'0:'+digit.repeat(64);
const wallet=address('8'), sale=address('4'), bronze=CHEST_MALL_CATALOG.chest_bronze;
const mime={js:'text/javascript',css:'text/css',svg:'image/svg+xml',html:'text/html',avif:'image/avif',
  webp:'image/webp',woff2:'font/woff2',png:'image/png',webmanifest:'application/manifest+json',json:'application/json',ico:'image/x-icon'};

function offer() {
  const config=buildV15ConfigPayload({A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5',
    A9_ROUND_CONTROLLER_ADDRESS:address('1'),A9_OBS_SECONDS:'43200'},
    {syncedAt:Date.now(),currentRoundId:0,poolRemainingRaw:'7000000000000000000'});
  config.chestMall={enabled:true,skus:Object.values(CHEST_MALL_CATALOG)};
  config.checkoutChannels={web:true,mini:true};
  config.presaleHotWallet={enabled:true,open:true,allowedSkus:Object.keys(CHEST_MALL_CATALOG),address:address('7'),
    deliveryFeeNano:bronze.deliveryFeeNano,refundFeeNano:'30000000',userFaultFeeNano:null};
  config.presaleSaleWallet={address:sale};
  config.questCards={enabled:true,chestReferralDrops:CHEST_REFERRAL_CARD_REWARDS};
  return config;
}
function order(done) {
  const orderId='a3'.repeat(16);
  return {walletAddress:wallet,network:'mainnet',skuId:bronze.skuId,orderId,memo:'buy:'+orderId,
    payTo:sale,openMode:'INSTANT',quoteState:'LOCKED',paymentAvailable:!done,checkoutQuoteVersion:2,
    chestRewardVersion:bronze.chestRewardVersion,cardQuotaA9Raw:bronze.cardQuotaA9Raw,baseA9Raw:bronze.baseA9Raw,
    totalA9Raw:bronze.baseA9Raw,bonusA9Raw:'0',tonNano:bronze.priceNano,payTonNano:bronze.totalPayNano,
    deliveryFeeNano:bronze.deliveryFeeNano,refundTonNano:'0',refundFeeNano:'30000000',userFaultFeeNano:null,
    refundPolicyVersion:'return-gas-minimum-v1',expiresAt:Math.floor(Date.now()/1000)+600,
    ...(done?{status:'COMPLETED',inboundTxHash:'1a'.repeat(32),payoutTxHash:'2b'.repeat(32),
      cardDeliveryStatus:'DONE',issuedCards:Array.from({length:3},()=>({tier:'T2'}))}:{status:'PENDING_PAYMENT'})};
}

test('only a complete mainnet receipt from this wallet can identify the public SKU',()=>{
  const config=offer(), data={config,skus:config.chestMall.skus};
  const o=order(true);
  for (const sku of data.skus) {
    const issuedCards=sku.guaranteedCardsZh.split(' + ').flatMap(pair=>{
      const [count,tier]=pair.split('×');
      return Array.from({length:Number(count)},()=>({tier}));
    }).reverse();
    const completed={...o,skuId:sku.skuId,baseA9Raw:sku.baseA9Raw,totalA9Raw:sku.baseA9Raw,
      payTonNano:sku.totalPayNano,tonNano:sku.priceNano,deliveryFeeNano:sku.deliveryFeeNano,
      cardQuotaA9Raw:sku.cardQuotaA9Raw,issuedCards};
    assert.ok(shareableSku(completed,wallet,data)===sku);
  }
  for (const change of [
    {status:'PAYOUT_SENT'},{network:'testnet'},{walletAddress:address('9')},{refundTonNano:'1'},
    {inboundTxHash:null},{payoutTxHash:'bad'},{payTo:address('6')},{quoteState:'REVIEW_REQUIRED'},
    {payTonNano:'1'},{totalA9Raw:'1'},{cardDeliveryStatus:'PENDING'},{skuId:'unknown'},
    {issuedCards:null},{issuedCards:[{tier:'T1'}]},{issuedCards:[{tier:['T2']}]},
  ]) assert.equal(shareableSku({...o,...change},wallet,data),null);
  assert.equal(shareableSku(o,wallet,null),null);
  config.presaleHotWallet.allowedSkus='chest_bronze';
  assert.equal(shareableSku(o,wallet,data),null);
});

test('six public offers keep exact fees, compact A9 amounts and escaped cards in both languages',()=>{
  const config=offer();
  for (const sku of config.chestMall.skus) for (const en of [false,true]) {
    const t=(zh,english)=>en?english:zh;
    const detail=buySummary(sku,t,config);
    assert.ok(detail.includes(sku.totalPayGram+' GRAM'));
    const whole=Number(sku.baseA9).toLocaleString('en-US');
    assert.ok(detail.includes(`title="${whole}.000000000 A9">${whole} A9</strong>`));
    assert.ok(detail.includes(en?sku.guaranteedCardsEn:sku.guaranteedCardsZh));
    assert.ok(detail.includes(en?'No public trading pool':'还没有公开交易池'));
    assert.ok(detail.includes(en?'hard to sell':'卖不出去'));
    const altered=buySummary({...sku,guaranteedCardsZh:'<i>',guaranteedCardsEn:'<b>'},t,config);
    assert.ok(altered.includes(en?'&lt;b&gt;':'&lt;i&gt;'));
  }
  config.poolState.currentRoundId=1;
  const trading=buySummary(bronze,z=>z,config);
  assert.doesNotMatch(trading,/第 1 轮尚未开始|还没有公开交易池/);
  assert.match(trading,/价格会波动.*卖不出去/);
  assert.match(buySummary(bronze,(_,en)=>en,config),/price of A9 can change.*trouble selling/);
  assert.equal(readChestLaunch({search:'?sku=chest_gold'})?.skuId,'chest_gold');
  for (const search of ['?sku=chest_gold&sku=chest_gold','?sku=other','?sku=chest_bronze%20'])
    assert.equal(readChestLaunch({search}),null);
});

async function checkLoginEdges(page,origin,state) {
  const detail=page.locator('#modal[open] .m-live-detail');
  const account=page.locator('[data-wallet]');
  const connected=account.filter({hasText:/UQ[\w-]{2}…[\w-]{4}/});
  const connect=()=>detail.locator('.btn.primary.wide').click();
  state.loggedIn=false;
  await page.goto(origin+'/?sku=chest_silver');
  await detail.waitFor();
  await page.evaluate(()=>{window.cancelLogin=true;});
  await connect();
  await page.locator('.tx-status').filter({hasText:/已取消连接|Connection cancelled/}).waitFor();
  assert.equal(state.intents,1); // Only the earlier, explicitly requested review.
  await page.evaluate(()=>{window.cancelLogin=false;});
  await account.click();
  await connected.waitFor();
  assert.equal(await detail.count(),0);
  await account.click();
  await page.locator('.wallet-menu .disconnect').click();
  await connected.waitFor({state:'hidden'});
  state.loggedIn=false;
  await page.goto(origin+'/?lang=en#/market?sku=chest_gold');
  await connect();
  await connected.waitFor();
  await detail.waitFor();
  assert.equal(await page.locator('#modal-title').innerText(),CHEST_MALL_CATALOG.chest_gold.en);
  assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
  await page.keyboard.press('Escape');
  await account.click();
  await page.locator('.wallet-menu .disconnect').click();
  await connected.waitFor({state:'hidden'});
  state.code=null;
  await account.click();
  await connected.waitFor();
  assert.equal(await detail.count(),0);
  await page.locator('.m-balance').click();
  await page.locator('#chest-orders .order-compact summary').click();
  await page.locator('.order-share a[href="#/team"]').waitFor();
  assert.equal(await page.locator('.order-share button').count(),0);
  state.loggedIn=false;
  await page.goto(origin+'/?lang=zh#/market?sku=chest_bronze');
  await page.evaluate(()=>{window.pauseLogin=true;});
  await connect();
  await page.waitForFunction(()=>typeof window.finishLogin==='function');
  await page.evaluate(()=>{location.hash='#/market?tab=chests';});
  await page.waitForFunction(()=>location.hash==='#/market?tab=chests');
  await page.evaluate(()=>window.finishLogin());
  await connected.waitFor();
  assert.equal(await detail.count(),0);
  state.loggedIn=false;
  await page.goto(origin+'/?lang=en#/market');
  await page.locator('[data-chest=chest_bronze]').click();
  await page.evaluate(()=>{window.pauseLogin=true;});
  await connect();
  await page.waitForFunction(()=>typeof window.finishLogin==='function');
  state.config.presaleHotWallet.allowedSkus=[];
  const oldCard=await page.locator('[data-chest=chest_bronze]').elementHandle();
  await page.evaluate(()=>dispatchEvent(new Event('online')));
  await page.waitForFunction(card=>!card.isConnected,oldCard);
  await page.evaluate(()=>window.finishLogin());
  await connected.waitFor();
  assert.equal(await detail.count(),0);
  assert.equal(state.intents,1);
}

async function scenario(browser,out,surface,width,lang,theme) {
  const mini=surface==='mini', origin=mini?'https://app.a9.lat':'https://a9.lat';
  const page=await browser.newPage({viewport:{width,height:width===320?640:width===375?812:width===390?844:940},
    serviceWorkers:'block',reducedMotion:'reduce',isMobile:width<760,hasTouch:width<760});
  const errors=[], transport=mini?'bearer':'cookie', user={walletKey:wallet,network:'-239',transport};
  const state={orders:[order(true)],intents:0,code:'DEMO01',config:offer()};
  const prefix=[surface,width,lang,theme].join('-');
  const loc=selector=>page.locator(selector);
  page.setDefaultTimeout(6500);
  page.on('pageerror',e=>errors.push(e.name));
  page.on('console',m=>{if(m.type()==='error') errors.push('console');});
  await page.addInitScript(()=>{
    window.violations=0;
    addEventListener('securitypolicyviolation',()=>window.violations++);
    Object.defineProperty(navigator,'share',{value:async data=>{window.shared=data;}});
  });
  const worker=await readFile(join(out,'_worker.js'),'utf8');
  const csp=JSON.parse(worker.match(/^const CSP = (".*");$/m)[1]);
  assert.ok(csp.includes("default-src 'none'"));
  await page.context().route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url()), path=url.pathname;
    const reply=data=>route.fulfill({json:{ok:true,data,ts:Date.now()}});
    const refuse=()=>{errors.push('unexpected request');return route.abort();};
    if (![origin,'https://api.a9.lat'].includes(url.origin)) return refuse();
    if (path.startsWith('/api/')) {
      if (req.method()==='GET') {
        if (path==='/api/config') return reply({...state.config,syncedAt:Date.now()});
        if (path==='/api/rounds') return reply([]);
        if (path==='/api/cards/supply-transparency') return reply({});
        if (path==='/api/auth/session') return reply({...user,authenticated:!!state.loggedIn});
        if (path==='/api/me') return reply({...user,purpose:transport,referralCode:state.code});
        if (path==='/api/presale/orders/'+encodeURIComponent(wallet)) return reply(state.orders);
        if (path==='/api/user/'+encodeURIComponent(wallet)) return reply({privateDataVisible:true,walletAddress:wallet,
          balanceAvailable:true,a9BalanceRaw:bronze.baseA9Raw,ticketsAvailable:true,tickets:[]});
        if (path==='/api/cards/mine') return reply({cards:[]});
        if (path==='/api/chests/me') return reply({freeChests:[]});
        if (path==='/api/cards/activity' && url.searchParams.get('view')==='ledger') return reply({walletKey:wallet,items:[],nextCursor:null});
        if (path==='/api/me/notifications') return reply([]);
      }
      if (req.method()==='POST') {
        const expiresAt=Math.floor(Date.now()/1000)+600;
        if (path==='/api/auth/ton-proof/payload') return reply({payload:'offline',attemptToken:req.postDataJSON().attempt,expiresAt});
        if (path==='/api/auth/ton-proof/verify') {
          state.loggedIn=true;
          return reply({...user,expiresAt,...(mini?{bearerToken:randomBytes(32).toString('hex')}:{})});
        }
        if (path==='/api/auth/logout') { state.loggedIn=false; return reply({revoked:true,transport}); }
        if (path==='/api/presale/intent') { state.intents++; return reply(order(false)); }
      }
      return refuse();
    }
    if (req.method()!=='GET'||url.origin!==origin) return refuse();
    if (path==='/wallet.js') return route.fulfill({contentType:'text/javascript',body:
      'export function walletProvider(change){let a;return {current:()=>a,disconnect:async()=>{a=null},'+
      'async connect(payload){if(window.cancelLogin) throw Error("cancelled");'+
      'if(window.pauseLogin)await new Promise(resolve=>window.finishLogin=resolve);'+
      'a={address:"0:"+"8".repeat(64),chain:"-239"};change(a);return {account:a,connectItems:{tonProof:{proof:{payload}}}}},'+
      'send(){window.calledSend=true;throw Error("disabled")}}}'});
    const file=path==='/'?'index.html':path.slice(1);
    const data=await readFile(join(out,file)).catch(()=>null);
    if (!data) return refuse();
    return route.fulfill({body:data,contentType:mime[file.split('.').at(-1)]||'application/octet-stream',
      headers:path==='/'?{'Content-Security-Policy':csp}:{}});
  });
  const capture=async name=>{
    await page.evaluate(()=>document.fonts.ready);
    assert.equal(await page.evaluate(()=>document.documentElement.lang.slice(0,2)),lang);
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.theme||'dark'),theme);
    if (['guest','restored','review'].includes(name)) {
      const summary=loc('dialog[open] .buy-summary');
      const text=await summary.innerText();
      assert.doesNotMatch(text,/1,500\.00 A9/);
      for (const part of ['1.05 GRAM','1,500 A9',bronze.guaranteedCardsZh,
        ...(lang==='en'?['incl. delivery','Round 1 has not started','No public trading pool','hard to sell']:
          ['含配送费','第 1 轮尚未开始','还没有公开交易池','卖不出去'])]) {
        assert.ok(text.includes(part),name);
      }
      assert.ok(await summary.evaluate(n=>n.getBoundingClientRect().top>=0));
    }
    if (name==='orders') {
      assert.ok(await loc('.order-share button').evaluateAll(buttons=>buttons.length===2 && buttons.every(b=>{
        const rect=b.getBoundingClientRect();
        const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
        return b.contains(hit);
      })),prefix+' order actions must clear the fixed navigation');
    }
    const overflow=await page.evaluate(()=>[document.documentElement,document.body,
      ...document.querySelectorAll('dialog[open],dialog[open] .sheet,#chest-orders,.order-share,.buy-summary')]
      .filter(n=>n.clientWidth && n.scrollWidth>n.clientWidth+1).map(n=>n.tagName+'.'+n.className));
    assert.deepEqual(overflow,[],prefix+' '+name);
    assert.equal(await page.evaluate(()=>window.violations),0);
    if (shots) await page.screenshot({path:join(evidence,prefix+'-'+name+'.png'),animations:'disabled',
      maskColor:'#81918e',mask:name==='poster'?[]:[loc('[data-wallet]').filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}),
        loc('.tx-dialog .bill-row strong').filter({hasText:/0:|a3a3a3/}),loc('.verify-tools b')]});
  };
  try {
    await page.goto(origin+'/?lang='+lang+'&theme='+theme+'#/market');
    const sku=loc('[data-chest="chest_bronze"]'), detail=loc('#modal[open] .m-live-detail');
    await sku.click();
    await detail.waitFor({state:'visible'});
    await capture('guest');
    assert.equal(state.intents,0);
    await detail.locator('.btn.primary.wide').click();
    await loc('[data-wallet]').filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
    await detail.waitFor();
    assert.equal(state.intents,0);
    assert.equal(await loc('#modal-title').innerText(),bronze[lang]);
    await capture('restored');
    assert.equal(await page.evaluate(()=>Boolean(window.calledSend)),false);
    await detail.locator('.btn.primary.wide').click();
    const review=loc('dialog.tx-dialog[open]');
    await review.waitFor();
    assert.equal(state.intents,1);
    await capture('review');
    await page.keyboard.press('Escape');
    await loc('.m-balance').click();
    await loc('#chest-orders .tx-item').waitFor();
    const details=loc('#chest-orders .order-compact details.refs');
    await details.locator('summary').click();
    await loc('#chest-orders .order-share .make-poster').waitFor();
    // Expanded payment references can be taller than a phone screen.
    // Scroll as a user would and still require both actions to pass the hit test.
    await loc('#chest-orders .order-share').evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    await capture('orders');
    const tools=loc('#chest-orders .order-share');
    await tools.locator('.share-action').click();
    const expected=mini?'https://t.me/A9_TonBot?startapp=shop_chest_bronze_DEMO01'
      :'https://a9.lat/#/market?sku=chest_bronze&ref=DEMO01';
    assert.ok(await page.evaluate(link=>window.shared?.url===link,expected));
    await tools.locator('.make-poster').click();
    await loc('dialog.poster img').waitFor();
    if(width<760) assert.equal(await loc('dialog.poster .primary').innerText(),lang==='zh'?'保存到相册':'Save to Photos');
    else assert.ok(await loc('dialog.poster a[download]').evaluate(n=>n.download.startsWith('A9-bronze-')));
    await capture('poster');
    assert.equal(await page.evaluate(()=>Boolean(window.calledSend)),false);
    if (!shots) await checkLoginEdges(page,origin,state);
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

for (const surface of ['web','mini']) test(surface+' · guest chest, sign-in, review and verified order sharing',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pulse-conversion-'));
  const out=join(dir,surface);
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await transactions({surface,out});
  if (shots) await mkdir(evidence,{recursive:true});
  const browser=await chromium.launch({args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const views=shots ? [320,375,390,760,1380].flatMap(w=>['zh','en'].flatMap(l=>['dark','light'].map(c=>[w,l,c])))
    : surface==='web'?[[1380,'en','light']]:[[320,'zh','dark']];
  for (const args of views) await scenario(browser,out,surface,...args);
});
