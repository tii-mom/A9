// All query fragments are constants. Keep money in SQLite INTEGER and return
// TEXT before D1 converts values to JavaScript numbers. SUM overflow aborts
// the whole snapshot. Never silently coerce bad money to zero or floating point.
const money = column => `(typeof(${column})='text' AND length(${column}) BETWEEN 1 AND 18
  AND ${column} NOT GLOB '*[^0-9]*' AND CAST(CAST(${column} AS INTEGER) AS TEXT)=${column})`;
const total = (expr, filter = '1') =>
  `CAST(COALESCE(SUM(CASE WHEN ${filter} THEN CAST(${expr} AS INTEGER) ELSE 0 END),0) AS TEXT)`;

// Only canonical workchain prefixes with 64 ASCII hex digits may be case folded.
// Friendly addresses must match a trusted alias byte for byte.
const payee = column => `(CASE
  WHEN length(${column})=48 THEN replace(replace(${column}, '+', '-'), '/', '_')
  WHEN ((length(${column})=66 AND substr(${column},1,2)='0:')
     OR (length(${column})=67 AND substr(${column},1,3)='-1:'))
    AND instr(${column},char(0))=0 AND substr(${column},-64) NOT GLOB '*[^0-9A-Fa-f]*'
  THEN lower(${column}) END COLLATE BINARY)`;
const samePayee = aliases => `(${payee('i.to_address')} IN (SELECT value FROM json_each(${aliases}))
  AND ${payee("json_extract(o.checkout_quote_json,'$.payTo')")} IN (SELECT value FROM json_each(${aliases})))`;

// A buyer can split one order across days, or open multiple orders together.
// Validate the whole opening before grouping it back into its parent orders.
// Each receipt contributes its principal and its fee exactly once.
const vaultProof = hasIds => `rules AS MATERIALIZED (
  SELECT json_extract(value,'$.sku') sku, json_extract(value,'$.price') price,
    json_extract(value,'$.base') base, json_extract(value,'$.awards') awards FROM json_each(?8)
), opens AS MATERIALIZED (
  SELECT z.opening_id, z.delivered_at, z.recipient_tx_hash,
    COALESCE(p.status='CONFIRMED' AND p.payout_id='a9:'||z.opening_id AND p.ambiguous=0
      AND p.last_error IS NULL AND p.inbound_tx_hash IS NULL AND p.recipient=z.wallet_key
      AND p.amount=CAST(SUM(CAST(x.a9_raw AS INTEGER)) AS TEXT)
      AND z.network=?3 AND z.delivered_at BETWEEN z.created_at AND ?2
      AND length(trim(z.recipient_tx_hash))>=43 AND length(trim(p.tx_hash))>=43
      AND p.tx_hash<>z.recipient_tx_hash AND COUNT(*)=json_array_length(z.items_json)
      AND MIN(COALESCE(o.wallet_key=z.wallet_key AND o.tg_user_id=z.account_id
        AND o.status IN ('BOX_STORED','COMPLETED') AND o.bonus_rolled=1
        AND json_extract(o.checkout_quote_json,'$.network')=z.network
        AND o.inbound_tx_hash NOT IN (z.recipient_tx_hash,p.tx_hash)
        AND EXISTS (SELECT 1 FROM json_each(r.awards) award
          WHERE x.a9_raw=json_extract(award.value,'$.a9Raw')
            AND json_extract(award.value,'$.rewardId') IS ${hasIds?'x.reward_id':'NULL'})
        AND EXISTS(SELECT 1 FROM json_each(z.items_json) j
          WHERE json_extract(j.value,'$.orderId')=x.order_id AND json_extract(j.value,'$.number')=x.box_no),0)),0) ok
  FROM presale_box_openings z JOIN presale_box_items x USING(opening_id)
  LEFT JOIN presale_orders o ON o.order_id=x.order_id
  LEFT JOIN rules r ON r.sku=o.sku_id
  LEFT JOIN presale_payouts p ON p.order_id=z.opening_id AND p.kind='A9'
  GROUP BY z.opening_id
), batches AS MATERIALIZED (
  SELECT x.order_id, COUNT(*) quantity, MAX(b.delivered_at) settled,
    MIN(COALESCE(b.ok,0)) AND MIN(x.box_no)=1 AND MAX(x.box_no)=COUNT(*)
    AND MAX(b.delivered_at) FILTER(WHERE b.recipient_tx_hash=o.payout_tx_hash)=MAX(b.delivered_at)
    AND o.ton_nano=CAST(r.price*COUNT(*) AS TEXT) AND o.a9_amount_raw=CAST(r.base*COUNT(*) AS TEXT)
    AND o.bonus_a9_raw=CAST(SUM(CAST(x.a9_raw AS INTEGER))-o.a9_amount_raw AS TEXT) ok
  FROM presale_box_items x JOIN presale_orders o USING(order_id)
  LEFT JOIN opens b USING(opening_id)
  LEFT JOIN rules r ON r.sku=o.sku_id
  WHERE o.status='COMPLETED' GROUP BY x.order_id
), `;

