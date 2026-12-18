import { maximumChestCardRequirements } from './chest-card-inventory.mjs';
// An exhausted job may have committed the last card before losing its final
// status write. Reconcile persisted facts only. Never draw a new plan or mint.
import { chestPlanShapes, QUEST_CARD_TIERS } from './quest-card-engine.mjs';
import { CHEST_MALL_CATALOG } from './chest-engine.mjs';
import { chestRewardVersion, readCheckoutQuote } from './presale-checkout-quote.mjs';
import { FIXED_CHEST_VERSION } from './paid-chest-rewards.mjs';
import { addressKey } from './ton-address.mjs';

export const CHEST_JOB_LIMIT = 20;
const faces = JSON.stringify(Object.fromEntries(Object.entries(QUEST_CARD_TIERS).map(([tier, t]) => [tier, t.faceValueRaw])));

// Check the entire immutable quote against the order, not just a JSON version flag.
export function jobRewardVersion(job) {
  const quote = readCheckoutQuote({
    orderId: job.order_id, walletKey: job.wallet_key, skuId: job.sku_id,
    openMode: job.open_mode, tonNano: job.ton_nano, a9AmountRaw: job.a9_amount_raw,
    memo: job.memo, createdAt: job.created_at, expiresAt: job.expires_at,
    checkoutQuoteJson: job.checkout_quote_json,
  });
  const version = chestRewardVersion(quote);
  if (!version || !Object.hasOwn(CHEST_MALL_CATALOG, job.sku_id)
      || !job.wallet_key || addressKey(job.wallet_address) !== job.wallet_key) return null;
  if (version === FIXED_CHEST_VERSION && (job.bonus_a9_raw !== '0'
      || quote.baseA9Raw !== CHEST_MALL_CATALOG[job.sku_id].baseA9Raw)) return null;
  return version;
}

