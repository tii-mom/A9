// Offline handoff examples, using decoded v17.4 views from the same chain time.
// Bind version, controller, owner, ticket and round before calling this arithmetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'

const raw = n => typeof n === 'bigint' && n >= 0n && n < 1n << 128n
function due(ticket, preview) {
  if (!ticket || ticket.version !== '17.4' || ticket.pending !== false ||
      ticket.exited !== false || typeof ticket.principalDone !== 'boolean' ||
      ![ticket.amountRaw, ticket.earlyAmountRaw, ticket.lateAmountRaw, ticket.rewardClaimedRaw].every(raw) ||
      ticket.amountRaw === 0n || ticket.amountRaw !== ticket.earlyAmountRaw + ticket.lateAmountRaw ||
      (!ticket.principalDone && ticket.rewardClaimedRaw !== 0n) ||
      ['forfeited', 'immediateClaimed', 'lockedClaimedRaw'].some(k => k in ticket)) return null
  const { earlyAmountRaw: early, lateAmountRaw: late, rewardClaimedRaw: claimed, status } = ticket
  if (![2, 3, 4].includes(status)) return null
  const refund = status === 3 ? early * 95n / 100n + late * 90n / 100n : ticket.amountRaw
  const principal = ticket.principalDone ? 0n : refund
  if (status !== 2) return claimed === 0n ? principal : null
  if (!preview) return null
  const { immediateRaw: instant, unlockedLockedRaw: unlocked, lockedRaw: locked, totalRewardRaw: total } = preview
  if (![instant, unlocked, locked, total].every(raw) || 'burnedLockedRaw' in preview ||
      instant + locked !== total || instant !== total / 5n || total > ticket.amountRaw * 5n ||
      unlocked > locked || claimed > instant + unlocked || (ticket.principalDone && claimed < instant)) return null
  return principal + instant + unlocked - claimed
}

const A9 = 1_000_000_000n
const ticket = {
  version: '17.4', status: 2, pending: false, exited: false, principalDone: false,
  amountRaw: 100n * A9, earlyAmountRaw: 100n * A9, lateAmountRaw: 0n, rewardClaimedRaw: 0n,
}
const preview = {
  totalRewardRaw: 500n * A9, immediateRaw: 100n * A9,
  lockedRaw: 400n * A9, unlockedLockedRaw: 0n,
}

test('100 A9 stake on days 0, 7 and 14 gives 200 each time and zero after each confirmation', () => {
  let current = ticket
  for (const amount of [0n, 200n, 400n]) {
    const at = { ...preview, unlockedLockedRaw: amount * A9 }
    assert.equal(due(current, at), 200n * A9)
    current = { ...current, principalDone: true, rewardClaimedRaw: (100n + amount) * A9 }
    assert.equal(due(current, at), 0n)
  }
  assert.equal(due(ticket, { ...preview, unlockedLockedRaw: 400n * A9 }), 600n * A9)
})
test('integer split and delayed last unit match receipt-samples and claim-settlement', () => {
  const odd = { totalRewardRaw: 133333333333n, immediateRaw: 26666666666n,
    lockedRaw: 106666666667n, unlockedLockedRaw: 88183n }
  assert.equal(due(ticket, odd), 126666754849n)
  const current = { ...ticket, principalDone: true, rewardClaimedRaw: 26666754849n }
  assert.equal(due(current, { ...odd, unlockedLockedRaw: 26666666666n }), 53333333332n - 26666754849n)
  const last = { totalRewardRaw: 1n, immediateRaw: 0n, lockedRaw: 1n, unlockedLockedRaw: 0n }
  assert.equal(due(ticket, last), 100n * A9)
  assert.equal(due({ ...ticket, principalDone: true }, { ...last, unlockedLockedRaw: 1n }), 1n)
})
test('miss and abort refund principal once with independent rounding per time band', () => {
  const mixed = { ...ticket, amountRaw: 348000000020n, earlyAmountRaw: 137000000003n, lateAmountRaw: 211000000017n }
  for (const [status, amount] of [[3, 320050000017n], [4, 348000000020n]]) {
    assert.equal(due({ ...mixed, status }), amount)
    assert.equal(due({ ...mixed, status, principalDone: true }), 0n)
  }
})
test('unavailable or mixed-version inputs remain unknown', () => {
  for (const edit of [
    { pending: true }, { rewardClaimedRaw: null }, { version: '17.3' }, { exited: true },
    { lockedClaimedRaw: 0n }, { principalDone: true, rewardClaimedRaw: 300n * A9 },
  ]) assert.equal(due({ ...ticket, ...edit }, preview), null)
  assert.equal(due(ticket), null)
  assert.equal(due(ticket, { ...preview, burnedLockedRaw: 0n }), null)
})
