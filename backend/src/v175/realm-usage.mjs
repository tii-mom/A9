// Exact 0013 definition for verifying the unchanged prefix of an upgraded ledger.
export const previousUsage=`CREATE VIEW p0_usage AS
 SELECT base*quantity AS principal,risk*quantity AS bonus,quantity AS units,cards FROM p0_orders WHERE released=0
 UNION ALL SELECT 0,json_extract(actual,'$.bonus')-o.risk,-1,o.cards FROM p0_opened x JOIN p0_orders o USING(order_id) WHERE released=0
 UNION ALL SELECT 0,0,1,json_extract(actual,'$.cards') FROM p0_opened x JOIN p0_orders o USING(order_id) WHERE released=0`;

// An intent holds every possible award. The settlement batch already fixes
// all draws, reduces the physical card holds and returns unused promo budget.
// Count this exact set once, regardless of opening, transfer or mint progress.
// An incomplete or inconsistent settlement retains the maximum. Never match
// by amount alone: the equal-value rows can have different T5 entitlements.
export const sealedUsage=`CREATE VIEW p0_usage AS
 WITH draws AS (
   SELECT s.order_id,i.box_no,i.a9_raw,
     json_extract(s.awards,'$."'||i.a9_raw||'-'||coalesce(i.reward_id,0)||'"') AS award
   FROM p0_orders s JOIN presale_box_items i USING(order_id) WHERE s.released=0
 ), settled AS (
   SELECT s.order_id FROM p0_orders s
   JOIN presale_orders o USING(order_id)
   JOIN presale_order_reservations r USING(order_id)
   JOIN draws d USING(order_id)
   WHERE s.released=0 AND o.status IN ('BOX_STORED','COMPLETED') AND o.bonus_rolled=1
     AND r.status='COMPLETED' AND r.bonus_status='SETTLED' AND r.sku_id=o.sku_id
     AND r.settled_bonus_raw=o.bonus_a9_raw AND r.base_a9_raw=CAST(s.base*s.quantity*1000000000 AS TEXT)
     AND s.quantity=json_extract(o.checkout_quote_json,'$.quantity')
   GROUP BY s.order_id
   HAVING count(*)=s.quantity AND min(d.box_no)=1 AND max(d.box_no)=s.quantity
     AND count(CASE WHEN json_array_length(d.award,'$.cards')=6
       AND json_extract(d.award,'$.bonus') BETWEEN 0 AND s.risk
       AND d.a9_raw=CAST((s.base+json_extract(d.award,'$.bonus'))*1000000000 AS TEXT) THEN 1 END)=s.quantity
     AND sum(CAST(d.a9_raw AS INTEGER))=CAST(r.base_a9_raw AS INTEGER)+CAST(r.settled_bonus_raw AS INTEGER)
 )
 SELECT s.base*s.quantity AS principal,s.risk*s.quantity AS bonus,s.quantity AS units,s.cards
 FROM p0_orders s LEFT JOIN settled t USING(order_id) WHERE s.released=0 AND t.order_id IS NULL
 UNION ALL
 SELECT s.base,json_extract(d.award,'$.bonus'),1,json_extract(d.award,'$.cards')
 FROM settled t JOIN p0_orders s USING(order_id) JOIN draws d USING(order_id)`;
