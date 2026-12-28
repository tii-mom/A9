import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test, before, after } from 'node:test';
import { guardedCheckout } from '../../backend/tests/helpers/direct-checkout.mjs';
import { D1PresaleRepo } from '../../backend/src/d1-presale-repo.mjs';
import { makeCheckoutQuote } from '../../backend/src/presale-checkout-quote.mjs';
import { transactions } from './transactions.mjs';

const { chromium } = createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const origin = 'https://a9.lat';
const apiOrigin = 'https://api.a9.lat';
const directPath = '/api/presale/direct-intent';
const reviewPath = '/api/wallet/signing-review';
const deliveryPath = '/api/presale/delivery/';
const sessionPath = '/api/auth/session';
const low = 'HOT_WALLET_LOW_INVENTORY';
const hard = 'HOT_WALLET_BELOW_HARD_STOP';
let browser, out, files;
before(async () => {
  out = join(await mkdtemp(join(tmpdir(), 'a9-recovery-')), 'web');
  await transactions({ out, surface: 'web', direct: true });
  files = new Set(await readdir(out, {recursive:true}));
  browser = await chromium.launch();
});
after(async () => browser?.close());

async function fixture(t, fault = {}) {
  const api = await guardedCheckout(t, false, false, false, {
    simulatedBlockTime: () => Math.floor(Date.now() / 1000),
  });
  let otherSession;
  if (fault.rotateSession) {
    const {privateClient}=await import('./transactions/client.js');
    otherSession=api.transport(origin);
    const other=privateClient({surface:'web',origin,request:otherSession});
    await other.login(api.connect(origin));
    t.after(()=>other.clear());
  }
  const context = await browser.newContext({ offline:true, reducedMotion:'reduce', serviceWorkers:'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  let elapsed = 0;
  if (fault.clock) {
    const now = Date.now;
    t.mock.method(Date, 'now', () => now() + elapsed);
    await page.clock.setFixedTime(new Date(Date.now()));
  }
  const advance = async ms => {
    elapsed += ms;
    await page.clock.setFixedTime(new Date(Date.now()));
  };
  if (fault.holdFingerprint) {
    await page.addInitScript(() => {
      const digest = SubtleCrypto.prototype.digest;
      SubtleCrypto.prototype.digest = function(algorithm,data) {
        if (algorithm === 'SHA-256' && /^0:[a-f0-9]{64}\/[a-f0-9]{32}\/chest_/.test(new TextDecoder().decode(data))) {
          window.fingerprintHeld = true;
          return new Promise(() => {});
        }
        return digest.call(this,algorithm,data);
      };
    });
  }
  if (fault.timeout) {
    await page.addInitScript(path => {
      const original = window.fetch;
      let pending = true;
      window.fetch = async (url, options) => {
        if (pending && new URL(url, location.href).pathname === path && !JSON.parse(options.body).recoverOnly) {
          pending = false;
          const signal = AbortSignal.timeout(0);
          await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
          throw signal.reason;
        }
        return original(url,options);
      };
    }, directPath);
  }
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const events = [], intents = [];
  const wallet = {connect:0, send:0};
  const issue = api.connect(origin);
  await page.exposeFunction('issueProof', payload => {
    wallet.connect++;
    if (fault.cancelFirst && wallet.connect === 1) throw Error('cancelled');
    return payload === null ? {account:api.account} : issue(payload);
  });
  await page.exposeFunction('submitTest', () => {
    wallet.send++;
    if (fault.bridge) return fault.bridge;
    return fault.unknown ? {} : {boc:'simulated'};
  });
  // All requests are local, including both origins used for proof and CORS.
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (![origin,apiOrigin].includes(url.origin)) return route.abort();
    if (path.startsWith('/api/')) {
      const method = req.method();
      const event = {path, method, review:url.searchParams.has('review')};
      if (method !== 'OPTIONS') events.push(event);
      if (method === 'POST' && path === directPath) {
        const body = req.postDataJSON();
        Object.assign(event, {key:req.headers()['x-idempotency-key'], sku:body.skuId, recovery:body.recoverOnly === true});
        intents.push(event);
      }
      if (method !== 'OPTIONS' && fault.before && await fault.before(event, route)) return;
      const res = otherSession && method==='GET' && (path===sessionPath || (path.startsWith(deliveryPath) && url.searchParams.has('directCheck'))) && fault.rotateSession()
        ? await otherSession(path+url.search,{method,credentials:'include'})
        : await api.http(apiOrigin + path + url.search, {
        method, headers:await req.allHeaders(), body:req.postData() ?? undefined,
      });
      const body = await res.text();
      event.status = res.status;
      if (intents.includes(event)) {
        const json = JSON.parse(body);
        event.code = json.error?.code;
        event.action = json.data?.paymentAction;
        event.orderId = json.data?.orderId;
      }
      try {
        if (method !== 'OPTIONS' && fault.after && await fault.after(event, route, body)) return;
      } catch (error) {
        errors.push(error.message);
      }
      return route.fulfill({status:res.status, headers:Object.fromEntries(res.headers), body});
    }
    const file = path === '/' ? 'index.html' : path.slice(1);
    if (file === 'wallet.js') {
      return route.fulfill({contentType:'text/javascript', body:`
        export function walletProvider(changed) {
          let account;
          window.switchWallet = () => { account = {address:'0:'+'b'.repeat(64), chain:'-239'}; changed(account) };
          return {
            connect:async p => { const result = await window.issueProof(p ?? null); account = result.account; return result },
            current:() => account, send:window.submitTest, disconnect:async () => { account = null }
          };
        }`});
    }
    if (!files.has(file)) return route.abort();
    return route.fulfill({path:join(out,file)});
  });
  const orders = async () => (await api.DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first()).n;
  const reviews = () => events.filter(e => e.path === reviewPath && e.method === 'POST').length;
  t.after(async () => {
    await context.close();
    t.diagnostic(JSON.stringify({intents:intents.map(e => [e.sku,e.recovery,e.status,e.code || e.action]),reviews:reviews(),wallet}));
    assert.deepEqual(errors, []);
  });
  const stock = async raw => api.DB.prepare(`UPDATE runner_heartbeats
    SET meta_json=json_set(meta_json,'$.inventory.presale.a9AvailableRaw',?,'$.inventory.presale.a9Raw',?)
    WHERE runner_id='isolated'`).bind(raw,raw).run();
  const select = async sku => {
    if (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape');
    await page.locator('[data-chest="chest_'+sku+'"]').click();
  };
  const buy = page.locator('dialog[open] button[data-direct="1"]');
  const progress = page.locator('dialog[open] button[data-direct-progress]');
  const notice = page.locator('.tx-status').filter({hasText:/\S/});
  const saved = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('a9.direct.v1')));
  const purchase = async (waitForNotice = true) => {
    await buy.evaluate(b => { b.click(); b.click(); });
    if (waitForNotice) await notice.waitFor({state:'attached'});
  };
  await page.goto(origin+'/?pay=1#/market');
  await page.locator('[data-chest="chest_bronze"]').waitFor();
  if (fault.signedOut) await select('silver');
  else {
    const account = page.locator('[data-wallet]');
    await account.click();
    await account.filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
    await select('legendary');
  }
  return {api, page, advance, stock, orders, events, intents, reviews, wallet, select, buy, progress, notice, saved, purchase};
}

