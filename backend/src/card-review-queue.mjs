export async function listCardReviews(db, { limit = 50, offset = 0 } = {}) {
  const result = await db.prepare(`SELECT 'market' AS kind, listing_id AS id, updated_at AS updatedAt
    FROM quest_card_listings WHERE status = 'LOCKED' AND reconcile_status = 'REFUND_REVIEW'
    UNION ALL SELECT 'stake', intent_id, updated_at FROM quest_card_stake_intents WHERE status = 'REVIEW'
    UNION ALL SELECT p.kind, p.intent_id, e.created_at FROM quest_card_paid_intents p
    JOIN quest_card_events e ON e.event_id = 'paid-review:' || p.intent_id
    WHERE p.output_card_id IS NULL AND p.cancelled_at IS NULL
    ORDER BY updatedAt, kind, id LIMIT ? OFFSET ?`).bind(limit, offset).all();
  return result.results;
}
