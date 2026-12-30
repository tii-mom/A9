// Only a D1-compatible database passed by the host. No login, deployment or wallet.
import {checkStandaloneD1,DIRECT_MIGRATION,DIRECT_REALM_MIGRATION} from '../../src/v175/database.mjs'
import {upgrade} from '../drafts/direct-upgrade.mjs'
import {migrateClosed} from './migrate.mjs'
import {releaseName} from './compile.mjs'
const checkClosed=`SELECT NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>=unixepoch())
 AND NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE lease_until>=unixepoch())
 AND EXISTS(SELECT 1 FROM direct_control WHERE id=1 AND enabled=0)
 AND NOT EXISTS(SELECT 1 FROM runner_heartbeats WHERE network<>'mainnet')
 AND NOT EXISTS(SELECT 1 FROM presale_orders WHERE json_extract(checkout_quote_json,'$.network') IS NOT 'mainnet') AS stopped`
export const checkOld=`SELECT NOT EXISTS(
 SELECT 1 FROM presale_orders o
 LEFT JOIN presale_order_reservations x USING(order_id) LEFT JOIN presale_gram_reservations g USING(order_id)
 WHERE o.sku_id NOT GLOB 'chest_v3_*' AND (
 o.status NOT IN ('EXPIRED','COMPLETED') OR o.last_error IS NOT NULL OR x.base_a9_raw IS NOT o.a9_amount_raw
 OR (o.status='EXPIRED' AND (x.status IS NOT 'RELEASED' OR g.status IS NOT 'RELEASED'
  OR o.inbound_tx_hash IS NOT NULL OR EXISTS(SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id)))
 OR (o.status='COMPLETED' AND (g.status IS NOT 'FULFILLED' OR NOT EXISTS(
  SELECT 1 FROM presale_inbound_txs i JOIN presale_payouts p USING(order_id) JOIN direct_receipts r USING(order_id)
  WHERE i.order_id=o.order_id AND i.tx_hash=o.inbound_tx_hash AND i.decision='CONFIRM' AND i.memo=o.memo
   AND i.value_nano=json_extract(o.checkout_quote_json,'$.payTonNano')
   AND p.inbound_tx_hash=i.tx_hash AND p.kind='A9' AND p.status='CONFIRMED' AND p.ambiguous=0 AND p.last_error IS NULL
   AND p.amount=r.amount AND p.recipient=o.wallet_key AND r.recipient=p.recipient AND r.quote=o.checkout_quote_json
   AND r.query_id=p.query_id AND r.inbound=i.tx_hash AND r.debit=p.tx_hash AND r.credit=o.payout_tx_hash)
 OR NOT EXISTS(SELECT 1 FROM direct_fixed_rewards f WHERE f.sku=o.sku_id)
 OR EXISTS(SELECT 1 FROM direct_fixed_rewards f WHERE f.sku=o.sku_id AND f.qty<>(
   SELECT count(DISTINCT c.card_id) FROM quest_card_chest_drop_plans d JOIN quest_cards c ON d.card_id=c.card_id
   WHERE d.order_id=o.order_id AND d.status='MINTED' AND d.tier=f.tier AND c.tier=f.tier AND c.source_kind='CHEST'))
 OR EXISTS(SELECT 1 FROM quest_card_chest_drop_plans d WHERE d.order_id=o.order_id AND NOT EXISTS(
    SELECT 1 FROM direct_fixed_rewards f WHERE f.sku=o.sku_id AND f.tier=d.tier))))))
 AS clean`
export async function upgradeOperating(db){
 const last=async()=> (await db.prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1').first()).name
 const v=await last()
 if(v===releaseName)return migrateClosed(db,'mainnet')
 if(![DIRECT_MIGRATION,DIRECT_REALM_MIGRATION].includes(v)||(await checkStandaloneD1(db)).length)throw Error('WRONG_BASE')
 const check=async()=>{
  if(!(await db.prepare(checkClosed).first()).stopped)throw Error('NOT_STOPPED')
  if(!(await db.prepare(checkOld).first()).clean)throw Error('OLD_ORDER_REVIEW')
 }
 await check()
 if(v===DIRECT_MIGRATION)await upgrade(db)
 await check()
 return migrateClosed(db,'mainnet')
}