test('V1 first connection can be cancelled and retried without authorizing a purchase', async t=>{
  const f = await fixture(t,{signedOut:true,cancelFirst:true});
  const thumb=f.page.locator('dialog[open] .direct-detail .buy-total .m-chest-art[data-metal=silver][style*="--atlas"]');
  await thumb.waitFor({state:'visible'});
  assert.match(await thumb.evaluate(el=>getComputedStyle(el,'::before').backgroundImage),
    /^url\(".+\/chests\/cases\.(?:avif|webp)(?:\?[^"]*)?"\)$/);
  assert.match(await f.buy.innerText(),/连接钱包，继续购买 · 5\.05 GRAM/);
  await f.buy.click();
  await f.notice.filter({hasText:/已取消连接/}).waitFor({state:'attached'});
  assert.equal(await f.buy.isEnabled(),true);
  assert.equal(await f.orders(),0);
  assert.equal(f.intents.length,0);
  await f.buy.click();
  await f.buy.filter({hasText:/立即购买 · 5\.05 GRAM/}).waitFor();
  assert.equal(f.wallet.connect,2);
  assert.equal(await f.orders(),0);
  assert.equal(f.intents.length,0);
  assert.equal(f.reviews(),0);
  assert.equal(f.wallet.send,0);
  await f.purchase();
  assert.equal(f.intents.length,1);
  assert.equal(f.intents[0].sku,'chest_silver');
  assert.equal(await f.orders(),1);
  assert.equal(f.reviews(),1);
  assert.equal(f.wallet.send,1);
});

test('unresolved bridge permits original read only and ignores a late return after navigation', async t => {
  let release;
  const f=await fixture(t,{bridge:new Promise(done=>{release=done})});
  await f.purchase(false);
  await f.progress.waitFor();
  assert.equal(await f.buy.isDisabled(),true);
  const start=f.events.length, saved=await f.saved();
  assert.equal(saved.phase,'sending');
  const response=f.page.waitForResponse(r => new URL(r.url()).pathname===deliveryPath+saved.orderId);
  await f.progress.evaluate(b=>{ b.click(); b.click(); });
  assert.equal((await response).status(),200);
  await f.page.locator('.instant-panel[data-state=checking]').waitFor();
  await f.select('bronze');
  release({boc:'late'});
  await f.page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await f.progress.count(),0);
  assert.equal(await f.buy.isDisabled(),true);
  assert.deepEqual(await f.saved(),saved);
  assert.ok(f.events.slice(start).every(e=>e.method==='GET' && !e.review));
  assert.deepEqual([await f.orders(),f.reviews(),f.wallet.send],[1,1,1]);
});

