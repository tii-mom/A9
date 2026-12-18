// v17.3 RoundController mirror. Inputs come from decoded tickets and rounds.
// Keep amounts in raw BigInt units. Time is supplied by the caller in Unix seconds.
// No clock, I/O, receipt inference or signing in this module.
const BPS = 10_000n;
const EARLY_EXIT_REFUND_BPS = 8_500n;
const EARLY_REFUND_BPS = 9_500n;
const LATE_REFUND_BPS = 9_000n;

export function ticketPrincipal(ticket) {
  const amount = BigInt(ticket.amountRaw || '0');
  // Historical tickets without either split field use the ordinary refund rate.
  const hasSplit = ticket.earlyAmountRaw !== undefined || ticket.lateAmountRaw !== undefined;
  const early = hasSplit ? BigInt(ticket.earlyAmountRaw || '0') : 0n;
  const late = hasSplit ? BigInt(ticket.lateAmountRaw || '0') : amount;
  return { early, late, total: early + late > 0n ? early + late : amount };
}

export function earlyExitAmounts(total, ticket, stakeCloseAt, nowSec) {
  const closeAt = Number(stakeCloseAt || 0);
  const canEarlyExit = !ticket.pending && !ticket.exited && total > 0n && closeAt > 0 && nowSec < closeAt;
  const refund = canEarlyExit ? (total * EARLY_EXIT_REFUND_BPS) / BPS : 0n;
  return { canEarlyExit, refund, burn: canEarlyExit ? total - refund : 0n };
}

export function missedRoundAmounts({ early, late, total }) {
  // handleTicketClaim truncates each period independently, before addition.
  const refund = (early * EARLY_REFUND_BPS) / BPS + (late * LATE_REFUND_BPS) / BPS;
  return { refund, burn: total - refund };
}

export function unlockedReward(locked, settledAt, nowSec, vestingSeconds) {
  if (!(locked > 0n && settledAt > 0 && nowSec > settledAt)) return 0n;
  const elapsed = BigInt(nowSec - settledAt);
  const duration = BigInt(Math.max(0, vestingSeconds));
  return duration === 0n || elapsed >= duration ? locked : (locked * elapsed) / duration;
}

const NO_REWARD = Object.freeze({
  payReward: 0n, totalReward: 0n, immReward: 0n, immClaimedRaw: 0n,
  lockedClaimed: 0n, lockedRemaining: 0n, unlockedPctBps: 0,
  vestingPrincipalRaw: null, vestingStartAt: null,
});

// Called only for passed or aborted rounds. A passed round's rewardBudgetRaw
// already includes the contract's 5x cap. Reapplying it to a user would be wrong.
export function settledTicketAmounts(ticket, round, total, nowSec, vestingSeconds) {
  const payPrincipal = !ticket.principalDone && !ticket.exited ? total : 0n;
  if (Number(round.status) !== 2 || ticket.exited || total <= 0n) {
    return { payPrincipal, ...NO_REWARD };
  }
  const totalStake = BigInt(round.totalStakeRaw || round.totalWeightRaw || '0');
  const budget = BigInt(round.rewardBudgetRaw || '0');
  if (totalStake <= 0n) return { payPrincipal, ...NO_REWARD };

  const totalReward = (budget * total) / totalStake;
  const immReward = (totalReward * BigInt(Number(round.immediateBps || 2000))) / BPS;
  const immClaimedRaw = ticket.immediateClaimed ? immReward : 0n;
  const locked = totalReward - immReward;
  const settledAt = Number(round.settledAt || 0);
  const vesting = settledAt > 0 && vestingSeconds > 0 && !ticket.forfeited;
  const unlocked = unlockedReward(locked, settledAt, nowSec, vestingSeconds);
  const lockedClaimed = BigInt(ticket.lockedClaimedRaw ?? ticket.rewardClaimedRaw ?? '0');
  const unlockedOrClaimed = unlocked > lockedClaimed ? unlocked : lockedClaimed;
  const payReward = immReward - immClaimedRaw + (unlockedOrClaimed - lockedClaimed);
  const lockedRemaining = !ticket.forfeited && locked > unlockedOrClaimed ? locked - unlockedOrClaimed : 0n;
  const unlockedPctBps = totalReward <= 0n ? 0 : ticket.forfeited
    ? 10_000 : Number(((immReward + unlockedOrClaimed) * BPS) / totalReward);
  return {
    payPrincipal, payReward, totalReward, immReward, immClaimedRaw,
    lockedClaimed, lockedRemaining, unlockedPctBps,
    vestingPrincipalRaw: vesting ? locked.toString() : null,
    vestingStartAt: vesting ? settledAt : null,
  };
}
