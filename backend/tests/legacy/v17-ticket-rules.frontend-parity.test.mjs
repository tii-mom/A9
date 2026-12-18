import assert from 'node:assert/strict';
import test from 'node:test';
import { computeTicketClaimPreview, mapV15RoundDetail } from '../src/v15-indexer.mjs';
import {
  earlyExitAmounts, missedRoundAmounts, settledTicketAmounts, ticketPrincipal, unlockedReward,
} from '../src/v17-ticket-rules.mjs';

const A9 = 1_000_000_000n;
const OPEN = 1_700_000_000;
const CLOSE = OPEN + 86400;
const SETTLED = CLOSE + 43200;
const DURATION = 14 * 86400;

function ticket(early, late) {
  return {
    amountRaw: String(early + late), earlyAmountRaw: String(early), lateAmountRaw: String(late),
    pending: false, exited: false, principalDone: false, immediateClaimed: false, lockedClaimedRaw: '0',
  };
}

test('v17 separates principal tranches before truncating, and applies a single exit refund', () => {
  const mixed = Object.freeze(ticket(100n * A9 + 1n, 100n * A9 + 1n));
  const principal = ticketPrincipal(mixed);
  // The two fractional raw units round down separately, losing both fractions.
  assert.deepEqual(missedRoundAmounts(principal), { refund: 185n * A9, burn: 15n * A9 + 2n });
  assert.deepEqual(earlyExitAmounts(principal.total, mixed, CLOSE, CLOSE - 1), {
    canEarlyExit: true, refund: 170n * A9 + 1n, burn: 30n * A9 + 1n,
  });
  assert.deepEqual(earlyExitAmounts(principal.total, mixed, CLOSE, CLOSE), {
    canEarlyExit: false, refund: 0n, burn: 0n,
  });
  const historical = ticketPrincipal({ amountRaw: String(100n * A9) });
  assert.equal(missedRoundAmounts(historical).refund, 90n * A9);
});

test('v17 a 100 of 200 A9 stake earns 40 now and 160 over time from a 400 A9 pool', () => {
  const round = Object.freeze({
    status: 2, rewardBudgetRaw: String(400n * A9), totalStakeRaw: String(200n * A9), settledAt: SETTLED,
  });
  const user = Object.freeze({ ...ticket(100n * A9, 0n), principalDone: true, immediateClaimed: true,
    lockedClaimedRaw: String(20n * A9) });
  const amounts = settledTicketAmounts(user, round, 100n * A9, SETTLED + DURATION / 2, DURATION);
  assert.equal(amounts.totalReward, 200n * A9);
  assert.equal(amounts.immReward, 40n * A9);
  assert.equal(amounts.payPrincipal, 0n);
  assert.equal(amounts.payReward, 60n * A9);
  assert.equal(amounts.lockedRemaining, 80n * A9);
  assert.equal(amounts.unlockedPctBps, 6000);
  const preview = computeTicketClaimPreview(user, round, null, SETTLED + DURATION / 2);
  assert.equal(preview.claimableTotalRaw, String(60n * A9));
  assert.equal(preview.rewardReceiptStatus, 'AWAITING_WALLET_RECEIPT');
  assert.equal(preview.actualRewardReceivedRaw, null);
  const pending = computeTicketClaimPreview({ ...user, pending: true }, round, null, SETTLED + DURATION / 2);
  assert.equal(pending.canClaim, false);
  assert.equal(pending.claimableTotalRaw, preview.claimableTotalRaw);
});

test('v17 second-level unlocking truncates only after multiplication and stops at full vesting', () => {
  const locked = 160n * A9 + 1n;
  for (const delta of [-1, 0, 1, DURATION / 2, DURATION - 1, DURATION, DURATION + 1]) {
    const clamped = Math.max(0, Math.min(delta, DURATION));
    assert.equal(unlockedReward(locked, SETTLED, SETTLED + delta, DURATION),
      locked * BigInt(clamped) / BigInt(DURATION), String(delta));
  }
  assert.equal(unlockedReward(locked, 0, SETTLED, DURATION), 0n);
  assert.equal(unlockedReward(locked, SETTLED, SETTLED, 0), 0n);
  assert.equal(unlockedReward(locked, SETTLED, SETTLED + 1, 0), locked);
});

