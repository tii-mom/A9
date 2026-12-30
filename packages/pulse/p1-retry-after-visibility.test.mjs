import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import test from 'node:test';
import { guardedCheckout } from '../../backend/tests/helpers/direct-checkout.mjs';
import { transactions } from './transactions.mjs';

const { chromium } = createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const evidenceDir = resolve('output/evidence');
const mime = {
  js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml',
  avif: 'image/avif', webp: 'image/webp', html: 'text/html', json: 'application/json',
  woff2: 'font/woff2', webmanifest: 'application/manifest+json',
};

let seedIpCounter = 180;
// 为 Mini 隔离后端预先建一笔待交付订单（仅用于 Mini 的交付轮询 P1 场景，不改 Mini 渠道门禁）
async function seedMiniOrder(api, keySuffix) {
  const seedIp = '198.51.100.' + (++seedIpCounter);
  const fetchWeb = api.transport('https://a9.lat');
  const connect = api.connect('https://a9.lat');
  const pRes = await fetchWeb('/api/auth/ton-proof/payload', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': seedIp },
    body: JSON.stringify({}),
  });
  assert.equal(pRes.status, 200);
  const { data: challenge } = await pRes.json();
  const conn = await connect(challenge.payload);
  const vRes = await fetchWeb('/api/auth/ton-proof/verify', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': seedIp },
    body: JSON.stringify({
      address: conn.account.address,
      network: '-239',
      publicKey: conn.account.publicKey,
      walletStateInit: conn.account.walletStateInit,
      proof: conn.connectItems.tonProof.proof,
    }),
  });
  assert.equal(vRes.status, 200);
  const oRes = await fetchWeb('/api/presale/intent', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      'x-idempotency-key': 'mini-p1-' + keySuffix,
      'cf-connecting-ip': seedIp,
    },
    body: JSON.stringify({ walletAddress: api.wallet, skuId: 'chest_bronze', openMode: 'INSTANT' }),
  });
  assert.equal(oRes.status, 200);
  return (await oRes.json()).data;
}

