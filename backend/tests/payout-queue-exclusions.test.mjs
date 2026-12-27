import assert from 'node:assert/strict';
import test from 'node:test';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import { MemoryPresaleRepo } from '../src/presale-hotwallet.mjs';
import { createOldPathEngineView } from '../src/single-case-refund-runner.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const recipient = '0:' + '2'.repeat(64);
const payout = (i, orderId, kind, status, ambiguous = false) => ({
  payoutId: 'pay-' + i, orderId, kind, status, ambiguous,
  recipient, inboundTxHash: 'in-' + i, amount: '1',
  queryId: String(i + 1), attempts: 0, createdAt: i + 1, updatedAt: i + 1,
});
const approved = Array.from({ length: 501 }, (_, i) =>
  payout(i, 'approved-' + i, 'REFUND', 'SENT'));
const eligible = [
  payout(501, null, 'REFUND', 'SENT'),
  payout(502, 'a9-delivered', 'A9', 'SENT'),
  payout(503, 'a9-pending', 'A9', 'PENDING'),
  payout(504, 'a9-ambiguous', 'A9', 'RETRY', true),
  payout(505, 'a9-retry', 'A9', 'RETRY'),
  payout(506, 'review', 'REFUND', 'NEEDS_REVIEW'),
  ...Array.from({ length: 55 }, (_, i) =>
    payout(507 + i, 'extra-' + i, 'A9', 'PENDING')),
];
const all = [...approved, ...eligible];
const exclusions = new Set(approved.map(p => p.orderId));
const ids = rows => rows.map(p => p.payoutId);

async function assertQueue(repo) {
  // The unwrapped legacy selector keeps its existing FIFO batch behavior.
  assert.deepEqual(ids(await repo.listOpenPayouts({ limit: 50 })),
    ids(approved.slice(0, 50)));

  // Single-case refunds must be excluded before LIMIT even beyond the
  // old 50-row batch and the D1 repository's 500-row safety cap.
  const old = createOldPathEngineView({ repo }, exclusions).repo;
  const expected = eligible.filter(p => p.status !== 'NEEDS_REVIEW');
  assert.deepEqual(ids(await old.listOpenPayouts({ limit: 50 })),
    ids(expected.slice(0, 50)));
  assert.deepEqual(ids(await old.listOpenPayouts({ limit: 1 })),
    [eligible[0].payoutId]); // an unassociated (NULL order_id) refund remains eligible
  assert.deepEqual(ids(await old.listOpenPayouts({ limit: 50, reconcileOnly: true })),
    ids([eligible[0], eligible[1], eligible[3]]));
  assert.deepEqual(ids(await old.listOpenPayouts({ limit: null })), ids(expected));

  // Empty exclusions are transparent; explicit invalid exclusions fail closed.
  assert.equal(createOldPathEngineView({ repo }, new Set()).repo, repo);
  await assert.rejects(repo.listOpenPayouts({ excludedOrderIds: [null] }), TypeError);
}

test('D1 excludes single-case refunds before FIFO payout batching', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const insert = p => db.prepare(
    `INSERT INTO presale_payouts
      (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id,
       status, attempts, ambiguous, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(p.payoutId, p.orderId, p.inboundTxHash, p.kind, p.recipient,
    p.amount, p.queryId, p.status, p.attempts, p.ambiguous, p.createdAt, p.updatedAt);
  await db.batch(all.map(insert));
  await assertQueue(new D1PresaleRepo({ db }));
});

test('memory repository mirrors single-case exclusion before payout batching', async () => {
  const repo = new MemoryPresaleRepo();
  for (const p of all) repo.payouts.set(p.payoutId, { ...p });
  await assertQueue(repo);
});

test('Memory queues preserve ties, isolation and legacy timestamp order across page cutoffs', async () => {
  const repo = new MemoryPresaleRepo();
  const rows = Array.from({length: 43}, (_, i) => ({
    ...payout(i, 'o' + i, 'A9', 'PENDING'), createdAt: 50 - (i % 7),
  }));
  for (const row of rows) {
    repo.payouts.set(row.payoutId, row);
    repo.orders.set(row.orderId, {...row, status: 'COMPLETED', openMode: 'BOOST'});
  }
  for (const time of [50, 'bad timestamp']) {
    rows[5].createdAt = time;
    const expected = [...rows].sort((a,b) => a.createdAt - b.createdAt).slice(0, 4);
    const page = await repo.listOpenPayouts({limit: 4});
    assert.deepEqual(ids(page), ids(expected));
    assert.notEqual(page[0], expected[0]);
  }
  const boost = await repo.listCompletedBoostOrdersNeedingChest({limit: 3});
  assert.deepEqual(ids(boost), ['pay-6', 'pay-13', 'pay-20']);
  assert.deepEqual(await repo.listOrdersByStatus('COMPLETED', {limit: 3}), boost);
  assert.equal((await repo.listOrdersByStatus('COMPLETED', {limit: null})).length, rows.length);
});
