import {directRunnerStatements} from '../../backend/src/direct-runner-statements.mjs';
import {chestJobRecoveryStatements} from '../../backend/src/chest-job-recovery-statements.mjs';

const capabilities = new Set(['direct_authorizations','direct_receipts','direct_refunds','direct_scan_proofs']);
const directQueries = new Map(Object.values(directRunnerStatements).map(sql => [sql, sql.split('?').length-1]));
const recoveryQueries = new Set([chestJobRecoveryStatements.historical, chestJobRecoveryStatements.blind]);

// Only invoked by the named container's private outbound intercept. No route, URL,
// binding name or account identifier is supplied by the caller.
const tables = new Set((
  'runner_heartbeats runner_leases chain_scan_cursors hot_wallet_inventory_cursors hot_wallet_payout_debits '+
  'presale_orders presale_order_reservations presale_gram_reservations presale_inbound_txs presale_payouts '+
  'presale_box_items presale_box_openings presale_referral_credits promo_budget_ledger user_chests chest_open_credits chest_assists '+
  'quest_cards quest_card_events quest_card_chest_jobs quest_card_chest_drop_plans quest_card_batch_caps '+
  'quest_card_supply_budgets quest_card_supply_reservations quest_card_promo_jobs quest_card_promo_quotas '+
  'round_card_supply_caps user_progression tg_broadcast_events'
).split(' '));
const readTables = new Set([...tables, 'debits','json_each','referrals','wallet_bindings','user_notification_prefs',
  'rounds_cache','warmup_registrations','warmup_reward_eligibilities','warmup_reservations','warmup_rounds']);
const event = 'single_case_refund_approval_event';
const probe = 'SELECT COUNT(*) AS n FROM runner_heartbeats WHERE network = ?';

