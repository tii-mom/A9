import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeTicket, quoteTicket } from '../src/v174-ticket.mjs';

const A9 = 1_000_000_000n;
const rc = '0:' + 'aa'.repeat(32);
const owner = '0:' + 'bb'.repeat(32);
const settledAt = 1_750_000_000;
const duration = 14 * 86_400;
const ticket = Object.freeze([rc, owner, 1, 100n * A9, 100n * A9, 0, false, 0, false, false]);
const round = Object.freeze({
  roundId: 1, passed: true, aborted: false, settledAt, unlockSeconds: duration,
  totalStakedRaw: 100n * A9, rewardRaw: 500n * A9,
});
const preview = Object.freeze([500n * A9, 100n * A9, 400n * A9, 0n]);
const zero = Object.freeze([0, 0, 0, 0]);
const sample = Object.freeze({ ticket, round, preview, now: settledAt });
const confirmed = amount => ticket.with(6, true).with(7, amount);

test('v17.4 decodes raw addresses, safe integers, decimal strings and TVM flags', () => {
  const maxId = 4_294_967_295;
  const amount = '9007199254740993';
  const stack = [rc.toUpperCase(), owner, String(maxId), amount, amount, 0n, '-1', '1', 0, -1n];
  assert.deepEqual(decodeTicket(stack), {
    rc, owner, roundId: maxId, amountRaw: 9007199254740993n, earlyAmountRaw: 9007199254740993n,
    lateAmountRaw: 0n, principalDone: true, rewardClaimedRaw: 1n, exited: false, pending: true,
  });
});

test('v17.4 rejects missing, legacy, unsafe and contradictory ticket fields', () => {
  for (const stack of [null, {}, ticket.slice(0, 9), [...ticket, 0, 0], new Array(10)]) {
    assert.throws(() => decodeTicket(stack), /v17\.4/);
  }
  for (const [index, value] of [
    [0, '0:abcd'], [1, rc], [1, '-1:' + 'b'.repeat(64)], [2, 0], [2, 2 ** 32],
    [3, 100n * A9 + 1n], [4, -1n], [5, 1], [6, 1], [7, 1n], [8, true], [9, 'false'],
  ]) assert.throws(() => decodeTicket(ticket.with(index, value)), /v17\.4/);
  for (const value of [null, '', ' ', '0x0', '0.0', '+0', '0e0', [], false, 0.1, 2 ** 53, 1n << 128n]) {
    assert.throws(() => decodeTicket(ticket.with(5, value)), /lateAmountRaw/);
  }
});

test('v17.4 cumulative reward includes the immediate share exactly once across three claims', () => {
  let current = ticket;
  for (const [elapsed, released] of [[0, 0n], [duration / 2, 200n], [duration, 400n]]) {
    const input = { round, preview: preview.with(3, released * A9), now: settledAt + elapsed };
    const due = quoteTicket({ ...input, ticket: current });
    assert.equal(due.principalRaw, elapsed === 0 ? 100n * A9 : 0n);
    assert.equal(due.rewardRaw, elapsed === 0 ? 100n * A9 : 200n * A9);
    assert.equal(due.claimableRaw, 200n * A9);
    current = confirmed((released + 100n) * A9);
    const after = quoteTicket({ ...input, ticket: current });
    assert.equal(after.rewardClaimedRaw, current[7]);
    assert.equal(after.claimableRaw, 0n);
  }
  assert.equal(quoteTicket({ ...sample, preview: preview.with(3, 400n * A9),
    now: settledAt + duration + 1 }).claimableRaw, 600n * A9);
});

test('v17.4 first second and quarter-period use the rounded individual share', () => {
  const split = { ...round, totalStakedRaw: 300n * A9, rewardRaw: 400n * A9 };
  const odd = [133333333333n, 26666666666n, 106666666667n, 88183n];
  const first = quoteTicket({ round: split, ticket, preview: odd, now: settledAt + 1 });
  assert.equal(first.claimableRaw, 126666754849n);
  const next = quoteTicket({ round: split, ticket: confirmed(26666754849n),
    preview: odd.with(3, 26666666666n), now: settledAt + duration / 4 });
  assert.equal(next.claimableRaw, 26666578483n);
});

test('v17.4 small awards can round to zero or unlock only at maturity', () => {
  const split = { ...round, totalStakedRaw: 200n * A9, rewardRaw: 6n };
  const each = quoteTicket({ ...sample, round: split, preview: [3, 0, 3, 0] });
  assert.equal(each.lockedRaw * 2n, 6n); // Round-wide locked estimate would be 5.
  assert.equal(quoteTicket({ ...sample, round: { ...split, rewardRaw: 1n },
    preview: zero }).claimableRaw, 100n * A9);
  const unit = { ...round, rewardRaw: 1n };
  const before = { round: unit, ticket: confirmed(0), preview: [1, 0, 1, 0], now: settledAt + duration - 1 };
  assert.equal(quoteTicket(before).claimableRaw, 0n);
  assert.equal(quoteTicket({ ...before, now: before.now + 1, preview: [1, 0, 1, 1] }).claimableRaw, 1n);
});

