import { addressAliases } from './ton-address.mjs';

// 按单表各自取 pageSize + 1 条后在内存按 (time DESC, id DESC) 归并，避免触发 Cloudflare D1 对 compound SELECT 项数的硬上限。
async function queryBranch(db, sql, binds, beforeTime, beforeId, fetchLimit) {
  const wrapped = `SELECT * FROM (${sql}) WHERE time IS NOT NULL
    AND (time < ? OR (time = ? AND id < ?)) ORDER BY time DESC, id DESC LIMIT ?`;
  const result = await db.prepare(wrapped).bind(...binds, beforeTime, beforeTime, beforeId, fetchLimit).all();
  return result?.results || [];
}

// Private, read-only activity derived from persisted user-owned records.
export async function readVaultActivity(db, { accountId, walletKey, category = 'all', cursor = null, limit = 20 }) {
  const allowed = new Set(['all', 'chest', 'round', 'cards', 'other']);
  if (!allowed.has(category)) throw new TypeError('invalid category');
  const pageSize = Math.min(50, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : 20));
  const fetchLimit = pageSize + 1;
  let beforeTime = 999999999999;
  let beforeId = '\uffff';
  if (cursor) {
    const match = /^(\d{1,12}):([A-Za-z0-9_:.-]{1,160})$/.exec(String(cursor));
    if (!match) throw new TypeError('invalid cursor');
    beforeTime = Number(match[1]);
    beforeId = match[2];
  }

  const branches = [];
  if (category === 'all' || category === 'chest') {
    const aliases = addressAliases(walletKey).flatMap(address => [address, address.replace(/-/g, '+').replace(/_/g, '/')]);
    const uniqueAliases = [...new Set(aliases)];
    const marks = uniqueAliases.map(() => '?').join(',');
    branches.push([
      `SELECT 'order:' || o.order_id AS id, o.created_at AS time, 'chest' AS category, 'purchase' AS type,
        json_object('status', o.status, 'sku', o.sku_id, 'inboundHash', o.inbound_tx_hash,
        'payoutHash', o.payout_tx_hash, 'paidNano', i.value_nano, 'baseRaw', o.a9_amount_raw,
        'bonusRaw', o.bonus_a9_raw, 'refundNano', o.refund_ton_nano,
        'refundHash', (SELECT p.tx_hash FROM presale_payouts p WHERE p.order_id = o.order_id AND p.kind = 'REFUND' AND p.status = 'CONFIRMED' ORDER BY p.updated_at DESC LIMIT 1),
        'deliveredCards', (SELECT COUNT(*) FROM quest_card_chest_drop_plans p WHERE p.order_id = o.order_id AND p.status = 'MINTED'),
        'deliveryStatus', (SELECT j.status FROM quest_card_chest_jobs j WHERE j.order_id = o.order_id)) AS detail
        FROM presale_orders o LEFT JOIN presale_inbound_txs i ON i.tx_hash = o.inbound_tx_hash
        WHERE o.wallet_key = ? OR (o.wallet_key IS NULL AND (o.wallet_address IN (${marks}) OR lower(o.wallet_address) = ?))`,
      [walletKey, ...uniqueAliases, walletKey],
    ]);
    branches.push([
      `SELECT 'chest:' || chest_id AS id, opened_at AS time, 'chest' AS category, 'open' AS type,
        json_object('tier', tier, 'source', source) AS detail FROM user_chests WHERE owner_user_id = ? AND opened_at IS NOT NULL`,
      [accountId],
    ]);
  }
  if (category === 'all' || category === 'round') {
    branches.push([
      `SELECT 'stake:' || intent_id AS id, created_at AS time, 'round' AS category, 'stake' AS type,
        json_object('roundId', round_id, 'cardCount', card_count, 'amountRaw', total_face_raw,
        'status', status, 'txHash', stake_tx_hash) AS detail FROM quest_card_stake_intents WHERE user_id = ? AND wallet_key = ?`,
      [accountId, walletKey],
    ]);
  }
  if (category === 'all' || category === 'cards') {
    branches.push([
      `SELECT 'market:' || listing_id AS id, created_at AS time, 'cards' AS category, 'market' AS type,
        json_object('tier', tier, 'status', status, 'role', CASE WHEN seller_user_id = ? THEN 'seller' ELSE 'buyer' END,
        'amountRaw', ask_a9_raw, 'txHash', buy_tx_hash) AS detail FROM quest_card_listings WHERE seller_user_id = ? OR buyer_user_id = ?`,
      [accountId, accountId, accountId],
    ]);
    branches.push([
      `SELECT 'event:' || e.event_id AS id, e.created_at AS time, 'cards' AS category, e.event_type AS type,
        json_object('detail', e.detail_json, 'tier', c.tier) AS detail FROM quest_card_events e
        LEFT JOIN quest_cards c ON c.card_id = e.card_id
        WHERE e.actor_user_id = ? AND e.event_type IN ('FUSE','OFFICIAL_CAP','REPRICE','CANCEL')
          AND NOT (
            e.event_type IN ('FUSE','OFFICIAL_CAP')
            AND e.card_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM quest_card_paid_intents pi WHERE pi.output_card_id = e.card_id AND pi.kind = e.event_type)
          )`,
      [accountId],
    ]);
    branches.push([
      `SELECT 'payment:' || p.intent_id AS id, p.created_at AS time, 'cards' AS category, 'card_payment' AS type,
        json_object('kind', p.kind, 'tier', p.tier, 'outputTier', oc.tier, 'amountRaw', p.amount_raw, 'requiredCount', p.required_count,
        'status', CASE WHEN p.output_card_id IS NOT NULL THEN 'COMPLETED' WHEN p.cancelled_at IS NOT NULL THEN 'CANCELLED' ELSE 'PENDING' END,
        'txHash', (SELECT tx_hash FROM quest_card_used_tx_hashes h WHERE h.ref_id = p.output_card_id AND h.purpose = p.kind ORDER BY h.created_at LIMIT 1)) AS detail
        FROM quest_card_paid_intents p
        LEFT JOIN quest_cards oc ON oc.card_id = p.output_card_id
        WHERE p.user_id = ? AND p.wallet_key = ?`,
      [accountId, walletKey],
    ]);
  }
  if (category === 'all' || category === 'other') {
    branches.push([
      `SELECT 'assist:' || chest_id || ':' || helper_wallet_key AS id, created_at AS time, 'other' AS category, 'assist' AS type,
        json_object('chestId', chest_id) AS detail FROM chest_assists WHERE helper_user_id = ?`,
      [accountId],
    ]);
    // 预约表保存每轮当前状态；它不是资金流水，因此单独归入“其他记录”。
    const warmupKeys = [...new Set([String(accountId || '').trim(), String(walletKey || '').trim(), ...addressAliases(walletKey)].filter(Boolean))];
    const warmupMarks = warmupKeys.map(() => '?').join(',');
    if (warmupKeys.length) {
      branches.push([
        `SELECT 'warmup:' || round_id || ':' || tg_user_id AS id, updated_at AS time, 'other' AS category, 'warmup_reservation' AS type,
          json_object('roundId', round_id, 'status', status, 'walletActive', wallet_active,
          'rawInvites', raw_invites, 'validInvites', valid_invites, 'intentTier', intent_tier) AS detail
          FROM warmup_reservations WHERE tg_user_id IN (${warmupMarks}) OR wallet_key IN (${warmupMarks})`,
        [...warmupKeys, ...warmupKeys],
      ]);
      branches.push([
        `SELECT 'warmup-invite:' || round_id || ':' || tg_user_id AS id, updated_at AS time, 'other' AS category, 'warmup_invite' AS type,
          json_object('roundId', round_id, 'status', status, 'walletActive', wallet_active) AS detail
          FROM warmup_reservations WHERE referrer_tg_id IN (${warmupMarks}) AND status = 'ACTIVE'`,
        warmupKeys,
      ]);
    }
    // 0038 之前的候选库可能尚未有奖励表；缺表时仍返回预约记录，不让整个记录页失败。
    const rewardTable = await db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='warmup_reward_eligibilities'").first();
    if (rewardTable?.hit && walletKey) {
      branches.push([
        `SELECT 'warmup-reward:' || h.eligibility_id AS id, h.updated_at AS time, 'other' AS category, 'warmup_reward' AS type,
          json_object('roundId', h.round_id, 'status', h.status, 'tier', h.prize_tier,
          'confirmAfter', h.confirm_after, 'cardId', c.card_id) AS detail
          FROM warmup_reward_eligibilities h
          LEFT JOIN quest_cards c ON c.source_kind = 'WARMUP_REWARD' AND c.source_ref = h.eligibility_id
          WHERE h.inviter_key = ? AND h.status IN ('PENDING','CONFIRMED')`,
        [walletKey],
      ]);
    }
  }

  const branchResults = await Promise.all(
    branches.map(([sql, binds]) => queryBranch(db, sql, binds, beforeTime, beforeId, fetchLimit)),
  );
  const merged = branchResults.flat().sort((a, b) => {
    const dt = Number(b.time) - Number(a.time);
    if (dt !== 0) return dt;
    return String(b.id) > String(a.id) ? 1 : (String(b.id) < String(a.id) ? -1 : 0);
  });

  const items = merged.slice(0, pageSize).map((row) => ({
    id: row.id, time: Number(row.time), category: row.category, type: row.type,
    detail: JSON.parse(row.detail),
  }));
  const last = items.at(-1);
  return { items, nextCursor: merged.length > pageSize && last ? `${last.time}:${last.id}` : null };
}
