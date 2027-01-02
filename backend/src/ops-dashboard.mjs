import { POOL_SKUS, REALM_S53_SKUS, REALM_V10_SKUS, SINGULARITY_SKU, vaultCardSlots } from './paid-chest-rewards.mjs';
import { ALL_CHEST_CATALOG, BLIND_CHEST_ARCHIVE, BLIND_CHEST_CATALOG, POOL_CATALOG, REALM_S53_CATALOG, getChestCatalog } from './chest-engine.mjs';
import { evaluateRunnerHeartbeat, resolveRunnerHeartbeatMaxAgeSec } from './readiness.mjs';
import { readRunnerPresaleSnapshot } from './operator-overview.mjs';
import { opsQueries } from './ops-dashboard-queries.mjs';
import { addressAliases, parseTonAddress, addressKey } from './ton-address.mjs';
import { simulateOpsFunds } from './ops-funds.mjs';

const skus = Object.keys(ALL_CHEST_CATALOG);
const vaultRules = JSON.stringify(Object.values(BLIND_CHEST_ARCHIVE).map(pack => ({
  sku: pack.skuId, price: pack.priceNano, base: pack.baseA9Raw,
  awards: pack.blindRewards.map(({a9Raw,rewardId}) => ({a9Raw,rewardId})),
})));
const DAY = 86400;
const OFFSET = 8 * 3600;

export function beijingDay(nowSec, previous = false) {
  if (!Number.isSafeInteger(nowSec) || nowSec <= DAY) throw new TypeError('INVALID_OPS_TIME');
  const today = Math.floor((nowSec + OFFSET) / DAY) * DAY - OFFSET;
  const start = previous ? today - DAY : today;
  return { date: new Date((start + OFFSET) * 1000).toISOString().slice(0,10),
    start, end: previous ? today : nowSec + 1 };
}

function readHealth(rows, env, nowSec, maxAgeSec) {
  const network = env.A9_NETWORK;
  const checks = rows.map(row => evaluateRunnerHeartbeat(row, { expectedNetwork: network, nowSec, maxAgeSec }));
  const live = checks.filter(c => c.meta?.executeLive === true);
  const unknown = { runner: 'UNAVAILABLE', lastSeenAt: null, hotA9Raw: null, hotGramNano: null,
    refundReserveStatus: 'UNKNOWN', reservePrincipalNano: null, reserveCount: null, operatingReserveNano: null };
  if (rows.length > 20 || live.length > 1) return { ...unknown, runner: 'AMBIGUOUS' };
  const check = live[0];
  if (!check || !Number.isSafeInteger(check.ts) || check.ts > nowSec || checks.some(c => !c.meta)) return unknown;
  const flags = [check.meta.signerReady, check.meta.walletMatched, check.meta.broadcastEnabled];
  const runner = check.ok && flags.every(v => v === undefined || v === true) ? 'OK' : 'DEGRADED';
  const snapshot = readRunnerPresaleSnapshot(check, {
    jettonMaster: env.A9_JETTON_MASTER_ADDRESS, walletAddress: env.A9_PRESALE_HOT_WALLET_ADDRESS,
  }, network, nowSec, maxAgeSec);
  const p = check.meta.inventory?.presale;
  const r = p?.reserve;
  const unavailable = { ...unknown, runner: 'DEGRADED', lastSeenAt: check.ts };
  if (!snapshot || !r || r.schema !== 'a9-refund-reserve/1' ||
      !['OK','SHORTFALL','GAS_FLOOR_LOW'].includes(r.status) || snapshot.refundReserveStatus !== r.status ||
      (!snapshot.reportedOk && !['LOW_REFUND_RESERVE','LOW_GRAM_GAS','LOW_A9_INVENTORY'].includes(p.reason)) ||
      ![r.requiredTotalGramNano, r.refundPrincipalNano, r.minGramFloorNano, r.refundGasReserveNano,
        r.safetyBufferNano, r.unconfirmedSpendNano, r.fulfillmentGasReserveNano].every(
        n => typeof n === 'string' && /^(0|[1-9]\d{0,35})$/.test(n))) return unavailable;
  const required = BigInt(r.requiredTotalGramNano);
  const principal = BigInt(r.refundPrincipalNano);
  const hot = BigInt(snapshot.hotWalletGramNano);
  const floor = BigInt(r.minGramFloorNano);
  const status = hot < required ? 'SHORTFALL' : hot < required + floor ? 'GAS_FLOOR_LOW' : 'OK';
  if (required !== principal + BigInt(r.refundGasReserveNano) + BigInt(r.fulfillmentGasReserveNano)
      + BigInt(r.unconfirmedSpendNano) + BigInt(r.safetyBufferNano) || r.status !== status ||
      snapshot.requiredTotalGramNano !== r.requiredTotalGramNano || r.gateOk !== (status === 'OK') ||
      snapshot.refundReserveOk !== r.gateOk || !Number.isSafeInteger(r.refundCount) || r.refundCount < 0) return unavailable;
  return { runner: snapshot.reportedOk ? runner : 'DEGRADED', lastSeenAt: check.ts,
    hotA9Raw: snapshot.hotWalletA9Raw, hotGramNano: snapshot.hotWalletGramNano,
    refundReserveStatus: status, reservePrincipalNano: r.refundPrincipalNano, reserveCount: r.refundCount,
    operatingReserveNano: String(required - principal + floor) };
}

