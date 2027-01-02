import { GENESIS_BATCH_1_CAPS as caps, QuestCardError, supplyPoolKey } from './quest-card-engine.mjs';
import { holdingsMerkleRoot, holdingFields, canonicalJson, sha256 } from './card-supply-proof.mjs';
import { genesisPayload, snapshotPayload, revisedBatchCaps, multisigAddress, countFields } from './card-supply-anchor.mjs';
import { createVerifiedAuditStatement } from './audit-log.mjs';

const fields = ['mintedCount', 'fusionMintedCount', 'burnedByFusionCount', 'consumedInRoundCount', 'activeCirculatingCount'];

/**
 * 只读聚合查询 CHEST_REFERRAL 邀请奖励卡配额余量（不参与链上存证 snapshot 摘要，缺表时 fail-closed 返回 null）。
 */
async function readChestReferralQuotas(engine) {
  if (engine?.db) {
    try {
      const rows = (await engine.db
        .prepare("SELECT tier, cap_count, reserved_count, minted_count FROM quest_card_promo_quotas WHERE channel = 'CHEST_REFERRAL'")
        .all()).results || [];
      if (!rows.length) return null;
      const quotas = {};
      for (const row of rows) {
        const tier = String(row.tier || '').trim();
        const capCount = Number(row.cap_count);
        const reservedCount = Number(row.reserved_count);
        const mintedCount = Number(row.minted_count);
        if (!tier || !Number.isSafeInteger(capCount) || capCount < 0
          || !Number.isSafeInteger(reservedCount) || reservedCount < 0
          || !Number.isSafeInteger(mintedCount) || mintedCount < 0) {
          return null;
        }
        quotas[tier] = {
          capCount,
          mintedCount,
          reservedCount,
          availableCount: Math.max(0, capCount - mintedCount - reservedCount),
        };
      }
      return quotas;
    } catch (error) {
      if (/no such table/i.test(String(error))) return null;
      return null;
    }
  }
  const map = engine?.promoQuotas;
  if (map && typeof map.entries === 'function') {
    const quotas = {};
    for (const [key, entry] of map.entries()) {
      if (!String(key).startsWith('CHEST_REFERRAL:')) continue;
      const tier = String(key).slice('CHEST_REFERRAL:'.length);
      const capCount = Number(entry?.capCount);
      const mintedCount = Number(entry?.mintedCount || 0);
      const reservedCount = Number(entry?.reservedCount || 0);
      if (Number.isSafeInteger(capCount) && capCount >= 0
        && Number.isSafeInteger(mintedCount) && mintedCount >= 0
        && Number.isSafeInteger(reservedCount) && reservedCount >= 0) {
        quotas[tier] = {
          capCount,
          mintedCount,
          reservedCount,
          availableCount: Math.max(0, capCount - mintedCount - reservedCount),
        };
      }
    }
    return Object.keys(quotas).length ? quotas : null;
  }
  return null;
}

async function readRevision(engine) {
  if (!engine.db) return null;
  try {
    return await engine.db.prepare(`SELECT network,payload_sha256 AS payloadSha256,chain_tx_hash AS chainTxHash,
      signer_address AS signerAddress,anchored_at AS anchoredAt FROM quest_card_supply_cap_revisions WHERE batch_id='batch_1'`).first();
  } catch (error) {
    if (!/no such table/i.test(String(error))) throw error;
    return null;
  }
}