const quantity = "json_extract(o.checkout_quote_json,'$.quantity')";
const vaultPaid = `b.ok AND b.quantity BETWEEN 1 AND 10 AND b.quantity=${quantity}
      AND json_type(o.checkout_quote_json,'$.quantity')='integer'
      AND json_extract(o.checkout_quote_json,'$.chestRewardVersion')='blind-box-v3'
      AND json_extract(o.checkout_quote_json,'$.deliveryFeeNano')='60000000'
      AND json_extract(o.checkout_quote_json,'$.baseA9Raw')=o.a9_amount_raw
      AND i.anomaly_status IS NULL AND i.refund_to IS NULL AND p.order_id IS NULL
      AND b.settled BETWEEN i.created_at AND ?2`;
const legacyPaid = `json_type(o.checkout_quote_json,'$.quantity') IS NULL
      AND p.status='CONFIRMED' AND p.ambiguous=0 AND length(trim(p.tx_hash))>0 AND length(trim(o.payout_tx_hash))>0
      AND p.inbound_tx_hash=i.tx_hash AND p.updated_at BETWEEN i.created_at AND ?2`;

// The sender's payout hash and the buyer's receipt hash are distinct.
// Use the confirmed payout time, not the mutable order.updated_at.
const sales = (vault,hasIds) => `WITH ${vault ? vaultProof(hasIds) : ''}receipts AS MATERIALIZED (
  SELECT o.sku_id sku, o.wallet_key buyer,
    ${vault ? 'COALESCE(b.settled,p.updated_at)' : 'p.updated_at'} settled, i.value_nano gross,
    COALESCE(${quantity},1) quantity,
    o.ton_nano principal, r.amount returned,
    COALESCE((
      o.sku_id IN (SELECT value FROM json_each(?1)) AND length(o.wallet_key)>0
      AND i.decision='CONFIRM' AND i.order_id=o.order_id AND i.memo=o.memo AND o.memo=('buy:' || o.order_id)
      AND (${samePayee('?6')} OR ${samePayee('?7')})
      AND i.created_at>0 AND ((${legacyPaid})${vault ? ' OR ('+vaultPaid+')' : ''})
      AND (o.refund_ton_nano='0' OR o.refund_ton_nano=r.amount)
      AND ${money('i.value_nano')} AND ${money('o.ton_nano')} AND o.ton_nano!='0'
      AND json_extract(o.checkout_quote_json,'$.network')=?3
      AND json_extract(o.checkout_quote_json,'$.orderId')=o.order_id
      AND json_extract(o.checkout_quote_json,'$.memo')=o.memo
      AND json_extract(o.checkout_quote_json,'$.walletKey')=o.wallet_key
      AND json_extract(o.checkout_quote_json,'$.skuId')=o.sku_id
      AND json_extract(o.checkout_quote_json,'$.principalNano')=o.ton_nano
      AND json_extract(o.checkout_quote_json,'$.payTonNano')=i.value_nano
      AND ${money("json_extract(o.checkout_quote_json,'$.deliveryFeeNano')")}
      AND CAST(o.ton_nano AS INTEGER)+CAST(json_extract(o.checkout_quote_json,'$.deliveryFeeNano') AS INTEGER)
        =CAST(i.value_nano AS INTEGER)
    ),0) valid
  FROM presale_orders o
  LEFT JOIN presale_inbound_txs i ON i.tx_hash=o.inbound_tx_hash
  LEFT JOIN presale_payouts p ON p.order_id=o.order_id AND p.kind='A9'
  LEFT JOIN presale_payouts r ON r.inbound_tx_hash=i.tx_hash AND r.kind='REFUND'
  ${vault ? 'LEFT JOIN batches b ON b.order_id=o.order_id' : ''}
  WHERE o.status='COMPLETED'
), buyers AS (
  SELECT buyer, MIN(settled) first_at, MAX(settled) last_at
  FROM receipts WHERE valid AND settled<?5 GROUP BY buyer
)
SELECT 'tier' kind, CASE WHEN valid THEN sku END sku,
  CASE WHEN settled<?4 THEN 0 WHEN settled<?5 THEN 1 ELSE 2 END period,
  SUM(CASE WHEN valid THEN quantity ELSE 1 END) n, ${total('gross','valid')} gross, ${total('principal','valid')} principal,
  ${total('MIN(CAST(returned AS INTEGER),CAST(principal AS INTEGER))','valid AND returned IS NOT NULL')} returned,
  NULL day_buyers,NULL first_today,NULL converted_today,NULL converted_total
FROM receipts GROUP BY 2,3
UNION ALL
SELECT 'buyers',NULL,NULL,COUNT(*),NULL,NULL,NULL,COUNT(*) FILTER(WHERE last_at>=?4),
  COUNT(*) FILTER(WHERE first_at>=?4),
  COUNT(*) FILTER(WHERE b.bound_at>=?4 AND b.bound_at<=first_at),
  COUNT(*) FILTER(WHERE b.bound_at<=first_at)
FROM buyers LEFT JOIN wallet_bindings b ON b.wallet_key=buyer`;

