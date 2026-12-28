import { CHEST_MALL_CATALOG } from './chest-engine.mjs';
import { evaluateRunnerHeartbeat, resolveRunnerHeartbeatMaxAgeSec } from './readiness.mjs';
import { readRunnerPresaleSnapshot } from './operator-overview.mjs';
import { opsQueries } from './ops-dashboard-queries.mjs';
import { addressAliases, parseTonAddress, addressKey } from './ton-address.mjs';
import { simulateOpsFunds } from './ops-funds.mjs';

const skus = Object.keys(CHEST_MALL_CATALOG);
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

function summarize(tiers, buyers, growth, open, day) {
  const rows = tiers.filter(row => day ? row.period === 1 : row.period < 2);
  const users = day ? growth.newUsers : growth.users;
  const invited = day ? growth.newInvited : growth.invitedUsers;
  const invitations = day ? growth.newInvites : growth.invites;
  const linked = day ? growth.newLinked : growth.linkedInvites;
  const converted = day ? buyers.converted_today : buyers.converted_total;
  return {
    sold: rows.reduce((n,r) => n + r.n, 0), grossNano: sum(rows, 'gross'),
    buyers: day ? buyers.day_buyers : buyers.n,
    byTier: skus.map(sku => {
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

export async function readOpsDashboard({ db, env, nowSec, previous = false, gramUsd }) {
  const network = env.A9_NETWORK;
  if (!['mainnet','testnet'].includes(network)) throw new Error('OPS_NETWORK_UNKNOWN');
  const period = beijingDay(nowSec, previous);
  const maxAgeSec = resolveRunnerHeartbeatMaxAgeSec(env);
  const aliases = value => addressAliases(value).filter(a => {
    const parsed = parseTonAddress(a);
    return parsed && (network !== 'mainnet' || !parsed.testOnly);
  });
  const queries = opsQueries({ skus, network, nowSec, ...period, maxAgeSec,
    saleAddresses: aliases(env.A9_PRESALE_SALE_WALLET_ADDRESS || env.A9_TEAM_WALLET_ADDRESS),
    hotAddresses: aliases(env.A9_PRESALE_HOT_WALLET_ADDRESS) });
  const snapshot = async () => {
    const batch = await db.batch(queries.map(([sql,...args]) => args.length ? db.prepare(sql).bind(...args) : db.prepare(sql)));
    if (!Array.isArray(batch) || batch.length !== queries.length || batch.some(r => r?.success !== true || !Array.isArray(r.results))) {
      throw new Error('OPS_INCOMPLETE_RESULT');
    }
    return batch;
  };
  let batch = await snapshot();
  const missing = JSON.parse(only(batch[1].results).missing);
  if (missing.length) {
    // Keep a single consistent snapshot even if a new spelling arrives
    // during decoding. Changing evidence needs reconciliation.
    queries[1][3] = JSON.stringify(missing.map(value => [value, addressKey(value)]));
    batch = await snapshot();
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
    network, asOf: nowSec, period, day: summarize(tiers,buyers,growth,open,true),
    cumulative: summarize(tiers,buyers,growth,open,false), funds, health,
    current: { unpaidOrders: open.unpaidOrders, lockedOrders: open.lockedOrders,
      orderExceptions: open.exceptions, unmatchedPayments: inbound.unmatchedPayments,
      ledgerIssues: issues, reconciled },
  };
}
