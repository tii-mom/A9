import { businessNetwork } from './v175/business.mjs';
import { checkStandaloneD1 } from './v175/database.mjs';
import { createV175ChainReader } from './v175/chain-reader.mjs';
import {
  PUBLIC_PATHS, PUBLIC_VARY, DISPLAY_LIMIT_MS, VERIFIED_TTL_MS, displaySnapshot, hasIdentity, publicDeadline, snapshotAge,
} from './v175/public-snapshot.mjs';
import { failureKind, publicReadTrace, warnPublicRead } from './chain-read-diagnostics.mjs';
import { oracleApplies, runRoundOracle } from './v175/round-oracle.mjs';
import { verifiedSettlementTxHash } from './v175/settlement-receipt.mjs';
import { newCheckout } from './v175/checkout.mjs';
import { validateLaunchStageEnv } from './live-funds.mjs';
import { resolveProtocolVersion, isV174Protocol, isV175Protocol, usesPoolSchedule } from './v15-indexer.mjs';
import { createV174ChainReader } from './v174-chain-reader.mjs';
import { isIsolatedFast, fastBindingErrors } from './isolated-fast.mjs';
import { stakeQueueIndexes, matchesStakeIndex } from './stake-queue-schema.mjs';
import { reviewSnapshot, queueBacklog } from './queue-observability.mjs';
import { createTonCenterV17ChainReader } from './v17-finality-verifier.mjs';
import { AuditLog } from './audit-log.mjs';
import { allowedBrowserOrigin, WalletSessions } from './wallet-sessions.mjs';
// A9 Protocol v15 — Cloudflare Worker production/testnet entrypoint.
// Automatically switches to D1 persistence when env.DB is bound; falls back to memory locally.
import {
  buildReadiness, buildOperationsReadiness, evaluateRefundReserveState, evaluateRunnerHeartbeat,
  resolveRunnerHeartbeatMaxAgeSec, summarizeAdminAlertState,
} from './readiness.mjs';
import { createApiRouter, parseApiQuery } from './api.mjs';
import { TonCenterClient } from './toncenter.mjs';
import { walletMarket } from './starter-balance.mjs';
import { PromoHotWalletEngine } from './promo-hotwallet.mjs';
import { PresaleHotWalletEngine, retryPaidChestCardJobs, retryPromoCardJobs } from './presale-hotwallet.mjs';
import { runWarmupRewardJobs } from './d1-warmup-reward-holds.mjs';
import { SocialStore } from './social-store.mjs';
import { PredictionEngine, ProgressionEngine } from './growth-engine.mjs';
import { ChestEngine } from './chest-engine.mjs';
import { D1ChestEngine } from './d1-chest-store.mjs';
import { QuestCardEngine } from './quest-card-engine.mjs';
import { D1QuestCardEngine } from './d1-quest-card-store.mjs';
import { D1PromoStore } from './d1-promo-store.mjs';
import { D1SocialStore, D1PredictionEngine, D1ProgressionEngine, D1PresaleStore } from './d1-growth-store.mjs';
import { D1PromoBudgetLedger, MemoryPromoBudgetLedger } from './promo-budget.mjs';
import { resolvePredictionConfig, PredictionConfigError } from './prediction-config.mjs';
import { D1V17RewardEngine, V17RewardEngine } from './v17-rewards.mjs';
import { D1IdentityStore, MemoryIdentityStore } from './auth.mjs';
import { TelegramBroadcaster, D1BroadcastLog, MemoryBroadcastLog } from './tg-broadcaster.mjs';
import { addressKey, normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { PILOT_ALLOWLIST_VAR, validatePilotAllowlistConfig } from './pilot-allowlist.mjs';
import { runDailyOpsReport } from './ops-report.mjs';
import { acquireCronLease, releaseCronLease, runCronStage } from './cron-coordinator.mjs';
import { knownStakeCount, knownStakeRaw, knownRoundScore } from './round-stake-count.mjs';
import { readRoundsInBatchesSettled } from './round-reads.mjs';
import {
  MAX_BODY_BYTES, RATE_LIMIT_GROUPS, createD1RateLimitAdapter,
  classifyRateLimitRoute, resolveClientIp,
} from './rate-limit.mjs';
import { timingSafeEqualStr, isStrictDeployEnv } from './runtime-utils.mjs';

const shadowDatabaseViews = new WeakMap();

// Shadow mode only exposes read statements, including explicit health metadata reads.
// All runtime SQL is application-owned; dynamic values continue to use bound parameters.
function createShadowDatabase(db) {
  if (shadowDatabaseViews.has(db)) return shadowDatabaseViews.get(db);
  const prepared = new WeakMap();
  const wrap = (statement) => {
    const view = {
      bind: (...params) => wrap(statement.bind(...params)),
      first: (...args) => statement.first(...args),
      all: () => statement.all(),
      run: () => statement.run(),
    };
    prepared.set(view, statement);
    return view;
  };
  const view = {
    prepare(sql) {
      const text = String(sql).trim().replace(/;$/, '');
      if (text.includes(';') || (!/^SELECT\b/i.test(text) && !/^PRAGMA table_info\([a-z0-9_]+\)$/i.test(text))) {
        throw new Error('SHADOW_DATABASE_WRITE_BLOCKED');
      }
      return wrap(db.prepare(text));
    },
    batch(statements) {
      return db.batch(statements.map((statement) => {
        if (!prepared.has(statement)) throw new Error('SHADOW_DATABASE_WRITE_BLOCKED');
        return prepared.get(statement);
      }));
    },
  };
  shadowDatabaseViews.set(db, view);
  return view;
}

function resolveCorsOrigin(request, env) {
  return allowedBrowserOrigin(request.headers.get('origin'), env);
}

function corsHeaders(contentType = 'application/json; charset=utf-8', extra = {}, origin = null) {
  return {
    'content-type': contentType,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    // HSTS：仅声明当前主机。includeSubDomains 需要先确认所有子域（含候选域、内部运维域）
    // 都已强制 HTTPS 才能开启，否则会让纯 HTTP 子域直接不可访问。
    'strict-transport-security': 'max-age=31536000',
    ...(origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {}),
    'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, x-a9-admin-token, x-a9-admin-session, x-telegram-init-data, x-idempotency-key',
    vary: 'Origin',
    ...extra,
  };
}

export function buildNormalizedOgCacheUrl(url) {
  const u = new URL(url.origin + url.pathname);
  const ratio = String(url.searchParams.get('ratio') || '').trim().toLowerCase();
  if (ratio === '16x9' || ratio === '9x16') {
    u.searchParams.set('ratio', ratio);
  }
  return u.toString();
}

const CHAIN_CACHE_TTL_SEC = 15;
const CHAIN_CACHE_STALE_MAX_SEC = 60;
const TERMINAL_ROUND_TTL_SEC = 60;
const CLOCK_SKEW_TOLERANCE_SEC = 5;
const RECENT_CHAIN_REFRESH_WINDOW = 6;

export function routeNeedsChainState(pathname, request = null, body = null, env = {}) {
  if (pathname === '/api/telegram/webhook') {
    const expected = String(env?.A9_TG_WEBHOOK_SECRET || '').trim();
    const provided = String(request?.headers?.get?.('x-telegram-bot-api-secret-token') || '').trim();
    if (!expected || !timingSafeEqualStr(provided, expected)) return false;
    const text = String(body?.message?.text || body?.edited_message?.text || '').trim();
    return /^\/status(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(text);
  }
  return (
    pathname === '/api/health' ||
    pathname === '/api/admin/health' ||
    (pathname === '/api/wallet/signing-review' && ['stake','early_exit','claim'].includes(body?.action)) ||
    pathname === '/api/config' ||
    pathname === '/api/rounds' ||
    pathname.startsWith('/api/rounds/') ||
    pathname.startsWith('/api/user/') ||
    pathname === '/api/prediction/bet' ||
    pathname.startsWith('/api/prediction/user/') ||
    pathname.startsWith('/api/prediction/activate') ||
    pathname.startsWith('/api/progression/') ||
    pathname.startsWith('/api/warmup/') ||
    pathname.startsWith('/api/admin/warmup/') ||
    pathname === '/api/admin/prediction/settle' ||
    (request?.method==='GET' && /^\/api\/presale\/delivery\/[a-f0-9]{32}$/.test(pathname)
      && new URL(request.url).searchParams.get('review')==='1') ||
    (['POST','PATCH'].includes(request?.method) && newCheckout(pathname, body?.action)) ||
    pathname === '/api/cards/stake-intent' ||
    pathname === '/api/cards/stake-verify' ||
    pathname === '/api/cards/supply-transparency' ||
    pathname.startsWith('/api/market/listings') ||
    pathname.startsWith('/c/')
  );
}

const STATUS_NAME_TO_CODE = { UNOPENED: 0, ACTIVE: 1, SUCCEEDED: 2, FAILED: 3, ABORTED: 4 };
const STATUS_CODE_TO_NAME = ['UNOPENED', 'ACTIVE', 'SUCCEEDED', 'FAILED', 'ABORTED'];

export function isFreshRound(status, fetchedAt, nowSec) {
  const ts = Number(fetchedAt || 0);
  if (!Number.isFinite(ts) || ts <= 0) return false;
  const age = nowSec - ts;
  const ttl = [2, 3, 4].includes(Number(status)) ? TERMINAL_ROUND_TTL_SEC : CHAIN_CACHE_TTL_SEC;
  // 允许小幅跨秒写入或边缘节点时钟漂移，避免 1~5 秒未来时间戳导致缓存击穿；明显过期仍判陈旧。
  return age >= -CLOCK_SKEW_TOLERANCE_SEC && age <= ttl;
}

async function readCandlesFromD1(db, minRoundId, { maxRoundId = null, strict = false } = {}) {
  const candlesByRound = new Map();
  if (!db) return candlesByRound;
  try {
    const query = maxRoundId === null
      ? db.prepare('SELECT * FROM round_candles WHERE round_id >= ? ORDER BY round_id ASC, candle_index ASC')
        .bind(Number(minRoundId || 0))
      : db.prepare('SELECT * FROM round_candles WHERE round_id >= ? AND round_id <= ? ORDER BY round_id ASC, candle_index ASC')
        .bind(Number(minRoundId || 0), Number(maxRoundId));
    const cRes = await query.all();
    for (const c of cRes?.results || []) {
      const rId = Number(c.round_id);
      if (!candlesByRound.has(rId)) candlesByRound.set(rId, []);
      candlesByRound.get(rId).push({
        candleIndex: Number(c.candle_index),
        periodStart: Number(c.period_start),
        periodEnd: Number(c.period_end),
        twapPriceUsdE8: String(c.twap_price_usd_e8),
        qualified: Number(c.qualified) === 1,
      });
    }
  } catch (error) {
    if (strict) throw error;
    // ignore D1 candle read failure
  }
  return candlesByRound;
}

export async function readCachedRoundsFromD1(db, nowSec, { allowStale = false, expectedController = null, trace } = {}) {
  try {
    const rRes = await db
      .prepare('SELECT * FROM rounds_cache ORDER BY round_id DESC LIMIT 12')
      .all();
    const rows = (rRes?.results || []).slice().sort((a, b) => Number(a.round_id || 0) - Number(b.round_id || 0));
    if (!rows.length) return null;
    if (expectedController) {
      const wantCtrl = normalizeTonAddress(expectedController);
      if (wantCtrl) {
        try {
          const snapRes = await db.prepare('SELECT round_id, round_controller FROM v17_round_finality_snapshots WHERE round_id >= ?')
            .bind(Number(rows[0].round_id || 0)).all();
          const snaps = snapRes?.results || [];
          if (snaps.some((s) => s?.round_controller && normalizeTonAddress(s.round_controller) !== wantCtrl)) {
            return null;
          }
        } catch {
          // 旧测试库可能未建 finality_snapshots 表，忽略表缺失
          if (trace) { trace.d1Failed = true; warnPublicRead(trace,'d1'); }
        }
      }
    }
    if (!allowStale && rows.some((row) => {
      const status = STATUS_NAME_TO_CODE[String(row.status)] ?? Number(row.status);
      return !isFreshRound(status, row.updated_at, nowSec);
    })) return null;

    const minRoundId = Number(rows[0].round_id || 0);
    const candlesByRound = await readCandlesFromD1(db, minRoundId);

    const rounds = rows.map((r) => ({
      roundId: Number(r.round_id),
      chainFetchedAt: Number(r.updated_at || 0),
      round: {
        status: STATUS_NAME_TO_CODE[String(r.status)] ?? Number(r.status || 0),
        targetPriceUsdE8: String(r.target_price_usd_e8 || '0'),
        twap24hUsdE8: String(r.twap_24h_usd_e8 || '0'),
        stakeOpenAt: Number(r.stake_open_at || 0),
        stakeCloseAt: Number(r.stake_close_at || 0),
        settledAt: Number(r.settled_at || 0),
        totalStakeRaw: knownStakeRaw(r.total_stake_raw),
        earlyStakeRaw: String(r.early_stake_raw || '0'),
        totalWeightRaw: knownStakeRaw(r.total_weight_raw ?? r.total_stake_raw),
        rewardBudgetRaw: String(r.reward_budget_raw || '0'),
        qualifiedCandles: knownRoundScore(r.qualified_candles),
        candleHash: String(r.candle_hash || '0x0'),
        immediateBps: r.immediate_bps == null ? null : Number(r.immediate_bps),
        vestingSeconds: Number(r.vesting_seconds || 1209600),
        earlyWindowSeconds: Number(r.early_window_seconds || 21600),
        lockedSlices: Number(r.locked_slices || 0),
        unlockedSlices: Number(r.unlocked_slices || 0),
        burnedSlices: Number(r.burned_slices || 0),
        lockedTotalRaw: String(r.locked_total_raw || '0'),
        stakeCount: knownStakeCount(r.stake_count),
      },
      candles: candlesByRound.get(Number(r.round_id)) || [],
    }));
    return rounds;
  } catch {
    if (trace) { trace.d1Failed = true; warnPublicRead(trace,'d1'); }
    return null;
  }
}

export async function writeCandlesToD1(db, roundId, candles) {
  if (!db || !Array.isArray(candles) || !candles.length) return 0;
  const rId = Number(roundId);
  const stmts = candles.map((c) =>
    db
      .prepare(
        `INSERT INTO round_candles (
           round_id, candle_index, period_start, period_end, twap_price_usd_e8, qualified
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(round_id, candle_index) DO UPDATE SET
           period_start = excluded.period_start,
           period_end = excluded.period_end,
           twap_price_usd_e8 = excluded.twap_price_usd_e8,
           qualified = excluded.qualified`,
      )
      .bind(
        rId,
        Number(c.candleIndex),
        Number(c.periodStart),
        Number(c.periodEnd),
        String(c.twapPriceUsdE8),
        c.qualified ? 1 : 0,
      ),
  );
  await db.batch(stmts);
  return stmts.length;
}

async function writeRoundsCacheToD1(db, rounds, nowSec, env) {
  if (!db || !rounds.length) return true;
  try {
    // The existing cache schema requires a count. Do not turn an incomplete RPC
    // observation into a freshly cached zero or overwrite a previously observed row.
    if (rounds.some(({round}) => knownStakeCount(round?.stakeCount) === null
      || knownStakeRaw(round.totalStakeRaw) === null
      || ([2, 3].includes(Number(round.status)) && knownRoundScore(round.qualifiedCandles) === null))) return false;
    // A changed D1 version means another reader wrote since this read began.
    const stmts = rounds.map(({ roundId, round, chainFetchedAt, expectedUpdatedAt }) =>
      db
        .prepare(
          `INSERT INTO rounds_cache (
             round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at,
             settled_at, total_stake_raw, early_stake_raw, total_weight_raw, reward_budget_raw, qualified_candles,
             candle_hash, immediate_bps, vesting_seconds, early_window_seconds, unlock_model,
             locked_slices, unlocked_slices, burned_slices, locked_total_raw,
             stake_count, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(round_id) DO UPDATE SET
             status = excluded.status,
             target_price_usd_e8 = excluded.target_price_usd_e8,
             twap_24h_usd_e8 = excluded.twap_24h_usd_e8,
             stake_open_at = excluded.stake_open_at,
             stake_close_at = excluded.stake_close_at,
             settled_at = excluded.settled_at,
             total_stake_raw = excluded.total_stake_raw,
             early_stake_raw = excluded.early_stake_raw,
             total_weight_raw = excluded.total_weight_raw,
             reward_budget_raw = excluded.reward_budget_raw,
             qualified_candles = excluded.qualified_candles,
             candle_hash = excluded.candle_hash,
             immediate_bps = excluded.immediate_bps,
             vesting_seconds = excluded.vesting_seconds,
             early_window_seconds = excluded.early_window_seconds,
             unlock_model = excluded.unlock_model,
             locked_slices = excluded.locked_slices,
             unlocked_slices = excluded.unlocked_slices,
             burned_slices = excluded.burned_slices,
             locked_total_raw = excluded.locked_total_raw,
             stake_count = excluded.stake_count,
             updated_at = excluded.updated_at
           WHERE rounds_cache.updated_at IS ?`,
        )
        .bind(
          Number(roundId),
          STATUS_CODE_TO_NAME[Number(round.status)] || String(round.status),
          String(round.targetPriceUsdE8 || '0'),
          String(round.twap24hUsdE8 || '0'),
          Number(round.stakeOpenAt || 0),
          Number(round.stakeCloseAt || 0),
          Number(round.settledAt || 0),
          String(round.totalStakeRaw || '0'),
          String(round.earlyStakeRaw || '0'),
          String(round.totalWeightRaw || round.totalStakeRaw || '0'),
          String(round.rewardBudgetRaw || '0'),
          Number(round.qualifiedCandles || 0),
          String(round.candleHash || '0x0'),
          round.immediateBps == null || round.immediateBps === ''
            ? (Number(round.status) === 3 || Number(round.status) === 4 ? 0 : 2000)
            : Number(round.immediateBps),
          Number(round.vestingSeconds || 1209600),
          Number(round.earlyWindowSeconds || 21600),
          isIsolatedFast(env) ? 'LINEAR_600S' : 'LINEAR_14D',
          Number(round.lockedSlices || 0),
          Number(round.unlockedSlices || 0),
          Number(round.burnedSlices || 0),
          String(round.lockedTotalRaw || '0'),
          knownStakeCount(round.stakeCount),
          expectedUpdatedAt == null ? (chainFetchedAt ?? nowSec)
            : Math.max(chainFetchedAt ?? nowSec, Number(expectedUpdatedAt) + 0.001),
          expectedUpdatedAt ?? null,
        ),
    );
    const results = await db.batch(stmts);
    return results.every((result) => result?.success !== false && Number(result?.meta?.changes) === 1);
  } catch {
    console.error('[a9mini-v15-worker] writeRoundsCacheToD1 failed');
    return false;
  }
}

// Module-scoped fallbacks for ephemeral preview/dev environments without D1 bindings
const memBudgetLedger = new MemoryPromoBudgetLedger();
const memSocialStore = new SocialStore();
const memQuestCardEngine = new QuestCardEngine();
const memChestEngine = new ChestEngine({ budgetLedger: memBudgetLedger, questCardEngine: memQuestCardEngine });
const memPredictionEngine = new PredictionEngine({ budgetLedger: memBudgetLedger, questCardEngine: memQuestCardEngine });
const memProgressionEngine = new ProgressionEngine();
const memV17RewardEngine = new V17RewardEngine();
const memIdentityStore = new MemoryIdentityStore();
const memWalletSessions = new WalletSessions();
const memBroadcastLog = new MemoryBroadcastLog();
// 为不同 D1 绑定实例分配稳定的内存命名空间 ID，避免把 D1 对象直接字符串化导致不同库串缓存。
const d1NamespaceIds = new WeakMap();
let nextD1NamespaceId = 1;

function resolveD1Namespace(env) {
  const explicit = String(env?.A9_DB_NAMESPACE || '').trim();
  if (!env?.DB) return explicit ? `nod1:${explicit}` : 'nod1';
  if (typeof env.DB === 'object') {
    let id = d1NamespaceIds.get(env.DB);
    if (!id) {
      id = nextD1NamespaceId;
      nextD1NamespaceId += 1;
      d1NamespaceIds.set(env.DB, id);
    }
    return explicit ? `d1:${id}:${explicit}` : `d1:${id}`;
  }
  return explicit ? `d1:other:${explicit}` : 'd1:other';
}

function isTransientRead(trace,error) {
  return ['RPC_TIMEOUT','RPC_429','RPC_5XX'].includes(failureKind(trace.stage,error,trace));
}

function isPublicReadOnlySnapshotPath(pathname) {
  return pathname === '/api/config'
    || pathname === '/api/health'
    || pathname === '/api/rounds'
    || /^\/api\/rounds\/\d+$/.test(String(pathname || ''));
}

function publicControllerProvider(env, pathname = '/api/rounds') {
  return env.A9_PUBLIC_READ_ONLY === '1'
    && String(env.A9_NETWORK || '').trim().toLowerCase() === 'testnet'
    && isV174Protocol(env.A9_PROTOCOL_VERSION)
    && String(env.A9_C_PUBLIC_RPC || '').trim().toLowerCase() === 'tonhub-v4'
    && isPublicReadOnlySnapshotPath(pathname)
    ? 'tonhub-v4' : 'toncenter';
}

/** 构造公共链上快照缓存键：严格隔离网络、协议版本、v2/v3 RPC、主控合约、JettonMaster 与 D1 命名空间。 */
export function buildChainCacheKey(env = {}, pathname = '/api/rounds') {
  return JSON.stringify([
    publicControllerProvider(env, pathname),
    String(env?.A9_NETWORK || '').trim().toLowerCase(),
    String(env?.A9_PROTOCOL_VERSION || 'v17').trim().toLowerCase(),
    String(env?.TONCENTER_API_BASE || '').trim(),
    String(env?.TONCENTER_V3_API_BASE || '').trim(),
    String(env?.A9_ROUND_CONTROLLER_ADDRESS || '').trim(),
    String(env?.A9_JETTON_MASTER_ADDRESS || '').trim(),
    String(env?.A9_TEAM_WALLET_ADDRESS || '').trim(),
    resolveD1Namespace(env),
    env.A9_PUBLIC_READ_ONLY === '1',
  ]);
}

// 按完整目标配置分桶存储链上缓存，防止同 isolate 多环境配置串数据。
const memChainCacheByTarget = new Map();
// 缓存过期时共享同一次链上刷新，避免并发公共读一起击穿 TonCenter。
const memChainInflightByTarget = new Map();
// Anonymous release checks may share only a read that has not started yet.
const pendingReleaseReads = new Map();
const memHistoricalInflightByTarget = new Map();
// 每个缓存键的单调版本号，写入 K 线或主动失效时递增，防止在途旧刷新晚返回覆盖新数据。
const memChainGenerationByTarget = new Map();
let chainReadSequence = 0;

function getChainCacheGeneration(cacheKey) {
  return memChainGenerationByTarget.get(cacheKey) || 0;
}

/** 主动失效公共链上缓存并递增版本号，阻断旧在途刷新晚返回写回。 */
function invalidateChainCache(cacheKey) {
  if (!cacheKey) return 0;
  const nextGen = getChainCacheGeneration(cacheKey) + 1;
  memChainGenerationByTarget.set(cacheKey, nextGen);
  memChainCacheByTarget.delete(cacheKey);
  memChainInflightByTarget.delete(cacheKey);
  return nextGen;
}

/** 按单调版本与读快照时间安全写回公共链上缓存，拒绝旧版本或更早发起的晚返回快照覆写更新数据。 */
function commitChainCache(cacheKey, { expectedGeneration, readStartedAtMs, readSequence, fetchedAtMs, ps, rounds }) {
  if (!cacheKey) return false;
  const currentGen = getChainCacheGeneration(cacheKey);
  if (expectedGeneration !== currentGen) return false;
  const existing = memChainCacheByTarget.get(cacheKey);
  const startedMs = Number(readStartedAtMs || fetchedAtMs || 0);
  const completedMs = Number(fetchedAtMs || startedMs || 0);
  if (existing && Number(existing.generation || 0) === currentGen) {
    if (Number(existing.readSequence || 0) > readSequence) return false;
  }
  const existingById = new Map((existing?.rounds || []).map((item) => [Number(item.roundId), item]));
  const mergedMap = new Map();
  for (const item of rounds || []) {
    const id = Number(item.roundId);
    const prev = existingById.get(id);
    if (prev && Number(prev.chainFetchedAt || 0) > Number(item.chainFetchedAt || 0)) {
      mergedMap.set(id, {
        ...prev,
        candles: item.candles?.length ? item.candles : prev.candles || [],
      });
    } else {
      mergedMap.set(id, item);
    }
  }
  const sortedRounds = Array.from(mergedMap.values()).sort((a, b) => Number(a.roundId) - Number(b.roundId));
  memChainCacheByTarget.set(cacheKey, {
    fetchedAt: Math.floor(completedMs / 1000),
    fetchedAtMs: completedMs,
    readStartedAtMs: startedMs,
    readSequence,
    generation: currentGen,
    ps,
    rounds: sortedRounds,
  });
  return true;
}
// 钱包链上持仓 10 秒短缓存 + 并发去重（显式 ?fresh=1 或 no-store 时绕过，保障签名前永远读最新链上状态）
const USER_PORTFOLIO_CACHE_TTL_SEC = 10;
const USER_PORTFOLIO_CACHE_MAX = 500;
const memUserPortfolioCache = new Map();
const memUserPortfolioInflight = new Map();

function buildBroadcaster(env, { socialStore, identityStore, hasD1, beforeSend }) {
  return new TelegramBroadcaster({
    enabled: env.A9_BROADCAST_ENABLED === '1',
    botToken: env.A9_BOT_TOKEN || '',
    botHandle: env.A9_TG_BOT_HANDLE || 'A9_TonBot',
    publicOrigin: env.A9_PUBLIC_ORIGIN || '',
    apiOrigin: env.A9_API_ORIGIN || env.A9_PUBLIC_ORIGIN || '',
    officialChannelId: env.A9_OFFICIAL_CHANNEL_ID || '',
    whaleMinGram: env.A9_BROADCAST_WHALE_MIN_GRAM || '50',
    socialStore,
    identityStore,
    dedupLog: hasD1 ? new D1BroadcastLog({ db: env.DB }) : memBroadcastLog,
    fetchImpl: beforeSend && (async (...args) => {
      await beforeSend();
      return globalThis.fetch(...args);
    }),
  });
}

const CANDIDATE_REQUIRED_VARS = [
  'A9_JETTON_MASTER_ADDRESS',
  'A9_ROUND_CONTROLLER_ADDRESS',
  'A9_PRESALE_HOT_WALLET_ADDRESS',
  'A9_PUBLIC_ORIGIN',
  'A9_TON_PROOF_DOMAINS',
  'A9_ALLOWED_ORIGINS',
];

// Only these static deployment labels may reach a rejection log. Never log
// validator messages: some diagnostics are derived from operator input.
const LOGGABLE_MISSING_PRODUCTION_BINDINGS = [
  'DB', ...CANDIDATE_REQUIRED_VARS, 'A9_PUBLIC_ORIGIN|A9_TON_PROOF_DOMAINS',
  'A9_TEAM_WALLET_ADDRESS', 'TONCENTER_API_BASE',
];

const CANDIDATE_REQUIRED_TIMING_VARS = [
  'A9_STAKE_SECONDS',
  'A9_EARLY_WINDOW_SECONDS',
  'A9_OBS_SECONDS',
  'A9_ABORT_TIMEOUT_SECONDS',
  'A9_VESTING_SECONDS',
];

function checkDeployNetworkPair(env = {}) {
  const environment = String(env.A9_ENVIRONMENT || '').trim().toLowerCase();
  const network = String(env.A9_NETWORK || '').trim().toLowerCase();
  const expectsNetwork = environment === 'production' ? 'mainnet' : environment === 'candidate' ? 'testnet' : null;
  if (expectsNetwork && !network) {
    return {
      ok: false,
      code: environment === 'production' ? 'PRODUCTION_CONFIG_INCOMPLETE' : 'CANDIDATE_CONFIG_INCOMPLETE',
      missing: ['A9_NETWORK'],
    };
  }
  if (network === 'mainnet' && !environment) {
    return { ok: false, code: 'PRODUCTION_CONFIG_INCOMPLETE', missing: ['A9_ENVIRONMENT'] };
  }
  if ((expectsNetwork && network !== expectsNetwork) || (network === 'mainnet' && environment !== 'production')) {
    return { ok: false, code: 'DEPLOYMENT_NETWORK_MISMATCH', missing: ['A9_ENVIRONMENT|A9_NETWORK'] };
  }
  return null;
}

export function validateCandidateEnv(env = {}) {
  const networkError = checkDeployNetworkPair(env);
  if (networkError?.code === 'DEPLOYMENT_NETWORK_MISMATCH') return networkError;
  // D-02 runtime guard: launch stage, authoritative live-funds switch and raw gates
  // must be consistent; a hand-edited/half-configured stage fails the whole worker closed.
  if (!['strict','gas-only'].includes(env.A9_GRAM_RESERVE_MODE ?? 'strict')) {
    return { ok:false, code:'BAD_RESERVE_MODE', missing:['A9_GRAM_RESERVE_MODE'] };
  }
  const launchStageError = validateLaunchStageEnv(env);
  if (launchStageError) return launchStageError;
  // A joint rehearsal is read-only and local. It cannot select a different
  // migration policy through request headers, a deployment or an open gate.
  if (env.A9_BUSINESS_VERSION && (!businessNetwork(env) || env.A9_D1_JOINT_REHEARSAL==='1'))
    return {ok:false,code:'BUSINESS_PROFILE_INVALID',missing:['A9_BUSINESS_VERSION']};
  if (env.A9_D1_JOINT_REHEARSAL === '1' &&
      (env.A9_ENVIRONMENT !== 'local' || env.A9_NETWORK !== 'testnet' ||
       env.A9_PROTOCOL_VERSION !== 'v17.5' || env.A9_LAUNCH_STAGE !== 'closed' ||
       env.A9_LIVE_FUNDS_ENABLED !== '0' || env.A9_PUBLIC_READ_ONLY !== '1')) {
    return { ok:false, code:'JOINT_CANDIDATE_ONLY', missing:['A9_D1_JOINT_REHEARSAL'] };
  }
  const fastErrors = fastBindingErrors(env);
  if (fastErrors.length) return { ok: false, missing: fastErrors, code: 'CANDIDATE_CONFIG_INCOMPLETE' };
  // 灰度白名单语法校验：非空非法条目属于部署配置错误，必须在入口直接拦截（fail-closed）。
  // 空白名单是合法配置（表示暂不放行任何写操作），因此这里只校验条目可解析性。
  const allowlistCheck = validatePilotAllowlistConfig(env);
  if (!allowlistCheck.ok) {
    return { ok: false, missing: [`${PILOT_ALLOWLIST_VAR}:invalid_entry@${allowlistCheck.invalid.join(',')}`], code: allowlistCheck.code };
  }
  // 预言奖池与首败配置合法性校验：明确区分缺省与非法值，非法配置 fail-closed
  try {
    resolvePredictionConfig(env);
  } catch (e) {
    if (e instanceof PredictionConfigError) {
      return { ok: false, missing: [e.message], code: e.code || 'BAD_PREDICTION_CONFIG' };
    }
    throw e;
  }
  // P1-3 双热钱包强制隔离校验：只要两项同时配置，严禁归一化后指向同一钱包地址
  const promoHot = String(env.A9_PROMO_HOT_WALLET_ADDRESS || '').trim();
  const presaleHot = String(env.A9_PRESALE_HOT_WALLET_ADDRESS || '').trim();
  if (promoHot && presaleHot && addressKey(promoHot) === addressKey(presaleHot)) {
    return {
      ok: false,
      missing: ['A9_PRESALE_HOT_WALLET_ADDRESS!=A9_PROMO_HOT_WALLET_ADDRESS'],
      code: 'HOT_WALLET_ISOLATION_VIOLATION',
    };
  }
  // D-03 owner decision: new chest-sales GRAM must be received by teamWallet.
  // An explicit sale-wallet override may only repeat the same address; any
  // other value would silently move sales back to a non-team wallet.
  const presaleSaleOverride = String(env.A9_PRESALE_SALE_WALLET_ADDRESS || '').trim();
  const teamWalletConfigured = String(env.A9_TEAM_WALLET_ADDRESS || '').trim();
  if (presaleSaleOverride && teamWalletConfigured && addressKey(presaleSaleOverride) !== addressKey(teamWalletConfigured)) {
    return {
      ok: false,
      missing: ['A9_PRESALE_SALE_WALLET_ADDRESS=A9_TEAM_WALLET_ADDRESS'],
      code: 'PRESALE_SALE_WALLET_MISMATCH',
    };
  }
  const envName = String(env.A9_ENVIRONMENT || '').trim().toLowerCase();
  const netName = String(env.A9_NETWORK || '').trim().toLowerCase();
  const rawProtoVer = String(env.A9_PROTOCOL_VERSION || '').trim().toLowerCase();
  const protoVer = rawProtoVer || 'v17';
  const isProduction = envName === 'production' || netName === 'mainnet';
  if (isProduction) {
    const missing = [...(networkError?.missing || [])];
    // 生产环境严禁无 D1 绑定时静默退回内存 Store
    if (!env.DB) missing.push('DB');
    // 主网/生产默认按 v17/v17.4/v16 强检全部关键合约与域名白名单，防漏配 A9_PROTOCOL_VERSION 绕过门禁
    if (protoVer === 'v17' || protoVer === 'v16' || protoVer === 'v17.5' || isV174Protocol(protoVer)) {
      for (const key of CANDIDATE_REQUIRED_VARS) {
        if (!String(env[key] || '').trim()) missing.push(key);
      }
    }
    // 若开启兑换/购箱写入口，必须具备独立预售热钱包与域名白名单
    if (env.A9_PRESALE_OPEN === '1') {
      if (!String(env.A9_PRESALE_HOT_WALLET_ADDRESS || '').trim() && !missing.includes('A9_PRESALE_HOT_WALLET_ADDRESS')) {
        missing.push('A9_PRESALE_HOT_WALLET_ADDRESS');
      }
      // 销售款进 teamWallet：开卖必须显式配置团队钱包（销售收款地址默认取它）。
      if (!String(env.A9_TEAM_WALLET_ADDRESS || '').trim() && !missing.includes('A9_TEAM_WALLET_ADDRESS')) {
        missing.push('A9_TEAM_WALLET_ADDRESS');
      }

      if (!String(env.A9_PUBLIC_ORIGIN || '').trim() && !String(env.A9_TON_PROOF_DOMAINS || '').trim()) {
        missing.push('A9_PUBLIC_ORIGIN|A9_TON_PROOF_DOMAINS');
      }
    }
    // 若开启任一冲关卡资金通道，必须显式配置团队钱包与 TonCenter（fail-closed）
    const anyCardFundOpen = env.A9_CARD_MARKET_ENABLED === '1' || env.A9_CARD_FUSE_ENABLED === '1' || env.A9_CARD_OFFICIAL_CAP_ENABLED === '1' || env.A9_CARD_STAKE_ENABLED === '1';
    if (anyCardFundOpen) {
      if (!String(env.A9_TEAM_WALLET_ADDRESS || '').trim()) missing.push('A9_TEAM_WALLET_ADDRESS');
      if (!String(env.TONCENTER_API_BASE || '').trim()) missing.push('TONCENTER_API_BASE');

    }
    if (missing.length) {
      return { ok: false, missing, code: 'PRODUCTION_CONFIG_INCOMPLETE' };
    }
    // 主网/生产环境额外强检所有已配置合约/热钱包地址为 Basechain(workchain=0) 非 testOnly，且禁止指向 testnet TonCenter
    const invalid = [];
    for (const addrKey of [
      'A9_JETTON_MASTER_ADDRESS',
      'A9_ROUND_CONTROLLER_ADDRESS',
      'A9_PROMO_HOT_WALLET_ADDRESS',
      'A9_PRESALE_HOT_WALLET_ADDRESS',
      'A9_PRESALE_SALE_WALLET_ADDRESS',
      'A9_TEAM_WALLET_ADDRESS',
    ]) {
      const val = String(env[addrKey] || '').trim();
      if (!val) continue;
      const parsed = parseTonAddress(val);
      if (!parsed || parsed.workchain !== 0 || (netName === 'mainnet' && parsed.testOnly === true)) {
        invalid.push(`${addrKey}:invalid_mainnet_basechain`);
      }
    }
    if (netName === 'mainnet') {
      for (const rpcKey of ['TONCENTER_API_BASE', 'TONCENTER_V3_API_BASE']) {
        const rpc = String(env[rpcKey] || '').trim().toLowerCase();
        if (rpc && rpc.includes('testnet.toncenter.com')) {
          invalid.push(`${rpcKey}:testnet_endpoint_on_mainnet`);
        }
      }
    }
    if (invalid.length) {
      return { ok: false, missing: invalid, code: 'PRODUCTION_CONFIG_INVALID' };
    }
    return { ok: true, missing: [], code: null };
  }
  const isCandidate = envName === 'candidate' || rawProtoVer === 'v17' || rawProtoVer === 'v16' || usesPoolSchedule(rawProtoVer);
  if (isCandidate) {
    const missing = [...(networkError?.missing || [])];
    if (!env.DB) missing.push('DB');
    for (const key of CANDIDATE_REQUIRED_VARS) {
      if (!String(env[key] || '').trim()) missing.push(key);
    }
    // 独立候选环境必须显式配置全部 5 项时序参数，杜绝漏配后静默回退主网默认值（86400/21600/43200/604800/1209600）
    if (envName === 'candidate') {
      const parsedTiming = {};
      for (const key of CANDIDATE_REQUIRED_TIMING_VARS) {
        const raw = String(env[key] ?? '').trim();
        const num = Number(raw);
        if (!raw || !Number.isInteger(num) || num <= 0) {
          missing.push(key);
        } else {
          parsedTiming[key] = num;
        }
      }
      if (
        parsedTiming.A9_STAKE_SECONDS &&
        parsedTiming.A9_EARLY_WINDOW_SECONDS &&
        parsedTiming.A9_EARLY_WINDOW_SECONDS > parsedTiming.A9_STAKE_SECONDS
      ) {
        missing.push('A9_EARLY_WINDOW_SECONDS<=A9_STAKE_SECONDS');
      }
      if (parsedTiming.A9_OBS_SECONDS && parsedTiming.A9_OBS_SECONDS % 12 !== 0) {
        missing.push('A9_OBS_SECONDS%12==0');
      }
    }
    // 独立候选环境不得静默回落到正式 Bot 句柄：句柄为空或等于正式句柄时失败关闭，
    // 否则候选的 Bot 回复按钮、深链与播报会以 @A9_TonBot 生成链接。
    if (envName === 'candidate') {
      const candidateHandle = String(env.A9_TG_BOT_HANDLE || '').trim().replace(/^@+/, '').toLowerCase();
      if (!candidateHandle) missing.push('A9_TG_BOT_HANDLE');
      // 归一化后大小写不敏感：a9_tonbot / A9_TONBOT / @A9_TonBot 都视为正式句柄
      else if (candidateHandle === 'a9_tonbot') missing.push('A9_TG_BOT_HANDLE!=A9_TonBot');
    }
    return { ok: missing.length === 0, missing, code: 'CANDIDATE_CONFIG_INCOMPLETE' };
  }
  return { ok: true, missing: [], code: null };
}

export const validateDeployEnv = validateCandidateEnv;

// Per-isolate lightweight sliding-window rate limiter for D1 write endpoints & OG image misses.
// 双层抗饱和设计：
// 1) 精确 IP 桶受全局上限（8,000）与单路由配额（2,000）双重保护，严禁淘汰活跃高频/已封禁桶（防键轮换洗白）；
// 2) 当单路由或全局精确桶满且无法回收低频桶时，新客户端优雅落入该路由专属 64 槽稳定哈希分片兜底桶，
//    不误杀正常新客户端，同时保持有界内存与总配额上限。
const RATE_LIMIT_BUCKETS = new Map();
const RATE_LIMIT_ROUTE_COUNTS = new Map();
const RATE_LIMIT_OVERFLOW_BUCKETS = new Map();
const RATE_LIMIT_MAX_BUCKETS = 8000;
const RATE_LIMIT_MAX_PER_ROUTE = 2000;
const RATE_LIMIT_OVERFLOW_SHARDS = 64;
const RATE_LIMIT_RULES = Object.freeze([
  { method: 'POST', prefix: '/api/auth/logout', ...RATE_LIMIT_GROUPS.logout },
  { method: 'POST', prefix: '/api/auth/ton-proof/payload', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/auth/ton-proof/verify', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/me/notifications', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/telegram/webhook', limit: 2000, windowSec: 60 },
  { method: 'POST', prefix: '/api/admin/', limit: 60, windowSec: 60 },
  { method: 'GET', prefix: '/api/admin/', limit: 60, windowSec: 60 },
  { method: 'POST', prefix: '/api/warmup/register', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/warmup/cancel', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/warmup/rewards/', limit: 20, windowSec: 60 },
  { method: 'GET', prefix: '/api/warmup/rewards', limit: 60, windowSec: 60 },
  { method: 'POST', prefix: '/api/prediction/bet', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/prediction/activate', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/t9/rewards/', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/presale/direct-intent', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/presale/period', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/presale/intent', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/presale/boxes/open', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/presale/orders/', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/promo/intent', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/team/bind-tg', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/team/verify-tg', limit: 20, windowSec: 60 },
  { method: 'POST', prefix: '/api/team/join', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/progression/claim', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/referral/attribution', limit: 30, windowSec: 60 },
  { method: 'GET', prefix: '/api/chests/me', limit: 60, windowSec: 60 },
  { method: 'POST', prefix: '/api/chests/starter', limit: 30, windowSec: 60 },
  { method: 'POST', prefix: '/api/chests/open-all', limit: 10, windowSec: 60 },
  { method: 'POST', prefix: '/api/chests/', limit: 30, windowSec: 60 },
  { method: 'GET', prefix: '/api/cards/chain-activity', limit: 10, windowSec: 60 },
  { method: 'GET', prefix: '/api/cards/activity', limit: 30, windowSec: 60 },
  { method: 'GET', prefix: '/api/cards/', limit: 60, windowSec: 60 },
  { method: 'POST', prefix: '/api/cards/', limit: 30, windowSec: 60 },
  { method: 'GET', prefix: '/api/market/', limit: 60, windowSec: 60 },
  { method: 'POST', prefix: '/api/market/', limit: 30, windowSec: 60 },
  { method: 'PATCH', prefix: '/api/market/', limit: 30, windowSec: 60 },
  { method: 'DELETE', prefix: '/api/market/', limit: 30, windowSec: 60 },
  { method: 'GET', prefix: '/api/v17/', limit: 60, windowSec: 60 },
  { method: 'GET', prefix: '/api/user/', limit: 30, windowSec: 60 },
  { method: 'GET', prefix: '/c/img/', limit: 60, windowSec: 60 },
]);

// Compile the fixed table once. An earlier prefix wins over later entries,
// including exact paths. Never retain request paths or client IDs in this index.
const rulesByMethod = new Map();
for (const rule of RATE_LIMIT_RULES) {
  const {method, prefix} = rule;
  if (!rulesByMethod.has(method)) rulesByMethod.set(method, {exact:new Map(), prefixes:[]});
  const {exact, prefixes} = rulesByMethod.get(method);
  if (exact.has(prefix) || prefixes.some(r => prefix.startsWith(r.prefix))) continue;
  const indexed = {...rule, key:method + ':' + prefix};
  if (prefix.endsWith('/')) prefixes.push(indexed);
  else exact.set(prefix, indexed);
}

function localRule(method, path) {
  const table = rulesByMethod.get(method);
  if (!table) return;
  const rule = table.exact.get(path);
  if (rule) return rule;
  for (const r of table.prefixes) if (path.startsWith(r.prefix)) return r;
}

function extractClientIp(request, env = {}) {
  return resolveClientIp(request?.headers, env);
}

// Maintenance exception for wallet sign-in and current-session sign-out only.
// The business router, GETs and scheduled jobs remain in read-only mode.
function closedSessionWrite(method, path, env) {
  return method === 'POST' && env.A9_SESSION_ONLY === '1' && env.A9_PUBLIC_READ_ONLY === '1'
    && env.A9_LAUNCH_STAGE === 'closed' && env.A9_LIVE_FUNDS_ENABLED === '0'
    && env.A9_REQUIRE_SHARED_RATE_LIMIT === '1' && env.A9_SHARED_RATE_LIMIT_D1 === '1'
    && env.A9_ENVIRONMENT === 'production' && env.A9_NETWORK === 'mainnet' && !!env.DB
    && (path === '/api/auth/ton-proof/payload' || path === '/api/auth/ton-proof/verify' || path === '/api/auth/logout');
}

export async function checkEdgeRateLimitAsync(method, pathname, clientIp, nowSec, env = {}, request = null) {
  if (method === 'GET' && pathname === '/api/admin/ops-dashboard') {
    // Additional local budget for lifetime aggregates. The shared admin check still applies.
    const local = checkEdgeRateLimit(method, pathname, clientIp, nowSec, env,
      { method, prefix: pathname, limit: 6, windowSec: 60 });
    if (!local.allowed) return local;
  }
  const group = classifyRateLimitRoute(method, pathname);
  const rule = RATE_LIMIT_GROUPS[group] || RATE_LIMIT_GROUPS.general;
  if (env.A9_PUBLIC_READ_ONLY === '1' && !closedSessionWrite(method, pathname, env)) {
    // Reads remain rate limited in the shadow isolate without a persistent D1 counter.
    // This is not shared between instances and never replaces the live-write limiter.
    return checkEdgeRateLimit(method, pathname, clientIp, nowSec, {}, { ...rule, method: 'SHADOW', prefix: group });
  }
  const args = { key: `${group}:${clientIp}`, group, limit: rule.limit, windowSec: rule.windowSec, nowSec };
  // 生产/候选环境：若要求共享限流，则从 D1 绑定创建共享适配器并绑定同一额度。
  // A9_RATE_LIMIT_ADAPTER 若被显式注入优先；否则在 A9_SHARED_RATE_LIMIT_D1=1 时用 DB 构建。
  const strictShared = isStrictDeployEnv(env) && env.A9_SHARED_RATE_LIMIT_D1 === '1';
  const required = strictShared || env.A9_REQUIRE_SHARED_RATE_LIMIT === '1';
  let adapter = env.A9_RATE_LIMIT_ADAPTER;
  if (!adapter && strictShared && env.DB) adapter = createD1RateLimitAdapter(env.DB);
  const critical = ['funds', 'tonProof', 'admin', 'webhook', 'logout'].includes(group);
  if (adapter && typeof adapter.check === 'function') {
    try {
      const shared = await adapter.check(args);
      // Only an explicit boolean is a decision. A missing/malformed reply
      // must follow the same fallback policy as an unavailable adapter.
      if (typeof shared?.allowed === 'boolean') return shared;
    } catch {
      // Optional read traffic can still use the local budget.
    }
    if (required && critical)
      return { allowed: false, retryAfter: 30, reason: 'RATE_LIMIT_BACKEND_UNAVAILABLE', shared: false };
  } else if (required && critical) {
    return { allowed: false, retryAfter: 30, reason: 'SHARED_RATE_LIMIT_REQUIRED', shared: false };
  }
  return checkEdgeRateLimit(method, pathname, clientIp, nowSec, env);
}

function fnv1aShard(input, shards) {
  let h = 2166136261;
  const str = String(input || '');
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % shards;
}

function deleteExactBucket(key, routeKey) {
  if (!RATE_LIMIT_BUCKETS.delete(key)) return false;
  saturatedAt = null;
  const prev = RATE_LIMIT_ROUTE_COUNTS.get(routeKey) || 0;
  if (prev <= 1) RATE_LIMIT_ROUTE_COUNTS.delete(routeKey);
  else RATE_LIMIT_ROUTE_COUNTS.set(routeKey, prev - 1);
  return true;
}

// At a fixed second, a failed sweep stays valid until a bucket is inserted
// or reset. Hits only increase counts, so they cannot make a bucket evictable.
// Cache only full routes, never a decision about a client. At most four
// routes can be full at once (8,000 exact buckets / 2,000 per route).
const saturatedRoutes = new Set();
let saturatedAt = null;
function pruneExactBuckets(nowSec, targetRouteKey) {
  if (saturatedAt !== null && saturatedAt === nowSec &&
      (saturatedRoutes.has(null) || saturatedRoutes.has(targetRouteKey))) return;
  if (saturatedAt !== nowSec) saturatedRoutes.clear();
  // 1) 先清理全部已过期精确桶与过期分片桶
  for (const [k, rec] of RATE_LIMIT_BUCKETS) {
    if (rec.resetAt <= nowSec) deleteExactBucket(k, rec.routeKey);
  }
  for (const [k, rec] of RATE_LIMIT_OVERFLOW_BUCKETS) {
    if (rec.resetAt <= nowSec) RATE_LIMIT_OVERFLOW_BUCKETS.delete(k);
  }
  const routeFull = () => (RATE_LIMIT_ROUTE_COUNTS.get(targetRouteKey) || 0) >= RATE_LIMIT_MAX_PER_ROUTE;
  const globalFull = () => RATE_LIMIT_BUCKETS.size >= RATE_LIMIT_MAX_BUCKETS;
  if (!routeFull() && !globalFull()) return;

  // 2) 若仍触顶，仅淘汰一次性低频桶（count <= 1），绝不淘汰活跃/已封禁桶（防止攻击者借轮换 IP 洗白额度）
  let evicted = 0;
  for (const [k, rec] of RATE_LIMIT_BUCKETS) {
    if (rec.count > 1) continue;
    if (routeFull() && !globalFull() && rec.routeKey !== targetRouteKey) continue;
    deleteExactBucket(k, rec.routeKey);
    evicted += 1;
    if (!routeFull() && !globalFull() && evicted >= 64) break;
  }
  if (routeFull() || globalFull()) {
    // If global capacity survived the whole sweep, no route has an
    // evictable entry. Otherwise remember just this one full route.
    if (saturatedAt !== nowSec) saturatedRoutes.clear();
    saturatedRoutes.add(globalFull() ? null : targetRouteKey);
    saturatedAt = nowSec;
  }
}

export function checkEdgeRateLimit(method, pathname, clientIp, nowSec, env = {}, ruleOverride = null) {
  if (env.A9_RATE_LIMIT_DISABLED === '1') return { allowed: true };
  const rule = ruleOverride || localRule(method, pathname);
  if (!rule) return { allowed: true };
  const routeKey = ruleOverride ? rule.method + ':' + rule.prefix : rule.key;
  const key = `${routeKey}:${clientIp}`;
  const known = RATE_LIMIT_BUCKETS.get(key);

  if (!known) {
    const routeCount = RATE_LIMIT_ROUTE_COUNTS.get(routeKey) || 0;
    if (routeCount >= RATE_LIMIT_MAX_PER_ROUTE || RATE_LIMIT_BUCKETS.size >= RATE_LIMIT_MAX_BUCKETS) {
      pruneExactBuckets(nowSec, routeKey);
    }
    const stillRouteFull = (RATE_LIMIT_ROUTE_COUNTS.get(routeKey) || 0) >= RATE_LIMIT_MAX_PER_ROUTE;
    const stillGlobalFull = RATE_LIMIT_BUCKETS.size >= RATE_LIMIT_MAX_BUCKETS;
    if (stillRouteFull || stillGlobalFull) {
      // 优雅降级到该路由专属 64 槽哈希分片兜底桶：新客户端不被全站拒服，已有高频/封禁精确桶亦绝不被挤出
      const shard = fnv1aShard(clientIp, RATE_LIMIT_OVERFLOW_SHARDS);
      const shardKey = `__overflow__:${routeKey}:${shard}`;
      const curShard = RATE_LIMIT_OVERFLOW_BUCKETS.get(shardKey);
      if (!curShard || curShard.resetAt <= nowSec) {
        RATE_LIMIT_OVERFLOW_BUCKETS.set(shardKey, { count: 1, resetAt: nowSec + rule.windowSec });
        return { allowed: true, overflowShard: true };
      }
      if (curShard.count >= rule.limit) {
        return { allowed: false, retryAfter: Math.max(1, curShard.resetAt - nowSec), reason: 'LIMIT_REACHED', overflowShard: true };
      }
      curShard.count += 1;
      return { allowed: true, overflowShard: true };
    }
    saturatedAt = null;
    RATE_LIMIT_BUCKETS.set(key, { count: 1, resetAt: nowSec + rule.windowSec, routeKey });
    RATE_LIMIT_ROUTE_COUNTS.set(routeKey, (RATE_LIMIT_ROUTE_COUNTS.get(routeKey) || 0) + 1);
    return { allowed: true };
  }

  if (known.resetAt <= nowSec) {
    saturatedAt = null;
    known.count = 1;
    known.resetAt = nowSec + rule.windowSec;
    return { allowed: true };
  }
  if (known.count >= rule.limit) {
    return { allowed: false, retryAfter: Math.max(1, known.resetAt - nowSec), reason: 'LIMIT_REACHED' };
  }
  known.count += 1;
  return { allowed: true };
}

/** 测试与运维自检用：清空进程内限流桶（isolate 局部状态）。 */
export function resetEdgeRateLimitBuckets() {
  saturatedAt = null;
  RATE_LIMIT_BUCKETS.clear();
  RATE_LIMIT_ROUTE_COUNTS.clear();
  RATE_LIMIT_OVERFLOW_BUCKETS.clear();
}

/** 当前 isolate 内活跃精确桶数量，用于验证容量上限行为。 */
export function edgeRateLimitBucketCount() {
  return RATE_LIMIT_BUCKETS.size;
}

/** 当前 isolate 内溢出哈希分片桶数量，用于验证有界内存保护。 */
export function edgeRateLimitOverflowCount() {
  return RATE_LIMIT_OVERFLOW_BUCKETS.size;
}

export default {
  async fetch(request, env = {}, ctx = null) {
    const corsOrigin = resolveCorsOrigin(request, env);
    const url = new URL(request.url);
    // 边缘层 403/429/503 拦截改走结构化无阻塞日志，禁止在未鉴权异常路径同步写 D1 造成写放大
    const logEdgeReject = (action, statusCode, detail = null) => {
      try {
        console.warn(JSON.stringify({
          level: 'warn',
          source: 'a9mini-edge',
          action,
          // Persist only known public routes, never arbitrary path segments or IPs.
          path: PUBLIC_PATHS.has(url.pathname) || url.pathname === '/api/health' ? url.pathname : null,
          method: ['GET','HEAD','POST','PATCH','DELETE','PUT'].includes(request.method) ? request.method : null,
          statusCode,
          clientIp: null,
          detail,
        }));
      } catch {}
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders('application/json; charset=utf-8', {}, corsOrigin) });
    }
    const shadowReadOnly = env.A9_PUBLIC_READ_ONLY === '1';
    const sessionDB = closedSessionWrite(request.method, url.pathname, env) ? env.DB : null;
    if (shadowReadOnly && !sessionDB && !['GET', 'HEAD'].includes(request.method)) {
      return new Response(JSON.stringify({ ok: false, error: { code: 'PUBLIC_READ_ONLY', message: 'This deployment only serves read requests' } }),
        { status: 405, headers: corsHeaders(undefined, { allow: 'GET, HEAD, OPTIONS', 'cache-control': 'no-store' }, corsOrigin) });
    }
    if (!['GET', 'HEAD'].includes(request.method) && url.pathname.startsWith('/api/') &&
        !url.pathname.startsWith('/api/admin/') && url.pathname !== '/api/telegram/webhook' && !corsOrigin) {
      logEdgeReject('edge.origin_forbidden', 403, { code: 'ORIGIN_FORBIDDEN' });
      return new Response(JSON.stringify({ ok: false, error: { code: 'ORIGIN_FORBIDDEN', message: 'request origin is not allowed' } }),
        { status: 403, headers: corsHeaders(undefined, { 'cache-control': 'no-store' }, corsOrigin) });
    }
    const candCheck = validateDeployEnv(env);
    if (!candCheck.ok) {
      const code = candCheck.code || 'CANDIDATE_CONFIG_INCOMPLETE';
      const detail = { code };
      if (code === 'PRODUCTION_CONFIG_INCOMPLETE') {
        detail.missingBindings = LOGGABLE_MISSING_PRODUCTION_BINDINGS.filter(key => candCheck.missing.includes(key));
      }
      logEdgeReject('edge.config_rejected', 503, detail);
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code,
            message: `Deployment environment missing required bindings/config: ${candCheck.missing.join(', ')}`,
            missing: candCheck.missing,
          },
        }),
        { status: 503, headers: corsHeaders('application/json; charset=utf-8', { 'cache-control': 'no-store' }, corsOrigin) },
      );
    }
    const rateLimitEnv = env;
    if (shadowReadOnly) {
      env = { ...env, DB: env.DB ? createShadowDatabase(env.DB) : env.DB,
        A9_PRESALE_OPEN: '0', A9_CHEST_OPEN_ENABLED: '0', A9_BROADCAST_ENABLED: '0',
        A9_CARD_MARKET_ENABLED: '0', A9_CARD_FUSE_ENABLED: '0',
        A9_CARD_OFFICIAL_CAP_ENABLED: '0', A9_CARD_STAKE_ENABLED: '0' };
    }
    const nowSecPre = Math.floor(Date.now() / 1000);
    const isOgImg = request.method === 'GET' && url.pathname.startsWith('/c/img/');
    const edgeCache = isOgImg && typeof caches !== 'undefined' && caches?.default ? caches.default : null;
    const edgeCacheKey = edgeCache ? new Request(buildNormalizedOgCacheUrl(url), { method: 'GET' }) : null;
    if (edgeCache && edgeCacheKey) {
      try {
        const cachedResp = await edgeCache.match(edgeCacheKey);
        if (cachedResp) return cachedResp;
      } catch {
        // Ignore cache read failures and fall through to origin render
      }
    }
    const rl = await checkEdgeRateLimitAsync(request.method, url.pathname, extractClientIp(request, env), nowSecPre, sessionDB ? rateLimitEnv : env, request);
    if (!rl.allowed) {
      logEdgeReject('edge.rate_limited', 429, { code: 'RATE_LIMITED', retryAfter: rl.retryAfter, reason: rl.reason || null });
      return new Response(
        JSON.stringify({
          ok: false,
          error: { code: 'RATE_LIMITED', message: 'too many requests, please retry shortly' },
          ts: Date.now(),
        }),
        { status: 429, headers: corsHeaders('application/json; charset=utf-8', {
          'cache-control': 'no-store', 'retry-after': String(rl.retryAfter),
          ...(corsOrigin ? { 'access-control-expose-headers': 'Retry-After' } : {}),
        }, corsOrigin) },
      );
    }
    if (url.pathname.startsWith('/api/presale/delivery/') && url.searchParams.getAll('review').length>1) {
      return new Response(JSON.stringify({ok:false,error:{code:'INVALID_QUERY',message:'Duplicate review selector'}}),
        {status:400,headers:corsHeaders(undefined,{'cache-control':'no-store'},corsOrigin)});
    }
    const query = parseApiQuery(url);
    const headers = Object.fromEntries(request.headers.entries());
    let body = null;
    if (['POST', 'PATCH', 'DELETE'].includes(request.method)) {
      const declared = Number(request.headers.get('content-length') || 0);
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'request body exceeds the size limit' }, ts: Date.now() }),
          { status: 413, headers: corsHeaders(undefined, { 'cache-control': 'no-store' }, corsOrigin) });
      }
      const reader = request.body?.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const parts = [];
      let bytes = 0;
      try {
        if (reader) {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > MAX_BODY_BYTES) {
              reader.cancel().catch(() => {});
              return new Response(JSON.stringify({ ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'request body exceeds the size limit' }, ts: Date.now() }),
                { status: 413, headers: corsHeaders(undefined, { 'cache-control': 'no-store' }, corsOrigin) });
            }
            parts.push(decoder.decode(chunk.value, { stream: true }));
          }
        }
        parts.push(decoder.decode());
        const raw = parts.join('');
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return new Response(JSON.stringify({ ok: false, error: { code: 'INVALID_JSON', message: 'request body must be valid UTF-8 JSON' }, ts: Date.now() }),
          { status: 400, headers: corsHeaders(undefined, { 'cache-control': 'no-store' }, corsOrigin) });
      } finally {
        reader?.releaseLock();
      }
    }

    const v175 = isV175Protocol(env.A9_PROTOCOL_VERSION);
    const publicGet = v175 && request.method === 'GET' && PUBLIC_PATHS.has(url.pathname);
    const hasPrivateAuthHeader = hasIdentity(request.headers);
    const display = publicGet && !hasPrivateAuthHeader && url.href === url.origin + url.pathname;
    const probe = v175 && request.method === 'GET' && url.pathname === '/api/health';
    const trace = publicGet || probe || (v175 && request.method === 'GET' && isPublicReadOnlySnapshotPath(url.pathname))
      ? publicReadTrace(url.pathname) : null;
    const deadline = (publicGet || probe) && !hasPrivateAuthHeader ? publicDeadline(trace) : null;
    const unavailable = () => new Response(JSON.stringify({ok:false,
      error:{code:'CHAIN_UNAVAILABLE',message:'Chain data temporarily unavailable'},ts:Date.now()}),
      {status:503,headers:corsHeaders(undefined,{'cache-control':'no-store','retry-after':'2'},corsOrigin)});
    let displayResult;

    const tc = env.TONCENTER_API_BASE
      ? new TonCenterClient({
          fetchImpl: deadline?.fetch ?? trace?.fetch,
          ...(deadline ? {timeoutMs:3000, maxRetries:1} : {}),
          protocolVersion: env.A9_PROTOCOL_VERSION,
          apiBase: env.TONCENTER_API_BASE,
          v3ApiBase: env.TONCENTER_V3_API_BASE || null,
          apiKey: env.TONCENTER_API_KEY || '',
          testnet: String(env.A9_NETWORK || '').trim().toLowerCase() === 'testnet',
        })
      : null;

    const rcAddr = env.A9_ROUND_CONTROLLER_ADDRESS || null;
    const jmAddr = env.A9_JETTON_MASTER_ADDRESS || null;
    const hasD1 = Boolean(env.DB);
    const nowSec = Math.floor(Date.now() / 1000);
    // Never cache health. Overlap the read-only checks with verification of the chain.
    const healthProbe = probe ? readHealthDatabase() : null;

    // 无链上数据源时不伪造剩余奖池或轮次（P0-G）。
    let ps = { dataAvailable: false, currentRoundId: null, successCount: null, poolRemainingRaw: null, carryRaw: null, teamPoolRemainingRaw: null, teamCarryRaw: null };
    let rounds = [];
    let chainError = false;

    // Use the last public chain snapshot for the protected overview. Never issue
    // an unauthenticated node request just because an admin path was requested.
    if (url.pathname === '/api/admin/overview') {
      const snapshot = memChainCacheByTarget.get(buildChainCacheKey(env, '/api/config'));
      if (snapshot?.ps && nowSec >= snapshot.fetchedAt && nowSec - snapshot.fetchedAt <= CHAIN_CACHE_TTL_SEC) {
        ps = snapshot.ps;
        rounds = snapshot.rounds;
      }
    }
    if (trace && (!tc || !rcAddr)) warnPublicRead(trace,'source');
    if (tc && rcAddr && routeNeedsChainState(url.pathname, request, body, env)) {
      // Neither the display cache nor an in-flight background job can serve a signature,
      // an authenticated request, or an explicit fresh probe.
      const force = v175 && (url.searchParams.getAll('fresh').includes('1') || hasPrivateAuthHeader || request.method !== 'GET'
        || (publicGet && !display) || url.pathname.startsWith('/api/admin/'));
      const cacheKey = (display ? 'display:' : probe ? 'health:' : '') + buildChainCacheKey(env, url.pathname);
      const cached = force ? null : memChainCacheByTarget.get(cacheKey) || null;
      const memFresh = !display && cached?.ps
        && (!probe || snapshotAge(cached) <= VERIFIED_TTL_MS)
        && (nowSec - cached.fetchedAt) >= -CLOCK_SKEW_TOLERANCE_SEC
        && (nowSec - cached.fetchedAt) <= CHAIN_CACHE_TTL_SEC;
      if (memFresh) {
        if (trace) trace.cacheAgeSec = nowSec - cached.fetchedAt;
        ps = cached.ps;
        rounds = cached.rounds;
      } else {
        const refreshChainSnapshot = async () => {
          const startGen = getChainCacheGeneration(cacheKey);
          const readStartedAtMs = Date.now();
          const readSequence = ++chainReadSequence;
          if (trace) {
            trace.sequence = readSequence;
            trace.stage = 'preflight';
            trace.cacheAgeSec = cached?.fetchedAt ? nowSec - cached.fetchedAt : null;
          }
          const proto = isV174Protocol(env.A9_PROTOCOL_VERSION)
            ? resolveProtocolVersion(env.A9_PROTOCOL_VERSION, 'v17')
            : String(env.A9_PROTOCOL_VERSION || 'v17').trim().toLowerCase();
          const useScheduledChain = usesPoolSchedule(proto);
          // Verified v17.5 storage contains the complete round dictionary. No
          // unversioned D1 rows or cache writes in the anonymous display path.
          const chainOnly = publicGet || probe;
          const d1Rounds = hasD1 && !chainOnly ? await readCachedRoundsFromD1(env.DB, nowSec, { allowStale: true, expectedController: rcAddr, trace }) : null;
          let nextPs;
          let nextRounds = [];
          let cacheWriteSucceeded = true;
          if (trace) trace.stage = 'init';
          const scheduleReader = useScheduledChain
            ? (isV175Protocol(proto) ? createV175ChainReader : createV174ChainReader)({
                provider: publicControllerProvider(env, url.pathname),
                tonCenter: tc,
                network: String(env.A9_NETWORK || 'testnet').trim().toLowerCase(),
                roundController: rcAddr,
                jettonMaster: jmAddr,
                teamWallet: env.A9_TEAM_WALLET_ADDRESS,
              })
            : null;
          if (trace) trace.stage = 'controller';
          const [protocolResult, masterResult] = await Promise.allSettled([
            useScheduledChain ? scheduleReader.readProtocolAndPool({ verifyNetwork: true }) : tc.fetchProtocolState(rcAddr),
            jmAddr ? tc.fetchJettonMasterState(jmAddr) : null,
          ]);
          // A concurrent code/network mismatch takes precedence over a transient transport failure.
          if (display && masterResult.status === 'rejected' && protocolResult.status === 'rejected'
              && !isTransientRead(trace,masterResult.reason)) {
            trace.stage = 'master';
            throw masterResult.reason;
          }
          if (protocolResult.status === 'rejected') throw protocolResult.reason;
          if (trace) trace.stage = 'master';
          if (isV175Protocol(proto) && masterResult.status === 'rejected') throw masterResult.reason;
          if (trace) trace.stage = 'rounds';
          const jmState = masterResult.status === 'fulfilled' ? masterResult.value : null;
          const checkNowSec = Math.floor(Date.now() / 1000);
          if (useScheduledChain) {
            const scheduledSnapshot = protocolResult.value;
            nextPs = {
              dataAvailable: true,
              ...scheduledSnapshot.protocolState,
              protocolVersion: proto,
              serviceVersion: scheduledSnapshot.serviceVersion,
              controller: scheduledSnapshot.controller,
              codeHash: scheduledSnapshot.codeHash,
              codeVerified: scheduledSnapshot.codeVerified,
              poolSchedule: scheduledSnapshot.poolSchedule,
              rewardPoolBudget: scheduledSnapshot.rewardPoolBudget,
              syncedAt: scheduledSnapshot.syncedAt ?? Date.now(),
              adminRenounced: typeof jmState?.adminRenounced === 'boolean' ? jmState.adminRenounced : null,
            };
          } else {
            nextPs = {
              dataAvailable: true,
              ...protocolResult.value,
              syncedAt: Date.now(),
              adminRenounced: typeof jmState?.adminRenounced === 'boolean' ? jmState.adminRenounced : null,
            };
          }
          const currentRoundId = Number(nextPs.currentRoundId || 0);
          if (currentRoundId > 0) {
            const recentStartId = Math.max(1, currentRoundId - RECENT_CHAIN_REFRESH_WINDOW + 1);
            const recentIds = Array.from(
              { length: currentRoundId - recentStartId + 1 },
              (_, index) => recentStartId + index,
            );
            const d1ById = new Map((d1Rounds || []).map((item) => [Number(item.roundId), item]));
            const hasOlderNonTerminalInD1 = (d1Rounds || []).some(
              (item) => Number(item.roundId) > 0
                && Number(item.roundId) < recentStartId
                && ![2, 3, 4].includes(Number(item.round?.status)),
            );
            // Unversioned D1 rows carry no controller. Keep their CAS timestamps,
            // but use only the target-scoped memory cache or chain for C rounds.
            const d1RecentFresh = !useScheduledChain && d1Rounds && d1Rounds.length > 0 && !hasOlderNonTerminalInD1
              && recentIds.every((id) => {
                const entry = d1ById.get(id);
                return Boolean(entry && isFreshRound(entry.round?.status, entry.chainFetchedAt, checkNowSec));
              });
            if (d1RecentFresh) {
              nextRounds = d1Rounds;
            } else {
              const cachedRoundsById = new Map();
              for (const item of [...(useScheduledChain ? [] : d1Rounds || []), ...(chainOnly ? [] : cached?.rounds || [])]) {
                const id = Number(item.roundId);
                if (!Number.isInteger(id) || id < 1 || id > currentRoundId) continue;
                if (!cachedRoundsById.has(id) || Number(item.chainFetchedAt || 0) > Number(cachedRoundsById.get(id).chainFetchedAt || 0)) {
                  cachedRoundsById.set(id, item);
                }
              }
              // 更早的已终结轮次直接复用 D1/缓存快照，避免因 D1 存有 12 轮历史而把链上 fetchRound 放大到 12 次。
              const olderTerminalIds = [];
              const olderActiveIds = [];
              for (const [id, item] of cachedRoundsById.entries()) {
                if (id >= recentStartId) continue;
                if ([2, 3, 4].includes(Number(item.round?.status))) olderTerminalIds.push(id);
                else olderActiveIds.push(id);
              }
              const refreshIds = [...new Set([...olderActiveIds, ...recentIds])].sort((a, b) => a - b);
              const minRoundId = Math.min(...refreshIds, ...(olderTerminalIds.length ? olderTerminalIds : [recentStartId]));
              const candlesByRound = hasD1 && !useScheduledChain ? await readCandlesFromD1(env.DB, minRoundId) : new Map();
              const criticalMinId = Math.max(1, currentRoundId - 1);
              const { results: batchResults } = await readRoundsInBatchesSettled(refreshIds, async (rId) => {
                const cachedRound = cachedRoundsById.get(rId);
                if (cachedRound && isFreshRound(cachedRound.round?.status, cachedRound.chainFetchedAt, checkNowSec)
                    && [2, 3, 4].includes(Number(cachedRound.round?.status))) {
                  return {
                    item: { ...cachedRound, candles: candlesByRound.get(rId) || cachedRound.candles || [] },
                    fetchedFromChain: false,
                  };
                }
                // The verified C storage already contains the round dictionary.
                // Keep the three pool cross-checks and avoid a separate RPC per public round.
                const snapshot = useScheduledChain && (shadowReadOnly || isV175Protocol(proto)) ? protocolResult.value.controllerStorage : null;
                const rd = snapshot ? snapshot.getRound(rId)
                  : await tc.fetchRound(rcAddr, rId, useScheduledChain ? { strictV17: true } : undefined);
                if (snapshot && (!rd || BigInt(rd.earlyStakeRaw) > BigInt(rd.totalStakeRaw))) {
                  throw new Error('Invalid C round in controller snapshot');
                }
                const existingCandles = useScheduledChain ? [] :
                  candlesByRound.get(rId) ||
                  d1ById.get(rId)?.candles ||
                  cachedRound?.candles ||
                  [];
                return {
                  item: {
                    roundId: rId,
                    round: rd,
                    candles: existingCandles,
                    chainFetchedAt: Math.floor((isV175Protocol(proto) ? nextPs.syncedAt : Date.now()) / 1000),
                    expectedUpdatedAt: d1ById.get(rId)?.chainFetchedAt ?? null,
                    ...(useScheduledChain ? { controller: nextPs.controller, protocolVersion: proto } : {}),
                  },
                  fetchedFromChain: true,
                };
              });
              const resolvedMap = new Map();
              for (const id of olderTerminalIds) {
                const entry = cachedRoundsById.get(id);
                if (entry) {
                  resolvedMap.set(id, { ...entry, candles: candlesByRound.get(id) || entry.candles || [] });
                }
              }
              const freshlyFetched = [];
              for (const entry of batchResults) {
                if (entry.status === 'fulfilled') {
                  resolvedMap.set(entry.roundId, entry.value.item);
                  if (entry.value.fetchedFromChain) freshlyFetched.push(entry.value.item);
                } else {
                  const fallback = cachedRoundsById.get(entry.roundId);
                  const canFallbackHistory = entry.roundId < criticalMinId
                    && fallback
                    && [2, 3, 4].includes(Number(fallback.round?.status));
                  if (canFallbackHistory) {
                    console.error('[a9mini-v15-worker] historical round refresh failed, reusing snapshot');
                    resolvedMap.set(entry.roundId, { ...fallback, candles: candlesByRound.get(entry.roundId) || fallback.candles || [] });
                  } else {
                    throw entry.reason;
                  }
                }
              }
              nextRounds = Array.from(resolvedMap.values()).sort((a, b) => Number(a.roundId) - Number(b.roundId));
              if (hasD1 && !chainOnly && !shadowReadOnly && freshlyFetched.length) {
                cacheWriteSucceeded = await writeRoundsCacheToD1(env.DB, freshlyFetched, Math.floor(Date.now() / 1000), env);
              }
            }
          }
          const readCompletedAtMs = Date.now();
          if (!isV175Protocol(proto)) nextPs.syncedAt = readCompletedAtMs;
          const snapshot = { ps: nextPs, rounds: nextRounds };
          deadline?.signal.throwIfAborted();
          if (deadline && (snapshotAge(snapshot) > DISPLAY_LIMIT_MS ||
              (nextPs.poolSchedule?.roundActive && snapshotAge(snapshot) > VERIFIED_TTL_MS))) {
            throw new Error('v17.5 stale sync time');
          }
          if (cacheWriteSucceeded && !force) {
            commitChainCache(cacheKey, {
              expectedGeneration: startGen,
              readStartedAtMs,
              readSequence,
              fetchedAtMs: nextPs.syncedAt,
              ps: nextPs,
              rounds: nextRounds,
            });
          }
          return snapshot;
        };
        const refresh = () => deadline ? deadline.run(refreshChainSnapshot) : refreshChainSnapshot();
        const flight = () => {
          if (deadline && url.searchParams.get('fresh') === '1' &&
              (probe || url.pathname === '/api/config' || url.pathname === '/api/rounds')) {
            const key = url.origin + buildChainCacheKey(env, url.pathname);
            const pending = pendingReleaseReads.get(key);
            if (pending) return {job:pending,shared:true};
            // Drop the batch before the first RPC. Later probes always start fresh.
            // Only the verified chain read is shared, never readiness or a response.
            const promise = new Promise(resolve => setTimeout(resolve, 10)).then(() => {
              pendingReleaseReads.delete(key);
              return refresh();
            });
            const job = {promise,trace};
            pendingReleaseReads.set(key,job);
            return {job,shared:false};
          }
          const inflight = !force && memChainInflightByTarget.get(cacheKey);
          if (inflight) return {job:inflight,shared:true};
          const job = {promise:refresh(),trace};
          if (!force) {
            memChainInflightByTarget.set(cacheKey,job);
            const cleanup = () => {
              if (memChainInflightByTarget.get(cacheKey) === job) memChainInflightByTarget.delete(cacheKey);
            };
            job.promise.then(cleanup,cleanup);
          }
          return {job,shared:false};
        };
        const report = (job,error,shared,outcome) => {
          if (trace) warnPublicRead(job.trace,job.trace?.stage ?? 'shared',error,shared,trace.route,outcome);
        };
        if (display) {
          displayResult = await displaySnapshot({
            env,origin:url.origin,target:cacheKey,ctx,local:()=>memChainCacheByTarget.get(cacheKey),flight,report,
            transient:(job,error)=>isTransientRead(job.trace,error),
          });
          if (!displayResult) return unavailable();
          ({ps,rounds} = displayResult.snapshot);
          chainError = Boolean(displayResult.stale);
        } else {
          const {job,shared} = flight();
          try {
            ({ps,rounds} = await job.promise);
          } catch (error) {
            report(job,error,shared);
            chainError = true;
            if (!v175 && cached?.ps && (nowSec - cached.fetchedAt) <= CHAIN_CACHE_STALE_MAX_SEC) {
              ps = cached.ps;
              rounds = cached.rounds;
            }
          }
        }
      }
      // 管理端按指定历史轮结算时，仅在本次管理请求上下文补齐目标轮次并保持升序，绝不写回公共缓存。
      if (!chainError && url.pathname === '/api/admin/prediction/settle' && ps?.dataAvailable) {
        const targetRid = Number(body?.roundId || 0);
        if (Number.isInteger(targetRid) && targetRid >= 1 && targetRid <= Number(ps.currentRoundId || 0)
            && !rounds.some((r) => Number(r.roundId) === targetRid)) {
          try {
            const extraRd = await tc.fetchRound(rcAddr, targetRid);
            rounds = [
              ...rounds,
              { roundId: targetRid, round: extraRd, candles: [], chainFetchedAt: Math.floor(Date.now() / 1000) },
            ].sort((a, b) => Number(a.roundId) - Number(b.roundId));
          } catch (extraErr) {
            console.error('[a9mini-v15-worker] settle extra round read error');
          }
        }
      }
      const detailMatch = request.method === 'GET' && url.pathname.match(/^\/api\/rounds\/(\d+)$/);
      const detailId = detailMatch ? Number(detailMatch[1]) : 0;
      const validDetail = detailId > 0 && Number.isSafeInteger(detailId)
        && detailId <= Number(ps?.currentRoundId || 0);
      const existingDetail = detailMatch ? rounds.find((item) => Number(item.roundId) === detailId) : null;
      const historicalUnavailable = () => new Response(JSON.stringify({ ok: false, error: { code: 'CHAIN_UNAVAILABLE', message: '轮次暂不可用，请稍后重试' }, ts: Date.now() }),
        { status: 503, headers: corsHeaders('application/json; charset=utf-8', { 'cache-control': 'no-store' }, corsOrigin) });
      const detailStale = validDetail && !isFreshRound(existingDetail?.round?.status, existingDetail?.chainFetchedAt, Math.floor(Date.now() / 1000));
      if (detailMatch && chainError && (!existingDetail || detailStale)) return historicalUnavailable();
      if (detailStale) {
        const inflightKey = JSON.stringify([cacheKey, detailId, getChainCacheGeneration(cacheKey)]);
        let detailPromise = memHistoricalInflightByTarget.get(inflightKey);
        if (!detailPromise) {
          detailPromise = (async () => {
            const generation = getChainCacheGeneration(cacheKey);
            const initialCache = memChainCacheByTarget.get(cacheKey);
            const initialItem = initialCache?.rounds.find((entry) => Number(entry.roundId) === detailId);
            let expectedUpdatedAt = null;
            let canWrite = hasD1 && !shadowReadOnly;
            if (canWrite) {
              try {
                const row = await env.DB.prepare('SELECT updated_at FROM rounds_cache WHERE round_id = ?').bind(detailId).first();
                expectedUpdatedAt = row ? Number(row.updated_at) : null;
              } catch {
                canWrite = false;
              }
            }
            const isC = usesPoolSchedule(env.A9_PROTOCOL_VERSION);
            const round = await tc.fetchRound(rcAddr, detailId, isC ? { strictV17: true } : undefined);
            const candles = isC ? [] : hasD1 ? (await readCandlesFromD1(env.DB, detailId, { maxRoundId: detailId, strict: true })).get(detailId) || [] : existingDetail?.candles || [];
            const item = { roundId: detailId, round, candles, chainFetchedAt: Math.floor(Date.now() / 1000), expectedUpdatedAt };
            if (isC) {
              item.controller = rcAddr;
              item.protocolVersion = resolveProtocolVersion(env.A9_PROTOCOL_VERSION);
            }
            const written = !hasD1 || shadowReadOnly || (canWrite && await writeRoundsCacheToD1(env.DB, [item], item.chainFetchedAt, env));
            if (hasD1 && canWrite && !written) throw new Error('Historical round cache changed during refresh');
            const current = memChainCacheByTarget.get(cacheKey);
            if (written && current && generation === getChainCacheGeneration(cacheKey)) {
              const currentItem = current.rounds.find((entry) => Number(entry.roundId) === detailId);
              if (currentItem && currentItem === initialItem) {
                memChainCacheByTarget.set(cacheKey, { ...current, rounds: [...current.rounds.filter((entry) => Number(entry.roundId) !== detailId), item]
                  .sort((a, b) => Number(a.roundId) - Number(b.roundId)) });
              }
            }
            return item;
          })();
          memHistoricalInflightByTarget.set(inflightKey, detailPromise);
          const cleanup = () => { if (memHistoricalInflightByTarget.get(inflightKey) === detailPromise) memHistoricalInflightByTarget.delete(inflightKey); };
          detailPromise.then(cleanup, cleanup);
        }
        try {
          const item = await detailPromise;
          rounds = [...rounds.filter((entry) => Number(entry.roundId) !== detailId), item]
            .sort((a, b) => Number(a.roundId) - Number(b.roundId));
        } catch {
          return historicalUnavailable();
        }
      }
    }

    if (hasD1 && !usesPoolSchedule(env.A9_PROTOCOL_VERSION) && request.method === 'GET' && (url.pathname === '/api/rounds' || /^\/api\/rounds\/\d+$/.test(url.pathname)) && rounds.length) {
      const requested = url.pathname === '/api/rounds' ? rounds : rounds.filter((item) => Number(item.roundId) === Number(url.pathname.split('/').at(-1)));
      if (requested.length) {
        try {
          const ids = requested.map((item) => Number(item.roundId));
          const candles = await readCandlesFromD1(env.DB, Math.min(...ids), { maxRoundId: Math.max(...ids), strict: true });
          const selected = new Set(ids);
          rounds = rounds.map((item) => selected.has(Number(item.roundId))
            ? { ...item, candles: candles.get(Number(item.roundId)) || [] } : item);
        } catch {
          return new Response(JSON.stringify({ ok: false, error: { code: 'DATA_UNAVAILABLE', message: '轮次数据暂不可用，请稍后重试' }, ts: Date.now() }),
            { status: 503, headers: corsHeaders('application/json; charset=utf-8', { 'cache-control': 'no-store' }, corsOrigin) });
        }
      }
    }

    if (publicGet && (!ps.dataAvailable || (chainError && !displayResult?.stale))) return unavailable();
    const stateStore = {
      isRoundCountFresh: (item) => ps?.dataAvailable === true
        && isFreshRound(item?.round?.status, item?.chainFetchedAt, Math.floor(Date.now() / 1000)),
      getTiming: () => ({
        isolatedFast: isIsolatedFast(env),
        stakeDurationSeconds: Number(env.A9_STAKE_SECONDS || 86400),
        observationSeconds: Number(env.A9_OBS_SECONDS || 43200),
        vestingSeconds: Number(env.A9_VESTING_SECONDS || 1209600),
        earlyWindowSeconds: Number(env.A9_EARLY_WINDOW_SECONDS || 21600),
        abortTimeoutSeconds: Number(env.A9_ABORT_TIMEOUT_SECONDS || 604800),
      }),
      getProtocolState: () => ps,
      listRounds: () => rounds,
      // Presentation provenance only; never a new fund or admission decision.
      isRoundReadDegraded: (item) => chainError || (item?.chainFetchedAt > 0
        && !isFreshRound(item.round?.status, item.chainFetchedAt, Math.floor(Date.now() / 1000))),
      isRoundStale: (item) => Number(item?.roundId) <= Number(ps?.currentRoundId || 0) - RECENT_CHAIN_REFRESH_WINDOW
        && !isFreshRound(item?.round?.status, item?.chainFetchedAt, Math.floor(Date.now() / 1000)),
      getRound: (id) => rounds.find((r) => r.roundId === Number(id)) || null,
    };

    // 高频公开只读路由按需构造引擎，避免每次 /api/rounds、/api/config、/api/auth/session、
    // /api/warmup/leaderboard、/api/warmup/current、/api/market/listings 请求重复实例化无关 D1 Store 与 Broadcaster。
    const isGet = request.method === 'GET';
    const isRoundsRead = isGet && (url.pathname === '/api/rounds' || /^\/api\/rounds\/\d+$/.test(url.pathname));
    const isSessionRead = isGet && url.pathname === '/api/auth/session';
    const isConfigRead = isGet && url.pathname === '/api/config';
    // Lightweight construction only. The preview stays session-authenticated
    // and outside PUBLIC_PATHS and every shared response cache.
    const isCardRead = isGet && (
      url.pathname === '/api/cards/preview' ||
      url.pathname === '/api/market/listings' ||
      url.pathname === '/api/market/trades' ||
      url.pathname === '/api/cards/supply-transparency'
    );
    const isWarmupLeaderboardRead = isGet && url.pathname === '/api/warmup/leaderboard';
    const isWarmupCurrentRead = isGet && url.pathname === '/api/warmup/current';
    const hasWarmupAuthCreds = isWarmupCurrentRead && Boolean(
      request.headers.get('authorization') || request.headers.get('cookie'),
    );
    const isLightPublicRead = isRoundsRead || isSessionRead || isConfigRead
      || isCardRead || isWarmupLeaderboardRead || isWarmupCurrentRead;
    const needBudgetLedger = !isLightPublicRead;
    const needPromoEngine = !isLightPublicRead;
    const needIdentityStore = !isLightPublicRead;
    const needSocialStore = !isRoundsRead && !isSessionRead && !isConfigRead && !isCardRead;
    const needQuestCardEngine = !isRoundsRead && !isSessionRead && !isWarmupLeaderboardRead;
    const needPredictionEngine = !isLightPublicRead;
    const needProgressionEngine = !isLightPublicRead;
    const needChestEngine = !isRoundsRead && !isSessionRead && !isCardRead
      && !isWarmupLeaderboardRead && (!isWarmupCurrentRead || hasWarmupAuthCreds);
    const needV17RewardEngine = !isLightPublicRead;
    const needBroadcaster = !isLightPublicRead;
    const needPresaleEngine = !isRoundsRead && !isSessionRead && !isCardRead
      && !isWarmupLeaderboardRead && !isWarmupCurrentRead;

    const budgetLedger = needBudgetLedger
      ? (hasD1 ? new D1PromoBudgetLedger({ db: env.DB }) : memBudgetLedger)
      : null;
    // 推广热钱包已下线，但保留历史余额、订单与对账记录的鉴权只读查询（即使未配置 A9_PROMO_HOT_WALLET_ADDRESS 也不返回 503）
    const promoEngine = needPromoEngine
      ? (hasD1
          ? new D1PromoStore({
              db: env.DB,
              hotWalletAddress: env.A9_PROMO_HOT_WALLET_ADDRESS || 'RETIRED_PROMO_HOT_WALLET',
              userFeeNano: env.A9_PROMO_USER_FEE_NANO || '60000000',
              transferGasNano: env.A9_PROMO_TRANSFER_GAS_NANO || '50000000',
            })
          : (env.A9_PROMO_HOT_WALLET_ADDRESS
              ? new PromoHotWalletEngine({
                  hotWalletAddress: env.A9_PROMO_HOT_WALLET_ADDRESS,
                  userFeeNano: env.A9_PROMO_USER_FEE_NANO || '60000000',
                  transferGasNano: env.A9_PROMO_TRANSFER_GAS_NANO || '50000000',
                })
              : null))
      : null;
    const onWalletRebound = !hasD1 && promoEngine
      ? ({ fromWalletAddress, toWalletAddress, nowSec: rebindNow }) => promoEngine.mergeBalance(fromWalletAddress, toWalletAddress, rebindNow)
      : null;
    const canPromoteRebind = promoEngine && typeof promoEngine.hasPendingClaim === 'function'
      ? async ({ fromWalletAddress, nowSec: rebindNow }) => !(await promoEngine.hasPendingClaim(fromWalletAddress, rebindNow))
      : null;
    const identityStore = needIdentityStore
      ? (hasD1
          ? new D1IdentityStore({ db: env.DB, promoEngine, canPromoteRebind, strictAtomicRebind: true })
          : memIdentityStore)
      : null;
    if (identityStore && !hasD1) {
      if (onWalletRebound) identityStore.onWalletRebound = onWalletRebound;
      if (canPromoteRebind) identityStore.canPromoteRebind = canPromoteRebind;
    }
    const socialStore = needSocialStore
      ? (hasD1 ? new D1SocialStore({ db: env.DB }) : memSocialStore)
      : null;
    // 阶段 5 硬闭环：实盘/测试网环境强制链上实单核验，绑定独立 A9 JettonMaster；
    // 本地单测（默认无 TONCENTER_API_BASE / 非 production|candidate）保持 Memory 兼容默认关闭。
    const requireOnchainVerification = env.A9_ENVIRONMENT === 'production'
      || env.A9_ENVIRONMENT === 'candidate'
      || Boolean(env.TONCENTER_API_BASE && env.A9_JETTON_MASTER_ADDRESS);
    const onchainTransferVerifier = (tc && jmAddr)
      ? (args) => tc.verifyA9JettonTransfers({ ...args, jettonMasterAddress: jmAddr })
      : null;
    // 严格部署环境（production/candidate/mainnet）禁止静默回落到默认主网团队钱包地址
    const configuredTeamWallet = String(env.A9_TEAM_WALLET_ADDRESS || '').trim() || (isStrictDeployEnv(env) ? null : undefined);
    const questCardEngineOpts = needQuestCardEngine
      ? {
          teamWalletAddress: configuredTeamWallet,
          onchainTransferVerifier,
          noPaymentVerifier: tc ? ({ stake = false, ...args }) => tc.verifyMarketNoPayment({ ...args,
            jettonMasterAddress: jmAddr, ...(stake && { paymentRecipients: [rcAddr] }),
          }, env.DB) : null,
          stakeDepositVerifier: tc && rcAddr && jmAddr ? (intent) => tc.verifyQuestCardStake(rcAddr, intent, jmAddr, env.DB) : null,
          requireOnchainVerification,
        }
      : null;
    const questCardEngine = needQuestCardEngine
      ? (hasD1
          ? new D1QuestCardEngine({ db: env.DB, ...questCardEngineOpts, starterFunds: walletMarket(env, tc) })
          : (requireOnchainVerification
            // 实盘/测试网即使意外缺少 D1，也不能回退到默认关闭核验的内存引擎。
            ? new QuestCardEngine(questCardEngineOpts)
            : memQuestCardEngine))
      : null;
    const predictionEngine = needPredictionEngine
      ? (() => {
          const predCfg = resolvePredictionConfig(env);
          const predOpts = {
            defaultPoolA9Raw: predCfg.defaultPoolA9RawStr,
            firstLossBonusRaw: predCfg.firstLossBonusRaw,
            firstLossCapRaw: predCfg.firstLossCapRaw,
            budgetLedger,
            questCardEngine,
          };
          return hasD1 ? new D1PredictionEngine({ db: env.DB, ...predOpts }) : memPredictionEngine;
        })()
      : null;
    const progressionEngine = needProgressionEngine
      ? (hasD1 ? new D1ProgressionEngine({ db: env.DB }) : memProgressionEngine)
      : null;
    const chestEngine = needChestEngine
      ? (isConfigRead ? memChestEngine : (hasD1 ? new D1ChestEngine({ db: env.DB, budgetLedger, questCardEngine }) : memChestEngine))
      : null;
    const v17RewardEngine = needV17RewardEngine
      ? (hasD1 ? new D1V17RewardEngine({ db: env.DB }) : memV17RewardEngine)
      : null;
    const broadcaster = needBroadcaster && !shadowReadOnly ? buildBroadcaster(env, { socialStore, identityStore, hasD1 }) : null;

    // 兑换业务必须显式配置独立热钱包，不再静默回退到推广热钱包；默认关闭，须显式设置 A9_PRESALE_OPEN=1 才开启。
    const presaleHotAddr = env.A9_PRESALE_HOT_WALLET_ADDRESS || null;
    // D-03 业主决定：新宝箱销售 GRAM 进团队钱包（teamWallet）；presaleHotWallet
    // 只保留发货/退款 gas 职责。显式覆盖只允许与 teamWallet 相同（validateCandidateEnv 已校验）。
    const presaleSaleAddr = String(env.A9_PRESALE_SALE_WALLET_ADDRESS || env.A9_TEAM_WALLET_ADDRESS || '').trim() || null;
    const presaleEngine = (needPresaleEngine && presaleHotAddr)
      ? (() => {
          const presaleOpts = {
            businessNetwork:businessNetwork(env),
            hotWalletAddress: presaleHotAddr,
            saleWalletAddress: presaleSaleAddr || undefined,
            promoHotWalletAddress: env.A9_PROMO_HOT_WALLET_ADDRESS || null,
            network: env.A9_NETWORK || null,
            jettonMasterAddress: env.A9_JETTON_MASTER_ADDRESS || null,
            inventoryMaxStaleSec: Number(env.A9_RUNNER_HEARTBEAT_MAX_STALE_SEC || 120),
            gramReserveMode: env.A9_GRAM_RESERVE_MODE,
            requireInventorySnapshot: env.A9_REQUIRE_RUNNER_HEARTBEAT === '1',
            rateA9PerTon: BigInt(env.A9_PRESALE_RATE_A9_PER_TON || '2002'),
            minOrderTon: BigInt(env.A9_PRESALE_MIN_ORDER_TON || '5'),
            maxOrderTon: BigInt(env.A9_PRESALE_MAX_ORDER_TON || '500'),
            defaultQuotaTon: env.A9_PRESALE_DEFAULT_QUOTA_TON ? BigInt(env.A9_PRESALE_DEFAULT_QUOTA_TON) : null,
            open: env.A9_PRESALE_OPEN === '1',
            chestRewardVersion: env.A9_CHEST_REWARD_VERSION, realmEdition: env.A9_REALM_EDITION,
            bronzeLaunchOnly: env.A9_BRONZE_LAUNCH_ONLY === '1',
            deliveryFeeNano: env.A9_PRESALE_DELIVERY_FEE_NANO || undefined,
            refundFeeNano: env.A9_PRESALE_REFUND_FEE_NANO || undefined,
            userFaultFeeNano: env.A9_PRESALE_USER_FAULT_FEE_NANO || null,
            promoEngine,
            socialStore,
            identityStore,
            chestEngine,
            budgetLedger,
            broadcaster,
            questCardEngine,
            getCurrentRoundMeta: () => {
              try {
                const state = stateStore?.getProtocolState?.() || {};
                const timing = stateStore?.getTiming?.() || {};
                const rId = Number(state.currentRoundId || 0);
                return {
                  roundId: rId > 0 ? rId : null,
                  inFirst6h: Boolean(state.inFirst6h ?? timing.inFirst6h ?? false),
                };
              } catch {
                return { roundId: null, inFirst6h: false };
              }
            },
          };
          return hasD1 ? new D1PresaleStore({ db: env.DB, ...presaleOpts }) : new PresaleHotWalletEngine(presaleOpts);
        })()
      : null;

    async function readRunnerHeartbeats() {
      if (!hasD1) return [];
      try {
        const res = await env.DB
          .prepare('SELECT runner_id, role, network, last_seen_at, meta_json FROM runner_heartbeats ORDER BY last_seen_at DESC')
          .all();
        return (res?.results || []).map((r) => {
          let meta = null;
          if (r.meta_json) {
            try { meta = JSON.parse(String(r.meta_json)); } catch { meta = { status: 'invalid' }; }
          }
          return {
            runnerId: String(r.runner_id),
            role: String(r.role),
            network: String(r.network || ''),
            lastSeenAt: Number(r.last_seen_at || 0),
            meta,
          };
        });
      } catch {
        return [];
      }
    }

    async function readHealthDatabase() {
      let dbOk = !hasD1;
      let dbError = null;
      if (hasD1) {
        try {
          const row = await env.DB.prepare('SELECT 1 AS ok').first();
          dbOk = Number(row?.ok) === 1;
        } catch (e) {
          dbOk = false;
          dbError = e?.message || 'D1 health probe failed';
        }
      }
      const runnerHeartbeats = dbOk && hasD1 ? await readRunnerHeartbeats() : [];
      let pendingOrders = false;
      const missingMigrations = [];
      if (dbOk && hasD1) {
        try {
          pendingOrders = Boolean(await env.DB.prepare(`SELECT 1 AS hit FROM presale_orders
            WHERE status NOT IN ('COMPLETED','REFUNDED','EXPIRED','CANCELLED','DUST_IGNORED','PAYMENT_EXCEPTION','NEEDS_REVIEW') LIMIT 1`).first());
        } catch { dbOk = false; }
      }
      if (dbOk && hasD1) {
        try {
          const tableRows = await env.DB.prepare(`SELECT name FROM sqlite_master
            WHERE type = 'table' AND name IN ('auth_wallet_sessions','quest_card_batch_caps','quest_card_supply_anchors',
              'quest_card_supply_reservations','admin_sessions','admin_auth_failures','runner_leases',
              'cron_stage_leases','cron_stage_runs','hot_wallet_inventory_cursors','wallet_payment_intents',
              'rate_limit_counters','presale_gram_reservations','card_a9_liability_reservations','d1_migrations')`).all();
          const present = new Set((tableRows?.results || []).map((r) => String(r?.name || '')));
          if (!present.has('auth_wallet_sessions')) missingMigrations.push('MIGRATION_0026_MISSING');
          if (!present.has('quest_card_batch_caps') || !present.has('quest_card_supply_anchors')) {
            missingMigrations.push('MIGRATION_0031_MISSING');
          }
          if (!present.has('quest_card_supply_reservations')) missingMigrations.push('MIGRATION_0038_MISSING');
          if (!present.has('admin_sessions') || !present.has('admin_auth_failures')) missingMigrations.push('MIGRATION_0040_MISSING');
          if (!present.has('cron_stage_leases') || !present.has('cron_stage_runs')) missingMigrations.push('MIGRATION_0041_MISSING');
          if (!present.has('hot_wallet_inventory_cursors') || !present.has('wallet_payment_intents')) missingMigrations.push('MIGRATION_0042_MISSING');
          if (!present.has('rate_limit_counters')) missingMigrations.push('MIGRATION_0043_MISSING');
          if (isV175Protocol(env.A9_PROTOCOL_VERSION)) {
            if (!present.has('presale_gram_reservations')) missingMigrations.push('MIGRATION_0049_MISSING:presale_gram_reservations');
            if (!present.has('card_a9_liability_reservations')) missingMigrations.push('MIGRATION_0049_MISSING:card_a9_liability_reservations');
          }
          const requiredColumns = [
            ['auth_wallet_sessions', 'purpose', '0039'],
            ['runner_leases', 'lease_epoch', '0041'],
            ['admin_audit_logs', 'operator_id', '0040'],
            ['presale_orders', 'checkout_quote_json', '0044'],
            ['quest_card_listings', 'team_fee_wallet_address', '0045'],
            ...(isV175Protocol(env.A9_PROTOCOL_VERSION) ? [
              ['presale_inbound_txs', 'to_address', '0047'],
              ['auth_wallet_sessions', 'tg_user_id', '0048'],
            ] : []),
          ];
          const tables = [...new Set(requiredColumns.map(([name])=>name))];
          const info = tables.map(table=>env.DB.prepare(`PRAGMA table_info(${table})`));
          const columns = probe && env.DB.batch
            ? await env.DB.batch(info) : await Promise.all(info.map(stmt=>stmt.all()));
          for (const [table, column, version] of requiredColumns) {
            const rows = columns[tables.indexOf(table)];
            if (!(rows?.results || []).some((r) => String(r?.name || '') === column)) {
              missingMigrations.push(`MIGRATION_${version}_MISSING_COLUMN:${table}.${column}`);
            }
          }
          const queueIndexes = await env.DB.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name IN (?, ?)")
            .bind(...stakeQueueIndexes.map(([name]) => name)).all();
          for (const [name, status, version] of stakeQueueIndexes) {
            const row = queueIndexes.results.find(index => index.name === name);
            if (!matchesStakeIndex(row, name, status)) missingMigrations.push(`MIGRATION_${version}_INVALID_INDEX:${name}`);
          }
          if (!present.has('d1_migrations')) {
            missingMigrations.push('MIGRATION_TRACKING_MISSING');
          } else if (isV175Protocol(env.A9_PROTOCOL_VERSION)) {
            missingMigrations.push(...await checkStandaloneD1(env.DB, {jointCandidate: env.A9_D1_JOINT_REHEARSAL === '1',businessNetwork:businessNetwork(env),requireV11:['v11','f40'].includes(env.A9_REALM_EDITION)}));
            if(env.A9_REALM_EDITION==='f40' && (!businessNetwork(env) ||
              !(await env.DB.prepare("SELECT 1 FROM d1_migrations WHERE name='0016_f40.sql'").first()) ||
              !(await env.DB.prepare("SELECT 1 FROM inv_policy WHERE json_extract(body,'$.pool') IS NOT NULL").first())))
              missingMigrations.push('POOL_NOT_APPROVED');
          } else {
            const migrationRecords = [
              ['0032_reconcile_genesis_card_counts.sql', '0032'],
              ['0044_presale_checkout_quote.sql', '0044'],
              ['0045_market_fee_wallet_snapshot.sql', '0045'],
              ['0046_stake_review_queue.sql', '0046'],
            ];
            const requiredRecords = await env.DB.prepare(`SELECT name FROM d1_migrations
              WHERE name IN (?, ?, ?, ?)`).bind(...migrationRecords.map(([name]) => name)).all();
            const applied = new Set((requiredRecords?.results || []).map((r) => String(r.name)));
            for (const [name, version] of migrationRecords) {
              if (!applied.has(name)) missingMigrations.push(`MIGRATION_${version}_MISSING`);
            }
            const latest = await env.DB.prepare(`SELECT name FROM d1_migrations ORDER BY name DESC LIMIT 1`).first();
            if (!latest?.name) missingMigrations.push('MIGRATION_TRACKING_EMPTY');
            else if (String(latest.name) !== '0046_stake_review_queue.sql'
              && env.A9_REQUIRE_LATEST_MIGRATION === '1') {
              missingMigrations.push('MIGRATION_LATEST_MISMATCH');
            }
          }
        } catch { dbOk = false; }
      }
      // D-07：告警/Webhook 的运行时可见性。告警未配置不进入 ready 原因（避免恢复场景被锁死），
      // 但通过 alertsConfigured / alertDeliveryDegraded 显式暴露，不再静默。
      let alertState = null;
      if (dbOk && hasD1) {
        try {
          const rows = await env.DB.prepare('SELECT status, last_sent_at, detail_json FROM admin_alert_state').all();
          if (!Array.isArray(rows?.results)) throw new Error('ALERT_STATE_UNKNOWN');
          alertState = summarizeAdminAlertState(rows.results, Math.floor(Date.now()/1000));
        } catch { alertState = {unavailable:true}; }
      }
      const payouts = dbOk && hasD1 ? await readPayoutHealth(env.DB) : undefined;
      return {dbOk,dbError,runnerHeartbeats,pendingOrders,missingMigrations,alertState,payouts};
    }

    const healthChecker = async ({ nowSec: checkNow }) => {
      const cacheKey = rcAddr ? (probe ? 'health:' : '') + buildChainCacheKey(env) : null;
      const cached = cacheKey ? memChainCacheByTarget.get(cacheKey) : null;
      const cacheAgeSec = probe && ps?.syncedAt ? Math.max(0, checkNow - Math.floor(ps.syncedAt/1000))
        : cached?.fetchedAt ? Math.max(0, checkNow - cached.fetchedAt) : null;
      const {dbOk,dbError,runnerHeartbeats,pendingOrders,missingMigrations,alertState,payouts} =
        await (healthProbe ?? readHealthDatabase());
      const readiness = buildReadiness({ env, ps, dbOk, dbBound: hasD1, heartbeats: runnerHeartbeats, pendingOrders, chainError, missingMigrations, alertState, nowSec: checkNow });
      const ops = buildOperationsReadiness(env);
      const {alertDeliveryDegraded} = readiness;
      return {
        ok: readiness.ready,
        ...readiness,
        alertsConfigured: ops.alertsConfigured,
        alertDeliveryDegraded,
        alerts: { ...ops.alerts, degraded: alertDeliveryDegraded, state: alertState },
        webhook: ops.webhook,
        admin: ops.admin,
        db: { bound: hasD1, ok: dbOk, ...(dbError ? { error: dbError } : {}) },
        cacheAgeSec,
        payouts,
        runnerHeartbeats,
      };
    };

    const bypassUserCache = query.fresh === '1' || /no-store|no-cache/i.test(String(headers['cache-control'] || ''));
    const withFreshTicketRounds = async (portfolio) => {
      if (!Array.isArray(portfolio?.tickets) || !portfolio.tickets.length) return portfolio;
      const ids = [...new Set(portfolio.tickets.map((ticket) => Number(ticket.roundId)))];
      if (ids.some((id) => !Number.isSafeInteger(id) || id < 1 || id > Number(ps.currentRoundId || 0))) {
        throw new Error('Cannot verify ticket round');
      }
      const staleIds = ids.filter((id) => {
        const item = rounds.find((round) => Number(round.roundId) === id);
        return !isFreshRound(item?.round?.status, item?.chainFetchedAt, Math.floor(Date.now() / 1000));
      });
      if (!staleIds.length) return portfolio;
      const { items, errors } = await readRoundsInBatchesSettled(staleIds, async (id) => {
        const previous = rounds.find((item) => Number(item.roundId) === id);
        return { roundId: id, round: await tc.fetchRound(rcAddr, id),
          ...(usesPoolSchedule(env.A9_PROTOCOL_VERSION) ? { controller: rcAddr, protocolVersion: resolveProtocolVersion(env.A9_PROTOCOL_VERSION) } : {}),
          candles: previous?.candles || [],
          chainFetchedAt: Math.floor(Date.now() / 1000) };
      });
      if (errors.length) throw new Error('Cannot refresh ticket rounds');
      const refreshed = new Set(staleIds);
      rounds = [...rounds.filter((item) => !refreshed.has(Number(item.roundId))), ...items]
        .sort((a, b) => Number(a.roundId) - Number(b.roundId));
      return portfolio;
    };
    const userReader = (tc && (jmAddr || rcAddr))
      ? (wallet, rangeOpts = {}) => {
          let roundIds = Array.isArray(rangeOpts?.roundIds) && rangeOpts.roundIds.length
            ? rangeOpts.roundIds
            : null;
          if (!roundIds) {
            const cur = Number(ps.currentRoundId || 0);
            if (cur > 0) {
              const startId = Math.max(1, cur - 7);
              roundIds = [];
              for (let id = startId; id <= cur; id += 1) roundIds.push(id);
            } else {
              roundIds = rounds.map((r) => r.roundId);
            }
          }
          const protocol = resolveProtocolVersion(env.A9_PROTOCOL_VERSION);
          const cacheKey = `${protocol}:${env.TONCENTER_API_BASE || ''}:${jmAddr || ''}:${rcAddr || ''}:${wallet}:${roundIds.join(',')}`;
          const bypass = bypassUserCache || rangeOpts?.fresh === true;
          if (!bypass) {
            const cached = memUserPortfolioCache.get(cacheKey);
            if (cached && (nowSec - cached.fetchedAt) <= USER_PORTFOLIO_CACHE_TTL_SEC) {
              return withFreshTicketRounds(cached.data);
            }
            const inflight = memUserPortfolioInflight.get(cacheKey);
            if (inflight) return inflight.then(withFreshTicketRounds);
          }
          const p = tc.fetchUserPortfolio(wallet, {
            strictV17: protocol === 'v17',
            protocolVersion: usesPoolSchedule(protocol) ? protocol : null,
            jettonMasterAddress: jmAddr,
            roundControllerAddress: rcAddr,
            roundIds,
          }).then((res) => {
            if (res && res.onchainAvailable) {
              if (memUserPortfolioCache.size >= USER_PORTFOLIO_CACHE_MAX) {
                const oldest = memUserPortfolioCache.keys().next().value;
                if (oldest !== undefined) memUserPortfolioCache.delete(oldest);
              }
              memUserPortfolioCache.set(cacheKey, { fetchedAt: nowSec, data: res });
            }
            return res;
          }).finally(() => {
            if (memUserPortfolioInflight.get(cacheKey) === p) memUserPortfolioInflight.delete(cacheKey);
          });
          if (!bypass) memUserPortfolioInflight.set(cacheKey, p);
          return p.then(withFreshTicketRounds);
        }
      : null;

    const candleWriter = hasD1 && !shadowReadOnly
      ? async (roundId, candles) => {
          await writeCandlesToD1(env.DB, roundId, candles);
          if (rcAddr) {
            invalidateChainCache(buildChainCacheKey(env));
          }
        }
      : null;

    const walletSessions = (isRoundsRead || isConfigRead || isWarmupLeaderboardRead)
      ? null
      : (hasD1 ? new WalletSessions(sessionDB || env.DB) : memWalletSessions);
    const router = createApiRouter({
      env,
      stateStore,
      settlementReader: env.A9_ROUND_ORACLE_ENABLED === '1'
        ? item => oracleApplies(env,item.roundId) ? verifiedSettlementTxHash(env.DB, env, item) : null : null,
      promoEngine,
      presaleEngine,
      socialStore,
      predictionEngine,
      progressionEngine,
      chestEngine,
      questCardEngine,
      budgetLedger,
      v17RewardEngine,
      rewardChainReader: tc && rcAddr && hasD1 && !isLightPublicRead ? createTonCenterV17ChainReader({ tonCenter: tc }) : null,
      userReader: isLightPublicRead ? null : userReader,
      identityStore,
      walletSessions,
      auditLog: sessionDB ? new AuditLog({ db: sessionDB }) : isLightPublicRead ? null : undefined,
      publicKeyResolver: tc && !isLightPublicRead ? (addr) => tc.fetchWalletPublicKey(addr) : null,
      walletStateResolver: tc && !isLightPublicRead ? (addr) => tc.fetchWalletAccountState(addr) : null,
      supplyAnchorVerifier: tc && !isLightPublicRead ? (args) => tc.verifySupplyAnchorTx(args) : null,
      broadcaster,
      // D-13：轻量只读路径（/api/auth/session）不构造 identityStore，直接读 D1 的 wallet_bindings。
      telegramBindingReader: (walletAddress) => {
        if (!walletAddress) return null;
        if (identityStore && typeof identityStore.getTelegramUserIdByWallet === 'function') {
          return identityStore.getTelegramUserIdByWallet(walletAddress);
        }
        if (hasD1 && env.DB) {
          return env.DB.prepare('SELECT tg_user_id FROM wallet_bindings WHERE wallet_key = ? LIMIT 1')
            .bind(addressKey(walletAddress)).first()
            .then((row) => (row?.tg_user_id ? String(row.tg_user_id) : null))
            .catch(() => null);
        }
        return null;
      },
      healthChecker: isLightPublicRead ? null : healthChecker,
      runnerHeartbeatReader: isLightPublicRead ? null : readRunnerHeartbeats,
      candleWriter: isLightPublicRead ? null : candleWriter,
    });
    const out = await router({ method: request.method, pathname: url.pathname, query, body, headers, origin: url.origin });
    // A verified snapshot can still fail the router's per-row controller/protocol check.
    if (trace && !chainError && ps?.dataAvailable === true && out.status === 503
        && out.body?.error?.code === 'CHAIN_UNAVAILABLE' && url.pathname.startsWith('/api/rounds')) {
      warnPublicRead(trace,'roundSource');
    }

    if (publicGet && url.pathname === '/api/cards/supply-transparency' && out.status >= 500) {
      warnPublicRead(trace,'supply');
    }
    if (out.rawBody !== undefined) {
      const extra = {};
      if (out.contentType?.startsWith('image/')) {
        extra['cache-control'] = 'public, max-age=60, s-maxage=60';
      }
      if (out.contentType?.startsWith('text/html') || out.contentType?.startsWith('image/svg+xml')) {
        extra['content-security-policy'] = "default-src 'none'; img-src 'self' data: https:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";
      }
      const resp = new Response(out.rawBody, {
        status: out.status,
        headers: corsHeaders(out.contentType || 'text/plain; charset=utf-8', extra, corsOrigin),
      });
      if (edgeCache && edgeCacheKey && out.status === 200 && out.contentType?.startsWith('image/')) {
        const putPromise = edgeCache.put(edgeCacheKey, resp.clone()).catch(() => {});
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(putPromise);
        else await putPromise;
      }
      return resp;
    }
    // 公开只读共享缓存白名单：仅限无用户身份的公开成功 GET 响应，且请求未携带任何私人凭证、响应不写 Cookie。
    const hasSetCookies = Array.isArray(out.cookies) && out.cookies.length > 0;
    const isPublicReadRoute = request.method === 'GET' && out.status === 200 && query.fresh !== '1' && !hasPrivateAuthHeader && !hasSetCookies && (
      url.pathname === '/api/config' ||
      url.pathname === '/api/rounds' ||
      /^\/api\/rounds\/\d+$/.test(url.pathname) ||
      url.pathname === '/api/market/trades' ||
      url.pathname === '/api/cards/supply-transparency' ||
      url.pathname === '/api/chests/crit-feed' ||
      url.pathname === '/api/v17/airdrop/draws'
    );
    const jsonExtraHeaders = isPublicReadRoute
      ? { 'cache-control': 'public, max-age=5, s-maxage=5, stale-while-revalidate=15' }
      : { 'cache-control': 'no-store' };
    if (publicGet) {
      const age = snapshotAge({ps});
      if (age > DISPLAY_LIMIT_MS || age < -5000 ||
          (!displayResult?.stale && ps.poolSchedule?.roundActive && age > VERIFIED_TTL_MS)) return unavailable();
      if (displayResult?.stale && out.status === 200) {
        const flags = {degraded:true,stale:true,syncedAt:ps.syncedAt,ageSec:Math.floor(age/1000)};
        const {data} = out.body;
        if (isRoundsRead && Array.isArray(data)) {
          out.body.data = data.map(row=>({...row,chainReadStale:true,snapshotStale:true,secondsRemaining:null}));
        } else if ((isConfigRead || url.pathname === '/api/cards/supply-transparency') &&
                   data && typeof data === 'object' && !Array.isArray(data)) {
          out.body.data = {...data,...flags};
        } else return unavailable();
        Object.assign(out.body,flags);
      }
      jsonExtraHeaders['cache-control'] = 'no-store';
      if (out.status === 503) jsonExtraHeaders['retry-after'] = '2';
      if (display && isPublicReadRoute && !chainError && out.body?.ok === true) {
        // Never let a browser or downstream cache extend the 15-second live window.
        // Published plans, revisions and withdrawals carry a response-time
        // clock. Keep sharing the verified chain snapshot, not the dated JSON.
        const schedule = isConfigRead && out.body.data?.firstRound;
        const dynamic = schedule && (schedule.revision > 0 || !schedule.enabled);
        if (!dynamic && !ps.poolSchedule?.roundActive && age <= 5000) jsonExtraHeaders['cache-control'] = 'public, max-age=5, s-maxage=10, must-revalidate';
        if (displayResult?.publish) {
          const put = displayResult.publish();
          if (ctx?.waitUntil) ctx.waitUntil(put);
          else await put;
        }
      }
    }
    const responseHeaders = new Headers(corsHeaders('application/json; charset=utf-8', jsonExtraHeaders, corsOrigin));
    if (publicGet) responseHeaders.set('vary',PUBLIC_VARY);
    if (shadowReadOnly) responseHeaders.set('x-a9-public-mode', 'readonly');
    for (const cookie of out.cookies ?? []) responseHeaders.append('set-cookie', cookie);
    return new Response(JSON.stringify(out.body), { status: out.status, headers: responseHeaders });
  },

  /** Cloudflare Cron 定时巡检：同步链上最新轮次写入 D1 缓存、自动结算预言池并幂等推送战队 TG 群战报。 */
  async scheduled(_controller, env = {}, executionCtx = null) {
    if (env.A9_PUBLIC_READ_ONLY === '1') return { skipped: true, reason: 'PUBLIC_READ_ONLY' };
    // A mismatched deployment must not take a DB lease, run cleanup, or notify anyone.
    const networkError = checkDeployNetworkPair(env);
    if (networkError) throw Object.assign(new Error(networkError.code), { code: networkError.code });
    const cronNow = Math.floor(Date.now() / 1000);
    let globalLease = null;
    // D1 写入由阶段数据库校验租约，Telegram 请求发送前也检查当前租约。
    const fence = (ctx) => async () => {
      if (!ctx || typeof ctx.isActive !== 'function' || !(await ctx.isActive())) {
        const err = new Error('CRON_LEASE_REVOKED');
        err.code = 'CRON_LEASE_REVOKED';
        throw err;
      }
    };
    const runStage = (options) => runCronStage({ ...options,
      defer: typeof executionCtx?.waitUntil === 'function' ? (promise) => executionCtx.waitUntil(promise) : null });
    const runAlertStage = async (syncedRounds = [], oracleRounds = []) => runStage({
      db: env.DB, stage: 'alert_sentinel', batchLimit: 50, run: async (ctx) => {
        const db = ctx.db;
        if (env.DB) {
          await fence(ctx)();
          try {
            const broadcaster = buildBroadcaster({ ...env, DB: db }, { hasD1: Boolean(db), beforeSend: fence(ctx) });
            const alert = await runAdminAlertSentinel({ db, env, broadcaster, syncedRounds, oracleRounds,
              nowSec: Math.floor(Date.now() / 1000), obsSec: Number(env.A9_OBS_SECONDS || 43200) });
            if (alert.skipped && alert.reason === 'ADMIN_ALERT_NOT_CONFIGURED') {
              // 非敏感错误码：只记录缺失的名称，不记录值；不抛错以免阻断其它 Cron 阶段。
              console.error(`[a9mini-v15-worker] ADMIN_ALERT_NOT_CONFIGURED missing=${(alert.missing || []).join(',') || 'unknown'} — /api/admin/health alertsConfigured=false alertDeliveryDegraded=true`);
            }
            if (alert.results.some(item => item.action?.includes('send_failed') || item.action === 'receipt_pending')) throw new Error('ALERT_DELIVERY_FAILED');
          } catch (alertErr) {
            console.error('[a9mini-v15-worker] admin alert sentinel error');
            throw alertErr;
          }
        }
        return { backlog: 0 };
      },
    });
    if (env.DB) {
      try {
        globalLease = await acquireCronLease(env.DB, 'cron:global', cronNow, 300);
      } catch (error) {
        await runAlertStage();
        throw error;
      }
      if (!globalLease) return { skipped: true, reason: 'CRON_REENTRY' };
    }
    try {
    await runStage({ db: env.DB, stage: 'cleanup', batchLimit: 500, run: async (ctx) => {
      const db = ctx.db;
      const guard = fence(ctx);
      let backlog = 0;
      let failure = null;
      if (env.DB) {
        const now = Math.floor(Date.now() / 1000);
        // 每分钟有界分批（LIMIT 500）按索引清理，彻底消除 OR 全表扫描与百万行删表锁竞争。
        const CLEANUP_BATCH_LIMIT = 500;
        for (const [sql, binds] of [
          ['DELETE FROM auth_wallet_proof_payloads WHERE rowid IN (SELECT rowid FROM auth_wallet_proof_payloads WHERE expires_at <= ? LIMIT ?)', [now, CLEANUP_BATCH_LIMIT]],
          ['DELETE FROM auth_wallet_sessions WHERE rowid IN (SELECT rowid FROM auth_wallet_sessions WHERE expires_at <= ? LIMIT ?)', [now, CLEANUP_BATCH_LIMIT]],
          ['DELETE FROM auth_wallet_sessions WHERE rowid IN (SELECT rowid FROM auth_wallet_sessions WHERE revoked_at IS NOT NULL LIMIT ?)', [CLEANUP_BATCH_LIMIT]],
          ['DELETE FROM auth_ton_proof_payloads WHERE rowid IN (SELECT rowid FROM auth_ton_proof_payloads WHERE expires_at < ? LIMIT ?)', [now - 86400, CLEANUP_BATCH_LIMIT]],
          ['DELETE FROM api_idempotency_keys WHERE rowid IN (SELECT rowid FROM api_idempotency_keys WHERE expires_at < ? LIMIT ?)', [now - 86400, CLEANUP_BATCH_LIMIT]],
          ['DELETE FROM telegram_webhook_updates WHERE rowid IN (SELECT rowid FROM telegram_webhook_updates WHERE received_at < ? LIMIT ?)', [now - 7 * 86400, CLEANUP_BATCH_LIMIT]],
          ['DELETE FROM rate_limit_counters WHERE rowid IN (SELECT rowid FROM rate_limit_counters WHERE window_start < ? LIMIT ?)', [now - 86400, CLEANUP_BATCH_LIMIT]],
        ]) {
          await guard();
          try {
            const result = await db.prepare(sql).bind(...binds).run();
            if (Number(result?.meta?.changes ?? result?.changes) >= CLEANUP_BATCH_LIMIT) {
              const selection = sql.slice(sql.indexOf('SELECT rowid'), -1);
              const row = await db.prepare(`SELECT COUNT(*) AS n FROM (${selection})`)
                .bind(...binds.slice(0, -1), 501).first();
              backlog += row.n;
            }
          } catch (cleanupErr) {
            failure ??= cleanupErr;
            if (!/no such table/i.test(String(cleanupErr?.message || cleanupErr))) {
              console.error('[a9-worker] scheduled cleanup failed');
            }
          }
        }
      }
      if (failure) throw failure;
      return { backlog: Math.min(backlog, 501) };
    } });
    const candCheck = validateCandidateEnv(env);
    if (!candCheck.ok) {
      await runAlertStage();
      throw new Error(`Candidate scheduled job aborted: missing ${candCheck.missing.join(', ')}`);
    }
    await runStage({ db: env.DB, stage: 'telegram_retry', batchLimit: 50, run: async (ctx) => {
      const db = ctx.db;
      await fence(ctx)();
      await buildBroadcaster({ ...env, DB: db }, { hasD1: Boolean(db), socialStore: null, identityStore: null, beforeSend: fence(ctx) })
        .retryPendingDeliveries({ nowSec: Math.floor(Date.now() / 1000) });
      return { backlog: await queueBacklog(db, 'telegram_retry') };
    } });
    const rewardNetwork = String(env.A9_NETWORK || '').trim().toLowerCase();
    await runStage({ db: env.DB, stage: 'warmup_reward', batchLimit: 50, run: async (ctx) => {
      const db = ctx.db;
      await fence(ctx)();
      if (env.DB && ['mainnet', 'testnet'].includes(rewardNetwork)) {
        try {
          const result = await runWarmupRewardJobs({ db, network: rewardNetwork,
            cardEngine: new D1QuestCardEngine({ db }), nowSec: Math.floor(Date.now() / 1000) });
          if (result.errors) throw new Error(`WARMUP_RETRY_REQUIRED:${result.errors}`);
        } catch (error) {
          console.error('[a9-worker] warmup reward jobs failed');
          throw error;
        }
      }
      return { backlog: await queueBacklog(db, 'warmup_reward', Math.floor(Date.now() / 1000), rewardNetwork) };
    } });
    if (!env.TONCENTER_API_BASE || !env.A9_ROUND_CONTROLLER_ADDRESS) {
      await runAlertStage();
      return;
    }
    const tc = new TonCenterClient({
      protocolVersion: env.A9_PROTOCOL_VERSION,
      apiBase: env.TONCENTER_API_BASE,
      v3ApiBase: env.TONCENTER_V3_API_BASE || null,
      apiKey: env.TONCENTER_API_KEY || '',
      testnet: String(env.A9_NETWORK || '').trim().toLowerCase() === 'testnet',
    });
    const hasD1 = Boolean(env.DB);
    await runStage({ db: env.DB, stage: 'market_reconcile', batchLimit: 50, run: async (ctx) => {
      const db = ctx.db;
      let failure = null;
      // New-order switches never disable reconciliation of existing obligations.
      if (hasD1 && env.A9_TEAM_WALLET_ADDRESS && env.A9_JETTON_MASTER_ADDRESS) {
        await fence(ctx)();
        try {
          const paidCardEngine = new D1QuestCardEngine({
            db,
            teamWalletAddress: env.A9_TEAM_WALLET_ADDRESS,
            requireOnchainVerification: true,
            onchainTransferVerifier: (args) => tc.verifyA9JettonTransfers({
              ...args, jettonMasterAddress: env.A9_JETTON_MASTER_ADDRESS,
            }),
          });
          await paidCardEngine.reconcileExpiredPaidCardIntents(Math.floor(Date.now() / 1000),
            (args) => tc.verifyMarketNoPayment({ ...args, jettonMasterAddress: env.A9_JETTON_MASTER_ADDRESS }, db));
        } catch (error) {
          failure ??= error;
          console.error('[a9mini-worker] card payment reconciliation failed');
        }
      }
      // 即便二级市场关闭期间，定时任务也继续核验并释放存量过期锁单
      if (hasD1 && env.A9_TEAM_WALLET_ADDRESS && env.A9_JETTON_MASTER_ADDRESS) {
        await fence(ctx)();
        const questCards = new D1QuestCardEngine({
          db,
          teamWalletAddress: env.A9_TEAM_WALLET_ADDRESS,
          requireOnchainVerification: true,
          onchainTransferVerifier: (args) => tc.verifyA9JettonTransfers({
            ...args,
            jettonMasterAddress: env.A9_JETTON_MASTER_ADDRESS,
          }),
        });
        try {
          await questCards.reconcileExpiredMarketPayments(Math.floor(Date.now() / 1000), {
            verifyNoPayment: (args) => tc.verifyMarketNoPayment({ ...args, jettonMasterAddress: env.A9_JETTON_MASTER_ADDRESS }, db),
          });
        } catch (error) {
          failure ??= error;
          console.error('[a9mini-worker] market reconciliation failed');
        }
      }
      if (hasD1 && env.A9_ROUND_CONTROLLER_ADDRESS) {
        await fence(ctx)();
        try {
          await new D1QuestCardEngine({
            db,
            requireOnchainVerification: true,
            stakeDepositVerifier: env.A9_JETTON_MASTER_ADDRESS
              ? (intent) => tc.verifyQuestCardStake(env.A9_ROUND_CONTROLLER_ADDRESS, intent, env.A9_JETTON_MASTER_ADDRESS, db)
              : null,
          }).reconcilePreparedStakes(Math.floor(Date.now() / 1000), {
            verifyNoPayment: (args) => tc.verifyMarketNoPayment({ ...args, jettonMasterAddress: env.A9_JETTON_MASTER_ADDRESS,
              paymentRecipients: [env.A9_ROUND_CONTROLLER_ADDRESS] }, db),
          });
        } catch (error) {
          failure ??= error;
          console.error('[a9mini-worker] stake reconciliation failed');
        }
      }
      if (failure) throw failure;
      return { backlog: await queueBacklog(db, 'market_reconcile', Math.floor(Date.now() / 1000)) };
    } });
    const obsSec = Number(env.A9_OBS_SECONDS || 43200);
    const nowSec = Math.floor(Date.now() / 1000);
    await runStage({ db: env.DB, stage: 'card_rebroadcast', batchLimit: 50, run: async (ctx) => {
      const db = ctx.db;
      const identityStore = hasD1 ? new D1IdentityStore({ db }) : memIdentityStore;
      const cronQuestCardEngine = hasD1
        ? new D1QuestCardEngine({ db, teamWalletAddress: env.A9_TEAM_WALLET_ADDRESS || null })
        : memQuestCardEngine;
      const broadcaster = buildBroadcaster({ ...env, DB: db }, {
        identityStore, hasD1, beforeSend: fence(ctx),
      });
      let failure = null;
      // Continue both queues independently.
      if (hasD1) {
        await fence(ctx)();
        try {
          await retryPaidChestCardJobs({ db, questCardEngine: cronQuestCardEngine, nowSec });
        } catch (cardJobErr) {
          failure ??= cardJobErr;
          console.error('[a9mini-v15-worker] retryPaidChestCardJobs error');
        }
        await fence(ctx)();
        try {
          await retryPromoCardJobs({ db, questCardEngine: cronQuestCardEngine, identityStore, broadcaster, nowSec });
        } catch (promoJobErr) {
          failure ??= promoJobErr;
          console.error('[a9mini-v15-worker] retryPromoCardJobs error');
        }
      }
      if (failure) throw failure;
      return { backlog: await queueBacklog(db, 'card_rebroadcast') };
    } });
    let oracleSnapshot;
    const roundSync = await runStage({ db: env.DB, stage: 'round_sync', batchLimit: 12, run: async (ctx) => {
      const db = ctx.db;
      const synced = [];
      const budgetLedger = hasD1 ? new D1PromoBudgetLedger({ db }) : memBudgetLedger;
      const identityStore = hasD1 ? new D1IdentityStore({ db }) : memIdentityStore;
      const socialStore = hasD1 ? new D1SocialStore({ db }) : memSocialStore;
      const cronQuestCardEngine = hasD1
        ? new D1QuestCardEngine({ db, teamWalletAddress: env.A9_TEAM_WALLET_ADDRESS || null })
        : memQuestCardEngine;
      const predCfg = resolvePredictionConfig(env);
      const predictionEngine = hasD1
        ? new D1PredictionEngine({
            db,
            defaultPoolA9Raw: predCfg.defaultPoolA9RawStr,
            firstLossBonusRaw: predCfg.firstLossBonusRaw,
            firstLossCapRaw: predCfg.firstLossCapRaw,
            budgetLedger,
            questCardEngine: cronQuestCardEngine,
          })
        : memPredictionEngine;
      const broadcaster = buildBroadcaster({ ...env, DB: db }, { socialStore, identityStore, hasD1, beforeSend: fence(ctx) });

      const guard = fence(ctx);
      const failedRoundIds = [];
      try {
        const cacheKey = buildChainCacheKey(env);
        const cronStartGen = getChainCacheGeneration(cacheKey);
        const cronReadStartedAtMs = Date.now();
        const cronReadSequence = ++chainReadSequence;
        const jmAddr = env.A9_JETTON_MASTER_ADDRESS || null;
        const cronProto = isV174Protocol(env.A9_PROTOCOL_VERSION)
          ? resolveProtocolVersion(env.A9_PROTOCOL_VERSION, 'v17')
          : String(env.A9_PROTOCOL_VERSION || 'v17').trim().toLowerCase();
        const cronUsesSchedule = usesPoolSchedule(cronProto);
        const cronV174Reader = cronUsesSchedule
          ? (isV175Protocol(cronProto) ? createV175ChainReader : createV174ChainReader)({
              tonCenter: tc,
              network: String(env.A9_NETWORK || 'testnet').trim().toLowerCase(),
              roundController: env.A9_ROUND_CONTROLLER_ADDRESS,
              jettonMaster: jmAddr,
              teamWallet: env.A9_TEAM_WALLET_ADDRESS,
            })
          : null;
        const [protocolResult, masterResult] = await Promise.allSettled([
          cronUsesSchedule ? cronV174Reader.readProtocolAndPool({ verifyNetwork: true }) : tc.fetchProtocolState(env.A9_ROUND_CONTROLLER_ADDRESS),
          jmAddr ? tc.fetchJettonMasterState(jmAddr) : null,
        ]);
        if (protocolResult.status === 'rejected') throw protocolResult.reason;
        if (isV175Protocol(cronProto) && masterResult.status === 'rejected') throw masterResult.reason;
        const cronSnapshot = cronUsesSchedule ? protocolResult.value : null;
        if (isV175Protocol(cronProto)) oracleSnapshot = cronSnapshot;
        const ps = cronUsesSchedule
          ? {
              ...cronSnapshot.protocolState,
              protocolVersion: cronProto,
              serviceVersion: cronSnapshot.serviceVersion,
              controller: cronSnapshot.controller,
              codeHash: cronSnapshot.codeHash,
              codeVerified: cronSnapshot.codeVerified,
              poolSchedule: cronSnapshot.poolSchedule,
              rewardPoolBudget: cronSnapshot.rewardPoolBudget,
            }
          : protocolResult.value;
        const jmState = masterResult.status === 'fulfilled' ? masterResult.value : null;
        if (ps?.currentRoundId && ps.currentRoundId > 0) {
          const startId = Math.max(1, ps.currentRoundId - RECENT_CHAIN_REFRESH_WINDOW + 1);
          const candlesByRound = hasD1 && !cronUsesSchedule ? await readCandlesFromD1(db, startId) : new Map();
          const roundIds = Array.from({ length: ps.currentRoundId - startId + 1 }, (_, index) => startId + index);
          let versions = null;
          if (hasD1) {
            try {
              const rows = await db.prepare('SELECT round_id, updated_at FROM rounds_cache WHERE round_id >= ? AND round_id <= ?')
                .bind(startId, ps.currentRoundId).all();
              versions = new Map((rows?.results || []).map((row) => [Number(row.round_id), Number(row.updated_at)]));
            } catch (error) {
              console.error('[a9mini-v15-worker] cannot read round cache versions');
            }
          }
          let cacheWriteSucceeded = !hasD1 || versions !== null;
          const criticalMinId = Math.max(1, ps.currentRoundId - 1);
          const syncBatch = async (ids) => {
            if (!ids.length) return;
            const { items: rounds, errors: roundErrors } = await readRoundsInBatchesSettled(
              ids,
              async (rId) => ({
                roundId: rId,
                round: isV175Protocol(cronProto) ? cronSnapshot.controllerStorage.getRound(rId)
                  : await tc.fetchRound(env.A9_ROUND_CONTROLLER_ADDRESS, rId, cronUsesSchedule ? { strictV17: true } : undefined),
                ...(cronUsesSchedule ? { controller: ps.controller, protocolVersion: cronProto } : {}),
                candles: candlesByRound.get(rId) || [],
                chainFetchedAt: Math.floor((isV175Protocol(cronProto) ? cronSnapshot.syncedAt : Date.now()) / 1000),
                expectedUpdatedAt: versions?.get(rId) ?? null,
              }),
              {
                beforeBatch: guard,
                isFatalError: (error) => error?.code === 'CRON_LEASE_REVOKED',
              },
            );
            const syncedAtSec = Math.floor(Date.now() / 1000);
            for (const errEntry of roundErrors) {
              failedRoundIds.push(errEntry.roundId);
              console.error('[a9mini-v15-worker] scheduled round read error');
            }
            for (const item of rounds) {
              const { roundId: rId, round: rd, candles: roundCandles } = item;
              synced.push(item);
              if (rId >= Math.max(1, ps.currentRoundId - 1)) {
                if (rd.status === 2 || rd.status === 3) {
                  await guard();
                  try {
                    const stats = await predictionEngine.getRoundStats(rId);
                    if (!stats.settled) {
                      await predictionEngine.settleRoundBets(rId, rd.status === 2, Number(rd.qualifiedCandles || 0));
                    }
                  } catch (settleErr) {
                    console.error('[a9mini-v15-worker] round prediction settle error');
                  }
                }
                await guard();
                try {
                  await broadcaster.processRoundSnapshot({
                    roundId: rId,
                    round: rd,
                    candles: roundCandles,
                    nowSec: syncedAtSec,
                    observationSeconds: obsSec,
                    dmLimit: 10,
                  });
                } catch (bcErr) {
                  console.error('[a9mini-v15-worker] round broadcast error');
                }
              }
            }
            if (hasD1 && versions && rounds.length) {
              await guard();
              const written = await writeRoundsCacheToD1(db, rounds, syncedAtSec, env);
              cacheWriteSucceeded = written && cacheWriteSucceeded;
            }
          };
          await syncBatch(roundIds.filter((id) => id >= criticalMinId));
          await syncBatch(roundIds.filter((id) => id < criticalMinId));
          const readCompletedAtMs = Date.now();
          const currentRoundFailed = failedRoundIds.includes(Number(ps.currentRoundId));
          const prevRoundId = Number(ps.currentRoundId) - 1;
          const prevRoundFailed = prevRoundId >= 1 && failedRoundIds.includes(prevRoundId);
          // 当前轮或上一关键轮读取失败时保留缓存可重试状态，不把缺失关键轮的不完整快照写入内存缓存。
          if (!currentRoundFailed && !prevRoundFailed && synced.length && cacheWriteSucceeded) {
            const existingCached = memChainCacheByTarget.get(cacheKey);
            const mergedById = new Map();
            for (const entry of existingCached?.rounds || []) {
              const id = Number(entry.roundId);
              if (id > 0 && id <= Number(ps.currentRoundId)) mergedById.set(id, entry);
            }
            for (const entry of synced) mergedById.set(Number(entry.roundId), entry);
            await guard();
            commitChainCache(cacheKey, {
              expectedGeneration: cronStartGen,
              readStartedAtMs: cronReadStartedAtMs,
              readSequence: cronReadSequence,
              fetchedAtMs: isV175Protocol(cronProto) ? cronSnapshot.syncedAt : readCompletedAtMs,
              ps: {
                dataAvailable: true,
                ...ps,
                syncedAt: isV175Protocol(cronProto) ? cronSnapshot.syncedAt : readCompletedAtMs,
                adminRenounced: typeof jmState?.adminRenounced === 'boolean' ? jmState.adminRenounced : null,
              },
              rounds: Array.from(mergedById.values()).sort((a, b) => Number(a.roundId) - Number(b.roundId)),
            });
          }
        }
      } catch (e) {
        if (e?.code === 'CRON_LEASE_REVOKED') throw e;
        console.error('[a9mini-v15-worker] scheduled sync error');
        throw e;
      } finally {
        try {
          if (typeof predictionEngine.reclaimExpiredVouchers === 'function'
            && (!ctx || typeof ctx.isActive !== 'function' || await ctx.isActive())) {
            await predictionEngine.reclaimExpiredVouchers(Date.now(), { budgetLedger, limit: 50 });
          }
        } catch (reclaimErr) {
          console.error('[a9mini-v15-worker] expired voucher reclaim error');
        }
      }
      return { backlog: failedRoundIds.length, synced, failedRoundIds };
    } });
    // 告警哨兵独立阶段：任何前置阶段失败/超时都不影响它运行（fallback 传空轮次快照）。
    let oracleRounds = [];
    if (hasD1 && env.A9_ROUND_ORACLE_ENABLED === '1' && isV175Protocol(env.A9_PROTOCOL_VERSION)
        && roundSync.status === 'OK' && oracleSnapshot) {
      try {
        const stage = await runStage({ db:env.DB, stage:'round_oracle', batchLimit:2, timeoutSec:20,
          run: ctx => runRoundOracle({ db:ctx.db, env, tc, snapshot:oracleSnapshot, nowSec:Math.floor(Date.now()/1000) }) });
        oracleRounds = stage.detail?.rounds ?? [];
      } catch { console.error('ROUND_ORACLE_UNAVAILABLE'); }
    }
    await runAlertStage(roundSync.detail?.synced ?? [], oracleRounds);
    } finally {
      if (globalLease) await releaseCronLease(env.DB, globalLease, Math.floor(Date.now() / 1000));
      // Separate from alert delivery, after releasing the main cron lease.
      if (env.A9_DAILY_OPS_REPORT_ENABLED === '1' && executionCtx?.waitUntil && env.DB) {
        try {
          executionCtx.waitUntil(runDailyOpsReport({
            env, nowSec: Math.floor(Date.now() / 1000), broadcaster: buildBroadcaster(env, { hasD1: true }),
          }));
        } catch {
          console.error('OPS_DAILY_SCHEDULE_FAILED');
        }
      }
    }
  },
};