// Group by first attribution, before applying the reporting period. Most
// sessions already store raw keys. Only legacy friendly spellings need a
// checksum-verified dictionary from the Worker. Never expose it in reports.
const growth = `WITH forms AS MATERIALIZED (
  SELECT json_extract(value, '$[0]') spelling, json_extract(value, '$[1]') canonical FROM json_each(?3)
), subjects AS MATERIALIZED (
  SELECT r.subject_key original, r.bound_at,
    COALESCE(CASE WHEN length(r.subject_key) IN (66,67)
      THEN ${payee('r.subject_key')} END, r.subject_key) subject
  FROM referrals r WHERE r.bound_at<?2 AND length(r.subject_key)<>48
  UNION ALL
  SELECT r.subject_key, r.bound_at, f.canonical FROM forms f
  CROSS JOIN referrals r ON r.subject_key=f.spelling WHERE r.bound_at<?2
), links AS MATERIALIZED (
  SELECT s.subject, MIN(s.bound_at) bound_at, EXISTS(SELECT 1 FROM wallet_bindings w
    WHERE (w.wallet_key=s.subject OR w.tg_user_id=s.subject) AND w.bound_at<?2) linked
  FROM subjects s GROUP BY s.subject
), bindings AS MATERIALIZED (
  SELECT b.bound_at,(b.wallet_key IN (SELECT subject FROM links)
    OR b.tg_user_id IN (SELECT subject FROM links)) invited
  FROM wallet_bindings b WHERE b.bound_at<?2
), attribution AS (
  SELECT COUNT(*) invites,COUNT(*) FILTER(WHERE bound_at>=?1) newInvites,
    COUNT(*) FILTER(WHERE linked) linkedInvites,COUNT(*) FILTER(WHERE linked AND bound_at>=?1) newLinked
  FROM links
), activity AS (
  SELECT COUNT(DISTINCT team_id) teams,COUNT(DISTINCT team_id) FILTER(WHERE joined_at>=?1) newTeams
  FROM team_members WHERE joined_at<?2
)
SELECT (SELECT json_group_array(subject_key) FROM referrals
          WHERE bound_at<?2 AND length(subject_key)=48 AND subject_key NOT IN (SELECT spelling FROM forms)) missing,
  COUNT(*) users,COUNT(*) FILTER(WHERE bound_at>=?1) newUsers,
  COUNT(*) FILTER(WHERE invited) invitedUsers,COUNT(*) FILTER(WHERE invited AND bound_at>=?1) newInvited,
  (SELECT invites FROM attribution) invites,(SELECT newInvites FROM attribution) newInvites,
  (SELECT linkedInvites FROM attribution) linkedInvites,(SELECT newLinked FROM attribution) newLinked,
  (SELECT teams FROM activity) teams,(SELECT newTeams FROM activity) newTeams
FROM bindings`;

