-- 0037: 金库交互记录中心热点查询索引（消除 chest_assists / used_tx_hashes / paid_intents / events 全表扫描）
CREATE INDEX IF NOT EXISTS idx_chest_assists_helper_time
  ON chest_assists(helper_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_used_tx_ref_purpose
  ON quest_card_used_tx_hashes(ref_id, purpose, created_at);

CREATE INDEX IF NOT EXISTS idx_quest_card_paid_intents_output_kind
  ON quest_card_paid_intents(output_card_id, kind);

CREATE INDEX IF NOT EXISTS idx_quest_card_events_actor_type_time
  ON quest_card_events(actor_user_id, event_type, created_at DESC);
