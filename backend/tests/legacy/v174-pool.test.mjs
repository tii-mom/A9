import assert from 'node:assert/strict';
import test from 'node:test';
import { PoolLedger, decodePoolViews } from '../src/v174-pool.mjs';
import { replay } from '../../ops/v174/pools.mjs';

const A9 = 1000000000n;
const small = [[100n * A9, 0n]];
const dt = 129600;

test('consumed slots and outstanding burns cannot still be counted as available funds', () => {
  assert.throws(() => decodePoolViews({
    schedule:[2435,2435,0,0,-1], budget:[2435,0,0,2435], protocol:[2435,0,0,2435,0,0,0,0,0,0],
  }), /funding progress/);
  assert.throws(() => decodePoolViews({
    schedule:[2435,0,2435,0,0], budget:[2435,0,1,0],
    protocol:[0,0,2435,0,0,0,0,0,0,10_000_000_000n * A9],
  }), /combined reserves/);
  const ledger = new PoolLedger();
  ledger.fund(2435,0);
  const roundId = ledger.open(1);
  assert.throws(() => ledger.settle({roundId,at:1+dt,candles:7,tickets:[[100n*A9,1n]]}), /minimum stake/);
  assert.equal(ledger.settle({roundId,at:1+dt,candles:7,tickets:small}).rewardBurnRaw,1n);
});

test('an abort before hour six cannot contain late deposits, rejected input preserves the reservation', () => {
  for (const second of [21599, 21600, 21601]) {
    const ledger = new PoolLedger();
    ledger.fund(7000000000n * A9, 0n);
    const roundId = ledger.open(1000000);
    const abort = tickets => ledger.settle({ roundId, at: 1000000 + second, candles: 'abort', tickets });
    const mixed = [[109000000007n, 233000000019n]];
    if (second < 21600) {
      const reserved = ledger.views();
      assert.throws(() => abort(mixed), /late stake/);
      assert.deepEqual(ledger.views(), reserved);
      assert.equal(abort(small).shares[0].principalRaw, 100n * A9);
    } else {
      assert.equal(abort(mixed).shares[0].principalRaw, 342000000026n);
    }
    assert.equal(ledger.views().remainingSlots, 2435);
  }
});

test('three getters separate reserved user funds from team funds and accept canonical TVM flags', () => {
  const inputs = {
    schedule: [2435, 0, 2435, '-1', '0'],
    budget: ['7000000000000000000', '1200000000000000000', '2874743326488706', '0'],
    protocol: [1, 0, '6997125256673511294', 0, '1200000000000000000', 0, 0, 0, 0, 0],
  };
  const p = new PoolLedger();
  p.fund(inputs.budget[0], inputs.budget[1]);
  p.open(1);
  const state = decodePoolViews(inputs);
  assert.deepEqual(state, p.views());
  assert.deepEqual(p.verify(inputs), state);
  assert.equal(state.teamBaseRaw, 492813141683778n);
  for (const [key, view] of Object.entries(inputs)) {
    for (const broken of [view.slice(1), [...view, 0], Array(view.length)]) {
      assert.throws(() => decodePoolViews({ ...inputs, [key]: broken }));
    }
    for (const i of view.keys()) {
      const broken = view.with(i, null);
      assert.throws(() => decodePoolViews({ ...inputs, [key]: broken }));
    }
  }
  for (const [key, i, val] of [
    ['schedule', 3, 1], ['schedule', 0, 2434], ['schedule', 2, 0], ['schedule', 4, true],
    ['budget', 0, '7000000000000000001'], ['budget', 2, '2874743326488707'], ['budget', 3, 1],
    ['protocol', 0, 4294967296], ['protocol', 0, 0], ['protocol', 1, 1], ['protocol', 2, 2 ** 60],
    ['protocol', 3, -1], ['protocol', 4, 1], ['protocol', 6, 1n << 64n], ['protocol', 7, 1],
    ['protocol', 8, 1], ['protocol', 9, '01'], ['protocol', 9, 1n << 128n],
  ]) assert.throws(() => decodePoolViews({ ...inputs, [key]: inputs[key].with(i, val) }));
});

test('205 is recoverable by funding. Active deposits and excess cumulative deposits do not change either pool', () => {
  const p = new PoolLedger();
  p.fund(2434, 0);
  assert.throws(() => p.open(1), /205/);
  assert.equal(p.views().endAt, 0n);
  p.fund(1, 0);
  assert.equal(p.open(1), 1);
  const before = p.views();
  assert.throws(() => p.open(2));
  assert.throws(() => p.fund(1, 1));
  assert.deepEqual(p.views(), before);
  p.settle({ roundId: 1, at: dt + 1, candles: 8, tickets: small });
  p.fund(7000000000n * A9 - 2435n, 1200000000n * A9);
  const full = p.views();
  assert.throws(() => p.fund(1, 0));
  assert.throws(() => p.fund(0, 1));
  assert.deepEqual(p.views(), full);
});

