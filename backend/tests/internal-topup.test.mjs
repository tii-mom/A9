import test from 'node:test';
import assert from 'node:assert/strict';
import { createPayoutDaemon, validateDaemonConfig } from '../src/payout-daemon.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { formatTonAddress, parseTonAddress } from '../src/ton-address.mjs';
import { hasUnresolvedReceipts } from '../src/v175/checkout.mjs';
import { isolatedCheckout } from './helpers/checkout-worker.mjs';
import { addr } from './helpers/v175-rpc.mjs';
import { privateClient } from '../../packages/pulse/transactions/client.js';

const hot = addr('7'), sale = addr('4'), source = addr('8');
const friendly = (address, testOnly = false) =>
  formatTonAddress(0, parseTonAddress(address).hash, { testOnly });
const memo = 'A9:TOPUP:20261220:001';
const config = {
  A9_NETWORK: 'mainnet', A9_PRESALE_HOT_WALLET_ADDRESS: hot, A9_PRESALE_SALE_WALLET_ADDRESS: sale,
  TONCENTER_API_BASE: 'https://offline.invalid/api/v2', A9_INTERNAL_TOPUP_ENABLED: '1',
  A9_INTERNAL_TOPUP_SENDERS: friendly(source) + ',' + sale,
};

test('top-ups are opt-in and invalid sender lists fail closed', () => {
  const check = extra => validateDaemonConfig({ ...config, A9_SQLITE_PATH: ':memory:', ...extra });
  assert.equal(check({ A9_INTERNAL_TOPUP_ENABLED: undefined }).internalTopupSenders.size, 0);
  assert.throws(() => check({ A9_INTERNAL_TOPUP_ENABLED: 'yes' }), /INTERNAL_TOPUP/);
  for (const value of ['', 'bad', hot, addr('0'), source + ',', source + ',bad', friendly(source, true)]) {
    assert.throws(() => check({ A9_INTERNAL_TOPUP_SENDERS: value }), /INTERNAL_TOPUP/);
  }
  assert.deepEqual([...check({}).internalTopupSenders], [source, sale]);
});

function fixture(api, enabled = true) {
  const tc = new TonCenterClient({ apiBase: config.TONCENTER_API_BASE, preferV3Inbound: true });
  const env = { ...api.env, ...config, A9_INTERNAL_TOPUP_ENABLED: enabled ? '1' : '0',
    A9_INTERNAL_TOPUP_SENDERS: config.A9_INTERNAL_TOPUP_SENDERS + ',' + api.wallet,
    CLOUDFLARE_ACCOUNT_ID: 'offline', CLOUDFLARE_D1_DATABASE_ID: 'offline', CLOUDFLARE_API_TOKEN: 'offline',
    A9_PRESALE_HOT_WALLET_NAME: 'fixture', OPS_EXECUTE: '1', OPS_CONFIRM: 'YES', OPS_CONFIRM_MAINNET: 'YES' };
  const neverSend = () => assert.fail('unexpected payment');
  const daemon = createPayoutDaemon({ db: api.DB, env, executeFlag: true, tonCenter: tc,
    presaleA9Broadcaster: neverSend, presaleRefundBroadcaster: neverSend, payoutVerifier: neverSend });
  const now = Math.floor(Date.now() / 1000);
  const msg = { source, destination: hot, value: '500000000000', bounced: false,
    opcode: '0x00000000', message_content: { decoded: { type: 'text_comment', comment: memo } } };
  const row = { hash: 'ac'.repeat(32), lt: '123', mc_block_seqno: 8, now, account: hot,
    description:{aborted:false,compute_ph:{success:true},action:{success:true}}, in_msg: msg };
  tc._verifiedPaymentHead = async () => 10;
  tc._requestV3 = async path => ({
    transactions: new URL(path, config.TONCENTER_API_BASE).searchParams.get('account') === hot ? [row] : [],
  });
  return { tc, row, msg, now, engine: daemon.presaleEngine, runner: daemon.presaleRunner };
}

