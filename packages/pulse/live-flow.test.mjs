// Exercise the actual release on an ephemeral loopback port, without a live upstream.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkSafeHeader, checkTicketCue } from './mobile-layout-check.mjs';
import { buildV15ConfigPayload, mapV15RoundDetail } from '../../backend/src/v15-indexer.mjs';
import { CHEST_MALL_CATALOG } from '../../backend/src/chest-engine.mjs';
import { release, releaseAssets } from './release.mjs';
import { startPreview } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.A9_PLAYWRIGHT_MODULE || '../../.github/ci-tools/node_modules/playwright');
const skus = Object.values(CHEST_MALL_CATALOG);
const initial = 1797068337000;
const endpoints = ['/api/config', '/api/rounds'];

function snapshot(ms, network, id = 2) {
  const now = ms / 1000;
  const cTarget = network === 'mainnet'
    ? { A9_PROTOCOL_VERSION:'v17.5', A9_ROUND_CONTROLLER_ADDRESS:'0:' + '1'.repeat(64) } : {};
  const config = buildV15ConfigPayload({ A9_NETWORK:network, A9_OBS_SECONDS:'60', ...cTarget }, {
    syncedAt:ms, currentRoundId:id, poolRemainingRaw:'5103000000000000000',
  });
  config.chestMall = { skus:structuredClone(skus) };
  function round(n, status, close, amount) {
    return {
      ...mapV15RoundDetail(n, {
        status, stakeOpenAt:close - 120, stakeCloseAt:close, qualifiedCandles:status === 2 ? 8 : 0,
        twap24hUsdE8:'116000', targetPriceUsdE8:'174000', totalStakeRaw:amount,
        settledAt:status === 2 ? close + 65 : null,
      }, [], now, { observationSeconds:60 }),
      chainReadAt:ms - 1000, chainReadStale:false,
      ...(network === 'mainnet' ? { network, protocolVersion:config.protocolVersion, controller:config.contracts.roundController } : {}),
    };
  }
  const rounds = id ? [
    round(id - 1, 2, now - 1000, '8000000000'),
    round(id, 1, now + 60, id === 2 ? '9007199254740993' : '42000000000'),
  ] : [];
  return { '/api/config':config, '/api/rounds':rounds };
}

async function fixture(t, surface, network = 'testnet') {
  const temp = await mkdtemp(join(tmpdir(), 'a9-live-flow-'));
  const out = join(temp, surface);
  const unexpected = [];
  let browser, server;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(temp, { recursive:true, force:true });
    assert.deepEqual(unexpected, []);
  });

  // A missed browser stub must never let the generated Pages handler go online.
  t.mock.method(globalThis, 'fetch', async () => {
    unexpected.push('Unexpected upstream read');
    throw Error('Offline test');
  });
  await release({ out, surface, network });
  server = await startPreview({ dir:out, port:0 });
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({
    executablePath:process.env.A9_CHROMIUM_EXECUTABLE,
    args:['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  const mobile = surface === 'mini';
  const page = await browser.newPage({
    viewport:mobile ? { width:390, height:844 } : { width:1440, height:900 },
    isMobile:mobile, hasTouch:mobile, serviceWorkers:'block', reducedMotion:'reduce',
  });
  page.setDefaultTimeout(5000);
  page.on('pageerror', err => unexpected.push(err.message));
  const state = { reads:[], responses:snapshot(initial, network) };
  const allowed = new Set(['/', '/greenpaper/', '/greenpaper/en/', '/greenpaper/light/', '/greenpaper/en-light/',
    '/terms/en/', '/terms/light/', '/terms/en-light/', '/privacy/en/', '/privacy/light/', '/privacy/en-light/',
    ...releaseAssets.map(path => '/' + path)]);
  const block = route => {
    unexpected.push(route.request().method() + ' ' + route.request().url());
    return route.abort();
  };
  await page.context().route('**/*', block);
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin || req.method() !== 'GET') return block(route);
    const path = url.pathname;
    if (endpoints.includes(path)) {
      const headers = await req.allHeaders();
      if (url.search || headers.cookie || headers.authorization || headers.referer) return block(route);
      state.reads.push(path);
      if (state.fail === path) return route.fulfill({ status:state.status ?? (state.retryAfter ? 429 : 503),
        headers:state.retryAfter ? {'retry-after':state.retryAfter} : {}, json:{ ok:false } });
      const json = { ok:true, data:state.responses[path], ts:state.responses['/api/config'].syncedAt };
      if (path === '/api/rounds' && state.holdNext) {
        const held = state.holdNext;
        delete state.holdNext;
        held.resolve(() => route.fulfill({ json }));
        return;
      }
      return route.fulfill({ json });
    }
    return allowed.has(path) ? route.continue() : block(route);
  });
  await page.clock.install({ time:initial - 10000 });
  await page.clock.pauseAt(initial);
  const find = selector => page.locator(selector);
  const click = selector => mobile ? find(selector).tap() : find(selector).click();
  const visible = selector => find(selector).waitFor({ state:'visible' });
  const close = async () => {
    await click('#modal [data-action=close]');
    await find('#modal').waitFor({ state:'hidden' });
  };
  const open = path => page.goto(origin + '/' + path);
  return { page, state, find, click, visible, close, open };
}

