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
import { normalizeTonAddress, parseTonAddress } from '../../backend/src/ton-address.mjs';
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
// A9/USDT offline review
// ---------------------------------------------------------------------------

// Pinned from the owner's TonAPI + public-source verification, never from feed metadata.
export const TON_USDT_MASTER = '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe';
const A9_UNIT = 1_000_000_000n;
const USDT_UNIT = 1_000_000n;
const USD_E8 = 100_000_000n;

function mainnetAddress(value) {
  const raw = normalizeAddressStrict(value, 'mainnet address');
  if (!raw.startsWith('0:') || parseTonAddress(value).testOnly || /^0:0{64}$/.test(raw)) {
    fail('MAINNET_ADDRESS_REQUIRED', 'expected a mainnet basechain address');
  }
  return raw;
}

const positiveRaw = value => bigIntFrom(value, 'amount', { min: 1n, max: MAX_UINT128 });
function usdtPrice(row, pegBps) {
  const a9 = positiveRaw(row.reserveA9Raw);
  const usdt = positiveRaw(row.reserveUsdtMicro);
  const fx = positiveRaw(row.usdtUsdE8);
  if (absBig(fx - USD_E8) * 10000n > USD_E8 * pegBps) fail('USDT_DEPEG', 'USDT/USD outside reviewed band');
  const price = positiveRaw(usdt * A9_UNIT * fx / (a9 * USDT_UNIT));
  return { a9, usdt, fx, price };
}

function usdtDepth(spot, latest, policy, minUsdt) {
  const { a9, usdt, fx, price } = spot;
  const d = policy.depth;
  const sell = positiveRaw(d.referenceSellA9Raw);
  const effective = sell * (10000n - BigInt(d.swapFeeBps)) / 10000n;
  const out = usdt * effective / (a9 + effective);
  const slippage = 10000n - out * a9 * 10000n / (sell * usdt);
  const a9Side = a9 * latest / A9_UNIT;
  const usdtSide = usdt * fx / USDT_UNIT;
  if (a9 < positiveRaw(d.minPoolA9Raw) || usdt < minUsdt ||
      a9Side < positiveRaw(d.minSideUsdE8) || usdtSide < positiveRaw(d.minSideUsdE8)) {
    fail('POOL_DEPTH_TOO_LOW', 'minimum reserves or side value not met');
  }
  if (!out || slippage > BigInt(d.maxSlippageBps)) fail('POOL_SLIPPAGE_TOO_HIGH', 'insufficient sell output');
  if (absBig(price - latest) * 10000n > latest * BigInt(policy.sources.maxPoolSpotGapBps)) {
    fail('POOL_PRICE_DISAGREEMENT', 'spot differs from latest hour');
  }
  return {
    reserveA9Raw: String(a9), reserveUsdtMicro: String(usdt), usdtUsdE8: String(fx),
    poolImpliedA9UsdE8: String(price), a9SideUsdE8: String(a9Side), usdtSideUsdE8: String(usdtSide),
    referenceSell: { sellA9Raw: String(sell), outUsdtMicro: String(out), slippageBps: String(slippage) },
  };
}

// The independently reviewed bindings are an argument, never inferred from
// URLs, feed labels or the incoming snapshots. This path has no live adapter.
export function reviewUsdtMarket({ config, chain, markets, asOfSec, nowSec }) {
  if (config?.mode !== 'dual-independent' || config.network !== 'mainnet') {
    fail('USDT_DISABLED', 'explicit mainnet dual-market review required');
  }
  const policy = normalizePolicy(config.policy);
  const asOf = intFrom(asOfSec,'asOfSec',{ min: 1, max: 0xffffffff });
  const now = intFrom(nowSec,'nowSec',{ min: asOf, max: 0xffffffff });
  if (now >= asOf + policy.validitySeconds) fail('EVIDENCE_EXPIRED','rebuild evidence');
  const pegBps = bigIntFrom(config.maxDepegBps,'maxDepegBps',{max: 100n});
  const minUsdt = positiveRaw(config.minPoolUsdtMicro);
  const master = mainnetAddress(config.jettonMaster);
  const controller = mainnetAddress(config.roundController);
  if (master === controller || controller === TON_USDT_MASTER || master === TON_USDT_MASTER ||
      mainnetAddress(config.usdtMaster) !== TON_USDT_MASTER) {
    fail('USDT_MASTER_MISMATCH','expected official USD₮ and distinct A9');
  }
  const expected = {
    keeper:mainnetAddress(config.expected?.keeper),
    roundOpener:mainnetAddress(config.expected?.roundOpener),
  };
  if (policy.sources.minIndependentSources !== 2 || config.bindings?.length !== 2 ||
      !Array.isArray(config.bindings) || !Array.isArray(markets) || markets.length !== 2) {
    fail('DUAL_MARKET_REQUIRED','two reviewed pools required');
  }
  if (config.poolAddress !== undefined && mainnetAddress(config.poolAddress) !== mainnetAddress(config.bindings[0].address)) {
    fail('POOL_IDENTITY_MISMATCH','primary pool differs from reviewed address');
  }
  const window = resolveTwapWindow({ policy, chain, asOfSec: asOf });
  if (!window || window.windowEndSec > asOf) fail('WINDOW_UNRESOLVED','need a complete window');
  const pools = new Set(), fxMarkets = new Set(), depths = [];
  const sources = markets.map((market,i) => {
    const binding = config.bindings[i];
    const address = mainnetAddress(market.address);
    const fxMarket = requireString(binding.fxMarket, 'fxMarket', {pattern:/^[a-z0-9_-]{1,64}$/});
    if (pools.has(address) || fxMarkets.has(fxMarket)) fail('DUPLICATE_MARKET','shared pool or underlying USD market');
    pools.add(address);
    fxMarkets.add(fxMarket);
    if (address === master || address === TON_USDT_MASTER || address === controller || market.probeFailed ||
        market.error || market.network !== 'mainnet' || market.deployed !== true || address !== mainnetAddress(binding.address) ||
        market.fxMarket !== fxMarket || mainnetAddress(market.jettonMaster) !== master || market.a9Decimals !== 9 ||
        mainnetAddress(market.usdtMaster) !== TON_USDT_MASTER || market.usdtDecimals !== 6) {
      fail('POOL_IDENTITY_MISMATCH','unverified pool, pair, network or decimals');
    }
    for (const time of [market.observedAtSec, market.fxObservedAtSec, chain.observedAtSec]) {
      if (!Number.isSafeInteger(time) || time > asOf || time < window.windowEndSec ||
          now - time > policy.sources.maxSampleAgeSeconds) fail('SOURCE_STALE','stale or future snapshot');
    }
    if (!Array.isArray(market.hours) || market.hours.length !== 24) fail('WINDOW_NOT_COVERED','24 hours required');
    const hours = market.hours.map((row,index) => {
      expectKeys(row, ['endSec','reserveA9Raw','reserveUsdtMicro','usdtUsdE8'], [], 'USDT hour');
      if (row?.endSec !== window.windowStartSec + (index+1)*HOUR_SECONDS) fail('HOUR_GAP_OR_DUPLICATE','unaligned hour');
      return { endSec: row.endSec, priceUsdE8: String(usdtPrice(row, pegBps).price) };
    });
    const spot = usdtPrice(market,pegBps);
    depths.push(usdtDepth(spot, BigInt(hours.at(-1).priceUsdE8), policy, minUsdt));
    return { id:address, origin:address, generatedAtSec:market.observedAtSec, hours };
  });
  const [spotA,spotB] = depths.map(d=>BigInt(d.poolImpliedA9UsdE8));
  if (absBig(spotA-spotB)*10000n > spotA*BigInt(policy.sources.maxSourceGapBps)) {
    fail('SOURCE_DISAGREEMENT','spot prices disagree');
  }
  const rates = markets.map(m => [m,...m.hours].map(row=>positiveRaw(row.usdtUsdE8)));
  for (const [index,a] of rates[0].entries()) {
    const b = rates[1][index];
    if (absBig(a-b)*10000n > a*BigInt(policy.sources.maxSourceGapBps)) fail('USDT_RATE_DISAGREEMENT','USD sources disagree');
  }
  const evidence = {
    schema:'a9-usdt-offline/1', mode:'fixture-file', exampleOnly:true, authorized:false, network:'mainnet',
    contracts:{ roundController:controller, jettonMaster:master, poolAddress:sources[0].id },
    expected, config, policy, asOfSec:asOf, expiresAtSec:asOf+policy.validitySeconds,
    chain, window, markets, sources,
  };
  const decision = evaluateOpenRound(evidence, depths);
  const active = chain.currentRound?.status === ROUND_STATUS.ACTIVE;
  const allowedReasons = ['ROUND_ALREADY_ACTIVE','PREVIOUS_ROUND_NOT_SETTLED'];
  const blocked = decision.reasonCodes.find(code=>!active || !allowedReasons.includes(code));
  if (blocked) {
    fail(blocked, 'USDT review blocked', decision.reasonCodes);
  }
  const settlement = active ? computeSettlementPrecheck(evidence) : null;
  if (active && (chain.poolSchedule?.roundActive !== true || !settlement.canSubmitSettle || !BigInt(chain.currentRound.totalStakeRaw) ||
      now >= window.windowEndSec + policy.timing.abortTimeoutSeconds)) fail('SETTLEMENT_BLOCKED','unsafe settlement');
  return { evidence, decision, settlement, authorized:false, productionReady:false };
}

// Normalisation of chain / pool / fixture snapshots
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

