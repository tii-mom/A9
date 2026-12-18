// A9 v17.5 D-04 — read-only market / STON.fi pool oracle and manual OpenRound pre-calculation.
//
// Scope and guarantees:
//   * Pure library + injectable data sources; no wallet, no private key, no signing,
//     no transaction encoding for broadcast, no sendBoc, no swap, no automatic round open.
//   * DEFAULT IS READ-ONLY. Market adapters issue HTTP GET only. Live chain reads reuse
//     backend/src/v175 read-model/getters through the existing TonCenterClient; the
//     transport guard permits only GET and the read-only getter RPC POST /runGetMethod.
//   * Every threshold used for a decision lives in the supplied policy. There are no
//     silent production defaults: a missing policy field is rejected as POLICY_INCOMPLETE.
//     Built-in example values are marked exampleOnly and must never be treated as production.
//   * Evidence is a canonical JSON object; its sha256 digest binds pricing inputs, chain
//     snapshot, pool snapshot, policy and expiry so a reviewer can recompute it offline.
//   * First round: base = 0.00116 USD (116000 E8), target = 0.00174 USD (174000 E8), fixed.
//     Later rounds: base = floor(previous settled round's 24h hourly TWAP), target =
//     ceil(3*base/2) (half-up at E8 integer precision); contract corridor is [1.30x, 2.00x].
//   * Contract facts used: RoundController.tolk handleOpenRound (0x52540001), handleSettleRound
//     (0x52540002), handleAbortRound (0x52540003), EmergencyAbortRound (0x52540007),
//     CancelEmptyRound (0x52540006), get_protocol_state/get_pool_schedule/
//     get_reward_pool_budget/get_round/get_governance_config.
import { createHash } from 'node:crypto';
import { normalizeTonAddress } from '../../backend/src/ton-address.mjs';
import { parseBoc, serializeBoc } from '../../backend/src/ton-cell.mjs';
import { encodeMessage, decodeMessage } from '../../backend/src/v175/codec.mjs';
import { decodeGetterResult } from '../../backend/src/v175/read-model.mjs';
import { evaluateSettleGate } from '../../backend/src/v175/ops.mjs';
import {
  OP, ERRORS, EVENTS, ROUND_STATUS, AMOUNTS_NANO, V175_PROTOCOL_VERSION,
} from '../../backend/src/v175/constants.mjs';
import { TON_CHAIN_IDENTITIES } from '../../backend/src/v174-chain-reader.mjs';
import { TonCenterClient } from '../../backend/src/toncenter.mjs';

export const CONFIG_SCHEMA = 'a9-open-round-config/1';
export const FIXTURE_SCHEMA = 'a9-open-round-fixture/1';
export const EVIDENCE_SCHEMA = 'a9-open-round-evidence/1';
export const PREVIEW_SCHEMA = 'a9-open-round-preview/1';
export const PROPOSAL_SCHEMA = 'a9-open-round-proposal/1';
export const RECEIPT_SCHEMA = 'a9-open-round-receipt/1';
export const SETTLE_PRECHECK_SCHEMA = 'a9-open-round-settlement-precheck/1';

export const FIRST_ROUND_BASE_USD_E8 = 116000n;
export const FIRST_ROUND_TARGET_USD_E8 = 174000n;
export const CORRIDOR_MIN_BPS = 13000n;
export const CORRIDOR_MAX_BPS = 20000n;
export const TARGET_MULTIPLE_BPS = 15000n; // 1.5x, fixed by owner rule for later rounds
export const OPEN_ROUND_OPCODE = OP.OPEN_ROUND;

export class MarketOracleError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'MarketOracleError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new MarketOracleError(code, message, details);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Canonical JSON, hashing, integer helpers
// ---------------------------------------------------------------------------

/** Deterministic JSON: object keys sorted, no whitespace, arrays keep order. */
export function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('NOT_CANONICAL_JSON', 'non-finite number cannot be canonicalized');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  fail('NOT_CANONICAL_JSON', `value of type ${typeof value} cannot be canonicalized (use decimal strings for large integers)`);
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256Canonical(value) {
  return 'sha256:' + sha256Hex(canonicalJson(value));
}

/** sha256 of canonical evidence JSON (the `evidenceHash` field binds every decision input). */
export function evidenceDigest(evidence) {
  return 'sha256:' + sha256Hex(canonicalJson(evidence));
}

/** sha256 of canonical preview JSON minus the previewHash field itself. */
export function previewDigest(preview) {
  const { previewHash: _ignored, ...rest } = preview;
  return 'sha256:' + sha256Hex(canonicalJson(rest));
}

/** sha256 of canonical proposal JSON minus the proposalDigest field itself. */
export function proposalDigest(proposal) {
  const { proposalDigest: _ignored, ...rest } = proposal;
  return 'sha256:' + sha256Hex(canonicalJson(rest));
}

/** Semantic on-chain digest: round/pool/budget/governance state, excluding block metadata and read time. */
export function chainStateDigest(chain) {
  const normalized = normalizeChainSnapshot(chain);
  return 'sha256:' + sha256Hex(canonicalJson({
    protocolState: normalized.protocolState,
    poolSchedule: normalized.poolSchedule,
    rewardPoolBudget: normalized.rewardPoolBudget,
    currentRound: normalized.currentRound,
    governanceConfig: normalized.governanceConfig,
  }));
}

/** Deterministic uint64 queryId derived from the evidence hash (first 8 bytes; never 0). */
export function queryIdFromEvidenceHash(evidenceHash) {
  if (typeof evidenceHash !== 'string') fail('EVIDENCE_HASH_INVALID', 'evidenceHash must be a string');
  const hex = evidenceHash.replace(/^sha256:/i, '');
  if (!/^[0-9a-f]{64}$/i.test(hex)) fail('EVIDENCE_HASH_INVALID', 'evidenceHash must be sha256:<64 hex>');
  let id = BigInt('0x' + hex.slice(0, 16));
  if (id === 0n) id = 1n;
  return id.toString();
}

/** Normalise hex/base64 32-byte hashes to lower-case hex (for tx hashes / receipts). */
export function normalizeHexHash(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed.replace(/^0x/i, '').toLowerCase();
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(trimmed)) {
    const standard = trimmed.replace(/-/g, '+').replace(/_/g, '/').slice(0, 43) + '=';
    try {
      const bytes = Buffer.from(standard, 'base64');
      if (bytes.length === 32 && bytes.toString('base64') === standard) return bytes.toString('hex');
    } catch { /* not base64 */ }
  }
  return null;
}

const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

function bigIntFrom(value, label, { min = 0n, max = null } = {}) {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('INVALID_INTEGER', `${label} must be a safe integer`);
    n = BigInt(value);
  } else if (typeof value === 'string' && /^(?:0|[1-9]\d{0,77})$/.test(value.trim())) n = BigInt(value.trim());
  else fail('INVALID_INTEGER', `${label} must be an unsigned integer (number/bigint/decimal string)`);
  if (n < min) fail('INTEGER_OUT_OF_RANGE', `${label} must be >= ${min}`);
  if (max !== null && n > max) fail('INTEGER_OUT_OF_RANGE', `${label} must be <= ${max}`);
  return n;
}

function intFrom(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = bigIntFrom(value, label, { min: BigInt(min), max: BigInt(max) });
  const asNumber = Number(n);
  if (!Number.isSafeInteger(asNumber)) fail('INTEGER_OUT_OF_RANGE', `${label} exceeds Number.MAX_SAFE_INTEGER`);
  return asNumber;
}

function toDecStr(value, label, { allowZero = true, max = MAX_UINT128 } = {}) {
  const n = bigIntFrom(value, label, { min: 0n, max });
  if (!allowZero && n === 0n) fail('INVALID_INTEGER', `${label} must be positive`);
  return n.toString();
}