for (const surface of ['web', 'mini']) {
  test(surface + ': public quest, vault, bilingual catalog and read-only trade', async t => {
    const { page, state, find, click, visible, close, open } = await fixture(t, surface);
    const other = surface === 'web' ? 'mini' : 'web';
    await open('?mode=demo&network=mainnet&surface=' + other + '#/quest?mode=demo');
    await visible('#timer');
    assert.equal(await find('html').getAttribute('data-surface'), surface);
    assert.match(await find('h1').textContent(), /第 2 轮/);
    assert.match(await find('#header [data-action=network]').textContent(), /测试网.*只读/);
    assert.match(await page.title(), /^(价格解锁\u00a0\u00a0冲关A9 · 测试网|Price Unlock · A9 Quest · Testnet)$/);
    assert.ok((await find('.locale').getAttribute('aria-label')).includes((await find('.locale').innerText()).trim()));
    assert.equal(await find('#timer').textContent(), '00:01:00');
    await page.clock.fastForward(1000);
    assert.equal(await find('#timer').textContent(), '00:00:59');
    assert.equal(await find('header .book-link[href="/greenpaper/"]').count(), 1);
    await click('[data-action=theme]');
    assert.equal(await find('html').getAttribute('data-theme'), 'light');
    const cards = await find('.participate').elementHandle();
    await click('[data-chart=stake]');
    assert.equal(await cards.evaluate(node=>node.isConnected),true);
    assert.equal(await find('[data-chart=stake]:focus').count(),1);
    assert.match(await find('.public-figure').textContent(), /≈9,007,199\.25 A9/);
    await click('.public-figure');
    assert.match(await find('#modal').textContent(), /≈9,007,199\.25 A9/);
    assert.ok(await find('#modal [title="9,007,199.254740993 A9"]').count());
    assert.match(await find('#modal').textContent(), /\$0\.00174000/);
    await close();
    await click('[data-chart=qualified]');
    assert.match(await find('.public-figure').textContent(), /12 段中至少 8 段.*均价/);
    assert.match(await find('.public-chart h2').textContent(), /等待冲价/);
    assert.match(await find('.participate').textContent(), /暂未开放.*自备等额 A9.*GRAM.*5% 或 10%.*15%/s);
    assert.equal(await find('header .book-link[href="/greenpaper/light/"]').count(), 1);
    assert.equal(await find('header nav a').count(),3);
    await click('.public-figure');
    assert.match(await find('#modal').textContent(), /达标次数待确认/);
    await close();
    await click('[data-action=history]');
    await click('#modal [data-round="1"]');
    assert.match(await find('#modal').textContent(), /第 1 轮.*已通关.*8 \/ 12/s);
    assert.doesNotMatch(await find('#modal').textContent(), /剩余总池/);
    assert.match(await find('.public-score').textContent(),/刚好达到门槛/);
    assert.equal(await find('.round-times b').count(),4);
    assert.equal(await find('.round-times small').innerText(),'UTC+8');
    await page.keyboard.press('Escape');
    await visible('#modal [data-round="1"]');
    assert.equal(await find('#modal [data-round="1"]:focus').count(),1);
    await click('#modal [data-round="1"]');
    await click('#modal .return');
    assert.equal(await find('#modal [data-round="1"]:focus').count(),1);
    await close();
    await click('.participate [data-action=rules]');
    assert.deepEqual(await find('#modal .bill-row strong').allTextContents(), ['5%','10%','15%']);
    assert.equal(await find('#modal .loss-guide [aria-current]').count(),0,'public data cannot choose a personal risk rate');
    assert.match(await find('#modal').textContent(), /不足 6 小时入账5%.*满 6 小时起入账10%.*提前解押.*15%/s);
    assert.match(await find('#modal').textContent(), /未通关时，按每笔本金的到账时间计算损失。[\s\S]*分两段到账怎么算？[\s\S]*每段单独算。开轮后不足 6 小时到账的部分扣 5%，满 6 小时起到账的部分扣 10%。/s);
    await close();
    await click('a[href="#/team"]');
    await visible('#app .public-info');
    assert.match(await find('#app').textContent(), /战队.*暂不能查询成员、邀请和卡片奖励记录/s);
    await click('#header a[href="#/rewards"]');
    await visible('.vault');
    assert.match(await find('.vault').textContent(), /金库仅供预览.*暂不能查询余额或领取 A9.*本金.*20%.*80%/s);
    assert.equal(await find('.vault .amount, .vault input, .vault a, .vault button:not([data-action=rules])').count(),0);

    await click('#header a[href="#/market"]');
    await visible('.m-grid');
    assert.equal(await find('[data-chest]').count(), 6);
    for (const lang of ['zh','en']) {
      if (lang === 'en') await click('[data-action=language]');
      for (const sku of skus) {
        const selector = '[data-chest="' + sku.skuId + '"]';
        const total = sku.totalPayGram + ' GRAM';
        assert.equal(await find(selector + ' .m-foot b').textContent(), total);
        await click(selector);
        await visible('#modal .m-live-detail');
        assert.equal(await find('#modal-title').textContent(), sku[lang]);
        const amount = BigInt(sku.baseA9).toLocaleString('en-US');
        assert.equal(await find('#modal .m-sku-info b').textContent(), amount + ' A9');
        assert.equal(await find('#modal .m-sku-info span span').textContent(), lang === 'zh' ? sku.guaranteedCardsZh : sku.guaranteedCardsEn);
        assert.deepEqual(await find('#modal .bill-row strong').allTextContents(), [
          (BigInt(sku.baseA9) * 2n).toLocaleString('en-US') + ' A9', sku.priceGram + ' GRAM', sku.deliveryFeeGram + ' GRAM',
        ]);
        assert.doesNotMatch(await find('#modal').textContent(),/掉落|概率|bonus|odds/i);
        assert.equal(await find('#modal .price-total strong').textContent(), total);
        assert.equal(await find('#modal button:not([data-action=close]), #modal a, #modal input').count(), 0);
        await close();
      }
    }
    assert.equal(await find('.m-caption a').count(),0);
    assert.match(await find('.m-wallet').textContent(),/Ordering unavailable/);
    await click('.m-tabs a[href$="trade"]');
    await click('.m-subtabs a[href$="view=orders"]');
    await visible('.m-subtabs a[aria-current][href$=orders]');
    assert.equal(await find('.m-subtabs [aria-current]').textContent(), 'Orders');
    for (const view of ['buy','sell','orders']) {
      await click('.m-subtabs a[href$="view=' + view + '"]');
      await visible('.m-subtabs a[aria-current][href$="view=' + view + '"]');
      assert.equal(await find('.m-subtabs a[aria-current]:focus').count(),1);
      assert.match(await find('.m-live-empty').textContent(), {buy:/Listings and purchases are unavailable/,sell:/Your cards and listing tools are unavailable/,orders:/Order history and cancellations are unavailable/}[view]);
      assert.equal(await find('.m-page button').count(), 0);
    }
    await click('.m-tabs a[href$="fusion"]');
    await visible('.m-tabs a[aria-current][href$="fusion"]');
    assert.match(await find('.m-live-empty').textContent(), /fusion is unavailable/);
    await click('.m-live-empty a');
    await visible('.m-grid');
    assert.deepEqual(state.reads.slice().sort(), endpoints);
    assert.deepEqual(await find('script[src]').evaluateAll(nodes => nodes.map(n => new URL(n.src).pathname)), ['/live.js']);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  });
}

test('legacy links open the intended read-only view, including direct orders and Telegram launch', async t => {
  const { page, open, visible, click, find } = await fixture(t, 'mini');
  await open('#/market/history');
  await visible('.m-subtabs [aria-current][href$="view=orders"]');
  assert.match(await find('.m-live-empty').textContent(), /暂不能查单或撤单/);
  await click('.m-live-empty a');
  await visible('.m-grid');
  await page.goBack();
  await visible('.m-subtabs [aria-current][href$="view=orders"]');
  for (const [hash, selector, text] of [
    ['#/internal/market?tab=trade&view=sell', '.m-subtabs [aria-current]', '卖卡'],
    ['#/market?tab=fuse', '.m-tabs [aria-current]', '合成'],
    ['#/market?tab=fusion', '.m-tabs [aria-current]', '合成'],
    ['#/vault', 'h1', '我的金库'],
    ['#/squad', 'h1', '战队'],
    ['#/help', 'h1', '玩法规则'],
    ['#/challenge/confirm', 'h1', '仅限查看'],
    ['#/invalid', 'h1', '找不到页面'],
    ['#tgWebAppData=fixture&tgWebAppVersion=9', 'h1', '第 2 轮'],
  ]) {
    await open(hash);
    await find(selector).filter({ hasText:text }).waitFor();
  }
  await click('header a[href="/greenpaper/"]');
  await visible('#principal-risk');
  assert.equal(await find('script, form, input').count(), 0);
});