// All evidence and the pending/lease predicate are evaluated inside one D1
// UPDATE. Only the job changes. A concurrent recovery or lease renewal wins
// cleanly without changing the attempt counter or touching any card or funds.
export async function reconcileExhaustedChestJob(db, job, nowSec) {
  const sku = job.sku_id;
  const version = jobRewardVersion(job);
  const required = version ? maximumChestCardRequirements(sku, version) : {};
  const shapes = version ? chestPlanShapes(sku, version) : [];
  const wallet = addressKey(job.wallet_address);
  const user = String(job.tg_user_id || job.wallet_key || job.wallet_address || '').trim();
  return db.prepare(`
    WITH input AS (
      SELECT ? oid, ? sku, ? uid, ? wallet, ? shapes, ? faces, ? completed, ? required
    ), slots AS (
      SELECT p.* FROM quest_card_chest_drop_plans p JOIN input i ON p.order_id=i.oid
    ), cards AS (
      SELECT c.* FROM quest_cards c JOIN input i ON c.source_kind='CHEST' AND c.source_ref=i.oid
    ), events AS (
      SELECT e.card_id, e.event_type, e.actor_user_id, e.created_at, e.rowid seq,
        CASE WHEN json_valid(e.detail_json) THEN e.detail_json END detail
      FROM cards c CROSS JOIN quest_card_events e ON e.card_id=c.card_id
      WHERE e.event_type IN ('MINT','CHEST_SLOT_MINTED','FILL')
    ), transfers AS (
      SELECT e.card_id, e.actor_user_id, e.created_at, e.seq, l.listing_id,
        l.seller_user_id, l.seller_wallet_key, l.buyer_user_id, l.buyer_wallet_key,
        lag(l.buyer_user_id,1,i.uid) OVER history previous_user,
        lag(l.buyer_wallet_key,1,i.wallet) OVER history previous_wallet,
        lead(e.seq) OVER history next_fill
      FROM events e CROSS JOIN input i LEFT JOIN quest_card_listings l
        ON l.listing_id=json_extract(e.detail,'$.listingId') AND l.card_id=e.card_id AND l.status='FILLED'
        AND l.buy_tx_hash=json_extract(e.detail,'$.txHash') AND l.buy_tx_hash<>''
      WHERE e.event_type='FILL'
      WINDOW history AS (PARTITION BY e.card_id ORDER BY e.created_at,e.seq)
    ), verdict AS (
      SELECT EXISTS (
        SELECT 1 FROM presale_orders o WHERE o.order_id=i.oid AND o.status='COMPLETED'
          AND o.wallet_address=? AND o.wallet_key IS ? AND o.tg_user_id IS ?
          AND o.sku_id IS ? AND o.ton_nano=? AND i.wallet<>'' AND i.uid<>''
          AND o.checkout_quote_json=? AND o.a9_amount_raw=? AND o.bonus_a9_raw=?
          AND o.open_mode=? AND o.memo=? AND o.created_at=? AND o.expires_at=?
          AND (NULLIF(o.wallet_key,'') IS NULL OR o.wallet_key=i.wallet)
      ) AND EXISTS (
        SELECT 1 FROM json_each(i.shapes) shape
        WHERE json_array_length(shape.value)=(SELECT COUNT(*) FROM slots)
          AND NOT EXISTS (
            SELECT 1 FROM json_each(shape.value) expected LEFT JOIN slots s ON s.slot_index=expected.key
            WHERE s.tier IS NOT json_extract(expected.value,'$[0]')
              OR s.is_bonus IS NOT json_extract(expected.value,'$[1]')
          )
      ) AND (SELECT COUNT(DISTINCT round_id) FROM slots)=1
        AND NOT EXISTS (SELECT 1 FROM slots WHERE round_id IS NULL OR round_id<0)
        AND (SELECT COUNT(*) FROM quest_card_supply_reservations
          WHERE batch_id='batch_1' AND owner_type='CHEST' AND owner_ref=i.oid)
          = (SELECT COUNT(*) FROM json_each(i.required) WHERE value>0)
        AND NOT EXISTS (
          SELECT 1 FROM json_each(i.required) tier LEFT JOIN quest_card_supply_reservations r
            ON r.batch_id='batch_1' AND r.pool_key=tier.key||'_TRADABLE'
              AND r.owner_type='CHEST' AND r.owner_ref=i.oid
          WHERE tier.value>0 AND (r.initial_count IS NOT tier.value OR r.status='RESERVED' OR r.reserved_count<>0)
        )
        AND (SELECT COUNT(*) FROM cards)=(SELECT COUNT(*) FROM slots WHERE status='MINTED')
        AND (SELECT COUNT(*) FROM cards)=(SELECT COUNT(DISTINCT card_id) FROM slots WHERE status='MINTED')
        AND NOT EXISTS (
          SELECT 1 FROM slots s LEFT JOIN cards c ON c.card_id=s.card_id
          WHERE s.user_id<>i.uid OR s.wallet_key IS NOT i.wallet OR s.sku_id IS NOT i.sku
            OR s.created_at<i.completed OR s.enforce_supply_cap<>s.is_bonus
            OR CASE WHEN s.status='SKIPPED_CAP' THEN NOT (
              s.card_id IS NULL AND s.is_bonus=1 AND s.tier IN ('T4','T5') AND EXISTS (
                SELECT 1 FROM round_card_supply_caps cap WHERE cap.round_id=s.round_id AND cap.round_id>0
                  AND cap.tier=s.tier AND cap.minted_count=cap.max_supply
              )
            ) ELSE s.status<>'MINTED' OR c.card_id IS NULL OR c.tier<>s.tier
              OR c.face_value_raw IS NOT (SELECT value FROM json_each(i.faces) WHERE key=s.tier)
              OR c.fusable<>(s.tier<>'T5') OR c.card_id=''
              OR c.status NOT IN ('OWNED','LISTED','LOCKED_IN_ROUND','CONSUMED','FUSED_BURNED')
              OR c.created_at<>s.updated_at OR c.created_at<s.created_at OR c.tradable<>1
              OR (SELECT COUNT(*) FROM events WHERE card_id=c.card_id AND event_type='MINT')<>1
              OR (SELECT COUNT(*) FROM events WHERE card_id=c.card_id AND event_type='CHEST_SLOT_MINTED')<>1
              OR NOT EXISTS (
                SELECT 1 FROM events e WHERE e.card_id=c.card_id AND e.event_type='MINT'
                  AND e.actor_user_id=i.uid AND e.created_at=c.created_at
                  AND json_extract(e.detail,'$.sourceKind')='CHEST' AND json_extract(e.detail,'$.sourceRef')=i.oid
                  AND json_extract(e.detail,'$.tier')=s.tier AND json_extract(e.detail,'$.tradable')=1
                  AND json_extract(e.detail,'$.fusable')=c.fusable
              )
              OR NOT EXISTS (
                SELECT 1 FROM events e WHERE e.card_id=c.card_id AND e.event_type='CHEST_SLOT_MINTED'
                  AND e.actor_user_id=i.uid AND e.created_at=c.created_at AND json_type(e.detail)='object'
              )
              OR CASE WHEN EXISTS (SELECT 1 FROM transfers WHERE card_id=c.card_id) THEN EXISTS (
                SELECT 1 FROM transfers t WHERE t.card_id=c.card_id AND (
                  t.listing_id IS NULL OR t.created_at<c.created_at OR t.actor_user_id IS NOT t.buyer_user_id
                  OR t.seller_user_id IS NOT t.previous_user OR t.seller_wallet_key IS NOT t.previous_wallet
                  OR NULLIF(t.buyer_user_id,'') IS NULL OR NULLIF(t.buyer_wallet_key,'') IS NULL
                  OR (t.next_fill IS NULL AND (c.owner_user_id IS NOT t.buyer_user_id OR c.owner_wallet_key IS NOT t.buyer_wallet_key))
                )
              ) ELSE c.owner_user_id IS NOT i.uid OR c.owner_wallet_key IS NOT i.wallet END
            END
        ) AS complete FROM input i
    )
    UPDATE quest_card_chest_jobs
    SET (status,last_error)=(SELECT CASE WHEN complete THEN 'DONE' ELSE 'NEEDS_REVIEW' END,
      CASE WHEN NOT complete THEN 'CHEST_RECONCILIATION_REQUIRED' END FROM verdict),
      lease_owner=NULL,lease_until=NULL
    WHERE order_id=? AND completed_at=? AND status='PENDING' AND attempts=? AND attempts>=?
      AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<?)
  `).bind(job.order_id, sku, user, wallet, JSON.stringify(shapes), faces, job.completed_at, JSON.stringify(required),
    job.wallet_address, job.wallet_key, job.tg_user_id, job.sku_id, job.ton_nano,
    job.checkout_quote_json, job.a9_amount_raw, job.bonus_a9_raw, job.open_mode, job.memo, job.created_at, job.expires_at,
    job.order_id, job.completed_at, job.attempts, CHEST_JOB_LIMIT, nowSec, nowSec).run();
}