export const ADMIN_ALERT_RATE_LIMIT_SEC = 1800; // 30 minutes
export const ADMIN_ALERT_HEARTBEAT_STALE_SEC = resolveRunnerHeartbeatMaxAgeSec();

async function evaluateAdminAlertTransition({
  db,
  broadcaster,
  adminChatId,
  alertKey,
  isFiring,
  firingText,
  recoveryText,
  detail = null,
  nowSec,
  rateLimitSec = ADMIN_ALERT_RATE_LIMIT_SEC,
  dedupOnce = false,
}) {
  const detailJson = detail ? JSON.stringify(detail) : null;
  await db
    .prepare(
      `INSERT OR IGNORE INTO admin_alert_state (alert_key, status, last_sent_at, last_recovered_at, detail_json, updated_at)
       VALUES (?, 'OK', 0, 0, NULL, ?)`,
    )
    .bind(alertKey, nowSec)
    .run();

  const cur = await db
    .prepare('SELECT status, last_sent_at, last_recovered_at, detail_json, updated_at FROM admin_alert_state WHERE alert_key = ?')
    .bind(alertKey)
    .first();
  if (!cur) return { alertKey, action: 'skipped' };

  const prevStatus = String(cur.status || 'OK');
  const prevLastSentAt = Number(cur.last_sent_at || 0);
  const prevLastRecoveredAt = Number(cur.last_recovered_at || 0);
  const prevDetailJson = cur.detail_json ?? null;
  const prevUpdatedAt = Number(cur.updated_at || 0);

  if (nowSec < prevUpdatedAt) return { alertKey, action: 'concurrent_skip' };
  if (isFiring && prevLastSentAt > 0) {
    if (dedupOnce) return { alertKey, action: 'deduped' };
    if (nowSec - prevLastSentAt < rateLimitSec) return { alertKey, action: 'rate_limited' };
  }
  if (!isFiring && prevStatus !== 'FIRING') return { alertKey, action: 'ok' };

  // A claim does not advance confirmed timestamps. If the process stops or
  // the release fails, another poll can take over after the 8s send deadline.
  let previous;
  try { previous = JSON.parse(prevDetailJson); } catch { /* legacy detail */ }
  if (previous?.deliveryClaim && previous.until > nowSec) return { alertKey, action: 'concurrent_skip' };
  const prior = previous?.deliveryClaim ? previous.prior : prevDetailJson;
  const claim = JSON.stringify({ deliveryClaim: crypto.randomUUID(), until: nowSec + 30, prior });
  const changed = r => r?.success !== false && (r?.meta?.changes ?? r?.changes) === 1;
  const acquired = await db.prepare(
    `UPDATE admin_alert_state SET detail_json = ?
     WHERE alert_key = ? AND status = ? AND updated_at = ? AND detail_json IS ?
       AND last_sent_at IS ? AND last_recovered_at IS ?`,
  ).bind(claim, alertKey, prevStatus, prevUpdatedAt, prevDetailJson, cur.last_sent_at, cur.last_recovered_at).run();
  if (!changed(acquired)) return { alertKey, action: 'concurrent_skip' };

  const text = isFiring ? firingText : recoveryText;
  let result;
  try {
    result = text ? await broadcaster.sendAdminAlert({ chatId: adminChatId, text }) : { sent: !isFiring };
  } catch { result = { sent: false }; }
  const sent = result?.sent === true;
  // Only the current owner can finalize. A late failure must not undo a newer delivery.
  let applied = false;
  try {
    const update = sent
      ? db.prepare(`UPDATE admin_alert_state
          SET status = ?, last_sent_at = ?, last_recovered_at = ?, detail_json = ?, updated_at = ?
          WHERE alert_key = ? AND detail_json = ?`)
          .bind(isFiring ? 'FIRING' : 'OK', isFiring ? nowSec : prevLastSentAt,
            isFiring ? prevLastRecoveredAt : nowSec, detailJson, nowSec, alertKey, claim)
      : db.prepare('UPDATE admin_alert_state SET detail_json = ? WHERE alert_key = ? AND detail_json = ?')
          .bind(prior, alertKey, claim);
    applied = changed(await update.run());
  } catch { /* leave the claim to expire */ }
  if (!sent) {
    const action = (isFiring ? '' : 'recovery_') + (applied ? 'send_failed_rolled_back' : 'send_failed_pending');
    return { alertKey, action, error: result?.reason || 'SEND_FAILED' };
  }
  if (!applied) return { alertKey, action: 'receipt_pending' };
  return { alertKey, action: isFiring ? 'fired' : 'recovered' };
}

