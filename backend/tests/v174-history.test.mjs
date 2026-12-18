import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoundHistory } from '../src/v174-history.mjs';
import { createMigratedSqliteD1, createMiniflareD1, createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const legacyPin = { version: '17.3', network: 'local', rc: '0:' + '3'.repeat(64), databaseId: 'legacy-db' };
const candidatePin = { version: '17.4', network: 'local', rc: '0:' + '4'.repeat(64), databaseId: 'candidate-db' };

async function seed(db, id, budget, price, stake = '200000000000') {
  await db.prepare(`INSERT INTO rounds_cache (round_id, status, target_price_usd_e8, twap_24h_usd_e8,
    stake_open_at, stake_close_at, settled_at, total_stake_raw, early_stake_raw, reward_budget_raw,
    qualified_candles, updated_at) VALUES (?, 'SUCCEEDED', '150800', '116000', 1000000, 1086400,
    1129600, ?, '100000000000', ?, 8, 1129600.001)`).bind(id, stake, budget).run();
  if (price) {
    await db.prepare(`INSERT INTO round_candles VALUES (?, 1, 1090000, 1093600, ?, 1),
      (?, 0, 1086400, 1090000, '150799', 0)`).bind(id, price, id).run();
  }
}

async function setup() {
  const legacy = { pin: { ...legacyPin }, db: await createMigratedSqliteD1() };
  const candidate = { pin: { ...candidatePin }, db: createSqliteD1(FRESH_SCHEMA) };
  const inventory = new Map([[legacy.db, legacyPin], [candidate.db, candidatePin]]);
  const config = { legacy, candidate, identify: async db => inventory.get(db) };
  await seed(legacy.db, 1, '400000000000', '150801');
  await seed(candidate.db, 1, '1000000000000', '150802');
  return { config, inventory, history: createRoundHistory(config) };
}

async function unknown(promise) {
  const result = await promise;
  assert.equal(result.state, 'unknown');
  assert.equal(result.rounds, null);
  assert.equal(result.nextBeforeRoundId, null);
}

test('same round on migrated 0046 and fresh SQLite returns only its bound budget and prices', async () => {
  const { config, history } = await setup();
  const dump = () => [config.legacy.db.dump(), config.candidate.db.dump()];
  const before = dump();
  for (const [read, pin, budget, price] of [
    [history.legacy, legacyPin, '400000000000', '150801'],
    [history.candidate, candidatePin, '1000000000000', '150802'],
  ]) {
    const result = await read({ roundId: 1 });
    assert.deepEqual(result, {
      state: 'ready', version: pin.version, network: pin.network, rc: pin.rc, nextBeforeRoundId: null,
      rounds: [{
        roundId: 1, chainFetchedAt: 1129600.001,
        round: { status: 2, targetPriceUsdE8: '150800', twap24hUsdE8: '116000',
          stakeOpenAt: 1000000, stakeCloseAt: 1086400, settledAt: 1129600,
          totalStakeRaw: '200000000000', earlyStakeRaw: '100000000000',
          rewardBudgetRaw: budget, qualifiedCandles: 8 },
        candles: [
          { candleIndex: 0, periodStart: 1086400, periodEnd: 1090000, twapPriceUsdE8: '150799', qualified: false },
          { candleIndex: 1, periodStart: 1090000, periodEnd: 1093600, twapPriceUsdE8: price, qualified: true },
        ],
      }],
    });
  }
  assert.deepEqual(dump(), before);
});

test('older rounds remain addressable beyond the 12-round page and cursors survive new inserts', async () => {
  const { config, history } = await setup();
  const large = '9007199254740993';
  for (let id = 3; id <= 15; id++) await seed(config.candidate.db, id, large, null, '2000000000000000');
  const first = await history.candidate();
  assert.deepEqual(first.rounds.map(r => r.roundId), Array.from({ length: 12 }, (_, i) => 15 - i));
  assert.equal(first.nextBeforeRoundId, 4);
  assert.equal(first.rounds[0].round.rewardBudgetRaw, large);
  assert.deepEqual(first.rounds[0].candles, []);
  await seed(config.candidate.db, 16, large, null, '2000000000000000');
  const next = await history.candidate({ limit: 2, beforeRoundId: first.nextBeforeRoundId });
  assert.deepEqual(next.rounds.map(r => r.roundId), [3, 1]);
  assert.equal(next.nextBeforeRoundId, null);
  assert.equal((await history.candidate({ roundId: 1 })).rounds[0].round.rewardBudgetRaw, '1000000000000');
  const missing = await history.legacy({ roundId: 15 });
  assert.equal(missing.state, 'empty');
  assert.deepEqual(missing.rounds, []);
  assert.equal((await history.candidate({ beforeRoundId: 1 })).state, 'empty');
});

test('query can only select a round or bounded page, never an identity or binding', async () => {
  const { config } = await setup();
  let checks = 0;
  const history = createRoundHistory({ ...config, identify: () => { checks++; return legacyPin; } });
  for (const query of [null, [], { roundId: '1' }, { roundId: 0 }, { roundId: 2 ** 32 },
    { limit: 13 }, { limit: 0 }, { beforeRoundId: -1 }, { beforeRoundId: null }, { profile: 'fast' },
    { roundId: 1, beforeRoundId: 2 }, { roundId: 1, limit: 1 }, { db: config.candidate.db },
    ...Object.entries(candidatePin).map(([key, value]) => ({ [key]: value }))]) {
    await unknown(history.legacy(query));
  }
  assert.equal(checks, 0);
});

test('pins are captured once, actual binding is independently verified on every read', async () => {
  const { config, inventory, history } = await setup();
  const db = config.candidate.db;
  config.candidate.pin = legacyPin;
  config.candidate.db = config.legacy.db;
  assert.equal((await history.candidate()).rounds[0].round.rewardBudgetRaw, '1000000000000');
  for (const change of [{ network: 'mainnet' }, { version: '17.3' }, { databaseId: 'wrong-db' },
    { rc: legacyPin.rc }, { databaseId: undefined }]) {
    inventory.set(db, { ...candidatePin, ...change });
    await unknown(history.candidate());
  }
  inventory.delete(db);
  await unknown(history.candidate());
  assert.equal((await history.legacy()).state, 'ready');
});

test('shared binding, aliases, wrong slot, missing source and non-local pins are rejected', async () => {
  const { config } = await setup();
  const { legacy, candidate } = config;
  for (const override of [
    { candidate: { ...candidate, db: legacy.db } },
    { candidate: { ...candidate, pin: { ...candidatePin, databaseId: legacyPin.databaseId.toUpperCase() } } },
    { candidate: { ...candidate, pin: { ...candidatePin, rc: legacyPin.rc } } },
    { legacy: candidate, candidate: legacy },
  ]) {
    const history = createRoundHistory({ ...config, ...override });
    await unknown(history.legacy());
    await unknown(history.candidate());
  }
  const pin = { ...candidatePin, network: 'testnet' };
  await unknown(createRoundHistory({ ...config, candidate: { ...candidate, pin }, identify: () => pin }).candidate());
  await unknown(createRoundHistory({ ...config, candidate: null }).candidate());
  await unknown(createRoundHistory({ ...config, identify: undefined }).legacy());
});

test('SQLite errors, malformed data and failed identity reads never look empty or consult the other DB', async () => {
  const { config, history } = await setup();
  const { db } = config.candidate;
  let legacyReads = 0;
  const prepare = config.legacy.db.prepare;
  config.legacy.db.prepare = sql => { legacyReads++; return prepare(sql); };
  await unknown(createRoundHistory({ ...config, identify: async () => { throw Error(); } }).candidate());
  db.exec("UPDATE rounds_cache SET reward_budget_raw = '1.5'");
  await unknown(history.candidate());
  db.exec("UPDATE rounds_cache SET reward_budget_raw = '1000000000000'; UPDATE round_candles SET qualified = 2");
  await unknown(history.candidate({ roundId: 1 }));
  db.exec('DROP TABLE round_candles');
  await unknown(history.candidate());
  assert.equal(legacyReads, 0);
  assert.equal((await history.legacy()).state, 'ready');
});

test('an existing finality snapshot must match the cache and the bound network and controller', async () => {
  const { config, history } = await setup();
  const { db } = config.candidate;
  await db.prepare(`INSERT INTO v17_round_finality_snapshots VALUES
    (1, 'local', ?, 2, 1129600, 'tx', '0x0', '200000000000', '1000000000000', 1, 'seed', 'hash', '{}', 1129600)`)
    .bind(candidatePin.rc).run();
  assert.equal((await history.candidate()).state, 'ready');
  for (const mismatch of ["network = 'testnet'", "round_controller = 'other'", 'status_code = 3',
    'settled_at = 1129700', "total_stake_raw = '0'", "reward_budget_raw = '999999999999'", "candle_hash = '0x1'"]) {
    db.exec('SAVEPOINT mismatch; UPDATE v17_round_finality_snapshots SET ' + mismatch);
    await unknown(history.candidate());
    db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
  }
});

test('both versions reject contradictory results, time, supply, cap and individual price flags in isolation', async () => {
  const { config, history } = await setup();
  for (const [side, other] of [['legacy', 'candidate'], ['candidate', 'legacy']]) {
    const { db } = config[side];
    for (const change of [
      'rounds_cache SET qualified_candles=7', "rounds_cache SET status='FAILED'",
      'rounds_cache SET settled_at=1086399', 'rounds_cache SET settled_at=1129599',
      'rounds_cache SET updated_at=1129599', 'rounds_cache SET early_window_seconds=30',
      "rounds_cache SET reward_budget_raw='1000000000001'", "rounds_cache SET reward_budget_raw='0'",
      "rounds_cache SET total_stake_raw='10000000000000000001'",
      "rounds_cache SET total_stake_raw='9999999999999999999'",
      "rounds_cache SET reward_budget_raw='7000000000000000001', total_stake_raw='1500000000000000000'",
      "rounds_cache SET target_price_usd_e8='150799'", "rounds_cache SET target_price_usd_e8='232001'",
      "round_candles SET twap_price_usd_e8='150799' WHERE candle_index=1",
      "round_candles SET twap_price_usd_e8='150800' WHERE candle_index=0",
      'round_candles SET period_start=period_start+1, period_end=period_end+1',
      'round_candles SET period_end=period_end-1', 'rounds_cache SET qualified_candles=12',
    ]) {
      db.exec('SAVEPOINT mismatch; UPDATE ' + change);
      await unknown(history[side]({ roundId: 1 }));
      assert.equal((await history[other]()).state, 'ready', change);
      db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
    }
  }
});

test('only the pinned fast profile accepts five-second candles and the exact 8/12 threshold', async () => {
  const { config, inventory, history } = await setup();
  const { db, pin } = config.candidate;
  db.exec(`UPDATE rounds_cache SET stake_close_at=1000120, early_window_seconds=30, vesting_seconds=600,
    unlock_model='LINEAR_600S', settled_at=1000180, updated_at=1000180;
    DELETE FROM round_candles`);
  for (let i = 0; i < 12; i++) {
    const start = 1000120 + i * 5;
    await db.prepare('INSERT INTO round_candles VALUES (1, ?, ?, ?, ?, ?)')
      .bind(i, start, start + 5, i < 8 ? '150800' : '150799', Number(i < 8)).run();
  }
  await unknown(history.candidate());
  pin.profile = 'fast';
  const fast = createRoundHistory(config);
  await unknown(fast.candidate());
  inventory.set(db, { ...candidatePin, profile: 'fast' });
  const result = await fast.candidate();
  assert.equal(result.rounds[0].candles.length, 12);
  assert.equal(result.rounds[0].round.status, 2);
  db.exec('UPDATE rounds_cache SET settled_at=1000179');
  await unknown(fast.candidate());
  db.exec('UPDATE rounds_cache SET settled_at=1000180, qualified_candles=9');
  await unknown(fast.candidate());
  db.exec(`UPDATE rounds_cache SET qualified_candles=7, status='FAILED', reward_budget_raw='1000000000001';
    UPDATE round_candles SET qualified=0, twap_price_usd_e8='150799' WHERE candle_index=7`);
  assert.equal((await fast.candidate()).rounds[0].round.status, 3);
  db.exec("UPDATE rounds_cache SET status='ABORTED', qualified_candles=0, settled_at=1000299, updated_at=1000300");
  await unknown(fast.candidate());
  db.exec('UPDATE rounds_cache SET settled_at=1000300');
  assert.equal((await fast.candidate()).rounds[0].round.status, 4);
});

test('empty settlement clears the budget, emergency abort retains it and cannot have future candles', async () => {
  const { config, history } = await setup();
  const { db } = config.candidate;
  db.exec("UPDATE rounds_cache SET early_stake_raw='0', total_stake_raw='0'");
  await unknown(history.candidate());
  db.exec("UPDATE rounds_cache SET reward_budget_raw='0'");
  assert.equal((await history.candidate()).state, 'ready');
  db.exec(`UPDATE rounds_cache SET status='ABORTED', settled_at=1000001, qualified_candles=0,
    early_stake_raw='100000000000', total_stake_raw='100000000000', reward_budget_raw='1000000000000'`);
  await unknown(history.candidate());
  db.exec('DELETE FROM round_candles');
  assert.equal((await history.candidate()).state, 'ready');
  db.exec('UPDATE rounds_cache SET settled_at=1086400');
  await unknown(history.candidate());
});

test('local Miniflare D1 preserves integer precision and ordered candle data in the same query', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('local Miniflare unavailable');
  t.after(() => local.dispose());
  const { db } = local;
  await seed(db, 1, '500000000000000001', '150899', '200000000000000000');
  const history = createRoundHistory({ candidate: { db, pin: { ...candidatePin } },
    identify: binding => binding === db ? candidatePin : null });
  const page = await history.candidate();
  assert.equal(page.state, 'ready');
  assert.equal(page.rounds[0].round.rewardBudgetRaw, '500000000000000001');
  assert.deepEqual(page.rounds[0].candles.map(c => c.twapPriceUsdE8), ['150799', '150899']);
  await unknown(history.legacy());
});
