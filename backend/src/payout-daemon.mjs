#!/usr/bin/env node
/**
 * A9 Protocol W2 — Standalone Production Signing & Payout Daemon (Shared D1 Ledger).
 *
 * Bridges Cloudflare Worker (cf-worker.mjs writing D1) with the on-chain signing environment:
 * - Connects to the SAME persistent D1 ledger via Cloudflare D1 HTTP API (production) or a
 *   persistent local SQLite file (isolated testnet / crash-recovery drills).
 * - Drives PresalePayoutRunner (fixed chest A9, GRAM refunds and card issuance).
 * - Uses cursor-paginated TonCenter v2/v3 inbound scanning and TonCenter v3 downstream transfer verification.
 * - Dry-run by default: real execution requires `--execute` + `OPS_EXECUTE=1` + `OPS_CONFIRM=YES`
 *   (and `OPS_CONFIRM_MAINNET=YES` for mainnet).
 * - Reports liveness heartbeats to `runner_heartbeats` and optionally serves a read-only `/health` endpoint.
 */
import http from 'node:http';
import { finalizedDelivery, limitedTransport } from './finalized-delivery.mjs';
import { waitForDelivery } from './delivery-schedule.mjs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createD1HttpClient, createSqliteFileD1, isRunnerD1Client } from './d1-http-client.mjs';
import { TonCenterClient } from './toncenter.mjs';
import { D1PromoBudgetLedger } from './promo-budget.mjs';
import { D1IdentityStore } from './auth.mjs';
import { D1SocialStore, D1PresaleStore } from './d1-growth-store.mjs';
import { D1ChestEngine } from './d1-chest-store.mjs';
import { D1QuestCardEngine } from './d1-quest-card-store.mjs';
import { TelegramBroadcaster, D1BroadcastLog } from './tg-broadcaster.mjs';
import { runTestnetOrder, testnetOrderScope } from './testnet-order.mjs';
import { PresalePayoutRunner, UNKNOWN_HISTORY } from './presale-runner.mjs';
import { resolveRunnerHeartbeatMaxAgeSec } from './readiness.mjs';
import { resolveInventoryHardStop, resolvePresaleMinA9Raw } from './live-funds.mjs';
import { checkActonSigner, createActonPromoBroadcaster, createActonGramRefundBroadcaster } from './acton-broadcaster.mjs';
import { directRunnerStatements } from './direct-runner-statements.mjs';
import { addressKey, parseTonAddress, addressAliases } from './ton-address.mjs';
import { isV174Protocol } from './v15-indexer.mjs';
import { activeBoxSql, attachBoxes, ledgerObligations } from './operator-overview.mjs';
import { computeRefundReserve } from './refund-reserve.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function reserveAmount(raw) {
  // D1 stores raw units as TEXT. A malformed or rounded value is unknown, not zero.
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    throw new Error('HOT_WALLET_INVENTORY_INVALID_LEDGER_AMOUNT');
  }
  return BigInt(raw);
}
function reserveRows(result) {
  if (!Array.isArray(result?.results) || result.success === false) {
    throw new Error('HOT_WALLET_INVENTORY_LEDGER_UNAVAILABLE');
  }
  return result.results;
}

const MAX_LT = '18446744073709551615';
function validLt(value) {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)
    && (value.length < MAX_LT.length || value <= MAX_LT);
}

// SQLite 会把 '12x' 截为 12，把超范围值截为 INT64_MAX。逐笔确认能无损转回原值，
// 错误金额用 NULL 标记，再对比行数，防止 SUM 静默忽略错误记录。
const confirmedAmountSql = `CASE
  WHEN typeof(p.amount) = 'text' AND p.amount <> ''
    AND CAST(CAST(p.amount AS INTEGER) AS TEXT) = COALESCE(NULLIF(ltrim(p.amount, '0'), ''), '0')
    AND CAST(p.amount AS INTEGER) >= 0
  THEN CAST(p.amount AS INTEGER) END`;
const confirmedTotalsSql = `
  COALESCE(CAST(SUM(amount_raw) AS TEXT), '0') AS uncovered_raw,
  COUNT(*) - COUNT(amount_raw) AS invalid_amounts`;

// Canonical obligation rows (same filters as buildOperatorOverview) so the
// daemon's reserve and the operator dashboard count the exact same obligations.
const RESERVE_ORDER_ROWS_SQL = `SELECT order_id, status, inbound_tx_hash, payout_tx_hash, a9_amount_raw, refund_ton_nano, bonus_rolled, bonus_a9_raw,
  wallet_key, wallet_address, sku_id, open_mode, memo, created_at, expires_at, ton_nano, checkout_quote_json
  FROM presale_orders o WHERE status NOT IN ('COMPLETED','EXPIRED','CANCELLED','PENDING_PAYMENT','PENDING_TON')
    OR (status='COMPLETED' AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id
      AND kind='A9' AND p.status='CONFIRMED' AND p.tx_hash IS NOT NULL))`;
const RESERVE_INBOUND_ROWS_SQL = `SELECT i.tx_hash, i.order_id, i.decision, i.anomaly_status, i.value_nano, i.fee_nano, i.sender, i.memo
  FROM presale_inbound_txs i LEFT JOIN presale_orders o ON o.order_id=i.order_id AND o.inbound_tx_hash=i.tx_hash
  WHERE i.decision='REFUND' OR o.status IN ('REFUND_PENDING','REFUND_SENT','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')
    OR (i.decision='CONFIRM' AND (o.order_id IS NULL OR o.status IN ('PENDING_PAYMENT','PENDING_TON','EXPIRED','CANCELLED')))
    OR (i.decision NOT IN ('CONFIRM','REFUND','IGNORE_DUST','OTHER_FLOW')
      AND NOT (i.decision='ANOMALY' AND COALESCE(i.anomaly_status,'') IN ('CLOSED_NO_REFUND','REFUND_QUEUED')))
    OR (i.anomaly_status='REFUND_QUEUED' AND NOT EXISTS (SELECT 1 FROM presale_payouts p
      WHERE p.inbound_tx_hash=i.tx_hash AND kind='REFUND' AND p.status='CONFIRMED' AND p.tx_hash IS NOT NULL))`;
const RESERVE_PAYOUT_ROWS_SQL = `SELECT payout_id, order_id, inbound_tx_hash, kind, amount, status, ambiguous, tx_hash, recipient
  FROM presale_payouts WHERE kind='REFUND' OR status!='CONFIRMED' OR tx_hash IS NULL`;
const FATAL_OBLIGATION_CODES = new Set(['INVALID_OBLIGATION','INBOUND_BAD_AMOUNT','PAYOUT_BAD_AMOUNT','ORDER_BAD_AMOUNT']);

/**
 * 校验守护进程启动配置（fail-closed）：
 * - 仅运行宝箱商城，防止过渡配置误用历史推广热钱包；
 * - 真实执行强制校验多道确认门禁。
 */