function requireString(value, label, { maxLength = 4096, pattern = null } = {}) {
  if (typeof value !== 'string') fail('INVALID_FIELD', `${label} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) fail('INVALID_FIELD', `${label} must not be empty`);
  if (trimmed.length > maxLength) fail('INVALID_FIELD', `${label} is too long`);
  if (pattern && !pattern.test(trimmed)) fail('INVALID_FIELD', `${label} has invalid characters`);
  return trimmed;
}

function normalizeAddressStrict(value, label) {
  if (typeof value !== 'string') fail('INVALID_ADDRESS', `${label} must be a TON address string`);
  const normalized = normalizeTonAddress(value);
  if (!normalized) fail('INVALID_ADDRESS', `${label} is not a valid TON address`);
  return normalized;
}

function normalizeAddressNullable(value, label) {
  if (value === null || value === undefined) return null;
  return normalizeAddressStrict(value, label);
}

function expectKeys(obj, required, optional, label, { missingCode = 'CONFIG_INCOMPLETE', invalidCode = 'CONFIG_INVALID' } = {}) {
  if (!isPlainObject(obj)) fail(invalidCode, `${label} must be an object`);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(invalidCode, `${label} has unknown field "${key}"`);
  }
  for (const key of required) {
    if (!(key in obj) || obj[key] === undefined) {
      fail(missingCode, `${label}.${key} is required; thresholds have no silent production defaults`);
    }
  }
}

function opcodeHex(opcode) {
  return '0x' + (Number(opcode) >>> 0).toString(16).padStart(8, '0');
}

function absBig(n) {
  return n < 0n ? -n : n;
}

function deepEqualCanonical(a, b) {
  try {
    return canonicalJson(a) === canonicalJson(b);
  } catch {
    return false;
  }
}

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 86400;

// ---------------------------------------------------------------------------
// Policy: every rule / threshold is explicit; missing -> POLICY_INCOMPLETE.
// ---------------------------------------------------------------------------

/**
 * Normalise and strictly validate a read-only decision policy.
 * No threshold is defaulted. This function is idempotent for canonical policies.
 */
function normalizePolicyInner(raw) {
  const missingCode = 'POLICY_INCOMPLETE';
  const invalidCode = 'POLICY_INVALID';
  const opts = { missingCode, invalidCode };
  expectKeys(raw, ['twap', 'sources', 'depth', 'timing', 'validitySeconds', 'requirePreviousRoundSucceeded'], [], 'policy', opts);

  // twap
  const twapRaw = raw.twap;
  expectKeys(twapRaw, ['windowSeconds', 'bucketSeconds', 'minSamples', 'firstRoundEndLagSeconds'], [], 'policy.twap', opts);
  const windowSeconds = intFrom(twapRaw.windowSeconds, 'policy.twap.windowSeconds', { min: 1, max: 7 * DAY_SECONDS });
  if (windowSeconds !== DAY_SECONDS) fail(invalidCode, 'policy.twap.windowSeconds must be 86400 (24h window, owner rule)');
  const bucketSeconds = intFrom(twapRaw.bucketSeconds, 'policy.twap.bucketSeconds', { min: 60, max: 21600 });
  if (bucketSeconds !== HOUR_SECONDS) fail(invalidCode, 'policy.twap.bucketSeconds must be 3600 (hourly buckets, docs/25)');
  const expectedBuckets = windowSeconds / bucketSeconds;
  const minSamples = intFrom(twapRaw.minSamples, 'policy.twap.minSamples', { min: 1, max: expectedBuckets });
  if (minSamples !== expectedBuckets) {
    fail(invalidCode, `policy.twap.minSamples must equal ${expectedBuckets} (full 24h coverage; missing hours are never imputed)`);
  }
  const firstRoundEndLagSeconds = intFrom(twapRaw.firstRoundEndLagSeconds, 'policy.twap.firstRoundEndLagSeconds', { min: 0, max: bucketSeconds - 1 });

  // sources
  const sRaw = raw.sources;
  expectKeys(sRaw, [
    'minIndependentSources', 'minIndependentGramSources', 'maxSourceGapBps', 'maxGramSourceGapBps',
    'maxAdjacentJumpBps', 'maxSampleAgeSeconds', 'maxFutureSkewSeconds', 'maxPoolSpotGapBps',
  ], [], 'policy.sources', opts);
  const minIndependentSources = intFrom(sRaw.minIndependentSources, 'policy.sources.minIndependentSources', { min: 2, max: 64 });
  const minIndependentGramSources = intFrom(sRaw.minIndependentGramSources, 'policy.sources.minIndependentGramSources', { min: 2, max: 64 });
  const maxSourceGapBps = intFrom(sRaw.maxSourceGapBps, 'policy.sources.maxSourceGapBps', { min: 0, max: 10000 });
  const maxGramSourceGapBps = intFrom(sRaw.maxGramSourceGapBps, 'policy.sources.maxGramSourceGapBps', { min: 0, max: 10000 });
  const maxAdjacentJumpBps = intFrom(sRaw.maxAdjacentJumpBps, 'policy.sources.maxAdjacentJumpBps', { min: 0, max: 10000 });
  const maxSampleAgeSeconds = intFrom(sRaw.maxSampleAgeSeconds, 'policy.sources.maxSampleAgeSeconds', { min: 1, max: DAY_SECONDS });
  const maxFutureSkewSeconds = intFrom(sRaw.maxFutureSkewSeconds, 'policy.sources.maxFutureSkewSeconds', { min: 0, max: 300 });
  const maxPoolSpotGapBps = intFrom(sRaw.maxPoolSpotGapBps, 'policy.sources.maxPoolSpotGapBps', { min: 0, max: 10000 });

  // depth
  const dRaw = raw.depth;
  expectKeys(dRaw, [
    'minSideUsdE8', 'minPoolA9Raw', 'minPoolGramNano', 'referenceSellA9Raw', 'maxSlippageBps', 'swapFeeBps',
  ], [], 'policy.depth', opts);
  const amountField = (value, label) => {
    if (typeof value !== 'string' || !/^[1-9]\d{0,38}$/.test(value)) {
      fail('POLICY_INVALID', `${label} must be a positive decimal integer string (base units)`);
    }
    return value;
  };
  const minSideUsdE8 = amountField(dRaw.minSideUsdE8, 'policy.depth.minSideUsdE8');
  const minPoolA9Raw = amountField(dRaw.minPoolA9Raw, 'policy.depth.minPoolA9Raw');
  const minPoolGramNano = amountField(dRaw.minPoolGramNano, 'policy.depth.minPoolGramNano');
  const referenceSellA9Raw = amountField(dRaw.referenceSellA9Raw, 'policy.depth.referenceSellA9Raw');
  const maxSlippageBps = intFrom(dRaw.maxSlippageBps, 'policy.depth.maxSlippageBps', { min: 0, max: 10000 });
  const swapFeeBps = intFrom(dRaw.swapFeeBps, 'policy.depth.swapFeeBps', { min: 0, max: 10000 });

  // timing
  const tRaw = raw.timing;
  expectKeys(tRaw, [
    'stakeDurationSeconds', 'observationSeconds', 'abortTimeoutSeconds', 'candleCount',
    'minQualifiedCandles', 'vestingSeconds', 'earlyWindowSeconds',
  ], [], 'policy.timing', opts);
  const stakeDurationSeconds = intFrom(tRaw.stakeDurationSeconds, 'policy.timing.stakeDurationSeconds', { min: 1, max: 0xffffffff });
  const observationSeconds = intFrom(tRaw.observationSeconds, 'policy.timing.observationSeconds', { min: 1, max: 0xffffffff });
  const abortTimeoutSeconds = intFrom(tRaw.abortTimeoutSeconds, 'policy.timing.abortTimeoutSeconds', { min: 0, max: 0xffffffff });
  const candleCount = intFrom(tRaw.candleCount, 'policy.timing.candleCount', { min: 1, max: 255 });
  const minQualifiedCandles = intFrom(tRaw.minQualifiedCandles, 'policy.timing.minQualifiedCandles', { min: 1, max: candleCount });
  const vestingSeconds = intFrom(tRaw.vestingSeconds, 'policy.timing.vestingSeconds', { min: 0, max: 0xffffffff });
  const earlyWindowSeconds = intFrom(tRaw.earlyWindowSeconds, 'policy.timing.earlyWindowSeconds', { min: 0, max: 0xffffffff });
  if (observationSeconds !== candleCount * bucketSeconds) {
    fail('POLICY_INVALID', 'policy.timing.observationSeconds must equal candleCount * 3600 (hourly observation buckets required)');
  }
  if (observationSeconds > windowSeconds) fail('POLICY_INVALID', 'policy.timing.observationSeconds must not exceed the 24h TWAP window');

  const validitySeconds = intFrom(raw.validitySeconds, 'policy.validitySeconds', { min: 1, max: DAY_SECONDS });
  if (typeof raw.requirePreviousRoundSucceeded !== 'boolean') {
    fail('POLICY_INVALID', 'policy.requirePreviousRoundSucceeded must be an explicit boolean');
  }

  return {
    twap: { windowSeconds, bucketSeconds, minSamples, firstRoundEndLagSeconds },
    sources: {
      minIndependentSources, minIndependentGramSources, maxSourceGapBps, maxGramSourceGapBps,
      maxAdjacentJumpBps, maxSampleAgeSeconds, maxFutureSkewSeconds, maxPoolSpotGapBps,
    },
    depth: { minSideUsdE8, minPoolA9Raw, minPoolGramNano, referenceSellA9Raw, maxSlippageBps, swapFeeBps },
    timing: {
      stakeDurationSeconds, observationSeconds, abortTimeoutSeconds, candleCount,
      minQualifiedCandles, vestingSeconds, earlyWindowSeconds,
    },
    validitySeconds,
    requirePreviousRoundSucceeded: raw.requirePreviousRoundSucceeded,
  };
}

/** Normalise/validate policy; any out-of-range or malformed threshold is POLICY_INVALID. */
export function normalizePolicy(raw) {
  try {
    return normalizePolicyInner(raw);
  } catch (error) {
    if (error instanceof MarketOracleError && error.code !== 'POLICY_INVALID' && error.code !== 'POLICY_INCOMPLETE') {
      throw new MarketOracleError('POLICY_INVALID', error.message, { causeCode: error.code });
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Config + adapters definitions
// ---------------------------------------------------------------------------

const PARSERS = new Set([
  'generic-hourly', 'generic-gram-usd', 'binance-klines', 'okx-candles', 'coingecko-market-chart',
]);
const PARSER_BY_PROVIDER = Object.freeze({
  generic: 'generic-hourly',
  binance: 'binance-klines',
  okx: 'okx-candles',
  coingecko: 'coingecko-market-chart',
});
const DEFAULT_ENDPOINTS = Object.freeze({
  binance: 'https://api.binance.com/api/v3/klines',
  okx: 'https://www.okx.com/api/v5/market/history-candles',
  coingecko: 'https://api.coingecko.com/api/v3/coins/{coinId}/market_chart/range',
});

function normalizeAdapterDef(raw, index) {
  const missingCode = 'CONFIG_INCOMPLETE';
  const invalidCode = 'CONFIG_INVALID';
  const opts = { missingCode, invalidCode };
  const label = `config.sources[${index}]`;
  expectKeys(raw, ['id', 'provider'], [
    'kind', 'parser', 'data', 'url', 'symbol', 'coinId', 'query', 'headers',
    'apiKeyEnv', 'apiKeyHeader', 'timeoutMs', 'retries', '_note',
  ], label, opts);
  const id = requireString(raw.id, `${label}.id`, { maxLength: 64, pattern: /^[A-Za-z0-9._:-]+$/ });
  if (raw.kind !== undefined && raw.kind !== 'http-json') fail(invalidCode, `${label}.kind must be "http-json"`);
  const provider = requireString(raw.provider, `${label}.provider`, { maxLength: 32 });
  if (!Object.hasOwn(PARSER_BY_PROVIDER, provider)) {
    fail(invalidCode, `${label}.provider must be one of generic|binance|okx|coingecko`);
  }
  const parser = raw.parser === undefined ? PARSER_BY_PROVIDER[provider] : requireString(raw.parser, `${label}.parser`);
  if (!PARSERS.has(parser)) fail(invalidCode, `${label}.parser "${parser}" is not supported`);
  const data = raw.data === undefined ? (parser === 'generic-gram-usd' ? 'gram' : (parser === 'generic-hourly' ? 'both' : 'a9')) : raw.data;
  if (!['a9', 'gram', 'both'].includes(data)) fail(invalidCode, `${label}.data must be a9|gram|both`);
  let url = raw.url;
  if (url === undefined) {
    if (!DEFAULT_ENDPOINTS[provider]) fail(missingCode, `${label}.url is required for provider generic`);
    url = DEFAULT_ENDPOINTS[provider];
  }
  url = requireString(url, `${label}.url`, { maxLength: 1024 });
  if (!/^https?:\/\//.test(url)) fail(invalidCode, `${label}.url must be an http(s) URL`);
  let symbol = null;
  let coinId = null;
  if (parser === 'binance-klines' || parser === 'okx-candles') {
    symbol = requireString(raw.symbol, `${label}.symbol`, { maxLength: 64, pattern: /^[A-Za-z0-9/_-]+$/ });
  }
  if (parser === 'coingecko-market-chart') {
    coinId = requireString(raw.coinId, `${label}.coinId`, { maxLength: 128, pattern: /^[A-Za-z0-9_.-]+$/ });
    url = url.replaceAll('{coinId}', coinId);
  }
  const headers = {};
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers)) fail(invalidCode, `${label}.headers must be an object`);
    for (const [k, v] of Object.entries(raw.headers)) {
      if (!/^[A-Za-z0-9-]+$/.test(k) || typeof v !== 'string' || /[\r\n]/.test(v)) fail(invalidCode, `${label}.headers contains an invalid entry`);
      headers[k] = v;
    }
  }
  let apiKeyEnv = null;
  if (raw.apiKeyEnv !== undefined && raw.apiKeyEnv !== null) apiKeyEnv = requireString(raw.apiKeyEnv, `${label}.apiKeyEnv`, { pattern: /^[A-Za-z_][A-Za-z0-9_]*$/ });
  const apiKeyHeader = raw.apiKeyHeader === undefined ? 'x-api-key' : requireString(raw.apiKeyHeader, `${label}.apiKeyHeader`, { pattern: /^[A-Za-z0-9-]+$/ });
  const timeoutMs = raw.timeoutMs === undefined ? 8000 : intFrom(raw.timeoutMs, `${label}.timeoutMs`, { min: 50, max: 120000 });
  const retries = raw.retries === undefined ? 1 : intFrom(raw.retries, `${label}.retries`, { min: 0, max: 3 });
  const query = {};
  if (raw.query !== undefined) {
    if (!isPlainObject(raw.query)) fail(invalidCode, `${label}.query must be an object`);
    for (const [k, v] of Object.entries(raw.query)) {
      if (v === null || (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')) fail(invalidCode, `${label}.query.${k} must be scalar`);
      query[k] = String(v);
    }
  }
  const def = { id, provider, parser, data, url, timeoutMs, retries };
  if (symbol !== null) def.symbol = symbol;
  if (coinId !== null) def.coinId = coinId;
  if (Object.keys(headers).length) def.headers = headers;
  if (apiKeyEnv !== null) def.apiKeyEnv = apiKeyEnv;
  if (apiKeyEnv !== null) def.apiKeyHeader = apiKeyHeader;
  if (Object.keys(query).length) def.query = query;
  return def;
}

/** Normalise and strictly validate the tool configuration (idempotent). */
export function normalizeConfig(raw) {
  const missingCode = 'CONFIG_INCOMPLETE';
  const invalidCode = 'CONFIG_INVALID';
  const opts = { missingCode, invalidCode };
  if (!isPlainObject(raw)) fail(invalidCode, 'config must be a JSON object');
  if (raw.schema !== CONFIG_SCHEMA) fail(invalidCode, `config.schema must be "${CONFIG_SCHEMA}"`);
  expectKeys(raw, ['schema', 'exampleOnly', 'network', 'contracts', 'policy'], [
    'expected', 'rpc', 'pool', 'sources', 'label', '_note',
  ], 'config', opts);
  if (typeof raw.exampleOnly !== 'boolean') fail(invalidCode, 'config.exampleOnly must be an explicit boolean');
  if (!['mainnet', 'testnet'].includes(raw.network)) fail(invalidCode, 'config.network must be "mainnet" or "testnet"');

  const cRaw = raw.contracts;
  expectKeys(cRaw, ['roundController', 'jettonMaster', 'poolAddress'], ['teamWallet', '_note'], 'config.contracts', opts);
  const contracts = {
    roundController: normalizeAddressStrict(cRaw.roundController, 'config.contracts.roundController'),
    jettonMaster: normalizeAddressStrict(cRaw.jettonMaster, 'config.contracts.jettonMaster'),
    poolAddress: normalizeAddressNullable(cRaw.poolAddress, 'config.contracts.poolAddress'),
    teamWallet: normalizeAddressNullable(cRaw.teamWallet, 'config.contracts.teamWallet'),
  };

  let expected = { roundOpener: null, keeper: null };
  if (raw.expected !== undefined && raw.expected !== null) {
    if (!isPlainObject(raw.expected)) fail(invalidCode, 'config.expected must be an object');
    expectKeys(raw.expected, [], ['roundOpener', 'keeper', '_note'], 'config.expected', opts);
    expected = {
      roundOpener: normalizeAddressNullable(raw.expected.roundOpener, 'config.expected.roundOpener'),
      keeper: normalizeAddressNullable(raw.expected.keeper, 'config.expected.keeper'),
    };
  }

  let pool = null;
  if (raw.pool !== undefined && raw.pool !== null) {
    expectKeys(raw.pool, ['getter'], [], 'config.pool', opts);
    expectKeys(raw.pool.getter, ['method', 'a9Slot', 'gramSlot'], [], 'config.pool.getter', opts);
    const method = requireString(raw.pool.getter.method, 'config.pool.getter.method', { maxLength: 128, pattern: /^[A-Za-z_][A-Za-z0-9_]*$/ });
    const a9Slot = intFrom(raw.pool.getter.a9Slot, 'config.pool.getter.a9Slot', { min: 0, max: 15 });
    const gramSlot = intFrom(raw.pool.getter.gramSlot, 'config.pool.getter.gramSlot', { min: 0, max: 15 });
    if (a9Slot === gramSlot) fail(invalidCode, 'config.pool.getter.a9Slot and gramSlot must differ');
    pool = { getter: { method, a9Slot, gramSlot } };
  }
  if (contracts.poolAddress !== null && pool === null) {
    fail(missingCode, 'config.pool.getter is required when config.contracts.poolAddress is set (pool reserve getter ABI is config-supplied, never guessed)');
  }
  if (contracts.poolAddress === null && pool !== null) {
    fail(invalidCode, 'config.pool.getter is set but config.contracts.poolAddress is null; remove the unused getter or provide the pool address');
  }

  let rpc = null;
  if (raw.rpc !== undefined && raw.rpc !== null) {
    expectKeys(raw.rpc, ['apiBase'], ['apiKeyEnv', 'timeoutMs', 'maxRetries', 'minIntervalMs', '_note'], 'config.rpc', opts);
    const apiBase = requireString(raw.rpc.apiBase, 'config.rpc.apiBase', { maxLength: 1024 });
    if (!/^https?:\/\//.test(apiBase)) fail(invalidCode, 'config.rpc.apiBase must be an http(s) URL');
    let apiKeyEnv = null;
    if (raw.rpc.apiKeyEnv !== undefined && raw.rpc.apiKeyEnv !== null) {
      apiKeyEnv = requireString(raw.rpc.apiKeyEnv, 'config.rpc.apiKeyEnv', { pattern: /^[A-Za-z_][A-Za-z0-9_]*$/ });
    }
    rpc = {
      apiBase: apiBase.replace(/\/+$/, ''),
      apiKeyEnv,
      timeoutMs: raw.rpc.timeoutMs === undefined ? 8000 : intFrom(raw.rpc.timeoutMs, 'config.rpc.timeoutMs', { min: 100, max: 120000 }),
      maxRetries: raw.rpc.maxRetries === undefined ? 2 : intFrom(raw.rpc.maxRetries, 'config.rpc.maxRetries', { min: 0, max: 5 }),
    };
    if (raw.rpc.minIntervalMs !== undefined) {
      rpc.minIntervalMs = intFrom(raw.rpc.minIntervalMs, 'config.rpc.minIntervalMs', { min: 0, max: 60000 });
    }
  }

  let sources = [];
  if (raw.sources !== undefined) {
    if (!Array.isArray(raw.sources)) fail(invalidCode, 'config.sources must be an array');
    sources = raw.sources.map((def, index) => normalizeAdapterDef(def, index));
    const ids = new Set();
    for (const def of sources) {
      if (ids.has(def.id)) fail(invalidCode, `config.sources has duplicate id "${def.id}"`);
      ids.add(def.id);
    }
  }

  const policy = normalizePolicy(raw.policy);
  const config = { schema: CONFIG_SCHEMA, exampleOnly: raw.exampleOnly, network: raw.network, contracts, expected, policy, sources };
  if (rpc !== null) config.rpc = rpc;
  if (pool !== null) config.pool = pool;
  if (typeof raw.label === 'string') config.label = raw.label;
  if (typeof raw._note === 'string') config._note = raw._note;
  return config;
}

// ---------------------------------------------------------------------------
// Pure pricing / corridor / pool depth calculations
// ---------------------------------------------------------------------------

/**
 * Contract corridor: min = mulDiv(base, 13, 10) = floor(base * 13000 / 10000),
 * max = mulDiv(base, 2, 1) = base * 2. Returns `inside` for the exact contract bounds.
 */
export function evaluateTargetCorridor({
  basePriceUsdE8, targetPriceUsdE8, minMultipleBps = CORRIDOR_MIN_BPS, maxMultipleBps = CORRIDOR_MAX_BPS,
}) {
  const base = bigIntFrom(basePriceUsdE8, 'basePriceUsdE8', { min: 0n, max: MAX_UINT128 });
  if (base === 0n) fail('INVALID_BASE_PRICE', 'basePriceUsdE8 must be > 0');
  const target = bigIntFrom(targetPriceUsdE8, 'targetPriceUsdE8', { min: 0n, max: MAX_UINT128 });
  const minBps = bigIntFrom(minMultipleBps, 'minMultipleBps', { min: 0n, max: 100000n });
  const maxBps = bigIntFrom(maxMultipleBps, 'maxMultipleBps', { min: 0n, max: 100000n });
  const minTarget = base * minBps / 10000n;
  const maxTarget = base * maxBps / 10000n;
  return {
    basePriceUsdE8: base.toString(),
    targetPriceUsdE8: target.toString(),
    minMultipleBps: Number(minBps),
    maxMultipleBps: Number(maxBps),
    minTargetUsdE8: minTarget.toString(),
    maxTargetUsdE8: maxTarget.toString(),
    targetMultipleBps: (target * 10000n / base).toString(),
    inside: target >= minTarget && target <= maxTarget,
  };
}

/** Derive later-round base/target from a 24h mean E8: base = mean, target = ceil(3*base/2). */
export function deriveLaterRoundPrices(meanFloorUsdE8) {
  const base = bigIntFrom(meanFloorUsdE8, 'meanFloorUsdE8', { min: 1n, max: MAX_UINT128 });
  const target = (3n * base + 1n) / 2n; // half-up at E8 integer precision
  const corridor = evaluateTargetCorridor({ basePriceUsdE8: base, targetPriceUsdE8: target });
  return { basePriceUsdE8: base.toString(), targetPriceUsdE8: target.toString(), corridor };
}

/**
 * Constant-product depth estimate for a reference A9 sell (no swap is performed or encoded).
 *   inEff = sell * (10000 - feeBps) / 10000
 *   outGram = reserveGram * inEff / (reserveA9 + inEff)
 *   slippageBps = 10000 - floor(outGram * reserveA9 * 10000 / (sell * reserveGram))
 * USD sides: reserveRaw * usdE8 / 1e9  (both A9 and GRAM use 9 decimals).
 * Pool implied A9 price: reserveGram * gramUsdE8 / reserveA9 (E8 USD).
 */
export function computePoolDepth({ reserveA9Raw, reserveGramNano, a9UsdE8, gramUsdE8, policy: rawPolicy }) {
  const policy = normalizePolicy(rawPolicy);
  const reserveA9 = bigIntFrom(reserveA9Raw, 'reserveA9Raw', { min: 1n, max: MAX_UINT128 });
  const reserveGram = bigIntFrom(reserveGramNano, 'reserveGramNano', { min: 1n, max: MAX_UINT128 });
  const a9Usd = bigIntFrom(a9UsdE8, 'a9UsdE8', { min: 1n, max: MAX_UINT128 });
  const gramUsd = bigIntFrom(gramUsdE8, 'gramUsdE8', { min: 1n, max: MAX_UINT128 });
  const d = policy.depth;
  const minSide = BigInt(d.minSideUsdE8);
  const minPoolA9 = BigInt(d.minPoolA9Raw);
  const minPoolGram = BigInt(d.minPoolGramNano);
  const sell = BigInt(d.referenceSellA9Raw);
  const feeBps = BigInt(d.swapFeeBps);
  const a9SideUsdE8 = reserveA9 * a9Usd / 1_000_000_000n;
  const gramSideUsdE8 = reserveGram * gramUsd / 1_000_000_000n;
  const poolImpliedA9UsdE8 = reserveGram * gramUsd / reserveA9;
  const inEff = sell * (10000n - feeBps) / 10000n;
  const outGramNano = reserveGram * inEff / (reserveA9 + inEff);
  const slippageBps = outGramNano === 0n
    ? 10000n
    : 10000n - (outGramNano * reserveA9 * 10000n) / (sell * reserveGram);
  const poolSpotGapBps = absBig(poolImpliedA9UsdE8 - a9Usd) * 10000n / a9Usd;
  const checks = {
    minReserveA9: reserveA9 >= minPoolA9,
    minReserveGram: reserveGram >= minPoolGram,
    minA9SideUsd: a9SideUsdE8 >= minSide,
    minGramSideUsd: gramSideUsdE8 >= minSide,
    maxSlippage: slippageBps <= BigInt(d.maxSlippageBps),
    maxPoolSpotGap: absBig(poolImpliedA9UsdE8 - a9Usd) * 10000n <= a9Usd * BigInt(policy.sources.maxPoolSpotGapBps),
  };
  return {
    reserveA9Raw: reserveA9.toString(),
    reserveGramNano: reserveGram.toString(),
    a9UsdForDepthE8: a9Usd.toString(),
    gramUsdE8: gramUsd.toString(),
    a9SideUsdE8: a9SideUsdE8.toString(),
    gramSideUsdE8: gramSideUsdE8.toString(),
    lowerSideUsdE8: (a9SideUsdE8 < gramSideUsdE8 ? a9SideUsdE8 : gramSideUsdE8).toString(),
    poolImpliedA9UsdE8: poolImpliedA9UsdE8.toString(),
    poolSpotGapBps: poolSpotGapBps.toString(),
    referenceSell: {
      sellA9Raw: sell.toString(),
      swapFeeBps: Number(feeBps),
      inEffA9Raw: inEff.toString(),
      outGramNano: outGramNano.toString(),
      slippageBps: slippageBps > 10000n ? '10000' : slippageBps.toString(),
      maxSlippageBps: d.maxSlippageBps,
    },
    thresholds: {
      minSideUsdE8: d.minSideUsdE8,
      minPoolA9Raw: d.minPoolA9Raw,
      minPoolGramNano: d.minPoolGramNano,
      maxSlippageBps: d.maxSlippageBps,
      maxPoolSpotGapBps: policy.sources.maxPoolSpotGapBps,
    },
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Normalisation of chain / pool / fixture snapshots
// ---------------------------------------------------------------------------

function normalizeCandleHash(value, label = 'currentRound.candleHash') {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^0x[0-9a-fA-F]{1,64}$/.test(trimmed)) n = BigInt(trimmed);
    else if (/^[0-9a-fA-F]{64}$/.test(trimmed)) n = BigInt('0x' + trimmed);
    else if (/^(?:0|[1-9]\d*)$/.test(trimmed)) n = BigInt(trimmed);
    else fail('CHAIN_SNAPSHOT_INVALID', `${label} must be a uint256 hex/decimal value`);
  } else fail('CHAIN_SNAPSHOT_INVALID', `${label} must be a uint256 value`);
  if (n < 0n || n > MAX_UINT256) fail('CHAIN_SNAPSHOT_INVALID', `${label} out of uint256 range`);
  return '0x' + n.toString(16).padStart(64, '0');
}

/** Normalise a decoded get_round view (or fixture round) into canonical JSON-safe fields. */
export function normalizeRoundView(raw) {
  if (!isPlainObject(raw)) fail('CHAIN_SNAPSHOT_INVALID', 'round view must be an object');
  const required = [
    'status', 'targetPriceUsdE8', 'twap24hUsdE8', 'stakeOpenAt', 'stakeCloseAt', 'settledAt',
    'totalStakeRaw', 'earlyStakeRaw', 'rewardBudgetRaw', 'qualifiedCandles', 'candleHash', 'immediateBps',
    'vestingSeconds', 'earlyWindowSeconds', 'lockedTotalRaw', 'stakeCount', 'pendingDeposits',
  ];
  for (const key of required) {
    if (!(key in raw) || raw[key] === undefined) fail('CHAIN_SNAPSHOT_INVALID', `round.${key} is required`);
  }
  const status = intFrom(raw.status, 'round.status', { min: 0, max: 4 });
  const immediateBps = intFrom(raw.immediateBps, 'round.immediateBps', { min: 0, max: 10000 });
  const qualifiedCandles = intFrom(raw.qualifiedCandles, 'round.qualifiedCandles', { min: 0, max: 255 });
  return {
    status,
    targetPriceUsdE8: toDecStr(raw.targetPriceUsdE8, 'round.targetPriceUsdE8', { max: MAX_UINT128 }),
    twap24hUsdE8: toDecStr(raw.twap24hUsdE8, 'round.twap24hUsdE8', { max: MAX_UINT128 }),
    stakeOpenAt: intFrom(raw.stakeOpenAt, 'round.stakeOpenAt', { min: 0, max: 0xffffffffffffffff }),
    stakeCloseAt: intFrom(raw.stakeCloseAt, 'round.stakeCloseAt', { min: 0, max: 0xffffffffffffffff }),
    settledAt: intFrom(raw.settledAt, 'round.settledAt', { min: 0, max: 0xffffffffffffffff }),
    totalStakeRaw: toDecStr(raw.totalStakeRaw, 'round.totalStakeRaw'),
    earlyStakeRaw: toDecStr(raw.earlyStakeRaw, 'round.earlyStakeRaw'),
    rewardBudgetRaw: toDecStr(raw.rewardBudgetRaw, 'round.rewardBudgetRaw'),
    qualifiedCandles,
    candleHash: normalizeCandleHash(raw.candleHash, 'round.candleHash'),
    immediateBps,
    vestingSeconds: intFrom(raw.vestingSeconds, 'round.vestingSeconds', { min: 0, max: 0xffffffff }),
    earlyWindowSeconds: intFrom(raw.earlyWindowSeconds, 'round.earlyWindowSeconds', { min: 0, max: 0xffffffff }),
    lockedTotalRaw: toDecStr(raw.lockedTotalRaw, 'round.lockedTotalRaw'),
    stakeCount: intFrom(raw.stakeCount, 'round.stakeCount', { min: 0, max: 0xffffffff }),
    pendingDeposits: intFrom(raw.pendingDeposits, 'round.pendingDeposits', { min: 0, max: 0xffffffff }),
  };
}

/** Normalise decoded getter results into canonical chain snapshot fields. */
export function normalizeChainSnapshot(raw, { observedAtSec = null } = {}) {
  if (!isPlainObject(raw)) fail('CHAIN_SNAPSHOT_INVALID', 'chain snapshot must be an object');
  for (const key of ['protocolState', 'poolSchedule', 'rewardPoolBudget', 'currentRound', 'governanceConfig']) {
    if (!isPlainObject(raw[key])) fail('CHAIN_SNAPSHOT_INVALID', `chain.${key} is required`);
  }
  const psR = raw.protocolState;
  const protocolState = {
    currentRoundId: intFrom(psR.currentRoundId, 'protocolState.currentRoundId', { min: 0, max: 0xffffffff }),
    successCount: intFrom(psR.successCount, 'protocolState.successCount', { min: 0, max: 0xffffffff }),
    poolRemainingRaw: toDecStr(psR.poolRemainingRaw, 'protocolState.poolRemainingRaw'),
    carryRaw: toDecStr(psR.carryRaw, 'protocolState.carryRaw'),
    teamPoolRemainingRaw: toDecStr(psR.teamPoolRemainingRaw, 'protocolState.teamPoolRemainingRaw'),
    teamCarryRaw: toDecStr(psR.teamCarryRaw, 'protocolState.teamCarryRaw'),
    lastSuccessAt: intFrom(psR.lastSuccessAt, 'protocolState.lastSuccessAt', { min: 0, max: 0xffffffffffffffff }),
    endAt: intFrom(psR.endAt, 'protocolState.endAt', { min: 0, max: 0xffffffffffffffff }),
    pendingTeamReleaseRaw: toDecStr(psR.pendingTeamReleaseRaw, 'protocolState.pendingTeamReleaseRaw'),
    pendingBurnRaw: toDecStr(psR.pendingBurnRaw, 'protocolState.pendingBurnRaw'),
  };
  const scR = raw.poolSchedule;
  if (typeof scR.roundActive !== 'boolean' || typeof scR.carryOnly !== 'boolean') {
    fail('CHAIN_SNAPSHOT_INVALID', 'poolSchedule.roundActive/carryOnly must be booleans');
  }
  const poolSchedule = {
    scheduledRounds: intFrom(scR.scheduledRounds, 'poolSchedule.scheduledRounds', { min: 0, max: 65535 }),
    scheduledSettled: intFrom(scR.scheduledSettled, 'poolSchedule.scheduledSettled', { min: 0, max: 65535 }),
    remainingSlots: intFrom(scR.remainingSlots, 'poolSchedule.remainingSlots', { min: 0, max: 65535 }),
    roundActive: scR.roundActive,
    carryOnly: scR.carryOnly,
  };
  const bR = raw.rewardPoolBudget;
  const rewardPoolBudget = {
    rewardFundedRaw: toDecStr(bR.rewardFundedRaw, 'rewardPoolBudget.rewardFundedRaw'),
    teamFundedRaw: toDecStr(bR.teamFundedRaw, 'rewardPoolBudget.teamFundedRaw'),
    baseRaw: toDecStr(bR.baseRaw, 'rewardPoolBudget.baseRaw'),
    // backend GETTER_LAYOUTS names the 4th tensor field `budgetCarryRaw`; fixtures use `carryRaw`.
    carryRaw: toDecStr(bR.carryRaw !== undefined ? bR.carryRaw : bR.budgetCarryRaw, 'rewardPoolBudget.carryRaw'),
  };
  const gR = raw.governanceConfig;
  const governanceConfig = {
    keeper: normalizeAddressStrict(gR.keeper, 'governanceConfig.keeper'),
    roundOpener: normalizeAddressStrict(gR.roundOpener, 'governanceConfig.roundOpener'),
    teamWallet: normalizeAddressStrict(gR.teamWallet, 'governanceConfig.teamWallet'),
    treasury: normalizeAddressStrict(gR.treasury, 'governanceConfig.treasury'),
    roleTimelockSeconds: intFrom(gR.roleTimelockSeconds, 'governanceConfig.roleTimelockSeconds', { min: 0, max: 0xffffffff }),
    abortTimeoutSeconds: intFrom(gR.abortTimeoutSeconds, 'governanceConfig.abortTimeoutSeconds', { min: 0, max: 0xffffffff }),
  };
  const currentRound = normalizeRoundView(raw.currentRound);
  const block = isPlainObject(raw.block) ? {
    seqno: raw.block.seqno === null || raw.block.seqno === undefined ? null : intFrom(raw.block.seqno, 'chain.block.seqno', { min: 0 }),
    rootHash: typeof raw.block.rootHash === 'string' ? raw.block.rootHash : null,
  } : null;
  const obsRaw = observedAtSec !== null && observedAtSec !== undefined ? observedAtSec : raw.observedAtSec;
  const obs = obsRaw === null || obsRaw === undefined ? null : intFrom(obsRaw, 'chain.observedAtSec', { min: 1 });
  return {
    ...(block ? { block } : {}),
    ...(obs !== null ? { observedAtSec: obs } : {}),
    protocolState,
    poolSchedule,
    rewardPoolBudget,
    currentRound,
    governanceConfig,
  };
}

/** Normalise a pool snapshot (live RPC probe, fixture, or unavailable-pool marker). */
export function normalizePoolSnapshot(raw, { defaultObservedAtSec = null } = {}) {
  if (!isPlainObject(raw)) fail('POOL_SNAPSHOT_INVALID', 'pool snapshot must be an object');
  const configured = raw.configured === true;
  const obsRaw = raw.observedAtSec !== undefined && raw.observedAtSec !== null ? raw.observedAtSec : defaultObservedAtSec;
  const observedAtSec = obsRaw === null || obsRaw === undefined ? null : intFrom(obsRaw, 'pool.observedAtSec', { min: 1 });
  if (!configured) {
    let address = null;
    if (raw.address !== null && raw.address !== undefined) {
      const normalized = normalizeTonAddress(raw.address);
      address = normalized || String(raw.address);
    }
    return {
      configured: false,
      address,
      deployed: false,
      ...(observedAtSec !== null ? { observedAtSec } : {}),
      ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
    };
  }
  const address = normalizeAddressStrict(raw.address, 'pool.address');
  const deployed = raw.deployed === true;
  const out = {
    configured: true,
    address,
    deployed,
    ...(observedAtSec !== null ? { observedAtSec } : {}),
  };
  if (typeof raw.accountState === 'string') out.accountState = raw.accountState;
  if (typeof raw.error === 'string') out.error = raw.error;
  if (typeof raw.probeError === 'string') out.probeError = raw.probeError;
  if (raw.probeFailed === true) out.probeFailed = true;
  if (raw.reserveA9Raw !== undefined) out.reserveA9Raw = toDecStr(raw.reserveA9Raw, 'pool.reserveA9Raw', { max: MAX_UINT128 });
  if (raw.reserveGramNano !== undefined) out.reserveGramNano = toDecStr(raw.reserveGramNano, 'pool.reserveGramNano', { max: MAX_UINT128 });
  if (typeof raw.method === 'string') out.method = raw.method;
  if (raw.blockSeqno !== undefined && raw.blockSeqno !== null) out.blockSeqno = intFrom(raw.blockSeqno, 'pool.blockSeqno', { min: 0 });
  return out;
}

function normalizeFixtureSource(raw, index) {
  if (!isPlainObject(raw)) fail('FIXTURE_INVALID', `fixture.market.sources[${index}] must be an object`);
  if (raw.provider !== 'fixture' || typeof raw.origin !== 'string' || !raw.origin.startsWith('fixture://')) {
    fail('FIXTURE_SOURCE_LABEL_REQUIRED', `fixture source ${index} must declare provider:"fixture" and origin:"fixture://..." (real sources use live read-only mode)`);
  }
  const id = requireString(raw.id === undefined ? '' : raw.id, `fixture.market.sources[${index}].id`, { maxLength: 64 });
  const generatedAtSec = intFrom(raw.generatedAtSec, `fixture source ${id}.generatedAtSec`, { min: 1 });
  const fetchedAtSec = raw.fetchedAtSec === undefined ? generatedAtSec : intFrom(raw.fetchedAtSec, `fixture source ${id}.fetchedAtSec`, { min: 1 });
  const out = {
    id,
    source: 'fixture',
    exampleOnly: true,
    provider: 'fixture',
    kind: 'fixture',
    origin: raw.origin,
    label: typeof raw.label === 'string' ? raw.label : 'ISOLATED_FIXTURE_NOT_PRODUCTION',
    generatedAtSec,
    fetchedAtSec,
    priceBasis: typeof raw.priceBasis === 'string' ? raw.priceBasis : 'fixture',
    rawDigest: sha256Canonical(raw),
  };
  if (raw.hours !== undefined) {
    if (!Array.isArray(raw.hours)) fail('FIXTURE_INVALID', `fixture source ${id}.hours must be an array`);
    out.hours = raw.hours.map((row, i) => {
      let endSecRaw;
      let priceRaw;
      if (Array.isArray(row)) {
        if (row.length !== 2) fail('FIXTURE_INVALID', `fixture source ${id}.hours[${i}] must be [endSec, priceUsdE8]`);
        [endSecRaw, priceRaw] = row;
      } else if (isPlainObject(row)) {
        endSecRaw = row.endSec;
        priceRaw = row.priceUsdE8;
      } else fail('FIXTURE_INVALID', `fixture source ${id}.hours[${i}] is invalid`);
      return {
        endSec: intFrom(endSecRaw, `fixture source ${id}.hours[${i}].endSec`, { min: 1, max: 0xffffffffffffffff }),
        priceUsdE8: toDecStr(priceRaw, `fixture source ${id}.hours[${i}].priceUsdE8`, { allowZero: false, max: MAX_UINT128 }),
      };
    });
  }
  if (raw.gramUsdE8 !== undefined) {
    out.gramUsdE8 = toDecStr(raw.gramUsdE8, `fixture source ${id}.gramUsdE8`, { allowZero: false, max: MAX_UINT128 });
  }
  return out;
}

/**
 * Validate and canonicalise an isolated fixture (schema a9-open-round-fixture/1).
 * Fixtures MUST declare exampleOnly:true and every market source MUST be labeled fixture.
 */
export function normalizeFixture(fixture) {
  if (!isPlainObject(fixture) || fixture.schema !== FIXTURE_SCHEMA) {
    fail('FIXTURE_INVALID', `fixture.schema must be "${FIXTURE_SCHEMA}"`);
  }
  if (fixture.exampleOnly !== true) {
    fail('FIXTURE_NOT_EXAMPLE_ONLY', 'isolated fixtures must declare exampleOnly: true; real data must use live read-only mode');
  }
  const config = normalizeConfig(fixture.config);
  if (config.exampleOnly !== true) fail('FIXTURE_CONFIG_NOT_EXAMPLE_ONLY', 'fixture.config.exampleOnly must be true');
  const asOfSec = intFrom(fixture.asOfSec, 'fixture.asOfSec', { min: 1, max: 0xffffffff });
  if (!isPlainObject(fixture.chain)) fail('FIXTURE_INVALID', 'fixture.chain is required');
  const chain = normalizeChainSnapshot(fixture.chain, {
    observedAtSec: fixture.chain.observedAtSec === undefined ? asOfSec : fixture.chain.observedAtSec,
  });
  if (!isPlainObject(fixture.pool)) fail('FIXTURE_INVALID', 'fixture.pool is required');
  const pool = normalizePoolSnapshot(fixture.pool, { defaultObservedAtSec: asOfSec });
  const market = fixture.market;
  if (!isPlainObject(market) || !Array.isArray(market.sources)) fail('FIXTURE_INVALID', 'fixture.market.sources must be an array');
  const sources = market.sources.map((s, i) => normalizeFixtureSource(s, i));
  const sourceErrors = Array.isArray(market.sourceErrors) ? market.sourceErrors.map((e) => ({
    id: String(e?.id ?? 'unknown'),
    code: String(e?.code ?? 'SOURCE_UNAVAILABLE'),
    message: String(e?.message ?? e?.code ?? 'source unavailable'),
  })) : [];
  let receipt = null;
  if (fixture.receipt !== undefined && fixture.receipt !== null) {
    if (!isPlainObject(fixture.receipt)) fail('FIXTURE_INVALID', 'fixture.receipt must be an object when present');
    const txHash = normalizeHexHash(fixture.receipt.txHash);
    if (!txHash) fail('FIXTURE_INVALID', 'fixture.receipt.txHash must be a 32-byte hex hash');
    receipt = {
      txHash,
      transaction: fixture.receipt.transaction ?? null,
      round: fixture.receipt.round !== undefined && fixture.receipt.round !== null ? normalizeRoundView(fixture.receipt.round) : null,
      note: typeof fixture.receipt.note === 'string' ? fixture.receipt.note : null,
    };
  }
  return {
    config,
    asOfSec,
    chain,
    pool,
    sources,
    sourceErrors,
    receipt,
    mode: fixture.mode === 'fixture-example' ? 'fixture-example' : 'fixture-file',
    exampleOnly: true,
    label: typeof fixture.label === 'string' ? fixture.label : null,
  };
}

function normalizeWindow(raw) {
  if (!isPlainObject(raw)) return null;
  try {
    const windowStartSec = intFrom(raw.windowStartSec, 'window.windowStartSec', { min: 1 });
    const windowEndSec = intFrom(raw.windowEndSec, 'window.windowEndSec', { min: 1 });
    const bucketSeconds = intFrom(raw.bucketSeconds, 'window.bucketSeconds', { min: 1 });
    const expectedBuckets = intFrom(raw.expectedBuckets, 'window.expectedBuckets', { min: 1, max: 1000 });
    return { windowStartSec, windowEndSec, bucketSeconds, expectedBuckets };
  } catch {
    return null;
  }
}

function windowsEqual(a, b) {
  return Boolean(a && b) && a.windowStartSec === b.windowStartSec && a.windowEndSec === b.windowEndSec
    && a.bucketSeconds === b.bucketSeconds && a.expectedBuckets === b.expectedBuckets;
}

// ---------------------------------------------------------------------------
// Evidence construction and TWAP window resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the hourly TWAP window from chain state:
 *   * first round (currentRoundId == 0): trailing 24h ending at the last bucket boundary
 *     at/before (asOfSec - firstRoundEndLagSeconds); fixed first-round prices do not use it
 *     for pricing, but it is still validated as market evidence.
 *   * later rounds / active round: [stakeCloseAt + observationSeconds - 24h,
 *     stakeCloseAt + observationSeconds]; anchored to the on-chain close time, never shifted.
 */
export function resolveTwapWindow({ policy: rawPolicy, chain: rawChain, asOfSec }) {
  const policy = normalizePolicy(rawPolicy);
  const chain = normalizeChainSnapshot(rawChain);
  const asOf = intFrom(asOfSec, 'asOfSec', { min: 1, max: 0xffffffff });
  const { windowSeconds, bucketSeconds, firstRoundEndLagSeconds } = policy.twap;
  let windowEndSec;
  if (chain.protocolState.currentRoundId === 0) {
    windowEndSec = Math.floor((asOf - firstRoundEndLagSeconds) / bucketSeconds) * bucketSeconds;
  } else {
    const r = chain.currentRound;
    if (!(r.stakeCloseAt > 0)) return null;
    windowEndSec = r.stakeCloseAt + policy.timing.observationSeconds;
  }
  const windowStartSec = windowEndSec - windowSeconds;
  if (!Number.isSafeInteger(windowEndSec) || windowEndSec <= 0 || windowStartSec < 0) return null;
  return { windowStartSec, windowEndSec, bucketSeconds, expectedBuckets: windowSeconds / bucketSeconds };
}

/** Build canonical evidence (without evidenceHash; use evidenceDigest(evidence)). */
export function buildEvidence({
  config: rawConfig, asOfSec, mode, exampleOnly, chain, sources = [], sourceErrors = [], pool, window = null,
}) {
  const config = normalizeConfig(rawConfig);
  const asOf = intFrom(asOfSec, 'asOfSec', { min: 1, max: 0xffffffff });
  if (!['fixture-example', 'fixture-file', 'live-readonly'].includes(mode)) fail('EVIDENCE_INVALID', `unsupported evidence mode ${mode}`);
  const normalizedChain = normalizeChainSnapshot(chain, { observedAtSec: chain?.observedAtSec });
  const normalizedPool = normalizePoolSnapshot(pool, { defaultObservedAtSec: null });
  const normalizedWindow = window === null || window === undefined ? null : normalizeWindow(window);
  if (window !== null && window !== undefined && normalizedWindow === null) fail('EVIDENCE_INVALID', 'window is malformed');
  return {
    schema: EVIDENCE_SCHEMA,
    mode,
    exampleOnly: exampleOnly === true,
    authorized: false,
    network: config.network,
    contracts: config.contracts,
    expected: config.expected,
    policy: config.policy,
    asOfSec: asOf,
    expiresAtSec: asOf + config.policy.validitySeconds,
    window: normalizedWindow,
    chain: normalizedChain,
    sources: Array.isArray(sources) ? sources : [],
    sourceErrors: Array.isArray(sourceErrors) ? sourceErrors : [],
    pool: normalizedPool,
  };
}

// ---------------------------------------------------------------------------
// Market source validation / analysis (pure, used by decide)
// ---------------------------------------------------------------------------

function analyzeMarketSources(evidence, window, policy, asOfSec, add) {
  const out = { a9: [], gram: [], primary: null, primaryGram: null, primaryTwap: null };
  if (Array.isArray(evidence.sourceErrors)) {
    for (const err of evidence.sourceErrors) {
      if (!isPlainObject(err)) continue;
      add('SOURCE_UNAVAILABLE', `source ${err.id ?? 'unknown'} failed: ${err.message || err.code || 'unavailable'}`, {
        sourceId: err.id ?? null, sourceCode: err.code ?? 'SOURCE_UNAVAILABLE',
      });
    }
  }
  if (!Array.isArray(evidence.sources)) {
    add('SOURCES_MISSING', 'evidence.sources must be an array');
    return out;
  }
  const bucketSeconds = policy.twap.bucketSeconds;
  const expectedBuckets = policy.twap.windowSeconds / bucketSeconds;
  const seenIds = new Map();
  const seenOrigins = new Map();

  for (const s of evidence.sources) {
    if (!isPlainObject(s)) {
      add('SOURCE_INVALID', 'source entry must be an object');
      continue;
    }
    const id = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : null;
    if (!id) {
      add('SOURCE_INVALID', 'source id is missing');
      continue;
    }
    const origin = typeof s.origin === 'string' && s.origin.trim() ? s.origin.trim() : null;
    if (!origin) {
      add('SOURCE_INVALID', `source ${id} origin is missing`, { sourceId: id });
      continue;
    }
    if (seenIds.has(id)) add('DUPLICATE_SOURCE', `duplicate source id ${id}`, { sourceId: id });
    seenIds.set(id, true);
    if (seenOrigins.has(origin)) {
      add('DUPLICATE_SOURCE', `sources ${seenOrigins.get(origin)} and ${id} share origin ${origin}; independent origins are required`, { sourceId: id, origin });
    } else seenOrigins.set(origin, id);

    let gen;
    try {
      gen = intFrom(s.generatedAtSec, `source ${id}.generatedAtSec`, { min: 1, max: 0xffffffff });
    } catch {
      add('SOURCE_TIMESTAMP_INVALID', `source ${id}.generatedAtSec is invalid`, { sourceId: id });
      continue;
    }
    let timestampUsable = true;
    if (gen > asOfSec + policy.sources.maxFutureSkewSeconds) {
      add('SOURCE_FROM_FUTURE', `source ${id} generatedAtSec ${gen} is after evaluation time ${asOfSec}`, { sourceId: id });
      timestampUsable = false;
    }
    if (asOfSec - gen > policy.sources.maxSampleAgeSeconds) {
      add('SOURCE_STALE', `source ${id} snapshot age ${asOfSec - gen}s exceeds maxSampleAgeSeconds=${policy.sources.maxSampleAgeSeconds}`, {
        sourceId: id, ageSec: asOfSec - gen,
      });
      timestampUsable = false;
    }
    if (window && gen < window.windowEndSec) {
      add('SOURCE_GENERATED_BEFORE_WINDOW', `source ${id} snapshot generatedAtSec ${gen} is before window end ${window.windowEndSec}`, { sourceId: id });
      timestampUsable = false;
    }

    const hasHoursField = s.hours !== undefined;
    if (hasHoursField) {
      const series = validateSourceSeries({ source: s, id, window, policy, add });
      if (series && timestampUsable) out.a9.push({ source: s, id, origin, hours: series.hours, sum: series.sum, twap: series.twap });
    }
    if (s.gramUsdE8 !== undefined) {
      try {
        const gram = toDecStr(s.gramUsdE8, `source ${id}.gramUsdE8`, { allowZero: false, max: MAX_UINT128 });
        if (timestampUsable) out.gram.push({ source: s, id, origin, gramUsdE8: gram });
      } catch {
        add('GRAM_RATE_INVALID', `source ${id}.gramUsdE8 is not a positive uint128 decimal`, { sourceId: id });
      }
    }
    if (!hasHoursField && s.gramUsdE8 === undefined) {
      add('SOURCE_EMPTY', `source ${id} provides neither a 24h series nor a GRAM/USD rate`, { sourceId: id });
    }
  }

  if (out.a9.length < policy.sources.minIndependentSources) {
    add('INSUFFICIENT_INDEPENDENT_SOURCES', `need ${policy.sources.minIndependentSources} independent sources with complete 24h hourly series, got ${out.a9.length}`, {
      have: out.a9.length, required: policy.sources.minIndependentSources,
    });
  }
  if (out.gram.length < policy.sources.minIndependentGramSources) {
    add('GRAM_RATE_MISSING', `need ${policy.sources.minIndependentGramSources} independent GRAM/USD readings, got ${out.gram.length}`, {
      have: out.gram.length, required: policy.sources.minIndependentGramSources,
    });
  }

  if (out.a9.length >= 2) {
    const primary = out.a9[0];
    for (const other of out.a9.slice(1)) {
      for (let i = 0; i < expectedBuckets; i += 1) {
        const p = BigInt(primary.hours[i].priceUsdE8);
        const o = BigInt(other.hours[i].priceUsdE8);
        if (absBig(p - o) * 10000n > p * BigInt(policy.sources.maxSourceGapBps)) {
          add('SOURCE_DISAGREEMENT', `hour ${i} (end ${primary.hours[i].endSec}): primary ${primary.id}=${p} vs ${other.id}=${o} exceeds maxSourceGapBps=${policy.sources.maxSourceGapBps}`, {
            primarySourceId: primary.id, otherSourceId: other.id, hourIndex: i, endSec: primary.hours[i].endSec,
            primaryPriceUsdE8: p.toString(), otherPriceUsdE8: o.toString(), maxSourceGapBps: policy.sources.maxSourceGapBps,
          });
        }
      }
      if (absBig(primary.twap - other.twap) * 10000n > primary.twap * BigInt(policy.sources.maxSourceGapBps)) {
        add('SOURCE_TWAP_DISAGREEMENT', `24h TWAP primary ${primary.id}=${primary.twap} vs ${other.id}=${other.twap} exceeds maxSourceGapBps=${policy.sources.maxSourceGapBps}`, {
          primarySourceId: primary.id, otherSourceId: other.id,
          primaryTwapFloorUsdE8: primary.twap.toString(), otherTwapFloorUsdE8: other.twap.toString(),
        });
      }
    }
  }
  if (out.a9.length >= 1) {
    out.primary = out.a9[0];
    out.primaryTwap = out.primary.twap;
  }
  if (out.gram.length >= 2) {
    const primaryGram = out.gram[0];
    for (const other of out.gram.slice(1)) {
      const p = BigInt(primaryGram.gramUsdE8);
      const o = BigInt(other.gramUsdE8);
      if (absBig(p - o) * 10000n > p * BigInt(policy.sources.maxGramSourceGapBps)) {
        add('GRAM_RATE_DISAGREEMENT', `GRAM/USD primary ${primaryGram.id}=${p} vs ${other.id}=${o} exceeds maxGramSourceGapBps=${policy.sources.maxGramSourceGapBps}`, {
          primarySourceId: primaryGram.id, otherSourceId: other.id,
          primaryGramUsdE8: p.toString(), otherGramUsdE8: o.toString(), maxGramSourceGapBps: policy.sources.maxGramSourceGapBps,
        });
      }
    }
  }
  if (out.gram.length >= 1) out.primaryGram = out.gram[0];
  return out;
}

function validateSourceSeries({ source, id, window, policy, add }) {
  let valid = true;
  const rows = source.hours;
  if (!Array.isArray(rows)) {
    add('SOURCE_SERIES_INVALID', `source ${id}.hours must be an array`, { sourceId: id });
    return null;
  }
  if (!window) {
    add('SOURCE_SERIES_UNVERIFIABLE', `source ${id} series cannot be validated without an aligned TWAP window`, { sourceId: id });
    return null;
  }
  const { windowStartSec, windowEndSec, bucketSeconds, expectedBuckets } = window;
  if (rows.length < policy.twap.minSamples) {
    add('INSUFFICIENT_SAMPLES', `source ${id} has ${rows.length} samples, needs at least ${policy.twap.minSamples}`, {
      sourceId: id, count: rows.length, required: policy.twap.minSamples,
    });
    valid = false;
  }
  if (rows.length !== expectedBuckets) {
    add('WINDOW_NOT_COVERED', `source ${id} has ${rows.length} hourly buckets, expected exactly ${expectedBuckets} covering [${windowStartSec}, ${windowEndSec}]`, {
      sourceId: id, count: rows.length, expected: expectedBuckets, windowStartSec, windowEndSec,
    });
    return null;
  }
  const parsed = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    let endSecRaw;
    let priceRaw;
    if (Array.isArray(row)) {
      [endSecRaw, priceRaw] = row;
    } else if (isPlainObject(row)) {
      endSecRaw = row.endSec;
      priceRaw = row.priceUsdE8;
    } else {
      add('SOURCE_SERIES_INVALID', `source ${id}.hours[${i}] is invalid`, { sourceId: id, index: i });
      return null;
    }
    let endSec;
    let price;
    try {
      endSec = intFrom(endSecRaw, `source ${id}.hours[${i}].endSec`, { min: 1, max: 0xffffffff });
      price = bigIntFrom(priceRaw, `source ${id}.hours[${i}].priceUsdE8`, { min: 1n, max: MAX_UINT128 });
    } catch {
      add('SOURCE_SERIES_INVALID', `source ${id}.hours[${i}] has an invalid timestamp or price`, { sourceId: id, index: i });
      return null;
    }
    parsed.push({ endSec, priceUsdE8: price.toString(), price });
  }
  for (let i = 0; i < expectedBuckets; i += 1) {
    const expectedEnd = windowStartSec + (i + 1) * bucketSeconds;
    if (parsed[i].endSec !== expectedEnd) {
      add('HOUR_GAP_OR_DUPLICATE', `source ${id} bucket ${i} ends at ${parsed[i].endSec}, expected ${expectedEnd} (contiguous hourly coverage, sorted ascending, no gaps/duplicates)`, {
        sourceId: id, index: i, expectedEndSec: expectedEnd, observedEndSec: parsed[i].endSec,
      });
      valid = false;
    }
  }
  if (!valid) return null;
  for (let i = 1; i < expectedBuckets; i += 1) {
    const prev = parsed[i - 1].price;
    const cur = parsed[i].price;
    if (absBig(cur - prev) * 10000n > prev * BigInt(policy.sources.maxAdjacentJumpBps)) {
      add('ABNORMAL_PRICE_JUMP', `source ${id} hour ${i} moved from ${prev} to ${cur}, exceeding maxAdjacentJumpBps=${policy.sources.maxAdjacentJumpBps}`, {
        sourceId: id, index: i, prevUsdE8: prev.toString(), priceUsdE8: cur.toString(), maxAdjacentJumpBps: policy.sources.maxAdjacentJumpBps,
      });
      valid = false;
    }
  }
  if (!valid) return null;
  let sum = 0n;
  for (const row of parsed) sum += row.price;
  // Equal-duration hourly buckets: TWAP = floor(sum(price_i * 3600) / 86400) = floor(sum / 24).
  const twap = sum / BigInt(expectedBuckets);
  if (twap <= 0n) {
    add('TWAP_INVALID', `source ${id} 24h TWAP floor is zero`, { sourceId: id });
    return null;
  }
  return {
    hours: parsed.map((row) => ({ endSec: row.endSec, priceUsdE8: row.priceUsdE8 })),
    sum,
    twap,
  };
}

// ---------------------------------------------------------------------------
// decideOpenRound(evidence) — pure, deterministic, fail-closed
// ---------------------------------------------------------------------------

/**
 * Decide whether the supplied evidence permits recommending an OpenRound.
 * Returns { allowed, reasons:[{code,message,...}], reasonCodes, plan, calculation, ... }.
 * Never signs or broadcasts. Any missing/inconsistent/stale/shallow/no-pool/active-round/
 * insufficient-budget condition yields allowed:false; reasons always explain why.
 */
export function decideOpenRound(evidence) {
  const reasons = [];
  const add = (code, message, detail = undefined) => {
    reasons.push({ code, message, ...(detail === undefined ? {} : { detail }) });
  };
  const finish = (partial) => {
    const reasonCodes = reasons.map((r) => r.code);
    return {
      allowed: reasons.length === 0,
      reasons,
      reasonCodes,
      authorized: false,
      manualReviewRequired: true,
      exampleOnly: evidence?.exampleOnly === true,
      productionReady: false,
      ...partial,
      ...(partial.productionReady !== undefined ? { productionReady: partial.productionReady } : {}),
    };
  };

  if (!isPlainObject(evidence)) {
    add('EVIDENCE_INVALID', 'evidence must be an object');
    return finish({ evidenceHash: null, plan: null, calculation: null });
  }
  let evidenceHash = null;
  try {
    evidenceHash = evidenceDigest(evidence);
  } catch (error) {
    add('EVIDENCE_NOT_CANONICAL', `evidence is not canonical JSON: ${error.message}`);
    return finish({ evidenceHash: null, plan: null, calculation: null });
  }
  if (evidence.schema !== EVIDENCE_SCHEMA) {
    add('EVIDENCE_SCHEMA_INVALID', `evidence.schema must be "${EVIDENCE_SCHEMA}"`);
    return finish({ evidenceHash, plan: null, calculation: null });
  }
  if (!['fixture-example', 'fixture-file', 'live-readonly'].includes(evidence.mode)) {
    add('EVIDENCE_MODE_INVALID', `evidence.mode "${evidence.mode}" is not supported`);
  }
  if (evidence.mode === 'live-readonly' && evidence.exampleOnly !== false) {
    add('MODE_LABEL_INCONSISTENT', 'live-readonly evidence must declare exampleOnly:false');
  }
  if (evidence.mode !== 'live-readonly' && evidence.exampleOnly !== true) {
    add('MODE_LABEL_INCONSISTENT', 'fixture evidence must declare exampleOnly:true');
  }
  if (evidence.authorized !== false) add('EVIDENCE_LABEL_INCONSISTENT', 'evidence.authorized must be false (this tool never authorizes or broadcasts)');

  let policy;
  try {
    policy = normalizePolicy(evidence.policy);
  } catch (error) {
    add('POLICY_INVALID', `policy is invalid: ${error.message}`, { policyCode: error.code ?? null });
    return finish({ evidenceHash, plan: null, calculation: null });
  }

  // Contracts / expected roles
  let contractsOk = true;
  try {
    const c = evidence.contracts;
    if (!isPlainObject(c)) throw new Error('contracts missing');
    if (!['mainnet', 'testnet'].includes(evidence.network)) throw new Error('network must be mainnet|testnet');
    normalizeAddressStrict(c.roundController, 'contracts.roundController');
    normalizeAddressStrict(c.jettonMaster, 'contracts.jettonMaster');
    if (c.poolAddress !== null && c.poolAddress !== undefined) normalizeAddressStrict(c.poolAddress, 'contracts.poolAddress');
    if (c.teamWallet !== null && c.teamWallet !== undefined) normalizeAddressStrict(c.teamWallet, 'contracts.teamWallet');
  } catch (error) {
    contractsOk = false;
    add('CONTRACTS_INVALID', `evidence.contracts/network invalid: ${error.message}`);
  }

  const asOfSec = Number.isSafeInteger(evidence.asOfSec) ? evidence.asOfSec : NaN;
  const expiresAtSec = Number.isSafeInteger(evidence.expiresAtSec) ? evidence.expiresAtSec : NaN;
  if (!Number.isSafeInteger(asOfSec) || asOfSec <= 0) add('EVIDENCE_AS_OF_INVALID', 'evidence.asOfSec must be a positive safe integer');
  if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= 0) add('EVIDENCE_EXPIRES_INVALID', 'evidence.expiresAtSec must be a positive safe integer');
  if (Number.isSafeInteger(asOfSec) && Number.isSafeInteger(expiresAtSec)) {
    if (expiresAtSec !== asOfSec + policy.validitySeconds) add('EVIDENCE_EXPIRY_INVALID', `expiresAtSec must equal asOfSec + validitySeconds (${policy.validitySeconds})`);
    if (asOfSec > expiresAtSec) add('EVIDENCE_EXPIRED', `evidence expired at ${expiresAtSec} (asOfSec=${asOfSec})`);
  }

  let chain = null;
  try {
    chain = normalizeChainSnapshot(evidence.chain);
  } catch (error) {
    add('CHAIN_SNAPSHOT_INVALID', `chain snapshot invalid: ${error.message}`);
  }
  if (!chain || !contractsOk || !Number.isSafeInteger(asOfSec)) {
    return finish({ evidenceHash, plan: null, calculation: null });
  }

  const ps = chain.protocolState;
  const sched = chain.poolSchedule;
  const budgetView = chain.rewardPoolBudget;
  const cur = chain.currentRound;
  const gov = chain.governanceConfig;

  // Chain snapshot freshness
  if (!Number.isSafeInteger(chain.observedAtSec)) {
    add('CHAIN_SNAPSHOT_STALE', 'chain snapshot has no observedAtSec timestamp');
  } else {
    if (chain.observedAtSec > asOfSec + policy.sources.maxFutureSkewSeconds) add('CHAIN_SNAPSHOT_FROM_FUTURE', `chain snapshot observedAtSec ${chain.observedAtSec} is after asOfSec ${asOfSec}`);
    if (asOfSec - chain.observedAtSec > policy.sources.maxSampleAgeSeconds) {
      add('CHAIN_SNAPSHOT_STALE', `chain snapshot age ${asOfSec - chain.observedAtSec}s exceeds maxSampleAgeSeconds=${policy.sources.maxSampleAgeSeconds}; re-read chain and retry`, {
        ageSec: asOfSec - chain.observedAtSec, maxSampleAgeSeconds: policy.sources.maxSampleAgeSeconds,
      });
    }
  }

  // Governance / timing consistency
  const expected = evidence.expected ?? {};
  if (expected.roundOpener && gov.roundOpener !== expected.roundOpener) {
    add('ROUND_OPENER_MISMATCH', `on-chain roundOpener ${gov.roundOpener} differs from expected ${expected.roundOpener}`);
  }
  if (expected.keeper && gov.keeper !== expected.keeper) {
    add('KEEPER_MISMATCH', `on-chain keeper ${gov.keeper} differs from expected ${expected.keeper}`);
  }
  if (evidence.contracts?.teamWallet && gov.teamWallet !== normalizeTonAddress(evidence.contracts.teamWallet)) {
    add('TEAM_WALLET_MISMATCH', `on-chain teamWallet ${gov.teamWallet} differs from configured ${evidence.contracts.teamWallet}`);
  }
  if (gov.abortTimeoutSeconds !== policy.timing.abortTimeoutSeconds) {
    add('TIMING_CONFIG_MISMATCH', `governanceConfig.abortTimeoutSeconds=${gov.abortTimeoutSeconds} differs from policy.timing.abortTimeoutSeconds=${policy.timing.abortTimeoutSeconds}`);
  }
  if (cur.vestingSeconds !== policy.timing.vestingSeconds || cur.earlyWindowSeconds !== policy.timing.earlyWindowSeconds) {
    add('TIMING_CONFIG_MISMATCH', `get_round vestingSeconds=${cur.vestingSeconds}/earlyWindowSeconds=${cur.earlyWindowSeconds} differ from policy.timing (${policy.timing.vestingSeconds}/${policy.timing.earlyWindowSeconds})`);
  }

  // Round state / anti-active checks
  const currentRoundId = ps.currentRoundId;
  const nextRoundId = currentRoundId + 1;
  const active = cur.status === ROUND_STATUS.ACTIVE;
  const roundActiveInSchedule = sched.roundActive === true;
  if (ps.currentRoundId === 0 && cur.status !== ROUND_STATUS.UNOPENED) {
    add('CHAIN_STATE_INCONSISTENT', `protocolState.currentRoundId=0 but get_round reports status=${cur.status}`);
  }
  if (ps.currentRoundId > 0 && cur.status === ROUND_STATUS.UNOPENED) {
    add('CHAIN_STATE_INCONSISTENT', `protocolState.currentRoundId=${ps.currentRoundId} but get_round returned UNOPENED`);
  }
  if (cur.status === ROUND_STATUS.ACTIVE && ps.currentRoundId === 0) {
    add('CHAIN_STATE_INCONSISTENT', 'ACTIVE round with currentRoundId=0');
  }
  if (roundActiveInSchedule !== active) {
    add('CHAIN_STATE_INCONSISTENT', `poolSchedule.roundActive=${roundActiveInSchedule} disagrees with get_round.status=${cur.status}`);
  }
  if (active || roundActiveInSchedule) {
    add('ROUND_ALREADY_ACTIVE', `round ${ps.currentRoundId} is already ACTIVE; OpenRound would fail with BadRoundStatus (201). Settle/abort or wait`, {
      currentRoundId: ps.currentRoundId, status: cur.status, roundActive: roundActiveInSchedule,
    });
  }
  if (ps.endAt !== 0) add('PROTOCOL_ENDED', `protocolState.endAt=${ps.endAt} is non-zero; OpenRound would fail with ProtocolEnded (204)`);
  if (currentRoundId >= 0xffffffff) add('ROUND_ID_OVERFLOW', 'nextRoundId exceeds uint32');

  // Pool schedule + reward budget (contract rewardBudgetParts)
  let computedBudget = null;
  if (sched.scheduledRounds <= 0 || sched.scheduledSettled > sched.scheduledRounds
      || sched.remainingSlots !== sched.scheduledRounds - sched.scheduledSettled) {
    add('CHAIN_STATE_INCONSISTENT', 'poolSchedule fields are inconsistent (scheduledSettled/remainingSlots)');
  }
  if (!active) {
    const rounds = BigInt(sched.scheduledRounds);
    const settled = BigInt(sched.scheduledSettled);
    const slotsLeft = rounds - settled;
    const poolRemaining = BigInt(ps.poolRemainingRaw);
    const expectedBase = slotsLeft > 0n ? poolRemaining / slotsLeft : 0n;
    const expectedCarry = BigInt(ps.carryRaw);
    const reportedBase = BigInt(budgetView.baseRaw);
    const reportedCarry = BigInt(budgetView.carryRaw);
    if (reportedBase !== expectedBase || reportedCarry !== expectedCarry) {
      add('BUDGET_INCONSISTENT', 'get_reward_pool_budget(base,carry) disagrees with get_protocol_state/get_pool_schedule (contract rewardBudgetParts); chain snapshot is not self-consistent', {
        expectedBaseRaw: expectedBase.toString(), expectedCarryRaw: expectedCarry.toString(),
        reportedBaseRaw: reportedBase.toString(), reportedCarryRaw: reportedCarry.toString(),
      });
    }
    const budgetTotal = reportedBase + reportedCarry;
    computedBudget = {
      rewardFundedRaw: budgetView.rewardFundedRaw,
      teamFundedRaw: budgetView.teamFundedRaw,
      baseRewardRaw: reportedBase.toString(),
      carryRaw: reportedCarry.toString(),
      budgetRaw: budgetTotal.toString(),
      positive: budgetTotal > 0n,
    };
    if (budgetTotal <= 0n) {
      add('BUDGET_NOT_READY', 'available round budget (base + carry) is zero; OpenRound would fail with BudgetNotReady (205); owner must fund before opening');
    }
  } else {
    computedBudget = {
      rewardFundedRaw: budgetView.rewardFundedRaw,
      teamFundedRaw: budgetView.teamFundedRaw,
      baseRewardRaw: budgetView.baseRaw,
      carryRaw: budgetView.carryRaw,
      budgetRaw: (BigInt(budgetView.baseRaw) + BigInt(budgetView.carryRaw)).toString(),
      positive: BigInt(budgetView.baseRaw) + BigInt(budgetView.carryRaw) > 0n,
      note: 'round ACTIVE: get_reward_pool_budget returns reserved/carry, not openable budget',
    };
  }

  // Pricing rule + previous round settlement
  const firstRound = currentRoundId === 0;
  const bucketSeconds = policy.twap.bucketSeconds;
  const windowSeconds = policy.twap.windowSeconds;
  const expectedBuckets = windowSeconds / bucketSeconds;
  let expectedWindow = null;
  if (firstRound) {
    const end = Math.floor((asOfSec - policy.twap.firstRoundEndLagSeconds) / bucketSeconds) * bucketSeconds;
    expectedWindow = { windowStartSec: end - windowSeconds, windowEndSec: end, bucketSeconds, expectedBuckets };
  } else {
    const prev = cur;
    if (prev.status === ROUND_STATUS.ABORTED) {
      add('PREVIOUS_ROUND_ABORTED', 'previous round was ABORTED; no 24h settled TWAP exists. Owner rule for post-abort base price is undefined; do not open');
    } else if (prev.status === ROUND_STATUS.SUCCEEDED || prev.status === ROUND_STATUS.FAILED) {
      if (prev.status === ROUND_STATUS.FAILED && policy.requirePreviousRoundSucceeded) {
        add('PREVIOUS_ROUND_NOT_SUCCEEDED', 'previous round settled as FAILED and policy.requirePreviousRoundSucceeded=true; owner-confirmed pricing rule is required before opening');
      }
      if (prev.stakeCloseAt > 0 && prev.stakeOpenAt > 0) {
        const observationEnd = prev.stakeCloseAt + policy.timing.observationSeconds;
        if (prev.settledAt <= 0) {
          add('PREVIOUS_ROUND_NOT_SETTLED', 'previous round settledAt is 0; wait for settlement before opening the next round');
        } else if (prev.settledAt < observationEnd) {
          add('PREVIOUS_ROUND_SETTLED_TOO_EARLY', `previous round settledAt=${prev.settledAt} precedes observation end ${observationEnd}`);
        }
        if (asOfSec < observationEnd) {
          add('OBSERVATION_WINDOW_NOT_COMPLETE', `asOfSec ${asOfSec} is before previous round observation end ${observationEnd}; 24h TWAP window is incomplete`);
        }
        if (prev.pendingDeposits !== 0) {
          let gate = null;
          try { gate = evaluateSettleGate(prev); } catch { /* gate already reported */ }
          add('PENDING_DEPOSITS', `previous round still has pendingDeposits=${prev.pendingDeposits}; settle/open is blocked (DepositPending 250) until ack/bounce/RetryDepositAck`, {
            pendingDeposits: prev.pendingDeposits, contractCode: gate?.blockedBy?.code ?? ERRORS.DepositPending, retryAfter: gate?.retryAfter ?? null,
          });
        }
        expectedWindow = {
          windowStartSec: observationEnd - windowSeconds,
          windowEndSec: observationEnd,
          bucketSeconds,
          expectedBuckets,
        };
      } else {
        add('PREVIOUS_ROUND_TIMING_INVALID', `previous round has invalid stakeOpenAt=${prev.stakeOpenAt}/stakeCloseAt=${prev.stakeCloseAt}; cannot anchor 24h TWAP window`);
      }
      if (prev.status === ROUND_STATUS.SUCCEEDED && prev.qualifiedCandles < policy.timing.minQualifiedCandles) {
        add('CHAIN_STATE_INCONSISTENT', `previous round is SUCCEEDED but qualifiedCandles=${prev.qualifiedCandles} < minQualifiedCandles=${policy.timing.minQualifiedCandles}`);
      }
      if (prev.status === ROUND_STATUS.FAILED && prev.qualifiedCandles >= policy.timing.minQualifiedCandles) {
        add('CHAIN_STATE_INCONSISTENT', `previous round is FAILED but qualifiedCandles=${prev.qualifiedCandles} >= minQualifiedCandles=${policy.timing.minQualifiedCandles}`);
      }
    } else {
      add('PREVIOUS_ROUND_NOT_SETTLED', `previous round status=${prev.status} is not settled (ACTIVE/UNOPENED); cannot open the next round`);
    }
  }
  // Even while a round is still ACTIVE (opening is already blocked by ROUND_ALREADY_ACTIVE),
  // derive its observation-end-anchored window so market evidence and the settlement
  // precheck are still validated consistently for the operator's review.
  if (!expectedWindow && !firstRound && cur.stakeCloseAt > 0) {
    const observationEnd = cur.stakeCloseAt + policy.timing.observationSeconds;
    expectedWindow = {
      windowStartSec: observationEnd - windowSeconds,
      windowEndSec: observationEnd,
      bucketSeconds,
      expectedBuckets,
    };
  }

  const evWindow = normalizeWindow(evidence.window);
  let alignedWindow = null;
  if (!expectedWindow) {
    add('WINDOW_UNRESOLVED', 'cannot derive the expected hourly TWAP window from chain state; evidence window cannot be verified');
  } else if (!evWindow) {
    add('WINDOW_MISALIGNED', 'evidence.window is missing or malformed');
  } else if (!windowsEqual(evWindow, expectedWindow)) {
    add('WINDOW_MISALIGNED', `evidence.window [${evWindow.windowStartSec}, ${evWindow.windowEndSec}) bucket=${evWindow.bucketSeconds}s does not match expected [${expectedWindow.windowStartSec}, ${expectedWindow.windowEndSec}) bucket=${expectedWindow.bucketSeconds}s`, {
      expected: expectedWindow, observed: evWindow,
    });
  } else {
    alignedWindow = expectedWindow;
  }

  // Market sources (TWAP, gaps, jumps, staleness, GRAM rate)
  const market = analyzeMarketSources(evidence, alignedWindow, policy, asOfSec, add);

  // Pool / depth analysis
  let depth = null;
  let poolInfo = null;
  const pool = evidence.pool;
  if (!isPlainObject(pool)) {
    add('NO_POOL', 'pool snapshot is missing; opening without a verified STON.fi pool is forbidden');
  } else if (pool.configured !== true || !pool.address) {
    add('NO_POOL', 'no STON.fi A9/GRAM pool is configured/deployed; opening is forbidden until the owner decides to create and fund the pool manually');
  } else {
    let poolAddress = null;
    try { poolAddress = normalizeAddressStrict(pool.address, 'pool.address'); } catch (error) { add('POOL_SNAPSHOT_INVALID', error.message); }
    if (poolAddress) {
      if (evidence.contracts.poolAddress && poolAddress !== evidence.contracts.poolAddress) {
        add('POOL_ADDRESS_MISMATCH', `pool snapshot address ${poolAddress} differs from configured poolAddress ${evidence.contracts.poolAddress}`);
      }
      if (pool.deployed !== true) {
        if (pool.probeFailed === true || pool.probeError || pool.error === 'POOL_ACCOUNT_LOOKUP_FAILED') {
          add('POOL_PROBE_FAILED', `pool reserve getter could not be verified: ${pool.probeError || pool.error || 'get-method failed'}; cannot verify reserves/depth`);
        } else {
          add('POOL_NOT_DEPLOYED', `pool address ${poolAddress} is not an active deployed contract (state: ${pool.accountState ?? 'uninitialized'})`);
        }
      } else if (pool.probeFailed === true || pool.probeError) {
        add('POOL_PROBE_FAILED', `pool reserve getter failed: ${pool.probeError || 'get-method failed'}; cannot verify reserves/depth`);
      } else {
        let poolObs = null;
        if (!Number.isSafeInteger(pool.observedAtSec)) {
          add('POOL_SNAPSHOT_STALE', 'pool snapshot has no observedAtSec timestamp');
        } else {
          poolObs = pool.observedAtSec;
          if (poolObs > asOfSec + policy.sources.maxFutureSkewSeconds) add('POOL_SNAPSHOT_FROM_FUTURE', `pool snapshot observedAtSec ${poolObs} is after asOfSec ${asOfSec}`);
          if (asOfSec - poolObs > policy.sources.maxSampleAgeSeconds) {
            add('POOL_SNAPSHOT_STALE', `pool snapshot age ${asOfSec - poolObs}s exceeds maxSampleAgeSeconds=${policy.sources.maxSampleAgeSeconds}`);
          }
        }
        let reservesOk = true;
        if (pool.reserveA9Raw === undefined || pool.reserveGramNano === undefined) {
          add('POOL_RESERVES_INVALID', 'pool snapshot is missing reserveA9Raw/reserveGramNano');
          reservesOk = false;
        } else {
          try {
            const a9 = BigInt(pool.reserveA9Raw);
            const gram = BigInt(pool.reserveGramNano);
            if (a9 <= 0n || gram <= 0n) {
              add('POOL_RESERVES_INVALID', `pool reserves must be positive (A9=${a9}, GRAM=${gram})`);
              reservesOk = false;
            }
          } catch {
            add('POOL_RESERVES_INVALID', 'pool reserves are not valid integers');
            reservesOk = false;
          }
        }
        if (reservesOk && poolObs !== null && market.primary && market.primaryGram) {
          const latestPrimaryPrice = market.primary.hours[market.primary.hours.length - 1].priceUsdE8;
          try {
            depth = computePoolDepth({
              reserveA9Raw: pool.reserveA9Raw,
              reserveGramNano: pool.reserveGramNano,
              a9UsdE8: latestPrimaryPrice,
              gramUsdE8: market.primaryGram.gramUsdE8,
              policy,
            });
            if (!depth.checks.minReserveA9) add('POOL_A9_RESERVE_BELOW_MINIMUM', `pool A9 reserve ${depth.reserveA9Raw} is below minPoolA9Raw=${policy.depth.minPoolA9Raw}`, { reserveA9Raw: depth.reserveA9Raw, minPoolA9Raw: policy.depth.minPoolA9Raw });
            if (!depth.checks.minReserveGram) add('POOL_GRAM_RESERVE_BELOW_MINIMUM', `pool GRAM reserve ${depth.reserveGramNano} is below minPoolGramNano=${policy.depth.minPoolGramNano}`, { reserveGramNano: depth.reserveGramNano, minPoolGramNano: policy.depth.minPoolGramNano });
            if (!depth.checks.minA9SideUsd) add('POOL_DEPTH_TOO_LOW', `pool A9 side value ${depth.a9SideUsdE8} E8 USD is below minSideUsdE8=${policy.depth.minSideUsdE8}`, { side: 'A9', a9SideUsdE8: depth.a9SideUsdE8, minSideUsdE8: policy.depth.minSideUsdE8 });
            if (!depth.checks.minGramSideUsd) add('POOL_DEPTH_TOO_LOW', `pool GRAM side value ${depth.gramSideUsdE8} E8 USD is below minSideUsdE8=${policy.depth.minSideUsdE8}`, { side: 'GRAM', gramSideUsdE8: depth.gramSideUsdE8, minSideUsdE8: policy.depth.minSideUsdE8 });
            if (!depth.checks.maxSlippage) add('POOL_SLIPPAGE_TOO_HIGH', `estimated slippage ${depth.referenceSell.slippageBps} bps for a ${policy.depth.referenceSellA9Raw}-raw A9 sell exceeds maxSlippageBps=${policy.depth.maxSlippageBps}`, depth.referenceSell);
            if (!depth.checks.maxPoolSpotGap) add('POOL_PRICE_DISAGREEMENT', `pool-implied A9 price ${depth.poolImpliedA9UsdE8} differs from latest primary hour price ${latestPrimaryPrice} by ${depth.poolSpotGapBps} bps (max ${policy.sources.maxPoolSpotGapBps})`, { poolImpliedA9UsdE8: depth.poolImpliedA9UsdE8, latestPrimaryPriceUsdE8: latestPrimaryPrice, poolSpotGapBps: depth.poolSpotGapBps, maxPoolSpotGapBps: policy.sources.maxPoolSpotGapBps });
          } catch (error) {
            add('POOL_DEPTH_UNVERIFIABLE', `pool depth calculation failed: ${error.message}`);
          }
        } else if (reservesOk && (!market.primary || !market.primaryGram)) {
          add('POOL_DEPTH_UNVERIFIABLE', 'pool depth cannot be valued without a valid primary A9 series and GRAM/USD rate');
        }
        poolInfo = {
          address: poolAddress,
          observedAtSec: poolObs,
          reserveA9Raw: pool.reserveA9Raw ?? null,
          reserveGramNano: pool.reserveGramNano ?? null,
          method: pool.method ?? null,
        };
      }
    }
  }

  // Candidate pricing and corridor checks
  let base = null;
  let target = null;
  let corridor = null;
  if (firstRound) {
    base = FIRST_ROUND_BASE_USD_E8;
    target = FIRST_ROUND_TARGET_USD_E8;
  } else if (market.primaryTwap !== null) {
    base = market.primaryTwap;
    target = (3n * base + 1n) / 2n;
  }
  if (base !== null && target !== null) {
    corridor = evaluateTargetCorridor({ basePriceUsdE8: base, targetPriceUsdE8: target });
    if (!corridor.inside) {
      add('TARGET_OUTSIDE_CONTRACT_CORRIDOR', `derived target ${target} is outside contract corridor [${corridor.minTargetUsdE8}, ${corridor.maxTargetUsdE8}] for base ${base}`, {
        basePriceUsdE8: base.toString(), targetPriceUsdE8: target.toString(), minTargetUsdE8: corridor.minTargetUsdE8, maxTargetUsdE8: corridor.maxTargetUsdE8,
      });
    }
    if (target > MAX_UINT128) add('TARGET_OVERFLOW', 'targetPriceUsdE8 exceeds uint128');
    if (evidence.requestedTargetUsdE8 !== undefined && evidence.requestedTargetUsdE8 !== null) {
      let requested = null;
      try {
        requested = bigIntFrom(evidence.requestedTargetUsdE8, 'requestedTargetUsdE8', { min: 1n, max: MAX_UINT128 });
      } catch {
        add('REQUESTED_TARGET_INVALID', 'evidence.requestedTargetUsdE8 is not a positive uint128');
      }
      if (requested !== null) {
        if (requested !== target) {
          add('REQUESTED_TARGET_MISMATCH', `requested target ${requested} differs from the rule-derived target ${target}`, {
            requestedTargetUsdE8: requested.toString(), ruleTargetUsdE8: target.toString(), firstRound,
          });
        }
        const requestedCorridor = evaluateTargetCorridor({ basePriceUsdE8: base, targetPriceUsdE8: requested });
        if (!requestedCorridor.inside) {
          add('TARGET_OUTSIDE_CONTRACT_CORRIDOR', `requested target ${requested} is outside contract corridor [${requestedCorridor.minTargetUsdE8}, ${requestedCorridor.maxTargetUsdE8}] for base ${base}`, {
            basePriceUsdE8: base.toString(), targetPriceUsdE8: requested.toString(),
            minTargetUsdE8: requestedCorridor.minTargetUsdE8, maxTargetUsdE8: requestedCorridor.maxTargetUsdE8,
          });
        }
      }
    }
  } else {
    add('PRICING_UNAVAILABLE', 'base/target price cannot be derived because the primary 24h TWAP is unavailable');
  }

  const twapInfo = market.primaryTwap !== null && market.primary ? {
    method: 'equal_hourly_buckets',
    sourceId: market.primary.id,
    bucketCount: expectedBuckets,
    bucketSeconds,
    windowSeconds,
    sumWeightedUsdE8: market.primary.sum.toString(),
    meanFloorUsdE8: market.primary.twap.toString(),
    rounding: 'floor',
  } : null;

  const calculation = {
    firstRound,
    pricingRule: firstRound ? 'first_round_fixed_base_116000_target_174000' : 'previous_settled_round_24h_twap_floor_x1.5_half_up',
    twap: twapInfo,
    basePriceUsdE8: base === null ? null : base.toString(),
    targetPriceUsdE8: target === null ? null : target.toString(),
    targetFormula: firstRound ? 'fixed_174000' : 'ceil(3*base/2) = floor((3*base+1)/2)',
    targetRounding: firstRound ? 'fixed' : 'half_up',
    corridor,
    budget: computedBudget,
    window: expectedWindow,
    pool: poolInfo,
    depth,
    requestedTargetUsdE8: evidence.requestedTargetUsdE8 === undefined || evidence.requestedTargetUsdE8 === null ? null : String(evidence.requestedTargetUsdE8),
    sources: {
      primarySourceId: market.primary?.id ?? null,
      primaryGramSourceId: market.primaryGram?.id ?? null,
      a9Candidates: market.a9.map((s) => s.id),
      gramCandidates: market.gram.map((s) => s.id),
    },
  };

  if (reasons.length > 0) {
    return finish({ evidenceHash, plan: null, calculation });
  }

  const queryId = queryIdFromEvidenceHash(evidenceHash);
  const plan = {
    roundId: nextRoundId,
    nextRoundId,
    firstRound,
    basePriceUsdE8: base.toString(),
    targetPriceUsdE8: target.toString(),
    twap24hUsdE8: base.toString(), // OpenRound msg.twap24hUsdE8 carries the base used on-chain
    corridor,
    pricing: {
      rule: firstRound ? 'first_round_fixed_base_116000_target_174000' : 'previous_settled_round_24h_twap_times_1.5',
      baseSource: firstRound ? 'fixed_first_round_rule' : 'primary_24h_twap_floor',
      targetFormula: firstRound ? 'fixed_174000' : 'ceil(3*base/2) = floor((3*base+1)/2)',
      targetRounding: firstRound ? 'fixed' : 'half_up',
      targetMultipleBps: (target * 10000n / base).toString(),
      twap: twapInfo ? { ...twapInfo, usedForPricing: !firstRound } : null,
    },
    window: expectedWindow,
    budget: computedBudget,
    timing: { ...policy.timing },
    openRound: {
      opcode: opcodeHex(OP.OPEN_ROUND),
      queryId,
      twap24hUsdE8: base.toString(),
      targetPriceUsdE8: target.toString(),
    },
    evidenceHash,
    expiresAtSec,
  };
  return finish({
    evidenceHash, plan, calculation,
    productionReady: evidence.exampleOnly === false && evidence.mode === 'live-readonly',
    authorized: false,
  });
}

// ---------------------------------------------------------------------------
// Settlement precheck (optional read-only guidance; never settles or aborts)
// ---------------------------------------------------------------------------

function collectObservationSeries(sources) {
  const list = [];
  if (!Array.isArray(sources)) return list;
  const seenIds = new Set();
  for (const s of sources) {
    if (!isPlainObject(s) || typeof s.id !== 'string' || !s.id || !Array.isArray(s.hours)) continue;
    if (seenIds.has(s.id)) continue;
    const map = new Map();
    let ok = true;
    for (const row of s.hours) {
      let endSecRaw;
      let priceRaw;
      if (Array.isArray(row)) [endSecRaw, priceRaw] = row;
      else if (isPlainObject(row)) { endSecRaw = row.endSec; priceRaw = row.priceUsdE8; } else { ok = false; break; }
      try {
        const endSec = intFrom(endSecRaw, 'endSec', { min: 1, max: 0xffffffff });
        const price = bigIntFrom(priceRaw, 'priceUsdE8', { min: 1n, max: MAX_UINT128 });
        map.set(endSec, price);
      } catch { ok = false; break; }
    }
    if (ok && map.size > 0) {
      seenIds.add(s.id);
      list.push({ id: s.id, map });
    }
  }
  return list;
}

/**
 * Compute hourly observation buckets for an ACTIVE round:
 * [stakeCloseAt, stakeCloseAt + observationSeconds], each bucket end = stakeCloseAt + (i+1)*3600.
 * Requires primary + cross-check sources, per-hour gap <= maxSourceGapBps and pass/fail agreement.
 */
export function buildObservationFromSources({ roundId = null, round, policy: rawPolicy, sources }) {
  const policy = normalizePolicy(rawPolicy);
  const out = {
    status: 'INCOMPLETE',
    windowStartSec: null,
    windowEndSec: null,
    bucketSeconds: policy.twap.bucketSeconds,
    qualifiedCandles: null,
    passed: null,
    candleHash: null,
    disputedHours: [],
    reasons: [],
  };
  if (!isPlainObject(round) || round.status !== ROUND_STATUS.ACTIVE) {
    out.status = 'NOT_ACTIVE';
    out.reasons.push({ code: 'NO_ACTIVE_ROUND', message: 'no ACTIVE round to observe' });
    return out;
  }
  const observationSeconds = policy.timing.observationSeconds;
  const bucket = policy.twap.bucketSeconds;
  if (observationSeconds % bucket !== 0 || observationSeconds / bucket !== policy.timing.candleCount) {
    out.reasons.push({ code: 'OBSERVATION_TIMING_NOT_HOURLY', message: 'observationSeconds/candleCount are not aligned to hourly buckets; cannot count qualified candles from hourly sources' });
    return out;
  }
  if (!(round.stakeCloseAt > 0)) {
    out.reasons.push({ code: 'ROUND_TIMING_INVALID', message: 'round.stakeCloseAt is missing/zero' });
    return out;
  }
  const start = round.stakeCloseAt;
  const bucketCount = observationSeconds / bucket;
  const end = start + observationSeconds;
  out.windowStartSec = start;
  out.windowEndSec = end;
  const series = collectObservationSeries(sources);
  if (series.length < policy.sources.minIndependentSources) {
    out.reasons.push({
      code: 'OBSERVATION_SOURCES_MISSING',
      message: `need ${policy.sources.minIndependentSources} independent hourly sources covering the observation window, got ${series.length}`,
    });
    return out;
  }
  const primary = series[0];
  const others = series.slice(1);
  const target = BigInt(round.targetPriceUsdE8);
  const buckets = [];
  let qualified = 0;
  let complete = true;
  let disputed = false;
  for (let i = 0; i < bucketCount; i += 1) {
    const endSec = start + (i + 1) * bucket;
    const primaryPrice = primary.map.get(endSec);
    if (primaryPrice === undefined) {
      complete = false;
      out.reasons.push({ code: 'OBSERVATION_DATA_INCOMPLETE', message: `primary source ${primary.id} lacks observation hour ending ${endSec}` });
      continue;
    }
    let hourDisputed = false;
    const passes = primaryPrice >= target;
    for (const other of others) {
      const otherPrice = other.map.get(endSec);
      if (otherPrice === undefined) {
        complete = false;
        out.reasons.push({ code: 'OBSERVATION_DATA_INCOMPLETE', message: `source ${other.id} lacks observation hour ending ${endSec}` });
        hourDisputed = true;
        continue;
      }
      if (absBig(primaryPrice - otherPrice) * 10000n > primaryPrice * BigInt(policy.sources.maxSourceGapBps)) {
        hourDisputed = true;
        out.disputedHours.push({ endSec, kind: 'GAP', primaryPriceUsdE8: primaryPrice.toString(), otherPriceUsdE8: otherPrice.toString(), otherSourceId: other.id });
        out.reasons.push({ code: 'DISPUTED_HOUR', message: `hour ending ${endSec}: primary ${primary.id}=${primaryPrice} vs ${other.id}=${otherPrice} exceeds maxSourceGapBps=${policy.sources.maxSourceGapBps}`, endSec, kind: 'GAP' });
      }
      if ((otherPrice >= target) !== passes) {
        hourDisputed = true;
        out.disputedHours.push({ endSec, kind: 'PASS_FAIL', primaryPriceUsdE8: primaryPrice.toString(), otherPriceUsdE8: otherPrice.toString(), otherSourceId: other.id });
        out.reasons.push({ code: 'DISPUTED_HOUR', message: `hour ending ${endSec}: sources disagree whether price reached target ${target} (primary ${primaryPrice}, ${other.id} ${otherPrice}); pause settlement review`, endSec, kind: 'PASS_FAIL' });
      }
    }
    if (hourDisputed) disputed = true;
    buckets.push({ endSec, primaryPriceUsdE8: primaryPrice.toString(), passes, agreed: !hourDisputed });
    if (!hourDisputed && passes) qualified += 1;
  }
  if (!complete || disputed) {
    out.status = disputed ? 'DISPUTED' : 'INCOMPLETE';
    return out;
  }
  out.status = 'OK';
  out.qualifiedCandles = qualified;
  out.passed = qualified >= policy.timing.minQualifiedCandles;
  out.buckets = buckets;
  out.candleHash = '0x' + sha256Hex(canonicalJson({
    roundId,
    targetPriceUsdE8: String(round.targetPriceUsdE8),
    windowStartSec: start,
    windowEndSec: end,
    bucketSeconds: bucket,
    buckets,
  }));
  return out;
}

/**
 * Read-only SettleRound / AbortRound / EmergencyAbortRound / CancelEmptyRound guidance.
 * Uses contract timing: settle allowed at stakeCloseAt + observationSeconds when
 * pendingDeposits == 0; AbortRound (op=0) allowed at stakeCloseAt + observationSeconds +
 * abortTimeoutSeconds; EmergencyAbortRound only by roundOpener while now < stakeCloseAt;
 * CancelEmptyRound only by roundOpener when totalStakeRaw == 0. This function never sends.
 */
export function buildSettlementPrecheck({ roundId = null, round, asOfSec, policy: rawPolicy, sources = null }) {
  const policy = normalizePolicy(rawPolicy);
  const now = intFrom(asOfSec, 'asOfSec', { min: 1, max: 0xffffffff });
  const base = {
    schema: SETTLE_PRECHECK_SCHEMA,
    readOnly: true,
    authorized: false,
    manualReviewRequired: true,
    roundId,
    observation: null,
  };
  if (!isPlainObject(round) || round.status !== ROUND_STATUS.ACTIVE) {
    return {
      ...base,
      applicable: false,
      roundStatus: isPlainObject(round) ? round.status : null,
      asOfSec: now,
      canSubmitSettle: false,
      reasons: [{ code: 'NO_ACTIVE_ROUND', message: 'no ACTIVE round in snapshot; nothing to settle or abort' }],
      actions: {
        SettleRound: { eligible: false }, AbortRound: { eligible: false },
        EmergencyAbortRound: { eligible: false }, CancelEmptyRound: { eligible: false },
      },
      recommended: 'NONE',
      guidance: ['No ACTIVE round: settlement/abort actions are not applicable.'],
    };
  }
  const normalized = normalizeRoundView(round);
  const gate = evaluateSettleGate(normalized);
  const obsSec = policy.timing.observationSeconds;
  const observationEndSec = normalized.stakeCloseAt + obsSec;
  const abortEligibleAtSec = observationEndSec + policy.timing.abortTimeoutSeconds;
  const inLock = now < normalized.stakeCloseAt;
  const observationComplete = now >= observationEndSec;
  const abortTimedOut = now >= abortEligibleAtSec;

  let observation;
  if (sources === null || sources === undefined) {
    observation = {
      status: 'NOT_PROVIDED',
      windowStartSec: normalized.stakeCloseAt,
      windowEndSec: observationEndSec,
      bucketSeconds: policy.twap.bucketSeconds,
      qualifiedCandles: null,
      passed: null,
      candleHash: null,
      disputedHours: [],
      reasons: [{ code: 'OBSERVATION_DATA_REQUIRED', message: 'no market observation series supplied; operator must count qualified candles from reviewed hourly data (>= minQualifiedCandles passes)' }],
    };
  } else {
    observation = buildObservationFromSources({ roundId, round: normalized, policy, sources });
  }

  const settleReasons = [];
  if (!gate.canSettleOrAbort) {
    settleReasons.push({
      code: 'PENDING_DEPOSITS',
      message: `pendingDeposits=${normalized.pendingDeposits} blocks SettleRound/AbortRound with DepositPending(250); wait for ack/bounce or RetryDepositAck`,
      contractCode: gate.blockedBy?.code ?? ERRORS.DepositPending,
      pendingDeposits: normalized.pendingDeposits,
      retryAfter: gate.retryAfter,
    });
  }
  if (!observationComplete) {
    settleReasons.push({ code: 'TOO_EARLY', message: `asOfSec ${now} is before observation end ${observationEndSec}; SettleRound/AbortRound would fail TooEarly(208)` });
  }
  if (observation.status !== 'OK') {
    if (observation.status === 'NOT_PROVIDED' || observation.status === 'NOT_ACTIVE') {
      if (!settleReasons.some((r) => r.code === 'OBSERVATION_DATA_REQUIRED')) {
        settleReasons.push({ code: 'OBSERVATION_DATA_REQUIRED', message: 'market observation data not supplied; cannot verify qualifiedCandles' });
      }
    } else if (observation.status === 'DISPUTED') {
      settleReasons.push({ code: 'DISPUTED_HOUR', message: 'sources disagree on observation hours; pause and investigate before settlement', disputedHours: observation.disputedHours });
    } else {
      settleReasons.push({ code: 'OBSERVATION_DATA_INCOMPLETE', message: 'observation series is incomplete or not hourly-aligned; do not invent candle counts' });
    }
  }
  const canSubmitSettle = settleReasons.length === 0;
  const canAbort = gate.canSettleOrAbort && abortTimedOut;
  const canEmergency = gate.canSettleOrAbort && inLock;
  const canCancelEmpty = gate.canSettleOrAbort && BigInt(normalized.totalStakeRaw) === 0n;

  let recommended = 'WAIT';
  if (!gate.canSettleOrAbort) recommended = 'HANDLE_PENDING_DEPOSITS';
  else if (canSubmitSettle) recommended = 'SettleRound';
  else if (canAbort) recommended = 'AbortRound';
  else if (inLock && canCancelEmpty) recommended = 'CancelEmptyRound';
  else if (inLock) recommended = 'WAIT_OR_EMERGENCY_REVIEW';
  else recommended = 'WAIT';

  const guidance = [];
  if (!gate.canSettleOrAbort) guidance.push(`pendingDeposits=${normalized.pendingDeposits}: wait for deposit ack/bounce or use RetryDepositAck (>=0.05 GRAM; read get_pending_deposit first); do not retry SettleRound/AbortRound expecting success.`);
  if (observationComplete && canSubmitSettle) guidance.push(`Observation window complete and two sources agree: qualify count=${observation.qualifiedCandles}, passed=${observation.passed}; SettleRound(0x52540002) needs roundId=${roundId}, qualifiedCandles=${observation.qualifiedCandles}, candleHash=${observation.candleHash}; the contract stores the operator-supplied count/hash without re-checking market data, so human review is mandatory.`);
  if (observationComplete && !canSubmitSettle) guidance.push('Observation window ended but settle evidence is not verified (see reasons); do not fabricate qualifiedCandles/candleHash. Resolve source data/disputes first.');
  if (abortTimedOut) guidance.push(`Abort timeout reached at ${abortEligibleAtSec} (stakeCloseAt + observationSeconds + abortTimeoutSeconds) while round is still ACTIVE: after human review AbortRound (0x52540003, msg.body queryId) is contract-eligible once pendingDeposits==0; EmergencyAbortRound is NOT available after stakeCloseAt.`);
  else if (!observationComplete) guidance.push(`Wait: observation ends at ${observationEndSec}; abort timeout at ${abortEligibleAtSec}.`);
  if (inLock) guidance.push(`Lock period (now < stakeCloseAt=${normalized.stakeCloseAt}): EmergencyAbortRound (0x52540007) is only callable by roundOpener with pendingDeposits==0; discretionary emergency only, not automatic.`);
  if (BigInt(normalized.totalStakeRaw) === 0n && gate.canSettleOrAbort) guidance.push('Round has totalStakeRaw==0: roundOpener may CancelEmptyRound (0x52540006) instead of waiting for observation, or let the normal path complete.');
  guidance.push('This tool never sends SettleRound/AbortRound/EmergencyAbortRound/CancelEmptyRound and never signs; messages must be built and signed manually under the owner approval process.');

  return {
    ...base,
    applicable: true,
    roundStatus: normalized.status,
    asOfSec: now,
    pendingDeposits: normalized.pendingDeposits,
    targetPriceUsdE8: normalized.targetPriceUsdE8,
    stakeCloseAt: normalized.stakeCloseAt,
    settledAt: normalized.settledAt,
    timing: {
      stakeDurationSeconds: policy.timing.stakeDurationSeconds,
      observationSeconds: obsSec,
      abortTimeoutSeconds: policy.timing.abortTimeoutSeconds,
      observationEndSec,
      abortEligibleAtSec,
      inLock,
      observationComplete,
      abortTimedOut,
    },
    canSubmitSettle,
    reasons: settleReasons,
    observation: {
      status: observation.status,
      windowStartSec: observation.windowStartSec,
      windowEndSec: observation.windowEndSec,
      bucketSeconds: observation.bucketSeconds,
      qualifiedCandles: observation.qualifiedCandles,
      passed: observation.passed,
      candleHash: observation.candleHash,
      disputedHours: observation.disputedHours,
      reasons: observation.reasons,
      ...(observation.buckets ? { buckets: observation.buckets } : {}),
    },
    actions: {
      SettleRound: {
        eligible: canSubmitSettle,
        opcode: opcodeHex(OP.SETTLE_ROUND),
        senderRole: 'keeper_or_roundOpener',
        minValueNano: AMOUNTS_NANO.MIN_SETTLE_VALUE.toString(),
        requires: ['pendingDeposits==0', `now>=stakeCloseAt+observationSeconds (${observationEndSec})`, 'human-verified qualifiedCandles/candleHash'],
        suggested: observation.status === 'OK' ? {
          roundId, queryId: null, roundIdField: roundId,
          qualifiedCandles: observation.qualifiedCandles,
          passed: observation.passed,
          candleHash: observation.candleHash,
        } : null,
        note: 'Guide only; tool does not encode/sign/send SettleRound. Contract does not verify market candles.',
      },
      AbortRound: {
        eligible: canAbort,
        opcode: opcodeHex(OP.ABORT_ROUND),
        senderRole: 'any sender for op=0 AbortRound (contract op==0 skips role check); owner decision required',
        minValueNano: AMOUNTS_NANO.MIN_SETTLE_VALUE.toString(),
        requires: ['pendingDeposits==0', `now>=stakeCloseAt+observationSeconds+abortTimeoutSeconds (${abortEligibleAtSec})`, 'round still ACTIVE'],
        note: 'Timeout escape hatch only; tool does not send. Prefer settle when verified candle evidence exists.',
      },
      EmergencyAbortRound: {
        eligible: canEmergency,
        opcode: opcodeHex(OP.EMERGENCY_ABORT_ROUND),
        senderRole: 'roundOpener',
        requires: ['pendingDeposits==0', `now<stakeCloseAt (${normalized.stakeCloseAt})`, 'round still ACTIVE'],
        note: 'Only during lock period and only by roundOpener; never available after stakeCloseAt (LockClosed 225). Not automatic.',
      },
      CancelEmptyRound: {
        eligible: canCancelEmpty,
        opcode: opcodeHex(OP.CANCEL_EMPTY_ROUND),
        senderRole: 'roundOpener',
        requires: ['pendingDeposits==0', 'totalStakeRaw==0', 'round still ACTIVE'],
        note: 'Empty-round cancellation; does not require timeout; tool does not send.',
      },
    },
    recommended,
    guidance,
  };
}

function computeSettlementPrecheck(evidence) {
  try {
    const chain = normalizeChainSnapshot(evidence.chain);
    const ps = chain.protocolState;
    if (ps.currentRoundId > 0 && chain.currentRound.status === ROUND_STATUS.ACTIVE) {
      return buildSettlementPrecheck({
        roundId: ps.currentRoundId,
        round: chain.currentRound,
        asOfSec: evidence.asOfSec,
        policy: evidence.policy,
        sources: evidence.sources,
      });
    }
    return buildSettlementPrecheck({
      roundId: ps.currentRoundId,
      round: chain.currentRound,
      asOfSec: evidence.asOfSec,
      policy: evidence.policy,
      sources: null,
    });
  } catch (error) {
    return {
      schema: SETTLE_PRECHECK_SCHEMA, readOnly: true, authorized: false, applicable: false,
      canSubmitSettle: false,
      reasons: [{ code: 'PRECHECK_UNAVAILABLE', message: error.message }],
      actions: {
        SettleRound: { eligible: false }, AbortRound: { eligible: false },
        EmergencyAbortRound: { eligible: false }, CancelEmptyRound: { eligible: false },
      },
      recommended: 'NONE', guidance: [],
    };
  }
}

// ---------------------------------------------------------------------------
// HTTP GET adapters (read-only market data; no transactions)
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function priceDecimalToE8(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) fail('SOURCE_BAD_DATA', `${label}: invalid price number`);
    const scaled = Math.round(value * 1e8);
    if (!Number.isSafeInteger(scaled) || scaled <= 0) fail('SOURCE_BAD_DATA', `${label}: price out of E8 range`);
    return BigInt(scaled);
  }
  if (typeof value !== 'string') fail('SOURCE_BAD_DATA', `${label}: price must be a decimal string/number`);
  const s = value.trim();
  if (!/^(0|[1-9]\d*)(\.\d+)?$/.test(s)) fail('SOURCE_BAD_DATA', `${label}: invalid decimal "${value}"`);
  const [whole, fracRaw = ''] = s.split('.');
  if (fracRaw.length > 8) {
    const keep = fracRaw.slice(0, 8);
    const nextDigit = Number(fracRaw[8]);
    let scaled = BigInt(whole) * 100_000_000n + BigInt(keep || '0');
    if (nextDigit >= 5) scaled += 1n;
    if (scaled <= 0n) fail('SOURCE_BAD_DATA', `${label}: price rounds to zero`);
    return scaled;
  }
  const frac = fracRaw.padEnd(8, '0');
  const scaled = BigInt(whole) * 100_000_000n + BigInt(frac || '0');
  if (scaled <= 0n) fail('SOURCE_BAD_DATA', `${label}: price must be positive`);
  return scaled;
}

function e8IntegerPrice(value, label) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) fail('SOURCE_BAD_DATA', `${label}: priceUsdE8 must be a positive integer`);
    return BigInt(value);
  }
  if (typeof value === 'string' && /^[1-9]\d{0,38}$/.test(value.trim())) return BigInt(value.trim());
  fail('SOURCE_BAD_DATA', `${label}: priceUsdE8 must be a positive decimal integer string`);
}

function parseHourList(rows, priceParser, label) {
  if (!Array.isArray(rows)) fail('SOURCE_BAD_DATA', `${label}: hours/data must be an array`);
  return rows.map((row, i) => {
    let endRaw;
    let priceRaw;
    if (Array.isArray(row)) {
      if (row.length < 2) fail('SOURCE_BAD_DATA', `${label}[${i}]: expected [endSec, price]`);
      [endRaw, priceRaw] = row;
    } else if (isPlainObject(row)) {
      endRaw = row.endSec ?? row.endTimeSec;
      priceRaw = row.priceUsdE8 ?? row.priceUsd ?? row.price;
    } else fail('SOURCE_BAD_DATA', `${label}[${i}]: invalid row`);
    let endSec;
    try { endSec = intFrom(endRaw, `${label}[${i}].endSec`, { min: 1, max: 0xffffffff }); } catch { fail('SOURCE_BAD_DATA', `${label}[${i}]: invalid endSec`); }
    let price;
    if (priceParser === 'generic') {
      // Generic adapter convention: integer strings/numbers are already USD E8; decimal
      // strings containing a fractional part are USD prices converted to E8.
      if (typeof priceRaw === 'string' && priceRaw.includes('.')) price = priceDecimalToE8(priceRaw, `${label}[${i}]`);
      else price = e8IntegerPrice(priceRaw, `${label}[${i}]`);
    } else if (priceParser === 'decimal') {
      price = priceDecimalToE8(priceRaw, `${label}[${i}]`);
    } else {
      price = e8IntegerPrice(priceRaw, `${label}[${i}]`);
    }
    return { endSec, priceUsdE8: price.toString() };
  });
}

function expectedBucketEnds(window) {
  const ends = [];
  for (let i = 0; i < window.expectedBuckets; i += 1) ends.push(window.windowStartSec + (i + 1) * window.bucketSeconds);
  return ends;
}

/** Resample timestamped points [[ms, price], ...] into window-aligned hourly buckets (time-weighted). */
export function resamplePointsToHourly(points, window) {
  if (!Array.isArray(points) || points.length === 0) fail('SOURCE_BAD_DATA', 'prices/points array is empty');
  const parsed = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (!Array.isArray(p) || p.length < 2) fail('SOURCE_BAD_DATA', `point[${i}] must be [timestampMs, price]`);
    let ms;
    if (typeof p[0] === 'number' && Number.isFinite(p[0])) ms = p[0];
    else if (typeof p[0] === 'string' && /^\d+$/.test(p[0])) ms = Number(p[0]);
    else fail('SOURCE_BAD_DATA', `point[${i}].timestamp invalid`);
    const tSec = Math.floor(ms / 1000);
    parsed.push({ tSec, priceE8: priceDecimalToE8(p[1], `point[${i}].price`) });
  }
  parsed.sort((a, b) => a.tSec - b.tSec);
  const ends = expectedBucketEnds(window);
  const hours = [];
  for (const endSec of ends) {
    const bStart = endSec - window.bucketSeconds;
    const inBucket = parsed.filter((p) => p.tSec >= bStart && p.tSec < endSec);
    if (inBucket.length === 0) fail('SOURCE_BAD_DATA', `no price points inside bucket ending ${endSec}`);
    let weighted = 0n;
    let weightSum = 0n;
    for (let j = 0; j < inBucket.length; j += 1) {
      const cur = inBucket[j];
      const nextT = j + 1 < inBucket.length ? inBucket[j + 1].tSec : endSec;
      const weight = BigInt(Math.max(0, nextT - cur.tSec));
      if (weight <= 0n) continue;
      weighted += cur.priceE8 * weight;
      weightSum += weight;
    }
    if (weightSum <= 0n) fail('SOURCE_BAD_DATA', `bucket ending ${endSec} has zero total weight`);
    const price = weighted / weightSum;
    if (price <= 0n) fail('SOURCE_BAD_DATA', `bucket ending ${endSec} TWAP rounds to zero`);
    hours.push({ endSec, priceUsdE8: price.toString() });
  }
  return hours;
}

/** Parse a provider JSON payload into normalised hours/gram fields. */
export function parseSourcePayload({ def, json, window }) {
  const parser = def.parser;
  const label = `source ${def.id}`;
  if (parser !== 'binance-klines' && !isPlainObject(json)) fail('SOURCE_BAD_DATA', 'response JSON must be an object');
  if (parser === 'generic-hourly' || parser === 'generic-gram-usd') {
    let hours;
    if (parser === 'generic-hourly' && def.data !== 'gram') {
      const rows = json.hours ?? json.data;
      if (rows === undefined) fail('SOURCE_BAD_DATA', `${label}: payload must contain hours or data`);
      hours = parseHourList(rows, 'generic', label);
    }
    let gramUsdE8;
    if (parser === 'generic-gram-usd' || (parser === 'generic-hourly' && json.gramUsdE8 !== undefined)) {
      if (json.gramUsdE8 === undefined) fail('SOURCE_BAD_DATA', `${label}: payload must contain gramUsdE8`);
      gramUsdE8 = typeof json.gramUsdE8 === 'number'
        ? priceDecimalToE8(json.gramUsdE8, `${label}.gramUsdE8`).toString()
        : (typeof json.gramUsdE8 === 'string' && /^\d+(\.\d+)?$/.test(json.gramUsdE8.trim()) && json.gramUsdE8.includes('.')
          ? priceDecimalToE8(json.gramUsdE8, `${label}.gramUsdE8`).toString()
          : e8IntegerPrice(json.gramUsdE8, `${label}.gramUsdE8`).toString());
      if (gramUsdE8 === '0') fail('SOURCE_BAD_DATA', `${label}.gramUsdE8 must be positive`);
    }
    if (parser === 'generic-hourly' && def.data !== 'gram' && hours === undefined) fail('SOURCE_BAD_DATA', `${label}: hours missing`);
    const out = { priceBasis: 'provider_hourly' };
    if (hours !== undefined && def.data !== 'gram') out.hours = hours;
    if (gramUsdE8 !== undefined) out.gramUsdE8 = gramUsdE8;
    if (json.generatedAtSec !== undefined) out.generatedAtSec = json.generatedAtSec;
    return out;
  }
  if (parser === 'binance-klines') {
    if (!Array.isArray(json)) fail('SOURCE_BAD_DATA', `${label}: Binance klines payload must be an array`);
    const rows = json.map((k, i) => {
      if (!Array.isArray(k) || k.length < 7) fail('SOURCE_BAD_DATA', `${label}: kline[${i}] malformed`);
      const openMs = Number(k[0]);
      if (!Number.isFinite(openMs) || openMs <= 0) fail('SOURCE_BAD_DATA', `${label}: kline[${i}] openTime invalid`);
      const endSec = Math.round((openMs + window.bucketSeconds * 1000) / 1000);
      return { endSec, priceUsdE8: priceDecimalToE8(k[4], `${label}: kline[${i}].close`).toString() };
    }).sort((a, b) => a.endSec - b.endSec);
    return { hours: rows, priceBasis: 'hour_close' };
  }
  if (parser === 'okx-candles') {
    if (!Array.isArray(json.data)) fail('SOURCE_BAD_DATA', `${label}: OKX payload must contain data[]`);
    const rows = json.data.map((k, i) => {
      if (!Array.isArray(k) || k.length < 5) fail('SOURCE_BAD_DATA', `${label}: candle[${i}] malformed`);
      const openMs = Number(k[0]);
      if (!Number.isFinite(openMs) || openMs <= 0) fail('SOURCE_BAD_DATA', `${label}: candle[${i}] open timestamp invalid`);
      const endSec = Math.round(openMs / 1000) + window.bucketSeconds;
      return { endSec, priceUsdE8: priceDecimalToE8(k[4], `${label}: candle[${i}].close`).toString() };
    }).sort((a, b) => a.endSec - b.endSec);
    return { hours: rows, priceBasis: 'hour_close' };
  }
  if (parser === 'coingecko-market-chart') {
    if (!Array.isArray(json.prices)) fail('SOURCE_BAD_DATA', `${label}: CoinGecko payload must contain prices[]`);
    return { hours: resamplePointsToHourly(json.prices, window), priceBasis: 'hour_twap_from_points' };
  }
  fail('SOURCE_BAD_DATA', `${label}: unsupported parser ${parser}`);
}

function expandTemplate(text, window, asOfSec) {
  return String(text)
    .replaceAll('{windowStartSec}', String(window.windowStartSec))
    .replaceAll('{windowEndSec}', String(window.windowEndSec))
    .replaceAll('{bucketSeconds}', String(window.bucketSeconds))
    .replaceAll('{expectedBuckets}', String(window.expectedBuckets))
    .replaceAll('{asOfSec}', String(asOfSec));
}

function buildHttpRequest(def, window, asOfSec) {
  const params = new URLSearchParams();
  let url = def.url;
  if (def.parser === 'generic-hourly' || def.parser === 'generic-gram-usd') {
    url = expandTemplate(url, window, asOfSec);
    for (const [k, v] of Object.entries(def.query || {})) params.set(k, expandTemplate(v, window, asOfSec));
  } else if (def.parser === 'binance-klines') {
    params.set('symbol', def.symbol);
    params.set('interval', '1h');
    params.set('startTime', String(window.windowStartSec * 1000));
    params.set('endTime', String(window.windowEndSec * 1000 - 1));
    params.set('limit', '100');
  } else if (def.parser === 'okx-candles') {
    params.set('instId', def.symbol);
    params.set('bar', '1H');
    params.set('after', String(window.windowEndSec * 1000));
    params.set('before', String(window.windowStartSec * 1000));
    params.set('limit', '100');
  } else if (def.parser === 'coingecko-market-chart') {
    params.set('vs_currency', 'usd');
    params.set('from', String(window.windowStartSec));
    params.set('to', String(window.windowEndSec));
  }
  const qs = params.toString();
  if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  return url;
}

function originOf(url) {
  const u = new URL(url);
  return u.origin + u.pathname;
}

/**
 * GET a JSON document with bounded timeout and limited retries. Only HTTP GET is issued;
 * no other method can be selected by an adapter definition. Retries: network/timeout/429/5xx
 * up to `retries`; other 4xx fail immediately. Timeouts abort the request via AbortController
 * and also race the fetch promise so a hanging fake/transport cannot block forever.
 */
export async function fetchJsonGet({ url, fetchImpl = globalThis.fetch, timeoutMs = 8000, retries = 1, headers = {}, retryDelayMs = 50 }) {
  if (typeof fetchImpl !== 'function') fail('SOURCE_FETCH_FAILED', 'no fetch implementation available');
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await sleep(retryDelayMs * attempt);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer = null;
    const timeoutPromise = new Promise((_, rejectTimeout) => {
      timer = setTimeout(() => {
        try { controller?.abort(); } catch { /* ignore */ }
        rejectTimeout(new MarketOracleError('SOURCE_TIMEOUT', `GET ${url} timed out after ${timeoutMs}ms (attempt ${attempt + 1})`));
      }, timeoutMs);
    });
    try {
      const response = await Promise.race([
        Promise.resolve().then(() => fetchImpl(url, {
          method: 'GET',
          headers: { accept: 'application/json', ...headers },
          ...(controller ? { signal: controller.signal } : {}),
        })),
        timeoutPromise,
      ]);
      if (!response || typeof response.status !== 'number') {
        throw new MarketOracleError('SOURCE_FETCH_FAILED', `GET ${url} returned no HTTP response`);
      }
      if (response.status === 429 || response.status >= 500) {
        lastError = new MarketOracleError('SOURCE_HTTP_ERROR', `GET ${url} returned HTTP ${response.status} (attempt ${attempt + 1})`);
        if (attempt < retries) continue;
        throw lastError;
      }
      if (!response.ok) {
        throw new MarketOracleError('SOURCE_HTTP_ERROR', `GET ${url} returned HTTP ${response.status}`);
      }
      let json;
      try {
        json = await Promise.race([response.json(), timeoutPromise]);
      } catch (error) {
        if (error instanceof MarketOracleError) throw error;
        lastError = new MarketOracleError('SOURCE_BAD_JSON', `GET ${url} returned invalid JSON: ${error?.message || error}`);
        if (attempt < retries) continue;
        throw lastError;
      }
      if (json === null || typeof json !== 'object') {
        lastError = new MarketOracleError('SOURCE_BAD_JSON', `GET ${url} returned non-object JSON`);
        if (attempt < retries) continue;
        throw lastError;
      }
      return json;
    } catch (error) {
      if (error instanceof MarketOracleError) {
        if (error.code === 'SOURCE_TIMEOUT' || error.code === 'SOURCE_FETCH_FAILED') {
          lastError = error;
          if (attempt < retries) continue;
          throw error;
        }
        throw error;
      }
      lastError = new MarketOracleError(
        error?.name === 'AbortError' ? 'SOURCE_TIMEOUT' : 'SOURCE_FETCH_FAILED',
        `GET ${url} failed: ${error?.message || error}`,
      );
      if (attempt < retries) continue;
      throw lastError;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  throw lastError || new MarketOracleError('SOURCE_FETCH_FAILED', `GET ${url} failed`);
}

/**
 * Collect all configured HTTP market adapters (GET only) for a resolved window.
 * Returns { sources, sourceErrors }; one failing source never blocks collecting the others.
 */
export async function collectHttpSources({
  config: rawConfig, window, asOfSec, fetchImpl = globalThis.fetch, env = process.env,
  nowSec = () => Math.floor(Date.now() / 1000),
}) {
  const rawConfigObj = isPlainObject(rawConfig) && rawConfig.schema === CONFIG_SCHEMA ? rawConfig : null;
  if (!rawConfigObj) fail('CONFIG_INVALID', 'collectHttpSources requires a config object');
  const config = normalizeConfig(rawConfig);
  const sources = [];
  const sourceErrors = [];
  if (!Array.isArray(config.sources) || config.sources.length === 0) return { sources, sourceErrors };
  for (const def of config.sources) {
    try {
      if (!window) throw new MarketOracleError('WINDOW_UNAVAILABLE', 'no TWAP window derived from chain state; market request skipped');
      const url = buildHttpRequest(def, window, asOfSec);
      const headers = { ...(def.headers || {}) };
      if (def.apiKeyEnv) {
        const key = env?.[def.apiKeyEnv];
        if (key) headers[def.apiKeyHeader] = String(key);
      }
      const json = await fetchJsonGet({ url, fetchImpl, timeoutMs: def.timeoutMs, retries: def.retries, headers });
      const fetchedAtSec = intFrom(nowSec(), 'nowSec', { min: 1, max: 0xffffffff });
      const parsed = parseSourcePayload({ def, json, window });
      if (parsed.hours === undefined && parsed.gramUsdE8 === undefined) {
        throw new MarketOracleError('SOURCE_BAD_DATA', `source ${def.id} produced neither hours nor gramUsdE8`);
      }
      const entry = {
        id: def.id,
        provider: def.provider,
        kind: 'http-json',
        origin: originOf(url),
        generatedAtSec: parsed.generatedAtSec !== undefined ? intFrom(parsed.generatedAtSec, `source ${def.id}.generatedAtSec`, { min: 1, max: 0xffffffff }) : fetchedAtSec,
        fetchedAtSec,
        priceBasis: parsed.priceBasis ?? 'provider',
        rawDigest: 'sha256:' + sha256Hex(canonicalJson(json)),
      };
      if (parsed.hours !== undefined) entry.hours = parsed.hours.map((h) => ({ endSec: h.endSec, priceUsdE8: h.priceUsdE8 }));
      if (parsed.gramUsdE8 !== undefined) entry.gramUsdE8 = parsed.gramUsdE8;
      sources.push(entry);
    } catch (error) {
      sourceErrors.push({
        id: def.id,
        code: error instanceof MarketOracleError ? error.code : 'SOURCE_FETCH_FAILED',
        message: error?.message || String(error),
      });
    }
  }
  return { sources, sourceErrors };
}

// ---------------------------------------------------------------------------
// Live read-only TonCenter chain reader
// ---------------------------------------------------------------------------

function normalizeBaseUrl(apiBase) {
  const base = String(apiBase).replace(/\/+$/, '');
  let parsed;
  try { parsed = new URL(base); } catch { fail('CONFIG_INVALID', `invalid apiBase ${apiBase}`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) fail('CONFIG_INVALID', 'apiBase must be http(s)');
  return base;
}

function deriveV3Base(apiBase) {
  const clean = apiBase.replace(/\/+$/, '');
  if (/\/api\/v3$/i.test(clean)) return clean;
  if (/\/api\/v2$/i.test(clean)) return clean.replace(/\/api\/v2$/i, '/api/v3');
  return `${clean}/v3`;
}

/**
 * Wrap fetch so the read-only chain reader can only issue GET requests to the configured
 * TonCenter base (v2/v3) and the single read-only get-method RPC POST /runGetMethod.
 * Any sendBoc / wallet / unknown-host / write-shaped request is refused before reaching fetch.
 */
export function createReadOnlyFetchGuard({ apiBase, fetchImpl = globalThis.fetch }) {
  const base = normalizeBaseUrl(apiBase);
  const v3 = deriveV3Base(base);
  const baseUrl = new URL(base);
  const v3Url = new URL(v3);
  const basePrefix = base + '/';
  const v3Prefix = v3 + '/';
  const basePathname = baseUrl.pathname.replace(/\/+$/, '');
  const v3Pathname = v3Url.pathname.replace(/\/+$/, '');
  const runGetPath = basePathname + '/runGetMethod';
  const allowedGetPaths = new Set(['/getMasterchainInfo', '/getAddressInformation', '/transactions', '/masterchainInfo']);
  return async function guardedFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : input?.url;
    if (typeof rawUrl !== 'string') fail('READ_ONLY_VIOLATION', 'refusing fetch without a URL');
    let u;
    try { u = new URL(rawUrl); } catch { fail('READ_ONLY_VIOLATION', `refusing malformed fetch URL ${rawUrl}`); }
    const inBase = u.origin === baseUrl.origin && (u.pathname === baseUrl.pathname || u.href.startsWith(basePrefix));
    const inV3 = u.origin === v3Url.origin && (u.pathname === v3Url.pathname || u.href.startsWith(v3Prefix));
    if (!inBase && !inV3) fail('READ_ONLY_VIOLATION', `refusing request outside configured TonCenter endpoints: ${u.origin}${u.pathname}`);
    const method = String(init?.method || 'GET').toUpperCase();
    const isRunGet = inBase && u.origin === baseUrl.origin && u.pathname === runGetPath;
    if (method === 'GET') {
      // GET is read-only; allow only known read endpoints on configured TonCenter bases.
      let rel = '';
      if (inBase) rel = basePathname ? (u.pathname.startsWith(basePathname + '/') ? u.pathname.slice(basePathname.length) : '') : u.pathname;
      else if (inV3) rel = v3Pathname ? (u.pathname.startsWith(v3Pathname + '/') ? u.pathname.slice(v3Pathname.length) : '') : u.pathname;
      if (!rel.startsWith('/')) rel = '/' + rel;
      if (!allowedGetPaths.has(rel)) fail('READ_ONLY_VIOLATION', `refusing unexpected GET ${u.pathname}`);
    } else if (method === 'POST' && isRunGet) {
      // Read-only get-method RPC only.
    } else {
      fail('READ_ONLY_VIOLATION', `refusing ${method} ${u.pathname}: only GET read endpoints and read-only POST /runGetMethod are permitted`);
    }
    return fetchImpl(input, init);
  };
}

function readUnsignedStackSlot(item, label) {
  if (Array.isArray(item)) {
    if (item.length !== 2 || item[0] !== 'num' || typeof item[1] !== 'string') fail('POOL_PROBE_FAILED', `${label}: expected TVM num stack item`);
    const raw = item[1].trim();
    if (/^-/.test(raw)) fail('POOL_PROBE_FAILED', `${label}: negative reserve`);
    if (!/^(?:0[xX][0-9a-fA-F]{1,64}|0|[1-9]\d{0,77})$/.test(raw)) fail('POOL_PROBE_FAILED', `${label}: invalid uint stack item`);
    const n = BigInt(raw);
    if (n < 0n || n > MAX_UINT128) fail('POOL_PROBE_FAILED', `${label}: out of uint128 range`);
    return n;
  }
  if (typeof item === 'bigint' || typeof item === 'number' || typeof item === 'string') {
    try { return bigIntFrom(item, label, { min: 0n, max: MAX_UINT128 }); } catch { /* fallthrough */ }
  }
  fail('POOL_PROBE_FAILED', `${label}: missing/invalid reserve slot`);
}

function getterAddressByName(name) {
  if (name === 'get_protocol_state') return 'get_protocol_state';
  return name;
}

/** Default secret-free RPC client config from a normalised config. */
function rpcOptions(config, env, apiKey) {
  if (!config.rpc) fail('CONFIG_INCOMPLETE', 'config.rpc is required for live read-only chain access');
  const key = apiKey !== undefined ? apiKey : (config.rpc.apiKeyEnv ? (env?.[config.rpc.apiKeyEnv] || '') : '');
  return { rpc: config.rpc, apiKey: key };
}

/**
 * Create the live read-only chain reader. It reuses backend TonCenterClient and the v17.5
 * getter decoders; the transport guard forbids anything except GET read queries and
 * POST /runGetMethod. Never signs, sends, or touches wallets.
 */
export function createLiveChainReader({ config: rawConfig, fetchImpl = globalThis.fetch, env = process.env, nowSec = () => Math.floor(Date.now() / 1000), apiKey = undefined }) {
  const config = normalizeConfig(rawConfig);
  const { rpc, apiKey: key } = rpcOptions(config, env, apiKey);
  const guardedFetch = createReadOnlyFetchGuard({ apiBase: rpc.apiBase, fetchImpl });
  const tonCenter = new TonCenterClient({
    apiBase: rpc.apiBase,
    protocolVersion: V175_PROTOCOL_VERSION,
    testnet: config.network === 'testnet',
    apiKey: key,
    fetchImpl: guardedFetch,
    timeoutMs: rpc.timeoutMs,
    maxRetries: rpc.maxRetries,
    ...(rpc.minIntervalMs !== undefined ? { minIntervalMs: rpc.minIntervalMs } : {}),
  });
  const controller = config.contracts.roundController;
  const clock = () => intFrom(nowSec(), 'nowSec', { min: 1, max: 0xffffffff });

  async function getter(address, name, args = []) {
    let stack;
    try {
      stack = await tonCenter.runGetMethod(address, name, args);
    } catch (error) {
      throw new MarketOracleError('CHAIN_READ_FAILED', `TonCenter get-method ${name} on ${address} failed: ${error?.message || error}`, {
        getter: name, exitCode: error?.exitCode ?? null,
      });
    }
    try {
      return decodeGetterResult(getterAddressByName(name), stack);
    } catch (error) {
      throw new MarketOracleError('CHAIN_READ_FAILED', `getter ${name} decode failed: ${error?.message || error}`, { getter: name });
    }
  }

  async function readChainSnapshot() {
    let mc;
    try { mc = await tonCenter._request('/getMasterchainInfo', { method: 'GET' }); } catch (error) {
      throw new MarketOracleError('CHAIN_READ_FAILED', `getMasterchainInfo failed: ${error?.message || error}`);
    }
    const identity = TON_CHAIN_IDENTITIES[config.network];
    if (!mc?.ok || mc.result?.init?.workchain !== -1 || mc.result?.init?.root_hash !== identity?.initRootHash) {
      throw new MarketOracleError('CHAIN_IDENTITY_MISMATCH', `masterchain identity does not match ${config.network} (root_hash mismatch or error envelope)`);
    }
    let info;
    try {
      info = await tonCenter._request('/getAddressInformation?' + new URLSearchParams({ address: controller }), { method: 'GET' });
    } catch (error) {
      throw new MarketOracleError('CHAIN_READ_FAILED', `getAddressInformation(RoundController) failed: ${error?.message || error}`);
    }
    const observedAtSec = clock();
    const syncedAt = Number(info?.result?.sync_utime);
    if (!info?.ok || info.result?.state !== 'active' || info.result?.frozen_hash || info.result?.suspended) {
      throw new MarketOracleError('CHAIN_ACCOUNT_INVALID', 'RoundController is not an active, unfrozen, unsuspended account');
    }
    if (!Number.isSafeInteger(syncedAt) || observedAtSec - syncedAt > 60 || syncedAt > observedAtSec + 5) {
      throw new MarketOracleError('CHAIN_ACCOUNT_STALE', `RoundController account sync_utime=${info?.result?.sync_utime} is stale/unverified relative to now=${observedAtSec}`);
    }
    const [protocolState, poolSchedule, rewardPoolBudgetDecoded, governanceConfig] = await Promise.all([
      getter(controller, 'get_protocol_state'),
      getter(controller, 'get_pool_schedule'),
      getter(controller, 'get_reward_pool_budget'),
      getter(controller, 'get_governance_config'),
    ]);
    const rewardPoolBudget = {
      rewardFundedRaw: rewardPoolBudgetDecoded.rewardFundedRaw,
      teamFundedRaw: rewardPoolBudgetDecoded.teamFundedRaw,
      baseRaw: rewardPoolBudgetDecoded.baseRaw,
      carryRaw: rewardPoolBudgetDecoded.budgetCarryRaw ?? rewardPoolBudgetDecoded.carryRaw,
    };
    const currentRoundId = Number(protocolState.currentRoundId);
    const currentRound = await getter(controller, 'get_round', [['num', String(currentRoundId)]]);
    const raw = {
      block: {
        seqno: Number.isSafeInteger(Number(mc.result?.last?.seqno)) ? Number(mc.result.last.seqno) : null,
        rootHash: typeof mc.result?.init?.root_hash === 'string' ? mc.result.init.root_hash : null,
      },
      protocolState,
      poolSchedule,
      rewardPoolBudget,
      currentRound,
      governanceConfig,
    };
    return normalizeChainSnapshot(raw, { observedAtSec });
  }

  async function readRound(roundId) {
    const id = intFrom(roundId, 'roundId', { min: 0, max: 0xffffffff });
    return normalizeRoundView(await getter(controller, 'get_round', [['num', String(id)]]));
  }

  async function readPoolSnapshot() {
    const observedAtSec = clock();
    const poolAddress = config.contracts.poolAddress;
    if (!poolAddress) {
      return normalizePoolSnapshot({ configured: false, address: null, deployed: false, observedAtSec, note: 'POOL_NOT_CONFIGURED' }, {});
    }
    let info;
    try {
      info = await tonCenter._request('/getAddressInformation?' + new URLSearchParams({ address: poolAddress }), { method: 'GET' });
    } catch (error) {
      return normalizePoolSnapshot({ configured: true, address: poolAddress, deployed: false, observedAtSec, error: 'POOL_ACCOUNT_LOOKUP_FAILED' }, {});
    }
    if (!info?.ok || info.result?.state !== 'active' || info.result?.frozen_hash || info.result?.suspended) {
      return normalizePoolSnapshot({
        configured: true, address: poolAddress, deployed: false, observedAtSec,
        accountState: typeof info?.result?.state === 'string' ? info.result.state : 'unknown',
        error: info?.ok ? undefined : 'POOL_ACCOUNT_LOOKUP_FAILED',
      }, {});
    }
    const g = config.pool.getter;
    let stack;
    try {
      stack = await tonCenter.runGetMethod(poolAddress, g.method);
    } catch (error) {
      return normalizePoolSnapshot({
        configured: true, address: poolAddress, deployed: true, observedAtSec, method: g.method,
        probeFailed: true, probeError: error?.message || String(error),
      }, {});
    }
    try {
      const reserveA9Raw = readUnsignedStackSlot(stack?.[g.a9Slot], `pool.${g.method}[${g.a9Slot}]`);
      const reserveGramNano = readUnsignedStackSlot(stack?.[g.gramSlot], `pool.${g.method}[${g.gramSlot}]`);
      return normalizePoolSnapshot({
        configured: true, address: poolAddress, deployed: true, observedAtSec, method: g.method,
        reserveA9Raw: reserveA9Raw.toString(), reserveGramNano: reserveGramNano.toString(),
      }, {});
    } catch (error) {
      return normalizePoolSnapshot({
        configured: true, address: poolAddress, deployed: true, observedAtSec, method: g.method,
        probeFailed: true, probeError: error?.message || String(error),
      }, {});
    }
  }

  async function lookupTransaction(txHash) {
    const hash = normalizeHexHash(txHash);
    if (!hash) fail('TX_HASH_INVALID', 'tx hash must be a 32-byte hex value');
    let body;
    try {
      body = await tonCenter._requestV3('/transactions?' + new URLSearchParams({ account: controller, hash, limit: '2' }));
    } catch (error) {
      throw new MarketOracleError('TX_LOOKUP_FAILED', `TonCenter v3 transaction lookup failed: ${error?.message || error}`);
    }
    if (!body || body.ok === false || body.success === false || body.error || Number(body.code) >= 400
        || (Array.isArray(body.errors) && body.errors.length)) {
      throw new MarketOracleError('TX_LOOKUP_FAILED', 'TonCenter v3 returned an error envelope for transaction lookup');
    }
    if (!Array.isArray(body.transactions)) throw new MarketOracleError('TX_LOOKUP_FAILED', 'TonCenter v3 response has no transactions array');
    const matches = body.transactions.filter((tx) => normalizeHexHash(tx?.hash) === hash);
    if (matches.length === 0) return null;
    if (matches.length > 1) throw new MarketOracleError('TX_LOOKUP_AMBIGUOUS', 'multiple indexed transactions share the requested hash');
    return matches[0];
  }

  return Object.freeze({
    readOnly: true,
    readChainSnapshot,
    readPoolSnapshot,
    readRound,
    lookupTransaction,
  });
}

// ---------------------------------------------------------------------------
// Preview assembly (fixture and live)
// ---------------------------------------------------------------------------

function finalizePreview(evidence, meta = {}) {
  const decision = decideOpenRound(evidence);
  const settlementPrecheck = computeSettlementPrecheck(evidence);
  const evidenceHash = evidenceDigest(evidence);
  if (decision.evidenceHash !== evidenceHash) fail('EVIDENCE_HASH_MISMATCH', 'internal evidence hash mismatch');
  const exampleOnly = evidence.exampleOnly === true;
  const preview = {
    schema: PREVIEW_SCHEMA,
    mode: evidence.mode,
    exampleOnly,
    productionReady: decision.productionReady === true,
    readOnly: true,
    authorized: false,
    manualReviewRequired: true,
    generatedBy: 'operations/open-round.mjs',
    asOfSec: evidence.asOfSec,
    expiresAtSec: evidence.expiresAtSec,
    network: evidence.network,
    contracts: evidence.contracts,
    evidenceHash,
    previewHash: null,
    decision,
    plan: decision.plan,
    calculation: decision.calculation,
    settlementPrecheck,
    evidence,
    transport: meta.transport ?? {
      mode: evidence.mode,
      marketFetch: exampleOnly ? 'none' : 'GET',
      chainRpc: exampleOnly ? 'none' : 'TonCenter v2 read-only getters (GET + POST /runGetMethod)',
      readOnly: true,
      externalNetworkCalls: exampleOnly ? 0 : null,
    },
    warnings: [
      ...(exampleOnly ? ['ISOLATED_FIXTURE_SAMPLE: not production market/pool data; no network was used'] : ['LIVE_READ_ONLY: real GET/getter reads only; tool never signs, sends, swaps or broadcasts']),
      ...(decision.allowed ? [] : ['OPEN_ROUND_BLOCKED: see decision.reasons; do not open manually against this evidence']),
      'MANUAL_REVIEW_REQUIRED: tool output is a pre-calculation / proposal aid, never an authorization',
    ],
  };
  preview.previewHash = previewDigest(preview);
  return preview;
}

/**
 * Offline fixture preview. Performs zero network I/O: all market/chain/pool data comes from
 * the isolated, labeled fixture and the transport metadata records externalNetworkCalls=0.
 */
export function previewFromFixture(fixture) {
  const f = normalizeFixture(fixture);
  const window = resolveTwapWindow({ policy: f.config.policy, chain: f.chain, asOfSec: f.asOfSec });
  const evidence = buildEvidence({
    config: f.config,
    asOfSec: f.asOfSec,
    mode: f.mode,
    exampleOnly: true,
    chain: f.chain,
    sources: f.sources,
    sourceErrors: f.sourceErrors,
    pool: f.pool,
    window,
  });
  return finalizePreview(evidence, {
    transport: {
      mode: f.mode,
      fixture: true,
      marketFetch: 'none',
      chainRpc: 'none',
      readOnly: true,
      externalNetworkCalls: 0,
    },
  });
}

/**
 * Live read-only preview: reads chain via TonCenter getters, then fetches configured market
 * adapters with GET only, then reads the configured STON.fi pool reserves via getter.
 * config.exampleOnly must be false. No signing/sending/swapping exists on this path.
 */
export async function previewLive({
  config: rawConfig, fetchImpl = globalThis.fetch, env = process.env,
  nowSec = () => Math.floor(Date.now() / 1000), chainReader = null, apiKey = undefined,
}) {
  const config = normalizeConfig(rawConfig);
  if (config.exampleOnly !== false) {
    fail('EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE', 'config.exampleOnly=true cannot perform live network reads; use --example or --fixtures for isolated samples');
  }
  if (!config.rpc) fail('CONFIG_INCOMPLETE', 'config.rpc is required for live read-only chain access');
  const clock = () => intFrom(nowSec(), 'nowSec', { min: 1, max: 0xffffffff });
  const reader = chainReader || createLiveChainReader({ config, fetchImpl, env, nowSec: clock, apiKey });
  let chain;
  try {
    chain = await reader.readChainSnapshot();
  } catch (error) {
    if (error instanceof MarketOracleError) throw error;
    fail(error?.code || 'CHAIN_READ_FAILED', `live chain snapshot failed: ${error?.message || error}`);
  }
  chain = normalizeChainSnapshot(chain, { observedAtSec: chain?.observedAtSec ?? clock() });
  const anchorSec = clock();
  const window = resolveTwapWindow({ policy: config.policy, chain, asOfSec: anchorSec });
  let collected;
  if (window) {
    collected = await collectHttpSources({ config, window, asOfSec: anchorSec, fetchImpl, env, nowSec: clock });
  } else {
    collected = {
      sources: [],
      sourceErrors: config.sources.map((def) => ({ id: def.id, code: 'WINDOW_UNAVAILABLE', message: 'no TWAP window could be derived from chain state; market request skipped' })),
    };
  }
  let poolRaw;
  try {
    poolRaw = await reader.readPoolSnapshot();
  } catch (error) {
    poolRaw = {
      configured: config.contracts.poolAddress !== null,
      address: config.contracts.poolAddress,
      deployed: false,
      observedAtSec: clock(),
      ...(config.contracts.poolAddress !== null ? { probeFailed: true, probeError: String(error?.message || error) } : {}),
    };
  }
  const pool = normalizePoolSnapshot(poolRaw, { defaultObservedAtSec: clock() });
  const asOfSec = clock();
  const evidence = buildEvidence({
    config,
    asOfSec,
    mode: 'live-readonly',
    exampleOnly: false,
    chain,
    sources: collected.sources,
    sourceErrors: collected.sourceErrors,
    pool,
    window,
  });
  return finalizePreview(evidence, {
    transport: {
      mode: 'live-readonly',
      fixture: false,
      marketFetch: 'GET',
      chainRpc: 'TonCenter read-only: GET account/masterchain + POST /runGetMethod (getters only)',
      readOnly: true,
      externalNetworkCalls: null,
      marketSourcesCollected: collected.sources.length,
      marketSourcesConfigured: config.sources.length,
    },
  });
}

// ---------------------------------------------------------------------------
// OpenRound proposal package (unsigned; never signed or broadcast by this tool)
// ---------------------------------------------------------------------------

/** Encode an OpenRound body cell: opcode 0x52540001 | queryId uint64 | twap24hUsdE8 uint128 | targetPriceUsdE8 uint128. */
export async function buildOpenRoundBody({ queryId, twap24hUsdE8, targetPriceUsdE8 }) {
  const q = bigIntFrom(queryId, 'queryId', { min: 0n, max: (1n << 64n) - 1n });
  const twap = bigIntFrom(twap24hUsdE8, 'twap24hUsdE8', { min: 1n, max: MAX_UINT128 });
  const target = bigIntFrom(targetPriceUsdE8, 'targetPriceUsdE8', { min: 1n, max: MAX_UINT128 });
  const cell = encodeMessage('OpenRound', { queryId: q, twap24hUsdE8: twap, targetPriceUsdE8: target });
  const bodyBocBase64 = await serializeBoc(cell);
  const bocBytes = Buffer.from(bodyBocBase64, 'base64');
  return {
    name: 'OpenRound',
    opcode: opcodeHex(OP.OPEN_ROUND),
    queryId: q.toString(),
    twap24hUsdE8: twap.toString(),
    targetPriceUsdE8: target.toString(),
    bodyBits: cell.bits,
    bodyBocBase64,
    bodyBocSha256: sha256Hex(bocBytes),
    bodyCellHash: await cell.hashHex(),
    fields: {
      queryId: q.toString(),
      twap24hUsdE8: twap.toString(),
      targetPriceUsdE8: target.toString(),
    },
    note: 'Unsigned OpenRound message body only. The tool never signs, wraps for multisig, or broadcasts.',
  };
}

/**
 * Create a pending-approval proposal from an allowed, unexpired preview.
 * Binds preview/evidence/plan/body/chain snapshot/expiry/approver and stays unsigned.
 */
export async function createProposal({ preview, approver, nowSec }) {
  if (!isPlainObject(preview) || preview.schema !== PREVIEW_SCHEMA) fail('PREVIEW_INVALID', `preview.schema must be "${PREVIEW_SCHEMA}"`);
  const name = requireString(approver, 'approver', { maxLength: 120, pattern: /^[^\r\n\t]+$/ });
  const now = intFrom(nowSec, 'nowSec', { min: 1, max: 0xffffffff });
  const evidence = preview.evidence;
  let recomputedEvidenceHash;
  try { recomputedEvidenceHash = evidenceDigest(evidence); } catch (error) {
    fail('EVIDENCE_HASH_MISMATCH', `cannot recompute evidence hash: ${error.message}`);
  }
  if (preview.evidenceHash !== recomputedEvidenceHash) fail('EVIDENCE_HASH_MISMATCH', 'preview.evidenceHash does not match canonical evidence');
  if (preview.previewHash !== previewDigest(preview)) fail('PREVIEW_HASH_MISMATCH', 'preview.previewHash does not match preview contents');
  const decision = decideOpenRound(evidence);
  if (!decision.allowed) {
    fail('PREVIEW_NOT_ALLOWED', `cannot prepare a proposal: preview evidence is blocked (${decision.reasonCodes.join(', ')})`, { reasonCodes: decision.reasonCodes });
  }
  if (decision.evidenceHash !== preview.evidenceHash) fail('EVIDENCE_HASH_MISMATCH', 'decision evidence hash differs from preview');
  if (!deepEqualCanonical(decision.plan, preview.plan)) fail('PREVIEW_DECISION_MISMATCH', 'preview.plan differs from a fresh decision on the same evidence');
  if (!deepEqualCanonical(preview.decision.plan, preview.plan)) fail('PREVIEW_DECISION_MISMATCH', 'preview.decision.plan differs from preview.plan');
  if (evidence.exampleOnly === true && preview.exampleOnly !== true) fail('MODE_LABEL_INCONSISTENT', 'exampleOnly labels disagree');
  if (evidence.exampleOnly === false && preview.exampleOnly !== false) fail('MODE_LABEL_INCONSISTENT', 'exampleOnly labels disagree');
  if (evidence.expiresAtSec !== preview.expiresAtSec) fail('PREVIEW_EXPIRED', 'preview expiry differs from evidence expiry');
  if (now < evidence.asOfSec) fail('CLOCK_BEFORE_EVIDENCE', `nowSec ${now} is before evidence asOfSec ${evidence.asOfSec}; refusing to backdate a proposal`);
  if (now > evidence.expiresAtSec) {
    fail('PREVIEW_EXPIRED', `preview expired at ${evidence.expiresAtSec} (now=${now}); re-run preview with fresh data`, { expiresAtSec: evidence.expiresAtSec, nowSec: now });
  }
  const plan = decision.plan;
  const openRound = await buildOpenRoundBody({
    queryId: plan.openRound.queryId,
    twap24hUsdE8: plan.openRound.twap24hUsdE8,
    targetPriceUsdE8: plan.openRound.targetPriceUsdE8,
  });
  const chainSnapshot = evidence.chain;
  const chainSnapshotHash = chainStateDigest(chainSnapshot);
  const proposal = {
    schema: PROPOSAL_SCHEMA,
    mode: preview.mode,
    exampleOnly: evidence.exampleOnly === true,
    productionReady: preview.productionReady === true,
    readOnly: true,
    authorized: false,
    toolSigns: false,
    toolBroadcasts: false,
    createdAtSec: now,
    expiresAtSec: evidence.expiresAtSec,
    approver: name,
    approval: {
      requestedApprover: name,
      approvedBy: null,
      approvalState: 'PENDING_HUMAN_MULTISIG',
      signatures: [],
      broadcastByTool: false,
      note: 'Designated human reviewer only. No signature is produced or verified by this tool; record manual approval in the owner-controlled multisig process.',
    },
    network: evidence.network,
    contracts: evidence.contracts,
    roundId: plan.roundId,
    nextRoundId: plan.nextRoundId,
    plan,
    evidenceHash: preview.evidenceHash,
    previewHash: preview.previewHash,
    chainSnapshotHash,
    chainSnapshot,
    openRound: {
      opcode: openRound.opcode,
      name: 'OpenRound',
      queryId: openRound.queryId,
      twap24hUsdE8: openRound.twap24hUsdE8,
      targetPriceUsdE8: openRound.targetPriceUsdE8,
      bodyBits: openRound.bodyBits,
      bodyBocBase64: openRound.bodyBocBase64,
      bodyBocSha256: openRound.bodyBocSha256,
      bodyCellHash: openRound.bodyCellHash,
      fields: openRound.fields,
      note: openRound.note,
    },
    manualReview: {
      required: true,
      checklistRef: 'docs/85-D04-行情与开轮工具.md',
      steps: [
        'Recompute and verify evidenceHash, previewHash, chainSnapshotHash and proposalDigest offline.',
        'Re-run `open-round.mjs verify-proposal` against the current chain state immediately before any signing.',
        'Compare plan.basePriceUsdE8/targetPriceUsdE8, corridor bounds, roundId, budget, TWAP window, sources and pool depth with the human checklist.',
        'If any value or source is unclear, stop; do not sign. Re-run preview with fresh data instead of editing evidence.',
        'Owner creates the multisig proposal manually with the exact OpenRound body (opcode 0x52540001, queryId, twap24hUsdE8, targetPriceUsdE8) shown here; the multisig wallet/interface is external and unverified by this repository.',
        'After execution, obtain the real transaction hash from the owner/multisig wallet and run `receipt-check` to verify body + EvRoundOpened + get_round state.',
      ],
    },
    multisigGap: 'Multi-signature proposal creation, approval collection, signature generation and broadcast are deliberately NOT implemented here and are not claimed. The owner controls the 2/3 multisig externally; its exact interface/ABI is unverified.',
    warnings: [
      ...(evidence.exampleOnly === true ? ['ISOLATED_FIXTURE_PROPOSAL: exampleOnly sample, never send or sign'] : []),
      'UNSIGNED_PENDING_APPROVAL: signatures is empty; this file is not evidence of broadcast',
      'NO_BROADCAST: no transaction was sent and no keys were touched',
    ],
    preview,
  };
  proposal.proposalDigest = proposalDigest(proposal);
  return proposal;
}

/**
 * Offline/read-only verification of a proposal:
 * digest + evidence hash + preview hash + fresh decision + expiry + corridor + body binding
 * + current chain snapshot unchanged (when provided; required unless requireChainCheck=false).
 */
export async function verifyProposal({
  proposal, nowSec, currentChainSnapshot = null, requireChainCheck = true, skipExpiry = false, expectedConfig = null,
}) {
  const reasons = [];
  const add = (code, message, detail = undefined) => reasons.push({ code, message, ...(detail === undefined ? {} : { detail }) });
  const result = (extra = {}) => {
    const reasonCodes = reasons.map((r) => r.code);
    const ok = reasons.length === 0;
    return {
      ok, valid: ok, reasons, reasonCodes,
      readOnly: true, authorized: false, manualReviewRequired: true,
      ...extra,
      ok, valid: ok,
    };
  };
  if (!isPlainObject(proposal) || proposal.schema !== PROPOSAL_SCHEMA) {
    add('PROPOSAL_SCHEMA_INVALID', `proposal.schema must be "${PROPOSAL_SCHEMA}"`);
    return result({ evidenceHash: null, chainStateChecked: false, exampleOnly: null, productionReady: false });
  }
  let computedDigest = null;
  try { computedDigest = proposalDigest(proposal); } catch (error) { add('PROPOSAL_NOT_CANONICAL', `proposal cannot be canonicalized: ${error.message}`); }
  if (computedDigest !== null && proposal.proposalDigest !== computedDigest) {
    add('PROPOSAL_DIGEST_MISMATCH', 'proposalDigest does not match proposal contents; the proposal was modified or corrupted');
  }
  if (proposal.authorized !== false || proposal.toolBroadcasts !== false || proposal.toolSigns !== false) {
    add('PROPOSAL_LABEL_INVALID', 'proposal must declare authorized:false, toolSigns:false, toolBroadcasts:false');
  }
  const preview = proposal.preview;
  if (!isPlainObject(preview) || preview.schema !== PREVIEW_SCHEMA) {
    add('PREVIEW_INVALID', `proposal.preview must be a ${PREVIEW_SCHEMA} object`);
    return result({ evidenceHash: null, chainStateChecked: false, exampleOnly: proposal.exampleOnly === true, productionReady: false });
  }
  const evidence = preview.evidence;
  let computedEvidenceHash = null;
  try { computedEvidenceHash = evidenceDigest(evidence); } catch (error) { add('EVIDENCE_NOT_CANONICAL', `evidence is not canonical JSON: ${error.message}`); }
  if (computedEvidenceHash === null || proposal.evidenceHash !== computedEvidenceHash || preview.evidenceHash !== computedEvidenceHash) {
    add('EVIDENCE_HASH_MISMATCH', 'proposal/presentation evidenceHash does not match canonical evidence JSON');
  }
  let computedPreviewHash = null;
  try { computedPreviewHash = previewDigest(preview); } catch (error) { add('PREVIEW_NOT_CANONICAL', `preview cannot be canonicalized: ${error.message}`); }
  if (computedPreviewHash === null || proposal.previewHash !== computedPreviewHash || preview.previewHash !== computedPreviewHash) {
    add('PREVIEW_HASH_MISMATCH', 'previewHash does not match preview contents');
  }
  let decision = null;
  if (computedEvidenceHash !== null) {
    try { decision = decideOpenRound(evidence); } catch (error) { add('DECISION_FAILED', `fresh decision threw: ${error.message}`); }
  }
  if (decision) {
    if (!decision.allowed) add('DECISION_NOT_ALLOWED', `fresh decision blocks this evidence: ${decision.reasonCodes.join(', ')}`, { reasonCodes: decision.reasonCodes });
    if (decision.allowed && !deepEqualCanonical(decision.plan, proposal.plan)) {
      add('PLAN_MISMATCH', 'proposal.plan differs from the rule-derived plan for the same evidence');
    }
    if (!deepEqualCanonical(decision.plan, preview.plan)) add('PLAN_MISMATCH', 'preview.plan differs from the rule-derived plan for the same evidence');
  }
  if (proposal.roundId !== proposal.plan?.roundId || proposal.nextRoundId !== proposal.plan?.nextRoundId) {
    add('ROUND_ID_MISMATCH', 'proposal.roundId/nextRoundId disagree with proposal.plan');
  }

  // Explicit corridor / first-round / rule checks (belt and braces even if decision matched)
  const plan = proposal.plan;
  if (isPlainObject(plan)) {
    try {
      const corridor = evaluateTargetCorridor({ basePriceUsdE8: plan.basePriceUsdE8, targetPriceUsdE8: plan.targetPriceUsdE8 });
      if (!corridor.inside) add('TARGET_OUTSIDE_CONTRACT_CORRIDOR', `plan target ${plan.targetPriceUsdE8} is outside [${corridor.minTargetUsdE8}, ${corridor.maxTargetUsdE8}] (base ${plan.basePriceUsdE8})`, corridor);
      if (plan.firstRound === true) {
        if (plan.basePriceUsdE8 !== FIRST_ROUND_BASE_USD_E8.toString() || plan.targetPriceUsdE8 !== FIRST_ROUND_TARGET_USD_E8.toString()) {
          add('FIRST_ROUND_PRICE_MISMATCH', `first round must be base ${FIRST_ROUND_BASE_USD_E8}, target ${FIRST_ROUND_TARGET_USD_E8}`);
        }
      } else {
        const expectedTarget = (3n * BigInt(plan.basePriceUsdE8) + 1n) / 2n;
        if (plan.targetPriceUsdE8 !== expectedTarget.toString()) {
          add('TARGET_RULE_MISMATCH', `later-round target must be ceil(3*base/2)=${expectedTarget} for base ${plan.basePriceUsdE8}`);
        }
      }
      if (plan.openRound?.twap24hUsdE8 !== plan.basePriceUsdE8 || plan.openRound?.targetPriceUsdE8 !== plan.targetPriceUsdE8) {
        add('PLAN_FIELD_MISMATCH', 'plan.openRound fields disagree with plan.basePriceUsdE8/targetPriceUsdE8');
      }
      if (evidence.chain && plan.nextRoundId !== evidence.chain.protocolState.currentRoundId + 1) {
        add('ROUND_ID_MISMATCH', 'plan.nextRoundId must equal evidence.chain protocolState.currentRoundId + 1');
      }
      if (plan.openRound?.queryId !== queryIdFromEvidenceHash(computedEvidenceHash ?? '')) {
        add('QUERY_ID_MISMATCH', 'plan.openRound.queryId must be derived from evidenceHash');
      }
      if (plan.firstRound !== (evidence.chain?.protocolState?.currentRoundId === 0)) {
        add('FIRST_ROUND_FLAG_MISMATCH', 'plan.firstRound must be true exactly when currentRoundId==0');
      }
    } catch (error) {
      add('PLAN_INVALID', `plan validation failed: ${error.message}`);
    }
  } else {
    add('PLAN_INVALID', 'proposal.plan is missing');
  }

  // Body binding: re-encode from plan.openRound and compare all published fields.
  const openRound = proposal.openRound;
  if (isPlainObject(plan?.openRound) && isPlainObject(openRound)) {
    try {
      const expectedBody = await buildOpenRoundBody({
        queryId: plan.openRound.queryId,
        twap24hUsdE8: plan.openRound.twap24hUsdE8,
        targetPriceUsdE8: plan.openRound.targetPriceUsdE8,
      });
      for (const key of ['opcode', 'queryId', 'twap24hUsdE8', 'targetPriceUsdE8', 'bodyBits', 'bodyBocSha256', 'bodyCellHash', 'bodyBocBase64']) {
        if (openRound[key] !== expectedBody[key]) add('OPEN_ROUND_BODY_MISMATCH', `proposal.openRound.${key} differs from re-encoded OpenRound body`);
      }
      if (!deepEqualCanonical(openRound.fields, expectedBody.fields)) add('OPEN_ROUND_BODY_MISMATCH', 'proposal.openRound.fields differ from re-encoded OpenRound body');
    } catch (error) {
      add('OPEN_ROUND_BODY_INVALID', `cannot re-encode OpenRound body: ${error.message}`);
    }
  } else if (isPlainObject(plan)) {
    add('OPEN_ROUND_BODY_MISSING', 'proposal.openRound is missing');
  }

  // Chain snapshot hash binding + current chain check
  let chainStateChecked = false;
  const boundChain = evidence.chain;
  let boundDigest = null;
  try { boundDigest = chainStateDigest(proposal.chainSnapshot ?? boundChain); } catch (error) { add('CHAIN_SNAPSHOT_INVALID', `proposal chain snapshot invalid: ${error.message}`); }
  if (boundDigest !== null && proposal.chainSnapshotHash !== boundDigest) {
    add('CHAIN_SNAPSHOT_HASH_MISMATCH', 'proposal.chainSnapshotHash does not match its bound chain snapshot');
  }
  if (boundChain && boundDigest !== null) {
    let evidenceChainDigest = null;
    try { evidenceChainDigest = chainStateDigest(boundChain); } catch (error) { add('CHAIN_SNAPSHOT_INVALID', `evidence chain invalid: ${error.message}`); }
    if (evidenceChainDigest !== null && evidenceChainDigest !== boundDigest) {
      add('CHAIN_SNAPSHOT_HASH_MISMATCH', 'proposal.chainSnapshot differs from preview.evidence.chain');
    }
  }
  if (currentChainSnapshot !== null && currentChainSnapshot !== undefined) {
    try {
      const currentDigest = chainStateDigest(currentChainSnapshot);
      chainStateChecked = true;
      if (currentDigest !== proposal.chainSnapshotHash) {
        add('CHAIN_STATE_CHANGED', 'current on-chain round/pool/budget snapshot differs from the snapshot bound in the proposal; re-run preview and review', {
          boundChainSnapshotHash: proposal.chainSnapshotHash, currentChainStateHash: currentDigest,
        });
      }
    } catch (error) {
      add('CHAIN_SNAPSHOT_INVALID', `current chain snapshot invalid: ${error.message}`);
    }
  } else if (requireChainCheck) {
    add('CHAIN_STATE_NOT_CHECKED', 'no current chain snapshot was supplied; on-chain state unchanged cannot be verified');
  }

  // Expiry / clock checks
  const now = Number.isSafeInteger(nowSec) ? nowSec : NaN;
  if (proposal.expiresAtSec !== evidence.expiresAtSec) add('EXPIRY_MISMATCH', 'proposal.expiresAtSec differs from evidence.expiresAtSec');
  if (proposal.createdAtSec !== undefined && !(proposal.createdAtSec >= evidence.asOfSec && proposal.createdAtSec <= evidence.expiresAtSec)) {
    add('PROPOSAL_CREATED_AT_INVALID', `proposal.createdAtSec ${proposal.createdAtSec} is outside evidence validity [${evidence.asOfSec}, ${evidence.expiresAtSec}]`);
  }
  if (!skipExpiry) {
    if (!Number.isSafeInteger(now) || now <= 0) {
      add('NOW_REQUIRED', 'nowSec must be supplied as a positive safe integer');
    } else {
      if (Number.isSafeInteger(evidence.asOfSec) && now < evidence.asOfSec) add('CLOCK_BEFORE_EVIDENCE', `nowSec ${now} is before evidence asOfSec ${evidence.asOfSec}`);
      if (Number.isSafeInteger(proposal.expiresAtSec) && now > proposal.expiresAtSec) add('PROPOSAL_EXPIRED', `proposal expired at ${proposal.expiresAtSec} (now=${now}); re-run preview and review`);
      if (Number.isSafeInteger(preview.expiresAtSec) && now > preview.expiresAtSec) add('PROPOSAL_EXPIRED', `preview expired at ${preview.expiresAtSec} (now=${now})`);
      if (Number.isSafeInteger(evidence.asOfSec) && now - evidence.asOfSec > (evidence.policy?.validitySeconds ?? 0)) {
        add('PROPOSAL_EXPIRED', 'nowSec exceeds evidence.asOfSec + validitySeconds');
      }
    }
  }
  if (proposal.exampleOnly !== preview.exampleOnly || evidence.exampleOnly !== proposal.exampleOnly) {
    add('LABEL_MISMATCH', 'exampleOnly labels disagree across proposal/preview/evidence');
  }
  if (philosophyLabelMismatch(evidence, preview)) add('LABEL_MISMATCH', 'mode/exampleOnly combination is inconsistent');
  if (proposal.mode !== preview.mode || proposal.mode !== evidence.mode) add('LABEL_MISMATCH', 'modes disagree across proposal/preview/evidence');
  if (proposal.approver === undefined || typeof proposal.approver !== 'string' || !proposal.approver.trim()) add('APPROVER_MISSING', 'proposal.approver is required');
  if (!isPlainObject(proposal.approval) || proposal.approval.approvedBy !== null || !Array.isArray(proposal.approval.signatures)
      || proposal.approval.signatures.length !== 0 || proposal.approval.broadcastByTool !== false) {
    add('APPROVAL_STATE_INVALID', 'proposal must remain unsigned pending manual approval (approvedBy:null, signatures:[], broadcastByTool:false)');
  }

  // Optional binding to the operator-supplied reviewed config: network, contract addresses and
  // expected governance roles must all match, so a self-consistent forged proposal for another
  // controller/pool/opener cannot pass live verification.
  if (expectedConfig !== null && expectedConfig !== undefined) {
    try {
      const cfg = normalizeConfig(expectedConfig);
      if (proposal.network !== cfg.network || evidence.network !== cfg.network) add('CONFIG_MISMATCH', `proposal network ${proposal.network}/${evidence.network} differs from reviewed config network ${cfg.network}`);
      for (const key of ['roundController', 'jettonMaster', 'poolAddress', 'teamWallet']) {
        const bound = proposal.contracts?.[key] ?? null;
        if ((bound ?? null) !== (cfg.contracts[key] ?? null)) {
          add('CONFIG_MISMATCH', `proposal.contracts.${key} differs from reviewed config`, { bound, configured: cfg.contracts[key] ?? null });
        }
        const boundEvidence = evidence.contracts?.[key] ?? null;
        if ((boundEvidence ?? null) !== (cfg.contracts[key] ?? null)) {
          add('CONFIG_MISMATCH', `evidence.contracts.${key} differs from reviewed config`, { bound: boundEvidence, configured: cfg.contracts[key] ?? null });
        }
      }
      if (!deepEqualCanonical(evidence.policy, cfg.policy)) {
        add('CONFIG_MISMATCH', 'evidence.policy differs from reviewed config policy; thresholds must match the reviewed configuration');
      }
      if (!deepEqualCanonical(evidence.expected ?? { roundOpener: null, keeper: null }, cfg.expected)) {
        add('CONFIG_MISMATCH', 'evidence.expected roles differ from reviewed config expected roles');
      }
      const boundChainGov = evidence.chain?.governanceConfig;
      if (isPlainObject(boundChainGov)) {
        for (const [cfgKey, chainKey] of [['roundOpener', 'roundOpener'], ['keeper', 'keeper']]) {
          if (cfg.expected[cfgKey] && boundChainGov[chainKey] !== cfg.expected[cfgKey]) {
            add('CONFIG_MISMATCH', `evidence chain governanceConfig.${chainKey} differs from reviewed config expected.${cfgKey}`, { bound: boundChainGov[chainKey], configured: cfg.expected[cfgKey] });
          }
        }
        if (cfg.contracts.teamWallet && boundChainGov.teamWallet !== cfg.contracts.teamWallet) {
          add('CONFIG_MISMATCH', 'evidence chain governanceConfig.teamWallet differs from reviewed config contracts.teamWallet');
        }
      }
      if ((proposal.exampleOnly === true) !== (cfg.exampleOnly === true)) {
        add('CONFIG_MISMATCH', `proposal.exampleOnly=${proposal.exampleOnly} differs from reviewed config exampleOnly=${cfg.exampleOnly}`);
      }
    } catch (error) {
      add('CONFIG_MISMATCH', `expectedConfig is invalid: ${error.message}`);
    }
  }

  const finalOk = reasons.length === 0;
  return result({
    evidenceHash: computedEvidenceHash,
    previewHash: computedPreviewHash,
    proposalDigest: computedDigest,
    chainStateChecked,
    chainSnapshotHash: proposal.chainSnapshotHash ?? null,
    exampleOnly: proposal.exampleOnly === true,
    productionReady: finalOk && proposal.exampleOnly === false && evidence?.mode === 'live-readonly',
    expiresAtSec: proposal.expiresAtSec ?? null,
    roundId: proposal.roundId ?? null,
    nextRoundId: proposal.nextRoundId ?? null,
    plan: proposal.plan ?? null,
  });
}

function philosophyLabelMismatch(evidence, preview) {
  if (evidence?.mode === 'live-readonly') return evidence.exampleOnly !== false || preview.exampleOnly !== false;
  return evidence?.exampleOnly !== true || preview.exampleOnly !== true;
}

// ---------------------------------------------------------------------------
// Receipt verification (tx body + EvRoundOpened + get_round state); read-only
// ---------------------------------------------------------------------------

function normalizeUintHex(value, label) {
  try {
    const n = normalizeCandleHash(value, label);
    return n;
  } catch { fail('TX_INVALID', `${label} is not a uint256`); }
}

/** Decode EvRoundOpened (0x52540101): roundId u32, twap u128, target u128, rewardBudget u128, stakeOpenAt u64, stakeCloseAt u64. */
export function decodeEvRoundOpenedCell(cell) {
  const expectedBits = 32 + 32 + 128 * 3 + 64 * 2;
  if (!cell || cell.bits !== expectedBits || cell.refs.length !== 0) return null;
  const opcode = Number(cell.readBits(0, 32));
  if (opcode !== EVENTS.ROUND_OPENED) return null;
  let pos = 32;
  const roundId = Number(cell.readBits(pos, 32)); pos += 32;
  const twap24hUsdE8 = cell.readBits(pos, 128); pos += 128;
  const targetPriceUsdE8 = cell.readBits(pos, 128); pos += 128;
  const rewardBudgetRaw = cell.readBits(pos, 128); pos += 128;
  const stakeOpenAt = Number(cell.readBits(pos, 64)); pos += 64;
  const stakeCloseAt = Number(cell.readBits(pos, 64)); pos += 64;
  if (!Number.isSafeInteger(stakeOpenAt) || !Number.isSafeInteger(stakeCloseAt)) return null;
  return {
    opcode: opcodeHex(opcode),
    roundId,
    twap24hUsdE8: twap24hUsdE8.toString(),
    targetPriceUsdE8: targetPriceUsdE8.toString(),
    rewardBudgetRaw: rewardBudgetRaw.toString(),
    stakeOpenAt,
    stakeCloseAt,
  };
}

function bodyBocFromMessage(msg) {
  if (!isPlainObject(msg)) return null;
  const body = msg.message_content?.body ?? msg.body;
  if (typeof body !== 'string' || !body) return null;
  return body;
}

/**
 * Inspect an indexed transaction for an OpenRound open by roundOpener (no broadcast):
 * checks tx success, account/destination/source, decodes body as OpenRound and compares
 * queryId/twap/target and body hash; verifies EvRoundOpened fields if present in out_msgs.
 */
export async function inspectOpenRoundTransaction({ transaction, txHash, proposal, targetRound = null }) {
  const reasons = [];
  const add = (code, message, detail = undefined) => reasons.push({ code, message, ...(detail === undefined ? {} : { detail }) });
  const planned = proposal?.plan;
  const evidence = proposal?.preview?.evidence;
  const expectedHash = normalizeHexHash(txHash);
  const out = { txConfirmed: false, eventConfirmed: null, event: null, body: null, reasons };
  if (!isPlainObject(planned) || !isPlainObject(evidence)) {
    add('PROPOSAL_INVALID', 'cannot inspect transaction without proposal plan/evidence');
    return out;
  }
  if (!expectedHash) add('TX_HASH_INVALID', 'txHash must be a 32-byte hex hash');
  const tx = transaction;
  if (!isPlainObject(tx)) {
    add('TX_INVALID', 'transaction object is missing or malformed');
    return out;
  }
  const controller = evidence.contracts.roundController;
  const opener = evidence.chain.governanceConfig.roundOpener;
  if (normalizeHexHash(tx.hash) !== expectedHash) add('TX_HASH_MISMATCH', `transaction hash does not match requested ${expectedHash}`);
  if (normalizeTonAddress(tx.account) !== controller) add('TX_ACCOUNT_MISMATCH', `transaction account is not RoundController ${controller}`);
  const d = tx.description;
  if (!isPlainObject(d) || d.aborted !== false || d.compute_ph?.success !== true
      || (d.compute_ph?.exit_code !== undefined && Number(d.compute_ph.exit_code) !== 0)) {
    add('TX_NOT_SUCCESSFUL', 'transaction description does not prove successful, non-aborted execution with exit_code 0');
  }
  const inMsg = tx.in_msg;
  if (!isPlainObject(inMsg)) {
    add('TX_BODY_MISSING', 'transaction has no in_msg');
  } else {
    if (normalizeTonAddress(inMsg.destination) !== controller) add('TX_DESTINATION_MISMATCH', 'in_msg.destination is not RoundController');
    if (normalizeTonAddress(inMsg.source) !== opener) add('TX_SOURCE_NOT_ROUND_OPENER', 'in_msg.source is not the on-chain roundOpener');
    const bodyBoc = bodyBocFromMessage(inMsg);
    let cell = null;
    if (typeof bodyBoc !== 'string') {
      add('TX_BODY_MISSING', 'in_msg message_content.body BoC is missing');
    } else {
      try {
        const roots = parseBoc(bodyBoc);
        if (roots.length !== 1) throw new Error('BoC must have exactly one root');
        cell = roots[0];
      } catch (error) {
        add('TX_BODY_UNDECODABLE', `in_msg body is not a valid single-root BoC: ${error.message}`);
      }
    }
    if (cell) {
      let decoded = null;
      try { decoded = decodeMessage(cell, { expectedName: 'OpenRound' }); } catch (error) {
        add('TX_BODY_NOT_OPENROUND', `in_msg body is not a valid OpenRound message: ${error.message}`);
      }
      if (decoded) {
        const f = decoded.fields;
        out.body = {
          opcode: opcodeHex(decoded.opcode),
          queryId: f.queryId.toString(),
          twap24hUsdE8: f.twap24hUsdE8.toString(),
          targetPriceUsdE8: f.targetPriceUsdE8.toString(),
        };
        if (f.queryId.toString() !== planned.openRound.queryId) add('TX_QUERY_ID_MISMATCH', `tx OpenRound.queryId ${f.queryId} differs from proposal ${planned.openRound.queryId}`);
        if (f.twap24hUsdE8.toString() !== planned.twap24hUsdE8) add('TX_BASE_PRICE_MISMATCH', `tx OpenRound.twap24hUsdE8 ${f.twap24hUsdE8} differs from proposal ${planned.twap24hUsdE8}`);
        if (f.targetPriceUsdE8.toString() !== planned.targetPriceUsdE8) add('TX_TARGET_PRICE_MISMATCH', `tx OpenRound.targetPriceUsdE8 ${f.targetPriceUsdE8} differs from proposal ${planned.targetPriceUsdE8}`);
        try {
          if (await cell.hashHex() !== proposal.openRound.bodyCellHash) add('TX_BODY_HASH_MISMATCH', 'tx in_msg OpenRound cell hash differs from proposal.openRound.bodyCellHash');
        } catch (error) {
          add('TX_BODY_HASH_MISMATCH', `cannot hash tx body cell: ${error.message}`);
        }
      }
    }
  }
  // EvRoundOpened in out_msgs
  let events = [];
  if (Array.isArray(tx.out_msgs)) {
    for (const outMsg of tx.out_msgs) {
      const bodyBoc = bodyBocFromMessage(outMsg);
      if (typeof bodyBoc !== 'string') continue;
      let cell;
      try {
        const roots = parseBoc(bodyBoc);
        if (roots.length !== 1) continue;
        cell = roots[0];
      } catch { continue; }
      if (cell.bits < 32) continue;
      if (Number(cell.readBits(0, 32)) !== EVENTS.ROUND_OPENED) continue;
      const ev = decodeEvRoundOpenedCell(cell);
      if (ev === null) add('EVENT_MALFORMED', 'an out_msg carries opcode 0x52540101 but its body does not decode as EvRoundOpened');
      else events.push(ev);
    }
  }
  if (events.length === 0) {
    out.eventConfirmed = null; // indexers may omit external log messages; absence is reported, not invented
  } else {
    const matching = events.filter((ev) => ev.roundId === planned.nextRoundId
      && ev.twap24hUsdE8 === planned.twap24hUsdE8
      && ev.targetPriceUsdE8 === planned.targetPriceUsdE8
      && ev.rewardBudgetRaw === planned.budget.budgetRaw);
    if (matching.length === 0) {
      out.eventConfirmed = false;
      add('EVENT_FIELDS_MISMATCH', 'EvRoundOpened was found but roundId/twap/target/rewardBudget do not match the proposal', { events });
    } else {
      const ev = matching[0];
      out.event = ev;
      out.eventConfirmed = true;
      let eventOk = true;
      if (targetRound) {
        if (ev.stakeOpenAt !== targetRound.stakeOpenAt || ev.stakeCloseAt !== targetRound.stakeCloseAt) {
          eventOk = false;
          add('EVENT_STATE_MISMATCH', 'EvRoundOpened stakeOpenAt/stakeCloseAt differ from get_round state');
        }
        if (ev.roundId !== planned.nextRoundId) {
          eventOk = false;
          add('EVENT_STATE_MISMATCH', 'EvRoundOpened roundId differs from opened get_round');
        }
      }
      if (!eventOk) out.eventConfirmed = false;
    }
  }
  const txConfirmed = !reasons.some((r) => r.code.startsWith('TX_'));
  out.txConfirmed = txConfirmed;
  return out;
}

function stateOpenErrors({ proposal, targetRound, add }) {
  const plan = proposal.plan;
  const evidence = proposal.preview.evidence;
  const r = targetRound;
  if (!isPlainObject(r) || r.status === ROUND_STATUS.UNOPENED) {
    add('ROUND_NOT_OPENED', `get_round(${plan.nextRoundId}) is UNOPENED; no on-chain evidence the round opened`);
    return;
  }
  if (r.status !== ROUND_STATUS.ACTIVE && r.status !== ROUND_STATUS.SUCCEEDED && r.status !== ROUND_STATUS.FAILED && r.status !== ROUND_STATUS.ABORTED) {
    add('ROUND_STATE_INVALID', `unexpected round status ${r.status}`);
  }
  if (r.targetPriceUsdE8 !== plan.targetPriceUsdE8) add('ROUND_TARGET_MISMATCH', `get_round(${plan.nextRoundId}).targetPriceUsdE8=${r.targetPriceUsdE8} differs from proposal ${plan.targetPriceUsdE8}`);
  if (r.twap24hUsdE8 !== plan.twap24hUsdE8) add('ROUND_TWAP_MISMATCH', `get_round(${plan.nextRoundId}).twap24hUsdE8=${r.twap24hUsdE8} differs from proposal ${plan.twap24hUsdE8}`);
  if (r.status !== ROUND_STATUS.SUCCEEDED && r.rewardBudgetRaw !== plan.budget.budgetRaw) {
    // On SUCCEEDED settlement the contract rewrites rewardBudgetRaw to the distributable budget;
    // the opening budget remains bound by the tx body/EvRoundOpened. Other statuses keep it.
    add('ROUND_BUDGET_MISMATCH', `get_round(${plan.nextRoundId}).rewardBudgetRaw=${r.rewardBudgetRaw} differs from proposed budget ${plan.budget.budgetRaw}`);
  }
  if (!(r.stakeOpenAt > 0) || !(r.stakeCloseAt > 0) || r.stakeCloseAt <= r.stakeOpenAt) {
    add('ROUND_TIMING_INVALID', 'opened round has invalid stakeOpenAt/stakeCloseAt');
    return;
  }
  const timing = evidence.policy.timing;
  if (r.stakeCloseAt !== r.stakeOpenAt + timing.stakeDurationSeconds) {
    add('ROUND_TIMING_INVALID', `stakeCloseAt-stakeOpenAt=${r.stakeCloseAt - r.stakeOpenAt} differs from policy timing.stakeDurationSeconds=${timing.stakeDurationSeconds}`);
  }
  if (r.stakeOpenAt > proposal.expiresAtSec) {
    add('OPENED_AFTER_EXPIRY', `opened round stakeOpenAt ${r.stakeOpenAt} is after proposal expiry ${proposal.expiresAtSec}`);
  }
  const earliest = evidence.asOfSec - evidence.policy.sources.maxSampleAgeSeconds;
  if (r.stakeOpenAt < earliest) {
    add('OPENED_OUTSIDE_VALIDITY_WINDOW', `opened round stakeOpenAt ${r.stakeOpenAt} precedes the proposal evidence window (earliest ${earliest})`);
  }
}

/**
 * Verify a real OpenRound receipt hash read-only: tx body/event plus get_round state.
 * Does not require the chain to remain unchanged (opening changes state by design); instead
 * it verifies the expected new state matches the proposal and timing window.
 */
export async function verifyReceipt({
  proposal, txHash, transaction = null, targetRound = null,
  nowSec = undefined, lookupError = null, lookupUnavailableReason = null, roundError = null, expectedConfig = null,
}) {
  const reasons = [];
  const add = (code, message, detail = undefined) => reasons.push({ code, message, ...(detail === undefined ? {} : { detail }) });
  const finish = (extra = {}) => {
    const reasonCodes = reasons.map((r) => r.code);
    const ok = reasons.length === 0;
    return {
      schema: RECEIPT_SCHEMA,
      ok,
      readOnly: true,
      authorized: false,
      manualReviewRequired: true,
      txHash: normalizeHexHash(txHash),
      reasons,
      reasonCodes,
      ...extra,
      ok,
    };
  };
  if (!isPlainObject(proposal) || proposal.schema !== PROPOSAL_SCHEMA) {
    add('PROPOSAL_SCHEMA_INVALID', `proposal.schema must be "${PROPOSAL_SCHEMA}"`);
    return finish({ stateConfirmed: false, txConfirmed: false, eventConfirmed: null, exampleOnly: null, productionReady: false });
  }
  // Integrity: digest, evidence, fresh decision, plan, body (skip expiry here; opening time is checked against expiry).
  const integrity = await verifyProposal({ proposal, nowSec: proposal.createdAtSec, skipExpiry: true, requireChainCheck: false, expectedConfig });
  for (const r of integrity.reasons) add(r.code, r.message, r.detail);
  if (reasons.length > 0) {
    return finish({
      evidenceHash: integrity.evidenceHash, stateConfirmed: false, txConfirmed: false, eventConfirmed: null,
      exampleOnly: proposal.exampleOnly === true, productionReady: false,
      warning: 'Receipt not verified because proposal integrity failed.',
    });
  }
  const plan = proposal.plan;
  const hash = normalizeHexHash(txHash);
  if (!hash) add('TX_HASH_INVALID', 'tx hash must be a 32-byte hex value');

  // Target round state
  let stateConfirmed = false;
  let normalizedRound = null;
  if (targetRound === null || targetRound === undefined) {
    if (roundError) add('ROUND_STATE_UNAVAILABLE', `cannot read get_round(${plan.nextRoundId}): ${roundError}`);
    else add('ROUND_STATE_UNAVAILABLE', `get_round(${plan.nextRoundId}) state was not supplied to receipt-check`);
  } else {
    try {
      normalizedRound = normalizeRoundView(targetRound);
      stateOpenErrors({ proposal, targetRound: normalizedRound, add });
      stateConfirmed = !reasons.some((r) => r.code.startsWith('ROUND_') || r.code === 'OPENED_AFTER_EXPIRY' || r.code === 'OPENED_OUTSIDE_VALIDITY_WINDOW');
    } catch (error) {
      add('ROUND_STATE_UNAVAILABLE', `get_round state is malformed: ${error.message}`);
    }
  }

  // Transaction
  let txConfirmed = false;
  let eventConfirmed = null;
  let event = null;
  let body = null;
  if (transaction === null || transaction === undefined) {
    if (lookupError) add(lookupError.code || 'TX_LOOKUP_FAILED', `transaction lookup failed: ${lookupError.message || lookupError}`);
    else if (lookupUnavailableReason) add('TX_LOOKUP_UNAVAILABLE', lookupUnavailableReason);
    else add('TX_NOT_FOUND', `no indexed transaction found for hash ${hash}`);
  } else {
    const inspected = await inspectOpenRoundTransaction({ transaction, txHash: hash, proposal, targetRound: normalizedRound });
    for (const r of inspected.reasons) add(r.code, r.message, r.detail);
    txConfirmed = inspected.txConfirmed;
    eventConfirmed = inspected.eventConfirmed;
    event = inspected.event;
    body = inspected.body;
  }
  const stateOk = stateConfirmed;
  const txOk = txConfirmed;
  const eventOk = eventConfirmed !== false;
  const openedOk = true; // timing window checked inside stateOpenErrors
  if (transaction !== null && transaction !== undefined && eventConfirmed === null) {
    // Not a failure by itself: indexers may omit external log messages. State + decoded body still bind the opening.
    // Recorded as warning on the result.
  }
  if (transaction === null || transaction === undefined) {
    return finish({
      stateConfirmed: stateOk, txConfirmed: false, eventConfirmed: null, event: null, body: null,
      roundId: plan.nextRoundId, evidenceHash: integrity.evidenceHash,
      exampleOnly: proposal.exampleOnly === true, productionReady: false,
      warning: 'On-chain state may match, but the real transaction/OpenRound event was not verified.',
      ...(openedOk ? {} : {}),
    });
  }
  const verified = stateOk && txOk && eventOk;
  const warnings = [];
  if (eventConfirmed === null) warnings.push('EvRoundOpened (0x52540101) was not present in indexed out_msgs; state + decoded OpenRound body were verified. Treat event confirmation as unverified.');
  if (normalizedRound && normalizedRound.status === ROUND_STATUS.SUCCEEDED) {
    warnings.push('Round already settled SUCCEEDED: get_round.rewardBudgetRaw may now be the distributable budget; opening budget is bound by the tx body/EvRoundOpened only.');
  }
  return finish({
    stateConfirmed: stateOk,
    txConfirmed: txOk,
    eventConfirmed,
    event,
    body,
    roundState: normalizedRound ? {
      roundId: plan.nextRoundId,
      status: normalizedRound.status,
      targetPriceUsdE8: normalizedRound.targetPriceUsdE8,
      twap24hUsdE8: normalizedRound.twap24hUsdE8,
      rewardBudgetRaw: normalizedRound.rewardBudgetRaw,
      stakeOpenAt: normalizedRound.stakeOpenAt,
      stakeCloseAt: normalizedRound.stakeCloseAt,
    } : null,
    evidenceHash: integrity.evidenceHash,
    exampleOnly: proposal.exampleOnly === true,
    productionReady: verified && proposal.exampleOnly === false,
    ...(warnings.length ? { warning: warnings.join(' '), warnings } : {}),
    ...(verified ? {} : { warning: 'Receipt verification failed; do not record the round as opened.' }),
  });
}

export default {
  decideOpenRound,
  previewFromFixture,
  previewLive,
  createProposal,
  verifyProposal,
  verifyReceipt,
};
