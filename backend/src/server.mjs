#!/usr/bin/env node
// A9 Protocol v17.3 — Zero-dependency local Node HTTP API server (default 127.0.0.1:8799).
// Automatically switches to live TonCenter sync when TONCENTER_API_BASE + A9_ROUND_CONTROLLER_ADDRESS are set.
import { resolveProtocolVersion } from './v15-indexer.mjs';
import { isIsolatedFast } from './isolated-fast.mjs';
import { allowedBrowserOrigin } from './wallet-sessions.mjs';
import { MAX_BODY_BYTES } from './rate-limit.mjs';
import { createServer } from 'node:http';
import { createApiRouter, parseApiQuery } from './api.mjs';
import { PromoHotWalletEngine } from './promo-hotwallet.mjs';
import { PresaleHotWalletEngine } from './presale-hotwallet.mjs';
import { SocialStore } from './social-store.mjs';
import { PredictionEngine, ProgressionEngine } from './growth-engine.mjs';
import { ChestEngine } from './chest-engine.mjs';
import { MemoryPromoBudgetLedger } from './promo-budget.mjs';
import { resolvePredictionConfig } from './prediction-config.mjs';
import { V17RewardEngine } from './v17-rewards.mjs';
import { TonCenterClient } from './toncenter.mjs';
import { QuestCardEngine } from './quest-card-engine.mjs';
import { PresalePayoutRunner } from './presale-runner.mjs';
import { MemoryIdentityStore } from './auth.mjs';
import { TelegramBroadcaster, MemoryBroadcastLog } from './tg-broadcaster.mjs';
import { readRoundsInBatchesSettled } from './round-reads.mjs';

const port = Number(process.env.A9_PORT || 8799);
const host = process.env.A9_HOST || '127.0.0.1';

// 未配置链上数据源时默认返回空状态（dataAvailable=false），绝不伪造示例轮次、价格、质押额或人数（P0-G）。
let liveState = {
  protocolState: {
    dataAvailable: false,
    currentRoundId: null,
    successCount: null,
    poolRemainingRaw: null,
    carryRaw: null,
    teamPoolRemainingRaw: null,
    teamCarryRaw: null,
    lastSuccessAt: null,
    endAt: null,
  },
  rounds: new Map(),
};

const stateStore = {
  getTiming: () => ({
    isolatedFast: isIsolatedFast(process.env),
    observationSeconds: Number(process.env.A9_OBS_SECONDS || 43200),
    vestingSeconds: Number(process.env.A9_VESTING_SECONDS || 1209600),
    earlyWindowSeconds: Number(process.env.A9_EARLY_WINDOW_SECONDS || 21600),
  }),
  getProtocolState: () => liveState.protocolState,
  listRounds: () => Array.from(liveState.rounds.values()).sort((a, b) => a.roundId - b.roundId),
  getRound: (id) => liveState.rounds.get(Number(id)) || null,
};

const promoEngine = process.env.A9_PROMO_HOT_WALLET_ADDRESS
  ? new PromoHotWalletEngine({
      hotWalletAddress: process.env.A9_PROMO_HOT_WALLET_ADDRESS,
      userFeeNano: process.env.A9_PROMO_USER_FEE_NANO || '60000000',
      transferGasNano: process.env.A9_PROMO_TRANSFER_GAS_NANO || '50000000',
    })
  : null;

