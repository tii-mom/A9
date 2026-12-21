// Offline tests for A9 v17.5 D-04 read-only market/pool oracle and OpenRound decision.
// All fixtures are isolated, labeled exampleOnly samples; no real network or chain access.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MarketOracleError,
  EVIDENCE_SCHEMA,
  PREVIEW_SCHEMA,
  FIRST_ROUND_BASE_USD_E8,
  FIRST_ROUND_TARGET_USD_E8,
  canonicalJson,
  sha256Hex,
  sha256Canonical,
  evidenceDigest,
  previewDigest,
  chainStateDigest,
  queryIdFromEvidenceHash,
  normalizePolicy,
  normalizeConfig,
  normalizeFixture,
  normalizeChainSnapshot,
  normalizeRoundView,
  normalizePoolSnapshot,
  evaluateTargetCorridor,
  deriveLaterRoundPrices,
  computePoolDepth,
  resolveTwapWindow,
  decideOpenRound,
  previewFromFixture,
  previewLive,
  collectHttpSources,
  fetchJsonGet,
  parseSourcePayload,
  resamplePointsToHourly,
  buildObservationFromSources,
  buildSettlementPrecheck,
  createReadOnlyFetchGuard,
  createProposal,
  buildThresholdRecommendations,
  THRESHOLD_RECOMMENDATIONS_SCHEMA,
  REPORT_SCHEMA,
  REPORT_SUMMARY_SCHEMA,
  buildReviewReport,
  buildReportBlocks,
  renderReviewMarkdown,
  renderReviewHtml,
  reportSummary,
} from '../lib/market-oracle.mjs';
import {
  makeExampleFixture, EXAMPLE_FIXTURES, EXAMPLE_POLICY, EXAMPLE_ADDRESSES,
  EXAMPLE_AS_OF_SEC, EXAMPLE_WINDOW_END_SEC,
} from '../lib/open-round-example.mjs';

const clone = (value) => structuredClone(value);
const previewOf = (kind, mutate = null) => {
  const fx = clone(makeExampleFixture(kind));
  if (mutate) mutate(fx);
  return previewFromFixture(fx);
};
const evidenceOf = (kind, mutate = null) => previewOf(kind, mutate).evidence;
const decide = (kind, mutate = null) => decideOpenRound(evidenceOf(kind, mutate));
const has = (decision, code) => decision.reasonCodes.includes(code);
const findReasons = (decision, code) => decision.reasons.filter((r) => r.code === code);
const expectedWindow2 = { windowStartSec: EXAMPLE_WINDOW_END_SEC - 86400, windowEndSec: EXAMPLE_WINDOW_END_SEC, bucketSeconds: 3600, expectedBuckets: 24 };
const roleAddr = (n) => '0:' + String(n).repeat(2).padStart(64, '0');

test('first round fixture: fixed 116000 -> 174000 allowed; hashes recomputable; fixture labeled', () => {
  const preview = previewOf('first');
  const decision = preview.decision;
  assert.equal(decision.allowed, true, JSON.stringify(decision.reasons));
  assert.equal(decision.reasonCodes.length, 0);
  assert.equal(decision.productionReady, false);
  assert.equal(decision.authorized, false);
  assert.equal(decision.manualReviewRequired, true);
  assert.equal(preview.schema, PREVIEW_SCHEMA);
  assert.equal(preview.mode, 'fixture-example');
  assert.equal(preview.exampleOnly, true);
  assert.equal(preview.productionReady, false);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.authorized, false);
  assert.equal(preview.plan.roundId, 1);
  assert.equal(preview.plan.nextRoundId, 1);
  assert.equal(preview.plan.firstRound, true);
  assert.equal(preview.plan.basePriceUsdE8, '116000');
  assert.equal(preview.plan.targetPriceUsdE8, '174000');
  assert.equal(preview.plan.twap24hUsdE8, '116000');
  assert.equal(preview.plan.corridor.minTargetUsdE8, '150800'); // 1.30x
  assert.equal(preview.plan.corridor.maxTargetUsdE8, '232000'); // 2.00x
  assert.equal(preview.plan.corridor.targetMultipleBps, '15000');
  assert.equal(preview.plan.corridor.inside, true);
  assert.equal(preview.plan.pricing.rule, 'first_round_fixed_base_116000_target_174000');
  assert.equal(preview.plan.pricing.twap.usedForPricing, false);
  assert.equal(preview.plan.pricing.twap.meanFloorUsdE8, '116000');
  assert.equal(preview.plan.openRound.opcode, '0x52540001');
  assert.equal(preview.plan.openRound.queryId, queryIdFromEvidenceHash(preview.evidenceHash));
  assert.equal(BigInt(preview.plan.openRound.queryId), BigInt('0x' + preview.evidenceHash.slice(7, 23)));
  assert.ok(preview.plan.budget.positive);
  assert.equal(preview.plan.expiresAtSec, EXAMPLE_AS_OF_SEC + 300);

  // Evidence hash: canonical JSON sha256, recomputable from evidence alone.
  assert.equal(preview.evidenceHash, evidenceDigest(preview.evidence));
  assert.match(preview.evidenceHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(preview.previewHash, previewDigest(preview));
  assert.match(preview.previewHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(preview.transport.externalNetworkCalls, 0);
  assert.equal(preview.transport.fixture, true);

  // Sources are explicitly labeled isolated fixtures, never real data.
  assert.equal(preview.evidence.exampleOnly, true);
  assert.equal(preview.evidence.mode, 'fixture-example');
  assert.ok(preview.evidence.sources.length >= 2);
  for (const source of preview.evidence.sources) {
    assert.equal(source.source, 'fixture');
    assert.equal(source.exampleOnly, true);
    assert.equal(source.provider, 'fixture');
    assert.ok(source.origin.startsWith('fixture://'));
    assert.equal(source.label, 'ISOLATED_FIXTURE_NOT_PRODUCTION');
  }
  // First-round snapshot also validates the trailing 24h evidence window from the aligned hour.
  assert.deepEqual(preview.evidence.window, expectedWindow2);
  assert.deepEqual(preview.evidence.chain.poolSchedule.roundActive, false);
  assert.equal(preview.evidence.chain.protocolState.currentRoundId, 0);
});

test('first round cannot be repriced by caller-supplied twap/target despite contract permissiveness', () => {
  const base = evidenceOf('first');
  // 150800 is inside the contract corridor [150800, 232000], but first round must be 174000.
  const insideCorridorWrong = decideOpenRound({ ...base, requestedTargetUsdE8: '150800' });
  assert.equal(insideCorridorWrong.allowed, false);
  assert.ok(has(insideCorridorWrong, 'REQUESTED_TARGET_MISMATCH'));
  assert.ok(!has(insideCorridorWrong, 'TARGET_OUTSIDE_CONTRACT_CORRIDOR'));

  const belowCorridor = decideOpenRound({ ...base, requestedTargetUsdE8: '150799' });
  assert.equal(belowCorridor.allowed, false);
  assert.ok(has(belowCorridor, 'REQUESTED_TARGET_MISMATCH'));
  assert.ok(has(belowCorridor, 'TARGET_OUTSIDE_CONTRACT_CORRIDOR'));

  const aboveCorridor = decideOpenRound({ ...base, requestedTargetUsdE8: '232001' });
  assert.equal(aboveCorridor.allowed, false);
  assert.ok(has(aboveCorridor, 'REQUESTED_TARGET_MISMATCH'));
  assert.ok(has(aboveCorridor, 'TARGET_OUTSIDE_CONTRACT_CORRIDOR'));

  const boundaryTargets = ['150800', '232000'];
  for (const target of boundaryTargets) {
    const decision = decideOpenRound({ ...base, requestedTargetUsdE8: target });
    assert.equal(decision.allowed, false, `${target} is in corridor but not the fixed first-round target`);
    assert.ok(has(decision, 'REQUESTED_TARGET_MISMATCH'));
    assert.ok(!has(decision, 'TARGET_OUTSIDE_CONTRACT_CORRIDOR'));
  }
  // 174000 is accepted as requestedTarget only because it equals the fixed rule target.
  const fixed = decideOpenRound({ ...base, requestedTargetUsdE8: '174000' });
  assert.equal(fixed.allowed, true, JSON.stringify(fixed.reasons));

  // Exact contract corridor bounds from RoundController.tolk: [floor(1.30*base), 2.00*base].
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '116000', targetPriceUsdE8: '150799' }).inside, false);
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '116000', targetPriceUsdE8: '150800' }).inside, true);
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '116000', targetPriceUsdE8: '232000' }).inside, true);
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '116000', targetPriceUsdE8: '232001' }).inside, false);
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '171667', targetPriceUsdE8: '223166' }).inside, false);
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '171667', targetPriceUsdE8: '223167' }).inside, true);
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '171667', targetPriceUsdE8: '343334' }).inside, true);
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '171667', targetPriceUsdE8: '343335' }).inside, false);
  // Contract min is floor(base*13/10); max is base*2.
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '11', targetPriceUsdE8: '14' }).minTargetUsdE8, '14');
  assert.equal(evaluateTargetCorridor({ basePriceUsdE8: '11', targetPriceUsdE8: '14' }).maxTargetUsdE8, '22');
});

