import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateCandles, previewWinSettlement, PROFILES } from './helpers/ops/lib/v15-core.mjs';
import { buildV15ConfigPayload, computeTicketClaimPreview, mapV15RoundDetail } from '../src/v15-indexer.mjs';

// Load the actual Mini App accounting helpers in this test's isolated process.
globalThis.window = { location: new URL('http://localhost/?mode=live'), addEventListener() {} };
globalThis.document = { addEventListener() {}, documentElement: { dataset: {} }, querySelector: () => null };
const { calculateStakePreview, mapRoundDetailToView, PROTOCOL_SPECS } = await import('../../a9-mini-app/js/data.js');
const { deriveRoundUiState, deriveRoundReportStatus, deriveTicketClaimEligibility } = await import('../../a9-mini-app/js/round-state.js');
const { resolveTicketAccounting, vestingDeltaRaw, sumVaultTicketTotals, evaluateVaultClaimProgress } =
  await import('../../a9-mini-app/js/quest/vault-view.js');

const A9 = 1_000_000_000n;
const OPEN = 1_700_000_000;
const CLOSE = OPEN + 86400;
const END = CLOSE + 43200;
const SETTLED = END + 127; // Settlement may occur later than the observation deadline.
const DURATION = 1_209_600;
const cfg = buildV15ConfigPayload();
const active = {
  status: 1, stakeOpenAt: OPEN, stakeCloseAt: CLOSE, targetPriceUsdE8: '150800',
  rewardBudgetRaw: String(400n * A9), totalStakeRaw: String(100n * A9),
};
const passed = {
  ...active, status: 2, settledAt: SETTLED, qualifiedCandles: 8, totalStakeRaw: String(200n * A9),
};
const ticket = {
  ticketAddress: 'ticket-1', roundId: 1, amountRaw: String(100n * A9), earlyAmountRaw: String(100n * A9),
  lateAmountRaw: '0', principalDone: false, immediateClaimed: false, lockedClaimedRaw: '0', pending: false,
};

function view(round, now, candles = []) {
  const detail = mapV15RoundDetail(1, round, candles, now);
  return mapRoundDetailToView(detail, cfg, { fetchedAt: now * 1000 });
}

function preview(round, now, user = ticket, verifiedWalletRewardReceipt = null) {
  return { ...user, ...computeTicketClaimPreview(user, round, null, now, { verifiedWalletRewardReceipt }) };
}

test('v17 Worker clock and Mini App agree at both lock boundaries and while settlement is outstanding', () => {
  const { timing } = PROFILES.mainnet;
  for (const key of ['earlyWindowSeconds', 'stakeDurationSeconds', 'observationSeconds', 'vestingSeconds', 'abortTimeoutSeconds']) {
    assert.equal(cfg[key], timing[key], key);
  }
  assert.equal(PROTOCOL_SPECS.first6hHours * 3600, timing.earlyWindowSeconds);
  assert.equal(PROTOCOL_SPECS.linearVestingDays * 86400, DURATION);
  for (const [when, stage, early] of [
    [OPEN, 'stake', true], [OPEN + 21599, 'stake', true], [OPEN + 21600, 'stake', false],
    [CLOSE - 1, 'stake', false], [CLOSE, 'charge', false], [END - 1, 'charge', false],
    [END, 'settling', false], [END + timing.abortTimeoutSeconds, 'settling', false],
  ]) {
    const detail = view(active, when);
    const ui = deriveRoundUiState({ detail, serverNowMs: when * 1000 });
    assert.equal(ui.stage, stage, String(when));
    assert.equal(ui.inFirst6h, early);
    assert.equal(detail.inFirst6h, early);
    const claim = preview(active, when);
    assert.equal(claim.canEarlyExit, stage === 'stake');
    assert.equal(claim.canClaim, false);
    assert.equal(claim.claimableTotalRaw, '0');
  }
  const abort = preview({ ...active, status: 4 }, END + timing.abortTimeoutSeconds);
  assert.equal(resolveTicketAccounting(abort).claimTotalRaw, ticket.amountRaw);
  assert.equal(abort.claimableRewardRaw, '0');
});

test('v17 the eighth hour exactly on target counts, but reaching the threshold does not settle a ticket', () => {
  for (const [eighth, count] of [['150799', 7], ['150800', 8], ['150801', 8]]) {
    const hours = Array.from({ length: 12 }, (_, i) => ({
      start: CLOSE + i * 3600, end: CLOSE + (i + 1) * 3600,
      twapUsdE8: i < 7 ? '150805' : i === 7 ? eighth : '150798',
    }));
    const result = aggregateCandles(1, active.targetPriceUsdE8, hours, 12, { stakeCloseAt: CLOSE, observationSeconds: 43200 });
    assert.equal(result.qualifiedCandles, count);
    const candles = hours.map((h, i) => ({
      candleIndex: i, periodStart: h.start, periodEnd: h.end, twapPriceUsdE8: h.twapUsdE8,
      qualified: BigInt(h.twapUsdE8) >= BigInt(active.targetPriceUsdE8),
    }));
    const pending = deriveRoundReportStatus(view(active, END, candles), END * 1000);
    assert.equal(pending.qualified, count);
    assert.equal(pending.kind, count === 8 ? 'threshold_met_unsettled' : 'settling_unmet');
    const final = { ...passed, status: count === 8 ? 2 : 3, qualifiedCandles: result.qualifiedCandles };
    const report = deriveRoundReportStatus(view(final, SETTLED, candles), SETTLED * 1000);
    assert.equal(report.kind, count === 8 ? 'settled_passed' : 'settled_failed');
    assert.equal(resolveTicketAccounting(preview(final, SETTLED)).claimTotalRaw, String((count === 8 ? 140n : 95n) * A9));
  }
});

