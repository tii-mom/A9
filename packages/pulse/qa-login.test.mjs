// Run with node --test packages/pulse/qa-login.test.mjs. Chromium stays offline.
// Uses the ordinary Web/Mini pulse entry. Only the wallet UI and same-origin API
// are simulated; never makes a payment or generates a signature.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {buildLogin} from './qa/build-login.mjs';
const {chromium}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const address='0:'+'4'.repeat(64);
const channelData='auth_date=1&hash=local-qa';
const auth='/api/auth/', payload=auth+'ton-proof/payload', verify=auth+'ton-proof/verify';
const session=auth+'session', me='/api/me', logout=auth+'logout';

async function run(browser,dir,side,mode) {
  const mini=side==='mini', site='https://'+side+'.qa.invalid';
  const origin=mode==='wrong origin'?'https://other.invalid':site;
  const transport=mini?'bearer':'cookie';
  const context=await browser.newContext({offline:true,serviceWorkers:'block',viewport:{width:390,height:844}});
  let valid=false, challenge, attempts=0, connections=0, verified=0, manualLogin=0;
  const calls=[], faults=[];
  const account={walletKey:address,network:'-3',authenticated:true,transport,purpose:transport};
  const page=await context.newPage();
  page.setDefaultTimeout(9000);
  page.on('pageerror',e=>faults.push(e.message));
  await page.addInitScript(data=>{window.Telegram={WebApp:{initData:data}};},channelData);
  await page.exposeFunction('qaSimulateConnect',value=>{
    connections++;
    if(value!==challenge?.payload) faults.push('challenge mismatch');
    if(mode==='cancel') throw Error('cancelled');
    return {account:{address,chain:mode==='wrong network'?'-239':'-3'},
      connectItems:{tonProof:{proof:{payload:mode==='proof mismatch'?'invalid':value}}}};
  });
  const bearer='b'.repeat(64);
  const cookie='__Host-synthetic=qa; Path=/; Secure; HttpOnly; SameSite=Strict';
  async function respond(r) {
    const req=r.request(),u=new URL(req.url()), path=u.pathname;
    assert.equal(u.origin,origin);
    if(!path.startsWith('/api/')) {
      if(path==='/tonconnect-manifest.json' && mode==='bad manifest')
        return r.fulfill({json:{url:site,iconUrl:'/icon.png'}});
      const name=path==='/'?'index.html':path.slice(1);
      assert.match(name,/^[a-zA-Z0-9_./-]+$/);
      assert.ok(!name.includes('..'));
      return r.fulfill({path:join(dir,name)});
    }
    if(path==='/api/config'||path==='/api/rounds')
      return r.fulfill({status:503,json:{ok:false,error:{code:'CHAIN_UNAVAILABLE'}}});
    assert.equal(origin,site);
    assert.ok([payload,verify,session,me,logout].includes(path),'Unexpected API '+path);
    calls.push(path);
    const headers=await req.allHeaders();
    const post=path!==session && path!==me;
    assert.equal(req.method(),post?'POST':'GET');
    if(post) assert.equal(headers.origin,site);
    const data=post?req.postDataJSON():null;
    const ok=(data,extra={})=>r.fulfill({json:{ok:true,data},headers:{'cache-control':'no-store',...extra}});
    if(path===payload) {
      attempts++;
      if(mini) {
        assert.equal(data.transport,'bearer');
        assert.match(data.attempt,/^[0-9a-f]{64}$/);
      } else assert.deepEqual(data,{});
      if(mode==='weak network') await new Promise(resolve=>setTimeout(resolve,120));
      if(mode==='offline') return r.abort('internetdisconnected');
      const expired=mode==='expired' || (mode==='renew'&&attempts===1);
      challenge={payload:'synthetic-'+attempts,attemptToken:data.attempt,expiresAt:Math.floor(Date.now()/1000)+(expired?-2:90)};
      return ok(challenge);
    }
    if(path===verify) {
      verified++;
      assert.equal(data.network,'-3');
      assert.equal(data.address,address);
      assert.equal(data.proof.payload,challenge.payload);
      assert.equal(data.telegramInitData,mini?channelData:undefined);
      assert.equal(data.attempt,challenge.attemptToken);
      assert.equal(data.transport,mini?'bearer':undefined);
      challenge=null;
      valid=true;
      return mini?ok({...account,bearerToken:bearer,expiresAt:Math.floor(Date.now()/1000)+120}):
        ok(account,{'set-cookie':cookie});
    }
    if(path===session && !valid) return ok({authenticated:false});
    assert.ok(valid);
    if(mini) {
      assert.equal(headers.authorization,'Bearer '+bearer);
      assert.equal(headers.cookie,undefined);
    } else {
      assert.equal(headers.authorization,undefined);
      assert.equal(headers.cookie,'__Host-synthetic=qa');
    }
    if(path===logout) {
      assert.equal(data.transport,transport);
      valid=false;
      return ok({revoked:true,transport},mini?{}:{'set-cookie':cookie+'; Max-Age=0'});
    }
    if(mode==='stale session' && path===session) return ok({...account,network:'-239'});
    return ok(account);
  }
  await context.route('**/*',r=>respond(r).catch(async e=>{
    faults.push(e.message);
    await r.abort().catch(()=>{});
  }));
  try {
    await page.goto(origin+'/?lang=en#/market');
    const wallet=page.locator('[data-wallet]').first();
    const signedIn=()=>page.waitForFunction(()=>document.querySelector('[data-wallet]')?.textContent.includes('…'));
    const signedOut=()=>page.waitForFunction(()=>document.querySelector('[data-wallet]')?.textContent.includes('Connect wallet'));
    await signedOut();
    await wallet.click();
    manualLogin++;
    if(['normal','weak network','renew'].includes(mode)){
      await signedIn();
      assert.deepEqual(calls.slice(calls.indexOf(payload)),[payload,...(mode==='renew'?[payload]:[]),verify,session,me]);
      assert.equal(verified,1);
      assert.equal(connections,1);
      if(mode==='normal') {
        await Promise.all([
          page.waitForResponse(r=>new URL(r.url()).pathname==='/api/auth/session'),
          page.evaluate(()=>{window.dispatchEvent(new Event('pagehide'));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));}),
        ]);
        await signedIn();
        assert.equal(calls.at(-1),session);
        await page.reload();
        if(mini) {
          await signedOut();
          assert.equal(attempts,1);
          assert.equal((await context.cookies()).length,0);
          await wallet.click();
          manualLogin++;
        }
        await signedIn();
        assert.equal(verified,manualLogin);
        assert.deepEqual(calls.slice(-2),[session,me]);
      }
      assert.equal(await page.evaluate(()=>[...Object.values(localStorage),...Object.values(sessionStorage)]
        .some(s=>s.includes('b'.repeat(64))||s.includes('hash=local-qa'))),false);
      await wallet.click();
      await Promise.all([
        page.waitForResponse(r=>new URL(r.url()).pathname===logout),
        page.locator('dialog.wallet-menu button.disconnect').click(),
      ]);
      await signedOut();
      assert.equal(valid,false);
      assert.equal(calls.at(-1),logout);
      const resumed=mini?null:page.waitForResponse(r=>new URL(r.url()).pathname===session);
      await page.reload();
      await resumed;
      await signedOut();
      assert.equal(verified,manualLogin);
      assert.equal((await context.cookies()).length,0);
    } else {
      await page.waitForFunction(()=>document.querySelector('.tx-status')?.textContent.length>0);
      await signedOut();
      const notice=await page.locator('.tx-status').textContent();
      if(mode==='wrong network') assert.match(notice,/TON testnet/);
      if(mode==='cancel') assert.match(notice,/cancel/i);
      if(mode==='expired'||mode==='proof mismatch') assert.match(notice,/not be verified/);
      if(mode==='stale session') assert.match(notice,/session expired/i);
      assert.equal(attempts,mode==='wrong origin'?0:mode==='expired'?2:1);
      assert.equal(connections,['wrong origin','expired','offline','bad manifest'].includes(mode)?0:1);
      assert.equal(verified,mode==='stale session'?1:0);
    }
    assert.deepEqual(faults,[]);
  } catch(e) {
    throw Error(JSON.stringify({side,mode,calls,connections,verified,faults,notice:await page.locator('.tx-status').first().textContent({timeout:500}).catch(()=>null)}),{cause:e});
  } finally {await context.close();}
}

test('QA only · offline authentication with the compiled Pulse application',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'a9-auth-'));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const browser=await chromium.launch();
  t.diagnostic('offline Chromium '+browser.version()+' · auth API and SDK simulated · 390x844');
  t.after(()=>browser.close());
  for(const side of ['web','mini']){
    const dir=join(tmp,side);
    await buildLogin(side,dir);
    const manifest=JSON.parse(await readFile(join(dir,'tonconnect-manifest.json'),'utf8'));
    assert.equal(manifest.url,'https://'+side+'.qa.invalid');
    assert.equal(manifest.iconUrl,manifest.url+'/icon.png');
    for(const mode of ['normal','weak network','renew','wrong network','wrong origin','cancel','offline','expired',
      'proof mismatch','stale session','bad manifest']){
      await t.test(side+' · '+mode,()=>run(browser,dir,side,mode));
    }
  }
});
