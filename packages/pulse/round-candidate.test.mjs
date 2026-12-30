import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildV15ConfigPayload, mapV15RoundDetail } from '../../backend/src/v15-indexer.mjs';
import { QUEST_CARD_TIERS } from '../../backend/src/quest-card-engine.mjs';
import { pinnedWalletAddress, pinnedTicketAddress } from '../../backend/src/v175/address.mjs';
import { parseBoc } from '../../backend/src/ton-cell.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.A9_PLAYWRIGHT_MODULE || '../../.github/ci-tools/node_modules/playwright');
const { build } = require('../../.github/ci-tools/node_modules/esbuild');
const [wallet, rc, master] = ['1','2','3'].map(char => '0:' + char.repeat(64));
const jettonWallet = await pinnedWalletAddress({ owner:wallet, jettonMaster:master });
const ticketAddress = await pinnedTicketAddress({ owner:wallet, rc, roundId:2 });
const claimAddress = await pinnedTicketAddress({ owner:wallet, rc, roundId:1 });
const cardIds = [1,2,3,4].map(n => 'qc_' + String(n).repeat(12));
const tests = [];
const entry = await build({ entryPoints:[fileURLToPath(new URL('transactions/round.js',import.meta.url))],
  bundle:true, format:'iife', globalName:'roundModule', write:false, platform:'browser', target:'es2022' });

function fixture() {
  const ms = Date.now(), now = Math.floor(ms / 1000);
  const config = buildV15ConfigPayload({ A9_PROTOCOL_VERSION:'v17.5', A9_NETWORK:'mainnet',
    A9_ROUND_CONTROLLER_ADDRESS:rc, A9_JETTON_MASTER_ADDRESS:master },
    { currentRoundId:2, syncedAt:ms, poolRemainingRaw:'5103000000000000000' });
  config.questCards = { enabled:true, stakeEnabled:true, tiers:QUEST_CARD_TIERS, maxSlotsPerRound:3, maxNewbieSlotsPerRound:1 };
  config.checkoutChannels = { web:true, mini:false };
  const rounds = [1,2].map(roundId => ({
    ...mapV15RoundDetail(roundId,{ status:roundId === 2 ? 1 : 2, stakeOpenAt:now - 80000,
      stakeCloseAt:roundId === 2 ? now + 200 : now - 50000, totalStakeRaw:'1000000000000' }, [], now, {}),
    pendingDeposits:0, chainReadStale:false, chainReadAt:ms, network:'mainnet', protocolVersion:'v17.5', controller:rc,
  }));
  const ticket = { protocolVersion:'v17.5', owner:wallet, rc, pending:false, exited:false, principalDone:false,
    rewardClaimedRaw:'0', amountRaw:'1000000000000', lockedRemainingRaw:'0' };
  const exit = { ...ticket, roundId:2, ticketAddress, ticketAddressRaw:ticketAddress, canEarlyExit:true, canClaim:false,
    earlyExitRefundRaw:'850000000000', earlyExitBurnRaw:'150000000000', roundState:'STAKING_OPEN' };
  const claim = { ...ticket, roundId:1, ticketAddress:claimAddress, ticketAddressRaw:claimAddress, canClaim:true,
    roundState:'SUCCEEDED', claimablePrincipalRaw:'1000000000000', claimableRewardRaw:'123',
    actionableClaimRaw:'1000000000123', claimableTotalRaw:'1000000000123' };
  const mine = { pendingStakeIntents:[], cards:cardIds.map((cardId,i) => {
    const tier = ['T1','T1','T2','T5'][i];
    return { cardId, tier, status:'OWNED', sourceKind:i < 2 ? 'NEWBIE_FREE' : 'CHEST', faceValueRaw:QUEST_CARD_TIERS[tier].faceValueRaw,
      ownerUserId:wallet, ownerWalletKey:wallet };
  }) };
  const user = { walletAddress:wallet, protocolVersion:'v17.5', privateDataVisible:true, ticketsAvailable:true,
    tickets:[], balanceAvailable:true, jettonWallet, a9BalanceRaw:'1100000000000' };
  const order = { intentId:'qsi_00000000000a', walletKey:wallet, walletAddress:wallet, roundId:2,
    cardIds:[cardIds[0],cardIds[2]], cardVerified:false, status:'PENDING', reconciliationStatus:'PENDING',
    stakeQueryId:'10', totalFaceRaw:'1100000000000', requiredStakeA9Raw:'1100000000000', expiresAt:now + 900 };
  return { config, rounds, wallet, user, mine, claim, exit, order, canPay:true };
}