// A parent stays BOX_STORED while any part of its order is outstanding.
// Even a single ambiguous opening has to surface under that parent.
const vaultFault = `o.status='BOX_STORED' AND (
  json_type(o.checkout_quote_json,'$.quantity') IS NOT 'integer' OR ${quantity} NOT BETWEEN 1 AND 10
  OR o.bonus_rolled IS NOT 1 OR o.payout_tx_hash IS NOT NULL
  OR (SELECT COUNT(*) FROM presale_box_items WHERE order_id=o.order_id) IS NOT ${quantity}
  OR EXISTS (SELECT 1 FROM presale_box_items x
    LEFT JOIN presale_box_openings b USING(opening_id)
    LEFT JOIN presale_payouts p ON p.order_id=b.opening_id AND p.kind='A9'
    WHERE x.order_id=o.order_id AND x.opening_id IS NOT NULL
      AND (b.wallet_key IS NOT o.wallet_key OR b.account_id IS NOT o.tg_user_id
        OR b.network IS NOT json_extract(o.checkout_quote_json,'$.network')
        OR p.recipient IS NOT o.wallet_key OR p.ambiguous IS NOT 0
        OR p.status NOT IN ('PENDING','BROADCASTING','RETRY','SENT','CONFIRMED')
        OR (p.status='CONFIRMED')<>(b.recipient_tx_hash IS NOT NULL))))`;
const openOrders = vault => `WITH open AS (
  SELECT o.status, o.created_at, o.inbound_tx_hash,
    ${vault ? vaultFault : '0'} vaultFault,
    o.status IN ('PAYMENT_EXCEPTION','PAYOUT_RETRY','NEEDS_REVIEW','PAYOUT_NEEDS_REVIEW') exception,
    json_extract(o.checkout_quote_json,'$.payTonNano') quote,
    i.value_nano received, i.decision, i.order_id=o.order_id linked,
    o.status IN ('PENDING_PAYMENT','PENDING_TON') AND (o.expires_at=0 OR o.expires_at>=?1) unpaid,
    o.status IN ('PAYMENT_CONFIRMED','BOX_STORED','PAYOUT_PENDING','PAYOUT_SENT','PAYOUT_RETRY','PAID_A9','NEEDS_REVIEW')
      AND i.decision='CONFIRM' locked,
    o.refund_ton_nano expectedRefund,r.amount refund
  FROM presale_orders o LEFT JOIN presale_inbound_txs i ON i.tx_hash=o.inbound_tx_hash
  LEFT JOIN presale_payouts r ON r.kind='REFUND' AND r.inbound_tx_hash=o.inbound_tx_hash
  WHERE o.status IN ('PENDING_PAYMENT','PENDING_TON','PAYMENT_CONFIRMED','BOX_STORED','PAYOUT_PENDING','PAYOUT_SENT',
    'PAYOUT_RETRY','PAID_A9','NEEDS_REVIEW','PAYOUT_NEEDS_REVIEW','PAYMENT_EXCEPTION','REFUND_PENDING','REFUND_SENT')
)
SELECT (SELECT COUNT(*) FROM sqlite_master
    WHERE type='table' AND name IN ('presale_box_items','presale_box_openings')) vaultTables,
  EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='lock_box_reward_id') hasIds,
  COUNT(*) FILTER(WHERE status='BOX_STORED') storedOrders,
  ${vault ? `(SELECT COUNT(*) FROM presale_box_items WHERE opening_id IS NULL) sealedBoxes,
    (SELECT COUNT(*) FROM presale_box_items WHERE opening_id IS NOT NULL AND cards_delivered_at IS NULL) pendingBoxes,` : ''}
  COUNT(*) FILTER(WHERE unpaid) unpaidOrders, ${total('quote','unpaid')} unpaidQuoteNano,
  COUNT(*) FILTER(WHERE locked) lockedOrders, ${total('received','locked')} lockedNano,
  COUNT(*) FILTER(WHERE exception OR vaultFault) exceptions,
  COUNT(*) FILTER(WHERE (exception OR vaultFault) AND created_at>=?2 AND created_at<?3) dayExceptions,
  COUNT(*) FILTER(WHERE (exception OR vaultFault) AND created_at<?3) totalExceptions,
  COUNT(*) FILTER(WHERE vaultFault OR (unpaid AND (inbound_tx_hash IS NOT NULL OR NOT ${money('quote')}))
    OR (locked AND (linked IS NOT 1 OR NOT ${money('received')} OR quote IS NOT received))
    OR (status IN ('PAYMENT_CONFIRMED','BOX_STORED','PAYOUT_PENDING','PAYOUT_SENT','PAYOUT_RETRY','PAID_A9') AND locked IS NOT 1)
    OR (status IN ('REFUND_PENDING','REFUND_SENT') AND (refund IS NULL OR expectedRefund!=refund))) issues
FROM open`;

