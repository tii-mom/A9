import {protectedProbe,paymentPage,blockedQuote} from './continuity.mjs';
import {poolRead,poolOrder,sampleLots} from './finite-pool.mjs';
import {extra as poolDDL,changed} from './v175/pool-schema.mjs';
const poolGuards=JSON.stringify(Object.fromEntries(Object.entries({...poolDDL,...changed}).filter(([name,sql])=>name!=='direct_blind_rewards'&&/^CREATE (TRIGGER|VIEW)/.test(sql))));
import {POOL_SKUS} from './paid-chest-rewards.mjs';
import { aggregateBoxes, openingGuard, completeOpening, isOpening } from './blind-vault.mjs';
import { matchesWallet, walletForms } from './wallet-lookup.mjs';
import { bindSql } from './d1-statement.mjs';
import { blindBoxHeartbeatSql, blindBoxRunnerSql, ordinaryCheckoutConflict } from './ordinary-checkout-guard.mjs';
import { directRunnerStatements } from './direct-runner-statements.mjs';
import { directManifest, directSchemaCheck, realmGuards } from './v175/realm-revision.mjs';
// A9 Protocol v17.3 — D1 / SQLite 预售商城与出账原子仓储（从 d1-growth-store.mjs 拆分）。
import { PresaleError, fullChainHash, inboundHashKeys, RESERVING_STATUSES, MAX_UNPAID_ORDERS_PER_WALLET, validA9Receipt, DELIVERY_GAS_FEE_NANO, REFUND_GAS_FEE_NANO, JETTON_TRANSFER_GAS_NANO, DEFAULT_REFUND_RESERVE_BUFFER_NANO, DEFAULT_MIN_GRAM_FLOOR_NANO, LATE_PAYMENT_RESERVE_GRACE_SEC } from './presale-hotwallet.mjs';
import { addressKey, addressAliases } from './ton-address.mjs';
import { readCheckoutQuote, chestRewardVersion } from './presale-checkout-quote.mjs';
import { maximumChestCardRequirements } from './chest-card-inventory.mjs';
import {readDraw,pinDraw,pinPoolDraw} from './inventory-seal.mjs';
import {inventoryScans} from './inventory-scan.mjs';
import {allocate,hasAllocatedOrder} from './inventory.mjs';
import { seasonHold } from './d1-season.mjs';
import { buildSupplyReserveStatements } from './d1-card-supply-reservations.mjs';
import { sealedReward, hasRewardIds, REALM_S53_SKUS, REALM_V10_SKUS, SINGULARITY_SKU, BLIND_CHEST_VERSION, blindChestSpec, blindRewardForBonus } from './paid-chest-rewards.mjs';
import { PROMO_BUDGET_BUCKETS } from './promo-budget.mjs';

