import test from 'node:test';
import assert from 'node:assert/strict';
import { PresaleHotWalletEngine, derivePayoutQueryId } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const hot = '0:' + '31'.repeat(32), buyer = '0:' + '45'.repeat(32);
const hex = '3a'.repeat(32), alias = Buffer.from(hex, 'hex').toString('base64');

async function fixture(backend, flow, queue = true, txHash = hex) {
  const db = backend === 'sqlite' ? createSqliteD1(FRESH_SCHEMA) : null;
  const opts = { hotWalletAddress: hot, open: true };
  const e = db ? new D1PresaleStore({ db, ...opts }) : new PresaleHotWalletEngine(opts);
  const { repo } = e;
  const start = 1780000000;
  const order = await e.createOrderIntent(buyer, null, start, { skuId: 'chest_bronze' });
  const now = flow === 'REFUND' ? order.expiresAt + 1 : start + 1;
  const tx = { txHash, from: buyer, to: hot, valueNano: '1050000000', utime: now, finality: 'finalized',
    memo: flow === 'ANOMALY' ? '' : order.memo };
  assert.equal((await e.ingestInbound(tx, now)).action, flow === 'A9' ? 'CONFIRM' : flow);
  if (flow === 'ANOMALY') await e.resolveAnomaly(txHash, { decision: 'REFUND', operator: 'test', faultParty: 'SYSTEM' }, now);
  if (flow === 'A9' && queue) assert.equal(await e.queueConfirmedPayouts(now), 1);
  const [p] = await repo.listOpenPayouts();
  let sends = 0;
  const send = async () => { sends++; return { txHash: 'aa'.repeat(32) }; };
  const tick = () => e.processPayouts(now + 1, { a9Broadcaster: send, refundBroadcaster: send });
  async function addAlias() {
    if (db) return db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,order_id,sender,value_nano,memo,decision,reason,created_at,anomaly_status,fee_nano)
      SELECT ?,order_id,sender,value_nano,memo,decision,reason,created_at,anomaly_status,fee_nano FROM presale_inbound_txs`).bind(alias).run();
    repo.inbound.set(alias, { ...repo.inbound.get(hex), txHash: alias });
  }
  async function otherRefund(status) {
    const id = 'refund:' + alias;
    const queryId = await derivePayoutQueryId({ kind: 'REFUND', orderId: p.orderId, inboundTxHash: alias });
    if (db) await db.prepare(`INSERT INTO presale_payouts(payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,attempts,created_at,updated_at)
      VALUES (?,?,?,'REFUND',?,'1020000000',?,?,0,?,?)`).bind(id, p.orderId, alias, buyer, queryId, status, now, now).run();
    else repo.payouts.set(id, { ...p, payoutId: id, kind: 'REFUND', amount: '1020000000', inboundTxHash: alias, queryId, status });
    return id;
  }
  async function otherSale() {
    const id = 'a9:restored';
    const short = '0X' + txHash.replace(/^0+/, '').toUpperCase();
    const queryId = await derivePayoutQueryId({ kind: 'A9', orderId: 'restored', inboundTxHash: short });
    if (db) await db.prepare(`INSERT INTO presale_payouts(payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,attempts,created_at,updated_at)
      VALUES (?,'restored',?,'A9',?,'2002000000000',?,'CONFIRMED',1,?,?)`).bind(id, short, buyer, queryId, now, now).run();
    else repo.payouts.set(id, { payoutId: id, orderId: 'restored', kind: 'A9', amount: '2002000000000',
      inboundTxHash: short, queryId, status: 'CONFIRMED', attempts: 1, recipient: buyer, createdAt: now, updatedAt: now });
    return id;
  }
  return { e, repo, now, order, p, addAlias, otherRefund, otherSale, tick, sends: () => sends };
}

for (const backend of ['memory', 'sqlite']) {
  test(backend + ': duplicate payment blocks A9 before queue and reservation settlement', async () => {
    const f = await fixture(backend, 'A9', false);
    await f.addAlias();
    const before = await f.repo.getReservation(f.order.orderId);
    assert.equal(await f.e.queueConfirmedPayouts(f.now), 0);
    assert.equal((await f.repo.getOrder(f.order.orderId)).lastError, 'INBOUND_HASH_CONFLICT');
    assert.deepEqual(await f.repo.getReservation(f.order.orderId), before);
    assert.deepEqual(await f.repo.listOpenPayouts(), []);
  });
  const padded = 'fb'.padStart(64, '0');
  test(backend + ': an older sale on another order with shortened 0X hash blocks queueing', async () => {
    const f = await fixture(backend, 'A9', false, padded);
    await f.otherSale();
    assert.equal(await f.e.queueConfirmedPayouts(f.now), 0);
    assert.equal((await f.repo.getOrder(f.order.orderId)).lastError, 'INBOUND_HASH_CONFLICT');
    assert.deepEqual(await f.repo.listOpenPayouts(), []);
  });
  for (const flow of ['A9', 'REFUND', 'ANOMALY']) {
    const name = backend + ' ' + flow;
    test(name + ': historical duplicate encodings never reach either broadcaster', async () => {
      const f = await fixture(backend, flow);
      await f.addAlias();
      const ids = [f.p.payoutId];
      if (flow !== 'A9') ids.push(await f.otherRefund('PENDING'));
      assert.equal((await f.tick()).review, ids.length);
      for (const id of ids) {
        const p = await f.repo.getPayout(id);
        assert.equal(p.status, 'NEEDS_REVIEW');
        assert.equal(p.lastError, 'INBOUND_HASH_CONFLICT');
        assert.equal(p.attempts, 0);
      }
      await f.tick();
      assert.equal(f.sends(), 0);
    });
    test(name + ': a confirmed alternate refund alone blocks the pending payout', async () => {
      const f = await fixture(backend, flow);
      const other = await f.otherRefund('CONFIRMED');
      assert.equal((await f.tick()).review, 1);
      assert.equal((await f.repo.getPayout(other)).status, 'CONFIRMED');
      assert.equal(f.sends(), 0);
    });
    test(name + ': a confirmed sale on another order blocks the same deposit, even during claim', async () => {
      for (const at of ['pending', 'before-claim', 'after-claim']) {
        const f = await fixture(backend, flow, true, padded);
        if (at === 'pending') await f.otherSale();
        else {
          const claim = f.repo.claimPayout.bind(f.repo);
          f.repo.claimPayout = async (...args) => {
            if (at === 'before-claim') await f.otherSale();
            const claimed = await claim(...args);
            if (at === 'after-claim') await f.otherSale();
            return claimed;
          };
        }
        const result = await f.tick();
        if (at === 'pending') assert.equal(result.review, 1);
        else assert.equal(result.errors.length, 1);
        const p = await f.repo.getPayout(f.p.payoutId);
        assert.equal(p.status, { pending: 'NEEDS_REVIEW', 'before-claim': 'PENDING', 'after-claim': 'BROADCASTING' }[at]);
        assert.equal((await f.repo.getPayout('a9:restored')).status, 'CONFIRMED');
        await f.tick();
        assert.equal(f.sends(), 0);
      }
    });
    test(name + ': retry of the same instruction is not a competing payout', async () => {
      const f = await fixture(backend, flow, true, padded);
      await f.repo.patchPayout(f.p.payoutId, { status: 'RETRY', attempts: 1, updatedAt: f.now - 1000 });
      const result = await f.tick();
      assert.deepEqual(result.errors, []);
      assert.equal(result.broadcast, 1);
      assert.equal((await f.repo.getPayout(f.p.payoutId)).attempts, 2);
      await f.tick();
      assert.equal(f.sends(), 1);
    });
    test(name + ': missing lookup or row cannot authorize a payout', async () => {
      for (const lookup of [undefined, async () => null]) {
        const f = await fixture(backend, flow);
        f.repo.getInbound = lookup;
        assert.equal((await f.tick()).review, 1);
        assert.equal((await f.repo.getPayout(f.p.payoutId)).status, 'NEEDS_REVIEW');
        assert.equal(f.sends(), 0);
      }
    });
    for (const after of [false, true]) {
      test(name + ': duplicate introduced ' + (after ? 'after' : 'before') + ' claim stops broadcast', async () => {
        const f = await fixture(backend, flow);
        const claim = f.repo.claimPayout.bind(f.repo);
        let calls = 0;
        f.repo.claimPayout = async (...args) => {
          calls++;
          if (!after) await f.addAlias();
          const result = await claim(...args);
          if (after) await f.addAlias();
          return result;
        };
        await f.tick();
        assert.equal(calls, 1);
        const p = await f.repo.getPayout(f.p.payoutId);
        assert.equal(p.status, after ? 'BROADCASTING' : 'PENDING');
        assert.equal(p.attempts, after ? 1 : 0);
        await f.tick();
        assert.equal(f.sends(), 0);
      });
    }
  }
}
