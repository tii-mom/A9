// Money and card history. Never send event detail_json, other wallets, payment
// instructions or authorizations to the browser. Both assets use 9 decimals.
import { blindChestSpec } from './paid-chest-rewards.mjs';
import { addressKey } from './ton-address.mjs';
import { normalizeOrderStatus } from './presale-hotwallet.mjs';
import { normalizeTxHashKey } from './quest-card-engine.mjs';
import { matchRange, walletLookup, matchesWallet, walletForms } from './wallet-lookup.mjs';

// Read aliases in one pass through the existing wallet-address index. The
// generated prefix ranges are disjoint. Do not materialize and rejoin every
// address for the same wallet. Skip even the ranges on an empty source.
function historical(table, alias, index, condition = `EXISTS(SELECT 1 FROM ${table})`) {
  return `json_each(CASE WHEN ${condition} THEN ? ELSE '[]' END) form
    CROSS JOIN json_each(form.value,'$[2]') prefix
    CROSS JOIN ${table} ${alias} INDEXED BY ${index}`;
}

// Once a sibling branch has a full page plus a lookahead, older records
// cannot affect the items or nextCursor. Ignore cursor ties when proving
// the bound, include every tie at the cut, and keep all history on a miss.
const pageFloor = source => `COALESCE((SELECT created_at FROM ${source}
  AND created_at < ? ORDER BY created_at DESC LIMIT 1 OFFSET ?), -9223372036854775808)`;

// Both activity feeds keep old wallet-only orders but scope stored boxes
// before pagination. An unknown session network cannot see a box order.
export function visibleVaultOrder(prefix='') {
  const q=prefix+'checkout_quote_json';
  const modern=`${prefix}tg_user_id=? AND ${prefix}wallet_key=? AND json_type(${q},'$.quantity')='integer'
        AND json_extract(${q},'$.quantity') BETWEEN 1 AND 10 AND json_extract(${q},'$.network')=?`;
  return `(CASE WHEN json_valid(${q}) THEN
    CASE WHEN json_type(${q},'$.quantity') IS NOT NULL THEN (${modern})
      ELSE ${prefix}status<>'BOX_STORED' END
    ELSE ${prefix}status<>'BOX_STORED' AND instr(COALESCE(${q},''),'"quantity"')=0 END)`;
}