test('automatic round change and transient failure keep verified prices only to the original deadline', async t => {
  const { state, page, open, visible, click, find } = await fixture(t, 'web');
  await open('#/round');
  await click('.status');
  await visible('#modal[open]');
  assert.match(await find('#modal').textContent(), /≈9,007,199\.25 A9/);
  assert.ok(await find('#modal [title="9,007,199.254740993 A9"]').count());
  state.responses = snapshot(initial + 8000, 'testnet', 3);
  await page.clock.fastForward(8000);
  await visible('.status[data-round="3"]');
  assert.equal(await find('#modal[open]').count(), 0);
  assert.equal(await find('#modal').textContent(), '');
  assert.doesNotMatch(await find('#app').textContent(), /9,007,199/);
  await click('.status');
  assert.match(await find('#modal').textContent(), /42 A9/);
  assert.ok(await find('#modal [title="42.000000000 A9"]').count());

  state.fail = '/api/rounds';
  await page.clock.fastForward(8000);
  await visible('[data-read-retry]');
  assert.match(await find('[data-read-retry]').textContent(), /正在同步链上数据，请稍候/);
  assert.equal(await find('.status[data-round="3"]').count(),1);
  assert.match(await find('#modal').textContent(), /42 A9/);
  assert.ok(await find('#modal [title="42.000000000 A9"]').count());
  await page.clock.fastForward(5999);
  await visible('[data-read-retry]');
  await page.clock.fastForward(1);
  await visible('#app [data-action=refresh]');
  assert.equal(await find('[data-read-retry]').count(),0);
  assert.equal(await find('#modal').textContent(), '');
  await click('#app .public-info [data-action=rules]');
  await visible('#modal .public-copy');
  await click('#modal [data-action=close]');
  assert.equal(await find('#modal[open], .tile, .public-chart, #timer').count(), 0);
  await click('#header a[href="#/market"]');
  await visible('#app [data-action=refresh]');
  assert.equal(await find('[data-chest]').count(), 0);

  delete state.fail;
  state.responses = snapshot(initial + 16000, 'testnet', 4);
  state.responses['/api/config'].poolState.currentRoundId = 5;
  await click('#app [data-action=refresh]');
  await find('#app [role=status]').filter({ hasText:'轮次正在同步' }).waitFor();
  assert.equal(await find('[data-chest]').count(), 0);
  state.responses = snapshot(initial + 16000, 'testnet', 4);
  await click('#app [data-action=refresh]');
  await visible('.m-grid');
  await click('[data-chest=chest_gold]');
  await visible('#modal .price-total');
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await visible('#app [data-action=refresh]');
  assert.equal(await find('#modal').textContent(), '');
  assert.equal(await find('[data-chest], #modal[open]').count(), 0);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await visible('.m-grid');
  await click('#header nav a[href="#/round"]');
  await visible('.status[data-round="4"]');
  await click('#header [data-action=network]');
  await visible('#modal[open]');
  assert.match(await find('#modal').textContent(), /TON · Testnet.*UTC\+8/s);
  state.responses = snapshot(initial + 16000, 'testnet', 0);
  await click('#modal [data-action=refresh]');
  await visible('#app [data-action=refresh]');
  assert.equal(await find('h1').textContent(), '等待开轮');
  assert.equal(await find('.tile, .public-chart, #timer').count(), 0);
});

test('URL overrides cannot activate a demo or switch a mainnet release to testnet', async t => {
  const { page, state, find, open, visible, click } = await fixture(t, 'web', 'mainnet');
  state.responses = snapshot(initial, 'testnet');
  await open('?mode=live&mode=demo&surface=mini&network=testnet#/round?mode=demo');
  await visible('#app [data-action=refresh]');
  assert.match(await find('#header [data-action=network]').textContent(), /^\s*只读\s*$/);
  assert.equal(await find('html').getAttribute('data-surface'), 'web');
  assert.equal(await find('#timer, .tile').count(), 0);
  state.responses = snapshot(initial, 'mainnet');
  await click('#app [data-action=refresh]');
  await visible('.status[data-round="2"]');
  assert.equal(await page.title(), '价格解锁\u00a0\u00a0冲关A9');
  await click('#header [data-action=network]');
  assert.match(await find('#modal').textContent(), /TON/);
  assert.doesNotMatch(await find('#modal').textContent(), /主网|mainnet/i);
  assert.deepEqual(state.reads.slice().sort(), [...endpoints, ...endpoints].sort());
});

test('an overdue read cannot keep old amounts visible or replace the retried round', { timeout:15000 }, async t => {
  const { state, page, open, visible, click, find } = await fixture(t, 'mini');
  await open('#/round');
  await click('.status');
  await visible('#modal[open]');
  const delayed = state.holdNext = Promise.withResolvers();
  state.responses = snapshot(initial + 8000, 'testnet', 3);
  await page.clock.fastForward(8000);
  const sendLate = await delayed.promise;
  // Original snapshot was one second old. Its 15 s lifetime ends before the 8 s request timeout.
  await page.clock.fastForward(6000);
  await visible('#app [data-action=refresh]');
  assert.equal(await find('#modal[open], #timer, .tile').count(), 0);
  assert.equal(await find('#modal').textContent(), '');
  await page.clock.fastForward(2000);
  state.responses = snapshot(initial + 16000, 'testnet', 4);
  await click('#app [data-action=refresh]');
  await visible('.status[data-round="4"]');
  await sendLate();
  await page.clock.fastForward(1000);
  assert.equal(await find('.status').getAttribute('data-round'), '4');
  assert.equal(await find('#timer').textContent(), '00:00:59');
});

for (const surface of ['mini','web']) {
  test(surface + ': rules work during a delayed first read, without inferred round information',async t=>{
    const {state,open,visible,find,click,close} = await fixture(t,surface);
    const held = state.holdNext = Promise.withResolvers();
    await open('#/round');
    const releaseRead = await held.promise;
    await visible('[data-pending] .fan');
    assert.equal(await find('.status,.tile,[data-round],#timer').count(),0);
    await click('.participate button');
    await visible('dialog[open] .public-copy');
    await releaseRead();
    await visible('.status[data-round="2"]');
    await visible('dialog[open] .public-copy');
    await close();
    assert.equal(await find('[data-pending]').count(),0);
    assert.equal(await find('.participate').count(),1);
    assert.deepEqual(state.reads.sort(),endpoints);
  });
}

test('read-only network and theme controls stay clear of landscape cutouts',async t=>{
  const {page,click,open,visible}=await fixture(t,'mini');
  await open('?lang=en#/round');
  await visible('#timer');
  await page.setViewportSize({width:320,height:568});
  await page.evaluate(()=>document.fonts.ready);
  await checkTicketCue(page);
  await click('.ticket-phase svg');
  await visible('dialog .round-times');
  await click('dialog [data-action=close]');
  await checkSafeHeader(page);
  await click('header [data-action=language]');
  await checkSafeHeader(page);
});

