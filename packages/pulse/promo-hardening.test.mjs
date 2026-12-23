import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{checkEdgeRateLimitAsync} from '../../backend/src/cf-worker.mjs';
import {createD1RateLimitAdapter,RATE_LIMIT_GROUPS} from '../../backend/src/rate-limit.mjs';
import {createSqliteD1,FRESH_SCHEMA} from '../../backend/tests/helpers/test-env.mjs';
import {openCandidate} from './candidate-fixture.mjs';

// Other visitors on this egress consume the budget in a fixed minute.
// Serve the actual Worker's 429 (including CORS) to the cross-origin browser.
async function exhaust(page,origin,path,method,group) {
  const ip='192.0.2.8', nowSec=1233;
  const shared=createD1RateLimitAdapter(createSqliteD1(FRESH_SCHEMA));
  const env={A9_ALLOWED_ORIGINS:origin,A9_RATE_LIMIT_ADAPTER:{check:args=>shared.check({...args,nowSec})}};
  for(let i=0;i<RATE_LIMIT_GROUPS[group].limit;i++) {
    assert.equal((await checkEdgeRateLimitAsync(method,path,ip,nowSec,env)).allowed,true);
  }
  let calls=0;
  await page.route('https://api.a9.lat'+path,async route=>{
    if(route.request().method()!==method) return route.fallback();
    calls++;
    const response=await worker.fetch(new Request(route.request().url(),{
      method,headers:{origin,'cf-connecting-ip':ip},
    }),env);
    await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
  });
  return ()=>calls;
}

for (const surface of ['web','mini']) test(surface+' shared egress 429 keeps assist available and never replays a write',async t=>{
  const mini=surface==='mini';
  const {page,origin,state,errors,expectNoOverflow}=await openCandidate(t,surface,{
    deferNavigation:true,viewport:{width:mini?320:390,height:844},
  });
  await page.clock.install();
  const link=mini?'?lang=en#tgWebAppStartParam=assist_ch_123456789abc_ABC123':'?lang=zh#/rewards?chestId=ch_123456789abc&ref=ABC123';
  await page.goto(origin+'/'+link);
  await page.locator('[data-wallet]').click();
  const assist=page.locator('.gift-banner.assist button');
  await assist.waitFor();
  await page.waitForLoadState('networkidle');
  const path='/api/chests/ch_123456789abc/assist';
  // A blocked session probe must prevent the POST. A blocked POST must stay single-use.
  const attempts=mini ? await exhaust(page,origin,'/api/auth/session','GET','general')
    : await exhaust(page,origin,path,'POST','funds');
  const writes=()=>state.requests.filter(r=>r.method!=='GET').length;
  const before=writes();
  await assist.click();
  const text=mini?'Too many requests. Try again in 27 seconds.':'操作太频繁，请在 27 秒后重试。';
  await page.locator('.tx-status').filter({hasText:text}).waitFor();
  await expectNoOverflow('shared egress warning');
  await page.clock.fastForward(30000);
  await page.waitForLoadState('networkidle');
  assert.equal(attempts(),1);
  assert.equal(writes(),before);
  assert.ok(await assist.isEnabled());
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors.filter(e=>!/^Failed to load resource: .*status of 429\b/.test(e)),[]);
});

test('a throttled checkout never replays the intent or opens the wallet',async t=>{
  const {page,state,origin,button,login}=await openCandidate(t,'web');
  await page.clock.install();
  await login();
  const attempts=await exhaust(page,origin,'/api/presale/intent','POST','funds');
  await page.locator('[data-chest="chest_bronze"]').click();
  await button('Create order').click();
  await page.locator('.tx-status').filter({hasText:'Too many requests. Try again in 27 seconds.'}).waitFor();
  await page.clock.fastForward(30000);
  await page.waitForLoadState('networkidle');
  assert.equal(attempts(),1);
  assert.equal(await page.locator('.tx-dialog[open]').count(),0);
  assert.equal(state.signingActions.length+state.submissions.length,0);
});