// Only aggregate current work. An absent/failed read must never acknowledge delivery.
export async function readPayoutHealth(db) {
  try {
    const row = await db.prepare(`SELECT COUNT(*) AS pending,
      COUNT(CASE WHEN ambiguous=1 OR last_error='BROADCAST_UNKNOWN' THEN 1 END) AS ambiguous,
      COUNT(CASE WHEN status IN ('RETRY','FAILED','NEEDS_REVIEW') OR ambiguous=1
        OR last_error='BROADCAST_UNKNOWN' THEN 1 END) AS failed,
      COUNT(CASE WHEN status='NEEDS_REVIEW' THEN 1 END) AS review
      FROM presale_payouts WHERE status IN ('PENDING','BROADCASTING','RETRY','SENT','FAILED','NEEDS_REVIEW')`).first();
    const { pending, failed, ambiguous, review } = row;
    if ([pending, failed, ambiguous, review].every(n => Number.isSafeInteger(n) && n >= 0)) {
      const reason = ambiguous ? 'BROADCAST_UNKNOWN' : review ? 'PAYOUT_NEEDS_REVIEW' : failed ? 'PAYOUT_RETRY' : null;
      return { degraded: failed > 0, pending, failed, ambiguous, reason };
    }
  } catch { /* A database failure is reported separately from a failed delivery. */ }
  return { degraded: true, pending: null, failed: null, ambiguous: null, reason: 'PAYOUT_DATA_UNAVAILABLE' };
}