test('later round: previous settled 24h TWAP floor x1.5 half-up (docs/25 sample: 171667 -> 257501)', () => {
  const preview = previewOf('second');
  const decision = preview.decision;
  assert.equal(decision.allowed, true, JSON.stringify(decision.reasons));
  assert.equal(decision.productionReady, false);
  const plan = preview.plan;
  assert.equal(plan.roundId, 2);
  assert.equal(plan.nextRoundId, 2);
  assert.equal(plan.firstRound, false);
  assert.equal(plan.basePriceUsdE8, '171667');
  assert.equal(plan.targetPriceUsdE8, '257501');
  assert.equal(plan.corridor.minTargetUsdE8, '223167');
  assert.equal(plan.corridor.maxTargetUsdE8, '343334');
  assert.equal(plan.corridor.inside, true);
  assert.equal(plan.pricing.rule, 'previous_settled_round_24h_twap_times_1.5');
  assert.equal(plan.pricing.targetRounding, 'half_up');
  assert.equal(plan.pricing.targetFormula, 'ceil(3*base/2) = floor((3*base+1)/2)');
  assert.equal(plan.pricing.twap.usedForPricing, true);
  assert.equal(plan.pricing.twap.sumWeightedUsdE8, '4120024'); // 12*170001 + 4*172001 + 8*174001
  assert.equal(plan.pricing.twap.meanFloorUsdE8, '171667');
  assert.equal(plan.pricing.twap.rounding, 'floor');
  assert.deepEqual(plan.pricing.twap.sourceId, 'fixture-primary');
  assert.equal(plan.window.windowEndSec, EXAMPLE_WINDOW_END_SEC);
  assert.equal(plan.window.windowStartSec, EXAMPLE_WINDOW_END_SEC - 86400);
  assert.equal(plan.expiresAtSec, EXAMPLE_AS_OF_SEC + 300);
  // Recompute from raw sample arithmetic (independent of library internals).
  const hours = preview.evidence.sources[0].hours.map((h) => BigInt(h.priceUsdE8));
  assert.equal(hours.length, 24);
  const sum = hours.reduce((a, b) => a + b, 0n);
  const mean = sum / 24n;
  const target = (3n * mean + 1n) / 2n;
  assert.equal(sum.toString(), '4120024');
  assert.equal(mean.toString(), '171667');
  assert.equal(target.toString(), '257501');
  // Price fields are decimal strings (JSON-safe E8 integers).
  assert.equal(typeof plan.basePriceUsdE8, 'string');
  assert.equal(typeof plan.openRound.twap24hUsdE8, 'string');
  assert.equal(plan.openRound.twap24hUsdE8, '171667');
  assert.equal(plan.openRound.targetPriceUsdE8, '257501');

  // Later-round corridor boundaries via decideOpenRound: below 1.30x / above 2.00x rejected.
  const baseEv = preview.evidence;
  for (const [badTarget, code] of [['223166', 'TARGET_OUTSIDE_CONTRACT_CORRIDOR'], ['343335', 'TARGET_OUTSIDE_CONTRACT_CORRIDOR']]) {
    const bad = decideOpenRound({ ...baseEv, requestedTargetUsdE8: badTarget });
    assert.equal(bad.allowed, false);
    assert.ok(has(bad, 'REQUESTED_TARGET_MISMATCH'));
    assert.ok(has(bad, code));
  }
  for (const goodTarget of ['223167', '343334']) {
    // Inside corridor but not the 1.5x rule target -> still rejected by the pricing rule.
    const badRule = decideOpenRound({ ...baseEv, requestedTargetUsdE8: goodTarget });
    assert.equal(badRule.allowed, false);
    assert.ok(has(badRule, 'REQUESTED_TARGET_MISMATCH'));
    assert.ok(!has(badRule, 'TARGET_OUTSIDE_CONTRACT_CORRIDOR'));
  }
  const ruleTarget = decideOpenRound({ ...baseEv, requestedTargetUsdE8: '257501' });
  assert.equal(ruleTarget.allowed, true, JSON.stringify(ruleTarget.reasons));
});

test('later-round rounding boundary: odd mean rounds target half-up, exact E8 integers', () => {
  // All 24 hourly prices = 116001 -> mean 116001 -> 1.5x = 174001.5 -> half-up 174002.
  const preview = previewOf('second', (fx) => {
    fx.market.sources[0].hours = Array.from({ length: 24 }, (_, i) => [1797469200 + i * 3600, '116001']);
    fx.market.sources[1].hours = Array.from({ length: 24 }, (_, i) => [1797469200 + i * 3600, '116002']);
    fx.pool.reserveGramNano = '580005000000'; // implied 116001 E8 at GRAM=2 USD
  });
  assert.equal(preview.decision.allowed, true, JSON.stringify(preview.decision.reasons));
  assert.equal(preview.plan.basePriceUsdE8, '116001');
  assert.equal(preview.plan.targetPriceUsdE8, '174002');
  assert.equal(preview.plan.corridor.targetMultipleBps, '15000'); // floor(174002*10000/116001) = 15000
  // Direct helper: 171667*1.5 = 257500.5 -> 257501; 100001*1.5 = 150001.5 -> 150002.
  assert.equal(deriveLaterRoundPrices('171667').targetPriceUsdE8, '257501');
  assert.equal(deriveLaterRoundPrices('100001').targetPriceUsdE8, '150002');
  assert.equal(deriveLaterRoundPrices('116000').targetPriceUsdE8, '174000');
  // First-round constants are fixed and exported.
  assert.equal(FIRST_ROUND_BASE_USD_E8, 116000n);
  assert.equal(FIRST_ROUND_TARGET_USD_E8, 174000n);
});

test('stale / future / pre-window snapshots and stale chain+pool snapshots are rejected', () => {
  // Exact age boundary: 120s allowed, 121s rejected (asOf = windowEnd + age so snapshots stay >= windowEnd).
  const atLimit = decide('first', (fx) => {
    fx.asOfSec = EXAMPLE_WINDOW_END_SEC + 120;
    for (const s of fx.market.sources) s.generatedAtSec = EXAMPLE_WINDOW_END_SEC;
  });
  assert.equal(atLimit.allowed, true, JSON.stringify(atLimit.reasons));
  const stale = decide('first', (fx) => {
    fx.asOfSec = EXAMPLE_WINDOW_END_SEC + 121;
    for (const s of fx.market.sources) s.generatedAtSec = EXAMPLE_WINDOW_END_SEC;
  });
  assert.equal(stale.allowed, false);
  assert.ok(has(stale, 'SOURCE_STALE'));
  assert.equal(stale.plan, null);

  // Snapshot generated before the aligned window end is rejected (sampling window not final).
  const beforeWindow = decide('first', (fx) => { fx.market.sources[0].generatedAtSec = EXAMPLE_WINDOW_END_SEC - 1; });
  assert.equal(beforeWindow.allowed, false);
  assert.ok(has(beforeWindow, 'SOURCE_GENERATED_BEFORE_WINDOW'));

  // Snapshot from the future (beyond maxFutureSkewSeconds=0) is rejected.
  const future = decide('first', (fx) => { fx.market.sources[0].generatedAtSec = fx.asOfSec + 1; });
  assert.equal(future.allowed, false);
  assert.ok(has(future, 'SOURCE_FROM_FUTURE'));

  // Evidence window must be anchored to asOf (first round) / observation end (later rounds).
  const baseEv = evidenceOf('second');
  const shifted = decideOpenRound({ ...baseEv, window: { ...baseEv.window, windowEndSec: baseEv.window.windowEndSec + 3600, windowStartSec: baseEv.window.windowStartSec + 3600 } });
  assert.equal(shifted.allowed, false);
  assert.ok(has(shifted, 'WINDOW_MISALIGNED'));

  // For a later round, asOf before observation end -> OBSERVATION_WINDOW_NOT_COMPLETE.
  const earlyEv = evidenceOf('second');
  const early = decideOpenRound({ ...earlyEv, asOfSec: EXAMPLE_WINDOW_END_SEC - 10, expiresAtSec: EXAMPLE_WINDOW_END_SEC - 10 + 300 });
  assert.equal(early.allowed, false);
  assert.ok(has(early, 'OBSERVATION_WINDOW_NOT_COMPLETE'));
  // ... and sources generated after asOf are future snapshots in that evidence.
  assert.ok(has(early, 'SOURCE_FROM_FUTURE'));

  // Evidence past its own expiresAtSec.
  const expired = decideOpenRound({ ...baseEv, asOfSec: baseEv.expiresAtSec + 1 });
  assert.equal(expired.allowed, false);
  assert.ok(has(expired, 'EVIDENCE_EXPIRED'));

  // Chain/pool snapshot staleness (same maxSampleAgeSeconds=120 example threshold).
  const staleChain = decide('first', (fx) => { fx.chain.observedAtSec = fx.asOfSec - 121; });
  assert.equal(staleChain.allowed, false);
  assert.ok(has(staleChain, 'CHAIN_SNAPSHOT_STALE'));
  const stalePool = decide('first', (fx) => { fx.pool.observedAtSec = fx.asOfSec - 121; });
  assert.equal(stalePool.allowed, false);
  assert.ok(has(stalePool, 'POOL_SNAPSHOT_STALE'));
});

