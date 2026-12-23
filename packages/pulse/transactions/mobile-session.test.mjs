import test from 'node:test';
import assert from 'node:assert/strict';
import {formatTonAddress} from '../../../backend/src/vendor/ton-address.js';
import {privateClient,mainnetKey,friendlyWallet,shortWallet,reviewAndSend} from './client.js';
import {failureNotice} from './notices.js';
import {reference} from './verification.js';

const origin='https://a9.lat', wallet='0:'+'af'.repeat(32);
const profile={walletKey:wallet,network:'-239',purpose:'cookie'};
const session={authenticated:true,network:'-239',walletKey:wallet,transport:'cookie'};
const response=data=>({ok:true,status:200,json:async()=>({ok:true,data})});
test('display and copy always share a non-bounceable mainnet wallet, never the signing key',()=>{
  const display=formatTonAddress(wallet);
  for (const input of [wallet,wallet.toUpperCase(),display,formatTonAddress(wallet,{bounceable:true})]) {
    assert.equal(friendlyWallet(input),display);
    assert.equal(mainnetKey(friendlyWallet(input)),wallet);
    assert.equal(shortWallet(input),display.slice(0,4)+'…'+display.slice(-4));
    const markup=reference(zh=>zh,'钱包','address',input);
    assert.ok(markup.includes('data-copy-ref="'+display+'"') && markup.includes('tonviewer.com/'+display));
    assert.ok(!markup.includes(wallet));
  }
  for(const bad of ['-1:'+wallet.slice(2),' '+wallet,'0:123',formatTonAddress(wallet,{testnet:true}),
    display.slice(0,10)+'!'+display.slice(11),display.slice(0,-2)+'!!']) {
    assert.throws(()=>friendlyWallet(bad));
    assert.ok(!reference(zh=>zh,'钱包','address',bad).includes('data-copy-ref'));
  }
});
test('restore is cookie-only, read-only and private, without a lifetime extension',async()=>{
  const paths=[];
  const request=async(url,init)=>{
    assert.equal(init.method,'GET');
    assert.equal(init.credentials,'include');
    assert.equal(init.redirect,'error');
    assert.equal(init.cache,'no-store');
    assert.ok(!init.headers.authorization);
    assert.equal(new URL(url).origin,'https://api.a9.lat');
    paths.push(new URL(url).pathname);
    return response(url.endsWith('session') ? session : profile);
  };
  for(const [surface,site] of [['mini','https://app.a9.lat'],['web','https://a9.lat.invalid']])
    assert.equal(await privateClient({surface,origin:site,request}).restore(),null);
  assert.deepEqual(paths,[]);
  const client=privateClient({surface:'web',origin,request});
  assert.deepEqual(await client.restore(),profile);
  assert.deepEqual(paths,['/api/auth/session','/api/me']);
  assert.deepEqual(await client.check(wallet),session);
  assert.equal(paths.length,3);
});
test('wrong transport, network, identity and delayed profile cannot revive a wallet',async()=>{
  for (const [a,b] of [[{transport:'bearer'},{}],[{network:'-3'},{}],[{authenticated:'yes'},{}],
    [{walletKey:formatTonAddress(wallet)},{}],[{},{purpose:'bearer'}],[{},{network:'-3'}],
    [{},{walletKey:'0:'+'ab'.repeat(32)}]]) {
    const c=privateClient({surface:'web',origin,request:async url=>response(url.endsWith('session')?{...session,...a}:{...profile,...b})});
    await assert.rejects(c.restore());
    await assert.rejects(c.get('/api/cards/mine'),{code:'AUTH_REQUIRED'});
  }
  let release;
  const c=privateClient({surface:'web',origin,request:async url=>url.endsWith('session')?response(session):
    new Promise(resolve=>{release=()=>resolve(response(profile));})});
  const read=c.restore();
  await new Promise(resolve=>setImmediate(resolve));
  c.clear();
  release();
  await assert.rejects(read,{code:'SESSION_CHANGED'});
  await assert.rejects(c.get('/api/cards/mine'),{code:'AUTH_REQUIRED'});
});
test('an expired challenge is replaced once before the wallet sees it, never replayed',async()=>{
  let issues=0;
  const c=privateClient({surface:'web',origin,request:async url=>{
    assert.ok(url.endsWith('/ton-proof/payload'));
    return response({payload:String(++issues),expiresAt:Math.floor(Date.now()/1000)+(issues===1?-1:60)});
  }});
  let seen;
  await assert.rejects(c.login(async value=>{seen=value; throw new Error('closed');}),/closed/);
  assert.equal(seen,'2');
  assert.equal(issues,2);
});
test('no payment warnings are emitted for sign-in, network or pre-payment errors',()=>{
  for (const code of ['AUTH_REQUIRED','SESSION_CHANGED','PROOF_INVALID','TIMEOUT','API_UNAVAILABLE',
    'NETWORK_MISMATCH','WALLET_CANCELLED','TELEGRAM_CHANNEL_REQUIRES_INIT_DATA','QUOTE_CHANGED'])
    for(const t of [zh=>zh,(_,en)=>en]) {
      const copy=failureNotice({code},t);
      assert.ok(copy);
      assert.doesNotMatch(copy,/重复|twice|pay again|核对中/i);
    }
});

