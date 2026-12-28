import { randomHex } from './auth.mjs';
import { WARMUP_REWARD_CAMPAIGN, selectWarmupPrize } from './warmup-reward-pool.mjs';
import { buildSupplyReserveStatements, buildSupplyConsumeStatements } from './d1-card-supply-reservations.mjs';
import { matchesWallet, walletForms } from './wallet-lookup.mjs';
import { normalizeTonAddress, parseTonAddress } from './ton-address.mjs';

// Internal staging component. Do not expose until inventory and minting share
// the same atomic reservation and existing paid orders have been reconciled.
export class D1WarmupRewardHolds {
  constructor({ db }) {
    if (!db) throw new Error('D1 binding required');
    this.db = db;
  }

  buildReserveStatement({ campaignId, network, roundId, inviterKey, inviteeKey, excludeLegacyChest = false }, nowSec) {
    if (network === 'mainnet' && [inviterKey, inviteeKey].some(k => parseTonAddress(k)?.testOnly)) {
      throw new Error('invalid reward reservation');
    }
    inviterKey = normalizeTonAddress(inviterKey) || inviterKey;
    inviteeKey = normalizeTonAddress(inviteeKey) || inviteeKey;
    if (!campaignId || !['mainnet', 'testnet'].includes(network) ||
        !Number.isSafeInteger(roundId) || roundId < 1 || roundId > 10 ||
        !inviterKey || !inviteeKey || inviterKey === inviteeKey ||
        !Number.isSafeInteger(nowSec) || nowSec < 0) throw new Error('invalid reward reservation');
    const id = `wrh_${randomHex(12)}`;
    const statement = this.db.prepare(`
      INSERT OR IGNORE INTO warmup_reward_eligibilities
        (eligibility_id, campaign_id, network, round_id, inviter_key, invitee_key,
         status, reservation_version, created_at, confirm_after, updated_at)
      SELECT ?, c.campaign_id, c.network, ?, ?, ?, 'PENDING',
        (SELECT reward_reservation_epoch FROM warmup_reservations WHERE round_id = ? AND wallet_key = ?), ?, ?, ?
      FROM warmup_reward_campaigns c
      WHERE c.campaign_id = ? AND c.network = ? AND c.status = 'OPEN'
        AND (SELECT COALESCE(SUM(initial_count), 0) FROM warmup_reward_inventory
             WHERE campaign_id = c.campaign_id) = c.capacity
        AND NOT EXISTS (SELECT 1 FROM warmup_reward_inventory i
             LEFT JOIN quest_card_supply_reservations r ON r.batch_id='batch_1' AND r.pool_key=i.tier || '_TRADABLE'
               AND r.owner_type='WARMUP_POOL' AND r.owner_ref=i.campaign_id
             WHERE i.campaign_id=c.campaign_id AND (r.owner_ref IS NULL OR r.initial_count<>i.initial_count
               OR r.reserved_count<>i.initial_count-i.allocated_count))
        AND (SELECT COUNT(*) FROM warmup_reward_eligibilities
             WHERE campaign_id = c.campaign_id AND network = c.network
               AND status IN ('PENDING','CONFIRMED')) < c.capacity
        AND (SELECT COUNT(*) FROM warmup_reward_eligibilities
             WHERE campaign_id = c.campaign_id AND network = c.network AND inviter_key = ?
               AND status IN ('PENDING','CONFIRMED')) < ?
        AND (SELECT COUNT(*) FROM warmup_reward_eligibilities
             WHERE campaign_id = c.campaign_id AND network = c.network AND inviter_key = ?
               AND round_id = ? AND status IN ('PENDING','CONFIRMED')) < ?
        AND NOT EXISTS (SELECT 1 FROM warmup_reward_eligibilities
             WHERE campaign_id = c.campaign_id AND network = c.network
               AND inviter_key = ? AND invitee_key = ? AND status IN ('PENDING','CONFIRMED'))
        AND NOT EXISTS (WITH RECURSIVE descendants(wallet_key) AS (
             VALUES (?) UNION SELECT h.invitee_key FROM warmup_reward_eligibilities h
               JOIN descendants d ON h.inviter_key=d.wallet_key
               WHERE h.campaign_id=c.campaign_id AND h.network=c.network AND h.status IN ('PENDING','CONFIRMED')
             ) SELECT 1 FROM descendants WHERE wallet_key=?)
        AND EXISTS (SELECT 1 FROM warmup_reservations invitee
             JOIN warmup_reservations inviter ON inviter.round_id = invitee.round_id
             WHERE invitee.round_id = ? AND invitee.wallet_key = ? AND invitee.status = 'ACTIVE'
               AND invitee.wallet_active = 1 AND inviter.wallet_key = ? AND inviter.status = 'ACTIVE'
               AND (invitee.referrer_tg_id = inviter.tg_user_id
                 OR (inviter.tg_user_id = inviter.wallet_key AND ${matchesWallet('invitee.referrer_tg_id')})))
        AND (? = 0 OR NOT EXISTS (SELECT 1 FROM user_chests ch JOIN warmup_reservations inviter
              ON inviter.tg_user_id=ch.owner_user_id AND inviter.round_id=ch.slot_index
              WHERE ch.source='WARMUP_ROUND' AND inviter.round_id=? AND inviter.wallet_key=?))
    `).bind(id, roundId, inviterKey, inviteeKey, roundId, inviteeKey, nowSec,
      nowSec + WARMUP_REWARD_CAMPAIGN.confirmationSeconds, nowSec,
      campaignId, network, inviterKey, WARMUP_REWARD_CAMPAIGN.campaignLimit,
      inviterKey, roundId, WARMUP_REWARD_CAMPAIGN.perRoundLimit,
      inviteeKey, inviterKey, inviteeKey, inviterKey, roundId, inviteeKey, inviterKey, walletForms(inviterKey),
      excludeLegacyChest ? 1 : 0, roundId, inviterKey);
    return { id, statement };
  }

