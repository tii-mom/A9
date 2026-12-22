// Offline two-vote rehearsal. Descriptive fields only. No cell, BOC, wallet or transport.
import { isDeepStrictEqual } from 'node:util';
import { V175_CODE } from '../backend/src/v175/constants.mjs';
import { oracleConfig, replayEvidence } from '../backend/src/v175/round-oracle.mjs';
import { chainStateDigest, decideOpenRound, normalizeRoundView, queryIdFromEvidenceHash,
  reviewUsdtMarket, sha256Canonical } from './lib/market-oracle.mjs';

function requireThat(condition, code) {
  if (!condition) throw Error(code);
}
const uint32 = n => Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff;
const rawAddress = value => typeof value === 'string' && /^0:(?!0{64}$)[a-f0-9]{64}$/.test(value);
const margin = 120;

function inspect(input, createdAt, ttl) {
  const { operation, scope, snapshot, now, deadlines, otherOpenOrders } = input;
  const { controller, multisig, roundId, voters } = scope;
  requireThat(uint32(now) && uint32(createdAt) && now >= createdAt, 'CHAIN_TIME');
  requireThat(Array.isArray(otherOpenOrders) && otherOpenOrders.length === 0, 'ORDER_OVERLAP');
  requireThat(rawAddress(controller) && rawAddress(multisig) && controller !== multisig && uint32(roundId)
    && Array.isArray(voters) && voters.length === 3 && Array.from(voters).every(rawAddress) && !voters.includes(multisig) && new Set(voters).size === 3,
    'INVALID_SCOPE');
  requireThat(snapshot.network === 'mainnet' && snapshot.controller === controller
    && snapshot.protocolVersion === 'v17.5' && snapshot.codeVerified === true
    && snapshot.codeHash === V175_CODE.roundController && uint32(snapshot.atSec)
    && snapshot.atSec <= now && now-snapshot.atSec <= 15, 'SNAPSHOT_MISMATCH');
  const limits = [deadlines.evidence,deadlines.config,deadlines.market,deadlines.governance];
  const opening = operation === 'OpenRound';
  requireThat(opening || operation === 'SettleRound','INVALID_OPERATION');
  const role = opening ? 'roundOpener' : 'keeper';
  requireThat(snapshot[role] === multisig && snapshot.currentRoundId === (opening ? roundId-1 : roundId),
    'ROUND_OR_ROLE_MISMATCH');

  let amountNano, digest, fields;
  const usdt = scope.pair === 'A9/USDT';
  requireThat(usdt || scope.pair === 'A9/GRAM','UNKNOWN_PAIR');
  const reviewed = usdt ? reviewUsdtMarket({...input.market,nowSec:now}) : null;
  if (!usdt) requireThat(input.market === undefined && !scope.marketDigest, 'PAIR_MISMATCH');
  if (usdt) {
    requireThat(reviewed.evidence.contracts.roundController === controller &&
      reviewed.decision.evidenceHash === scope.marketDigest, 'MARKET_MISMATCH');
    limits.push(reviewed.evidence.expiresAtSec);
    for (const m of reviewed.evidence.markets) {
      limits.push(Math.min(m.observedAtSec,m.fxObservedAtSec)+reviewed.evidence.policy.sources.maxSampleAgeSeconds);
    }
  }
  if (opening) {
    const e = reviewed?.evidence ?? input.evidence;
    const decision = reviewed?.decision ?? decideOpenRound(e);
    requireThat(snapshot.chain?.observedAtSec <= now && now-snapshot.chain.observedAtSec <= 15,'CHAIN_STALE');
    requireThat(decision.allowed && e.network === 'mainnet' && e.contracts.roundController === controller
      && decision.plan.nextRoundId === roundId && e.asOfSec <= now && e.chain.governanceConfig.roundOpener === multisig
      && chainStateDigest(snapshot.chain) === chainStateDigest(e.chain), 'OPEN_EVIDENCE_MISMATCH');
    const {twap24hUsdE8,targetPriceUsdE8} = decision.plan.openRound;
    requireThat(roundId !== 1 || (twap24hUsdE8 === '116000' && targetPriceUsdE8 === '174000'),'FIRST_PRICE');
    digest = decision.evidenceHash;
    amountNano = scope.openAmountNano;
    requireThat(typeof amountNano === 'string' && /^[1-9]\d{0,35}$/.test(amountNano)
      && BigInt(amountNano) < 2n**120n,'OPEN_AMOUNT_REQUIRED');
    limits.push(e.expiresAtSec);
    if (!usdt) {
      for (const time of [e.pool.observedAtSec,...e.sources.map(s=>s.generatedAtSec)]) {
        requireThat(uint32(time) && time <= now,'MARKET_TIMESTAMP');
        limits.push(time+e.policy.sources.maxSampleAgeSeconds);
      }
    }
    fields = [['uint128',twap24hUsdE8],['uint128',targetPriceUsdE8]];
  } else {
    const {row,config} = input;
    const cfg = oracleConfig(config);
    const e = replayEvidence(cfg,row);
    const {qualifiedCandles,candleHash,windowEndSec} = e.observation;
    requireThat(cfg.network === 'mainnet' && cfg.controller === controller && e.roundId === roundId
      && e.signers[0] === multisig && e.signers[1] === snapshot.roundOpener && snapshot.round.roundId === roundId
      && isDeepStrictEqual(normalizeRoundView(snapshot.round),e.round)
      && isDeepStrictEqual(snapshot.timing,cfg.policy.timing)
      && e.round.status === 1 && e.round.pendingDeposits === 0 && uint32(row.updated_at)
      && row.updated_at >= windowEndSec && row.updated_at <= now && e.samples.every(s=>s.fetched_at <= row.updated_at)
      && Number.isInteger(qualifiedCandles) && qualifiedCandles >= 0 && qualifiedCandles <= 12
      && /^0x[0-9a-f]{64}$/.test(candleHash), 'SETTLEMENT_MISMATCH');
    if (usdt) requireThat(reviewed.settlement?.roundId === roundId &&
      reviewed.evidence.chain.governanceConfig.keeper === multisig &&
      isDeepStrictEqual(reviewed.evidence.policy,cfg.policy) &&
      reviewed.settlement.observation.candleHash === candleHash &&
      isDeepStrictEqual(normalizeRoundView(reviewed.evidence.chain.currentRound),e.round),'MARKET_MISMATCH');
    // Historical buckets are immutable. Freshness applies to each feed's
    // closing snapshot, not to the start of the observation window.
    for (const source of cfg.sources) {
      const last = e.samples.find(s=>s.source_id === source.id && s.end_sec === windowEndSec);
      limits.push(last.generated_at+cfg.policy.sources.maxSampleAgeSeconds);
    }
    limits.push(windowEndSec+cfg.policy.timing.abortTimeoutSeconds,row.updated_at+cfg.policy.validitySeconds);
    amountNano = '350000000';
    digest = row.evidence_digest;
    fields = [['uint32',roundId],['uint8',qualifiedCandles],['uint256',candleHash]];
  }
  requireThat(scope.evidenceDigest === digest,'EVIDENCE_CHANGED');
  requireThat(limits.every(uint32) && Number.isInteger(ttl) && ttl > margin && ttl <= 600,'INVALID_DEADLINE');
  const end = Math.min(...limits);
  const expiresAt = Math.min(end-margin,createdAt+ttl);
  requireThat(now < end && now+margin < expiresAt && expiresAt <= end-margin,'REBUILD_EVIDENCE');
  const queryId = queryIdFromEvidenceHash(digest);
  const order = {
    simulationOnly:true, authorized:false, operation, role, roundId, createdAt, expiresAt,
    reviewDigest:sha256Canonical({scope,deadlines,limits,ttl}), evidenceDigest:digest,
    actions:[{ from:multisig, to:controller, amountNano, payFeesSeparately:true, bounced:false,
      payload:[['uint32',opening?'0x52540001':'0x52540002'],['uint64',queryId],...fields], refs:[] }],
  };
  return {order,queryId,key:[controller,operation,roundId].join('/')};
}

