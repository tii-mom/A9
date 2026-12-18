import { WARMUP_REWARD_CAMPAIGN } from './warmup-reward-pool.mjs';
import { capRevisionProposal } from './card-supply-anchor.mjs';
import { canonicalJson, sha256 } from './card-supply-proof.mjs';
import { buildSupplyReserveStatements } from './d1-card-supply-reservations.mjs';
import { createVerifiedAuditStatement } from './audit-log.mjs';
import { randomHex } from './auth.mjs';
import { QuestCardError } from './quest-card-engine.mjs';

// Initialization reserves actual inventory but keeps the campaign closed.
export async function initializeTestnetWarmupCampaign({ db, network, roundId, nowSec, audit }) {
  if (!db || network !== 'testnet' || !Number.isSafeInteger(roundId) || roundId < 1 || roundId > 10 ||
      !Number.isSafeInteger(nowSec) || nowSec <= 0) {
    throw new QuestCardError('INVALID_WARMUP_CAMPAIGN', '测试网活动参数无效', 400);
  }
  const campaignId = WARMUP_REWARD_CAMPAIGN.id;
  const prizes = WARMUP_REWARD_CAMPAIGN.prizes;
  const capacity = Object.values(prizes).reduce((sum, count) => sum + count, 0);
  const revisionHash = await sha256(canonicalJson(await capRevisionProposal(network)));
  const stmts = [
    db.prepare(`INSERT INTO warmup_reward_campaigns(campaign_id,network,status,capacity)
      SELECT ?,?,'CLOSED',? WHERE EXISTS (
        SELECT 1 FROM quest_card_supply_cap_revisions WHERE batch_id='batch_1' AND network=? AND payload_sha256=?
      ) AND NOT EXISTS (
        SELECT 1 FROM presale_orders o LEFT JOIN quest_card_chest_jobs j ON j.order_id=o.order_id
        WHERE o.sku_id IS NOT NULL AND o.status NOT IN ('EXPIRED','CANCELLED','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE','DUST_IGNORED')
          AND (o.status<>'COMPLETED' OR j.status IS NULL OR j.status<>'DONE')
          AND NOT EXISTS (SELECT 1 FROM quest_card_supply_reservations r WHERE r.owner_type='CHEST' AND r.owner_ref=o.order_id)
      )`).bind(campaignId, network, capacity, network, revisionHash),
    db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
      VALUES (?,CASE WHEN changes()=1 THEN 'WARMUP_CAMPAIGN_INITIALIZED' ELSE NULL END,?,?)`)
      .bind(`qce_${randomHex(12)}`, JSON.stringify({ campaignId, network, capacity }), nowSec),
    ...buildSupplyReserveStatements(db, { ownerType: 'WARMUP_POOL', ownerRef: campaignId,
      requirements: prizes, roundId, nowSec }),
    ...Object.entries(prizes).map(([tier, count]) => db.prepare(`INSERT INTO warmup_reward_inventory
      (campaign_id,tier,initial_count,allocated_count) VALUES (?,?,?,0)`).bind(campaignId, tier, count)),
    createVerifiedAuditStatement(db, { action: 'admin.warmup.initialize', path: audit?.path || '/api/admin/warmup/initialize',
      method: 'POST', actorHint: audit?.actorHint || 'admin', clientIp: audit?.clientIp || null,
      operatorId: audit?.operatorId, jti: audit?.jti,
      statusCode: 200, createdAt: nowSec, detail: { network, target: campaignId } }),
  ];
  try { await db.batch(stmts); }
  catch (error) {
    if (/constraint/i.test(String(error?.message || error))) {
      throw new QuestCardError('WARMUP_INITIALIZATION_CONFLICT', '发行上限、历史订单或奖池库存尚未就绪', 409);
    }
    throw error;
  }
  return { campaignId, network, status: 'CLOSED', capacity, prizes };
}

/**
 * 受控开启或关闭预热奖励活动：
 * - 开启（OPEN）前原子校验：500,000 发行上限修正已生效、买家渠道硬预算齐全、奖池已预留且无未对齐在途旧单；
 * - 关闭（CLOSED）随时可执行，不影响已暂留的 30 分钟到期确认；
 * - 全程写入 admin_audit_logs 与 quest_card_events。
 */
export async function setWarmupCampaignStatus({ db, network, status, audit, nowSec }) {
  const nextStatus = String(status || '').trim().toUpperCase();
  if (!db || !['mainnet', 'testnet'].includes(network) || !['OPEN', 'CLOSED'].includes(nextStatus) ||
      !Number.isSafeInteger(nowSec) || nowSec <= 0) {
    throw new QuestCardError('INVALID_WARMUP_STATUS', '奖励活动状态参数无效', 400);
  }
  const campaignId = WARMUP_REWARD_CAMPAIGN.id;
  const revisionHash = await sha256(canonicalJson(await capRevisionProposal(network)));
  const updateStmt = nextStatus === 'OPEN'
    ? db.prepare(`UPDATE warmup_reward_campaigns SET status = 'OPEN'
        WHERE campaign_id = ? AND network = ? AND status IN ('CLOSED', 'OPEN')
          AND EXISTS (SELECT 1 FROM quest_card_supply_cap_revisions WHERE batch_id = 'batch_1' AND network = ? AND payload_sha256 = ?)
          AND (SELECT COUNT(*) FROM quest_card_supply_budgets WHERE batch_id = 'batch_1' AND owner_type = 'CHEST') = 5
          AND EXISTS (SELECT 1 FROM quest_card_supply_reservations WHERE batch_id = 'batch_1' AND owner_type = 'WARMUP_POOL' AND owner_ref = ? AND status = 'RESERVED')
          AND NOT EXISTS (
            SELECT 1 FROM presale_orders o LEFT JOIN quest_card_chest_jobs j ON j.order_id = o.order_id
            WHERE o.sku_id IS NOT NULL AND o.status NOT IN ('EXPIRED','CANCELLED','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE','DUST_IGNORED')
              AND (o.status <> 'COMPLETED' OR j.status IS NULL OR j.status <> 'DONE')
              AND NOT EXISTS (SELECT 1 FROM quest_card_supply_reservations r WHERE r.owner_type = 'CHEST' AND r.owner_ref = o.order_id)
          )`)
      .bind(campaignId, network, network, revisionHash, campaignId)
    : db.prepare(`UPDATE warmup_reward_campaigns SET status = 'CLOSED' WHERE campaign_id = ? AND network = ?`)
      .bind(campaignId, network);

  const stmts = [
    updateStmt,
    db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
      VALUES (?, CASE WHEN changes() = 1 THEN ? ELSE NULL END, ?, ?)`)
      .bind(`qce_${randomHex(12)}`, nextStatus === 'OPEN' ? 'WARMUP_CAMPAIGN_OPENED' : 'WARMUP_CAMPAIGN_CLOSED',
        JSON.stringify({ campaignId, network, status: nextStatus }), nowSec),
    createVerifiedAuditStatement(db, {
      action: nextStatus === 'OPEN' ? 'admin.warmup.open' : 'admin.warmup.close',
      path: audit?.path || '/api/admin/warmup/status',
      method: 'POST',
      actorHint: audit?.actorHint || 'admin',
      operatorId: audit?.operatorId, jti: audit?.jti,
      clientIp: audit?.clientIp || null,
      statusCode: 200,
      createdAt: nowSec,
      detail: { network, campaignId, status: nextStatus },
    }),
  ];
  try {
    await db.batch(stmts);
  } catch (error) {
    if (/constraint/i.test(String(error?.message || error))) {
      throw new QuestCardError('WARMUP_STATUS_CONFLICT', '奖励活动前置条件未满足或尚未初始化', 409);
    }
    throw error;
  }
  return { campaignId, network, status: nextStatus };
}