export function validateDaemonConfig(env = {}, { executeFlag = false, db = null } = {}) {
  const network = String(env.A9_NETWORK || 'testnet').trim().toLowerCase();
  if (network !== 'testnet' && network !== 'mainnet') {
    throw new Error('Invalid A9_NETWORK');
  }
  const hasD1Http = Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_D1_DATABASE_ID && env.CLOUDFLARE_API_TOKEN);
  const hasSqlite = Boolean(env.A9_SQLITE_PATH);
  const bound = isRunnerD1Client(db);
  if (bound && (!isRunnerD1Client(db, network) || env.A9_PROTOCOL_VERSION !== 'v17.5' || hasSqlite || hasD1Http
      || Object.keys(env).some(k => /^(?:CLOUDFLARE_|CF_API_|WRANGLER_)/.test(k)))) {
    throw new Error('Private Runner ledger requires isolated v17.5 network');
  }
  if (bound && network === 'mainnet' && (env.A9_ENVIRONMENT !== 'production'
      || env.A9_RUNNER_ID !== 'a9-v175-prod-runner' || env.TONCENTER_TESTNET_API_KEY
      || env.TONCENTER_API_BASE !== 'https://toncenter.com/api/v2'
      || env.TONCENTER_V3_API_BASE !== 'https://toncenter.com/api/v3'
      || !env.A9_TEAM_WALLET_ADDRESS || !env.A9_PRESALE_SALE_WALLET_ADDRESS
      || addressKey(env.A9_TEAM_WALLET_ADDRESS) !== addressKey(env.A9_PRESALE_SALE_WALLET_ADDRESS)
      || addressKey(env.A9_TEAM_WALLET_ADDRESS) === addressKey(env.A9_PRESALE_HOT_WALLET_ADDRESS))) {
    throw new Error('Private mainnet Runner configuration mismatch');
  }
  if (!bound && !hasD1Http && !hasSqlite) {
    throw new Error('Persistent ledger required: set CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_D1_DATABASE_ID/CLOUDFLARE_API_TOKEN or A9_SQLITE_PATH');
  }
  if (!env.TONCENTER_API_BASE) {
    throw new Error('TONCENTER_API_BASE is required');
  }
  for (const name of ['TONCENTER_API_BASE', 'TONCENTER_V3_API_BASE']) {
    if (!env[name]) continue;
    let url;
    try { url = new URL(env[name]); }
    catch { throw new Error(`Invalid URL for ${name}`); }
    if (network === 'mainnet' && /testnet/i.test(url.hostname)) {
      throw new Error(`Mainnet daemon cannot use testnet.toncenter.com as ${name}`);
    }
    if (network === 'mainnet' && (url.protocol !== 'https:' || url.username || url.password)) {
      throw new Error(`${name} must be an HTTPS endpoint without credentials`);
    }
    if (network === 'testnet' && url.hostname === 'toncenter.com') {
      throw new Error(`Testnet daemon cannot use mainnet toncenter.com as ${name}`);
    }
  }

  const assertDaemonAddr = (label, raw) => {
    const parsed = parseTonAddress(raw);
    if (!parsed || parsed.workchain !== 0) {
      throw new Error(`Invalid Basechain TON address for ${label}`);
    }
    if (network === 'mainnet' && parsed.testOnly === true) {
      throw new Error(`${label} cannot use a testnet-only address on mainnet`);
    }
  };

  const promoAddr = String(env.A9_PROMO_HOT_WALLET_ADDRESS || '').trim() || null;
  const presaleAddr = String(env.A9_PRESALE_HOT_WALLET_ADDRESS || '').trim() || null;
  if (!presaleAddr) throw new Error('A9_PRESALE_HOT_WALLET_ADDRESS is required');
  assertDaemonAddr('A9_PRESALE_HOT_WALLET_ADDRESS', presaleAddr);
  if (bound && network === 'mainnet') {
    assertDaemonAddr('A9_TEAM_WALLET_ADDRESS', env.A9_TEAM_WALLET_ADDRESS);
    assertDaemonAddr('A9_PRESALE_SALE_WALLET_ADDRESS', env.A9_PRESALE_SALE_WALLET_ADDRESS);
  }
  const topupEnabled = String(env.A9_INTERNAL_TOPUP_ENABLED ?? '0').trim();
  if (!['0', '1'].includes(topupEnabled)) throw new Error('Invalid A9_INTERNAL_TOPUP_ENABLED');
  const internalTopupSenders = new Set();
  if (topupEnabled === '1') {
    for (const raw of String(env.A9_INTERNAL_TOPUP_SENDERS || '').split(',')) {
      assertDaemonAddr('A9_INTERNAL_TOPUP_SENDERS', raw);
      const key = addressKey(raw);
      if (key === addressKey(presaleAddr) || key === '0:' + '0'.repeat(64)) {
        throw new Error('Invalid A9_INTERNAL_TOPUP_SENDERS');
      }
      internalTopupSenders.add(key);
    }
  }
  if (promoAddr && presaleAddr && addressKey(promoAddr) === addressKey(presaleAddr)) {
    throw new Error('Hot wallet isolation violated: A9_PRESALE_HOT_WALLET_ADDRESS must be distinct from A9_PROMO_HOT_WALLET_ADDRESS');
  }
  const jettonMasterTrim = String(env.A9_JETTON_MASTER_ADDRESS || '').trim();
  if (jettonMasterTrim) assertDaemonAddr('A9_JETTON_MASTER_ADDRESS', jettonMasterTrim);

  const promoWalletName = String(env.A9_PROMO_HOT_WALLET_NAME || '').trim();
  const presaleWalletName = String(env.A9_PRESALE_HOT_WALLET_NAME || '').trim();

  const executeLive = Boolean(executeFlag) && env.OPS_EXECUTE === '1';
  const healthPort = Number(env.A9_DAEMON_HEALTH_PORT || 0);
  if (!Number.isSafeInteger(healthPort) || healthPort < 0 || healthPort > 65535) {
    throw new Error('A9_DAEMON_HEALTH_PORT must be an integer between 0 and 65535');
  }
  // Node schedules invalid or overflowing timer delays at 1 ms.
  const intervalMs = Number(env.A9_DAEMON_INTERVAL_MS ?? 10000);
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2147483647) {
    throw new Error('A9_DAEMON_INTERVAL_MS must be an integer between 1 and 2147483647');
  }
  const scanStartUtime = Number(env.A9_PRESALE_SCAN_START_UTIME ?? 0);
  if (!Number.isSafeInteger(scanStartUtime) || scanStartUtime < 0) {
    throw new Error('A9_PRESALE_SCAN_START_UTIME must be a non-negative epoch second');
  }
  if (executeLive) {
    if (env.OPS_CONFIRM !== 'YES') {
      throw new Error('Refusing live payout daemon without OPS_CONFIRM=YES');
    }
    if (network === 'mainnet' && env.OPS_CONFIRM_MAINNET !== 'YES') {
      throw new Error('Refusing MAINNET payout daemon without OPS_CONFIRM_MAINNET=YES');
    }
    if (network === 'mainnet') {
      if (bound && (!scanStartUtime || scanStartUtime === 1797727755 || scanStartUtime > Math.floor(Date.now()/1000))) throw Error('MAINNET_EPOCH_REQUIRED');
      if (hasSqlite || (!hasD1Http && !bound)) throw new Error('Mainnet execution requires shared D1 and forbids A9_SQLITE_PATH');
      if (String(env.A9_PROTOCOL_VERSION || '').trim().toLowerCase() !== 'v17.5') {
        throw new Error('Mainnet execution requires A9_PROTOCOL_VERSION=v17.5');
      }
      if (promoAddr || promoWalletName || presaleWalletName.toLowerCase() === 'promohotwallet') {
        throw new Error('Mainnet execution cannot use the retired promo wallet');
      }
      if (addressKey(presaleAddr) === addressKey(jettonMasterTrim)) throw new Error('Hot wallet and JettonMaster must be distinct');
    }
    if (!String(env.A9_JETTON_MASTER_ADDRESS || '').trim()) {
      throw new Error('A9_JETTON_MASTER_ADDRESS is required in live execute mode');
    }
    if (presaleAddr && !presaleWalletName) {
      throw new Error('A9_PRESALE_HOT_WALLET_NAME is required when presale hot wallet is enabled in execute mode');
    }
    if (promoWalletName && presaleWalletName && promoWalletName === presaleWalletName) {
      throw new Error('Hot wallet isolation violated: A9_PRESALE_HOT_WALLET_NAME must be distinct from A9_PROMO_HOT_WALLET_NAME');
    }
  }

  return {
    network,
    executeLive,
    scanStartUtime,
    presaleAddr,
    internalTopupSenders,
    presaleWalletName,
    jettonMasterAddress: String(env.A9_JETTON_MASTER_ADDRESS || '').trim() || null,
    protocolVersion: (() => {
      const raw = String(env.A9_PROTOCOL_VERSION ?? '').trim().toLowerCase();
      if (!raw || raw === 'v17') return 'v17';
      if (isV174Protocol(raw)) return 'v17.4-c';
      if (raw === 'v17.5') return 'v17.5';
      throw new Error('Unsupported A9_PROTOCOL_VERSION (expected "v17", "v17.4", "v17.4-c" or "v17.5")');
    })(),
    runnerId: String(env.A9_RUNNER_ID || `daemon-${network}-${process.pid}`),
    intervalMs: Math.max(2000, intervalMs),
    heartbeatMaxStaleSec: resolveRunnerHeartbeatMaxAgeSec(env),
    healthPort,
  };
}