let ipCounter = 10;
// 构造双端真实浏览器 P1 429 + 前后台切换测试环境
async function setupSurface(t, browser, api, out, surface, configGate) {
  const web = surface === 'web';
  const origin = web ? 'https://a9.lat' : 'https://app.a9.lat';
  const clientIp = '198.51.100.' + (++ipCounter);
  const page = await browser.newPage({
    viewport: web ? { width: 1280, height: 840 } : { width: 390, height: 844 },
    hasTouch: !web,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  page.setDefaultTimeout(10000);
  await page.clock.install();

  const built = async file => readFile(join(out, file));
  const counts = {
    directIntent: 0,
    legacyIntent: 0,
    signingReview: 0,
    walletSubmissions: 0,
    deliveryReads: [],
    sessionReads: [],
  };
  let interceptDelivery = false;
  let deliveryPlan = null;
  let sessionPlan = null;
  let activeOrder = null;
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  const issue = api.connect(origin);
  await page.exposeFunction('issueProof', payload => {
    if (payload === null) return { account: { address: api.wallet, chain: '-239' } };
    return issue(payload);
  });
  await page.exposeFunction('submitTest', tx => {
    assert.equal(tx.from, api.wallet);
    assert.equal(tx.network, '-239');
    counts.walletSubmissions += 1;
    // Web 端进入钱包提交后，之后的 GET /api/presale/delivery/<id> 即为 deliveryObserver 交付轮询
    interceptDelivery = true;
    return { boc: 'isolated-mock-boc' };
  });

  // The browser can advance 150 seconds while the isolated Worker sees just
  // a few seconds. Reuse only this page's anonymous catalogue in virtual time.
  // Every private read, payment and scheduled 429 still takes its normal path.
  const publicReads = new Map();
  let frozen = false;
  const activeRoutes = new Set();
  let stopped = false;
  async function respond(route) {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (![origin, 'https://api.a9.lat'].includes(url.origin)) return route.abort();

    if (path.startsWith('/api/')) {
      if (configGate && path==='/api/config') await configGate.promise;
      const headers = await req.allHeaders();
      if (path === '/api/presale/direct-intent' && req.method() === 'POST') counts.directIntent += 1;
      if (path === '/api/presale/intent' && req.method() === 'POST') counts.legacyIntent += 1;
      if (path === '/api/wallet/signing-review' && req.method() === 'POST') counts.signingReview += 1;

      if (path === '/api/auth/session' && req.method() === 'GET' && sessionPlan) {
        const now = await page.evaluate(() => Date.now()).catch(() => Date.now());
        counts.sessionReads.push(now);
        const reply = await sessionPlan(counts.sessionReads.length, now);
        if (reply) return route.fulfill(reply);
      }

      if (interceptDelivery && path.startsWith('/api/presale/delivery/') && req.method() === 'GET' && !url.searchParams.has('review')) {
        const now = await page.evaluate(() => Date.now()).catch(() => Date.now());
        counts.deliveryReads.push(now);
        if (deliveryPlan) {
          const reply = await deliveryPlan(counts.deliveryReads.length, now, path);
          if (reply) return route.fulfill(reply);
        }
      }

      const catalog = req.method() === 'GET' && !url.search &&
        (path === '/api/config' || path === '/api/rounds');
      if (frozen && catalog && publicReads.has(url.href)) return route.fulfill(publicReads.get(url.href));
      const res = await api.http('https://api.a9.lat' + path + url.search, {
        method: req.method(),
        headers: { ...headers, 'cf-connecting-ip': clientIp },
        body: req.postData() ?? undefined,
      });
      const body = await res.text();
      if ((path === '/api/presale/direct-intent' || path === '/api/presale/intent') && req.method() === 'POST' && res.ok) {
        activeOrder = JSON.parse(body).data;
      }
      const response = { status: res.status, headers: Object.fromEntries(res.headers), body };
      if (catalog && res.ok && !res.headers.has('set-cookie')) publicReads.set(url.href, response);
      if (res.status === 429) pageErrors.push('Unexpected Worker rate limit outside the delivery/session plan');
      return route.fulfill(response);
    }

    const file = path === '/' ? 'index.html' : path.slice(1);
    if (file === 'wallet.js') {
      return route.fulfill({
        contentType: 'text/javascript',
        body: 'export function walletProvider(){let account;return {connect:async p=>{const r=await window.issueProof(p??null);account=r.account;return r},current:()=>account,send:window.submitTest,disconnect:async()=>{account=null}}}',
      });
    }
    try {
      await route.fulfill({ contentType: mime[file.split('.').at(-1)] || 'application/octet-stream', body: await built(file) });
    } catch {
      await route.abort().catch(() => {});
    }
  }
  await page.route('**/*', async route => {
    if (stopped) return route.abort();
    const pending = respond(route);
    activeRoutes.add(pending);
    try { await pending; } finally { activeRoutes.delete(pending); }
  });

  const setHidden = hidden => page.evaluate(val => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: val });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

  const readMarker = () => page.evaluate(() => sessionStorage.getItem('a9.pending.v1'));
  const readPanelText = () => page.evaluate(() => document.querySelector('.instant-panel')?.innerText || '');
  const nowMs = () => page.evaluate(() => Date.now());

  t.after(async () => { await page.close().catch(() => {}); });

  return {
    page,
    origin,
    counts,
    pageErrors,
    async stopRequests() {
      stopped = true;
      await Promise.all([...activeRoutes]);
      await page.close();
    },
    setHidden,
    readMarker,
    readPanelText,
    nowMs,
    freezeCatalog: () => { frozen = true; },
    armDeliveryIntercept: () => { interceptDelivery = true; },
    setDeliveryPlan: fn => { deliveryPlan = fn; },
    setSessionPlan: fn => { sessionPlan = fn; },
    getOrder: () => activeOrder,
  };
}

// 启动一次交付跟踪：Web 走极速直购 V1 完整购买，Mini 在金库点击原单 Track delivery
async function startDeliveryTrack(ctx, surface, sharedOrder) {
  const { page, origin } = ctx;
  if (surface === 'web') {
    await page.goto(origin + '/?pay=1#/market');
    const chest = page.locator('[data-chest="chest_bronze"]');
    await chest.waitFor();
    const account = page.locator('[data-wallet]');
    await account.press('Enter');
    await account.filter({ hasText: /UQ[\w-]{2}…[\w-]{4}/ }).waitFor();
    await chest.click();
    await page.getByRole('button', { name: /立即购买/ }).click();
    await page.locator('.instant-panel[data-state=checking]').waitFor();
    return ctx.getOrder();
  }
  await page.goto(origin + '/?pay=1&lang=en#/rewards');
  const account = page.locator('[data-wallet]');
  await account.waitFor();
  await account.press('Enter');
  await account.filter({ hasText: /UQ[\w-]{2}…[\w-]{4}/ }).waitFor();
  const trackBtn = page.locator('#chest-orders').getByRole('button', { name: /Track delivery|查看交付/ }).first();
  await trackBtn.waitFor();
  ctx.armDeliveryIntercept();
  await trackBtn.click();
  await page.locator('.instant-panel[data-state=checking]').waitFor();
  return sharedOrder;
}

const waitDeliveryCalls = async (ctx, n) => {
  const deadline = Date.now() + 5000;
  while (ctx.counts.deliveryReads.length < n) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for delivery read #' + n);
    await new Promise(r => setTimeout(r, 15));
  }
};