// A single null key anywhere used to trigger a full wallet-address scan,
// including every modern order. Sample up to one page plus two from the
// wallet-key/time index. Use this bounded window only if exhausted or if
// it contains a full visible page plus a lookahead strictly between the
// cursor time and oldest sample time. Otherwise seek by address as before.
function order(key, account, boxes, network, aliases, beforeTime, pageSize) {
  const fields = 'order_id, created_at, status, sku_id, payout_tx_hash, inbound_tx_hash, tg_user_id, checkout_quote_json, wallet_key';
  const visible = visibleVaultOrder();
  const source = aliases ? `(WITH sample AS MATERIALIZED (
      SELECT rowid AS rid, wallet_address, created_at, ${visible} AS visible FROM presale_orders
      WHERE wallet_key IS NULL AND created_at<=? AND created_at>=${pageFloor(`presale_orders WHERE wallet_key=? AND ${visible}`)}
      ORDER BY created_at DESC LIMIT ?
    ), chosen AS MATERIALIZED (
      SELECT rid,created_at AS at_time FROM sample WHERE visible AND ${matchesWallet('wallet_address')}
    ), sufficient AS MATERIALIZED (
      SELECT (SELECT count(*) FROM sample)<? OR (SELECT count(*) FROM chosen
        WHERE at_time<? AND at_time>(SELECT min(created_at) FROM sample))>? AS ok
    ) SELECT ${fields} FROM chosen CROSS JOIN presale_orders h ON h.rowid=chosen.rid
      WHERE (SELECT ok FROM sufficient)
    UNION ALL SELECT ${fields} FROM ${historical('presale_orders', 'h', 'idx_presale_orders_wallet',
      'NOT (SELECT ok FROM sufficient)')}
    WHERE h.wallet_key IS NULL AND ${matchRange('h.wallet_address', 'form.value', 'prefix.value')}
    LIMIT CASE WHEN EXISTS(SELECT 1 FROM presale_orders WHERE wallet_key IS NULL) THEN -1 ELSE 0 END) o` : 'presale_orders o';

  // Opening payouts are keyed by opening, not order. Read only proved shares of
  // this order. One payout may span orders, and a purchase may have many receipts.
  // Never return the full purchase reward, selection, or other recipients.
  const receipts = boxes && !aliases ? `CASE WHEN o.status IN ('BOX_STORED','COMPLETED')
    AND o.bonus_rolled=1 AND o.tg_user_id=? AND json_valid(o.checkout_quote_json)
    AND i.decision='CONFIRM' AND i.anomaly_status IS NULL THEN (
      SELECT json_group_array(json_array(x.a9_raw,b.recipient_tx_hash,p.recipient,x.box_no))
      FROM presale_box_items x JOIN presale_box_openings b ON b.opening_id=x.opening_id
      JOIN presale_payouts p ON p.payout_id='a9:'||b.opening_id AND p.order_id=b.opening_id
      WHERE x.order_id=o.order_id AND b.wallet_key=o.wallet_key AND b.account_id=o.tg_user_id
        AND b.network=json_extract(o.checkout_quote_json,'$.network')
        AND json_extract(o.checkout_quote_json,'$.quantity') BETWEEN x.box_no AND 10
        AND b.recipient_tx_hash<>'' AND b.message_hash<>'' AND b.delivered_at IS NOT NULL
        AND p.status='CONFIRMED' AND p.kind='A9' AND p.tx_hash<>'' AND p.inbound_tx_hash IS NULL
        AND p.amount=CAST((SELECT SUM(CAST(y.a9_raw AS INTEGER)) FROM presale_box_items y
                          WHERE y.opening_id=b.opening_id) AS TEXT)
        AND EXISTS(SELECT 1 FROM json_each(b.items_json) v
          WHERE json_extract(v.value,'$.orderId')=x.order_id AND json_extract(v.value,'$.number')=x.box_no)
    ) END` : 'NULL';
  // One row per order. A refund belongs to an inbound transfer, not to every
  // payment using the same memo. Both joins use existing unique partial keys.
  return [`SELECT 'order:' || o.order_id AS id, o.created_at AS time, 'purchase' AS type,
    o.order_id, o.status, o.sku_id, o.payout_tx_hash, o.inbound_tx_hash,
    i.value_nano, i.sender, j.status AS delivery_status,
    (SELECT COUNT(*) FROM quest_card_chest_drop_plans d WHERE d.order_id=o.order_id
       AND d.status='MINTED' AND d.card_id IS NOT NULL
       AND d.user_id=CASE WHEN json_valid(o.checkout_quote_json) THEN
         CASE WHEN json_type(o.checkout_quote_json,'$.quantity')='integer'
           THEN o.tg_user_id ELSE ? END ELSE ? END
       AND (d.wallet_key IS NULL OR d.wallet_key=?)) AS issued,
    a.recipient AS a9_owner, a.amount AS a9_raw,
    r.recipient AS refund_owner, r.amount AS refund_nano, ${receipts} AS box_rows
    FROM ${source}
    LEFT JOIN presale_inbound_txs i ON i.tx_hash=o.inbound_tx_hash AND i.order_id=o.order_id
    LEFT JOIN presale_payouts a ON a.order_id=o.order_id AND a.kind='A9'
      AND a.inbound_tx_hash=i.tx_hash AND a.status='CONFIRMED' AND a.tx_hash IS NOT NULL
    LEFT JOIN presale_payouts r ON r.inbound_tx_hash=i.tx_hash AND r.kind='REFUND'
      AND r.order_id=o.order_id AND r.status='CONFIRMED' AND r.tx_hash=o.payout_tx_hash
    LEFT JOIN quest_card_chest_jobs j ON j.order_id=o.order_id ${aliases ? 'WHERE' : 'WHERE o.wallet_key=? AND'}
      ${visibleVaultOrder('o.')}`,
    [key, key, key, ...(aliases ? [account, key, network, beforeTime, key, account, key, network, beforeTime,
      pageSize, pageSize+2, walletForms(key), pageSize+2, beforeTime, pageSize, aliases]
      : boxes ? [account, key] : [key]), account, key, network]];
}