test('web: reading order and Greenpaper remain usable on short screens and desktop', async t => {
  const {page,open,click,visible,find} = await fixture(t,'web');
  await open('#/round');
  await visible('.public-figure');
  for (const lang of ['zh','en']) {
    if (lang==='en') await click('header [data-action=language]');
    for (const [width,height] of [[320,568],[375,812],[390,844],[768,1024],[1440,900]]) {
      await page.setViewportSize({width,height});
      await page.evaluate(()=>document.fonts.ready);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
      if (width === 320) {
        // Font metrics vary by OS. A wide label must fit without clipping or shrinking the controls.
        const label = find('header [data-action=network]');
        await label.evaluate(el => { el.style.fontFamily = 'monospace'; });
        await page.evaluate(() => document.fonts.ready);
        assert.deepEqual(await page.evaluate(() => {
          const header = document.querySelector('header .top').getBoundingClientRect();
          return [...document.querySelectorAll('header .tools button')].filter(button => {
            const r = button.getBoundingClientRect();
            return r.width < 44 || r.height < 44 || r.right > header.right ||
              r.bottom > header.bottom || button.scrollWidth > button.clientWidth ||
              button.scrollHeight > button.clientHeight;
          }).map(button => button.dataset.action);
        }), [], lang + ' wide font header');
        await label.evaluate(el => el.style.removeProperty('font-family'));
      }
      if(width<=760) {
        const nav=await find('header nav').boundingBox();
        const risk=await find('.entry-risk small').boundingBox();
        const button=await find('.participate .primary').boundingBox();
        assert.ok(button.y+button.height<=risk.y && risk.y+risk.height<nav.y);
        assert.ok(await find('.public-ticket .quest-facts').isHidden());
        await click('.public-ticket .round-summary');
        assert.match(await find('dialog .round-ledger').textContent(),/≈9,007,199\.25 A9.*5,103,000,000 A9/s);
        assert.ok(await find('dialog .round-ledger [title="9,007,199.254740993 A9"]').count());
        await click('dialog .sheet-head [data-action=close]');
      }
    }
  }
  await click('header [data-action=theme]');
  assert.equal(await find('header .book-link').first().getAttribute('href'),'/greenpaper/en-light/');
  await click('header .book-link');
  await visible('.paper-toc');
  assert.equal(await find('.language[open],.light[open]').count(),2);
  assert.match(await find('#scenarios h2').innerText(),/Example rewards/);
  await click('.language summary');
  await click('.light summary');
  assert.equal(await find('.paper-toc a').count(),5);
  assert.match(await page.title(),/绿皮书.*Greenpaper/);
  assert.doesNotMatch(await find('body').innerText(),/红皮书|Redpaper/i);
  for(const width of [1440,320]) {
    await page.setViewportSize({width,height:width===320?568:900});
    await click('.language summary');
    await click('.light summary');
    if (width===320) {
      for (const id of ['entry-guide','gate-guide','claim-guide']) {
        const link='.paper-questions a[href="#'+id+'"]';
        assert.ok((await find(link).boundingBox()).height>=44);
        await click(link);
        assert.equal(new URL(page.url()).hash,'#'+id);
        await visible('#'+id);
      }
    }
    await click('.paper-toc a[href="#scenarios"]');
    await visible('#scenarios h2');
    assert.match(await find('#scenarios h2').innerText(),width===320?/试算/:/Example rewards/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    await click('header a[href="#paper-toc"]');
    await click('.paper-cover-links a');
    assert.match(await find('#principal-risk').innerText(),/5%.*10%.*15%/s);
  }
  await click('header .home:visible');
  await visible('#header .book-link');
});

test('Greenpaper keeps large amounts on one line, has usable tap targets and preserves reading preferences', async t => {
  const {page,open,click,visible,find} = await fixture(t,'web');
  for (const [en,light] of [[false,false],[true,false],[false,true],[true,true]]) {
    await open('#/rules');
    await visible('.public-copy');
    if (en) await click('header [data-action=language]');
    if (light) await click('header [data-action=theme]');
    const path = '/greenpaper/' + (en ? light ? 'en-light/' : 'en/' : light ? 'light/' : '');
    for(const link of ['header .book-link','.public-copy a']) {
      assert.equal(await find(link).getAttribute('href'),path);
    }
    await click('.public-copy a');
    await visible('#token-data');
    assert.equal(await find('.language[open]').count(),+en);
    assert.equal(await find('.light[open]').count(),+light);
    assert.equal(await find('script, form, input').count(),0);
    for(const width of [320,360,375,390,440,441,768,801,940,1024,1280,1440]){
      await page.setViewportSize({width,height:840});
      const layout=await page.evaluate(async()=>{
        await document.fonts.ready;
        const amounts=[...document.querySelectorAll('#token-data dd')];
        const hours=[...document.querySelectorAll('.histogram small')];
        return [document.documentElement.scrollWidth,amounts.length,
          amounts.every(el=>{
            const range=document.createRange();
            range.selectNodeContents(el);
            return range.getClientRects().length===1 && el.scrollWidth<=el.clientWidth+1;
          }),
          [...document.querySelectorAll('.paper-toc a')].every(a=>a.offsetWidth>=44 && a.offsetHeight>=44),
          hours.length===12 && hours.every((hour,i)=>{
            const range=document.createRange();
            range.selectNodeContents(hour);
            return range.getClientRects().length===1 &&
              (!i || hours[i-1].getBoundingClientRect().right < hour.getBoundingClientRect().left);
          })];
      });
      assert.deepEqual(layout,[width,4,true,true,true],path+' at '+width);
    }
    await click('.language summary');
    await click('.light summary');
    assert.equal(await find('header .home:visible').count(),1);
    await click('header .home:visible');
    await visible('#header .book-link');
    assert.equal(await find('html').getAttribute('lang'),en?'zh-CN':'en');
    assert.equal(await find('html').getAttribute('data-theme'),light?'dark':'light');
  }
});

test('Greenpaper contents return to the beginning even with a floating desktop index',async t=>{
  const {page,open,click,find}=await fixture(t,'web');
  await open('#/round');
  await click('header .book-link');
  await find('.entry-note').waitFor();
  assert.match(await find('.entry-note').innerText(),/1–3.*等额 A9.*GRAM/);
  assert.equal(await find('#verification h2').innerText(),'链上核验');
  for(const [width,height] of [[1440,900],[844,360]]){
    await page.setViewportSize({width,height});
    await find('#scenarios').evaluate(el=>el.scrollIntoView());
    if(await page.evaluate(()=>CSS.supports('scroll-target-group: auto'))){
      await page.waitForFunction(()=>document.querySelector('.paper-toc a:target-current')?.hash==='#scenarios');
      const colors=await find('.paper-toc a').evaluateAll(links=>links.map(a=>getComputedStyle(a).color));
      assert.notEqual(colors[0],colors[3]);
    }
    await click('.bar .contents');
    const index=await find('.paper-toc').boundingBox();
    assert.ok(index.y >= (await find('.bar').boundingBox()).height && index.y+index.height <= height);
    assert.ok((await find('#bp-gates h2').boundingBox()).y < height);
  }
});

test('aborted history ignores a stale count and never invents an abort time',async t=>{
  const {state,open,click,find,close}=await fixture(t,'mini');
  const prior=state.responses['/api/rounds'][0];
  prior.state='TECHNICAL_ABORTED';
  prior.qualifiedCandles=6;
  prior.settledAt=null;
  await open('?lang=en#/round');
  assert.match(await find('.history-item').first().innerText(),/Aborted[\s\S]*N\/A/);
  assert.match(await find('.public-bars button:first-child').getAttribute('aria-label'),/Aborted/);
  await click('.public-bars button:first-child');
  assert.match(await find('.public-score').innerText(),/Aborted[\s\S]*Score not applicable[\s\S]*full refund/);
  assert.doesNotMatch(await find('#modal').innerText(),/6 \/ 12|short of target|Challenge ends/);
  assert.equal(await find('.round-times b').last().innerText(),'—');
  assert.equal(await find('.score-track').count(),0);
  await close();
  await click('.public-bars button:last-child');
  assert.match(await find('.public-score').innerText(),/Results pending/);
  assert.equal(await find('.score-track i').count(),0);
});

for(const surface of ['mini','web']){
  test(surface+': Greenpaper compares the last hour and keeps unlocked rewards separate from principal',async t=>{
    const {page,find,open,click}=await fixture(t,surface);
    const mini=surface==='mini';
    await page.setViewportSize(mini?{width:320,height:640}:{width:1280,height:800});
    await open(mini?'greenpaper/en-light/#bp-gates':'greenpaper/#bp-gates');
    await page.evaluate(()=>document.fonts.ready);
    const comparison=find('.compare summary');
    const height=async()=> (await find('.gate-example').boundingBox()).height;
    const result=async()=>{
      const hits=await find('.histogram').evaluate(chart=>{
        const baseline=chart.getBoundingClientRect().top+chart.offsetHeight*2/3;
        return [...chart.querySelectorAll('i')].map(bar=>bar.getBoundingClientRect().top<baseline-1);
      });
      const score=await find('.verdict strong:visible').innerText();
      assert.ok(score.includes(hits.filter(Boolean).length+' / 12'));
      return hits;
    };
    const initialHeight=await height(), pass=await result();
    assert.equal(pass.filter(Boolean).length,8);
    if(mini)await comparison.tap();else await comparison.press('Enter');
    assert.deepEqual(await result(),[...pass.slice(0,11),false]);
    assert.equal(await height(),initialHeight);
    await click('.language summary');
    await click('.light summary');
    assert.match(await find('.verdict strong:visible').innerText(),/7 \/ 12/);
    await click('.compare summary');
    assert.deepEqual(await result(),pass);
    const steps=find('.milestones summary');
    for(const [i,unlocked,locked] of [[0,'1,000','4,000'],[2,'5,000','0'],[1,'3,000','2,000']]){
      if(mini)await steps.nth(i).tap();else await steps.nth(i).press('Space');
      assert.deepEqual(await find('.milestones details[open] dd').allInnerTexts(),[unlocked+' A9',locked+' A9']);
      assert.equal(await find('.milestones details[open]').count(),1);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),mini?320:1280);
    }
    assert.deepEqual(await find('.ramp b').allInnerTexts(),['20%','60%','100%']);
    assert.equal(await find('.ramp b').evaluateAll(labels=>labels.every(el=>el.offsetHeight<parseFloat(getComputedStyle(el).lineHeight)+1)),true);
    assert.equal(await find('.supply-wheel g circle').count(),3);
    assert.deepEqual(await find('.allocation dd').allInnerTexts(),['10,000,000,000 A9','7,000,000,000 A9','1,200,000,000 A9','1,800,000,000 A9']);
    assert.equal(await find('.settlement li').count(),3);
    assert.equal(await page.evaluate(()=>document.querySelector('main').getAnimations({subtree:true}).length),0);
  });

  test(surface+': Greenpaper cover, guide, loss examples and return work on a small screen',async t=>{
    const {page,find,open,visible,click}=await fixture(t,surface);
    await page.setViewportSize({width:320,height:620});
    await open('?theme=light&lang=en#/round');
    await visible('.public-figure');
    assert.equal(await page.evaluate(()=>performance.getEntriesByName(location.origin+'/foil/greenpaper.webp').length),0);
    await click('.book-link');
    await visible('.paper-cover-art img');
    await find('.paper-cover-art img').evaluate(img=>img.decode());
    assert.equal(await find('html').getAttribute('lang'),'en');
    assert.equal(await find('.histogram .hit').count(),8);
    assert.equal(await find('.histogram .miss').count(),4);
    assert.equal(await find('script,form,input,iframe').count(),0);
    await click('.paper-cover-links a');
    assert.equal(new URL(page.url()).hash,'#principal-risk');
    assert.deepEqual(await find('.risk-row b').allInnerTexts(),['−5%','−10%','−15%']);
    assert.deepEqual((await find('.risk-row small').allInnerTexts()).map(s=>s.trim().split(' ').at(-1)),['95%','90%','85%']);
    await click('.risk-table a');
    assert.equal(new URL(page.url()).hash,'#scenarios');
    assert.deepEqual(await find('.paper-outcome>strong').allInnerTexts(),['5,000 A9','1,000 A9','4,000 A9','950 A9','900 A9','850 A9']);
    await click('.bar .contents');
    await click('.paper-toc [href="#token-data"]');
    await click('#token-data summary');
    await visible('#token-data .paper-details-content');
    await click('.language summary');
    await click('.light summary');
    await click('.home:visible');
    await visible('.book-link');
    assert.equal(await find('html').getAttribute('data-surface'),surface);
    assert.equal(await find('html').getAttribute('data-theme'),'dark');
  });
}