test('a different wallet cannot see a saved SKU or progress, or overwrite the previous attempt', async t => {
  const f=await fixture(t,{unknown:true});
  await f.purchase();
  await f.progress.waitFor();
  const other={...await f.saved(),wallet:'0:'+'b'.repeat(64)};
  await f.page.evaluate(v=>sessionStorage.setItem('a9.direct.v1',JSON.stringify(v)),other);
  await f.page.reload();
  await f.page.locator('[data-wallet]').filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
  assert.equal(await f.progress.count(),0);
  await f.select('legendary');
  await f.buy.click();
  assert.equal(await f.progress.count(),0);
  assert.equal(await f.buy.isDisabled(),true);
  assert.deepEqual(await f.saved(),other);
  assert.deepEqual([f.intents.length,f.reviews(),f.wallet.send],[1,1,1]);
});

const cardsLow='CARD_SUPPLY_EXHAUSTED';
const promoLow='PROMO_CARD_QUOTA_EXHAUSTED';
for (const promo of [false,true]) test('first card shortage allows tier change, referral='+promo, async t=>{
  const f=await fixture(t);
  if (promo) {
    const {D1SocialStore}=await import('../../backend/src/d1-growth-store.mjs');
    await new D1SocialStore({db:f.api.DB}).bindReferral(f.api.wallet,'0:'+'44'.repeat(32),Math.floor(Date.now()/1000));
  }
  const cap=await f.api.DB.prepare(promo ?
    "UPDATE quest_card_promo_quotas SET cap_count=0, minted_count=0,reserved_count=0 WHERE channel='CHEST_REFERRAL' AND tier='T4'" :
    "UPDATE quest_card_batch_caps SET minted_count=max_supply-19 WHERE batch_id='batch_1' AND pool_key='T4_TRADABLE'").run();
  assert.equal(cap.meta.changes,1);
  await f.purchase();
  assert.deepEqual(f.intents.map(e=>[e.status,e.code]),[promo ? [400,promoLow] : [503,cardsLow]]);
  assert.match(await f.notice.textContent(),/这一档的赠卡不够，未创建订单。请换一档或稍后再试。/);
  assert.equal(await f.orders(),0);
  assert.equal(await f.saved(),null);
  assert.equal((await f.api.DB.prepare('SELECT COUNT(*) AS n FROM quest_card_supply_reservations').first()).n,0);
  await f.select('bronze');
  await f.purchase();
  assert.equal(f.intents[1].action,'START');
  assert.notEqual(f.intents[1].key,f.intents[0].key);
  assert.deepEqual([await f.orders(),f.reviews(),f.wallet.send],[1,1,1]);
});
for (const [status,code] of [[400,cardsLow],[503,promoLow],[503,'CARD_INVENTORY_RECONCILIATION_REQUIRED']]) {
  test('an unproven stock rejection stays locked '+status+' '+code,async t=>{
    const f=await fixture(t,{before:(e,r)=>e.path===directPath && refuse(r,status,code)});
    await f.purchase();
    assert.ok((await f.saved()).key);
    assert.ok(await f.buy.isDisabled());
    assert.equal(f.wallet.send,0);
    assert.equal(await f.orders(),0);
  });
}

for (const code of [low, hard]) {
  test('first rejected creation releases only its own attempt and preserves inventory gates: '+code, async t => {
    const f = await fixture(t);
    await f.stock(code === low ? '1000000000000000' : '999999999999999');
    await f.purchase();
    assert.deepEqual(f.intents.map(e => [e.status,e.code]), [[503,code]]);
    assert.equal(await f.orders(), 0);
    assert.equal(f.wallet.send, 0);
    const released = await f.saved() === null;
    await f.select('bronze');
    await f.purchase();
    assert.equal(f.intents.length, 2, 'the lower tier must reach the server');
    assert.equal(released, true);
    assert.notEqual(f.intents[1].key, f.intents[0].key);
    assert.equal(f.intents[1].sku, 'chest_bronze');
    assert.equal(f.intents[1].action || f.intents[1].code, code === low ? 'START' : hard);
    assert.equal(await f.orders(), Number(code === low));
    assert.equal(f.reviews(), Number(code === low));
    assert.equal(f.wallet.send, Number(code === low));
  });
}

for (const mode of ['review lost','final check lost','wallet unknown']) {
  test('read-only order progress can be opened after '+mode, async t => {
    const f = await fixture(t, {
      unknown:mode === 'wallet unknown',
      after:async (e,route) => {
        if ((mode === 'review lost' && e.path === reviewPath) ||
            (mode === 'final check lost' && e.path.startsWith(deliveryPath) && e.review)) {
          await route.abort('connectionreset');
          return true;
        }
      },
    });
    await f.purchase();
    await f.page.locator('.direct-detail .m-final').filter({hasNotText:/请在钱包确认付款/}).waitFor({state:'attached'});
    assert.equal(await f.orders(), 1);
    assert.equal(f.intents[0].action, 'START');
    assert.equal(f.reviews(), 1);
    assert.equal(f.wallet.send, Number(mode === 'wallet unknown'));
    assert.equal(await f.progress.isVisible(), true, 'an independent progress control must be visible');
    assert.equal(await f.buy.isDisabled(), true);
    assert.equal(await f.progress.isEnabled(), true);
    const start = f.events.length, wallet = {...f.wallet};
    const path = deliveryPath + f.intents[0].orderId;
    const read = f.page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'GET');
    await f.progress.click();
    assert.equal((await read).status(), 200);
    const reads = f.events.slice(start);
    assert.ok(reads.some(e => e.path === sessionPath));
    assert.ok(reads.every(e => e.method === 'GET' && !e.review));
    assert.deepEqual(f.wallet, wallet);
    assert.equal(f.intents.length, 1);
    assert.equal(f.reviews(), 1);
    assert.equal(await f.orders(), 1);
    await checkPanel(f);
  });
}

