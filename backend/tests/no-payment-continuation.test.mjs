import test from 'node:test';
import assert from 'node:assert/strict';
import { TonCenterClient } from '../src/toncenter.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';
import { encodeJettonTransferWithMemoBoc } from '../src/vendor/v15-tx.js';

const hex = (n) => n.toString(16).padStart(64, '0');
const address = (n) => '0:' + hex(n);
const args = { senderAddress: address(1), jettonMasterAddress: address(2), paymentRecipients: [address(3)],
  paymentMemo: 'fuse:T1:123', orderId: 'intent-1', minUtime: 1000, expiresAt: 1200 };
function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const chain = { head: 910, brokenAt: 0, paidAt: 0 };
  const points = [];
  const verify = async (overrides = {}) => {
    const client = new TonCenterClient({ apiBase: 'https://fixture.invalid' });
    client._request = async (path) => path.startsWith('/getBlockHeader')
      ? { ok: true, result: { id: { root_hash: hex(42) }, gen_utime: 2600 } }
      : { ok: true, result: { last_transaction_id: { lt: String(chain.head), hash: hex(chain.head) },
        block_id: { workchain: 0, shard: '-1', seqno: 17, root_hash: hex(42) } } };
    client.fetchUserJettonWallet = async () => ({ jettonWallet: address(4) });
    client._requestV3 = async (path) => {
      const end = Number(new URL(path, 'https://fixture.invalid').searchParams.get('end_lt'));
      points.push(end);
      return { transactions: Array.from({ length: Math.min(40, end) }, (_, i) => {
        const n = end - i;
        return { account: args.senderAddress, lt: String(n), hash: hex(chain.brokenAt === n ? 0 : n),
          now: 990 + n, mc_block_seqno: 400, prev_trans_lt: String(n - 1), prev_trans_hash: hex(n - 1),
          out_msgs: n === chain.paidAt ? [{ destination: address(4), message_content: { body:
            encodeJettonTransferWithMemoBoc({ destination: address(3), responseDestination: address(1),
              amountA9Raw: '100', memo: args.paymentMemo }) } }] : [] };
      }) };
    };
    return (await client.verifyMarketNoPayment({ ...args, ...overrides }, db)).state;
  };
  return { verify, chain, points };
}

test('bounded no-payment checks continue across clients, reject broken links and isolate order progress', async () => {
  const { verify, chain, points } = fixture();
  assert.deepEqual(await Promise.all([verify(), verify()]), ['PENDING', 'PENDING']);
  points.length = 0;
  chain.brokenAt = 510;
  assert.equal(await verify(), 'PENDING');
  assert.deepEqual(points, [510]);
  chain.brokenAt = 0;
  points.length = 0;
  assert.equal(await verify({ orderId: 'intent-2' }), 'PENDING');
  assert.equal(points[0], 910);
  points.length = 0;
  assert.equal(await verify(), 'PENDING');
  assert.equal(points[0], 510);
  assert.equal(await verify(), 'FINAL_NO_PAYMENT');
});

test('new account activity must link to the old scan and an order-specific late transfer blocks release', async () => {
  const { verify, chain, points } = fixture();
  assert.equal(await verify(), 'PENDING');
  chain.head = 912;
  assert.equal(await verify(), 'PENDING');
  points.length = 0;
  chain.brokenAt = 910;
  assert.equal(await verify(), 'PENDING');
  assert.equal(points.at(-1), 912);
  chain.brokenAt = 0;
  chain.paidAt = 911;
  assert.equal(await verify(), 'PENDING');
  chain.paidAt = 0;
  assert.equal(await verify(), 'FINAL_NO_PAYMENT');
});
