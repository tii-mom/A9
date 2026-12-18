// Local read-only adapter for the 0046 cache. It does not attest chain finality,
// freshness, wallet ownership or receipts. D1 cache keys alone cannot identify a deployment.
import { validStakeTranche } from './v174-pool.mjs';

const MAX_ID = 0xffffffff;
const PAGE_SIZE = 12;
const STATUS = ['UNOPENED', 'ACTIVE', 'SUCCEEDED', 'FAILED', 'ABORTED'];
// Both local versions use the same opening bounds, stake minimum and 8-of-12 rule.
const REGULAR = { stake: 86400, early: 21600, vest: 1209600, candle: 3600, abort: 604800 };
const FAST = { stake: 120, early: 30, vest: 600, candle: 5, abort: 120 };
const SUPPLY = 10_000_000_000_000_000_000n;
const REWARD_LIMIT = 7_000_000_000_000_000_000n;
const isId = n => Number.isInteger(n) && n > 0 && n <= MAX_ID;
const isRaw = s => typeof s === 'string' && /^(0|[1-9]\d{0,38})$/.test(s) && BigInt(s) < (1n << 128n);

function check(condition) {
  if (!condition) throw Error('Invalid local round history');
}

function selection(query) {
  check(query && Object.getPrototypeOf(query) === Object.prototype);
  const keys = Object.keys(query);
  if (keys.includes('roundId')) {
    check(keys.length === 1 && isId(query.roundId));
    return { min: query.roundId, max: query.roundId, limit: 1 };
  }
  check(keys.every(k => k === 'limit' || k === 'beforeRoundId'));
  const { limit = PAGE_SIZE, beforeRoundId } = query;
  check(isId(limit) && limit <= PAGE_SIZE && (!keys.includes('beforeRoundId') || isId(beforeRoundId)));
  return { min: 1, max: beforeRoundId === undefined ? MAX_ID : beforeRoundId - 1, limit };
}

// One SQLite statement keeps prices, cache and any locked snapshot on the same read.
// The extra candle detects oversized histories without reading an unbounded collection.
const HISTORY_SQL = `
  SELECT r.round_id, r.status, r.target_price_usd_e8, r.twap_24h_usd_e8,
         r.stake_open_at, r.stake_close_at, r.settled_at, r.updated_at, r.early_window_seconds, r.vesting_seconds,
         r.total_stake_raw, r.early_stake_raw, r.reward_budget_raw, r.qualified_candles, r.candle_hash,
         s.round_id AS snapshot_id, s.network, s.round_controller, s.status_code,
         s.settled_at AS final_time, s.total_stake_raw AS final_stake, s.reward_budget_raw AS final_budget,
         s.candle_hash AS final_candle_hash,
         (SELECT json_group_array(json_array(candle_index, period_start, period_end, twap_price_usd_e8, qualified))
          FROM (SELECT candle_index, period_start, period_end, twap_price_usd_e8, qualified
                FROM round_candles WHERE round_id = r.round_id ORDER BY candle_index LIMIT 13)) AS prices
    FROM rounds_cache r LEFT JOIN v17_round_finality_snapshots s ON s.round_id = r.round_id
   WHERE r.round_id BETWEEN ? AND ? ORDER BY r.round_id DESC LIMIT ?`;

function validateRound(row, status, timing) {
  const { stake_open_at: open, stake_close_at: close, settled_at: settled,
    updated_at: fetched, qualified_candles: count } = row;
  const end = close + 12 * timing.candle;
  check(status > 0 && isId(open) && isId(close) && close === open + timing.stake &&
    row.early_window_seconds === timing.early && row.vesting_seconds === timing.vest &&
    Number.isFinite(fetched) && fetched >= open && fetched >= settled &&
    Number.isInteger(count) && count >= 0 && count <= 12);
  check([row.target_price_usd_e8, row.twap_24h_usd_e8, row.total_stake_raw, row.early_stake_raw,
    row.reward_budget_raw].every(isRaw));
  const target = BigInt(row.target_price_usd_e8), twap = BigInt(row.twap_24h_usd_e8);
  const base = row.round_id === 1 && twap === 0n ? 116000n : twap;
  check(base > 0n && target >= base * 13n / 10n && target <= base * 2n);
  const total = BigInt(row.total_stake_raw), early = BigInt(row.early_stake_raw);
  const budget = BigInt(row.reward_budget_raw);
  check(validStakeTranche(early) && validStakeTranche(total - early) &&
    ((settled || fetched) >= open + timing.early || early === total));
  check(budget <= REWARD_LIMIT && total + budget <= SUPPLY);
  if (status === 1) {
    check(settled === 0 && count === 0 && budget > 0n && row.snapshot_id === null);
  } else if (status === 4) {
    check(isId(settled) && settled >= open && count === 0 && budget > 0n &&
      /^0x0{1,64}$/.test(row.candle_hash) &&
      (total === 0n || settled < close || settled >= end + timing.abort));
  } else {
    check(isId(settled) && settled >= end && (status === 2) === (count >= 8));
    // An empty normal settlement clears the reservation. A miss retains the
    // original budget in get_round. Only a win records the capped allocation.
    check((budget > 0n) === (total > 0n) && (status !== 2 || budget <= total * 5n));
  }
}