for (const surface of ['mini','web']) {
  test(surface+': terms, privacy and Greenpaper carry language and theme through navigation', async t=>{
    const {page,find,open,click,visible}=await fixture(t,surface);
    await open('?source=local#/round');
    await visible('#timer');
    await click('header [data-action=language]');
    await click('header [data-action=theme]');
    assert.equal(new URL(page.url()).searchParams.get('source'),'local');
    assert.equal(new URL(page.url()).hash,'#/round');
    await page.reload();
    await click('header [data-action=network]');
    await click('dialog [data-document=terms][href="/terms/en-light/"]');
    await visible('.policy-index');
    assert.equal(await find('h1').innerText(),'Terms of Use');
    assert.equal(await find('script,form,input').count(),0);
    assert.equal(await find('.light[open]').count(),1);
    assert.deepEqual(await find('.summary-box dd').allInnerTexts(),['5%','10%','15%']);
    const title=await find('.policy-copy').boundingBox();
    assert.ok(title.x+title.width<=(await find('.policy-art').boundingBox()).x);
    await click('.policy-index [href="#section-2"]');
    await visible('h2#section-2:target');
    assert.ok((await find('#section-2').boundingBox()).y>=(await find('.reader').boundingBox()).height-1);
    await click('.example-note a[href="/greenpaper/en-light/#scenarios"]');
    await visible('#scenarios:target');
    await page.goBack();
    await visible('h2#section-2:target');
    await click('.language summary');
    await click('.light summary');
    assert.equal(await find('h1').innerText(),'使用条款');
    await click('footer [href="/privacy.html"]');
    await visible('.privacy');
    assert.equal(await find('h1').innerText(),'隐私政策');
    assert.deepEqual(await find('.summary-box dd').allInnerTexts(),['15 分钟','7 天','30 天']);
    await click('.language summary');
    await click('footer [href="/greenpaper/en/"]');
    await visible('.paper-cover');
    await click('.home:visible');
    await visible('#timer');
    assert.equal(await find('html').getAttribute('lang'),'en');
    assert.equal(await find('html').getAttribute('data-theme'),'dark');
    await open('privacy.html#english-title');
    await visible('.language[open]');
    assert.equal(await find('h1').innerText(),'Privacy Policy');
  });
}

