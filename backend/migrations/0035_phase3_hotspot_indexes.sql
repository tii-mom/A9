-- Migration 0035: 第三阶段全量 SQL 执行计划普查补齐的高频热点索引
-- 目标：消除 11 处大表全表扫描（SCAN）与市场首页最近成交临时排序（TEMP B-TREE），
-- 同时为 BOOST 膨胀箱无截断补建与预热漏斗已完成钱包覆盖扫描提供专用部分索引。

-- 1. 出账队列：listOpenPayouts(PENDING/BROADCASTING/RETRY/SENT ORDER BY created_at ASC LIMIT ?)
CREATE INDEX IF NOT EXISTS idx_presale_payouts_open_created
  ON presale_payouts(created_at ASC)
  WHERE status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT');

-- 2. 商城订单：全局 BOOST 膨胀箱待补建子集 + 已完成订单去重钱包覆盖索引
CREATE INDEX IF NOT EXISTS idx_presale_orders_completed_boost_unrolled
  ON presale_orders(created_at ASC)
  WHERE status = 'COMPLETED' AND open_mode = 'BOOST' AND bonus_rolled = 0;

CREATE INDEX IF NOT EXISTS idx_presale_orders_completed_wallet
  ON presale_orders(wallet_key)
  WHERE status = 'COMPLETED' AND wallet_key IS NOT NULL;

-- 3. 商城返佣任务表：listCredits(status)
CREATE INDEX IF NOT EXISTS idx_presale_referral_credits_status_created
  ON presale_referral_credits(status, created_at ASC);

-- 4. 战队成员与战队群绑定：消除 3 处 team_members 全表扫描与 2 处 team_groups 全表扫描
CREATE INDEX IF NOT EXISTS idx_team_members_team_joined
  ON team_members(team_id, joined_at, wallet_address);

CREATE INDEX IF NOT EXISTS idx_team_groups_bound_chat
  ON team_groups(tg_chat_id, team_id)
  WHERE bind_status = 'bound';

CREATE INDEX IF NOT EXISTS idx_team_groups_bound_created
  ON team_groups(created_at ASC)
  WHERE bind_status = 'bound' AND tg_chat_id IS NOT NULL AND tg_chat_id != '';

-- 5. Telegram 播报待投递队列（复用 api_idempotency_keys）：消除 tg_delivery 定时扫描与更新全表扫
CREATE INDEX IF NOT EXISTS idx_api_idempotency_tg_delivery_pending
  ON api_idempotency_keys(idempotency_key, created_at)
  WHERE scope = 'tg_delivery' AND status_code = 0;

-- 6. 冲关卡过期付费意向巡检：reconcileExpiredPaidIntents
CREATE INDEX IF NOT EXISTS idx_quest_card_paid_intents_open_expiry
  ON quest_card_paid_intents(expires_at, last_check_at, intent_id)
  WHERE output_card_id IS NULL AND cancelled_at IS NULL;

-- 7. 钱包改绑冷却冲突检测：仅索引少量存在待生效改绑的行
CREATE INDEX IF NOT EXISTS idx_wallet_bindings_pending_key
  ON wallet_bindings(pending_wallet_key, pending_effective_at)
  WHERE pending_wallet_key IS NOT NULL;

-- 8. 市场首页最近 120 笔成交与跨档历史成交（含前导 status 列以在 ANALYZE 后稳定胜过旧单列 status 索引）
CREATE INDEX IF NOT EXISTS idx_quest_card_listings_filled_recent
  ON quest_card_listings(status, updated_at DESC, listing_id DESC)
  WHERE status = 'FILLED';

-- 9. 市场首页全档 OPEN 精确价格排序（含前导 status 列以在 ANALYZE 后消除 15,000 行 TEMP B-TREE）
CREATE INDEX IF NOT EXISTS idx_quest_card_listings_open_exact_price_v2
  ON quest_card_listings(status, LENGTH(ask_a9_raw), ask_a9_raw, created_at, listing_id)
  WHERE status = 'OPEN';