test('v17.4 keeps all digits above the safe Number range and mirrors zero-duration timing', () => {
  // RoundController.unlockedLocked handles elapsed == 0 before duration == 0.
  const stake = 9007199254740993n;
  const input = {
    ticket: ticket.with(3, stake).with(4, String(stake)), now: settledAt,
    round: { ...round, totalStakedRaw: String(stake), rewardRaw: stake * 5n, unlockSeconds: 0 },
    preview: [stake * 5n, stake, stake * 4n, 0],
  };
  assert.equal(quoteTicket(input).claimableRaw, stake * 2n);
  const later = { ...input, now: settledAt + 1, preview: input.preview.with(3, stake * 4n) };
  assert.equal(quoteTicket(later).claimableRaw, stake * 6n);
  assert.equal(quoteTicket({ ...later, ticket: input.ticket.with(6, -1).with(7, stake * 5n) }).claimableRaw, 0n);
});

test('v17.4 miss rounds each tranche down separately, abort returns both in full', () => {
  const mixed = [rc, owner, 1, 348000000020n, 137000000003n, 211000000017n, 0, 0, 0, 0];
  for (const [aborted, expected] of [[0, 320050000017n], [-1, 348000000020n]]) {
    const input = { now: settledAt, preview: zero, round: { ...round, passed: false, aborted,
      totalStakedRaw: mixed[3], rewardRaw: 0 } };
    assert.equal(quoteTicket({ ...input, ticket: mixed }).claimableRaw, expected);
    assert.equal(quoteTicket({ ...input, ticket: mixed.with(6, true) }).claimableRaw, 0n);
    assert.throws(() => quoteTicket({ ...input, ticket: confirmed(1) }), /cumulative/);
  }
});

test('v17.4 full exit clears the ticket, while re-entry and retained late stakes stay payable', () => {
  const empty = [rc, owner, 1, 0, 0, 0, false, 0, true, false];
  const input = { ...sample, round: { ...round, passed: false, rewardRaw: 0, totalStakedRaw: 0 },
    ticket: empty, preview: zero };
  assert.equal(quoteTicket(input).claimableRaw, 0n);
  for (const index of [6, 9]) assert.throws(() => decodeTicket(empty.with(index, true)), /exit state/);
  const retained = [rc, owner, 1, 2000n * A9, 0, 2000n * A9, false, 0, false, false];
  assert.equal(quoteTicket({ ...input, ticket: retained,
    round: { ...input.round, totalStakedRaw: retained[3] } }).claimableRaw, 1800n * A9);
});

test('v17.4 pending suppresses all actionable amounts while keeping the confirmed reward', () => {
  const pending = confirmed(100n * A9).with(9, -1);
  const input = { ...sample, ticket: pending, now: settledAt + duration / 2, preview: preview.with(3, 200n * A9) };
  const due = quoteTicket(input);
  assert.equal(due.pending, true);
  assert.equal(due.rewardClaimedRaw, 100n * A9);
  assert.deepEqual([due.principalRaw, due.rewardRaw, due.claimableRaw], [null, null, null]);
  assert.throws(() => quoteTicket({ ...input, preview }), /get_reward_preview/);
});

test('v17.4 rejects wrong getters, stale values, impossible confirmations and invalid rounds', () => {
  for (const data of [null, [...preview, 0], preview.slice(0, 3), new Array(4),
    ...preview.map((amount, i) => preview.with(i, amount + 1n))]) {
    assert.throws(() => quoteTicket({ ...sample, preview: data }), /v17\.4/);
  }
  for (const now of [null, settledAt - 1, settledAt + 1, settledAt * 1000]) {
    assert.throws(() => quoteTicket({ ...sample, now }), /v17\.4/);
  }
  for (const edit of [{ roundId: 2 }, { passed: null }, { passed: false }, { aborted: true },
    { settledAt: 0 }, { rewardRaw: 0 }, { unlockSeconds: null }, { unlockSeconds: 2 ** 32 },
    { totalStakedRaw: 99n * A9 }, { rewardRaw: 500n * A9 + 1n },
    { totalStakedRaw: 2_000_000_000n * A9, rewardRaw: 7_000_000_000n * A9 + 1n }]) {
    assert.throws(() => quoteTicket({ ...sample, round: { ...round, ...edit } }), /v17\.4/);
  }
  for (const value of [99n * A9, 101n * A9]) {
    assert.throws(() => quoteTicket({ ...sample, ticket: confirmed(value) }), /cumulative/);
  }
  assert.throws(() => quoteTicket({ ...sample, ticket: confirmed(100n * A9 + 1n),
    now: settledAt + duration, preview: preview.with(3, 400n * A9) }), /claim second/);
});

test('v17.4 mixed schedule preserves round 1 and matches the small ticket in 309 and 2435', () => {
  // Fixed contract vectors from 4450b61, research/scenarios/maturity.test.tolk.
  for (const [id, pool, reward, instant, locked] of [
    [1, 2874743326488706n, 287445588090n, 57489117618n, 229956470472n],
    [309, 4312114989733059n, 431168382135n, 86233676427n, 344934705708n],
    [2435, 4312114989733060n, 431168382135n, 86233676427n, 344934705708n],
  ]) {
    const due = quoteTicket({
      ticket: ticket.with(2, id), now: settledAt + (2436 - id) * 36 * 3600 + duration,
      round: { ...round, roundId: id, totalStakedRaw: 1_000_100n * A9, rewardRaw: pool },
      preview: [reward, instant, locked, locked],
    });
    assert.equal(due.rewardRaw, reward);
    assert.equal(due.claimableRaw, 100n * A9 + reward);
  }
});
