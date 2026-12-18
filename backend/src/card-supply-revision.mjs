import { canonicalJson, sha256 } from './card-supply-proof.mjs';
import { capRevisionProposal, multisigAddress } from './card-supply-anchor.mjs';
import { GENESIS_BATCH_1_CAPS, QuestCardError } from './quest-card-engine.mjs';
import { PROPOSED_BATCH_1_CHANNEL_BUDGETS } from './warmup-reward-pool.mjs';
import { normalizeTonAddress } from './ton-address.mjs';
import { createVerifiedAuditStatement } from './audit-log.mjs';
import { randomHex } from './auth.mjs';

const REVISION_PROMO_QUOTA_TARGETS = Object.freeze([
  ['CHEST_REFERRAL', PROPOSED_BATCH_1_CHANNEL_BUDGETS.chestReferral],
  ['FREE_CHEST', PROPOSED_BATCH_1_CHANNEL_BUDGETS.freeChest],
  ['CAPTAIN_FOUNDING', PROPOSED_BATCH_1_CHANNEL_BUDGETS.captain],
  ['STAKE_REFERRAL', PROPOSED_BATCH_1_CHANNEL_BUDGETS.stakeReferral],
  ['ROUND_AIRDROP', PROPOSED_BATCH_1_CHANNEL_BUDGETS.roundAirdrop],
]);

