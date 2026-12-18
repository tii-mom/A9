#!/usr/bin/env node
// Offline scenario only. No network, wallet, transaction encoding or operational gates.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatUnits } from '../backend/src/money.mjs';
import { evaluateSettleGate } from '../backend/src/v175/ops.mjs';

const HOUR = 3600;
const CAP = 10_000_000n * 1_000_000_000n;
const P0 = 116000n;
const MAX_PRICE = (1n << 128n) - 1n;
const abs = n => n < 0n ? -n : n;
const ceilDiv = (n, divisor) => (n + divisor - 1n) / divisor;
const target = base => (3n * base + 1n) / 2n;
const exceeds = (primary, other, bps) => abs(primary - other) * 10000n > primary * bps;

function requireThat(ok, reason) {
  if (!ok) throw new Error(reason);
}

function amount(value, field, positive = false) {
  requireThat(typeof value === 'string' && /^(0|[1-9]\d{0,38})$/.test(value), 'INVALID_' + field);
  const n = BigInt(value);
  requireThat((!positive || n > 0n) && n <= MAX_PRICE, 'INVALID_' + field);
  return n;
}

function timestamp(value) {
  requireThat(Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff, 'INVALID_TIMESTAMP');
  return value;
}

function evaluate(s) {
  requireThat(s?.schema === 'a9-offline-scenario/1' && s.exampleOnly === true, 'OFFLINE_EXAMPLE_REQUIRED');
  const { cash, inventory, policy, round, feeds } = s;
  const asOf = timestamp(s.asOfSec);
  const end = timestamp(round?.stakeCloseAtSec) + 12 * HOUR;
  requireThat(asOf >= end, 'OBSERVATION_INCOMPLETE');
  requireThat(asOf - end <= 300, 'WINDOW_STALE');
  requireThat(Number.isSafeInteger(round.id) && round.id > 0 && round.id < 0xffffffff, 'INVALID_ROUND_ID');
  requireThat(round.status === 'ACTIVE', 'ROUND_NOT_ACTIVE');
  requireThat(evaluateSettleGate(round).canSettleOrAbort, 'PENDING_DEPOSITS');
  const base = amount(round.baseUsdE8, 'BASE', true);
  const locked = amount(round.targetUsdE8, 'TARGET', true);
  requireThat(round.id !== 1 || base === P0, 'FIRST_PRICE_MISMATCH');
  requireThat(locked === target(base), 'TARGET_MISMATCH');

  // Retain every prior obligation before considering either discretionary use.
  const gross = amount(cash?.unallocatedNano, 'UNALLOCATED');
  const reserved = amount(cash?.refundReserveNano, 'REFUNDS') + amount(cash?.feesNano, 'FEES') +
    amount(cash?.otherPayablesNano, 'PAYABLES');
  requireThat(gross >= reserved, 'RESERVE_SHORTFALL');
  const net = gross - reserved;
  const lp = net * 70n / 100n;
  const ops = net - lp;
  const chest = amount(inventory?.initialChestA9Raw, 'CHEST', true);
  const pool = amount(inventory?.initialPoolA9Raw, 'POOL', true);
  requireThat(chest + pool <= CAP, 'INITIAL_ALLOCATION_OVER_CAP');
  const depth = amount(policy?.minSideUsdE8, 'MIN_DEPTH', true);
  const maxGap = amount(policy?.maxSourceGapBps, 'GAP');
  const maxJump = amount(policy?.maxHourlyJumpBps, 'JUMP');
  requireThat(maxGap <= 10000n && maxJump <= 10000n, 'INVALID_TOLERANCE');
  requireThat(Array.isArray(feeds) && feeds.length === 2, 'TWO_FEEDS_REQUIRED');
  const sources = new Set();
  const prices = feeds.map(feed => {
    requireThat(typeof feed?.source === 'string' && feed.source.trim(), 'SOURCE_MISSING');
    sources.add(feed.source.trim().toLowerCase());
    const snapshot = timestamp(feed.generatedAtSec);
    requireThat(snapshot >= end && snapshot <= asOf && asOf - snapshot <= 120, 'FEED_STALE_OR_FUTURE');
    requireThat(Array.isArray(feed.hours) && feed.hours.length === 24, 'INCOMPLETE_24H');
    const hours = [];
    for (let i = 0; i < 24; i++) {
      const item = feed.hours[i];
      requireThat(Array.isArray(item) && item.length === 3 &&
        timestamp(item[0]) === end - (23 - i) * HOUR, 'HOUR_GAP_OR_DUPLICATE');
      const price = amount(item[1], 'A9_PRICE', true);
      requireThat(amount(item[2], 'SIDE_DEPTH') >= depth, 'MARKET_TOO_SHALLOW');
      if (i > 0) requireThat(!exceeds(hours[i - 1], price, maxJump), 'HOURLY_PRICE_JUMP');
      hours.push(price);
    }
    return { hours, gram: amount(feed.gramUsdE8, 'GRAM_PRICE', true) };
  });
  requireThat(sources.size === 2, 'DUPLICATE_FEED');
  const [primary, secondary] = prices;
  requireThat(!exceeds(primary.gram, secondary.gram, maxGap), 'GRAM_SOURCE_MISMATCH');
  // Initial pool is a separate launch illustration at P0, never a quote for a live pool.
  const gramNano = ceilDiv(pool * P0, primary.gram);
  requireThat(lp >= gramNano, 'POOL_GRAM_SHORTFALL');
  requireThat(pool * P0 >= depth * 1_000_000_000n && gramNano * primary.gram >= depth * 1_000_000_000n,
    'INITIAL_POOL_TOO_SHALLOW');

  let total = 0n;
  let hits = 0;
  for (const [i, price] of primary.hours.entries()) {
    const check = secondary.hours[i];
    requireThat(!exceeds(price, check, maxGap), 'A9_SOURCE_MISMATCH');
    total += price;
    if (i >= 12) {
      requireThat((price >= locked) === (check >= locked), 'DISPUTED_HOUR');
      if (price >= locked) hits++;
    }
  }
  // 24 equal-duration, consecutive hourly TWAPs. Floor at E8, then round 1.5x half up.
  const mean = total / 24n;
  const nextTarget = target(mean);
  requireThat(nextTarget <= MAX_PRICE, 'TARGET_OVERFLOW');
  return {
    asOfSec: asOf, sources: [...sources],
    cash: { reservedNano: String(reserved), netNano: String(net), poolBudgetNano: String(lp), operationsNano: String(ops) },
    initial: {
      chestA9: formatUnits(chest), poolA9: formatUnits(pool), poolGram: formatUnits(gramNano),
      gramNano: String(gramNano), unusedPoolBudgetNano: String(lp - gramNano),
      unallocatedA9Raw: String(CAP - chest - pool), baseUsdE8: String(P0), targetUsdE8: String(target(P0)),
    },
    observation: { id: round.id, fromSec: end - 12 * HOUR, toSec: end, qualifiedCandles: hits, passed: hits >= 8 },
    nextRoundPreview: { id: round.id + 1, fromSec: end - 24 * HOUR, toSec: end,
      sumHourlyUsdE8: String(total), baseUsdE8: String(mean), targetUsdE8: String(nextTarget) },
  };
}

export function launchScenario(s) {
  const scope = { mode: 'OFFLINE_EXAMPLE', authorized: false, manualReviewRequired: true };
  try { return { ...scope, ok: true, ...evaluate(s) }; }
  catch (error) {
    return { ...scope, ok: false, blockedBy: error.code || error.message, observation: null, nextRoundPreview: null };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    requireThat(!args.length || (args.length === 2 && args[0] === '--config'), 'Expected --config <local JSON file>');
    const file = args.length ? resolve(args[1]) : new URL('./config/scenario.example.json', import.meta.url);
    const result = launchScenario(JSON.parse(await readFile(file, 'utf8')));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch {
    console.error('Expected a readable local JSON file. Usage: node operations/launch-scenario.mjs [--config <file>]');
    process.exitCode = 2;
  }
}