export async function readTransparency(engine, roundId, { persistCache = true, publicRead = false } = {}) {
  // Overlap independent reads only for the public projection. Admin anchor
  // verification retains the original order, including its final quota reads.
  const state = async () => engine.db.prepare(
    "SELECT ledger_seq, cached_seq, cached_json, EXISTS(SELECT 1 FROM sqlite_master WHERE name='inv_issues' AND type='table') AS dynamic FROM quest_card_transparency_state WHERE batch_id = 'batch_1' LIMIT 1"
  ).first();
  const parallel = publicRead && engine.db;
  const [revision, prefetched, quotas, capsRead] = parallel ? await Promise.all([
    readRevision(engine),
    state().catch(error => {
      if (!/no such table: .*quest_card_transparency_state/i.test(String(error))) throw error;
      return null;
    }),
    readChestReferralQuotas(engine),
    roundId ? engine.getRoundSupplyStatus(roundId) : null,
  ]) : [await readRevision(engine)];
  const activeCaps = revision ? revisedBatchCaps() : caps;
  const { pools: limits, ...batch } = activeCaps;
  if (revision) batch.capRevision = revision;
  let cacheTableAvailable = false;
  let seqAtBatch = null,dynamic=false;
  if (engine.db) {
    try {
      const stateRow = parallel ? prefetched : await state();
      if (stateRow) {
        dynamic=!!stateRow.dynamic;
        if(dynamic&&publicRead){
          const [totals,evidence,issues]=await engine.db.batch([
            engine.db.prepare(`SELECT tier,sum(max_supply) issued,sum(minted_count) minted
              FROM quest_card_batch_caps JOIN inv_issues USING(batch_id) WHERE tradable=1 GROUP BY tier ORDER BY tier`),
            engine.db.prepare(`SELECT batch_id AS batchId,anchor_kind AS anchorKind,snapshot_seq AS snapshotSeq,round_id AS roundId,
              payload_sha256 AS payloadSha256,merkle_root AS merkleRoot,chain_tx_hash AS chainTxHash,anchor_address AS anchorAddress,
              anchored_at AS anchoredAt FROM quest_card_supply_anchors WHERE chain_tx_hash IS NOT NULL
              ORDER BY (snapshot_seq=0) DESC,created_at DESC,snapshot_seq DESC LIMIT 20`),
            engine.db.prepare(`SELECT i.batch_id AS batchId,i.first_round AS firstRound,i.last_round AS lastRound,
             i.effective,i.ends,r.digest AS approvalDigest,json_extract(r.body,'$.counts') AS counts,
             json_extract(r.body,'$.period.basis') AS basis,json_extract(r.body,'$.announced') AS announced,
             CASE WHEN json_valid(r.proof) THEN json_extract(r.proof,'$.receipt.anchor') END AS anchor
             FROM inv_issues i JOIN inv_receipts r USING(seq) WHERE i.seq>1 ORDER BY i.seq`)
          ]);
          return {batch,issues:issues.results,issued:totals.results,anchors:evidence.results,migrationRequired:false};
        }
        cacheTableAvailable = true;
        if (stateRow.cached_json && Number(stateRow.cached_seq) === Number(stateRow.ledger_seq)) {
          try {
            const cached = JSON.parse(stateRow.cached_json);
            if (cached && Array.isArray(cached.pools) && cached.pools.every(p => Number.isSafeInteger(p.reservedCount)) && cached.conservation && typeof cached.currentMerkleRoot === 'string') {
              const roundSupplyCaps = parallel ? capsRead : roundId ? await engine.getRoundSupplyStatus(roundId) : null;
              const snapshot = {
                batch,
                pools: cached.pools,
                otherBound: cached.otherBound,
                conservation: cached.conservation,
                currentMerkleRoot: cached.currentMerkleRoot,
                roundSupplyCaps,
              };
              return {
                ...snapshot,
                liveSnapshotDigest: await sha256(canonicalJson(snapshot)),
                anchors: Array.isArray(cached.anchors) ? cached.anchors : [],
                chestReferralQuotas: parallel ? quotas : await readChestReferralQuotas(engine),
                migrationRequired: false,
              };
            }
          } catch {
            // 缓存 JSON 受损时回退实时重算
          }
        }
      }
    } catch (error) {
      if (!/no such table: .*quest_card_transparency_state/i.test(String(error))) {
        throw error;
      }
    }
  }

  const pools = Object.entries(limits).map(([poolKey, maxSupply]) => ({
    poolKey,
    tier: poolKey.slice(0, 2),
    tradable: poolKey.endsWith('TRADABLE'),
    maxSupply,
    ...Object.fromEntries(fields.map((key) => [key, 0])),
    boundOriginalMintedCount: 0,
    unboundLegacyActiveCount: 0,
    reservedCount: 0,
  }));
  let groups;
  let anchors;
  if (engine.db) {
    try {
      const stmts = [
        engine.db.prepare(`SELECT c.pool_key,c.max_supply,c.minted_count,COALESCE((SELECT SUM(r.reserved_count)
          FROM quest_card_supply_reservations r WHERE r.batch_id=c.batch_id AND r.pool_key=c.pool_key AND r.status='RESERVED'),0) AS reserved_count
          FROM quest_card_batch_caps c WHERE c.batch_id='batch_1'`),
        engine.db.prepare(`SELECT owner_wallet_key AS walletKey, tier, tradable,
          source_kind AS sourceKind, status, COUNT(*) AS n
          FROM quest_cards ${dynamic?"WHERE NOT EXISTS(SELECT 1 FROM inv_origins x WHERE x.card_id=quest_cards.card_id AND x.batch_id<>'batch_1')":''} GROUP BY owner_wallet_key, tier, tradable, source_kind, status`),
        engine.db.prepare(`SELECT batch_id AS batchId,anchor_kind AS anchorKind,snapshot_seq AS snapshotSeq,round_id AS roundId,
          payload_sha256 AS payloadSha256,merkle_root AS merkleRoot,chain_tx_hash AS chainTxHash,
          anchor_address AS anchorAddress,anchored_at AS anchoredAt FROM quest_card_supply_anchors
          WHERE batch_id='batch_1' AND chain_tx_hash IS NOT NULL ORDER BY (snapshot_seq=0) DESC,created_at DESC,snapshot_seq DESC LIMIT 20`),
      ];
      if (cacheTableAvailable) {
        stmts.push(engine.db.prepare("SELECT ledger_seq FROM quest_card_transparency_state WHERE batch_id='batch_1' LIMIT 1"));
      }
      const [capRows, cardRows, anchorRows, seqRows] = await engine.db.batch(stmts);
      if (capRows.results.length !== pools.length) throw new Error('incomplete first batch caps');
      for (const pool of pools) {
        const row = capRows.results.find((r) => r.pool_key === pool.poolKey);
        if (row?.max_supply !== pool.maxSupply) throw new Error('unexpected first batch cap');
        pool.mintedCount = Number(row.minted_count);
        pool.reservedCount = Number(row.reserved_count);
      }
      groups = cardRows.results;
      anchors = anchorRows.results;
      if (cacheTableAvailable && seqRows?.results?.[0]) {
        seqAtBatch = Number(seqRows.results[0].ledger_seq);
      }
    } catch (error) {
      if (/no such table: .*quest_card_(batch_caps|supply_anchors|supply_reservations)/i.test(String(error))) {
        return {
          migrationRequired: true,
          batch,
          pools: null,
          otherBound: null,
          conservation: null,
          anchors: null,
          currentMerkleRoot: null,
          liveSnapshotDigest: null,
          roundSupplyCaps: null,
        };
      }
      throw error;
    }
  } else {
    groups = Array.from(engine.cards.values(), (c) => ({
      walletKey: c.ownerWalletKey,
      accountId: c.ownerUserId,
      tier: c.tier,
      tradable: c.tradable,
      sourceKind: c.sourceKind,
      status: c.status,
      n: 1,
    }));
    for (const p of pools) p.mintedCount = engine.batchMinted.get(p.poolKey) || 0;
    anchors = engine.anchors.slice(-20).reverse();
  }

  const holdings = new Map();
  const unboundLegacyByPool = Object.fromEntries(Object.keys(limits).map((k) => [k, 0]));
  let unboundLegacyActiveCards = 0;
  const otherBound = {
    originalMintedCount: 0,
    fusionMintedCount: 0,
    burnedByFusionCount: 0,
    consumedInRoundCount: 0,
    activeCirculatingCount: 0,
    byTier: { T1: 0, T2: 0, T3: 0, T4: 0, T5: 0 },
  };

  for (const row of groups) {
    const count = Number(row.n || 0);
    const isTradable = Boolean(row.tradable);
    const isFusion = row.sourceKind === 'FUSION';
    // The campaign consumes one card from the original pool and then binds it.
    const pKey = supplyPoolKey(row.tier, isTradable || row.sourceKind === 'T9', row.sourceKind);
    if (!pKey) {
      if (isFusion) otherBound.fusionMintedCount += count;
      else otherBound.originalMintedCount += count;
      if (row.status === 'FUSED_BURNED') otherBound.burnedByFusionCount += count;
      else if (row.status === 'CONSUMED') otherBound.consumedInRoundCount += count;
      else {
        otherBound.activeCirculatingCount += count;
        if (otherBound.byTier[row.tier] !== undefined) otherBound.byTier[row.tier] += count;
      }
      continue;
    }
    const pool = pools.find((p) => p.poolKey === pKey);
    if (isFusion) pool.fusionMintedCount += count;
    if (row.status === 'FUSED_BURNED') pool.burnedByFusionCount += count;
    else if (row.status === 'CONSUMED') pool.consumedInRoundCount += count;
    else {
      pool.activeCirculatingCount += count;
      if (!row.walletKey) {
        unboundLegacyActiveCards += count;
        unboundLegacyByPool[pKey] += count;
        pool.unboundLegacyActiveCount += count;
        continue;
      }
      const wallet = holdings.get(row.walletKey) ?? {
        walletKey: row.walletKey,
        ...Object.fromEntries(holdingFields.map((k) => [k, 0])),
      };
      wallet[pKey === 'T1_NEWBIE_BOUND' ? 't1Bound' : row.tier.toLowerCase()] += count;
      holdings.set(row.walletKey, wallet);
    }
  }

  for (const p of pools) {
    p.remainingCount = p.maxSupply - p.mintedCount;
    p.availableCount = Math.max(0, p.remainingCount - p.reservedCount);
  }
  const sum = (field) => pools.reduce((n, p) => n + p[field], 0);
  const tradablePools = pools.filter((p) => p.tradable);
  const newbiePool = pools.find((p) => p.poolKey === 'T1_NEWBIE_BOUND');
  const sumTradable = (field) => tradablePools.reduce((n, p) => n + p[field], 0);
  const tradableMaxSupplyCards = sumTradable('maxSupply');
  const tradableOriginalMintedCards = sumTradable('mintedCount');

  const conservation = {
    tradableOriginalNominalCapA9: batch.tradableOriginalNominalCapA9,
    tradableOriginalMintedNominalA9: String(
      tradablePools.reduce((n, p) => n + p.mintedCount * (10 ** (Number(p.tier[1]) + 1)), 0),
    ),
    tradableMaxSupplyCards,
    tradableOriginalMintedCards,
    tradableRemainingCards: sumTradable('remainingCount'),
    tradableFusionMintedCards: sumTradable('fusionMintedCount'),
    tradableBurnedByFusionCards: sumTradable('burnedByFusionCount'),
    tradableConsumedInRoundCards: sumTradable('consumedInRoundCount'),
    tradableActiveCirculatingCards: sumTradable('activeCirculatingCount'),
    tradableConsumptionRateBps: Math.floor((10000 * tradableOriginalMintedCards) / tradableMaxSupplyCards),
    newbieBoundMaxSupplyCards: newbiePool.maxSupply,
    newbieBoundMintedCards: newbiePool.mintedCount,
    newbieBoundRemainingCards: newbiePool.remainingCount,
    newbieBoundBurnedByFusionCards: newbiePool.burnedByFusionCount,
    newbieBoundConsumedInRoundCards: newbiePool.consumedInRoundCount,
    newbieBoundActiveCirculatingCards: newbiePool.activeCirculatingCount,
    otherBoundOriginalMintedCards: otherBound.originalMintedCount,
    otherBoundFusionMintedCards: otherBound.fusionMintedCount,
    otherBoundBurnedByFusionCards: otherBound.burnedByFusionCount,
    otherBoundConsumedInRoundCards: otherBound.consumedInRoundCount,
    otherBoundActiveCirculatingCards: otherBound.activeCirculatingCount,
    unboundLegacyActiveCards,
    unboundLegacyByPool,
    totalOriginalMintedCards: sum('mintedCount') + otherBound.originalMintedCount,
    totalFusionMintedCards: sum('fusionMintedCount') + otherBound.fusionMintedCount,
    totalBurnedByFusionCards: sum('burnedByFusionCount') + otherBound.burnedByFusionCount,
    totalConsumedInRoundCards: sum('consumedInRoundCount') + otherBound.consumedInRoundCount,
    batchActiveCirculatingCards: sum('activeCirculatingCount'),
    activeCirculatingCards: sum('activeCirculatingCount') + otherBound.activeCirculatingCount,
    batchConsumptionRateBps: Math.floor((10000 * sum('mintedCount')) / sum('maxSupply')),
  };

  const currentMerkleRoot = await holdingsMerkleRoot(batch.batchId, [...holdings.values()]);
  if (persistCache && engine.db && cacheTableAvailable && seqAtBatch !== null && Number.isFinite(seqAtBatch)) {
    const cachePayload = JSON.stringify({ pools, otherBound, conservation, currentMerkleRoot, anchors });
    await engine.db
      .prepare("UPDATE quest_card_transparency_state SET cached_seq = ?, cached_json = ?, cached_at = ? WHERE batch_id = 'batch_1' AND ledger_seq = ?")
      .bind(seqAtBatch, cachePayload, Math.floor(Date.now() / 1000), seqAtBatch)
      .run()
      .catch(() => {});
  }
  const roundSupplyCaps = parallel ? capsRead : roundId ? await engine.getRoundSupplyStatus(roundId) : null;
  const snapshot = { batch, pools, otherBound, conservation, currentMerkleRoot, roundSupplyCaps };
  return {
    ...snapshot,
    liveSnapshotDigest: await sha256(canonicalJson(snapshot)),
    anchors,
    chestReferralQuotas: parallel ? quotas : await readChestReferralQuotas(engine),
    migrationRequired: false,
  };
}