const budgetLedger = new MemoryPromoBudgetLedger();
const socialStore = new SocialStore();
// The in-memory server can issue promo cards. Paid actions require verified chain evidence.
const questCardEngine = new QuestCardEngine({
  teamWalletAddress: process.env.A9_TEAM_WALLET_ADDRESS || null,
  requireOnchainVerification: true,
});
const identityStore = new MemoryIdentityStore({
  onWalletRebound: promoEngine
    ? ({ fromWalletAddress, toWalletAddress, nowSec }) => promoEngine.mergeBalance(fromWalletAddress, toWalletAddress, nowSec)
    : null,
});
const predCfg = resolvePredictionConfig(process.env);
const predictionEngine = new PredictionEngine({
  defaultPoolA9Raw: predCfg.defaultPoolA9RawStr,
  firstLossBonusRaw: predCfg.firstLossBonusRaw,
  firstLossCapRaw: predCfg.firstLossCapRaw,
  budgetLedger,
  questCardEngine,
});
const progressionEngine = new ProgressionEngine();
const chestEngine = new ChestEngine({ budgetLedger, questCardEngine });
const v17RewardEngine = new V17RewardEngine();
const broadcaster = new TelegramBroadcaster({
  enabled: process.env.A9_BROADCAST_ENABLED === '1',
  botToken: process.env.A9_BOT_TOKEN || '',
  botHandle: process.env.A9_TG_BOT_HANDLE || 'A9_TonBot',
  publicOrigin: process.env.A9_PUBLIC_ORIGIN || '',
  apiOrigin: process.env.A9_API_ORIGIN || process.env.A9_PUBLIC_ORIGIN || '',
  officialChannelId: process.env.A9_OFFICIAL_CHANNEL_ID || '',
  whaleMinGram: process.env.A9_BROADCAST_WHALE_MIN_GRAM || '50',
  socialStore,
  identityStore,
  dedupLog: new MemoryBroadcastLog(),
});

// 兑换业务须独立配置 A9_PRESALE_HOT_WALLET_ADDRESS 且默认关闭（A9_PRESALE_OPEN=1 显式开启）。
const localChestVersion = process.env.A9_CHEST_REWARD_VERSION || 'blind-box-v3';
const presaleHotAddr = process.env.A9_PRESALE_HOT_WALLET_ADDRESS || null;
const presaleEngine = presaleHotAddr
  ? new PresaleHotWalletEngine({
      hotWalletAddress: presaleHotAddr,
      // D-03：新宝箱销售 GRAM 进 teamWallet；presaleHotWallet 只负责发货/退款 gas。
      saleWalletAddress: String(process.env.A9_PRESALE_SALE_WALLET_ADDRESS || process.env.A9_TEAM_WALLET_ADDRESS || '').trim() || undefined,
      rateA9PerTon: BigInt(process.env.A9_PRESALE_RATE_A9_PER_TON || '2002'),
      minOrderTon: BigInt(process.env.A9_PRESALE_MIN_ORDER_TON || '5'),
      maxOrderTon: BigInt(process.env.A9_PRESALE_MAX_ORDER_TON || '500'),
      open: process.env.A9_PRESALE_OPEN === '1',
      chestRewardVersion: localChestVersion, realmEdition: process.env.A9_REALM_EDITION,
      bronzeLaunchOnly: process.env.A9_BRONZE_LAUNCH_ONLY === '1',
      deliveryFeeNano: process.env.A9_PRESALE_DELIVERY_FEE_NANO || undefined,
      refundFeeNano: process.env.A9_PRESALE_REFUND_FEE_NANO || undefined,
      userFaultFeeNano: process.env.A9_PRESALE_USER_FAULT_FEE_NANO || null,
      promoEngine,
      questCardEngine,
      socialStore,
      identityStore,
      chestEngine,
      budgetLedger,
      broadcaster,
    })
  : null;

let userReader = null;
let publicKeyResolver = null;
let walletStateResolver = null;