  async reserve(args, nowSec) {
    const { id, statement } = this.buildReserveStatement(args, nowSec);
    const result = await statement.run();
    return Number(result?.meta?.changes || 0) === 1 ? id : null;
  }

  async cancelPending({ campaignId, network, roundId, inviteeKey }, nowSec) {
    if (network === 'mainnet' && parseTonAddress(inviteeKey)?.testOnly) throw new Error('invalid reward cancellation');
    inviteeKey = normalizeTonAddress(inviteeKey) || inviteeKey;
    const result = await this.db.prepare(`UPDATE warmup_reward_eligibilities
      SET status = 'CANCELLED', updated_at = ?
      WHERE campaign_id = ? AND network = ? AND round_id = ? AND invitee_key = ? AND status = 'PENDING'`)
      .bind(nowSec, campaignId, network, roundId, inviteeKey).run();
    return Number(result?.meta?.changes || 0) === 1;
  }

  // Internal only until every mint path accounts for global supply reservations.
  async confirm({ campaignId, network, eligibilityId }, nowSec, randomUint32) {
    if (!campaignId || !['mainnet', 'testnet'].includes(network) || !eligibilityId ||
        !Number.isSafeInteger(nowSec) || nowSec < 0) throw new Error('invalid reward confirmation');
    const readHold = () => this.db.prepare(`SELECT * FROM warmup_reward_eligibilities
      WHERE eligibility_id = ? AND campaign_id = ? AND network = ?`).bind(eligibilityId, campaignId, network).first();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const hold = await readHold();
      if (!hold) return null;
      if (hold.status === 'CONFIRMED') return { status: 'CONFIRMED', tier: hold.prize_tier };
      if (hold.status !== 'PENDING' || nowSec < hold.confirm_after) return null;
      const inventory = await this.db.prepare(`SELECT tier, initial_count, allocated_count
        FROM warmup_reward_inventory WHERE campaign_id = ?`).bind(campaignId).all();
      const counts = Object.fromEntries(['T1', 'T2', 'T3', 'T4'].map(tier => [tier, 0]));
      for (const row of inventory.results || []) counts[row.tier] = Number(row.initial_count) - Number(row.allocated_count);
      const tier = selectWarmupPrize(counts, randomUint32);
      if (!tier) {
        // A parallel confirmation may have taken the last prize for this hold
        // between our two reads. Reuse only its persisted outcome.
        const current = await readHold();
        if (current?.status === 'CONFIRMED') return { status: 'CONFIRMED', tier: current.prize_tier };
        if (current?.status !== 'PENDING') return null;
        throw new Error('reward inventory exhausted');
      }
      const allocated = Number(inventory.results.find(row => row.tier === tier).allocated_count);
      try {
        await this.db.batch([
          ...buildSupplyConsumeStatements(this.db, {
            ownerType: 'WARMUP_POOL', ownerRef: campaignId, tier, count: 1, nowSec,
          }),
          ...buildSupplyReserveStatements(this.db, {
            ownerType: 'WARMUP', ownerRef: eligibilityId, requirements: { [tier]: 1 },
            roundId: Number(hold.round_id), nowSec,
          }),
          this.db.prepare(`UPDATE warmup_reward_inventory SET allocated_count = allocated_count + 1
            WHERE campaign_id = ? AND tier = ? AND allocated_count = ? AND allocated_count < initial_count
            AND EXISTS (SELECT 1 FROM warmup_reward_eligibilities h JOIN warmup_reservations r
              ON r.round_id = h.round_id AND r.wallet_key = h.invitee_key
              JOIN warmup_reservations inviter ON inviter.round_id=h.round_id AND inviter.wallet_key=h.inviter_key
              WHERE h.eligibility_id = ? AND h.campaign_id = ? AND h.network = ? AND h.status = 'PENDING'
                AND h.confirm_after <= ? AND r.status = 'ACTIVE' AND r.wallet_active = 1
                AND inviter.status = 'ACTIVE' AND inviter.wallet_active = 1
                AND r.reward_reservation_epoch = h.reservation_version)`)
            .bind(campaignId, tier, allocated, eligibilityId, campaignId, network, nowSec),
          this.db.prepare(`UPDATE warmup_reward_eligibilities SET status = 'CONFIRMED', prize_tier = ?, next_attempt_at=0, attempt_count=0, updated_at = ?
            WHERE eligibility_id = ? AND campaign_id = ? AND network = ? AND status = 'PENDING' AND changes() = 1`)
            .bind(tier, nowSec, eligibilityId, campaignId, network),
          this.db.prepare(`INSERT INTO quest_card_events(event_id, card_id, event_type, actor_user_id, detail_json, created_at)
            VALUES (?, NULL, CASE WHEN changes() = 1 THEN 'WARMUP_REWARD_CONFIRMED' ELSE NULL END, ?, ?, ?)`)
            .bind(`qce_${randomHex(12)}`, hold.inviter_key, JSON.stringify({ campaignId, eligibilityId, tier }), nowSec),
        ]);
        return { status: 'CONFIRMED', tier };
      } catch (error) {
        if (!/NOT NULL constraint failed|UNIQUE constraint failed/i.test(String(error?.message || error))) throw error;
        const fresh = await this.db.prepare(`SELECT r.status, r.wallet_active, r.reward_reservation_epoch,
          inviter.status AS inviter_status, inviter.wallet_active AS inviter_active
          FROM warmup_reservations r LEFT JOIN warmup_reservations inviter
            ON inviter.round_id=r.round_id AND inviter.wallet_key=?
          WHERE r.round_id = ? AND r.wallet_key = ?`).bind(hold.inviter_key, hold.round_id, hold.invitee_key).first();
        if (!fresh || fresh.status !== 'ACTIVE' || Number(fresh.wallet_active) !== 1 ||
            fresh.inviter_status !== 'ACTIVE' || Number(fresh.inviter_active) !== 1 ||
            Number(fresh.reward_reservation_epoch) !== Number(hold.reservation_version)) return null;
      }
    }
    throw new Error('reward confirmation conflict');
  }

  // Caller must authenticate inviterKey and apply the same network and pilot guards
  // as other card issuance endpoints. This method is not exposed as a route yet.
  async claim({ campaignId, network, eligibilityId, inviterKey, walletAddress, cardEngine }, nowSec) {
    if (!campaignId || !['mainnet', 'testnet'].includes(network) || !eligibilityId || !inviterKey ||
        !walletAddress || !cardEngine || !Number.isSafeInteger(nowSec) || nowSec < 0) throw new Error('invalid reward claim');
    if (typeof walletAddress !== 'string' || (network === 'mainnet' && parseTonAddress(walletAddress)?.testOnly) ||
        normalizeTonAddress(walletAddress) !== inviterKey) throw new Error('reward wallet mismatch');
    const hold = await this.db.prepare(`SELECT * FROM warmup_reward_eligibilities
      WHERE campaign_id=? AND network=? AND eligibility_id=? AND inviter_key=? AND status='CONFIRMED'`)
      .bind(campaignId, network, eligibilityId, inviterKey).first();
    if (!hold) return null;
    const findCard = () => this.db.prepare(`SELECT card_id AS cardId, tier FROM quest_cards
      WHERE source_kind='WARMUP_REWARD' AND source_ref=? LIMIT 1`)
      .bind(eligibilityId).first();
    const previous = await findCard();
    if (previous) return previous;
    try {
      const card = await cardEngine.mintCard({
        userId: inviterKey, walletAddress, tier: hold.prize_tier, tradable: true, fusable: true,
        sourceKind: 'WARMUP_REWARD', sourceRef: eligibilityId, roundId: Number(hold.round_id),
        supplyReservation: { ownerType: 'WARMUP', ownerRef: eligibilityId, batchRoundId: Number(hold.round_id) },
      }, nowSec);
      return { cardId: card.cardId, tier: card.tier };
    } catch (error) {
      const existing = await findCard();
      if (existing) return existing;
      throw error;
    }
  }

  async processDue({ campaignId, network, cardEngine, limit = 20 }, nowSec) {
    if (!campaignId || !['mainnet', 'testnet'].includes(network) || !cardEngine ||
        !Number.isSafeInteger(nowSec) || nowSec < 0) throw new Error('invalid reward processing request');
    const size = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    const summary = { confirmed: 0, cancelled: 0, delivered: 0, errors: 0 };
    const postpone = async (id) => {
      await this.db.prepare(`UPDATE warmup_reward_eligibilities SET attempt_count=attempt_count+1,
        next_attempt_at=?, updated_at=? WHERE campaign_id=? AND network=? AND eligibility_id=?
        AND status IN ('PENDING','CONFIRMED')`).bind(nowSec + 60, nowSec, campaignId, network, id).run();
    };
    const due = await this.db.prepare(`SELECT eligibility_id FROM warmup_reward_eligibilities
      WHERE campaign_id=? AND network=? AND status='PENDING' AND confirm_after<=? AND next_attempt_at<=?
      ORDER BY confirm_after,eligibility_id LIMIT ?`).bind(campaignId, network, nowSec, nowSec, size).all();
    for (const row of due.results || []) {
      try {
        const result = await this.confirm({ campaignId, network, eligibilityId: row.eligibility_id }, nowSec);
        if (result?.status === 'CONFIRMED') summary.confirmed += 1;
        else {
          const cancelled = await this.db.prepare(`UPDATE warmup_reward_eligibilities SET status='CANCELLED',updated_at=?
            WHERE campaign_id=? AND network=? AND eligibility_id=? AND status='PENDING'
              AND NOT EXISTS (SELECT 1 FROM warmup_reservations r
                JOIN warmup_reservations inviter ON inviter.round_id=r.round_id AND inviter.wallet_key=warmup_reward_eligibilities.inviter_key
                WHERE r.round_id=warmup_reward_eligibilities.round_id AND r.wallet_key=warmup_reward_eligibilities.invitee_key
                  AND r.status='ACTIVE' AND r.wallet_active=1
                  AND inviter.status='ACTIVE' AND inviter.wallet_active=1
                  AND r.reward_reservation_epoch=warmup_reward_eligibilities.reservation_version)`)
            .bind(nowSec, campaignId, network, row.eligibility_id).run();
          summary.cancelled += Number(cancelled?.meta?.changes || 0);
        }
      } catch { summary.errors += 1; await postpone(row.eligibility_id); }
    }
    const undelivered = await this.db.prepare(`SELECT h.eligibility_id,h.inviter_key FROM warmup_reward_eligibilities h
      WHERE h.campaign_id=? AND h.network=? AND h.status='CONFIRMED' AND h.next_attempt_at<=? AND NOT EXISTS (
        SELECT 1 FROM quest_cards c WHERE c.source_kind='WARMUP_REWARD' AND c.source_ref=h.eligibility_id)
      ORDER BY h.updated_at,h.eligibility_id LIMIT ?`).bind(campaignId, network, nowSec, size).all();
    for (const row of undelivered.results || []) {
      try {
        const card = await this.claim({ campaignId, network, eligibilityId: row.eligibility_id,
          inviterKey: row.inviter_key, walletAddress: row.inviter_key, cardEngine }, nowSec);
        if (card) summary.delivered += 1;
      } catch { summary.errors += 1; await postpone(row.eligibility_id); }
    }
    return summary;
  }
}

