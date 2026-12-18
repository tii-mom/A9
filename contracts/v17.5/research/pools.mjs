// Offline comparison only. One step is a funded, nonempty, settled round.
// No refills, principal losses, card limits, wallet fees or transfer timing.
import assert from 'node:assert/strict'

export const A9 = 1_000_000_000n
const users = 7_000_000_000n * A9
const team = 1_200_000_000n * A9
const scheduled = 2435
const ceilHalf = n => (n + 1n) / 2n

export function* rounds(model, total, wins, limit = 5000) {
  assert(['A', 'B', 'C'].includes(model))
  assert(typeof total === 'bigint' && total >= 100n * A9)
  const threshold = { A: 10n, B: 100n, C: 1n }[model]
  let remaining = users, carry = 0n, allocated = 0n, burned = 0n
  let teamRemaining = team, teamCarry = 0n, teamReleased = 0n, teamBurned = 0n
  for (let round = 1; round <= limit; round++) {
    const divisor = model === 'C' ? BigInt(scheduled - round + 1) : threshold
    const base = divisor > 0n ? remaining / divisor : 0n
    const budget = base + carry
    assert(budget > 0n)
    remaining -= base
    const pass = wins(round)
    assert.equal(typeof pass, 'boolean')
    const award = pass ? (budget < 5n * total ? budget : 5n * total) : 0n
    const burn = pass ? 0n : ceilHalf(budget)
    carry = budget - award - burn
    allocated += award
    burned += burn
    const end = remaining < threshold && carry === 0n
    const teamBase = end ? teamRemaining : divisor > 0n ? teamRemaining / divisor : 0n
    teamRemaining -= teamBase
    if (pass) {
      const release = (teamBase + teamCarry) * award / budget
      teamReleased += release
      teamCarry += teamBase - release
    } else {
      const lost = end ? teamCarry : ceilHalf(teamCarry)
      teamBurned += teamBase + lost
      teamCarry -= lost
    }
    assert(remaining >= 0n && carry >= 0n && teamRemaining >= 0n && teamCarry >= 0n)
    assert.equal(remaining + carry + allocated + burned, users)
    assert.equal(teamRemaining + teamCarry + teamReleased + teamBurned, team)
    if (end) assert.equal(teamRemaining + teamCarry, 0n)
    yield { round, pass, base, budget, award, ticket100: award * (100n * A9) / total,
      remaining, carry, allocated, burned, teamRemaining, teamCarry, teamReleased, teamBurned, end }
    if (end) return
  }
}

const decimal = n => typeof n === 'bigint'
  ? String(n / A9) + '.' + String(n % A9).padStart(9, '0') : n

if (import.meta.main) {
  const mixed = 1_000_100n * A9
  const order = 1_000_000n * A9
  const samples = [
    ['odd-pass', mixed, n => n % 2 === 1, 5000],
    ['even-pass', mixed, n => n % 2 === 0, 5000],
    ['pass-first', order, n => n <= 50, 100],
    ['miss-first', order, n => n > 50, 100],
    ['all-miss', mixed, () => false, 5000],
    ['small-pass', 100n * A9, () => true, scheduled],
    ['large-pass', 140_000_000n * A9, () => true, 5000],
  ]
  let header = false
  for (const model of ['A', 'B', 'C']) {
    for (const [scenario, total, wins, limit] of samples) {
      for (const row of rounds(model, total, wins, limit)) {
        if (!header) {
          console.log(['model', 'scenario', 'totalStake', ...Object.keys(row)].join(','))
          header = true
        }
        console.log([model, scenario, total, ...Object.values(row)].map(decimal).join(','))
      }
    }
  }
}
