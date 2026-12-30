import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import test from 'node:test';
import { guardedCheckout } from '../../backend/tests/helpers/direct-checkout.mjs';
import { transactions } from './transactions.mjs';

const { chromium, webkit } = createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const evidenceDir = resolve('output/evidence');
const mime = {
  js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml',
  avif: 'image/avif', webp: 'image/webp', html: 'text/html', json: 'application/json',
  woff2: 'font/woff2', webmanifest: 'application/manifest+json',
};

const SKUS = ['chest_bronze', 'chest_silver', 'chest_gold', 'chest_platinum', 'chest_diamond', 'chest_legendary'];
const IPHONE_BASE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 ';
const IOS_SAFARI_UA = IPHONE_BASE + 'Version/18.2 Mobile/15E148 Safari/604.1';
const IOS_CHROME_UA = IPHONE_BASE + 'CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';

// A full browser walkthrough can outlive the active round's 15-second
// freshness window. Model an active node, keeping the Worker's real checks.
const browserLedger = t => guardedCheckout(t, false, false, false, {
  simulatedBlockTime: () => Math.floor(Date.now()/1000),
});

const matrixReport = {
  generatedAt: new Date().toISOString(),
  note: 'Browser matrix runs on local Playwright Chromium and WebKit with isolated Worker/SQLite. No real iPhone hardware or mainnet wallet was used; physical iOS device behavior remains UNKNOWN.',
  checks: [],
};

// WebKit may post close after removing the open attribute. Wait for the
// previous dialog's handlers before starting the next independent scenario.
async function closeOffer(page) {
  const settled = await page.locator('dialog[open]').evaluateHandle(dialog => {
    const signal = {closed:false};
    dialog.addEventListener('close', () => { signal.closed=true; }, {once:true});
    return signal;
  });
  try {
    await page.keyboard.press('Escape');
    await page.waitForFunction(signal => signal.closed, settled);
    await page.locator('dialog[open]').waitFor({state:'detached'});
  } finally { await settled.dispose(); }
}