function topupHint(env) {
  return `请从授权团队销售钱包 ${env.A9_TEAM_WALLET_ADDRESS || ''} 补款，备注 A9:TOPUP:YYYYMMDD:NNN。`;
}

// The private wake-up and Cron fallback share the same atomic alert claim and recovery.
async function refundFundingAlert({ db, env, inv, broadcaster, nowSec, rateLimitSec }) {
  const status = evaluateRefundReserveState(inv);
  if (status.status === 'UNKNOWN' || !Number.isSafeInteger(inv?.reserve?.pendingRefundCount)) return;
  const pending = inv.reserve.pendingRefundCount;
  return evaluateAdminAlertTransition({
    db, broadcaster, nowSec, rateLimitSec, adminChatId:env.A9_ADMIN_ALERT_TG_ID,
    alertKey:'refund_funding_required', isFiring: pending > 0 && !status.ok,
    firingText:`[A9 告警] ${pending} 笔退款待处理，热钱包缺口 ${status.shortfallNano ?? '待核实'} nanoGRAM。${topupHint(env)}如需人工原路退回，须先隔离自动退款、核对链上回执并完成复核，禁止重复退款。`,
    recoveryText:'[A9 恢复] 待退款资金缺口已解除，请核对最终退款回执。',
    detail:{ pending, shortfallNano:status.shortfallNano },
  });
}