for (const scenario of ['authorized', 'forged', 'unexpected', 'disabled']) {
  test('offline mainnet Worker checkout with ' + scenario + ' deposit', async t => {
    const api = await isolatedCheckout(t);
    const { DB } = api;
    const { msg, row, now, runner, engine } = fixture(api, scenario !== 'disabled');
    if (scenario === 'forged') msg.source = addr('9');
    if (scenario === 'unexpected') msg.message_content.decoded.comment = 'buy:unknown-order';
    const origin = 'https://a9.lat', transport = api.transport(origin);
    let status;
    const client = privateClient({ surface: 'web', origin, request: async (...args) => {
      const response = await transport(...args);
      status = response.status;
      return response;
    } });
    t.after(() => client.clear());
    await client.login(api.connect(origin));
    const summary = await runner.tick(now);
    assert.deepEqual(summary.errors, []);
    const allowed = scenario === 'authorized';
    assert.equal(summary.otherFlow, Number(allowed));
    assert.equal(summary.anomalies, Number(!allowed));
    const inbound = await DB.prepare('SELECT * FROM presale_inbound_txs WHERE tx_hash=?').bind(row.hash).first();
    assert.equal(inbound.decision, allowed ? 'OTHER_FLOW' : 'ANOMALY');
    assert.equal(inbound.reason, allowed ? 'authorized_internal_topup' : 'no_matching_order');
    assert.equal(inbound.anomaly_status, allowed ? null : 'OPEN');
    assert.equal(inbound.order_id, null);
    assert.equal(inbound.to_address, hot);
    assert.equal(inbound.sender, msg.source);
    assert.equal(inbound.value_nano, msg.value);
    assert.equal(await hasUnresolvedReceipts(DB, 'mainnet'), !allowed);
    const create = () => client.post('/api/presale/intent',
      { walletAddress: api.wallet, skuId: 'chest_bronze', openMode: 'INSTANT' }, 'checkout-topup-test-1');
    if (allowed) {
      const order = await create();
      assert.ok(order.orderId);
      assert.equal(status, 200);
      const replay = await engine.ingestInbound({ txHash: Buffer.from(row.hash, 'hex').toString('base64'),
        to: hot, finality: 'finalized' }, now);
      assert.equal(replay.action, 'REPLAY');
      const payment = { txHash: 'ab'.repeat(32), from: api.wallet,
        to: order.payTo, memo: order.memo, finality: 'finalized', utime: order.createdAt,
        valueNano: order.payTonNano };
      assert.equal((await engine.planInbound(payment)).action, 'CONFIRM');
      // Even an allowlisted sender's real order is subject to the full amount check.
      const bad = await engine.ingestInbound({ ...payment, valueNano: String(BigInt(payment.valueNano) - 1n) });
      assert.equal(bad.action, 'ANOMALY');
      assert.equal(bad.reason, 'amount_mismatch');
      assert.equal(await hasUnresolvedReceipts(DB, 'mainnet'), true);
      await assert.rejects(create, { code: 'RECONCILIATION_REQUIRED' });
      assert.equal(status, 503);
    } else {
      await assert.rejects(create, { code: 'RECONCILIATION_REQUIRED' });
      assert.equal(status, 503);
      await assert.rejects(client.post('/api/cards/stake-intent', {}), { code: 'RECONCILIATION_REQUIRED' });
      assert.equal(status, 503);
    }
    for (const [table, count] of [['presale_inbound_txs', allowed ? 2 : 1], ['presale_orders', Number(allowed)], ['presale_payouts', 0]]) {
      assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM ' + table).first()).n, count);
    }
  });
}

test('only finalized, exact, native hot-wallet comments qualify on v2/v3', async t => {
  const { tc, row, msg, engine, now } = fixture(await isolatedCheckout(t));
  const plan = tx => engine.planInbound(tx, now, { requireIndexedTime: true });
  const v3 = changes => tc._normalizeV3InboundTx({ ...row, in_msg: { ...msg, ...changes } }, hot);
  const v2 = changes => tc._normalizeInboundTx({ ...row, utime: now, transaction_id: row,
    in_msg: { source, destination: hot, value: msg.value, message: memo,
      msg_data: { '@type': 'msg.dataText', text: btoa(memo) }, ...changes } }, hot);
  const body = text => serializeBoc(cellFromBits('0'.repeat(32)
    + [...Buffer.from(text)].map(b => b.toString(2).padStart(8, '0')).join('')));
  assert.equal((await plan(v2({}))).action, 'OTHER_FLOW');
  assert.equal((await plan(v3({ message_content: { body: await body(memo) } }))).action, 'OTHER_FLOW');
  assert.equal((await plan(v3({ message_content: { ...msg.message_content, body: await body(memo) } }))).action, 'OTHER_FLOW');
  const good = v3({});
  for (const tx of [
    v2({ msg_data: null }), v2({ message: ' ' + memo }), v3({ opcode: '0x7362d09c' }),
    tc._normalizeV3InboundTx({ ...row, description: { compute_ph: { success: false } } }, hot),
    v3({ message_content: { ...msg.message_content, body: await body('another memo') } }),
    v3({ message_content: { decoded: { comment: memo } } }),
    v3({ comment: 'different' }), v3({ source: friendly(source, true) }),
    ...[{ to: sale }, { utime: now + 1 }, { memo: memo + ':suffix' }, { memo: '' },
      { finality: 'pending' }, { bounced: true }, { aborted: true }, { valueNano: '0' },
      { txHash: 'bad' }].map(change => ({ ...good, ...change })),
  ]) assert.notEqual((await plan(tx)).action, 'OTHER_FLOW');
});