for (const surface of ['mini','web']) {
  test(surface + ': squad and unlock guidance stay reachable through an empty round and an outage', async t => {
    const {page, state, open, find, click, visible} = await fixture(t,surface);
    state.responses = snapshot(initial,'testnet',0);
    await open('#/round');
    await visible('#app [data-action=refresh]');
    assert.equal(await find('h1').textContent(),'等待开轮');
    assert.equal(await find('#app [data-action=refresh]').textContent(),'刷新');
    await click('#app [href="#/team"]');
    await visible('.public-squad');
    assert.match(await find('.public-squad').textContent(),/同一秒.*下一笔有效锁仓.*不补发.*冲关卡/s);
    state.fail = '/api/rounds';
    await page.reload();
    await click('#app [href="#/round"]');
    await visible('#app [data-action=refresh]');
    assert.equal(await find('#app [data-action=refresh]').textContent(),'重试');
    assert.equal(await find('#timer,.tile,.public-chart,[data-chest]').count(),0);
    await click('[data-action=language]');
    await click('#app [href="#/team"]');
    await visible('.public-squad');
    assert.match(await find('.public-squad').textContent(),/same second.*next eligible stake.*Quest Cards/s);
    await click('#app [href="#/round"]');
    await visible('#app [data-action=refresh]');
    assert.equal(await find('a[href="#/team"]').count(),1);
    await click('#header [href="#/market"]');
    await visible('#header [href="#/market"][aria-current=page]');
    await visible('#app [data-action=refresh]');
    assert.equal(await find('a[href="#/team"]').count(),0);
  });
}

test('a stale active round clears the view, rechecks promptly, backs off and resets after recovery', async t => {
  const {page,state,open,visible,find} = await fixture(t,'mini');
  await page.addInitScript(()=>{Math.random=()=>0;});
  state.responses['/api/rounds'].at(-1).chainReadAt = initial - 16000;
  await open('#/round');
  await visible('#app [data-action=refresh]');
  assert.equal(await find('.tile,#timer,[data-round]').count(),0);
  const counts = () => state.reads.length;
  assert.equal(counts(),2);
  let elapsed = 0;
  for (const wait of [1500,3500,7500,15000]) {
    const previous = counts();
    await page.clock.fastForward(wait-1);
    assert.equal(counts(),previous);
    const old = await find('#app [data-action=refresh]').elementHandle();
    elapsed += wait;
    if (wait === 15000) state.responses = snapshot(initial + Math.floor(elapsed/1000)*1000,'testnet',3);
    await page.clock.fastForward(1);
    await old.waitForElementState('hidden');
    assert.equal(counts(),previous+2);
  }
  await visible('.status[data-round="3"]');
  state.responses['/api/rounds'].at(-1).chainReadStale = true;
  await page.clock.fastForward(8000);
  await visible('#app [data-action=refresh]');
  assert.equal(await find('.tile,#timer,[data-round]').count(),0);
  state.responses = snapshot(initial+elapsed+9500,'testnet',4);
  await page.clock.fastForward(1500);
  await visible('.status[data-round="4"]');
});

test('Escape returns to the rules trigger after a round refresh replaces the ticket', async t => {
  const {page,state,open,visible,find} = await fixture(t,'web');
  await open('#/round');
  await visible('.status[data-round="2"]');
  for (const [section,id] of [['.participate',3],['.quest-heading',4]]) {
    const trigger = section + ' [data-action=rules]';
    await find(trigger).press('Enter');
    await visible('#modal .public-copy');
    state.responses = snapshot(initial+8000*(id-2),'testnet',id);
    await page.clock.fastForward(8000);
    await visible('.status[data-round="' + id + '"]');
    await page.keyboard.press('Escape');
    await find('#modal').waitFor({state:'hidden'});
    await visible(trigger + ':focus');
  }
});

test('verified fast timings stay distinct from standard rules and never follow an old round', async t => {
  const {page,state,open,visible,find,click,close} = await fixture(t,'mini');
  const fast = (ms,id) => {
    const s = snapshot(ms,'testnet',id);
    Object.assign(s['/api/config'],{stakeDurationSeconds:120,earlyWindowSeconds:30,vestingSeconds:600});
    s['/api/rounds'].at(-1).earlyWindowSeconds = 30;
    s['/api/rounds'].at(-1).unlock.vestingSeconds = 600;
    return s;
  };
  state.responses = fast(initial,2);
  await open('#/round');
  await visible('#timer');
  await click('.participate [data-action=rules]');
  assert.match(await find('#modal .test-periods').innerText(),/第 2 轮.*锁仓 2 分钟.*冲价 1 分钟.*30 秒.*10 分钟/s);
  assert.match(await find('#modal').textContent(),/正式规则.*6 小时.*14 天/s);
  state.responses = fast(initial+8000,3);
  state.responses['/api/rounds'].at(-1).unlock.vestingSeconds = 601;
  await page.clock.fastForward(8000);
  await visible('.status[data-round="3"]');
  assert.match(await find('#modal .test-periods').innerText(),/待确认/);
  assert.doesNotMatch(await find('#modal .test-periods').innerText(),/第 2 轮|10 分钟/);
  await close();
  await click('[data-action=language]');
  await click('#header [href="#/rewards"]');
  await visible('.claim-guide');
  state.responses = fast(initial+16000,4);
  await page.clock.fastForward(8000);
  await find('.claim-guide .test-periods').filter({hasText:'Round 4'}).waitFor();
  assert.match(await find('.claim-guide .test-periods').innerText(),/30 s.*10 min/s);
  assert.equal(await find('.unlock-split').textContent(),'20%80%');
});