test('two-source reconciliation: hour gap, TWAP gap and GRAM rate gap thresholds reject; boundary passes', () => {
  // Actual per-hour gap in second fixture is 100 E8 on primary >= 170001 (~5.7-5.9 bps).
  // maxSourceGapBps=6 passes, 5 rejects (contract example thresholds, not production values).
  const boundaryPass = decide('second', (fx) => { fx.config.policy.sources.maxSourceGapBps = 6; });
  assert.equal(boundaryPass.allowed, true, JSON.stringify(boundaryPass.reasons));
  const boundaryFail = decide('second', (fx) => { fx.config.policy.sources.maxSourceGapBps = 5; });
  assert.equal(boundaryFail.allowed, false);
  assert.ok(has(boundaryFail, 'SOURCE_DISAGREEMENT'));

  // Secondary source drifts +3000 E8 from primary (>100 bps example max) at every hour.
  const gap = decide('second', (fx) => {
    for (const row of fx.market.sources[1].hours) row[1] = String(BigInt(row[1]) + 3000n);
  });
  assert.equal(gap.allowed, false);
  assert.ok(has(gap, 'SOURCE_DISAGREEMENT'));
  assert.ok(has(gap, 'SOURCE_TWAP_DISAGREEMENT'));
  assert.ok(findReasons(gap, 'SOURCE_DISAGREEMENT').length > 0);

  // One hour only: still rejected, with hour detail.
  const oneHour = decide('second', (fx) => { fx.market.sources[1].hours[16][1] = String(BigInt(fx.market.sources[1].hours[16][1]) + 3000n); });
  assert.equal(oneHour.allowed, false);
  assert.ok(has(oneHour, 'SOURCE_DISAGREEMENT'));
  const reason = findReasons(oneHour, 'SOURCE_DISAGREEMENT')[0];
  assert.equal(reason.detail.hourIndex, 16);
  assert.equal(reason.detail.otherSourceId, 'fixture-secondary');

  // GRAM/USD gap: 200000000 vs 202100000 = 1.05% > 100 bps example max -> reject.
  const gramGap = decide('second', (fx) => { fx.market.sources[1].gramUsdE8 = '202100000'; });
  assert.equal(gramGap.allowed, false);
  assert.ok(has(gramGap, 'GRAM_RATE_DISAGREEMENT'));
  // GRAM gap within threshold: 200000000 vs 201000000 = 0.5% -> allowed.
  const gramOk = decide('second', (fx) => { fx.market.sources[1].gramUsdE8 = '201000000'; });
  assert.equal(gramOk.allowed, true, JSON.stringify(gramOk.reasons));

  // Duplicate source id / origin cannot masquerade as two independent sources.
  const dupOrigin = decide('second', (fx) => { fx.market.sources[1].origin = fx.market.sources[0].origin; });
  assert.equal(dupOrigin.allowed, false);
  assert.ok(has(dupOrigin, 'DUPLICATE_SOURCE'));
  const dupId = decide('second', (fx) => { fx.market.sources[1].id = fx.market.sources[0].id; });
  assert.equal(dupId.allowed, false);
  assert.ok(has(dupId, 'DUPLICATE_SOURCE'));
});

test('missing source / source error / HTTP timeout+retry are rejected with bounded attempts and GET only', async () => {
  const missing = decide('second', (fx) => { fx.market.sources.pop(); });
  assert.equal(missing.allowed, false);
  assert.ok(has(missing, 'INSUFFICIENT_INDEPENDENT_SOURCES'));

  const errored = decide('second', (fx) => {
    fx.market.sources.pop();
    fx.market.sourceErrors = [{ id: 'fixture-secondary', code: 'SOURCE_TIMEOUT', message: 'GET timed out after 20ms' }];
  });
  assert.equal(errored.allowed, false);
  assert.ok(has(errored, 'SOURCE_UNAVAILABLE'));
  assert.ok(has(errored, 'INSUFFICIENT_INDEPENDENT_SOURCES'));

  const base = makeExampleFixture('first');
  const sourceA = base.market.sources[0];
  const sourceB = base.market.sources[1];
  const makeLiveConfig = (overrides = {}) => ({
    ...clone(base.config),
    exampleOnly: false,
    rpc: { apiBase: 'https://toncenter.example.invalid/api/v2', minIntervalMs: 0, maxRetries: 0, timeoutMs: 1000 },
    sources: [
      { id: 'http-a', provider: 'generic', url: 'https://mkt-a.example.invalid/a9?end={windowEndSec}', data: 'both', timeoutMs: 200, retries: 0, ...overrides.a },
      { id: 'http-b', provider: 'generic', url: 'https://mkt-b.example.invalid/a9?end={windowEndSec}', data: 'both', timeoutMs: 60, retries: 1, ...overrides.b },
    ],
  });
  const chainReader = {
    readChainSnapshot: async () => clone(base.chain),
    readPoolSnapshot: async () => clone(base.pool),
  };
  const payload = (s) => ({ hours: s.hours, gramUsdE8: s.gramUsdE8, generatedAtSec: base.asOfSec - 15 });
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method });
    if (url.includes('mkt-a')) return { ok: true, status: 200, json: async () => payload(sourceA) };
    // Never resolves; only AbortController timeout/race should end this attempt.
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
  };
  const started = Date.now();
  const preview = await previewLive({ config: makeLiveConfig(), fetchImpl, chainReader, env: {}, nowSec: () => base.asOfSec });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `timeout+retry should finish quickly, took ${elapsed}ms`);
  assert.equal(preview.decision.allowed, false);
  assert.ok(has(preview.decision, 'SOURCE_UNAVAILABLE'));
  assert.ok(has(preview.decision, 'INSUFFICIENT_INDEPENDENT_SOURCES'));
  assert.equal(calls.filter((c) => c.url.includes('mkt-a')).length, 1);
  assert.equal(calls.filter((c) => c.url.includes('mkt-b')).length, 2, 'retries=1 means at most 2 attempts');
  for (const c of calls) assert.equal(c.method, 'GET');
  const timeoutErr = preview.evidence.sourceErrors.find((e) => e.id === 'http-b');
  assert.equal(timeoutErr.code, 'SOURCE_TIMEOUT');

  // fetchJsonGet: bounded retries on 500 then success; 4xx not retried.
  let attempts = 0;
  const flaky = async () => {
    attempts += 1;
    if (attempts < 3) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const json = await fetchJsonGet({ url: 'https://x.example.invalid/data', fetchImpl: flaky, timeoutMs: 100, retries: 2, retryDelayMs: 1 });
  assert.deepEqual(json, { ok: true });
  assert.equal(attempts, 3);
  let badAttempts = 0;
  await assert.rejects(
    () => fetchJsonGet({ url: 'https://x.example.invalid/data', fetchImpl: async () => { badAttempts += 1; return { ok: false, status: 400, json: async () => ({}) }; }, retries: 2, retryDelayMs: 1 }),
    (e) => e instanceof MarketOracleError && e.code === 'SOURCE_HTTP_ERROR',
  );
  assert.equal(badAttempts, 1);
  await assert.rejects(
    () => fetchJsonGet({ url: 'https://x.example.invalid/data', fetchImpl: async () => new Promise(() => {}), timeoutMs: 15, retries: 0 }),
    (e) => e instanceof MarketOracleError && e.code === 'SOURCE_TIMEOUT',
  );
});

test('pool missing / undeployed / probe failed / stale / zero reserves / address mismatch rejected', () => {
  const noPool = previewOf('no-pool');
  assert.equal(noPool.decision.allowed, false);
  assert.ok(has(noPool.decision, 'NO_POOL'));

  const base = evidenceOf('first');
  // Unconfigured pool snapshot.
  const unconfigured = decideOpenRound({ ...base, pool: { configured: false, address: null, deployed: false, observedAtSec: base.asOfSec - 5, note: 'POOL_NOT_CONFIGURED' } });
  assert.equal(unconfigured.allowed, false);
  assert.ok(has(unconfigured, 'NO_POOL'));
  // Deployed=false.
  const notDeployed = decideOpenRound({ ...base, pool: { configured: true, address: EXAMPLE_ADDRESSES.pool, deployed: false, observedAtSec: base.asOfSec - 5, accountState: 'uninitialized' } });
  assert.equal(notDeployed.allowed, false);
  assert.ok(has(notDeployed, 'POOL_NOT_DEPLOYED'));
  // Probe failure (get-method failed / account lookup failed).
  const probeFailed = decideOpenRound({ ...base, pool: { configured: true, address: EXAMPLE_ADDRESSES.pool, deployed: true, observedAtSec: base.asOfSec - 5, probeFailed: true, probeError: 'exit code 11' } });
  assert.equal(probeFailed.allowed, false);
  assert.ok(has(probeFailed, 'POOL_PROBE_FAILED'));
  const lookupFailed = decideOpenRound({ ...base, pool: { configured: true, address: EXAMPLE_ADDRESSES.pool, deployed: false, observedAtSec: base.asOfSec - 5, error: 'POOL_ACCOUNT_LOOKUP_FAILED' } });
  assert.equal(lookupFailed.allowed, false);
  assert.ok(has(lookupFailed, 'POOL_PROBE_FAILED'));
  // Address mismatch against config.
  const wrongPool = decideOpenRound({ ...base, pool: { ...base.pool, address: roleAddr('99') } });
  assert.equal(wrongPool.allowed, false);
  assert.ok(has(wrongPool, 'POOL_ADDRESS_MISMATCH'));
  // Zero reserves.
  const zero = decideOpenRound({ ...base, pool: { ...base.pool, reserveGramNano: '0' } });
  assert.equal(zero.allowed, false);
  assert.ok(has(zero, 'POOL_RESERVES_INVALID'));
  const missingReserves = decideOpenRound({ ...base, pool: { configured: true, address: EXAMPLE_ADDRESSES.pool, deployed: true, observedAtSec: base.asOfSec - 5 } });
  assert.equal(missingReserves.allowed, false);
  assert.ok(has(missingReserves, 'POOL_RESERVES_INVALID'));
});

