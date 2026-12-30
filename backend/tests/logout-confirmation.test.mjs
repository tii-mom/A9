import test from 'node:test';
import assert from 'node:assert/strict';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {privateClient as web} from '../../packages/pulse/transactions/client.js';
import {privateClient as mini} from '../../packages/pulse/transactions/client-mini.js';
import {WalletSessions} from '../src/wallet-sessions.mjs';
import {checkEdgeRateLimitAsync} from '../src/cf-worker.mjs';
import {RATE_LIMIT_GROUPS, classifyRateLimitRoute} from '../src/rate-limit.mjs';

const site='https://a9.lat',app='https://app.a9.lat';
const path='/api/auth/logout';

test('sign-out has a bounded, independent write budget and requires the configured shared limiter',async ()=>{
  assert.equal(classifyRateLimitRoute('POST',path),'logout');
  assert.equal(classifyRateLimitRoute('GET',path),'general');
  assert.equal(classifyRateLimitRoute('POST',path+'-all'),'general');
  assert.deepEqual(RATE_LIMIT_GROUPS.logout,{limit:60,windowSec:60});
  const env={A9_REQUIRE_SHARED_RATE_LIMIT:'1'};
  const check=()=>checkEdgeRateLimitAsync('POST',path,'192.0.2.8',1000,env);
  assert.equal((await check()).allowed,false);
  env.A9_RATE_LIMIT_ADAPTER={check:async ({group,limit})=>{
    assert.equal(group,'logout');
    assert.equal(limit,60);
    return {allowed:false,retryAfter:8};
  }};
  assert.deepEqual(await check(),{allowed:false,retryAfter:8});
});

test('busy general reads do not block logout, and web and mini revoke only their own sessions',async t=>{
  const api=await isolatedCheckout(t);
  const desktop=web({origin:site,surface:'web',request:api.transport(site)});
  const mobile=mini({origin:app,surface:'mini',request:api.transport(app)});
  t.after(()=>{desktop.clear();mobile.clear();});
  await desktop.login(api.connect(site));
  await mobile.login(api.connect(app));
  const active=async()=> (await api.DB.prepare('SELECT purpose FROM auth_wallet_sessions WHERE revoked_at IS NULL ORDER BY purpose').all()).results.map(row=>row.purpose);
  assert.deepEqual(await active(),['bearer','cookie']);
  const groups=[];
  api.env.A9_RATE_LIMIT_ADAPTER={check:async ({group})=>{
    groups.push(group);
    return group==='general'?{allowed:false,retryAfter:9}:{allowed:true};
  }};
  await assert.rejects(desktop.get('/api/me'),{code:'RATE_LIMITED'});
  assert.deepEqual(await desktop.logout(),{revoked:true,transport:'cookie'});
  assert.deepEqual(await active(),['bearer']);
  assert.deepEqual(await mobile.logout(),{revoked:true,transport:'bearer'});
  assert.deepEqual(await active(),[]);
  assert.deepEqual(groups,['general','logout','logout']);
});

test('a store that did not apply a revoke cannot confirm a still-active session',async t=>{
  const api=await isolatedCheckout(t);
  const client=web({origin:site,surface:'web',request:api.transport(site)});
  t.after(()=>client.clear());
  await client.login(api.connect(site));
  t.mock.method(WalletSessions.prototype,'revoke',async()=>false);
  await assert.rejects(client.logout(),{code:'LOGOUT_UNCONFIRMED',status:503});
  assert.equal((await api.DB.prepare('SELECT COUNT(*) AS n FROM auth_wallet_sessions WHERE revoked_at IS NULL').first()).n,1);
});

test('an incomplete or wrong-channel receipt cannot confirm logout',async t=>{
  const api=await isolatedCheckout(t);
  const transport=api.transport(site);
  for (const data of [{},{revoked:false,transport:'cookie'},{revoked:true,transport:'bearer'}]) {
    const request=(url,opts)=>new URL(url).pathname===path?Response.json({ok:true,data}):transport(url,opts);
    const client=web({origin:site,surface:'web',request});
    await client.login(api.connect(site));
    await assert.rejects(client.logout(),{code:'LOGOUT_UNCONFIRMED'});
    await assert.rejects(client.get('/api/me'),{code:'AUTH_REQUIRED'});
  }
});