function ratio(n, d) {
  if (![n,d].every(v => Number.isSafeInteger(v) && v >= 0) || n > d) throw new Error('OPS_INVALID_COHORT');
  return d ? Number(BigInt(n) * 10000n / BigInt(d)) : null;
}

function sum(rows, field) {
  return String(rows.reduce((acc, row) => acc + BigInt(row[field]), 0n));
}

function summarize(tiers, buyers, growth, open, day, active) {
  const rows = tiers.filter(row => day ? row.period === 1 : row.period < 2);
  const users = day ? growth.newUsers : growth.users;
  const invited = day ? growth.newInvited : growth.invitedUsers;
  const invitations = day ? growth.newInvites : growth.invites;
  const linked = day ? growth.newLinked : growth.linkedInvites;
  const converted = day ? buyers.converted_today : buyers.converted_total;
  return {
    sold: rows.reduce((n,r) => n + r.n, 0), grossNano: sum(rows, 'gross'),
    buyers: day ? buyers.day_buyers : buyers.n,
    byTier: skus.filter(sku => Object.hasOwn(active, sku) || tiers.some(row => row.period < 2 && row.sku === sku)).map(sku => {
      const group = rows.filter(r => r.sku === sku);
      return { sku, sold: group.reduce((n,r) => n + r.n, 0), grossNano: sum(group, 'gross') };
    }),
    boundUsers: users, firstBuyers: day ? buyers.first_today : buyers.n,
    cohortFirstBuyers: converted, firstPurchaseBps: ratio(converted, users),
    referralBindings: invitations, referralsWithWallet: linked, referralToWalletBps: ratio(linked, invitations),
    invitedBoundUsers: invited, invitedShareBps: ratio(invited, users),
    unresolvedOrdersByCreation: day ? open.dayExceptions : open.totalExceptions,
    activeTeamsByJoin: day ? growth.newTeams : growth.teams,
    externalUv: null, inviteClicks: null, clickToBindingBps: null,
  };
}

function only(rows) {
  if (rows.length !== 1) throw new Error('OPS_INCOMPLETE_RESULT');
  return rows[0];
}

// Current batch commitments and the selected day's fulfilled awards. No user
// identifiers leave the query. Cast A9 totals to text before the JS boundary.
const stride = "(CASE WHEN o.sku_id IN ('"+SINGULARITY_SKU+"','" + POOL_SKUS[3]+"','"+REALM_S53_SKUS[3]+"','"+REALM_V10_SKUS[2]+"') THEN "+vaultCardSlots(SINGULARITY_SKU)+" ELSE 32 END)";
// Use the same SKU-dependent slot layout as mintOpenedCards. Attribute delivered
// awards to their own opening day even if the rest of the order is still sealed.
const deliveredBoxes = `UNION ALL
  SELECT CAST(x.a9_raw AS INTEGER)-CAST(o.a9_amount_raw AS INTEGER)/json_extract(o.checkout_quote_json,'$.quantity'),
    (SELECT COUNT(*) FROM quest_card_chest_drop_plans d WHERE d.order_id=o.order_id
      AND d.slot_index BETWEEN (x.box_no-1)*${stride} AND x.box_no*${stride}-1 AND d.tier='T4' AND d.status='MINTED'),
    (SELECT COUNT(*) FROM quest_card_chest_drop_plans d WHERE d.order_id=o.order_id
      AND d.slot_index BETWEEN (x.box_no-1)*${stride} AND x.box_no*${stride}-1 AND d.tier='T5' AND d.status='MINTED')
  FROM presale_box_items x JOIN presale_orders o USING(order_id)
    JOIN presale_box_openings b USING(opening_id)
    JOIN presale_payouts p ON p.order_id=b.opening_id AND p.kind='A9'
  WHERE o.sku_id IN (SELECT value FROM json_each(?1)) AND o.status IN ('BOX_STORED','COMPLETED')
    AND o.bonus_rolled=1 AND p.status='CONFIRMED' AND p.ambiguous=0 AND x.cards_delivered_at IS NOT NULL
    AND b.recipient_tx_hash IS NOT NULL AND b.delivered_at>=?2 AND b.delivered_at<?3`;
