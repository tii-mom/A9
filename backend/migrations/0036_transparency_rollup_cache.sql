-- Migration 0036: 冲关卡发行公示覆盖索引与强一致版本化快照缓存
-- 目标：
-- 1. 通过覆盖索引 idx_quest_cards_transparency_cover 消除十万至百万张卡时的随机回表与 TEMP B-TREE；
-- 2. 通过单行版本化状态表 quest_card_transparency_state 与极简触发器，使未变动期间公网读取降至 O(1) 毫秒级，
--    同时任意发卡、销毁、过户、配额变更或链上存证写入均原子递增 ledger_seq，确保 100% 强一致零脏读。

CREATE INDEX IF NOT EXISTS idx_quest_cards_transparency_cover
  ON quest_cards(owner_wallet_key, tier, tradable, source_kind, status);

CREATE TABLE IF NOT EXISTS quest_card_transparency_state (
  batch_id TEXT PRIMARY KEY NOT NULL,
  ledger_seq INTEGER NOT NULL DEFAULT 0,
  cached_seq INTEGER NOT NULL DEFAULT -1,
  cached_json TEXT,
  cached_at INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO quest_card_transparency_state(batch_id, ledger_seq, cached_seq, cached_json, cached_at)
VALUES ('batch_1', 0, -1, NULL, 0);

CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_cards_ins AFTER INSERT ON quest_cards BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_cards_upd AFTER UPDATE ON quest_cards BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_cards_del AFTER DELETE ON quest_cards BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_caps_upd AFTER UPDATE ON quest_card_batch_caps BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_anchors_ins AFTER INSERT ON quest_card_supply_anchors BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_anchors_upd AFTER UPDATE ON quest_card_supply_anchors BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