test('v17 current stake includes existing shares once and a later entry dilutes the estimated reward', () => {
  const quote = calculateStakePreview({ view: view(active, OPEN), addAmountRaw: 100n * A9, inFirst6h: true });
  assert.equal(quote.addition.newShareRewardRaw, String(200n * A9));
  assert.equal(preview(active, OPEN).claimableTotalRaw, '0');
  const final = { ...passed, totalStakeRaw: String(400n * A9) };
  const holding = calculateStakePreview({ view: view(final, SETTLED), existingTicket: ticket });
  const account = resolveTicketAccounting(preview(final, SETTLED));
  assert.equal(holding.existing.winRewardRaw, String(100n * A9));
  assert.equal(account.claimPrincipalRaw, ticket.amountRaw);
  assert.equal(account.claimRewardRaw, String(20n * A9));
  assert.equal(account.lockedRemainingRaw, String(80n * A9));
  assert.equal(account.actualRewardReceivedRaw, '0');
  for (const key of ['totalStakedRaw', 'rewardBudgetRaw']) {
    const missing = { ...view(active, OPEN), [key]: null };
    assert.equal(calculateStakePreview({ view: missing, addAmountRaw: 100n * A9 }).addition.newShareRewardRaw, null);
  }
});

test('v17 aggregate cap and proportional team release match per-ticket truncation without allocating rounding dust', () => {
  // RoundController.handleSettleRound caps the entire pool; handleTicketClaim floors each share.
  const stakes = [100n * A9 + 1n, 123n * A9 + 7n, 222n * A9 + 3n];
  const total = stakes.reduce((a, b) => a + b);
  for (const budget of [400n * A9 + 1n, total * 5n, total * 5n + 1n, 700_000_000n * A9]) {
    const team = 120_000_000n * A9;
    const result = previewWinSettlement({ budgetRaw: budget, totalStakeRaw: total, teamBudgetRaw: team });
    const available = budget < total * 5n ? budget : total * 5n;
    assert.equal(result.distributable, available);
    assert.equal(result.carryDelta, budget - available);
    assert.equal(result.teamReleased, team * available / budget);
    assert.equal(result.teamCarryAfter + result.teamReleased, team);
    let allocated = 0n;
    for (const stake of stakes) {
      const user = { ...ticket, amountRaw: String(stake), earlyAmountRaw: String(stake) };
      const quote = calculateStakePreview({
        view: { rewardBudgetRaw: String(budget), totalStakedRaw: String(total) }, existingTicket: user,
      }).existing;
      const final = { ...passed, rewardBudgetRaw: String(result.distributable), totalStakeRaw: String(total) };
      const account = resolveTicketAccounting(preview(final, SETTLED, user));
      const reward = available * stake / total;
      assert.equal(quote.winRewardRaw, String(reward));
      assert.equal(account.claimRewardRaw, String(reward / 5n));
      assert.equal(account.lockedRemainingRaw, String(reward - reward / 5n));
      allocated += reward;
    }
    assert.ok(allocated <= available && available - allocated < BigInt(stakes.length));
  }
});

test('v17 the Mini vault clock agrees with fresh Worker reads after a partial claim, down to one raw unit', () => {
  const final = { ...passed, rewardBudgetRaw: String(400n * A9 + 3n) };
  const paid = {
    ...ticket, principalDone: true, immediateClaimed: true, lockedClaimedRaw: String(20n * A9),
  };
  // The person is owed 200.000000001 A9 of rewards: 40 immediate, 160.000000001 linear.
  const locked = 160n * A9 + 1n;
  const frozenAt = DURATION / 4;
  const snapshot = preview(final, SETTLED + frozenAt, paid);
  for (const delta of [frozenAt, frozenAt + 1, DURATION / 2, DURATION - 1, DURATION, DURATION + 1]) {
    const elapsed = BigInt(Math.min(delta, DURATION));
    const vested = locked * elapsed / BigInt(DURATION);
    const now = SETTLED + delta;
    const fresh = resolveTicketAccounting(preview(final, now, paid));
    const increment = vestingDeltaRaw(snapshot, now);
    assert.equal(fresh.claimPrincipalRaw, '0');
    assert.equal(fresh.claimRewardRaw, String(vested - 20n * A9));
    assert.equal(fresh.lockedRemainingRaw, String(locked - vested));
    assert.equal(BigInt(snapshot.claimableTotalRaw) + increment, BigInt(fresh.claimTotalRaw));
    assert.equal(BigInt(snapshot.lockedRemainingRaw) - increment, BigInt(fresh.lockedRemainingRaw));
    assert.equal(fresh.actualRewardReceivedRaw, null);
  }
});

