import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import { release, releaseWorker } from './release.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.A9_PLAYWRIGHT_MODULE || '../../.github/ci-tools/node_modules/playwright');

const FIRST_USER_BASE = '2,874,743.326488706 A9';
const FIRST_TEAM_BASE = '492,813.141683778 A9';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const FORBIDDEN_MAINNET_TEXT = [
  /700,000,000\s*A9/i,
  /120,000,000\s*A9/i,
  /700000000/,
  /120000000/,
  /最低开轮额度/,
  /minimum round budget/i,
  /一次性向轮次合约/,
  /funds the round contract once/i,
  /v17\.4 C 本地演示/,
  /v17\.4 C local demo/i,
  /v17\.4 C 待验收/,
  /v17\.4 C is pending review/i,
  /以下为拟定规则/,
  /These are proposed rules/i,
  /C 版待验收/,
  /C · Pending/,
  /红皮书/,
  /Redpaper/i,
];

const REQUIRED_MAINNET_DOC_PHRASES = {
  zh: [
    '2,435 个名额',
    '2,435 个基础预算名额',
    '实际结算轮数可能超过 2,435 轮',
    '空轮和中止不占名额',
    '无论通关与否',
    '未划拨余额除以剩余名额',
    '按当轮用户可分配额占当轮用户奖金预算的比例计提团队份额',
    '本轮用户可分配额 ÷ 本轮用户奖金预算',
    '未释放的团队余额自动结转至后续轮次',
    '合约计提额不代表团队钱包已实际到账',
    '名额用完后只分滚存',
    '用户池未划拨余额和用户滚存同时归零',
    '终局后旧票仍可按原规则领取',
    '若本轮进入终局则全部销毁',
    '仅作为满池示例',
    FIRST_USER_BASE,
    FIRST_TEAM_BASE,
    '低参与示例',
    '85.714285714 A9',
    '492,727.427398064 A9',
    '不代表注资已批准或已发生',
    '不构成收益承诺',
    '未解锁奖金不能折价急提',
    '锁仓期内仍可提前解押',
    '锁仓另附 0.30 GRAM',
    '附款下限为 0.22 GRAM',
    '提前解押为 0.34 GRAM',
    '有存储欠费时，两项下限都可能提高',
    '从附款中扣除退回款，钱包发起费另计',
  ],
  en: [
    '2,435 slots',
    '2,435 base budget slots',
    'actual settled rounds may exceed 2,435',
    'Empty and aborted rounds use no slot',
    'pass or fail',
    'divides its unallocated balance by the remaining slots',
    'accrues a proportional team share rounded down to the smallest A9 unit',
    'round user distributable amount ÷ round user reward budget',
    'unreleased team balance carries forward to later rounds',
    'Accrued contract shares are not proof of wallet receipt',
    'only carryover funds further rounds',
    'both the unallocated user balance and user carryover are zero after settlement',
    'Earlier tickets remain claimable under their original rules',
    'all team carryover burns',
    'Illustrative full-pool example only',
    FIRST_USER_BASE,
    FIRST_TEAM_BASE,
    'Low-participation example',
    '85.714285714 A9',
    '492,727.427398064 A9',
    'does not imply funding is approved or completed',
    'nor does it promise any return',
    'cannot be withdrawn early at a discount',
    'still exit during the staking window',
    'Attach 0.30 GRAM to stake',
    '0.22 GRAM for a standard claim or refund',
    '0.34 GRAM for early exit',
    'Outstanding storage fees can raise either minimum',
    'Subtract returned funds',
    'Wallet sending fees apply separately',
  ],
};

