import assert from 'node:assert/strict';
import test from 'node:test';
import { TonCenterClient } from '../src/toncenter.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

const HOT = '0:' + '11'.repeat(32);
const BUYER = '0:' + '22'.repeat(32);
const RECEIPT = 'aa'.repeat(32);
const MESSAGE = 'bb'.repeat(32);
const SEND = 'cc'.repeat(32);
const NOW = 1_700_000_000;

const indexed = {
  source: HOT, destination: BUYER, value: '100', bounced: false,
  hash: MESSAGE, in_msg_tx_hash: RECEIPT, out_msg_tx_hash: SEND, comment: 'refund:42',
};
const delivered = {
  account: BUYER, hash: RECEIPT, mc_block_seqno: 42, description: { aborted: false },
  in_msg: { source: HOT, destination: BUYER, value: '100', bounced: false, hash: MESSAGE },
};

test('refund confirmation requires an independently verified, finalized recipient transaction', async () => {
  let txRows = [];
  const tc = new TonCenterClient({
    apiBase: 'https://fixture.invalid/api/v2', minIntervalMs: 0, maxRetries: 0,
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/messages')) {
        assert.equal(u.searchParams.get('source'), HOT);
        assert.equal(u.searchParams.get('destination'), BUYER);
        return { ok: true, json: async () => ({ messages: [indexed] }) };
      }
      assert.equal(u.pathname, '/api/v3/transactions');
      assert.equal(u.searchParams.get('account'), BUYER);
      assert.equal(u.searchParams.get('hash'), RECEIPT);
      return { ok: true, json: async () => ({ transactions: txRows }) };
    },
  });
  const check = () => tc.verifyOutboundPayout(HOT, {
    kind: 'REFUND', recipient: BUYER, amount: '100', queryId: '42', txHash: SEND,
    updatedAt: NOW, createdAt: NOW,
  }, { nowSec: NOW + 600 });

  for (const rows of [[], [{ ...delivered, mc_block_seqno: 0 }], [{ ...delivered, description: {} }]]) {
    txRows = rows;
    const result = await check();
    assert.equal(result.state, 'PENDING');
    assert.equal(result.reason, 'REFUND_RECEIPT_UNVERIFIED');
  }
  txRows = [delivered];
  assert.deepEqual(await check(), { state: 'CONFIRMED', txHash: RECEIPT, matchedQueryId: '42', scanComplete: true });
});

for (const backend of ['memory', 'sqlite']) {
  test(`${backend}: keep refund pending without a receipt, then complete without sending twice`, async () => {
    const options = { hotWalletAddress: HOT, open: true };
    const engine = backend === 'sqlite'
      ? new D1PresaleStore({ db: createSqliteD1(MIGRATIONS), ...options })
      : new PresaleHotWalletEngine(options);
    const order = await engine.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_silver' });
    const inboundAt = order.expiresAt + 1;
    await engine.ingestInbound({
      txHash: 'dd'.repeat(32), finality: 'finalized', from: BUYER, to: HOT,
      valueNano: order.payTonNano, memo: order.memo, utime: inboundAt,
    }, inboundAt);

    let sends = 0;
    let receipt;
    const callbacks = {
      refundBroadcaster: async () => { sends += 1; return { txHash: SEND }; },
      verifier: async (_p, opts) => opts?.preflight
        ? { state: 'NOT_FOUND' }
        : { state: 'CONFIRMED', txHash: receipt },
    };
    await engine.processPayouts(inboundAt + 1, callbacks);
    assert.equal((await engine.getOrder(order.orderId)).status, 'REFUND_SENT');
    await engine.processPayouts(inboundAt + 2, callbacks);
    assert.equal((await engine.getOrder(order.orderId)).status, 'REFUND_SENT');
    assert.equal(sends, 1);

    receipt = RECEIPT;
    await engine.processPayouts(inboundAt + 3, callbacks);
    const finished = await engine.getOrder(order.orderId);
    assert.equal(finished.status, 'REFUNDED');
    assert.equal(finished.payoutTxHash, RECEIPT);
    assert.equal(sends, 1);
  });
}