async function checkPanel(f) {
  await f.page.locator('dialog[open]').waitFor({state:'detached'});
  await f.page.locator('.instant-panel[data-state=checking]').waitFor();
  await f.select('legendary');
  assert.equal(await f.buy.isDisabled(), true);
}

async function refuse(route, status, code, seconds = 6) {
  await route.fulfill({
    status,
    headers:{
      'access-control-allow-origin':origin, 'access-control-allow-credentials':'true',
      'access-control-expose-headers':'Retry-After', 'retry-after':String(seconds), 'content-type':'application/json',
    },
    body:JSON.stringify({ok:false,error:{code}}),
  });
  return true;
}

function loseStart(e, route) {
  if (e.action === 'START') return route.abort('connectionreset').then(() => true);
}

for (const gate of ['1','recover']) {
  test('lost START survives refresh and repeated clicks only read the same attempt, gate=' + gate, async t => {
    const f = await fixture(t, {after:loseStart});
    await f.purchase();
    const first = await f.saved();
    assert.equal(f.intents.length, 1);
    assert.equal(f.intents[0].action, 'START');
    assert.equal(first.key, f.intents[0].key);
    assert.equal(await f.orders(), 1);
    const wallet = {...f.wallet};
    f.api.env.A9_DIRECT_V1 = gate;
    if (gate === 'recover') {
      await f.api.DB.prepare('UPDATE direct_control SET enabled=0, epoch=epoch+1').run();
    }
    await f.page.reload();
    await f.page.locator('[data-wallet]').filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
    t.diagnostic('auto-opened dialogs: '+await f.page.locator('dialog[open]').count());
    await f.buy.waitFor();
    assert.equal(await f.buy.isDisabled(), true);
    assert.equal(await f.progress.isVisible(), true);
    const read = f.page.waitForResponse(r => new URL(r.url()).pathname === directPath && r.request().method() === 'POST');
    await f.progress.evaluate(b => {b.click(); b.click();});
    assert.equal((await read).status(), 200);
    await checkPanel(f);
    assert.deepEqual(f.intents.map(e => [e.action,e.recovery]), [['START',false],['RECOVER',true]]);
    assert.ok(f.intents.every(e => e.key === first.key && e.orderId === f.intents[0].orderId));
    assert.equal((await f.saved()).orderId, f.intents[0].orderId);
    assert.deepEqual(f.wallet, wallet);
    assert.equal(f.reviews(), 0);
    assert.equal(await f.orders(), 1);
    assert.equal(await f.buy.isDisabled(), true);
  });
}

test('R1 an early 404 keeps the original key and only a read can resume after a late commit', async t => {
  let deliver;
  const f = await fixture(t, {
    async before(event, route) {
      if (event.path !== directPath || event.recovery || deliver) return;
      const request = route.request();
      const options = {method:'POST', headers:await request.allHeaders(), body:request.postData()};
      deliver = () => f.api.http(apiOrigin + directPath, options);
      await route.abort('connectionreset');
      return true;
    },
  });
  await f.purchase();
  const first = await f.saved();
  const wallet = {...f.wallet};
  assert.ok(first.key && !first.orderId);
  const read = f.page.waitForResponse(r => new URL(r.url()).pathname === directPath && r.request().method() === 'POST');
  await f.progress.click();
  assert.equal((await read).status(), 404);
  await f.notice.waitFor({state:'attached'});
  assert.equal(await f.orders(), 0);
  assert.equal((await f.saved()).key, first.key);
  assert.equal(await f.buy.isDisabled(), true);
  const reply = await (await deliver()).json();
  assert.equal(reply.data?.paymentAction, 'START');
  f.api.env.A9_DIRECT_V1 = 'recover';
  await f.page.reload();
  await f.progress.waitFor();
  await f.progress.click();
  await checkPanel(f);
  assert.equal((await f.saved()).orderId, reply.data.orderId);
  assert.deepEqual(f.intents.map(e => e.recovery), [false,true,true]);
  assert.ok(f.intents.every(e => e.key === first.key));
  assert.equal(await f.orders(), 1);
  assert.deepEqual(f.wallet, wallet);
  assert.equal(f.reviews(), 0);
});