test('pool depth boundaries: reserve/side/slippage/price-gap parameters are enforced exactly', () => {
  const policy = normalizePolicy(EXAMPLE_POLICY);
  const common = {
    reserveA9Raw: '1000000000000000', // 1,000,000 A9
    reserveGramNano: '580000000000', // 580 GRAM at $2
    a9UsdE8: '116000',
    gramUsdE8: '200000000',
  };
  const base = computePoolDepth({ ...common, policy });
  assert.equal(base.ok, true);
  assert.equal(base.a9SideUsdE8, '116000000000'); // $1,160.00
  assert.equal(base.gramSideUsdE8, '116000000000');
  assert.equal(base.poolImpliedA9UsdE8, '116000');
  assert.equal(base.poolSpotGapBps, '0');
  assert.equal(base.referenceSell.outGramNano, '577684049');
  assert.equal(base.referenceSell.slippageBps, '40');

  const withPolicy = (patch) => computePoolDepth({ ...common, policy: { ...clone(policy), depth: { ...clone(policy.depth), ...patch } } });
  // min side USD boundary ($1,160.00 exactly in sample): equal passes, +1 E8 fails both sides.
  assert.equal(withPolicy({ minSideUsdE8: '116000000000' }).ok, true);
  const tooHighSide = withPolicy({ minSideUsdE8: '116000000001' });
  assert.equal(tooHighSide.checks.minA9SideUsd, false);
  assert.equal(tooHighSide.checks.minGramSideUsd, false);
  // raw reserve thresholds exactly at boundary pass, +1 fails.
  assert.equal(withPolicy({ minPoolA9Raw: '1000000000000000' }).checks.minReserveA9, true);
  assert.equal(withPolicy({ minPoolA9Raw: '1000000000000001' }).checks.minReserveA9, false);
  assert.equal(withPolicy({ minPoolGramNano: '580000000000' }).checks.minReserveGram, true);
  assert.equal(withPolicy({ minPoolGramNano: '580000000001' }).checks.minReserveGram, false);
  // slippage boundary: actual estimate is 40 bps -> 40 passes, 39 fails.
  assert.equal(withPolicy({ maxSlippageBps: 40 }).checks.maxSlippage, true);
  assert.equal(withPolicy({ maxSlippageBps: 39 }).checks.maxSlippage, false);
  // a larger reference sell raises estimated slippage beyond the example 300 bps cap.
  const bigSell = computePoolDepth({ ...common, policy: { ...clone(policy), depth: { ...clone(policy.depth), referenceSellA9Raw: '100000000000000' } } });
  assert.equal(bigSell.referenceSell.slippageBps, '934');
  assert.equal(bigSell.checks.maxSlippage, false);

  // decideOpenRound rejects when the configured depth thresholds are violated.
  const baseEv = evidenceOf('first');
  const sideFailEv = { ...baseEv, policy: { ...baseEv.policy, depth: { ...baseEv.policy.depth, minSideUsdE8: '116000000001' } } };
  const sideFail = decideOpenRound(sideFailEv);
  assert.equal(sideFail.allowed, false);
  assert.equal(findReasons(sideFail, 'POOL_DEPTH_TOO_LOW').length, 2);
  const slipFail = decide('first', (fx) => { fx.config.policy.depth.maxSlippageBps = 39; });
  assert.equal(slipFail.allowed, false);
  assert.ok(has(slipFail, 'POOL_SLIPPAGE_TOO_HIGH'));
  const rawFail = decide('first', (fx) => { fx.config.policy.depth.minPoolGramNano = '580000000001'; });
  assert.equal(rawFail.allowed, false);
  assert.ok(has(rawFail, 'POOL_GRAM_RESERVE_BELOW_MINIMUM'));

  // Threshold-independent absolute rejection: pool implied price far away from latest primary hour.
  const priceGap = decide('first', (fx) => { fx.pool.reserveGramNano = '700000000000'; }); // implied 140000 vs 116000
  assert.equal(priceGap.allowed, false);
  assert.ok(has(priceGap, 'POOL_PRICE_DISAGREEMENT'));
  // Pool-implied price differs by 1 E8 with maxPoolSpotGapBps=0 -> rejected (gap product > 0).
  const spotGap = decide('first', (fx) => {
    fx.config.policy.sources.maxPoolSpotGapBps = 0;
    fx.pool.reserveGramNano = '580005000000';
  });
  assert.equal(spotGap.allowed, false);
  assert.ok(has(spotGap, 'POOL_PRICE_DISAGREEMENT'));
});

test('samples: insufficient count, misaligned timestamps and abnormal adjacent jumps rejected', () => {
  const shortSeries = decide('second', (fx) => { fx.market.sources[0].hours.pop(); });
  assert.equal(shortSeries.allowed, false);
  assert.ok(has(shortSeries, 'INSUFFICIENT_SAMPLES'));
  assert.ok(has(shortSeries, 'WINDOW_NOT_COVERED'));

  const emptySeries = decide('second', (fx) => { fx.market.sources[0].hours = []; });
  assert.equal(emptySeries.allowed, false);
  assert.ok(has(emptySeries, 'INSUFFICIENT_SAMPLES'));

  const shiftedHour = decide('second', (fx) => { fx.market.sources[0].hours[5][0] += 1; });
  assert.equal(shiftedHour.allowed, false);
  assert.ok(has(shiftedHour, 'HOUR_GAP_OR_DUPLICATE'));

  const outOfOrder = decide('second', (fx) => {
    const h = fx.market.sources[0].hours;
    [h[3], h[4]] = [h[4], h[3]];
  });
  assert.equal(outOfOrder.allowed, false);
  assert.ok(has(outOfOrder, 'HOUR_GAP_OR_DUPLICATE'));

  // 20% single-hour spike in both sources (>12% example max, while cross-source gap stays ~0.05%).
  const jump = decide('second', (fx) => {
    fx.market.sources[0].hours[10][1] = '195001';
    fx.market.sources[1].hours[10][1] = '195101';
  });
  assert.equal(jump.allowed, false);
  // Each source sees the spike and the fall back to the next hour -> 2 jumps per source (4 total).
  assert.equal(findReasons(jump, 'ABNORMAL_PRICE_JUMP').length, 4);
  const jumpDetail = findReasons(jump, 'ABNORMAL_PRICE_JUMP')[0].detail;
  assert.equal(jumpDetail.sourceId, 'fixture-primary');
  assert.equal(jumpDetail.index, 10);

  // Jump threshold boundary: max sample jump is ~117.6 bps (170001 -> 172001).
  const jumpPass = decide('second', (fx) => { fx.config.policy.sources.maxAdjacentJumpBps = 118; });
  assert.equal(jumpPass.allowed, true, JSON.stringify(jumpPass.reasons));
  const jumpFail = decide('second', (fx) => { fx.config.policy.sources.maxAdjacentJumpBps = 117; });
  assert.equal(jumpFail.allowed, false);
  assert.ok(has(jumpFail, 'ABNORMAL_PRICE_JUMP'));
});

test('active round and insufficient/inconsistent budget are rejected; protocol end is rejected', () => {
  const active = previewOf('active');
  assert.equal(active.decision.allowed, false);
  assert.ok(has(active.decision, 'ROUND_ALREADY_ACTIVE'));
  assert.equal(active.plan, null);
  // Even though blocked, the sheet still shows the tentative calculation and precheck.
  assert.equal(active.calculation.basePriceUsdE8, '171667');
  assert.equal(active.calculation.targetPriceUsdE8, '257501');

  const baseEv = evidenceOf('first');
  const zeroBudgetEv = clone(baseEv);
  zeroBudgetEv.chain.protocolState.poolRemainingRaw = '0';
  zeroBudgetEv.chain.protocolState.carryRaw = '0';
  zeroBudgetEv.chain.rewardPoolBudget.baseRaw = '0';
  zeroBudgetEv.chain.rewardPoolBudget.carryRaw = '0';
  const zero = decideOpenRound(zeroBudgetEv);
  assert.equal(zero.allowed, false);
  assert.ok(has(zero, 'BUDGET_NOT_READY'));

  // Budget inconsistency between getters is never silently trusted.
  const inconsistentEv = evidenceOf('second');
  inconsistentEv.chain.rewardPoolBudget.baseRaw = '1';
  const inconsistent = decideOpenRound(inconsistentEv);
  assert.equal(inconsistent.allowed, false);
  assert.ok(has(inconsistent, 'BUDGET_INCONSISTENT'));
  // Mismatch formula example: tamper protocol pool remainder while budget stays reported.
  const mismatchedEv = evidenceOf('second');
  mismatchedEv.chain.protocolState.poolRemainingRaw = '1';
  const mismatched = decideOpenRound(mismatchedEv);
  assert.equal(mismatched.allowed, false);
  assert.ok(has(mismatched, 'BUDGET_INCONSISTENT'));

  const ended = decide('first', (fx) => { fx.chain.protocolState.endAt = 1; });
  assert.equal(ended.allowed, false);
  assert.ok(has(ended, 'PROTOCOL_ENDED'));

  const pending = decide('second', (fx) => { fx.chain.currentRound.pendingDeposits = 2; });
  assert.equal(pending.allowed, false);
  assert.ok(has(pending, 'PENDING_DEPOSITS'));
  const pendingReason = findReasons(pending, 'PENDING_DEPOSITS')[0];
  assert.equal(pendingReason.detail.contractCode, 250); // DepositPending

  // Active round in the schedule alone also blocks (roundActive=true with UNOPENED state is inconsistent + active).
  const scheduleActive = decide('first', (fx) => { fx.chain.poolSchedule.roundActive = true; });
  assert.equal(scheduleActive.allowed, false);
  assert.ok(has(scheduleActive, 'ROUND_ALREADY_ACTIVE'));

  // Inconsistent chain snapshots.
  const inconsistentStatus = decide('first', (fx) => { fx.chain.currentRound.status = 2; });
  assert.equal(inconsistentStatus.allowed, false);
  assert.ok(has(inconsistentStatus, 'CHAIN_STATE_INCONSISTENT'));
  const wrongOpener = decide('first', (fx) => { fx.chain.governanceConfig.roundOpener = roleAddr('99'); });
  assert.equal(wrongOpener.allowed, false);
  assert.ok(has(wrongOpener, 'ROUND_OPENER_MISMATCH'));
  const wrongTiming = decide('first', (fx) => { fx.chain.governanceConfig.abortTimeoutSeconds = 1; });
  assert.equal(wrongTiming.allowed, false);
  assert.ok(has(wrongTiming, 'TIMING_CONFIG_MISMATCH'));
});