test('a changed signer stops payment before review or submission, even during either check',async()=>{
  for(const change of ['before','probe','review']){
    let reviews=0,sends=0;
    const other='0:'+'bc'.repeat(32);
    let address=change==='before'?other:wallet;
    const validUntil=Math.floor(Date.now()/1000)+300;
    const client={
      async check(){ if(change==='probe') address=other; },
      async post(){ reviews++;address=other;return {intentId:'web17-pay:order',expiresAt:validUntil}; },
    };
    await assert.rejects(reviewAndSend({client,wallet,current:()=>({chain:'-239',address}),
      send:()=>{sends++;},intent:{action:'presale',refId:'order',transaction:{validUntil}}}),{code:'SESSION_CHANGED'});
    assert.equal(reviews,Number(change==='review'));
    assert.equal(sends,0);
  }
});

test('HTTP 429 exposes bounded seconds, even for a non-JSON response, without replaying a write',async()=>{
  let retry, attempts=0;
  const client=privateClient({surface:'web',origin,request:async(url,init)=>{
    if (init.method==='GET') return response(url.endsWith('session')?session:profile);
    attempts++;
    return new Response('busy',{status:429,headers:retry==null?{}:{'Retry-After':retry}});
  }});
  await client.restore();
  for (const [value,expected] of [['27',27],['0',1],['0005',5],['9'.repeat(400),300],
    ['-5',60],['1.5',60],['12 seconds',60],['',60],[null,60]]) {
    retry=value;
    const before=attempts;
    await assert.rejects(client.post('/api/presale/intent'),{code:'RATE_LIMITED',retryAfterSec:expected});
    assert.equal(attempts,before+1);
  }
  const error={code:'RATE_LIMITED',retryAfterSec:27};
  assert.equal(failureNotice(error,zh=>zh),'操作太频繁，请在 27 秒后重试。');
  assert.equal(failureNotice(error,(_,en)=>en),'Too many requests. Try again in 27 seconds.');
  assert.match(failureNotice({...error,retryAfterSec:1},(_,en)=>en),/1 second\.$/);
  assert.doesNotMatch(failureNotice({...error,retryAfterSec:'malformed'},zh=>zh),/malformed|NaN/);
});

test('only concurrent display reads share a request, scoped to one wallet and write revision',async()=>{
  const paths=[];
  let release, identity=wallet;
  const client=privateClient({surface:'web',origin,request:async(url,init)=>{
    const path=new URL(url).pathname;
    paths.push(path);
    if (path==='/api/auth/session') return response({...session,walletKey:identity});
    if (path==='/api/me') return response({...profile,walletKey:identity});
    if (init.method==='PATCH') await new Promise(resolve=>{release=resolve;});
    return response({n:paths.length});
  }});
  await client.restore();
  for (const path of ['/api/cards/mine','/api/chests/me','/api/me/notifications']) {
    const before=paths.length;
    const [a,b]=await Promise.all([client.get(path),client.get(path)]);
    assert.equal(a.n,b.n);
    assert.equal(paths.length,before+1);
    assert.notEqual((await client.get(path)).n,a.n);
  }
  for (const path of ['/api/auth/session','/api/me','/api/wallet/signing-review','/api/cards/mine?fresh=1',
    '/api/presale/orders/test','/api/user/test?view=balance&fresh=1']) {
    const before=paths.length;
    await Promise.all([client.get(path),client.get(path)]);
    assert.equal(paths.length,before+2);
  }
  const read=()=>client.get('/api/chests/me');
  const old=read(), patch=client.patch('/api/market/listings/test',{}), during=read();
  assert.notEqual((await old).n,(await during).n);
  release();
  await patch;
  assert.notEqual((await read()).n,(await during).n);
  const stale=read();
  client.clear();
  identity='0:'+'bc'.repeat(32);
  await assert.rejects(stale,{code:'SESSION_CHANGED'});
  assert.equal((await client.restore()).walletKey,identity);
  await read();
});

test('a session change takes priority over a late 429 and a rejected read is never cached',async()=>{
  let calls=0;
  const client=privateClient({surface:'web',origin,request:async url=>{
    if (!url.endsWith('/chests/me')) return response(url.endsWith('/session')?session:profile);
    calls++;
    return new Response(null,{status:429,headers:{'retry-after':'10'}});
  }});
  await client.restore();
  const read=()=>client.get('/api/chests/me');
  await assert.rejects(Promise.all([read(),read()]),{code:'RATE_LIMITED'});
  assert.equal(calls,1);
  const pending=read();
  client.clear();
  await assert.rejects(pending,{code:'SESSION_CHANGED'});
  assert.equal(calls,2);
});