test('v17 claims on two separate rounds advance independently, including the last second', () => {
  const later = { ...passed, settledAt: SETTLED + DURATION / 2, rewardBudgetRaw: String(800n * A9) };
  const other = { ...ticket, ticketAddress: 'ticket-2', roundId: 2 };
  const base = later.settledAt;
  const first = preview(passed, base);
  const second = preview(later, base, other);
  const totals = sumVaultTicketTotals([first, second]);
  for (const now of [base, base + 1, SETTLED + DURATION, base + DURATION - 1, base + DURATION]) {
    const fresh = sumVaultTicketTotals([preview(passed, now), preview(later, now, other)]);
    const delta = vestingDeltaRaw(first, now) + vestingDeltaRaw(second, now);
    assert.equal(BigInt(totals.claimableRaw) + delta, BigInt(fresh.claimableRaw));
    assert.equal(BigInt(totals.lockedRaw) - delta, BigInt(fresh.lockedRaw));
    assert.equal(BigInt(fresh.claimableRaw) + BigInt(fresh.lockedRaw), 800n * A9);
  }
});

test('v17 a settled quota, a pending claim and a recipient credit have distinct vault outcomes', () => {
  const before = preview(passed, SETTLED);
  const pending = preview(passed, SETTLED, { ...ticket, pending: true });
  const paid = { ...ticket, principalDone: true, immediateClaimed: true };
  const after = preview(passed, SETTLED, paid);
  const eligibility = t => deriveTicketClaimEligibility(t, { connected: true, fundsEnabled: true }).kind;
  assert.equal(eligibility(before), 'claim');
  assert.equal(eligibility(pending), 'pending');
  assert.equal(eligibility(after), 'detail');
  assert.equal(evaluateVaultClaimProgress(before, pending), false);
  assert.deepEqual(evaluateVaultClaimProgress(before, after), { terminal: true });
  assert.equal(resolveTicketAccounting(after).settledQuotaTotalRaw, String(40n * A9));
  assert.equal(resolveTicketAccounting(after).actualRewardReceivedRaw, null);
  // Synthetic recipient records test accounting only. No RPC or wallet operation is performed.
  const receipt = {
    ticketAddress: ticket.ticketAddress, source: 'recipient-jetton-wallet', completeThroughSnapshot: true,
    finalized: true, recipientTxHashes: ['ab'.repeat(32)], totalRaw: String(19n * A9), lockedRaw: '0',
  };
  for (const [proof, expected] of [
    [receipt, String(19n * A9)], [{ ...receipt, totalRaw: String(40n * A9) }, String(40n * A9)],
    [{ ...receipt, finalized: false }, null], [{ ...receipt, completeThroughSnapshot: false }, null],
  ]) {
    const result = resolveTicketAccounting(preview(passed, SETTLED, paid, proof));
    assert.equal(result.actualRewardReceivedRaw, expected);
    assert.equal(result.totalRewardClaimedRaw, expected);
    assert.equal(result.claimTotalRaw, '0');
    assert.equal(result.lockedRemainingRaw, String(160n * A9));
  }
});

test('v17 the capped two-player case reproduces the first, day 7 and day 14 TVM payment amounts', () => {
  // Same example as v17/tests/protocol.test.tolk, "14d linear vesting ...".
  // This checks the app/Worker against that vector without invoking a network or TVM.
  const player = { ...ticket, amountRaw: String(1000n * A9), earlyAmountRaw: String(1000n * A9) };
  const pool = previewWinSettlement({
    budgetRaw: 700_000_000n * A9, totalStakeRaw: 2000n * A9, teamBudgetRaw: 120_000_000n * A9,
  });
  assert.equal(pool.distributable, 10000n * A9);
  const final = { ...passed, totalStakeRaw: String(2000n * A9), rewardBudgetRaw: String(pool.distributable) };
  const initial = resolveTicketAccounting(preview(final, SETTLED, player));
  assert.equal(initial.claimPrincipalRaw, String(1000n * A9));
  assert.equal(initial.claimRewardRaw, String(1000n * A9));
  assert.equal(initial.lockedRemainingRaw, String(4000n * A9));
  const day7 = { ...player, principalDone: true, immediateClaimed: true };
  const day14 = { ...day7, lockedClaimedRaw: String(2000n * A9) };
  let cumulative = BigInt(initial.claimTotalRaw);
  for (const [at, user] of [[DURATION / 2, day7], [DURATION, day14]]) {
    const vault = resolveTicketAccounting(preview(final, SETTLED + at, user));
    assert.equal(vault.claimPrincipalRaw, '0');
    assert.equal(vault.claimRewardRaw, String(2000n * A9));
    assert.equal(vault.actualRewardReceivedRaw, null);
    cumulative += BigInt(vault.claimTotalRaw);
  }
  assert.equal(cumulative, 6000n * A9);
});