test('evidence hash is canonical, order-insensitive and changes with any pricing input', () => {
  const preview = previewOf('second');
  const ev = preview.evidence;
  assert.equal(evidenceDigest(ev), preview.evidenceHash);
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.equal(sha256Canonical({ a: 1, b: 2 }), sha256Canonical({ b: 2, a: 1 }));
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

  // Reordering object keys does not change the evidence digest.
  const reordered = {};
  for (const key of Object.keys(ev).reverse()) reordered[key] = ev[key];
  assert.equal(evidenceDigest(reordered), preview.evidenceHash);

  // Changing a pricing input changes evidenceHash; a large move also blocks the decision.
  const tampered = clone(ev);
  tampered.sources[0].hours[23].priceUsdE8 = '180001';
  assert.notEqual(evidenceDigest(tampered), preview.evidenceHash);
  const decision = decideOpenRound(tampered);
  assert.notEqual(decision.evidenceHash, preview.evidenceHash);
  assert.equal(decision.allowed, false);
  assert.ok(has(decision, 'SOURCE_DISAGREEMENT'));

  // Any canonical evidence change (policy threshold too) yields a new digest.
  const policyChanged = clone(ev);
  policyChanged.policy.sources.maxSourceGapBps = 99;
  assert.notEqual(evidenceDigest(policyChanged), preview.evidenceHash);
  // BigInt / undefined values are rejected by canonicalJson rather than serialized ambiguously.
  assert.throws(() => canonicalJson({ a: 1n }), (e) => e.code === 'NOT_CANONICAL_JSON');
  assert.equal(previewDigest({ ...preview, previewHash: 'sha256:' + '0'.repeat(64) }), preview.previewHash);
  assert.equal(previewDigest({ ...preview, previewHash: 'anything' }), preview.previewHash);
});

test('settlement precheck: qualified candles 8 with agreeing sources; pending/timeout/emergency/cancel guidance', () => {
  const fx = normalizeFixture(makeExampleFixture('active'));
  const policy = normalizePolicy(fx.config.policy);
  const round = normalizeRoundView(fx.chain.currentRound);
  const sources = fx.sources;

  // At observation end + 60s: 8 of 12 hourly prices >= target 174000 in both sources.
  const pre = buildSettlementPrecheck({ roundId: 1, round, asOfSec: fx.asOfSec, policy, sources });
  assert.equal(pre.applicable, true);
  assert.equal(pre.canSubmitSettle, true, JSON.stringify(pre.reasons));
  assert.equal(pre.observation.status, 'OK');
  assert.equal(pre.observation.qualifiedCandles, 8);
  assert.equal(pre.observation.passed, true);
  assert.match(pre.observation.candleHash, /^0x[0-9a-f]{64}$/);
  assert.equal(pre.recommended, 'SettleRound');
  assert.equal(pre.actions.SettleRound.eligible, true);
  assert.equal(pre.actions.SettleRound.opcode, '0x52540002');
  assert.equal(pre.actions.SettleRound.suggested.qualifiedCandles, 8);
  assert.equal(pre.actions.SettleRound.suggested.candleHash, pre.observation.candleHash);
  assert.equal(pre.actions.AbortRound.eligible, false); // abort timeout is 7 days, not reached
  assert.equal(pre.actions.EmergencyAbortRound.eligible, false); // after stakeCloseAt, LockClosed
  assert.equal(pre.actions.CancelEmptyRound.eligible, false);
  assert.equal(pre.readOnly, true);
  assert.equal(pre.authorized, false);
  assert.ok(pre.guidance.some((g) => g.includes('never sends')));

  // Too early: before observation end -> cannot settle; before timeout no abort; in lock period emergency/cancel eligible.
  const lockNow = round.stakeOpenAt + 10;
  const lockRound = normalizeRoundView({ ...round, totalStakeRaw: '0', earlyStakeRaw: '0' });
  const lockPre = buildSettlementPrecheck({ roundId: 1, round: lockRound, asOfSec: lockNow, policy, sources });
  assert.equal(lockPre.timing.inLock, true);
  assert.equal(lockPre.canSubmitSettle, false);
  assert.ok(lockPre.reasons.some((r) => r.code === 'TOO_EARLY'));
  assert.equal(lockPre.actions.EmergencyAbortRound.eligible, true);
  assert.equal(lockPre.actions.EmergencyAbortRound.opcode, '0x52540007');
  assert.equal(lockPre.actions.CancelEmptyRound.eligible, true);
  assert.equal(lockPre.actions.CancelEmptyRound.opcode, '0x52540006');
  assert.equal(lockPre.actions.AbortRound.eligible, false);
  assert.equal(lockPre.recommended, 'CancelEmptyRound');

  // Staked round in lock period: CancelEmpty not eligible; emergency remains discretionary, recommended wait.
  const lockStaked = buildSettlementPrecheck({ roundId: 1, round, asOfSec: lockNow, policy, sources });
  assert.equal(lockStaked.actions.CancelEmptyRound.eligible, false);
  assert.equal(lockStaked.actions.EmergencyAbortRound.eligible, true);
  assert.equal(lockStaked.recommended, 'WAIT_OR_EMERGENCY_REVIEW');

  // Timeout reached (obsEnd + abortTimeoutSeconds = 7 days) with no verified candle data:
  // AbortRound becomes contract-eligible and is recommended; never automatic.
  const timeoutNow = round.stakeCloseAt + policy.timing.observationSeconds + policy.timing.abortTimeoutSeconds;
  const timeoutNoSrc = buildSettlementPrecheck({ roundId: 1, round, asOfSec: timeoutNow, policy, sources: null });
  assert.equal(timeoutNoSrc.timing.abortTimedOut, true);
  assert.equal(timeoutNoSrc.canSubmitSettle, false);
  assert.ok(timeoutNoSrc.reasons.some((r) => r.code === 'OBSERVATION_DATA_REQUIRED'));
  assert.equal(timeoutNoSrc.actions.AbortRound.eligible, true);
  assert.equal(timeoutNoSrc.actions.AbortRound.opcode, '0x52540003');
  assert.equal(timeoutNoSrc.actions.EmergencyAbortRound.eligible, false);
  assert.equal(timeoutNoSrc.recommended, 'AbortRound');
  assert.ok(timeoutNoSrc.guidance.some((g) => g.includes('Abort timeout reached')));

  // With verified sources even after timeout, settle remains possible; tool suggests settle, abort also eligible.
  const timeoutWithSrc = buildSettlementPrecheck({ roundId: 1, round, asOfSec: timeoutNow, policy, sources });
  assert.equal(timeoutWithSrc.canSubmitSettle, true);
  assert.equal(timeoutWithSrc.actions.AbortRound.eligible, true);
  assert.equal(timeoutWithSrc.recommended, 'SettleRound');

  // pendingDeposits > 0 blocks both settle and abort (DepositPending 250); handle deposits first.
  const pendingRound = normalizeRoundView({ ...round, pendingDeposits: 2 });
  const pendingPre = buildSettlementPrecheck({ roundId: 1, round: pendingRound, asOfSec: timeoutNow, policy, sources });
  assert.equal(pendingPre.canSubmitSettle, false);
  assert.ok(pendingPre.reasons.some((r) => r.code === 'PENDING_DEPOSITS' && r.contractCode === 250));
  assert.equal(pendingPre.actions.SettleRound.eligible, false);
  assert.equal(pendingPre.actions.AbortRound.eligible, false);
  assert.equal(pendingPre.actions.EmergencyAbortRound.eligible, false);
  assert.equal(pendingPre.actions.CancelEmptyRound.eligible, false);
  assert.equal(pendingPre.recommended, 'HANDLE_PENDING_DEPOSITS');

  // Not active -> not applicable.
  const settled = buildSettlementPrecheck({ roundId: 1, round: normalizeRoundView({ ...round, status: 2 }), asOfSec: timeoutNow, policy, sources });
  assert.equal(settled.applicable, false);
  assert.equal(settled.recommended, 'NONE');

  // Incomplete observation data: remove a needed hour -> cannot settle, do not guess candles.
  const partialPre = buildSettlementPrecheck({ roundId: 1, round, asOfSec: fx.asOfSec, policy, sources: [sources[0], sources[1]].map((s) => ({ ...s, hours: s.hours.slice(0, 20) })) });
  assert.equal(partialPre.canSubmitSettle, false);
  assert.ok(partialPre.reasons.some((r) => r.code === 'OBSERVATION_DATA_INCOMPLETE' || r.code === 'OBSERVATION_DATA_REQUIRED'));

  // Disputed pass/fail hour: secondary says 173900 (< target) where primary says 174001 (>= target), within gap limit.
  const disputedSources = clone(sources);
  disputedSources[1].hours[16].priceUsdE8 = '173900';
  const disputed = buildSettlementPrecheck({ roundId: 1, round, asOfSec: fx.asOfSec, policy, sources: disputedSources });
  assert.equal(disputed.observation.status, 'DISPUTED');
  assert.equal(disputed.canSubmitSettle, false);
  assert.ok(disputed.reasons.some((r) => r.code === 'DISPUTED_HOUR'));
  assert.ok(disputed.observation.disputedHours.some((h) => h.endSec === 1797526800));
  assert.equal(disputed.actions.SettleRound.eligible, false);
  assert.equal(disputed.actions.SettleRound.suggested, null);

  // Observation helper alone: same window/buckets, deterministic hash.
  const obs = buildObservationFromSources({ roundId: 1, round, policy, sources });
  assert.equal(obs.status, 'OK');
  assert.equal(obs.qualifiedCandles, 8);
  assert.equal(obs.buckets.length, 12);
  assert.equal(obs.candleHash, buildObservationFromSources({ roundId: 1, round, policy, sources }).candleHash);
  assert.equal(obs.candleHash, pre.observation.candleHash);
});

