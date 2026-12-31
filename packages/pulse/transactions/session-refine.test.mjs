// Synthetic transports and an in-memory SDK double. Never connect to a wallet or network.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import * as web from './client.js';
import * as mini from './client-mini.js';
import {deliveryStep,orderState} from './checkout.js';

const wallet='0:'+'ab'.repeat(32);
const current=()=>({address:wallet,chain:'-239'});
const response=data=>({ok:true,status:200,json:async()=>({ok:true,data})});
const now=()=>Math.floor(Date.now()/1000);
const connect=async payload=>({account:current(),connectItems:{tonProof:{proof:{payload}}}});
function fixture(surface,read) {
  const app=surface==='mini',transport=app?'bearer':'cookie';
  const origin=app?'https://app.a9.lat':'https://a9.lat';
  const calls=[];
  const client=(app?mini:web).privateClient({origin,surface,async request(url,options){
    const path=new URL(url).pathname;
    calls.push(path);
    const user={walletKey:wallet,network:'-239',transport};
    if (path.endsWith('/payload')) return response({payload:'synthetic',expiresAt:now()+60,attemptToken:JSON.parse(options.body).attempt});
    if (path.endsWith('/verify')) return response(app?{...user,bearerToken:'a'.repeat(64),expiresAt:now()+120}:user);
    if (path.endsWith('/session')) return response({...user,authenticated:true});
    if (path.endsWith('/me')) return response({...user,purpose:transport});
    return read(path,options,transport);
  }});
  return {client,calls};
}

test('overlapping cookie restores read one profile without issuing a proof',async()=>{
  const {client,calls}=fixture('web');
  const users=await Promise.all([client.restore(),client.restore(),client.restore()]);
  assert.deepEqual(users.map(user=>user.walletKey),[wallet,wallet,wallet]);
  assert.deepEqual(calls,['/api/auth/session','/api/me']);
  client.clear();
});

