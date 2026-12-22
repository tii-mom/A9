import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateOpsFunds } from '../src/ops-funds.mjs';

const zero = {
  completedGrossNano: '0', deliveryFeesNano: '0', lockedNano: '0', unpaidQuoteNano: '0',
  unmatchedNano: '0', internalTopupNano: '0', paidRefundNano: '0', pendingRefundNano: '0',
  saleRefundNano: '0', operatingReserveNano: '0', reconciled: true,
};
const sold = { ...zero, completedGrossNano: '1050000000', deliveryFeesNano: '60000000', operatingReserveNano: '90000000' };

test('cold start, no exchange rate or trusted reserve', () => {
  const result = simulateOpsFunds(zero);
  assert.equal(result.poolNano, '0');
  assert.equal(result.exchangedUsdt, null);
  assert.equal(result.estimatedUsdMicros, null);
  assert.ok(result.targets.every(t => t.progressBps === null && t.gapUsdMicros === null));
  for (const patch of [{ reconciled: false }, { operatingReserveNano: null }]) {
    assert.equal(simulateOpsFunds({ ...sold, ...patch }, { gramUsd: '1' }).poolNano, null);
  }
  assert.equal(simulateOpsFunds({ ...zero, operatingReserveNano: '1' }).poolNano, '0');
});

test('only completed principal less earmark participates, all excluded flows stay out', () => {
  const result = simulateOpsFunds({ ...sold, lockedNano: '5000000000', unpaidQuoteNano: '8000000000',
    unmatchedNano: '1200', internalTopupNano: '9000000000', pendingRefundNano: '500000000',
    paidRefundNano: '1000000000', rewardPool: '7000000000', teamPool: '1200000000' });
  assert.equal(result.poolNano, '630000000');
  assert.equal(result.operationsNano, '270000000');
  assert.equal(result.rewardPool, undefined);
  assert.equal(result.teamPool, undefined);
});

test('partial sale refund is deducted once even after confirmation', () => {
  for (const field of ['pendingRefundNano', 'paidRefundNano']) {
    const result = simulateOpsFunds({ ...sold, [field]: '200000000', saleRefundNano: '200000000' });
    assert.equal(result.poolNano, '490000000');
  }
  assert.throws(() => simulateOpsFunds({ ...sold, saleRefundNano: '1' }), /MISMATCH/);
});

test('integer split, configurable targets input and precision above Number.MAX_SAFE_INTEGER', () => {
  const res = simulateOpsFunds({ ...zero, completedGrossNano: '2320000000001' }, { poolBps: '5000', gramUsd: '1.000000' });
  assert.equal(res.operationsNano, '1160000000001');
  assert.deepEqual(res.targets.map(t => t.progressBps), ['10000', '2320', '1160']);
  assert.deepEqual(res.targets.map(t => t.gapUsdMicros), ['0', '3840000000', '8840000000']);
  const large = '9007199254740993';
  assert.equal(simulateOpsFunds({ ...zero, completedGrossNano: large }, { poolBps: '10000' }).poolNano, large);
  assert.equal(simulateOpsFunds(sold, { poolBps: '0' }).poolNano, '0');
});

test('reject unsafe numeric input and impossible costs', () => {
  for (const gramUsd of ['0', '', 1.1, ' 4', '2e3', '-1', '1.0000001']) assert.throws(() => simulateOpsFunds(zero, { gramUsd }));
  for (const poolBps of [1, '-1', '10001', '70%']) assert.throws(() => simulateOpsFunds(zero, { poolBps }));
  for (const lockedNano of [null, 9, '1.5', '-1', '1e2']) assert.throws(() => simulateOpsFunds({ ...sold, lockedNano }));
  assert.throws(() => simulateOpsFunds({ ...zero, deliveryFeesNano: '1' }));
});