test('policy/config validation: missing thresholds and labels fail closed (no silent production defaults)', () => {
  const base = makeExampleFixture('first').config;
  const noSlippage = clone(base);
  delete noSlippage.policy.depth.maxSlippageBps;
  assert.throws(() => normalizeConfig(noSlippage), (e) => e instanceof MarketOracleError && e.code === 'POLICY_INCOMPLETE');
  const noValidity = clone(base);
  delete noValidity.policy.validitySeconds;
  assert.throws(() => normalizeConfig(noValidity), (e) => e.code === 'POLICY_INCOMPLETE');
  const noLag = clone(base);
  delete noLag.policy.twap.firstRoundEndLagSeconds;
  assert.throws(() => normalizeConfig(noLag), (e) => e.code === 'POLICY_INCOMPLETE');
  const unknown = clone(base);
  unknown.policy.depth.minSideUsd = '1';
  assert.throws(() => normalizeConfig(unknown), (e) => e.code === 'POLICY_INVALID');
  const oneSource = clone(base);
  oneSource.policy.sources.minIndependentSources = 1;
  assert.throws(() => normalizeConfig(oneSource), (e) => e.code === 'POLICY_INVALID');
  const wrongWindow = clone(base);
  wrongWindow.policy.twap.windowSeconds = 3600;
  assert.throws(() => normalizeConfig(wrongWindow), (e) => e.code === 'POLICY_INVALID');
  const missingPoolGetter = clone(base);
  delete missingPoolGetter.pool;
  assert.throws(() => normalizeConfig(missingPoolGetter), (e) => e.code === 'CONFIG_INCOMPLETE');

  // Idempotent canonical config/policy.
  const normalized = normalizeConfig(base);
  assert.deepEqual(normalizeConfig(normalized), normalized);
  assert.deepEqual(normalizePolicy(normalized.policy), normalized.policy);

  // Fixture labeling requirements.
  const nonExample = makeExampleFixture('first');
  nonExample.exampleOnly = false;
  assert.throws(() => normalizeFixture(nonExample), (e) => e.code === 'FIXTURE_NOT_EXAMPLE_ONLY');
  const fakeSource = makeExampleFixture('first');
  fakeSource.market.sources[0].provider = 'binance';
  assert.throws(() => normalizeFixture(fakeSource), (e) => e.code === 'FIXTURE_SOURCE_LABEL_REQUIRED');
  const fakeOrigin = makeExampleFixture('first');
  fakeOrigin.market.sources[0].origin = 'https://api.binance.com';
  assert.throws(() => normalizeFixture(fakeOrigin), (e) => e.code === 'FIXTURE_SOURCE_LABEL_REQUIRED');
});

test('config exampleOnly=true refuses live network reads; fixture-mode preview makes zero fetch calls', async () => {
  const fx = makeExampleFixture('first');
  const exampleConfig = { ...clone(fx.config), rpc: { apiBase: 'https://toncenter.example.invalid/api/v2' } };
  const chainReader = { readChainSnapshot: async () => clone(fx.chain), readPoolSnapshot: async () => clone(fx.pool) };
  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls += 1; throw new Error('must not fetch'); };
  await assert.rejects(
    () => previewLive({ config: exampleConfig, fetchImpl, chainReader, env: {}, nowSec: () => fx.asOfSec }),
    (e) => e instanceof MarketOracleError && e.code === 'EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE',
  );
  assert.equal(fetchCalls, 0);

  // Fixture preview never touches globalThis.fetch even if a spy is installed.
  const originalFetch = globalThis.fetch;
  let globalCalls = 0;
  globalThis.fetch = async () => { globalCalls += 1; throw new Error('fixture preview must not fetch'); };
  try {
    const preview = previewFromFixture(makeExampleFixture('first'));
    assert.equal(preview.decision.allowed, true);
    assert.equal(globalCalls, 0);
    assert.equal(preview.transport.externalNetworkCalls, 0);
    assert.equal(preview.transport.marketFetch, 'none');
    assert.equal(preview.transport.chainRpc, 'none');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Live preview with exampleOnly=false config + fake adapters: every market request is GET
  // and chain/pool behavior comes only from the injected read-only reader.
  const liveConfig = {
    ...clone(makeExampleFixture('first').config),
    exampleOnly: false,
    rpc: { apiBase: 'https://toncenter.example.invalid/api/v2', minIntervalMs: 0, maxRetries: 0 },
    sources: [
      { id: 'http-primary', provider: 'generic', url: 'https://primary.example.invalid/a9?windowEnd={windowEndSec}', data: 'both' },
      { id: 'http-secondary', provider: 'generic', url: 'https://secondary.example.invalid/a9?windowEnd={windowEndSec}', data: 'both' },
    ],
  };
  const base = makeExampleFixture('first');
  const methods = [];
  const urls = [];
  const liveFetch = async (url, init = {}) => {
    methods.push(init.method); urls.push(url);
    const s = base.market.sources[urls.length - 1];
    return { ok: true, status: 200, json: async () => ({ hours: s.hours, gramUsdE8: s.gramUsdE8, generatedAtSec: base.asOfSec - 15 }) };
  };
  const livePreview = await previewLive({ config: liveConfig, fetchImpl: liveFetch, chainReader, env: {}, nowSec: () => base.asOfSec });
  assert.equal(livePreview.decision.allowed, true, JSON.stringify(livePreview.decision.reasons));
  assert.equal(livePreview.mode, 'live-readonly');
  assert.equal(livePreview.exampleOnly, false);
  assert.equal(livePreview.productionReady, true);
  assert.equal(livePreview.authorized, false);
  assert.deepEqual(methods, ['GET', 'GET']);
  assert.ok(urls[0].includes('windowEnd=1797552000'));
  for (const s of livePreview.evidence.sources) assert.equal(s.kind, 'http-json');
  assert.equal(livePreview.evidence.sources[0].provider, 'generic');
  assert.equal(livePreview.transport.marketFetch, 'GET');
  // Evidence from live mode hashes the raw response digest too.
  assert.match(livePreview.evidence.sources[0].rawDigest, /^sha256:[0-9a-f]{64}$/);
});

test('market parsers: binance-klines, okx-candles, coingecko points and generic decimal payloads normalise to E8 hours', async () => {
  const window = expectedWindow2;
  const ends = Array.from({ length: 24 }, (_, i) => window.windowStartSec + (i + 1) * 3600);
  const seconds = ends.map((e) => (e - 3600) * 1000);
  const binance = seconds.map((openMs) => [openMs, '0.00116000', '0.00116000', '0.00116000', '0.00116000', '10', openMs + 3599999]);
  const parsedBinance = parseSourcePayload({ def: { id: 'b', parser: 'binance-klines', provider: 'binance', data: 'a9', symbol: 'A9USDT' }, json: binance, window });
  assert.equal(parsedBinance.priceBasis, 'hour_close');
  assert.deepEqual(parsedBinance.hours.map((h) => h.endSec), ends);
  assert.equal(parsedBinance.hours[0].priceUsdE8, '116000');
  const okx = seconds.map((t) => [String(t), '0.00116', '0.00116', '0.00116', '0.00116', '10']).reverse();
  const parsedOkx = parseSourcePayload({ def: { id: 'o', parser: 'okx-candles', provider: 'okx', data: 'a9', symbol: 'A9-USDT' }, json: { data: okx }, window });
  assert.deepEqual(parsedOkx.hours.map((h) => h.endSec), ends);
  assert.equal(parsedOkx.hours[23].priceUsdE8, '116000');

  // CoinGecko 5-minute points at 0.00116 USD across the window -> resampled hourly TWAP E8 = 116000.
  const points = [];
  for (let t = window.windowStartSec; t < window.windowEndSec; t += 300) points.push([t * 1000, 0.00116]);
  const parsedCg = parseSourcePayload({ def: { id: 'c', parser: 'coingecko-market-chart', provider: 'coingecko', data: 'a9', coinId: 'a9' }, json: { prices: points }, window });
  assert.deepEqual(parsedCg.hours.map((h) => h.endSec), ends);
  assert.equal(parsedCg.priceBasis, 'hour_twap_from_points');
  for (const h of parsedCg.hours) assert.equal(h.priceUsdE8, '116000');
  const resampled = resamplePointsToHourly([[window.windowStartSec * 1000 + 1000, 0.00116], [window.windowStartSec * 1000 + 300000, 0.00116]], { ...window, expectedBuckets: 1, windowEndSec: window.windowStartSec + 3600, windowStartSec: window.windowStartSec });
  assert.equal(resampled[0].priceUsdE8, '116000');

  // Generic payload: E8 integer strings or decimal strings both accepted for hours; decimal GRAM/USD accepted.
  const genericHours = ends.map((e) => ({ endSec: e, priceUsd: '0.00116' }));
  const parsedGeneric = parseSourcePayload({ def: { id: 'g', parser: 'generic-hourly', provider: 'generic', data: 'a9', url: 'https://x.invalid' }, json: { hours: genericHours, gramUsdE8: '2.0' }, window });
  assert.equal(parsedGeneric.hours.length, 24);
  assert.equal(parsedGeneric.hours[0].priceUsdE8, '116000');
  assert.equal(parsedGeneric.gramUsdE8, '200000000');
  assert.throws(
    () => parseSourcePayload({ def: { id: 'g', parser: 'generic-hourly', provider: 'generic', data: 'both', url: 'https://x.invalid' }, json: { hours: [[ends[0], 'oops']] }, window }),
    (e) => e.code === 'SOURCE_BAD_DATA',
  );
  // collectHttpSources issues GET only and records raw digest + origin.
  const fx = makeExampleFixture('first');
  const raw = { hours: fx.market.sources[0].hours, gramUsdE8: fx.market.sources[0].gramUsdE8 };
  const calls = [];
  const config = {
    ...clone(fx.config), exampleOnly: false,
    sources: [{ id: 'gen-a', provider: 'generic', url: 'https://adapter.example.invalid/hours?end={windowEndSec}', data: 'both' }],
  };
  const collected = await collectHttpSources({
    config, window, asOfSec: EXAMPLE_AS_OF_SEC, env: {},
    fetchImpl: async (url, init) => { calls.push([init.method, url, init.headers]); return { ok: true, status: 200, json: async () => raw }; },
    nowSec: () => EXAMPLE_AS_OF_SEC,
  });
  assert.equal(collected.sourceErrors.length, 0);
  assert.equal(collected.sources.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'GET');
  assert.equal(calls[0][1], 'https://adapter.example.invalid/hours?end=1797552000');
  assert.equal(collected.sources[0].origin, 'https://adapter.example.invalid/hours');
  assert.equal(collected.sources[0].fetchedAtSec, EXAMPLE_AS_OF_SEC);
  assert.equal(collected.sources[0].rawDigest, 'sha256:' + sha256Hex(canonicalJson(raw)));
  assert.equal(collected.sources[0].hours.length, 24);
});

