// Offline v17.4 only. The caller binds version, network, code, addresses and
// block for the two getters and the settled round. No receipt is inferred here.
const SUPPLY_RAW = 10_000_000_000_000_000_000n;
const REWARD_POOL_RAW = 7_000_000_000_000_000_000n;

function check(condition, field) {
  if (!condition) throw new Error(`Invalid v17.4 ${field}`);
}

function uint(value, field, bits = 128n) {
  check(typeof value === 'bigint' || Number.isSafeInteger(value) ||
    (typeof value === 'string' && /^\d{1,39}$/.test(value)), field);
  const result = BigInt(value);
  check(result >= 0n && result < (1n << bits), field);
  return result;
}

function flag(value, field) {
  if (value === true || value === -1 || value === -1n || value === '-1') return true;
  if (value === false || value === 0 || value === 0n || value === '0') return false;
  throw new Error(`Invalid v17.4 ${field}`);
}

function address(value, field) {
  check(typeof value === 'string' && /^0:[0-9a-f]{64}$/i.test(value), field);
  return value.toLowerCase();
}

export function decodeTicket(ticket) {
  check(Array.isArray(ticket) && ticket.length === 10, 'get_ticket_data');
  const rc = address(ticket[0], 'rc');
  const owner = address(ticket[1], 'owner');
  const roundId = Number(uint(ticket[2], 'roundId', 32n));
  const amountRaw = uint(ticket[3], 'amountRaw');
  const earlyAmountRaw = uint(ticket[4], 'earlyAmountRaw');
  const lateAmountRaw = uint(ticket[5], 'lateAmountRaw');
  const principalDone = flag(ticket[6], 'principalDone');
  const rewardClaimedRaw = uint(ticket[7], 'rewardClaimedRaw');
  const exited = flag(ticket[8], 'exited');
  const pending = flag(ticket[9], 'pending');

  check(rc !== owner && roundId > 0, 'ticket identity');
  check(amountRaw === earlyAmountRaw + lateAmountRaw && amountRaw <= SUPPLY_RAW, 'stake split');
  // Exit confirmation subtracts only the requested tranches. A later stake
  // (including one received in flight) leaves a positive, non-exited ticket.
  check(exited === (amountRaw === 0n) && !(exited && (principalDone || pending)), 'exit state');
  check(principalDone || rewardClaimedRaw === 0n, 'claim state');
  return { rc, owner, roundId, amountRaw, earlyAmountRaw, lateAmountRaw,
    principalDone, rewardClaimedRaw, exited, pending };
}

function unlocked(locked, elapsed, duration) {
  if (elapsed === 0n) return 0n;
  return elapsed >= duration ? locked : locked * elapsed / duration;
}

// The controller pays all vested units. A previous confirmation must be
// reachable at an integer second, even when a second unlocks many raw units.
function checkClaimed(claimed, immediate, locked, released, duration) {
  check(claimed >= immediate && claimed <= immediate + released, 'cumulative reward');
  const prior = claimed - immediate;
  if (prior === 0n) return;
  const firstSecond = duration === 0n ? 1n : (prior * duration + locked - 1n) / locked;
  check(unlocked(locked, firstSecond, duration) === prior, 'claim second');
}

// round.rewardRaw is the final distributable reward, zero for a miss or abort.
// In those states get_round.rewardBudgetRaw still contains the original budget.
export function quoteTicket({ ticket, preview, round, now }) {
  const { roundId, amountRaw, earlyAmountRaw, lateAmountRaw,
    principalDone, rewardClaimedRaw, exited, pending } = decodeTicket(ticket);
  check(round && uint(round.roundId, 'round.roundId', 32n) === BigInt(roundId), 'round identity');
  const passed = flag(round.passed, 'passed');
  const aborted = flag(round.aborted, 'aborted');
  const settledAt = uint(round.settledAt, 'settledAt', 64n);
  const elapsed = uint(now, 'block time', 32n) - settledAt;
  const duration = uint(round.unlockSeconds, 'unlockSeconds', 32n);
  const staked = uint(round.totalStakedRaw, 'totalStakedRaw');
  const pool = uint(round.rewardRaw, 'round.rewardRaw');
  check(settledAt > 0n && elapsed >= 0n, 'settlement time');
  check(!(passed && aborted) && (pool > 0n) === (passed && staked > 0n), 'round outcome');
  check(amountRaw <= staked && staked + pool <= SUPPLY_RAW, 'round stake');
  check(pool <= REWARD_POOL_RAW && pool <= staked * 5n, 'reward cap');

  // Floor each ticket share before splitting its immediate and locked reward.
  const totalRewardRaw = pool === 0n ? 0n : pool * amountRaw / staked;
  const immediateRaw = totalRewardRaw / 5n;
  const lockedRaw = totalRewardRaw - immediateRaw;
  const unlockedLockedRaw = unlocked(lockedRaw, elapsed, duration);
  const expected = [totalRewardRaw, immediateRaw, lockedRaw, unlockedLockedRaw];
  check(Array.isArray(preview) && preview.length === 4 &&
    expected.every((amount, index) => amount === uint(preview[index], 'preview amount')), 'get_reward_preview');

  const refund = passed || aborted ? amountRaw : earlyAmountRaw * 95n / 100n + lateAmountRaw * 90n / 100n;
  if (principalDone) {
    check(refund > 0n, 'principal confirmation');
    checkClaimed(rewardClaimedRaw, immediateRaw, lockedRaw, unlockedLockedRaw, duration);
  }
  const principalRaw = principalDone ? 0n : refund;
  const rewardRaw = immediateRaw + unlockedLockedRaw - rewardClaimedRaw;
  return {
    principalRaw: pending ? null : principalRaw,
    rewardRaw: pending ? null : rewardRaw,
    claimableRaw: pending ? null : principalRaw + rewardRaw,
    rewardClaimedRaw, pending, principalDone, exited, amountRaw, refundRaw: refund,
    totalRewardRaw, immediateRaw, lockedRaw, unlockedLockedRaw,
  };
}