for (const mode of ['timeout','lost START']) {
  test(mode+' then stock errors keep the same key locked, including after reload', async t => {
    let retryCode = low;
    const f = await fixture(t, {
      timeout:mode === 'timeout',
      after:loseStart,
      before:(e,route) => {
        if (!e.recovery) return;
        Object.assign(e,{status:retryCode===promoLow ? 400:503,code:retryCode});
        return refuse(route,e.status,retryCode);
      },
    });
    await f.purchase();
    const first = await f.saved();
    assert.ok(first?.key);
    const wallet = {...f.wallet};
    for (retryCode of [low,hard,cardsLow,promoLow]) {
      if (retryCode === hard) {
        await f.page.reload();
        await f.buy.waitFor();
      }
      assert.equal(await f.buy.isDisabled(), true);
      assert.equal(await f.progress.isVisible(), true);
      const read = f.page.waitForResponse(r => new URL(r.url()).pathname === directPath && r.request().method() === 'POST');
      await f.progress.click();
      assert.equal((await read).status(), retryCode===promoLow ? 400:503);
      await f.notice.waitFor({state:'attached'});
      assert.equal((await f.saved())?.key, first.key);
      assert.equal(await f.buy.isDisabled(), true);
    }
    await f.select('bronze');
    await f.buy.evaluate(b => b.click());
    assert.equal((await f.saved())?.key, first.key);
    assert.equal(f.intents.filter(e => e.recovery).length, 4);
    assert.ok(f.intents.every(e => e.key === first.key && e.sku === 'chest_legendary'));
    assert.equal(await f.orders(), Number(mode === 'lost START'));
    assert.deepEqual(f.wallet,wallet);
    assert.equal(f.reviews(), 0);
  });
}

for (const field of ['key','wallet','skuId','quote','phase','orderId']) {
  test('late inventory refusal cannot clear a newer '+field, async t => {
    let newer;
    const f = await fixture(t, {
      after:async (e,route) => {
        if (e.code !== low) return;
        newer = await route.request().frame().page().evaluate(field => {
          const saved = JSON.parse(sessionStorage.getItem('a9.direct.v1'));
          saved[field] = {
            key:'a9-direct-'+'2'.repeat(32), wallet:'0:'+'3'.repeat(64),
            skuId:'chest_gold', quote:saved.quote+'|changed', phase:'reviewing', orderId:'ord_other',
          }[field];
          sessionStorage.setItem('a9.direct.v1',JSON.stringify(saved));
          return saved;
        },field);
      },
    });
    await f.stock('1000000000000000');
    await f.purchase();
    assert.ok(newer);
    assert.deepEqual(await f.saved(), newer);
    assert.equal(f.wallet.send, 0);
    assert.equal(await f.orders(), 0);
  });
}

for (const mode of ['wallet switch','session invalidation','cookie change']) {
  test('inventory rejection cannot unlock an attempt across '+mode, async t => {
    let refused = false, checked = false;
    const f = await fixture(t, {
      after:async (e,route) => {
        if (e.code === low) {
          refused = true;
          if (mode === 'cookie change') return;
          const page = route.request().frame().page();
          await page.evaluate(mode => {
            if (mode === 'wallet switch') window.switchWallet();
            else { window.sessionBroadcast = new BroadcastChannel('a9-session'); window.sessionBroadcast.postMessage(null); }
          },mode);
          await page.locator('[data-wallet]').filter({hasText:'连接钱包'}).waitFor({state:'attached'});
        } else if (refused && e.path === sessionPath && mode === 'cookie change') {
          checked = true;
          return refuse(route,401,'AUTH_REQUIRED');
        }
      },
    });
    await f.stock('1000000000000000');
    const response = f.page.waitForResponse(r => new URL(r.url()).pathname === directPath && r.status() === 503, {timeout:10000});
    await f.purchase(mode === 'cookie change');
    await response;
    assert.equal(refused, true);
    if (mode === 'cookie change') assert.equal(checked, true);
    await f.page.locator('[data-wallet]').filter({hasText:'连接钱包'}).waitFor({state:'attached'});
    assert.equal((await f.saved())?.key, f.intents[0].key);
    assert.equal(await f.orders(), 0);
    assert.equal(f.wallet.send, 0);
  });
}

for (const [status,code] of [[500,low],[503,'API_UNAVAILABLE'],[409,hard]]) {
  test('non-authoritative response stays unresolved: '+status+' '+code, async t => {
    const f = await fixture(t, {
      before:(e,route) => {
        if (e.path !== directPath) return;
        Object.assign(e,{status,code});
        return refuse(route,status,code);
      },
    });
    await f.purchase();
    assert.equal((await f.saved())?.key, f.intents[0].key);
    assert.equal(await f.orders(), 0);
    assert.equal(f.wallet.send, 0);
  });
}

