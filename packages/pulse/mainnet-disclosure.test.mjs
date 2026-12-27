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
    '基础预算共 2,435 份',
    '实际结算轮数可能超过 2,435 轮',
    '正常结算就用一份，过不过关都算',
    '无人锁仓或中止不占份数',
    '预留的预算和以前留下的钱各回原处，不再销毁',
    '还没安排到各轮的余额 ÷ 剩余份数',
    '用户本轮基础金额加上以前留下的奖励，就是本轮奖金预算',
    '团队份额 =（本轮团队基础金额 + 团队以前留下的钱）× 大家能分的奖金 ÷ 本轮奖金预算',
    '舍去不足 0.000000001 A9 的零头，没分的留给以后',
    '算出份额不代表已经到账，要另查团队钱包',
    '份数用完后，只能分以前留下的奖励',
    '还没安排到各轮的钱和历轮留下的钱都为零，才结束',
    '旧凭证仍可按原规则领取',
    '用户奖金预算销毁一半，其余留给下轮',
    '团队本轮基础金额全部销毁',
    '团队以前留下的钱通常销毁一半，若这次结算后整个计划结束，则全部销毁',
    '按 0.000000001 A9 向上取整',
    '假设两边都存到上限，各除以 2,435 并舍去零头',
    FIRST_USER_BASE,
    FIRST_TEAM_BASE,
    '若大家只锁了 100 A9 并过关，按 5 倍上限共分 500 A9',
    '85.714285714 A9',
    '492,727.427398064 A9',
    '不代表资金已获批或已存入，也不保证收益',
    '个人按本金占比分，舍去零头后可能为零',
    '未解锁的奖金即使少拿一些也不能提前领',
    '锁仓期内仍可提前退出',
    '锁仓另附 0.30 GRAM',
    '领取或退本至少附 0.22 GRAM',
    '提前退出至少附 0.34 GRAM',
    '欠存储费时，这两项最低金额都可能提高',
    '实付要减去退回款，再加钱包发起费',
  ],
  en: [
    '2,435 base budgets',
    'actual settled rounds may exceed 2,435',
    'Empty or stopped rounds use none',
    'Both the reserved budget and prior savings go back where they came from. Nothing extra burns',
    'with A9 still locked uses one, pass or fail',
    'divide funds not yet assigned to rounds by the remaining count',
    'Add saved user rewards to the user base to get this round’s bonus budget',
    'Team share = (team base + prior team savings) × bonus available to users ÷ bonus budget',
    'Round down to 0.000000001 A9. Save the rest for later rounds',
    'Check the team wallet separately to confirm receipt',
    'rounds use only saved rewards',
    'both unused user funds and savings from earlier rounds are zero after settlement',
    'Earlier tickets remain claimable under their original rules',
    'half the user budget burns. Save the rest for the next round',
    'The full team base burns, plus half of prior team savings',
    'If this settlement ends the program, all prior team savings burn',
    'Round each half burned up to 0.000000001 A9',
    'If both sides are fully funded, divide each by 2,435 and round down',
    FIRST_USER_BASE,
    FIRST_TEAM_BASE,
    'suppose users lock just 100 A9 and pass. The 5× cap limits the total bonus to 500 A9',
    '85.714285714 A9',
    '492,727.427398064 A9',
    'does not imply funding is approved or completed, nor does it promise any return',
    'Your share depends on your stake and may round down to zero',
    'cannot take locked rewards early, even for a smaller amount',
    'still exit during the staking window',
    'Attach 0.30 GRAM to lock A9',
    'at least 0.22 GRAM to claim or get a refund',
    'at least 0.34 GRAM to exit early',
    'Unpaid storage fees can raise either minimum',
    'Subtract returned funds and add wallet sending fees',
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
      ['greenpaper/en', mainPaperEn],
      ['terms', mainTerms],
      ['privacy', mainPrivacy],
      ['index', mainIndex],
    ]) {
      for (const pattern of FORBIDDEN_MAINNET_TEXT) {
        assert.doesNotMatch(html, pattern, `${surface}/${doc} must not match ${pattern}`);
      }
    }

    // Mainnet greenpaper & terms must include all verified C disclosures and retain legitimate constants.
    const {zh, en} = REQUIRED_MAINNET_DOC_PHRASES;
    for (const [doc, html, required] of [['greenpaper', mainPaper, zh], ['greenpaper/en', mainPaperEn, en], ['terms', mainTerms, [...zh, ...en]]]) {
      const stripped = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      assert.doesNotMatch(stripped, /划拨|结转|指纹|滚存|计提|fingerprint|unallocated|carryover/i);
      if (doc !== 'terms') assert.ok(!stripped.includes(doc === 'greenpaper' ? en[0] : zh[0]), 'Ship only this edition’s disclosures');
      for (const phrase of required) {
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
