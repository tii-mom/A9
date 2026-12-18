// Read the frozen ordinary-claim mirror only inside a copy exported by verify.sh.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const { settledTicketAmounts } = await import(pathToFileURL(process.argv[2]))
const unit = 1_000_000_000n
const stake = 100n * unit
const start = 1_735_689_600
const duration = 14 * 86400
const seconds = [0, 1, 302400, 604800, 604801, duration - 1, duration, duration + 1]
let comparisons = 0
for (let i = 0n; i < 250n; i++) {
  const total = (100n + i * 101n) * unit + i
  const budget = i < 10n ? i + 1n : i % 3n === 0n ? 5n * total : 3n * total + i * 773n
  const round = { status: 2, totalStakeRaw: total, rewardBudgetRaw: budget, immediateBps: 2000, settledAt: start }
  const quota = budget * stake / total
  const immediate = quota / 5n
  for (const mask of [0, 1, 2, 7, 13, 85, 170, 255]) {
    const old = { principalDone: false, immediateClaimed: false, lockedClaimedRaw: 0n }
    let claimed = 0n, principalDone = false
    for (const [index, elapsed] of seconds.entries()) {
      const prev = settledTicketAmounts(old, round, stake, start + elapsed, duration)
      const vested = immediate + (quota - immediate) * BigInt(Math.min(elapsed, duration)) / BigInt(duration)
      const reward = vested - claimed
      const principal = principalDone ? 0n : stake
      assert.equal(prev.payPrincipal, principal)
      assert.equal(prev.payReward, reward)
      comparisons++
      if ((mask & (1 << index)) && principal + reward > 0n) {
        old.principalDone = old.immediateClaimed = true
        old.lockedClaimedRaw += prev.payReward - (immediate - prev.immClaimedRaw)
        claimed += reward
        principalDone = true
      }
    }
  }
}
assert.equal(comparisons, 16000)
console.log(comparisons, 'ordinary entitlement comparisons passed against v17.3 Worker arithmetic')
const round = { status: 2, totalStakeRaw: stake, rewardBudgetRaw: 5n * stake, immediateBps: 2000, settledAt: start }
for (const day of [0, 7, 14]) {
  const claimed = BigInt(100 + day / 7 * 200) * unit
  const old = settledTicketAmounts({ principalDone: true, rewardClaimedRaw: claimed },
    round, stake, start + day * 86400, duration)
  console.log('Mixed-version example, day', day, 'legacy preview raw', String(old.payReward),
    'legacy progress bps', old.unlockedPctBps, 'correct due raw 0')
}