test('batch after a miss uses the remaining 2,434 slots, returning both budget parts on empty or abort', () => {
  const p = new PoolLedger();
  p.fund(100n * A9, 5n * A9);
  p.open(1);
  const first = p.settle({ roundId: 1, at: dt + 1, candles: 7, tickets: small });
  assert.equal(first.rewardBurnRaw, 20533881n);
  assert.equal(first.rewardBudgetRaw, 41067761n);
  assert.equal(first.allocatedRaw, 0n);
  p.fund(100n * A9, 5n * A9);
  const after = p.views();
  assert.equal(after.baseRaw, 82152396n);
  assert.equal(after.carryRaw, 20533880n);
  const between = {
    schedule: [2435, 1, 2434, false, false],
    budget: [200n * A9, 10n * A9, 82152396, 20533880],
    protocol: [1, 0, 199958932239, 20533880, 9997946612, 0, 0, 0, 0, 0],
  };
  assert.deepEqual(p.verify(between), after);
  assert.throws(() => p.verify({ ...between, budget: between.budget.with(3, 20533879),
    protocol: between.protocol.with(3, 20533879) }), /budgetCarryRaw/);
  for (const [id, aborted] of [[2, false], [3, true]]) {
    const start = 1 + (id - 1) * dt;
    p.open(start);
    const active = p.views();
    assert.equal(active.remainingSlots, 2434);
    assert.equal(active.poolRemainingRaw, after.poolRemainingRaw - after.baseRaw);
    assert.equal(active.budgetCarryRaw, after.carryRaw);
    assert.equal(active.carryRaw, 0n);
    const row = p.settle({ roundId: id, at: start + (aborted ? 1 : dt),
      candles: aborted ? 'abort' : 8, tickets: aborted ? small : [] });
    assert.equal(row.rewardBudgetRaw, aborted ? 102686276n : 0n);
    assert.equal(row.allocatedRaw, 0n);
    if (aborted) assert.equal(row.shares[0].principalRaw, 100n * A9);
    assert.deepEqual(p.views(), { ...after, currentRoundId: id });
  }
  p.open(1 + 3 * dt);
  const row = p.settle({ roundId: 4, at: 1 + 4 * dt, candles: 8, tickets: small });
  assert.equal(row.allocatedRaw, 102686276n);
  assert.equal(row.teamReleasedRaw, 4107619n);
  assert.equal(p.views().scheduledSettled, 2);
});

test('reject early, duplicate, foreign or impossible outcomes before touching reserved balances', () => {
  const p = new PoolLedger();
  p.fund(2435, 0);
  p.open(1);
  const prior = p.views();
  const ok = { roundId: 1, at: 1 + dt, candles: 8, tickets: small };
  for (const change of [{ roundId: 2 }, { at: dt }, { candles: 13 }, { candles: 'abort' }, { tickets: [[0, 0]] },
    { tickets: [[1, null]] }, { candles: 'abort', at: 86401 }, { candles: 'abort', at: dt + 604800 }]) {
    assert.throws(() => p.settle({ ...ok, ...change }));
    assert.deepEqual(p.views(), prior);
  }
  p.settle({ ...ok, candles: 'abort', at: 1 + dt + 604800 });
  assert.throws(() => p.settle(ok));
  assert.equal(p.views().scheduledSettled, 0);
});

test('six raw reward units split into two locked threes. Principal dust and burns are distinct', () => {
  const p = new PoolLedger();
  p.fund(6 * 2435, 0);
  p.open(1);
  const tickets = [[100n * A9 + 1n, 100n * A9 + 1n], [100n * A9 + 1n, 100n * A9 + 1n]];
  const win = p.settle({ roundId: 1, at: 1 + dt, candles: 8, tickets });
  assert.equal(win.allocatedRaw, 6n);
  assert.deepEqual(win.shares.map(s => s.lockedRaw), [3n, 3n]);
  assert.equal(win.rewardDustRaw, 0n);
  p.open(1 + dt);
  const miss = p.settle({ roundId: 2, at: 1 + 2 * dt, candles: 7, tickets });
  assert.deepEqual(miss.shares.map(s => s.principalRaw), [185n * A9, 185n * A9]);
  assert.equal(miss.principalDustRaw, 2n);
  assert.equal(miss.principalBurnRaw, 30n * A9 + 2n);
  assert.equal(miss.rewardBurnRaw, 3n);
});