test('mainnet mini and web publish v17.4 C rules without legacy v17.3 budgets or review watermarks while preserving testnet v17.3', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-mainnet-disclosure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const surface of ['mini', 'web']) {
    const mainDir = join(dir, 'mainnet-' + surface);
    const testDir = join(dir, 'testnet-' + surface);
    await release({ out: mainDir, network: 'mainnet', surface });
    await release({ out: testDir, network: 'testnet', surface });

    const mainPaper = await readFile(join(mainDir, 'greenpaper/index.html'), 'utf8');
    const mainPaperEn = await readFile(join(mainDir, 'greenpaper/en/index.html'), 'utf8');
    const mainTerms = await readFile(join(mainDir, 'terms.html'), 'utf8');
    const mainPrivacy = await readFile(join(mainDir, 'privacy.html'), 'utf8');
    const mainIndex = await readFile(join(mainDir, 'index.html'), 'utf8');

    for (const [doc, html] of [
      ['greenpaper', mainPaper],
      ['terms', mainTerms],
      ['privacy', mainPrivacy],
      ['index', mainIndex],
    ]) {
      for (const pattern of FORBIDDEN_MAINNET_TEXT) {
        assert.doesNotMatch(html, pattern, `${surface}/${doc} must not match ${pattern}`);
      }
    }

    // Mainnet greenpaper & terms must include all verified C disclosures and retain legitimate constants.
    for (const [doc, html] of [['greenpaper', mainPaper], ['terms', mainTerms]]) {
      const stripped = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      for (const phrase of [...REQUIRED_MAINNET_DOC_PHRASES.zh, ...REQUIRED_MAINNET_DOC_PHRASES.en]) {
        assert.ok(stripped.includes(phrase), `${surface}/${doc} missing "${phrase}"`);
      }
      assert.ok(stripped.includes('7,000,000,000 A9'), `${surface}/${doc} keeps user pool cap`);
      assert.ok(stripped.includes('1,200,000,000 A9'), `${surface}/${doc} keeps team pool cap`);
    }
    // Failure refund wording: origin is the round opening, the credit time decides
    // the tier, exactly 6h is late, and early/late portions on one ticket split.
    const paperText = mainPaper.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const paperEnText = mainPaperEn.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    for (const text of [paperText, paperEnText]) {
      assert.doesNotMatch(text, /v\d+\.\d+|主网|mainnet|A9_CARD_V\d+|batch_\d+/i, `${surface}/no developer labels in the greenpaper`);
    }
    const termsText = mainTerms.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.match(termsText, /按每笔本金在开轮后的入账时间分档：\s*不足\s*6\s*小时\s*入账的部分损失本金的\s*5%\s*，\s*刚好满\s*6\s*小时\s*及之后入账的部分损失\s*10%\s*。\s*同一凭证跨两段入账的，按各段金额分别计算。/, `${surface}/terms tier wording`);
    assert.match(termsText, /each deposit is tiered by when it was credited after the round opened: a deposit credited less than\s*6\s*hours\s*after opening loses\s*5%\s*of principal, and a deposit credited at hour\s*6\s*or later \(including exactly at hour 6\) loses\s*10%\s*\. If one ticket has deposits in both tiers, each portion is calculated separately\./i, `${surface}/terms tier wording (en)`);
    assert.match(termsText, /Failed · Credited before hour 6 5% 未通关 · 开轮满 6 小时 起入账 Failed · Credited at hour 6 or later 10%/, `${surface}/terms summary labels`);
    assert.match(paperText, /从开轮开始算，看每笔本金何时入账。不到 6 小时算早段，刚好满 6 小时及以后算晚段。/, `${surface}/greenpaper tier wording`);
    assert.match(paperText, /没过关 · 早段 95 5 没过关 · 晚段 90 10 没过关 · 早 40 \+ 晚 60 92 8 锁仓期提前退出 85 15 技术中止 · 未退出有效本金 100 0/, `${surface}/greenpaper tier table`);
    assert.match(paperText, /40×95% \+ 60×90% = 38 \+ 54 = 92/, `${surface}/greenpaper mixed example`);
    assert.match(paperEnText, /Count from the start of the round\. A deposit credited before hour 6 is early\. Exactly 6 hours or later is late\./, `${surface}/greenpaper tier wording (en)`);
    assert.match(paperEnText, /Miss · early 95 5 Miss · late 90 10 Miss · 40 early \+ 60 late 92 8 Exit during staking 85 15 Abort · active eligible stake 100 0/, `${surface}/greenpaper tier table (en)`);
    assert.match(paperEnText, /40 early \+ 60 late gives 40×95% \+ 60×90% = 38 \+ 54 = 92/, `${surface}/greenpaper mixed example (en)`);
    assert.doesNotMatch(mainPaper + mainTerms, /锁仓后 6 小时内入账|开轮不足 6 小时|前 6 小时锁仓损失|Credited in the first 6 hours|stakes credited in the first 6 hours lose|stakes credited at or after hour/, `${surface}/old tier wording removed`);
    assert.ok(mainPaper.includes('10,000,000,000 A9'), `${surface}/greenpaper keeps initial supply`);
    assert.ok(mainPaper.includes('1,000 A9') && mainPaper.includes('5,000 A9'), `${surface}/greenpaper keeps example numbers`);
    assert.ok(mainPrivacy.includes('15 分钟') && mainPrivacy.includes('15 minutes'), `${surface}/privacy keeps cookie terms`);
    assert.match(mainIndex, /connect-src 'self'/);

    // Testnet exports preserve shared v17.3 compatibility copy.
    const testPaper = await readFile(join(testDir, 'greenpaper/index.html'), 'utf8');
    const testTerms = await readFile(join(testDir, 'terms.html'), 'utf8');
    assert.match(testPaper, /700,000,000 A9/);
    assert.match(testPaper, /120,000,000 A9/);
    assert.match(testTerms, /最低开轮额度/);
    assert.doesNotMatch(testPaper + testTerms, /2,874,743\.326488706|492,813\.141683778/);
  }
});