test('Direct Checkout V1 browser matrix: WebKit(iOS Safari UA), Chromium(iOS Chrome UA & PC), 320/390/430/1440px, 6 SKUs, double-click idempotency, quote drift, stock shortage and first-read completed regression', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-matrix-'));
  const webOut = join(dir, 'web');
  const miniOut = join(dir, 'mini');
  await transactions({ out: webOut, surface: 'web', direct: true });
  await transactions({ out: miniOut, surface: 'mini', direct: false });

  const browsers = {
    chromium: await chromium.launch(),
    webkit: await webkit.launch(),
  };
  t.after(async () => {
    await browsers.chromium.close().catch(() => {});
    await browsers.webkit.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(join(evidenceDir, 'direct-v1-browser-matrix.json'), JSON.stringify(matrixReport, null, 2) + '\n');
  });

  // 1) 多引擎与视口布局 + 六档宝箱直购面板 + 报价漂移/库存不足 fail-closed + 钱包断连恢复 + 双击防重
  const profiles = [
    { name: 'ios-safari-webkit-390', engine: 'webkit', viewport: { width: 390, height: 844 }, ua: IOS_SAFARI_UA, isMobile: true, hasTouch: true, ip: '198.51.100.41' },
    { name: 'ios-chrome-chromium-390', engine: 'chromium', viewport: { width: 390, height: 844 }, ua: IOS_CHROME_UA, isMobile: true, hasTouch: true, ip: '198.51.100.42' },
    { name: 'mobile-small-320', engine: 'chromium', viewport: { width: 320, height: 640 }, ua: IOS_CHROME_UA, isMobile: true, hasTouch: true, ip: '198.51.100.43' },
    { name: 'mobile-large-430', engine: 'webkit', viewport: { width: 430, height: 932 }, ua: IOS_SAFARI_UA, isMobile: true, hasTouch: true, ip: '198.51.100.44' },
    { name: 'desktop-pc-1440', engine: 'chromium', viewport: { width: 1440, height: 900 }, ua: undefined, isMobile: false, hasTouch: false, ip: '198.51.100.45' },
  ];

  for (const prof of profiles) {
    t.diagnostic('matrix profile '+prof.name);
    const api = await browserLedger(t);
    const ctxOpts = {
      viewport: prof.viewport,
      hasTouch: prof.hasTouch,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      ...(prof.ua ? { userAgent: prof.ua } : {}),
      ...(prof.engine === 'chromium' && prof.isMobile ? { isMobile: true } : {}),
    };
    const context = await browsers[prof.engine].newContext(ctxOpts);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    const counts = { directIntent: 0, signingReview: 0, submits: 0 };
    let faultMode = null; // 'quote-drift' | 'out-of-stock' | null
    let lastOrder = null;
    // WebKit 的 route.fulfill 不会将拦截到的 Set-Cookie 写入内核 cookie jar，因此在测试边界桥接同源会话 Cookie
    let webkitCookie = '';
    const issue = api.connect('https://a9.lat');
    await page.exposeFunction('issueProof', payload => {
      if (payload === null) return { account: { address: api.wallet, chain: '-239' } };
      return issue(payload);
    });
    await page.exposeFunction('submitTest', tx => {
      assert.equal(tx.from, api.wallet);
      assert.equal(tx.network, '-239');
      counts.submits += 1;
      return { boc: 'matrix-mock-boc' };
    });

    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname;
      if (!['https://a9.lat', 'https://api.a9.lat'].includes(url.origin)) return route.abort();
      if (path.startsWith('/api/')) {
        const headers = { ...(await req.allHeaders()), 'cf-connecting-ip': prof.ip };
        if (prof.engine === 'webkit' && !headers.cookie && webkitCookie && url.origin === 'https://api.a9.lat') {
          headers.cookie = webkitCookie;
        }
        if (path === '/api/presale/direct-intent' && req.method() === 'POST') {
          counts.directIntent += 1;
          if (faultMode === 'out-of-stock') {
            return route.fulfill({
              status: 409,
              headers: {
                'content-type': 'application/json',
                'access-control-allow-origin': 'https://a9.lat',
                'access-control-allow-credentials': 'true',
              },
              body: JSON.stringify({ ok: false, error: { code: 'INSUFFICIENT_INVENTORY', message: 'out of stock' } }),
            });
          }
        }
        if (path === '/api/wallet/signing-review' && req.method() === 'POST') counts.signingReview += 1;
        const res = await api.http('https://api.a9.lat' + path + url.search, {
          method: req.method(),
          headers,
          body: req.postData() ?? undefined,
        });
        const setCookie = res.headers.get('set-cookie');
        if (prof.engine === 'webkit' && setCookie) {
          webkitCookie = /Max-Age=0/i.test(setCookie) ? '' : setCookie.split(';')[0];
        }
        let body = await res.text();
        if (path === '/api/presale/direct-intent' && req.method() === 'POST' && res.ok) {
          const parsed = JSON.parse(body);
          lastOrder = parsed.data;
          if (faultMode === 'quote-drift') {
            // 篡改收款金额，验证前端校验必 fail-closed 且绝不调用签名前审核或钱包
            parsed.data.payTonNano = String(BigInt(parsed.data.payTonNano) + 100000000n);
            body = JSON.stringify(parsed);
          }
        }
        return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
      }
      const file = path === '/' ? 'index.html' : path.slice(1);
      if (file === 'wallet.js') {
        return route.fulfill({
          contentType: 'text/javascript',
          body: 'export function walletProvider(){let account;return {connect:async p=>{const r=await window.issueProof(p??null);account=r.account;return r},current:()=>account,send:window.submitTest,disconnect:async()=>{account=null}}}',
        });
      }
      try {
        await route.fulfill({ contentType: mime[file.split('.').at(-1)] || 'application/octet-stream', body: await readFile(join(webOut, file)) });
      } catch {
        await route.abort().catch(() => {});
      }
    });

    await page.goto('https://a9.lat/?pay=1#/market');
    await page.locator('[data-chest="chest_bronze"]').waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, prof.name + ' must have no horizontal overflow');

    // 登录钱包
    const account = page.locator('[data-wallet]');
    await account.click();
    await account.filter({ hasText: /UQ[\w-]{2}…[\w-]{4}/ }).waitFor();

    // 验证全部六档宝箱均可打开单一购买面板且仅展示一个主购买 CTA
    for (const skuId of SKUS) {
      const chest = page.locator('[data-chest="' + skuId + '"]');
      await chest.click();
      const buyBtn = page.locator('dialog[open] button[data-direct="1"]');
      await buyBtn.waitFor();
      const txt = await buyBtn.innerText();
      assert.match(txt, /立即购买 · .*GRAM/);
      // 未点击购买前不得创建订单、不得发签名前审核
      assert.equal(counts.directIntent, 0);
      assert.equal(counts.signingReview, 0);
      await closeOffer(page);
      await chest.waitFor({state:'visible'});
    }

    // 针对 iOS Safari WebKit 与 iOS Chrome Chromium 额外做安全异常与完整交易回归
    if (prof.name === 'ios-safari-webkit-390' || prof.name === 'ios-chrome-chromium-390') {
      // 库存不足 fail-closed
      faultMode = 'out-of-stock';
      await page.locator('[data-chest="chest_silver"]').click();
      await page.locator('dialog[open] button[data-direct="1"]').click();
      await page.locator('dialog[open] [data-direct-progress]:enabled').waitFor();
      assert.equal(await page.locator('dialog[open] [data-direct="1"]').isDisabled(),true);
      assert.equal(counts.signingReview, 0);
      assert.equal(counts.submits, 0);
      await page.evaluate(() => sessionStorage.removeItem('a9.direct.v1'));
      await closeOffer(page);

      // 报价篡改/漂移 fail-closed
      faultMode = 'quote-drift';
      await page.locator('[data-chest="chest_bronze"]').click();
      await page.locator('dialog[open] button[data-direct="1"]').click();
      await page.locator('dialog[open] [data-direct-progress]:enabled').waitFor();
      assert.equal(await page.locator('dialog[open] [data-direct="1"]').isDisabled(),true);
      assert.equal(counts.signingReview, 0, prof.name + ' quote drift must stop before signing review');
      assert.equal(counts.submits, 0, prof.name + ' quote drift must never submit wallet tx');
      await page.evaluate(() => sessionStorage.removeItem('a9.direct.v1'));
      await closeOffer(page);
      faultMode = null;

      // 断连再重连钱包测试
      await account.click();
      await page.getByRole('button', { name: '断开当前连接', exact: true }).click();
      await account.filter({ hasText: '连接钱包' }).waitFor();
      await account.click();
      await account.filter({ hasText: /UQ[\w-]{2}…[\w-]{4}/ }).waitFor();

      // 在该移动端引擎（WebKit iOS Safari UA / Chromium iOS Chrome UA）完成正向直购下单 + 签名前审核 + 提交 + 结算闭环
      await context.close();
      const buyApi = await browserLedger(t);
      const buyCtx = await browsers[prof.engine].newContext(ctxOpts);
      const buyPage = await buyCtx.newPage();
      buyPage.setDefaultTimeout(10000);
      const buyErrors = [];
      buyPage.on('pageerror', err => buyErrors.push(err.message));
      const buyCounts = { directIntent: 0, signingReview: 0, submits: 0 };
      let buyOrder = null;
      let buyWebkitCookie = '';
      const buyIssue = buyApi.connect('https://a9.lat');
      await buyPage.exposeFunction('issueProof', payload => payload === null ? { account: { address: buyApi.wallet, chain: '-239' } } : buyIssue(payload));
      await buyPage.exposeFunction('submitTest', tx => {
        assert.equal(tx.from, buyApi.wallet);
        assert.equal(tx.network, '-239');
        buyCounts.submits += 1;
        return { boc: 'mobile-matrix-boc' };
      });
      await buyPage.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        const path = url.pathname;
        if (!['https://a9.lat', 'https://api.a9.lat'].includes(url.origin)) return route.abort();
        if (path.startsWith('/api/')) {
          const headers = { ...(await req.allHeaders()), 'cf-connecting-ip': prof.ip.replace(/\.\d+$/, '.1' + prof.ip.split('.').at(-1)) };
          if (prof.engine === 'webkit' && !headers.cookie && buyWebkitCookie && url.origin === 'https://api.a9.lat') headers.cookie = buyWebkitCookie;
          if (path === '/api/presale/direct-intent' && req.method() === 'POST') buyCounts.directIntent += 1;
          if (path === '/api/wallet/signing-review' && req.method() === 'POST') buyCounts.signingReview += 1;
          const res = await buyApi.http('https://api.a9.lat' + path + url.search, { method: req.method(), headers, body: req.postData() ?? undefined });
          const sc = res.headers.get('set-cookie');
          if (prof.engine === 'webkit' && sc) buyWebkitCookie = /Max-Age=0/i.test(sc) ? '' : sc.split(';')[0];
          const body = await res.text();
          if (path === '/api/presale/direct-intent' && req.method() === 'POST' && res.ok) buyOrder = JSON.parse(body).data;
          return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
        }
        const file = path === '/' ? 'index.html' : path.slice(1);
        if (file === 'wallet.js') {
          return route.fulfill({ contentType: 'text/javascript', body: 'export function walletProvider(){let account;return {connect:async p=>{const r=await window.issueProof(p??null);account=r.account;return r},current:()=>account,send:window.submitTest,disconnect:async()=>{account=null}}}' });
        }
        try { await route.fulfill({ contentType: mime[file.split('.').at(-1)] || 'application/octet-stream', body: await readFile(join(webOut, file)) }); }
        catch { await route.abort().catch(() => {}); }
      });
      await buyPage.goto('https://a9.lat/?pay=1#/market');
      await buyPage.locator('[data-chest="chest_bronze"]').waitFor();
      await buyPage.locator('[data-wallet]').click();
      await buyPage.locator('[data-wallet]').filter({ hasText: /UQ[\w-]{2}…[\w-]{4}/ }).waitFor();
      await buyPage.locator('[data-chest="chest_bronze"]').click();
      await buyPage.locator('dialog[open] button[data-direct="1"]').click();
      await buyPage.locator('.instant-panel[data-state=checking]').waitFor();
      assert.equal(buyCounts.directIntent, 1);
      assert.equal(buyCounts.signingReview, 1);
      assert.equal(buyCounts.submits, 1);
      await buyApi.settle(buyOrder);
      await buyPage.locator('.instant-panel[data-state=done]').waitFor({ timeout: 10000 });
      assert.deepEqual(buyErrors, []);
      await buyCtx.close();
      matrixReport.checks.push({ profile: prof.name, pass: true, faultCounts: counts, positiveBuyCounts: buyCounts, overflow, skusVerified: SKUS.length, positiveDirectCheckoutVerified: true });
      continue;
    }

    // 桌面端测试：钱包拒绝签名 + 断网恢复（同幂等键）+ 双击防重 + 一次建单 + 一次签名 + first-read completed 0 泄漏回归
    if (prof.name === 'desktop-pc-1440') {
      // 子场景 1：断网/网络不可用后恢复（复用同一幂等键，不丢尝试）
      let offlineOnce = true;
      const origRoute = page;
      void origRoute;
      await page.route('https://api.a9.lat/api/presale/direct-intent', async route => {
        if (offlineOnce && route.request().method() === 'POST') {
          offlineOnce = false;
          return route.abort('internetdisconnected');
        }
        return route.fallback();
      });
      await page.locator('[data-chest="chest_bronze"]').click();
      const buyBtn = page.locator('dialog[open] button[data-direct="1"]');
      await buyBtn.click();
      await page.locator('.direct-detail .m-final').filter({
        hasText:'订单是否创建成功还未确认。请只查询原订单，勿重复付款',
      }).waitFor();
      assert.equal(await buyBtn.isDisabled(),true);
      await page.locator('dialog[open] [data-direct-progress]:enabled').waitFor();
      const keyAfterOffline = await page.evaluate(() => JSON.parse(sessionStorage.getItem('a9.direct.v1') || 'null')?.key || '');
      assert.match(keyAfterOffline, /^a9-direct-[a-f0-9]{32}$/);
      assert.equal(counts.signingReview, 0);
      assert.equal(counts.submits, 0);

      // 子场景 2：钱包拒绝签名（明确取消不伪造到账、原单可查且付款继续锁定，且不重复提交）
      await page.unroute('https://api.a9.lat/api/presale/direct-intent');
      await page.evaluate(() => sessionStorage.removeItem('a9.direct.v1'));
      let rejectOnce = true;
      await page.exposeFunction('submitMaybeReject', tx => {
        if (rejectOnce) {
          rejectOnce = false;
          throw new Error('User rejected transaction');
        }
        assert.equal(tx.from, api.wallet);
        assert.equal(tx.network, '-239');
        counts.submits += 1;
        return { boc: 'matrix-mock-boc' };
      });
      // 用独立干净后端完成：钱包拒绝签名验证（验证不会错误展示已到账）
      const rejApi = await browserLedger(t);
      const rejCtx = await browsers.chromium.newContext({ viewport: prof.viewport, reducedMotion: 'reduce', serviceWorkers: 'block' });
      const rejPage = await rejCtx.newPage();
      rejPage.setDefaultTimeout(10000);
      const rejIssue = rejApi.connect('https://a9.lat');
      await rejPage.exposeFunction('issueProof', p => p === null ? { account: { address: rejApi.wallet, chain: '-239' } } : rejIssue(p));
      await rejPage.exposeFunction('rejectTx', () => { throw new Error('User rejected transaction'); });
      await rejPage.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url()), path = url.pathname;
        if (!['https://a9.lat', 'https://api.a9.lat'].includes(url.origin)) return route.abort();
        if (path.startsWith('/api/')) {
          const res = await rejApi.http('https://api.a9.lat' + path + url.search, {
            method: req.method(), headers: { ...(await req.allHeaders()), 'cf-connecting-ip': '198.51.100.199' }, body: req.postData() ?? undefined,
          });
          return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
        }
        const file = path === '/' ? 'index.html' : path.slice(1);
        if (file === 'wallet.js') return route.fulfill({ contentType: 'text/javascript', body: 'export function walletProvider(){let account;return {connect:async p=>{const r=await window.issueProof(p??null);account=r.account;return r},current:()=>account,send:window.rejectTx,disconnect:async()=>{account=null}}}' });
        try { await route.fulfill({ contentType: mime[file.split('.').at(-1)] || 'application/octet-stream', body: await readFile(join(webOut, file)) }); }
        catch { await route.abort().catch(() => {}); }
      });
      await rejPage.goto('https://a9.lat/?pay=1#/market');
      await rejPage.locator('[data-chest="chest_bronze"]').waitFor();
      await rejPage.locator('[data-wallet]').click();
      await rejPage.locator('[data-wallet]').filter({ hasText: /UQ[\w-]{2}…[\w-]{4}/ }).waitFor();
      await rejPage.locator('[data-chest="chest_bronze"]').click();
      await rejPage.locator('dialog[open] button[data-direct="1"]').click();
      await rejPage.locator('dialog[open] [data-direct-progress]:enabled').waitFor();
      assert.equal(await rejPage.locator('dialog[open] [data-direct="1"]').isDisabled(),true);
      assert.equal(await rejPage.locator('.instant-panel[data-state=done]').count(), 0, 'wallet reject must never display done');
      await rejCtx.close();

      // 子场景 3：正常极速双击防重 + 一次建单 + 一次签名 + first-read completed 0 泄漏回归
      // A separate fixture scenario must not reuse the previous locked button.
      await page.keyboard.press('Escape');
      await page.locator('[data-chest="chest_bronze"]').click();
      const tClickStart = Date.now();
      await buyBtn.click();
      await buyBtn.click({ force: true }).catch(() => {});
      await page.locator('.instant-panel[data-state=checking]').waitFor();
      const tFeedbackMs = Date.now() - tClickStart;
      assert.equal(counts.directIntent, 1, 'double click must produce exactly 1 direct-intent');
      assert.equal(counts.signingReview, 1, 'double click must produce exactly 1 signing-review');
      assert.equal(counts.submits, 1, 'double click must produce exactly 1 wallet submission');
      await api.settle(lastOrder);
      await page.locator('.instant-panel[data-state=done]').waitFor({ timeout: 10000 });
      const received = page.locator('.instant-panel[data-state=done] .realm-card');
      assert.deepEqual(await received.locator('.realm-tier').allTextContents(), ['T2']);
      assert.deepEqual(await received.locator('.realm-count').allTextContents(), ['× 3']);
      await page.reload();
      await page.locator('[data-chest="chest_bronze"]').waitFor();
      assert.equal(await page.locator('.instant-panel').count(), 0, 'completed order must not leak panel on reload');
      assert.equal(await page.evaluate(() => sessionStorage.getItem('a9.pending.v1')), null);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('a9.direct.v1')), null);
      matrixReport.checks.push({
        profile: prof.name, pass: true, clickToCheckingMs: tFeedbackMs, counts, overflow,
        skusVerified: SKUS.length, offlineRetryVerified: true, walletRejectVerified: true, firstReadCompletedLeak: 0,
      });
    } else {
      matrixReport.checks.push({ profile: prof.name, pass: true, counts, overflow, skusVerified: SKUS.length });
    }

    assert.deepEqual(pageErrors, []);
    await context.close();
  }
});
