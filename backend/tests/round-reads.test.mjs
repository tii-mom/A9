import test from 'node:test';
import assert from 'node:assert/strict';
import { readRoundsInBatches, readRoundsInBatchesSettled } from '../src/round-reads.mjs';

test('round reads run in bounded batches and preserve round order', async () => {
  let active = 0;
  let maximum = 0;
  const result = await readRoundsInBatches([1, 2, 3, 4, 5, 6], async (id) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, (7 - id) * 3));
    active -= 1;
    return id;
  });
  assert.equal(maximum, 3);
  assert.deepEqual(result, [1, 2, 3, 4, 5, 6]);
});

test('a failed read waits for all started reads before rejecting and starts no later batch', async () => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const started = [];
  let completed = false;
  const work = readRoundsInBatches([1, 2, 3, 4], async (id) => {
    started.push(id);
    if (id === 1) throw new Error('upstream failure');
    if (id === 2) await pending;
    return id;
  }).finally(() => { completed = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(completed, false);
  assert.deepEqual(started, [1, 2, 3]);
  finish();
  await assert.rejects(work, /upstream failure/);
  assert.deepEqual(started, [1, 2, 3]);
});

test('settled batch reads isolate historical failures, wait for in-flight reads, and still stop on fatal lease loss', async () => {
  let finishRound2;
  const pendingRound2 = new Promise((resolve) => { finishRound2 = resolve; });
  const started = [];
  let finishedRound2 = false;
  const work = readRoundsInBatchesSettled([1, 2, 3, 4, 5, 6], async (id) => {
    started.push(id);
    if (id === 1) throw new Error('historical round timeout');
    if (id === 2) {
      await pendingRound2;
      finishedRound2 = true;
    }
    return { roundId: id };
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(started, [1, 2, 3], 'must wait for batch 1 to settle before starting batch 2');
  assert.equal(finishedRound2, false);
  finishRound2();
  const outcome = await work;
  assert.equal(finishedRound2, true);
  assert.deepEqual(started, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(outcome.items.map((item) => item.roundId), [2, 3, 4, 5, 6]);
  assert.deepEqual(outcome.errors.map((err) => err.roundId), [1]);

  const fatalStarted = [];
  const fatalErr = Object.assign(new Error('CRON_LEASE_REVOKED'), { code: 'CRON_LEASE_REVOKED' });
  await assert.rejects(
    readRoundsInBatchesSettled([1, 2, 3, 4], async (id) => {
      fatalStarted.push(id);
      if (id === 2) throw fatalErr;
      return id;
    }, { isFatalError: (err) => err?.code === 'CRON_LEASE_REVOKED' }),
    /CRON_LEASE_REVOKED/,
  );
  assert.deepEqual(fatalStarted, [1, 2, 3], 'fatal error must stop before later batches');
});