test('browser verifies mainnet mini and web greenpaper, terms, privacy across zh/en, dark/light, mobile/desktop with zero off-origin requests', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-mainnet-disclosure-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const browser = await chromium.launch({ executablePath: process.env.A9_CHROMIUM_EXECUTABLE });
  t.after(() => browser.close());

  for (const surface of ['mini', 'web']) {
    const out = join(dir, 'mainnet-' + surface);
    await release({ out, network: 'mainnet', surface });
    const workerCode = releaseWorker('mainnet', surface);
    const { default: handler } = await import('data:text/javascript;base64,' + Buffer.from(workerCode).toString('base64'));

    const server = createServer(async (req, res) => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const request = new Request(origin + req.url, { method: req.method, headers: req.headers });
      const env = {
        ASSETS: {
          async fetch(assetReq) {
            let p = new URL(assetReq.url).pathname;
            if (p === '/') p = '/index.html';
            else if (p.startsWith('/greenpaper/') && p.endsWith('/')) p += 'index.html';
            else if (p === '/terms' || p === '/privacy') p = p + '.html';
            try {
              const body = await readFile(join(out, p.slice(1)));
              return new Response(body, { status: 200, headers: { 'content-type': MIME[extname(p)] || 'application/octet-stream' } });
            } catch {
              return new Response('not found', { status: 404 });
            }
          },
        },
      };
      const response = await handler.fetch(request, env);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;

    for (const width of [360, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 840 }, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', e => errors.push('pageerror:' + e.message));
      page.on('console', msg => { if (msg.type() === 'error') errors.push('console:' + msg.text()); });
      page.on('request', req => {
        const u = req.url();
        if (!u.startsWith(base + '/') && !u.startsWith('data:')) errors.push('off-origin:' + u);
      });

      const routes = [
        ['/greenpaper/', 'zh', false],
        ['/greenpaper/en/', 'en', false],
        ['/greenpaper/light/', 'zh', true],
        ['/greenpaper/en-light/', 'en', true],
        ['/terms.html', 'zh', false],
        ['/terms/en/', 'en', false],
        ['/terms/en-light/', 'en', true],
        ['/privacy.html', 'zh', false],
        ['/privacy/en-light/', 'en', true],
      ];

      for (const [path, lang, isLight] of routes) {
        const resp = await page.goto(base + path, { waitUntil: 'load' });
        assert.equal(resp.status(), 200, `${surface} ${width} ${path}`);
        assert.match(resp.headers()['content-security-policy'] || '', /connect-src 'self'/);
        await page.locator('details.paper-details').evaluateAll(nodes => nodes.forEach(d => { d.open = true; }));
        const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
        const light = path.startsWith('/greenpaper') ? await page.locator('html').evaluate(el=>el.classList.contains('light'))
          : await page.locator('details.light').evaluate(d => d.open);
        assert.equal(light, isLight, `${surface} ${path} light`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${surface} ${width} ${path} overflow`);
        for (const pattern of FORBIDDEN_MAINNET_TEXT) {
          assert.doesNotMatch(text, pattern, `${surface} ${width} ${path} visible text matches ${pattern}`);
        }
        if (path.startsWith('/greenpaper') || path.startsWith('/terms')) {
          for (const phrase of REQUIRED_MAINNET_DOC_PHRASES[lang]) {
            assert.ok(text.includes(phrase), `${surface} ${width} ${path} missing visible "${phrase}"`);
          }
        }
      }

      // Verify safe return link to home preserves query parameters cleanly.
      await page.goto(base + '/greenpaper/en-light/', { waitUntil: 'load' });
      const homeHref = await page.locator('header nav a:first-child').getAttribute('href');
      assert.equal(homeHref, '/?lang=en&theme=light');

      assert.deepEqual(errors, [], `${surface} ${width} unexpected errors: ${errors.join('; ')}`);
      await page.close();
    }
  }
});