// The browser clock is paused. Poll on the test runner's clock so a slow
// response cannot change which side of a visibility transition gets the 429.
async function waitForRetryMarker(ctx, failures) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await ctx.readMarker();
    const [token, until, count] = (value || '').split('|');
    if (token && Number(until) > 0 && Number(count) === failures) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for delivery retry marker #' + failures);
}

// The previous panel is hidden until the wallet session has been checked.
async function waitForResumedPanel(ctx, surface, seconds) {
  const panel = ctx.page.locator('.instant-panel[data-state=checking]');
  await panel.waitFor({ state: 'visible', timeout: 5000 });
  if (seconds == null) return;
  const expected = surface === 'web'
    ? `查询太频繁，约 ${seconds} 秒后自动查询原订单。请勿重复付款。`
    : `Too many requests. Rechecking this order in ${seconds}s. Do not pay again.`;
  const note = panel.locator('.instant-note');
  await note.filter({ hasText: expected }).waitFor({ state: 'visible', timeout: 5000 });
  const text = await note.innerText();
  assert.equal(text, expected);
  return text;
}

const make429 = (origin, retryAfterSec) => ({
  status: 429,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'retry-after': String(retryAfterSec),
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    'access-control-expose-headers': 'Retry-After',
  },
  body: JSON.stringify({ ok: false, error: { code: 'RATE_LIMITED' } }),
});

// Freeze while the first response is still gated. Worker latency must not use up
// the last 200–500 ms of simulated time before the retry deadline.
async function pauseRetryClock(ctx) {
  await ctx.page.clock.pauseAt(new Date((await ctx.nowMs()) + 500));
  ctx.freezeCatalog();
}

const report = { generatedAt: new Date().toISOString(), surfaces: { web: {}, mini: {} } };