export async function registerAnchor(engine, body, audit, nowSec, opts = {}) {
  let payload;
  try {
    const supplied = typeof body?.payloadJson === 'string' ? JSON.parse(body.payloadJson) : body?.payloadJson;
    const revision = engine.db ? await engine.db.prepare("SELECT batch_id FROM quest_card_supply_cap_revisions WHERE batch_id='batch_1'").first() : null;
    payload = body?.anchorKind === 'GENESIS_CAP_COMMITMENT' ? genesisPayload() : snapshotPayload(supplied, revision ? revisedBatchCaps() : caps);
    if (canonicalJson(supplied) !== canonicalJson(payload) ||
        ['anchorKind', 'batchId', 'snapshotSeq', 'merkleRoot'].some((key) => body[key] !== payload[key]) ||
        (body.roundId !== undefined && body.roundId !== payload.roundId) ||
        body.payloadSha256 !== await sha256(canonicalJson(payload)) ||
        typeof body.chainTxHash !== 'string' || !/^[0-9a-f]{64}$/.test(body.chainTxHash) ||
        body.anchorAddress !== multisigAddress ||
        !Number.isSafeInteger(body.anchoredAt) || body.anchoredAt <= 0 || body.anchoredAt > nowSec) {
      throw new Error('invalid');
    }
  } catch {
    throw new QuestCardError('INVALID_SUPPLY_ANCHOR', '存证载荷或摘要无效', 400);
  }

  const { anchorKind, batchId, snapshotSeq, roundId, merkleRoot } = payload;
  const { payloadSha256, chainTxHash, anchorAddress, anchoredAt } = body;

  if (anchorKind === 'SUPPLY_SNAPSHOT') {
    const live = await readTransparency(engine, roundId);
    if (live?.migrationRequired) {
      throw new QuestCardError('MIGRATION_0031_REQUIRED', '须先应用迁移 0031', 503);
    }
    const poolsMatch = Array.isArray(live?.pools) && payload.pools.every((suppliedPool) => {
      const actualPool = live.pools.find((p) => p.poolKey === suppliedPool.poolKey);
      return Boolean(actualPool && suppliedPool.maxSupply === actualPool.maxSupply && countFields.every((field) => suppliedPool[field] === actualPool[field]));
    });
    const unboundTotalMatch = (payload.unboundLegacyActiveCards ?? 0) === live.conservation.unboundLegacyActiveCards;
    const unboundPoolMatch = !payload.unboundLegacyActiveCards || (
      payload.unboundLegacyByPool && Object.keys(caps.pools).every(
        (poolKey) => Number(payload.unboundLegacyByPool[poolKey] || 0) === Number(live.conservation.unboundLegacyByPool?.[poolKey] || 0),
      )
    );
    if (!poolsMatch || merkleRoot !== live.currentMerkleRoot || !unboundTotalMatch || !unboundPoolMatch) {
      throw new QuestCardError('ANCHOR_LEDGER_MISMATCH', '存证快照计数或 Merkle Root 与实时账本不一致', 409);
    }
  }

  const expectedComment = ['A9_CARD_V1', batchId, anchorKind, snapshotSeq, payloadSha256].join(':');
  const verifier = opts.anchorVerifier || engine.supplyAnchorVerifier || null;
  if (typeof verifier !== 'function') {
    throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上存证核验器未配置，拒绝登记', 503);
  }
  let vRes;
  try {
    vRes = await verifier({ chainTxHash, expectedSender: multisigAddress, expectedComment });
  } catch {
    throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上存证核验 RPC 故障', 503);
  }
  if (vRes?.rpcError) {
    throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上存证核验 RPC 故障，请稍后重试', 503);
  }
  if (vRes?.pending) {
    throw new QuestCardError('ANCHOR_TX_PENDING', '链上存证交易尚未确认终局，请稍后重试', 409);
  }
  if (vRes?.verified !== true || vRes.txHash !== chainTxHash || vRes.anchoredUtime !== anchoredAt) {
    throw new QuestCardError('INVALID_SUPPLY_ANCHOR', '多签执行交易、转账内容或链上时间不匹配', 400);
  }

  const record = { anchorKind, batchId, snapshotSeq, roundId, merkleRoot, payloadSha256, chainTxHash, anchorAddress, anchoredAt };
  if (!engine.db) {
    const seqConflict = snapshotSeq === 0
      ? engine.anchors.some((a) => a.batchId === batchId && a.snapshotSeq === 0)
      : engine.anchors.some((a) => a.batchId === batchId && a.snapshotSeq >= snapshotSeq);
    if (seqConflict || engine.anchors.some((a) => a.chainTxHash === chainTxHash)) {
      throw new QuestCardError('ANCHOR_CONFLICT', '存证序号或交易哈希重复', 409);
    }
    engine.anchors.push(record);
  } else {
    const auditStmt = createVerifiedAuditStatement(engine.db, {
      action: 'admin.cards.supply_anchor',
      path: audit?.path || '/api/admin/cards/supply-anchors',
      method: 'POST',
      actorHint: audit?.actorHint || 'admin',
      operatorId: audit?.operatorId, jti: audit?.jti,
      clientIp: audit?.clientIp || null,
      statusCode: 200,
      createdAt: nowSec,
      detail: { batchId, anchorKind, snapshotSeq, roundId, chainTxHash, payloadSha256 },
    });
    try {
      await engine.db.batch([
        engine.db.prepare(`INSERT INTO quest_card_supply_anchors
          (anchor_id,batch_id,anchor_kind,snapshot_seq,round_id,payload_json,payload_sha256,merkle_root,chain_tx_hash,anchor_address,anchored_at,created_at)
          VALUES(?,?,?,CASE
            WHEN ? = 0 AND NOT EXISTS (SELECT 1 FROM quest_card_supply_anchors WHERE batch_id = ? AND snapshot_seq = 0) THEN 0
            WHEN ? >= 1 AND ? > COALESCE((SELECT MAX(snapshot_seq) FROM quest_card_supply_anchors WHERE batch_id = ? AND snapshot_seq >= 1), 0) THEN ?
          END,?,?,?,?,?,?,?,?)`)
          .bind(
            crypto.randomUUID(),
            batchId,
            anchorKind,
            snapshotSeq, batchId,
            snapshotSeq, snapshotSeq, batchId, snapshotSeq,
            roundId,
            canonicalJson(payload),
            payloadSha256,
            merkleRoot,
            chainTxHash,
            anchorAddress,
            anchoredAt,
            nowSec,
          ),
        auditStmt,
      ]);
    } catch (error) {
      engine._checkSupplyError(error);
      if (/no such table: .*admin_audit_logs/i.test(String(error?.message || error))) {
        throw new QuestCardError('AUDIT_UNAVAILABLE', '审计表未就绪，已回滚存证登记', 503);
      }
      if (/UNIQUE constraint|NOT NULL constraint/i.test(String(error))) {
        throw new QuestCardError('ANCHOR_CONFLICT', '存证序号或交易哈希重复', 409);
      }
      throw error;
    }
  }
  return record;
}
