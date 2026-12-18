-- Reconcile batch 1 after the bound-card pool mapping changed.
UPDATE quest_card_batch_caps SET minted_count = (
 SELECT COUNT(*) FROM quest_cards c WHERE c.source_kind <> 'FUSION'
 AND (CASE WHEN c.tradable=1 THEN c.tier || '_TRADABLE'
           WHEN c.tier='T1' AND c.source_kind='NEWBIE_FREE' THEN 'T1_NEWBIE_BOUND'
           ELSE NULL END)=pool_key
) WHERE batch_id = 'batch_1';