test('P1 Web + Mini Scenarios A, B (order invariance) and C (consecutive 429) in real Chromium', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-p1-browser-'));
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(join(evidenceDir, 'p1-web-mini-scenarios.json'), JSON.stringify(report, null, 2) + '\n');
  });

  const outDirs = { web: join(dir, 'web'), mini: join(dir, 'mini') };
  await transactions({ out: outDirs.web, surface: 'web', direct: true });
  await transactions({ out: outDirs.mini, surface: 'mini', direct: false });

  for (const surface of ['web', 'mini']) {
    const outDir = outDirs[surface];
    // =========================================================================
    // 场景 A：发请求 -> 切后台 -> 900ms 延迟收到 429 (Retry-After: 60) -> 回前台
    // =========================================================================
    {
      const api = await guardedCheckout(t);
      const ctx = await setupSurface(t, browser, api, outDir, surface);
      const seedOrder = surface === 'mini' ? await seedMiniOrder(api, 'scenea') : null;

      const first429Gate = Promise.withResolvers();
      ctx.setDeliveryPlan(async n => {
        if (n === 1) {
          await first429Gate.promise;
          return make429(ctx.origin, 60);
        }
        return null;
      });

      const order = await startDeliveryTrack(ctx, surface, seedOrder);
      await waitDeliveryCalls(ctx, 1);
      await pauseRetryClock(ctx);
      const t0 = ctx.counts.deliveryReads[0];

      // 100ms 后进入后台
      await ctx.page.clock.runFor(100);
      await ctx.setHidden(true);
      // 再推进 800ms（共 900ms 延迟）收到 429
      await ctx.page.clock.runFor(800);
      const t429 = await ctx.nowMs();
      first429Gate.resolve();
      const markerWhileHidden = await waitForRetryMarker(ctx, 1);

      // 2 秒后回到前台
      await ctx.page.clock.runFor(2000);
      await ctx.setHidden(false);
      const expectedNote = await waitForResumedPanel(ctx, surface, 58);

      const markerAfterResume = await ctx.readMarker();
      const panelTextAfterResume = await ctx.readPanelText();
      assert.equal(markerAfterResume, markerWhileHidden, surface + ' Scenario A: marker must remain after resume');
      const [, retryAtStr, failStr] = markerAfterResume.split('|');
      const retryAt = Number(retryAtStr);
      assert.equal(Number(failStr), 1, surface + ' Scenario A: failure count must be 1');
      assert.ok(retryAt >= t429 + 59000, surface + ' Scenario A: retryAt must preserve 60s window');
      assert.equal(ctx.counts.deliveryReads.length, 1, surface + ' Scenario A: must not retry immediately on foreground resume');
      assert.ok(panelTextAfterResume.includes(expectedNote), surface + ' Scenario A: visible countdown and payment warning');

      // 推进到 retryAt 前 1000ms，期间反复前后台切换，验证零提前重试
      const remainBeforeExpiry = Math.max(0, retryAt - (await ctx.nowMs()) - 1000);
      await ctx.page.clock.runFor(remainBeforeExpiry);
      await ctx.setHidden(true);
      await ctx.page.clock.runFor(500);
      await ctx.setHidden(false);
      await waitForResumedPanel(ctx, surface, 1);
      assert.equal(ctx.counts.deliveryReads.length, 1, surface + ' Scenario A: must not retry before retryAt');

      // 结算订单并推进到 retryAt 之后，验证只发起一次重试并完成
      await api.settle(order);
      await ctx.page.clock.runFor(600);
      await ctx.page.locator('.instant-panel[data-state=done]').waitFor({ timeout: 5000 });
      assert.equal(ctx.counts.deliveryReads.length, 2, surface + ' Scenario A: exactly one retry after retryAt');
      const retryDeltaMs = ctx.counts.deliveryReads[1] - t429;
      assert.ok(retryDeltaMs >= 59500, surface + ' Scenario A: retry delta must be >= 60s, got ' + retryDeltaMs);

      if (surface === 'web') {
        assert.equal(ctx.counts.directIntent, 1);
        assert.equal(ctx.counts.legacyIntent, 0);
        assert.equal(ctx.counts.signingReview, 1);
        assert.equal(ctx.counts.walletSubmissions, 1);
      } else {
        assert.equal(ctx.counts.directIntent, 0);
        assert.equal(ctx.counts.signingReview, 0);
        assert.equal(ctx.counts.walletSubmissions, 0);
      }
      assert.deepEqual(ctx.pageErrors, []);

      report.surfaces[surface].scenarioA = {
        pass: true,
        orderId: order.orderId,
        t0,
        t429,
        retryAt,
        retryActualAt: ctx.counts.deliveryReads[1],
        retryDeltaMs,
        deliveryReads: ctx.counts.deliveryReads.length,
        markerAfterResume,
        panelTextSnippet: panelTextAfterResume.replace(/\s+/g, ' ').slice(0, 140),
        counts: {
          directIntent: ctx.counts.directIntent,
          legacyIntent: ctx.counts.legacyIntent,
          signingReview: ctx.counts.signingReview,
          walletSubmissions: ctx.counts.walletSubmissions,
        },
      };
    }

    // =========================================================================
    // 场景 B：不同时间顺序（429-before-bg vs bg-before-429 vs bg-fg-before-429）一致性
    //         以及 resume() 自身 /api/auth/session 延迟 429 前后台保护验证
    // =========================================================================
    {
      const subResults = {};
      for (const orderMode of ['429-before-bg', 'bg-before-429', 'bg-fg-before-429']) {
        const api = await guardedCheckout(t);
        const ctx = await setupSurface(t, browser, api, outDir, surface);
        const seedOrder = surface === 'mini' ? await seedMiniOrder(api, 'sceneb' + orderMode.replace(/[^a-z0-9]/g, '')) : null;

        const gate = Promise.withResolvers();
        ctx.setDeliveryPlan(async n => {
          if (n === 1) {
            await gate.promise;
            return make429(ctx.origin, 60);
          }
          return null;
        });

        const order = await startDeliveryTrack(ctx, surface, seedOrder);
        await waitDeliveryCalls(ctx, 1);
        await pauseRetryClock(ctx);

        let t429;
        if (orderMode === '429-before-bg') {
          await ctx.page.clock.runFor(900);
          t429 = await ctx.nowMs();
          gate.resolve();
          await waitForRetryMarker(ctx, 1);
          await ctx.setHidden(true);
          await ctx.page.clock.runFor(1000);
          await ctx.setHidden(false);
        } else if (orderMode === 'bg-before-429') {
          await ctx.page.clock.runFor(100);
          await ctx.setHidden(true);
          await ctx.page.clock.runFor(800);
          t429 = await ctx.nowMs();
          gate.resolve();
          await waitForRetryMarker(ctx, 1);
          await ctx.page.clock.runFor(1000);
          await ctx.setHidden(false);
        } else {
          // bg-fg-before-429：切后台再切回前台后，旧 UI version 的 429 才返回
          await ctx.page.clock.runFor(100);
          await ctx.setHidden(true);
          await ctx.page.clock.runFor(300);
          await ctx.setHidden(false);
          await waitForResumedPanel(ctx);
          await ctx.page.clock.runFor(500);
          t429 = await ctx.nowMs();
          gate.resolve();
          await waitForRetryMarker(ctx, 1);
        }
        const noteAfterResume = await waitForResumedPanel(ctx, surface, orderMode === 'bg-fg-before-429' ? 60 : 59);
        const markerVal = await ctx.readMarker();
        assert.ok(markerVal, surface + ' ' + orderMode + ': marker must exist');
        const [, retryAtStr, failStr] = markerVal.split('|');
        const retryAt = Number(retryAtStr);
        assert.equal(Number(failStr), 1);
        assert.equal(ctx.counts.deliveryReads.length, 1);

        const waitBefore = Math.max(0, retryAt - (await ctx.nowMs()) - 200);
        await ctx.page.clock.runFor(waitBefore);
        assert.equal(ctx.counts.deliveryReads.length, 1, surface + ' ' + orderMode + ': no early retry');

        await api.settle(order);
        await ctx.page.clock.runFor(300);
        await ctx.page.locator('.instant-panel[data-state=done]').waitFor({ timeout: 5000 });
        assert.equal(ctx.counts.deliveryReads.length, 2);
        assert.deepEqual(ctx.pageErrors, []);

        subResults[orderMode] = {
          pass: true,
          noteAfterResume,
          failures: Number(failStr),
          retryWindowMs: retryAt - t429,
          actualRetryDeltaMs: ctx.counts.deliveryReads[1] - t429,
          deliveryReads: ctx.counts.deliveryReads.length,
        };
      }

      // 额外验证 resume() 自身的 /api/auth/session 延迟 429 也不被 resumeVersion 吞掉
      {
        const api = await guardedCheckout(t);
        const ctx = await setupSurface(t, browser, api, outDir, surface);
        await ctx.page.goto(ctx.origin + '/?pay=1#/market');
        const account = ctx.page.locator('[data-wallet]');
        await account.waitFor();
        await account.press('Enter');
        await account.filter({ hasText: /UQ[\w-]{2}…[\w-]{4}/ }).waitFor();

        await pauseRetryClock(ctx);
        const session429Gate = Promise.withResolvers();
        ctx.setSessionPlan(async n => {
          if (n === 1) {
            await session429Gate.promise;
            return make429(ctx.origin, 60);
          }
          return null;
        });

        await ctx.setHidden(true);
        await ctx.page.clock.runFor(100);
        // 切回前台触发 resume() -> GET /api/auth/session
        await ctx.setHidden(false);
        const waitStart = Date.now() + 5000;
        while (ctx.counts.sessionReads.length < 1 && Date.now() < waitStart) await new Promise(r => setTimeout(r, 15));
        assert.equal(ctx.counts.sessionReads.length, 1);

        // 请求未返回前再次切后台（递增 resumeVersion），900ms 后返回 429
        await ctx.page.clock.runFor(100);
        await ctx.setHidden(true);
        await ctx.page.clock.runFor(800);
        const tSession429 = await ctx.nowMs();
        session429Gate.resolve();
        await new Promise(r => setTimeout(r, 60));

        // 2 秒后回前台：验证 resume() 记住 60s 冷却，不提前发第 2 次 /api/auth/session
        await ctx.page.clock.runFor(2000);
        await ctx.setHidden(false);
        await new Promise(r => setTimeout(r, 60));
        assert.equal(ctx.counts.sessionReads.length, 1, surface + ' resume(): delayed 429 must survive resumeVersion bump');

        await ctx.page.clock.runFor(57500);
        assert.equal(ctx.counts.sessionReads.length, 1, surface + ' resume(): must not retry before 60s expires');

        await ctx.page.clock.runFor(1000);
        const waitRetry = Date.now() + 5000;
        while (ctx.counts.sessionReads.length < 2 && Date.now() < waitRetry) await new Promise(r => setTimeout(r, 15));
        assert.equal(ctx.counts.sessionReads.length, 2, surface + ' resume(): retries once after 60s');
        assert.ok(ctx.counts.sessionReads[1] - tSession429 >= 59500);
        subResults.resumeSessionDelayed429 = {
          pass: true,
          retryDeltaMs: ctx.counts.sessionReads[1] - tSession429,
          sessionReads: ctx.counts.sessionReads.length,
        };
      }

      assert.equal(subResults['429-before-bg'].failures, subResults['bg-before-429'].failures);
      assert.equal(subResults['bg-before-429'].failures, subResults['bg-fg-before-429'].failures);
      report.surfaces[surface].scenarioB = { pass: true, modes: subResults };
    }

    // =========================================================================
    // 场景 C：连续两个 429（60s + 90s），叠加前后台切换，验证退避、失败次数与单重试
    // =========================================================================
    {
      const api = await guardedCheckout(t);
      const ctx = await setupSurface(t, browser, api, outDir, surface);
      const seedOrder = surface === 'mini' ? await seedMiniOrder(api, 'scenec') : null;

      const gate1 = Promise.withResolvers();
      const gate2 = Promise.withResolvers();
      ctx.setDeliveryPlan(async n => {
        if (n === 1) {
          await gate1.promise;
          return make429(ctx.origin, 60);
        }
        if (n === 2) {
          await gate2.promise;
          return make429(ctx.origin, 90);
        }
        return null;
      });

      const order = await startDeliveryTrack(ctx, surface, seedOrder);
      await waitDeliveryCalls(ctx, 1);
      await pauseRetryClock(ctx);

      // 第 1 次 429 (60s) 叠加切后台
      await ctx.page.clock.runFor(100);
      await ctx.setHidden(true);
      await ctx.page.clock.runFor(800);
      const t429_1 = await ctx.nowMs();
      gate1.resolve();
      await waitForRetryMarker(ctx, 1);
      await ctx.page.clock.runFor(1000);
      await ctx.setHidden(false);
      await waitForResumedPanel(ctx, surface, 59);

      const marker1 = await ctx.readMarker();
      const [, r1Str, f1Str] = marker1.split('|');
      const r1 = Number(r1Str);
      assert.equal(Number(f1Str), 1);
      assert.equal(ctx.counts.deliveryReads.length, 1);

      // 推进至第 1 次到期，触发唯一第 2 次请求
      await ctx.page.clock.runFor(Math.max(0, r1 - (await ctx.nowMs()) + 100));
      await waitDeliveryCalls(ctx, 2);
      assert.equal(ctx.counts.deliveryReads.length, 2);

      // 第 2 次 429 (90s) 也叠加切后台
      await ctx.page.clock.runFor(100);
      await ctx.setHidden(true);
      await ctx.page.clock.runFor(800);
      const t429_2 = await ctx.nowMs();
      gate2.resolve();
      await waitForRetryMarker(ctx, 2);
      await ctx.page.clock.runFor(1000);
      await ctx.setHidden(false);
      await waitForResumedPanel(ctx, surface, 89);

      const marker2 = await ctx.readMarker();
      const [, r2Str, f2Str] = marker2.split('|');
      const r2 = Number(r2Str);
      assert.equal(Number(f2Str), 2, surface + ' Scenario C: failures must increment to 2');
      assert.ok(r2 >= t429_2 + 89000, surface + ' Scenario C: second retryAt must respect 90s');
      assert.equal(ctx.counts.deliveryReads.length, 2);

      // A verified Mini wallet must not consume the order's request budget
      // by repeatedly fetching its already displayed holdings during backoff.
      const refreshes = [];
      const recordRefresh = req => {
        const path = new URL(req.url()).pathname;
        if (path.startsWith('/api/user/') || path === '/api/cards/mine' || path === '/api/chests/me')
          refreshes.push(path.split('/')[2]);
      };
      if (surface === 'mini') ctx.page.on('request', recordRefresh);
      // 多次前后台切换确认无并行 timer 和提前重试
      for (let i = 0; i < 3; i++) {
        await ctx.setHidden(true);
        await ctx.page.clock.runFor(500);
        await ctx.setHidden(false);
        await waitForResumedPanel(ctx);
      }
      ctx.page.off('request', recordRefresh);
      assert.deepEqual(refreshes, [], 'no automatic balance, card or chest reload during Retry-After');
      const waitSecond = Math.max(0, r2 - (await ctx.nowMs()) - 300);
      await ctx.page.clock.runFor(waitSecond);
      assert.equal(ctx.counts.deliveryReads.length, 2, surface + ' Scenario C: no early retry before second retryAt');

      await api.settle(order);
      await ctx.page.clock.runFor(400);
      await ctx.page.locator('.instant-panel[data-state=done]').waitFor({ timeout: 5000 });
      assert.equal(ctx.counts.deliveryReads.length, 3, surface + ' Scenario C: exactly 3 total delivery reads (1 + 2 retries)');
      assert.equal(await ctx.readMarker(), null, surface + ' Scenario C: marker cleared after done');
      assert.deepEqual(ctx.pageErrors, []);

      report.surfaces[surface].scenarioC = {
        pass: true,
        marker1,
        marker2,
        firstRetryDeltaMs: ctx.counts.deliveryReads[1] - t429_1,
        secondRetryDeltaMs: ctx.counts.deliveryReads[2] - t429_2,
        deliveryReads: ctx.counts.deliveryReads.length,
        counts: {
          directIntent: ctx.counts.directIntent,
          legacyIntent: ctx.counts.legacyIntent,
          signingReview: ctx.counts.signingReview,
          walletSubmissions: ctx.counts.walletSubmissions,
        },
      };
    }
  }
});

