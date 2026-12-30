import { matchesWallet, walletForms } from './wallet-lookup.mjs';
import { ledgerBranches, ledgerItem, visibleVaultOrder } from './vault-ledger.mjs';
import { addressAliases } from './ton-address.mjs';

// Keep the branches separate to respect the D1 compound SELECT limit, but
// read them together so a page reflects a single database snapshot.
function prepareBranch(db, [sql, binds, paged, probe], beforeTime, beforeId, fetchLimit) {
  if (typeof paged === 'string') {
    // Sort by the stored key (not the prefixed display ID) so the existing
    // per-user listing indexes seek directly even within a tied timestamp.
    const nativeId = beforeId.startsWith(paged) ? beforeId.slice(paged.length)
      : beforeId > paged ? '\uffff' : '';
    return db.prepare(`SELECT * FROM (${sql}) WHERE (time, native_id) < (?, ?)
      ORDER BY time DESC, native_id DESC LIMIT ?`).bind(...binds, beforeTime, nativeId, fetchLimit);
  }
  if (paged) return db.prepare(sql).bind(...binds, beforeTime, beforeId, fetchLimit, fetchLimit);
  // Empty promotion or reward sources can skip all alias/stream setup.
  // A zero limit is allowed only when an indexed probe in this same query
  // proves there are no candidates, without relying on another snapshot.
  const [exists, ...args] = probe || [];
  const limit = exists ? `CASE WHEN EXISTS(${exists}) THEN ? ELSE 0 END` : '?';
  const wrapped = `SELECT * FROM (${sql}) WHERE time IS NOT NULL
    AND (time, id) < (?, ?) ORDER BY time DESC, id DESC LIMIT ${limit}`;
  return db.prepare(wrapped).bind(...binds, beforeTime, beforeId, ...args, fetchLimit);
}

// Both order branches have the same eleven fields. Keep one bounded D1 row
// per order, and expand field names only for orders on the requested page.
// Confirmed refunds are indexed by kind, status and update time, not
// order_id. Probe one page of newest timestamps first. A miss must fall
// back to the full history in this same statement. Only use those times as
// upper bounds, so the original index still resolves ties, even at the cut.
function purchases(owner, binds) {
  // Stream the common no-refund path. Only materialize identifiers if the
  // refund branch runs. Both LIMITs use the same bounded fetch size.
  const sql = `SELECT * FROM (WITH page AS NOT MATERIALIZED (
    SELECT o.order_id, o.created_at, o.status, o.sku_id, o.inbound_tx_hash, o.payout_tx_hash,
      o.a9_amount_raw, CASE WHEN o.status='BOX_STORED' THEN '0' ELSE o.bonus_a9_raw END AS bonus_a9_raw, o.refund_ton_nano
    FROM presale_orders o
    WHERE ${owner} AND ${visibleVaultOrder('o.')} AND (o.created_at, 'order:' || o.order_id) < (?, ?)
    ORDER BY o.created_at DESC, 'order:' || o.order_id DESC LIMIT ?
  ), ids AS MATERIALIZED (SELECT order_id FROM page), recent AS MATERIALIZED (
    SELECT order_id, MAX(updated_at) AS last_at FROM (
      SELECT order_id, updated_at FROM presale_payouts
      WHERE kind = 'REFUND' AND status = 'CONFIRMED' ORDER BY updated_at DESC LIMIT ?
    ) WHERE order_id IN (SELECT order_id FROM ids) GROUP BY order_id
  ), refunds AS MATERIALIZED (
    SELECT order_id, MAX(updated_at) AS last_at FROM presale_payouts
    WHERE kind = 'REFUND' AND status = 'CONFIRMED' AND order_id IN (SELECT order_id FROM ids)
    GROUP BY order_id
  )
  SELECT 'order:' || o.order_id AS id, o.created_at AS time,
    json_array(o.status, o.sku_id, o.inbound_tx_hash, o.payout_tx_hash, i.value_nano, o.a9_amount_raw,
      o.bonus_a9_raw, o.refund_ton_nano,
      CASE WHEN EXISTS (SELECT 1 FROM presale_payouts WHERE kind = 'REFUND' AND status = 'CONFIRMED')
      THEN (SELECT p.tx_hash FROM presale_payouts p
       WHERE p.order_id = o.order_id AND p.kind = 'REFUND' AND p.status = 'CONFIRMED'
         AND p.updated_at <= CASE WHEN NOT EXISTS (SELECT 1 FROM ids LIMIT 1 OFFSET 1)
           THEN (SELECT MAX(updated_at) FROM presale_payouts WHERE kind = 'REFUND' AND status = 'CONFIRMED')
           ELSE COALESCE((SELECT last_at FROM recent WHERE order_id = o.order_id),
                         (SELECT last_at FROM refunds WHERE order_id = o.order_id)) END
       ORDER BY p.updated_at DESC LIMIT 1) END,
      (SELECT COUNT(*) FROM quest_card_chest_drop_plans p WHERE p.order_id = o.order_id AND p.status = 'MINTED'),
      (SELECT j.status FROM quest_card_chest_jobs j WHERE j.order_id = o.order_id)) AS purchase
  FROM page o LEFT JOIN presale_inbound_txs i ON i.tx_hash = o.inbound_tx_hash)`;
  return [sql, binds, true];
}

function activityItem({ id, time, category, type, detail, purchase }) {
  time = Number(time);
  if (purchase === undefined) return { id, time, category, type, detail: JSON.parse(detail) };

  const fields = JSON.parse(purchase);
  if (!Array.isArray(fields) || fields.length !== 11) throw new Error('Incomplete order activity');
  const [status, sku, inboundHash, payoutHash, paidNano, baseRaw, bonusRaw,
    refundNano, refundHash, deliveredCards, deliveryStatus] = fields;
  return { id, time, category: 'chest', type: 'purchase', detail: {
    status, sku, inboundHash, payoutHash, paidNano, baseRaw, bonusRaw,
    refundNano, refundHash, deliveredCards, deliveryStatus,
  } };
}