for (const [surface,entry] of [['web',web],['mini',mini]]) {
  test(surface+' · a second click cannot issue another challenge or restore a stale profile',async t=>{
    const {client,calls}=fixture(surface);
    t.after(()=>client.clear());
    const ready=Promise.withResolvers(),finish=Promise.withResolvers();
    const first=client.login(async payload=>{
      ready.resolve();
      await finish.promise;
      return connect(payload);
    });
    await ready.promise;
    await assert.rejects(client.login(connect),{code:'SESSION_CHANGED'});
    assert.equal(await client.restore(),null);
    client.clear();
    finish.resolve();
    await assert.rejects(first,{code:'SESSION_CHANGED'});
    assert.deepEqual(calls,['/api/auth/ton-proof/payload']);
    assert.equal((await client.login(connect)).walletKey,wallet);
  });

  test(surface+' · one sign-out receipt, no new writes or late private reads during revocation',async t=>{
    const receipt=Promise.withResolvers(),late=Promise.withResolvers();
    const {client,calls}=fixture(surface,(path,options,transport)=>{
      if (path.endsWith('/logout')) {
        assert.deepEqual(JSON.parse(options.body),{transport});
        assert.equal(Boolean(options.headers.authorization),surface==='mini');
        return receipt.promise;
      }
      return late.promise;
    });
    t.after(()=>client.clear());
    await client.login(connect);
    const read=client.get('/api/cards/mine');
    const one=client.logout(),two=client.logout();
    await assert.rejects(client.post('/api/presale/intent'),{code:'SESSION_CHANGED'});
    await assert.rejects(client.login(connect),{code:'SESSION_CHANGED'});
    assert.equal(await client.restore(),null);
    late.resolve(response({cards:['old']}));
    await assert.rejects(read,{code:'SESSION_CHANGED'});
    assert.deepEqual(calls.slice(-2),['/api/cards/mine','/api/auth/logout']);
    const data={revoked:true,transport:surface==='mini'?'bearer':'cookie'};
    receipt.resolve(response(data));
    assert.deepEqual(await Promise.all([one,two]),[data,data]);
    await assert.rejects(client.get('/api/cards/mine'),{code:'AUTH_REQUIRED'});
  });

  test(surface+' · a timeout or partial receipt cannot confirm sign-out',async t=>{
    for (const [code,result] of [
      ['LOGOUT_UNCONFIRMED',()=>response({revoked:true})],
      ['TIMEOUT',()=>({ok:true,status:200,json:async()=>{throw new DOMException('','AbortError');}})],
    ]) {
      const {client}=fixture(surface,result);
      t.after(()=>client.clear());
      await client.login(connect);
      await assert.rejects(client.logout(),{code});
      await assert.rejects(client.get('/api/cards/mine'),{code:'AUTH_REQUIRED'});
    }
  });

  test(surface+' · a second login with the same wallet invalidates an earlier signing review',async()=>{
    let generation=1, sends=0;
    const validUntil=now()+120;
    const client={generation:()=>generation,check:async()=>{},post:async()=>{
      generation++;
      return {intentId:'web17-pay:order',expiresAt:validUntil};
    }};
    await assert.rejects(entry.reviewAndSend({client,wallet,current,
      intent:{action:'presale',refId:'order',transaction:{validUntil}},
      send:async()=>{ sends++; return {boc:'fixture'}; }}),{code:'SESSION_CHANGED'});
    assert.equal(sends,0);
  });

  test(surface+' · overlapping reviews and an ambiguous wallet result never resubmit a prepared order',async()=>{
    let reviews=0,sends=0;
    const ready=Promise.withResolvers(),reply=Promise.withResolvers();
    const validUntil=now()+120;
    const intent={action:'presale',refId:'order',transaction:{validUntil}};
    const client={check:async()=>{},post:async()=>{
      reviews++;
      return {intentId:'web17-pay:order',expiresAt:validUntil};
    }};
    const pay=order=>entry.reviewAndSend({client,wallet,current,intent:order,
      send:async()=>{sends++; ready.resolve(); return reply.promise;}});
    const active=pay(intent);
    await ready.promise;
    await assert.rejects(pay(structuredClone(intent)),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
    reply.resolve({boc:'  '});
    await assert.rejects(active,{code:'SUBMISSION_UNKNOWN'});
    await assert.rejects(pay(intent),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
    assert.deepEqual([reviews,sends],[1,1]);
  });
}

test('late failures belong to the old session, including an interrupted response body',async()=>{
  for (const body of [false,true]) {
    const waiting=Promise.withResolvers(),reply=Promise.withResolvers();
    const {client}=fixture('web',()=>{
      if (body) return {status:200,json(){waiting.resolve();return reply.promise;}};
      waiting.resolve();
      return reply.promise;
    });
    await client.restore();
    const read=client.get('/api/cards/mine');
    await waiting.promise;
    client.clear();
    await client.restore();
    reply.reject(new DOMException('','TimeoutError'));
    await assert.rejects(read,{code:'SESSION_CHANGED'});
    assert.equal((await client.check(wallet)).walletKey,wallet);
    client.clear();
  }
});

test('invalid retry headers never give the UI an infinite timer',async()=>{
  const {client}=fixture('web',()=>new Response('',{status:429,headers:{'retry-after':'9'.repeat(400)}}));
  await client.restore();
  const start=Date.now();
  await assert.rejects(client.get('/api/cards/mine'),error=>error.code==='RATE_LIMITED' &&
    Number.isSafeInteger(error.retryAt) && error.retryAt>=start+300000 && error.retryAt<=Date.now()+300000);
  client.clear();
});

test('a completed flag and malformed transaction references cannot show an arrival',()=>{
  const completed={status:'COMPLETED',inboundTxHash:'aa'.repeat(32),payoutTxHash:'bb'.repeat(32),cardDeliveryStatus:'DONE'};
  for (const patch of [{inboundTxHash:'sent'},{payoutTxHash:{id:1}},{cardDeliveryStatus:'WAITING'}]) {
    const pending={...completed,...patch};
    assert.equal(deliveryStep(pending),0);
    assert.match(orderState(pending,zh=>zh),/等待确认/);
  }
  assert.equal(deliveryStep(completed),3);
  assert.match(orderState({...completed,payoutTxHash:completed.inboundTxHash},zh=>zh),/等待确认/);
});

test('the proof deadline closes one picker and a new click can start a fresh selection',async t=>{
  const {build}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/esbuild');
  const compiled=await build({entryPoints:[fileURLToPath(new URL('./wallet.js',import.meta.url))],format:'cjs',
    bundle:true,external:['@tonconnect/ui'],write:false});
  let opened=0,closed=0,signal;
  const ready=Promise.withResolvers();
  class TonConnectUI {
    onStatusChange() {}
    setConnectRequestParameters(value) { if (value.state==='ready') ready.resolve(); }
    connectWallet(options) {
      opened++;
      signal=options.signal;
      return opened===1?new Promise(()=>{}):connect('synthetic');
    }
    closeModal() {closed++;}
  }
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000000});
  const module={};
  runInNewContext(compiled.outputFiles[0].text,{module,location:{origin:'https://a9.lat'},
    require:()=>({TonConnect:class {},TonConnectUI}),AbortController,Date,setTimeout,clearTimeout});
  const picker=module.exports.walletProvider(()=>{},'web');
  const {client,calls}=fixture('web');
  picker.begin();
  picker.begin();
  const one=client.login(picker.connect).catch(error=>{ picker.cancel(); throw error; });
  await ready.promise;
  t.mock.timers.tick(60000);
  await assert.rejects(one,{code:'TIMEOUT'});
  assert.equal(signal.aborted,true);
  assert.deepEqual([opened,closed],[1,1]);
  assert.deepEqual(calls,['/api/auth/ton-proof/payload']);
  picker.begin();
  const two=client.login(picker.connect);
  t.mock.timers.tick(1);
  assert.equal((await two).walletKey,wallet);
  assert.equal(opened,2);
  client.clear();
});
