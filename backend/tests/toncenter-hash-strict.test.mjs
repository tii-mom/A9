import test from 'node:test';
import assert from 'node:assert/strict';
import { TonCenterClient } from '../src/toncenter.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';

const hash = 'fbff'.repeat(16);
const b64 = Buffer.from(hash, 'hex').toString('base64');
const url = Buffer.from(hash, 'hex').toString('base64url');
const hot = '0:' + '11'.repeat(32), buyer = '0:' + '22'.repeat(32), now = 1700000000;
const invalid = ['', null, true, [hash], 'not-a-digest', 'bc'.repeat(31), '0X09', '0x09',
  'A'.repeat(43) + '==', hash + ' ', '\n' + hash, b64 + '!', b64.slice(0, 42) + 'B=',
  b64.replace('+','-'), url.slice(0,-1), url + '=='];

test('transaction identity requires 32 bytes and a round trip on the original Base64 alphabet', () => {
  for (const value of [hash, '0x' + hash, '0X' + hash.toUpperCase(), b64, url, b64.slice(0,-1), url + '=']) {
    assert.equal(TonCenterClient.normalizeTxHashHex(value), hash);
  }
  for (const value of invalid) assert.equal(TonCenterClient.normalizeTxHashHex(value), null, String(value));
  assert.notEqual(TonCenterClient.normalizeTxHashHex(b64.replace('v','V')), hash);
});

for (const v3 of [false, true]) {
  function fixture(digest, memo) {
    const tc = new TonCenterClient({ apiBase: 'https://offline.invalid/api/v2', preferV3Inbound:v3, minIntervalMs:0 });
    const row = { lt:'191', hash:digest, mc_block_seqno:20, now, utime:now,
      transaction_id:{lt:'191',hash:digest}, in_msg:memo && {source:buyer,destination:hot,value:'1050000000',
        bounced:false, message:memo, comment:memo} };
    tc._verifiedPaymentHead = async () => 22;
    tc._requestV3 = async () => ({ transactions:[row] });
    tc._request = async () => ({ ok:true, result:[row] });
    return tc;
  }
  test('v' + (v3 ? 3 : 2) + ' validates cursor and non-payment boundaries', async () => {
    for (const bad of invalid) {
      const tc = fixture(bad);
      await assert.rejects(tc.fetchInboundTransfersSince(hot), /Invalid inbound transaction boundary/);
      if (!v3) await assert.rejects(tc.fetchInboundTransfers(hot), /Invalid inbound transaction boundary/);
      await assert.rejects(fixture(hash).fetchInboundTransfersSince(hot, {cursorLt:'191',cursorHash:bad}), /Invalid inbound cursor/);
    }
    const opts = {cursorLt:'191',cursorHash:hash};
    await assert.rejects(fixture('de'.repeat(32)).fetchInboundTransfersSince(hot,opts), /cursor hash mismatch/);
    for (const valid of [url,b64,hash.toUpperCase()]) {
      const scan = await fixture(valid, 'buy:seen').fetchInboundTransfersSince(hot,opts);
      assert.deepEqual(scan.transfers, []);
      assert.equal(scan.nextCursor,null);
    }
  });
  test('v' + (v3 ? 3 : 2) + ' malformed 1.05 GRAM deposit cannot pay or advance a real runner', async () => {
    for (const bad of invalid) {
      const engine = new PresaleHotWalletEngine({hotWalletAddress:hot, open:true});
      const order = await engine.createOrderIntent(buyer,null,now,{skuId:'chest_bronze'});
      let sends = 0;
      const runner = new PresalePayoutRunner({engine, execute:true, tonCenter:fixture(bad,order.memo), logger:{},
        a9Broadcaster:async()=>{ sends++; },tonRefundBroadcaster:async()=>{ sends++; }});
      const result = await runner.tick(now);
      assert.equal(result.errors[0].code,'INBOUND_SCAN_FAILED');
      assert.equal(result.confirmed + result.queued + sends, 0);
      assert.equal((await engine.getOrder(order.orderId)).status,'PENDING_PAYMENT');
      assert.deepEqual(await engine.repo.listOpenPayouts(),[]);
      assert.equal(await engine.repo.getScanCursor(hot),null);
    }
  });
}