async function mount(page, data) {
  await page.evaluate(async input => {
    const { config, rounds, wallet, canPay } = window.data = input;
    window.posts = [];
    window.reads = [];
    window.review = null;
    const client = {
      async get(path) {
        reads.push(path);
        if (path === '/api/config') return structuredClone(data.config);
        if (path === '/api/cards/mine') return structuredClone(data.mine);
        if (path.startsWith('/api/rounds/')) return structuredClone(rounds.find(r => r.roundId === Number(path.split('/').at(-1))));
        if (!path.startsWith('/api/user/' + encodeURIComponent(wallet) + '?')) throw Error('Unexpected path');
        const params = new URLSearchParams(path.split('?')[1]);
        const fromRound = Number(params.get('fromRound')), toRound = Number(params.get('toRound'));
        return { ...structuredClone(data.user), ticketRange:{ fromRound, toRound, currentRoundId:2 },
          tickets:structuredClone(data.user.tickets.filter(t => t.roundId >= fromRound && t.roundId <= toRound)) };
      },
      async post(path, body) {
        posts.push([path,body]);
        const { order } = data;
        if (path === '/api/cards/stake-intent') {
          data.mine.pendingStakeIntents = [order];
          return structuredClone(order);
        }
        if (path === '/api/cards/stake-intent/' + order.intentId + '/signing-prepare')
          return { intentId:order.intentId, prepared:true, expiresAt:order.expiresAt };
        if (path === '/api/cards/stake-intent/' + order.intentId + '/cancel') {
          data.mine.pendingStakeIntents = [];
          return { intentId:order.intentId, status:'CANCELLED' };
        }
        if (path !== '/api/cards/stake-verify') throw Error('Unexpected post');
        if (data.error) throw data.error;
        data.mine.pendingStakeIntents = [];
        return { ...order, status:'VERIFIED', cardVerified:true, stakeTxHash:'finalized' };
      },
    };
    await roundModule.renderRound({ host:document.querySelector('main'), config, rounds, wallet, canPay, client,
      t:(zh,en) => data.zh ? zh : en, present:r => { window.review = r; } });
  },data);
}