export async function recordRunnerHeartbeat(db, { runnerId, role = 'payout_daemon', network, nowSec, meta = {} }) {
  return db
    .prepare(
      `INSERT INTO runner_heartbeats (runner_id, role, network, last_seen_at, meta_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(runner_id) DO UPDATE SET
         role = excluded.role,
         network = excluded.network,
         last_seen_at = excluded.last_seen_at,
         meta_json = excluded.meta_json
       WHERE excluded.last_seen_at > runner_heartbeats.last_seen_at
          OR (excluded.last_seen_at = runner_heartbeats.last_seen_at
              AND (json_extract(excluded.meta_json, '$.status') = 'degraded'
                OR (json_extract(excluded.meta_json, '$.executeLive') = 0
                    AND json_extract(runner_heartbeats.meta_json, '$.executeLive') = 1
                    AND json_extract(runner_heartbeats.meta_json, '$.status') = 'ok')))`,
    )
    .bind(runnerId, role, network, nowSec, JSON.stringify(meta))
    .run();
}

/** 库存回执补扫的持久化 keyset 游标：daemon 重启后从上次位置继续，绝不因新单插入而永久饥饿。 */
export async function getInventoryCursor(db, scope) {
  try {
    const row = await db.prepare('SELECT last_created_at,last_payout_id FROM hot_wallet_inventory_cursors WHERE scope = ?')
      .bind(String(scope)).first();
    return { createdAt: Number(row?.last_created_at || 0), payoutId: String(row?.last_payout_id || '') };
  } catch (e) {
    // 缺必需表（迁移 0042）必须 fail-closed：吞掉会退回全表从头扫描并误报库存充足。
    if (/no such table/i.test(String(e?.message || e))) {
      throw new Error('HOT_WALLET_INVENTORY_SCHEMA_MISSING: hot_wallet_inventory_cursors is required');
    }
    throw e;
  }
}

export async function saveInventoryCursor(db, scope, { createdAt, payoutId }) {
  const at = Number(createdAt) || 0;
  const id = String(payoutId || '');
  await db.prepare(`INSERT INTO hot_wallet_inventory_cursors(scope,last_created_at,last_payout_id,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(scope) DO UPDATE SET last_created_at=excluded.last_created_at,
      last_payout_id=excluded.last_payout_id,updated_at=excluded.updated_at`)
    .bind(String(scope), at, id, Math.floor(Date.now() / 1000)).run();
}

export const INVENTORY_SCAN_BATCH = 8;