const boxStock = vault => `WITH awards AS (
  SELECT o.bonus_a9_raw extra,
    (SELECT COUNT(*) FROM quest_card_chest_drop_plans d
      WHERE d.order_id=o.order_id AND d.tier='T4' AND d.status='MINTED') t4,
    (SELECT COUNT(*) FROM quest_card_chest_drop_plans d
      WHERE d.order_id=o.order_id AND d.tier='T5' AND d.status='MINTED') t5
  FROM presale_orders o JOIN presale_payouts p ON p.order_id=o.order_id AND p.kind='A9'
    JOIN quest_card_chest_jobs j ON j.order_id=o.order_id AND j.status='DONE'
  WHERE o.sku_id IN (SELECT value FROM json_each(?1)) AND o.status='COMPLETED'
    AND o.bonus_rolled=1 AND p.status='CONFIRMED' AND p.updated_at>=?2 AND p.updated_at<?3
    AND json_type(o.checkout_quote_json,'$.quantity') IS NULL
  ${vault ? deliveredBoxes : ''}
)
SELECT c.pool_key pool, c.max_supply-c.minted_count-COALESCE((
    SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
    WHERE r.batch_id=c.batch_id AND r.pool_key=c.pool_key AND r.status='RESERVED'),0) remaining,
  b.cap_raw cap, b.spent_raw spent,
  (SELECT CAST(COALESCE(SUM(CAST(extra AS INTEGER)),0) AS TEXT) FROM awards) extra,
  (SELECT COALESCE(SUM(t4),0) FROM awards) t4,
  (SELECT COALESCE(SUM(t5),0) FROM awards) t5
FROM quest_card_batch_caps c JOIN promo_budget_ledger b ON b.bucket_key='presale_promo'
WHERE c.batch_id='batch_1' AND c.pool_key GLOB 'T[1-5]_TRADABLE'`;

function boxMetrics(rows) {
  const cards = Object.fromEntries(rows.map(r => [r.pool.slice(0,2),r.remaining]));
  const r = rows[0];
  if (Object.keys(cards).length !== 5 || rows.some(x => !Number.isSafeInteger(x.remaining) || x.remaining < 0)
      || ![r.cap, r.spent, r.extra].every(x => /^\d+$/.test(x)) || BigInt(r.cap) < BigInt(r.spent)
      || ![r.t4,r.t5].every(n=>Number.isSafeInteger(n) && n>=0)) throw new Error('OPS_INVALID_BOX_STOCK');
  const bonus = BigInt(r.cap)-BigInt(r.spent);
  return { cards, settledDayT5:r.t5, remainingBonusRaw: String(bonus),
    remainingPerT4Raw: cards.T4 ? String(bonus/BigInt(cards.T4)) : null,
    settledDayPerT4Raw: r.t4 ? String(BigInt(r.extra)/BigInt(r.t4)) : null };
}