function market(seller, user, key) {
  const role = seller ? 'seller' : 'buyer';
  return [`SELECT 'market:' || l.listing_id AS id, l.updated_at AS time, '${seller ? 'sell' : 'buy'}' AS type,
      l.listing_id AS native_id, l.tier, l.ask_a9_raw, l.seller_net_a9_raw, l.team_fee_a9_raw, l.buy_tx_hash, l.fee_tx_hash,
      CASE WHEN l.status='LOCKED' AND l.reconcile_status IS NOT NULL THEN 'REVIEW' ELSE l.status END AS status,
      CASE WHEN l.status='CANCELLED' AND EXISTS(SELECT 1 FROM quest_card_used_tx_hashes h
        WHERE h.ref_id=l.listing_id AND h.purpose='MARKET_REFUND') THEN (
        SELECT json_object('paid',json_extract(e.detail_json,'$.payments'),
          'returned',json_extract(e.detail_json,'$.refunds')) FROM quest_card_events e INDEXED BY idx_quest_card_events_card
        WHERE e.card_id=l.card_id AND e.event_type='MARKET_PARTIAL_RESOLVED'
          AND json_valid(e.detail_json) AND json_extract(e.detail_json,'$.decision')='REFUND'
          AND json_array_length(e.detail_json,'$.payments') BETWEEN 1 AND 2
          AND json_array_length(e.detail_json,'$.payments')=json_array_length(e.detail_json,'$.refunds')
          AND (json_array_length(e.detail_json,'$.refunds')=1 OR
            json_extract(e.detail_json,'$.refunds[0].refundTxHash')<>json_extract(e.detail_json,'$.refunds[1].refundTxHash'))
          AND NOT EXISTS(SELECT 1 FROM json_each(e.detail_json,'$.refunds') x
            WHERE NOT EXISTS(SELECT 1 FROM quest_card_used_tx_hashes h
              WHERE h.ref_id=l.listing_id AND h.purpose='MARKET_REFUND'
                AND h.tx_hash=CASE WHEN x.type='object' THEN json_extract(x.value,'$.refundTxHash') END))
        LIMIT 1) END AS refunded
    FROM quest_card_listings l WHERE l.${role}_user_id=? AND l.${role}_wallet_key=?
      ${seller ? '' : 'AND l.seller_user_id<>l.buyer_user_id'}`, [user, key], 'market:'];
}

// Merge disjoint streams with matching fields before returning records
// from D1. SQLite can page each ordered index and merge the results.
function combine(...streams) {
  return [streams.map(([sql]) => sql).join(' UNION ALL '), streams.flatMap(([, binds]) => binds), streams[0][2]];
}

