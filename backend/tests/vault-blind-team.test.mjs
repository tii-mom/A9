import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient, friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import {BLIND_CHEST_VERSION, FIXED_CHEST_VERSION, blindRewardForBonus} from '../src/paid-chest-rewards.mjs';
import {D1SocialStore} from '../src/d1-growth-store.mjs';
import {checkStandaloneD1} from '../src/v175/database.mjs';

const indexes = readFileSync(new URL('../db/drafts/vault-order-indexes.sql', import.meta.url), 'utf8')
  .replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
const origin = 'https://a9.lat';
const skuId = 'chest_v3_bronze';

for (const direct of [false, true]) for (const action of ['cancel', 'settle']) {
  test(`T9 member · vault blind-box ${action}, direct=${direct}`, async t => {
    const api = await guardedCheckout(t, false, !direct, direct, {chestRewardVersion: BLIND_CHEST_VERSION});
    const {wallet, DB, env} = api;
    await DB.batch(indexes.map(sql => DB.prepare(sql)));
    assert.deepEqual(await checkStandaloneD1(DB), []);
    env.A9_BRONZE_LAUNCH_ONLY = '1';
    env.A9_ORDINARY_ORDER_GUARD = '1';

    const social = new D1SocialStore({db: DB});
    const team = {teamId: 'T9-A', captainWallet: '0:' + '81'.repeat(32), tgGroupHandle: '@test_team', tgChatId: '-1001234'};
    await social.createOrBindTeamGroup(team);
    const verifiedGroup = await social.verifyTeamGroupBinding({...team, telegramUserId: '9',
      telegramVerifier: async () => ({botInGroup: true, operatorIsAdmin: true, chatId: team.tgChatId, groupHandle: team.tgGroupHandle})});
    const join = () => social.joinTeam({teamId: team.teamId, walletAddress: wallet, verifiedGroup});
    assert.equal((await join()).memberCount, 2);

    const client = privateClient({surface: 'web', origin, request: api.transport(origin)});
    t.after(() => client.clear());
    await client.login(api.connect(origin));
    const post = key => client.post('/api/presale/' + (direct ? 'direct-intent' : 'intent'),
      {walletAddress: wallet, skuId, openMode: 'INSTANT'}, key);
    const cancel = id => client.post('/api/presale/orders/' + id + '/cancel', {walletAddress: wallet});
    const list = () => client.get('/api/presale/orders/' + encodeURIComponent(wallet));
    const delivery = id => client.get('/api/presale/delivery/' + id + '?actions=1');
    const spent = async () => (await DB.prepare("SELECT spent_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo'").first()).spent_raw;
    const before = await spent();
    const order = await post('member-intent');
    const [pending] = await list();
    assert.equal(pending.orderId, order.orderId);
    assert.equal(pending.blindReward, null);
    assert.equal(pending.canCancel, true);
    assert.equal(pending.paymentAvailable, !direct);
    assert.equal((await delivery(order.orderId)).paymentAvailable, !direct);
    assert.notEqual(await spent(), before);
    const purchases = async () => (await client.get('/api/cards/activity?view=ledger&category=chest')).items
      .filter(item => item.type === 'purchase' && item.detail.orderId === order.orderId);
    if (action === 'cancel') {
      assert.equal((await cancel(order.orderId)).status, 'EXPIRED');
      await assert.rejects(cancel(order.orderId), {code: 'ORDER_NOT_CANCELLABLE'});
      assert.equal(await spent(), before);
      assert.equal((await DB.prepare("SELECT count(*) AS n FROM quest_card_supply_reservations WHERE status='RESERVED'").first()).n, 0);
      // Cancellation releases the blind-box holds. It is not proof of a completed chain scan.
      await assert.rejects(post('member-again'), {code: 'DIRECT_ORDER_UNRESOLVED'});
      assert.deepEqual((await purchases()).map(item => item.flows), [[]]);
      assert.equal((await social.getTeamByWallet(wallet)).teamId, team.teamId);
      return;
    }

    assert.equal((await join()).memberCount, 2);
    await client.post('/api/wallet/signing-review', {action: 'presale', queryId: '0', refId: order.orderId,
      ...(direct ? {startProof: order.startProof} : {}), transaction: buildV15PresaleTx({
        payTo: direct ? friendlyWallet(order.payTo) : order.payTo, tonNano: order.payTonNano, memo: order.memo,
        network: 'mainnet', expiresAt: order.expiresAt})});
    await assert.rejects(cancel(order.orderId), {code: 'ORDER_NOT_CANCELLABLE'});
    await api.settle(order);
    const receipt = await delivery(order.orderId);
    assert.equal(receipt.status, 'COMPLETED');
    assert.equal(receipt.bonusRolled, true);
    assert.deepEqual(receipt.blindReward, blindRewardForBonus(skuId, receipt.bonusA9Raw));
    assert.equal(receipt.blindReward.a9Raw, receipt.totalA9Raw);
    assert.equal((await social.getTeamByWallet(wallet)).teamId, team.teamId);
    const rows = await purchases();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].flows, [
      {asset: 'GRAM', direction: 'out', raw: order.payTonNano},
      {asset: 'A9', direction: 'in', raw: receipt.totalA9Raw},
    ]);
  });
}

