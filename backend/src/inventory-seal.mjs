// Durable draw before payout preparation. A lost response or runner restart
// always retrieves the winner of the unique insert. Nothing is returned to UI.
export const readDraw=`SELECT body FROM inv_seals WHERE order_id=? AND sku=?`;
export const pinDraw=`INSERT INTO inv_seals(order_id,sku,body) SELECT o.order_id,o.sku_id,?
 FROM presale_orders o JOIN p0_orders s USING(order_id) WHERE o.order_id=? AND o.sku_id=?
 AND o.status='PAYMENT_CONFIRMED' AND o.bonus_rolled=0 AND o.inbound_tx_hash IS NOT NULL
 AND s.released=0 ON CONFLICT(order_id) DO NOTHING`;

// A concurrent draw changes the total. A losing writer must re-read the urn.
export const pinPoolDraw=pinDraw.replace('ON CONFLICT',
 'AND (SELECT sum(remaining) FROM f40_stock WHERE sku=o.sku_id)=? ON CONFLICT');