export async function runWarmupRewardJobs({ db, network, cardEngine, nowSec, limit = 20 }) {
  if (!db || !['mainnet', 'testnet'].includes(network) || !cardEngine || !Number.isSafeInteger(nowSec)) {
    throw new Error('invalid reward job context');
  }
  const campaigns = await db.prepare(`SELECT campaign_id FROM warmup_reward_campaigns
    WHERE network=? AND status IN ('OPEN','CLOSED') AND EXISTS (
      SELECT 1 FROM warmup_reward_eligibilities h WHERE h.campaign_id=warmup_reward_campaigns.campaign_id
        AND h.network=warmup_reward_campaigns.network AND h.status IN ('PENDING','CONFIRMED'))
    ORDER BY campaign_id LIMIT 10`).bind(network).all();
  const ledger = new D1WarmupRewardHolds({ db });
  const summary = { campaigns: 0, confirmed: 0, cancelled: 0, delivered: 0, errors: 0 };
  for (const campaign of campaigns.results || []) {
    const result = await ledger.processDue({ campaignId: campaign.campaign_id, network, cardEngine, limit }, nowSec);
    summary.campaigns += 1;
    for (const key of ['confirmed', 'cancelled', 'delivered', 'errors']) summary[key] += result[key];
  }
  return summary;
}