test('candidate stake flow in Chromium, no network and no connected wallet', async t => {
  const browser = await chromium.launch({ executablePath:process.env.A9_CHROMIUM_EXECUTABLE,
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{ width:390, height:844 }, serviceWorkers:'block' });
  page.setDefaultTimeout(2500);
  page.on('pageerror', e => tests.push(e.message));
  await page.route('**/*',route => route.request().url() === 'https://localhost/'
    ? route.fulfill({ contentType:'text/html',body:'<!doctype html><main></main>' }) : route.abort());
  await page.goto('https://localhost/');
  await page.addScriptTag({ content:entry.outputFiles[0].text });
  const button = name => page.getByRole('button',{ name,exact:true });
  const body = () => page.locator('main').innerText();
  const pick = async () => {
    await page.locator('select').nth(0).selectOption(cardIds[0]);
    await page.locator('select').nth(1).selectOption(cardIds[2]);
    await button('Review stake').click();
  };

  await t.test('slots, balance, single-use confirmation, ACK pending and eventual recovery', async () => {
    const input = fixture();
    await mount(page,input);
    const slots = page.locator('select');
    assert.equal(await slots.count(),3);
    assert.equal(await button('Review stake').isDisabled(),true);
    await slots.nth(0).selectOption(cardIds[0]);
    for (const id of cardIds.slice(0,2)) assert.ok(await slots.nth(1).locator('[value="' + id + '"]').isDisabled());
    await slots.nth(1).selectOption(cardIds[3]);
    assert.ok(await button('Review stake').isDisabled());
    assert.match(await body(),/Short by 999,000 A9/);
    assert.equal(await page.locator('.stake-gap a').getAttribute('href'),'#/market');
    await pick();
    assert.equal(await page.evaluate(() => posts.length),0);
    const rows = await page.evaluate(() => review.rows.flat());
    assert.ok(rows.includes('1,100 A9') && rows.includes('0.30 GRAM') && rows.includes(rc));
    const intent = await page.evaluate(() => review.prepare());
    assert.equal(intent.action,'stake');
    assert.equal(intent.roundId,2);
    assert.equal(intent.refId,input.order.intentId);
    assert.equal(intent.queryId,'10');
    assert.equal(intent.transaction.validUntil,input.rounds[1].stakeCloseAt - 30);
    const [message] = intent.transaction.messages;
    assert.equal(message.amount,'300000000');
    assert.equal(message.address,jettonWallet);
    const [root] = parseBoc(message.payload);
    assert.equal(root.readBits(32,64),10n);
    assert.equal(root.refs[0].readBits(32,32),2n);
    assert.deepEqual(await page.evaluate(() => posts),[
      ['/api/cards/stake-intent',{ walletAddress:wallet,roundId:2,cardIds:input.order.cardIds }],
      ['/api/cards/stake-intent/' + input.order.intentId + '/signing-prepare',{ walletAddress:wallet }],
    ]);
    await assert.rejects(page.evaluate(() => review.prepare()),/STAKE_NOT_PREPARABLE/);
    const pending = await page.evaluate(() => {
      data.error = { code:'ONCHAIN_TX_PENDING',proofStatus:'ACK_PENDING' };
      return review.after();
    });
    assert.match(pending,/stay locked/);
    assert.equal(await button('Review stake').count(),0);
    await page.evaluate(() => { data.error = { code:'ONCHAIN_TX_PENDING', proofStatus:'REJECTED' }; });
    await button('Check original order').click();
    assert.match(await body(),/Deposit returned or unsuccessful\. Your cards have not been used\. Keep the order for review\./);
    assert.equal(await button('Cancel unsigned order').count(),0);
    await page.evaluate(() => { data.error = null; data.user.tickets = [data.exit]; });
    await button('Check original order').click();
    assert.match(await body(),/Deposit and stake confirmed/);
    const checks = await page.evaluate(() => posts.slice(2));
    assert.equal(checks.length,3);
    for (const [path,body] of checks) {
      assert.equal(path,'/api/cards/stake-verify');
      assert.deepEqual(body,{ walletAddress:wallet,intentId:input.order.intentId });
    }
  });

  await t.test('an interrupted reservation is cancellable only after explicit server evidence', async () => {
    const data = fixture();
    data.mine.pendingStakeIntents = [data.order];
    data.config.questCards.stakeEnabled = false;
    data.error = { code:'STAKE_NOT_PREPARED' };
    await mount(page,data);
    assert.equal(await button('Cancel unsigned order').count(),0);
    await button('Check original order').click();
    await button('Cancel unsigned order').click();
    assert.match(await body(),/Order closed/);
    assert.equal(await button('Check original order').count(),0);
  });

  await t.test('review fails on owner, amount, window or late order drift, without preparing a transfer', async () => {
    for (const patch of ['owner','amount','window','order']) {
      await mount(page,fixture());
      await pick();
      await page.evaluate(change => {
        if (change === 'owner') data.user.walletAddress = data.config.contracts.jettonMaster;
        if (change === 'amount') data.user.a9BalanceRaw = '1099999999999';
        if (change === 'window') data.rounds[1].stakeCloseAt = Math.floor(Date.now()/1000) + 30;
        if (change === 'order') data.order.requiredStakeA9Raw = '1';
      },patch);
      await assert.rejects(page.evaluate(() => review.prepare()),/SIGNING_STATE_UNAVAILABLE|INSUFFICIENT_A9/);
      assert.equal(await page.evaluate(() => posts.length),patch === 'order' ? 1 : 0);
    }
  });

  await t.test('exit returns 85%, ordinary claim targets a different ticket, wallet return alone never proves credit', async () => {
    for (const early of [true,false]) {
      const data = fixture();
      data.user.tickets = [data.exit,data.claim];
      await mount(page,data);
      assert.equal(await button('Review stake').count(),0);
      assert.match(await body(),/850 A9/);
      assert.match(await body(),/150 A9/);
      assert.match(await body(),/<0\.01 A9/);
      assert.ok(await page.locator('[title="0.000000123 A9"]').count());
      await button(early ? 'Exit early' : 'Claim unlocked A9').click();
      const intent = await page.evaluate(() => review.prepare());
      assert.equal(intent.action,early ? 'early_exit' : 'claim');
      assert.equal(intent.roundId,early ? 2 : 1);
      const [message] = intent.transaction.messages;
      assert.equal(message.amount,early ? '340000000' : '220000000');
      assert.equal(message.address,early ? ticketAddress : claimAddress);
      const [ticket] = parseBoc(message.payload);
      assert.equal(ticket.bits,96);
      assert.equal(ticket.readBits(0,32),early ? 0x52540306n : 0x52540403n);
      assert.equal(ticket.readBits(32,64),BigInt(intent.queryId));
      await assert.rejects(page.evaluate(() => review.prepare()),/SIGNING_INTENT_INVALID/);
      const result = await page.evaluate(() => review.after());
      assert.match(result,/wallet receipt/);
      assert.equal(await page.evaluate(() => posts.length),0);
    }
  });

  await t.test('no repeat claim on a pending ticket, wrong ticket or unresolved deposit', async () => {
    for (const change of ['pending','address','deposit']) {
      const data = fixture();
      data.user.tickets = [data.claim];
      await mount(page,data);
      await button('Claim unlocked A9').click();
      await page.evaluate(change => {
        if (change === 'pending') data.user.tickets[0].pending = true;
        if (change === 'address') data.user.tickets[0].ticketAddress = data.exit.ticketAddress;
        if (change === 'deposit') data.rounds[0].pendingDeposits = 1;
      },change);
      await assert.rejects(page.evaluate(() => review.prepare()),/SIGNING_STATE_UNAVAILABLE/);
    }
  });

  await t.test('existing tickets stay actionable when new checkout is closed, including Telegram Mini', async () => {
    const observed = [];
    for (const flag of ['pay-closed','mini']) {
      const data = fixture();
      data.user.tickets = [data.exit,data.claim];
      if (flag === 'pay-closed') {
        data.canPay = false;
        data.config.checkoutChannels.web = false;
      }
      if (flag === 'mini') data.canPay = false;
      data.zh = true;
      await mount(page,data);
      observed.push({
        flag,
        claim:await button('普通领取').count(),
        exit:await button('提前解押').count(),
        read:await body(),
      });
    }
    assert.deepEqual(observed.map(({ flag,claim,exit }) => ({ flag,claim,exit })), [
      { flag:'pay-closed',claim:1,exit:1 },
      { flag:'mini',claim:1,exit:1 },
    ], 'Existing claims and early exits must not depend on new-payment availability');
  });

  await t.test('stale and mismatched protocol states retain read access without opening wallet actions', async () => {
    for (const flag of ['stale','protocol']) {
      const data = fixture();
      data.user.tickets = [data.claim];
      data.mine.pendingStakeIntents = [data.order];
      if (flag === 'stale') data.config.syncedAt -= 61000;
      if (flag === 'protocol') {
        data.config.contractCodeHashes = {...data.config.contractCodeHashes,roundController:master};
      }
      data.zh = true;
      await mount(page,data);
      assert.match(await body(),/可领本金/);
      assert.equal(await button('普通领取').count(),0);
      assert.equal(await button('核对原订单').count(),1);
      assert.equal(await page.locator('select').count(),0);
      assert.equal(await page.evaluate(() => posts.length),0);
    }
  });
  assert.deepEqual(tests,[]);
});