export function ledgerBranches(accountId, walletKey, category, beforeTime, pageSize, atomic, boxes = true, network = null) {
  const result = [];
  const include = name => category === 'all' || category === name;
  const aliases = include('chest') || include('other') ? walletLookup(walletKey) : null;
  if (include('chest')) {
    result.push(combine(order(walletKey, accountId, boxes, network), order(walletKey, accountId, boxes, network, aliases, beforeTime, pageSize)),
      [`SELECT 'chest:' || chest_id AS id, opened_at AS time, 'open' AS type, tier
        FROM user_chests INDEXED BY idx_user_chests_owner WHERE owner_user_id=? AND (owner_wallet_key IS NULL OR owner_wallet_key=?)
        AND order_id IS NULL AND opened_at IS NOT NULL`, [accountId, walletKey]]);
  }
  if (include('round')) {
    result.push([`SELECT 'stake:' || intent_id AS id, created_at AS time, 'stake' AS type,
      status, round_id, card_count, stake_tx_hash, total_face_raw, card_verified
      FROM quest_card_stake_intents WHERE user_id=? AND wallet_key=?`, [accountId, walletKey]]);
  }
  if (include('cards')) {
    // No cross-statement pruning on adapters without a shared snapshot.
    // A tiny event table is cheaper to read directly. The rowid hint can
    // only disable pruning, never exclude any result or change a cursor.
    const paidBefore = atomic ? beforeTime : null;
    const paid = `p.user_id=? AND p.wallet_key=? AND (p.output_card_id IS NULL OR NOT EXISTS(
      SELECT 1 FROM quest_card_paid_intents old INDEXED BY idx_quest_card_paid_intents_output_kind
        WHERE old.output_card_id=p.output_card_id
          AND old.kind=p.kind AND old.user_id=p.user_id AND old.wallet_key=p.wallet_key
          AND (old.created_at,old.intent_id)<(p.created_at,p.intent_id)))`;
    result.push(combine(market(true, accountId, walletKey), market(false, accountId, walletKey)),
      // Seek each output directly. A user/time scan here rereads the user's
      // entire earlier payment history for each unique result on the page.
      [`SELECT 'payment:' || p.intent_id AS id, p.created_at AS time, p.kind AS type,
        p.tier, p.required_count, p.amount_raw, c.tier AS output_tier,
        CASE WHEN p.output_card_id IS NOT NULL THEN 'COMPLETED' WHEN p.cancelled_at IS NOT NULL THEN 'CANCELLED'
          WHEN EXISTS (SELECT 1 FROM quest_card_events WHERE event_id='paid-review:'||p.intent_id)
            THEN 'REVIEW' ELSE 'PENDING' END AS status,
        (SELECT tx_hash FROM quest_card_used_tx_hashes h WHERE h.ref_id=p.output_card_id
          AND h.purpose=p.kind ORDER BY h.created_at LIMIT 1) AS tx_hash
        FROM quest_card_paid_intents p LEFT JOIN quest_cards c ON c.card_id=p.output_card_id
        WHERE ${paid}`, [accountId, walletKey]],
      combine(...['FUSE', 'OFFICIAL_CAP'].map(kind => [`SELECT 'event:' || e.event_id AS id, e.created_at AS time, e.event_type AS type,
        e.detail_json, 'COMPLETED' AS status,
        (SELECT tx_hash FROM quest_card_used_tx_hashes h WHERE h.ref_id=e.card_id
          AND h.purpose=e.event_type ORDER BY h.created_at LIMIT 1) AS tx_hash
        FROM quest_card_events e INDEXED BY idx_quest_card_events_actor_type_time
        WHERE e.actor_user_id=? AND e.event_type=?
          AND e.created_at>=CASE WHEN EXISTS(SELECT 1 FROM quest_card_events WHERE rowid>8)
            THEN ${pageFloor(`quest_card_paid_intents p WHERE ${paid}`)} ELSE -9223372036854775808 END
          AND NOT EXISTS (SELECT 1 FROM quest_card_paid_intents p
            WHERE p.output_card_id=e.card_id AND p.kind=e.event_type AND p.user_id=e.actor_user_id)
          AND NOT EXISTS (SELECT 1 FROM quest_card_events old INDEXED BY idx_quest_card_events_card
            WHERE old.card_id=e.card_id AND old.event_type=e.event_type AND old.actor_user_id=e.actor_user_id
              AND (old.created_at,old.event_id)<(e.created_at,e.event_id))`,
        [accountId, kind, accountId, walletKey, paidBefore, pageSize]])));
  }
  if (include('other')) {
    result.push([`SELECT 'promo:' || p.claim_id AS id, p.created_at AS time, 'promo' AS type,
      p.status, p.amount_raw, a.tx_hash AS payout_tx_hash
      FROM ${historical('promo_claims', 'p', 'idx_promo_claims_wallet', '1')}
      LEFT JOIN promo_payouts a ON a.claim_id=p.claim_id AND a.wallet_key=? AND a.amount_raw=p.amount_raw
        AND a.tx_hash=p.payout_tx_hash AND a.status='CONFIRMED'
      WHERE ${matchRange('p.wallet_address', 'form.value', 'prefix.value')}`, [aliases, walletKey], false, ['SELECT 1 FROM promo_claims']]);
    const rewards = ['NEWBIE_CLAIM', 'PROMO_MINT', 'WARMUP_REWARD_CONFIRMED'];
    const [streams, binds] = combine(...rewards.map(kind =>
      [`SELECT 'event:' || e.event_id AS id, e.created_at AS time, 'reward' AS type,
      e.event_type, e.detail_json, CASE WHEN e.event_type='WARMUP_REWARD_CONFIRMED'
        AND NOT EXISTS (SELECT 1 FROM quest_cards c WHERE c.source_kind='WARMUP_REWARD'
          AND c.source_ref=CASE WHEN json_valid(e.detail_json) THEN json_extract(e.detail_json,'$.eligibilityId') END)
        THEN 'PENDING' ELSE 'COMPLETED' END AS status FROM quest_card_events e
      WHERE e.actor_user_id=? AND e.event_type=?`, [accountId, kind]]));
    result.push([streams, binds, false, [
      'SELECT 1 FROM quest_card_events WHERE actor_user_id=? AND event_type IN (?,?,?)', accountId, ...rewards,
    ]]);
  }
  return result;
}

