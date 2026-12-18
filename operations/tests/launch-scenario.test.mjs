import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launchScenario } from '../launch-scenario.mjs';

const example = JSON.parse(readFileSync(new URL('../config/scenario.example.json', import.meta.url), 'utf8'));
const run = change => {
  const scenario = structuredClone(example);
  change(scenario);
  return launchScenario(scenario);
};
function blocked(change, code) {
  const res = run(change);
  assert.equal(res.authorized, false);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.blockedBy, code);
  assert.equal(res.observation, null);
  assert.equal(res.nextRoundPreview, null);
}

test('offline CLI emits reproducible waterfall, initial pool, settlement and next target', () => {
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../launch-scenario.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const result = launchScenario(example);
  assert.deepEqual(JSON.parse(cli.stdout), result);
  assert.equal(result.authorized, false);
  assert.equal(result.manualReviewRequired, true);
  assert.deepEqual(result.cash, { reservedNano: '200000000000', netNano: '1000000000000', poolBudgetNano: '700000000000', operationsNano: '300000000000' });
  assert.deepEqual(result.initial, { chestA9: '9000000', poolA9: '1000000', poolGram: '580', gramNano: '580000000000',
    unusedPoolBudgetNano: '120000000000', unallocatedA9Raw: '0', baseUsdE8: '116000', targetUsdE8: '174000' });
  assert.equal(result.observation.qualifiedCandles, 8);
  assert.equal(result.observation.passed, true);
  assert.deepEqual(result.nextRoundPreview, { id: 2, fromSec: 1797465600, toSec: 1797552000, sumHourlyUsdE8: '4120024', baseUsdE8: '171667', targetUsdE8: '257501' });
});

test('one raw unit matters for stock, pool funding, reserves and remainder', () => {
  blocked(s => s.inventory.initialChestA9Raw = '9000000000000001', 'INITIAL_ALLOCATION_OVER_CAP');
  blocked(s => s.cash.otherPayablesNano = '1060000000001', 'RESERVE_SHORTFALL');
  blocked(s => s.cash.unallocatedNano = '1028571428571', 'POOL_GRAM_SHORTFALL');
  blocked(s => s.inventory.initialPoolA9Raw = '100000000', 'INITIAL_POOL_TOO_SHALLOW');
  blocked(s => s.inventory.initialPoolA9Raw = 1e15, 'INVALID_POOL');
  blocked(s => delete s.cash.refundReserveNano, 'INVALID_REFUNDS');
  const r = run(s => {
    s.inventory.initialChestA9Raw = '8999999999999999';
    s.inventory.initialPoolA9Raw = '1000000000000001';
    s.cash.unallocatedNano = '1200000000001';
  });
  assert.equal(r.cash.poolBudgetNano, '700000000000');
  assert.equal(r.cash.operationsNano, '300000000001');
  assert.equal(r.initial.gramNano, '580000000001');
});

test('bad or ambiguous quotes cannot produce an opening or settlement calculation', () => {
  blocked(s => s.feeds.pop(), 'TWO_FEEDS_REQUIRED');
  blocked(s => s.feeds[1].source = s.feeds[0].source.toUpperCase(), 'DUPLICATE_FEED');
  blocked(s => s.feeds[0].hours.shift(), 'INCOMPLETE_24H');
  blocked(s => s.feeds[0].hours[1] = s.feeds[0].hours[0], 'HOUR_GAP_OR_DUPLICATE');
  blocked(s => s.feeds[0].hours[7][2] = '99999999999', 'MARKET_TOO_SHALLOW');
  blocked(s => s.feeds[1].hours[2][1] = '166000', 'A9_SOURCE_MISMATCH');
  blocked(s => s.feeds[0].gramUsdE8 = '210000000', 'GRAM_SOURCE_MISMATCH');
  blocked(s => s.feeds.forEach(f => f.hours[19][1] = '220000'), 'HOURLY_PRICE_JUMP');
  blocked(s => s.feeds[1].hours[20][1] = '173999', 'DISPUTED_HOUR');
  blocked(s => s.feeds[1].hours[1][1] = '0', 'INVALID_A9_PRICE');
});

test('only final 12 hours score and equality counts, exactly 7 hours fails', () => {
  const r = run(s => s.feeds.forEach(f => {
    for (let i = 0; i < 12; i++) f.hours[i][1] = '174000';
    f.hours[16][1] = '173999';
    f.hours[17][1] = '174000';
  }));
  assert.equal(r.observation.qualifiedCandles, 7);
  assert.equal(r.observation.passed, false);
  assert.equal(r.ok, true);
});

test('wrong round, unfinished window, stale data, unknown or pending deposits all block', () => {
  blocked(s => s.exampleOnly = false, 'OFFLINE_EXAMPLE_REQUIRED');
  blocked(s => s.round.baseUsdE8 = '116001', 'FIRST_PRICE_MISMATCH');
  blocked(s => s.round.targetUsdE8 = '174001', 'TARGET_MISMATCH');
  blocked(s => s.round.status = 'SETTLED', 'ROUND_NOT_ACTIVE');
  blocked(s => s.asOfSec -= 61, 'OBSERVATION_INCOMPLETE');
  blocked(s => s.asOfSec += 241, 'WINDOW_STALE');
  blocked(s => s.asOfSec += 61 + 10, 'FEED_STALE_OR_FUTURE');
  blocked(s => s.feeds[0].generatedAtSec = s.asOfSec + 1, 'FEED_STALE_OR_FUTURE');
  blocked(s => s.round.pendingDeposits = null, 'INVALID_ROUND_VIEW');
  blocked(s => s.round.pendingDeposits = 1, 'PENDING_DEPOSITS');
});