test('alternating full pool replays both 1:10000 tickets and exactly 1,218 raw units of reward dust', () => {
  const { milestones, firstTicketAtMaturityRaw, final, totals } = replay('alternating');
  assert.equal(firstTicketAtMaturityRaw, 387445588090n);
  assert.deepEqual(milestones.map(m => m.roundId), [1, 309, 2435]);
  for (const m of milestones.slice(1)) {
    assert.deepEqual(m.shares[0], { principalRaw: 100n * A9, rewardRaw: 431168382135n,
      immediateRaw: 86233676427n, lockedRaw: 344934705708n });
  }
  assert.equal(final.endAt, 316576000n);
  assert.equal(final.successCount, 1218);
  assert.equal(totals.rewardDustRaw, 1218n);
  assert.equal(totals.allocatedRaw, 5250718685831621954n);
  assert.equal(totals.rewardBurnRaw, 1749281314168378046n);
  assert.equal(totals.teamReleasedRaw, 600246406570841889n);
  assert.equal(totals.teamBurnRaw, 599753593429158111n);
  const reverse = replay('evenWins');
  assert.equal(reverse.milestones.at(-2).carryRaw, 1437371663244353n);
  assert.equal(reverse.final.endAt, 316705600n);
});

test('only carry remains after 2,435 wins. All misses clear the final unit on 2,487 without erasing principal', () => {
  const wins = replay('wins'), misses = replay('misses');
  const lastSlot = wins.milestones.at(-2);
  assert.equal(lastSlot.carryRaw, 6998782500n * A9);
  assert.equal(lastSlot.teamCarryRaw, 1199791285714286410n);
  assert.equal(wins.final.carryOnly, true);
  assert.equal(wins.final.scheduledSettled, 2435);
  assert.equal(wins.milestones.at(-1).baseRaw, 0n);
  assert.equal(wins.milestones.at(-1).allocatedRaw, 500n * A9);
  assert.equal(wins.totals.teamReleasedRaw, 208799999999304n);
  assert.equal(misses.milestones.at(-2).carryRaw, 1n);
  assert.equal(misses.final.currentRoundId, 2487);
  assert.equal(misses.final.endAt, 323315200n);
  assert.equal(misses.final.carryOnly, false);
  assert.equal(misses.firstTicketAtMaturityRaw, 95n * A9);
  assert.equal(misses.totals.principalBurnRaw, 2487n * 5n * A9);
});

test('same 50 wins in two orders change the user allocation but preserve team releases', () => {
  const a = replay('winsFirst'), b = replay('missesFirst');
  assert.equal(a.totals.allocatedRaw, 143737166324435300n);
  assert.equal(b.totals.allocatedRaw, 146611909650924003n);
  for (const s of [a, b]) assert.equal(s.totals.teamReleasedRaw, 24640657084188900n);
});

test('last slot takes both remainders. A one-unit tail releases or burns the entire old team carry', () => {
  for (const pass of [true, false]) {
    // Add funds just before the last slot, leaving one unit above its cap.
    const initial = new PoolLedger();
    initial.fund(2435, 0);
    for (let n = 1; n < 2435; n++) {
      const roundId = initial.open(1 + dt * (n - 1));
      initial.settle({ roundId, at: 1 + dt * n, candles: 8, tickets: small });
    }
    initial.fund(500n * A9, 4001n * A9);
    const time = n => 1 + dt * n;
    initial.open(time(2434));
    initial.settle({ roundId: 2435, at: time(2435), candles: 8, tickets: small });
    const carry = initial.views();
    assert.equal(carry.carryRaw, 1n);
    assert.equal(carry.teamCarryRaw, 9n);
    assert.throws(() => initial.fund(1, 0));
    initial.open(time(2435));
    assert.equal(initial.views().carryOnly, true);
    assert.equal(initial.views().budgetCarryRaw, 1n);
    initial.settle({ roundId: 2436, at: time(2436), candles: 7, tickets: [] });
    assert.deepEqual(initial.views(), { ...carry, currentRoundId: 2436 });
    initial.open(time(2436));
    const row = initial.settle({ roundId: 2437, at: time(2437), candles: pass ? 8 : 7, tickets: small });
    assert.equal(row.teamReleasedRaw, pass ? 9n : 0n);
    assert.equal(row.teamBurnRaw, pass ? 0n : 9n);
    assert.equal(initial.views().teamCarryRaw, 0n);
    assert.equal(initial.views().endAt, BigInt(time(2437)));
    assert.throws(() => initial.open(time(2437)), /204/);
  }
});

test('fast fixture uses its own early, observation and abort boundaries with a 10 A9 pool', () => {
  const ledger = PoolLedger.fastFixture();
  ledger.fund(10n * A9,0n);
  const roundId = ledger.open(1000);
  const late = {roundId,candles:'abort',tickets:[[0n,100n*A9]]};
  for (const at of [1029,1120,1299]) assert.throws(() => ledger.settle({...late,at}));
  assert.equal(ledger.settle({...late,at:1300}).shares[0].principalRaw,100n*A9);
  assert.equal(ledger.views().remainingSlots,2435);
  const win = {roundId:ledger.open(1300),candles:8,tickets:small};
  assert.throws(() => ledger.settle({...win,at:1479}));
  assert.equal(ledger.settle({...win,at:1480}).allocatedRaw,4106776n);
  assert.equal(ledger.views().lastSuccessAt,1480n);
});