for (const mode of ['review','lookup']) {
  test('429 during '+mode+' prevents early queries after refresh but allows them at expiry', async t => {
    let limited = false, reviewed = false;
    const f = await fixture(t, {
      clock:true,
      before:(e,route) => {
        if (e.path === reviewPath) reviewed = true;
        if (e.path === reviewPath && mode === 'lookup') return route.abort('connectionreset').then(()=>true);
        if (!limited && reviewed && (mode === 'review' ? e.path === reviewPath : e.path.startsWith(deliveryPath))) {
          limited = true;
          return refuse(route,429,'RATE_LIMITED');
        }
      },
    });
    await f.purchase();
    const wallet = {...f.wallet};
    assert.equal(await f.buy.isDisabled(), true);
    assert.equal(await f.progress.isVisible(), true);
    if (mode === 'lookup') {
      await f.progress.click();
      await f.notice.waitFor({state:'attached'});
    }
    assert.equal(limited, true);
    const calls = () => f.events.filter(e => e.path.startsWith(deliveryPath)).length;
    const count = calls();
    await f.progress.evaluate(b => b.click());
    assert.equal(calls(), count);
    await f.page.reload();
    await f.progress.waitFor();
    await f.advance(1000);
    await f.progress.evaluate(b => b.click());
    assert.equal(calls(), count);
    await f.advance(5500);
    t.diagnostic('cooldown remaining after clock advance (ms): ' + ((await f.saved()).retryAt - await f.page.evaluate(() => Date.now())));
    assert.equal(await f.progress.isVisible(), true);
    await f.progress.click();
    await f.notice.waitFor({state:'attached'});
    t.diagnostic('after query: '+await f.notice.innerText());
    await f.page.locator('.instant-panel[data-state=checking]').waitFor();
    assert.equal(calls(), count + 1);
    const later = f.events.filter(e => e.path.startsWith(deliveryPath)).slice(count);
    assert.ok(later.every(e => e.method === 'GET' && !e.review && e.path === deliveryPath+f.intents[0].orderId));
    assert.equal(f.reviews(), 1);
    assert.deepEqual(f.wallet,wallet);
    assert.equal(f.wallet.send, 0);
    assert.equal(await f.orders(), 1);
    assert.equal(f.intents.length, 1);
  });
}

for (const mode of ['expired session','different wallet','wrong order','different sku']) {
  test('progress rejects '+mode+' and never retries payment', async t => {
    let querying = false, blocked = false;
    const f = await fixture(t, {
      before:(e,route) => {
        if (e.path === reviewPath) return route.abort('connectionreset').then(() => true);
        if (querying && mode === 'expired session' && e.path === sessionPath) {
          blocked = true;
          return refuse(route,401,'AUTH_REQUIRED');
        }
      },
      after:async (e,route,body) => {
        if (querying && e.path.startsWith(deliveryPath)) {
          const json = JSON.parse(body);
          if (mode === 'different wallet') json.data.walletAddress = '0:'+'d'.repeat(64);
          if (mode === 'wrong order') json.data.orderId = 'unrelated';
          if (mode === 'different sku') json.data.skuId = 'chest_bronze';
          await route.fulfill({
            status:200,
            headers:{'access-control-allow-origin':origin,'access-control-allow-credentials':'true'},
            json,
          });
          blocked = true;
          return true;
        }
      },
    });
    await f.purchase();
    const attempt = await f.saved(), wallet = {...f.wallet}, start = f.events.length;
    assert.equal(await f.progress.isVisible(), true);
    querying = true;
    await f.progress.click();
    if (mode === 'expired session') {
      await f.page.locator('[data-wallet]').filter({hasText:'连接钱包'}).waitFor({state:'attached'});
      assert.equal(f.events.slice(start).some(e => e.path.startsWith(deliveryPath)),false);
    } else {
      await f.notice.waitFor({state:'attached'});
      assert.equal(await f.buy.isDisabled(),true);
    }
    assert.equal(blocked,true);
    assert.equal(await f.page.locator('.instant-panel').count(),0);
    assert.equal((await f.saved())?.key,attempt.key);
    assert.equal((await f.saved())?.orderId,attempt.orderId);
    assert.deepEqual(f.wallet,wallet);
    assert.equal(f.wallet.send,0);
    assert.equal(f.reviews(),1);
    assert.equal(f.intents.length,1);
    assert.equal(await f.orders(),1);
  });
}

test('30s delivery 429 before the tracking fingerprint survives refresh, then expires on both clocks', async t => {
  let checked = false, limited = false;
  const f = await fixture(t, {
    clock:true,
    holdFingerprint:true,
    unknown:true,
    before:(e,route) => {
      if (e.review) checked = true;
      if (checked && !e.review && !limited && e.path.startsWith(deliveryPath)) {
        limited = true;
        return refuse(route,429,'RATE_LIMITED',30);
      }
    },
  });
  await f.purchase();
  await f.page.locator('.instant-panel').filter({hasText:'查询太频繁，约 30 秒后自动查询原订单。请勿重复付款。'}).waitFor({state:'visible'});
  assert.equal(limited, true);
  assert.equal(await f.page.evaluate(() => window.fingerprintHeld && !sessionStorage.getItem('a9.pending.v1')),true);
  const reads = () => f.events.filter(e => e.path.startsWith(deliveryPath)).length;
  const count = reads(), wallet = {...f.wallet};
  await f.advance(10000);
  await f.page.reload();
  await f.progress.waitFor();
  await f.progress.click();
  await f.notice.waitFor({state:'attached'});
  assert.equal(reads(), count, 'reload must not bypass Retry-After before a tracking marker exists');
  assert.equal(await f.buy.isDisabled(),true);
  await f.advance(21000);
  await f.page.reload();
  await f.progress.waitFor();
  await f.progress.click();
  await f.page.locator('.instant-panel[data-state=checking]').waitFor();
  assert.equal(reads(),count + 1);
  assert.deepEqual(f.wallet,wallet);
  assert.equal(f.wallet.send,1);
  assert.equal(f.reviews(),1);
  assert.equal(f.intents.length,1);
  assert.equal(await f.orders(),1);
});

