// Hourly observations only. No wallet, signing, sending, or implicit fallback score.
import { normalizeTonAddress as address } from '../ton-address.mjs';
import { V174_TIMING_PROFILES } from '../v174-chain-reader.mjs';
import { buildSettlementPrecheck, canonicalJson, normalizePolicy, normalizeRoundView,
  sha256Canonical } from '../../../operations/lib/market-oracle.mjs';
import { findSettlementReceipt } from './settlement-receipt.mjs';
import { V175_CODE } from './constants.mjs';

const regular = V174_TIMING_PROFILES.regular;
const key = 'network=? AND round_controller=? AND round_id=?';
const digest = /^sha256:[0-9a-f]{64}$/;
const price = n => typeof n === 'string' && /^[1-9]\d{0,38}$/.test(n) && BigInt(n) < 2n**128n;
const validId = n => Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff;
function requireValid(condition) {
  if (!condition) throw Error('ORACLE_INVALID_INPUT');
}

export function oracleApplies(env, id) {
  if (env.A9_ROUND_ORACLE_ENABLED !== '1' || env.A9_PROTOCOL_VERSION !== 'v17.5') return false;
  try {
    const {roundIds} = JSON.parse(env.A9_ROUND_ORACLE_CONFIG);
    return !Array.isArray(roundIds) || roundIds.includes(id);
  } catch { return true; } // Broken opt-in must never produce a prompt to settle.
}

export function oracleConfig(input) {
  const { network, controller, roundIds, sources } = input;
  const policy = normalizePolicy(input.policy);
  requireValid(['mainnet','testnet'].includes(network) && address(controller)?.startsWith('0:')
    && Array.isArray(roundIds) && roundIds.length && roundIds.every(validId)
    && Object.entries(regular).every(([k,v]) => policy.timing[k] === v)
    && policy.twap.bucketSeconds === 3600 && policy.sources.minIndependentSources >= 2
    && Array.isArray(sources) && sources.length >= policy.sources.minIndependentSources && sources.length <= 4);
  const hosts = new Set(), ids = new Set();
  const feeds = sources.map(({ id, url }) => {
    const u = new URL(url);
    requireValid(typeof id === 'string' && /^[a-z0-9_-]{1,48}$/.test(id) && !ids.has(id)
      && u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && !u.port
      && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname) && !hosts.has(u.hostname));
    hosts.add(u.hostname);
    ids.add(id);
    return { id, url:u.href };
  });
  return { network, controller:address(controller), roundIds, policy, sources:feeds };
}

function binding(config, roundId) {
  const { network, controller, policy, sources } = config;
  return { network, controller, roundId, configDigest:sha256Canonical({network,controller,roundId,policy,sources}) };
}

async function collect(feed, scope, close, through, now, policy, fetchImpl) {
  const url = new URL(feed.url);
  url.search = new URLSearchParams({network:scope.network, controller:scope.controller, roundId:scope.roundId,
    startSec:close, endSec:through, bucketSeconds:3600});
  const response = await fetchImpl(url.href, {method:'GET', redirect:'error', signal:AbortSignal.timeout(4500)});
  requireValid(response.status === 200 && !response.redirected && Number(response.headers.get('content-length') || 0) <= 32768);
  const text = await response.text();
  requireValid(text.length <= 32768);
  const payload = JSON.parse(text);
  const { generatedAtSec, hours } = payload;
  requireValid(payload.network === scope.network && address(payload.controller) === scope.controller
    && payload.roundId === scope.roundId && payload.sourceId === feed.id
    && validId(generatedAtSec) && generatedAtSec <= now && now-generatedAtSec <= policy.sources.maxSampleAgeSeconds
    && Array.isArray(hours) && hours.length > 0 && hours.length <= 12);
  const responseDigest = sha256Canonical(payload);
  const seen = new Set();
  return hours.map(({endSec,priceUsdE8}) => {
    if (seen.has(endSec)) throw Error('DUPLICATE_SLOT');
    requireValid(validId(endSec) && endSec > close && endSec <= through && endSec <= generatedAtSec
      && (endSec-close)%3600 === 0 && price(priceUsdE8));
    seen.add(endSec);
    return [feed.id,endSec,priceUsdE8,generatedAtSec,now,scope.configDigest,responseDigest];
  });
}