// No refresh or navigation: the private order history can win the race with
// the public feed on a cold Vault. A late catalog must also restore receipts.
test('Vault history before the first public catalog stays read-only and usable',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'a9-vault-cold-'));
  const browser=await chromium.launch();
  t.after(async()=>{await browser.close();await rm(dir,{recursive:true,force:true});});
  for (const kind of ['mini','web','direct']) {
    const surface=kind==='mini'?'mini':'web', out=join(dir,kind);
    await transactions({out,surface,direct:kind==='direct'});
    for (const completed of [false,true]) await t.test(kind+(completed?' receipt':' pending'),async t=>{
      const gate=Promise.withResolvers();
      let ctx;
      // Register before guardedCheckout closes SQLite. Drain in-flight history and refresh calls.
      t.after(async()=>{gate.resolve();await ctx?.stopRequests();});
      const api=await guardedCheckout(t,false,false,false,{simulatedBlockTime:()=>Math.floor(Date.now()/1000)});
      ctx=await setupSurface(t,browser,api,out,surface,gate);
      const order=await seedMiniOrder(api,'vault-'+kind+'-'+Number(completed));
      if (completed) await api.settle(order);
      const {page,origin,counts}=ctx;
      await page.goto(origin+'/?pay=1&lang=en#/rewards');
      const account=page.locator('[data-wallet]');
      await account.press('Enter');
      await account.filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
      const row=page.locator('#chest-orders article.tx-item');
      await row.getByText(/Waiting for product details/).waitFor();
      await row.locator('details.refs summary').click();
      assert.equal(await row.getByRole('button',{name:'Track delivery'}).count(),0);
      ctx.armDeliveryIntercept();
      gate.resolve();
      await row.getByText(/Waiting for product details/).waitFor({state:'detached'});
      assert.equal(await row.locator('details[open]').count(),1);
      assert.equal(counts.deliveryReads.length,0);
      if (completed) {
        await row.getByText('View receipt').click();
        await page.locator('dialog[open] .moment-receipt').filter({hasText:'T2 × 3'}).waitFor();
      } else {
        await row.getByRole('button',{name:'Track delivery'}).click();
        await page.locator('.instant-panel[data-state=checking]').waitFor();
        await waitDeliveryCalls(ctx,1);
      }
      assert.deepEqual([counts.deliveryReads.length,counts.directIntent,counts.legacyIntent,
        counts.signingReview,counts.walletSubmissions,ctx.pageErrors.length],[completed?0:1,0,0,0,0,0]);
    });
  }
});