// Optional live TonCenter chain sync and Chest Mall payout runner
if (process.env.TONCENTER_API_BASE && process.env.A9_ROUND_CONTROLLER_ADDRESS) {
  const tc = new TonCenterClient({
    protocolVersion: process.env.A9_PROTOCOL_VERSION,
    apiBase: process.env.TONCENTER_API_BASE,
    v3ApiBase: process.env.TONCENTER_V3_API_BASE || null,
    apiKey: process.env.TONCENTER_API_KEY || '',
    testnet: String(process.env.A9_NETWORK || 'testnet').trim().toLowerCase() === 'testnet',
  });
  const rcAddr = process.env.A9_ROUND_CONTROLLER_ADDRESS;
  const jmAddr = process.env.A9_JETTON_MASTER_ADDRESS || null;
  publicKeyResolver = (addr) => tc.fetchWalletPublicKey(addr);
  walletStateResolver = (addr) => tc.fetchWalletAccountState(addr);

  userReader = (wallet, rangeOpts = null) => tc.fetchUserPortfolio(wallet, {
    strictV17: resolveProtocolVersion(process.env.A9_PROTOCOL_VERSION) === 'v17',
    jettonMasterAddress: jmAddr,
    roundControllerAddress: rcAddr,
    roundIds: Array.isArray(rangeOpts?.roundIds) && rangeOpts.roundIds.length
      ? rangeOpts.roundIds
      : Array.from(liveState.rounds.keys()),
  });

  let syncInFlight = false;
  const syncChain = async () => {
    if (syncInFlight) return;
    syncInFlight = true;
    try {
      const snapshot = tc.protocolVersion === 'v17.5'
        ? await (await import('./v175/chain-reader.mjs')).createV175ChainReader({
            tonCenter: tc, network: process.env.A9_NETWORK, roundController: rcAddr, jettonMaster: jmAddr,
          }).readProtocolAndPool() : null;
      if (snapshot) await tc.fetchJettonMasterState(jmAddr);
      const ps = snapshot ? { ...snapshot.protocolState, protocolVersion: snapshot.protocolVersion,
        serviceVersion: snapshot.serviceVersion, controller: snapshot.controller, syncedAt: snapshot.syncedAt,
        poolSchedule: snapshot.poolSchedule, rewardPoolBudget: snapshot.rewardPoolBudget,
        codeHash: snapshot.codeHash, codeVerified: true } : await tc.fetchProtocolState(rcAddr);
      liveState.protocolState = { dataAvailable: true, ...ps };
      if (ps.currentRoundId > 0) {
        const startId = Math.max(1, ps.currentRoundId - 5);
        const roundIds = Array.from({ length: ps.currentRoundId - startId + 1 }, (_, index) => startId + index);
        const criticalMinId = Math.max(1, ps.currentRoundId - 1);
        for (const ids of [roundIds.filter(id => id >= criticalMinId), roundIds.filter(id => id < criticalMinId)]) {
          const { items: rounds, errors: roundErrors } = await readRoundsInBatchesSettled(ids, async (rId) => {
            const existing = liveState.rounds.get(rId);
            const nowSec = Math.floor(Date.now() / 1000);
            const age = nowSec - Number(existing?.chainFetchedAt || 0);
            // 容忍最多 5 秒时钟漂移，避免 1 秒误差穿透终结轮缓存，同时保持 60 秒有界复查。
            if (existing && [2, 3, 4].includes(Number(existing.round?.status))
                && Number(existing.chainFetchedAt) > 0 && age >= -5 && age <= 60) return existing;
            const rd = snapshot ? snapshot.controllerStorage.getRound(rId) : await tc.fetchRound(rcAddr, rId);
            return { roundId: rId, round: rd, ...(snapshot ? { controller: rcAddr, protocolVersion: snapshot.protocolVersion } : {}), candles: existing?.candles || [], chainFetchedAt: Math.floor(Date.now() / 1000) };
          });
          for (const errEntry of roundErrors) {
            console.error(
              `[a9mini-v15-worker] TonCenter round #${errEntry.roundId} sync error:`,
              errEntry.reason?.message || errEntry.reason,
            );
          }
          for (const item of rounds) {
            const { roundId: rId, round: rd, candles } = item;
            liveState.rounds.set(rId, item);
            // Auto-settle prediction pool when on-chain round reaches SUCCEEDED (2) or FAILED (3)
            if (rd.status === 2 || rd.status === 3) {
              const stats = await predictionEngine.getRoundStats(rId);
              if (!stats.settled) {
                const res = await predictionEngine.settleRoundBets(rId, rd.status === 2, Number(rd.qualifiedCandles || 0));
                console.log(`[a9mini-v15-worker] Auto-settled prediction round #${rId}: winSide=${res.winSide}, winners=${res.winnersCount}`);
              }
            }
            await broadcaster.processRoundSnapshot({
              roundId: rId,
              round: rd,
              candles,
              observationSeconds: stateStore.getTiming().observationSeconds,
            });
          }
        }
      }
    } catch (e) {
      console.error('[a9mini-v15-worker] TonCenter sync error:', e.message);
    } finally {
      syncInFlight = false;
    }
  };
  syncChain();
  setInterval(syncChain, Number(process.env.A9_SYNC_INTERVAL_MS || 10000));

  const executeLive = process.env.OPS_EXECUTE === '1';
  if (presaleEngine) {
    // 预售发币热钱包严禁静默复用推广热钱包：必须显式配置独立的 A9_PRESALE_HOT_WALLET_NAME
    let presaleBroadcaster = null;
    const promoWalletName = process.env.A9_PROMO_HOT_WALLET_NAME || 'promoHotWallet';
    const presaleWalletName = String(process.env.A9_PRESALE_HOT_WALLET_NAME || '').trim();
    if (executeLive && jmAddr && presaleWalletName && presaleWalletName !== promoWalletName) {
      const { createActonPromoBroadcaster } = await import('./acton-broadcaster.mjs');
      presaleBroadcaster = createActonPromoBroadcaster({
        network: process.env.A9_NETWORK || 'testnet',
        hotWalletName: presaleWalletName,
        expectedHotWalletAddress: presaleHotAddr,
        jettonMasterAddress: jmAddr,
        transferGasNano: process.env.A9_PROMO_TRANSFER_GAS_NANO || '50000000',
      });
    } else if (executeLive && presaleWalletName === promoWalletName) {
      console.error('[presale-runner] refused to start live broadcast: A9_PRESALE_HOT_WALLET_NAME must be distinct from A9_PROMO_HOT_WALLET_NAME');
    }
    const presaleRunner = new PresalePayoutRunner({
      engine: presaleEngine,
      tonCenter: tc,
      a9Broadcaster: presaleBroadcaster,
      // No on-chain payout verifier is wired yet: broadcast payouts stay PAYOUT_SENT (never
      // auto-COMPLETED) and any uncertain attempt goes to NEEDS_REVIEW instead of re-sending.
      payoutVerifier: null,
      promoEngine,
      execute: executeLive && Boolean(presaleBroadcaster),
    });
    setInterval(() => presaleRunner.tick().catch((e) => console.error('[presale-runner] error:', e.message)), 10000);
  }
}