// Reuse the historical-order model from backend/tests/direct-p0.test.mjs.
// Nothing is posted by the progress UI except an original-key RECOVER.
test('expired order stays locked until both scan cursors close it, then only a fresh user action starts a new order', async t => {
  const f = await fixture(t, {timeout:true});
  await f.select('bronze');
  await f.purchase();
  const attempt = await f.saved();
  const {DB, wallet, env} = f.api;
  const repo = new D1PresaleRepo({db:DB});
  const targets = {sale:env.A9_TEAM_WALLET_ADDRESS, hot:env.A9_PRESALE_HOT_WALLET_ADDRESS};
  const orderId = createHash('sha256').update(['a9-presale-v1',wallet,attempt.key].join('\n')).digest('hex').slice(0,32);
  const now = Math.floor(Date.now()/1000);
  const order = {direct:true,orderId,walletKey:wallet,skuId:'chest_bronze',openMode:'INSTANT',
    a9AmountRaw:'2002000000000',memo:'buy:'+orderId,createdAt:now-6000,expiresAt:now-5000,tonNano:'1000000000'};
  const quote = makeCheckoutQuote(order,{
    network:'mainnet',jettonMasterAddress:env.A9_JETTON_MASTER_ADDRESS,
    saleWalletAddress:targets.sale, hotWalletAddress:targets.hot,
    deliveryFeeNano:100000000n,refundFeeNano:30000000n,userFaultFeeNano:null,
  });
  await DB.prepare(`INSERT INTO presale_orders(order_id,wallet_key,wallet_address,sku_id,open_mode,a9_amount_raw,
    memo,created_at,updated_at,expires_at,ton_nano,checkout_quote_json,status,refund_ton_nano,direct_entry,direct_proof,direct_session)
    SELECT ?,?,?,'chest_bronze','INSTANT',?,?,?,?,?,?,?,'EXPIRED','0',1,?,token_hash FROM auth_wallet_sessions`)
    .bind(orderId,wallet,wallet,order.a9AmountRaw,order.memo,order.createdAt,order.expiresAt,order.expiresAt,
      order.tonNano,quote,'e'.repeat(64)).run();
  assert.equal(await repo.directClosed(orderId), false);
  await f.progress.click();
  await f.page.locator('.instant-panel[data-state=closed]').waitFor();
  assert.equal((await f.saved()).orderId, orderId);
  assert.equal(f.intents.length, 1);
  assert.equal(f.intents[0].action, 'RECOVER');
  assert.equal(f.intents[0].key, attempt.key);
  assert.equal(f.intents[0].recovery, true);
  await f.select('bronze');
  assert.equal(await f.buy.isDisabled(), true);
  const scan = (address, anchor, nextCursor, utime) => ({
    address, ok:true, anchored:true, verifiedHead:10, anchor, nextCursor,
    txs:[{utime,finality:'finalized',mcBlockSeqno:8,to:address,lt:nextCursor.lt,txHash:nextCursor.hash}],
  });
  const first = Object.values(targets).map((address,i) => scan(address,
    {updatedAt:1,lt:'5',hash:(i?'b':'c').repeat(64)}, {lt:'10',hash:(i?'e':'f').repeat(64)}, order.createdAt-1));
  for (const item of first) {
    await repo.saveScanCursor(item.address,item.anchor,1);
    await repo.saveScanCursor(item.address,item.nextCursor,order.createdAt-1);
  }
  await repo.closeDirectScans(first,order.createdAt+40,targets);
  const last = first.map((item,i) => scan(item.address, {...item.nextCursor,updatedAt:order.createdAt-1},
    {lt:'20',hash:String(i+1).repeat(64)}, now-10));
  for (const item of last) await repo.saveScanCursor(item.address,item.nextCursor,now);
  await repo.closeDirectScans(last,now,targets);
  assert.equal(await repo.directClosed(orderId), true);
  await f.progress.click();
  await f.page.locator('dialog[open]').waitFor({state:'detached'});
  assert.equal(await f.saved(), null);
  assert.equal(await f.orders(),1);
  assert.equal(f.intents.length,1);
  assert.equal(f.reviews(),0);
  assert.equal(f.wallet.send,0);
  await f.select('bronze');
  assert.equal(await f.buy.isEnabled(),true);
  await f.purchase();
  assert.equal(f.intents.length,2);
  assert.notEqual(f.intents[1].key, attempt.key);
  assert.notEqual(f.intents[1].orderId, orderId);
  assert.equal(f.intents[1].action,'START');
  assert.equal(await f.orders(),2);
  assert.equal(f.reviews(),1);
  assert.equal(f.wallet.send,1);
});