const inbound = `WITH flows AS (
  SELECT value_nano,decision,anomaly_status,
    decision='OTHER_FLOW' AND reason='authorized_internal_topup'
      AND memo GLOB 'A9:TOPUP:????????:???'
      AND substr(memo,10,8) NOT GLOB '*[^0-9]*' AND substr(memo,19,3) NOT GLOB '*[^0-9]*' topup,
    decision='ANOMALY' AND COALESCE(anomaly_status,'OPEN')='OPEN' unmatched,
    CASE WHEN decision='REFUND' OR anomaly_status='REFUND_QUEUED' THEN
      NOT EXISTS(SELECT 1 FROM presale_payouts p WHERE p.kind='REFUND' AND p.inbound_tx_hash=i.tx_hash)
    END missingRefund,
    CASE WHEN decision='CONFIRM' THEN
      NOT EXISTS(SELECT 1 FROM presale_orders o WHERE o.inbound_tx_hash=i.tx_hash AND o.order_id=i.order_id
        AND o.status IN ('COMPLETED','PAYMENT_CONFIRMED','BOX_STORED','PAYOUT_PENDING','PAYOUT_SENT','PAYOUT_RETRY','PAID_A9','NEEDS_REVIEW'))
    END orphanPayment
  FROM presale_inbound_txs i
)
SELECT ${total('value_nano','topup')} internalTopupNano, ${total('value_nano','unmatched')} unmatchedNano,
  COUNT(*) FILTER(WHERE unmatched) unmatchedPayments,
  COUNT(*) FILTER(WHERE missingRefund OR orphanPayment OR ((topup OR unmatched) AND NOT ${money('value_nano')})) issues
FROM flows`;

// Ambiguous or missing receipts remain liabilities until reconciled.
const finalRefund = "(p.status='CONFIRMED' AND p.ambiguous=0 AND length(trim(COALESCE(p.tx_hash,'')))>0)";
const refunds = `SELECT ${total('p.amount','NOT ' + finalRefund)} pendingRefundNano,
  ${total('p.amount',finalRefund)} paidRefundNano,
  COUNT(*) FILTER(WHERE NOT ${finalRefund}) pendingCount,
  COUNT(*) FILTER(WHERE NOT ${money('p.amount')} OR NOT ${money('i.value_nano')}
    OR CAST(p.amount AS INTEGER)>CAST(i.value_nano AS INTEGER)
    OR (p.status='CONFIRMED' AND NOT ${finalRefund})
    OR (p.order_id IS NOT NULL AND p.order_id IS NOT i.order_id)
    OR i.decision NOT IN ('REFUND','CONFIRM','ANOMALY')
    OR (i.decision='ANOMALY' AND i.anomaly_status IS NOT 'REFUND_QUEUED')
    OR (p.status!='CONFIRMED' AND p.status NOT IN ('PENDING','RETRY','SENT','BROADCASTING','NEEDS_REVIEW'))) issues
FROM presale_payouts p LEFT JOIN presale_inbound_txs i ON i.tx_hash=p.inbound_tx_hash
WHERE p.kind='REFUND'`;

const heartbeats = `SELECT role,network,last_seen_at,meta_json FROM runner_heartbeats
  WHERE role='payout_daemon' AND network=? AND last_seen_at>=? ORDER BY last_seen_at DESC LIMIT 21`;

export function opsQueries({ skus, network, nowSec, start, end, maxAgeSec, saleAddresses, hotAddresses, vaultRules, hasIds }) {
  return [
    [sales(vaultRules,hasIds), JSON.stringify(skus), nowSec, network, start, end, JSON.stringify(saleAddresses),
      JSON.stringify(hotAddresses), ...(vaultRules ? [vaultRules] : [])],
    [growth, start, end, '[]'], [openOrders(vaultRules), nowSec, start, end], [inbound], [refunds],
    [heartbeats, network, nowSec - maxAgeSec],
  ];
}