function analyzeMarketSources(evidence, window, policy, asOfSec, add, usdt) {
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
  if (!usdt && out.gram.length < policy.sources.minIndependentGramSources) {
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
  return evaluateOpenRound(evidence, null);
}

function evaluateOpenRound(evidence, usdtDepths) {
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
  if (evidence.schema !== (usdtDepths ? 'a9-usdt-offline/1' : EVIDENCE_SCHEMA)) {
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
  const market = analyzeMarketSources(evidence, alignedWindow, policy, asOfSec, add, !!usdtDepths);

  // Pool / depth analysis
  let depth = null;
  let poolInfo = null;
  const pool = evidence.pool;
  if (usdtDepths) {
    depth = usdtDepths;
    poolInfo = evidence.markets.map(m => ({ address:m.address, observedAtSec:m.observedAtSec }));
  } else if (!isPlainObject(pool)) {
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
    // Reserve the verdict keys in their original JSON positions, then seal their values.
    const output = {
      ok, valid: ok, reasons, reasonCodes,
      readOnly: true, authorized: false, manualReviewRequired: true,
      ...extra,
    };
    output.ok = ok;
    output.valid = ok;
    return output;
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
    // Reserve the verdict keys in their original JSON positions, then seal their values.
    const output = {
      schema: RECEIPT_SCHEMA,
      ok,
      readOnly: true,
      authorized: false,
      manualReviewRequired: true,
      txHash: normalizeHexHash(txHash),
      reasons,
      reasonCodes,
      ...extra,
    };
    output.ok = ok;
    return output;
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

// ---------------------------------------------------------------------------
// D-04 owner-facing review report + threshold recommendation template (offline)
// ---------------------------------------------------------------------------
//
// The helpers below are deliberately READ-ONLY and OFFLINE:
//   * buildThresholdRecommendations() is a PENDING_OWNER_APPROVAL template, not a config and
//     never a production default (exampleOnly:true, productionDefault:false);
//   * buildReviewReport() only reads a preview (and optionally an unsigned proposal) object
//     that the caller already has; it performs no network or chain I/O, signs nothing and
//     broadcasts nothing. It recomputes hashes and per-source gaps for human review.

export const THRESHOLD_RECOMMENDATIONS_SCHEMA = 'a9-open-round-threshold-recommendations/1';
export const REPORT_SCHEMA = 'a9-open-round-report/1';
export const REPORT_SUMMARY_SCHEMA = 'a9-open-round-report-summary/1';

const FIXTURE_BANNER = '隔离样例，不是真实数据';

const REASON_GUIDES = Object.freeze({
  POLICY_INCOMPLETE: '策略缺少必填阈值字段；工具没有隐含生产默认值，停止并由业主补齐已批准值。',
  POLICY_INVALID: '策略字段值/类型/范围非法或包含未知字段；停止并修正受审配置。',
  CONFIG_INCOMPLETE: '配置缺少必填字段（如 RPC、池 getter/地址成对）；停止并补齐。',
  CONFIG_INVALID: '配置 schema/地址/字段非法；停止并修正。',
  CONFIG_MISMATCH: '提案/证据绑定的配置与当前复核配置不一致；作废并从新 preview 开始。',
  EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE: 'exampleOnly=true 的样例配置不能用于实时读取；改用 --example/--fixtures。',
  FIXTURE_NOT_EXAMPLE_ONLY: '隔离样例必须声明 exampleOnly=true；拒绝把它当真实数据。',
  FIXTURE_CONFIG_NOT_EXAMPLE_ONLY: '隔离样例内的配置必须 exampleOnly=true。',
  FIXTURE_SOURCE_LABEL_REQUIRED: '隔离样例来源必须标注 provider:"fixture" 且 origin 以 fixture:// 开头。',
  FIXTURE_INVALID: '隔离样例文件 schema/字段无效。',
  MODE_LABEL_INCONSISTENT: 'exampleOnly 标签在证据/预览/提案间不一致。',
  EVIDENCE_LABEL_INCONSISTENT: '证据标签与来源不一致。',
  EVIDENCE_MODE_INVALID: '证据模式非法。',
  EVIDENCE_INVALID: '证据结构无效，无法复算。',
  EVIDENCE_SCHEMA_INVALID: '证据 schema 不正确。',
  EVIDENCE_NOT_CANONICAL: '证据不是规范 JSON，可能被手工改动。',
  EVIDENCE_HASH_INVALID: '证据哈希格式无效。',
  EVIDENCE_HASH_MISMATCH: '证据哈希复算不一致：文件被修改或证据不完整；作废。',
  PREVIEW_INVALID: '预览文件结构无效。',
  PREVIEW_NOT_CANONICAL: '预览文件不是规范 JSON。',
  PREVIEW_HASH_MISMATCH: '预览哈希复算不一致：文件被修改；作废。',
  PREVIEW_NOT_ALLOWED: '预览 decision.allowed=false，不能生成待批提案；先解决阻断原因。',
  PREVIEW_DECISION_MISMATCH: '预览内决策/plan 与重新决策不一致；作废。',
  PREVIEW_EXPIRED: '预览已过期；重新采集 preview。',
  PROPOSAL_INVALID: '提案结构无效。',
  PROPOSAL_SCHEMA_INVALID: '提案 schema 不正确。',
  PROPOSAL_NOT_CANONICAL: '提案不是规范 JSON。',
  PROPOSAL_DIGEST_MISMATCH: '提案摘要复算不一致：文件被改动；作废。',
  PROPOSAL_EXPIRED: '提案已过期；作废并重新 preview→review→verify。',
  PROPOSAL_CREATED_AT_INVALID: '提案创建时间非法。',
  PROPOSAL_LABEL_INVALID: '提案 exampleOnly 标签非法。',
  APPROVER_REQUIRED: 'review 需要显式指定人工复核人 --approver。',
  APPROVER_INVALID: '复核人名称非法。',
  APPROVAL_STATE_INVALID: '审批状态非法；本工具只允许 PENDING_HUMAN_MULTISIG、approvedBy=null、空签名。',
  REPORT_INTEGRITY_FAILURE: '证据/预览/提案哈希复算不一致：文件可能已被改动，禁止据此复核、签名或开轮。',
  NOT_CANONICAL_JSON: '对象不是规范 JSON，拒绝计算哈希。',
  NOW_REQUIRED: '缺少当前时钟 nowSec。',
  CLOCK_BEFORE_EVIDENCE: '复核时钟早于证据时点；拒绝回填/倒签，检查本机时钟并重新 preview。',
  EVIDENCE_EXPIRED: '证据已过期。',
  EVIDENCE_AS_OF_INVALID: '证据 asOfSec 非法。',
  EVIDENCE_EXPIRY_INVALID: '证据过期时间非法。',
  EVIDENCE_EXPIRES_INVALID: '证据过期时间非法。',
  EXPIRY_MISMATCH: '有效期与证据不一致。',
  SOURCE_UNAVAILABLE: '行情来源失败或不可用（详见来源错误/技术信息）；不要补值，等待后重新只读采集。',
  SOURCE_TIMEOUT: '行情源请求超时。',
  SOURCE_HTTP_ERROR: '行情源返回非预期 HTTP 状态（可能 429/5xx）。',
  SOURCE_FETCH_FAILED: '行情源网络请求失败。',
  SOURCE_EMPTY: '行情源既无 24h 序列也无 GRAM/USD。',
  SOURCE_BAD_DATA: '行情源响应结构/字段不符合适配器要求。',
  SOURCE_INVALID: '行情源条目缺少 id/origin 等必要字段。',
  SOURCE_SERIES_INVALID: '24h 小时序列格式无效。',
  SOURCE_SERIES_UNVERIFIABLE: '24h 小时序列无法验证（窗口/对齐/样本）。',
  SOURCE_TIMESTAMP_INVALID: '来源快照 generatedAtSec 非法。',
  SOURCE_STALE: '来源快照过旧，超过 maxSampleAgeSeconds；重新采集。',
  SOURCE_FROM_FUTURE: '来源快照时间晚于复核时钟，超过 maxFutureSkewSeconds；检查时钟/来源，不采用。',
  SOURCE_GENERATED_BEFORE_WINDOW: '来源快照生成时间早于 24h 窗口结束；不能证明窗口已收盘，等待后重新采集。',
  SOURCE_DISAGREEMENT: '两源逐小时价格偏差超过 maxSourceGapBps；暂停并人工调查独立性与口径。',
  SOURCE_TWAP_DISAGREEMENT: '两源 24h TWAP 偏差超过 maxSourceGapBps；暂停。',
  GRAM_RATE_MISSING: 'GRAM/USD 独立来源不足（需要至少 2 个）。',
  GRAM_RATE_INVALID: 'GRAM/USD 读数非法。',
  GRAM_RATE_DISAGREEMENT: 'GRAM/USD 两源偏差超过 maxGramSourceGapBps；暂停。',
  DUPLICATE_SOURCE: '来源 id 重复或 origin 相同，不能算独立来源。',
  SOURCES_MISSING: 'evidence.sources 缺失或不是数组。',
  INSUFFICIENT_INDEPENDENT_SOURCES: '满足完整 24h 序列的独立 A9 来源不足（需要至少 2 个）。',
  INSUFFICIENT_SAMPLES: '某来源 24h 样本数不足（需要 24 个完整小时桶）。',
  WINDOW_NOT_COVERED: '行情未覆盖完整 24h 窗口。',
  HOUR_GAP_OR_DUPLICATE: '小时桶缺失/重复/乱序，或 endSec 与窗口不对齐；不插值、不补零。',
  WINDOW_MISALIGNED: '小时桶时间与预期窗口不对齐。',
  WINDOW_UNRESOLVED: '无法从链上状态推导 24h 窗口。',
  WINDOW_UNAVAILABLE: '无可用 TWAP 窗口，行情请求跳过。',
  TWAP_INVALID: 'TWAP 计算结果无效。',
  ABNORMAL_PRICE_JUMP: '同源相邻小时跳变超过 maxAdjacentJumpBps；暂停并核查错价/数据故障。',
  NO_POOL: '未配置或未部署 STON.fi A9/GRAM 池；禁止开轮。是否建池由业主人工决定，工具不建池、不加池。',
  POOL_NOT_DEPLOYED: '池地址未部署或账户未 active；禁止开轮。',
  POOL_ADDRESS_MISMATCH: '池地址与配置不一致；禁止开轮。',
  POOL_PROBE_FAILED: '池 getter 只读探测失败；禁止开轮并核对池地址/ABI。',
  POOL_SNAPSHOT_STALE: '池快照过旧；重新只读读取。',
  POOL_SNAPSHOT_FROM_FUTURE: '池快照时间超前；检查时钟/来源。',
  POOL_SNAPSHOT_INVALID: '池快照结构无效。',
  POOL_RESERVES_INVALID: '池储备缺失或非正；禁止开轮。',
  POOL_A9_RESERVE_BELOW_MINIMUM: '池 A9 储备低于 minPoolA9Raw；不得开轮。',
  POOL_GRAM_RESERVE_BELOW_MINIMUM: '池 GRAM 储备低于 minPoolGramNano；不得开轮。',
  POOL_DEPTH_TOO_LOW: '池较低一侧 USD 价值低于 minSideUsdE8 或储备不足；不得开轮，是否加池由业主决定。',
  POOL_DEPTH_UNVERIFIABLE: '池深度无法计算（储备/汇率/参数问题）；不得开轮。',
  POOL_SLIPPAGE_TOO_HIGH: '参考卖出估计滑点超过 maxSlippageBps；不得开轮。',
  POOL_PRICE_DISAGREEMENT: '池隐含价与主源最新小时价偏差超过 maxPoolSpotGapBps；暂停核查池/汇率/来源。',
  ROUND_ALREADY_ACTIVE: '当前已有 ACTIVE 轮次，不能再开轮；若处于观察/结算期，只读查看 settle-precheck 并人工处理。',
  CHAIN_STATE_INCONSISTENT: '链上轮次/预算/状态字段互不一致；停止并重新只读核对。',
  CHAIN_STATE_CHANGED: '复核时链上状态已变（快照哈希不一致）；旧提案作废，重新 preview。',
  CHAIN_SNAPSHOT_STALE: '链上快照过旧；重新只读读取。',
  CHAIN_SNAPSHOT_FROM_FUTURE: '链上快照时间超前；检查时钟/RPC。',
  CHAIN_SNAPSHOT_INVALID: '链上快照结构无效。',
  CHAIN_SNAPSHOT_HASH_MISMATCH: '链上快照哈希不一致。',
  CHAIN_STATE_NOT_CHECKED: '未执行当前链上快照比对（chainStateChecked=false）；真实签名前必须运行 verify-proposal --config。',
  PREVIOUS_ROUND_NOT_SETTLED: '上一轮尚未结算（未成功结束），不能开下一轮。',
  PREVIOUS_ROUND_SETTLED_TOO_EARLY: '上一轮结算时间早于观察期结束；不能作为后续定价依据。',
  OBSERVATION_WINDOW_NOT_COMPLETE: '当前复核时间尚未到上一轮观察窗口结束。',
  PREVIOUS_ROUND_ABORTED: '上一轮已中止；没有业主书面规则时拒绝开下一轮。',
  PREVIOUS_ROUND_NOT_SUCCEEDED: '上一轮不是 SUCCEEDED；默认策略要求上一轮成功结算。',
  PREVIOUS_ROUND_TIMING_INVALID: '上一轮 stakeCloseAt/结算时间等 timing 无效。',
  PENDING_DEPOSITS: '仍有待确认入金（DepositPending=250）；先处理 ack/bounce 或人工授权流程，期间不要开轮/结算。',
  BUDGET_NOT_READY: '奖励预算为 0 或未就绪；暂停并核对 get_reward_pool_budget/协议状态。',
  BUDGET_INCONSISTENT: '预算 getter 之间不一致；停止并人工核对。',
  PROTOCOL_ENDED: '协议已结束（endAt 已到）；不能再开轮。',
  ROUND_ID_OVERFLOW: '轮次号溢出或超出上限。',
  TIMING_CONFIG_MISMATCH: 'policy.timing 与链上治理/轮次时间不一致；停止并核对真实部署。',
  ROUND_OPENER_MISMATCH: '链上 roundOpener 与预期不一致；停止。',
  KEEPER_MISMATCH: '链上 keeper 与预期不一致；停止。',
  TEAM_WALLET_MISMATCH: '链上 teamWallet 与预期不一致；停止。',
  PRICING_UNAVAILABLE: '主源 24h TWAP 不可用，无法推导 base/target。',
  FIRST_ROUND_PRICE_MISMATCH: '首轮固定价不等于 0.00116→0.00174；拒绝。',
  FIRST_ROUND_FLAG_MISMATCH: '首轮标志/轮次号不一致。',
  TARGET_RULE_MISMATCH: '目标价不符合 ceil(3×base/2) 规则。',
  TARGET_OUTSIDE_CONTRACT_CORRIDOR: '目标价超出合约走廊 [floor(base×1.30), base×2.00]。',
  TARGET_OVERFLOW: '目标价溢出 uint128。',
  REQUESTED_TARGET_MISMATCH: '请求的目标价与规则推导值不一致。',
  REQUESTED_TARGET_INVALID: '请求的目标价非法。',
  INVALID_BASE_PRICE: '基准价必须为正。',
  INVALID_ADDRESS: '地址格式无效。',
  INVALID_FIELD: '字段无效。',
  INVALID_INTEGER: '整数字段无效。',
  INTEGER_OUT_OF_RANGE: '整数超出范围。',
  ROUND_ID_MISMATCH: '轮次号与链上状态/提案不一致。',
  ROUND_STATE_INVALID: '轮次状态非法。',
  ROUND_STATE_UNAVAILABLE: '无法读取轮次状态。',
  ROUND_NOT_OPENED: '轮次尚未开启。',
  OPEN_ROUND_BODY_MISSING: '提案缺少 OpenRound body。',
  OPEN_ROUND_BODY_INVALID: 'OpenRound body 字段无效。',
  OPEN_ROUND_BODY_MISMATCH: 'OpenRound body 重编码/哈希与提案不一致；作废。',
  PLAN_INVALID: 'plan 结构无效。',
  PLAN_MISMATCH: 'plan 与重新决策不一致；作废。',
  PLAN_FIELD_MISMATCH: 'plan 字段与规则不一致。',
  QUERY_ID_MISMATCH: 'queryId 与 evidenceHash/plan 不一致。',
  DECISION_FAILED: '规则决策失败。',
  DECISION_NOT_ALLOWED: '规则决策不允许开轮（allowed=false）。',
  TOO_EARLY: '尚未到结算/中止的允许时间，不能提前处理。',
  DISPUTED_HOUR: '两源对某观察小时是否达标或价格偏差存在分歧；暂停并人工核查。',
  OBSERVATION_DATA_REQUIRED: '缺少观察窗逐小时数据，不能结算。',
  OBSERVATION_DATA_INCOMPLETE: '观察窗逐小时数据不完整，不能结算。',
  NO_ACTIVE_ROUND: '当前没有 ACTIVE 轮次可观察/结算。',
  OBSERVATION_TIMING_NOT_HOURLY: '观察窗与小时桶/目标小时数不对齐，无法按小时计达标。',
  PRECHECK_UNAVAILABLE: '无法生成结算预检。',
});

function reasonGuide(code) {
  return REASON_GUIDES[code] || '未列入中文速查表的校验未通过；请按原因码查 docs/95 或暂停并交业主复核。';
}

/**
 * Build the owner-facing threshold recommendation template.
 * EXAMPLE ONLY: exampleOnly:true, productionDefault:false, PENDING_OWNER_APPROVAL.
 * This object is NOT an `a9-open-round-config/1` config. The tool never applies these
 * values unless the owner explicitly writes approved numbers into a reviewed live config.
 */
export function buildThresholdRecommendations() {
  const recommendations = [
    {
      key: 'twap.windowSeconds', configPath: 'policy.twap.windowSeconds', title: 'TWAP 窗口长度',
      recommendedInitial: 86400, unit: '秒',
      purpose: '固定 24h 等长小时桶窗口；首轮仅作健康与池价交叉，后续轮用于定价。',
      formula: 'windowStart = windowEnd - 86400。首轮 windowEnd = floor((asOf - firstRoundEndLagSeconds) / 3600) * 3600；后续轮 windowEnd = prevRound.stakeCloseAt + observationSeconds。',
      tooLoose: '不适用：缩短窗口会改变“上一轮 24h 均价 × 1.5”的业主规则。',
      tooTight: '不适用：拉长窗口同样偏离规则与 docs/25。',
    },
    {
      key: 'twap.bucketSeconds', configPath: 'policy.twap.bucketSeconds', title: 'TWAP 小时桶长度',
      recommendedInitial: 3600, unit: '秒',
      purpose: '24 个等长 1h 桶；与币安/OKX 1H K 线、docs/25 小时样本一致。',
      formula: 'bucket i 覆盖 [windowStart + i*3600, windowStart + (i+1)*3600)，endSec 严格等于 windowStart + (i+1)*3600。',
      tooLoose: '更粗的桶无法与 24h 小时均价口径、1H 行情和结算小时对齐。',
      tooTight: '更细的桶需 24h 仍为 24 桶则窗口 <24h，违反规则；至少不要改为非整点。',
    },
    {
      key: 'twap.minSamples', configPath: 'policy.twap.minSamples', title: '最少样本 / 小时覆盖',
      recommendedInitial: 24, unit: '个桶',
      purpose: '24 小时窗口必须 24 个连续、无缺、无重、无多余的小时桶；缺桶拒绝、不插值。',
      formula: '样本数 == windowSeconds / bucketSeconds == 24；检查 endSec 升序、连续且与 window 对齐。',
      tooLoose: '允许缺桶会造成 TWAP 只代表部分时段，容易被少数时段价格操纵。',
      tooTight: '固定 24 已是完整覆盖；不能超过 24 否则永远拒绝。',
    },
    {
      key: 'twap.firstRoundEndLagSeconds', configPath: 'policy.twap.firstRoundEndLagSeconds', title: '首轮窗口结束滞后',
      recommendedInitial: 0, unit: '秒',
      purpose: '首轮固定价不依赖 TWAP；该参数只决定健康证据窗截止到哪个已收盘整点。',
      formula: '首轮 windowEnd = floor((asOf - lag) / 3600) * 3600；lag 允许 0..3599。样例 asOf=00:01、lag=0 → 取截至 00:00 的 24 个已收盘小时。',
      tooLoose: 'lag 过大让证据窗更旧，但仍须满足 maxSampleAgeSeconds；可能错把上上个小时当最新。',
      tooTight: 'lag=0 时若所用来源小时线在整点后尚未发布，会因缺最后一桶被拒绝；可等 1–2 分钟后重采，或经业主批准设为 3600。',
    },
    {
      key: 'sources.minIndependentSources', configPath: 'policy.sources.minIndependentSources', title: '最少独立 A9 来源数',
      recommendedInitial: 2, unit: '个',
      purpose: '至少两个真正独立的来源同时提供完整 24h A9 小时序列；当前真实 A9 为 0 个。',
      formula: '来源 id 唯一且 origin（scheme://host/pathname）互不相同，且人工确认上游/运营方独立；逐小时与 TWAP 均核对。',
      tooLoose: '设为 1 等于单点行情，无法发现错价、断流或单源操纵。',
      tooTight: '2 是规则下限；3 更稳但当前没有已验收的真实 A9 来源，先不要空配。',
    },
    {
      key: 'sources.minIndependentGramSources', configPath: 'policy.sources.minIndependentGramSources', title: '最少独立 GRAM/USD 来源数',
      recommendedInitial: 2, unit: '个',
      purpose: '至少两个独立 GRAM/USD 读数，用于池两侧 USD 价值与池隐含价。GRAM 在 STON.fi 显示层映射到原生 TON（待业主确认同一资产）。',
      formula: '两个不同 origin 的 GRAM/USD 读数；|g_primary - g_other| × 10000 / g_primary ≤ maxGramSourceGapBps。',
      tooLoose: '单源汇率错价会把池深度与滑点算错，或让池隐含价交叉失效。',
      tooTight: 'GRAM 即期在不同交易所本身有报价差；2 源并设偏差上限是必要最低配。',
    },
    {
      key: 'sources.maxSourceGapBps', configPath: 'policy.sources.maxSourceGapBps', title: '两源逐小时/TWAP 最大偏差',
      recommendedInitial: 100, unit: 'bps（1 bp = 0.01%）',
      purpose: '主源与每个副源在 24 个逐小时价格及 24h TWAP 上的偏差上限。',
      formula: '|p_primary - p_other| × 10000 ≤ p_primary × maxSourceGapBps（逐小时与 TWAP 各自判定；以主源为分母）。',
      tooLoose: '允许两源明显不一致时仍开轮，等于放弃独立交叉；每源偏差可掩盖错价。',
      tooTight: '把正常基差/不同口径（小时收盘 vs 小时 TWAP）误判为冲突，导致频繁阻断。',
      recompute: 'fixture first：1/116000×10000=0.0862 bps；second：100/170001×10000=5.8823 bps，TWAP 5.8252 bps。100 bps 对样例有余量；真实 A9 尚无来源，未验证。',
    },
    {
      key: 'sources.maxGramSourceGapBps', configPath: 'policy.sources.maxGramSourceGapBps', title: 'GRAM/USD 两源最大偏差',
      recommendedInitial: 100, unit: 'bps',
      purpose: 'GRAM/USD 两个独立来源之间的即期偏差上限。',
      formula: '|g_primary - g_other| × 10000 ≤ g_primary × maxGramSourceGapBps。',
      tooLoose: '汇率口径错（GRAM vs 同名 jetton、旧 TON 交易对）可能漏检。',
      tooTight: '交易所即期买卖价差/更新时差会造成误阻断。',
      recompute: '2026-12-19 01:1x UTC 即期只读：Binance GRAMUSDT 0.7510、OKX GRAM-USDT 0.7515、CoinGecko the-open-network 0.749997、KuCoin 0.75、CMC 0.75150；对 Binance 最大差约 13.36 bps，均 <100 bps。仅为即期快照，不是 24h TWAP，也不是生产验收。',
    },
    {
      key: 'sources.maxAdjacentJumpBps', configPath: 'policy.sources.maxAdjacentJumpBps', title: '同源相邻小时最大跳变',
      recommendedInitial: 1200, unit: 'bps（12%）',
      purpose: '同源相邻整点小时价格的最大涨跌幅；用于发现错价、单位错误或数据故障。',
      formula: '|p_i - p_{i-1}| × 10000 ≤ p_{i-1} × maxAdjacentJumpBps，对 23 对相邻小时逐对检查。',
      tooLoose: '错价/小数点错位（如 10×）可能混入 24h TWAP，仍被放行。',
      tooTight: '新币早期真实波动可能超过 12%，会把正常行情误判为异常；首轮固定价不受此影响但仍会阻断健康检查。',
      recompute: 'fixture second 最大 170001→172001：2000/170001×10000=117.65 bps；first=0。1200 bps 是 docs/25 暂定 12%；真实 A9 上线后按实际小时波动 p99 复核。',
    },
    {
      key: 'sources.maxSampleAgeSeconds', configPath: 'policy.sources.maxSampleAgeSeconds', title: '行情/池/链快照最大年龄',
      recommendedInitial: 120, unit: '秒',
      purpose: '行情快照、池快照与链上快照距复核时钟 asOfSec 的最大年龄。',
      formula: 'asOfSec - generatedAtSec ≤ maxSampleAgeSeconds（池/链同样按 observedAtSec）。',
      tooLoose: '允许过旧快照，可能用已变化的池储备或来源数据开出错误价格。',
      tooTight: '真实网络/公共 RPC 抖动（TonCenter 无 key 易 429）会频繁误阻断；120s 是 docs/25 暂定。',
      recompute: 'fixture 来源 age=15s/14s、池=10s、链=5s，均 ≤120；真实 TonCenter 8 次突发只读探测出现 4 次 HTTP 429（Ratelimit exceed），实时前需 API key/限速/重试。',
    },
    {
      key: 'sources.maxFutureSkewSeconds', configPath: 'policy.sources.maxFutureSkewSeconds', title: '允许的未来时钟偏移',
      recommendedInitial: 0, unit: '秒',
      purpose: '快照/链上时间早于本地时钟的容差；拒绝来自未来或时钟异常的数据。',
      formula: 'generatedAtSec - asOfSec ≤ maxFutureSkewSeconds（同时检查链/池 observedAtSec）。',
      tooLoose: '容忍未来时间戳会让伪造/错误时钟的来源通过新鲜度检查。',
      tooTight: '0 要求本机 NTP 与 RPC 时钟基本一致；若出现系统时钟漂移，应先校准时钟而不是放宽。',
    },
    {
      key: 'sources.maxPoolSpotGapBps', configPath: 'policy.sources.maxPoolSpotGapBps', title: '池隐含价 vs 主源最新小时价偏差',
      recommendedInitial: 500, unit: 'bps（5%）',
      purpose: '池储备隐含的 A9 价与主源最新小时价的交叉核对，发现错池/错汇率/陈旧池。',
      formula: '|reserveGram × gramUsdE8 / reserveA9 - primaryLatestHourPrice| × 10000 ≤ primaryLatestHourPrice × maxPoolSpotGapBps。',
      tooLoose: '允许池价与外部行情长期脱节（可能错池、池被搬空或汇率错）。',
      tooTight: '真实池会随交易偏移；5% 初始宽限约 5× 源间偏差，等真实池有成交后再收紧。',
      recompute: 'fixture first/second：500 bps 上限，实际 0 bps。EX: 若真实池为 1,000,000 A9 / 1,544 GRAM、GRAM=0.7515，隐含价 116031 E8，对 116000 偏差约 2 bps → 通过。',
    },
    {
      key: 'depth.minSideUsdE8', configPath: 'policy.depth.minSideUsdE8', title: '池较低一侧最低 USD 价值',
      recommendedInitial: '100000000000', unit: 'USD E8（= $1,000.00）',
      purpose: '池两侧中较低一侧的 USD 价值下限；docs/25 的演练警戒线。',
      formula: 'min(floor(reserveA9Raw × a9UsdE8 / 1e9), floor(reserveGramNano × gramUsdE8 / 1e9)) ≥ minSideUsdE8。',
      tooLoose: '池太浅，单笔大额卖出滑点/操纵成本低，开轮价格容易被操纵。',
      tooTight: '需要更多 GRAM/资金占用；当前 GRAM ≈ $0.75，$1,000 对应约 1,331 GRAM，若同时要求与 1,000,000 A9 等值（$1,160）则约需 1,544 GRAM。',
      recompute: 'fixture 两侧各 $1,160（1,000,000 A9 × 0.00116；580 GRAM × 2.0）；上界通过：$1,160 ≥ $1,000。真实建池按当时 GRAM/USD 重算，不沿用 2 USD 假设。',
    },
    {
      key: 'depth.minPoolA9Raw', configPath: 'policy.depth.minPoolA9Raw', title: '池最小 A9 储备',
      recommendedInitial: '1000000000000000', unit: 'raw（= 1,000,000 A9）',
      purpose: '池 A9 储备下限；用 docs/25 初始池 1,000,000 A9 作为起点。',
      formula: 'reserveA9Raw ≥ minPoolA9Raw；在首轮 base 0.00116 下 1,000,000 A9 的 A9 侧价值=$1,160。',
      tooLoose: 'A9 储备过低时 1,000 A9 参考卖单滑点可能超限，且深度不足。',
      tooTight: '需要更多 A9 初始池；若仅满足 $1,000 下限，最低约 862,069 A9。',
      recompute: '1,000,000 × 0.00116 = $1,160；仅达 $1,000 所需 A9 = $1,000/0.00116 ≈ 862,069 A9。是否按 1,000,000 建池由业主按资金/销售款决定。',
    },
    {
      key: 'depth.minPoolGramNano', configPath: 'policy.depth.minPoolGramNano', title: '池最小 GRAM 储备',
      recommendedInitial: '1544000000000', unit: 'nano GRAM（= 1,544 GRAM）',
      purpose: '池 GRAM 储备下限。因 2026-12-19 实时 GRAM≈0.7515 USD，不能沿用 docs/25 假设 2 USD 时的 580 GRAM。',
      formula: '若要求 1,000,000 A9 在首轮 0.00116 下等值：GRAM_min = ceil(1,000,000 × 0.00116 / gramUsd) ≈ 1,544 GRAM（0.7515 时）；仅达 $1,000 下限需 ≈1,331 GRAM。建池时按当时价重算。',
      tooLoose: 'GRAM 储备过低会让池隐含价显著低于 base，触发池价差阻断；580 GRAM@0.7515 仅约 $436。',
      tooTight: '需要业主准备更多 GRAM；GRM 价格变动时静态下限可能需重新审批。',
      recompute: '1,000,000 × 0.00116 / 0.7515 = 1,543.5795 GRAM → 向上取整 1,544 GRAM。此时池隐含价 = 1,544 × 0.7515 / 1,000,000 = 0.00116031 ≈ 116031 E8（对 116000 约 2 bps）。',
    },
    {
      key: 'depth.referenceSellA9Raw', configPath: 'policy.depth.referenceSellA9Raw', title: '滑点估算参考卖出 A9',
      recommendedInitial: '1000000000000', unit: 'raw（= 1,000 A9）',
      purpose: '滑点估算的单笔卖出规模；必须与业主预计的单笔/运营卖出规模匹配，不是行情阈值。',
      formula: '按常积池：inEff = sell × (10000 - swapFeeBps) / 10000；outGram = reserveGram × inEff / (reserveA9 + inEff)；slippageBps = 10000 - floor(outGram × reserveA9 × 10000 / (sell × reserveGram))。',
      tooLoose: '参考卖单太小会低估真实大额卖出的滑点；太大则会因非代表性小额被误阻断。',
      tooTight: '不适用：这是输入规模，不是越紧越安全；由业主按运营规模确定。',
      recompute: '样例 1,000 A9 占 1,000,000 A9 池 0.1%，fixture 滑点 40 bps。300 bps 上限下，1,000,000 A9 池单笔约可到 27,918 A9；100 bps 上限约 7,091 A9。',
    },
    {
      key: 'depth.maxSlippageBps', configPath: 'policy.depth.maxSlippageBps', title: '参考卖出最大滑点',
      recommendedInitial: 300, unit: 'bps（3%）',
      purpose: '按参考卖单估算的常积滑点上限；超过则视为池深度不足。',
      formula: 'slippageBps（见 referenceSellA9Raw 公式）≤ maxSlippageBps。',
      tooLoose: '允许池很浅或参考卖单相对池过大，实际交易冲击成本高。',
      tooTight: '正常参考卖单即被阻断；fixture 1,000 A9→40 bps，300 bps 有 260 bps 余量。',
      recompute: '1,000,000 A9 池、30 bps fee：卖 1,000 A9→40 bps；卖 7,091 A9→100 bps；卖 27,918 A9→300 bps；卖 28,000 A9→301 bps（不通过）。',
    },
    {
      key: 'depth.swapFeeBps', configPath: 'policy.depth.swapFeeBps', title: '滑点估算用池手续费',
      recommendedInitial: 30, unit: 'bps（0.30%）',
      purpose: '滑点估算的保守手续费假设；真实 STON.fi 池/路由费率与 A9 池类型尚未验收。',
      formula: 'inEff = sell × (10000 - swapFeeBps) / 10000；用于 outGram 与 slippageBps 计算。',
      tooLoose: '低估手续费→低估实际成本/滑点。',
      tooTight: '高估手续费→滑点略高，容易误阻断但更保守；确认实际费率后应按真实值更新。',
      recompute: 'STON.fi 公开 /v1/pools 快照样本字段：lp_fee=7、protocol_fee=3（单位/含义待 ABI 验收）；当前 30 bps 比样本更高、偏保守。真实 A9 池费率未知。',
    },
    {
      key: 'validitySeconds', configPath: 'policy.validitySeconds', title: 'preview/提案有效期',
      recommendedInitial: 900, unit: '秒',
      purpose: '自 asOfSec 起 preview 与待批提案的有效期；review 与 verify-proposal 都强制 now ≤ expiresAtSec。',
      formula: 'expiresAtSec = asOfSec + validitySeconds；now ∈ [asOfSec, expiresAtSec]。',
      tooLoose: '证据/提案可被更久后复用；链上状态变化靠 verify-proposal 重查，人工误用旧签名风险上升。',
      tooTight: 'docs/25 暂定 300s 对 2/3 人工多签偏紧（5 分钟内完成两方复核/签名很难），会反复重采。',
      recompute: '建议起点 900s（15 分钟），并强制签名前重新运行 verify-proposal；若实际多签流程超过 15 分钟，作废重采而不是放宽。300s 仅为 docs/25 历史暂定值，不是生产默认。',
    },
    {
      key: 'requirePreviousRoundSucceeded', configPath: 'policy.requirePreviousRoundSucceeded', title: '要求上一轮 SUCCEEDED',
      recommendedInitial: true, unit: '布尔',
      purpose: '后续轮默认只允许在上一轮成功结算后开启；FAILED/ABORTED 后的定价/开启规则须业主另行书面确认。',
      formula: 'prevRound.status == SUCCEEDED 且 minQualifiedCandles 一致；否则拒绝（PREVIOUS_ROUND_NOT_SUCCEEDED / ABORTED）。',
      tooLoose: '允许失败/中止轮直接开下一轮会把未结/异常状态带入定价，可能沿用无效 TWAP。',
      tooTight: '若业主确认失败/中止后也要继续，需要书面新规则并改工具；默认保守拒绝。',
    },
    {
      key: 'timing.stakeDurationSeconds', configPath: 'policy.timing.stakeDurationSeconds', title: '锁仓时长（timing）',
      recommendedInitial: 86400, unit: '秒',
      purpose: '与常规档 timing 对齐；真实部署参数需核对。',
      formula: '来自 V174_TIMING_PROFILES.regular / 部署记录；无直接 getter 暴露，需部署确认后写入。',
      tooLoose: '与真实合约不一致会使窗口/结算时间判断错误。', tooTight: '同上；必须等于真实部署。',
    },
    {
      key: 'timing.observationSeconds', configPath: 'policy.timing.observationSeconds', title: '观察时长（timing）',
      recommendedInitial: 43200, unit: '秒',
      purpose: '决定后续轮 24h TWAP 窗口的结束位置和各观察小时桶；必须与真实部署一致。',
      formula: '后续轮 windowEnd = prevRound.stakeCloseAt + observationSeconds；观察窗 [stakeCloseAt, stakeCloseAt+observationSeconds]。',
      tooLoose: '错配会让窗口锚点偏移，TWAP 不再对应合约冲价期。', tooTight: '错配同样会锚错窗口；不能自行猜测。',
    },
    {
      key: 'timing.abortTimeoutSeconds', configPath: 'policy.timing.abortTimeoutSeconds', title: '超时中止等待（timing）',
      recommendedInitial: 604800, unit: '秒',
      purpose: '须与链上 get_governance_config.abortTimeoutSeconds 完全一致；用于 AbortRound 只读提示。',
      formula: 'abortEligibleAtSec = stakeCloseAt + observationSeconds + abortTimeoutSeconds；与治理 getter 比对。',
      tooLoose: '错配会让超时提示提前/过晚。', tooTight: '错配会误报可中止时间；必须等真实部署确认。',
    },
    {
      key: 'timing.candleCount', configPath: 'policy.timing.candleCount', title: '观察小时桶数（timing）',
      recommendedInitial: 12, unit: '个',
      purpose: '常规档观察 12 个小时桶；须与真实部署/观察时长对齐。',
      formula: 'candleCount = observationSeconds / bucketSeconds（43200/3600 = 12）。',
      tooLoose: '与真实部署不一致会导致结算达标数口径错误。', tooTight: '同上；需部署确认。',
    },
    {
      key: 'timing.minQualifiedCandles', configPath: 'policy.timing.minQualifiedCandles', title: '通过所需最少达标小时数',
      recommendedInitial: 8, unit: '个',
      purpose: '常规档 12 个观察小时中需 ≥8 个达到 target；须与真实部署/结算口径一致。',
      formula: 'qualifiedCandles ≥ minQualifiedCandles（docs/25 示例 8）；合约只接受治理提交的 qualifiedCandles，不自行数行情。',
      tooLoose: '与真实规则不一致会把未达标轮次误判为通过。', tooTight: '同上；真实值须部署确认。',
    },
    {
      key: 'timing.vestingSeconds', configPath: 'policy.timing.vestingSeconds', title: '线性释放时长（timing）',
      recommendedInitial: 1209600, unit: '秒',
      purpose: '须与 get_round.vestingSeconds / 真实部署一致。',
      formula: '与 get_round 返回的 vestingSeconds 比对（TIMING_CONFIG_MISMATCH）。',
      tooLoose: '错配会误判轮次参数。', tooTight: '同上；必须等于真实部署。',
    },
    {
      key: 'timing.earlyWindowSeconds', configPath: 'policy.timing.earlyWindowSeconds', title: '早鸟窗口（timing）',
      recommendedInitial: 21600, unit: '秒',
      purpose: '须与 get_round.earlyWindowSeconds / 真实部署一致。',
      formula: '与 get_round 返回的 earlyWindowSeconds 比对（TIMING_CONFIG_MISMATCH）。',
      tooLoose: '错配会误判轮次参数。', tooTight: '同上；必须等于真实部署。',
    },
  ];

  return {
    schema: THRESHOLD_RECOMMENDATIONS_SCHEMA,
    exampleOnly: true,
    productionDefault: false,
    status: 'PENDING_OWNER_APPROVAL',
    notAConfig: true,
    title: 'A9 v17.5 D-04 开轮阈值建议模板（仅建议，不是生产配置）',
    note: '本模板由 open-round.mjs thresholds-example 生成，所有数值均为“起点建议/待业主审批”，不是生产默认、不是已批准配置，也不能直接作为 a9-open-round-config/1 使用。当前工具没有隐含生产默认：live 配置缺少任一 policy 字段 → POLICY_INCOMPLETE；exampleOnly=true → 拒绝实时 preview。真实 A9 主网尚未部署、无真实 A9/GRAM 池、无已验收的真实 A9 独立行情源 → 真实开轮必须保持禁止。',
    approvalRequired: '业主逐项书面批准后，由业主/运维把批准的数值写入受审 live config；本工具不修改 config、不自动开轮。',
    basis: '示例计算来自隔离 fixture（docs/25）与 2026-12-19 01:1x UTC 对公开只读接口的探测；均非生产验收。',
    fixtureRecompute: {
      note: '以下为 docs/25 隔离 fixture 的复算值（exampleOnly），用于理解阈值量级，不是真实 A9 市场数据。',
      first: {
        maxSourceGapBps: 0.0862, maxTwapGapBps: 0.0862, maxGramSourceGapBps: 5,
        maxAdjacentJumpBps: 0, referenceSellSlippageBps: 40, lowerSideUsd: '1160.00', poolSpotGapBps: 0,
      },
      second: {
        maxSourceGapBps: 5.8823, maxTwapGapBps: 5.8252, maxGramSourceGapBps: 10,
        maxAdjacentJumpBps: 117.65, referenceSellSlippageBps: 40, lowerSideUsd: '1740.01', poolSpotGapBps: 0,
      },
      liveGramSpot: {
        observedAtUtc: '2026-12-19T01:15Z',
        values: {
          'binance GRAMUSDT': '0.7510', 'okx GRAM-USDT': '0.7515', 'coingecko the-open-network': '0.749997',
          'kucoin GRAM-USDT': '0.75', 'coinmarketcap gram': '0.7515007',
        },
        maxGapVsBinanceBps: 13.36,
        note: '仅即期价快照交叉（非 24h TWAP）；用于说明 GRAM 现价约 0.75 USD，不是生产验收。',
      },
      poolFundingRecalc: {
        note: 'docs/25 以 GRAM=2 USD 假设的 580 GRAM 不能直接用于当前真实建池测算；以下为按 0.7515 USD/GRAM 的静态示例，业主建池前须按当时价格重算。',
        gramUsd: '0.7515',
        a9Pool: '1,000,000 A9',
        baseUsdPerA9: '0.00116',
        equalValueGram: '1,544 GRAM (implied price ≈ 116031 E8, ≈2 bps vs 116000)',
        minSide1000UsdGram: '≈1,331 GRAM',
        referenceSell1000A9SlippageBps: '40 (1,000,000 A9 pool, 30 bps fee)',
      },
    },
    recommendations: recommendations.map((row) => ({ ...row, ownerApprovalRequired: true })),
  };
}

// --- report formatting helpers -------------------------------------------------

function groupDigits(digits) {
  return String(digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function reportUnits(raw, decimals = 0) {
  if (raw === null || raw === undefined) return '—';
  let s;
  try { s = BigInt(raw).toString(); } catch { return String(raw); }
  let neg = false;
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  s = s.padStart(decimals + 1, '0');
  const intPart = s.slice(0, s.length - decimals) || '0';
  const frac = decimals > 0 ? s.slice(s.length - decimals).replace(/0+$/, '') : '';
  return `${neg ? '-' : ''}${intPart}${frac ? `.${frac}` : ''}`;
}

function reportGrouped(raw, decimals = 0) {
  const s = reportUnits(raw, decimals);
  if (s === '—') return s;
  const [i, f] = s.split('.');
  return `${groupDigits(i)}${f === undefined ? '' : `.${f}`}`;
}

function reportPriceE8(raw) {
  if (raw === null || raw === undefined) return '—';
  return reportUnits(raw, 8);
}

function reportUsdAmount(raw) {
  if (raw === null || raw === undefined) return '—';
  const s = reportUnits(raw, 8);
  const [i, f = ''] = s.split('.');
  return `$${groupDigits(i)}.${(f + '00').slice(0, 2)}`;
}

function reportBps(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  return `${v < 10 ? v.toFixed(4) : v.toFixed(2)} bps`;
}

function reportGapBps(primaryRaw, otherRaw) {
  try {
    const p = BigInt(primaryRaw);
    const o = BigInt(otherRaw);
    if (p <= 0n) return null;
    const abs = p >= o ? p - o : o - p;
    return Number((abs * 10000n * 10000n) / p) / 10000;
  } catch {
    return null;
  }
}

function reportGapWithin(primaryRaw, otherRaw, limitBps) {
  try {
    const p = BigInt(primaryRaw);
    const o = BigInt(otherRaw);
    if (p <= 0n) return false;
    const abs = p >= o ? p - o : o - p;
    return abs * 10000n <= p * BigInt(limitBps);
  } catch {
    return false;
  }
}

function reportTimeUtc(sec) {
  if (!Number.isSafeInteger(sec) || sec <= 0) return '—';
  return new Date(sec * 1000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function reportTimeCst(sec) {
  if (!Number.isSafeInteger(sec) || sec <= 0) return '—';
  return `${new Date((sec + 8 * 3600) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC+8`;
}

function reportTimeBoth(sec) {
  if (!Number.isSafeInteger(sec) || sec <= 0) return '—';
  return `${reportTimeUtc(sec)} / ${reportTimeCst(sec)}`;
}

const ROUND_STATUS_TEXT = Object.freeze({
  0: 'UNOPENED（未开启）',
  1: 'ACTIVE（进行中）',
  2: 'SUCCEEDED（已成功结算）',
  3: 'FAILED（未达标）',
  4: 'ABORTED（已中止）',
});

function reportRoundStatusText(status) {
  return ROUND_STATUS_TEXT[Number(status)] ?? `未知状态 ${String(status)}`;
}

function reportStripInternal(info) {
  const { _map: _map, _hours: _hours, ...rest } = info;
  return rest;
}

/**
 * Recompute the per-source / per-pair facts shown on the owner review page.
 * Pure function over evidence + decision.calculation; no network.
 */
function analyzeSourcesForReport(evidence, calculation) {
  const sources = Array.isArray(evidence?.sources) ? evidence.sources.filter(isPlainObject) : [];
  const policy = isPlainObject(evidence?.policy) ? evidence.policy : {};
  const sp = isPlainObject(policy.sources) ? policy.sources : {};
  const window = isPlainObject(evidence?.window) ? evidence.window : null;
  const asOfSec = Number.isSafeInteger(evidence?.asOfSec) ? evidence.asOfSec : null;
  const bucketSeconds = window?.bucketSeconds ?? policy.twap?.bucketSeconds ?? 3600;
  const expectedBuckets = window?.expectedBuckets ?? null;
  const expectedEnds = window && Number.isSafeInteger(window.windowStartSec)
    ? Array.from({ length: window.expectedBuckets }, (_, i) => window.windowStartSec + (i + 1) * window.bucketSeconds)
    : null;
  const expectedSet = expectedEnds ? new Set(expectedEnds) : null;
  const maxAge = Number.isSafeInteger(sp.maxSampleAgeSeconds) ? sp.maxSampleAgeSeconds : null;
  const maxFuture = Number.isSafeInteger(sp.maxFutureSkewSeconds) ? sp.maxFutureSkewSeconds : null;
  const maxJump = Number.isSafeInteger(sp.maxAdjacentJumpBps) ? sp.maxAdjacentJumpBps : null;
  const maxGap = Number.isSafeInteger(sp.maxSourceGapBps) ? sp.maxSourceGapBps : null;
  const maxGramGap = Number.isSafeInteger(sp.maxGramSourceGapBps) ? sp.maxGramSourceGapBps : null;

  const infoById = new Map();
  const infoFor = (src) => {
    const id = String(src?.id ?? 'unknown');
    if (infoById.has(id)) return infoById.get(id);
    const hours = [];
    for (const h of Array.isArray(src?.hours) ? src.hours : []) {
      let endSec;
      let price;
      if (Array.isArray(h)) { endSec = Number(h[0]); price = h[1]; }
      else if (isPlainObject(h)) { endSec = Number(h.endSec); price = h.priceUsdE8; }
      if (Number.isSafeInteger(endSec)) hours.push({ endSec, priceUsdE8: String(price) });
    }
    hours.sort((a, b) => a.endSec - b.endSec);
    const map = new Map(hours.map((h) => [h.endSec, h.priceUsdE8]));
    const generatedAtSec = Number.isSafeInteger(Number(src?.generatedAtSec)) ? Number(src.generatedAtSec) : null;
    const ageSec = asOfSec !== null && generatedAtSec !== null ? asOfSec - generatedAtSec : null;
    const ageOk = ageSec === null || maxAge === null ? null : ageSec <= maxAge;
    const futureOk = generatedAtSec === null || maxFuture === null || asOfSec === null ? null : generatedAtSec <= asOfSec + maxFuture;
    let sum = 0n;
    let sumOk = true;
    for (const h of hours) {
      try { sum += BigInt(h.priceUsdE8); } catch { sumOk = false; break; }
    }
    const complete = expectedBuckets === null ? hours.length > 0 : hours.length === expectedBuckets;
    const twap = sumOk && complete && hours.length > 0 ? (sum / BigInt(hours.length)).toString() : null;
    let maxJumpValue = null;
    let maxJumpEndSec = null;
    let jumpOk = maxJump === null ? null : true;
    let pairCount = 0;
    for (let i = 1; i < hours.length; i += 1) {
      if (bucketSeconds && hours[i].endSec - hours[i - 1].endSec !== bucketSeconds) continue;
      try {
        const p = BigInt(hours[i - 1].priceUsdE8);
        const c = BigInt(hours[i].priceUsdE8);
        const abs = p >= c ? p - c : c - p;
        const bps = Number((abs * 10000n * 10000n) / p) / 10000;
        pairCount += 1;
        if (maxJumpValue === null || bps > maxJumpValue) { maxJumpValue = bps; maxJumpEndSec = hours[i].endSec; }
        if (maxJump !== null && abs * 10000n > p * BigInt(maxJump)) jumpOk = false;
      } catch {
        if (maxJump !== null) jumpOk = false;
      }
    }
    let missingCount = null;
    let extraCount = null;
    let coverageOk = null;
    if (expectedEnds) {
      missingCount = expectedEnds.filter((e) => !map.has(e)).length;
      extraCount = hours.filter((h) => !expectedSet.has(h.endSec)).length;
      coverageOk = missingCount === 0 && extraCount === 0;
    }
    const info = {
      id,
      origin: src.origin ?? null,
      provider: src.provider ?? null,
      priceBasis: src.priceBasis ?? null,
      label: src.label ?? null,
      rawDigest: src.rawDigest ?? null,
      generatedAtSec,
      ageSec,
      ageOk,
      futureOk,
      generatedBeforeWindow: window && generatedAtSec !== null ? generatedAtSec < window.windowEndSec : null,
      sampleCount: hours.length,
      expectedBuckets,
      coverageOk,
      missingCount,
      extraCount,
      twap,
      maxJumpBps: maxJumpValue,
      maxJumpEndSec,
      jumpOk,
      jumpPairCount: pairCount,
      gramUsdE8: src.gramUsdE8 !== undefined && src.gramUsdE8 !== null ? String(src.gramUsdE8) : null,
      _map: map,
      _hours: hours,
    };
    infoById.set(id, info);
    return info;
  };
  for (const s of sources) infoFor(s);

  const calcSources = isPlainObject(calculation?.sources) ? calculation.sources : {};
  const a9FromCalc = Array.isArray(calcSources.a9Candidates)
    ? calcSources.a9Candidates.filter((id) => infoById.has(id) && infoById.get(id).sampleCount > 0)
    : [];
  const allA9 = [...infoById.values()].filter((i) => i.sampleCount > 0).map((i) => i.id);
  const candidateIds = a9FromCalc.length ? a9FromCalc : allA9;
  const primaryId = calcSources.primarySourceId && candidateIds.includes(calcSources.primarySourceId)
    ? calcSources.primarySourceId
    : (candidateIds[0] ?? null);
  const secondaryIds = candidateIds.filter((id) => id !== primaryId);
  const primary = primaryId ? infoById.get(primaryId) : null;

  const pairRows = [];
  for (const sid of secondaryIds) {
    const other = infoById.get(sid);
    if (!other) continue;
    let rowMax = null;
    let rowMaxEnd = null;
    let compared = 0;
    let allWithin = maxGap === null ? null : true;
    const ends = expectedEnds ?? [...new Set([...(primary?._hours.map((h) => h.endSec) ?? []), ...other._hours.map((h) => h.endSec)])].sort((a, b) => a - b);
    for (const end of ends) {
      const p = primary?._map.get(end);
      const o = other._map.get(end);
      if (p === undefined || o === undefined) continue;
      compared += 1;
      const bps = reportGapBps(p, o);
      if (bps !== null && (rowMax === null || bps > rowMax)) { rowMax = bps; rowMaxEnd = end; }
      if (maxGap !== null && !reportGapWithin(p, o, maxGap)) allWithin = false;
    }
    let twapGap = null;
    let twapWithin = null;
    if (primary?.twap && other.twap) {
      twapGap = reportGapBps(primary.twap, other.twap);
      if (maxGap !== null) twapWithin = reportGapWithin(primary.twap, other.twap, maxGap);
    }
    const comparedAll = expectedBuckets !== null ? compared === expectedBuckets : compared > 0;
    const ok = maxGap === null || rowMax === null ? null : (comparedAll && allWithin === true && twapWithin !== false);
    pairRows.push({
      primaryId,
      secondaryId: sid,
      compared,
      expectedBuckets,
      maxGapBps: rowMax,
      maxGapHourEndSec: rowMaxEnd,
      hoursWithin: maxGap === null ? null : allWithin,
      twapGapBps: twapGap,
      twapWithin,
      limitBps: maxGap,
      ok,
    });
  }

  const hourlyEnds = expectedEnds
    ?? [...new Set([
      ...(primary?._hours.map((h) => h.endSec) ?? []),
      ...secondaryIds.flatMap((id) => infoById.get(id)?._hours.map((h) => h.endSec) ?? []),
    ])].sort((a, b) => a - b);
  const hourlyRows = hourlyEnds.map((end) => {
    const pr = primary?._map.get(end) ?? null;
    const secondaries = secondaryIds.map((sid) => {
      const o = infoById.get(sid)?._map.get(end) ?? null;
      let bps = null;
      let within = null;
      if (pr !== null && o !== null) {
        bps = reportGapBps(pr, o);
        if (maxGap !== null) within = reportGapWithin(pr, o, maxGap);
      }
      return { id: sid, priceUsdE8: o, gapBps: bps, withinLimit: within };
    });
    return { endSec: end, primaryPriceUsdE8: pr, secondaries };
  });

  const gramFromCalc = Array.isArray(calcSources.gramCandidates)
    ? calcSources.gramCandidates.filter((id) => infoById.has(id) && infoById.get(id).gramUsdE8 !== null)
    : [];
  const gramInfoList = [...infoById.values()].filter((i) => i.gramUsdE8 !== null);
  const gramIds = gramFromCalc.length ? gramFromCalc : gramInfoList.map((i) => i.id);
  const primaryGramId = calcSources.primaryGramSourceId && gramIds.includes(calcSources.primaryGramSourceId)
    ? calcSources.primaryGramSourceId
    : (gramIds[0] ?? null);
  const primaryGram = primaryGramId ? infoById.get(primaryGramId) : null;
  const gramRows = gramInfoList.map((i) => {
    let gapBps = null;
    let withinLimit = null;
    if (primaryGram && i.id !== primaryGramId && primaryGram.gramUsdE8 !== null && i.gramUsdE8 !== null) {
      gapBps = reportGapBps(primaryGram.gramUsdE8, i.gramUsdE8);
      if (maxGramGap !== null) withinLimit = reportGapWithin(primaryGram.gramUsdE8, i.gramUsdE8, maxGramGap);
    }
    return {
      ...reportStripInternal(i),
      gramUsdText: reportPriceE8(i.gramUsdE8),
      gapBps,
      withinLimit,
      isPrimary: i.id === primaryGramId,
    };
  });

  return {
    primarySourceId: primaryId,
    primaryGramSourceId: primaryGramId,
    candidateIds,
    secondaryIds,
    sourceRows: [...infoById.values()].filter((i) => i.sampleCount > 0).map(reportStripInternal),
    gramRows,
    pairRows,
    hourlyRows,
    sourceErrors: (Array.isArray(evidence?.sourceErrors) ? evidence.sourceErrors : []).map((e) => ({
      id: e?.id ?? 'unknown',
      code: e?.code ?? 'SOURCE_UNAVAILABLE',
      chinese: reasonGuide(e?.code ?? 'SOURCE_UNAVAILABLE'),
      message: e?.message ?? '',
    })),
    thresholds: {
      minIndependentSources: sp.minIndependentSources ?? null,
      minIndependentGramSources: sp.minIndependentGramSources ?? null,
      maxSourceGapBps: maxGap,
      maxGramSourceGapBps: maxGramGap,
      maxAdjacentJumpBps: maxJump,
      maxSampleAgeSeconds: maxAge,
      maxFutureSkewSeconds: maxFuture,
      maxPoolSpotGapBps: sp.maxPoolSpotGapBps ?? null,
    },
  };
}

function buildDepthCheckRows(depth) {
  if (!depth) return [];
  const th = depth.thresholds ?? {};
  const checks = depth.checks ?? {};
  const defs = [
    ['minReserveA9', 'A9 储备 ≥ 下限', `${reportGrouped(depth.reserveA9Raw, 9)} A9（${depth.reserveA9Raw} raw）`, `≥ ${reportGrouped(th.minPoolA9Raw, 9)} A9（${th.minPoolA9Raw} raw）`],
    ['minReserveGram', 'GRAM 储备 ≥ 下限', `${reportGrouped(depth.reserveGramNano, 9)} GRAM（${depth.reserveGramNano} nano）`, `≥ ${reportGrouped(th.minPoolGramNano, 9)} GRAM（${th.minPoolGramNano} nano）`],
    ['minA9SideUsd', 'A9 侧 USD 价值 ≥ 下限', reportUsdAmount(depth.a9SideUsdE8), `≥ ${reportUsdAmount(th.minSideUsdE8)}`],
    ['minGramSideUsd', 'GRAM 侧 USD 价值 ≥ 下限', reportUsdAmount(depth.gramSideUsdE8), `≥ ${reportUsdAmount(th.minSideUsdE8)}`],
    ['maxSlippage', '参考卖出估计滑点 ≤ 上限', `${depth.referenceSell?.slippageBps ?? '—'} bps`, `≤ ${th.maxSlippageBps ?? '—'} bps`],
    ['maxPoolSpotGap', '池隐含价 vs 主源最新小时价 ≤ 上限', reportBps(Number(depth.poolSpotGapBps)), `≤ ${th.maxPoolSpotGapBps ?? '—'} bps`],
  ];
  return defs.map(([key, label, actual, limit]) => ({ key, label, actual, limit, pass: checks[key] === true }));
}

function buildPolicyRows(policy) {
  const p = isPlainObject(policy) ? policy : {};
  const tw = isPlainObject(p.twap) ? p.twap : {};
  const s = isPlainObject(p.sources) ? p.sources : {};
  const d = isPlainObject(p.depth) ? p.depth : {};
  const t = isPlainObject(p.timing) ? p.timing : {};
  return [
    { field: 'twap.windowSeconds', value: tw.windowSeconds, note: '24h 窗口（规则）' },
    { field: 'twap.bucketSeconds', value: tw.bucketSeconds, note: '小时桶' },
    { field: 'twap.minSamples', value: tw.minSamples, note: '完整 24 桶' },
    { field: 'twap.firstRoundEndLagSeconds', value: tw.firstRoundEndLagSeconds, note: '首轮证据窗回退' },
    { field: 'sources.minIndependentSources', value: s.minIndependentSources, note: 'A9 独立来源数' },
    { field: 'sources.minIndependentGramSources', value: s.minIndependentGramSources, note: 'GRAM/USD 独立来源数' },
    { field: 'sources.maxSourceGapBps', value: s.maxSourceGapBps, note: '逐时/TWAP 两源偏差上限 bps' },
    { field: 'sources.maxGramSourceGapBps', value: s.maxGramSourceGapBps, note: 'GRAM/USD 两源偏差上限 bps' },
    { field: 'sources.maxAdjacentJumpBps', value: s.maxAdjacentJumpBps, note: '同源相邻小时跳变上限 bps' },
    { field: 'sources.maxSampleAgeSeconds', value: s.maxSampleAgeSeconds, note: '快照最大年龄 秒' },
    { field: 'sources.maxFutureSkewSeconds', value: s.maxFutureSkewSeconds, note: '未来时钟容差 秒' },
    { field: 'sources.maxPoolSpotGapBps', value: s.maxPoolSpotGapBps, note: '池隐含价偏差上限 bps' },
    { field: 'depth.minSideUsdE8', value: `${d.minSideUsdE8 ?? '—'}（${reportUsdAmount(d.minSideUsdE8)}）`, note: '较低一侧 USD 下限' },
    { field: 'depth.minPoolA9Raw', value: `${d.minPoolA9Raw ?? '—'}（${reportGrouped(d.minPoolA9Raw, 9)} A9）`, note: '池 A9 储备下限' },
    { field: 'depth.minPoolGramNano', value: `${d.minPoolGramNano ?? '—'}（${reportGrouped(d.minPoolGramNano, 9)} GRAM）`, note: '池 GRAM 储备下限' },
    { field: 'depth.referenceSellA9Raw', value: `${d.referenceSellA9Raw ?? '—'}（${reportGrouped(d.referenceSellA9Raw, 9)} A9）`, note: '滑点估算参考卖出' },
    { field: 'depth.maxSlippageBps', value: d.maxSlippageBps, note: '参考卖出滑点上限 bps' },
    { field: 'depth.swapFeeBps', value: d.swapFeeBps, note: '滑点估算用手续费 bps' },
    { field: 'timing.stakeDurationSeconds', value: t.stakeDurationSeconds, note: '锁仓时长' },
    { field: 'timing.observationSeconds', value: t.observationSeconds, note: '观察时长' },
    { field: 'timing.abortTimeoutSeconds', value: t.abortTimeoutSeconds, note: '超时中止等待' },
    { field: 'timing.candleCount', value: t.candleCount, note: '观察小时桶数' },
    { field: 'timing.minQualifiedCandles', value: t.minQualifiedCandles, note: '最少达标小时数' },
    { field: 'timing.vestingSeconds', value: t.vestingSeconds, note: '线性释放时长' },
    { field: 'timing.earlyWindowSeconds', value: t.earlyWindowSeconds, note: '早鸟窗口' },
    { field: 'validitySeconds', value: p.validitySeconds, note: 'preview/提案有效期 秒' },
    { field: 'requirePreviousRoundSucceeded', value: p.requirePreviousRoundSucceeded, note: '后续轮要求上一轮 SUCCEEDED' },
  ].map((row) => ({ ...row, value: row.value === undefined || row.value === null ? '—' : String(row.value) }));
}

/**
 * Build the owner-facing review data object from an existing preview file and an optional
 * unsigned proposal file. Pure/offline: no network, no signing, no broadcast.
 *
 * The report recomputes evidence/preview/proposal hashes and re-derives per-source gaps and
 * pool checks from the evidence. If any recorded hash does not match, the report is marked
 * blocked (integrityOk:false) even if decision.allowed was true in the file.
 */
export async function buildReviewReport({ preview, proposal = null, extra = null } = {}) {
  if (!isPlainObject(preview) || preview.schema !== PREVIEW_SCHEMA) {
    fail('PREVIEW_INVALID', `preview.schema must be "${PREVIEW_SCHEMA}"`);
  }
  if (!isPlainObject(preview.evidence) || !isPlainObject(preview.decision)) {
    fail('PREVIEW_INVALID', 'preview.evidence and preview.decision are required');
  }
  const asOfSec = intFrom(preview.asOfSec, 'preview.asOfSec', { min: 1, max: 0xffffffff });
  const expiresAtSec = intFrom(preview.expiresAtSec, 'preview.expiresAtSec', { min: 1, max: 0xffffffff });
  const evidence = preview.evidence;
  const policy = isPlainObject(evidence.policy) ? evidence.policy : {};
  const chain = isPlainObject(evidence.chain) ? evidence.chain : {};
  const protocolState = isPlainObject(chain.protocolState) ? chain.protocolState : {};
  const chainRound = isPlainObject(chain.currentRound) ? chain.currentRound : {};
  const poolSchedule = isPlainObject(chain.poolSchedule) ? chain.poolSchedule : {};
  const governance = isPlainObject(chain.governanceConfig) ? chain.governanceConfig : {};
  const expected = isPlainObject(evidence.expected) ? evidence.expected : {};
  const contracts = isPlainObject(evidence.contracts) ? evidence.contracts : {};
  const calculation = isPlainObject(preview.decision.calculation)
    ? preview.decision.calculation
    : (isPlainObject(preview.calculation) ? preview.calculation : null);
  const plan = isPlainObject(preview.plan) ? preview.plan : null;
  const exampleOnly = preview.exampleOnly === true || evidence.exampleOnly === true || String(preview.mode || '').startsWith('fixture');
  const firstRound = plan?.firstRound === true
    || calculation?.firstRound === true
    || Number(protocolState.currentRoundId) === 0;
  const nextRoundId = Number.isSafeInteger(plan?.nextRoundId)
    ? plan.nextRoundId
    : (Number.isSafeInteger(Number(protocolState.currentRoundId)) ? Number(protocolState.currentRoundId) + 1 : null);

  // --- hash recomputation -----------------------------------------------------
  const hashChecks = [];
  let evidenceRecomputed = null;
  let previewRecomputed = null;
  let evidenceHashOk = false;
  let previewHashOk = false;
  try { evidenceRecomputed = evidenceDigest(evidence); evidenceHashOk = evidenceRecomputed === preview.evidenceHash; } catch { /* reported below */ }
  try { previewRecomputed = previewDigest(preview); previewHashOk = previewRecomputed === preview.previewHash; } catch { /* reported below */ }
  hashChecks.push({
    key: 'evidenceHash', label: '证据哈希 evidenceHash', recorded: preview.evidenceHash ?? null, recomputed: evidenceRecomputed, ok: evidenceHashOk,
  });
  hashChecks.push({
    key: 'previewHash', label: '预览哈希 previewHash', recorded: preview.previewHash ?? null, recomputed: previewRecomputed, ok: previewHashOk,
  });

  let chainSnapshotHash = null;
  let computedChainSnapshotHash = null;
  try { computedChainSnapshotHash = chainStateDigest(chain); } catch { /* reported below */ }
  let proposalInfo = null;
  let proposalOk = true;
  if (proposal !== null && proposal !== undefined) {
    if (!isPlainObject(proposal) || proposal.schema !== PROPOSAL_SCHEMA) {
      fail('PROPOSAL_INVALID', `proposal.schema must be "${PROPOSAL_SCHEMA}"`);
    }
    let digest = null;
    let digestOk = false;
    try { digest = proposalDigest(proposal); digestOk = digest === proposal.proposalDigest; } catch { /* reported below */ }
    const bindsPreview = proposal.previewHash === preview.previewHash && proposal.evidenceHash === preview.evidenceHash;
    let snapDigest = null;
    let snapOk = false;
    try {
      snapDigest = chainStateDigest(proposal.chainSnapshot);
      snapOk = snapDigest === proposal.chainSnapshotHash && (computedChainSnapshotHash === null || snapDigest === computedChainSnapshotHash);
    } catch { /* reported below */ }
    chainSnapshotHash = proposal.chainSnapshotHash ?? null;
    proposalOk = digestOk && bindsPreview && snapOk;
    const approval = isPlainObject(proposal.approval) ? proposal.approval : {};
    const signatures = Array.isArray(approval.signatures) ? approval.signatures.length : null;
    proposalInfo = {
      present: true,
      schema: proposal.schema,
      approver: proposal.approver ?? null,
      requestedApprover: approval.requestedApprover ?? null,
      approvedBy: approval.approvedBy ?? null,
      approvalState: approval.approvalState ?? null,
      signatures,
      broadcastByTool: approval.broadcastByTool === true,
      createdAtSec: proposal.createdAtSec ?? null,
      expiresAtSec: proposal.expiresAtSec ?? null,
      proposalDigest: proposal.proposalDigest ?? null,
      proposalDigestRecomputed: digest,
      proposalDigestOk: digestOk,
      bindsPreview,
      chainSnapshotHash: proposal.chainSnapshotHash ?? null,
      chainSnapshotHashOk: snapOk,
      exampleOnly: proposal.exampleOnly === true,
      unsignedPending: approval.approvedBy === null
        && approval.approvalState === 'PENDING_HUMAN_MULTISIG'
        && signatures === 0
        && approval.broadcastByTool !== true,
    };
    hashChecks.push({
      key: 'proposalDigest', label: '提案摘要 proposalDigest', recorded: proposal.proposalDigest ?? null, recomputed: digest, ok: digestOk,
    });
    hashChecks.push({
      key: 'chainSnapshotHash', label: '链上快照哈希 chainSnapshotHash', recorded: proposal.chainSnapshotHash ?? null, recomputed: snapDigest, ok: snapOk,
    });
    hashChecks.push({
      key: 'proposalBinding', label: '提案绑定 evidenceHash/previewHash',
      recorded: `evidence ${proposal.evidenceHash ?? '—'} / preview ${proposal.previewHash ?? '—'}`,
      recomputed: `evidence ${preview.evidenceHash ?? '—'} / preview ${preview.previewHash ?? '—'}`,
      ok: bindsPreview,
    });
  } else {
    chainSnapshotHash = computedChainSnapshotHash;
    hashChecks.push({
      key: 'chainSnapshotHash', label: '链上快照哈希（尚未 review，仅由 evidence.chain 复算）',
      recorded: null, recomputed: computedChainSnapshotHash, ok: computedChainSnapshotHash !== null ? null : false,
    });
  }

  // --- pricing / corridor / window --------------------------------------------
  const pricingBase = plan?.basePriceUsdE8 ?? calculation?.basePriceUsdE8 ?? null;
  const pricingTarget = plan?.targetPriceUsdE8 ?? calculation?.targetPriceUsdE8 ?? null;
  const corridor = plan?.corridor ?? calculation?.corridor ?? null;
  const twap = plan?.pricing?.twap ?? calculation?.twap ?? null;
  const pricing = {
    rule: plan?.pricing?.rule ?? calculation?.pricingRule ?? null,
    firstRound,
    basePriceUsdE8: pricingBase === null ? null : String(pricingBase),
    targetPriceUsdE8: pricingTarget === null ? null : String(pricingTarget),
    baseUsdText: reportPriceE8(pricingBase),
    targetUsdText: reportPriceE8(pricingTarget),
    targetFormula: plan?.pricing?.targetFormula ?? calculation?.targetFormula ?? null,
    targetRounding: plan?.pricing?.targetRounding ?? calculation?.targetRounding ?? null,
    targetMultipleBps: plan?.pricing?.targetMultipleBps ?? corridor?.targetMultipleBps ?? null,
    twap: twap ? { ...twap } : null,
    corridor: corridor ? { ...corridor } : null,
  };
  const windowSec = Number.isSafeInteger(plan?.window?.windowStartSec)
    ? plan.window
    : (Number.isSafeInteger(calculation?.window?.windowStartSec) ? calculation.window : (Number.isSafeInteger(evidence.window?.windowStartSec) ? evidence.window : null));
  const windowInfo = windowSec ? {
    windowStartSec: windowSec.windowStartSec,
    windowEndSec: windowSec.windowEndSec,
    bucketSeconds: windowSec.bucketSeconds,
    expectedBuckets: windowSec.expectedBuckets,
    firstRoundEndLagSeconds: policy.twap?.firstRoundEndLagSeconds ?? null,
    validitySeconds: policy.validitySeconds ?? null,
    asOfSec,
    expiresAtSec,
  } : {
    firstRoundEndLagSeconds: policy.twap?.firstRoundEndLagSeconds ?? null,
    validitySeconds: policy.validitySeconds ?? null,
    asOfSec,
    expiresAtSec,
  };

  const sources = analyzeSourcesForReport(evidence, calculation);

  // --- pool / depth ------------------------------------------------------------
  const evidencePool = isPlainObject(evidence.pool) ? evidence.pool : {};
  const calcPool = isPlainObject(calculation?.pool) ? calculation.pool : {};
  const depth = isPlainObject(calculation?.depth) ? calculation.depth : null;
  const poolObservedAtSec = evidencePool.observedAtSec ?? calcPool.observedAtSec ?? null;
  const pool = {
    configured: evidencePool.configured === true || contracts.poolAddress !== null && contracts.poolAddress !== undefined,
    address: calcPool.address ?? evidencePool.address ?? contracts.poolAddress ?? null,
    deployed: evidencePool.deployed === true,
    observedAtSec: Number.isSafeInteger(poolObservedAtSec) ? poolObservedAtSec : null,
    ageSec: Number.isSafeInteger(poolObservedAtSec) ? asOfSec - poolObservedAtSec : null,
    method: evidencePool.method ?? calcPool.method ?? null,
    blockSeqno: evidencePool.blockSeqno ?? calcPool.blockSeqno ?? null,
    reserveA9Raw: evidencePool.reserveA9Raw ?? depth?.reserveA9Raw ?? null,
    reserveGramNano: evidencePool.reserveGramNano ?? depth?.reserveGramNano ?? null,
    probeFailed: evidencePool.probeFailed === true,
    probeError: evidencePool.probeError ?? null,
    accountState: evidencePool.accountState ?? null,
    depth,
    checks: buildDepthCheckRows(depth),
    ok: depth ? depth.ok === true : false,
  };

  // --- budget / chain summary ---------------------------------------------------
  const budgetRaw = plan?.budget ?? calculation?.budget ?? null;
  const budget = budgetRaw ? {
    rewardFundedRaw: budgetRaw.rewardFundedRaw ?? null,
    teamFundedRaw: budgetRaw.teamFundedRaw ?? null,
    baseRewardRaw: budgetRaw.baseRewardRaw ?? null,
    carryRaw: budgetRaw.carryRaw ?? null,
    budgetRaw: budgetRaw.budgetRaw ?? null,
    positive: budgetRaw.positive === true,
  } : null;
  const chainObservedAtSec = Number.isSafeInteger(chain.observedAtSec) ? chain.observedAtSec : null;
  const chainSummary = {
    blockSeqno: chain.block?.seqno ?? null,
    observedAtSec: chainObservedAtSec,
    ageSec: chainObservedAtSec === null ? null : asOfSec - chainObservedAtSec,
    protocolState: {
      currentRoundId: protocolState.currentRoundId ?? null,
      successCount: protocolState.successCount ?? null,
      poolRemainingRaw: protocolState.poolRemainingRaw ?? null,
      carryRaw: protocolState.carryRaw ?? null,
      teamPoolRemainingRaw: protocolState.teamPoolRemainingRaw ?? null,
      teamCarryRaw: protocolState.teamCarryRaw ?? null,
      lastSuccessAt: protocolState.lastSuccessAt ?? null,
      endAt: protocolState.endAt ?? null,
    },
    poolSchedule: {
      scheduledRounds: poolSchedule.scheduledRounds ?? null,
      scheduledSettled: poolSchedule.scheduledSettled ?? null,
      remainingSlots: poolSchedule.remainingSlots ?? null,
      roundActive: poolSchedule.roundActive ?? null,
      carryOnly: poolSchedule.carryOnly ?? null,
    },
    currentRound: {
      status: chainRound.status ?? null,
      statusText: chainRound.status === undefined || chainRound.status === null ? '—' : reportRoundStatusText(chainRound.status),
      targetPriceUsdE8: chainRound.targetPriceUsdE8 ?? null,
      twap24hUsdE8: chainRound.twap24hUsdE8 ?? null,
      stakeOpenAt: chainRound.stakeOpenAt ?? null,
      stakeCloseAt: chainRound.stakeCloseAt ?? null,
      settledAt: chainRound.settledAt ?? null,
      pendingDeposits: chainRound.pendingDeposits ?? null,
      totalStakeRaw: chainRound.totalStakeRaw ?? null,
      rewardBudgetRaw: chainRound.rewardBudgetRaw ?? null,
      qualifiedCandles: chainRound.qualifiedCandles ?? null,
    },
    rewardPoolBudget: isPlainObject(chain.rewardPoolBudget) ? { ...chain.rewardPoolBudget } : null,
    governanceConfig: {
      keeper: governance.keeper ?? null,
      roundOpener: governance.roundOpener ?? null,
      teamWallet: governance.teamWallet ?? null,
      treasury: governance.treasury ?? null,
      abortTimeoutSeconds: governance.abortTimeoutSeconds ?? null,
    },
  };

  // --- OpenRound body + proposal binding ---------------------------------------
  let openRound = null;
  let bodyOk = true;
  let bodyError = null;
  if (plan?.openRound) {
    try {
      const body = await buildOpenRoundBody({
        queryId: plan.openRound.queryId,
        twap24hUsdE8: plan.openRound.twap24hUsdE8,
        targetPriceUsdE8: plan.openRound.targetPriceUsdE8,
      });
      openRound = {
        name: 'OpenRound',
        opcode: body.opcode,
        queryId: body.queryId,
        twap24hUsdE8: body.twap24hUsdE8,
        targetPriceUsdE8: body.targetPriceUsdE8,
        bodyBits: body.bodyBits,
        bodyBocBase64: body.bodyBocBase64,
        bodyBocSha256: body.bodyBocSha256,
        bodyCellHash: body.bodyCellHash,
        note: body.note,
      };
    } catch (error) {
      bodyOk = false;
      bodyError = error?.message || String(error);
    }
  }
  if (proposalInfo && openRound) {
    const po = proposal.openRound ?? {};
    const matches = po.queryId === openRound.queryId
      && po.twap24hUsdE8 === openRound.twap24hUsdE8
      && po.targetPriceUsdE8 === openRound.targetPriceUsdE8
      && po.bodyBocSha256 === openRound.bodyBocSha256
      && po.bodyCellHash === openRound.bodyCellHash;
    proposalInfo.bodyMatches = matches;
    proposalInfo.bodyBocSha256 = po.bodyBocSha256 ?? null;
    proposalInfo.bodyCellHash = po.bodyCellHash ?? null;
    hashChecks.push({
      key: 'openRoundBody', label: '提案 OpenRound body 与重编码逐字段/哈希一致',
      recorded: `queryId ${po.queryId ?? '—'} / bodyBocSha256 ${po.bodyBocSha256 ?? '—'}`,
      recomputed: `queryId ${openRound.queryId} / bodyBocSha256 ${openRound.bodyBocSha256}`,
      ok: matches,
    });
    if (!matches) bodyOk = false;
  }

  const integrityOk = evidenceHashOk && previewHashOk && proposalOk && bodyOk;
  const decisionAllowed = preview.decision.allowed === true;
  const allowed = decisionAllowed && integrityOk;
  const reasons = (Array.isArray(preview.decision.reasons) ? preview.decision.reasons : []).map((r) => ({
    code: String(r?.code ?? 'UNKNOWN'),
    chinese: reasonGuide(r?.code),
    technical: String(r?.message ?? ''),
    detail: r?.detail ?? null,
  }));
  if (!integrityOk) {
    const failed = hashChecks.filter((h) => h.ok === false).map((h) => h.key);
    reasons.push({
      code: 'REPORT_INTEGRITY_FAILURE',
      chinese: reasonGuide('REPORT_INTEGRITY_FAILURE'),
      technical: `hash/body checks failed: ${failed.join(', ') || 'unknown'}${bodyError ? `; bodyError=${bodyError}` : ''}`,
      detail: { failedChecks: failed, bodyError },
    });
  }
  const reasonCodes = [...new Set(reasons.map((r) => r.code))];

  // --- settlement precheck (display only; never sends) --------------------------
  const settle = preview.settlementPrecheck;
  const settlement = settle && settle.applicable === true ? {
    applicable: true,
    roundId: settle.roundId ?? null,
    asOfSec: settle.asOfSec ?? null,
    roundStatus: settle.roundStatus ?? null,
    roundStatusText: reportRoundStatusText(settle.roundStatus),
    canSubmitSettle: settle.canSubmitSettle === true,
    pendingDeposits: settle.pendingDeposits ?? null,
    observation: isPlainObject(settle.observation) ? {
      status: settle.observation.status ?? null,
      windowStartSec: settle.observation.windowStartSec ?? null,
      windowEndSec: settle.observation.windowEndSec ?? null,
      qualifiedCandles: settle.observation.qualifiedCandles ?? null,
      passed: settle.observation.passed ?? null,
      candleHash: settle.observation.candleHash ?? null,
      disputedHours: Array.isArray(settle.observation.disputedHours) ? settle.observation.disputedHours : [],
      bucketCount: Array.isArray(settle.observation.buckets) ? settle.observation.buckets.length : null,
    } : null,
    timing: isPlainObject(settle.timing) ? { ...settle.timing } : null,
    reasons: (Array.isArray(settle.reasons) ? settle.reasons : []).map((r) => ({
      code: String(r?.code ?? 'UNKNOWN'), chinese: reasonGuide(r?.code), message: String(r?.message ?? ''),
    })),
    actions: isPlainObject(settle.actions) ? Object.entries(settle.actions).map(([name, a]) => ({
      name,
      eligible: a?.eligible === true,
      senderRole: a?.senderRole ?? null,
      minValueNano: a?.minValueNano ?? null,
      note: a?.note ?? null,
    })) : [],
    recommended: settle.recommended ?? null,
    guidance: settle.guidance ?? null,
  } : null;

  // --- hashes object ------------------------------------------------------------
  const hashes = {
    evidenceHash: preview.evidenceHash ?? null,
    previewHash: preview.previewHash ?? null,
    proposalDigest: proposalInfo?.proposalDigest ?? null,
    chainSnapshotHash: chainSnapshotHash ?? null,
    computedChainSnapshotHash: computedChainSnapshotHash ?? null,
    bodyBocSha256: openRound?.bodyBocSha256 ?? null,
    bodyCellHash: openRound?.bodyCellHash ?? null,
    bodyBocBase64: openRound?.bodyBocBase64 ?? null,
    bodyBits: openRound?.bodyBits ?? null,
  };

  // --- owner checklist / operator sequence --------------------------------------
  const expiresText = reportTimeBoth(expiresAtSec);
  const corridorText = corridor
    ? `[${corridor.minTargetUsdE8 ?? '—'}, ${corridor.maxTargetUsdE8 ?? '—'}]（targetMultipleBps=${corridor.targetMultipleBps ?? '—'}，inside=${corridor.inside ?? '—'}）`
    : '—（未计算出走廊）';
  const checklist = [
    '确认本页顶部模式：若标注「' + FIXTURE_BANNER + '」，仅可用于测试/演练，禁止用于真实签名或开轮；真实运营只能用 exampleOnly:false 的受审 live 配置。',
    `确认本轮为${firstRound ? '首轮（固定 base 0.00116 → target 0.00174）' : '后续轮（上一轮已结算 24h TWAP × 1.5）'}；roundId=${nextRoundId ?? '—'}、protocolState.currentRoundId=${chainSummary.protocolState.currentRoundId ?? '—'}、poolSchedule.roundActive=${chainSummary.poolSchedule.roundActive ?? '—'}、currentRound.status=${chainSummary.currentRound.statusText}。`,
    `核对定价与走廊：base=${pricing.basePriceUsdE8 ?? '—'}（${pricing.baseUsdText} USD/A9）、target=${pricing.targetPriceUsdE8 ?? '—'}（${pricing.targetUsdText} USD/A9）、走廊 ${corridorText}；用原始 24 小时样本独立复算 TWAP 与 target 取整。`,
    '人工确认至少两个 A9 24h 来源与两个 GRAM/USD 来源真正独立（不同 origin、不同上游/运营方）；核对逐时偏差、TWAP 偏差、相邻跳变与快照新鲜度均在上限内；名称不同不构成独立。',
    '核对池地址、池 getter 方法/槽位、A9 与 GRAM 储备、两侧 USD 深度、参考卖出滑点、池隐含价 vs 主源最新小时价；确认真实池 ABI 与 GRAM 资产类型（STON.fi 显示层映射到原生 TON）已由业主书面确认。',
    '核对奖励预算（rewardFunded/teamFunded/base/carry/positive）、pendingDeposits=0、治理角色 roundOpener/keeper/teamWallet 与预期一致；核对 chainSnapshotHash 与当前链上一致。',
    `在临近签名前重新运行 verify-proposal（本页不校验当前链上状态是否已变）：要求 ok=true、chainStateChecked=true、now ≤ ${expiresText}；链上状态变化则旧提案作废，重新 preview→review→verify。`,
    `逐项核对 OpenRound 待签字段：opcode=${openRound?.opcode ?? '0x52540001'}、queryId=${openRound?.queryId ?? '—'}、twap24hUsdE8=${openRound?.twap24hUsdE8 ?? '—'}、targetPriceUsdE8=${openRound?.targetPriceUsdE8 ?? '—'}、bodyBocSha256=${openRound?.bodyBocSha256 ?? '—'}、bodyCellHash=${openRound?.bodyCellHash ?? '—'}；确认与多签钱包中将要签署的 body/调用完全一致。`,
    '2/3 多签逐笔确认（本仓库未实现多签接口）：业主在外部多签钱包中对 RoundController 逐笔创建 OpenRound 调用；每位签名人独立核对本页字段、body 哈希、目标合约、有效期与附加 TON；不批量签、不预签空白交易。工具不创建多签提案、不收集签名、不签名、不广播。',
    `批准人/审批状态：指定复核人=${proposalInfo?.approver ?? '未指定（preview 阶段，需 review --approver 指定）'}；approvedBy=${proposalInfo?.approvedBy === null ? 'null（工具不代签）' : (proposalInfo?.approvedBy ?? '—')}；approvalState=${proposalInfo?.approvalState ?? '—'}；签名数=${proposalInfo?.signatures ?? 0}。真实多签批准由业主在外部完成并另行留痕。`,
    '执行后取得真实 txHash，运行 receipt-check 核对 tx body / EvRoundOpened / get_round 并保存输出；失败、过期或链上状态变化：作废提案并重跑 preview→review→verify，不重放旧签名。',
    '记录本次复核人、复核时间、决定（开/不开）、preview/proposal/verify/receipt 文件与哈希、来源 rawDigest、真实多签执行记录与 txHash；异常未解释清楚时不开轮。',
  ];
  const operatorSteps = [
    '真实只读 preview（exampleOnly:false 受审配置；仅 GET 行情 + 只读 getter）：node operations/open-round.mjs preview --config <live-config.json> --out <preview.json>',
    '生成本复核页（离线）：node operations/open-round.mjs report --preview <preview.json> --out <review-dir>',
    '人工逐项核对本页与 docs/85 §7、docs/95 清单；确认模式非隔离样例、阈值已由业主批准、来源独立性已人工确认、真实池 ABI 已确认。',
    '生成未签名待批提案：node operations/open-round.mjs review --preview <preview.json> --approver "<owner reviewer>" --out <proposal.json>',
    '再次生成含提案信息的复核页（可选）：node operations/open-round.mjs report --preview <preview.json> --proposal <proposal.json> --out <review-dir>',
    '临近签名前只读核验当前链上快照：node operations/open-round.mjs verify-proposal --proposal <proposal.json> --config <live-config.json>（要求 ok=true、chainStateChecked=true、未过期）',
    '业主在外部 2/3 多签钱包逐笔核对并创建/批准/执行 OpenRound 调用（opcode 0x52540001、queryId、twap24hUsdE8、targetPriceUsdE8 与 body hash）；至少 2/3 签名；工具不参与签名/广播。',
    '执行后取 txHash：node operations/open-round.mjs receipt-check --proposal <proposal.json> --tx-hash <txHash> --config <live-config.json>；保存回执与证据。',
  ];
  const warnings = [...(Array.isArray(preview.warnings) ? preview.warnings.filter((w) => typeof w === 'string') : [])];
  if (!exampleOnly && preview.productionReady !== true) {
    warnings.push('LIVE_READ_ONLY_NOT_PRODUCTION_READY: productionReady is not true; owner approvals are still required.');
  }

  const report = {
    schema: REPORT_SCHEMA,
    readOnly: true,
    authorized: false,
    manualReviewRequired: true,
    generatedBy: 'operations/open-round.mjs report',
    exampleOnly,
    mode: preview.mode ?? evidence.mode ?? null,
    banner: exampleOnly ? FIXTURE_BANNER : '实时只读采集（仍需人工复核与 2/3 多签批准）',
    productionReady: preview.productionReady === true,
    decisionAllowed,
    integrityOk,
    allowed,
    blocked: !allowed,
    asOfSec,
    expiresAtSec,
    asOfText: reportTimeBoth(asOfSec),
    expiresText,
    network: preview.network ?? evidence.network ?? null,
    contracts,
    expected,
    round: { roundId: nextRoundId, nextRoundId, firstRound },
    pricing,
    window: windowInfo,
    sources,
    pool,
    budget,
    chain: chainSummary,
    reasons,
    reasonCodes,
    settlement: settlement ? { ...settlement } : null,
    openRound,
    hashes,
    hashChecks,
    proposal: proposalInfo,
    policy: {
      twap: isPlainObject(policy.twap) ? { ...policy.twap } : null,
      sources: isPlainObject(policy.sources) ? { ...policy.sources } : null,
      depth: isPlainObject(policy.depth) ? { ...policy.depth } : null,
      timing: isPlainObject(policy.timing) ? { ...policy.timing } : null,
      validitySeconds: policy.validitySeconds ?? null,
      requirePreviousRoundSucceeded: policy.requirePreviousRoundSucceeded ?? null,
    },
    policyRows: buildPolicyRows(policy),
    checklist,
    operatorSteps,
    warnings,
    sourceErrors: sources.sourceErrors,
    /** Optional caller-supplied context (e.g. source probe note); never fetched by report. */
    extra: extra ?? null,
  };
  return report;
}

// --- report content blocks (shared by Markdown + HTML renderers) ---------------

function reportCell(text, tone = null) {
  return { text: text === null || text === undefined ? '—' : String(text), tone };
}

function reportPassText(ok, yes = '通过', no = '未通过', unknown = '无法判定') {
  if (ok === true) return yes;
  if (ok === false) return no;
  return unknown;
}

function reportAgeText(ageSec) {
  return ageSec === null || ageSec === undefined ? '—' : `${ageSec} s`;
}

const SETTLEMENT_ACTION_LABELS = Object.freeze({
  SettleRound: '结算 SettleRound',
  AbortRound: '超时中止 AbortRound',
  EmergencyAbortRound: '紧急中止 EmergencyAbortRound',
  CancelEmptyRound: '取消空轮 CancelEmptyRound',
});

/**
 * Turn a review report object into neutral content blocks. Both the Markdown and HTML
 * renderers consume the same blocks, so the two outputs always carry the same facts.
 */
export function buildReportBlocks(report) {
  if (!isPlainObject(report) || report.schema !== REPORT_SCHEMA) fail('REPORT_INVALID', `report.schema must be "${REPORT_SCHEMA}"`);
  const p = report.pricing ?? {};
  const w = report.window ?? {};
  const s = report.sources ?? {};
  const pool = report.pool ?? {};
  const depth = pool.depth ?? null;
  const corridor = p.corridor ?? null;
  const tw = p.twap ?? null;
  const budget = report.budget ?? null;
  const chain = report.chain ?? {};
  const openRound = report.openRound ?? null;
  const proposal = report.proposal ?? null;
  const settlement = report.settlement ?? null;
  const sections = [];
  const section = (id, title, blocks) => sections.push({ id, title, blocks });
  const kv = (rows) => ({ type: 'kv', rows: rows.map(([label, value]) => [String(label), String(value ?? '—')]) });
  const pBlock = (text) => ({ type: 'p', text });
  const callout = (tone, title, text) => ({ type: 'callout', tone, title, text });
  const table = (headers, rows) => ({ type: 'table', headers, rows });
  const list = (items, ordered = false) => ({ type: 'list', items, ordered });
  const h3 = (text) => ({ type: 'h3', text });
  const code = (text) => ({ type: 'code', text });

  // ---- 1. conclusion + blocking reasons ---------------------------------------
  {
    const blocks = [];
    if (report.exampleOnly) {
      blocks.push(callout('warn', FIXTURE_BANNER, '本页所有价格、池储备、地址、哈希与阈值均来自隔离 fixture 或示例计算，不是真实行情或真实池；仅用于工具验证/演练，禁止用于真实签名、开轮或运营验收。'));
    }
    if (report.blocked) {
      blocks.push(callout('bad', '已阻断开轮（blocked=true）', `decision.allowed=${report.decisionAllowed}，integrityOk=${report.integrityOk}；共 ${report.reasons.length} 项阻断原因。不得据此签名或开轮；先解决全部原因并重新 preview。`));
    } else {
      blocks.push(callout('ok', '预计算通过（allowed=true），但这不是授权', '仍须人工逐项复核、2/3 多签逐笔确认，并在签名前重新运行 verify-proposal；工具不签名、不广播、不自动开轮。'));
    }
    blocks.push(callout('info', '只读边界', '本页离线生成，未访问网络；工具不签名、不广播、不自动开轮、不建池/加池、不 swap；真实 2/3 多签创建/审批/执行接口尚未实现（见 docs/95）。'));
    blocks.push(kv([
      ['本页结论', report.allowed ? 'allowed=true（允许预计算，非授权）' : 'allowed=false（阻断，不得开轮）'],
      ['decision.allowed / 文件完整性', `decisionAllowed=${report.decisionAllowed} / integrityOk=${report.integrityOk}`],
      ['数据模式', `${report.mode ?? '—'} / ${report.banner}`],
      ['生产就绪 productionReady', report.productionReady ? 'true' : 'false（仍需人工复核与多签批准）'],
      ['轮次', `roundId=${report.round?.roundId ?? '—'}，nextRoundId=${report.round?.nextRoundId ?? '—'}，firstRound=${report.round?.firstRound ?? '—'}`],
      ['证据时点 asOfSec', `${report.asOfSec}（${report.asOfText}）`],
      ['有效期至 expiresAtSec', `${report.expiresAtSec}（${report.expiresText}）`],
      ['网络 / 合约绑定', `network=${report.network ?? '—'}；controller=${report.contracts?.roundController ?? '—'}；jettonMaster=${report.contracts?.jettonMaster ?? '—'}；pool=${report.contracts?.poolAddress ?? '未配置/null'}；teamWallet=${report.contracts?.teamWallet ?? '—'}`],
    ]));
    if (report.reasons.length > 0) {
      blocks.push(h3(`阻断原因（${report.reasons.length} 项）`));
      blocks.push(table(
        ['#', '原因码', '中文说明', '技术详情'],
        report.reasons.map((r, i) => [String(i + 1), reportCell(r.code, 'bad'), r.chinese, r.technical || '—']),
      ));
      blocks.push(pBlock('任何一条阻断原因未解释并解决前都不得开轮、不得作为签名依据；“allowed=false” 时本工具不会生成可执行 OpenRound 待签内容。'));
    } else {
      blocks.push(pBlock('decision.reasons 为空：未发现规则阻断。仍需人工复核清单逐项确认与 2/3 多签逐笔确认；allowed=true 不是资金授权。'));
    }
    section('s1', '一、结论与阻断原因', blocks);
  }

  // ---- 2. pricing + corridor ---------------------------------------------------
  {
    const blocks = [];
    if (p.firstRound) {
      blocks.push(pBlock('定价规则（首轮固定）：base = 0.00116 USD/A9（E8 116000），target = 0.00174 USD/A9（E8 174000）。24h 行情在首轮仅用于市场健康与池价交叉核对，不参与定价；即使传入走廊内的其他 target 也必须拒绝。'));
    } else {
      blocks.push(pBlock('定价规则（后续轮）：base = floor(上一轮已结算 24h 小时桶 TWAP 均值)；target = ceil(3×base/2)（E8 整数，半单位向上）。窗口锚定上一轮 stakeCloseAt + observationSeconds，不随复核延迟移动。'));
    }
    blocks.push(kv([
      ['轮次类型', p.firstRound ? '首轮（固定价规则）' : '后续轮（24h TWAP × 1.5）'],
      ['基准价 basePriceUsdE8', `${p.basePriceUsdE8 ?? '—'}（${p.baseUsdText} USD/A9）`],
      ['目标价 targetPriceUsdE8', `${p.targetPriceUsdE8 ?? '—'}（${p.targetUsdText} USD/A9）`],
      ['目标公式 / 取整', `${p.targetFormula ?? '—'} / ${p.targetRounding ?? '—'}`],
      ['目标倍数 targetMultipleBps', p.targetMultipleBps ?? '—'],
      ['定价规则标识', p.rule ?? '—'],
    ]));
    if (tw) {
      blocks.push(h3('24h TWAP 复算（主源小时桶均值）'));
      blocks.push(kv([
        ['主源 sourceId', tw.sourceId ?? '—'],
        ['方法 / 桶数 / 桶长', `${tw.method ?? '—'} / ${tw.bucketCount ?? '—'} 桶 / ${tw.bucketSeconds ?? '—'} 秒`],
        ['窗口长度 windowSeconds', tw.windowSeconds ?? '—'],
        ['sumWeightedUsdE8', tw.sumWeightedUsdE8 ?? '—'],
        ['meanFloorUsdE8（floor）', `${tw.meanFloorUsdE8 ?? '—'}（${reportPriceE8(tw.meanFloorUsdE8)} USD/A9）`],
        ['取整 rounding', tw.rounding ?? '—'],
        ['是否用于定价 usedForPricing', tw.usedForPricing === true ? 'true（后续轮 base）' : 'false（首轮固定价；仅健康/池价交叉）'],
      ]));
      blocks.push(pBlock(`复算：mean = floor(Σ price_i / ${tw.bucketCount ?? 24}) = floor(${tw.sumWeightedUsdE8 ?? '—'} / ${tw.bucketCount ?? 24}) = ${tw.meanFloorUsdE8 ?? '—'} E8；target = ${p.firstRound ? '固定 174000' : 'ceil(3×base/2) = floor((3×base+1)/2)'} = ${p.targetPriceUsdE8 ?? '—'} E8。`));
    } else {
      blocks.push(pBlock('TWAP 计算结果不可用（见阻断原因）；无法复算 base/target。'));
    }
    blocks.push(h3('合约走廊检查'));
    if (corridor) {
      blocks.push(table(
        ['检查项', 'E8 值', 'USD/A9', '说明'],
        [
          ['基准 base', corridor.basePriceUsdE8 ?? '—', reportPriceE8(corridor.basePriceUsdE8), ''],
          ['目标 target', corridor.targetPriceUsdE8 ?? '—', reportPriceE8(corridor.targetPriceUsdE8), ''],
          ['走廊下限 floor(base×1.30)', corridor.minTargetUsdE8 ?? '—', reportPriceE8(corridor.minTargetUsdE8), 'min = floor(base×13000/10000)'],
          ['走廊上限 base×2.00', corridor.maxTargetUsdE8 ?? '—', reportPriceE8(corridor.maxTargetUsdE8), 'max = base×20000/10000'],
          ['目标倍数 bps', corridor.targetMultipleBps ?? '—', '', '目标 ×10000 / base'],
          ['是否在走廊内 inside', reportCell(corridor.inside === true ? '是（通过）' : '否（阻断）', corridor.inside === true ? 'ok' : 'bad'), '', ''],
        ],
      ));
      blocks.push(pBlock(`合约硬规则：target ∈ [floor(base×1.30), base×2.00]。本页 target=${corridor.targetPriceUsdE8 ?? '—'}，inside=${corridor.inside ?? '—'}；走廊不可由配置放宽。`));
    } else {
      blocks.push(pBlock('未能计算走廊（base/target 不可用）；不得开轮。'));
    }
    section('s2', '二、首轮/后续轮定价、公式与走廊', blocks);
  }

  // ---- 3. window + samples -----------------------------------------------------
  {
    const blocks = [];
    blocks.push(kv([
      ['窗口起点 windowStartSec', w.windowStartSec !== undefined ? `${w.windowStartSec}（${reportTimeBoth(w.windowStartSec)}）` : '—'],
      ['窗口终点 windowEndSec', w.windowEndSec !== undefined ? `${w.windowEndSec}（${reportTimeBoth(w.windowEndSec)}）` : '—'],
      ['小时桶 / 期望桶数', `${w.bucketSeconds ?? '—'} 秒 / ${w.expectedBuckets ?? '—'} 桶`],
      ['首轮结束滞后 firstRoundEndLagSeconds', w.firstRoundEndLagSeconds ?? '—'],
      ['asOfSec / expiresAtSec', `${report.asOfSec} / ${report.expiresAtSec}（有效期 ${w.validitySeconds ?? '—'} 秒）`],
      ['窗口锚定规则', p.firstRound
        ? '首轮：floor((asOfSec - firstRoundEndLagSeconds)/3600)×3600，取最近已收盘整点向前 24h；仅用于健康/池价交叉。'
        : '后续轮：windowEnd = 上一轮 stakeCloseAt + observationSeconds；windowStart = windowEnd - 86400；不因结算/复核延迟移动。'],
    ]));
    blocks.push(h3('来源样本与新鲜度'));
    if (s.sourceRows.length === 0) {
      blocks.push(pBlock('无可用 24h 来源序列（已阻断）。'));
    } else {
      blocks.push(table(
        ['来源 id', '生成时间 generatedAtSec', '距 asOf', '年龄判定', '未来偏移判定', '样本/期望', '窗口覆盖', '相邻最大跳变', '跳变判定'],
        s.sourceRows.map((r) => [
          r.id,
          r.generatedAtSec !== null ? `${r.generatedAtSec}（${reportTimeUtc(r.generatedAtSec)}）` : '—',
          reportAgeText(r.ageSec),
          reportCell(reportPassText(r.ageOk, '通过', '过旧', '—'), r.ageOk === true ? 'ok' : (r.ageOk === false ? 'bad' : null)),
          reportCell(reportPassText(r.futureOk, '通过', '来自未来', '—'), r.futureOk === true ? 'ok' : (r.futureOk === false ? 'bad' : null)),
          `${r.sampleCount ?? 0}/${r.expectedBuckets ?? '—'}`,
          reportCell(r.coverageOk === true ? '完整通过' : (r.coverageOk === false ? `缺 ${r.missingCount ?? '?'} / 多 ${r.extraCount ?? '?'}` : '—'), r.coverageOk === true ? 'ok' : (r.coverageOk === false ? 'bad' : null)),
          r.maxJumpBps === null ? '—' : reportBps(r.maxJumpBps),
          reportCell(reportPassText(r.jumpOk, '通过', '超限', '—'), r.jumpOk === true ? 'ok' : (r.jumpOk === false ? 'bad' : null)),
        ]),
      ));
      blocks.push(pBlock(`样本要求：完整 ${w.expectedBuckets ?? 24} 个连续小时桶（minSamples=${report.policy?.twap?.minSamples ?? '—'}），缺桶/重复/偏移直接阻断，不插值、不补零；快照年龄 ≤ ${s.thresholds?.maxSampleAgeSeconds ?? '—'} 秒、未来偏移 ≤ ${s.thresholds?.maxFutureSkewSeconds ?? '—'} 秒、相邻小时跳变 ≤ ${s.thresholds?.maxAdjacentJumpBps ?? '—'} bps。`));
      blocks.push(h3('24 小时逐时价格与两源偏差（可复算）'));
      const secondaryIds = s.secondaryIds ?? [];
      const hourlyHeaders = ['小时结束（UTC）', `主源 ${s.primarySourceId ?? '—'} 价格 E8`];
      for (const sid of secondaryIds) hourlyHeaders.push(`副源 ${sid} 价格 E8`, '偏差 bps');
      const hourlyTableRows = (s.hourlyRows ?? []).map((row) => {
        const cells = [reportTimeUtc(row.endSec), row.primaryPriceUsdE8 ?? '—'];
        for (const sid of secondaryIds) {
          const sec = (row.secondaries ?? []).find((x) => x.id === sid) ?? {};
          cells.push(sec.priceUsdE8 ?? '—');
          cells.push(sec.gapBps === null || sec.gapBps === undefined
            ? '—'
            : reportCell(reportBps(sec.gapBps), sec.withinLimit === true ? 'ok' : (sec.withinLimit === false ? 'bad' : null)));
        }
        return cells;
      });
      if (hourlyTableRows.length > 0) blocks.push(table(hourlyHeaders, hourlyTableRows));
      else blocks.push(pBlock('无可用的逐小时行（来源窗口不完整）。'));
      blocks.push(pBlock(`偏差公式：|p_primary - p_secondary| × 10000 / p_primary（bps，主源为分母）；上限 maxSourceGapBps=${s.thresholds?.maxSourceGapBps ?? '—'} bps。逐小时与 24h TWAP 均须在限内。`));
    }
    section('s3', '三、24 小时时间窗、样本与新鲜度', blocks);
  }

  // ---- 4. two sources + GRAM ---------------------------------------------------
  {
    const blocks = [];
    blocks.push(pBlock('独立性：至少两个 A9 24h 来源与两个 GRAM/USD 来源；id 唯一、origin（scheme://host/pathname）不同只是机器校验，仍需人工确认上游/运营方不共享。改名字或同源镜像不构成独立。'));
    blocks.push(h3('A9 24h 来源明细'));
    if (s.sourceRows.length === 0) {
      blocks.push(pBlock('无 A9 24h 来源（当前真实 A9 主网未部署，独立行情源未确认）。'));
    } else {
      blocks.push(table(
        ['来源 id', 'origin', 'provider / 口径', '生成时间（UTC）', '年龄', 'TWAP E8 / USD', '相邻最大跳变', 'rawDigest'],
        s.sourceRows.map((r) => [
          r.id,
          r.origin ?? '—',
          `${r.provider ?? '—'} / ${r.priceBasis ?? '—'}`,
          `${r.generatedAtSec ?? '—'} / ${r.generatedAtSec !== null && r.generatedAtSec !== undefined ? reportTimeUtc(r.generatedAtSec) : '—'}`,
          reportAgeText(r.ageSec),
          r.twap !== null && r.twap !== undefined ? `${r.twap} / ${reportPriceE8(r.twap)}` : '—（样本不完整）',
          r.maxJumpBps === null ? '—' : reportBps(r.maxJumpBps),
          r.rawDigest ?? '—',
        ]),
      ));
    }
    blocks.push(h3('两源逐时 / TWAP 偏差核对'));
    if (s.pairRows.length === 0) {
      blocks.push(pBlock('没有可比较的副源（来源不足；已阻断）。'));
    } else {
      blocks.push(table(
        ['主源 → 副源', '逐时最大偏差', '出现小时（UTC）', '逐时判定', 'TWAP 偏差', 'TWAP 判定', '比较样本', '结论'],
        s.pairRows.map((r) => [
          `${r.primaryId ?? '—'} → ${r.secondaryId}`,
          reportBps(r.maxGapBps),
          r.maxGapHourEndSec !== null && r.maxGapHourEndSec !== undefined ? `${r.maxGapHourEndSec}（${reportTimeUtc(r.maxGapHourEndSec)}）` : '—',
          reportCell(reportPassText(r.hoursWithin, '通过', '超限', '—'), r.hoursWithin === true ? 'ok' : (r.hoursWithin === false ? 'bad' : null)),
          reportBps(r.twapGapBps),
          reportCell(reportPassText(r.twapWithin, '通过', '超限', '—'), r.twapWithin === true ? 'ok' : (r.twapWithin === false ? 'bad' : null)),
          `${r.compared ?? 0}/${r.expectedBuckets ?? '—'}`,
          reportCell(reportPassText(r.ok, '通过', '未通过', '无法判定'), r.ok === true ? 'ok' : (r.ok === false ? 'bad' : 'warn')),
        ]),
      ));
      blocks.push(pBlock(`偏差上限 maxSourceGapBps=${s.thresholds?.maxSourceGapBps ?? '—'} bps；两源 TWAP 也必须 ≤ 上限。`));
    }
    blocks.push(h3('GRAM/USD 来源与偏差'));
    if (s.gramRows.length === 0) {
      blocks.push(pBlock('无 GRAM/USD 来源（已阻断）。'));
    } else {
      blocks.push(table(
        ['来源 id', 'origin', '生成时间（UTC）', '年龄', 'GRAM/USD E8 / USD', '对主 GRAM 源偏差', '判定', 'rawDigest'],
        s.gramRows.map((r) => [
          r.id,
          r.origin ?? '—',
          r.generatedAtSec !== null && r.generatedAtSec !== undefined ? `${r.generatedAtSec} / ${reportTimeUtc(r.generatedAtSec)}` : '—',
          reportAgeText(r.ageSec),
          r.gramUsdE8 === null ? '—' : `${r.gramUsdE8} / ${r.gramUsdText}`,
          r.isPrimary ? '—（主 GRAM 源）' : reportBps(r.gapBps),
          r.isPrimary ? '主源' : reportCell(reportPassText(r.withinLimit, '通过', '超限', '—'), r.withinLimit === true ? 'ok' : (r.withinLimit === false ? 'bad' : null)),
          r.rawDigest ?? '—',
        ]),
      ));
      blocks.push(pBlock(`GRAM/USD 偏差上限 maxGramSourceGapBps=${s.thresholds?.maxGramSourceGapBps ?? '—'} bps；至少 ${s.thresholds?.minIndependentGramSources ?? '—'} 个独立来源。GRAM 资产类型提示：STON.fi /v1/assets 当前将原生 TON 显示为 GRAM（symbol=GRAM、kind=Ton、default_symbol=true、priority=95、contract=EQAAAA…AM9c），是否等同 A9 协议 GRAM 须由业主书面确认；在确认前不得把 TON/USD 当作生产 GRAM 价。`));
    }
    if (s.sourceErrors.length > 0) {
      blocks.push(h3('来源错误 sourceErrors'));
      blocks.push(table(
        ['来源 id', '原因码', '中文说明', '技术详情'],
        s.sourceErrors.map((e) => [e.id, reportCell(e.code, 'bad'), e.chinese, e.message || '—']),
      ));
      blocks.push(pBlock('任一来源失败会触发 SOURCE_UNAVAILABLE / 独立源不足；不要用零值、旧快照或补值继续，等待后重新只读采集。'));
    }
    section('s4', '四、两源价格、偏差、GRAM/USD 交叉', blocks);
  }

  // ---- 5. pool / depth / slippage ---------------------------------------------
  {
    const blocks = [];
    blocks.push(kv([
      ['池是否配置 / 已部署', `configured=${pool.configured === true} / deployed=${pool.deployed === true}${pool.probeFailed ? ' / probeFailed=true' : ''}`],
      ['池地址 poolAddress', pool.address ?? '未配置（null）'],
      ['储备 getter method', pool.method ?? '—（未配置/未验证 ABI）'],
      ['池快照时点 / 年龄', pool.observedAtSec !== null && pool.observedAtSec !== undefined ? `${pool.observedAtSec}（${reportTimeUtc(pool.observedAtSec)}）/ ${reportAgeText(pool.ageSec)}` : '—'],
      ['池快照 blockSeqno', pool.blockSeqno ?? '—'],
      ['A9 储备（raw / 可读）', pool.reserveA9Raw !== null && pool.reserveA9Raw !== undefined ? `${pool.reserveA9Raw} / ${reportGrouped(pool.reserveA9Raw, 9)} A9` : '—'],
      ['GRAM 储备（nano / 可读）', pool.reserveGramNano !== null && pool.reserveGramNano !== undefined ? `${pool.reserveGramNano} / ${reportGrouped(pool.reserveGramNano, 9)} GRAM` : '—'],
      ...(pool.probeError ? [['池探测错误', pool.probeError]] : []),
    ]));
    if (!depth) {
      blocks.push(callout('bad', '未计算池深度', '无池、池未部署、getter 失败、储备无效或行情不足 → 不得开轮。工具不建池、不加池、不 swap；是否在 STON.fi 建池由业主人工决定。'));
    } else {
      const rs = depth.referenceSell ?? {};
      blocks.push(h3('池价、深度与参考卖出滑点（常积模型估算，不执行 swap）'));
      blocks.push(kv([
        ['深度计算用 A9 价 a9UsdForDepthE8', `${depth.a9UsdForDepthE8 ?? '—'}（${reportPriceE8(depth.a9UsdForDepthE8)} USD/A9，取自最新主源小时）`],
        ['深度计算用 GRAM 价 gramUsdE8', `${depth.gramUsdE8 ?? '—'}（${reportPriceE8(depth.gramUsdE8)} USD/GRAM）`],
        ['A9 侧 USD 价值 a9SideUsdE8', `${depth.a9SideUsdE8 ?? '—'}（${reportUsdAmount(depth.a9SideUsdE8)}）`],
        ['GRAM 侧 USD 价值 gramSideUsdE8', `${depth.gramSideUsdE8 ?? '—'}（${reportUsdAmount(depth.gramSideUsdE8)}）`],
        ['较低一侧 USD lowerSideUsdE8', `${depth.lowerSideUsdE8 ?? '—'}（${reportUsdAmount(depth.lowerSideUsdE8)}）`],
        ['池隐含 A9 价 poolImpliedA9UsdE8', `${depth.poolImpliedA9UsdE8 ?? '—'}（${reportPriceE8(depth.poolImpliedA9UsdE8)} USD/A9）`],
        ['池价偏差 poolSpotGapBps', `${depth.poolSpotGapBps ?? '—'} bps（上限 ${depth.thresholds?.maxPoolSpotGapBps ?? '—'} bps）`],
      ]));
      blocks.push(pBlock(`参考卖出：${reportGrouped(rs.sellA9Raw, 9)} A9（raw ${rs.sellA9Raw ?? '—'}）；手续费 ${rs.swapFeeBps ?? '—'} bps；有效输入 inEff=${reportGrouped(rs.inEffA9Raw, 9)} A9；预计得到 ${reportGrouped(rs.outGramNano, 9)} GRAM；估计滑点 ${rs.slippageBps ?? '—'} bps（上限 ${rs.maxSlippageBps ?? '—'} bps）。`));
      blocks.push(table(
        ['检查项', '实际值', '阈值', '判定'],
        pool.checks.map((c) => [c.label, c.actual, c.limit, reportCell(reportPassText(c.pass, '通过', '未通过'), c.pass ? 'ok' : 'bad')]),
      ));
      blocks.push(pBlock(`公式（与 market-oracle.mjs computePoolDepth 一致）：inEff = sell × (10000 - feeBps) / 10000；outGram = reserveGram × inEff / (reserveA9 + inEff)；slippageBps = 10000 - floor(outGram × reserveA9 × 10000 / (sell × reserveGram))；两侧 USD = reserve × usdE8 / 1e9；池隐含价 = reserveGram × gramUsdE8 / reserveA9。实际 STON.fi AMM 公式/费率/税/路由与真实 getter ABI 未验收，本估算不是成交承诺；工具不执行 swap。`));
    }
    section('s5', '五、池储备、深度、参考卖出滑点与池价交叉', blocks);
  }

  // ---- 6. budget + chain state -------------------------------------------------
  {
    const blocks = [];
    if (budget) {
      blocks.push(h3('奖励预算（get_reward_pool_budget / get_protocol_state 复算）'));
      blocks.push(table(
        ['字段', '原始值（raw）', '可读值'],
        [
          ['rewardFundedRaw', budget.rewardFundedRaw ?? '—', `${reportGrouped(budget.rewardFundedRaw, 9)} A9`],
          ['teamFundedRaw', budget.teamFundedRaw ?? '—', `${reportGrouped(budget.teamFundedRaw, 9)} A9`],
          ['baseRewardRaw', budget.baseRewardRaw ?? '—', `${reportGrouped(budget.baseRewardRaw, 9)} A9`],
          ['carryRaw', budget.carryRaw ?? '—', `${reportGrouped(budget.carryRaw, 9)} A9`],
          ['budgetRaw', budget.budgetRaw ?? '—', `${reportGrouped(budget.budgetRaw, 9)} A9`],
          ['positive（预算 > 0）', String(budget.positive === true), budget.positive === true ? '是（通过）' : '否（阻断）'],
        ],
      ));
      blocks.push(pBlock(`预算公式按合约 rewardBudgetParts：base = rewardPoolRemaining / remainingSlots（向下取整），budgetRaw = base + carry；要求与 get_protocol_state/get_pool_schedule 一致且 >0。`));
    } else {
      blocks.push(pBlock('无可用奖励预算（见阻断原因）；不得开轮。'));
    }
    blocks.push(h3('链上快照（只读 getter；本页不校验当前链上是否已变化，签名前须 verify-proposal）'));
    blocks.push(kv([
      ['block.seqno / observedAtSec / 年龄', `${chain.blockSeqno ?? '—'} / ${chain.observedAtSec ?? '—'}（${chain.observedAtSec ? reportTimeUtc(chain.observedAtSec) : '—'}）/ ${reportAgeText(chain.ageSec)}`],
      ['protocolState.currentRoundId / successCount', `${chain.protocolState?.currentRoundId ?? '—'} / ${chain.protocolState?.successCount ?? '—'}`],
      ['protocolState.endAt / poolRemainingRaw', `${chain.protocolState?.endAt ?? '—'} / ${chain.protocolState?.poolRemainingRaw ?? '—'}`],
      ['poolSchedule.roundActive / remainingSlots', `${chain.poolSchedule?.roundActive ?? '—'} / ${chain.poolSchedule?.remainingSlots ?? '—'}`],
      ['currentRound.status', `${chain.currentRound?.statusText ?? '—'}（${chain.currentRound?.status ?? '—'}）`],
      ['currentRound.target / twap', `${chain.currentRound?.targetPriceUsdE8 ?? '—'} / ${chain.currentRound?.twap24hUsdE8 ?? '—'}`],
      ['currentRound.stakeOpenAt / stakeCloseAt', `${chain.currentRound?.stakeOpenAt ?? '—'} / ${chain.currentRound?.stakeCloseAt ?? '—'}`],
      ['currentRound.pendingDeposits', chain.currentRound?.pendingDeposits ?? '—'],
      ['governance roundOpener / expected', `${chain.governanceConfig?.roundOpener ?? '—'} / ${report.expected?.roundOpener ?? '—'}`],
      ['governance keeper / expected', `${chain.governanceConfig?.keeper ?? '—'} / ${report.expected?.keeper ?? '—'}`],
      ['governance teamWallet / treasury', `${chain.governanceConfig?.teamWallet ?? '—'} / ${chain.governanceConfig?.treasury ?? '—'}`],
      ['governance abortTimeoutSeconds', chain.governanceConfig?.abortTimeoutSeconds ?? '—'],
    ]));
    section('s6', '六、奖励预算、链上快照与角色', blocks);
  }

  // ---- 7. OpenRound + hashes + proposal ---------------------------------------
  {
    const blocks = [];
    if (openRound) {
      blocks.push(pBlock('以下仅为未签名待签内容；本页不生成签名、不包装多签、不广播。真实多签可能包装外层消息/改写 queryId，执行前必须逐字段核对。'));
      blocks.push(kv([
        ['消息名 / opcode', `${openRound.name ?? 'OpenRound'} / ${openRound.opcode ?? '0x52540001'}`],
        ['queryId', openRound.queryId ?? '—'],
        ['twap24hUsdE8（= base）', openRound.twap24hUsdE8 ?? '—'],
        ['targetPriceUsdE8', openRound.targetPriceUsdE8 ?? '—'],
        ['bodyBits', openRound.bodyBits ?? '—'],
        ['bodyBocSha256（BoC 字节 sha256）', openRound.bodyBocSha256 ?? '—'],
        ['bodyCellHash（cell 表示哈希）', openRound.bodyCellHash ?? '—'],
      ]));
      blocks.push(h3('body BOC（base64；未签名 OpenRound 单根 cell）'));
      blocks.push(code(openRound.bodyBocBase64 ?? '—'));
      blocks.push(pBlock('body 编码：opcode 0x52540001 (32 bits) + queryId uint64 + twap24hUsdE8 uint128 + targetPriceUsdE8 uint128 = 352 bits。首轮 twap24hUsdE8 填 116000（使合约按固定 base 记录）；后续填 meanFloor。'));
    } else {
      blocks.push(callout('bad', '未生成 OpenRound 待签内容', 'decision.allowed=false 或 plan 缺失：不得手写/伪造 body 绕过规则。先解决阻断原因并重新 preview。'));
    }
    blocks.push(h3('哈希与完整性复算（canonical JSON；去掉自身哈希字段后 sha256）'));
    blocks.push(table(
      ['校验项', '记录值', '复算值', '判定'],
      report.hashChecks.map((h) => [
        h.label,
        h.recorded ?? '—（未记录）',
        h.recomputed ?? '—',
        reportCell(reportPassText(h.ok, '一致/通过', '不一致/未通过', '未校验'), h.ok === true ? 'ok' : (h.ok === false ? 'bad' : 'warn')),
      ]),
    ));
    blocks.push(pBlock(`evidenceHash 绑定全部定价/来源/池/策略/链上字段；previewHash 绑定 preview 其余字段；proposalDigest 绑定提案其余字段；body 哈希绑定待签 OpenRound。任何不一致都须作废重来，绝不手改证据或哈希。`));
    if (proposal) {
      blocks.push(h3('待批提案（未签名）'));
      blocks.push(kv([
        ['指定复核人 approver', proposal.approver ?? '—'],
        ['已批准人 approvedBy', proposal.approvedBy === null ? 'null（工具不代签）' : (proposal.approvedBy ?? '—')],
        ['审批状态 approvalState', proposal.approvalState ?? '—'],
        ['签名数 signatures / broadcastByTool', `${proposal.signatures ?? '—'} / ${proposal.broadcastByTool === true}`],
        ['提案创建时间 createdAtSec', proposal.createdAtSec !== null && proposal.createdAtSec !== undefined ? `${proposal.createdAtSec}（${reportTimeBoth(proposal.createdAtSec)}）` : '—'],
        ['提案有效期 expiresAtSec', proposal.expiresAtSec !== null && proposal.expiresAtSec !== undefined ? `${proposal.expiresAtSec}（${reportTimeBoth(proposal.expiresAtSec)}）` : '—'],
        ['proposalDigest', proposal.proposalDigest ?? '—'],
        ['提案是否满足未签名待批语义', proposal.unsignedPending ? '是（approvedBy=null / PENDING_HUMAN_MULTISIG / signatures=0）' : '否（可能被外部修改，请人工核查，勿当作本工具产物）'],
      ]));
      blocks.push(pBlock('提案字段 approval.approvedBy 恒为 null、signatures 为空、approvalState=PENDING_HUMAN_MULTISIG、broadcastByTool=false；真实批准与签名必须由业主在外部多签流程完成，工具不采集、不验证、不伪造签名。'));
    } else {
      blocks.push(pBlock('尚未提供 --proposal：批准人/approval/提案摘要待 review 生成；当前没有已签名或已批准记录。'));
    }
    section('s7', '七、OpenRound 待签内容、BOC 摘要与哈希完整性', blocks);
  }

  // ---- 8. manual checklist + 2/3 multisig -------------------------------------
  {
    const blocks = [];
    blocks.push(kv([
      ['指定复核人 approver', proposal?.approver ?? '未指定（preview 阶段；运行 review --approver <name> 指定）'],
      ['已批准人 approvedBy', proposal ? (proposal.approvedBy === null ? 'null（工具不代签）' : String(proposal.approvedBy)) : '—（尚未 review）'],
      ['审批状态 approvalState', proposal?.approvalState ?? '—（尚未 review）'],
      ['签名数 signatures', proposal ? String(proposal.signatures ?? 0) : '0'],
      ['有效期 expiresAtSec', `${report.expiresAtSec}（${report.expiresText}）`],
      ['证据哈希 evidenceHash', report.hashes?.evidenceHash ?? '—'],
      ['queryId', openRound?.queryId ?? '—'],
      ['bodyBocSha256', openRound?.bodyBocSha256 ?? '—'],
    ]));
    blocks.push(callout('warn', '2/3 多签缺口（未实现、未验收）', '本仓库未实现多签提案创建、审批收集、签名生成或执行广播接口；真实多签钱包类型/ABI、外层消息/queryId 处理、附加 TON 值均未验证。工具只产出未签名提案 JSON 与待签 OpenRound body；approval.approvedBy 恒为 null、signatures=[]、approvalState=PENDING_HUMAN_MULTISIG、broadcastByTool=false。真实 2/3 多签创建/审批/签名/执行完全由业主在外部多签钱包逐笔手动完成，本工具不参与。详见 docs/95「多签/逐笔确认」。'));
    blocks.push(h3('逐项人工复核清单（每项 ☐ 均须人工确认）'));
    blocks.push(list(report.checklist.map((item) => `☐ ${item}`)));
    blocks.push(h3('当前可行的业主操作序列'));
    blocks.push(list(report.operatorSteps, true));
    blocks.push(h3('需补齐的真实接口/验收项（未完成前真实开轮保持禁止）'));
    blocks.push(list([
      '多签：真实 2/3 多签钱包类型/地址/ABI、提案创建编码、外层消息与 queryId 处理、附加 TON 值、签名收集/审批状态查询、执行接口与失败恢复；逐笔确认的签名人身份/时间/哈希绑定审计。',
      '真实主网只读 RPC：真实部署后的 get_protocol_state / get_pool_schedule / get_reward_pool_budget / get_governance_config / get_round / 池 getter；TonCenter 限流/API key/重试与真实延迟。',
      '真实 A9 主网部署（JettonMaster / RoundController / 池地址）与真实 STON.fi A9/GRAM 池、真实池 getter ABI、GRAM 资产类型（是否原生 TON）。',
      '真实 A9 独立行情源（当前未确认）与经业主批准的 GRAM/USD 来源；真实 24h 小时数据口径、对齐与样本完整性。',
      '真实 2/3 多签执行后的 OpenRound 回执：tx body / EvRoundOpened / get_round 与 receipt-check 主网验证。',
      '业主对全部阈值、深度/滑点、参考卖出规模、资金与建池方案、失败/中止后规则的书面批准。',
    ]));
    section('s8', '八、人工复核清单与 2/3 多签逐笔确认', blocks);
  }

  // ---- 9. policy + declarations ------------------------------------------------
  {
    const blocks = [];
    blocks.push(table(
      ['配置字段', '本页取值（来自 preview.evidence.policy）', '说明'],
      report.policyRows.map((r) => [r.field, r.value, r.note ?? '']),
    ));
    blocks.push(callout('info', '无隐含生产默认值', 'policy 中每个字段都必须显式提供：缺失 → POLICY_INCOMPLETE；未知字段 → POLICY_INVALID；范围非法 → POLICY_INVALID。sample/exampleOnly=true 的配置会被 live preview 拒绝（EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE）。本页取值若是隔离样例，仅为演练值，不是生产默认，也不是已批准阈值。建议起点模板：node operations/open-round.mjs thresholds-example（exampleOnly:true、PENDING_OWNER_APPROVAL、productionDefault:false，不是 config）。'));
    if (report.exampleOnly) {
      blocks.push(callout('warn', FIXTURE_BANNER, '本页价格、池储备、地址、阈值、哈希全部是隔离 fixture 构造值；没有真实 A9 行情、没有真实池、没有真实主网回执；禁止将本页用作真实开轮运营验收。'));
    }
    blocks.push(h3('未验证项 / 本页没有证明什么'));
    blocks.push(list([
      '真实 A9 独立行情源：尚未确认（2026-12-19 只读探测 Binance/OKX/CoinGecko/KuCoin/CoinMarketCap/GeckoTerminal/DexScreener 均未发现当前 A9 协议的真实来源；主网 JettonMaster 计划地址 uninitialized）。',
      '真实 GRAM/USD 来源：CEX 公开即期报价可达，但尚未作为生产来源验收/审批，也未完成 24h 历史数据口径验证；GRAM 是否即原生 TON 需业主确认。',
      '真实 STON.fi A9/GRAM 池：不存在（STON.fi 资产/池列表无计划 A9 jetton master；无真实池地址、无真实 getter ABI/槽位/资产类型验证）。',
      '真实 2/3 多签 OpenRound 创建/审批/执行接口：未实现、未验证（本工具不签名、不广播）。',
      '真实 TonCenter 主网 getter 全链路与回执事件索引：未对真实部署验证；公共无 key 突测出现 HTTP 429。',
      '真实阈值/深度/滑点/参考卖出规模/资金与建池方案：全部待业主审批。',
      '真实运营验收：本轮仅在隔离 fixture 上验证；不得用 fixture 或模拟行情冒充真实运营验收。',
    ]));
    if (report.warnings.length > 0) {
      blocks.push(h3('工具 warnings（原始英文）'));
      blocks.push(list(report.warnings));
    }
    section('s9', '九、阈值来源、声明与未验证项', blocks);
  }

  // ---- appendix: active-round settlement precheck (display only) --------------
  if (settlement) {
    const blocks = [];
    blocks.push(callout('warn', '活动轮结算预检（只读提示）', '当前存在活动轮时，本页开轮结论仍为阻断；以下仅作人工处理 Settle/Abort 的参考。工具不编码、不签名、不发送 SettleRound / AbortRound / EmergencyAbortRound / CancelEmptyRound；合约不校验行情，qualifiedCandles 需人工核实。'));
    blocks.push(kv([
      ['roundId / roundStatus', `${settlement.roundId ?? '—'} / ${settlement.roundStatusText ?? '—'}`],
      ['canSubmitSettle', settlement.canSubmitSettle === true ? 'true（仅提示，不发送）' : 'false'],
      ['pendingDeposits', settlement.pendingDeposits ?? '—'],
      ['observation.status', settlement.observation?.status ?? '—'],
      ['observation.windowStart / windowEnd', `${settlement.observation?.windowStartSec ?? '—'}（${settlement.observation?.windowStartSec ? reportTimeUtc(settlement.observation.windowStartSec) : '—'}） / ${settlement.observation?.windowEndSec ?? '—'}（${settlement.observation?.windowEndSec ? reportTimeUtc(settlement.observation.windowEndSec) : '—'}）`],
      ['qualifiedCandles / passed', `${settlement.observation?.qualifiedCandles ?? '—'} / ${settlement.observation?.passed ?? '—'}`],
      ['candleHash', settlement.observation?.candleHash ?? '—'],
      ['observation timing', settlement.timing ? JSON.stringify(settlement.timing) : '—'],
      ['recommended / guidance', `${settlement.recommended ?? '—'} / ${settlement.guidance ?? '—'}`],
    ]));
    if (settlement.reasons.length > 0) {
      blocks.push(table(
        ['原因码', '中文说明', '技术详情'],
        settlement.reasons.map((r) => [reportCell(r.code, 'bad'), r.chinese, r.message || '—']),
      ));
    }
    if (settlement.actions.length > 0) {
      blocks.push(table(
        ['动作', 'eligible', '发送角色', '最低附 TON（nano）', '说明'],
        settlement.actions.map((a) => [
          SETTLEMENT_ACTION_LABELS[a.name] ?? a.name,
          reportCell(a.eligible ? '可提交（仅提示）' : '不可提交', a.eligible ? 'warn' : 'bad'),
          a.senderRole ?? '—',
          a.minValueNano ?? '—',
          a.note ?? '—',
        ]),
      ));
    }
    section('s10', '附：活动轮结算预检（只读提示，不是开轮建议）', blocks);
  }

  return sections;
}

// --- Markdown renderer --------------------------------------------------------

function mdEscape(value) {
  return String(value === null || value === undefined ? '—' : value)
    .replace(/\r?\n/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function mdCell(cell) {
  const raw = isPlainObject(cell) ? cell.text : cell;
  return mdEscape(raw).replace(/\|/g, '\\|');
}

function mdTable(headers, rows) {
  const out = [];
  out.push(`| ${headers.map((h) => mdEscape(h).replace(/\|/g, '\\|')).join(' | ')} |`);
  out.push(`| ${headers.map(() => '---').join(' | ')} |`);
  for (const row of rows) out.push(`| ${row.map(mdCell).join(' | ')} |`);
  return out.join('\n');
}

function mdBlock(block) {
  if (block.type === 'p') return mdEscape(block.text);
  if (block.type === 'h3') return `### ${mdEscape(block.text)}`;
  if (block.type === 'kv') return mdTable(['项目', '值'], block.rows);
  if (block.type === 'table') return mdTable(block.headers, block.rows);
  if (block.type === 'list') {
    return block.items.map((item, i) => (block.ordered ? `${i + 1}. ${mdEscape(item)}` : `- ${mdEscape(item)}`)).join('\n');
  }
  if (block.type === 'callout') return `> **${mdEscape(block.title)}** ${mdEscape(block.text)}`;
  if (block.type === 'code') return '```\n' + String(block.text).replace(/```/g, '` ` `') + '\n```';
  return '';
}

/** Render the review report as Markdown (offline, self-contained text; no external assets). */
export function renderReviewMarkdown(report) {
  const sections = buildReportBlocks(report);
  const lines = [];
  lines.push('# A9 v17.5 开轮复核页（只读 · 未签名 · 未广播）');
  lines.push('');
  lines.push(`> **${mdEscape(report.banner)}**`);
  if (report.exampleOnly) lines.push('>', '> 本页所有价格、池储备、地址、哈希与阈值均来自隔离 fixture 或示例计算，不是真实行情或真实池；禁止用于真实签名、开轮或运营验收。');
  lines.push('');
  lines.push(`- schema：${report.schema}；exampleOnly=${report.exampleOnly}；allowed=${report.allowed}；blocked=${report.blocked}；decisionAllowed=${report.decisionAllowed}；integrityOk=${report.integrityOk}`);
  lines.push(`- 证据时点 asOfSec：${report.asOfSec}（${report.asOfText}）；有效期至 expiresAtSec：${report.expiresAtSec}（${report.expiresText}）`);
  lines.push(`- 生成：${report.generatedBy}（离线只读；不发起网络请求、不签名、不广播、不自动开轮）`);
  lines.push('');
  for (const section of sections) {
    lines.push(`## ${section.title}`);
    lines.push('');
    for (const block of section.blocks) {
      lines.push(mdBlock(block));
      lines.push('');
    }
  }
  lines.push('---');
  lines.push('本页由 `operations/open-round.mjs report` 生成：只读、离线、不构成签名/广播/开轮授权；详细规则见 `docs/85-D04-行情与开轮工具.md` 与 `docs/95-D04-真实数据核实与开轮复核入口.md`。');
  lines.push('');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

// --- self-contained HTML renderer (no external scripts/fonts/CDN; CSP-safe) ----

function htmlEscape(value) {
  return String(value === null || value === undefined ? '—' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function htmlCell(cell) {
  if (isPlainObject(cell)) {
    const text = htmlEscape(cell.text);
    return cell.tone ? `<span class="tone ${cell.tone}">${text}</span>` : text;
  }
  return htmlEscape(cell);
}

function htmlTable(headers, rows, { kv = false } = {}) {
  const head = headers.map((h) => `<th scope="col">${htmlEscape(h)}</th>`).join('');
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${htmlCell(cell)}</td>`).join('')}</tr>`).join('\n');
  return `<div class="table-wrap"><table${kv ? ' class="kv"' : ''}><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

function htmlBlock(block) {
  if (block.type === 'p') return `<p>${htmlEscape(block.text)}</p>`;
  if (block.type === 'h3') return `<h3>${htmlEscape(block.text)}</h3>`;
  if (block.type === 'kv') {
    const rows = block.rows.map(([label, value]) => `<tr><th scope="row">${htmlEscape(label)}</th><td>${htmlEscape(value)}</td></tr>`).join('\n');
    return `<div class="table-wrap"><table class="kv"><tbody>\n${rows}\n</tbody></table></div>`;
  }
  if (block.type === 'table') return htmlTable(block.headers, block.rows);
  if (block.type === 'list') {
    const tag = block.ordered ? 'ol' : 'ul';
    return `<${tag}>\n${block.items.map((item) => `<li>${htmlEscape(item)}</li>`).join('\n')}\n</${tag}>`;
  }
  if (block.type === 'callout') {
    return `<div class="callout ${block.tone || 'info'}"><div class="callout-title">${htmlEscape(block.title)}</div><div class="callout-text">${htmlEscape(block.text).replace(/\n/g, '<br>')}</div></div>`;
  }
  if (block.type === 'code') return `<pre class="code">${htmlEscape(block.text)}</pre>`;
  return '';
}

const REPORT_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
html { background: #f3f5f8; }
body { margin: 0; background: #f3f5f8; color: #18212c; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; line-height: 1.58; font-size: 14px; }
.page { max-width: 1140px; margin: 0 auto; padding: 26px 20px 56px; }
.page-head { background: #ffffff; border: 1px solid #d6dde6; border-radius: 12px; padding: 22px 24px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(16, 24, 40, .04); }
.eyebrow { font-size: 12px; letter-spacing: .08em; color: #59697c; }
h1 { font-size: 27px; line-height: 1.25; margin: 6px 0 2px; }
.subtitle { color: #48596b; font-size: 15px; }
.banner { border-radius: 9px; padding: 12px 15px; margin-top: 12px; border: 1px solid; font-weight: 600; }
.banner.warn { background: #fff7e6; border-color: #edc272; color: #744600; }
.banner.bad { background: #fef0ef; border-color: #e5a19a; color: #8a1c14; }
.banner.ok { background: #ecf8f1; border-color: #93c9a8; color: #145a34; }
.banner.info { background: #eef5fb; border-color: #b7cee2; color: #244b6b; }
.meta { margin: 14px 0 0; padding: 0; list-style: none; color: #47586a; font-size: 13px; }
.meta li { margin: 3px 0; overflow-wrap: anywhere; }
.meta code, code, .code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
.section { background: #ffffff; border: 1px solid #d6dde6; border-radius: 12px; padding: 18px 22px 6px; margin: 16px 0; box-shadow: 0 1px 2px rgba(16, 24, 40, .04); }
.section > h2 { font-size: 19px; margin: 0 0 10px; padding-left: 10px; border-left: 5px solid #2e5d8a; line-height: 1.35; }
h3 { font-size: 15px; margin: 18px 0 6px; color: #1e3a56; }
p { margin: 8px 0 12px; }
ul, ol { margin: 8px 0 14px; padding-left: 24px; }
li { margin: 5px 0; overflow-wrap: anywhere; }
.table-wrap { overflow-x: auto; margin: 8px 0 14px; }
table { border-collapse: collapse; width: 100%; background: #ffffff; font-size: 13px; }
th, td { border: 1px solid #d7dee7; padding: 6px 8px; text-align: left; vertical-align: top; word-break: break-word; overflow-wrap: anywhere; }
thead th { background: #eef2f6; color: #26394d; font-weight: 600; white-space: nowrap; }
table.kv th { width: 31%; background: #f6f8fa; color: #33485d; font-weight: 600; }
table.kv tbody tr:nth-child(even) td { background: #fbfcfd; }
.callout { border-radius: 9px; padding: 11px 14px; margin: 10px 0 14px; border: 1px solid; }
.callout-title { font-weight: 700; margin-bottom: 3px; }
.callout.warn { background: #fff7e6; border-color: #edc272; color: #6f4300; }
.callout.bad { background: #fef0ef; border-color: #e5a19a; color: #821a12; }
.callout.ok { background: #ecf8f1; border-color: #93c9a8; color: #145a34; }
.callout.info { background: #eef5fb; border-color: #b7cee2; color: #244b6b; }
.tone.ok { color: #146c3a; font-weight: 600; }
.tone.bad { color: #b3261e; font-weight: 600; }
.tone.warn { color: #8a5a00; font-weight: 600; }
.code { background: #0f172a; color: #e5edf7; border-radius: 8px; padding: 12px 14px; margin: 8px 0 14px; white-space: pre-wrap; word-break: break-all; font-size: 12px; line-height: 1.5; }
.footer { color: #5c6c7d; font-size: 12px; margin-top: 22px; border-top: 1px solid #d6dde6; padding-top: 12px; }
@media print { html, body { background: #ffffff; } .page { max-width: none; padding: 0; } .page-head, .section { box-shadow: none; break-inside: avoid; } .section { margin: 10px 0; } }
`;

/** Render the review report as a self-contained static HTML page (offline, no scripts/assets). */
export function renderReviewHtml(report) {
  const sections = buildReportBlocks(report);
  const head = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src \'none\'; font-src \'none\'; connect-src \'none\'; base-uri \'none\'; form-action \'none\'">',
    '<meta name="referrer" content="no-referrer">',
    `<title>A9 v17.5 开轮复核页 — ${htmlEscape(report.blocked ? '已阻断' : '预计算通过（非授权）')}</title>`,
    `<style>${REPORT_CSS}</style>`,
    '</head>',
    '<body>',
    '<main class="page">',
    '<header class="page-head">',
    '<div class="eyebrow">A9 Protocol v17.5 · D-04 只读复核材料</div>',
    '<h1>开轮复核页</h1>',
    '<div class="subtitle">只读 · 未签名 · 未广播 · 不自动开轮 · 不建池/加池 · 不 swap</div>',
  ];
  if (report.exampleOnly) head.push(`<div class="banner warn">${htmlEscape(FIXTURE_BANNER)} — 本页所有价格、池储备、地址、哈希与阈值均为隔离 fixture/示例，不是真实行情或真实池；禁止用于真实签名、开轮或运营验收。</div>`);
  if (report.blocked) {
    head.push(`<div class="banner bad">已阻断开轮：decision.allowed=${report.decisionAllowed}，integrityOk=${report.integrityOk}，共 ${report.reasons.length} 项阻断原因。不得据此签名或开轮。</div>`);
  } else {
    head.push('<div class="banner ok">预计算通过（allowed=true），但这不是授权：仍须人工逐项复核、2/3 多签逐笔确认，并在签名前重新运行 verify-proposal。</div>');
  }
  head.push('<div class="banner info">离线只读：本页不发起网络请求；工具不签名、不广播、不自动开轮、不建池/加池、不 swap；真实 2/3 多签创建/审批/执行接口尚未实现（见 docs/95）。</div>');
  head.push('<ul class="meta">');
  head.push(`<li>schema：${htmlEscape(report.schema)}；exampleOnly=${report.exampleOnly}；allowed=${report.allowed}；blocked=${report.blocked}；productionReady=${report.productionReady}</li>`);
  head.push(`<li>证据时点 asOfSec：${report.asOfSec}（${htmlEscape(report.asOfText)}）；有效期至 expiresAtSec：${report.expiresAtSec}（${htmlEscape(report.expiresText)}）</li>`);
  head.push(`<li>生成：${htmlEscape(report.generatedBy)}（离线只读；不签名、不广播、不自动开轮）</li>`);
  head.push('</ul>');
  head.push('</header>');
  const body = sections.map((section) => `<section class="section" id="${htmlEscape(section.id)}">\n<h2>${htmlEscape(section.title)}</h2>\n${section.blocks.map(htmlBlock).join('\n')}\n</section>`).join('\n');
  const footer = '<footer class="footer">本页由 operations/open-round.mjs report 生成：只读、离线、不构成签名/广播/开轮授权。详细规则见 docs/85-D04-行情与开轮工具.md 与 docs/95-D04-真实数据核实与开轮复核入口.md。</footer>';
  return [...head, body, footer, '</main>', '</body>', '</html>', ''].join('\n');
}

/** Machine-readable summary for `report --out <dir>` (safe to print to stdout). */
export function reportSummary(report, files = null) {
  return {
    schema: REPORT_SUMMARY_SCHEMA,
    ok: true,
    readOnly: true,
    authorized: false,
    manualReviewRequired: true,
    exampleOnly: report.exampleOnly === true,
    banner: report.banner,
    mode: report.mode ?? null,
    allowed: report.allowed === true,
    blocked: report.blocked === true,
    decisionAllowed: report.decisionAllowed === true,
    integrityOk: report.integrityOk === true,
    reasonCodes: report.reasonCodes ?? [],
    roundId: report.round?.roundId ?? null,
    firstRound: report.round?.firstRound === true,
    basePriceUsdE8: report.pricing?.basePriceUsdE8 ?? null,
    targetPriceUsdE8: report.pricing?.targetPriceUsdE8 ?? null,
    queryId: report.openRound?.queryId ?? null,
    bodyBocSha256: report.openRound?.bodyBocSha256 ?? null,
    bodyCellHash: report.openRound?.bodyCellHash ?? null,
    evidenceHash: report.hashes?.evidenceHash ?? null,
    previewHash: report.hashes?.previewHash ?? null,
    proposalDigest: report.hashes?.proposalDigest ?? null,
    chainSnapshotHash: report.hashes?.chainSnapshotHash ?? null,
    approver: report.proposal?.approver ?? null,
    approvalState: report.proposal?.approvalState ?? null,
    approvedBy: report.proposal?.approvedBy ?? null,
    signatures: report.proposal?.signatures ?? 0,
    files: files ?? null,
    warnings: report.warnings ?? [],
  };
}

export default {
  decideOpenRound,
  previewFromFixture,
  previewLive,
  createProposal,
  verifyProposal,
  verifyReceipt,
};