test('read-only fetch guard allows GET reads and read-only get-method RPC only', async () => {
  const calls = [];
  const guarded = createReadOnlyFetchGuard({
    apiBase: 'https://tc.example/api/v2',
    fetchImpl: async (url, init) => { calls.push([url, init?.method || 'GET']); return { ok: true, status: 200, json: async () => ({ ok: true }) }; },
  });
  await guarded('https://tc.example/api/v2/getMasterchainInfo', { method: 'GET' });
  await guarded('https://tc.example/api/v2/getAddressInformation?address=x', { method: 'GET' });
  await guarded('https://tc.example/api/v2/runGetMethod', { method: 'POST', body: '{}' });
  await guarded('https://tc.example/api/v3/transactions?hash=x', { method: 'GET' });
  assert.equal(calls.length, 4);
  await assert.rejects(() => guarded('https://tc.example/api/v2/sendBoc', { method: 'POST', body: '{}' }), (e) => e.code === 'READ_ONLY_VIOLATION');
  await assert.rejects(() => guarded('https://tc.example/api/v2/getAddressInformation', { method: 'POST' }), (e) => e.code === 'READ_ONLY_VIOLATION');
  await assert.rejects(() => guarded('https://tc.example/api/v2/getWalletInformation?address=x', { method: 'GET' }), (e) => e.code === 'READ_ONLY_VIOLATION');
  await assert.rejects(() => guarded('https://evil.example/api/v2/runGetMethod', { method: 'POST' }), (e) => e.code === 'READ_ONLY_VIOLATION');
  assert.equal(calls.length, 4, 'blocked requests must not reach the underlying fetch');
  // Re-check via evidence chain digest helper: block metadata / read time do not affect chain state digest.
  const fx = makeExampleFixture('first');
  const chain = normalizeChainSnapshot(fx.chain);
  const digest = chainStateDigest(chain);
  assert.equal(digest, chainStateDigest({ ...clone(chain), block: { seqno: 999999 }, observedAtSec: EXAMPLE_AS_OF_SEC - 1 }));
  assert.notEqual(digest, chainStateDigest({ ...clone(chain), protocolState: { ...chain.protocolState, currentRoundId: 1 } }));
  // resolveTwapWindow: first round anchors to aligned hour; later rounds anchor to stakeCloseAt + observation.
  const policy = normalizePolicy(fx.config.policy);
  assert.deepEqual(resolveTwapWindow({ policy, chain, asOfSec: EXAMPLE_AS_OF_SEC }), expectedWindow2);
  const second = normalizeChainSnapshot(makeExampleFixture('second').chain);
  assert.deepEqual(resolveTwapWindow({ policy, chain: second, asOfSec: EXAMPLE_AS_OF_SEC + 10000 }), expectedWindow2);
});

test('threshold recommendations: exampleOnly pending template covers required fields and is not a config/default', async () => {
  const t = buildThresholdRecommendations();
  assert.equal(t.schema, THRESHOLD_RECOMMENDATIONS_SCHEMA);
  assert.equal(t.exampleOnly, true);
  assert.equal(t.productionDefault, false);
  assert.equal(t.status, 'PENDING_OWNER_APPROVAL');
  assert.equal(t.notAConfig, true);
  assert.ok(t.recommendations.length >= 20);
  const byPath = new Map(t.recommendations.map((r) => [r.configPath, r]));
  for (const path of [
    'policy.twap.windowSeconds', 'policy.twap.bucketSeconds', 'policy.twap.minSamples', 'policy.twap.firstRoundEndLagSeconds',
    'policy.sources.minIndependentSources', 'policy.sources.minIndependentGramSources', 'policy.sources.maxSourceGapBps',
    'policy.sources.maxGramSourceGapBps', 'policy.sources.maxAdjacentJumpBps', 'policy.sources.maxSampleAgeSeconds',
    'policy.sources.maxFutureSkewSeconds', 'policy.sources.maxPoolSpotGapBps',
    'policy.depth.minSideUsdE8', 'policy.depth.minPoolA9Raw', 'policy.depth.minPoolGramNano',
    'policy.depth.referenceSellA9Raw', 'policy.depth.maxSlippageBps', 'policy.depth.swapFeeBps',
    'policy.validitySeconds', 'policy.requirePreviousRoundSucceeded',
  ]) {
    assert.ok(byPath.has(path), `missing recommended field ${path}`);
  }
  for (const row of t.recommendations) {
    assert.equal(row.ownerApprovalRequired, true, `${row.key} must require owner approval`);
    assert.ok(row.purpose && row.formula && row.tooLoose && row.tooTight, `${row.key} must explain purpose/formula/tradeoffs`);
    assert.notEqual(row.recommendedInitial, undefined);
  }
  assert.equal(byPath.get('policy.sources.maxSourceGapBps').recommendedInitial, 100);
  assert.equal(byPath.get('policy.sources.maxGramSourceGapBps').recommendedInitial, 100);
  assert.equal(byPath.get('policy.sources.maxAdjacentJumpBps').recommendedInitial, 1200);
  assert.equal(byPath.get('policy.sources.maxSampleAgeSeconds').recommendedInitial, 120);
  assert.equal(byPath.get('policy.sources.maxFutureSkewSeconds').recommendedInitial, 0);
  assert.equal(byPath.get('policy.validitySeconds').recommendedInitial, 900, 'recommended initial validity leaves room for 2/3 human review');
  assert.equal(byPath.get('policy.twap.firstRoundEndLagSeconds').recommendedInitial, 0);
  assert.equal(byPath.get('policy.depth.minSideUsdE8').recommendedInitial, '100000000000');
  assert.equal(byPath.get('policy.depth.minPoolA9Raw').recommendedInitial, '1000000000000000');
  assert.equal(byPath.get('policy.depth.minPoolGramNano').recommendedInitial, '1544000000000', 'recomputed from live GRAM~0.7515, not the 2 USD fixture');
  assert.equal(byPath.get('policy.depth.referenceSellA9Raw').recommendedInitial, '1000000000000');
  assert.equal(byPath.get('policy.depth.maxSlippageBps').recommendedInitial, 300);
  assert.equal(t.fixtureRecompute.liveGramSpot.values['okx GRAM-USDT'], '0.7515');
  assert.equal(t.fixtureRecompute.note.includes('exampleOnly'), true);

  // The template is NOT an a9-open-round-config/1 config and must never be accepted as one.
  assert.throws(() => normalizeConfig(t), (e) => e instanceof MarketOracleError && e.code === 'CONFIG_INVALID');

  // Existing fail-closed behaviour: missing thresholds are POLICY_INCOMPLETE; unknown policy keys are invalid.
  const missing = makeExampleFixture('first');
  delete missing.config.policy.sources.maxPoolSpotGapBps;
  assert.throws(() => previewFromFixture(missing), (e) => e instanceof MarketOracleError && e.code === 'POLICY_INCOMPLETE');
  const typo = makeExampleFixture('first');
  typo.config.policy.sources = { ...typo.config.policy.sources, maxSourceGapBpsTypo: 100 };
  assert.throws(() => previewFromFixture(typo), (e) => e instanceof MarketOracleError && e.code === 'POLICY_INVALID');

  // exampleOnly=true still refuses live network reads before any fetch.
  const liveAttempt = { ...makeExampleFixture('first').config, rpc: { apiBase: 'https://toncenter.example.invalid/api/v2' } };
  let fetched = 0;
  await assert.rejects(
    () => previewLive({ config: liveAttempt, fetchImpl: async () => { fetched += 1; throw new Error('must not fetch'); } }),
    (e) => e instanceof MarketOracleError && e.code === 'EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE',
  );
  assert.equal(fetched, 0);
});