export async function checkPendingRefundFunding(env, nowSec = Math.floor(Date.now()/1000), broadcaster) {
  if (env.A9_ENVIRONMENT !== 'production' || env.A9_NETWORK !== 'mainnet'
      || env.A9_GRAM_RESERVE_MODE !== 'gas-only' || !env.A9_ADMIN_ALERT_TG_ID) return;
  const row = await env.DB.prepare(`SELECT role,network,last_seen_at,meta_json FROM runner_heartbeats
    WHERE runner_id=? AND network='mainnet' AND role='payout_daemon'`).bind('a9-v175-prod-runner').first();
  const check = evaluateRunnerHeartbeat(row, {expectedNetwork:'mainnet', nowSec, maxAgeSec:resolveRunnerHeartbeatMaxAgeSec(env)});
  if (!check.ok && check.reason !== 'STATUS_NOT_OK') return;
  return refundFundingAlert({ db:env.DB, env, broadcaster:broadcaster ?? buildBroadcaster(env,{hasD1:true}),
    nowSec, inv:check.meta?.inventory?.presale,
    rateLimitSec:ADMIN_ALERT_RATE_LIMIT_SEC });
}

/**
 * 一人运营私人 TG 告警哨兵：
 * 独立于 A9_BROADCAST_ENABLED，仅当配置了 A9_ADMIN_ALERT_TG_ID 时激活。
 * 巡检 4 项：
 *  1) payout-daemon 心跳超时、履约降级或发货队列超时；
 *  2) presale_hot_wallet 扣预留后的可用 GRAM / A9 低于低水位（探测失败单独报「库存未知」）；
 *  3) 商城新进入 NEEDS_REVIEW 订单与 quest_card_promo_jobs 新进入 NEEDS_REVIEW 任务聚合告警；
 *  4) 当前链上仍 ACTIVE 且已过观察期末的轮次按轮去重提醒打开本地控制台扫码结算。
 */
