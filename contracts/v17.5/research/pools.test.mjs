import { test } from 'node:test'
import assert from 'node:assert/strict'
import { A9, rounds } from './pools.mjs'

const mixed = (model, odd = true) =>
  [...rounds(model, 1_000_100n * A9, n => n % 2 === Number(odd))]
const zero = rows => rows.find(r => r.pass && r.ticket100 === 0n)?.round

test('A reproduces contract checkpoints, first zero prize, terminal residue and team ledger', () => {
  const rows = mixed('A')
  assert.equal(rows[292].ticket100, 4n)
  assert.equal(rows[306].ticket100, 1n)
  assert.equal(zero(rows), 309)
  const r = rows[308]
  assert.deepEqual([r.budget, r.allocated, r.burned, r.teamReleased],
    [8784n, 155330366632850114n, 6844669633367099062n, 17601948610030733n])
  assert.deepEqual([rows.length, rows.at(-1).end, rows.at(-1).remaining], [396, true, 9n])
})

test('B delays the first zero but the 2435th small ticket earns just 250 raw units', () => {
  const rows = mixed('B')
  assert.equal(rows[308].ticket100, 476700516628n)
  const r = rows[2434]
  assert.deepEqual([r.ticket100, r.allocated, r.burned, r.teamReleased],
    [250n, 1009578138082650432n, 5990421861752610344n, 115400105769639716n])
  assert.equal(zero(rows), 2985)
  assert.deepEqual([rows.length, rows.at(-1).end, rows.at(-1).remaining], [3917, true, 99n])
})

test('C divides the remaining amounts over remaining slots, including the last unit', () => {
  const rows = mixed('C')
  assert.equal(rows[0].ticket100, 287445588090n)
  assert.equal(rows[308].ticket100, 431168382135n)
  const r = rows[2434]
  assert.deepEqual([r.ticket100, r.allocated, r.burned, r.teamReleased],
    [431168382135n, 5250718685831621954n, 1749281314168378046n, 600246406570841889n])
  assert.equal(zero(rows), undefined)
  assert.deepEqual([rows.length, r.end, r.remaining], [2435, true, 0n])
  assert.equal(rows.reduce((sum, row) => sum + row.base, 0n), 7_000_000_000n * A9)
})

test('C keeps all remaining carry when the scheduled base allocation ends', () => {
  const reverse = mixed('C', false)
  assert.equal(reverse[2434].carry, 1437371663244353n)
  assert.equal(reverse[2435].base, 0n)
  assert.equal(reverse[2435].award, reverse[2434].carry)
  assert.equal(reverse.at(-1).end, true)
  const lost = [...rounds('C', 100n * A9, () => false)].at(-1)
  assert.deepEqual([lost.round, lost.burned, lost.teamBurned],
    [2487, 7_000_000_000n * A9, 1_200_000_000n * A9])
  const small = [...rounds('C', 100n * A9, () => true, 2435)].at(-1)
  assert.deepEqual([small.end, small.carry, small.allocated],
    [false, 6_998_782_500n * A9, 1_217_500n * A9])
})

test('100-round order sensitivity matches TVM totals for A and independent integer samples for B and C', () => {
  const sample = (model, first) =>
    [...rounds(model, 1_000_000n * A9, n => (n <= 50) === first, 100)].at(-1)
  for (const [model, first, last] of [
    ['A', 250000000000000000n, 40400049965432001n],
    ['B', 250000000000000000n, 250000000000000000n],
    ['C', 143737166324435300n, 146611909650924003n],
  ]) {
    assert.equal(sample(model, true).allocated, first)
    assert.equal(sample(model, false).allocated, last)
    assert.notEqual(sample(model, true).carry, sample(model, false).carry)
  }
  assert.equal(sample('A', true).teamReleased, 42857142857142850n)
  assert.equal(sample('A', false).teamReleased, 6152656570119029n)
})
