// D-03 operations adapter: build a read-only refund-reserve report from a
// SQLite/D1 database, a chain snapshot, or an offline JSON snapshot.
// Pure math lives in backend/src/refund-reserve.mjs (shared with the daemon
// and operator-overview). Nothing here signs, transfers or writes.
import { parseDecimalUnits } from '../../backend/src/money.mjs';
import { ledgerObligations } from '../../backend/src/operator-overview.mjs';
import { reconcile } from '../reconcile.mjs';
import {
  computeRefundReserve, resolveRefundReserveConfig, buildReserveSuggestionTable,
  formatGramNano, formatA9Raw, gramToDecimal, REFUND_RESERVE_BUFFER_ENV,
  DEFAULT_REFUND_RESERVE_BUFFER_NANO, MIN_GRAM_FLOOR_ENV, DEFAULT_MIN_GRAM_FLOOR_NANO,
  REFUND_GAS_RESERVE_NANO, FULFILLMENT_GAS_RESERVE_NANO,
} from '../../backend/src/refund-reserve.mjs';

export * from '../../backend/src/refund-reserve.mjs';

const big = v => (typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v)) ? BigInt(v) : null;

function readHeartbeatBalance(db, network, nowSec, maxAgeSec) {
  try {
    const rows = db.prepare("SELECT runner_id, role, network, last_seen_at, meta_json FROM runner_heartbeats WHERE role = 'payout_daemon' ORDER BY last_seen_at DESC, runner_id LIMIT 20").all();
    let fallback = null;
    for (const row of rows) {
      if (String(row.network || '').toLowerCase() !== network) continue;
      let meta;
      try { meta = JSON.parse(row.meta_json || '{}'); } catch { continue; }
      const p = meta?.inventory?.presale;
      if (!p || p.network !== network) continue;
      const gram = big(p.gramNano);
      const fetchedAt = Number(p.fetchedAt);
      if (gram === null || !Number.isSafeInteger(fetchedAt) || fetchedAt <= 0) continue;
      const seenAt = Number(row.last_seen_at) || 0;
      const fresh = fetchedAt <= nowSec && fetchedAt <= seenAt && nowSec - fetchedAt <= maxAgeSec;
      const info = {
        source: 'runner_heartbeat', runnerId: row.runner_id || null, fetchedAt,
        hotWalletGramNano: fresh ? gram.toString() : null,
        observedHotWalletGramNano: gram.toString(),
        heartbeatStatus: meta?.status ?? null,
        reportedInventoryOk: p.ok === true,
        reportedRefundReserveOk: typeof p.refundReserveOk === 'boolean' ? p.refundReserveOk : null,
        reportedShortfallNano: p.refundReserveShortfallNano ?? null,
        stale: !fresh,
        reason: fresh ? null : 'HOT_WALLET_SNAPSHOT_STALE',
        maxAgeSec,
      };
      if (fresh) return info;
      if (!fallback) fallback = info;
    }
    return fallback || { source: 'runner_heartbeat', hotWalletGramNano: null, stale: true, reason: 'HOT_WALLET_SNAPSHOT_MISSING', maxAgeSec };
  } catch (error) {
    return { source: 'runner_heartbeat', hotWalletGramNano: null, stale: true,
      reason: /no such table/i.test(String(error?.message)) ? 'HEARTBEAT_TABLE_MISSING' : 'HEARTBEAT_READ_FAILED', maxAgeSec };
  }
}

function readChainBalance(chainState, network, nowSec, maxAgeMs = 300000) {
  if (!chainState || typeof chainState !== 'object') return null;
  if (chainState.network && chainState.network !== network) {
    return { source: 'chain_snapshot', hotWalletGramNano: null, stale: true, reason: 'CHAIN_SNAPSHOT_NETWORK_MISMATCH' };
  }
  let gram = null;
  if (chainState.hotWalletGramNano != null) {
    const b = big(String(chainState.hotWalletGramNano));
    if (b !== null) gram = b;
  } else if (chainState.roleBalancesGram?.presaleHotWallet !== undefined) {
    try { gram = parseDecimalUnits(chainState.roleBalancesGram.presaleHotWallet); } catch { gram = null; }
  } else if (Array.isArray(chainState.wallets)) {
    // operations/mainnet-wallet-state.mjs snapshot format:
    // { generatedAt, network, wallets: [{ roles: ['presaleHotWallet', ...], balanceNano, balanceGram }] }
    const hot = chainState.wallets.find(w => Array.isArray(w?.roles) && w.roles.includes('presaleHotWallet'));
    if (hot?.balanceNano !== undefined) {
      const b = big(String(hot.balanceNano));
      if (b !== null) gram = b;
    } else if (hot?.balanceGram !== undefined) {
      try { gram = parseDecimalUnits(hot.balanceGram); } catch { gram = null; }
    }
  }
  const generatedAt = chainState.generatedAt ? Date.parse(chainState.generatedAt) : NaN;
  const ageMs = nowSec * 1000 - generatedAt;
  const fresh = Number.isFinite(generatedAt) && ageMs >= -1000 && ageMs <= maxAgeMs;
  return {
    source: 'chain_snapshot', fetchedAt: Number.isFinite(generatedAt) ? Math.floor(generatedAt / 1000) : null,
    hotWalletGramNano: gram !== null && fresh ? gram.toString() : null,
    observedHotWalletGramNano: gram !== null ? gram.toString() : null,
    stale: !fresh, reason: fresh ? null : (gram === null ? 'CHAIN_SNAPSHOT_BALANCE_MISSING' : 'CHAIN_SNAPSHOT_STALE'),
  };
}

