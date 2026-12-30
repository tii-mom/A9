import { maximumChestCardRequirements } from './chest-card-inventory.mjs';
// An exhausted job may have committed the last card before losing its final
// status write. Reconcile persisted facts only. Never draw a new plan or mint.
import { chestPlanShapes, QUEST_CARD_TIERS } from './quest-card-engine.mjs';
import { BLIND_CHEST_ARCHIVE, CHEST_MALL_CATALOG } from './chest-engine.mjs';
import { chestRewardVersion, readCheckoutQuote } from './presale-checkout-quote.mjs';
import { BLIND_CHEST_VERSION, blindRewardForBonus, FIXED_CHEST_VERSION } from './paid-chest-rewards.mjs';
import { addressKey } from './ton-address.mjs';
import { chestJobRecoveryStatements } from './chest-job-recovery-statements.mjs';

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
  const catalog = version === BLIND_CHEST_VERSION ? BLIND_CHEST_ARCHIVE : CHEST_MALL_CATALOG;
  if (!version || !Object.hasOwn(catalog, job.sku_id)
      || !job.wallet_key || addressKey(job.wallet_address) !== job.wallet_key) return null;
  if (version === BLIND_CHEST_VERSION && (job.bonus_rolled !== 1 || typeof job.bonus_a9_raw !== 'string'
      || (!quote.quantity && (!blindRewardForBonus(job.sku_id, job.bonus_a9_raw)
      || quote.baseA9Raw !== catalog[job.sku_id].baseA9Raw || quote.principalNano !== catalog[job.sku_id].priceNano)))) return null;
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
  const shapes = version ? chestPlanShapes(sku, version, job.bonus_a9_raw) : [];
  const wallet = addressKey(job.wallet_address);
  const user = String(job.tg_user_id || job.wallet_key || job.wallet_address || '').trim();
  const sql = version === BLIND_CHEST_VERSION ? chestJobRecoveryStatements.blind : chestJobRecoveryStatements.historical;
  return db.prepare(sql).bind(job.order_id, sku, user, wallet, JSON.stringify(shapes), faces, job.completed_at, JSON.stringify(required),
    job.wallet_address, job.wallet_key, job.tg_user_id, job.sku_id, job.ton_nano,
    job.checkout_quote_json, job.a9_amount_raw, job.bonus_a9_raw, job.open_mode, job.memo, job.created_at, job.expires_at,
    job.order_id, job.completed_at, job.attempts, CHEST_JOB_LIMIT, nowSec, nowSec).run();
}
