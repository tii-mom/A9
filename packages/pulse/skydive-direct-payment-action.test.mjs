import {friendlyWallet} from './transactions/client.js';
// Mocked Web contract only. All API replies and the wallet are synthetic.
// This exercises the browser gate in transactions/experience.js, with no
// backend, real proof, signature, broadcast or evidence of funds safety.
import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {CHEST_MALL_CATALOG} from '../../backend/src/chest-engine.mjs';
import {buildV15ConfigPayload} from '../../backend/src/v15-indexer.mjs';
import {transactions} from './transactions.mjs';

const {chromium} = createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
// The Web client checks these origins. They are offline interception keys only.
const web = 'https://a9.lat', api = 'https://api.a9.lat';
const wallet = '0:' + '8'.repeat(64), sale = '0:' + '4'.repeat(64);
const user = {walletKey:wallet, network:'-239', transport:'cookie'};
const sku = CHEST_MALL_CATALOG.chest_bronze;
const orderId = 'ab'.repeat(16);

function mockConfig() {
  const config = buildV15ConfigPayload({
    A9_NETWORK:'mainnet', A9_PROTOCOL_VERSION:'v17.5', A9_ROUND_CONTROLLER_ADDRESS:'0:'+'1'.repeat(64),
    A9_OBS_SECONDS:'43200',
  }, {syncedAt:Date.now(), currentRoundId:0, poolRemainingRaw:'7000000000000000000'});
  return {...config, checkoutChannels:{web:true}, chestMall:{enabled:true, skus:Object.values(CHEST_MALL_CATALOG)},
    presaleHotWallet:{enabled:true, open:true, address:'0:'+'7'.repeat(64), allowedSkus:[sku.skuId],
      deliveryFeeNano:sku.deliveryFeeNano, refundFeeNano:'30000000', userFaultFeeNano:null},
    presaleSaleWallet:{address:sale}};
}

// Keep even the blocked orders payable under the ordinary quote checks.
function mockOrder() {
  return {orderId, walletAddress:wallet, network:'mainnet', skuId:sku.skuId, memo:'buy:'+orderId,
    payTo:sale, openMode:'INSTANT', quoteState:'LOCKED', status:'PENDING_PAYMENT',
    paymentAvailable:false, checkoutQuoteVersion:3, chestRewardVersion:sku.chestRewardVersion,
    cardQuotaA9Raw:sku.cardQuotaA9Raw, baseA9Raw:sku.baseA9Raw, totalA9Raw:sku.baseA9Raw, bonusA9Raw:'0',
    tonNano:sku.priceNano, payTonNano:sku.totalPayNano, deliveryFeeNano:sku.deliveryFeeNano,
    refundTonNano:'0', refundFeeNano:'30000000', refundPolicyVersion:'return-gas-minimum-v1',
    userFaultFeeNano:null, expiresAt:Math.floor(Date.now()/1000)+600};
}

const syntheticWallet = `
  export function walletProvider() {
    let account;
    return {
      current: () => account,
      async connect(payload) {
        account = {address:'${wallet}', chain:'-239'};
        return {account, connectItems:{tonProof:{proof:{payload}}}};
      },
      send: window.recordSend
    };
  }`;

