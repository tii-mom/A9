// Shared verbatim with the private bridge. Changes also change its allowlist.
// Never build these queries using caller-supplied identifiers or fragments.
const committed = 'EXISTS (SELECT 1 FROM chain_scan_cursors WHERE wallet_address=? AND last_lt=? AND last_hash=?)';
export const directRunnerStatements = Object.freeze({
  // The bridge compares this probe byte-for-byte. Re-pin only after reviewing all five templates.
  capability: `SELECT COUNT(*) AS n /* 08aa2f359e5a53c46fbf75fd9d24aace7863fa8e65271b585deed3863067ab89 */ FROM sqlite_master WHERE type='table' AND name IN
    ('direct_authorizations','direct_receipts','direct_refunds','direct_scan_proofs','direct_closures')`,
  receipt: `INSERT INTO direct_receipts
        (order_id,inbound,debit,credit,message,query_id,recipient,amount,quote)
        SELECT o.order_id,o.inbound_tx_hash,p.tx_hash,o.payout_tx_hash,?,?,p.recipient,p.amount,o.checkout_quote_json
        FROM presale_orders o JOIN presale_payouts p ON p.order_id=o.order_id
        WHERE changes()=1 AND o.order_id=? AND o.status='COMPLETED' AND o.checkout_quote_json IS NOT NULL
          AND p.payout_id=? AND p.status='CONFIRMED' AND p.tx_hash=? AND o.payout_tx_hash=?
          AND p.inbound_tx_hash=o.inbound_tx_hash`,
  refund: `INSERT INTO direct_refunds(order_id,inbound,credit,amount,recipient)
          SELECT p.order_id,p.inbound_tx_hash,p.tx_hash,p.amount,p.recipient FROM presale_payouts p
          JOIN presale_orders o ON o.order_id=p.order_id
          WHERE p.payout_id=? AND p.status='CONFIRMED' AND p.tx_hash=? AND p.updated_at=?
            AND o.status='REFUNDED' AND o.payout_tx_hash=p.tx_hash AND o.inbound_tx_hash=p.inbound_tx_hash
          ON CONFLICT(order_id) DO NOTHING`,
  previous: `SELECT since_sec,through_sec,block_no FROM direct_scan_proofs
        WHERE address=? AND lt=? AND hash=?`,
  scan: `INSERT INTO direct_scan_proofs(address,lt,hash,since_sec,through_sec,block_no,prior_lt,prior_hash)
        SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM chain_scan_cursors WHERE wallet_address=? AND last_lt=? AND last_hash=?)
        AND NOT EXISTS (SELECT 1 FROM chain_scan_cursors WHERE wallet_address LIKE 'v2-gap:%')
        ON CONFLICT DO NOTHING`,
  close: `INSERT INTO direct_closures(order_id,quote,state,through_sec,witnesses)
      SELECT order_id,checkout_quote_json,status,?,? FROM presale_orders
      WHERE status IN ('EXPIRED','CANCELLED','REFUNDED') AND expires_at>0 AND expires_at<? AND created_at>?
       AND json_valid(checkout_quote_json) AND json_extract(checkout_quote_json,'$.payTo') IN (?,?)
       AND ${committed} AND ${committed}
       AND NOT EXISTS (SELECT 1 FROM chain_scan_cursors WHERE wallet_address LIKE 'v2-gap:%')
       AND NOT EXISTS (SELECT 1 FROM direct_closures x WHERE x.order_id=presale_orders.order_id AND x.state=presale_orders.status)
       LIMIT 50 ON CONFLICT(order_id) DO UPDATE SET state=excluded.state,through_sec=excluded.through_sec,
         witnesses=excluded.witnesses WHERE excluded.through_sec>direct_closures.through_sec`,
});