export function createPayoutDaemon({
  db,
  env = process.env,
  executeFlag = false,
  tonCenter = null,
  deliveryConnect = null,
  presaleA9Broadcaster = null,
  presaleRefundBroadcaster = null,
  signerCheck = null,
  checkoutTerm = null,
  payoutVerifier = null,
  logger = console,
} = {}) {
  const scope = testnetOrderScope(env);
  const cfg = validateDaemonConfig(env, { executeFlag, db });
  const ledger = db || (env.A9_SQLITE_PATH
    ? createSqliteFileD1(env.A9_SQLITE_PATH)
    : createD1HttpClient({
        accountId: env.CLOUDFLARE_ACCOUNT_ID,
        databaseId: env.CLOUDFLARE_D1_DATABASE_ID,
        apiToken: env.CLOUDFLARE_API_TOKEN,
      }));

  const eventsEnabled = !scope && cfg.executeLive && cfg.protocolVersion === 'v17.5'
    && env.A9_DELIVERY_EVENTS_V2 === '1';
  const tc = tonCenter || new TonCenterClient({
    ...(eventsEnabled && {fetchImpl:limitedTransport((...args)=>globalThis.fetch(...args))}),
    protocolVersion: env.A9_PROTOCOL_VERSION,
    apiBase: env.TONCENTER_API_BASE,
    v3ApiBase: env.TONCENTER_V3_API_BASE || null,
    apiKey: env.TONCENTER_API_KEY || '',
    testnet: cfg.network === 'testnet',
  });

  const budgetLedger = new D1PromoBudgetLedger({ db: ledger });
  const identityStore = new D1IdentityStore({ db: ledger, strictAtomicRebind: true });
  const socialStore = new D1SocialStore({ db: ledger });
  const questCardEngine = new D1QuestCardEngine({
    db: ledger,
    teamWalletAddress: env.A9_TEAM_WALLET_ADDRESS || undefined,
  });
  const chestEngine = new D1ChestEngine({ db: ledger, budgetLedger, questCardEngine });
  const broadcaster = new TelegramBroadcaster({
    enabled: env.A9_BROADCAST_ENABLED === '1',
    botToken: env.A9_BOT_TOKEN || '',
    botHandle: env.A9_TG_BOT_HANDLE || 'A9_TonBot',
    publicOrigin: env.A9_PUBLIC_ORIGIN || '',
    apiOrigin: env.A9_API_ORIGIN || env.A9_PUBLIC_ORIGIN || '',
    officialChannelId: env.A9_OFFICIAL_CHANNEL_ID || '',
    whaleMinGram: env.A9_BROADCAST_WHALE_MIN_GRAM || '50',
    socialStore,
    identityStore,
    dedupLog: new D1BroadcastLog({ db: ledger }),
  });

  const presaleEngine = new D1PresaleStore({
    db: ledger,
    hotWalletAddress: cfg.presaleAddr,
    internalTopupSenders: cfg.internalTopupSenders,
    gramReserveMode: env.A9_GRAM_RESERVE_MODE,
    // D-03 owner decision: new chest-sales GRAM goes to teamWallet. The Runner's
    // inbound scan and quote verification must know the same sale wallet as the
    // Worker; presaleHotWallet stays the fulfilment/refund gas wallet.
    saleWalletAddress: String(env.A9_PRESALE_SALE_WALLET_ADDRESS || env.A9_TEAM_WALLET_ADDRESS || '').trim() || undefined,
    network: cfg.network,
    jettonMasterAddress: cfg.jettonMasterAddress,
    rateA9PerTon: BigInt(env.A9_PRESALE_RATE_A9_PER_TON || '2002'),
    minOrderTon: BigInt(env.A9_PRESALE_MIN_ORDER_TON || '5'),
    maxOrderTon: BigInt(env.A9_PRESALE_MAX_ORDER_TON || '500'),
    open: env.A9_PRESALE_OPEN === '1',
    chestRewardVersion: env.A9_CHEST_REWARD_VERSION, realmEdition: env.A9_REALM_EDITION,
    bronzeLaunchOnly: env.A9_BRONZE_LAUNCH_ONLY === '1',
    deliveryFeeNano: env.A9_PRESALE_DELIVERY_FEE_NANO || undefined,
    refundFeeNano: env.A9_PRESALE_REFUND_FEE_NANO || undefined,
    userFaultFeeNano: env.A9_PRESALE_USER_FAULT_FEE_NANO || null,
    socialStore,
    identityStore,
    chestEngine,
    questCardEngine,
    budgetLedger,
    broadcaster,
    requireRunnerLease: true,
  });

  // 新仓库协议工程根：优先 A9_PROTOCOL_ROOT，默认指向 contracts/v17.5。
  const projectRoot = env.A9_PROTOCOL_ROOT
    ? resolve(env.A9_PROTOCOL_ROOT)
    : resolve(__dirname, '../../contracts/v17.5');
  const checkSigner = presaleA9Broadcaster && presaleRefundBroadcaster ? signerCheck
    : () => checkActonSigner({ projectRoot, baseEnv: env, hotWalletName: cfg.presaleWalletName,
      expectedHotWalletAddress: cfg.presaleAddr });
  const resolvedPresaleA9Bc = presaleA9Broadcaster || (cfg.executeLive && cfg.presaleAddr
    ? createActonPromoBroadcaster({
        network: cfg.network,
        hotWalletName: cfg.presaleWalletName,
        expectedHotWalletAddress: cfg.presaleAddr,
        jettonMasterAddress: cfg.jettonMasterAddress,
        transferGasNano: env.A9_PROMO_TRANSFER_GAS_NANO || '50000000',
        projectRoot,
        baseEnv: env,
      })
    : null);

  const resolvedRefundBc = presaleRefundBroadcaster || (cfg.executeLive && cfg.presaleAddr
    ? createActonGramRefundBroadcaster({
        network: cfg.network,
        hotWalletName: cfg.presaleWalletName,
        expectedHotWalletAddress: cfg.presaleAddr,
        projectRoot,
        baseEnv: env,
      })
    : null);

  const verify = payoutVerifier || ((p, opts) => tc.verifyOutboundPayout(cfg.presaleAddr, p, { ...opts, jettonMasterAddress: cfg.jettonMasterAddress }));
  const presaleRunner = scope ? null : new PresalePayoutRunner({
    engine: presaleEngine,
    tonCenter: tc,
    a9Broadcaster: resolvedPresaleA9Bc,
    tonRefundBroadcaster: resolvedRefundBc,
    payoutVerifier: verify,
    execute: cfg.executeLive && Boolean(resolvedPresaleA9Bc),
    startUtime: cfg.scanStartUtime,
    logger,
  });

  const state = {
    startedAt: Math.floor(Date.now() / 1000),
    lastTickAt: 0,
    ticks: 0,
    lastSummary: null,
    lastError: null,
  };

  // 精确聚合解析：SQL 必须用 CAST(... AS TEXT) 返回整数字符串。
  // 若驱动先转成 Number（>2^53 末位丢失）或返回不可解析值，一律 fail-closed，
  // 绝不把准备金默认为 0 而放行新单。
  const parseExactAggregate = (agg, label) => {
    if (agg?.invalid_debits > 0) throw new Error('HOT_WALLET_INVENTORY_INVALID_DEBIT_LT');
    if (agg?.invalid_amounts > 0) throw new Error('HOT_WALLET_INVENTORY_INVALID_LEDGER_AMOUNT');
    const raw = agg?.uncovered_raw;
    if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
      throw new Error(`HOT_WALLET_INVENTORY_UNPRECISE_AGGREGATE: ${label}`);
    }
    return BigInt(raw);
  };

  async function probeHotWalletInventory(nowSec) {
    const shouldProbe = (cfg.executeLive || env.A9_CHECK_HOT_WALLET_INVENTORY === '1')
      && Boolean(cfg.jettonMasterAddress)
      && typeof tc?.fetchAccountBalanceNano === 'function'
      && (typeof tc?.fetchHotWalletInventoryState === 'function' || typeof tc?.fetchUserJettonWallet === 'function');
    if (!shouldProbe) return null;

    const minGramNano = BigInt(env.A9_HOT_WALLET_MIN_GRAM_NANO || '100000000'); // 0.10 GRAM gas floor
    // D-05: this is the Runner's executable/shippable floor (2,500 A9), NOT the
    // business stop-new-orders line. The business hard stop (A9_HARD_STOP_A9_RAW,
    // 1,000,000 A9) is enforced by the Worker's unified new-checkout gate from this
    // snapshot's a9AvailableRaw; the daemon must keep fulfilling paid orders and
    // refunds even when the hard stop is breached. We publish both values for
    // operator visibility (belowHardStop) without changing inventory.presale.ok.
    const minPresaleA9Raw = resolvePresaleMinA9Raw(env);
    const hardStop = resolveInventoryHardStop(env);
    const hardStopA9Raw = hardStop.ok ? hardStop.value : null;

    const readInventoryState = async (owner, previous) => {
      if (typeof tc.fetchHotWalletInventoryState !== 'function') {
        // 仅支持旧版余额接口时退回查询近期未确认或已确认出账（避免无边界扫描）
        const jw = await tc.fetchUserJettonWallet(cfg.jettonMasterAddress, owner);
        if (!jw?.balanceAvailable || jw.a9BalanceRaw === null) throw new Error('Hot wallet A9 balance unavailable');
        // 旧版接口无 debit 表：全部已确认 A9 出账都算未覆盖，用精确 SQL SUM 聚合，不逐行回传。
        let uncoveredLegacy = 0n;
        try {
          const agg = await ledger.prepare(
            `SELECT ${confirmedTotalsSql} FROM (
               SELECT ${confirmedAmountSql} AS amount_raw FROM presale_payouts p
               WHERE p.kind = 'A9' AND p.status = 'CONFIRMED'
             )`,
          ).first();
          uncoveredLegacy = parseExactAggregate(agg, 'legacy uncovered A9');
        } catch (dbErr) {
          if (/no such table/i.test(String(dbErr?.message || dbErr))) {
            throw new Error('HOT_WALLET_INVENTORY_SCHEMA_MISSING: presale_payouts is required');
          }
          throw dbErr;
        }
        return { a9Raw: BigInt(jw.a9BalanceRaw), uncovered: uncoveredLegacy };
      }

      const jw = await tc.fetchHotWalletInventoryState(cfg.jettonMasterAddress, owner);
      const { jettonWallet, walletLt } = jw;
      if (!validLt(walletLt)) throw new Error('HOT_WALLET_INVENTORY_INVALID_WALLET_LT');
      if (previous?.network === cfg.network && addressKey(previous.jettonMaster) === addressKey(cfg.jettonMasterAddress)
          && addressKey(previous.walletAddress) === addressKey(owner)
          && addressKey(previous.jettonWallet) === addressKey(jettonWallet) && previous.walletLt
          && (BigInt(walletLt) < BigInt(previous.walletLt)
              || (walletLt === previous.walletLt && previous.a9Raw !== jw.a9BalanceRaw))) {
        throw new Error('JettonWallet inventory state regressed or changed at the same logical time');
      }

      const scope = [cfg.network, addressKey(cfg.jettonMasterAddress), addressKey(jettonWallet)];
      // 持久化 keyset 游标：每轮只对 8 笔缺失回执发起链上查询；游标跨 daemon 重启保留，
      // 新单插入不会把旧记录永久挤出窗口（彻底移除 ORDER BY updated_at DESC LIMIT 200）。
      const cursorScope = `${cfg.network}:${addressKey(cfg.jettonMasterAddress)}:${addressKey(jettonWallet)}`;
      let cursor = await getInventoryCursor(ledger, cursorScope);
      let batch = [];
      try {
        batch = (await ledger.prepare(
          `SELECT p.payout_id, p.amount, p.tx_hash, p.created_at
             FROM presale_payouts p
             LEFT JOIN hot_wallet_payout_debits d
               ON d.network = ? AND d.jetton_master = ? AND d.jetton_wallet = ? AND d.tx_hash = p.tx_hash
            WHERE p.kind = 'A9' AND p.status = 'CONFIRMED'
              AND (p.tx_hash IS NULL OR p.tx_hash = '' OR d.debit_lt IS NULL)
              AND (p.created_at > ? OR (p.created_at = ? AND p.payout_id > ?))
            ORDER BY p.created_at ASC, p.payout_id ASC LIMIT ?`,
        ).bind(...scope, cursor.createdAt, cursor.createdAt, cursor.payoutId, INVENTORY_SCAN_BATCH).all())?.results || [];
      } catch (dbErr) {
        // 缺 presale_payouts / hot_wallet_payout_debits 等关键表时 fail-closed，绝不吞错放行。
        if (/no such table/i.test(String(dbErr?.message || dbErr))) {
          throw new Error('HOT_WALLET_INVENTORY_SCHEMA_MISSING: payout/debit tables are required');
        }
        throw dbErr;
      }
      for (const row of batch) {
        const hash = row.tx_hash;
        if (hash) {
          let debitLt;
          try {
            debitLt = await tc.fetchHotWalletPayoutDebitLt(jettonWallet, owner, hash);
          } catch (e) {
            // 链上回执查询失败：fail-closed，保留游标、不推进、不返回 ok=true 的库存快照。
            throw new Error(`HOT_WALLET_RECEIPT_QUERY_FAILED: ${e?.message || String(e)}`);
          }
          if (debitLt != null) {
            if (!validLt(debitLt)) throw new Error('HOT_WALLET_INVENTORY_INVALID_DEBIT_LT');
            await ledger.prepare(
              `INSERT OR IGNORE INTO hot_wallet_payout_debits
               (network, jetton_master, jetton_wallet, tx_hash, debit_lt) VALUES (?, ?, ?, ?, ?)`,
            ).bind(...scope, hash, debitLt).run();
          }
        }
        cursor = { createdAt: Number(row.created_at) || 0, payoutId: String(row.payout_id || '') };
        await saveInventoryCursor(ledger, cursorScope, cursor);
      }
      if (!batch.length && (cursor.createdAt || cursor.payoutId)) {
        // 一个完整周期已扫完且无新增缺失回执：回到起点继续守候，避免尾部记录永久饥饿。
        await saveInventoryCursor(ledger, cursorScope, { createdAt: 0, payoutId: '' });
      }

      // 未覆盖出账准备金：用精确 SQL 聚合（SUM）在 DB 内计算，绝不把全部 CONFIRMED 行拉回进程。
      // 覆盖判定与原逻辑一致：debit_lt 存在且 <= 当前链上 head 才算已反映在余额里。
      // 未反映在链上余额的扣账（含 tx_hash 缺失、回执未查到、debit_lt > head）全部计入准备金。
      // LT 是 uint64，超出 SQLite 有符号整数范围。与下单校验一致，先比较位数再比较字符串。
      let uncovered = 0n;
      try {
        const agg = await ledger.prepare(
          `WITH debits AS (
             SELECT ${confirmedAmountSql} AS amount_raw, d.debit_lt,
               CASE WHEN d.debit_lt IS NULL THEN 0
                    WHEN typeof(d.debit_lt) = 'text' AND d.debit_lt GLOB '[1-9]*'
                      AND d.debit_lt NOT GLOB '*[^0-9]*' AND instr(d.debit_lt, char(0)) = 0
                      AND (length(d.debit_lt) < 20 OR (length(d.debit_lt) = 20 AND d.debit_lt <= '${MAX_LT}'))
                    THEN 0 ELSE 1 END AS invalid_lt
             FROM presale_payouts p
             LEFT JOIN hot_wallet_payout_debits d
               ON d.network = ? AND d.jetton_master = ? AND d.jetton_wallet = ? AND d.tx_hash = p.tx_hash
            WHERE p.kind = 'A9' AND p.status = 'CONFIRMED'
           )
           SELECT ${confirmedTotalsSql}, SUM(invalid_lt) AS invalid_debits
           FROM debits WHERE debit_lt IS NULL OR invalid_lt = 1
             OR length(debit_lt) > length(?) OR (length(debit_lt) = length(?) AND debit_lt > ?)`,
        ).bind(...scope, walletLt, walletLt, walletLt).first();
        uncovered = parseExactAggregate(agg, 'uncovered A9 reserve');
      } catch (dbErr) {
        if (/no such table/i.test(String(dbErr?.message || dbErr))) {
          throw new Error('HOT_WALLET_INVENTORY_SCHEMA_MISSING: payout/debit tables are required');
        }
        throw dbErr;
      }
      return { a9Raw: BigInt(jw.a9BalanceRaw), jettonWallet, walletLt, uncovered };
    };

    const prevRow = await ledger.prepare('SELECT meta_json FROM runner_heartbeats WHERE runner_id = ? LIMIT 1')
      .bind(cfg.runnerId).first();
    const prevInv = prevRow?.meta_json ? JSON.parse(prevRow.meta_json)?.inventory : null;
    const stableState = (previous) => previous?.walletLt ? {
      network: previous.network,
      jettonMaster: previous.jettonMaster,
      walletAddress: previous.walletAddress,
      jettonWallet: previous.jettonWallet,
      walletLt: previous.walletLt,
      a9Raw: previous.a9Raw,
    } : {};

    const inventory = {};

    if (cfg.presaleAddr) {
      try {
        let reservedA9 = 0n;
        let reservedGram = 0n;
        try {
          // 同一条语句读取待出款和仍需预留的订单，避免订单转出款时漏算或重复计算。
          // 口径与 D1PresaleRepo._presaleOutstandingA9 和原子下单条件一致。
          const rows = reserveRows(await ledger.prepare(`
            SELECT kind, amount, '0' AS bonus
            FROM presale_payouts
            WHERE status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW')
            UNION ALL
            SELECT 'REFUND', i.value_nano, '0'
            FROM presale_inbound_txs i
            LEFT JOIN presale_orders linked ON linked.order_id=i.order_id AND linked.inbound_tx_hash=i.tx_hash
            WHERE NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.kind='REFUND' AND p.inbound_tx_hash=i.tx_hash)
              AND ((i.decision='ANOMALY' AND COALESCE(i.anomaly_status,'')!='CLOSED_NO_REFUND')
                OR (i.decision='CONFIRM' AND linked.order_id IS NULL)
                OR i.decision NOT IN ('CONFIRM','IGNORE_DUST','OTHER_FLOW','ANOMALY'))
            UNION ALL
            SELECT 'A9', o.a9_amount_raw,
                   CASE WHEN r.bonus_status = 'SETTLED' THEN r.settled_bonus_raw
                        WHEN r.bonus_status = 'RESERVED' THEN r.reserved_bonus_raw
                        WHEN o.bonus_rolled = 1 THEN o.bonus_a9_raw
                        ELSE '0' END
            FROM presale_orders o
            LEFT JOIN presale_order_reservations r ON r.order_id = o.order_id
            WHERE (
              (o.status IN ('PENDING_PAYMENT', 'PENDING_TON') AND (o.expires_at = 0 OR o.expires_at >= ?))
              OR o.status IN ('PAYMENT_CONFIRMED', 'NEEDS_REVIEW', 'PAID_A9')
            )
            AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id = o.order_id AND p.kind = 'A9')
          `).bind(nowSec).all());
          for (const r of rows) {
            const amt = reserveAmount(r.amount) + reserveAmount(r.bonus);
            if (r.kind === 'A9') reservedA9 += amt;
            else if (r.kind === 'REFUND') reservedGram += amt;
            else throw new Error('HOT_WALLET_INVENTORY_UNKNOWN_PAYOUT_KIND');
          }
        } catch (dbErr) {
          // 准备金计算依赖 presale_payouts / presale_orders / presale_order_reservations。
          // 缺表时 fail-closed，绝不把准备金当 0 放行新单。
          if (/no such table/i.test(String(dbErr?.message || dbErr))) {
            throw new Error('HOT_WALLET_INVENTORY_SCHEMA_MISSING: presale ledger tables are required');
          }
          throw dbErr;
        }
        const gramNano = await tc.fetchAccountBalanceNano(cfg.presaleAddr);
        const { a9Raw, jettonWallet, walletLt, uncovered } = await readInventoryState(cfg.presaleAddr, prevInv?.presale);
        reservedA9 += uncovered;
        // D-03 round 3: total GRAM reserve = refund principal + refund gas +
        // pending delivery gas + unconfirmed-broadcast spend + safety buffer.
        // Reuse the exact obligation ledger so daemon, overview and CLI agree.
        let obOrders, obInbound, obPayouts;
        try {
          [obOrders, obInbound, obPayouts] = await Promise.all([
            ledger.prepare(RESERVE_ORDER_ROWS_SQL).all().then(reserveRows),
            ledger.prepare(RESERVE_INBOUND_ROWS_SQL).all().then(reserveRows),
            ledger.prepare(RESERVE_PAYOUT_ROWS_SQL).all().then(reserveRows),
          ]);
        } catch (dbErr) {
          if (/no such table/i.test(String(dbErr?.message || dbErr))) {
            throw new Error('HOT_WALLET_INVENTORY_SCHEMA_MISSING: reserve obligation tables are required');
          }
          throw dbErr;
        }
        if (obOrders.some(o=>o.status==='BOX_STORED')) {
          const boxes = reserveRows(await ledger.prepare(activeBoxSql).all());
          attachBoxes(obOrders,boxes);
          for (const box of boxes) if (!box.opening_id) reservedA9 += reserveAmount(box.a9_raw);
        }
        const fatalObligations = [];
        const obligations = ledgerObligations(obOrders, obInbound, obPayouts,
          (code) => { if (FATAL_OBLIGATION_CODES.has(code)) fatalObligations.push(code); }, cfg.network);
        if (fatalObligations.length) {
          throw new Error('HOT_WALLET_INVENTORY_INVALID_LEDGER_AMOUNT');
        }
        const reserve = computeRefundReserve({ obligations, hotGramNano: gramNano, env });
        if (reserve.status === 'UNKNOWN' || reserve.requiredTotalGramNano === null) {
          throw new Error('HOT_WALLET_INVENTORY_RESERVE_UNKNOWN: ' + (reserve.reason || 'UNKNOWN'));
        }
        const requiredGramNano = BigInt(reserve.requiredTotalGramNano);
        const gramAvailableNano = gramNano > requiredGramNano ? gramNano - requiredGramNano : 0n;
        const a9AvailableRaw = a9Raw > reservedA9 ? a9Raw - reservedA9 : 0n;
        // `gateOk` already requires hotGram >= requiredTotal + minGramFloor.
        const ok = reserve.gateOk && a9AvailableRaw >= minPresaleA9Raw;
        const reason = ok ? null
          : reserve.status === 'SHORTFALL' ? 'LOW_REFUND_RESERVE'
          : reserve.status === 'GAS_FLOOR_LOW' ? 'LOW_GRAM_GAS'
          : a9AvailableRaw < minPresaleA9Raw ? 'LOW_A9_INVENTORY'
          : 'REFUND_RESERVE_UNKNOWN';
        // `reservedGramNano` now means the TOTAL required reserve; the separate
        // `refundReserveNano` stays refund principal + refund gas for dashboards.
        const reserveFields = {
          requiredGramNano: requiredGramNano.toString(),
          refundReserveOk: reserve.gateOk,
          refundReserveStatus: reserve.status,
          refundReserveCoverage: reserve.coverage,
          refundReserveRequiredNano: requiredGramNano.toString(),
          refundReserveShortfallNano: reserve.suggestedTopUpGramNano,
          refundReserveNano: reserve.refundReserveNano,
          reserve,
        };
        inventory.presale = {
          ok,
          network: cfg.network,
          jettonMaster: cfg.jettonMasterAddress,
          walletAddress: cfg.presaleAddr,
          fetchedAt: nowSec,
          ...(walletLt ? { jettonWallet, walletLt } : {}),
          gramNano: gramNano.toString(),
          gramAvailableNano: gramAvailableNano.toString(),
          a9Raw: a9Raw.toString(),
          a9AvailableRaw: a9AvailableRaw.toString(),
          reservedA9Raw: reservedA9.toString(),
          reservedGramNano: requiredGramNano.toString(),
          minPresaleA9Raw: minPresaleA9Raw.toString(),
          hardStopA9Raw: hardStopA9Raw != null ? hardStopA9Raw.toString() : null,
          belowHardStop: hardStopA9Raw != null ? a9AvailableRaw < hardStopA9Raw : null,
          ...reserveFields,
          reason,
        };
      } catch (e) {
        inventory.presale = { ...stableState(prevInv?.presale), ok: false, fetchedAt: nowSec, reason: e?.message || 'INVENTORY_PROBE_FAILED' };
      }
    }

    return inventory;
  }

  // Keep the guard until inventory, queue metrics and the heartbeat have settled.
  let running = false;
  async function runOnce(nowSec = Math.floor(Date.now() / 1000)) {
    if (running) return { skipped: true };
    running = true;
    try {
      return await runTick(nowSec);
    } catch (error) {
      // Preserve the last committed snapshot. Never publish a storage error body.
      state.lastError = 'TICK_FAILED';
      throw error;
    } finally {
      running = false;
    }
  }

  async function runTick(nowSec) {
    const startedMs = performance.now();
    const currentSec = () => nowSec + Math.floor((performance.now() - startedMs) / 1000);
    // A failed check is retried on the next tick, without claiming an order.
    const signer = cfg.executeLive && checkSigner ? await checkSigner() : null;
    if (scope) {
      if (signer && !signer.signerReady) throw new Error(signer.lastPreflightError);
      return runTestnetOrder({ engine: presaleEngine, scope, tc, verify, send: resolvedPresaleA9Bc,
        execute: cfg.executeLive, nowSec, checkInventory: async () => {
          const stock = (await probeHotWalletInventory(nowSec))?.presale;
          return stock?.ok === true && BigInt(stock.a9AvailableRaw) >= 2500000000000n
            && BigInt(stock.gramAvailableNano) >= 100000000n;
        } });
    }
    const out = { nowSec, executeLive: cfg.executeLive, presale: null, inventory: null, queue: null, errors: [] };
    let broadcastEnabled = false;
    const beforeSend = signer || (cfg.executeLive && presaleEngine.gasOnly) ? async () => {
      out.inventory = await probeHotWalletInventory(currentSec());
      const stock = out.inventory?.presale;
      // The business stop-new-orders floor must never strand already paid orders.
      const covered = stock?.ok === true || (stock?.reason === 'LOW_A9_INVENTORY'
        && stock.refundReserveOk && BigInt(stock.a9Raw) >= BigInt(stock.reservedA9Raw));
      if (!stock) out.errors.push('INVENTORY_PROBE_UNAVAILABLE');
      broadcastEnabled = (signer ? signer.signerReady : !isRunnerD1Client(ledger)) && covered;
      return broadcastEnabled;
    } : null;
    try {
      out.presale = await presaleRunner.tick(currentSec(), { beforeSend });
    } catch (e) {
      const msg = e?.message || String(e);
      out.errors.push(`presale: ${msg}`);
      logger.error('[payout-daemon] presale tick error:', msg);
    }
    const presaleErrors = out.presale?.errors?.length || (out.presale ? 0 : 1);
    if (signer && out.presale?.errors?.some(e => e.code === 'ACTON_NOT_STARTED')) {
      signer.signerReady = false;
      signer.lastPreflightError = 'ACTON_NOT_STARTED';
    }
    if (signer && !signer.signerReady) out.errors.push(signer.lastPreflightError);
    const skipped = out.presale?.skipped === true;
    if (!skipped) {
      // Reuse the pre-send snapshot on idle ticks. Refresh after changes to the ledger.
      const ps = out.presale;
      if (!out.inventory || presaleErrors || ps?.paid || ps?.retry || ps?.completed || ps?.refunded
          || ps?.queued || ps?.singleCaseRefund?.processed) {
        out.inventory = await probeHotWalletInventory(currentSec());
      }
      if (out.inventory?.presale && out.inventory.presale.ok === false) {
        out.errors.push(`presale_inventory: ${out.inventory.presale.reason}`);
      }
      if (typeof presaleEngine?.repo?.getQueueMetrics === 'function') {
        try {
          out.queue = await presaleEngine.repo.getQueueMetrics(nowSec);
        } catch (qErr) {
          out.errors.push(`queue_metrics: ${qErr?.message || String(qErr)}`);
        }
      }
    }
    const totalErrors = out.errors.length + presaleErrors;
    if (skipped) {
      state.lastError = 'TICK_SKIPPED_OR_STUCK';
      return out;
    }
    const lastError = out.presale?.errors?.some(e=>e.code===UNKNOWN_HISTORY) ? UNKNOWN_HISTORY : out.errors.length
      ? out.errors.join(' | ')
      : (totalErrors > 0 ? `runner errors (presale=${presaleErrors})` : null);

    // Timestamp actual progress after a slow send. Never keep a hung signer alive
    // with a timer or extend the heartbeat budget using an old inventory snapshot.
    const heartbeatAt = signer ? out.inventory?.presale?.fetchedAt ?? nowSec : nowSec;
    // A successful ordinary tick does not establish V3 support. A missing or
    // denied capability must never advertise readiness for a new direct payment.
    let directV3 = false;
    if (cfg.network==='mainnet' && cfg.executeLive && totalErrors===0 && out.presale
        && !out.presale.reconcileOnly && !out.presale.anomalies && !out.presale.rejected
        && out.inventory?.presale?.ok === true
        && (!isRunnerD1Client(ledger) || (signer?.signerReady && signer.walletMatched && broadcastEnabled))) {
      try {
        const cap = await ledger.prepare(directRunnerStatements.capability).first();
        directV3 = cap?.n === 5 && await presaleEngine.repo._hasTable('direct_authorizations');
      } catch { /* keep direct checkout closed, leave ordinary processing available */ }
    }
    const inventory = directV3 ? {...out.inventory, presale:{...out.inventory.presale,
      walletAddress:addressKey(out.inventory.presale.walletAddress),
      jettonMaster:addressKey(out.inventory.presale.jettonMaster)}} : out.inventory;
    // A lost checkout witness only closes new purchases. Keep ordinary health,
    // receipts and already accepted deliveries independent of this read.
    let checkoutLeaseEpoch = null;
    if (cfg.network==='mainnet' && cfg.executeLive && totalErrors===0 && checkoutTerm &&
        signer?.signerReady===true && signer.walletMatched===true && broadcastEnabled===true) {
      try { checkoutLeaseEpoch = await checkoutTerm(cfg.runnerId); }
      catch { /* fail closed for admission, never suppress a reconciliation tick */ }
    }
    const heartbeat = await recordRunnerHeartbeat(ledger, {
      runnerId: cfg.runnerId,
      role: 'payout_daemon',
      network: cfg.network,
      nowSec: heartbeatAt,
      meta: {
        status: totalErrors === 0 ? 'ok' : 'degraded',
        directSale: addressKey(presaleEngine.saleWalletAddress),
        directHot: addressKey(presaleEngine.hotWalletAddress),
        directMaster: addressKey(presaleEngine.jettonMasterAddress),
        // The Direct payment protocol and the reward format version are independent.
        blindBoxV3: true, blindBoxVaultV1: true, singularityT5: true, realmRewardsV10: true, realmRewardsV11: true, realmF40: true,
        directV3,
        ...(Number.isSafeInteger(checkoutLeaseEpoch) && checkoutLeaseEpoch>0
          ? {checkoutRunnerVersion:'a9-v175-r4-lease-v1',checkoutLeaseEpoch} : {}),
        // Preserve immutable V2 quotes. Bind each mainnet alias list to its
        // canonical first element so a changed destination cannot reuse it.
        ...(directV3 ? {
          directHotAliases:addressAliases(presaleEngine.hotWalletAddress).slice(0,3),
          directSaleAliases:addressAliases(presaleEngine.saleWalletAddress).slice(0,3),
          directMasterAliases:addressAliases(presaleEngine.jettonMasterAddress).slice(0,3),
        } : {}),
        executeLive: cfg.executeLive,
        ...(signer ? { signerReady: signer.signerReady, actonVersion: signer.actonVersion,
          walletMatched: signer.walletMatched, lastPreflightError: signer.lastPreflightError,
          broadcastEnabled: Boolean(broadcastEnabled && signer.signerReady && !presaleErrors) } : {}),
        presaleErrors,
        lastError,
        ...(out.queue ? { queue: out.queue } : {}),
        ...(inventory ? { inventory } : {}),
      },
    });
    // A tie may revoke execution, never restore it or clear a degraded observation.
    if (heartbeat?.success !== false && heartbeat?.meta?.changes === 0) {
      state.lastError = 'RUNNER_HEARTBEAT_NOT_APPLIED';
      out.errors.push(state.lastError);
      return out;
    }
    if (heartbeat?.success === false || heartbeat?.meta?.changes !== 1) {
      throw new Error('RUNNER_HEARTBEAT_NOT_APPLIED');
    }
    Object.assign(state, {
      lastTickAt: heartbeatAt, ticks: state.ticks + 1, lastSummary: out, queue: out.queue, lastError,
    });
    return out;
  }

  const deliveryEvents = eventsEnabled ? finalizedDelivery({
    network:cfg.network, engine:presaleEngine, master:cfg.jettonMasterAddress,
    client:tc, connect:deliveryConnect,
  }) : null;
  return {
    ...(deliveryEvents && {deliveryEvents}),
    config: cfg,
    ledger,
    presaleEngine,
    presaleRunner,
    state,
    runOnce,
  };
}

