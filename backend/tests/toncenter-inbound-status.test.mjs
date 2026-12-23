import test from 'node:test';
import assert from 'node:assert/strict';
import { TonCenterClient } from '../src/toncenter.mjs';

const hot = '0:' + '12'.repeat(32);
const buyer = '0:' + '34'.repeat(32);
const payment = { source: buyer, destination: hot, value: '1050000000', message: 'buy:pending',comment:'buy:pending',bounced:false };

for (const v3 of [false, true]) {
  test('v' + (v3 ? 3 : 2) + ' stops at contradictory deposits and rechecks them before advancing', async () => {
    const tc = new TonCenterClient({ apiBase: 'https://offline.invalid/api/v2', preferV3Inbound: v3 });
    const row = n => {
      const lt = String(n), hash = String(n).repeat(64);
      return { account: hot, lt, hash,now:10,utime:10,description:{aborted:false,compute_ph:{success:true},action:{success:true}}, transaction_id: { lt, hash }, mc_block_seqno: 7355, in_msg: payment };
    };
    let change;
    const rows = () => [row(1), { ...row(2), ...change }, row(3)];
    tc._verifiedPaymentHead = async () => 7400;
    tc._requestV3 = async () => ({ transactions: rows() });
    tc._request = async () => ({ ok: true, result: rows().reverse() });
    const scan = () => tc.fetchInboundTransfersSince(hot, { requireMasterchainFinality: true });
    for (change of [{ finality: 'pending' }, { finality: 'unconfirmed' }, { emulated: true }, { emulated: 'false' }, { trace_incomplete: true },
      { account: buyer }, { in_msg: { ...payment, destination: buyer } }]) {
      await assert.rejects(scan(), /Conflicting inbound/);
      if (!v3) await assert.rejects(tc.fetchInboundTransfers(hot), /Conflicting inbound/);
    }
    change = { finality: 'finalized', emulated: false };
    const result = await scan();
    assert.equal(result.transfers.length, 3);
    assert.ok(result.transfers.every(t => t.finality === 'finalized' && t.to === hot));
    assert.equal(result.nextCursor.lt, '3');
  });
}
