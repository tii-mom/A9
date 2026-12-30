// A9 single-operator overview: one concise snapshot for the protected dashboard and daily report.
// Every value is derived from the D1/SQLite ledger plus explicitly supplied chain/backup snapshots.
// Missing evidence is reported as unknown, never as a healthy zero.
import { evaluateRunnerHeartbeat, resolveRunnerHeartbeatMaxAgeSec } from './readiness.mjs';
import { addressKey, normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { formatUnits, parseDecimalUnits } from './money.mjs';
import { readCheckoutQuote } from './presale-checkout-quote.mjs';
import { sealedReward, BLIND_CHEST_VERSION, blindChestSpec, blindRewardForBonus } from './paid-chest-rewards.mjs';
import {
  computeRefundReserve,
} from './refund-reserve.mjs';
import { CARD_COLUMNS, CARD_QUERIES, summarizeCardLiability } from './card-liability.mjs';

const big = value => {
  if (typeof value !== 'string' && typeof value !== 'bigint' && !Number.isSafeInteger(value)) return null;
  return /^\d+$/.test(String(value)) ? BigInt(value) : null;
};
const sum = (values, pick = value => value) => values.reduce((total, value) => {
  const amount = big(pick(value));
  return total === null || amount === null ? null : total + amount;
}, 0n);

const refundFinal = new Set(['REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE']);
const refundStates = new Set(['REFUND_PENDING', 'REFUND_SENT', ...refundFinal]);

function orderQuote(o) {
  return readCheckoutQuote({
    orderId: o.order_id, walletKey: o.wallet_key, skuId: o.sku_id, openMode: o.open_mode,
    a9AmountRaw: o.a9_amount_raw, memo: o.memo, createdAt: o.created_at, expiresAt: o.expires_at,
    tonNano: o.ton_nano, checkoutQuoteJson: o.checkout_quote_json,
  });
}

// Count the maximum commitment between payment and the atomic draw. Once
// drawn, only the recorded joint award (including a zero bonus) is payable.
export function orderDeliveryRaw(o) {
  const spec = blindChestSpec(o.sku_id);
  if (!spec) return big(o.a9_amount_raw);
  const quote = orderQuote(o);
  if (quote?.chestRewardVersion !== BLIND_CHEST_VERSION) return null;
  if (quote.quantity) {
    if (o.bonus_rolled === 0 && o.bonus_a9_raw === '0' && ['PAYMENT_CONFIRMED','NEEDS_REVIEW'].includes(o.status))
      return BigInt(quote.baseA9Raw)+BigInt(quote.maxBoostA9Raw);
    if (o.bonus_rolled!==1 || big(o.bonus_a9_raw)===null || BigInt(o.bonus_a9_raw)>BigInt(quote.maxBoostA9Raw)) return null;
    return BigInt(quote.baseA9Raw)+BigInt(o.bonus_a9_raw);
  }
  if (o.bonus_rolled === 0 && o.bonus_a9_raw === '0' &&
      ['PAYMENT_CONFIRMED','NEEDS_REVIEW'].includes(o.status)) return BigInt(spec.blindRewards.at(-1).a9Raw);
  if (o.bonus_rolled !== 1) return null;
  return big(blindRewardForBonus(o.sku_id, o.bonus_a9_raw)?.a9Raw);
}

// Automated refunds are passive returns after expiry or closure. Only the
// original quote can establish the deducted fee. Never infer it from the
// order's recorded refund or today's configuration.
export function quotedRefundDue(o, i, network) {
  if (!o || !['mainnet','testnet'].includes(network)) return null;
  const q = orderQuote(o);
  if (!q || q.network !== network || i?.decision !== 'REFUND' || !i.sender ||
      i.order_id !== o.order_id || i.tx_hash !== o.inbound_tx_hash ||
      q.walletKey !== addressKey(o.wallet_address) || q.walletKey !== addressKey(i.sender) ||
      (i.memo != null && (typeof i.memo !== 'string' || i.memo.trim() !== q.memo)) ||
      i.value_nano !== q.payTonNano) return null;
  const received = BigInt(i.value_nano);
  const fee = BigInt(q.refundFeeNano);
  return received > fee ? received - fee : 0n;
}

// Sealed items and queued payouts are disjoint obligations. Opened rows
// stay represented by the payout until a verified sender debit is recorded.
export const activeBoxSql = `SELECT i.*,
    p.status AS payout_status,b.recipient_tx_hash
    FROM presale_box_items i JOIN presale_orders o ON o.order_id=i.order_id
      LEFT JOIN presale_box_openings b ON i.opening_id=b.opening_id
      LEFT JOIN presale_payouts p ON p.payout_id='a9:'||b.opening_id
    WHERE o.status='BOX_STORED' ORDER BY i.order_id,i.box_no`;
export function attachBoxes(orders,boxes) {
  const map = new Map(orders.map(o=>[o.order_id,o]));
  for (const item of boxes) {
    const o = map.get(item.order_id);
    if (o) (o.vaultItems ??= []).push(item);
  }
}

// The order, inbound and payout are three views of one liability. Key A9 by
// order and refunds by inbound, including payments with no matching order.
// A broken link is a review item, never evidence that money is available.
export function ledgerObligations(orders, inbound, payouts, add, network = 'mainnet') {
  const balances = { pendingOrderA9Raw: 0n, inFlightOrderA9Raw: 0n, pendingRefundNano: 0n, inFlightRefundNano: 0n };
  const byOrder = new Map(orders.map(o => [o.order_id, o]));
  const byHash = inbound instanceof Map ? inbound : new Map(Array.from(inbound, i => [i.tx_hash, i]));
  const claims = new Map();
  const key = (kind, id) => kind + ':' + id;
  // A payout that may already have reached the chain is in flight, even when
  // its status was reset to NEEDS_REVIEW after a failed receipt check. Never
  // treat an unknown broadcast as a clean zero.
  const isInFlight = p => ['BROADCASTING','SENT'].includes(p.status) || Number(p.ambiguous) === 1
    || (p.status === 'NEEDS_REVIEW' && Boolean(p.tx_hash));
  const claim = (kind, id, raw, flight = false) => {
    const amount = big(raw);
    if (amount === null) {
      add('INVALID_OBLIGATION', 'missing or invalid obligation amount', id);
      return;
    }
    const previous = claims.get(key(kind, id));
    // For disagreeing records hold the larger amount until reconciliation.
    claims.set(key(kind, id), { kind, amount: previous?.amount > amount ? previous.amount : amount, flight: flight || previous?.flight });
  };
  const finalized = new Set();
  const refunds = new Map();
  for (const p of payouts) {
    const id = (p.kind === 'A9' ? p.order_id : p.inbound_tx_hash) || p.payout_id;
    if (p.kind === 'REFUND') refunds.set(id, refunds.has(id) ? null : p);
    if (p.status === 'CONFIRMED' && p.tx_hash) finalized.add(key(p.kind, id));
    else claim(p.kind, id, p.amount, isInFlight(p));
  }
  for (const o of orders) {
    const receipt = byHash.get(o.inbound_tx_hash);
    if (refundStates.has(o.status) && (!receipt || receipt.order_id !== o.order_id ||
        !(receipt.decision === 'REFUND' || (receipt.decision === 'ANOMALY' && receipt.anomaly_status === 'REFUND_QUEUED')))) {
      add('REFUND_INBOUND_MISMATCH', 'refund has no matching receipt', o.order_id);
      if (receipt) claim('REFUND', receipt.tx_hash, receipt.value_nano);
    }
    const quantity = blindChestSpec(o.sku_id) && orderQuote(o)?.quantity;
    if (quantity && o.status==='COMPLETED') continue;
    if (o.status==='BOX_STORED') {
      const items=o.vaultItems ?? [];
      if (!quantity || items.length!==quantity || items.some((r,i)=>r.box_no!==i+1 ||
          !sealedReward(o.sku_id,r.a9_raw,r.reward_id) ||
          (r.opening_id && !r.payout_status)) ||
          items.reduce((s,r)=>s+BigInt(r.a9_raw),0n)!==orderDeliveryRaw(o)) {
        add('INVALID_OBLIGATION','unverified vault liability',o.order_id);
        claim('A9',o.order_id,orderDeliveryRaw(o));
      } else {
        for (const item of items) if (!item.opening_id) claim('A9',o.order_id+':'+item.box_no,item.a9_raw);
      }
      continue;
    }
    if (quantity && o.status==='PAYMENT_CONFIRMED') {
      for (let i=0;i<quantity;i++) claim('A9',o.order_id+':'+i,blindChestSpec(o.sku_id).blindRewards.at(-1).a9Raw);
      continue;
    }
    if (['PAYMENT_CONFIRMED','PAYOUT_PENDING','PAYOUT_RETRY','PAYOUT_SENT','PAYOUT_NEEDS_REVIEW','PAYOUT_FAILED'].includes(o.status) ||
        (o.status === 'COMPLETED' && !finalized.has(key('A9', o.order_id))) ||
        (o.status === 'NEEDS_REVIEW' && o.inbound_tx_hash && big(o.refund_ton_nano) === 0n && receipt?.decision !== 'REFUND')) {
      const delivery = orderDeliveryRaw(o);
      claim('A9', o.order_id, delivery, o.status === 'PAYOUT_SENT');
      if (delivery === null && blindChestSpec(o.sku_id)) {
        claim('A9', o.order_id, blindChestSpec(o.sku_id).blindRewards.at(-1).a9Raw, o.status === 'PAYOUT_SENT');
      }
    }
    if (['REFUND_PENDING','REFUND_SENT'].includes(o.status) ||
        (['REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE','NEEDS_REVIEW'].includes(o.status) &&
          !finalized.has(key('REFUND', o.inbound_tx_hash)) && big(o.refund_ton_nano) > 0n)) {
      claim('REFUND', o.inbound_tx_hash || o.order_id, o.refund_ton_nano, o.status === 'REFUND_SENT');
    }
  }
  for (const i of byHash.values()) {
    const hash = i.tx_hash;
    const value = big(i.value_nano);
    if (value === null) { add('INBOUND_BAD_AMOUNT', 'invalid received amount', hash); continue; }
    const o = byOrder.get(i.order_id);
    const linked = o && o.inbound_tx_hash === hash;
    if (i.decision === 'REFUND') {
      if (!linked || !(refundStates.has(o.status) || o.status === 'NEEDS_REVIEW')) {
        add('INBOUND_ORDER_MISMATCH', 'refund does not match a payable order', hash);
        claim('REFUND', hash, value);
        continue;
      }
      const due = quotedRefundDue(o, i, network);
      if (due === null || due !== big(o.refund_ton_nano)) {
        add('INBOUND_QUOTE_MISMATCH', 'refund does not match the original quote and payment', o.order_id);
      }
      const p = refunds.get(hash);
      if (due === 0n) {
        if (!refundFinal.has(o.status) || refunds.has(hash) || o.payout_tx_hash) {
          add('REFUND_UNEXPECTED_PAYOUT', 'the original fee covers the entire receipt', o.order_id);
        }
        continue;
      }
      const bound = p && p.order_id === o.order_id && i.sender && addressKey(p.recipient) === addressKey(i.sender);
      const paid = bound && p.status === 'CONFIRMED' && p.tx_hash && p.tx_hash === o.payout_tx_hash &&
        p.ambiguous === 0 && refundFinal.has(o.status) ? big(p.amount) : null;
      if (!refunds.has(hash)) add('REFUND_RECORD_MISSING', 'missing refund for inbound transaction', o.order_id);
      else if (!bound || big(p.amount) !== due || (refundFinal.has(o.status) && paid === null) ||
               (p.status === 'CONFIRMED' && !refundFinal.has(o.status)) ||
               (o.status === 'REFUND_SENT' && (p.status !== 'SENT' || !p.tx_hash || p.tx_hash !== o.payout_tx_hash))) {
        add('REFUND_NOT_VERIFIED', 'refund recipient, amount or receipt differs', o.order_id);
      }
      // Without an original quote reserve the full receipt for review. A
      // verified partial payment only clears the amount actually returned.
      if (due === null) claim('REFUND', hash, value);
      else if (paid === null || paid < due) claim('REFUND', hash, due - (paid ?? 0n), o.status === 'REFUND_SENT');
      continue;
    }
    if (i.decision === 'CONFIRM') {
      const expected = ['BOX_STORED','PAYMENT_CONFIRMED','PAYOUT_PENDING','PAYOUT_RETRY','PAYOUT_SENT','PAYOUT_NEEDS_REVIEW','PAYOUT_FAILED','NEEDS_REVIEW','COMPLETED','PAID_A9'];
      if (!linked || !expected.includes(o.status)) {
        add('INBOUND_ORDER_MISMATCH', 'inbound does not match a payable order', hash);
        if (!finalized.has(key('REFUND', hash))) claim('REFUND', hash, value);
      }
      continue;
    }
    if (['IGNORE_DUST','OTHER_FLOW'].includes(i.decision)) continue;
    if (i.decision === 'ANOMALY' && i.anomaly_status === 'CLOSED_NO_REFUND') continue;
    if (i.decision === 'ANOMALY' && i.anomaly_status === 'REFUND_QUEUED') {
      if (!refunds.has(hash)) add('REFUND_RECORD_MISSING', 'queued anomaly has no refund payout', hash);
      const fee = big(i.fee_nano);
      if (fee === null || fee >= value) {
        add('REFUND_FEE_INVALID', 'refund fee must be below the received amount', hash);
        claim('REFUND', hash, value);
      } else if (!finalized.has(key('REFUND', hash))) claim('REFUND', hash, value - fee);
      continue;
    }
    add(i.decision === 'ANOMALY' && i.anomaly_status === 'OPEN' ? 'INBOUND_ANOMALY_OPEN' : 'INBOUND_NEEDS_REVIEW',
      'unresolved payment, reserve in full until reviewed', hash);
    claim('REFUND', hash, value);
  }
  for (const { kind, amount, flight } of claims.values()) {
    const bucket = (flight ? 'inFlight' : 'pending') + (kind === 'A9' ? 'OrderA9Raw' : 'RefundNano');
    balances[bucket] += amount;
  }
  // Counts (not amounts) drive the per-item gas budget: one refund gas per
  // refund obligation and one delivery gas per pending/unconfirmed A9 payout.
  const counts = { pendingRefundCount: 0, inFlightRefundCount: 0, pendingOrderCount: 0, inFlightOrderCount: 0 };
  for (const [claimKey, { kind, flight }] of claims.entries()) {
    // A confirmed A9 payout needs no further delivery gas, even if the order
    // row lags behind in PAYMENT_CONFIRMED (conservative A9 amount keeps its
    // existing semantics above).
    if (kind === 'A9' && finalized.has(claimKey)) continue;
    counts[(flight ? 'inFlight' : 'pending') + (kind === 'A9' ? 'OrderCount' : 'RefundCount')] += 1;
  }
  return { ...Object.fromEntries(Object.entries(balances).map(([k, v]) => [k, v.toString()])), ...counts };
}

function snapshotIssue(chain, network, nowMs) {
  const time = typeof chain?.generatedAt === 'string' ? Date.parse(chain.generatedAt) : NaN;
  const age = nowMs - time;
  return !chain ? 'CHAIN_SNAPSHOT_MISSING'
    : chain.network !== network || (chain.protocolState?.network && chain.protocolState.network !== network) ||
      !['mainnet','testnet'].includes(network) ? 'CHAIN_NETWORK_MISMATCH'
    : !Number.isFinite(age) || age < -999 || age > 300000 ? 'CHAIN_SNAPSHOT_STALE' : null;
}

export function assessInventory(chain, network, nowMs, settings, obligations, netLimit = null) {
  const issue = snapshotIssue(chain, network, nowMs);
  const raw = issue ? null : big(chain.hotWalletA9Raw);
  const pending = big(obligations?.pendingOrderA9Raw);
  const flight = big(obligations?.inFlightOrderA9Raw);
  let net = raw === null || pending === null || flight === null ? null : raw - pending - flight;
  // The runner also reserves unpaid orders and uncovered wallet debits.
  // Its net amount is an upper bound. Never subtract the same debt twice.
  if (net !== null && netLimit !== null && net > netLimit) net = netLimit;
  const hard = big(settings.hardStopA9Raw);
  const low = big(settings.lowInventoryA9Raw);
  const status = net === null || hard === null || low === null || low < hard ? 'UNKNOWN'
    : net < hard ? 'HARDSTOP' : net < low ? 'LOW' : 'OK';
  return { issue, status, hotWalletA9Raw: raw?.toString() ?? null, availableA9Raw: net?.toString() ?? null,
    hardStopA9Raw: hard?.toString() ?? null, lowInventoryA9Raw: low?.toString() ?? null };
}

// Structurally validate a heartbeat inventory snapshot. This is independent of
// `status`/`inventory.ok` so the dashboard can still show WHY the runner
// stopped admitting new orders (e.g. a refund-reserve shortfall).
export function readRunnerPresaleSnapshot(check, source, network, nowSec, maxAgeSec) {
  const p = check.meta?.inventory?.presale;
  const address = v => network === 'mainnet' && parseTonAddress(v)?.testOnly ? null : normalizeTonAddress(v);
  const same = (a,b) => address(a) && address(a) === address(b);
  if (!check || !p || p.network !== network ||
      !Number.isSafeInteger(check.ts) || check.ts <= 0 ||
      !same(source.jettonMaster, p.jettonMaster) || !same(source.walletAddress, p.walletAddress) ||
      !Number.isSafeInteger(p.fetchedAt) || p.fetchedAt > check.ts || nowSec - p.fetchedAt > maxAgeSec) return null;
  const balances = [p.a9Raw, p.a9AvailableRaw, p.reservedA9Raw, p.gramNano, p.gramAvailableNano, p.reservedGramNano];
  if (!balances.every(v => typeof v === 'string' && big(v) !== null)) return null;
  const [a9, availableA9, heldA9, gram, availableGram, heldGram] = balances.map(BigInt);
  // GRAM reserve semantics (D-03 round 3): reservedGramNano is the TOTAL
  // required reserve (refund principal + gas + delivery gas + unconfirmed
  // spend + buffer) and gramAvailableNano = max(0, gram - reserved). The same
  // identity also holds for legacy snapshots (reserved = 0 or principal only).
  if (a9 !== availableA9 + heldA9) return null;
  // availableGram = max(0, gram - reserved); reserved may exceed the balance
  // when the wallet is under-reserved (available is then 0, never negative).
  const expectedAvailableGram = gram > heldGram ? gram - heldGram : 0n;
  if (availableGram !== expectedAvailableGram) return null;
  // New reserve fields, when published, must be internally consistent. A
  // malformed/missing new snapshot is treated as untrusted (never healthy).
  const reserve = p.reserve && typeof p.reserve === 'object' ? p.reserve : null;
  const requiredRaw = p.requiredGramNano ?? reserve?.requiredTotalGramNano ?? null;
  let requiredTotalGramNano = null;
  if (requiredRaw !== null && requiredRaw !== undefined) {
    const required = big(requiredRaw);
    if (required === null || required !== heldGram) return null;
    if (p.refundReserveOk !== undefined && typeof p.refundReserveOk !== 'boolean') return null;
    if (reserve) {
      if (reserve.hotWalletGramNano !== undefined && big(reserve.hotWalletGramNano) !== gram) return null;
      if (reserve.requiredTotalGramNano !== undefined && big(reserve.requiredTotalGramNano) !== required) return null;
      if (reserve.gateOk !== undefined && p.refundReserveOk !== undefined && reserve.gateOk !== p.refundReserveOk) return null;
      if (reserve.status !== undefined && !['OK', 'SHORTFALL', 'GAS_FLOOR_LOW', 'UNKNOWN'].includes(reserve.status)) return null;
    }
    requiredTotalGramNano = required.toString();
  }
  return {
    network, generatedAt: new Date(p.fetchedAt * 1000).toISOString(),
    hotWalletA9Raw: p.a9Raw, roleBalancesGram: { presaleHotWallet: formatUnits(gram) },
    availableA9, reservedA9Raw: p.reservedA9Raw, reservedGramNano: p.reservedGramNano,
    hotWalletGramNano: p.gramNano, requiredTotalGramNano,
    reportedOk: p.ok === true,
    refundReserveOk: typeof p.refundReserveOk === 'boolean' ? p.refundReserveOk : null,
    refundReserveShortfallNano: p.refundReserveShortfallNano ?? null,
    refundReserveStatus: p.refundReserveStatus ?? reserve?.status ?? null,
  };
}

function trustedRunnerBalances(check, source, network, nowSec, maxAgeSec) {
  if (!check?.ok) return null;
  const snapshot = readRunnerPresaleSnapshot(check, source, network, nowSec, maxAgeSec);
  if (!snapshot || snapshot.reportedOk !== true) return null;
  return snapshot;
}

export function refundCoverage(roleBalances, reserveNano) {
  if (reserveNano === null) return 'UNKNOWN';
  if (reserveNano === '0') return 'NONE_DUE';
  try {
    return parseDecimalUnits(roleBalances?.presaleHotWallet) < BigInt(reserveNano) ? 'SHORTFALL' : 'COVERED';
  } catch { return 'UNKNOWN'; }
}

export function defaultOperatorSettings(env = {}) {
  return {
    network: String(env.A9_NETWORK || 'mainnet').trim().toLowerCase(),
    inventory: {
      hardStopA9Raw: String(env.A9_PRESALE_MIN_A9_RAW || env.A9_HOT_WALLET_MIN_A9_RAW || '1000000000000000'),
      lowInventoryA9Raw: String(env.A9_HOT_WALLET_ALERT_A9_RAW || env.A9_PRESALE_ALERT_A9_RAW || '2000000000000000'),
    },
    roles: env.roles || {},
    alerts: {
      runnerHeartbeatMaxStaleSec: Number(env.A9_RUNNER_HEARTBEAT_MAX_STALE_SEC || 120),
      backupMaxAgeHours: Number(env.A9_BACKUP_MAX_AGE_HOURS || 24),
      depositPendingRetryAfterSec: Number(env.A9_DEPOSIT_PENDING_RETRY_AFTER_SEC || 30),
    },
    reserve: {
      bufferNano: String(env.A9_REFUND_RESERVE_BUFFER_NANO ?? '100000000'),
      minGramFloorNano: String(env.A9_HOT_WALLET_MIN_GRAM_NANO ?? '100000000'),
    },
    gates: {
      A9_REQUIRE_RUNNER_HEARTBEAT: env.A9_REQUIRE_RUNNER_HEARTBEAT ?? '1',
    },
  };
}

/**
 * Build a compact operator overview.
 * @param {object} args
 * @param {object} args.db D1-compatible database binding (also accepts SQLite adapter)
 * @param {object} [args.settings] result of defaultOperatorSettings or operations config
 * @param {number} [args.nowSec]
 * @param {object|null} [args.chainState] explicit chain snapshot (never fetched here)
 * @param {object|null} [args.runnerSource] pinned master and owner required for dashboard inventory
 * @param {object|null} [args.backup] { lastBackupAtMs, path } or date string
 * @param {object|null} [args.reconcileReport] optional operations/reconcile result (avoids duplicate audit)
 */
export async function buildOperatorOverview({
  db, settings = defaultOperatorSettings(), nowSec = Math.floor(Date.now() / 1000),
  chainState = null, backup = null, reconcileReport = null, runnerSource = null,
} = {}) {
  const errors = [];
  if (!db) throw new Error('operator overview requires a database binding');
  const network = String(settings.network || 'mainnet').trim().toLowerCase();
  const since = nowSec - 86400;
  const alertsCfg = { ...defaultOperatorSettings().alerts, ...(settings.alerts || {}) };
  const inventoryCfg = { ...defaultOperatorSettings().inventory, ...(settings.inventory || {}) };

  const query = async (sql, ...params) => {
    const stmt = db.prepare(sql);
    const res = await (typeof stmt.bind === 'function'
      ? (params.length ? stmt.bind(...params) : stmt).all()
      : stmt.all(...params));
    const values = Array.isArray(res) ? res : res?.results;
    if (res?.success === false || !Array.isArray(values)) throw new Error('no result');
    return values;
  };
  const rows = async (sql, ...params) => {
    try { return await query(sql, ...params); }
    catch {
      errors.push('QUERY_FAILED: ' + sql.match(/FROM\s+(\w+)/i)?.[1]);
      return [];
    }
  };

  // Use one SQLite snapshot for both sets of counts and the original
  // completed quotes. The two date cutoffs apply to different events.
  const orderSql = legacy => `WITH totals AS (
      SELECT status AS state, COUNT(*) AS n, COUNT(CASE WHEN created_at >= ? THEN 1 END) AS recent,
        MAX(CASE WHEN created_at >= ? OR updated_at >= ? THEN
          typeof(created_at) != 'integer' OR typeof(updated_at) != 'integer'
          OR created_at NOT BETWEEN -9007199254740991 AND 9007199254740991
          OR updated_at NOT BETWEEN -9007199254740991 AND 9007199254740991
          ${legacy ? '' : `OR expires_at NOT BETWEEN -9007199254740991 AND 9007199254740991
          OR bonus_rolled NOT BETWEEN -9007199254740991 AND 9007199254740991`} END) AS invalid
      FROM presale_orders GROUP BY status
    )
    SELECT totals.*, ${legacy ? 'o.*' : `o.status, o.order_id, o.wallet_key, o.sku_id, o.open_mode, o.a9_amount_raw,
      o.memo, o.created_at, o.expires_at, o.ton_nano, o.checkout_quote_json`}
    FROM totals LEFT JOIN presale_orders o
      ON o.status = CASE WHEN totals.state = 'COMPLETED' THEN totals.state END AND o.updated_at >= ?`;
  const cutoffs = [since, since, since, since];
  const orders = await query(orderSql(false), ...cutoffs).catch(error => {
    // Older ledgers lack some quote columns. Other errors must remain unknown.
    if (/no such column:\s*(?:o\.)?(wallet_key|sku_id|open_mode|expires_at|checkout_quote_json|bonus_rolled)\b/i.test(error?.message || ''))
      return rows(orderSql(true), ...cutoffs);
    errors.push('QUERY_FAILED: presale_orders');
    return [];
  });
  const invalidOrders = orders.some(o => o.invalid);
  if (invalidOrders) errors.push('INVALID_ORDER_FIELDS');
  const ordersKnown = !errors.length;
  const byStatus = new Map(), recent = new Map(), completedToday = [];
  for (const o of orders) {
    byStatus.set(o.state, o.n);
    if (o.recent) recent.set(o.state, o.recent);
    if (o.status === 'COMPLETED') completedToday.push(o);
  }
  // Cash received is a wallet movement. Only CONFIRM is a sales receipt.
  const inboundToday = await rows('SELECT decision, value_nano FROM presale_inbound_txs WHERE created_at >= ?', since);
  const grossReceivedNano = sum(inboundToday, r => r.value_nano);
  let confirmedInboundCount = 0;
  const salesReceivedNano = sum(inboundToday, r => {
    if (r.decision !== 'CONFIRM') return 0n;
    confirmedInboundCount++;
    return r.value_nano;
  });
  const refunds = await rows("SELECT amount FROM presale_payouts WHERE kind='REFUND' AND status='CONFIRMED' AND updated_at >= ?", since);
  const refundsTodayNano = sum(refunds, r => r.amount);
  const netReceivedNano = grossReceivedNano !== null && refundsTodayNano !== null ? grossReceivedNano - refundsTodayNano : null;
  let unquotedCompleted = 0;
  const completedRevenueNano = sum(completedToday, o => {
    const quote = orderQuote(o);
    if (!quote) unquotedCompleted++;
    return quote?.payTonNano ?? o.ton_nano;
  });
  if ([grossReceivedNano, salesReceivedNano, refundsTodayNano, completedRevenueNano].includes(null)) errors.push('INVALID_AMOUNT');
  const todayKnown = !errors.length;

  // Never SUM raw amounts in SQLite. A single day's total can exceed 2^53.
  const payoutsByStatusRows = await rows('SELECT kind, status, COUNT(*) AS n FROM presale_payouts GROUP BY kind, status');
  const chestJobsRows = await rows('SELECT status, COUNT(*) AS n FROM quest_card_chest_jobs GROUP BY status');
  const exceptionRows = await rows("SELECT order_id, status, last_error, completed_at FROM quest_card_chest_jobs WHERE status IN ('NEEDS_REVIEW','DEAD_LETTER') ORDER BY completed_at DESC LIMIT 20");
  const reviewOrdersRows = await rows("SELECT order_id, status, last_error, updated_at FROM presale_orders WHERE status IN ('NEEDS_REVIEW','PAYOUT_NEEDS_REVIEW') ORDER BY updated_at DESC LIMIT 20");
  const pendingStakeRows = await rows("SELECT COUNT(*) AS n FROM quest_card_stake_intents WHERE status IN ('PENDING','REVIEW') AND signing_prepared_at IS NOT NULL");
  const pendingPaidIntentsRows = await rows('SELECT COUNT(*) AS n FROM quest_card_paid_intents WHERE output_card_id IS NULL AND cancelled_at IS NULL');
  const promoJobsRows = await rows("SELECT status, COUNT(*) AS n FROM quest_card_promo_jobs WHERE status IN ('PENDING','NEEDS_REVIEW') GROUP BY status");
  const anomalies = [...(reconcileReport?.anomalies || [])];
  let obligations = reconcileReport?.summary?.obligations;
  if (!obligations) {
    // Exclude settled sales. Refunds require their original fee snapshot and
    // payment even if a row claims that nothing remained to return.
    const orders = await rows(`SELECT order_id, status, inbound_tx_hash, payout_tx_hash, a9_amount_raw, refund_ton_nano, bonus_rolled, bonus_a9_raw,
      wallet_key, wallet_address, sku_id, open_mode, memo, created_at, expires_at, ton_nano, checkout_quote_json
      FROM presale_orders o WHERE status NOT IN ('COMPLETED','EXPIRED','CANCELLED','PENDING_PAYMENT','PENDING_TON')
        OR (status='COMPLETED' AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id
          AND kind='A9' AND p.status='CONFIRMED' AND p.tx_hash IS NOT NULL))`);
    const inbound = await rows(`SELECT i.tx_hash, i.order_id, i.decision, i.anomaly_status, i.value_nano, i.fee_nano, i.sender, i.memo
      FROM presale_inbound_txs i LEFT JOIN presale_orders o ON o.order_id=i.order_id AND o.inbound_tx_hash=i.tx_hash
      WHERE i.decision='REFUND' OR o.status IN ('REFUND_PENDING','REFUND_SENT','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')
        OR (i.decision='CONFIRM' AND (o.order_id IS NULL OR o.status IN ('PENDING_PAYMENT','PENDING_TON','EXPIRED','CANCELLED')))
        OR (i.decision NOT IN ('CONFIRM','REFUND','IGNORE_DUST','OTHER_FLOW')
          AND NOT (i.decision='ANOMALY' AND COALESCE(i.anomaly_status,'') IN ('CLOSED_NO_REFUND','REFUND_QUEUED')))
        OR (i.anomaly_status='REFUND_QUEUED' AND NOT EXISTS (SELECT 1 FROM presale_payouts p
          WHERE p.inbound_tx_hash=i.tx_hash AND kind='REFUND' AND p.status='CONFIRMED' AND p.tx_hash IS NOT NULL))`);
    const payouts = await rows(`SELECT payout_id, order_id, inbound_tx_hash, kind, amount, status, ambiguous, tx_hash, recipient
      FROM presale_payouts WHERE kind='REFUND' OR status!='CONFIRMED' OR tx_hash IS NULL`);
    if (orders.some(o=>o.status==='BOX_STORED')) attachBoxes(orders,await rows(activeBoxSql));
    obligations = ledgerObligations(orders, inbound, payouts, (code, detail, key) => anomalies.push({ code, detail, key }), network);
  }
  if (anomalies.some(a => ['INVALID_OBLIGATION','INBOUND_BAD_AMOUNT','PAYOUT_BAD_AMOUNT','ORDER_BAD_AMOUNT'].includes(a.code))) errors.push('INVALID_OBLIGATION');
  if (errors.length) obligations = {};
  const {
    pendingOrderA9Raw = null, inFlightOrderA9Raw = null, pendingRefundNano = null, inFlightRefundNano = null,
    pendingRefundCount = null, inFlightRefundCount = null, pendingOrderCount = null, inFlightOrderCount = null,
  } = obligations;
  const refundReserveNano = sum([pendingRefundNano, inFlightRefundNano])?.toString() ?? null;

  // 3) Service heartbeat.
  const heartbeatRows = await rows("SELECT runner_id, role, network, last_seen_at, meta_json FROM runner_heartbeats WHERE network=? AND role='payout_daemon' ORDER BY last_seen_at DESC LIMIT 20", network);
  const maxAgeSec = resolveRunnerHeartbeatMaxAgeSec({ A9_RUNNER_HEARTBEAT_MAX_STALE_SEC: alertsCfg.runnerHeartbeatMaxStaleSec });
  const payoutHeartbeat = heartbeatRows.find(row => row.role === 'payout_daemon') || null;
  const heartbeatCheck = payoutHeartbeat
    ? evaluateRunnerHeartbeat(payoutHeartbeat, { expectedNetwork: network, nowSec, maxAgeSec })
    : { ok: false, reason: 'MISSING' };
  const heartbeat = {
    status: heartbeatCheck.ok ? 'OK' : 'STALE',
    runnerId: payoutHeartbeat?.runner_id || null,
    lastSeenAt: payoutHeartbeat?.last_seen_at ? Number(payoutHeartbeat.last_seen_at) : null,
    ageSec: payoutHeartbeat?.last_seen_at ? nowSec - Number(payoutHeartbeat.last_seen_at) : null,
    maxAgeSec,
    reason: heartbeatCheck.ok ? null : (heartbeatCheck.reason || 'STALE'),
  };

  // 4) Balance and round evidence have independent timestamps and sources.
  const tiedHeartbeat = heartbeatRows.length > 1 && heartbeatRows[0].last_seen_at === heartbeatRows[1].last_seen_at;
  const runner = runnerSource && !tiedHeartbeat
    ? trustedRunnerBalances(heartbeatCheck, runnerSource, network, nowSec, maxAgeSec)
    : null;
  // Even a degraded/not-ok runner publishes its last validated GRAM snapshot;
  // use it for the reserve display so an operator can see the exact shortfall.
  const observedRunner = runnerSource && !tiedHeartbeat
    ? readRunnerPresaleSnapshot(heartbeatCheck, runnerSource, network, nowSec, maxAgeSec)
    : null;
  const wallet = runnerSource ? runner : chainState;
  const inventory = assessInventory(wallet, network, nowSec * 1000, inventoryCfg, obligations, runner?.availableA9);
  const inventoryStatus = inventory.status;
  inventory.runnerReportedInventoryOk = observedRunner ? observedRunner.reportedOk : null;
  const roleBalancesGram = !inventory.issue && wallet?.roleBalancesGram && typeof wallet.roleBalancesGram === 'object'
    ? { ...wallet.roleBalancesGram } : null;
  // D-03 reserve: recompute from the ledger snapshot and the actual hot-wallet
  // GRAM balance. Missing evidence yields UNKNOWN (never a healthy zero).
  let hotGramNano = null;
  if (runner?.hotWalletGramNano != null) hotGramNano = runner.hotWalletGramNano;
  else if (observedRunner?.hotWalletGramNano != null) hotGramNano = observedRunner.hotWalletGramNano;
  else if (!snapshotIssue(chainState, network, nowSec * 1000)) {
    try { hotGramNano = parseDecimalUnits(chainState?.roleBalancesGram?.presaleHotWallet).toString(); } catch { hotGramNano = null; }
  }
  const reserve = computeRefundReserve({
    obligations: errors.length ? null : obligations,
    hotGramNano,
    env: {
      A9_REFUND_RESERVE_BUFFER_NANO: settings.reserve?.bufferNano,
      A9_HOT_WALLET_MIN_GRAM_NANO: settings.reserve?.minGramFloorNano,
    },
  });
  if (observedRunner && !observedRunner.reportedOk) reserve.runnerReportedOk = false;
  const coverage = reserve.coverage;
  // New runners publish a total reserve; legacy snapshots only held principal.
  const runnerTotal = runner?.requiredTotalGramNano ?? null;
  const inconsistentReserve = runnerTotal !== null && reserve.requiredTotalGramNano !== null
    ? BigInt(runnerTotal) !== BigInt(reserve.requiredTotalGramNano)
    : (runner && refundReserveNano !== null && BigInt(runner.reservedGramNano) > BigInt(refundReserveNano));
  if (snapshotIssue(chainState, network, nowSec * 1000)) chainState = null;
  const protocolState = chainState?.protocolState || chainState?.protocol || null;
  const round = chainState?.round || chainState?.currentRound || null;
  const market = chainState?.market || chainState?.price || null;

  // 5) Backup freshness.
  let backupInfo = null;
  if (backup) {
    let atMs = typeof backup === 'number' ? backup : (backup.lastBackupAtMs ?? (backup.createdAt ? Date.parse(backup.createdAt) : null));
    if (!Number.isFinite(atMs) && backup.createdAt) atMs = Date.parse(backup.createdAt);
    if (Number.isFinite(atMs) && atMs <= nowSec * 1000 + 999) {
      const ageHours = (nowSec * 1000 - atMs) / 3600000;
      backupInfo = {
        lastBackupAt: new Date(atMs).toISOString(), ageHours: Math.round(ageHours * 100) / 100,
        maxAgeHours: Number(alertsCfg.backupMaxAgeHours || 24),
        status: ageHours > Number(alertsCfg.backupMaxAgeHours || 24) ? 'STALE' : 'OK',
        path: backup.path || null,
      };
    }
  }
  if (!backupInfo) backupInfo = { status: 'MISSING', maxAgeHours: Number(alertsCfg.backupMaxAgeHours || 24) };

  // 6) Audit tail.
  const audit = await rows('SELECT action, path, method, status_code, operator_id, created_at FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT 10');

  // D-10: card A9 liability accounting (read-only). Card tables are optional in
  // legacy/minimal ledgers: missing tables are shown as UNKNOWN + warning,
  // never as a healthy zero, and never silently folded into the GRAM reserve.
  const clRows = await Promise.all(CARD_QUERIES.map(sql => query(sql).catch(() => null)));
  const clMissing = Object.keys(CARD_COLUMNS).filter((_, i) => clRows[i] === null);
  const [listings, paidIntents, events, stakeIntents] = clRows;
  const cardLiability = summarizeCardLiability({ listings, paidIntents, events, stakeIntents, tablesMissing: clMissing, nowSec });

  const exceptions = [
    ...anomalies.map(a => ({ source: 'reconcile', code: a.code, key: a.key || null, detail: a.detail || null })),
    ...exceptionRows.map(r => ({ source: 'chest_job', code: r.status, key: r.order_id, detail: r.last_error || null })),
    ...reviewOrdersRows.map(r => ({ source: 'order', code: r.status, key: r.order_id, detail: r.last_error || null })),
  ];

  // 7) New-risk pause guidance (never auto-resumes; operator decides).
  const pauseReasons = [];
  if (inconsistentReserve) pauseReasons.push('REFUND_RESERVE_MISMATCH');
  if (reserve.status === 'SHORTFALL') pauseReasons.push('REFUND_RESERVE_SHORTFALL');
  else if (reserve.status === 'GAS_FLOOR_LOW') pauseReasons.push('REFUND_RESERVE_GAS_FLOOR_LOW');
  else if (reserve.status === 'UNKNOWN') {
    // No hot-wallet GRAM evidence: if there is an actual refund/delivery
    // obligation (or the ledger is unreadable) fail closed and pause. With a
    // completely clean ledger there is nothing to reserve beyond the advisory
    // buffer, so surface a warning instead of a false incident.
    const knownObligations = [pendingRefundNano, inFlightRefundNano, pendingOrderA9Raw, inFlightOrderA9Raw];
    const hasLiability = knownObligations.some(v => v !== null && v !== undefined && BigInt(v) > 0n);
    if (hasLiability || errors.length || knownObligations.some(v => v === null || v === undefined)) {
      pauseReasons.push('REFUND_RESERVE_UNKNOWN');
    }
  }
  if (observedRunner && !observedRunner.reportedOk && reserve.status === 'OK') pauseReasons.push('RUNNER_INVENTORY_NOT_OK');
  if (errors.length) pauseReasons.push('LEDGER_UNAVAILABLE');
  if (inventoryStatus === 'LOW') pauseReasons.push('INVENTORY_LOW');
  if (exceptionRows.some(r => r.status === 'NEEDS_REVIEW') || reviewOrdersRows.length ||
      payoutsByStatusRows.some(r => r.status === 'NEEDS_REVIEW')) pauseReasons.push('MANUAL_REVIEW');
  if (inventoryStatus === 'HARDSTOP') pauseReasons.push('INVENTORY_HARDSTOP');
  if (inventoryStatus === 'UNKNOWN') pauseReasons.push('INVENTORY_UNKNOWN');
  if (!heartbeatCheck.ok) pauseReasons.push('RUNNER_HEARTBEAT_STALE');
  if (anomalies.length) pauseReasons.push('RECONCILE_ANOMALIES');
  if (chestJobsRows.some(r => r.status === 'DEAD_LETTER' && Number(r.n) > 0)) pauseReasons.push('CARD_JOB_DEAD_LETTER');
  if (cardLiability.status === 'ACTION_REQUIRED') pauseReasons.push('CARD_LIABILITY_REVIEW');
  else if (cardLiability.status === 'UNKNOWN' && !clMissing.length) pauseReasons.push('CARD_LIABILITY_UNKNOWN');
  const warningsList = [];
  if (backupInfo.status !== 'OK') warningsList.push('BACKUP_' + backupInfo.status);
  if (inventory.issue) warningsList.push(inventory.issue);
  if (reserve.status === 'UNKNOWN') warningsList.push('REFUND_RESERVE_UNKNOWN');
  if (clMissing.length) warningsList.push('CARD_LIABILITY_SCHEMA_MISSING');
  const todayAmount = v => todayKnown ? v.toString() : null;

  return {
    schema: 'a9-operator-overview/1',
    generatedAt: new Date(nowSec * 1000).toISOString(),
    nowSec,
    network,
    today: {
      since,
      ordersCreated: todayKnown ? [...recent.values()].reduce((total, n) => total + n, 0) : null,
      ordersByStatus: invalidOrders ? {} : Object.fromEntries(recent),
      completedOrders: todayKnown ? completedToday.length : null,
      confirmedInboundCount: todayKnown ? confirmedInboundCount : null,
      grossReceivedNano: todayAmount(grossReceivedNano),
      salesReceivedNano: todayAmount(salesReceivedNano),
      refundsPaidNano: todayAmount(refundsTodayNano),
      netReceivedNano: todayAmount(netReceivedNano),
      completedRevenueNano: todayAmount(completedRevenueNano),
      unquotedCompletedOrders: ordersKnown ? unquotedCompleted : null,
    },
    inventory: {
      ...inventory,
      chestJobsByStatus: Object.fromEntries(chestJobsRows.map(r => [r.status, Number(r.n)])),
    },
    obligations: {
      pendingOrderA9Raw,
      inFlightOrderA9Raw,
      pendingRefundNano,
      inFlightRefundNano,
      refundReserveNano,
      pendingRefundCount: pendingRefundCount ?? null,
      inFlightRefundCount: inFlightRefundCount ?? null,
      pendingOrderCount: pendingOrderCount ?? null,
      inFlightOrderCount: inFlightOrderCount ?? null,
      ordersByStatus: Object.fromEntries(byStatus),
      payoutsByStatus: payoutsByStatusRows.map(r => ({ kind: r.kind, status: r.status, count: Number(r.n) })),
      pendingStakeIntents: pendingStakeRows[0]?.n ?? null,
      pendingPaidCardIntents: pendingPaidIntentsRows[0]?.n ?? null,
      openPromoJobs: Object.fromEntries(promoJobsRows.map(r => [r.status, Number(r.n)])),
    },
    wallets: {
      roleBalancesGram,
      refundCoverage: coverage,
      runnerReservedA9Raw: runner?.reservedA9Raw ?? null,
      runnerReservedGramNano: runner?.reservedGramNano ?? null,
      snapshotAt: inventory.issue ? null : wallet?.generatedAt,
      hotWalletA9Raw: inventory.hotWalletA9Raw,
      refundReserveNano,
      requiredReserveGramNano: reserve.requiredTotalGramNano,
      refundReserveOk: reserve.gateOk,
      refundReserveStatus: reserve.status,
      refundReserveShortfallNano: reserve.suggestedTopUpGramNano,
      reserveCoverage: reserve.coverage,
    },
    reserve,
    cardLiability,
    chain: {
      snapshotAt: chainState?.generatedAt || null,
      protocolState,
      round,
      market,
      pendingDeposits: chainState?.pendingDeposits ?? null,
      pendingTicketConfirms: chainState?.pendingTicketConfirms ?? null,
      failedPayouts: chainState?.failedPayouts ?? null,
    },
    heartbeat,
    backup: backupInfo,
    exceptions: {
      total: exceptions.length,
      reconcileAnomalyCount: anomalies.length,
      chestJobDeadLetters: exceptionRows.filter(r => r.status === 'DEAD_LETTER').length,
      items: exceptions.slice(0, 30),
    },
    audit: audit.map(r => ({
      action: r.action, path: r.path, method: r.method, statusCode: Number(r.status_code),
      operatorId: r.operator_id || null, createdAt: Number(r.created_at),
    })),
    risk: {
      pauseNewRisk: pauseReasons.length > 0,
      pauseReasons,
      warnings: warningsList,
    },
    errors,
  };
}

const gram = (nano) => {
  if (nano === null || nano === undefined) return '待核验';
  const v = BigInt(nano);
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  return `${sign}${abs / 1_000_000_000n}.${String(abs % 1_000_000_000n).padStart(9, '0')} GRAM`;
};
const a9 = (raw) => {
  if (raw === null || raw === undefined) return '待核验';
  const v = BigInt(raw);
  if (v < 0n) return '-' + a9(-v);
  return `${v / 1_000_000_000n}.${String(v % 1_000_000_000n).padStart(9, '0')} A9`;
};

export function formatOperatorOverview(o) {
  const lines = [];
  lines.push(`A9 单人运营日报 · ${o.generatedAt.slice(0, 16).replace('T', ' ')} UTC · ${o.network}`);
  lines.push(`[状态] ${o.risk.pauseNewRisk ? '建议暂停新增风险：' + o.risk.pauseReasons.join(', ') : '新增风险检查通过'}`
    + (o.risk.warnings.length ? `；提醒：${o.risk.warnings.join(', ')}` : ''));
  lines.push(`[当日] 过去 24 小时新建订单 ${o.today.ordersCreated ?? '待核验'}，完成 ${o.today.completedOrders ?? '待核验'}，销售收款 ${gram(o.today.salesReceivedNano)}，全部入账 ${gram(o.today.grossReceivedNano)}，已退 ${gram(o.today.refundsPaidNano)}，净收 ${gram(o.today.netReceivedNano)}`);
  lines.push(`[库存/待履约] 热钱包 ${a9(o.inventory.hotWalletA9Raw)}，扣除待履约及在途后 ${a9(o.inventory.availableA9Raw)} (${o.inventory.status})；待出账 A9 ${a9(o.obligations.pendingOrderA9Raw)}；在途 A9 ${a9(o.obligations.inFlightOrderA9Raw)}；卡任务 ${JSON.stringify(o.inventory.chestJobsByStatus)}`);
  const rv = o.reserve || {};
  lines.push(`[钱包/退款准备金] 待退本金 ${gram(o.obligations.pendingRefundNano)}，在途退本金 ${gram(o.obligations.inFlightRefundNano)}；退款 gas ${gram(rv.refundGasReserveNano)}；退款准备金(本金+gas) ${gram(rv.refundReserveNano)}；角色余额 GRAM ${o.wallets.roleBalancesGram ? JSON.stringify(o.wallets.roleBalancesGram) : '待核验'}`);
  lines.push(`[hot 钱包总储备] 热钱包 GRAM ${gram(rv.hotWalletGramNano)}；待履约发货 gas ${gram(rv.fulfillmentGasReserveNano)}（${rv.pendingOrderCount ?? '待核验'} 笔）；已广播未确认支出 ${gram(rv.unconfirmedSpendNano)}（A9 ${rv.unconfirmedOrderCount ?? '待核验'} 笔，A9 本金 ${a9(rv.unconfirmedA9Raw)}）；安全 buffer ${gram(rv.safetyBufferNano)}；所需总储备 ${gram(rv.requiredTotalGramNano)}；缺口 ${gram(rv.gapGramNano)}；建议补足 ${gram(rv.suggestedTopUpGramNano)}（${rv.status || 'UNKNOWN'}${rv.gateOk === false ? '，会停新单' : ''}）`);
  if (o.cardLiability) {
    const cl = o.cardLiability;
    lines.push(`[卡类 A9 责任] ${cl.status || 'UNKNOWN'}：市场待处置 ${cl.counts?.marketOpen ?? '待核验'} 笔，付费卡单待核验 ${cl.counts?.paidIntentsOpen ?? '待核验'} 笔，锁仓待核验 ${cl.counts?.stakeReview ?? '待核验'} 笔；A9 在险/待退参考 ${a9(cl.a9AtRiskRaw)}；纳入统一 GRAM 准备金=${cl.reserveIncluded === true ? '是' : '否（待业主决定）'}`);
  }
  const r = o.chain.round;
  lines.push(`[轮次/行情] ${r ? `轮次 #${r.roundId ?? '?'} 状态 ${r.status ?? r.state ?? '?'}` : '无轮次数据'}；行情 ${o.chain.market ? JSON.stringify(o.chain.market) : '待核验'}；链快照 ${o.chain.snapshotAt || '缺失'}`);
  lines.push(`[服务心跳] ${o.heartbeat.status}${o.heartbeat.ageSec != null ? `（${o.heartbeat.ageSec}s 前，上限 ${o.heartbeat.maxAgeSec}s）` : ''}`);
  lines.push(`[备份] ${o.backup.status}${o.backup.ageHours != null ? `（${o.backup.ageHours}h 前，上限 ${o.backup.maxAgeHours}h）` : ''}`);
  lines.push(`[异常队列] ${o.exceptions.total} 项（对账 ${o.exceptions.reconcileAnomalyCount}，发卡死信 ${o.exceptions.chestJobDeadLetters}）`);
  lines.push(`[审计] 最近 ${o.audit.length} 条`);
  if (o.errors.length) lines.push(`[错误] ${o.errors.join('; ')}`);
  return lines.join('\n');
}