export async function runAdminAlertSentinel({
  db,
  env = {},
  broadcaster,
  syncedRounds = [],
  oracleRounds = [],
  nowSec = Math.floor(Date.now() / 1000),
  obsSec = Number(env.A9_OBS_SECONDS || 43200),
  rateLimitSec = ADMIN_ALERT_RATE_LIMIT_SEC,
} = {}) {
  const adminChatId = String(env.A9_ADMIN_ALERT_TG_ID || '').trim();
  if (!adminChatId || !db || !broadcaster || typeof broadcaster.sendAdminAlert !== 'function') {
    // D-07：不再静默。缺失的只是“环境变量名称”（绝不回显值）；health 同时暴露
    // alertsConfigured:false / alertDeliveryDegraded:true。scheduled 会记录 ADMIN_ALERT_NOT_CONFIGURED。
    const missing = [];
    if (!adminChatId) missing.push('A9_ADMIN_ALERT_TG_ID');
    if (!String(env.A9_BOT_TOKEN || '').trim()) missing.push('A9_BOT_TOKEN');
    if (!db) missing.push('DB');
    if (!broadcaster || typeof broadcaster.sendAdminAlert !== 'function') missing.push('BROADCASTER');
    return { skipped: true, reason: 'ADMIN_ALERT_NOT_CONFIGURED', missing, results: [] };
  }
  // 缺表时静默跳过，不阻断主巡检
  try {
    await db.prepare('SELECT 1 FROM admin_alert_state LIMIT 1').first();
  } catch (e) {
    if (/no such table/i.test(String(e?.message || e))) {
      return { skipped: true, reason: 'TABLE_MISSING', results: [] };
    }
    throw e;
  }

  const results = [];
  const envTag = String(env.A9_ENVIRONMENT || env.A9_NETWORK || 'default').toUpperCase();
  const expectedNet = String(env.A9_NETWORK || '').trim().toLowerCase();

  const heartbeatLimit = resolveRunnerHeartbeatMaxAgeSec(env);
  // Inspect the indexed D1 queues even when the runner snapshot is stale.
  // Use the same creation times and default 600s budget as external uptime.
  const budget = Number(env.A9_UPTIME_MAX_QUEUE_AGE_SEC ?? 600);
  const queueLimit = Number.isSafeInteger(budget) && budget >= 0 ? budget : 600;
  let oldest = null;
  try {
    oldest = await db.prepare(`SELECT
      (SELECT MIN(created_at) FROM presale_payouts WHERE status IN ('PENDING','BROADCASTING','RETRY','SENT')) AS payout,
      (SELECT MIN(created_at) FROM presale_orders WHERE status='PAYMENT_CONFIRMED') AS confirmed`).first();
  } catch { /* report unknown below */ }
  const queueKnown = oldest && [oldest.payout, oldest.confirmed].every(ts =>
    ts === null || (Number.isSafeInteger(ts) && ts > 0 && ts <= nowSec));
  const age = ts => ts == null ? 0 : nowSec - ts;
  const payoutAge = queueKnown ? age(oldest.payout) : null;
  const confirmAge = queueKnown ? age(oldest.confirmed) : null;
  const needsLive = !queueKnown || oldest.payout != null || oldest.confirmed != null ||
    ['PRESALE_OPEN','CHEST_OPEN_ENABLED','CARD_MARKET_ENABLED','CARD_FUSE_ENABLED','CARD_OFFICIAL_CAP_ENABLED','CARD_STAKE_ENABLED']
      .some(key => env['A9_' + key] === '1');
  let live = null;
  let latest = null;
  try {
    const hbRes = await db.prepare(`SELECT role, network, last_seen_at, meta_json FROM runner_heartbeats
      WHERE role = 'payout_daemon' ORDER BY last_seen_at DESC`).all();
    for (const row of hbRes.results) {
      const check = evaluateRunnerHeartbeat(row, { expectedNetwork: expectedNet, nowSec, maxAgeSec: heartbeatLimit });
      if (check.reason === 'NETWORK_MISMATCH') continue;
      latest ??= check;
      // A dry run cannot hide a live failure. At equal timestamps the failure
      // wins, just like the daemon's own same-runner heartbeat update.
      if (!check.ok && check.reason !== 'STATUS_NOT_OK') continue;
      if (!live || check.ts > live.ts || (check.ts === live.ts && !check.ok)) live = check;
    }
  } catch { live = latest = null; }
  const selected = live ?? latest;
  const newestHbAt = selected?.ts ?? 0;
  const hbAgeSec = newestHbAt > 0 ? Math.max(0, nowSec - newestHbAt) : null;
  const hbStale = !newestHbAt || newestHbAt > nowSec || hbAgeSec > heartbeatLimit;
  const newestHbMeta = hbStale ? null : selected.meta;
  const degraded = newestHbMeta?.status !== 'ok';
  const notLive = needsLive && !live;
  const cause = hbStale ? '心跳超时或时间异常'
    : newestHbMeta?.signerReady === false ? '签名器自检失败，请检查 Acton、发货脚本及钱包地址'
    : degraded ? '发货服务降级' : '缺少可执行发货的实时心跳';
  results.push(await evaluateAdminAlertTransition({
    db, broadcaster, adminChatId,
    alertKey: 'payout_daemon_heartbeat',
    isFiring: hbStale || degraded || notLive,
    firingText: `[A9 告警][${envTag}] payout-daemon ${cause}，最近心跳距今 ${hbAgeSec ?? '未知'} 秒，有效期 ${heartbeatLimit} 秒。请核对入账扫描和发货回执。`,
    recoveryText: `[A9 恢复][${envTag}] payout-daemon 心跳已恢复正常（最新心跳距今 ${hbAgeSec ?? 0} 秒）。`,
    detail: { newestHbAt, hbAgeSec, degraded, notLive },
    nowSec, rateLimitSec,
  }));
  if (queueLimit > 0) results.push(await evaluateAdminAlertTransition({
    db, broadcaster, adminChatId,
    alertKey: 'payout_queue_age',
    isFiring: !queueKnown || Math.max(payoutAge, confirmAge) > queueLimit,
    firingText: !queueKnown
      ? `[A9 告警][${envTag}] 发货队列积压未知，请核对账本和订单时间。`
      : `[A9 告警][${envTag}] 发货等待超过 ${queueLimit} 秒。最早未完成出账已等 ${payoutAge} 秒，已收款待排队订单已等 ${confirmAge} 秒。请先核对回执，避免重复发货。`,
    recoveryText: `[A9 恢复][${envTag}] 发货队列可查询，两类任务的等待时间均在 ${queueLimit} 秒以内。`,
    detail: { payoutAge, confirmAge, queueLimit },
    nowSec, rateLimitSec,
  }));

  const payouts = await readPayoutHealth(db);
  // Queue read errors have their own alarm. Never clear a delivery alarm on an unknown result.
  if (payouts.failed !== null || queueLimit === 0) results.push(await evaluateAdminAlertTransition({
    db, broadcaster, adminChatId,
    alertKey: 'payout_delivery_failure',
    isFiring: payouts.degraded,
    firingText: `[A9 告警][${envTag}] ${payouts.reason}，出账异常 ${payouts.failed ?? '未知'} 笔，广播结果不确定 ${payouts.ambiguous ?? '未知'} 笔。请先核对链上回执，避免重复发货。`,
    recoveryText: `[A9 恢复][${envTag}] 出账异常已解除，待确认 ${payouts.pending} 笔。`,
    detail: payouts,
    nowSec, rateLimitSec,
  }));

  // 2) presale_hot_wallet 扣预留后的可用 GRAM / A9 低水位 & 探测失败「库存未知」
  const mainnet = expectedNet === 'mainnet';
  const minGramNano = BigInt(env.A9_HOT_WALLET_ALERT_GRAM_NANO
    || (mainnet ? '2000000000' : env.A9_HOT_WALLET_MIN_GRAM_NANO || '100000000'));
  const minA9Raw = BigInt(env.A9_PRESALE_ALERT_A9_RAW
    || (mainnet ? '2000000000000000' : env.A9_PRESALE_MIN_A9_RAW || '2500000000000'));
  const inv = newestHbMeta?.inventory?.presale || null;
  const gasOnly = env.A9_GRAM_RESERVE_MODE === 'gas-only';
  const probeFailed = !inv
    || (gasOnly && (!/^\d+$/.test(String(inv.gramNano)) || !/^\d+$/.test(String(inv.a9AvailableRaw ?? inv.a9Raw))))
    || inv.probeFailed === true
    || (inv.ok === false && /probe|unknown|unavailable|error|rpc/i.test(String(inv.reason || '')))
    || (inv.gramAvailableNano === undefined && inv.gramNano === undefined && inv.a9AvailableRaw === undefined && inv.a9Raw === undefined);

  results.push(await evaluateAdminAlertTransition({
    db,
    broadcaster,
    adminChatId,
    alertKey: 'presale_hot_wallet_unknown',
    isFiring: probeFailed,
    firingText: `[A9 告警][${envTag}] presale_hot_wallet 库存未知：无法读取热钱包可用 GRAM/A9 余额（${inv?.reason || '心跳缺少库存探测数据'}），请立即核查 RPC 或热钱包状态。`,
    recoveryText: `[A9 恢复][${envTag}] presale_hot_wallet 库存探测已恢复正常。`,
    detail: { reason: inv?.reason || (inv ? 'MISSING_FIELDS' : 'NO_INVENTORY_SNAPSHOT') },
    nowSec,
    rateLimitSec,
  }));

  if (!probeFailed) {
    // Gas-only monitors the actual account balance. Real refund coverage has its own alert.
    const gramAvailRaw = gasOnly ? inv.gramNano : inv.gramAvailableNano ?? inv.gramNano ?? null;
    const a9AvailRaw = inv.a9AvailableRaw ?? inv.a9Raw ?? null;
    const gramLow = gramAvailRaw !== null && /^\d+$/.test(String(gramAvailRaw)) && BigInt(gramAvailRaw) < minGramNano;
    const a9Low = a9AvailRaw !== null && /^\d+$/.test(String(a9AvailRaw)) && BigInt(a9AvailRaw) < minA9Raw;
    // An earlier A9 warning must never rate-limit a later GRAM warning.
    if (gasOnly) {
      results.push(await evaluateAdminAlertTransition({
        db, broadcaster, adminChatId, nowSec, rateLimitSec,
        alertKey:'presale_hot_wallet_gram', isFiring:gramLow,
        firingText:`[A9 告警][${envTag}] 热钱包余额 ${inv.gramNano} nanoGRAM，低于 ${minGramNano} nanoGRAM。${topupHint(env)}`,
        recoveryText:`[A9 恢复][${envTag}] 热钱包 GRAM 余额已恢复至告警线以上。`,
        detail:{ gramNano:inv.gramNano, thresholdNano:minGramNano.toString() },
      }));
    }
    const invLow = gasOnly ? a9Low : Boolean(gramLow || a9Low || inv.ok === false);
    results.push(await evaluateAdminAlertTransition({
      db,
      broadcaster,
      adminChatId,
      alertKey: 'presale_hot_wallet_inventory',
      isFiring: invLow,
      firingText: [
        `[A9 告警][${envTag}] presale_hot_wallet 可用余额低于低水位：`,
        `${gasOnly ? '链上' : '可用'} GRAM(nano): ${gramAvailRaw ?? 'N/A'}（阈值 ${minGramNano.toString()}）`,
        `可用 A9(raw): ${a9AvailRaw ?? 'N/A'}（阈值 ${minA9Raw.toString()}）`,
        inv.reason ? `原因: ${inv.reason}` : null,
      ].filter(Boolean).join('\n'),
      recoveryText: `[A9 恢复][${envTag}] presale_hot_wallet 可用 ${gasOnly ? 'A9' : 'GRAM/A9'} 库存已恢复至安全水位以上。`,
      detail: { gramAvailRaw, a9AvailRaw, gramLow, a9Low },
      nowSec,
      rateLimitSec,
    }));
  }

  // 2b) D-03/D-10 退款准备金（d03-reserve 心跳字段：refundReserveOk / refundReserveStatus /
  // refundReserveShortfallNano / reserve）。只有新版心跳提供这些字段时才判定；旧心跳缺失
  // 视为“未知”，绝不当作 0 或健康——健康页始终暴露 refundReserve.status=UNKNOWN，
  // 需要把“未知”也升级成告警时显式设置 A9_ALERT_REFUND_RESERVE_REQUIRED=1（默认不误报）。
  if (!probeFailed && !hbStale && env.A9_GRAM_RESERVE_MODE === 'gas-only') {
    const alert = await refundFundingAlert({ db, env, inv, broadcaster, nowSec, rateLimitSec });
    if (alert) results.push(alert);
  }
  const reserveState = evaluateRefundReserveState(inv);
  const reserveAlertRequired = env.A9_ALERT_REFUND_RESERVE_REQUIRED === '1';
  if (!probeFailed && (reserveState.observed || reserveAlertRequired)) {
    const reserveFiring = reserveState.observed ? reserveState.status !== 'OK' : true;
    results.push(await evaluateAdminAlertTransition({
      db,
      broadcaster,
      adminChatId,
      alertKey: 'refund_reserve',
      isFiring: reserveFiring,
      firingText: reserveState.observed
        ? `[A9 告警][${envTag}] 退款准备金${reserveState.status === 'GAS_FLOOR_LOW' ? '低于最低 gas 底线' : '不足'}（${reserveState.status}），需补足 ${reserveState.shortfallNano ?? '未知'} nanoGRAM。请暂停新增支付并核对退款义务与热钱包余额。`
        : `[A9 告警][${envTag}] 退款准备金状态未知：Runner 心跳未提供 refundReserve* 字段，无法确认退款义务是否已覆盖。请核对 Runner 版本与心跳。`,
      recoveryText: `[A9 恢复][${envTag}] 退款准备金已恢复充足（status=${reserveState.status}）。`,
      detail: {
        status: reserveState.status,
        shortfallNano: reserveState.shortfallNano,
        observed: reserveState.observed,
      },
      nowSec,
      rateLimitSec,
    }));
  }

  // 2c) 账本异常：未处置入账异常 / 出账待复核 / 订单异常。需要货真价实的异常行才报；
  // 读不到（表缺失/损坏）时不在这里误报，由既有队列告警交代“未知”。
  let ledgerCounts = null;
  try {
    const row = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM presale_inbound_txs
        WHERE decision = 'ANOMALY' AND COALESCE(anomaly_status, '') NOT IN ('CLOSED_NO_REFUND', 'REFUND_QUEUED')) AS inbound_anomaly,
      (SELECT COUNT(*) FROM presale_payouts WHERE status = 'NEEDS_REVIEW') AS payout_review,
      (SELECT COUNT(*) FROM presale_orders WHERE status IN ('PAYMENT_EXCEPTION', 'PAYOUT_NEEDS_REVIEW')) AS order_exception`).first();
    const counts = [row?.inbound_anomaly, row?.payout_review, row?.order_exception].map(Number);
    if (counts.every((n) => Number.isSafeInteger(n) && n >= 0)) {
      ledgerCounts = { inboundAnomaly: counts[0], payoutReview: counts[1], orderException: counts[2] };
    }
  } catch { ledgerCounts = null; }
  if (ledgerCounts) {
    const total = ledgerCounts.inboundAnomaly + ledgerCounts.payoutReview + ledgerCounts.orderException;
    results.push(await evaluateAdminAlertTransition({
      db,
      broadcaster,
      adminChatId,
      alertKey: 'ledger_anomaly',
      isFiring: total > 0,
      firingText: `[A9 告警][${envTag}] 账本存在未处置异常：入账异常 ${ledgerCounts.inboundAnomaly} 笔，出账待复核 ${ledgerCounts.payoutReview} 笔，订单异常 ${ledgerCounts.orderException} 笔。请先核对账本与回执，勿重复发货或退款。`,
      recoveryText: `[A9 恢复][${envTag}] 未处置账本异常已清零。`,
      detail: ledgerCounts,
      nowSec,
      rateLimitSec,
    }));
  }

  // Keep the previous alert open when a queue cannot be inspected.
  let snapshot;
  try {
    snapshot = await reviewSnapshot(db);
  } catch (error) {
    console.error('[a9-worker] review snapshot unavailable');
  }
  const { reviewOrders = [], reviewJobs = [], chestReviews = [], cardReviews = [] } = snapshot || {};
  const hasReview = !snapshot || [reviewOrders, reviewJobs, cardReviews, chestReviews].some(rows => rows.length > 0);
  results.push(await evaluateAdminAlertTransition({
    db,
    broadcaster,
    adminChatId,
    alertKey: 'needs_review_queue',
    isFiring: hasReview,
    firingText: !snapshot ? `[A9 告警][${envTag}] 复核队列读取失败，积压未知。请核对 D1。` : [
      `[A9 告警][${envTag}] 存在待人工复核异常项（NEEDS_REVIEW）：`,
      `商城待复核订单: ${reviewOrders.slice(0, 5).join(', ') || '无'}`,
      `买家发卡异常: ${chestReviews.slice(0, 5).join(', ') || '无'}`,
      `卡片订单待复核: ${cardReviews.slice(0, 5).map((r) => r.id).join(', ') || '无'}`,
      `推广发卡异常任务: ${reviewJobs.slice(0, 5).join(', ') || '无'}`,
    ].join('\n'),
    recoveryText: `[A9 恢复][${envTag}] 商城、买家发卡、推广和卡片交易 NEEDS_REVIEW / DEAD_LETTER 复核队列已全部清零。`,
    detail: { orderIds: reviewOrders, jobIds: reviewJobs, cardReviews, chestReviews, available: Boolean(snapshot) },
    nowSec,
    rateLimitSec,
  }));

  // 4) 当前链上仍 ACTIVE 且已过观察期末的轮次，按轮去重提醒打开本地控制台扫码结算
  let candidateRounds = Array.isArray(syncedRounds) && syncedRounds.length ? syncedRounds : [];
  if (!candidateRounds.length) {
    try {
      const cached = await db.prepare('SELECT round_id, status, stake_close_at FROM rounds_cache ORDER BY round_id DESC LIMIT 6').all();
      candidateRounds = (cached?.results || []).map((r) => ({
        roundId: Number(r.round_id),
        round: {
          status: STATUS_NAME_TO_CODE[String(r.status)] ?? Number(r.status || 0),
          stakeCloseAt: Number(r.stake_close_at || 0),
        },
      }));
    } catch {}
  }
  const activeDueIds = new Set();
  for (const item of candidateRounds) {
    const rId = Number(item?.roundId || 0);
    const rd = item?.round || null;
    if (!rId || !rd) continue;
    const status = Number(rd.status);
    const stakeCloseAt = Number(rd.stakeCloseAt || 0);
    const obsEnd = stakeCloseAt > 0 ? stakeCloseAt + Number(obsSec || 43200) : 0;
    const oracle = oracleRounds.find(r => r.roundId === rId);
    const monitored = oracleApplies(env, rId);
    if (monitored && obsEnd > 0 && nowSec >= obsEnd && [1,2,3].includes(status)) {
      const settled = status !== 1;
      const pending = settled ? oracle?.status !== 'VERIFIED' : oracle?.status !== 'READY';
      const controller = normalizeTonAddress(env.A9_ROUND_CONTROLLER_ADDRESS);
      results.push(await evaluateAdminAlertTransition({
        db, broadcaster, adminChatId,
        alertKey: `round_oracle:${expectedNet}:${controller}:${rId}`,
        isFiring: pending,
        firingText: settled
          ? `[A9 告警][${envTag}] 第 #${rId} 轮链上已结算，回执尚未匹配，请核对证据，勿重复提交。`
          : `[A9 告警][${envTag}] 第 #${rId} 轮行情或入金证据未就绪，请暂停结算。`,
        recoveryText: settled
          ? `[A9 恢复][${envTag}] 第 #${rId} 轮结算回执已核验。`
          : `[A9 恢复][${envTag}] 第 #${rId} 轮行情证据已齐备，可离线复算并提交多签审核。`,
        detail: { roundId:rId, settled }, nowSec, rateLimitSec,
      }));
      if (settled && pending) activeDueIds.add(rId);
    }
    if (status === 1 && obsEnd > 0 && nowSec >= obsEnd) {
      activeDueIds.add(rId);
      if (monitored && oracle?.status !== 'READY') continue;
      const advice = monitored ? '行情证据齐备，请离线复算并提交多签审核。' : '请打开本地控制台扫码执行结算。';
      results.push(await evaluateAdminAlertTransition({
        db,
        broadcaster,
        adminChatId,
        alertKey: `round_settle_due:${rId}`,
        isFiring: true,
        firingText: `[A9 提醒][${envTag}] 第 #${rId} 轮已过 12H 观察期末（obsEnd=${obsEnd}）且链上仍为 ACTIVE，${advice}`,
        recoveryText: `[A9 恢复][${envTag}] 第 #${rId} 轮已完成结算。`,
        detail: { roundId: rId, obsEnd },
        nowSec,
        rateLimitSec,
        dedupOnce: true,
      }));
    }
  }
  // 清理已结算的 round_settle_due:* 状态并发送恢复通知
  try {
    const firingDueRes = await db
      .prepare("SELECT alert_key FROM admin_alert_state WHERE alert_key LIKE 'round_settle_due:%' AND status = 'FIRING'")
      .all();
    for (const r of firingDueRes?.results || []) {
      const key = String(r.alert_key);
      const rId = Number(key.split(':')[1] || 0);
      if (rId > 0 && !activeDueIds.has(rId)) {
        const matched = candidateRounds.find((x) => Number(x.roundId) === rId);
        if (matched && Number(matched.round?.status) !== 1) {
          results.push(await evaluateAdminAlertTransition({
            db,
            broadcaster,
            adminChatId,
            alertKey: key,
            isFiring: false,
            firingText: '',
            recoveryText: `[A9 恢复][${envTag}] 第 #${rId} 轮已完成结算，状态已退出 ACTIVE。`,
            detail: { roundId: rId, status: Number(matched.round?.status) },
            nowSec,
            rateLimitSec,
          }));
        }
      }
    }
  } catch {}

  return { skipped: false, results };
}
