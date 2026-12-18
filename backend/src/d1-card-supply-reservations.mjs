import { randomHex } from './auth.mjs';

// 邀请奖励预留的 owner_ref 以 ":ref" 结尾；它占用全局批次库存，但不计入买家掉落预算。
export function isReferralReservationRef(ownerRef) {
  return String(ownerRef || '').endsWith(':ref');
}

// Composable statements only. Callers must include them in the same D1 batch as
// the order or entitlement and every mint path must account for reservations.
export function buildSupplyReserveStatements(db, { ownerType, ownerRef, requirements, roundId, nowSec }) {
  if (!db || !['CHEST', 'WARMUP', 'WARMUP_POOL'].includes(ownerType) || !ownerRef ||
      !Number.isSafeInteger(roundId) || roundId < 1 || roundId > 10 ||
      !Number.isSafeInteger(nowSec) || nowSec < 0 || !requirements || typeof requirements !== 'object') {
    throw new Error('invalid card supply reservation');
  }
  const entries = Object.entries(requirements);
  if (!entries.length || entries.some(([tier, count]) => !/^T[1-5]$/.test(tier) || !Number.isSafeInteger(count) || count < 0) ||
      !entries.some(([, count]) => count > 0)) throw new Error('invalid card supply requirements');
  // 仅买家掉落受“渠道预算”约束；预算行由发行上限存证激活时写入，缺省时保持历史行为。
  const budgeted = ownerType === 'CHEST' && !isReferralReservationRef(ownerRef) ? 1 : 0;
  return entries.filter(([, count]) => count > 0).flatMap(([tier, count]) => [
    db.prepare(`INSERT INTO quest_card_supply_reservations
      (batch_id,pool_key,owner_type,owner_ref,batch_round_id,initial_count,reserved_count,status,created_at,updated_at)
      SELECT c.batch_id,c.pool_key,?,?,?,?,?,'RESERVED',?,? FROM quest_card_batch_caps c
      WHERE c.batch_id = 'batch_1' AND c.pool_key = ? AND ? BETWEEN c.start_round AND c.end_round
        AND c.minted_count + ? + COALESCE((SELECT SUM(r.reserved_count)
          FROM quest_card_supply_reservations r WHERE r.batch_id = c.batch_id AND r.pool_key = c.pool_key
            AND r.status = 'RESERVED'), 0) <= c.max_supply
        AND (? = 0 OR NOT EXISTS (SELECT 1 FROM quest_card_supply_budgets b
              WHERE b.batch_id = c.batch_id AND b.owner_type = 'CHEST' AND b.pool_key = c.pool_key)
          OR ? + COALESCE((SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
              WHERE r.batch_id = c.batch_id AND r.pool_key = c.pool_key AND r.owner_type = 'CHEST'
                AND r.owner_ref NOT LIKE '%:ref' AND r.status = 'RESERVED'), 0)
              + (SELECT COUNT(*) FROM quest_cards q WHERE q.source_kind = 'CHEST' AND q.tier = ?)
              <= (SELECT b.max_count FROM quest_card_supply_budgets b
                  WHERE b.batch_id = c.batch_id AND b.owner_type = 'CHEST' AND b.pool_key = c.pool_key))`)
      .bind(ownerType, ownerRef, roundId, count, count, nowSec, nowSec, `${tier}_TRADABLE`, roundId, count, budgeted, count, tier),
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