const router = createApiRouter({
  env: { ...process.env, A9_CHEST_REWARD_VERSION: localChestVersion },
  stateStore, promoEngine, presaleEngine, socialStore, predictionEngine, progressionEngine, chestEngine, budgetLedger, questCardEngine, v17RewardEngine, userReader, identityStore, publicKeyResolver, walletStateResolver, broadcaster });

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${host}:${port}`);
  const browserOrigin = allowedBrowserOrigin(req.headers.origin, process.env);
  const cors = {
    vary: 'Origin',
    ...(browserOrigin ? { 'access-control-allow-origin': browserOrigin, 'access-control-allow-credentials': 'true' } : {}),
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...cors,
      'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization, x-a9-admin-token, x-telegram-init-data, x-idempotency-key',
    });
    res.end();
    return;
  }
  if (!['GET', 'HEAD'].includes(req.method) && url.pathname.startsWith('/api/') &&
      !url.pathname.startsWith('/api/admin/') && url.pathname !== '/api/telegram/webhook' && !browserOrigin) {
    res.writeHead(403, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: { code: 'ORIGIN_FORBIDDEN', message: 'request origin is not allowed' } }));
    return;
  }
  let body = null;
  if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      res.writeHead(413, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'request body exceeds the size limit' } }));
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    for await (const ch of req) {
      size += ch.length;
      if (size > MAX_BODY_BYTES) { tooLarge = true; break; }
      chunks.push(ch);
    }
    if (tooLarge) {
      res.writeHead(413, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'request body exceeds the size limit' } }));
      return;
    }
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
  }
  const query = parseApiQuery(url);
  const out = await router({ method: req.method, pathname: url.pathname, query, body, headers: req.headers, origin: url.origin });
  const headers = {
    'content-type': out.contentType || 'application/json; charset=utf-8',
    ...cors,
    'cache-control': 'no-store',
    ...(out.cookies?.length ? { 'set-cookie': out.cookies } : {}),
  };
  if (out.contentType?.startsWith('image/')) {
    headers['cache-control'] = 'public, max-age=60';
  }
  res.writeHead(out.status, headers);
  if (out.rawBody !== undefined) {
    res.end(out.rawBody instanceof Uint8Array ? Buffer.from(out.rawBody) : out.rawBody);
  } else {
    res.end(JSON.stringify(out.body));
  }
});

server.listen(port, host, () => {
  console.log(`[a9mini-v15-worker] listening on http://${host}:${port}`);
});