async function interceptCheckout(page, out, assets, action) {
  const order = mockOrder();
  const errors = [], intents = [], reviews = [], sends = [];
  let signedIn = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('recordSend', tx => {
    sends.push(tx);
    return {boc:'mock-only'};
  });
  await page.context().route('**/*', route => {
    const req = route.request();
    const {origin, pathname} = new URL(req.url());
    const reply = data => route.fulfill({json:{ok:true, data}});
    if (origin === web && req.method() === 'GET') {
      if (pathname === '/api/config') return reply(mockConfig());
      if (pathname === '/api/rounds') return reply([]);
      if (pathname === '/wallet.js') return route.fulfill({contentType:'text/javascript', body:syntheticWallet});
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (assets.has(file)) return route.fulfill({path:join(out, file)});
    }
    if (origin === api && req.method() === 'GET') {
      if (pathname === '/api/auth/session') return reply({...user, authenticated:signedIn, directSessionCheck:'b'.repeat(64)});
      if (pathname === '/api/me') return reply({...user, purpose:'cookie'});
      if (pathname === '/api/cards/supply-transparency') return reply({});
      if (pathname === '/api/presale/delivery/'+orderId) return reply({...order,directSessionCheck:'b'.repeat(64),reviewBound:reviews.length===1});
    }
    if (origin === api && req.method() === 'POST') {
      if (pathname === '/api/auth/ton-proof/payload') return reply({payload:'mock', expiresAt:order.expiresAt});
      if (pathname === '/api/auth/ton-proof/verify') {
        signedIn = true;
        return reply(user);
      }
      if (pathname === '/api/presale/direct-intent') {
        intents.push(req.postDataJSON());
        return reply({...order,paymentAvailable:action.paymentAction==='START', ...action});
      }
      if (pathname === '/api/wallet/signing-review') {
        const intent = req.postDataJSON();
        reviews.push(intent);
        return reply({intentId:'web17-pay:'+orderId, expiresAt:intent.transaction.validUntil});
      }
    }
    errors.push('Unexpected request '+req.method()+' '+origin+pathname);
    return route.abort();
  });
  return {errors, intents, reviews, sends};
}

test('Web direct checkout · mocked paymentAction contract', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'skydive-direct-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const out = join(dir, 'web');
  await transactions({surface:'web', direct:true, out});
  const assets = new Set(await readdir(out, {recursive:true}));

  for (const [name, action, expectedSends] of [
    ['RECOVER', {paymentAction:'RECOVER'}, 0],
    ['missing', {}, 0],
    ['unknown', {paymentAction:'UNRECOGNIZED'}, 0],
    ['START', {paymentAction:'START',startProof:'a'.repeat(64)}, 1],
  ]) {
    await t.test(name, async t => {
      // Sandboxed macOS blocks Chromium's interprocess handshake. Give each
      // case its own browser so no wallet or session state can be reused.
      const args = ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'];
      if (process.platform === 'darwin') args.push('--single-process');
      const browser = await chromium.launch({args});
      t.after(() => browser.close());
      const context = await browser.newContext({offline:true, serviceWorkers:'block', reducedMotion:'reduce'});
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      const {errors, intents, reviews, sends} = await interceptCheckout(page, out, assets, action);

      await page.goto(web+'/?lang=en#/market');
      const chest = page.locator('[data-chest="chest_bronze"]');
      await chest.waitFor();
      const account = page.locator('[data-wallet]');
      await account.click();
      await account.filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
      await chest.click();
      const buy = page.locator('#modal[open] button[data-direct="1"]');
      await buy.click();

      // Wait for either completed branch before counting sends. A zero while
      // the intent is still in flight would be a false positive.
      const status = page.locator('.direct-detail .m-final');
      await status.filter({hasText:/Payment result is unknown|Payment submitted/}).waitFor();
      const attempt = await page.evaluate(() => JSON.parse(sessionStorage.getItem('a9.direct.v1')));
      assert.deepEqual(errors, []);
      assert.deepEqual(intents, [{walletAddress:wallet, skuId:sku.skuId, openMode:'INSTANT'}]);
      assert.equal(attempt?.orderId, orderId, 'the direct-intent response reached the gate');
      assert.equal(sends.length, expectedSends, 'synthetic wallet send calls');
      assert.equal(reviews.length, expectedSends, 'signing review calls');
      t.diagnostic(`reviews=${reviews.length}, sends=${sends.length}, status=${await status.textContent()}`);
      if (!expectedSends) {
        assert.match(await status.textContent(), /Do not pay again/);
        assert.equal(await buy.isDisabled(), true);
        assert.equal(attempt.phase, 'order');
      } else {
        assert.equal(attempt.phase, 'sending');
        assert.equal(reviews[0].refId, orderId);
        assert.equal(sends[0].from, wallet);
        assert.equal(sends[0].network, '-239');
        assert.equal(sends[0].messages[0].address, friendlyWallet(sale));
        assert.equal(sends[0].messages[0].amount, sku.totalPayNano);
      }
    });
  }
});