/**
 * Build the reserve report.
 * Sources (in priority order):
 *  1. `snapshot` object (offline JSON) — may contain `obligations` (with counts)
 *     or raw `{orders, inbound, payouts}` rows, plus `hotWalletGramNano` /
 *     `roleBalancesGram.presaleHotWallet`.
 *  2. `db` + optional `chainState`: obligations recomputed with reconcile();
 *     hot GRAM from chainState if supplied, otherwise from the freshest
 *     payout_daemon heartbeat.
 */
export function buildRefundReserveReport({
  db = null, snapshot = null, chainState = null, network = 'mainnet', nowSec = Math.floor(Date.now() / 1000),
  env = {}, maxAgeSec = null, stuckSec = 900, includeSuggestion = true, anomalyCollector = null,
} = {}) {
  const errors = [];
  const anomalies = [];
  if (!['mainnet', 'testnet'].includes(network)) {
    return unknownReport('INVALID_NETWORK', { network, nowSec, env, errors: ['network must be mainnet or testnet'] });
  }
  let cfg;
  try { cfg = resolveRefundReserveConfig(env); }
  catch (error) {
    return unknownReport(error?.code || 'REFUND_RESERVE_CONFIG_INVALID', { network, nowSec, env, errors: [error?.message || String(error)] });
  }
  const effectiveMaxAge = Number.isFinite(Number(maxAgeSec)) && Number(maxAgeSec) > 0 ? Number(maxAgeSec) : 120;

  let obligations = null;
  let hotInfo = null;
  let source = 'unknown';
  let schemaIncomplete = [];
  let quotes = null;

  if (snapshot && typeof snapshot === 'object') {
    source = 'json_snapshot';
    if (snapshot.network && snapshot.network !== network) {
      errors.push('SNAPSHOT_NETWORK_MISMATCH');
    }
    if (snapshot.obligations && typeof snapshot.obligations === 'object') {
      obligations = snapshot.obligations;
    } else if (Array.isArray(snapshot.orders) && Array.isArray(snapshot.inbound) && Array.isArray(snapshot.payouts)) {
      obligations = ledgerObligations(snapshot.orders, snapshot.inbound, snapshot.payouts,
        (code, detail, key) => anomalies.push({ code, detail, key }), network);
    } else {
      errors.push('SNAPSHOT_OBLIGATIONS_MISSING');
    }
    if (snapshot.hotWalletGramNano != null) {
      const g = big(String(snapshot.hotWalletGramNano));
      hotInfo = { source: 'json_snapshot', hotWalletGramNano: g === null ? null : g.toString(), fetchedAt: Math.floor(Number(snapshot.fetchedAt) || nowSec) };
    } else if (snapshot.roleBalancesGram?.presaleHotWallet !== undefined) {
      try {
        hotInfo = { source: 'json_snapshot', hotWalletGramNano: parseDecimalUnits(snapshot.roleBalancesGram.presaleHotWallet).toString(),
          fetchedAt: Math.floor(Number(snapshot.fetchedAt) || nowSec) };
      } catch { hotInfo = { source: 'json_snapshot', hotWalletGramNano: null, reason: 'SNAPSHOT_BALANCE_INVALID' }; }
    } else {
      errors.push('SNAPSHOT_BALANCE_MISSING');
    }
  } else if (db) {
    source = 'db';
    try {
      const report = reconcile(db, { nowMs: nowSec * 1000, network, stuckSec });
      if (report.schemaIncomplete?.length) {
        schemaIncomplete = report.schemaIncomplete;
        errors.push('SCHEMA_INCOMPLETE: ' + schemaIncomplete.join(','));
      } else {
        obligations = report.summary?.obligations || null;
        quotes = report.summary?.quotes || null;
        for (const a of report.anomalies || []) anomalies.push(a);
      }
    } catch (error) {
      errors.push('RECONCILE_FAILED: ' + (error?.message || String(error)));
    }
    if (chainState) {
      hotInfo = readChainBalance(chainState, network, nowSec);
    } else {
      try { hotInfo = readHeartbeatBalance(db, network, nowSec, effectiveMaxAge); }
      catch (error) { hotInfo = { source: 'runner_heartbeat', hotWalletGramNano: null, reason: String(error?.message || error) }; }
    }
  } else {
    errors.push('NO_INPUT');
  }

  if (anomalyCollector && anomalies.length) anomalyCollector(anomalies);
  if (errors.length || !obligations || !hotInfo || !hotInfo.hotWalletGramNano) {
    const reason = errors[0] || hotInfo?.reason || 'RESERVE_EVIDENCE_UNAVAILABLE';
    return unknownReport(reason, {
      network, nowSec, env, errors, anomalies, schemaIncomplete,
      hotWalletSource: hotInfo?.source || source,
      hotWalletFetchedAt: hotInfo?.fetchedAt ?? null,
      hotWalletObservedGramNano: hotInfo?.observedHotWalletGramNano ?? null,
      obstacles: { obligationsAvailable: Boolean(obligations), hotWalletAvailable: Boolean(hotInfo?.hotWalletGramNano) },
    });
  }

  const reserve = computeRefundReserve({
    obligations, hotGramNano: hotInfo.hotWalletGramNano, env, config: cfg,
  });
  if (hotInfo.stale) {
    // Stale balance evidence must never be reported as a healthy reserve.
    reserve.status = 'UNKNOWN';
    reserve.coverage = 'UNKNOWN';
    reserve.gateOk = false;
    reserve.reason = hotInfo.reason || 'HOT_WALLET_SNAPSHOT_STALE';
  }
  return {
    schema: 'a9-refund-reserve-report/1',
    generatedAt: new Date(nowSec * 1000).toISOString(),
    nowSec,
    network,
    source,
    hotWalletSource: hotInfo.source || source,
    hotWalletFetchedAt: hotInfo.fetchedAt ?? null,
    hotWalletRunnerId: hotInfo.runnerId || null,
    reportedInventoryOk: hotInfo.reportedInventoryOk ?? null,
    reportedRefundReserveOk: hotInfo.reportedRefundReserveOk ?? null,
    reserve,
    status: reserve.status,
    gateOk: reserve.gateOk,
    refundReserveOk: reserve.gateOk,
    requiredGramNano: reserve.requiredTotalGramNano,
    refundReserveShortfallNano: reserve.suggestedTopUpGramNano,
    obligations: {
      pendingRefundNano: obligations.pendingRefundNano ?? null,
      inFlightRefundNano: obligations.inFlightRefundNano ?? null,
      pendingRefundCount: obligations.pendingRefundCount ?? null,
      inFlightRefundCount: obligations.inFlightRefundCount ?? null,
      pendingOrderCount: obligations.pendingOrderCount ?? null,
      inFlightOrderCount: obligations.inFlightOrderCount ?? null,
      pendingOrderA9Raw: obligations.pendingOrderA9Raw ?? null,
      inFlightOrderA9Raw: obligations.inFlightOrderA9Raw ?? null,
    },
    quotes,
    tierSuggestion: includeSuggestion ? buildReserveSuggestionTable({ env, config: cfg }) : null,
    anomalies,
    schemaIncomplete,
    errors,
  };
}