export async function activateCapRevision({ db, network, chainTxHash, signerAddress, verifier, audit, nowSec }) {
  if (!db || !['mainnet', 'testnet'].includes(network) || !/^[a-f0-9]{64}$/.test(String(chainTxHash || '')) ||
      !Number.isSafeInteger(nowSec) || nowSec <= 0) throw new QuestCardError('INVALID_CAP_REVISION', '发行调整参数无效', 400);
  const signer = normalizeTonAddress(signerAddress);
  if (!signer || (network === 'mainnet' && signer !== normalizeTonAddress(multisigAddress))) {
    throw new QuestCardError('CAP_REVISION_SIGNER_UNAVAILABLE', '发行存证签名地址未配置', 503);
  }
  if (typeof verifier !== 'function') throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上存证暂不可核验', 503);
  const payload = await capRevisionProposal(network);
  const payloadJson = canonicalJson(payload);
  const payloadSha256 = await sha256(payloadJson);
  const expectedComment = `A9_CAP_V2:${payload.batchId}:${network}:${payloadSha256}`;
  let proof;
  try { proof = await verifier({ chainTxHash, expectedSender: signer, expectedComment }); }
  catch { throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上存证暂不可核验', 503); }
  if (proof?.rpcError) throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上存证暂不可核验', 503);
  if (proof?.pending) throw new QuestCardError('ANCHOR_TX_PENDING', '链上存证尚未确认', 409);
  if (!proof?.verified || !Number.isSafeInteger(proof.anchoredUtime) || proof.anchoredUtime <= 0 || proof.anchoredUtime > nowSec) {
    throw new QuestCardError('INVALID_CAP_REVISION', '链上存证与提案不匹配', 400);
  }
  const statements = [db.prepare(`INSERT INTO quest_card_supply_cap_revisions
    (batch_id,network,payload_json,payload_sha256,previous_genesis_sha256,chain_tx_hash,signer_address,anchored_at,created_at)
    SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM quest_card_supply_anchors WHERE chain_tx_hash=?)
    AND NOT EXISTS (SELECT 1 FROM quest_card_supply_anchors WHERE batch_id=? AND snapshot_seq=0 AND payload_sha256<>?)`)
    .bind(payload.batchId, network, payloadJson, payloadSha256, payload.previousGenesisSha256, chainTxHash,
      signer, proof.anchoredUtime, nowSec, chainTxHash, payload.batchId, payload.previousGenesisSha256),
    db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
      VALUES (?,CASE WHEN changes()=1 THEN 'CAP_REVISION_REGISTERED' ELSE NULL END,?,?)`)
      .bind(`qce_${randomHex(12)}`, JSON.stringify({ payloadSha256, network }), nowSec)];
  for (const [poolKey, maxSupply] of Object.entries(payload.pools)) {
    statements.push(db.prepare(`UPDATE quest_card_batch_caps SET max_supply=?,updated_at=?
      WHERE batch_id=? AND pool_key=? AND max_supply=? AND minted_count+COALESCE((
        SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
        WHERE r.batch_id=quest_card_batch_caps.batch_id AND r.pool_key=quest_card_batch_caps.pool_key AND r.status='RESERVED'),0)<=?`)
      .bind(maxSupply, nowSec, payload.batchId, poolKey, GENESIS_BATCH_1_CAPS.pools[poolKey], maxSupply),
    db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
      VALUES (?,CASE WHEN changes()=1 THEN 'CAP_REVISION_APPLIED' ELSE NULL END,?,?)`)
      .bind(`qce_${randomHex(12)}`, JSON.stringify({ poolKey, maxSupply }), nowSec));
  }
  // 写入宝箱买家 5 档渠道硬预算，校验当前已铸造 + 已预留不超过新渠道上限
  for (const [tier, maxCount] of Object.entries(PROPOSED_BATCH_1_CHANNEL_BUDGETS.chestBuyer)) {
    const poolKey = `${tier}_TRADABLE`;
    statements.push(
      db.prepare(`INSERT INTO quest_card_supply_budgets(batch_id,owner_type,pool_key,max_count)
        SELECT ?, 'CHEST', ?, ?
        WHERE (SELECT COUNT(*) FROM quest_cards WHERE source_kind = 'CHEST' AND tier = ?)
            + COALESCE((SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
                WHERE r.batch_id = ? AND r.pool_key = ? AND r.owner_type = 'CHEST'
                  AND r.owner_ref NOT LIKE '%:ref' AND r.status = 'RESERVED'), 0) <= ?`)
        .bind(payload.batchId, poolKey, maxCount, tier, payload.batchId, poolKey, maxCount),
      db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
        VALUES (?,CASE WHEN changes()=1 THEN 'CHANNEL_BUDGET_APPLIED' ELSE NULL END,?,?)`)
        .bind(`qce_${randomHex(12)}`, JSON.stringify({ ownerType: 'CHEST', poolKey, maxCount }), nowSec),
    );
  }
  // 同步收口各推广渠道配额上限至 500,000 新方案（已发 + 已预留超出新上限时原子回滚）
  for (const [channel, tiers] of REVISION_PROMO_QUOTA_TARGETS) {
    for (const [tier, capCount] of Object.entries(tiers)) {
      if (capCount <= 0) continue;
      statements.push(
        db.prepare(`UPDATE quest_card_promo_quotas SET cap_count = ?, updated_at = ?
          WHERE channel = ? AND tier = ? AND (reserved_count + minted_count) <= ?`)
          .bind(capCount, nowSec, channel, tier, capCount),
        db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
          VALUES (?,CASE WHEN changes()=1 THEN 'PROMO_QUOTA_ALIGNED' ELSE NULL END,?,?)`)
          .bind(`qce_${randomHex(12)}`, JSON.stringify({ channel, tier, capCount }), nowSec),
      );
    }
  }
  statements.push(createVerifiedAuditStatement(db, { action: 'admin.cards.cap_revision', path: audit?.path || '/api/admin/cards/cap-revision',
    method: 'POST', actorHint: audit?.actorHint || 'admin', clientIp: audit?.clientIp || null,
    operatorId: audit?.operatorId, jti: audit?.jti,
    statusCode: 200, createdAt: nowSec, detail: { batchId: payload.batchId, chainTxHash, payloadSha256 } }));
  try { await db.batch(statements); }
  catch (error) {
    if (/constraint/i.test(String(error?.message || error))) throw new QuestCardError('CAP_REVISION_CONFLICT', '发行调整冲突或历史承诺不一致', 409);
    throw error;
  }
  return { batchId: payload.batchId, network, payloadSha256, chainTxHash, signerAddress: signer, anchoredAt: proof.anchoredUtime };
}