// One book per rehearsal. Supply the independently checked outstanding-order
// inventory at creation AND both votes. Never reuse a reservation in this book.
export function createOrderBook() {
  const orders = new Map(), queries = new Set();
  return {
    propose(input,ttl=600) {
      const {order,key,queryId} = inspect(input,input.now,ttl);
      requireThat(!orders.has(key) && !queries.has(queryId),'DUPLICATE_PROPOSAL');
      orders.set(key,{order:structuredClone(order),ttl,votes:new Set(),last:input.now});
      queries.add(queryId);
      return order;
    },
    checkVote(input,actual,voter) {
      const key = [input.scope.controller,input.operation,input.scope.roundId].join('/');
      const record = orders.get(key);
      requireThat(record && record.votes.size < 2 && input.now >= record.last,'UNKNOWN_OR_CLOSED');
      requireThat(!record.halted,'ORDER_HALTED');
      // A changed envelope, expired evidence or competing order invalidates
      // the entire review, including a previous simulated vote.
      record.halted = true;
      const {order} = inspect(input,record.order.createdAt,record.ttl);
      requireThat(isDeepStrictEqual(order,record.order) && isDeepStrictEqual(actual,order),'ORDER_CHANGED');
      record.halted = false;
      requireThat(input.scope.voters.includes(voter) && !record.votes.has(voter),'INVALID_VOTER');
      record.votes.add(voter);
      record.last = input.now;
      return {simulatedVotes:record.votes.size,authorized:false};
    },
  };
}