for (const at of ['inventory refusal','before review','after review']) {
  test('same-wallet cookie rotation without a tab notification blocks release or send '+at, async t => {
    let rotate=false, checks=0;
    const f=await fixture(t,{
      rotateSession:()=>{ if (rotate) checks++; return rotate; },
      after:e=>{
        if ((at==='inventory refusal' && e.code===low) ||
            (at==='before review' && e.action==='START') ||
            (at==='after review' && e.path===reviewPath)) rotate=true;
      },
    });
    if (at==='inventory refusal') await f.stock('1000000000000000');
    await f.purchase();
    assert.ok(rotate && checks>0);
    assert.equal((await f.saved())?.key,f.intents[0].key);
    assert.equal(f.reviews(),Number(at==='after review'));
    assert.equal(f.wallet.send,0);
    assert.equal(await f.orders(),Number(at!=='inventory refusal'));
  });
}

test('verified completion reveals the receipt and its vault link without manually dismissing checkout',async t=>{
  let order;
  const f=await fixture(t,{after:(e,route,text)=>{if(e.action==='START') order=JSON.parse(text).data;}});
  await f.page.setViewportSize({width:390,height:844});
  await f.purchase();
  assert.match(await f.notice.innerText(),/若未自动返回|切回本页|return|switch/i);
  assert.equal(f.wallet.send,1);
  await f.api.settle(order);
  const receipt=f.page.locator('.instant-panel[data-state=done]');
  await receipt.waitFor({timeout:12000});
  assert.equal(await f.saved(),null);
  assert.equal(await f.page.locator('#modal[open]').count(),0,'a modal above the receipt makes it inert');
  assert.equal(await f.page.locator('.tx-status').innerText(),'','clear the obsolete wallet tip on a verified receipt');
  await receipt.locator('a[href="#/rewards?view=orders"]').click({trial:true});
  assert.equal(await f.orders(),1);
  assert.equal(f.wallet.send,1);
});

test('V1 hot path binds six calls to one purchase and performs the final authoritative check',async t=>{
  const f=await fixture(t);
  const from=f.events.length;
  await f.purchase();
  assert.equal(f.wallet.send,1);
  const single=deliveryPath+f.intents[0].orderId;
  const route=f.events.slice(from).filter(e=>[sessionPath,directPath,single,reviewPath].includes(e.path));
  assert.deepEqual(route.slice(0,6).map(e=>[e.method,e.path,e.review]),[
    ['GET',sessionPath,false],['POST',directPath,false],['GET',single,false],
    ['POST',reviewPath,false],['GET',sessionPath,false],['GET',single,true],
  ]);
  assert.equal(f.reviews(),1);
  assert.equal(await f.orders(),1);
});
for(const change of ['missing','mismatched']) test('V1 fails closed on '+change+' pre-review continuity proof',async t=>{
  let changed=false;
  const f=await fixture(t,{after:async(e,route,text)=>{
    if (e.method!=='GET'||!e.path.startsWith(deliveryPath)||e.review) return;
    const json=JSON.parse(text);
    if(!json.data?.directSessionCheck) return;
    changed=true;
    if (change==='missing') delete json.data.directSessionCheck;
    else json.data.directSessionCheck='0'.repeat(64);
    await route.fulfill({status:200,headers:{'access-control-allow-origin':origin,
      'access-control-allow-credentials':'true','content-type':'application/json'},body:JSON.stringify(json)});
    return true;
  }});
  await f.purchase();
  assert.ok(changed);
  assert.equal(f.reviews(),0);
  assert.equal(f.wallet.send,0);
  assert.equal(await f.orders(),1);
  assert.equal((await f.saved()).key,f.intents[0].key);
});

test('direct bridge reauthentication invalidates the other cookie tab without disclosing identity', async t => {
  const f = await fixture(t);
  const ctx = f.page.context();
  const peer = await ctx.newPage();
  peer.setDefaultTimeout(5000);
  const loaded = page => page.locator('[data-wallet]').filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
  await peer.goto(origin+'/?pay=1#/market');
  await loaded(peer);
  await peer.evaluate(() => {
    window.notices = [];
    window.observer = new BroadcastChannel('a9-session');
    window.observer.onmessage = e => window.notices.push(e.data === null);
  });
  await f.page.reload();
  await loaded(f.page);
  await f.select('silver');
  // The page lost its in-memory bridge. Restoring the cookie alone must
  // neither invalidate a peer nor create a payable order.
  assert.deepEqual(await peer.evaluate(()=>window.notices), []);
  assert.equal(f.intents.length,0);
  assert.equal(f.wallet.connect,1);
  const verifyCount = () => f.events.filter(e=>e.path==='/api/auth/ton-proof/verify' && e.method==='POST' && e.status===200).length;
  assert.equal(verifyCount(),1);
  await f.purchase();
  assert.equal(verifyCount(),2, 'the same-wallet reconnect must establish a new cookie session');
  assert.equal(f.wallet.connect,2);
  await peer.waitForFunction(()=>window.notices.length>0);
  assert.deepEqual(await peer.evaluate(()=>window.notices), [true], 'only a single null invalidation is allowed');
  await peer.locator('[data-wallet]').filter({hasText:/连接钱包|Connect wallet/}).waitFor();
  assert.equal(await peer.locator('dialog[open]').count(),0);
  await loaded(f.page);
  assert.equal(f.intents.length,1);
  assert.equal(f.reviews(),1);
  assert.equal(f.wallet.send,1);
  assert.equal(await f.orders(),1);
});