function unknownReport(reason, { network = 'mainnet', nowSec = Math.floor(Date.now() / 1000), env = {}, errors = [],
  anomalies = [], schemaIncomplete = [], hotWalletSource = null, hotWalletFetchedAt = null, hotWalletObservedGramNano = null, obstacles = {} } = {}) {
  let cfg = null;
  try { cfg = resolveRefundReserveConfig(env); } catch { cfg = null; }
  const reserve = computeRefundReserve({ obligations: null, hotGramNano: null, env });
  reserve.status = 'UNKNOWN';
  reserve.coverage = 'UNKNOWN';
  reserve.gateOk = false;
  reserve.reason = reason;
  return {
    schema: 'a9-refund-reserve-report/1',
    generatedAt: new Date(nowSec * 1000).toISOString(),
    nowSec, network, source: hotWalletSource || 'unknown',
    hotWalletSource, hotWalletFetchedAt,
    hotWalletObservedGramNano,
    reportedInventoryOk: null, reportedRefundReserveOk: null,
    reserve, status: 'UNKNOWN', gateOk: false,
    refundReserveOk: false, requiredGramNano: null, refundReserveShortfallNano: null,
    obligations: { pendingRefundNano: null, inFlightRefundNano: null, pendingRefundCount: null, inFlightRefundCount: null,
      pendingOrderCount: null, inFlightOrderCount: null, pendingOrderA9Raw: null, inFlightOrderA9Raw: null },
    quotes: null,
    tierSuggestion: cfg ? buildReserveSuggestionTable({ env, config: cfg }) : null,
    anomalies, schemaIncomplete, errors: errors.length ? errors : [reason],
    obstacles,
  };
}

