import test from 'node:test';
import assert from 'node:assert/strict';
import * as web from './client.js';
import * as mini from './client-mini.js';

const wallet='0:'+'5'.repeat(64);
const current=()=>({address:wallet,chain:'-239'});
const connect=async payload=>({account:current(),connectItems:{tonProof:{proof:{payload}}}});
const reply=(data,extra={})=>({status:200,ok:true,json:async()=>({ok:true,data,...extra})});
async function session(t,surface,read,expired) {
  const app=surface==='mini', transport=app?'bearer':'cookie';
  const origin=app?'https://app.a9.lat':'https://a9.lat';
  const user={walletKey:wallet,network:'-239',transport};
  const client=(app?mini:web).privateClient({surface,origin,expired,async request(url,options){
    const path=new URL(url).pathname;
    const expiresAt=Math.floor(Date.now()/1000)+120;
    if (path.endsWith('/payload'))return reply({payload:'local',expiresAt,attemptToken:JSON.parse(options.body).attempt});
    if (path.endsWith('/verify'))return reply(app?{...user,bearerToken:'f'.repeat(64),expiresAt}:user);
    if (path.endsWith('/session'))return reply({...user,authenticated:true});
    if (path.endsWith('/me'))return reply({...user,purpose:transport});
    return read();
  }});
  t.after(()=>client.clear());
  await client.login(connect);
  return client;
}

for(const [surface,entry] of [['web',web],['mini',mini]]) {
  test(surface+' · stale envelope or data cannot unlock a claim or credit a receipt',async t=>{
    let value, expired=0;
    const client=await session(t,surface,()=>value,()=>expired++);
    for(const flag of ['stale','snapshotStale','degraded']){
      for(const result of [reply({cards:[]},{[flag]:true}),reply({cards:[],[flag]:true})]){
        value=result;
        await assert.rejects(client.get('/api/cards/mine'),{code:'CARD_CHANGED'});
        await assert.rejects(client.get('/api/cards/preview'),{code:'CARD_CHANGED'});
        await assert.rejects(client.post('/api/cards/claim-newbie'),{code:'CARD_CHANGED'});
      }
    }
    value={status:401,ok:false};
    await assert.rejects(client.get('/api/cards/mine'),{code:'AUTH_REQUIRED'});
    assert.equal(expired,1);
    await assert.rejects(client.check(wallet),{code:'AUTH_REQUIRED'});
  });
  test(surface+' · first-round review rechecks trusted expiry, other rounds keep their clock',async()=>{
    const trusted=Math.floor(Date.now()/1000)-3600,validUntil=trusted+120;
    let at=trusted, change, reviews=0, sent=0;
    const client={check:async()=>{},post:async()=>{
      reviews++;
      if(change)at=validUntil;
      return {intentId:'local-order',expiresAt:validUntil};
    }};
    const submit=(roundId,action)=>entry.reviewAndSend({client,wallet,current,nowSec:()=>at,
      intent:{action,roundId,refId:'local-order',transaction:{validUntil}},
      send:async()=>{sent++;return {boc:'local'}}});
    for(const action of ['stake','early_exit','claim'])await submit(1,action);
    assert.deepEqual([reviews,sent],[3,3]);
    const rejected={code:'SIGNING_ORDER_RECHECK_REQUIRED'};
    await assert.rejects(submit(2,'stake'),rejected);
    await assert.rejects(submit(1,'card_market'),rejected);
    for(const n of [NaN,0,-1,validUntil]){
      at=n;
      await assert.rejects(submit(1,'stake'),rejected);
    }
    assert.deepEqual([reviews,sent],[3,3]);
    at=trusted;change=true;
    await assert.rejects(submit(1,'stake'),rejected);
    assert.deepEqual([reviews,sent],[4,3]);
  });
}

test('Mini · device clock changes after login cannot extend the verified session or end it early',async t=>{
  const base=Date.now();
  let wall=base,mono=50000,expired=0;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>mono);
  const client=await session(t,'mini',()=>reply({cards:[]}),()=>expired++);
  wall=base+3600000;
  await client.check(wallet);
  assert.equal(expired,0);
  wall=base-3600000;
  mono+=120001;
  await assert.rejects(client.check(wallet),{code:'AUTH_REQUIRED'});
  assert.equal(expired,1);
});
