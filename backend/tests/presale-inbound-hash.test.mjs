import test from 'node:test';
import assert from 'node:assert/strict';
import { PresaleHotWalletEngine, derivePayoutCandidateQueryIds, derivePayoutQueryId } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { createSqliteD1, createMiniflareD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const hot = '0:' + '11'.repeat(32), from = '0:' + '22'.repeat(32), at = 1700000000;
const hex = 'fbff'.repeat(16);
const base64 = Buffer.from(hex, 'hex').toString('base64');
const url = Buffer.from(hex, 'hex').toString('base64url');
const mixed = 'FbFf'.repeat(16);
const forms = [hex, mixed, '0X' + mixed, base64, base64.slice(0,-1), url, url + '=', '0x' + hex, hex.toUpperCase(), '0X' + hex.toUpperCase()];
const tx = txHash => ({ txHash, from, to:hot, finality:'finalized', memo:'unmatched', valueNano:'1050000000', utime:at });
const setup = db => {
  const options = { hotWalletAddress:hot, open:true };
  return db ? new D1PresaleStore({ ...options, db }) : new PresaleHotWalletEngine(options);
};
const seed = (e, txHash) => e.repo.commitInbound({ inbound: {
  txHash, sender:from, orderId:null, memo:'unmatched', valueNano:'1050000000', decision:'ANOMALY', reason:'no_matching_order',
  createdAt:at, anomaly:{status:'OPEN',refundTo:from},
} });

async function concurrent(e) {
  const results = await Promise.all(forms.map(h => e.ingestInbound(tx(h), at)));
  assert.equal(results.filter(r => r.applied).length, 1);
  assert.equal(results.filter(r => r.action === 'REPLAY').length, forms.length - 1);
  const deposits = await e.listAnomalies();
  assert.equal(deposits.length, 1);
  assert.ok(forms.includes(deposits[0].txHash));
  for (const h of forms) assert.equal((await e.repo.getInbound(h)).txHash, deposits[0].txHash);
  assert.deepEqual(await e.repo.listOpenPayouts(), []);
}
for (const backend of ['memory','sqlite']) {
  const make = () => setup(backend === 'sqlite' ? createSqliteD1(FRESH_SCHEMA) : null);
  test(backend + ': concurrent full hash representations claim one ledger row', async () => {
    await concurrent(make());
  });
  test(backend + ': legacy keys replay in both directions and preserve refund identity', async () => {
    for (const old of [hex,base64,url,mixed,"0X"+mixed]) {
      const e = make();
      assert.equal(await seed(e,old),'OK');
      for (const h of forms) {
        assert.equal((await e.planInbound(tx(h),at)).action,'REPLAY');
        assert.equal((await e.ingestInbound(tx(h),at)).applied,false);
        assert.equal((await e.repo.getInbound(h)).txHash,old);
      }
      assert.equal((await e.listAnomalies()).length,1);
      await e.resolveAnomaly(old === hex ? base64 : hex, { decision:'REFUND',faultParty:'SYSTEM',operator:'test' },at+1);
      const [p] = await e.repo.listOpenPayouts();
      assert.equal(p.payoutId,'refund:' + old);
      assert.equal(p.inboundTxHash,old);
      assert.equal(p.queryId,await derivePayoutQueryId({kind:'REFUND',inboundTxHash:old}));
      assert.equal((await e.ingestInbound(tx(url),at+2)).action,'REPLAY');
      assert.equal((await e.repo.listOpenPayouts()).length,1);
    }
  });
  test(backend + ': a race after planning must not update an order or queue a refund', async () => {
    const e = make();
    const order = await e.createOrderIntent(from,null,at,{skuId:'chest_bronze'});
    const before = await e.getOrder(order.orderId);
    const commit = e.repo.commitInbound.bind(e.repo);
    e.repo.commitInbound = async args => {
      e.repo.commitInbound = commit;
      assert.equal(await seed(e,hex),'OK');
      return commit(args);
    };
    const late = order.expiresAt + 1;
    const result = await e.ingestInbound({...tx(base64),memo:order.memo,utime:late},late);
    assert.equal(result.action,'REPLAY');
    assert.deepEqual(await e.getOrder(order.orderId),before);
    assert.equal((await e.listAnomalies()).length,1);
    assert.deepEqual(await e.repo.listOpenPayouts(),[]);
  });
  test(backend + ': new orders, payouts and deterministic query IDs retain the first observed representation', async () => {
    for (const late of [false,true]) {
      const e = make();
      const order = await e.createOrderIntent(from,null,at,{skuId:'chest_bronze'});
      const now = late ? order.expiresAt+1 : at;
      const payment = {...tx(hex),memo:order.memo,utime:now};
      assert.equal((await e.ingestInbound(payment,now)).action,late?'REFUND':'CONFIRM');
      assert.equal((await e.ingestInbound({...payment,txHash:base64},now)).action,'REPLAY');
      await e.queueConfirmedPayouts(now);
      assert.equal((await e.getOrder(order.orderId)).inboundTxHash,hex);
      const payouts = await e.repo.listOpenPayouts();
      assert.equal(payouts.length,1);
      const [p] = payouts;
      assert.equal(p.inboundTxHash,hex);
      assert.equal(p.queryId,await derivePayoutQueryId({kind:late?'REFUND':'A9',orderId:order.orderId,inboundTxHash:hex}));
      assert.equal(payment.txHash,hex);
    }
  });
  test(backend + ': short prefixed hex resolves to the original full digest', async () => {
    for (const old of ['0XfB', '0x000fb', '0x0']) {
      const e = make();
      const full = old.slice(2).padStart(64, '0').toLowerCase();
      const scanner = Buffer.from(full, 'hex').toString('base64');
      assert.equal(await seed(e,old), 'OK');
      assert.equal((await e.ingestInbound(tx(scanner),at)).action, 'REPLAY');
      assert.equal((await e.repo.getInbound(full)).txHash, old);
      assert.equal((await e.listAnomalies()).length, 1);
    }
  });
  test(backend + ': invalid Base64 padding bits and mixed alphabets cannot be posted', async () => {
    const e = make();
    for (const h of [base64.slice(0,42) + 'B=', base64.replace('+','-')]) {
      assert.equal((await e.ingestInbound(tx(h),at)).action, 'REJECT');
    }
    assert.equal((await e.listAnomalies()).length, 0);
  });
  test(backend + ': case-sensitive Base64 and opaque fixture identifiers remain distinct', async () => {
    const e=make();
    for(const h of ['Fixture','fixture',base64,base64.replace('v','V')]) {
      assert.equal((await e.ingestInbound(tx(h),at)).action,'ANOMALY');
    }
    assert.equal((await e.listAnomalies()).length,4);
  });
}
test('workerd D1: competing encodings commit once', async t => {
  const service = await createMiniflareD1();
  if (!service) return t.skip('Miniflare not installed');
  t.after(() => service.dispose());
  await concurrent(setup(service.db));
});

test('restoring before the inbound row finds all historical A9 and refund IDs at each attempt', async () => {
  for (const kind of ['REFUND','A9']) {
    const orderId = kind === 'A9' ? 'checkout' : null;
    for (const current of [base64, mixed, url]) {
      const { queryIds, attemptByQueryId } = await derivePayoutCandidateQueryIds({ kind, orderId, inboundTxHash:current });
      assert.equal(new Set(queryIds).size, queryIds.length);
      for (const inboundTxHash of forms) {
        for (const attempt of [1,2,3,4,5]) {
          const id = await derivePayoutQueryId({kind, orderId, inboundTxHash, attempt});
          assert.ok(queryIds.includes(id));
          assert.equal(attemptByQueryId.get(id), attempt);
        }
      }
    }
  }
});
test('D1 conflicting historical rows halt instead of silently selecting a refund', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const e = setup(db);
  await seed(e,mixed);
  await db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,sender,value_nano,memo,decision,reason,created_at)
    SELECT ?,sender,value_nano,memo,decision,reason,created_at FROM presale_inbound_txs`).bind(base64).run();
  await assert.rejects(e.planInbound(tx(url),at),{code:'INBOUND_HASH_CONFLICT'});
  await assert.rejects(e.resolveAnomaly(hex,{decision:'REFUND',faultParty:'SYSTEM',operator:'test'},at+1),
    {code:'INBOUND_HASH_CONFLICT'});
  assert.deepEqual(await e.repo.listOpenPayouts(), []);
});