test('review report builder: first/second/active/no-pool carry pricing, sources, depth, hashes and Chinese blockers', async () => {
  const firstPreview = previewOf('first');
  const first = await buildReviewReport({ preview: firstPreview });
  assert.equal(first.schema, REPORT_SCHEMA);
  assert.equal(first.readOnly, true);
  assert.equal(first.authorized, false);
  assert.equal(first.manualReviewRequired, true);
  assert.equal(first.exampleOnly, true);
  assert.equal(first.banner, '隔离样例，不是真实数据');
  assert.equal(first.allowed, true);
  assert.equal(first.blocked, false);
  assert.equal(first.integrityOk, true);
  assert.equal(first.pricing.basePriceUsdE8, '116000');
  assert.equal(first.pricing.targetPriceUsdE8, '174000');
  assert.equal(first.pricing.baseUsdText, '0.00116');
  assert.equal(first.pricing.targetUsdText, '0.00174');
  assert.equal(first.pricing.corridor.inside, true);
  assert.equal(first.settlement, null);
  assert.ok(first.openRound && first.openRound.queryId === firstPreview.plan.openRound.queryId);
  assert.equal(first.openRound.opcode, '0x52540001');
  assert.match(first.openRound.bodyBocSha256, /^[0-9a-f]{64}$/);
  assert.match(first.openRound.bodyCellHash, /^[0-9a-f]{64}$/);
  assert.equal(first.hashChecks.find((h) => h.key === 'evidenceHash').ok, true);
  assert.equal(first.hashChecks.find((h) => h.key === 'previewHash').ok, true);
  assert.equal(first.hashes.evidenceHash, firstPreview.evidenceHash);
  assert.equal(first.hashes.previewHash, firstPreview.previewHash);
  assert.equal(first.sources.primarySourceId, 'fixture-primary');
  assert.equal(first.sources.pairRows[0].secondaryId, 'fixture-secondary');
  assert.ok(first.sources.pairRows[0].maxGapBps > 0.08 && first.sources.pairRows[0].maxGapBps < 0.1);
  assert.equal(first.sources.pairRows[0].ok, true);
  assert.equal(first.sources.hourlyRows.length, 24);
  assert.equal(first.sources.gramRows.length, 2);
  assert.equal(first.pool.checks.length, 6);
  assert.equal(first.pool.checks.every((c) => c.pass === true), true);
  assert.equal(first.reasons.length, 0);
  assert.ok(first.checklist.some((x) => x.includes('2/3 多签')));
  assert.ok(first.checklist.some((x) => x.includes('批准人')));
  assert.ok(first.operatorSteps.length >= 6);

  const blocks = buildReportBlocks(first);
  assert.ok(blocks.length >= 9);
  assert.ok(blocks.some((s) => s.title.includes('定价')));
  assert.ok(blocks.some((s) => s.title.includes('人工复核清单')));
  const md = renderReviewMarkdown(first);
  for (const needle of [
    '隔离样例，不是真实数据', '未签名', '不广播', '人工复核清单', '2/3 多签逐笔确认', '0x52540001',
    '0.00116', '0.00174', '证据哈希', '批准人', 'queryId', first.openRound.queryId,
    first.openRound.bodyBocSha256, firstPreview.evidenceHash, firstPreview.previewHash,
  ]) {
    assert.ok(md.includes(needle), `markdown missing ${needle}`);
  }
  const html = renderReviewHtml(first);
  for (const needle of [
    '隔离样例，不是真实数据', '0.00116', '0.00174', '0x52540001', '2/3 多签',
    first.openRound.queryId, firstPreview.evidenceHash, firstPreview.previewHash,
    'Content-Security-Policy', '未签名',
  ]) {
    assert.ok(html.includes(needle), `html missing ${needle}`);
  }
  assert.equal(/<script/i.test(html), false);
  assert.equal(/<link/i.test(html), false);
  assert.equal(/\shref=/i.test(html), false);
  assert.equal(/\ssrc=/i.test(html), false);
  assert.equal(/@import/i.test(html), false);
  assert.equal(/url\(/i.test(html), false);
  assert.equal(/<iframe/i.test(html), false);

  const summary = reportSummary(first, { markdown: { path: '/tmp/example.md' } });
  assert.equal(summary.schema, REPORT_SUMMARY_SCHEMA);
  assert.equal(summary.allowed, true);
  assert.equal(summary.blocked, false);
  assert.equal(summary.exampleOnly, true);
  assert.equal(summary.queryId, first.openRound.queryId);
  assert.equal(summary.proposalDigest, null);
  assert.equal(summary.signatures, 0);

  // Later round: TWAP pricing used, 171667 -> 257501, still allowed on the isolated sample.
  const second = await buildReviewReport({ preview: previewOf('second') });
  assert.equal(second.allowed, true);
  assert.equal(second.pricing.firstRound, false);
  assert.equal(second.pricing.basePriceUsdE8, '171667');
  assert.equal(second.pricing.targetPriceUsdE8, '257501');
  assert.equal(second.pricing.twap.usedForPricing, true);
  assert.equal(second.pricing.corridor.inside, true);
  assert.ok(second.sources.pairRows[0].maxGapBps > 5.8 && second.sources.pairRows[0].maxGapBps < 6);
  const secondMd = renderReviewMarkdown(second);
  for (const needle of ['171667', '257501', '4120024', '后续轮', '隔离样例，不是真实数据']) {
    assert.ok(secondMd.includes(needle), `second markdown missing ${needle}`);
  }

  // Active round: report renders even when blocked, with readable Chinese blockers and settlement appendix.
  const active = await buildReviewReport({ preview: previewOf('active') });
  assert.equal(active.allowed, false);
  assert.equal(active.decisionAllowed, false);
  assert.equal(active.blocked, true);
  assert.ok(active.reasonCodes.includes('ROUND_ALREADY_ACTIVE'));
  assert.ok(active.reasonCodes.includes('PREVIOUS_ROUND_NOT_SETTLED'));
  assert.equal(active.openRound, null);
  assert.ok(active.reasons.every((r) => typeof r.chinese === 'string' && r.chinese.length > 5));
  assert.ok(active.reasons.some((r) => r.chinese.includes('已有 ACTIVE 轮次')));
  assert.ok(active.settlement && active.settlement.applicable === true);
  assert.equal(active.settlement.observation.qualifiedCandles, 8);
  const activeMd = renderReviewMarkdown(active);
  assert.ok(activeMd.includes('已阻断开轮'));
  assert.ok(activeMd.includes('ROUND_ALREADY_ACTIVE'));
  assert.ok(activeMd.includes('活动轮结算预检'));
  assert.ok(activeMd.includes('不签名'));
  const activeHtml = renderReviewHtml(active);
  assert.ok(activeHtml.includes('已阻断开轮'));
  assert.ok(activeHtml.includes('ROUND_ALREADY_ACTIVE'));
  assert.ok(activeHtml.includes('活动轮结算预检'));

  // No-pool: blocked with NO_POOL, no depth and no fabricated OpenRound body.
  const noPool = await buildReviewReport({ preview: previewOf('no-pool') });
  assert.equal(noPool.allowed, false);
  assert.deepEqual(noPool.reasonCodes, ['NO_POOL']);
  assert.equal(noPool.pool.depth, null);
  assert.equal(noPool.openRound, null);
  const noPoolMd = renderReviewMarkdown(noPool);
  assert.ok(noPoolMd.includes('NO_POOL'));
  assert.ok(noPoolMd.includes('未配置或未部署 STON.fi A9/GRAM 池'));
  assert.ok(noPoolMd.includes('隔离样例，不是真实数据'));
  assert.ok(renderReviewHtml(noPool).includes('隔离样例，不是真实数据'));
});

test('review report with unsigned proposal binds approval fields and blocks on tampered preview/proposal', async () => {
  const preview = previewOf('first');
  const proposal = await createProposal({ preview, approver: 'owner-example', nowSec: EXAMPLE_AS_OF_SEC });
  const report = await buildReviewReport({ preview, proposal });
  assert.equal(report.allowed, true);
  assert.equal(report.proposal.present, true);
  assert.equal(report.proposal.approver, 'owner-example');
  assert.equal(report.proposal.approvedBy, null);
  assert.equal(report.proposal.approvalState, 'PENDING_HUMAN_MULTISIG');
  assert.equal(report.proposal.signatures, 0);
  assert.equal(report.proposal.broadcastByTool, false);
  assert.equal(report.proposal.unsignedPending, true);
  assert.equal(report.proposal.bodyMatches, true);
  assert.equal(report.hashChecks.find((h) => h.key === 'proposalDigest').ok, true);
  assert.equal(report.hashChecks.find((h) => h.key === 'openRoundBody').ok, true);
  assert.ok(report.hashes.proposalDigest);
  const md = renderReviewMarkdown(report);
  assert.ok(md.includes('owner-example'));
  assert.ok(md.includes('PENDING_HUMAN_MULTISIG'));
  assert.ok(md.includes('null（工具不代签）'));
  const html = renderReviewHtml(report);
  assert.ok(html.includes('owner-example'));
  assert.ok(html.includes('PENDING_HUMAN_MULTISIG'));

  // Tampered preview plan → previewHash mismatch; the report must not present itself as allowed.
  const tamperedPreview = clone(preview);
  tamperedPreview.plan.targetPriceUsdE8 = '174001';
  const t1 = await buildReviewReport({ preview: tamperedPreview });
  assert.equal(t1.integrityOk, false);
  assert.equal(t1.allowed, false);
  assert.equal(t1.blocked, true);
  assert.ok(t1.reasonCodes.includes('REPORT_INTEGRITY_FAILURE'));
  assert.ok(renderReviewMarkdown(t1).includes('REPORT_INTEGRITY_FAILURE'));

  // Tampered proposal (approver changed) → proposalDigest mismatch; blocked.
  const tamperedProposal = clone(proposal);
  tamperedProposal.approver = 'mallory';
  const t2 = await buildReviewReport({ preview, proposal: tamperedProposal });
  assert.equal(t2.integrityOk, false);
  assert.equal(t2.allowed, false);
  assert.ok(t2.reasonCodes.includes('REPORT_INTEGRITY_FAILURE'));
  assert.equal(t2.hashChecks.find((h) => h.key === 'proposalDigest').ok, false);
});