function allowed({sql,params}, mode, network) {
  if (typeof sql !== 'string' || sql.length > 100000 || !Array.isArray(params) || params.length > 100
    || params.some(x => x !== null && typeof x !== 'string' && !Number.isFinite(x))) return false;
  if (mode === 'probe') {
    if (sql === probe) return params.length === 1 && params[0] === network;
    // Fixed SQL only. The constant-false predicate cannot touch any lease.
    return params.length === 0 && (sql === 'PRAGMA table_info(presale_orders)'
      || sql === 'UPDATE runner_leases SET lease_until = lease_until WHERE 0');
  }
  if (mode !== 'live') return false;
  // Only exhausted-job reconciliation may read transfer and fusion evidence.
  // Keep arbitrary CTEs, listings and paid intents outside the general allowlist.
  if (recoveryQueries.has(sql)) return params.length === 26;
  if (network === 'mainnet') {
    if (directQueries.get(sql) === params.length) return true;
    if (sql === "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1"
        && params.length === 1 && capabilities.has(params[0])) return true;
  }
  const q = sql.trim().replace(/\s+/g,' ');
  if (q === 'PRAGMA table_info(presale_orders)') return true;
  if (q === "DELETE FROM chain_scan_cursors WHERE wallet_address = 'v2-gap:' || ? AND last_lt = ? AND last_hash = ?")
    return params.length === 3;
  if (q === 'DELETE FROM quest_card_events WHERE event_id = ? AND detail_json = ?') return params.length === 2;
  if (q === 'SELECT id, action, detail_json, created_at FROM admin_audit_logs WHERE action IN (?, ?) ORDER BY id ASC')
    return params.length === 2 && params[0] === 'single_case_refund_approval' && params[1] === event;
  if (q === "INSERT INTO admin_audit_logs(action, path, method, actor_hint, client_ip, status_code, detail_json, created_at) VALUES (?, '/internal/single-case-refund', 'INTERNAL', ?, NULL, 200, ?, ?)")
    return params[0] === event && params.length === 4;

  // Defense in depth for the internal transport. Only application SQL, never a
  // public SQL service. Values are bound separately, including user-supplied memos.
  const shape = q.replace(/'(?:[^']|'')*'/g, "''").toLowerCase();
  if (/[;[\]"\x60\x00]|--|\/\*|\b(pragma|attach|detach|vacuum|reindex|alter|drop|create|trigger|load_extension|delete|admin_audit_logs|sqlite_schema)\b/.test(shape)) return false;
  const write = /^(?:insert(?: or (?:ignore|replace))? into|update) ([a-z_]\w*)\b/.exec(shape);
  if (write ? !tables.has(write[1]) : !/^(select |with debits as \()/.test(shape)) return false;
  if (/\bsqlite_master\b/.test(shape)) {
    return (q === "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1" && tables.has(params[0]))
      || q === "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='admin_audit_logs'"
      || q === "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'presale_order_reservations') AS has_reservations, EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hot_wallet_payout_debits') AS has_payout_debits";
  }
  if (/\b(from|join) (?![a-z_]|\(select |\(\s*(?:select|with) )/.test(shape)) return false;
  if (/\b(?:from|join) [a-z_]\w*(?: (?:as )?\w+)?\s*,/.test(shape)) return false;
  for (const [,name] of shape.matchAll(/\b(?:from|join) ([a-z_]\w*)/g)) if (!readTables.has(name)) return false;
  return Boolean(write || shape.includes(' from '));
}

function error(status, message) {
  return Response.json({success:false,errors:[{message}]},{status});
}

export async function bridge(request, db, mode, network = 'testnet', onShortfall = null) {
  const route = network === 'mainnet' ? '/v1/mainnet/query' : '/v1/query';
  if (request.url !== 'http://ledger.a9.internal' + route || request.method !== 'POST'
    || request.headers.get('content-type') !== 'application/json' || request.headers.has('authorization')
    || request.headers.has('cookie')) return error(403,'PRIVATE_ROUTE_ONLY');
  let items;
  try {
    const text = await request.text();
    if (text.length > 2000000) return error(413,'REQUEST_TOO_LARGE');
    const body = JSON.parse(text);
    items = body.batch ?? [body];
    if (!Array.isArray(items) || !items.length || items.length > 100 || items.some(s => !s || !allowed(s,mode,network)))
      return error(403,'STATEMENT_DENIED');
  } catch { return error(400,'BAD_REQUEST'); }
  try {
    const stmts = items.map(({sql,params}) => {
      const stmt = db.prepare(sql);
      return params.length ? stmt.bind(...params) : stmt;
    });
    const result = stmts.length === 1 ? [await stmts[0].all()] : await db.batch(stmts);
    if (result.length !== items.length || result.some(r => !r?.success || r.error)) throw Error('BAD_RECEIPT');
    // Notification is independent of the write receipt. Never turn a committed write into a retry.
    if (onShortfall && mode === 'live' && network === 'mainnet') {
      for (const [i,{sql,params}] of items.entries()) {
        if (!result[i].meta?.changes || !sql.trimStart().startsWith('INSERT INTO runner_heartbeats ')
            || params[0] !== 'a9-v175-prod-runner' || params[2] !== network) continue;
        try {
          const inv = JSON.parse(params[4])?.inventory?.presale;
          if (inv?.refundReserveOk === false && inv.reserve?.pendingRefundCount > 0) onShortfall();
        } catch { /* Cron retries from the stored heartbeat. */ }
      }
    }
    return Response.json({success:true,result:result.map(({results,meta}) => ({
      success:true, results, meta:{changes:meta.changes,last_row_id:meta.last_row_id},
    }))}, {headers:{'cache-control':'no-store'}});
  } catch (e) {
    // Preserve only the class of a constraint failure for existing optimistic-lock handlers.
    const constraint = /UNIQUE constraint failed|NOT NULL constraint failed|CHECK constraint failed|SQLITE_CONSTRAINT/i.exec(e?.message);
    return error(409,constraint ? constraint[0] : 'LEDGER_RESULT_UNKNOWN');
  }
}