export async function readOpsDashboard({ db, env, nowSec, previous = false, gramUsd }) {
  const network = env.A9_NETWORK;
  if (!['mainnet','testnet'].includes(network)) throw new Error('OPS_NETWORK_UNKNOWN');
  const period = beijingDay(nowSec, previous);
  const maxAgeSec = resolveRunnerHeartbeatMaxAgeSec(env);
  const aliases = value => addressAliases(value).filter(a => {
    const parsed = parseTonAddress(a);
    return parsed && (network !== 'mainnet' || !parsed.testOnly);
  });
  const active = getChestCatalog(env.A9_CHEST_REWARD_VERSION,env.A9_REALM_EDITION);
  const snapshot = async (vault=false,missing=[],hasIds=false) => {
    const queries = opsQueries({ skus, network, nowSec, ...period, maxAgeSec, vaultRules:vault && vaultRules, hasIds,
      saleAddresses: aliases(env.A9_PRESALE_SALE_WALLET_ADDRESS || env.A9_TEAM_WALLET_ADDRESS),
      hotAddresses: aliases(env.A9_PRESALE_HOT_WALLET_ADDRESS) });
    if ([BLIND_CHEST_CATALOG, POOL_CATALOG, REALM_S53_CATALOG].includes(active)) queries.push([boxStock(vault), JSON.stringify(Object.keys(BLIND_CHEST_ARCHIVE)), period.start, period.end]);
    if (missing.length) queries[1][3] = JSON.stringify(missing.map(value => [value, addressKey(value)]));
    const batch = await db.batch(queries.map(([sql,...args]) => args.length ? db.prepare(sql).bind(...args) : db.prepare(sql)));
    if (!Array.isArray(batch) || batch.length !== queries.length || batch.some(r => r?.success !== true || !Array.isArray(r.results))) {
      throw new Error('OPS_INCOMPLETE_RESULT');
    }
    return batch;
  };
  let batch = await snapshot();
  const missing = JSON.parse(only(batch[1].results).missing);
  // The old release can run the original read-only batch with zero references
  // to absent tables. If Vault is installed, use only the second atomic snapshot.
  const {vaultTables,storedOrders,hasIds}=only(batch[2].results);
  if (![0,2].includes(vaultTables) || (!vaultTables && storedOrders)) throw new Error('OPS_VAULT_SCHEMA');
  if (missing.length || vaultTables) {
    batch = await snapshot(vaultTables===2,missing,hasIds);
    if (only(batch[2].results).vaultTables!==vaultTables || only(batch[2].results).hasIds!==hasIds) throw new Error('OPS_VAULT_SCHEMA');
    if (JSON.parse(only(batch[1].results).missing).length) throw new Error('OPS_REFERRAL_REVIEW');
  }
  const [sales, growthRows, openRows, inboundRows, refundRows, heartbeats] = batch.map(r => r.results);
  const [growth, open, inbound, refunds] = [growthRows, openRows, inboundRows, refundRows].map(only);
  const health = readHealth(heartbeats, env, nowSec, maxAgeSec);
  const buyers = only(sales.filter(r => r.kind === 'buyers'));
  if (sales.some(r => r.kind !== 'buyers' && (r.kind !== 'tier' || ![0,1,2].includes(r.period)
    || ![r.gross,r.principal,r.returned].every(v => typeof v === 'string' && /^\d+$/.test(v))))) {
    throw new Error('OPS_INVALID_AGGREGATE');
  }
  const tiers = sales.filter(r => r.kind === 'tier' && skus.includes(r.sku));
  const invalidSales = sales.filter(r => r.kind === 'tier' && !skus.includes(r.sku)).reduce((n,r) => n+r.n, 0);
  const issues = invalidSales + open.issues + inbound.issues + refunds.issues;
  const reconciled = issues === 0 && health.runner === 'OK' && health.refundReserveStatus === 'OK'
    && health.reservePrincipalNano === refunds.pendingRefundNano && health.reserveCount === refunds.pendingCount;
  const gross = sum(tiers,'gross');
  const funds = simulateOpsFunds({
    completedGrossNano: gross, deliveryFeesNano: String(BigInt(gross) - BigInt(sum(tiers,'principal'))),
    saleRefundNano: sum(tiers,'returned'), operatingReserveNano: health.operatingReserveNano, reconciled,
    lockedNano: open.lockedNano, unpaidQuoteNano: open.unpaidQuoteNano,
    internalTopupNano: inbound.internalTopupNano, unmatchedNano: inbound.unmatchedNano,
    pendingRefundNano: refunds.pendingRefundNano, paidRefundNano: refunds.paidRefundNano,
  }, { gramUsd, poolBps: env.A9_OPS_POOL_BPS });
  return {
    ...([BLIND_CHEST_CATALOG, POOL_CATALOG, REALM_S53_CATALOG].includes(active) ? { blindBoxes: boxMetrics(batch[6].results) } : {}),
    network, asOf: nowSec, period, day: summarize(tiers,buyers,growth,open,true,active),
    cumulative: summarize(tiers,buyers,growth,open,false,active), funds, health,
    current: { unpaidOrders: open.unpaidOrders, lockedOrders: open.lockedOrders,
      ...(vaultTables ? {storedOrders:open.storedOrders,sealedBoxes:open.sealedBoxes,pendingBoxes:open.pendingBoxes} : {}),
      orderExceptions: open.exceptions, unmatchedPayments: inbound.unmatchedPayments,
      ledgerIssues: issues, reconciled },
  };
}
