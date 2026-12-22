// D-09/D-13/D-14 browser test: Telegram launch (hash initData + startapp), mini
// login carries initData, auto-attribution happens once, invite code/link/copy/
// share UI works with a copy fallback, and the manual inviter form is retained.
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import test from 'node:test';
import {buildV15ConfigPayload,mapV15RoundDetail} from '../../backend/src/v15-indexer.mjs';
import {transactions} from './transactions.mjs';

const {chromium}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const origin='https://app.a9.lat';
const addr=char=>'0:'+char.repeat(64);
const wallet=addr('3'),rc=addr('1'),master=addr('2'),team=addr('4');
const RAW_INIT='query_id=AA&user=%7B%22id%22%3A123%7D&auth_date=1700000000&hash=abcdef';
const INVITE='https://t.me/A9_TonBot?startapp=invite_MINE01';
const mime={css:'text/css',html:'text/html',js:'text/javascript',json:'application/json',svg:'image/svg+xml',
  png:'image/png',avif:'image/avif',webp:'image/webp',woff2:'font/woff2',ico:'image/x-icon',txt:'text/plain',
  webmanifest:'application/manifest+json'};

function fixture(ms) {
  const now=Math.floor(ms/1000);
  const config=buildV15ConfigPayload({
    A9_PROTOCOL_VERSION:'v17.5',A9_NETWORK:'mainnet',A9_ROUND_CONTROLLER_ADDRESS:rc,
    A9_JETTON_MASTER_ADDRESS:master,A9_TEAM_WALLET_ADDRESS:team,A9_TG_BOT_HANDLE:'A9_TonBot',
  },{currentRoundId:2,syncedAt:ms,poolRemainingRaw:'5103000000000000000'});
  config.checkoutChannels={web:true,mini:true};
  const makeRound=(roundId,status,close,amount)=>(
    {...mapV15RoundDetail(roundId,{
      status,stakeOpenAt:status===1?now-80000:close-86400,stakeCloseAt:close,
      qualifiedCandles:status===2?8:0,twap24hUsdE8:'116000',targetPriceUsdE8:'174000',
      totalStakeRaw:amount,settledAt:status===2?close+43265:0,
    },[],now,{}),
    pendingDeposits:0,chainReadAt:ms-1000,chainReadStale:false,
    network:'mainnet',protocolVersion:'v17.5',controller:rc}
  );
  return {config,rounds:[makeRound(1,2,now-50000,'8000000000'),makeRound(2,1,now+300,'42000000000')]};
}

async function waitUntil(check,label,timeout=6000) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {
    if (await check()) return;
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.fail('Timed out waiting for '+label);
}

