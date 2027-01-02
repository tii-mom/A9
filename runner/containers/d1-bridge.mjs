import {protectedProbe,paymentPage,blockedQuote} from '../../backend/src/continuity.mjs';
import {poolRead} from '../../backend/src/finite-pool.mjs';
import {POOL_SKUS} from '../../backend/src/paid-chest-rewards.mjs';
import {directPromos,selectPromoLot} from '../../backend/src/inventory-promo.mjs';
import {readDraw,pinDraw,pinPoolDraw} from '../../backend/src/inventory-seal.mjs';
import {inventoryScans} from '../../backend/src/inventory-scan.mjs';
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

// Pin the existing container's two S53 operations without exposing p0_orders
// for general reads or accepting a standalone connection-level changes() call.
const openingUpdate = `UPDATE presale_box_openings SET recipient_tx_hash=?,message_hash=?,delivered_at=?
      WHERE opening_id=? AND recipient_tx_hash IS NULL AND changes()=1`;
const supplyHold = `UPDATE quest_card_supply_reservations
      SET reserved_count=reserved_count-?, status=CASE WHEN reserved_count=? THEN 'CONSUMED' ELSE 'RESERVED' END, updated_at=?
      WHERE batch_id='batch_1' AND pool_key=? AND owner_type=? AND owner_ref=?
        AND status='RESERVED' AND reserved_count>=?`;
const supplyEvent = `INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
      VALUES (?,NULL,CASE WHEN changes() = 1 THEN 'SUPPLY_CONSUME' ELSE NULL END,NULL,?,?)`;
const seasonDebit = `UPDATE quest_card_batch_caps SET minted_count=minted_count+?, updated_at=?
        WHERE batch_id='batch_1' AND pool_key=? AND minted_count+?+COALESCE((
          SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
          WHERE r.batch_id=quest_card_batch_caps.batch_id AND r.pool_key=quest_card_batch_caps.pool_key
            AND r.status='RESERVED'
        ),0)<=max_supply AND EXISTS(SELECT 1 FROM p0_orders z WHERE z.order_id=? AND z.round=? AND z.released=0 AND z.version='S53-v1')`;

function allowed({sql,params}, mode, network, items, index) {
  if (typeof sql !== 'string' || sql.length > 100000 || !Array.isArray(params) || params.length > 100
    || params.some(x => x !== null && typeof x !== 'string' && !Number.isFinite(x))) return false;
  if (mode === 'probe') {
    if (sql === probe) return params.length === 1 && params[0] === network;
    // Fixed SQL only. The constant-false predicate cannot touch any lease.
    return params.length === 0 && (sql === 'PRAGMA table_info(presale_orders)'
      || sql === 'UPDATE runner_leases SET lease_until = lease_until WHERE 0');
  }
  if (mode !== 'live') return false;
  if(sql===selectPromoLot)return params.length===4&&(params[0]==null||Number.isSafeInteger(params[0]))&&
    Number.isSafeInteger(params[1])&&directPromos.includes(params[2])&&typeof params[3]==='string';
  if(sql===protectedProbe)return params.length===0;
  if(sql===paymentPage)return params.length===1&&Number.isInteger(params[0])&&params[0]>=1&&params[0]<=1000;
  if(sql===blockedQuote)return params.length===1&&typeof params[0]==='string';
  if(sql===poolRead)return params.length===1&&POOL_SKUS.includes(params[0]);
  if(sql===readDraw)return params.length===2&&params.every(x=>typeof x==='string');
  if(sql===pinPoolDraw)return params.length===4&&params.slice(0,3).every(x=>typeof x==='string')&&params[0].length<=2048&&
    POOL_SKUS.includes(params[2])&&Number.isInteger(params[3])&&params[3]>0;
  if(sql===pinDraw)return params.length===3&&params.every(x=>typeof x==='string')&&params[0].length<=2048;
  if(inventoryScans.some(pair=>pair.includes(sql)))return params.length===2&&typeof params[0]==='string'&&Number.isSafeInteger(params[1]);
  if(sql==="SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1" &&
    params.length===1 && params[0]==='inv_issues')return true;
  if(sql==="SELECT 1 AS ok FROM p0_orders WHERE order_id=? AND released=0 LIMIT 1")
    return params.length===1 && typeof params[0]==='string';
  if (sql === 'SELECT changes() AS affected') {
    return params.length === 0 && index === 2 && items.length === 7 &&
      items[1].sql === openingUpdate && items[1].params.length === 4;
  }
  if (sql === seasonDebit) {
    const hold = items[index - 2];
    return params.length === 6 && Number.isSafeInteger(params[5]) && params[5] >= 11 && params[5] <= 53 &&
      Number.isSafeInteger(params[0]) && params[0] > 0 && params[0] === params[3] &&
      hold?.sql === supplyHold && hold.params.length === 7 &&
      hold.params[1] === params[0] && hold.params[6] === params[0] && hold.params[2] === params[1] &&
      hold.params[0] === params[0] && hold.params[3] === params[2] && hold.params[4] === 'CHEST' &&
      (hold.params[5] === params[4] || hold.params[5] === params[4] + ':ref') &&
      items[index - 1].sql === supplyEvent && items[index - 1].params.length === 3;
  }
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
    if (!Array.isArray(items) || !items.length || items.length > 100 || items.some((s,i) => !s || !allowed(s,mode,network,items,i)))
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
