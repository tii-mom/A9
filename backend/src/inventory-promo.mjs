// Existing direct promo jobs only. No permission to create a new channel.
// Reserved campaigns and bound cards must use their own original entitlement.
export const directPromos=Object.freeze(['FREE_CHEST','CAPTAIN_FOUNDING','WARMUP_CHEST','STAKE_REFERRAL','ROUND_AIRDROP']);
export const selectPromoLot=`INSERT INTO inv_promos(channel,ref,round,at)
 SELECT channel,source_ref,coalesce(?,(SELECT max(round_id) FROM rounds_cache),1),?
 FROM quest_card_promo_jobs WHERE channel=? AND source_ref=? AND status='COMPLETED'`;
export const promoGuard=`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
 VALUES(?,NULL,CASE WHEN changes()=1 THEN 'PROMO_LOT' ELSE NULL END,NULL,?,?)`;