export function formatRefundReserveReport(report) {
  const lines = [];
  const r = report.reserve || {};
  lines.push(`A9 退款准备金核算 · ${report.generatedAt?.slice(0, 16).replace('T', ' ')} UTC · ${report.network} · ${report.status}`);
  lines.push(`[数据源] ${report.hotWalletSource || '未知'}${report.hotWalletFetchedAt ? ` @${new Date(report.hotWalletFetchedAt * 1000).toISOString()}` : ''}${report.reportedInventoryOk === false ? '；Runner 上报 inventory.ok=false' : ''}`);
  lines.push(`[热钱包 GRAM] ${formatGramNano(r.hotWalletGramNano)}（实际余额）`);
  lines.push(`[退款准备金] 待退本金 ${formatGramNano(r.refundPrincipalPendingNano)} + 在途退本金 ${formatGramNano(r.refundPrincipalInFlightNano)} = ${formatGramNano(r.refundPrincipalNano)}（${r.pendingRefundCount ?? '?'} 待退 + ${r.inFlightRefundCount ?? '?'} 在途）；退款 gas ${formatGramNano(r.refundGasReserveNano)}（${r.refundGasPerRefundNano ? gramToDecimal(r.refundGasPerRefundNano) : '0.03'} GRAM/笔 × ${r.refundCount ?? '?'}）；退款准备金合计 ${formatGramNano(r.refundReserveNano)}`);
  lines.push(`[普通 gas 预算] 待履约发货 gas ${formatGramNano(r.fulfillmentGasReserveNano)}（${r.pendingOrderCount ?? '?'} 笔 × ${gramToDecimal(r.fulfillmentGasPerOrderNano)} GRAM）；已广播未确认支出 ${formatGramNano(r.unconfirmedSpendNano)}（A9 未确认 ${r.unconfirmedOrderCount ?? '?'} 笔，A9 本金 ${formatA9Raw(r.unconfirmedA9Raw)}；在途退款已计入上面退款本金/gas，不重复计）；安全 buffer ${formatGramNano(r.safetyBufferNano)}`);
  lines.push(`[总储备/缺口] 所需总储备 ${formatGramNano(r.requiredTotalGramNano)}；最低 gas 底线 ${formatGramNano(r.minGramFloorNano)}；热钱包余额-总储备 ${formatGramNano(r.surplusGramNano)}；缺口 ${formatGramNano(r.gapGramNano)}；恢复 ok 的建议补足额 ${formatGramNano(r.suggestedTopUpGramNano)}；gateOk=${r.gateOk === true ? 'true' : 'false'}（false 时心跳 inventory.presale.ok=false，既有新单前闸自动停新单）`);
  if (report.quotes?.payToCounts && Object.keys(report.quotes.payToCounts).length) {
    lines.push(`[订单收款快照分类] ${JSON.stringify(report.quotes.payToCounts)}（此处仅按 quote.payTo 分类。发布迁移 0002 新增 presale_inbound_txs.to_address，reconcile.mjs 按订单快照核对实际收款地址。旧库缺列时无法确认）`);
  }
  if (report.anomalies?.length) {
    const codes = [...new Set(report.anomalies.map(a => a.code))].sort();
    lines.push(`[对账异常] ${report.anomalies.length} 项：${codes.join(', ')}`);
  }
  if (report.errors?.length) lines.push(`[错误] ${report.errors.join('; ')}`);
  if (report.tierSuggestion?.tiers?.length) {
    lines.push('[每档参考（仅建议，不是生产写死规则；1 笔待退+1 笔待履约+1 份 buffer）]');
    lines.push('  档位 | 付款(含0.06配送) | 待退本金(扣0.03退款费) | 退款gas | 发货gas | buffer | 合计建议');
    for (const t of report.tierSuggestion.tiers) {
      lines.push(`  ${t.tier} | ${formatGramNano(t.totalPayNano)} | ${formatGramNano(t.refundPrincipalNano)} | ${formatGramNano(t.refundGasNano)} | ${formatGramNano(t.deliveryGasNano)} | ${formatGramNano(t.bufferNano)} | ${formatGramNano(t.totalNano)}`);
    }
  }
  return lines.join('\n');
}