test('v17 first-six-hour cutoff and claim on miss agree with the TVM first-round example', () => {
  const round = { status: 1, stakeOpenAt: OPEN, stakeCloseAt: CLOSE };
  for (const seconds of [21599, 21600, 28800]) {
    const detail = mapV15RoundDetail(1, round, [], OPEN + seconds);
    assert.equal(detail.inFirst6h, seconds < 21600);
    const user = detail.inFirst6h ? ticket(100n * A9, 0n) : ticket(0n, 100n * A9);
    const failed = { ...round, status: 3, qualifiedCandles: 7 };
    const preview = computeTicketClaimPreview(user, failed, null, SETTLED);
    assert.equal(preview.claimablePrincipalRaw, String((seconds < 21600 ? 95n : 90n) * A9));
    assert.equal(preview.canClaim, true);
    const done = computeTicketClaimPreview({ ...user, principalDone: true }, failed, null, SETTLED);
    assert.equal(done.canClaim, false);
    assert.equal(done.claimablePrincipalRaw, '0');
  }
});

// Check both published module trees against the contract formula, without calling the network.
for (const [site, modulePath] of [
  ['Mini', '../../a9-mini-app/js/data.js'],
  ['official', '../../a9-official-web/app/js/data.js'],
]) {
  test(`v17 ${site} quotes and Worker claim previews agree with 72 contract formula samples`, async () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    globalThis.window = { location: new URL('http://localhost/?mode=live') };
    try {
      const { calculateStakePreview } = await import(modulePath);
      for (const amount of [100n * A9, 100n * A9 + 1n, 12345n * A9 + 987654321n, 200000000n * A9 + 123n]) {
        for (const early of [true, false]) {
          for (const others of [0n, 131n * A9 + 5n, 100000000n * A9 + 77n]) {
            for (const budget of [700000000n * A9, 630000000n * A9 + 5n, 10000000n * A9 + 43n]) {
              checkScenario(calculateStakePreview, { amount, early, others, budget });
            }
          }
        }
      }
    } finally {
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
      else delete globalThis.window;
    }
  });
}

function checkScenario(calculateStakePreview, { amount, early, others, budget }) {
  const label = `stake=${amount} early=${early} others=${others} budget=${budget}`;
  const total = amount + others;
  const cappedPool = budget > 5n * total ? 5n * total : budget;
  const reward = cappedPool * amount / total;
  const immediate = reward / 5n;
  const locked = reward - immediate;
  const refund = amount * (early ? 95n : 90n) / 100n;
  const { status, addition } = calculateStakePreview({
    view: { rewardBudgetRaw: String(budget), totalStakedRaw: String(others) },
    addAmountRaw: amount, inFirst6h: early,
  });
  assert.equal(status, 'ok', label);
  assert.deepEqual([addition.newShareRewardRaw, addition.winImmediateRaw, addition.winLinearRaw,
    addition.failRefundRaw, addition.earlyExitRefundRaw],
    [reward, immediate, locked, refund, amount * 85n / 100n].map(String), label);

  const user = early ? ticket(amount, 0n) : ticket(0n, amount);
  function preview(roundStatus, when) {
    return computeTicketClaimPreview(user, {
      status: roundStatus, stakeCloseAt: CLOSE, settledAt: SETTLED,
      totalStakeRaw: String(total), rewardBudgetRaw: String(roundStatus === 2 ? cappedPool : budget),
    }, null, when);
  }
  assert.equal(preview(1, CLOSE - 1).earlyExitRefundRaw, addition.earlyExitRefundRaw, label);
  assert.equal(preview(3, SETTLED).claimablePrincipalRaw, addition.failRefundRaw, label);
  assert.equal(preview(4, SETTLED).claimablePrincipalRaw, String(amount), label);
  for (const elapsed of [0, 1, DURATION / 2, DURATION - 1, DURATION]) {
    const claim = preview(2, SETTLED + elapsed);
    const unlocked = locked * BigInt(elapsed) / BigInt(DURATION);
    assert.equal(claim.totalRewardRaw, addition.newShareRewardRaw, label);
    assert.equal(claim.claimableTotalRaw, String(amount + immediate + unlocked), label);
    assert.equal(claim.lockedRemainingRaw, String(locked - unlocked), label);
    assert.equal(claim.canInstantCashout, false, label);
  }
}