/**
 * 评估出账守护进程就绪度：区分进程存活（liveness）与正常履约能力（readiness）。
 * 未跑过首轮、最近 tick 报错、心跳陈旧、重入卡死或库存探测异常均返回 ready=false（HTTP 503）。
 */
export function evaluateDaemonReadiness(state, cfg = {}, nowSec = Math.floor(Date.now() / 1000)) {
  const reasons = [];
  // Slower polling cannot extend the lifetime of a committed heartbeat.
  const maxStaleSec = cfg.heartbeatMaxStaleSec ?? resolveRunnerHeartbeatMaxAgeSec();
  if (!state || Number(state.ticks || 0) <= 0 || !state.lastTickAt) {
    reasons.push('NO_TICK_COMPLETED');
  } else if (!Number.isSafeInteger(state.lastTickAt) || state.lastTickAt < 0 || state.lastTickAt > nowSec) {
    reasons.push('INVALID_TICK_TIME');
  } else if (nowSec - state.lastTickAt > maxStaleSec) {
    reasons.push('TICK_STALE');
  }
  if (state?.lastError) reasons.push('LAST_TICK_ERROR');
  if (state?.lastError === 'TICK_SKIPPED_OR_STUCK' || state?.lastSummary?.presale?.skipped === true) {
    reasons.push('TICK_SKIPPED_OR_STUCK');
  }
  if (state?.lastSummary?.inventory?.presale?.ok === false) reasons.push('INVENTORY_PROBE_FAILED');
  return {
    alive: true,
    ready: reasons.length === 0,
    reasons,
    tickAgeSec: state?.lastTickAt ? Math.max(0, nowSec - Number(state.lastTickAt)) : null,
    maxStaleSec,
  };
}