const amount = raw => typeof raw === 'string' && /^[1-9][0-9]{0,38}$/.test(raw);
const positive = x => Number.isSafeInteger(x) && x > 0;
const tier = x => typeof x === 'string' && /^T[1-5]$/.test(x) ? x : undefined;

// Store one action with signed directions, never a total across currencies.
// No inferred zeroes, quotes as payments, or lock amounts as wallet expenses.
export function ledgerItem(r, walletKey) {
  const { id, type } = r;
  const flows = [];
  const add = (asset, direction, raw) => { if (amount(raw)) flows.push({ asset, direction, raw }); };
  const row = (category, kind, detail, status = r.status) =>
    ({ id, time: Number(r.time), category, type: kind, status, flows, detail });
  if (type === 'purchase') {
    const status = normalizeOrderStatus(r.status, r.payout_tx_hash);
    const paid = r.sender && addressKey(r.sender) === walletKey;
    if (paid) add('GRAM', 'out', r.value_nano);
    const delivered = r.payout_tx_hash && status === 'COMPLETED' && addressKey(r.a9_owner) === walletKey;
    // Legacy refund states identify the order. Only the matched, confirmed payout supplies a credit.
    const refunded = status === 'REFUNDED' && r.payout_tx_hash && r.inbound_tx_hash
      && amount(r.refund_nano) && addressKey(r.refund_owner) === walletKey;
    const receipts = new Map();
    if (paid && r.box_rows) {
      const spec = blindChestSpec(r.sku_id);
      for (const [raw, hash, recipient] of JSON.parse(r.box_rows)) {
        if (addressKey(recipient) !== walletKey || !spec?.blindRewards.some(item=>item.a9Raw===raw)) continue;
        receipts.set(hash, (receipts.get(hash) || 0n) + BigInt(raw));
      }
    }
    const boxReceipts = Array.from(receipts, ([txHash,raw]) => ({txHash,raw:String(raw)}));
    if (receipts.size) add('A9', 'in', String([...receipts.values()].reduce((a,b)=>a+b,0n)));
    else if (delivered) add('A9', 'in', r.a9_raw);
    if (refunded) add('GRAM', 'in', r.refund_nano);
    return row('chest', type, { orderId: r.order_id, sku: r.sku_id, deliveryStatus: r.delivery_status,
      cardCount: r.issued || null, ...(boxReceipts.length ? {boxReceipts} : {}),
      txHash: boxReceipts.length===1 ? boxReceipts[0].txHash : delivered || refunded ? r.payout_tx_hash : paid ? r.inbound_tx_hash : null }, status);
  }
  if (type === 'open') return row('chest', type, { tier: r.tier }, 'COMPLETED');
  if (type === 'stake') {
    if (r.status === 'VERIFIED' && r.card_verified && r.stake_tx_hash) add('A9', 'lock', r.total_face_raw);
    return row('round', type, { roundId: r.round_id, cardCount: r.card_count, txHash: r.stake_tx_hash });
  }
  if (type === 'buy' || type === 'sell') {
    const buyer = type === 'buy';
    let status = r.status;
    if (status === 'FILLED' && r.buy_tx_hash) {
      if (!buyer) add('A9', 'in', r.seller_net_a9_raw);
      else if (r.fee_tx_hash && amount(r.ask_a9_raw) && amount(r.seller_net_a9_raw) && amount(r.team_fee_a9_raw)
        && BigInt(r.ask_a9_raw) === BigInt(r.seller_net_a9_raw) + BigInt(r.team_fee_a9_raw)) add('A9', 'out', r.ask_a9_raw);
    }
    if (r.refunded) {
      const {paid:payments,returned} = JSON.parse(r.refunded);
      // Some old single-leg events stored neither side of the payment link.
      // Once present, each payment reference must match once, in any order.
      const hash = value => typeof value === 'string' ? normalizeTxHashKey(value) : '';
      const ids = new Set(payments.map(p=>hash(p?.txHash)));
      const legacy = payments.length === 1 && payments[0]?.txHash == null && returned[0]?.paymentTxHash == null;
      const receipts = new Set(returned.map(ref=>hash(ref.refundTxHash)));
      const matched = returned.every(ref=>ids.delete(hash(ref.paymentTxHash)));
      // Reject a broken pair as a whole. It cannot substantiate either side
      // of a refund, and a damaged entry must not break the rest of the page.
      if (payments.some(x => !amount(x?.amountRaw) || typeof x.destination !== 'string' || !x.destination.trim())
          || receipts.size !== payments.length || receipts.has('')
          || (!legacy && (!matched || ids.size || returned.some(ref=>!hash(ref.paymentTxHash)
            || receipts.has(hash(ref.paymentTxHash)))))) {
        return row('cards', type, { tier: r.tier, askRaw: r.ask_a9_raw, feeRaw: r.team_fee_a9_raw }, 'REVIEW');
      }
      const paid = payments.filter(x => buyer || addressKey(x.destination) === walletKey);
      if (paid.length) {
        const total = paid.reduce((n, x) => n + BigInt(x.amountRaw), 0n).toString();
        add('A9', buyer ? 'out' : 'in', total);
        add('A9', buyer ? 'in' : 'out', total);
        status = 'REFUNDED';
      }
    }
    return row('cards', type, { tier: r.tier, askRaw: r.ask_a9_raw, feeRaw: r.team_fee_a9_raw, txHash: r.buy_tx_hash }, status);
  }
  if (type === 'promo') {
    if (r.status === 'COMPLETED' && r.payout_tx_hash) add('A9', 'in', r.amount_raw);
    // The claim stores a minimum fee, never the actual GRAM received.
    return row('other', 'reward', { txHash: r.payout_tx_hash });
  }
  const eventType = type === 'reward' ? type : type === 'FUSE' ? 'fuse' : 'cap';
  let d = {};
  if (r.detail_json) {
    try { d = JSON.parse(r.detail_json) || {}; }
    catch { return row(type === 'reward' ? 'other' : 'cards', eventType, {}, 'REVIEW'); }
  }
  if (type === 'reward') {
    const count = r.event_type === 'WARMUP_REWARD_CONFIRMED'
      ? (r.status === 'COMPLETED' ? 1 : null) : d.cardIds?.length ?? d.count;
    return row('other', type, { tier: tier(d.tier), cardCount: positive(count) ? count : null });
  }
  const txHash = r.tx_hash;
  const count = r.required_count ?? d.requiredCount;
  if (r.status === 'COMPLETED' && txHash) add('A9', 'out', r.amount_raw || d.fusionFeeA9Raw || d.paidA9Raw);
  return row('cards', eventType, { tier: tier(r.tier || d.fromTier || d.tier),
    outputTier: tier(r.output_tier || d.toTier), cardCount: positive(count) ? count : null, txHash });
}

export function chainLedger(page, walletKey) {
  return { ...page, walletKey, items: page.items.map(({time, ...detail}) => ({
    id: `chain:${detail.txHash}:${detail.roundId}`, time, category: 'round',
    type: detail.refundRaw === undefined ? 'claim' : 'exit',
    // Emission is not a wallet receipt. Cashout may already be inside rewardRaw.
    status: 'SUBMITTED', flows: [], detail,
  })) };
}
