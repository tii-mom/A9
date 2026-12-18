import { listCardReviews } from './card-review-queue.mjs';

// Bounded reads: at most 501 rows from each queue. 501 means at least 501.
export async function queueBacklog(db, stage, now, network) {
  if (!db) return null;
  const queries = {
    telegram_retry: [["api_idempotency_keys WHERE scope='tg_delivery' AND status_code=0"]],
    card_rebroadcast: [
      ["quest_card_chest_jobs WHERE status IN ('PENDING','NEEDS_REVIEW','DEAD_LETTER')"],
      ["quest_card_promo_jobs WHERE status IN ('PENDING','NEEDS_REVIEW')"],
    ],
    market_reconcile: [
      ['quest_card_paid_intents WHERE output_card_id IS NULL AND cancelled_at IS NULL AND expires_at<=?', now],
      ["quest_card_listings WHERE status='LOCKED' AND lock_until<=?", now],
      // Disjoint branches match the partial indexes from 0022 and 0046. The outer cap is shared.
      [`quest_card_stake_intents WHERE status = 'PENDING' AND signing_prepared_at IS NOT NULL
        UNION ALL SELECT 1 FROM quest_card_stake_intents WHERE status = 'REVIEW' AND signing_prepared_at IS NOT NULL`],
    ],
    warmup_reward: [[`warmup_reward_eligibilities h WHERE network=? AND
      ((status='PENDING' AND confirm_after<=?) OR (status='CONFIRMED' AND NOT EXISTS
        (SELECT 1 FROM quest_cards c WHERE c.source_kind='WARMUP_REWARD' AND c.source_ref=h.eligibility_id)))`, network, now]],
  };
  let total = 0;
  for (const [sql, ...params] of queries[stage]) {
    const stmt = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${sql} LIMIT 501)`);
    const row = await (params.length ? stmt.bind(...params) : stmt).first();
    total += row.n;
  }
  return Math.min(total, 501);
}

export async function reviewSnapshot(db) {
  // A missing result must not be interpreted as an empty queue / recovery.
  const [orders, jobs, chests, cardReviews] = await Promise.all([
    db.prepare("SELECT order_id FROM presale_orders WHERE status='NEEDS_REVIEW' ORDER BY updated_at DESC LIMIT 50").all(),
    db.prepare("SELECT job_id, channel, source_ref FROM quest_card_promo_jobs WHERE status='NEEDS_REVIEW' ORDER BY updated_at DESC LIMIT 50").all(),
    db.prepare(`SELECT order_id, status FROM quest_card_chest_jobs
      WHERE status IN ('NEEDS_REVIEW','DEAD_LETTER') ORDER BY completed_at, order_id LIMIT 50`).all(),
    listCardReviews(db),
  ]);
  return {
    reviewOrders: orders.results.map(r => String(r.order_id)),
    reviewJobs: jobs.results.map(r => `${r.channel}:${r.source_ref}(${r.job_id})`),
    chestReviews: chests.results.map(r => `${r.order_id} (${r.status})`),
    cardReviews,
  };
}