// Same replay path for the Cron job and the offline multisig reviewer.
function evaluate(config, evidence) {
  const { roundId, round, signers, samples, through } = evidence;
  const { policy } = config;
  const close = round.stakeCloseAt;
  requireValid(config.roundIds.includes(roundId) && evidence.schema === 'a9-settlement/1'
    && Object.entries(binding(config,roundId)).every(([k,v]) => evidence[k] === v)
    && validId(close) && close-round.stakeOpenAt === regular.stakeDurationSeconds
    && round.status === 1 && round.settledAt === 0 && round.qualifiedCandles === 0
    && BigInt(round.candleHash) === 0n && price(round.targetPriceUsdE8)
    && Array.isArray(signers) && signers.length === 2 && signers.every(s => address(s) === s && s?.startsWith('0:'))
    && (config.network !== 'mainnet' || signers[0] === signers[1])
    && validId(through) && through > close && through <= close+43200 && (through-close)%3600 === 0);
  const series = config.sources.map(({id}) => ({id,hours:[]}));
  const seen = new Set();
  for (const s of samples) {
    const source = series.find(x => x.id === s.source_id);
    const slot = s.source_id + ':' + s.end_sec;
    if (!source || seen.has(slot) || s.config_digest !== evidence.configDigest) {
      return {status:'DISPUTED',reason:'SOURCE_OR_POLICY_CONFLICT'};
    }
    requireValid(validId(s.end_sec) && s.end_sec > close && s.end_sec <= through && (s.end_sec-close)%3600 === 0
      && price(s.price_usd_e8) && digest.test(s.response_digest)
      && validId(s.fetched_at) && validId(s.generated_at) && s.generated_at >= s.end_sec
      && s.generated_at <= s.fetched_at && s.fetched_at-s.generated_at <= policy.sources.maxSampleAgeSeconds);
    seen.add(slot);
    source.hours.push({endSec:s.end_sec,priceUsdE8:s.price_usd_e8});
  }
  const pre = buildSettlementPrecheck({roundId,round,asOfSec:through,policy,sources:series});
  if (pre.observation.disputedHours.length) return {status:'DISPUTED',reason:'DISPUTED_HOUR'};
  if (through < close+43200) return {status:'COLLECTING',reason:'OBSERVING'};
  if (series.some(s => s.hours.length !== 12)) return {status:'INCOMPLETE',reason:'MISSING_HOURS'};
  if (!pre.canSubmitSettle || pre.observation.status !== 'OK' || !price(round.totalStakeRaw)) {
    return {status:'BLOCKED',reason:round.pendingDeposits ? 'PENDING_DEPOSITS' : 'REVIEW_REQUIRED'};
  }
  return {status:'READY', reason:null, observation:pre.observation};
}

export function replayEvidence(config, row) {
  const evidence = JSON.parse(row.evidence_json);
  const result = evaluate(config,evidence);
  requireValid(row.status === 'READY' && result.status === 'READY'
    && row.network === config.network && row.round_controller === config.controller && row.round_id === evidence.roundId
    && sha256Canonical(evidence) === row.evidence_digest
    && canonicalJson(result.observation) === canonicalJson(evidence.observation)
    && row.qualified_candles === result.observation.qualifiedCandles && row.candle_hash === result.observation.candleHash);
  return evidence;
}

