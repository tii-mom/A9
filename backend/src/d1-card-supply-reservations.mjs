import { randomHex } from './auth.mjs';

// 邀请奖励预留的 owner_ref 以 ":ref" 结尾；它占用全局批次库存，但不计入买家掉落预算。
export function isReferralReservationRef(ownerRef) {
  return String(ownerRef || '').endsWith(':ref');
}

// Composable statements only. Callers must include them in the same D1 batch as
// the order or entitlement and every mint path must account for reservations.
export function buildSupplyReserveStatements(db, { ownerType, ownerRef, requirements, roundId, nowSec, seasonal = false }) {
  if (!db || !['CHEST', 'WARMUP', 'WARMUP_POOL'].includes(ownerType) || !ownerRef ||
      !Number.isSafeInteger(roundId) || roundId < 1 || roundId > (seasonal && ownerType === 'CHEST' ? 53 : 10) ||
      !Number.isSafeInteger(nowSec) || nowSec < 0 || !requirements || typeof requirements !== 'object') {
    throw new Error('invalid card supply reservation');
  }
  // Only a matching S53 order within this batch can extend the issuance window.
  const window = seasonal
    ? "EXISTS(SELECT 1 FROM p0_orders z WHERE z.order_id=? AND z.round=? AND z.released=0 AND z.version='S53-v1')"
    : '? BETWEEN c.start_round AND c.end_round';
  const args = seasonal ? [ownerRef.replace(/:ref$/, ''),roundId] : [roundId];
  const entries = Object.entries(requirements);
  if (!entries.length || entries.some(([tier, count]) => !/^T[1-5]$/.test(tier) || !Number.isSafeInteger(count) || count < 0) ||
      !entries.some(([, count]) => count > 0)) throw new Error('invalid card supply requirements');
  // 调额存证激活前兼容旧批次。激活后，缺失某档渠道预算不能视为无限库存。
  const budgeted = ownerType === 'CHEST' && !isReferralReservationRef(ownerRef) ? 1 : 0;
  return entries.filter(([, count]) => count > 0).flatMap(([tier, count]) => [
    db.prepare(`INSERT INTO quest_card_supply_reservations
      (batch_id,pool_key,owner_type,owner_ref,batch_round_id,initial_count,reserved_count,status,created_at,updated_at)
      SELECT c.batch_id,c.pool_key,?,?,?,?,?,'RESERVED',?,? FROM quest_card_batch_caps c
      WHERE c.batch_id = 'batch_1' AND c.pool_key = ? AND ${window}
        AND c.minted_count + ? + COALESCE((SELECT SUM(r.reserved_count)
          FROM quest_card_supply_reservations r WHERE r.batch_id = c.batch_id AND r.pool_key = c.pool_key
            AND r.status = 'RESERVED'), 0) <= c.max_supply
        AND (? = 0 OR (NOT EXISTS (SELECT 1 FROM quest_card_supply_cap_revisions rev WHERE rev.batch_id = c.batch_id)
          AND NOT EXISTS (SELECT 1 FROM quest_card_supply_budgets b
              WHERE b.batch_id = c.batch_id AND b.owner_type = 'CHEST' AND b.pool_key = c.pool_key))
          OR ? + COALESCE((SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
              WHERE r.batch_id = c.batch_id AND r.pool_key = c.pool_key AND r.owner_type = 'CHEST'
                AND r.owner_ref NOT LIKE '%:ref' AND r.status = 'RESERVED'), 0)
              + (SELECT COUNT(*) FROM quest_cards q WHERE q.source_kind = 'CHEST' AND q.tier = ?)
              <= (SELECT b.max_count FROM quest_card_supply_budgets b
                  WHERE b.batch_id = c.batch_id AND b.owner_type = 'CHEST' AND b.pool_key = c.pool_key))`)
      .bind(ownerType, ownerRef, roundId, count, count, nowSec, nowSec, `${tier}_TRADABLE`, ...args, count, budgeted, count, tier),
    db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
      VALUES (?,NULL,CASE WHEN changes() = 1 THEN 'SUPPLY_RESERVE' ELSE NULL END,NULL,?,?)`)
      .bind(`qce_${randomHex(12)}`, JSON.stringify({ ownerType, ownerRef, tier, count }), nowSec),
  ]);
}

export function buildSupplyConsumeStatements(db, { ownerType, ownerRef, tier, count, nowSec }) {
  if (!db || !['CHEST', 'WARMUP', 'WARMUP_POOL'].includes(ownerType) || !ownerRef || !/^T[1-5]$/.test(tier) ||
      !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(nowSec) || nowSec < 0) {
    throw new Error('invalid card supply consumption');
  }
  return [
    db.prepare(`UPDATE quest_card_supply_reservations
      SET reserved_count=reserved_count-?, status=CASE WHEN reserved_count=? THEN 'CONSUMED' ELSE 'RESERVED' END, updated_at=?
      WHERE batch_id='batch_1' AND pool_key=? AND owner_type=? AND owner_ref=?
        AND status='RESERVED' AND reserved_count>=?`)
      .bind(count, count, nowSec, `${tier}_TRADABLE`, ownerType, ownerRef, count),
    db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
      VALUES (?,NULL,CASE WHEN changes() = 1 THEN 'SUPPLY_CONSUME' ELSE NULL END,NULL,?,?)`)
      .bind(`qce_${randomHex(12)}`, JSON.stringify({ ownerType, ownerRef, tier, count }), nowSec),
  ];
}