// Private, read-only activity derived from persisted user-owned records.
export async function readVaultActivity(db, { accountId, walletKey, category = 'all', cursor = null, limit = 20, ledger = false, network = null }) {
  if (!['all', 'chest', 'round', 'cards', 'other'].includes(category)) throw new TypeError('invalid category');
  const pageSize = Math.min(50, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : 20));
  let beforeTime = 999999999999;
  let beforeId = '\uffff';
  if (cursor) {
    const match = /^(\d{1,12}):([A-Za-z0-9_:.-]{1,160})$/.exec(String(cursor));
    if (!match) throw new TypeError('invalid cursor');
    beforeTime = Number(match[1]);
    beforeId = match[2];
  }

  if (ledger) {
    const readLedger = async boxes => {
      const branches = ledgerBranches(accountId, walletKey, category, beforeTime, pageSize, typeof db.batch === 'function', boxes, network);
      return activityPage(db, branches, null, beforeTime, beforeId, pageSize, row => ledgerItem(row, walletKey));
    };
    let page;
    try { page = await readLedger(true); }
    catch (error) {
      if (!/no such table:\s*(?:main\.)?presale_box_(?:items|openings)\b/i.test(String(error?.message || error))) throw error;
      const records = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('presale_box_items','presale_box_openings')").all();
      if (records?.success === false || records?.results?.length !== 0) throw error;
      page = await readLedger(false);
    }
    return { ...page, walletKey };
  }

  const branches = [];
  const aliases = ['all','chest','other'].includes(category) ? addressAliases(walletKey) : [];
  let reward = null;
  if (category === 'all' || category === 'chest') {
    // The modern and legacy ownership predicates are disjoint. Each can
    // seek to the cursor independently, with no compound query or rowid list.
    branches.push(purchases('o.wallet_key = ?', [walletKey, accountId, walletKey, network]));
    branches.push(purchases(
      `o.wallet_key IS NULL AND ${matchesWallet('o.wallet_address')}`,
      [walletForms(walletKey), accountId, walletKey, network],
    ));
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
    // Page the seller and buyer indexes independently. Tie goes to seller.
    const market = `SELECT 'market:' || listing_id AS id, created_at AS time, 'cards' AS category, 'market' AS type,
      json_object('tier', tier, 'status', status, 'role', ?, 'amountRaw', ask_a9_raw, 'txHash', buy_tx_hash) AS detail
      FROM quest_card_listings WHERE`;
    branches.push([`${market} seller_user_id = ?`, ['seller', accountId]]);
    branches.push([`${market} buyer_user_id = ? AND seller_user_id <> ?`, ['buyer', accountId, accountId]]);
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
    const warmupKeys = [...new Set([String(accountId || '').trim(), String(walletKey || '').trim(), ...aliases].filter(Boolean))];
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
          FROM warmup_reservations WHERE ${matchesWallet('referrer_tg_id')} AND status = 'ACTIVE'`,
        [walletForms(accountId, walletKey)],
      ]);
    }
    if (walletKey) {
      reward = [
        `SELECT 'warmup-reward:' || h.eligibility_id AS id, h.updated_at AS time, 'other' AS category, 'warmup_reward' AS type,
          json_object('roundId', h.round_id, 'status', h.status, 'tier', h.prize_tier,
          'confirmAfter', h.confirm_after, 'cardId', c.card_id) AS detail
          FROM warmup_reward_eligibilities h
          LEFT JOIN quest_cards c ON c.source_kind = 'WARMUP_REWARD' AND c.source_ref = h.eligibility_id
          WHERE h.inviter_key = ? AND h.status IN ('PENDING','CONFIRMED')`,
        [walletKey],
      ];
    }
  }

  return activityPage(db, branches, reward, beforeTime, beforeId, pageSize, activityItem);
}

async function activityPage(db, branches, reward, beforeTime, beforeId, pageSize, format) {
  const fetchLimit = pageSize + 1;
  const read = async entries => {
    const statements = entries.map(entry => prepareBranch(db, entry, beforeTime, beforeId, fetchLimit));
    const results = typeof db.batch === 'function' && statements.length > 1
      ? await db.batch(statements)
      : await Promise.all(statements.map(statement => statement.all()));
    if (!Array.isArray(results) || results.length !== statements.length ||
        statements.some((_, i) => results[i]?.success === false || !Array.isArray(results[i]?.results))) {
      throw new Error('Incomplete activity records');
    }
    return results;
  };
  // Avoid a schema scan on every page. Only a pre-0038 database can omit
  // the optional rewards branch. Never mask a failure of a required query.
  let results;
  try {
    results = await read(reward ? [...branches, reward] : branches);
  } catch (error) {
    if (!reward || !/no such table:\s*(?:main\.)?warmup_reward_eligibilities\b/i.test(String(error?.message || error))) throw error;
    results = await read(branches);
  }
  const merged = results.flatMap(result => result.results).sort((a, b) => {
    const dt = Number(b.time) - Number(a.time);
    if (dt !== 0) return dt;
    return String(b.id) > String(a.id) ? 1 : (String(b.id) < String(a.id) ? -1 : 0);
  });

  const items = merged.slice(0, pageSize).map(format);
  const last = items.at(-1);
  return { items, nextCursor: merged.length > pageSize && last ? `${last.time}:${last.id}` : null };
}