for (const surface of ['mini','web']) {
  test(surface + ': direct squad is static through reconnect and background, then reads once on exit', async t=>{
    const {page,state,open,find,visible,click} = await fixture(t,surface);
    const assets = [];
    page.on('request',r=>assets.push(new URL(r.url()).pathname));
    await open(surface==='mini'?'#/team':'#/squad?from=quest#rules');
    await visible('.public-squad');
    const squad = await find('.public-squad').elementHandle();
    await page.evaluate(()=>{
      for (const hidden of [true,false]) {
        Object.defineProperty(document,'hidden',{value:hidden,configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
      }
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
    });
    await page.clock.fastForward(30000);
    assert.equal(await squad.evaluate(node=>node.isConnected),true);
    assert.deepEqual(state.reads,[]);
    assert.equal(assets.some(path=>path.startsWith('/foil/round.') || path.startsWith('/foil/crystal.')),false);
    state.responses = snapshot(initial+30000,'testnet',3);
    await click('#app [href="#/round"]');
    await visible('.status[data-round="3"]');
    await visible('.participate .fan');
    assert.deepEqual(state.reads.slice().sort(),endpoints);
    assert.equal(assets.filter(path=>path==='/foil/crystal.webp').length,1);
    assert.match(await find('.participate .fan .emblem').first().evaluate(el=>getComputedStyle(el).backgroundImage),/crystal\.webp/);
    await page.goBack();
    await visible('.public-squad');
    await page.clock.fastForward(9000);
    assert.equal(state.reads.length,2);
    state.responses = snapshot(initial+39000,'testnet',4);
    const held = state.holdNext = Promise.withResolvers();
    await page.goForward();
    const finish = await held.promise;
    await visible('[data-pending] .fan');
    assert.equal(await find('[data-round]').count(),0);
    await finish();
    await visible('.status[data-round="4"]');
    assert.equal(state.reads.length,4);
  });
}

test('squad cancels a slow round and manual source checks neither replace the page nor start polling',async t=>{
  const {page,state,open,find,visible,click,close} = await fixture(t,'mini');
  const held = state.holdNext = Promise.withResolvers();
  await open('#/round');
  const late = await held.promise;
  await click('a[href="#/team"]');
  await visible('.public-squad');
  const squad = await find('.public-squad').elementHandle();
  await late();
  await page.clock.fastForward(16000);
  assert.equal(state.reads.length,2);
  state.fail = '/api/rounds';
  await click('header [data-action=network]');
  await find('#modal [data-read]').filter({hasText:'待确认'}).waitFor();
  delete state.fail;
  state.responses = snapshot(initial+16000,'testnet',3);
  await click('#modal [data-action=refresh]');
  await find('#modal [data-read]').filter({hasText:/\d{2}:\d{2}:\d{2} UTC/}).waitFor();
  await close();
  await page.clock.fastForward(16000);
  assert.equal(state.reads.length,6);
  assert.equal(await squad.evaluate(node=>node.isConnected),true);
  state.responses = snapshot(initial+32000,'testnet',4);
  await click('header [href="#/market"]');
  await visible('.m-grid');
  assert.equal(state.reads.length,8);
});

test('leaving squad during a manual read keeps just one refresh deadline',async t=>{
  const {page,state,open,click,visible,close} = await fixture(t,'web');
  await open('#/round');
  await visible('.status[data-round="2"]');
  await click('a[href="#/team"]');
  await page.clock.fastForward(2000);
  await click('header [data-action=network]');
  const held = state.holdNext = Promise.withResolvers();
  state.responses = snapshot(initial+2000,'testnet',3);
  await click('#modal [data-action=refresh]');
  const finish = await held.promise;
  await close();
  await click('#app [href="#/round"]');
  await finish();
  await visible('.status[data-round="3"]');
  state.responses = snapshot(initial+10000,'testnet',4);
  await page.clock.fastForward(6000);
  await page.evaluate(()=>document.fonts.ready);
  assert.equal(state.reads.length,4);
  await page.clock.fastForward(2000);
  await visible('.status[data-round="4"]');
  assert.equal(state.reads.length,6);
});

for (const surface of ['mini','web']) {
  test(surface+': early abort has a timestamp and no score, a genuine zero still misses by eight', async t => {
    const {page,state,open,find,click,close}=await fixture(t,surface);
    const now=initial/1000;
    const opened=now-3600;
    state.responses['/api/rounds'][1]={
      ...mapV15RoundDetail(2,{status:4,qualifiedCandles:0,settledAt:opened+600,
        stakeOpenAt:opened,stakeCloseAt:opened+86400,totalStakeRaw:'100000000000'},[],now),
      chainReadAt:initial,chainReadStale:false,
    };
    Object.assign(state.responses['/api/rounds'][0],{state:'FAILED_PERMANENT',qualifiedCandles:0});
    await open('#/round');
    for(const en of [false,true]) {
      if(en) await click('[data-action=language]');
      const figure=await find('.public-figure').innerText();
      assert.match(figure,en ? /Aborted[\s\S]*full refund/ : /技术中止[\s\S]*有效本金可申请全额退回/);
      assert.doesNotMatch(figure,/12|待确认|pending/i);
      assert.equal(await find('.public-bars button:last-child b').innerText(),'—');
      await click('.public-figure');
      const report=await find('#modal').innerText();
      assert.match(report,en ? /Score not applicable[\s\S]*full refund/ : /达标成绩不适用[\s\S]*有效本金可申请全额退回/);
      assert.doesNotMatch(report,/\/ 12|距门槛|short of target|锁仓结束|冲价结束|Staking closes|Challenge ends/);
      assert.equal(await find('.round-times b').count(),2);
      assert.equal(await find('.round-times b').last().innerText(),
        new Date((opened+600+28800)*1000).toISOString().slice(0,19).replace('T',' '));
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      await close();
      await click('.public-bars button:first-child');
      assert.match(await find('.public-score').innerText(),en ? /0 \/ 12[\s\S]*8 short of target/ : /0 \/ 12[\s\S]*差 8 段/);
      assert.equal(await find('.score-track i').count(),1);
      await close();
    }
  });
}

test('mainnet preparation and rules state the round-open six-hour boundary and mixed tiers in both languages', async t => {
  const { state, find, open, visible, click } = await fixture(t, 'web', 'mainnet');
  state.fail = '/api/config';
  await open('#/round');
  await visible('.prep-facts');
  assert.match(await find('.prep-facts').innerText(), /开轮后不足 6 小时入账损失 5%[\s\S]*刚好满 6 小时及之后入账损失 10%[\s\S]*锁仓期内提前解押损失 15%/);
  await click('.locale');
  assert.match(await find('.prep-facts').innerText(), /Principal credited less than 6 hours after the round opens loses 5%[\s\S]*credited at hour 6 or later loses 10%[\s\S]*Early exit during staking loses 15%\./i);
  await click('#app .public-info [data-action=rules]');
  await visible('#modal .public-copy');
  assert.deepEqual(await find('#modal .loss-guide strong').allTextContents(),['5%','10%','15%']);
  await click('#modal .loss-timing summary');
  const rules = await find('#modal').innerText();
  assert.match(rules, /If the round fails, count from the moment it opened\. Deposits credited before hour 6 lose 5%\. At exactly hour 6 or later, they lose 10%\. If a stake spans both periods, each part is calculated separately\./i);
  assert.match(rules, /Credited before hour 6[\s\S]*Credited at hour 6 or later/);
  await click('#modal [data-action=close]');
  await click('.locale');
  await click('#app .public-info [data-action=rules]');
  await visible('#modal .public-copy');
  assert.deepEqual(await find('#modal .loss-guide strong').allTextContents(),['5%','10%','15%']);
  await click('#modal .loss-timing summary');
  const zh = await find('#modal').innerText();
  assert.match(zh, /未通关时，按每笔本金的到账时间计算损失。[\s\S]*分两段到账怎么算？[\s\S]*每段单独算。开轮后不足 6 小时到账的部分扣 5%，满 6 小时起到账的部分扣 10%。/);
  assert.match(zh, /开轮后不足 6 小时入账[\s\S]*开轮满 6 小时起入账/);
});

test('legacy language, theme and query state survive the sandbox target and back navigation', async t => {
  const { page, find, open, visible, click } = await fixture(t, 'web', 'testnet');
  await open('?lang=en&theme=light#/leaderboard?ref=abc');
  await find('h1').filter({ hasText: 'Squad' }).waitFor();
  let url = new URL(page.url());
  assert.equal(url.search, '?lang=en&theme=light');
  assert.equal(url.hash, '#/leaderboard?ref=abc');
  assert.equal(await find('html').getAttribute('lang'), 'en');
  assert.equal(await find('html').getAttribute('data-theme'), 'light');
  await click('.locale');
  url = new URL(page.url());
  assert.equal(url.searchParams.get('lang'), 'zh');
  assert.equal(url.searchParams.get('theme'), 'light');
  assert.equal(url.hash, '#/leaderboard?ref=abc');
  await click('#header nav a[href="#/market"]');
  await page.waitForFunction(() => location.hash.startsWith('#/market'));
  await page.goBack();
  await page.waitForFunction(() => location.hash === '#/leaderboard?ref=abc');
  await find('h1').filter({ hasText: '战队' }).waitFor();
  url = new URL(page.url());
  assert.equal(url.search, '?lang=zh&theme=light');
  assert.equal(await find('html').getAttribute('data-theme'), 'light');
});

test('503 on initial public GET retries at 1.5/3.5/7.5s, jitters, recovers and resets',async t=>{
  const {page,state,open,visible,find}=await fixture(t,'web','mainnet');
  await page.addInitScript(()=>{Math.random=()=>0.5;});
  state.fail='/api/rounds';
  await open('#/round');
  const retry='#app [data-action=refresh]';
  await visible(retry);
  assert.match(await find('h1').textContent(),/正在同步链上数据，请稍候/);
  let elapsed=0;
  for (const delay of [1500,3500,7500,22500]) {
    const before=state.reads.length;
    const button=await find(retry).elementHandle();
    await page.clock.fastForward(delay-1);
    assert.equal(state.reads.length,before);
    elapsed+=delay;
    if (delay===22500) {
      delete state.fail;
      state.responses=snapshot(initial+elapsed,'mainnet',3);
    }
    await page.clock.fastForward(1);
    await button.waitForElementState('hidden');
    assert.deepEqual(state.reads.slice(before).sort(),endpoints);
  }
  await visible('.status[data-round="3"]');
  state.fail='/api/config';
  await page.clock.fastForward(8000);
  await visible('[data-read-retry]');
  assert.equal(await find('.status[data-round="3"]').count(),1);
  delete state.fail;
  // Public round timestamps are integer seconds, even on a half-second retry.
  state.responses=snapshot(initial+elapsed+9000,'mainnet',4);
  await page.clock.fastForward(1500);
  await visible('.status[data-round="4"]');
  assert.equal(await find('[data-read-retry]').count(),0);
});

for (const [surface,launch,code] of [['mini',true,429],['web',false,503]]) {
  test(surface+': partial public cooldown survives cancelling the other read',async t=>{
    const {page,state,open,visible,find}=await fixture(t,surface,'mainnet');
    if (!launch) {
      await open('#/round');
      await visible('#timer');
    }
    const held=state.holdNext=Promise.withResolvers();
    state.fail='/api/config';
    state.retryAfter='20';
    state.status=code;
    const received=page.waitForResponse(r=>r.url().endsWith('/api/config') && r.status()===code);
    if (launch) await open('#/round');
    else await page.clock.fastForward(8000);
    const finish=await held.promise;
    await (await received).finished();
    const count=launch ? 2 : 4;
    assert.equal(state.reads.length,count);
    const toggle=hidden=>page.evaluate(hidden=>{
      Object.defineProperty(document,'hidden',{configurable:true,value:hidden});
      document.dispatchEvent(new Event('visibilitychange'));
    },hidden);
    await page.clock.fastForward(1200);
    await toggle(true);
    await finish();
    delete state.fail;
    await page.clock.fastForward(8800);
    await toggle(false);
    state.responses=snapshot(initial+(launch?0:8000)+20000,'mainnet',3);
    await page.clock.fastForward(9999);
    await visible('#app [data-action=refresh]');
    assert.equal(state.reads.length,count,'no early pair');
    assert.equal(await find('#timer').count(),0);
    await page.clock.fastForward(1);
    await visible('.status[data-round="3"]');
    assert.equal(state.reads.length,count+2);
  });
}

test('429 survives manual retry, background and foreground, with no hidden public polling',async t=>{
  const {page,state,open,visible,click,find}=await fixture(t,'mini','mainnet');
  state.fail='/api/config';
  state.retryAfter='20';
  await open('#/market');
  const retry='#app [data-action=refresh]';
  await visible(retry);
  await click(retry);
  const toggle=hidden=>page.evaluate(hidden=>{
    Object.defineProperty(document,'hidden',{configurable:true,value:hidden});
    document.dispatchEvent(new Event('visibilitychange'));
  },hidden);
  await toggle(true);
  await page.clock.fastForward(10000);
  await toggle(false);
  await page.clock.fastForward(9999);
  assert.equal(state.reads.length,2);
  delete state.fail;
  state.responses=snapshot(initial+20000,'mainnet',2);
  await page.clock.fastForward(1);
  await visible('.m-grid');
  assert.equal(state.reads.length,4);
  state.fail='/api/rounds';
  delete state.retryAfter;
  await page.clock.fastForward(8000);
  await visible('[data-read-retry]');
  assert.equal(await find('[data-chest]').count(),6);
  await toggle(true);
  await page.clock.fastForward(60000);
  assert.equal(state.reads.length,6);
  delete state.fail;
  state.responses=snapshot(initial+88000,'mainnet',3);
  await toggle(false);
  await visible('.m-grid');
  assert.equal(state.reads.length,8);
});

test('unopened mainnet round never keeps the last catalog beyond its 60s sync deadline',async t=>{
  const {page,state,open,visible,find}=await fixture(t,'mini','mainnet');
  state.responses=snapshot(initial,'mainnet',0);
  await open('#/market');
  await visible('.m-grid');
  state.fail='/api/config';
  state.retryAfter='45';
  await page.clock.fastForward(30000);
  await visible('[data-read-retry]');
  await page.clock.fastForward(29999);
  assert.equal(await find('[data-chest]').count(),6);
  await page.clock.fastForward(1);
  await visible('#app [data-action=refresh]');
  assert.equal(await find('[data-chest],[data-read-retry]').count(),0);
  assert.equal(state.reads.length,4);
  delete state.fail;
  state.responses=snapshot(initial+75000,'mainnet',0);
  await page.clock.fastForward(15000);
  await visible('.m-grid');
  assert.equal(state.reads.length,6);
});

test('the countdown wakes only on the quest and returns at the correct server second', async t=>{
  const {page,find,click,visible,open}=await fixture(t,'web');
  await open('#/market');
  await visible('.m-grid');
  await page.evaluate(()=>{
    const get=document.getElementById.bind(document);
    window.clockReads=0;
    document.getElementById=id=>{
      if (id==='timer') window.clockReads++;
      return get(id);
    };
  });
  await page.clock.runFor(3000);
  assert.equal(await page.evaluate(()=>window.clockReads),0);
  await click('header nav a[href="#/round"]');
  await visible('#timer');
  assert.equal(await find('#timer').textContent(),'00:00:57');
  await page.clock.runFor(2000);
  assert.equal(await find('#timer').textContent(),'00:00:55');
  await click('header nav a[href="#/market"]');
  await visible('.m-grid');
  const reads=await page.evaluate(()=>window.clockReads);
  await page.clock.runFor(2000);
  assert.equal(await page.evaluate(()=>window.clockReads),reads);
});