// CLI entrypoint
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const executeFlag = args.has('--execute');
  const once = args.has('--once');
  let env = process.env;
  if (args.has('--runner-env')) {
    const { readRunnerEnv } = await import('../../runner/launch-env.mjs');
    env = await readRunnerEnv(process.argv[process.argv.indexOf('--runner-env') + 1], { live: executeFlag });
  }
  const scoped = Boolean(testnetOrderScope(env));
  if (args.has('--testnet-order') !== scoped || (scoped && !once)) {
    throw new Error('Testnet order requires a matching scope, --testnet-order and --once');
  }
  const daemon = createPayoutDaemon({ env, executeFlag });

  let healthServer = null;
  if (daemon.config.healthPort > 0) {
    healthServer = http.createServer((req, res) => {
      if (req.url === '/livez') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          alive: true,
          runnerId: daemon.config.runnerId,
          network: daemon.config.network,
          executeLive: daemon.config.executeLive,
        }));
        return;
      }
      if (req.url === '/readyz' || req.url === '/health') {
        const readiness = evaluateDaemonReadiness(daemon.state, daemon.config);
        res.writeHead(readiness.ready ? 200 : 503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: readiness.ready,
          alive: readiness.alive,
          ready: readiness.ready,
          reasons: readiness.reasons,
          tickAgeSec: readiness.tickAgeSec,
          runnerId: daemon.config.runnerId,
          network: daemon.config.network,
          executeLive: daemon.config.executeLive,
          ...daemon.state,
        }));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    healthServer.listen(daemon.config.healthPort, '127.0.0.1', () => {
      console.log(`[payout-daemon] health endpoint listening on http://127.0.0.1:${daemon.config.healthPort}/health`);
    });
  }

  console.log(`[payout-daemon] started runnerId=${daemon.config.runnerId} network=${daemon.config.network} mode=${daemon.config.executeLive ? 'LIVE-EXECUTE' : 'DRY-RUN'}`);
  if (once) {
    const res = await daemon.runOnce().catch(error => {
      if (!scoped) throw error;
      process.exitCode = 1;
      return { status: 'STOPPED', reason: /^TESTNET_ORDER_[A-Z_]+$/.test(error?.code) ? error.code : 'CHECK_FAILED' };
    });
    if (scoped && daemon.config.executeLive && res.status !== 'DELIVERED') process.exitCode = 1;
    console.log(JSON.stringify(res, null, 2));
    if (healthServer) healthServer.close();
    if (typeof daemon.ledger?.close === 'function') daemon.ledger.close();
  } else {
    daemon.deliveryEvents?.start();
    const loop = async () => {
      let result;
      try {
        result = await daemon.runOnce();
      } catch (e) {
        console.error('[payout-daemon] tick error:', e?.message || e);
      }
      if (daemon.deliveryEvents) {
        await daemon.deliveryEvents.wait(daemon,result);
        return void loop();
      }
      if (daemon.config.executeLive && !scoped) {
        void waitForDelivery(daemon,result).then(loop);
      } else {
        setTimeout(loop,daemon.config.intervalMs);
      }
    };
    await loop();
  }
}