// Keep the initial maximum as audit evidence. A paid order holds only its
// winning rows while awaiting delivery. The separate :ref hold is untouched.
function settleBlindCardHolds(db, order, reward, nowSec) {
  const maximum = maximumChestCardRequirements(order.skuId, BLIND_CHEST_VERSION, readCheckoutQuote(order)?.quantity);
  const pools = Object.entries(maximum).filter(([, n]) => n > 0);
  const original = JSON.stringify(Object.fromEntries(pools));
  const awards = JSON.stringify(Object.fromEntries(reward.cards.map(({tier,count}) => [tier,count])));
  const quantity = "COALESCE(json_extract(?, '$.' || substr(pool_key,1,2)),0)";
  return [
    db.prepare(`UPDATE quest_card_supply_reservations
        SET reserved_count=${quantity}, status=CASE WHEN ${quantity}>0 THEN 'RESERVED' ELSE 'RELEASED' END, updated_at=?
        WHERE batch_id='batch_1' AND owner_type='CHEST' AND owner_ref=? AND status='RESERVED'
          AND pool_key=substr(pool_key,1,2)||'_TRADABLE'
          AND initial_count=json_extract(?, '$.' || substr(pool_key,1,2)) AND reserved_count=initial_count
          AND changes()=1`).bind(awards,awards,nowSec,order.orderId,original),
    // Missing or previously consumed holds must roll the whole draw back.
    db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
        VALUES (?,NULL,CASE WHEN changes()=? THEN 'SUPPLY_SETTLE' ELSE NULL END,NULL,?,?)`)
      .bind('qce_blind_'+order.orderId,pools.length,JSON.stringify({
        orderId:order.orderId, skuId:order.skuId, a9Raw:reward.a9Raw, cards:reward.cards,
      }),nowSec),
  ];
}

// ---------------------------------------------------------------------------
// 3. D1 presale repository (presale_orders + presale_inbound_txs + presale_payouts +
//    presale_referral_credits). Same contract as MemoryPresaleRepo in presale-hotwallet.mjs.
//    Atomicity: capacity check + insert is ONE statement; multi-row transitions use db.batch()
//    (D1 runs a batch as a single transaction and rolls back on any failure).
// ---------------------------------------------------------------------------
const RESERVING_SQL = `(status IN (${RESERVING_STATUSES.map((s) => `'${s}'`).join(', ')}) OR (status = 'PENDING_PAYMENT' AND expires_at >= ?))`;

function unpaidEvidence(o, direct, mode = '') {
  const absent = (table, column, index, key) => `NOT EXISTS (SELECT 1 FROM ${table}
    ${mode === 'indexed' ? 'INDEXED BY idx_vault_' + index : ''}
    ${mode === 'empty' ? '' : 'WHERE ' + column + '=' + o + '.' + key})`;
  return `${o}.inbound_tx_hash IS NULL AND ${o}.payout_tx_hash IS NULL
    AND ${o}.refund_ton_nano='0' AND ${o}.last_error IS NULL
    AND NOT EXISTS (SELECT 1 FROM wallet_payment_intents WHERE intent_id='web17-pay:'||${o}.order_id)
    ${direct ? `AND ${o}.direct_cancelled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM direct_authorizations WHERE order_id=${o}.order_id)` : ''}
    AND ${absent('presale_inbound_txs','order_id','inbound_order','order_id')}
    AND ${absent('presale_inbound_txs','memo','inbound_memo','memo')}
    AND ${absent('presale_payouts','order_id','payout_order','order_id')}`;
}

const noUnresolvedInbound = order => `NOT EXISTS (
  SELECT 1 FROM presale_inbound_txs i
   WHERE i.decision='ANOMALY' AND i.anomaly_status='OPEN'
     AND (i.order_id=${order}.order_id OR i.memo=${order}.memo))`;

// Keep the same liability in the diagnostic and atomic checkout paths. Expiry
// alone cannot release an explicit reservation while a wallet scan is behind.
function unpaidGramSql(hasReservations) {
  return `(o.status IN ('PENDING_PAYMENT','PENDING_TON','EXPIRED','CANCELLED')
    AND (o.expires_at = 0 OR o.expires_at + CAST(? AS INTEGER) >= ? OR o.inbound_tx_hash IS NOT NULL
      ${hasReservations ? `OR EXISTS (SELECT 1 FROM presale_gram_reservations g
        WHERE g.order_id=o.order_id AND g.status='RESERVED')` : ''}))`;
}

// Derive only canonical mainnet forms of the observed account. A test-only
// tag, arbitrary caller spelling or differently cased Base64 is never included.
function paymentAddresses(raw) {
  if (typeof raw !== 'string' || !/^0:[0-9a-f]{64}$/.test(raw)) return [];
  const friendly = addressAliases(raw).slice(1,3);
  return [raw, ...new Set(friendly.flatMap(s => [s,s.replace(/-/g,'+').replace(/_/g,'/')]))];
}

// Use the primary key for Base64 and narrow the mixed-case legacy hex
// lookup to indexed prefixes. Do not apply NOCASE to a Base64 key.
function inboundMatch(hash, mode = 'inbound') {
  const { exact, hex } = inboundHashKeys(hash);
  const column = mode === 'inbound' ? 'tx_hash' : 'inbound_tx_hash';
  const exactMatch = `${column} IN (${exact.map(() => '?').join(',')})`;
  const keys = [...exact];
  let sql = exactMatch;
  if (hex.length) {
    const prefix = hex[0].slice(0, 2);
    const cases = c => [...new Set([c, c.toUpperCase()])];
    const prefixes = ['0x', '0X', ...cases(prefix[0]).flatMap(a => cases(prefix[1]).map(b => a + b))];
    // Drive indexed range lookups from the short prefix list. A bound GLOB
    // may scan the whole ledger. json_each bounds the D1 parameter count even
    // for historical keys missing up to 63 leading zeroes.
    const ranges = prefixes.map(() => `(${column} >= ? AND ${column} < ? AND lower(${column}) IN (SELECT value FROM json_each(?)))`);
    sql += ' OR ' + ranges.join(' OR ');
    for (const start of prefixes) keys.push(start, start + '~', JSON.stringify(hex));
  }
  return { sql, keys };
}

const ORDER_COLS = {
  status: 'status',
  inboundTxHash: 'inbound_tx_hash',
  payoutTxHash: 'payout_tx_hash',
  refundTonNano: 'refund_ton_nano',
  refundReason: 'refund_reason',
  lastError: 'last_error',
  bonusA9Raw: 'bonus_a9_raw',
  bonusRolled: 'bonus_rolled',
  updatedAt: 'updated_at',
};
const PAYOUT_COLS = {
  status: 'status',
  queryId: 'query_id',
  txHash: 'tx_hash',
  attempts: 'attempts',
  ambiguous: 'ambiguous',
  lastError: 'last_error',
  updatedAt: 'updated_at',
};

function sqlValue(v) {
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v === undefined ? null : v;
}

function buildSet(patch, cols) {
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(patch || {})) {
    if (!cols[k]) throw new Error(`unknown patch field ${k}`);
    sets.push(`${cols[k]} = ?`);
    vals.push(sqlValue(v));
  }
  return { sql: sets.join(', '), vals };
}

// Filter only ordinary decimal rows in chest history. Forward malformed amounts
// to the existing BigInt checks, even when a NUL would truncate SQLite GLOB.
const amounts = '(ton_nano || a9_amount_raw || bonus_a9_raw || refund_ton_nano)';
export const CHECK_CHEST_AMOUNTS_SQL = `${amounts} GLOB '*[^0-9]*' OR instr(${amounts}, char(0)) > 0`;

function rowToOrder(r) {
  if (!r) return null;
  return {
    orderId: r.order_id,
    direct: r.direct_entry === 1,
    ...(r.direct_entry !== undefined ? { hasDirectGuards: true } : {}),
    walletAddress: r.wallet_address,
    walletKey: r.wallet_key || addressKey(r.wallet_address),
    tgUserId: r.tg_user_id || null,
    referrerId: r.referrer_id || null,
    skuId: r.sku_id || null,
    openedCount: r.opened_count ?? 0,
    cardDeliveryStatus: r.card_delivery_status || null,
    issuedCards: JSON.parse(r.issued_cards || '[]'),
    openMode: r.open_mode || 'INSTANT',
    tonNano: BigInt(r.ton_nano || '0'),
    checkoutQuoteJson: r.checkout_quote_json ?? null,
    a9AmountRaw: BigInt(r.a9_amount_raw || '0'),
    bonusA9Raw: BigInt(r.bonus_a9_raw || '0'),
    bonusRolled: Number(r.bonus_rolled || 0) === 1,
    memo: r.memo,
    status: r.status,
    inboundTxHash: r.inbound_tx_hash || null,
    payoutTxHash: r.payout_tx_hash || null,
    refundTonNano: BigInt(r.refund_ton_nano || '0'),
    refundReason: r.refund_reason || null,
    lastError: r.last_error || null,
    expiresAt: Number(r.expires_at || 0),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function rowToPayout(r) {
  if (!r) return null;
  return {
    payoutId: r.payout_id,
    orderId: r.order_id || null,
    inboundTxHash: r.inbound_tx_hash || null,
    kind: r.kind,
    recipient: r.recipient,
    amount: String(r.amount),
    queryId: String(r.query_id),
    status: r.status,
    attempts: Number(r.attempts || 0),
    ambiguous: Number(r.ambiguous || 0) === 1,
    txHash: r.tx_hash || null,
    lastError: r.last_error || null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function rowToInbound(r) {
  if (!r) return null;
  return {
    txHash: r.tx_hash,
    orderId: r.order_id || null,
    sender: r.sender || null,
    toAddress: r.to_address || null,
    valueNano: String(r.value_nano),
    memo: r.memo || '',
    decision: r.decision,
    reason: r.reason || null,
    anomalyStatus: r.anomaly_status || null,
    refundTo: r.refund_to || null,
    faultParty: r.fault_party || null,
    feeNano: r.fee_nano === null || r.fee_nano === undefined ? null : String(r.fee_nano),
    resolvedBy: r.resolved_by || null,
    resolvedAt: r.resolved_at === null || r.resolved_at === undefined ? null : Number(r.resolved_at),
    resolutionNote: r.resolution_note || null,
    createdAt: Number(r.created_at),
  };
}

function rowToCredit(r) {
  if (!r) return null;
  return {
    orderId: r.order_id,
    referrer: r.referrer,
    amountRaw: String(r.amount_raw),
    status: r.status,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function rowToReservation(r) {
  if (!r) return null;
  return {
    orderId: String(r.order_id),
    skuId: r.sku_id || null,
    baseA9Raw: BigInt(r.base_a9_raw || '0'),
    reservedBonusRaw: BigInt(r.reserved_bonus_raw || '0'),
    settledBonusRaw: BigInt(r.settled_bonus_raw || '0'),
    releasedBonusRaw: BigInt(r.released_bonus_raw || '0'),
    reservedReferralRaw: BigInt(r.reserved_referral_raw || '0'),
    referralBps: Number(r.referral_bps || 0),
    maxBoostBps: Number(r.max_boost_bps || 0),
    bonusStatus: String(r.bonus_status || 'RESERVED'),
    referralStatus: String(r.referral_status || 'NONE'),
    promoCardTier: r.promo_card_tier || null,
    promoCardCount: Number(r.promo_card_count || 0),
    promoCardStatus: String(r.promo_card_status || 'NONE'),
    status: String(r.status || 'ACTIVE'),
    legacyBackfilled: Number(r.legacy_backfilled || 0) === 1,
    snapshotNetwork: r.snapshot_network || null,
    snapshotJettonMaster: r.snapshot_jetton_master || null,
    snapshotPresaleWallet: r.snapshot_presale_wallet || null,
    snapshotPromoWallet: r.snapshot_promo_wallet || null,
    snapshotAt: r.snapshot_at === null || r.snapshot_at === undefined ? null : Number(r.snapshot_at),
    createdAt: Number(r.created_at || 0),
    updatedAt: Number(r.updated_at || 0),
  };
}

export const isUnique = (e) => /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE|SQLITE_CONSTRAINT_PRIMARYKEY/i.test(String(e?.message || e));
export const isNotNullOrConstraint = (e) => /NOT NULL|SQLITE_CONSTRAINT/i.test(String(e?.message || e));
export const isMissingTableErr = (e) => /no such table/i.test(String(e?.message || e));
export const changes = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);

const DEC9 = 1_000_000_000n;
const split9 = (val) => {
  const n = BigInt(val);
  return { hi: (n / DEC9).toString(), lo: (n % DEC9).toString() };
};
const hiExpr = (col) => `CASE WHEN length(${col}) > 9 THEN CAST(substr(${col}, 1, length(${col}) - 9) AS INTEGER) ELSE 0 END`;
const loExpr = (col) => `CAST(CASE WHEN length(${col}) > 9 THEN substr(${col}, length(${col}) - 8) ELSE ${col} END AS INTEGER)`;

export class D1PresaleRepo {
  constructor({ db, businessNetwork=null }) {
    this.businessNetwork=businessNetwork;
    if (!db) throw new PresaleError('DB_MISSING', 'Cloudflare D1 binding (env.DB) is required');
    this.db = db;
  }

  async sumReserved(nowSec, walletKey) {
    const DEC9 = 1_000_000_000n;
    const hiExpr = (col) => `CASE WHEN length(${col}) > 9 THEN CAST(substr(${col}, 1, length(${col}) - 9) AS INTEGER) ELSE 0 END`;
    const loExpr = (col) => `CAST(CASE WHEN length(${col}) > 9 THEN substr(${col}, length(${col}) - 8) ELSE ${col} END AS INTEGER)`;
    const totalRow = await bindSql(this.db,
      `SELECT COALESCE(SUM(${hiExpr('a9_amount_raw')}), 0) AS hi_a9,
                COALESCE(SUM(${loExpr('a9_amount_raw')}), 0) AS lo_a9
         FROM presale_orders WHERE ${RESERVING_SQL}`,
      nowSec).first();
    const reservedA9Raw = BigInt(totalRow?.hi_a9 || 0) * DEC9 + BigInt(totalRow?.lo_a9 || 0);

    let userReservedNano = 0n;
    if (walletKey) {
      const userRow = await bindSql(this.db,
        `SELECT COALESCE(SUM(${hiExpr('ton_nano')}), 0) AS hi_ton,
                  COALESCE(SUM(${loExpr('ton_nano')}), 0) AS lo_ton
           FROM presale_orders WHERE ${RESERVING_SQL} AND wallet_key = ?`,
        nowSec, walletKey).first();
      userReservedNano = BigInt(userRow?.hi_ton || 0) * DEC9 + BigInt(userRow?.lo_ton || 0);
      // 兼容旧数据 wallet_key 为 NULL 的遗留订单（0001..0004 兼容路径）
      const legacyNullRows = await bindSql(this.db,
        `SELECT wallet_address, ton_nano FROM presale_orders WHERE ${RESERVING_SQL} AND wallet_key IS NULL`,
        nowSec).all();
      for (const r of legacyNullRows?.results || []) {
        if (addressKey(r.wallet_address) === walletKey) {
          userReservedNano += BigInt(r.ton_nano || '0');
        }
      }
    }
    return { reservedA9Raw, userReservedNano };
  }

  async insertOrderIfCapacity(o, { capA9Raw, userQuotaNano, nowSec }) {
    if (o.direct) throw new PresaleError('CHECKOUT_CHANNEL_CLOSED','Direct checkout requires atomic reservations');
    const migrated = await this._hasTable('direct_authorizations');
    // 将十进制大整数按 10^9 拆分高位（整币）与低位（纳币）在单语句中精确比较，
    // 彻底规避 SQLite 有符号 INT64（9.223×10^18 < 10,000,000,000 A9 raw = 10^19）溢出与截断风险。
    const DEC9 = 1_000_000_000n;
    const split9 = (val) => {
      const n = BigInt(val);
      return { hi: (n / DEC9).toString(), lo: (n % DEC9).toString() };
    };
    const hiExpr = (col) => `CASE WHEN length(${col}) > 9 THEN CAST(substr(${col}, 1, length(${col}) - 9) AS INTEGER) ELSE 0 END`;
    const loExpr = (col) => `CAST(CASE WHEN length(${col}) > 9 THEN substr(${col}, length(${col}) - 8) ELSE ${col} END AS INTEGER)`;

    const addA9 = split9(o.a9AmountRaw);
    const capA9 = split9(capA9Raw);
    const hasUserQuota = userQuotaNano !== null && userQuotaNano !== undefined;

    // 同时覆盖新行（wallet_key）与尚未回填的历史友好地址行（EQ/UQ/kQ/0Q/raw 全部规范形式），保持单语句原子性。
    const poolWhereClause = `WHERE EXISTS (
             SELECT 1 FROM (
               SELECT
                 (COALESCE(SUM(${hiExpr('a9_amount_raw')}), 0) + CAST(? AS INTEGER)
                   + (COALESCE(SUM(${loExpr('a9_amount_raw')}), 0) + CAST(? AS INTEGER)) / 1000000000) AS tot_hi,
                 ((COALESCE(SUM(${loExpr('a9_amount_raw')}), 0) + CAST(? AS INTEGER)) % 1000000000) AS tot_lo
               FROM presale_orders WHERE ${RESERVING_SQL}
             ) WHERE tot_hi < CAST(? AS INTEGER) OR (tot_hi = CAST(? AS INTEGER) AND tot_lo <= CAST(? AS INTEGER))
           )`;
    let whereClause = poolWhereClause;
    const tailArgs = [
      addA9.hi, addA9.lo, addA9.lo, nowSec, capA9.hi, capA9.hi, capA9.lo,
    ];
    if (hasUserQuota) {
      const addTon = split9(o.tonNano);
      const capTon = split9(userQuotaNano);
      whereClause = `${poolWhereClause}
           AND EXISTS (
             SELECT 1 FROM (
               SELECT
                 (COALESCE(SUM(${hiExpr('ton_nano')}), 0) + CAST(? AS INTEGER)
                   + (COALESCE(SUM(${loExpr('ton_nano')}), 0) + CAST(? AS INTEGER)) / 1000000000) AS tot_hi,
                 ((COALESCE(SUM(${loExpr('ton_nano')}), 0) + CAST(? AS INTEGER)) % 1000000000) AS tot_lo
               FROM presale_orders
               WHERE (wallet_key = ? OR (wallet_key IS NULL AND ${matchesWallet('wallet_address')})) AND ${RESERVING_SQL}
             ) WHERE tot_hi < CAST(? AS INTEGER) OR (tot_hi = CAST(? AS INTEGER) AND tot_lo <= CAST(? AS INTEGER))
           )`;
      tailArgs.push(
        addTon.hi, addTon.lo, addTon.lo, o.walletKey, walletForms(o.walletKey), nowSec, capTon.hi, capTon.hi, capTon.lo,
      );
    }
    try {
      const res = await this.db
        .prepare(
          `INSERT INTO presale_orders
             (order_id, wallet_address, wallet_key, tg_user_id, referrer_id, sku_id, open_mode, ton_nano, a9_amount_raw, memo, status,
              refund_ton_nano, expires_at, created_at, updated_at, checkout_quote_json)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_PAYMENT', '0', ?, ?, ?, ?
           ${whereClause}${migrated ? ` AND ${directSchemaCheck}` : ''}`,
        )
        .bind(
          o.orderId, o.walletAddress, o.walletKey, o.tgUserId, o.referrerId, o.skuId || null, o.openMode || 'INSTANT', o.tonNano.toString(), o.a9AmountRaw.toString(), o.memo,
          o.expiresAt, o.createdAt, o.updatedAt, o.checkoutQuoteJson ?? null,
          ...tailArgs, ...(migrated ? [directManifest] : []),
        )
        .run();
      return changes(res) === 1;
    } catch (e) {
      throw e;
    }
  }

  // Read the fulfillment job alongside the order for public receipts. Earlier
  // schemas still serve the original receipt with an unknown card status.
  async readOrderRows(where, key, includeCardDelivery) {
    if (includeCardDelivery) {
      try {
        const opened = await this._hasTable('presale_box_items')
          ? '(SELECT count(*) FROM presale_box_items i WHERE i.order_id=o.order_id AND i.opening_id IS NOT NULL)'
          : '0';
        return await bindSql(this.db,
          `SELECT o.*, ${opened} AS opened_count, j.status AS card_delivery_status,
             (SELECT json_group_array(json_object('tier', p.tier))
                FROM quest_card_chest_drop_plans p WHERE p.order_id = o.order_id
                AND p.status = 'MINTED' AND p.card_id IS NOT NULL) AS issued_cards
           FROM presale_orders o
           LEFT JOIN quest_card_chest_jobs j USING (order_id) WHERE ${where}`,
          key).all();
      } catch (error) {
        if (!/no such table:\s*(?:main\.)?(?:quest_card_chest_jobs|quest_card_chest_drop_plans)\b/i.test(String(error?.message || error))) throw error;
      }
    }
    return bindSql(this.db, `SELECT o.* FROM presale_orders o WHERE ${where}`, key).all();
  }

  async getOrder(id, { includeCardDelivery = false } = {}) {
    const rows = await this.readOrderRows('o.order_id = ?', id, includeCardDelivery);
    return rowToOrder(rows.results?.[0]);
  }

  async directReviewBound(orderId, identity) {
    if (identity.purpose!=='cookie' || !identity.sessionHash) return false;
    const row = await this.db.prepare(`SELECT 1 AS ok FROM presale_orders o
      JOIN direct_authorizations a ON a.order_id=o.order_id
      JOIN wallet_payment_intents w ON w.intent_id='web17-pay:'||o.order_id
      JOIN auth_wallet_sessions s ON s.token_hash=o.direct_session
      WHERE o.order_id=? AND o.direct_entry=1 AND o.direct_session=? AND o.wallet_key=?
        AND o.status='PENDING_PAYMENT' AND o.inbound_tx_hash IS NULL AND o.payout_tx_hash IS NULL
        AND o.direct_cancelled_at IS NULL AND o.expires_at>unixepoch()
        AND s.wallet_key=o.wallet_key AND s.purpose='cookie' AND s.network='-239'
        AND s.revoked_at IS NULL AND s.expires_at>unixepoch()
        AND w.status='VERIFIED' AND w.consumed_at IS NULL AND w.wallet_key=o.wallet_key
        AND w.direct_proof=o.direct_proof AND w.payload_hash=a.payload_hash
        AND w.expires_at=a.valid_until AND a.valid_until>unixepoch()
        AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo)
        AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE order_id=o.order_id)
        AND EXISTS(SELECT 1 FROM direct_active_orders WHERE order_id=o.order_id) AND EXISTS(SELECT 1 FROM direct_runner_ready
          WHERE sale=json_extract(o.checkout_quote_json,'$.payTo') AND master=json_extract(o.checkout_quote_json,'$.jettonMasterAddress'))
        AND (json_extract(o.checkout_quote_json,'$.chestRewardVersion')<>'${BLIND_CHEST_VERSION}'
          OR EXISTS(${blindBoxHeartbeatSql('mainnet')}))
        AND (o.sku_id NOT IN ('${POOL_SKUS.join("','")}') OR EXISTS(${blindBoxHeartbeatSql('mainnet',true,true,true,true,true)}))
        AND (o.sku_id NOT IN ('${REALM_S53_SKUS.join("','")}') OR EXISTS(${blindBoxHeartbeatSql('mainnet',true,true,true,true)}))
        AND (o.sku_id NOT IN ('${REALM_V10_SKUS.join("','")}') OR EXISTS(${blindBoxHeartbeatSql('mainnet',true,true,true)}))
        AND (o.sku_id<>'${SINGULARITY_SKU}' OR EXISTS(${blindBoxHeartbeatSql('mainnet',false,true)}))
        AND (json_type(o.checkout_quote_json,'$.quantity') IS NULL OR EXISTS(${blindBoxHeartbeatSql('mainnet',true)}))
        AND ${directSchemaCheck}`).bind(orderId,identity.sessionHash,identity.walletKey,directManifest).first();
    return row?.ok===1;
  }

  async directClosed(orderId) {
    const row = await this.db.prepare(`SELECT 1 AS ok FROM direct_closed
      WHERE order_id=? AND ${directSchemaCheck}`).bind(orderId,directManifest).first();
    return row?.ok === 1;
  }

  async getOrderByMemo(memo) {
    return rowToOrder(await bindSql(this.db, 'SELECT * FROM presale_orders WHERE memo = ?', memo).first());
  }

  // Read all actionable IDs in one bounded, wallet-scoped statement. The
  // history itself is still available before the optional indexes are added.
  // An unindexed or older database must never scan receipts per order or
  // infer that an unverified order is safe to pay again.
  async unpaidActionIds(candidates, walletKey, nowSec) {
    const direct = candidates.some(o => o.direct || o.hasDirectGuards);
    const ids = JSON.stringify(candidates.map(o => o.orderId));
    const read = emptyOnly => this.db.prepare(`SELECT o.order_id FROM json_each(?) ids
      CROSS JOIN presale_orders o ON o.order_id=ids.value WHERE o.wallet_key=?
        AND o.expires_at>? AND o.status='PENDING_PAYMENT'
        AND ${unpaidEvidence('o', direct, emptyOnly ? 'empty' : 'indexed')}`)
      .bind(ids, walletKey, nowSec).all();
    try {
      const result = await read(false).catch(error => {
        if (!/no such index: idx_vault_/i.test(String(error))) throw error;
        // LIMIT 1 semantics. Safe on an empty local database, otherwise
        // require the rollout indexes before showing either action.
        return read(true);
      });
      return new Set(result.results.map(row => row.order_id));
    } catch {
      return new Set();
    }
  }

  // Recheck wallet, time and every payment signal in the same UPDATE as
  // cancellation. The reciprocal guard is in wallet-signing-review.mjs.
  async expireUnpaidOrder(orderId, walletKey, nowSec, direct = false, snapshot = null, live = false) {
    const set = direct ? 'direct_cancelled_at=?' : 'expires_at=?';
    const res = await bindSql(this.db,
      `UPDATE presale_orders SET status='EXPIRED', ${set}, updated_at=?
        WHERE order_id=? AND wallet_key=? AND status='PENDING_PAYMENT'
          AND expires_at>=? AND expires_at>0 ${live ? 'AND expires_at>unixepoch()' : ''}
          ${snapshot ? 'AND wallet_address=? AND memo=? AND expires_at=? AND checkout_quote_json=? AND tg_user_id IS ?' : ''}
          ${direct || snapshot?.hasDirectGuards ? 'AND direct_entry=' + Number(direct) : ''}
          AND ${unpaidEvidence('presale_orders', direct || snapshot?.hasDirectGuards)}`,
      direct ? nowSec : nowSec - 1, nowSec, orderId, walletKey, nowSec,
      ...(snapshot ? [snapshot.walletAddress, snapshot.memo, snapshot.expiresAt, snapshot.checkoutQuoteJson, snapshot.tgUserId ?? null] : [])).run();
    return changes(res) === 1;
  }

  async listOrdersByWallet(walletKey, { includeCardDelivery = false, boostRecovery = false } = {}) {
    const read = filter => this.readOrderRows(
      `(o.wallet_key = ? OR o.wallet_key IS NULL)${filter} ORDER BY o.created_at DESC`, walletKey, includeCardDelivery,
    );
    // Wallet recovery ignores every non-BOOST row. Keep the original wallet
    // checks and row parser below, including on databases before 0015.
    const res = boostRecovery
      ? await read(` AND ((o.status = 'COMPLETED' AND o.open_mode = 'BOOST') OR ${CHECK_CHEST_AMOUNTS_SQL})`)
        .catch(error => {
          if (!/no such column:\s*(?:o\.)?(?:open_mode|bonus_a9_raw)\b/i.test(String(error?.message || error))) throw error;
          return read('');
        })
      : await read('');
    return (res?.results || [])
      .filter((r) => (r.wallet_key ? r.wallet_key === walletKey : addressKey(r.wallet_address) === walletKey))
      .map(rowToOrder);
  }

  /** 一次性幂等回填历史订单的 wallet_key，迁移后运维可随时执行。 */
  async backfillLegacyWalletKeys() {
    const res = await this.db
      .prepare('SELECT order_id, wallet_address FROM presale_orders WHERE wallet_key IS NULL')
      .all();
    const rows = res?.results || [];
    if (!rows.length) return 0;
    const stmts = rows.map((r) =>
      bindSql(this.db,
        'UPDATE presale_orders SET wallet_key = ? WHERE order_id = ? AND wallet_key IS NULL',
        addressKey(r.wallet_address), r.order_id),
    );
    const out = await this.db.batch(stmts);
    return out.reduce((n, r) => n + changes(r), 0);
  }

  async listOrdersByStatus(status, { limit = 100 } = {}) {
    const safeLimit = limit === null || limit === undefined ? null : Math.max(1, Math.min(Number(limit) || 100, 1000));
    const cohort=status==='PAYMENT_CONFIRMED' && safeLimit && await this.db.prepare(protectedProbe).first();
    const res = cohort ? await this.db.prepare(paymentPage).bind(safeLimit).all() : safeLimit
      ? await this.db.prepare('SELECT * FROM presale_orders WHERE status = ? ORDER BY created_at ASC LIMIT ?').bind(status, safeLimit).all()
      : await bindSql(this.db, 'SELECT * FROM presale_orders WHERE status = ? ORDER BY created_at ASC', status).all();
    return (res?.results || []).map(rowToOrder);
  }

  /** 按部分索引精准拉取已完成、选择 BOOST 且尚未生成膨胀箱的订单，避免被大表历史完成单截断。 */
  async listCompletedBoostOrdersNeedingChest({ limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
    const res = await bindSql(this.db,
      "SELECT * FROM presale_orders WHERE status = 'COMPLETED' AND open_mode = 'BOOST' AND bonus_rolled = 0 ORDER BY created_at ASC LIMIT ?",
      safeLimit).all();
    return (res?.results || []).map(rowToOrder);
  }

  // Never pull the entire buyer list for a same-database report. Only
  // pre-backfill rows lack a key and need TON decoding outside SQLite.
  async _legacyBuyers() {
    const { results } = await this.db.prepare(`SELECT DISTINCT wallet_address FROM presale_orders
      WHERE wallet_key IS NULL AND status = 'COMPLETED'`).all();
    return new Set(results.map(row => addressKey(row.wallet_address)).filter(Boolean));
  }

  async listCompletedWalletKeys() {
    const keys = await this._legacyBuyers();
    const { results } = await this.db
      .prepare("SELECT DISTINCT wallet_key FROM presale_orders WHERE status = 'COMPLETED' AND wallet_key IS NOT NULL").all();
    for (const row of results) if (row.wallet_key) keys.add(addressKey(row.wallet_key));
    return [...keys];
  }

  async countReadyWarmupWallets(roundId) {
    const keys = await this._legacyBuyers();
    const args = keys.size ? [JSON.stringify([...keys])] : [];
    const row = await this.db.prepare(`SELECT COUNT(*) AS n FROM warmup_reservations w
      WHERE w.round_id = ? AND w.status = 'ACTIVE' AND w.wallet_key IS NOT NULL AND w.wallet_key <> ''
        AND (EXISTS (SELECT 1 FROM presale_orders p
          WHERE p.status = 'COMPLETED' AND p.wallet_key IS NOT NULL AND p.wallet_key = w.wallet_key)
          ${keys.size ? 'OR w.wallet_key IN (SELECT value FROM json_each(?))' : ''})`)
      .bind(Number(roundId), ...args).first();
    if (!Number.isSafeInteger(row?.n) || row.n < 0) throw new Error('Warmup buyer count unavailable');
    return row.n;
  }

  async countOrdersByStatus(status) {
    const row = await bindSql(this.db, 'SELECT COUNT(*) AS cnt FROM presale_orders WHERE status = ?', status).first();
    return Number(row?.cnt || 0);
  }

  async getScanCursor(walletAddress) {
    const key = addressKey(walletAddress);
    try {
      const row = await bindSql(this.db,
        'SELECT last_lt, last_hash, updated_at FROM chain_scan_cursors WHERE wallet_address = ? LIMIT 1',
        key).first();
      return row ? { lt: String(row.last_lt), hash: String(row.last_hash), updatedAt: Number(row.updated_at || 0) } : null;
    } catch (e) {
      if (isMissingTableErr(e)) return null;
      throw e;
    }
  }

  // A gap is a required future observation, never the consumed wallet cursor.
  async getInboundGap(address) {
    const row = await this.db.prepare("SELECT last_lt, last_hash FROM chain_scan_cursors WHERE wallet_address = 'v2-gap:' || ?")
      .bind(addressKey(address)).first();
    return row && { lt:row.last_lt, hash:row.last_hash };
  }

  async _readerColumns() {
    // Never cache absence across migration or rollback.
    return await this._hasTable('direct_authorizations') ? [',direct_reader',',3'] : ['',''];
  }

  async beginInboundScan(address, nonce, nowSec) {
    const [col,val]=await this._readerColumns();
    const result = await this.db.prepare(`INSERT OR IGNORE INTO chain_scan_cursors(wallet_address,last_lt,last_hash,updated_at${col}) VALUES ('v2-gap:' || ?,'0',?,?${val})`)
      .bind(addressKey(address),nonce,nowSec).run();
    if (changes(result) !== 1) throw Error('Inbound scan already pending');
  }

  async finishEmptyScan(address, nonce) {
    const result = await this.db.prepare("DELETE FROM chain_scan_cursors WHERE wallet_address = 'v2-gap:' || ? AND last_lt = ? AND last_hash = ?")
      .bind(addressKey(address),'0',nonce).run();
    if (changes(result) !== 1) throw Error('Inbound scan changed');
  }

  async rememberInboundGap(address, { lt, hash }, nowSec, nonce = null) {
    if (nonce) {
      const result = await this.db.prepare("UPDATE chain_scan_cursors SET last_lt=?, last_hash=?, updated_at=? WHERE wallet_address='v2-gap:' || ? AND last_lt='0' AND last_hash=?")
        .bind(lt,hash,nowSec,addressKey(address),nonce).run();
      if (changes(result) !== 1) throw Error('Inbound scan changed');
    } else {
      const [col,val]=await this._readerColumns();
      await this.db.prepare(`INSERT OR IGNORE INTO chain_scan_cursors(wallet_address,last_lt,last_hash,updated_at${col}) VALUES ('v2-gap:' || ?,?,?,?${val})`)
        .bind(addressKey(address),lt,hash,nowSec).run();
    }
    const stored = await this.getInboundGap(address);
    if (stored?.lt !== lt || stored.hash !== hash) throw Error('Inbound gap not persisted');
  }

  async saveScanCursor(walletAddress, { lt, hash }, nowSec, gap = null) {
    if (gap?.lt === '0') throw Error('Unknown history cannot commit a cursor');
    if (!lt || !hash) return;
    const key = addressKey(walletAddress);
    try {
      const match = "FROM chain_scan_cursors WHERE wallet_address = 'v2-gap:' || ? AND last_lt = ? AND last_hash = ?";
      const args = gap ? [key, gap.lt, gap.hash] : [];
      const [col,val]=await this._readerColumns();
      const lineage = col ? `direct_reader=excluded.direct_reader,
        direct_prior_lt=CASE WHEN last_lt<>excluded.last_lt THEN last_lt ELSE direct_prior_lt END,
        direct_prior_hash=CASE WHEN last_lt<>excluded.last_lt THEN last_hash ELSE direct_prior_hash END,
        direct_prior_time=CASE WHEN last_lt<>excluded.last_lt THEN updated_at ELSE direct_prior_time END,` : '';
      const save = this.db.prepare(
        `INSERT INTO chain_scan_cursors (wallet_address, last_lt, last_hash, updated_at${col})
         ${gap ? `SELECT ?, ?, ?, ?${val} ` + match : `VALUES (?, ?, ?, ?${val})`}
         ON CONFLICT(wallet_address) DO UPDATE SET
           ${lineage} last_lt = excluded.last_lt, last_hash = excluded.last_hash, updated_at = excluded.updated_at`,
      ).bind(key, String(lt), String(hash), nowSec, ...args);
      if (!gap) return await save.run();
      // Both statements match the same proof. A stale completion updates neither row.
      const clear = this.db.prepare('DELETE ' + match).bind(...args);
      const [saved, removed] = await this.db.batch([save,clear]);
      if (changes(saved) !== 1 || changes(removed) !== 1) throw Error('Inbound gap changed');
    } catch (e) {
      if (gap || !isMissingTableErr(e)) throw e;
    }
  }

  async getInbound(txHash, { excludeOtherPayouts = false, payoutId = null } = {}) {
    const { sql, keys } = inboundMatch(txHash);
    const { results } = await this.db.prepare(
      `SELECT * FROM presale_inbound_txs WHERE ${sql} LIMIT 2`,
    ).bind(...keys).all();
    if (results.length > 1) throw new PresaleError('INBOUND_HASH_CONFLICT', '同一入账有多条历史记录，须人工核对');
    if (excludeOtherPayouts) {
      const match = inboundMatch(txHash, 'payout');
      const other = await this.db.prepare(
        `SELECT 1 FROM presale_payouts WHERE (${match.sql}) AND payout_id IS NOT ? LIMIT 1`,
      ).bind(...match.keys, payoutId).first();
      if (other) throw new PresaleError('INBOUND_HASH_CONFLICT', '同一入账有其他出款任务，须人工核对');
    }
    return rowToInbound(results[0]);
  }

  async listAnomalies(status) {
    const res = status
      ? await this.db.prepare("SELECT * FROM presale_inbound_txs WHERE decision = 'ANOMALY' AND anomaly_status = ? ORDER BY created_at ASC").bind(status).all()
      : await this.db.prepare("SELECT * FROM presale_inbound_txs WHERE decision = 'ANOMALY' ORDER BY created_at ASC").all();
    return (res?.results || []).map(rowToInbound);
  }

  /** One transaction: close the anomaly (only if still OPEN) + queue the refund + move the owned order. */
  async resolveAnomaly(txHash, resolution, payout, orderPatch, auditStatement = null) {
    const stmts = [
      bindSql(this.db,
        `UPDATE presale_inbound_txs SET anomaly_status = ?, fault_party = ?, fee_nano = ?, resolved_by = ?, resolved_at = ?, resolution_note = ?
           WHERE tx_hash = ? AND decision = 'ANOMALY' AND anomaly_status = 'OPEN'`,
        resolution.status, resolution.faultParty, resolution.feeNano.toString(), resolution.operator, resolution.resolvedAt, resolution.note, txHash),
    ];
    if (payout) {
      // 仅当本事务中的异常记录处于目标已决态且该入账交易尚未生成退款 payout 时插入，彻底避免同秒并发触发脏冲突。
      stmts.push(
        bindSql(this.db,
          `INSERT INTO presale_payouts
               (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, last_error, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM presale_inbound_txs
               WHERE tx_hash = ? AND anomaly_status = ? AND resolved_by = ? AND resolved_at = ?
             ) AND NOT EXISTS (
               SELECT 1 FROM presale_payouts WHERE payout_id = ? OR (kind = 'REFUND' AND inbound_tx_hash = ?)
             )`,
          payout.payoutId, payout.orderId, payout.inboundTxHash, payout.kind, payout.recipient, payout.amount, payout.queryId, payout.status, payout.createdAt, payout.updatedAt,
            txHash, resolution.status, resolution.operator, resolution.resolvedAt,
            payout.payoutId, payout.inboundTxHash),
      );
    }
    if (orderPatch) {
      const set = buildSet(orderPatch.patch, ORDER_COLS);
      const inboundCond = orderPatch.inboundTxHash ? ' AND inbound_tx_hash = ?' : '';
      const inboundArgs = orderPatch.inboundTxHash ? [orderPatch.inboundTxHash] : [];
      stmts.push(
        this.db
          .prepare(`UPDATE presale_orders SET ${set.sql} WHERE order_id = ?${inboundCond} AND status IN (${orderPatch.from.map(() => '?').join(', ')})`)
          .bind(...set.vals, orderPatch.orderId, ...inboundArgs, ...orderPatch.from),
      );
    }
    // 管理写的审计与业务写在同一 D1 batch 原子提交：审计失败（如表缺失/列缺失/约束失败）
    // 会使整个 batch 回滚，异常退款/关单业务写随之撤销，绝不留「已退款但无审计」的状态。
    if (auditStatement) stmts.push(auditStatement);
    const out = await this.db.batch(stmts);
    return changes(out?.[0]) === 1;
  }

  _insertPayoutStmt(p) {
    return bindSql(this.db,
      `INSERT INTO presale_payouts
           (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      p.payoutId, p.orderId, p.inboundTxHash, p.kind, p.recipient, p.amount, p.queryId, p.status, p.attempts, p.ambiguous ? 1 : 0, p.createdAt, p.updatedAt);
  }

  /**
   * 原子提交单笔链上入账（P0-I）：
   * - 全部状态转移在单次 db.batch() 事务内一次完成，彻底消除“事务写入后、二次 UPDATE 改异常前进程崩溃”的恢复窗口。
   * - 存在 orderUpdate 时：
   *   1) 先尝试带状态白名单、过期时间守卫与防重放守卫（NOT EXISTS inbound）的条件 UPDATE；
   *   2) 再用单条条件 INSERT INTO presale_inbound_txs，依据同事务内订单是否成功绑定本 tx_hash，
   *      原子决定落库为原计划 decision 或直接落库为 ANOMALY / order_state_race / OPEN；
   *   3) 若有 payout，仅在同事务订单绑定成功时条件插入，绝不产生孤儿 payout。
   */
  async commitInbound({ inbound, orderUpdate, payout }) {
    const stmts = [];
    const [col,val]=await this._readerColumns();
    // The V3 receipt/closure views compare basechain addresses byte-for-byte.
    // Normalize only exact raw addresses from verified order transfers. Never
    // rewrite existing rows, case-fold Base64 or change the observed hash/ID.
    if (col && orderUpdate && (inbound.decision === 'CONFIRM' || inbound.decision === 'REFUND')) {
      const raw = value => typeof value === 'string' && /^0:[0-9A-Fa-f]{64}$/.test(value) ? value.toLowerCase() : value;
      inbound = { ...inbound, sender: raw(inbound.sender), toAddress: raw(inbound.toAddress) };
      if (payout?.kind === 'REFUND') payout = { ...payout, recipient: raw(payout.recipient) };
    }
    // If a concurrent scan claimed any spelling after planning, deliberately hit
    // the existing primary key so D1 rolls back the order update and payout too.
    const { sql, keys } = inboundMatch(inbound.txHash);
    const claim = `COALESCE((SELECT tx_hash FROM presale_inbound_txs
      WHERE ${sql} LIMIT 1), ?)`;
    if (orderUpdate) {
      const set = buildSet(orderUpdate.patch, ORDER_COLS);
      const expCond = orderUpdate.notExpiredAt ? ' AND (expires_at = 0 OR expires_at >= ?)' : '';
      const expArgs = orderUpdate.notExpiredAt ? [orderUpdate.notExpiredAt] : [];
      stmts.push(
        this.db
          .prepare(
            `UPDATE presale_orders
             SET ${set.sql}
             WHERE order_id = ?
               AND status IN (${orderUpdate.from.map(() => '?').join(', ')})${expCond}
               AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs WHERE tx_hash = ?)`,
          )
          .bind(...set.vals, orderUpdate.orderId, ...orderUpdate.from, ...expArgs, inbound.txHash),
      );
      // Existing guard and refund views compare the stored destination to
      // the immutable quote byte-for-byte. For newly applied ordinary V2
      // payments only, carry the quote spelling of this exact raw payee.
      // Re-read under the order claim in the same transaction. A losing
      // claim, anomaly, V3 or unrelated destination keeps the observed value.
      const aliases = col && inbound.orderId === orderUpdate.orderId &&
        (inbound.decision === 'CONFIRM' || inbound.decision === 'REFUND')
        ? paymentAddresses(inbound.toAddress) : [];
      const receiver = aliases.length ? `COALESCE((SELECT json_extract(checkout_quote_json,'$.payTo')
          FROM presale_orders WHERE order_id=? AND inbound_tx_hash=? AND direct_entry=0
            AND wallet_key=? AND memo=?
            AND json_extract(checkout_quote_json,'$.version')=2
            AND json_extract(checkout_quote_json,'$.network')='mainnet'
            AND json_extract(checkout_quote_json,'$.payTo') IN (SELECT value FROM json_each(?))), ?)` : '?';
      const receiverArgs = aliases.length
        ? [inbound.orderId,inbound.txHash,inbound.sender,inbound.memo,JSON.stringify(aliases)] : [];
      const plannedAnomalyStatus = inbound.anomaly ? inbound.anomaly.status : null;
      const plannedRefundTo = inbound.anomaly ? inbound.anomaly.refundTo : null;
      const raceRefundTo = inbound.sender || null;
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO presale_inbound_txs
               (tx_hash, order_id, sender, to_address, value_nano, memo, decision, reason, anomaly_status, refund_to, created_at${col})
             SELECT
               ${claim}, ?, ?, ${receiver}, ?, ?,
               CASE WHEN EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND inbound_tx_hash = ?) THEN ? ELSE 'ANOMALY' END,
               CASE WHEN EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND inbound_tx_hash = ?) THEN ? ELSE 'order_state_race' END,
               CASE WHEN EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND inbound_tx_hash = ?) THEN ? ELSE 'OPEN' END,
               CASE WHEN EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND inbound_tx_hash = ?) THEN ? ELSE ? END,
               ?${val}`,
          )
          .bind(
            ...keys, inbound.txHash, inbound.orderId, inbound.sender, ...receiverArgs, inbound.toAddress || null, inbound.valueNano, inbound.memo,
            orderUpdate.orderId, inbound.txHash, inbound.decision,
            orderUpdate.orderId, inbound.txHash, inbound.reason,
            orderUpdate.orderId, inbound.txHash, plannedAnomalyStatus,
            orderUpdate.orderId, inbound.txHash, plannedRefundTo, raceRefundTo,
            inbound.createdAt,
          ),
      );
    } else {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO presale_inbound_txs (tx_hash, order_id, sender, to_address, value_nano, memo, decision, reason, anomaly_status, refund_to, created_at${col})
             VALUES (${claim}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${val})`,
          )
          .bind(
            ...keys, inbound.txHash, inbound.orderId, inbound.sender, inbound.toAddress || null, inbound.valueNano, inbound.memo, inbound.decision, inbound.reason,
            inbound.anomaly ? inbound.anomaly.status : null, inbound.anomaly ? inbound.anomaly.refundTo : null, inbound.createdAt,
          ),
      );
    }
    if (payout) {
      if (orderUpdate) {
        // 仅当同事务内订单确实绑定到当前入账时才插入 payout，绝不产生孤儿 payout。
        stmts.push(
          bindSql(this.db,
            `INSERT INTO presale_payouts
                 (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, last_error, created_at, updated_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?
               WHERE EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND inbound_tx_hash = ?)`,
            payout.payoutId, payout.orderId, payout.inboundTxHash, payout.kind, payout.recipient, payout.amount, payout.queryId, payout.status, payout.attempts, payout.ambiguous ? 1 : 0, payout.createdAt, payout.updatedAt,
              orderUpdate.orderId, inbound.txHash),
        );
      } else {
        stmts.push(this._insertPayoutStmt(payout));
      }
    }
    let out;
    try {
      out = await this.db.batch(stmts);
    } catch (e) {
      if (isUnique(e)) return 'REPLAY';
      throw e;
    }
    if (orderUpdate && changes(out?.[0]) !== 1) return 'ORDER_RACE';
    return 'OK';
  }

  /** Read-only preflight before any payout work or review-state update on a confirmed batch. */
  async requirePayoutQueueSchema() {
    const rows = await this.db.prepare('PRAGMA table_info(presale_orders)').all();
    const columns = new Set((rows?.results || []).map((r) => String(r?.name || '')));
    if (!columns.has('bonus_a9_raw') || !columns.has('bonus_rolled')) {
      throw new PresaleError(
        'MIGRATION_0015_REQUIRED',
        'presale_orders 缺少 bonus_a9_raw/bonus_rolled 列，请先执行 0015_v17_1_chest_direct_payout.sql 迁移',
        503,
      );
    }
  }

  async queuePayout(orderId, fromStatus, patch, p) {
    const runWithPatch = async (effectivePatch) => {
      const set = buildSet(effectivePatch, ORDER_COLS);
      const out = await this.db.batch([
        bindSql(this.db,
          `INSERT INTO presale_payouts
               (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, last_error, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?
             WHERE EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND status = ?)
             ON CONFLICT DO NOTHING`,
          p.payoutId, p.orderId, p.inboundTxHash, p.kind, p.recipient, p.amount, p.queryId, p.status, p.attempts, 0, p.createdAt, p.updatedAt, orderId, fromStatus),
        this.db.prepare(`UPDATE presale_orders SET ${set.sql} WHERE order_id = ? AND status = ?`).bind(...set.vals, orderId, fromStatus),
      ]);
      return changes(out?.[1]) === 1;
    };
    try {
      return await runWithPatch(patch);
    } catch (e) {
      const errText = `${e?.message || ''} ${e?.cause?.message || ''}`;
      if (/(no such column|has no column named)[\s:]+["'`]?(bonus_a9_raw|bonus_rolled)["'`]?/i.test(errText)) {
        // 严禁在旧库缺列时保留含 bonus 的 payout.amount 同时剥离 bonusRolled（否则后续会误建 SHOP_BOOST 双发）。
        // 若当前订单含合并直发加赠或 bonusRolled 标记，显式报错要求执行 0015 迁移（上游自动归还已扣预算）。
        const hasBonusOrRoll = Boolean(patch?.bonusRolled) || BigInt(patch?.bonusA9Raw || 0n) > 0n;
        if (hasBonusOrRoll) {
          throw new PresaleError(
            'MIGRATION_0015_REQUIRED',
            'presale_orders 缺少 bonus_a9_raw/bonus_rolled 列，请先执行 0015_v17_1_chest_direct_payout.sql 迁移',
          );
        }
        const { bonusA9Raw: _b, bonusRolled: _r, ...fallbackPatch } = patch || {};
        return await runWithPatch(fallbackPatch);
      }
      throw e;
    }
  }

  async listOpenPayouts({ limit = 50, reconcileOnly = false, excludedOrderIds = [] } = {}) {
    if (!Array.isArray(excludedOrderIds) || excludedOrderIds.some(id => typeof id !== 'string' || !id)) {
      throw new TypeError('invalid excludedOrderIds');
    }
    const safeLimit = limit === null || limit === undefined ? null : Math.max(1, Math.min(Number(limit) || 50, 500));
    // Filter before LIMIT so a backlog of unsent orders cannot hide a receipt.
    const filter = reconcileOnly
      ? "(status IN ('BROADCASTING', 'SENT') OR (status = 'RETRY' AND ambiguous = 1))"
      : "status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT')";
    // Exclude approved single-case order IDs before LIMIT. One JSON bind avoids
    // a placeholder per approval; NULL (unassociated refunds) remains eligible.
    const exclusion = excludedOrderIds.length
      ? ' AND (order_id IS NULL OR order_id NOT IN (SELECT value FROM json_each(?)))' : '';
    const args = excludedOrderIds.length ? [JSON.stringify(excludedOrderIds)] : [];
    if (safeLimit) args.push(safeLimit);
    const sql = `SELECT * FROM presale_payouts WHERE ${filter}${exclusion} ORDER BY created_at ASC${safeLimit ? ' LIMIT ?' : ''}`;
    const stmt = this.db.prepare(sql);
    const res = args.length ? await stmt.bind(...args).all() : await stmt.all();
    return (res?.results || []).map(rowToPayout);
  }

  /** 读取出账与待排队订单的队列深度与最老积压秒数，用于监控告警与就绪评估。 */
  async getQueueMetrics(nowSec = Math.floor(Date.now() / 1000)) {
    const payoutRow = await this.db
      .prepare("SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM presale_payouts WHERE status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT')")
      .first();
    const confirmRow = await this.db
      .prepare("SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM presale_orders WHERE status = 'PAYMENT_CONFIRMED'")
      .first();
    const openPayoutCount = Number(payoutRow?.cnt || 0);
    const oldestPayout = Number(payoutRow?.oldest || 0);
    const pendingConfirmCount = Number(confirmRow?.cnt || 0);
    const oldestConfirm = Number(confirmRow?.oldest || 0);
    return {
      openPayoutCount,
      oldestOpenPayoutAgeSec: openPayoutCount > 0 && oldestPayout > 0 ? Math.max(0, nowSec - oldestPayout) : 0,
      pendingConfirmCount,
      oldestPendingConfirmAgeSec: pendingConfirmCount > 0 && oldestConfirm > 0 ? Math.max(0, nowSec - oldestConfirm) : 0,
    };
  }

  async getPayout(id) {
    return rowToPayout(await bindSql(this.db, 'SELECT * FROM presale_payouts WHERE payout_id = ?', id).first());
  }

  // Reuse the verified checkout snapshot for both the atomic claim and the final
  // pre-broadcast read. Timestamps alone cannot detect same-second edits.
  _checkoutGuard(order, payout, received) {
    if (isOpening(payout?.orderId)) return openingGuard(order, payout);
    const refund = payout?.kind === 'REFUND';
    if (!payout?.inboundTxHash || (!refund && (payout.kind !== 'A9' || !order || !payout.orderId))
        || (refund && !received) || (received && received.txHash !== payout.inboundTxHash)
        || (payout.orderId && (!order?.checkoutQuoteJson || order.orderId !== payout.orderId
          || order.inboundTxHash !== payout.inboundTxHash
          || !(refund ? ['REFUND_PENDING'] : ['PAYOUT_PENDING', 'PAYOUT_RETRY']).includes(order.status)))) {
      return { sql: ' AND 1 = 0', vals: [] };
    }
    const inbound = inboundMatch(payout.inboundTxHash);
    const other = inboundMatch(payout.inboundTxHash, 'payout');
    let sql = ` AND kind = ? AND payout_id = ? AND order_id IS ? AND inbound_tx_hash = ?
      AND recipient = ? AND amount = ? AND query_id = ? AND tx_hash IS ?
      AND status = ? AND attempts = ? AND ambiguous = ? AND updated_at = ? AND created_at = ?
      AND (SELECT count(*) FROM presale_inbound_txs WHERE ${inbound.sql}) = 1
      AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE (${other.sql}) AND payout_id <> ?)
      AND EXISTS (SELECT 1 FROM presale_inbound_txs WHERE tx_hash = ? AND order_id IS ? AND decision = ?
        ${received ? 'AND sender IS ? AND value_nano = ? AND anomaly_status IS ? AND fee_nano IS ?' : ''})`;
    const vals = [payout.kind, payout.payoutId, payout.orderId, payout.inboundTxHash,
      payout.recipient, String(payout.amount), String(payout.queryId), payout.txHash ?? null,
      payout.status, payout.attempts, Number(payout.ambiguous), payout.updatedAt, payout.createdAt,
      ...inbound.keys, ...other.keys, payout.payoutId, payout.inboundTxHash,
      received ? received.orderId : order.orderId, received ? received.decision : 'CONFIRM'];
    if (received) vals.push(received.sender, received.valueNano, received.anomalyStatus, received.feeNano);
    if (payout.orderId) {
      sql += ` AND EXISTS (SELECT 1 FROM presale_orders o
        WHERE o.order_id = presale_payouts.order_id AND o.inbound_tx_hash = presale_payouts.inbound_tx_hash
          AND o.status = ? AND o.checkout_quote_json = ? AND o.wallet_address = ?
          AND (o.wallet_key = ? OR o.wallet_key IS NULL)
          AND o.ton_nano = ? AND o.a9_amount_raw = ? AND o.bonus_a9_raw = ? AND o.bonus_rolled = ?
          AND o.sku_id IS ? AND o.open_mode = ? AND o.memo = ? AND o.payout_tx_hash IS ?
          AND o.created_at = ? AND o.expires_at = ? AND o.updated_at = ?
          ${refund ? 'AND o.refund_ton_nano = ?' : ''})`;
      vals.push(order.status, order.checkoutQuoteJson, order.walletAddress, order.walletKey,
        String(order.tonNano), String(order.a9AmountRaw), String(order.bonusA9Raw), Number(order.bonusRolled),
        order.skuId, order.openMode, order.memo, order.payoutTxHash ?? null,
        order.createdAt, order.expiresAt, order.updatedAt);
      if (refund) vals.push(String(order.refundTonNano));
    }
    return { sql, vals };
  }

  async checkClaimedCheckout(order, payout, lease, nowSec, received) {
    if (payout?.status !== 'BROADCASTING') return false;
    const checkout = this._checkoutGuard(order, payout, received);
    const guard = this._payoutOptimisticGuard({ lease, nowSec });
    if (lease && !guard.sql) return false;
    const row = await this.db.prepare(
      `SELECT 1 AS matched FROM presale_payouts WHERE payout_id = ?${checkout.sql}${guard.sql}`,
    ).bind(payout.payoutId, ...checkout.vals, ...guard.vals).first();
    return row?.matched === 1;
  }

  /**
   * 原子领取出账任务。
   * 比较状态、尝试次数及不确定标记，防止同一秒内失败回写 RETRY 后旧快照再次领取。
   */
  async claimPayout(id, fromStatuses, patch, { expectUpdatedAt = null, expectAttempts = null, expectAmbiguous = null, lease = null, nowSec = null, expectCheckout = null } = {}) {
    const set = buildSet(patch, PAYOUT_COLS);
    const expected = [
      ['updated_at', expectUpdatedAt],
      ['attempts', expectAttempts],
      ['ambiguous', expectAmbiguous === null ? null : Number(expectAmbiguous)],
    ].filter(([, value]) => value !== null && value !== undefined);
    const snapshotConditions = expected.map(([column]) => ` AND ${column} = ?`).join('');
    const leaseGuard = this._payoutOptimisticGuard({ lease, nowSec });
    if (expectCheckout && lease && !leaseGuard.sql) return false;
    const checkout = expectCheckout
      ? this._checkoutGuard(expectCheckout.order, expectCheckout.payout, expectCheckout.received)
      : { sql: '', vals: [] };
    const res = await this.db
      .prepare(`UPDATE presale_payouts SET ${set.sql} WHERE payout_id = ? AND status IN (${fromStatuses.map(() => '?').join(', ')})${snapshotConditions}${leaseGuard.sql}${checkout.sql}`)
      .bind(...set.vals, id, ...fromStatuses, ...expected.map(([, value]) => value), ...leaseGuard.vals, ...checkout.vals)
      .run();
    return changes(res) === 1;
  }

  async patchPayout(id, patch) {
    const set = buildSet(patch, PAYOUT_COLS);
    await this.db.prepare(`UPDATE presale_payouts SET ${set.sql} WHERE payout_id = ?`).bind(...set.vals, id).run();
  }

  async patchOrder(id, patch, expect = null) {
    const set = buildSet(patch, ORDER_COLS);
    const cond = expect ? ` AND status IN (${expect.map(() => '?').join(', ')})` : '';
    const res = await this.db
      .prepare(`UPDATE presale_orders SET ${set.sql} WHERE order_id = ?${cond}`)
      .bind(...set.vals, id, ...(expect || []))
      .run();
    return changes(res) === 1;
  }

  _payoutOptimisticGuard({ expectAttempts = null, expectQueryId = null, lease = null, nowSec = null } = {}, alias = '') {
    const prefix = alias ? `${alias}.` : '';
    const clauses = [];
    const vals = [];
    if (expectAttempts !== null && expectAttempts !== undefined) {
      clauses.push(` AND ${prefix}attempts = ?`);
      vals.push(Number(expectAttempts));
    }
    if (expectQueryId !== null && expectQueryId !== undefined && expectQueryId !== '') {
      clauses.push(` AND ${prefix}query_id = ?`);
      vals.push(String(expectQueryId));
    }
    // 租约 fencing：epoch 在每次 acquire 单调递增；旧 daemon 丢失租约后其 epoch 不再匹配，
    // 因而无法回写订单或 payout 状态（即使它的广播恰好在网络中延迟返回）。
    // 关键：还必须在 SQL 内校验租约未过期（lease_until > nowSec）。仅校验 owner+epoch 时，
    // 「租约已到期但尚无人接管」的旧进程仍能写入资金状态，这是 fencing 的漏洞。
    // nowSec 缺省时 fail-closed（AND 1=0），绝不静默放行。
    if (lease?.key && lease?.owner && lease?.epoch !== null && lease?.epoch !== undefined) {
      if (nowSec === null || nowSec === undefined || !Number.isFinite(Number(nowSec))) {
        clauses.push(' AND 1 = 0');
      } else {
        clauses.push(' AND EXISTS (SELECT 1 FROM runner_leases rl WHERE rl.lease_key = ? AND rl.owner_id = ? AND rl.lease_epoch = ? AND rl.lease_until > ?)');
        vals.push(String(lease.key), String(lease.owner), Number(lease.epoch), Number(nowSec));
      }
    }
    return { sql: clauses.join(''), vals };
  }

  _payoutLinkedOrderGuard(payoutId, targetStatus, nowSec, opts = {}) {
    const pGuard = this._payoutOptimisticGuard({ ...opts, nowSec }, 'p');
    return {
      sql: ` AND EXISTS (SELECT 1 FROM presale_payouts p WHERE p.payout_id = ? AND p.status = ? AND p.updated_at = ?${pGuard.sql})`,
      vals: [payoutId, targetStatus, nowSec, ...pGuard.vals],
    };
  }

  async acquireRunnerLease(leaseKey, ownerId, ttlSec = 120, nowSec = Math.floor(Date.now() / 1000)) {
    const key = String(leaseKey || '').trim();
    const owner = String(ownerId || '').trim();
    const until = Number(nowSec) + Math.max(10, Number(ttlSec || 120));
    if (!key || !owner) throw new PresaleError('BAD_REQUEST', 'leaseKey and ownerId required');
    const res = await bindSql(this.db,
      `INSERT INTO runner_leases (lease_key, owner_id, lease_until, updated_at, lease_epoch)
         VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(lease_key) DO UPDATE SET
           owner_id = excluded.owner_id,
           lease_until = excluded.lease_until,
           updated_at = excluded.updated_at,
           lease_epoch = runner_leases.lease_epoch + 1
         WHERE runner_leases.lease_until < ? OR runner_leases.owner_id = excluded.owner_id`,
      key, owner, until, nowSec, nowSec).run();
    return changes(res) === 1;
  }

  async getRunnerLease(leaseKey) {
    const row = await this.db.prepare('SELECT lease_key,owner_id,lease_until,lease_epoch FROM runner_leases WHERE lease_key = ?')
      .bind(String(leaseKey || '').trim()).first();
    if (!row) return null;
    return { key: row.lease_key, owner: row.owner_id, until: Number(row.lease_until), epoch: Number(row.lease_epoch) };
  }

  async renewRunnerLease(leaseKey, ownerId, ttlSec = 120, nowSec = Math.floor(Date.now() / 1000), expectedEpoch = null) {
    const until = Number(nowSec) + Math.max(10, Number(ttlSec || 120));
    const epochGuard = expectedEpoch === null || expectedEpoch === undefined ? '' : ' AND lease_epoch = ?';
    // 已过期的租约不允许被旧 owner 续租复活；否则「到期但无人接管」的进程可借续租重新写入。
    const args = [until, nowSec, String(leaseKey || '').trim(), String(ownerId || '').trim(), Number(nowSec)];
    if (epochGuard) args.push(Number(expectedEpoch));
    const res = await this.db
      .prepare(`UPDATE runner_leases SET lease_until = ?, updated_at = ? WHERE lease_key = ? AND owner_id = ? AND lease_until > ?${epochGuard}`)
      .bind(...args)
      .run();
    return changes(res) === 1;
  }

  async releaseRunnerLease(leaseKey, ownerId, expectedEpoch = null) {
    const epochGuard = expectedEpoch === null || expectedEpoch === undefined ? '' : ' AND lease_epoch = ?';
    // 软释放：保留 lease 行（尤其 lease_epoch 水位），只清空 owner 并把到期时间置 0。
    // 若 DELETE 整行，下次 acquire 会从 epoch=1 重新开始，旧进程持有 epoch=1 的陈旧快照
    // 将再次匹配并回写资金状态（ABA 问题）。保留水位使 epoch 单调递增永不回退。
    const args = [String(leaseKey || '').trim(), String(ownerId || '').trim()];
    if (epochGuard) args.push(Number(expectedEpoch));
    const res = await this.db
      .prepare(`UPDATE runner_leases SET owner_id = '', lease_until = 0, updated_at = ? WHERE lease_key = ? AND owner_id = ?${epochGuard}`)
      .bind(Math.floor(Date.now() / 1000), ...args)
      .run();
    return changes(res) === 1;
  }

  async markPayoutSent(payoutId, kind, orderId, inboundTxHash, txHash, nowSec, opts = {}) {
    const guard = this._payoutOptimisticGuard({ ...opts, nowSec });
    const linked = this._payoutLinkedOrderGuard(payoutId, 'SENT', nowSec, opts);
    const stmts = [
      this.db
        .prepare(`UPDATE presale_payouts SET status = 'SENT', tx_hash = COALESCE(?, tx_hash), ambiguous = 0, last_error = NULL, updated_at = ? WHERE payout_id = ? AND status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT')${guard.sql}`)
        .bind(txHash || null, nowSec, payoutId, ...guard.vals),
    ];
    if (orderId && !isOpening(orderId)) {
      if (kind === 'A9') {
        stmts.push(
          this.db
            .prepare(`UPDATE presale_orders SET status = 'PAYOUT_SENT', payout_tx_hash = COALESCE(?, payout_tx_hash), last_error = NULL, updated_at = ? WHERE order_id = ? AND status IN ('PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT')${linked.sql}`)
            .bind(txHash || null, nowSec, orderId, ...linked.vals),
        );
      } else if (inboundTxHash) {
        stmts.push(
          this.db
            .prepare(`UPDATE presale_orders SET status = 'REFUND_SENT', payout_tx_hash = COALESCE(?, payout_tx_hash), last_error = NULL, updated_at = ? WHERE order_id = ? AND inbound_tx_hash = ? AND status IN ('REFUND_PENDING', 'REFUND_SENT')${linked.sql}`)
            .bind(txHash || null, nowSec, orderId, inboundTxHash, ...linked.vals),
        );
      }
    }
    const out = await this.db.batch(stmts);
    // Preserve SENT and its hash if the linked order moved to review in flight.
    // Report the conflict so the caller reconciles instead of resending.
    return changes(out?.[0]) === 1 && (isOpening(orderId) || stmts.length === 1 || changes(out?.[1]) === 1);
  }

  async markPayoutRetry(payoutId, kind, orderId, inboundTxHash, { ambiguous = false, lastError = null } = {}, nowSec, opts = {}) {
    const guard = this._payoutOptimisticGuard({ ...opts, nowSec });
    const linked = this._payoutLinkedOrderGuard(payoutId, 'RETRY', nowSec, opts);
    const stmts = [
      this.db
        .prepare(`UPDATE presale_payouts SET status = 'RETRY', ambiguous = ?, last_error = ?, updated_at = ? WHERE payout_id = ? AND status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT')${guard.sql}`)
        .bind(ambiguous ? 1 : 0, lastError, nowSec, payoutId, ...guard.vals),
    ];
    if (orderId && !isOpening(orderId)) {
      if (kind === 'A9') {
        stmts.push(
          this.db
            .prepare(`UPDATE presale_orders SET status = 'PAYOUT_RETRY', last_error = ?, updated_at = ? WHERE order_id = ? AND status IN ('PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT')${linked.sql}`)
            .bind(lastError, nowSec, orderId, ...linked.vals),
        );
      } else if (inboundTxHash) {
        stmts.push(
          this.db
            .prepare(`UPDATE presale_orders SET status = 'REFUND_PENDING', last_error = ?, updated_at = ? WHERE order_id = ? AND inbound_tx_hash = ? AND status IN ('REFUND_PENDING', 'REFUND_SENT')${linked.sql}`)
            .bind(lastError, nowSec, orderId, inboundTxHash, ...linked.vals),
        );
      }
    }
    const out = await this.db.batch(stmts);
    return changes(out?.[0]) === 1;
  }

  async markPayoutNeedsReview(payoutId, kind, orderId, inboundTxHash, reason, nowSec, opts = {}) {
    const guard = this._payoutOptimisticGuard({ ...opts, nowSec });
    const linked = this._payoutLinkedOrderGuard(payoutId, 'NEEDS_REVIEW', nowSec, opts);
    const stmts = [
      this.db
        .prepare(`UPDATE presale_payouts SET status = 'NEEDS_REVIEW', last_error = ?, updated_at = ? WHERE payout_id = ? AND status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT')${guard.sql}`)
        .bind(reason, nowSec, payoutId, ...guard.vals),
    ];
    if (orderId && !isOpening(orderId)) {
      if (kind === 'A9') {
        stmts.push(
          this.db
            .prepare(`UPDATE presale_orders SET status = 'NEEDS_REVIEW', last_error = ?, updated_at = ? WHERE order_id = ? AND status IN ('PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT')${linked.sql}`)
            .bind(reason, nowSec, orderId, ...linked.vals),
        );
      } else if (inboundTxHash) {
        stmts.push(
          this.db
            .prepare(`UPDATE presale_orders SET status = 'NEEDS_REVIEW', last_error = ?, updated_at = ? WHERE order_id = ? AND inbound_tx_hash = ? AND status IN ('REFUND_PENDING', 'REFUND_SENT')${linked.sql}`)
            .bind(reason, nowSec, orderId, inboundTxHash, ...linked.vals),
        );
      }
    }
    const out = await this.db.batch(stmts);
    return changes(out?.[0]) === 1;
  }

  async completeA9(payoutId, orderId, txHash, credit, nowSec, opts = {}) {
    const payout = await this.getPayout(payoutId);
    if (!payout || payout.kind !== 'A9' || payout.orderId !== orderId
        || !validA9Receipt(opts.a9Receipt, txHash, payout)) return false;
    const guard = this._payoutOptimisticGuard({ ...opts, nowSec });
    if (isOpening(orderId)) return completeOpening(this.db, payout, opts.a9Receipt, nowSec, guard, opts.opening);
    const linked = this._payoutLinkedOrderGuard(payoutId, 'CONFIRMED', nowSec, opts);
    // Inventory accounting uses the sender's debit; the order receipt links the buyer's credit.
    const stmts = [
      this.db
        .prepare(`UPDATE presale_payouts SET status = 'CONFIRMED', tx_hash = ?, ambiguous = 0, last_error = NULL, updated_at = ?
          WHERE payout_id = ? AND kind = 'A9' AND order_id = ? AND recipient = ? AND amount = ?
          AND status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT')
          AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND status IN ('PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT'))${guard.sql}`)
        .bind(opts.a9Receipt.senderTxHash, nowSec, payoutId, orderId, payout.recipient, payout.amount, orderId, ...guard.vals),
      this.db
        .prepare(`UPDATE presale_orders SET status = 'COMPLETED', payout_tx_hash = ?, last_error = NULL, updated_at = ? WHERE order_id = ? AND status IN ('PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT')${linked.sql}`)
        .bind(txHash, nowSec, orderId, ...linked.vals),
    ];
    // Persist only the validated sender/recipient pair from this successful transition.
    if (await this._hasTable('direct_receipts')) {
      const r = opts.a9Receipt;
      stmts.push(this.db.prepare(directRunnerStatements.receipt)
        .bind(r.messageHash,String(r.queryId),orderId,payoutId,r.senderTxHash,r.recipientTxHash));
    }
    // The frozen 0026 trigger resolves the recipient but leaves unknown SKUs
    // empty. Fill only this new job, inside the same transaction, after the
    // direct receipt has used changes() from the order transition above.
    const completed = await this.getOrder(orderId);
    const referral = completed?.referrerId && blindChestSpec(completed.skuId)?.referralCards[0];
    if (referral) {
      stmts.push(this.db.prepare(`UPDATE quest_card_promo_jobs SET cards_json=?
        WHERE source_ref=? AND channel='CHEST_REFERRAL' AND sku_id=? AND status='PENDING' AND cards_json='[]'
          AND EXISTS (SELECT 1 FROM presale_order_reservations r
            WHERE r.order_id=quest_card_promo_jobs.source_ref AND r.sku_id=quest_card_promo_jobs.sku_id
              AND r.promo_card_status='RESERVED' AND r.promo_card_tier=? AND r.promo_card_count=?)`)
        .bind(JSON.stringify([{...referral,tradable:true,fusable:true}]),orderId,completed.skuId,referral.tier,referral.count));
    }
    if (credit) {
      stmts.push(
        bindSql(this.db,
          `INSERT OR IGNORE INTO presale_referral_credits (order_id, referrer, amount_raw, status, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND status = 'COMPLETED')`,
          credit.orderId, credit.referrer, credit.amountRaw, credit.status, credit.createdAt, credit.updatedAt, orderId),
      );
    }
    if (await this._hasTable('presale_gram_reservations')) {
      stmts.push(
        bindSql(this.db,
          `UPDATE presale_gram_reservations
             SET status = 'FULFILLED', release_reason = 'A9_CONFIRMED', updated_at = ?
             WHERE order_id = ? AND status IN ('RESERVED', 'PAID_ACTIVE', 'REFUND_PENDING')
               AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND status = 'COMPLETED')`,
          nowSec, orderId, orderId),
      );
    }
    const out = await this.db.batch(stmts);
    return changes(out?.[0]) === 1;
  }

  /**
   * 原子确认退款（P0-E）：同一事务中更新退款 payout 为 CONFIRMED，
   * 且仅当 orderId 与 inboundTxHash 绑定吻合且处于 REFUND_PENDING/REFUND_SENT 时才更新该订单为 REFUNDED。
   * 任一步失败整个 batch 回滚，重启后可安全重新核验而不重复广播。
   */
  async completeRefund(payoutId, orderId, inboundTxHash, txHash, nowSec, opts = {}) {
    if (!inboundTxHash || !txHash || payoutId !== 'refund:' + inboundTxHash) return false;
    const guard = this._payoutOptimisticGuard({ ...opts, nowSec });
    const stmts = [
      this.db.prepare(
        `UPDATE presale_payouts SET status = 'CONFIRMED', tx_hash = ?, ambiguous = 0, last_error = NULL, updated_at = ?
         WHERE payout_id = ? AND kind = 'REFUND' AND order_id IS ? AND inbound_tx_hash = ?
           AND status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT')${guard.sql}
           AND EXISTS (SELECT 1 FROM presale_inbound_txs i
             WHERE i.tx_hash = presale_payouts.inbound_tx_hash
               AND COALESCE(i.refund_to, i.sender) = presale_payouts.recipient)
           AND (order_id IS NULL OR EXISTS (SELECT 1 FROM presale_orders o
             WHERE o.order_id = presale_payouts.order_id AND o.inbound_tx_hash = presale_payouts.inbound_tx_hash
               AND o.refund_ton_nano = presale_payouts.amount AND o.status IN ('REFUND_PENDING', 'REFUND_SENT')))`,
      ).bind(txHash, nowSec, payoutId, orderId ?? null, inboundTxHash, ...guard.vals),
    ];
    if (orderId) {
      stmts.push(
        bindSql(this.db,
          `UPDATE presale_orders SET status = 'REFUNDED', payout_tx_hash = ?, last_error = NULL, updated_at = ?
           WHERE order_id = ? AND inbound_tx_hash = ? AND status IN ('REFUND_PENDING', 'REFUND_SENT')
             AND changes() = 1`,
          txHash, nowSec, orderId, inboundTxHash),
        // A zero-row order update is not a D1 batch error. Use the NOT NULL
        // constraint to roll back an otherwise isolated payout confirmation.
        bindSql(this.db,
          `UPDATE presale_payouts SET status = NULL
           WHERE payout_id = ? AND status = 'CONFIRMED' AND tx_hash = ? AND updated_at = ?
             AND changes() = 0 AND NOT EXISTS (SELECT 1 FROM presale_orders
               WHERE order_id = ? AND inbound_tx_hash = ? AND status = 'REFUNDED' AND payout_tx_hash = ?)`,
          payoutId, txHash, nowSec, orderId, inboundTxHash, txHash),
      );
      if (opts.directRefundVerified && await this._hasTable('direct_refunds')) {
        stmts.push(bindSql(this.db, directRunnerStatements.refund, payoutId,txHash,nowSec));
      }
      if (await this._hasTable('presale_gram_reservations')) {
        stmts.push(
          bindSql(this.db,
            `UPDATE presale_gram_reservations
             SET status = 'REFUNDED', release_reason = 'REFUND_CONFIRMED', updated_at = ?
             WHERE order_id = ? AND status IN ('RESERVED', 'PAID_ACTIVE', 'REFUND_PENDING')
               AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND status = 'REFUNDED')`,
            nowSec, orderId, orderId),
        );
      }
    }
    const out = await this.db.batch(stmts);
    return changes(out?.[0]) === 1 && (!orderId || changes(out?.[1]) === 1);
  }

  async listCredits(status) {
    const res = await bindSql(this.db, 'SELECT * FROM presale_referral_credits WHERE status = ?', status).all();
    return (res?.results || []).map(rowToCredit);
  }

  async getCredit(orderId) {
    return rowToCredit(await bindSql(this.db, 'SELECT * FROM presale_referral_credits WHERE order_id = ?', orderId).first());
  }

  async claimCredit(orderId, from, to, nowSec) {
    const res = await bindSql(this.db,
      'UPDATE presale_referral_credits SET status = ?, updated_at = ? WHERE order_id = ? AND status = ?',
      to, nowSec, orderId, from).run();
    return changes(res) === 1;
  }

  async patchCredit(orderId, patch) {
    await bindSql(this.db,
      'UPDATE presale_referral_credits SET status = ?, updated_at = ? WHERE order_id = ?',
      patch.status, patch.updatedAt, orderId).run();
  }

  async _assertOrderSchema() {
    const schema = await this.db.prepare(`
      SELECT
        EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'presale_order_reservations') AS has_reservations,
        EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hot_wallet_payout_debits') AS has_payout_debits
    `).first();
    if (!schema?.has_reservations) {
      throw new PresaleError(
        'MIGRATION_0017_REQUIRED',
        'presale_order_reservations 表缺失，请先执行 0017_actuarial_reservations_and_vouchers.sql 迁移',
      );
    }
    if (!schema.has_payout_debits) {
      throw new PresaleError(
        'MIGRATION_0018_REQUIRED',
        'hot_wallet_payout_debits 表缺失，请先执行 0018_hot_wallet_payout_debits.sql 迁移',
      );
    }
  }

  async getReservation(orderId) {
    try {
      const row = await bindSql(this.db, 'SELECT * FROM presale_order_reservations WHERE order_id = ? LIMIT 1', orderId).first();
      return rowToReservation(row);
    } catch (e) {
      if (isMissingTableErr(e)) return null;
      throw e;
    }
  }

  // Only exact sender-wallet debits at or before this balance's chain position are covered.
  _confirmedPayoutGuard(snap, payoutTable) {
    if (!snap?.walletLt) return { sql: "OR status = 'CONFIRMED'", args: [] };
    return {
      sql: `OR (status = 'CONFIRMED' AND NOT EXISTS (
        SELECT 1 FROM hot_wallet_payout_debits d
        WHERE d.network = ? AND d.jetton_master = ? AND d.jetton_wallet = ?
          AND d.tx_hash = ${payoutTable}.tx_hash
          AND (length(d.debit_lt) < length(?) OR (length(d.debit_lt) = length(?) AND d.debit_lt <= ?))
      ))`,
      args: [snap.network, addressKey(snap.jettonMaster), snap.jettonWallet, snap.walletLt, snap.walletLt, snap.walletLt],
    };
  }

  _legacyBudgetHoldSql() {
    return `SELECT COALESCE(SUM(${hiExpr('recorded_raw')}), 0) AS sum_hi,
                   COALESCE(SUM(${loExpr('recorded_raw')}), 0) AS sum_lo
            FROM actuarial_reconciliation_items
            WHERE category IN ('LEGACY_PRESALE_UNRESERVED', 'LEGACY_REFERRAL_CREDITING_REVIEW') AND status = 'OPEN'`;
  }

  async _sumOpenLegacyUnreservedPresaleBudget() {
    const row = await this.db.prepare(this._legacyBudgetHoldSql()).first();
    return BigInt(row.sum_hi) * DEC9 + BigInt(row.sum_lo);
  }

  async _sealedSupply() {
    // Once opened, the payout row (including debit reconciliation) takes over.
    return await this._hasTable('presale_box_items')
      ? `UNION ALL SELECT ${hiExpr('a9_raw')},${loExpr('a9_raw')} FROM presale_box_items WHERE opening_id IS NULL` : '';
  }

  async _presaleOutstandingA9(nowSec, presaleSnap) {
    const confirmedGuard = this._confirmedPayoutGuard(presaleSnap, 'presale_payouts');
    const sealed = await this._sealedSupply();
    const row = await this.db
      .prepare(
        `SELECT
           COALESCE(SUM(hi_v), 0) AS sum_hi,
           COALESCE(SUM(lo_v), 0) AS sum_lo
         FROM (
           SELECT ${hiExpr('amount')} AS hi_v, ${loExpr('amount')} AS lo_v
           FROM presale_payouts
           WHERE kind = 'A9' AND (
             status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW')
             ${confirmedGuard.sql}
           ) ${sealed}
           UNION ALL
           SELECT
             ${hiExpr('o.a9_amount_raw')} + ${hiExpr(`COALESCE(
               CASE WHEN r.bonus_status = 'SETTLED' THEN r.settled_bonus_raw
                    WHEN r.bonus_status = 'RESERVED' THEN r.reserved_bonus_raw
                    WHEN o.bonus_rolled = 1 THEN o.bonus_a9_raw
                    ELSE '0' END, '0')`)} AS hi_v,
             ${loExpr('o.a9_amount_raw')} + ${loExpr(`COALESCE(
               CASE WHEN r.bonus_status = 'SETTLED' THEN r.settled_bonus_raw
                    WHEN r.bonus_status = 'RESERVED' THEN r.reserved_bonus_raw
                    WHEN o.bonus_rolled = 1 THEN o.bonus_a9_raw
                    ELSE '0' END, '0')`)} AS lo_v
           FROM presale_orders o
           LEFT JOIN presale_order_reservations r ON r.order_id = o.order_id
           WHERE (
             (o.status IN ('PENDING_PAYMENT', 'PENDING_TON') AND (o.expires_at = 0 OR o.expires_at >= ?))
             OR o.status IN ('PAYMENT_CONFIRMED', 'NEEDS_REVIEW', 'PAID_A9')
           )
           AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id = o.order_id AND p.kind = 'A9')
         )`,
      )
      .bind(...confirmedGuard.args, nowSec)
      .first();
    return BigInt(row?.sum_hi || 0) * DEC9 + BigInt(row?.sum_lo || 0);
  }

  /**
   * Single D1 transaction (db.batch) for creating a payable mall order:
   * - Enforces pool cap, optional personal quota, presale hot-wallet inventory, promo hot-wallet inventory,
   *   and presale_promo (48,000,000 A9) budget reservation atomically (protecting open legacy obligations).
   * - Any 0-row SQL update or concurrent conflict triggers a NOT NULL rollback of the ENTIRE batch.
   * - Requires the order reservation and payout debit tables before accepting any new order.
   */
  async _hasTable(tableName) {
    try {
      const row = await bindSql(this.db,
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", tableName).first();
      return row?.ok === 1;
    } catch (error) {
      // 受限生产容器 D1 bridge（未放行直购表白名单）会返回 STATEMENT_DENIED；
      // 仅对 direct_* 只读探测返回 false，已迁移直购库仍有数据库触发器强制 fail-closed。
      if (String(tableName).startsWith('direct_') && String(error?.message || '').includes('STATEMENT_DENIED')) {
        return false;
      }
      throw error;
    }
  }

  /**
   * 仅作诊断与对账汇总使用；正式并发资金保护已直接下沉到 createOrderAtomic 的单语句 SQL WHERE 中。
   */
  async _presaleOutstandingGramNano(nowSec, gasOnly = false) {
    let sum = 0n;
    const payoutRows = await this.db.prepare(
      `SELECT kind, amount, order_id FROM presale_payouts
       WHERE status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW')`,
    ).all();
    const payoutOrderIds = new Set();
    for (const r of (payoutRows?.results || [])) {
      if (r.kind === 'REFUND') {
        sum += BigInt(r.amount || 0) + REFUND_GAS_FEE_NANO;
        if (r.order_id) payoutOrderIds.add(r.order_id);
      } else if (r.kind === 'A9') {
        sum += BigInt(JETTON_TRANSFER_GAS_NANO);
        if (r.order_id) payoutOrderIds.add(r.order_id);
      }
    }
    const sealed = await this._hasTable('presale_box_items');
    const orderRows = await bindSql(this.db,
      `SELECT order_id, status, ton_nano, checkout_quote_json,
         ${sealed ? "(SELECT COUNT(*) FROM presale_box_items i WHERE i.order_id=o.order_id AND i.opening_id IS NULL)" : "NULL"} AS sealed_count
         FROM presale_orders o
       WHERE ${unpaidGramSql(await this._hasTable('presale_gram_reservations'))}
          OR status IN ('BOX_STORED', 'PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT',
                        'NEEDS_REVIEW', 'PAYMENT_EXCEPTION', 'REFUND_PENDING', 'REFUND_SENT', 'PAID_A9')`,
      LATE_PAYMENT_RESERVE_GRACE_SEC, nowSec).all();
    for (const r of (orderRows?.results || [])) {
      if (payoutOrderIds.has(r.order_id)) continue;
      let payTon = BigInt(r.ton_nano || 0) + DELIVERY_GAS_FEE_NANO;
      let boxCount = 1;
      if (r.checkout_quote_json) {
        try {
          const q = JSON.parse(r.checkout_quote_json);
          if (Number.isInteger(q?.quantity)) boxCount = q.quantity;
          if (q?.payTonNano && /^\d+$/.test(String(q.payTonNano))) payTon = BigInt(q.payTonNano);
        } catch {}
      }
      const principal = gasOnly && !['NEEDS_REVIEW','PAYMENT_EXCEPTION','REFUND_PENDING','REFUND_SENT'].includes(r.status) ? 0n : payTon;
      sum += principal + BigInt(JETTON_TRANSFER_GAS_NANO) * BigInt(r.status==='BOX_STORED' ? r.sealed_count ?? boxCount : boxCount);
    }
    return sum;
  }

  _gramReserveWhereFragment(gramCapNano, newGramNeed, nowSec, hasGramReserveTable, gasOnly, vault) {
    const deliveries = `CASE
      ${vault ? "WHEN o.status='BOX_STORED' THEN (SELECT COUNT(*) FROM presale_box_items i WHERE i.order_id=o.order_id AND i.opening_id IS NULL)" : ""}
      WHEN json_valid(o.checkout_quote_json) THEN COALESCE(json_extract(o.checkout_quote_json,'$.quantity'),1)
      ELSE 1 END`;
    const addGram = split9(newGramNeed);
    const capGram = split9(gramCapNano);
    // Gas-only removes hypothetical refunds. Actual refunds and review cases still reserve principal.
    const quotePayExpr = `CASE
      ${gasOnly ? "WHEN o.status NOT IN ('NEEDS_REVIEW','PAYMENT_EXCEPTION','REFUND_PENDING','REFUND_SENT') THEN '0'" : ''}
      WHEN o.checkout_quote_json IS NOT NULL
        AND json_valid(o.checkout_quote_json)
        AND json_extract(o.checkout_quote_json, '$.payTonNano') IS NOT NULL
        AND CAST(json_extract(o.checkout_quote_json, '$.payTonNano') AS TEXT) GLOB '[0-9]*'
        AND CAST(json_extract(o.checkout_quote_json, '$.payTonNano') AS TEXT) NOT GLOB '*[^0-9]*'
      THEN CAST(json_extract(o.checkout_quote_json, '$.payTonNano') AS TEXT)
      ELSE NULL
    END`;
    const sql = `
           AND EXISTS (
             SELECT 1 FROM (
               SELECT
                 (COALESCE(SUM(hi_g), 0) + CAST(? AS INTEGER)
                   + (COALESCE(SUM(lo_g), 0) + CAST(? AS INTEGER)) / 1000000000) AS tot_hi,
                 ((COALESCE(SUM(lo_g), 0) + CAST(? AS INTEGER)) % 1000000000) AS tot_lo
               FROM (
                 SELECT
                   ${hiExpr('amount')} AS hi_g,
                   ${loExpr('amount')} + CAST(? AS INTEGER) AS lo_g
                 FROM presale_payouts
                 WHERE kind = 'REFUND'
                   AND status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW')
                 UNION ALL
                 SELECT
                   0 AS hi_g,
                   CAST(? AS INTEGER) AS lo_g
                 FROM presale_payouts
                 WHERE kind = 'A9'
                   AND status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW')
                 UNION ALL
                 SELECT
                   CASE WHEN (${quotePayExpr}) IS NOT NULL THEN ${hiExpr(`(${quotePayExpr})`)} ELSE ${hiExpr('o.ton_nano')} END AS hi_g,
                   CASE WHEN (${quotePayExpr}) IS NOT NULL
                        THEN ${loExpr(`(${quotePayExpr})`)} + CAST(? AS INTEGER) * (${deliveries})
                        ELSE ${loExpr('o.ton_nano')} + CAST(? AS INTEGER) + CAST(? AS INTEGER)
                   END AS lo_g
                 FROM presale_orders o
                 WHERE (
                   ${unpaidGramSql(hasGramReserveTable)}
                   OR o.status IN ('BOX_STORED', 'PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT',
                                   'NEEDS_REVIEW', 'PAYMENT_EXCEPTION', 'REFUND_PENDING', 'REFUND_SENT', 'PAID_A9')
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM presale_payouts p
                   WHERE p.order_id = o.order_id
                     AND p.status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW')
                 )
               )
             ) WHERE tot_hi < CAST(? AS INTEGER) OR (tot_hi = CAST(? AS INTEGER) AND tot_lo <= CAST(? AS INTEGER))
           )`;
    const args = [
      addGram.hi, addGram.lo, addGram.lo,
      REFUND_GAS_FEE_NANO.toString(),
      JETTON_TRANSFER_GAS_NANO.toString(),
      JETTON_TRANSFER_GAS_NANO.toString(),
      DELIVERY_GAS_FEE_NANO.toString(),
      JETTON_TRANSFER_GAS_NANO.toString(),
      String(LATE_PAYMENT_RESERVE_GRACE_SEC),
      nowSec,
      capGram.hi, capGram.hi, capGram.lo,
    ];
    return { sql, args };
  }

  async createOrderAtomic(o, resv, { guardOrdinary = false, requireHeartbeat = false, capA9Raw, userQuotaNano, nowSec, budgetLedger = null, inventorySnapshot = null, gasOnly = false } = {}) {
    await this._assertOrderSchema();

    const quote = readCheckoutQuote(o);
    const version = chestRewardVersion(quote);
    if (o.skuId && !version) throw new PresaleError('INVALID_CHECKOUT_QUOTE', '订单赠卡版本待核实', 503);
    const blind = blindChestSpec(o.skuId);
    const blindRunner = blindBoxRunnerSql(o.skuId, {
      network: quote?.network, vault: !!quote?.quantity, required: o.direct || guardOrdinary || requireHeartbeat,
    });
    if (quote?.quantity && (!await this._hasTable('presale_box_items') ||
        (hasRewardIds(o.skuId) && !await this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='trigger'
          AND name IN ('lock_box_reward_id','require_box_quantity','validate_box_reward')
          GROUP BY type HAVING count(*)=3`).first())))
      throw new PresaleError('BOX_VAULT_UNAVAILABLE', '秘境金库暂不可用', 503);
    if (blind) {
      const promo = o.referrerId ? blind.referralCards[0] : null;
      if (version !== BLIND_CHEST_VERSION || resv.skuId !== o.skuId ||
          resv.bonusStatus !== 'RESERVED' || String(resv.reservedBonusRaw) !== quote.maxBoostA9Raw ||
          resv.promoCardTier !== (promo?.tier ?? null) || resv.promoCardCount !== (promo?.count ?? 0) * (quote.quantity ?? 1) ||
          resv.promoCardStatus !== (promo ? 'RESERVED' : 'NONE')) {
        throw new PresaleError('INVALID_CHECKOUT_QUOTE', '秘境预留与报价不一致', 503);
      }
    }
    const cardRequirements = o.skuId ? maximumChestCardRequirements(o.skuId, version, quote?.quantity) : null;
    let seasonal=false;
    if(blind && this.businessNetwork){
      // The client never chooses the stock policy. Legacy lookup ran before this point.
      if(!quote?.quantity || quote.network!==this.businessNetwork ||
         !await this.db.prepare('SELECT 1 FROM business_profile WHERE id=1 AND network=?').bind(quote.network).first())
        return {ok:false,code:'SEASON_UNAVAILABLE',message:'秘境库存暂不可用'};
      seasonal=true;
    } else if(blind && quote?.quantity) {
      if(await this._hasTable('business_profile'))return {ok:false,code:'SEASON_UNAVAILABLE',message:'请核对秘境版本'};
      seasonal=quote.network==='testnet' && await this._hasTable('p0_season');
    }
    const finite=POOL_SKUS.includes(o.skuId);
    const stale={ok:false,code:'POOL_CHANGED',message:'奖池已变化或正在结算，请刷新后重新确认'};
    if(finite&&(!this.businessNetwork||!seasonal||!await this._hasTable('f40_stock')))return stale;
    let cardRound = 1;
    if (cardRequirements) {
      try {
        await this.db.prepare('SELECT 1 FROM quest_card_supply_reservations LIMIT 1').first();
      } catch (error) {
        if (isMissingTableErr(error)) return { ok: false, code: 'MIGRATION_0038_REQUIRED', message: '宝箱库存暂不可用' };
        throw error;
      }
      if (resv.promoCardStatus === 'RESERVED' && resv.promoCardTier && Number(resv.promoCardCount) > 0) {
        let quota;
        try {
          quota = await this.db.prepare("SELECT cap_count,reserved_count,minted_count FROM quest_card_promo_quotas WHERE channel='CHEST_REFERRAL' AND tier=?")
            .bind(resv.promoCardTier).first();
        } catch (error) {
          if (isMissingTableErr(error)) return { ok: false, code: 'PROMO_CARD_QUOTA_UNAVAILABLE', message: '冲关卡额度暂不可用' };
          throw error;
        }
        if (!quota || Number(quota.reserved_count) + Number(quota.minted_count) + Number(resv.promoCardCount) > Number(quota.cap_count)) {
          return { ok: false, code: 'PROMO_CARD_QUOTA_EXHAUSTED', message: '邀请奖励额度不足' };
        }
      }
      const legacy = await this.db.prepare(`SELECT o.order_id FROM presale_orders o
        LEFT JOIN quest_card_chest_jobs j ON j.order_id = o.order_id
        WHERE o.sku_id IS NOT NULL AND o.status NOT IN ('EXPIRED','CANCELLED','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE','DUST_IGNORED')
          AND (o.status <> 'COMPLETED' OR j.status IS NULL OR j.status <> 'DONE')
          AND o.sku_id NOT IN ('${POOL_SKUS.join("','")}')
          AND NOT EXISTS (SELECT 1 FROM quest_card_supply_reservations r
            WHERE r.owner_type='CHEST' AND r.owner_ref=o.order_id)
        LIMIT 1`).first();
      if (legacy) return { ok: false, code: 'CARD_INVENTORY_RECONCILIATION_REQUIRED', message: '历史宝箱订单待核对，请稍后重试' };
      const current = await this.db.prepare('SELECT MAX(round_id) AS round_id FROM rounds_cache WHERE stake_open_at > 0 AND stake_open_at <= ?').bind(nowSec).first();
      if(finite&&!(current?.round_id>=1&&current.round_id<=10))return stale;
      cardRound = Math.max(1, Number(current?.round_id || 1));
      if (!Number.isSafeInteger(cardRound) || cardRound > (seasonal ? 53 : 10)) return { ok: false, code: 'CARD_SUPPLY_EXHAUSTED', message: '本批宝箱卡片库存暂不可用' };
    }

    const addA9 = split9(o.a9AmountRaw);
    const capA9 = split9(capA9Raw);
    const hasUserQuota = userQuotaNano !== null && userQuotaNano !== undefined;
    const newPresaleNeed = BigInt(o.a9AmountRaw) + BigInt(resv.reservedBonusRaw || 0n);
    // 购箱返佣已切冲关卡：不再在 presale_promo 预留现金返佣，也不再检查 promo 热钱包库存
    const budgetNeed = BigInt(resv.reservedBonusRaw || 0n);
    const needCardReserve = resv.promoCardStatus === 'RESERVED' && Boolean(resv.promoCardTier) && Number(resv.promoCardCount || 0) > 0;
    if (needCardReserve) {
      try {
        await this.db.prepare('SELECT 1 FROM quest_card_promo_quotas LIMIT 1').first();
      } catch (e) {
        if (isMissingTableErr(e)) {
          return { ok: false, code: 'PROMO_CARD_QUOTA_UNAVAILABLE', message: 'quest_card_promo_quotas 表缺失，请先执行 0025 迁移' };
        }
        throw e;
      }
    }

    const bonusColExpr = `COALESCE(
      CASE WHEN r.bonus_status = 'SETTLED' THEN r.settled_bonus_raw
           WHEN r.bonus_status = 'RESERVED' THEN r.reserved_bonus_raw
           WHEN o.bonus_rolled = 1 THEN o.bonus_a9_raw
           ELSE '0' END, '0')`;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const legacyProtectedRaw = budgetNeed > 0n ? await this._sumOpenLegacyUnreservedPresaleBudget() : 0n;
      const budgetPrep = budgetNeed > 0n && budgetLedger && typeof budgetLedger.prepareAtomicReserve === 'function'
        ? await budgetLedger.prepareAtomicReserve('presale_promo', budgetNeed, nowSec, {
          extraReservedRaw: legacyProtectedRaw, requireExisting: Boolean(blind),
        })
        : null;
      if (blind && !budgetPrep) throw new PresaleError('BUDGET_LEDGER_REQUIRED', '秘境加赠预算暂不可用', 503);
      if (blind && BigInt(budgetPrep.nextSpentStr) + legacyProtectedRaw > (finite?90000000000000000n:BigInt(PROMO_BUDGET_BUCKETS.presale_promo)))
        throw new PresaleError('PROMO_BUDGET_EXHAUSTED', '本档秘境加赠预算不足');

      let whereClause = `WHERE EXISTS (
             SELECT 1 FROM (
               SELECT
                 (COALESCE(SUM(${hiExpr('a9_amount_raw')}), 0) + CAST(? AS INTEGER)
                   + (COALESCE(SUM(${loExpr('a9_amount_raw')}), 0) + CAST(? AS INTEGER)) / 1000000000) AS tot_hi,
                 ((COALESCE(SUM(${loExpr('a9_amount_raw')}), 0) + CAST(? AS INTEGER)) % 1000000000) AS tot_lo
               FROM presale_orders WHERE ${RESERVING_SQL}
             ) WHERE tot_hi < CAST(? AS INTEGER) OR (tot_hi = CAST(? AS INTEGER) AND tot_lo <= CAST(? AS INTEGER))
           )`;
      const tailArgs = [addA9.hi, addA9.lo, addA9.lo, nowSec, capA9.hi, capA9.hi, capA9.lo];
      if (blindRunner) whereClause += ` AND EXISTS (${blindRunner})`;
      if (blind) {
        // Recheck both cap and spend in the same write. A missing ledger
        // would otherwise cause an UPDATE of zero rows, not a rollback.
        whereClause += ` AND EXISTS (SELECT 1 FROM promo_budget_ledger WHERE bucket_key='presale_promo'
            AND cap_raw=? AND spent_raw=?)`;
        tailArgs.push(budgetPrep.capRaw, budgetPrep.curSpentStr);
      }

      whereClause += ` AND (SELECT COUNT(*) FROM presale_orders
        WHERE (wallet_key = ? OR (wallet_key IS NULL AND ${matchesWallet('wallet_address')}))
          AND status IN ('PENDING_PAYMENT', 'PENDING_TON') AND (expires_at = 0 OR expires_at >= ?)) < ?`;
      tailArgs.push(o.walletKey, walletForms(o.walletKey), nowSec, MAX_UNPAID_ORDERS_PER_WALLET);
      const conflict = guardOrdinary ? await ordinaryCheckoutConflict(this.db, o) : null;
      if (conflict) {
        whereClause += ` AND NOT EXISTS (${conflict.sql})`;
        tailArgs.push(...conflict.args);
      }

      if (hasUserQuota) {
        const addTon = split9(o.tonNano);
        const capTon = split9(userQuotaNano);
        whereClause += `
           AND EXISTS (
             SELECT 1 FROM (
               SELECT
                 (COALESCE(SUM(${hiExpr('ton_nano')}), 0) + CAST(? AS INTEGER)
                   + (COALESCE(SUM(${loExpr('ton_nano')}), 0) + CAST(? AS INTEGER)) / 1000000000) AS tot_hi,
                 ((COALESCE(SUM(${loExpr('ton_nano')}), 0) + CAST(? AS INTEGER)) % 1000000000) AS tot_lo
               FROM presale_orders
               WHERE (wallet_key = ? OR (wallet_key IS NULL AND ${matchesWallet('wallet_address')})) AND ${RESERVING_SQL}
             ) WHERE tot_hi < CAST(? AS INTEGER) OR (tot_hi = CAST(? AS INTEGER) AND tot_lo <= CAST(? AS INTEGER))
           )`;
        tailArgs.push(
          addTon.hi, addTon.lo, addTon.lo, o.walletKey, walletForms(o.walletKey), nowSec, capTon.hi, capTon.hi, capTon.lo,
        );
      }

      if (inventorySnapshot?.presale) {
        const addPresale = split9(newPresaleNeed);
        const capPresale = split9(inventorySnapshot.presale.a9Raw);
        const sealed = await this._sealedSupply();
      const presaleConfirmedGuard = this._confirmedPayoutGuard(inventorySnapshot.presale, 'presale_payouts');
        whereClause += `
           AND EXISTS (
             SELECT 1 FROM (
               SELECT
                 (COALESCE(SUM(hi_v), 0) + CAST(? AS INTEGER)
                   + (COALESCE(SUM(lo_v), 0) + CAST(? AS INTEGER)) / 1000000000) AS tot_hi,
                 ((COALESCE(SUM(lo_v), 0) + CAST(? AS INTEGER)) % 1000000000) AS tot_lo
               FROM (
                 SELECT ${hiExpr('amount')} AS hi_v, ${loExpr('amount')} AS lo_v
                 FROM presale_payouts
                 WHERE kind = 'A9' AND (
                   status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW')
                   ${presaleConfirmedGuard.sql}
                 ) ${sealed}
                 UNION ALL
                 SELECT
                   ${hiExpr('o.a9_amount_raw')} + ${hiExpr(bonusColExpr)} AS hi_v,
                   ${loExpr('o.a9_amount_raw')} + ${loExpr(bonusColExpr)} AS lo_v
                 FROM presale_orders o
                 LEFT JOIN presale_order_reservations r ON r.order_id = o.order_id
                 WHERE (
                   (o.status IN ('PENDING_PAYMENT', 'PENDING_TON') AND (o.expires_at = 0 OR o.expires_at >= ?))
                   OR o.status IN ('PAYMENT_CONFIRMED', 'NEEDS_REVIEW', 'PAID_A9')
                 )
                 AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id = o.order_id AND p.kind = 'A9')
               )
             ) WHERE tot_hi < CAST(? AS INTEGER) OR (tot_hi = CAST(? AS INTEGER) AND tot_lo <= CAST(? AS INTEGER))
           )`;
        tailArgs.push(
          addPresale.hi, addPresale.lo, addPresale.lo,
          ...presaleConfirmedGuard.args,
          nowSec,
          capPresale.hi, capPresale.hi, capPresale.lo,
        );
      }
      const gramCap = inventorySnapshot?.presale
        ? (inventorySnapshot.presale.gramCapNano
          ?? inventorySnapshot.presale.gramNano
          ?? inventorySnapshot.presale.gramAvailableNano
          ?? null)
        : null;
      const orderQuote = readCheckoutQuote(o);
      const newPayTon = BigInt(orderQuote?.payTonNano ?? (BigInt(o.tonNano || 0n) + DELIVERY_GAS_FEE_NANO));
      const deliveryReserve = BigInt(JETTON_TRANSFER_GAS_NANO) * BigInt(quote?.quantity ?? 1);
      const newGramNeed = (gasOnly ? 0n : newPayTon) + deliveryReserve + DEFAULT_REFUND_RESERVE_BUFFER_NANO + DEFAULT_MIN_GRAM_FLOOR_NANO;
      const hasGramReserveTable = await this._hasTable('presale_gram_reservations');
      if (gramCap !== null && gramCap !== undefined) {
        // 真正的数据库单语句原子并发保护：不再在 JS 中查完余额再写盘。
        const gramWhere = this._gramReserveWhereFragment(BigInt(gramCap), newGramNeed, nowSec, hasGramReserveTable, gasOnly, await this._hasTable('presale_box_items'));
        whereClause += gramWhere.sql;
        tailArgs.push(...gramWhere.args);
      }

      // Never reserve money or cards against a pre-V11 database, including an upgrade race.
      if (finite||REALM_S53_SKUS.includes(o.skuId)) {
        whereClause += ' AND NOT EXISTS (SELECT 1 FROM json_each(?) g WHERE NOT EXISTS ' +
          '(SELECT 1 FROM sqlite_master m WHERE m.type IN (\'trigger\',\'view\') AND m.name=g.key AND m.sql=g.value))';
        tailArgs.push(finite||await this._hasTable('f40_stock')?poolGuards:realmGuards);
      }
      // Tag only rows actually inserted. Missing/partial schema must abort the batch.
      const migrated = !o.direct && await this._hasTable('direct_authorizations');
      const directColumns = o.direct ? ', direct_entry, direct_proof, direct_session' : migrated ? ', direct_entry' : '';
      const directValues = o.direct ? `, CASE WHEN ${directSchemaCheck} THEN 1 ELSE NULL END, ?, ?` :
        migrated ? `, CASE WHEN ${directSchemaCheck} THEN 0 ELSE NULL END` : '';
      const stmts = [
        this.db
          .prepare(
            `INSERT INTO presale_orders
               (order_id, wallet_address, wallet_key, tg_user_id, referrer_id, sku_id, open_mode, ton_nano, a9_amount_raw, memo, status,
                refund_ton_nano, expires_at, created_at, updated_at, checkout_quote_json${directColumns})
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_PAYMENT', '0', ?, ?, ?, ?${directValues}
             ${whereClause}`,
          )
          .bind(
            o.orderId, o.walletAddress, o.walletKey, o.tgUserId, o.referrerId, o.skuId || null, o.openMode || 'INSTANT',
            o.tonNano.toString(), o.a9AmountRaw.toString(), o.memo,
            o.expiresAt, o.createdAt, o.updatedAt, o.checkoutQuoteJson ?? null,
            ...(o.direct ? [directManifest,o.directProof,o.directSession] : migrated ? [directManifest] : []), ...tailArgs,
          ),
        // Statement 2: base_a9_raw is NOT NULL; if Statement 1 inserted 0 rows, subquery returns NULL -> full batch rollback!
        this.db
          .prepare(
            `INSERT INTO presale_order_reservations
               (order_id, sku_id, base_a9_raw, reserved_bonus_raw, settled_bonus_raw, released_bonus_raw,
                reserved_referral_raw, referral_bps, max_boost_bps, bonus_status, referral_status,
                promo_card_tier, promo_card_count, promo_card_status, status,
                legacy_backfilled, snapshot_network, snapshot_jetton_master, snapshot_presale_wallet,
                snapshot_promo_wallet, snapshot_at, created_at, updated_at)
             VALUES (
               ?, ?,
               (SELECT a9_amount_raw FROM presale_orders WHERE order_id = ?${o.direct || guardOrdinary ? ' AND changes()=1' : ''}),
               ?, '0', '0',
               '0', 0, ?, ?, 'NONE',
               ?, ?, ?, 'ACTIVE',
               0, ?, ?, ?, NULL, ?, ?, ?
             )`,
          )
          .bind(
            o.orderId,
            resv.skuId || null,
            o.orderId,
            BigInt(resv.reservedBonusRaw || 0n).toString(),
            Number(resv.maxBoostBps || 0),
            resv.bonusStatus,
            resv.promoCardTier || null,
            Number(resv.promoCardCount || 0),
            resv.promoCardStatus || 'NONE',
            resv.snapshotNetwork || null,
            resv.snapshotJettonMaster || null,
            resv.snapshotPresaleWallet || null,
            resv.snapshotAt ?? null,
            nowSec,
            nowSec,
          ),
      ];

      if (hasGramReserveTable) {
        const totalOrderGram = (gasOnly ? 0n : newPayTon) + deliveryReserve;
        const snapBasis = inventorySnapshot?.presale?.gramBalanceBasis
          ?? (inventorySnapshot?.presale?.gramNano !== null && inventorySnapshot?.presale?.gramNano !== undefined
            ? 'total'
            : (gramCap !== null && gramCap !== undefined ? 'net_fallback' : null));
        // 若 Statement 1 因并发容量/资金不足插入 0 行，(SELECT order_id ...) 返回 NULL，触发整批 NOT NULL 回滚。
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO presale_gram_reservations
                 (order_id, principal_nano, delivery_gas_nano, refund_gas_nano, total_reserved_nano,
                  status, snapshot_gram_nano, snapshot_basis, snapshot_at, release_reason, created_at, updated_at)
               VALUES (
                 (SELECT order_id FROM presale_orders WHERE order_id = ?),
                 ?, ?, ?, ?, 'RESERVED', ?, ?, ?, NULL, ?, ?
               )`,
            )
            .bind(
              o.orderId,
              newPayTon.toString(),
              deliveryReserve.toString(),
              REFUND_GAS_FEE_NANO.toString(),
              totalOrderGram.toString(),
              gramCap !== null && gramCap !== undefined ? BigInt(gramCap).toString() : null,
              snapBasis,
              resv.snapshotAt ?? null,
              nowSec,
              nowSec,
            ),
        );
      }

      if (needCardReserve) {
        const cnt = Number(resv.promoCardCount);
        stmts.push(
          bindSql(this.db,
            `UPDATE quest_card_promo_quotas
               SET reserved_count = reserved_count + ?, updated_at = ?
               WHERE channel = 'CHEST_REFERRAL' AND tier = ?
                 AND (reserved_count + minted_count + ?) <= cap_count
                 AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ?)`,
            cnt, nowSec, resv.promoCardTier, cnt, o.orderId),
          bindSql(this.db,
            `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
               VALUES (?, NULL, CASE WHEN (SELECT changes()) = 1 THEN 'CHEST_REFERRAL_QUOTA_RESERVE' ELSE NULL END, ?, ?, ?)`,
            `qce_r_${o.orderId}_${attempt}`, o.referrerId || null, JSON.stringify({ orderId: o.orderId, tier: resv.promoCardTier, count: cnt }), nowSec),
        );
      }

      let allocated=false;
      if (seasonal) {
        const caps=finite?await poolOrder(this.db,o,quote.quantity):null;
        if(finite&&!caps)return stale;
        const hold = await seasonHold(this.db,o,cardRound,blind,quote.quantity,caps);
        if (hold.reason) return {ok:false,code:'CARD_SUPPLY_EXHAUSTED',message:hold.reason==='paused'?'秘境暂停售卖，原订单仍可查询':hold.reason==='paceFirst'?'本轮余量留给首购':'本轮秘境余量不足，请减少数量或稍后再试'};
        stmts.push(hold.statement);
        if(hold.policy){
          allocated=true;
          stmts.push(...allocate(this.db,o,cardRound,nowSec,hold.policy,
            caps?Object.fromEntries(caps.slice(1).map((n,i)=>['T'+(i+1),n])):cardRequirements,
            needCardReserve?{[resv.promoCardTier]:Number(resv.promoCardCount)}:null,finite));
        }
      }
      if (!allocated && cardRequirements) stmts.push(...buildSupplyReserveStatements(this.db, {
        ownerType: 'CHEST', ownerRef: o.orderId, requirements: cardRequirements, roundId: cardRound, nowSec, seasonal,
      }));
      // 邀请人奖励卡同样占用全局批次库存：与买家掉落在同一批次内预留，取消/退款/过期时一并释放
      if (!allocated && cardRequirements && needCardReserve) stmts.push(...buildSupplyReserveStatements(this.db, {
        ownerType: 'CHEST', ownerRef: `${o.orderId}:ref`, requirements: { [resv.promoCardTier]: Number(resv.promoCardCount) },
        roundId: cardRound, nowSec, seasonal,
      }));

      if (budgetPrep) {
        stmts.push(
          budgetPrep.buildStrictUpdateStmt(
            ` AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ?)
              AND EXISTS (SELECT 1 FROM (${this._legacyBudgetHoldSql()})
                          WHERE sum_hi + sum_lo / 1000000000 = CAST(? AS INTEGER)
                            AND sum_lo % 1000000000 = CAST(? AS INTEGER))`,
            [o.orderId, (legacyProtectedRaw / DEC9).toString(), (legacyProtectedRaw % DEC9).toString()],
          ),
        );
      }

      try {
        await this.db.batch(stmts);
        return { ok: true };
      } catch (e) {
        if (/POOL_CHANGED/.test(String(e)))return stale;
        if (/INVITE_FLOOR|RARE_ROUND_FULL|REWARD_BUDGET|SCOPE_REQUIRED/.test(String(e)))
          return {ok:false,code:'CARD_SUPPLY_EXHAUSTED',message:'本轮可售余量不足，请减少数量或稍后再试。已有订单不受影响。'};
        if (/SEASON_CHANGED/.test(String(e))) continue;
        if(allocated&&/INVENTORY_PENDING/.test(String(e)))return {ok:false,code:'PENDING_ORDER_LIMIT',message:'已有待确认订单，请先查看原订单'};
        if(allocated&&/INVENTORY_SHORT|CHECK constraint failed: v=1/.test(String(e)))
          return {ok:false,code:'CARD_SUPPLY_EXHAUSTED',message:'该档秘境暂时不足，请减少数量或选择其他档位'};
        if (/NOT NULL constraint failed: presale_orders.direct_entry/.test(String(e)))
          return {ok:false,code:'CHECKOUT_CHANNEL_CLOSED'};
        if (/DIRECT_RUNNER_REQUIRED/.test(String(e))) return {ok:false,code:'CHECKOUT_CHANNEL_CLOSED'};
        if (/DIRECT_ORDER_UNRESOLVED/.test(String(e))) return {ok:false,code:'DIRECT_ORDER_UNRESOLVED'};
        if (await this.getOrder(o.orderId)) return { ok: false, code: 'ORDER_EXISTS' };
        if (!isNotNullOrConstraint(e)) throw e;
        // Diagnostic only. Authorization was decided inside INSERT above.
        if (blindRunner && !await this.db.prepare(blindRunner).first())
          throw new PresaleError('PAYOUT_RUNNER_OFFLINE','秘境发货服务暂不可用',503);
        if (conflict && await this.db.prepare(conflict.sql+' LIMIT 1').bind(...conflict.args).first())
          return {ok:false,code:'DIRECT_ORDER_UNRESOLVED'};
        // Check whether promo_budget_ledger CAS conflicted concurrently -> retry with fresh snapshot
        if (budgetPrep && budgetLedger && typeof budgetLedger.getBucket === 'function') {
          const curBucket = blind ? await budgetLedger.readBucket('presale_promo') : await budgetLedger.getBucket('presale_promo');
          if (blind && curBucket?.capRaw !== budgetPrep.capRaw) continue;
          if ((curBucket && curBucket.spentRaw !== budgetPrep.curSpentStr)
              || await this._sumOpenLegacyUnreservedPresaleBudget() !== legacyProtectedRaw) {
            continue;
          }
        }
        // Diagnose exact deterministic rejection reason
        const { reservedA9Raw, userReservedNano } = await this.sumReserved(nowSec, o.walletKey);
        if (hasUserQuota && userReservedNano + BigInt(o.tonNano) > BigInt(userQuotaNano)) {
          return { ok: false, code: 'OVER_QUOTA' };
        }
        if (reservedA9Raw >= BigInt(capA9Raw)) return { ok: false, code: 'SOLD_OUT' };
        if (reservedA9Raw + BigInt(o.a9AmountRaw) > BigInt(capA9Raw)) return { ok: false, code: 'EXCEEDS_POOL' };
        const pendingCount = await this.db.prepare(`SELECT COUNT(*) AS count FROM presale_orders
          WHERE (wallet_key = ? OR (wallet_key IS NULL AND ${matchesWallet('wallet_address')}))
            AND status IN ('PENDING_PAYMENT', 'PENDING_TON') AND (expires_at = 0 OR expires_at >= ?)`)
          .bind(o.walletKey, walletForms(o.walletKey), nowSec).first();
        if (Number(pendingCount?.count || 0) >= MAX_UNPAID_ORDERS_PER_WALLET) return { ok: false, code: 'PENDING_ORDER_LIMIT' };
        if (inventorySnapshot?.presale) {
          const usedPresale = await this._presaleOutstandingA9(nowSec, inventorySnapshot.presale);
          if (usedPresale + newPresaleNeed > inventorySnapshot.presale.a9Raw) {
            return { ok: false, code: 'HOT_WALLET_LOW_INVENTORY' };
          }
          if (gramCap !== null && gramCap !== undefined) {
            const usedGram = await this._presaleOutstandingGramNano(nowSec, gasOnly);
            if (usedGram + newGramNeed > BigInt(gramCap)) {
              return {
                ok: false,
                code: 'HOT_WALLET_LOW_INVENTORY',
                message: 'presale hot-wallet GRAM refund/gas reserve insufficient for concurrent orders',
              };
            }
          }
        }
        if (needCardReserve) {
          const qRow = await bindSql(this.db,
            "SELECT cap_count, reserved_count, minted_count FROM quest_card_promo_quotas WHERE channel = 'CHEST_REFERRAL' AND tier = ?",
            resv.promoCardTier).first()
            .catch(() => null);
          if (!qRow || Number(qRow.reserved_count) + Number(qRow.minted_count) + Number(resv.promoCardCount) > Number(qRow.cap_count)) {
            return { ok: false, code: 'PROMO_CARD_QUOTA_EXHAUSTED', message: `CHEST_REFERRAL 渠道 ${resv.promoCardTier} 冲关卡额度已耗尽` };
          }
        }
        if (cardRequirements) {
          const requiredByTier = { ...cardRequirements };
          if (needCardReserve) requiredByTier[resv.promoCardTier] = (requiredByTier[resv.promoCardTier] || 0) + Number(resv.promoCardCount);
          for (const [tier, count] of Object.entries(requiredByTier)) {
            if (!count) continue;
            const available = await this.db.prepare(`SELECT max_supply - minted_count - COALESCE((
              SELECT SUM(reserved_count) FROM quest_card_supply_reservations r
              WHERE r.batch_id=c.batch_id AND r.pool_key=c.pool_key AND r.status='RESERVED'), 0) AS n
              FROM quest_card_batch_caps c WHERE batch_id='batch_1' AND pool_key=?`).bind(`${tier}_TRADABLE`).first();
            if (!available || Number(available.n) < (blind ? Number(cardRequirements[tier] || 0) : count))
              return { ok: false, code: 'CARD_SUPPLY_EXHAUSTED', message: '冲关卡库存不足' };
            if (Number(available.n) < count)
              return { ok: false, code: 'PROMO_CARD_QUOTA_EXHAUSTED', message: '邀请奖励库存不足' };
          }
          const revised = await this.db.prepare("SELECT 1 FROM quest_card_supply_cap_revisions WHERE batch_id='batch_1'").first();
          for (const [tier, buyerCount] of Object.entries(cardRequirements)) {
            if (!buyerCount) continue;
            const budget = await this.db.prepare(`SELECT b.max_count - (SELECT COUNT(*) FROM quest_cards q WHERE q.source_kind='CHEST' AND q.tier=?)
              - COALESCE((SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
                WHERE r.batch_id=b.batch_id AND r.pool_key=b.pool_key AND r.owner_type='CHEST'
                  AND r.owner_ref NOT LIKE '%:ref' AND r.status='RESERVED'), 0) AS n
              FROM quest_card_supply_budgets b WHERE b.batch_id='batch_1' AND b.owner_type='CHEST' AND b.pool_key=?`)
              .bind(tier, `${tier}_TRADABLE`).first();
            if (budget ? Number(budget.n) < buyerCount : revised)
              return { ok: false, code: 'CARD_SUPPLY_EXHAUSTED', message: '冲关卡渠道库存不足' };
          }
        }
        return { ok: false, code: 'EXCEEDS_POOL' };
      }
    }
    throw new PresaleError('ORDER_CONFLICT', 'concurrent order reservation conflict, please retry');
  }

  /**
   * Single D1 transaction (db.batch) for confirmed order bonus roll + payout queue + unused bonus release.
   */
  async sealOnce(id,sku,generator,qty,random){
    if(!await hasAllocatedOrder(this.db,id))return generator();
    const get=()=>this.db.prepare(readDraw).bind(id,sku).first();
    let sealed=await get();
    if(!sealed&&POOL_SKUS.includes(sku)&&await this.db.prepare(protectedProbe).first()&&
       await this.db.prepare(blockedQuote).bind(id).first())throw Error('COHORT_WAIT');
    for(let i=0;!sealed&&i<5;i++){
      const pool=POOL_SKUS.includes(sku)?(await this.db.prepare(poolRead).bind(sku).all()).results:null;
      if(pool && pool.reduce((a,r)=>a+r.remaining,0)<qty){sealed=await get();break}
      const rows=pool?sampleLots(sku,pool,qty,random):generator();
      const body=JSON.stringify(rows.map(({a9Raw,rewardId})=>({a9Raw,rewardId})));
      if(pool)await this.db.prepare(pinPoolDraw).bind(body,id,sku,pool.reduce((a,r)=>a+r.remaining,0)).run();
      else await this.db.prepare(pinDraw).bind(body,id,sku).run();
      sealed=await get();
    }
    if(!sealed)throw Error('INVENTORY_SEAL_REVIEW');
    return JSON.parse(sealed.body).map(({a9Raw,rewardId})=>sealedReward(sku,a9Raw,rewardId));
  }

  async queuePayoutAtomic(orderId, fromStatus, patch, p, { boxRewards = null, settledBonusRaw = 0n, unusedBonusRaw = 0n, budgetLedger = null, nowSec = Math.floor(Date.now() / 1000) } = {}) {
    const set = buildSet(patch, ORDER_COLS);
    const order = await this.getOrder(orderId);
    if (!order || order.status !== fromStatus) return false;
    const blind = blindChestSpec(order.skuId);
    const quote = readCheckoutQuote(order);
    const reward = quote?.quantity ? aggregateBoxes(order.skuId,boxRewards,quote.quantity)
      : blind && blindRewardForBonus(order.skuId, settledBonusRaw);
    if (Boolean(boxRewards) !== Boolean(quote?.quantity) ||
        (quote?.quantity && (patch.status !== 'BOX_STORED' || BigInt(p.amount) !== BigInt(quote.baseA9Raw)+BigInt(settledBonusRaw))))
      throw new PresaleError('INVALID_CHECKOUT_QUOTE','秘境结算与报价不一致',503);
    if (blind && (quote?.chestRewardVersion !== BLIND_CHEST_VERSION || !reward ||
        fromStatus !== 'PAYMENT_CONFIRMED' || order.bonusRolled || patch.bonusRolled !== true ||
        p.orderId !== orderId || p.inboundTxHash !== order.inboundTxHash || p.payoutId !== 'a9:'+orderId ||
        p.kind !== 'A9' || p.recipient !== order.walletAddress || String(p.amount) !== reward.a9Raw ||
        String(patch.bonusA9Raw) !== String(settledBonusRaw) ||
        BigInt(settledBonusRaw)+BigInt(unusedBonusRaw) !== BigInt(quote.maxBoostA9Raw))) {
      throw new PresaleError('INVALID_CHECKOUT_QUOTE', '秘境结算与报价不一致', 503);
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const releasePrep = BigInt(unusedBonusRaw) > 0n && budgetLedger && typeof budgetLedger.prepareAtomicRelease === 'function'
        ? await budgetLedger.prepareAtomicRelease('presale_promo', unusedBonusRaw, nowSec, { requireExisting: Boolean(blind) })
        : null;
      if (blind && BigInt(unusedBonusRaw) > 0n && releasePrep?.releasedRaw !== String(unusedBonusRaw)) {
        if ((await this.getOrder(orderId))?.status !== fromStatus) return false;
        throw new PresaleError('BUDGET_LEDGER_REQUIRED', '秘境加赠预留待核对', 503);
      }

      const stmts = [
        boxRewards ? this.db.prepare(`INSERT INTO presale_box_items(order_id,box_no,a9_raw${hasRewardIds(order.skuId)?',reward_id':''})
          SELECT ?, CAST(key AS INTEGER)+1, json_extract(value,'$.a9Raw')${hasRewardIds(order.skuId)?",json_extract(value,'$.rewardId')":''}
          FROM json_each(?)
          WHERE EXISTS (SELECT 1 FROM presale_orders WHERE order_id=? AND status='PAYMENT_CONFIRMED')
            AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE order_id=? OR inbound_tx_hash=?)`)
          .bind(orderId, JSON.stringify(boxRewards.map(({a9Raw,rewardId})=>({a9Raw,rewardId}))),orderId,orderId,order.inboundTxHash) :
        bindSql(this.db,
          `INSERT INTO presale_payouts
               (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, last_error, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?
             WHERE EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND status = ?)
               AND EXISTS (SELECT 1 FROM presale_order_reservations WHERE order_id = ? AND bonus_status = 'RESERVED')
             ON CONFLICT DO NOTHING`,
          p.payoutId, p.orderId, p.inboundTxHash, p.kind, p.recipient, p.amount, p.queryId, p.status, p.attempts, 0, p.createdAt, p.updatedAt,
            orderId, fromStatus, orderId),
        this.db
          .prepare(`UPDATE presale_orders SET ${set.sql} WHERE order_id = ? AND status = ?
            ${blind ? `AND changes()=${quote.quantity ?? 1} AND bonus_rolled=0 AND checkout_quote_json=? AND sku_id=? AND a9_amount_raw=?
              AND inbound_tx_hash=? AND wallet_address=?
              AND EXISTS (SELECT 1 FROM promo_budget_ledger WHERE bucket_key='presale_promo'
                AND CAST(spent_raw AS INTEGER)>=CAST(? AS INTEGER))` : ''}`)
          .bind(...set.vals, orderId, fromStatus, ...(blind ? [
            order.checkoutQuoteJson, order.skuId, quote.baseA9Raw, order.inboundTxHash, order.walletAddress, quote.maxBoostA9Raw,
          ] : [])),
        this.db
          .prepare(
            `UPDATE presale_order_reservations
             SET settled_bonus_raw = CASE
                   WHEN bonus_status = 'RESERVED'
                    ${blind ? `AND changes()=1 AND status='ACTIVE' AND legacy_backfilled=0
                      AND sku_id=? AND base_a9_raw=? AND reserved_bonus_raw=?` : ''}
                    AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND status = '${boxRewards ? 'BOX_STORED' : 'PAYOUT_PENDING'}' AND bonus_rolled = 1)
                    AND EXISTS (SELECT 1 FROM ${boxRewards ? 'presale_box_items WHERE order_id' : 'presale_payouts WHERE payout_id'} = ?)
                   THEN ? ELSE NULL END,
                 released_bonus_raw = ?,
                 bonus_status = 'SETTLED',
                 status = CASE WHEN referral_status IN ('NONE', 'CREDITED', 'RELEASED') THEN 'COMPLETED' ELSE status END,
                 updated_at = ?
             WHERE order_id = ?`,
          )
          .bind(...(blind ? [order.skuId,quote.baseA9Raw,quote.maxBoostA9Raw] : []),
            orderId, boxRewards ? orderId : p.payoutId, BigInt(settledBonusRaw).toString(), BigInt(unusedBonusRaw).toString(), nowSec, orderId),
      ];
      if (blind && !(boxRewards && await hasAllocatedOrder(this.db,orderId))) stmts.push(...settleBlindCardHolds(this.db, order, reward, nowSec));

      if (releasePrep) {
        stmts.push(
          releasePrep.buildStrictUpdateStmt(
            " AND EXISTS (SELECT 1 FROM presale_order_reservations WHERE order_id = ? AND bonus_status = 'SETTLED')",
            [orderId],
          ),
        );
      }

      try {
        const out = await this.db.batch(stmts);
        return changes(out?.[1]) === 1;
      } catch (e) {
        if (!isNotNullOrConstraint(e)) throw e;
        const curOrd = await this.getOrder(orderId);
        if (!curOrd || curOrd.status !== fromStatus) return false;
        const curRes = await this.getReservation(orderId);
        if (!curRes || curRes.bonusStatus !== 'RESERVED') return false;
        continue;
      }
    }
    throw new PresaleError('QUEUE_PAYOUT_CONFLICT', 'concurrent payout queue conflict, please retry');
  }

  async markReservationBonusSettled(orderId, settledBonusRaw, releasedBonusRaw, nowSec) {
    try {
      const res = await this.db
        .prepare(
          `UPDATE presale_order_reservations
           SET settled_bonus_raw = ?,
               released_bonus_raw = ?,
               bonus_status = 'SETTLED',
               status = CASE WHEN referral_status IN ('NONE', 'CREDITED', 'RELEASED') THEN 'COMPLETED' ELSE status END,
               updated_at = ?
           WHERE order_id = ? AND bonus_status = 'RESERVED'`,
        )
        .bind(BigInt(settledBonusRaw).toString(), BigInt(releasedBonusRaw).toString(), nowSec, orderId)
        .run();
      return changes(res) === 1;
    } catch (e) {
      if (isMissingTableErr(e)) return false;
      throw e;
    }
  }

  async markReservationReferralCredited(orderId, nowSec) {
    try {
      const res = await bindSql(this.db,
        `UPDATE presale_order_reservations
           SET referral_status = 'CREDITED',
               status = CASE WHEN bonus_status IN ('SETTLED', 'RELEASED') THEN 'COMPLETED' ELSE status END,
               updated_at = ?
           WHERE order_id = ? AND referral_status = 'RESERVED'`,
        nowSec, orderId).run();
      return changes(res) === 1;
    } catch (e) {
      if (isMissingTableErr(e)) return false;
      throw e;
    }
  }

  // Runner only, after a complete scan of both wallets. An earlier cancellation
  // may already have released the distinct promotion/card reservation.
  // A local tick or an empty page is never evidence of chain time. Require
  // finalized cursor transactions from both continuously scanned accounts.
  async closeDirectScans(scans, now, targets) {
    if (scans.length !== 2 || !Number.isSafeInteger(now)) return;
    const accounts = scans.map(s=>addressKey(s.address));
    if (!targets || !accounts.includes(addressKey(targets.sale)) || !accounts.includes(addressKey(targets.hot))
        || addressKey(targets.hot)===addressKey(targets.sale) || new Set(accounts).size!==2 || !accounts.every(k=>/^0:[0-9a-f]{64}$/.test(k))
        || !await this._hasTable('direct_scan_proofs')) return;
    // The indexer persists padded Base64. Keep every SQL cursor and edge byte-exact.
    // Compare the decoded identities before accepting either witness for a pair.
    const scanHash = h => typeof h==='string' && /^(?:[a-f0-9]{64}|[A-Za-z0-9+/]{43}=)$/.test(h) ? fullChainHash(h) : null;
    const ends=scans.map(s=>scanHash((s.nextCursor||s.anchor)?.hash));
    if (!ends.every(Boolean) || ends[0]===ends[1]) return;
    const witnesses = [];
    for (const s of scans) {
      const {anchor,nextCursor:next} = s;
      const address = addressKey(s.address);
      if (!s.ok || !s.anchored || !Number.isSafeInteger(anchor?.updatedAt) || anchor.updatedAt<=0
          || !scanHash(anchor.hash) || !/^[1-9]\d*$/.test(anchor.lt)) return;
      const end = next || anchor;
      if (!scanHash(end.hash) || !/^[1-9]\d*$/.test(end.lt)) return;
      const prior=await bindSql(this.db, directRunnerStatements.previous, address,String(anchor.lt),anchor.hash).first();
      if (end.hash===anchor.hash && String(end.lt)===String(anchor.lt)) {
        if (prior && !s.txs.length) witnesses.push({address,lt:String(end.lt),hash:end.hash,time:prior.through_sec,since:prior.since_sec});
        continue;
      }
      const tx = s.txs.find(t => t.txHash === end.hash && String(t.lt) === String(end.lt));
      if (!tx || tx.emulated || tx.trace_incomplete || scanHash(end.hash)===scanHash(anchor.hash)
          || BigInt(end.lt)<=BigInt(anchor.lt) || !Number.isSafeInteger(s.verifiedHead)
          || addressKey(tx.to)!==address || tx.finality!=='finalized'
          || !Number.isSafeInteger(tx.mcBlockSeqno) || tx.mcBlockSeqno<=0 || tx.mcBlockSeqno>s.verifiedHead
          || !Number.isSafeInteger(tx.utime) || tx.utime>now || tx.utime<=0
          || (prior && (prior.block_no>tx.mcBlockSeqno || prior.through_sec>tx.utime))) continue;
      // A timestamp on a caller-provided anchor is not a chain observation.
      // Only extend a persisted chain segment across an actual committed edge.
      const edge=await this.db.prepare(`SELECT updated_at FROM chain_scan_cursors
        WHERE wallet_address=? AND last_lt=? AND last_hash=? AND direct_reader=3
          AND direct_prior_lt=? AND direct_prior_hash=? AND direct_prior_time=?`)
        .bind(address,String(end.lt),end.hash,String(anchor.lt),anchor.hash,anchor.updatedAt).first();
      if(!edge || !Number.isSafeInteger(edge.updated_at) || edge.updated_at<=0) return;
      const since=prior?.since_sec ?? Math.max(tx.utime,edge.updated_at);
      await this.db.prepare(directRunnerStatements.scan).bind(address,String(end.lt),end.hash,since,tx.utime,tx.mcBlockSeqno,
          String(anchor.lt),anchor.hash,address,String(end.lt),end.hash).run();
      witnesses.push({address,lt:String(end.lt),hash:end.hash,time:tx.utime,since});
    }
    if (witnesses.length!==2) return;
    const [a,b] = witnesses;
    if (scanHash(a.hash)===scanHash(b.hash)) return;
    const through = Math.min(a.time,b.time);
    // Keep both committed cursor comparisons and witnesses raw. Only the
    // quote spellings vary; all are generated from these same two accounts.
    const left = paymentAddresses(a.address), right = paymentAddresses(b.address);
    const close = [];
    for (let i=0; i<Math.max(left.length,right.length); i++) {
      close.push(this.db.prepare(directRunnerStatements.close)
        .bind(through,JSON.stringify(witnesses),through-LATE_PAYMENT_RESERVE_GRACE_SEC,Math.max(a.since,b.since),
          left[i] ?? a.address,right[i] ?? b.address,a.address,a.lt,a.hash,b.address,b.lt,b.hash));
    }
    await this.db.batch(close);
  }

  async releaseExpiredGramReservations(scanThroughSec) {
    if (!await this._hasTable('presale_gram_reservations')) return 0;
    const result = await bindSql(this.db,
      `UPDATE presale_gram_reservations SET status='RELEASED', release_reason='UNPAID_AFTER_GRACE', updated_at=?
       WHERE status='RESERVED' AND order_id IN (
         SELECT g.order_id FROM presale_gram_reservations g JOIN presale_orders o ON o.order_id=g.order_id
         WHERE g.status='RESERVED' AND o.status IN ('EXPIRED','CANCELLED')
           AND o.expires_at > 0 AND o.expires_at < ? AND o.inbound_tx_hash IS NULL AND o.payout_tx_hash IS NULL
           AND o.last_error IS NULL AND o.memo IS NOT NULL AND o.memo<>''
           AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs i WHERE i.order_id=o.order_id OR i.memo=o.memo)
           AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id)
           AND NOT EXISTS (SELECT 1 FROM presale_referral_credits c WHERE c.order_id=o.order_id)
         ORDER BY g.updated_at LIMIT 50
       )`,
      scanThroughSec, scanThroughSec - LATE_PAYMENT_RESERVE_GRACE_SEC).run();
    return changes(result);
  }

  // Legacy completions can retain the same broadcast error on both rows.
  // Debit and receipt hashes MUST be distinct. Never change timestamps, receipts or audit history.
  async clearCompletedPayoutErrors() {
    if (!await this._hasTable('presale_gram_reservations')) return 0;
    const settled = `SELECT o.order_id FROM presale_orders o
      JOIN presale_payouts p ON p.order_id=o.order_id AND p.payout_id='a9:'||o.order_id
      JOIN presale_inbound_txs i ON i.order_id=o.order_id AND i.tx_hash=o.inbound_tx_hash
      JOIN presale_gram_reservations g ON g.order_id=o.order_id AND g.status='FULFILLED' AND g.release_reason='A9_CONFIRMED'
      WHERE o.status='COMPLETED' AND p.status='CONFIRMED' AND p.kind='A9'
        AND i.decision='CONFIRM' AND p.inbound_tx_hash=i.tx_hash AND p.recipient=o.wallet_address
        AND length(o.a9_amount_raw) BETWEEN 1 AND 18 AND o.a9_amount_raw NOT GLOB '*[^0-9]*'
        AND length(o.bonus_a9_raw) BETWEEN 1 AND 18 AND o.bonus_a9_raw NOT GLOB '*[^0-9]*'
        AND p.amount=CAST(CAST(o.a9_amount_raw AS INTEGER)+CAST(o.bonus_a9_raw AS INTEGER) AS TEXT)
        AND p.updated_at=o.updated_at AND p.tx_hash<>o.payout_tx_hash
        AND length(p.tx_hash)=64 AND p.tx_hash NOT GLOB '*[^0-9a-f]*'
        AND length(o.payout_tx_hash)=64 AND o.payout_tx_hash NOT GLOB '*[^0-9a-f]*'
        AND (p.last_error IS NULL OR o.last_error IS NULL OR p.last_error=o.last_error)
        AND NOT EXISTS (SELECT 1 FROM presale_payouts q WHERE q.order_id=o.order_id AND q.payout_id<>p.payout_id)`;
    const results = await this.db.batch([
      this.db.prepare(`UPDATE presale_orders SET last_error=NULL WHERE order_id IN
        (${settled} AND o.last_error IS NOT NULL LIMIT 50)`),
      this.db.prepare(`UPDATE presale_payouts SET last_error=NULL, ambiguous=0 WHERE kind='A9' AND order_id IN
        (${settled} AND (p.last_error IS NOT NULL OR p.ambiguous=1) LIMIT 50)`),
    ]);
    return changes(results[0]) + changes(results[1]);
  }

  /**
   * Release presale_promo reservations for expired unpaid orders (mutually exclusive with commitInbound)
   * and refunded/cancelled orders that have NO active/in-flight/ambiguous A9 payout or referral credit.
   */
  async releaseExpiredOrRefundedReservations(nowSec, { budgetLedger = null, limit = 50, onlyOrderId = null, scanThroughSec=0 } = {}) {
    const checks=await this._hasTable('inv_issues')?inventoryScans[Number(await this._hasTable('direct_scan_proofs'))]:null;
    const cutoff=(Number.isSafeInteger(scanThroughSec)?Math.min(nowSec,scanThroughSec):0)-LATE_PAYMENT_RESERVE_GRACE_SEC;
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit || 50))));
    let rows = [];
    try {
      const res = await bindSql(this.db,
        `SELECT r.*, o.status AS order_status, o.expires_at AS order_expires_at, o.inbound_tx_hash AS order_inbound_tx_hash
           FROM presale_order_reservations r
           JOIN presale_orders o ON o.order_id = r.order_id
           WHERE r.status = 'ACTIVE' ${onlyOrderId ? 'AND r.order_id = ?' : ''}
             AND (
               (o.status IN ('PENDING_PAYMENT', 'PENDING_TON') AND o.inbound_tx_hash IS NULL AND o.expires_at > 0 AND o.expires_at < ?
                 AND ${noUnresolvedInbound('o')})
               OR o.status IN ('EXPIRED', 'REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE', 'CANCELLED')
             )
             AND NOT EXISTS (
               SELECT 1 FROM presale_payouts p
               WHERE p.order_id = r.order_id AND p.kind = 'A9'
                 AND p.status IN ('PENDING', 'BROADCASTING', 'SENT', 'RETRY', 'CONFIRMED', 'NEEDS_REVIEW')
             )
             AND NOT EXISTS (
               SELECT 1 FROM presale_referral_credits c
               WHERE c.order_id = r.order_id
                 AND c.status IN ('PENDING', 'CREDITING', 'CREDITED', 'NEEDS_REVIEW')
             )
           ORDER BY r.created_at ASC
           LIMIT ?`,
        ...(onlyOrderId ? [onlyOrderId] : []), nowSec, safeLimit).all();
      rows = res?.results || [];
    } catch (e) {
      if (isMissingTableErr(e)) return { expiredReleased: 0, refundedReleased: 0, releasedRaw: '0' };
      throw e;
    }

    let expiredReleased = 0;
    let refundedReleased = 0;
    let releasedTotal = 0n;

    for (const row of rows) {
      const r = rowToReservation(row);
      if(checks&&!(await this.db.prepare(checks[0]).bind(r.orderId,cutoff).first())?.ok)continue;
      const isExpiredUnpaid = ['PENDING_PAYMENT', 'PENDING_TON'].includes(row.order_status);
      const delta = r.legacyBackfilled
        ? 0n
        : (r.bonusStatus === 'RESERVED' ? r.reservedBonusRaw : 0n) + (r.referralStatus === 'RESERVED' ? r.reservedReferralRaw : 0n);

      for (let attempt = 0; attempt < 8; attempt += 1) {
        const releasePrep = delta > 0n && budgetLedger && typeof budgetLedger.prepareAtomicRelease === 'function'
          ? await budgetLedger.prepareAtomicRelease('presale_promo', delta, nowSec, { requireExisting: Boolean(blindChestSpec(r.skuId)) })
          : null;
        if (blindChestSpec(r.skuId) && delta > 0n && releasePrep?.releasedRaw !== String(delta)) {
          if ((await this.getReservation(r.orderId))?.status !== 'ACTIVE') break;
          throw new PresaleError('BUDGET_LEDGER_REQUIRED', '秘境加赠预留待核对', 503);
        }

        const stmts = checks?[this.db.prepare(checks[1]).bind(r.orderId,cutoff)]:[];
        if (isExpiredUnpaid) {
          stmts.push(
            bindSql(this.db,
              `UPDATE presale_orders
                 SET status = 'EXPIRED', updated_at = ?
                 WHERE order_id = ?
                   AND status IN ('PENDING_PAYMENT', 'PENDING_TON')
                   AND inbound_tx_hash IS NULL
                   AND expires_at > 0 AND expires_at < ?
                   AND ${noUnresolvedInbound('presale_orders')}`,
              nowSec, r.orderId, nowSec),
          );
          stmts.push(
            bindSql(this.db,
              `UPDATE presale_order_reservations
                 SET bonus_status = CASE WHEN bonus_status = 'RESERVED' THEN 'RELEASED' ELSE bonus_status END,
                     released_bonus_raw = CASE WHEN bonus_status = 'RESERVED' THEN reserved_bonus_raw ELSE released_bonus_raw END,
                     referral_status = CASE WHEN referral_status = 'RESERVED' THEN 'RELEASED' ELSE referral_status END,
                     promo_card_status = CASE WHEN promo_card_status = 'RESERVED' THEN 'RELEASED' ELSE promo_card_status END,
                     status = CASE
                       WHEN status = 'ACTIVE'
                        AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND status = 'EXPIRED')
                        AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE order_id = ? AND kind = 'A9')
                       THEN 'RELEASED' ELSE NULL END,
                     updated_at = ?
                 WHERE order_id = ?`,
              r.orderId, r.orderId, nowSec, r.orderId),
          );
        } else {
          stmts.push(
            bindSql(this.db,
              `UPDATE presale_order_reservations
                 SET bonus_status = CASE WHEN bonus_status = 'RESERVED' THEN 'RELEASED' ELSE bonus_status END,
                     released_bonus_raw = CASE WHEN bonus_status = 'RESERVED' THEN reserved_bonus_raw ELSE released_bonus_raw END,
                     referral_status = CASE WHEN referral_status = 'RESERVED' THEN 'RELEASED' ELSE referral_status END,
                     promo_card_status = CASE WHEN promo_card_status = 'RESERVED' THEN 'RELEASED' ELSE promo_card_status END,
                     status = CASE
                       WHEN status = 'ACTIVE'
                        AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id = ? AND
                          (status IN ('REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE', 'CANCELLED')
                           OR (status = 'EXPIRED' AND inbound_tx_hash IS NULL)))
                        AND NOT EXISTS (
                          SELECT 1 FROM presale_payouts
                          WHERE order_id = ? AND kind = 'A9'
                            AND status IN ('PENDING', 'BROADCASTING', 'SENT', 'RETRY', 'CONFIRMED', 'NEEDS_REVIEW')
                        )
                       THEN 'RELEASED' ELSE NULL END,
                     updated_at = ?
                 WHERE order_id = ?`,
              r.orderId, r.orderId, nowSec, r.orderId),
          );
        }

        if (r.promoCardStatus === 'RESERVED' && r.promoCardTier && Number(r.promoCardCount || 0) > 0) {
          stmts.push(
            bindSql(this.db,
              `UPDATE quest_card_promo_quotas
                 SET reserved_count = ${checks?'reserved_count - ?':'MAX(0, reserved_count - ?)'}, updated_at = ?
                 WHERE channel = 'CHEST_REFERRAL' AND tier = ?
                   AND EXISTS (SELECT 1 FROM presale_order_reservations WHERE order_id = ? AND status = 'RELEASED')`,
              Number(r.promoCardCount), nowSec, r.promoCardTier, r.orderId),
          );
        }

        stmts.push(this.db.prepare(`UPDATE quest_card_supply_reservations
          SET status='RELEASED', reserved_count=0, updated_at=?
          WHERE owner_type='CHEST' AND owner_ref IN (?, ?) AND status='RESERVED'
            AND EXISTS (SELECT 1 FROM presale_order_reservations WHERE order_id=? AND status='RELEASED')`)
          .bind(nowSec, r.orderId, `${r.orderId}:ref`, r.orderId));

        if (releasePrep) {
          stmts.push(
            releasePrep.buildStrictUpdateStmt(
              " AND EXISTS (SELECT 1 FROM presale_order_reservations WHERE order_id = ? AND status = 'RELEASED')",
              [r.orderId],
            ),
          );
        }

        try {
          await this.db.batch(stmts);
          if (isExpiredUnpaid) expiredReleased += 1;
          else refundedReleased += 1;
          releasedTotal += delta;
          break;
        } catch (e) {
          if (!isNotNullOrConstraint(e)) throw e;
          const freshRes = await this.getReservation(r.orderId);
          if (!freshRes || freshRes.status !== 'ACTIVE') break;
          const freshOrd = await this.getOrder(r.orderId);
          if (isExpiredUnpaid && (!freshOrd || !['PENDING_PAYMENT', 'PENDING_TON'].includes(freshOrd.status) || freshOrd.inboundTxHash)) {
            break; // Concurrent payment confirmation won -> do NOT release!
          }
          continue;
        }
      }
    }

    return { expiredReleased, refundedReleased, releasedRaw: releasedTotal.toString() };
  }
}