function decode(row, pin, timing) {
  const status = STATUS.indexOf(row.status);
  validateRound(row, status, timing);
  if (row.snapshot_id !== null) {
    check(row.snapshot_id === row.round_id && row.network === pin.network && row.round_controller === pin.rc &&
      row.status_code === status && row.final_candle_hash === row.candle_hash &&
      row.final_time === row.settled_at && row.final_stake === row.total_stake_raw &&
      row.final_budget === row.reward_budget_raw);
  }
  const prices = JSON.parse(row.prices);
  check(Array.isArray(prices) && prices.length <= 12);
  const candles = prices.map(([candleIndex, periodStart, periodEnd, twapPriceUsdE8, qualified], i) => {
    check(Number.isInteger(candleIndex) && candleIndex >= 0 && candleIndex < 12 &&
      (!i || candleIndex > prices[i - 1][0]) && isId(periodStart) && isId(periodEnd) &&
      periodStart === row.stake_close_at + candleIndex * timing.candle &&
      periodEnd === periodStart + timing.candle && periodEnd <= (row.settled_at || row.updated_at) &&
      isRaw(twapPriceUsdE8) && BigInt(twapPriceUsdE8) > 0n &&
      qualified === Number(BigInt(twapPriceUsdE8) >= BigInt(row.target_price_usd_e8)));
    return { candleIndex, periodStart, periodEnd, twapPriceUsdE8, qualified: qualified === 1 };
  });
  if (status === 2 || status === 3) {
    // Missing cached observations are unknown. Check the possible range
    // against the submitted count; with all twelve observations it is exact.
    const hits = candles.filter(c => c.qualified).length;
    check(hits <= row.qualified_candles && row.qualified_candles <= hits + 12 - candles.length);
  }
  return {
    roundId: row.round_id, chainFetchedAt: row.updated_at, candles,
    round: {
      status, targetPriceUsdE8: row.target_price_usd_e8, twap24hUsdE8: row.twap_24h_usd_e8,
      stakeOpenAt: row.stake_open_at, stakeCloseAt: row.stake_close_at, settledAt: row.settled_at,
      totalStakeRaw: row.total_stake_raw, earlyStakeRaw: row.early_stake_raw,
      rewardBudgetRaw: row.reward_budget_raw, qualifiedCandles: row.qualified_candles,
    },
  };
}

// Supply identify(db) from an independent binding inventory. Never derive it
// from the requested version, from the expected pin or from a round number.
export function createRoundHistory({ legacy, candidate, identify } = {}) {
  function bind(version, source, other) {
    const db = source?.db;
    const { version: expected, network, rc, databaseId, profile = 'regular' } = source?.pin ?? {};
    const timing = profile === 'regular' ? REGULAR : profile === 'fast' ? FAST : null;
    const valid = timing && expected === version && network === 'local' && typeof rc === 'string' &&
      /^0:[0-9a-f]{64}$/.test(rc) && rc !== other?.pin?.rc &&
      typeof databaseId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(databaseId) &&
      databaseId.toLowerCase() !== String(other?.pin?.databaseId).toLowerCase() &&
      db && db !== other?.db && typeof db.prepare === 'function';
    return async (query = {}) => {
      try {
        check(valid);
        const { min, max, limit } = selection(query);
        const actual = await identify(db);
        check(actual?.version === version && actual.network === network &&
          actual.rc === rc && actual.databaseId === databaseId &&
          (actual.profile === undefined ? 'regular' : actual.profile) === profile);
        const result = await db.prepare(HISTORY_SQL).bind(min, max, limit + 1).all();
        const rows = result.results;
        check(result.success !== false && !result.error && Array.isArray(rows) && rows.length <= limit + 1);
        check(rows.every(({ round_id: id }, i) => isId(id) && id >= min && id <= max &&
          (!i || id < rows[i - 1].round_id)));
        const rounds = rows.slice(0, limit).map(row => decode(row, { network, rc }, timing));
        return { state: rounds.length ? 'ready' : 'empty', version, network, rc, rounds,
          nextBeforeRoundId: rows.length > limit ? rounds.at(-1).roundId : null };
      } catch {
        return { state: 'unknown', version, rounds: null, nextBeforeRoundId: null };
      }
    };
  }
  return Object.freeze({ legacy: bind('17.3', legacy, candidate), candidate: bind('17.4', candidate, legacy) });
}