for (const [previous, current, retiredSku] of [
  [FIXED_CHEST_VERSION, BLIND_CHEST_VERSION, 'chest_bronze'],
  [BLIND_CHEST_VERSION, FIXED_CHEST_VERSION, 'chest_v3_bronze'],
]) for (const direct of [false, true]) {
  test(`vault · retired bronze after ${previous} cutover, direct=${direct}`, async t => {
    const api = await guardedCheckout(t, false, !direct, direct, {chestRewardVersion: previous});
    const {wallet, DB, env} = api;
    await DB.batch(indexes.map(sql => DB.prepare(sql)));
    env.A9_BRONZE_LAUNCH_ONLY = '1';
    env.A9_ORDINARY_ORDER_GUARD = '1';
    const client = privateClient({surface: 'web', origin, request: api.transport(origin)});
    t.after(() => client.clear());
    await client.login(api.connect(origin));
    const endpoint = '/api/presale/' + (direct ? 'direct-intent' : 'intent');
    const post = (extra = {}, key = 'original-bronze') => client.post(endpoint,
      {walletAddress: wallet, skuId: retiredSku, openMode: 'INSTANT', ...extra}, key);
    const order = await post();
    const path = '/api/presale/delivery/' + order.orderId;
    env.A9_CHEST_REWARD_VERSION = current;
    await assert.rejects(post({}, 'fresh-retired-sku'), {code: 'SKU_NOT_OPEN'});
    if (direct) {
      const tables = ['presale_orders', 'presale_order_reservations', 'quest_card_supply_reservations',
        'direct_order_epoch', 'wallet_payment_intents', 'direct_authorizations'];
      const snapshot = async () => (await DB.batch(tables.map(name => DB.prepare('SELECT * FROM ' + name)))).map(r => r.results);
      const before = await snapshot();
      const read = {recoverOnly: true};
      for (const mode of ['1', 'recover']) {
        env.A9_DIRECT_V1 = mode;
        const replay = await post(read);
        assert.equal(replay.orderId, order.orderId);
        assert.equal(replay.paymentAction, 'RECOVER');
        assert.equal(replay.paymentAvailable, false);
        assert.equal(Object.hasOwn(replay, 'startProof'), false);
        await assert.rejects(post(read, 'another-idempotency-key'), {code: 'ORDER_NOT_FOUND'});
        await assert.rejects(post({...read, walletAddress: '0:' + '7a'.repeat(32)}), {code: 'FORBIDDEN'});
        await assert.rejects(post({...read, skuId: 'chest_gold'}), {code: 'SKU_NOT_OPEN'});
        await assert.rejects(post({recoverOnly: 'true'}));
      }
      env.A9_DIRECT_V1 = '0';
      await assert.rejects(post(read), {code: 'CHECKOUT_CHANNEL_CLOSED'});
      assert.deepEqual(await snapshot(), before);
    } else {
      const [old] = await client.get('/api/presale/orders/' + encodeURIComponent(wallet));
      assert.equal(old.orderId, order.orderId);
      assert.equal(old.canCancel, true);
      assert.notEqual(old.actionReason, 'READY');
      for (const row of [old, await client.get(path), await client.get(path + '?actions=1')]) {
        assert.equal(row.paymentAvailable, false);
        assert.equal(row.chestRewardVersion, previous);
        assert.equal(row.payTonNano, order.payTonNano);
      }
      const cancelled = await client.post('/api/presale/orders/' + order.orderId + '/cancel', {walletAddress: wallet});
      assert.equal(cancelled.status, 'EXPIRED');
    }
  });
}