test('mini invite launch: initData->login, startapp auto-attribution once, invite UI copy/share and manual form',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'a9-invite-'));
  const out=join(temp,'mini');
  await transactions({surface:'mini',out});
  const browser=await chromium.launch({args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(async()=>{await browser.close();await rm(temp,{recursive:true,force:true});});
  const page=await browser.newPage({viewport:{width:320,height:568},isMobile:true,hasTouch:true,
    serviceWorkers:'block',reducedMotion:'reduce'});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const api={verifyBody:null,attributions:[],requests:[]};
  const {config,rounds}=fixture(Date.now());
  await page.addInitScript(()=>{
    window.__copied=[];
    window.__shared=[];
    try {
      Object.defineProperty(navigator,'clipboard',{configurable:true,get:()=>({
        writeText:async value=>{window.__copied.push(value);},
      })});
    } catch (error) { window.__clipboardError=String(error); }
    try {
      Object.defineProperty(navigator,'share',{configurable:true,writable:true,
        value:async data=>{window.__shared.push(data);}});
    } catch (error) { window.__shareError=String(error); }
  });
  await page.exposeFunction('candidateConnect',async payload=>({
    account:{address:wallet,chain:'-239',publicKey:'11'.repeat(32),walletStateInit:'te6ccgEBAQEAAgAAAA=='},
    connectItems:{tonProof:{proof:{payload}}},
  }));
  const built=async name=>readFile(join(out,name));
  const reply=(route,data,status=200)=>route.fulfill({status,contentType:'application/json',
    body:JSON.stringify(status<400?{ok:true,data}:{ok:false,error:data})});
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(![origin,'https://api.a9.lat'].includes(url.origin)) return route.abort();
    const path=url.pathname;
    if(path.startsWith('/api/')) {
      const now=Math.floor(Date.now()/1000);
      const body=request.postData()?JSON.parse(request.postData()):null;
      api.requests.push({method:request.method(),path,body});
      if(request.method()==='GET'&&path==='/api/config') return reply(route,config);
      if(request.method()==='GET'&&path==='/api/rounds') return reply(route,rounds);
      if(request.method()==='POST'&&path==='/api/auth/ton-proof/payload')
        return reply(route,{payload:'candidate-proof',expiresAt:now+300,attemptToken:body?.attempt});
      if(request.method()==='POST'&&path==='/api/auth/ton-proof/verify') {
        api.verifyBody=body;
        return reply(route,{walletKey:wallet,network:'-239',transport:'bearer',bearerToken:'ab'.repeat(32),
          expiresAt:now+600,telegramBound:true});
      }
      if(request.method()==='GET'&&path==='/api/auth/session')
        return reply(route,{authenticated:true,walletKey:wallet,transport:'bearer',network:'-239',telegramBound:true});
      if(request.method()==='GET'&&path==='/api/me')
        return reply(route,{walletKey:wallet,network:'-239',purpose:'bearer',referralCode:'MINE01'});
      if(request.method()==='POST'&&path==='/api/referral/attribution') {
        api.attributions.push({body,headers:request.headers()});
        const referrerId=addr('1');
        return reply(route,{walletKey:wallet,referrerId,bound:{subjectKey:wallet,referrerId,boundAt:now},
          parsed:body?.startapp?{raw:body.startapp,kind:'invite',teamId:null,targetId:null,referrerId:'CAND01'}:null});
      }
      if(request.method()==='GET'&&path==='/api/team/'+encodeURIComponent(wallet))
        return reply(route,{teamId:'G-TEAM1',name:'Squad',memberCount:1,bindStatus:'BOUND',captainWallet:wallet});
      return reply(route,{code:'TEST_UNHANDLED',message:request.method()+' '+path},404);
    }
    if(path==='/wallet.js') {
      return route.fulfill({contentType:'text/javascript',body:
        'export function walletProvider(onChange){let account;return {'+
        'async connect(payload){const r=await window.candidateConnect(payload);account=r.account;onChange?.(account);return r},'+
        'current:()=>account,send:tx=>window.candidateSend(tx),'+
        'async disconnect(){account=null;onChange?.(null)}}}'});
    }
    const name=path==='/'?'index.html':path.slice(1);
    try {return route.fulfill({contentType:mime[name.split('.').at(-1)]||'application/octet-stream',body:await built(name)});}
    catch {return route.abort();}
  });
  const launch=origin+'/?lang=en#tgWebAppData='+encodeURIComponent(RAW_INIT)+'&tgWebAppStartParam=invite_CAND01';
  await page.goto(launch);
  // The Telegram launch fragment is treated as /round; wait for the loaded round,
  // then use the real in-app link to the squad/invite page.
  await page.locator('.quest-tools a[href="#/team"]').click();
  await page.locator('[data-wallet]').click();
  await page.getByRole('heading',{name:'My squad'}).waitFor();

  try {
    // Login carried initData (D-13) and the launch startapp was attributed once (D-14).
    assert.equal(api.verifyBody?.telegramInitData, RAW_INIT);
    assert.equal(api.verifyBody?.transport, 'bearer');
    await waitUntil(()=>api.attributions.length===1,'auto attribution');
    assert.deepEqual(api.attributions[0].body,{startapp:'invite_CAND01'});
    assert.equal('referrerId' in api.attributions[0].body,false);

    // Invite code, Telegram invite link, copy and share controls are visible.
    await page.getByRole('heading',{name:'Invite friends'}).waitFor();
    await page.getByText('Your inviter is now linked and cannot be changed.').waitFor();
    assert.equal(await page.locator('.tx-list input[readonly]').inputValue(), INVITE);
    assert.equal(await page.locator('.tx-squad input[readonly]').evaluate(n=>getComputedStyle(n).textOverflow),'ellipsis');
    const widthOk=await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth
      && document.body.scrollWidth<=innerWidth);
    assert.equal(widthOk,true,'invite panel must not overflow at 320px');

    // Copy code -> clipboard receives the code.
    await page.getByRole('button',{name:'Copy code',exact:true}).click();
    await page.locator('.tx-status').filter({hasText:'Invite code copied.'}).waitFor();
    assert.deepEqual(await page.evaluate(()=>window.__copied),['MINE01']);

    // Copy invite link -> clipboard receives the t.me invite link.
    await page.getByRole('button',{name:'Copy invite link',exact:true}).click();
    await page.locator('.tx-status').filter({hasText:'Invite link copied.'}).waitFor();
    assert.equal(await page.evaluate(()=>window.__copied.at(-1)),INVITE);

    // navigator.share available -> Web Share API receives the invite URL.
    await page.getByRole('button',{name:'Share invite',exact:true}).click();
    await page.locator('.tx-status').filter({hasText:'Share sheet opened.'}).waitFor();
    assert.deepEqual(await page.evaluate(()=>window.__shared.map(item=>item.url)),[INVITE]);

    // Web Share API failure -> falls back to copying the link (no network needed).
    await page.evaluate(()=>{
      Object.defineProperty(navigator,'share',{configurable:true,writable:true,
        value:async()=>{throw new DOMException('denied','NotAllowedError');}});
    });
    const copiedBefore=await page.evaluate(()=>window.__copied.length);
    await page.getByRole('button',{name:'Share invite',exact:true}).click();
    await page.locator('.tx-status').filter({hasText:'Invite link copied.'}).waitFor();
    assert.equal(await page.evaluate(()=>window.__copied.length),copiedBefore+1);
    assert.equal(await page.evaluate(()=>window.__copied.at(-1)),INVITE);

    // Still only one auto-attribution: UI actions never re-submit it.
    assert.equal(api.attributions.length,1);
    assert.equal(api.requests.filter(item=>item.method==='POST'&&item.path==='/api/referral/attribution').length,1);

    // Manual invite-code entry is retained and still calls the existing route.
    await page.locator('.tx-list form input[name=ref]').fill('OTHER1');
    await page.getByRole('button',{name:'Link inviter',exact:true}).click();
    await waitUntil(()=>api.attributions.length===2,'manual attribution');
    assert.deepEqual(api.attributions[1].body,{ref:'OTHER1'});

    // No credential/launch data persisted or rendered into the page.
    assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
    assert.equal(await page.evaluate(()=>document.body.innerText.includes('auth_date')),false);
    assert.equal(await page.evaluate(()=>document.documentElement.innerHTML.includes('auth_date')),false);
    assert.equal(await page.evaluate(()=>window.__clipboardError||window.__shareError||''),'');
    assert.deepEqual(errors,[]);
  } catch (error) {
    t.diagnostic((await page.locator('body').innerText()).slice(-1200));
    t.diagnostic(JSON.stringify(api.requests.map(item=>item.method+' '+item.path)));
    throw error;
  }
});