async function processRound({db, tc, config, item, nowSec, fetchImpl, storage}) {
  const { roundId, round:rd } = item;
  const scope = binding(config,roundId);
  const args = [scope.network,scope.controller,roundId];
  const old = await db.prepare('SELECT * FROM v175_round_settlement_evidence WHERE '+key).bind(...args).first();
  if (old?.status === 'VERIFIED' || old?.status === 'DISPUTED') return {status:old.status};
  if (rd.status === 2 || rd.status === 3) {
    if (old?.status !== 'READY') return {status:'MISSING_EVIDENCE'};
    const evidence = replayEvidence(config,old);
    const receipt = await findSettlementReceipt({tc,evidence,round:rd,nowSec});
    if (!receipt) return {status:'RECEIPT_PENDING'};
    const write = await db.prepare(`UPDATE v175_round_settlement_evidence SET status='VERIFIED',
      settlement_tx_hash=?,receipt_json=?,verified_at=?,updated_at=? WHERE ${key} AND status='READY' AND evidence_digest=?`)
      .bind(receipt.hash,canonicalJson(receipt),nowSec,nowSec,...args,old.evidence_digest).run();
    return {status:write.meta?.changes === 1 ? 'VERIFIED' : 'RECHECK'};
  }
  if (rd.status !== 1 || rd.stakeCloseAt+3600 > nowSec) return {status:'WAITING'};
  const round = normalizeRoundView(rd);
  const close = round.stakeCloseAt;
  const through = close + Math.min(12,Math.floor((nowSec-close)/3600))*3600;
  const quotes = await Promise.allSettled(config.sources.map(feed =>
    collect(feed,scope,close,through,nowSec,config.policy,fetchImpl)));
  const rows = quotes.flatMap(x => x.status === 'fulfilled' ? x.value : []);
  if (rows.length) {
    const insert = `INSERT INTO v175_round_price_samples
      (network,round_controller,round_id,source_id,end_sec,price_usd_e8,generated_at,fetched_at,config_digest,response_digest)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`;
    await db.batch(rows.map(row => db.prepare(insert).bind(...args,...row)));
  }
  const {results:samples} = await db.prepare(`SELECT source_id,end_sec,price_usd_e8,generated_at,fetched_at,config_digest,response_digest
    FROM v175_round_price_samples WHERE ${key} ORDER BY source_id,end_sec,price_usd_e8`).bind(...args).all();
  const evidence = {schema:'a9-settlement/1',...scope,round,through,signers:[storage.keeper,storage.roundOpener],samples};
  let result = evaluate(config,evidence);
  if (quotes.some(q => q.status === 'rejected' && q.reason?.message === 'DUPLICATE_SLOT')) {
    result = {status:'DISPUTED',reason:'DUPLICATE_SLOT'};
  }
  if (old) {
    const first = JSON.parse(old.evidence_json);
    if (sha256Canonical(first) !== old.evidence_digest || first.configDigest !== scope.configDigest || first.round.stakeCloseAt !== close
        || first.round.targetPriceUsdE8 !== round.targetPriceUsdE8
        || canonicalJson(first.signers) !== canonicalJson(evidence.signers)) {
      result = {status:'DISPUTED',reason:'ROUND_OR_CONFIG_CHANGED'};
    }
  }
  const {status,reason,observation} = result;
  if (observation) evidence.observation = observation;
  const hash = sha256Canonical(evidence);
  if (old?.evidence_digest !== hash || old?.status !== status) {
    const write = await db.prepare(`INSERT INTO v175_round_settlement_evidence
      (network,round_controller,round_id,status,reason,evidence_json,evidence_digest,qualified_candles,candle_hash,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(network,round_controller,round_id) DO UPDATE SET
      status=excluded.status,reason=excluded.reason,evidence_json=excluded.evidence_json,evidence_digest=excluded.evidence_digest,
      qualified_candles=excluded.qualified_candles,candle_hash=excluded.candle_hash,updated_at=excluded.updated_at
      WHERE status NOT IN ('VERIFIED','DISPUTED') AND updated_at<=excluded.updated_at`)
      .bind(...args,status,reason,canonicalJson(evidence),hash,observation?.qualifiedCandles ?? null,
        observation?.candleHash ?? null,nowSec).run();
    if (write.meta?.changes !== 1) return {status:'RECHECK'};
  }
  return {status,reason,unavailable:quotes.filter(x=>x.status==='rejected').length};
}

export async function runRoundOracle({db, env, snapshot, tc, nowSec, fetchImpl=globalThis.fetch}) {
  if (env.A9_ROUND_ORACLE_ENABLED !== '1' || env.A9_PROTOCOL_VERSION !== 'v17.5') return {skipped:true};
  const config = oracleConfig(JSON.parse(env.A9_ROUND_ORACLE_CONFIG));
  requireValid(config.network === env.A9_NETWORK && config.controller === address(env.A9_ROUND_CONTROLLER_ADDRESS)
    && snapshot?.codeVerified === true && snapshot.codeHash === V175_CODE.roundController
    && snapshot.network === config.network && snapshot.controller === config.controller
    && snapshot.protocolVersion === 'v17.5' && validId(nowSec) && Number.isSafeInteger(snapshot.syncedAt)
    && snapshot.syncedAt/1000 <= nowSec+5 && nowSec-snapshot.syncedAt/1000 <= 60);
  const storage = snapshot.controllerStorage;
  requireValid(Object.entries(regular).every(([k,v]) => storage.timing[k] === v));
  const current = snapshot.protocolState.currentRoundId;
  const rounds = [];
  // Bound Cron work and retain an indexer catch-up window after the next round opens.
  for (const roundId of [current,current-1]) {
    if (!config.roundIds.includes(roundId)) continue;
    try {
      const round = storage.getRound(roundId);
      requireValid(round?.roundId === roundId && (round.status !== 1 || current === roundId));
      if (round.status === 1 && snapshot.syncedAt/1000 < round.stakeCloseAt+43200 && nowSec >= round.stakeCloseAt+43200) {
        rounds.push({roundId,status:'RECHECK'});
        continue;
      }
      rounds.push({roundId,...await processRound({db,tc,config,nowSec,fetchImpl,storage,item:{roundId,round}})});
    } catch { rounds.push({roundId,status:'UNAVAILABLE'}); }
  }
  return {rounds,backlog:rounds.filter(r=>!['READY','VERIFIED','WAITING','COLLECTING'].includes(r.status) || r.unavailable).length};
}
