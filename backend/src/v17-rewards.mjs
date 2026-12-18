// A9 Protocol v17.3 — Pass-Round Stake Referral Credits & Per-Round Equal Airdrop Draws.
// Strictly reuses 0014_v17_price_unlock.sql tables (stake_referral_credits, round_jackpot_draws)
// and promo_budget_ledger buckets (stake_referral: 200,000,000 A9, round_airdrop: 50,000,000 A9).
import { addressKey, addressAliases, normalizeTonAddress } from './ton-address.mjs';
import { BudgetError } from './promo-budget.mjs';
import {
  computeStakeReferralCards,
  STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND,
  ROUND_AIRDROP_CARD_REWARDS,
  normalizePromoCardSpecs,
  sumCardsT1Equivalent,
} from './quest-card-engine.mjs';

export const STAKE_REFERRAL_BPS = 800n;
export const BPS_DENOMINATOR = 10000n;
export const DEFAULT_AIRDROP_PRIZE_RAW = (100_000n * 1_000_000_000n).toString();

const changes = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);

export class V17RewardError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function maskWalletAddress(addr) {
  const s = String(addr || '').trim();
  if (!s) return '—';
  if (s.length <= 10) return s;
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function buildStakeReferralCreditId(roundId, refereeWallet) {
  const rId = Number(roundId);
  const refKey = addressKey(refereeWallet);
  return `stake_ref:${rId}:${refKey}`;
}

export function computeStakeReferralCommissionRaw(refereeRewardRaw) {
  let reward;
  try {
    reward = BigInt(String(refereeRewardRaw ?? '0'));
  } catch {
    throw new V17RewardError('BAD_AMOUNT', 'refereeRewardRaw must be an integer string');
  }
  if (reward <= 0n) {
    throw new V17RewardError('BAD_AMOUNT', 'refereeRewardRaw must be positive');
  }
  return (reward * STAKE_REFERRAL_BPS) / BPS_DENOMINATOR;
}

/**
 * Deterministic equal-probability winner selection using SHA-256(seedHash + ":" + roundId).
 * Deduplicates participants by canonical addressKey and sorts lexicographically for full auditability.
 */
export async function pickDeterministicAirdropWinner(roundId, participants, seedHash) {
  const rId = Number(roundId);
  if (!Number.isInteger(rId) || rId < 1) {
    throw new V17RewardError('BAD_ROUND_ID', 'roundId must be a positive integer');
  }
  const cleanSeed = String(seedHash || '').trim();
  if (!cleanSeed) {
    throw new V17RewardError('BAD_SEED_HASH', 'seedHash is required');
  }
  if (!Array.isArray(participants) || participants.length === 0) {
    throw new V17RewardError('NO_PARTICIPANTS', 'at least one participant wallet is required');
  }

  const byKey = new Map();
  for (const raw of participants) {
    const w = String(raw || '').trim();
    if (!w) continue;
    if (!normalizeTonAddress(w)) {
      throw new V17RewardError('BAD_WALLET', 'every participant must be a valid TON address');
    }
    const key = addressKey(w);
    if (!byKey.has(key)) byKey.set(key, w);
  }
  const sortedKeys = Array.from(byKey.keys()).sort();
  if (sortedKeys.length === 0) {
    throw new V17RewardError('NO_PARTICIPANTS', 'at least one valid participant wallet is required');
  }

  const input = new TextEncoder().encode(`${cleanSeed}:${rId}`);
  const hashBuf = await crypto.subtle.digest('SHA-256', input);
  const bytes = new Uint8Array(hashBuf);
  let idxNum = 0n;
  for (let i = 0; i < 8; i += 1) {
    idxNum = (idxNum << 8n) | BigInt(bytes[i]);
  }
  const winnerIdx = Number(idxNum % BigInt(sortedKeys.length));
  return {
    winnerWallet: byKey.get(sortedKeys[winnerIdx]),
    winnerKey: sortedKeys[winnerIdx],
    participantCount: sortedKeys.length,
    winnerIndex: winnerIdx,
  };
}

function validateWalletPair(referrerWallet, refereeWallet) {
  const ref = String(referrerWallet || '').trim();
  const fee = String(refereeWallet || '').trim();
  if (!ref || !fee) {
    throw new V17RewardError('BAD_WALLET', 'referrerWallet and refereeWallet are required');
  }
  if (!normalizeTonAddress(ref) || !normalizeTonAddress(fee)) {
    throw new V17RewardError('BAD_WALLET', 'referrerWallet and refereeWallet must be valid TON addresses');
  }
  if (addressKey(ref) === addressKey(fee)) {
    throw new V17RewardError('SELF_REFERRAL', 'referrerWallet cannot equal refereeWallet');
  }
  return { referrerWallet: ref, refereeWallet: fee };
}

function parsePositiveBigInt(val, label) {
  let n;
  try {
    n = BigInt(String(val ?? '0'));
  } catch {
    throw new V17RewardError('BAD_AMOUNT', `${label} must be an integer string`);
  }
  if (n <= 0n) throw new V17RewardError('BAD_AMOUNT', `${label} must be positive`);
  return n;
}

function cardRewardFields(row) {
  if (Array.isArray(row.cards)) return { rewardMode: 'QUEST_CARDS', cards: row.cards };
  if (row.reward_cards_json == null) return {};
  let cards = [];
  try { cards = normalizePromoCardSpecs(JSON.parse(row.reward_cards_json)); } catch {}
  return { rewardMode: 'QUEST_CARDS', cards, deliveryStatus: row.reward_job_status };
}

function formatCreditRow(r, { maskReferee = true } = {}) {
  return {
    creditId: String(r.creditId ?? r.credit_id),
    roundId: Number(r.roundId ?? r.round_id),
    referrerWallet: String(r.referrerWallet ?? r.referrer_wallet),
    refereeWallet: maskReferee
      ? maskWalletAddress(r.refereeWallet ?? r.referee_wallet)
      : String(r.refereeWallet ?? r.referee_wallet),
    refereeRewardRaw: String(r.refereeRewardRaw ?? r.referee_reward_raw),
    commissionRaw: String(r.commissionRaw ?? r.commission_raw),
    status: String(r.status || 'PENDING'),
    createdAt: Number(r.createdAt ?? r.created_at ?? 0),
    ...cardRewardFields(r),
  };
}

function formatDrawRow(r, { maskWinner = true } = {}) {
  const rawWinner = String(r.winnerWallet ?? r.winner_wallet ?? '');
  return {
    roundId: Number(r.roundId ?? r.round_id),
    seedHash: String(r.seedHash ?? r.seed_hash),
    winnerWallet: maskWinner ? maskWalletAddress(rawWinner) : rawWinner,
    prizeRaw: String(r.prizeRaw ?? r.prize_raw),
    status: String(r.status || 'PENDING'),
    createdAt: Number(r.createdAt ?? r.created_at ?? 0),
    ...cardRewardFields(r),
  };
}

async function resolveBucketRemaining(budgetLedger, bucketKey) {
  try {
    const b = await budgetLedger?.readBucket?.(bucketKey);
    const capRaw = String(b?.capRaw ?? '');
    const remainingRaw = String(b?.remainingRaw ?? '');
    if (/^\d+$/.test(capRaw) && /^\d+$/.test(remainingRaw) && BigInt(remainingRaw) <= BigInt(capRaw)) {
      return { bucketCapRaw: capRaw, bucketRemainingRaw: remainingRaw, bucketStatus: 'AVAILABLE' };
    }
  } catch {
    console.warn('[a9-airdrop] public budget read failed');
  }
  return { bucketCapRaw: null, bucketRemainingRaw: null, bucketStatus: 'UNKNOWN' };
}

export class V17RewardEngine {
  constructor() {
    this.stakeReferralCredits = new Map(); // creditId -> row
    this.airdropDraws = new Map();         // roundId -> row
    this.stakeReferralCapUsed = new Map(); // `${roundId}:${referrerKey}` -> t1Eq
    this.auditLogs = [];
  }

  async settleStakeReferral(
    { roundId, referrerWallet, refereeWallet, refereeRewardRaw = null, stakeRaw = null, refereeStakeRaw = null, promoEngine = null, budgetLedger = null, questCardEngine = null, recipientUserId = null, identityStore = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const rId = Number(roundId);
    if (!Number.isInteger(rId) || rId < 1) {
      throw new V17RewardError('BAD_ROUND_ID', 'roundId must be a positive integer');
    }
    const pair = validateWalletPair(referrerWallet, refereeWallet);
    if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
      const effectiveStake = stakeRaw ?? refereeStakeRaw ?? refereeRewardRaw;
      const stakeBig = parsePositiveBigInt(effectiveStake, 'stakeRaw');
      const creditId = buildStakeReferralCreditId(rId, pair.refereeWallet);
      const existing = this.stakeReferralCredits.get(creditId);
      if (existing && existing.status === 'CREDITED') {
        return { ...formatCreditRow(existing, { maskReferee: false }), duplicate: true, budgetExhausted: false, rewardMode: 'QUEST_CARDS' };
      }
      const refKey = addressKey(pair.referrerWallet);
      const capKey = `${rId}:${refKey}`;
      const usedCap = Number(this.stakeReferralCapUsed.get(capKey) || 0);
      const remainingCap = Math.max(0, STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND - usedCap);
      const calc = computeStakeReferralCards(stakeBig.toString(), { remainingCapT1Eq: remainingCap });
      const uid = normalizeTonAddress(pair.referrerWallet) || refKey;
      if (calc.truncated) {
        this.auditLogs.push({
          type: 'STAKE_REFERRAL_CAP_TRUNCATED',
          roundId: rId,
          referrerWallet: pair.referrerWallet,
          refereeWallet: pair.refereeWallet,
          stakeRaw: stakeBig.toString(),
          rawCards: calc.rawCards,
          issuedCards: calc.cards,
          rawT1Eq: calc.rawT1Eq,
          issuedT1Eq: calc.t1Eq,
          createdAt: nowSec,
        });
      }
      let mintedCards = [];
      if (calc.cards.length > 0) {
        const issued = await questCardEngine.issuePromoCards(
          {
            channel: 'STAKE_REFERRAL',
            sourceRef: creditId,
            recipientUserId: uid,
            walletAddress: pair.referrerWallet,
            cards: calc.cards,
            roundId: rId,
          },
          nowSec,
        );
        mintedCards = issued.cards || [];
        this.stakeReferralCapUsed.set(capKey, usedCap + calc.t1Eq);
      }
      const rec = {
        creditId,
        roundId: rId,
        referrerWallet: pair.referrerWallet,
        refereeWallet: pair.refereeWallet,
        refereeRewardRaw: stakeBig.toString(),
        commissionRaw: '0',
        cards: calc.cards,
        status: 'CREDITED',
        createdAt: Number(nowSec),
      };
      this.stakeReferralCredits.set(creditId, rec);
      return {
        ...formatCreditRow(rec, { maskReferee: false }),
        duplicate: false,
        budgetExhausted: false,
        rewardMode: 'QUEST_CARDS',
        cards: calc.cards,
        mintedCards,
        truncated: calc.truncated,
        t1Eq: calc.t1Eq,
        rawT1Eq: calc.rawT1Eq,
      };
    }
    const rewardBig = parsePositiveBigInt(refereeRewardRaw, 'refereeRewardRaw');
    const commissionBig = computeStakeReferralCommissionRaw(rewardBig);
    const creditId = buildStakeReferralCreditId(rId, pair.refereeWallet);

    let rec = this.stakeReferralCredits.get(creditId);
    if (rec && rec.status === 'CREDITED') {
      return { ...formatCreditRow(rec, { maskReferee: false }), duplicate: true, budgetExhausted: false };
    }
    if (!rec) {
      rec = {
        creditId,
        roundId: rId,
        referrerWallet: pair.referrerWallet,
        refereeWallet: pair.refereeWallet,
        refereeRewardRaw: rewardBig.toString(),
        commissionRaw: commissionBig.toString(),
        status: 'PENDING',
        createdAt: Number(nowSec),
      };
      this.stakeReferralCredits.set(creditId, rec);
    }

    const effectiveCommission = BigInt(rec.commissionRaw);
    if (effectiveCommission <= 0n) {
      return { ...formatCreditRow(rec, { maskReferee: false }), duplicate: false, budgetExhausted: false };
    }

    let reserved = false;
    if (budgetLedger && typeof budgetLedger.reserve === 'function') {
      try {
        const rsv = await budgetLedger.reserve('stake_referral', effectiveCommission.toString(), nowSec);
        reserved = !rsv?.legacySkipped;
      } catch (e) {
        if (e instanceof BudgetError && e.code === 'PROMO_BUDGET_EXHAUSTED') {
          return { ...formatCreditRow(rec, { maskReferee: false }), duplicate: false, budgetExhausted: true };
        }
        throw e;
      }
    }

    if (rec.status !== 'PENDING') {
      if (reserved && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('stake_referral', effectiveCommission.toString(), nowSec);
      }
      return { ...formatCreditRow(rec, { maskReferee: false }), duplicate: true, budgetExhausted: false };
    }

    rec.status = 'CREDITED';
    try {
      if (promoEngine && typeof promoEngine.creditReward === 'function') {
        await promoEngine.creditReward(rec.referrerWallet, effectiveCommission, nowSec);
      }
    } catch (e) {
      rec.status = 'PENDING';
      if (reserved && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('stake_referral', effectiveCommission.toString(), nowSec);
      }
      throw e;
    }

    return { ...formatCreditRow(rec, { maskReferee: false }), duplicate: false, budgetExhausted: false };
  }

  async getUserStakeReferrals(walletAddress, { limit = 50 } = {}) {
    const cleanWallet = String(walletAddress || '').trim();
    if (!cleanWallet) {
      return {
        walletAddress: null,
        totalCommissionRaw: '0',
        creditedRaw: '0',
        pendingRaw: '0',
        count: 0,
        items: [],
      };
    }
    const targetKey = addressKey(cleanWallet);
    const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
    const matched = Array.from(this.stakeReferralCredits.values())
      .filter((r) => addressKey(r.referrerWallet) === targetKey)
      .sort((a, b) => (b.createdAt - a.createdAt) || (b.roundId - a.roundId));

    let totalCommission = 0n;
    let credited = 0n;
    let pending = 0n;
    for (const r of matched) {
      const c = BigInt(r.commissionRaw || '0');
      totalCommission += c;
      if (r.status === 'CREDITED') credited += c;
      else pending += c;
    }

    return {
      walletAddress: cleanWallet,
      totalCommissionRaw: totalCommission.toString(),
      creditedRaw: credited.toString(),
      pendingRaw: pending.toString(),
      count: matched.length,
      items: matched.slice(0, lim).map((r) => formatCreditRow(r, { maskReferee: true })),
    };
  }

  async drawRoundAirdrop(
    { roundId, participants, seedHash, prizeRaw = DEFAULT_AIRDROP_PRIZE_RAW, promoEngine = null, budgetLedger = null, questCardEngine = null, isJackpot = false, airdropTier = 'normal', recipientUserId = null, identityStore = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const rId = Number(roundId);
    if (!Number.isInteger(rId) || rId < 1) {
      throw new V17RewardError('BAD_ROUND_ID', 'roundId must be a positive integer');
    }
    if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
      const existing = this.airdropDraws.get(rId);
      if (existing && existing.status === 'CREDITED') {
        return { ...formatDrawRow(existing, { maskWinner: false }), duplicate: true, budgetExhausted: false, rewardMode: 'QUEST_CARDS' };
      }
      const picked = existing
        ? { winnerWallet: existing.winnerWallet }
        : await pickDeterministicAirdropWinner(rId, participants, seedHash);
      const jackpot = Boolean(isJackpot || String(airdropTier || '').toLowerCase() === 'jackpot');
      const cards = jackpot ? ROUND_AIRDROP_CARD_REWARDS.jackpot : ROUND_AIRDROP_CARD_REWARDS.normal;
      const uid = normalizeTonAddress(picked.winnerWallet) || addressKey(picked.winnerWallet);
      const issued = await questCardEngine.issuePromoCards(
        {
          channel: 'ROUND_AIRDROP',
          sourceRef: `airdrop:${rId}`,
          recipientUserId: uid,
          walletAddress: picked.winnerWallet,
          cards,
          roundId: rId,
        },
        nowSec,
      );
      const rec = {
        roundId: rId,
        seedHash: String(seedHash).trim(),
        winnerWallet: picked.winnerWallet,
        prizeRaw: '0',
        cards,
        status: 'CREDITED',
        createdAt: Number(nowSec),
      };
      this.airdropDraws.set(rId, rec);
      return {
        ...formatDrawRow(rec, { maskWinner: false }),
        duplicate: Boolean(issued.alreadyCompleted),
        budgetExhausted: false,
        rewardMode: 'QUEST_CARDS',
        airdropTier: jackpot ? 'jackpot' : 'normal',
        cards,
        mintedCards: issued.cards || [],
      };
    }
    const prizeBig = parsePositiveBigInt(prizeRaw, 'prizeRaw');
    if (!promoEngine || typeof promoEngine.creditReward !== 'function') {
      throw new V17RewardError('PROMO_ENGINE_REQUIRED', 'promoEngine is required for round airdrop draw');
    }

    let rec = this.airdropDraws.get(rId);
    if (rec && rec.status === 'CREDITED') {
      return { ...formatDrawRow(rec, { maskWinner: false }), duplicate: true, budgetExhausted: false };
    }
    if (!rec) {
      const picked = await pickDeterministicAirdropWinner(rId, participants, seedHash);
      rec = {
        roundId: rId,
        seedHash: String(seedHash).trim(),
        winnerWallet: picked.winnerWallet,
        prizeRaw: prizeBig.toString(),
        status: 'PENDING',
        createdAt: Number(nowSec),
      };
      this.airdropDraws.set(rId, rec);
    } else if (rec.status === 'PENDING' && rec.prizeRaw !== prizeBig.toString()) {
      rec.prizeRaw = prizeBig.toString();
    }

    const effectivePrize = BigInt(rec.prizeRaw);
    let reserved = false;
    if (budgetLedger && typeof budgetLedger.reserve === 'function') {
      try {
        const rsv = await budgetLedger.reserve('round_airdrop', effectivePrize.toString(), nowSec);
        reserved = !rsv?.legacySkipped;
      } catch (e) {
        if (e instanceof BudgetError && e.code === 'PROMO_BUDGET_EXHAUSTED') {
          return { ...formatDrawRow(rec, { maskWinner: false }), duplicate: false, budgetExhausted: true };
        }
        throw e;
      }
    }

    if (rec.status !== 'PENDING') {
      if (reserved && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('round_airdrop', effectivePrize.toString(), nowSec);
      }
      return { ...formatDrawRow(rec, { maskWinner: false }), duplicate: true, budgetExhausted: false };
    }

    rec.status = 'CREDITED';
    try {
      if (promoEngine && typeof promoEngine.creditReward === 'function') {
        await promoEngine.creditReward(rec.winnerWallet, effectivePrize, nowSec);
      }
    } catch (e) {
      rec.status = 'PENDING';
      if (reserved && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('round_airdrop', effectivePrize.toString(), nowSec);
      }
      throw e;
    }

    return { ...formatDrawRow(rec, { maskWinner: false }), duplicate: false, budgetExhausted: false };
  }

  async listAirdropDraws({ roundId = null, limit = 20, budgetLedger = null } = {}) {
    const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    let rows = Array.from(this.airdropDraws.values());
    if (roundId !== null && roundId !== undefined && String(roundId).trim() !== '') {
      const rId = Number(roundId);
      rows = rows.filter((r) => r.roundId === rId);
    }
    rows.sort((a, b) => b.roundId - a.roundId);
    const bucket = await resolveBucketRemaining(budgetLedger, 'round_airdrop');
    return {
      items: rows.slice(0, lim).map((r) => formatDrawRow(r, { maskWinner: true })),
      ...bucket,
    };
  }
}

// Source and tier survive transfers and fusion. Never infer original delivery
// from the current owner or the subset of cards still in circulation.
const rewardReceiptFields = `j.cards_json AS reward_cards_json, j.status AS reward_job_status,
  j.recipient_user_id AS reward_recipient,
  (SELECT json_group_array(q.tier) FROM quest_cards q
   WHERE q.source_kind = j.channel AND q.source_ref = j.source_ref) AS issued_tiers_json`;
const referralJobJoin = `LEFT JOIN quest_card_promo_jobs j
  ON j.channel = 'STAKE_REFERRAL' AND j.source_ref = c.credit_id`;
const receiptConflict = () => new V17RewardError('REWARD_RECEIPT_CONFLICT', 'Inconsistent card delivery receipt');

function checkedAward(row) {
  if (row.reward_job_status !== 'COMPLETED') throw receiptConflict();
  let cards;
  try { cards = JSON.parse(row.reward_cards_json); } catch { throw receiptConflict(); }
  if (!Array.isArray(cards)) throw receiptConflict();
  const issued = new Map();
  for (const tier of JSON.parse(row.issued_tiers_json)) issued.set(tier, (issued.get(tier) || 0) + 1);
  for (const card of cards) {
    if (!['T1', 'T2', 'T3'].includes(card?.tier) || issued.get(card.tier) !== card.count ||
        !Number.isSafeInteger(card.count) || card.tradable !== true || card.fusable !== true) throw receiptConflict();
    issued.delete(card.tier);
  }
  if (issued.size) throw receiptConflict();
  return normalizePromoCardSpecs(cards);
}

function referralAmounts(row, cards) {
  if (!/^[1-9][0-9]*$/.test(row.referee_reward_raw)) throw receiptConflict();
  const t1Eq = sumCardsT1Equivalent(cards);
  const { rawT1Eq } = computeStakeReferralCards(row.referee_reward_raw);
  if (t1Eq > Math.min(rawT1Eq, STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND)) throw receiptConflict();
  return { t1Eq, rawT1Eq, truncated: t1Eq < rawT1Eq };
}

// A repeat caller did not mint the original award again.
function replayCardReward(row, channel) {
  if (row?.status !== 'CREDITED') throw receiptConflict();
  const referral = channel === 'STAKE_REFERRAL';
  const prior = referral ? formatCreditRow(row, { maskReferee: false }) : formatDrawRow(row, { maskWinner: false });
  const replay = { ...prior, duplicate: true, budgetExhausted: false, mintedCards: [] };
  // A positive token payment predates card rewards. A zero payment requires a job.
  if (row.reward_job_status == null && /^[1-9][0-9]*$/.test(referral ? prior.commissionRaw : prior.prizeRaw)) return replay;
  const recipient = normalizeTonAddress(referral ? prior.referrerWallet : prior.winnerWallet);
  if (!recipient || normalizeTonAddress(row.reward_recipient) !== recipient) throw receiptConflict();
  const cards = checkedAward(row);
  if (referral) return { ...replay, ...referralAmounts(row, cards) };
  const airdropTier = Object.keys(ROUND_AIRDROP_CARD_REWARDS).find(tier =>
    JSON.stringify(ROUND_AIRDROP_CARD_REWARDS[tier]) === JSON.stringify(cards));
  if (!airdropTier) throw receiptConflict();
  return { ...replay, airdropTier };
}

// Read counters and source receipts from one D1 snapshot. The original credit
// ties a legacy TG job to this wallet for the cap only, never for user identity.
async function readReferralCap(db, roundId, wallet, capKey) {
  const key = normalizeTonAddress(wallet);
  const aliases = addressAliases(wallet);
  const forms = [...new Set([...aliases, key.toUpperCase(), ...aliases.map(a => a.replaceAll('-', '+').replaceAll('_', '/'))])];
  const placeholders = forms.map(() => '?').join(',');
  const [counter, history] = await db.batch([
    db.prepare('SELECT used_t1_eq FROM v17_stake_referral_caps WHERE round_id=? AND referrer_key=?')
      .bind(roundId, capKey),
    db.prepare(
      `SELECT c.referrer_wallet, c.referee_reward_raw, ${rewardReceiptFields}, old.used_t1_eq AS old_used
       FROM stake_referral_credits c INDEXED BY idx_stake_referral_credits_referrer
       ${referralJobJoin}
       LEFT JOIN v17_stake_referral_caps old ON old.round_id = c.round_id AND old.referrer_key = 'tg:' || j.recipient_user_id
       WHERE c.referrer_wallet IN (
         SELECT value FROM json_each(?)
         UNION
         -- Legacy TG batches can contain mixed-case raw hex. Only search the
         -- affected round when a TG counter exists. Never fold Base64 case.
         SELECT h.referrer_wallet FROM stake_referral_credits h INDEXED BY idx_stake_referral_credits_round
         WHERE h.round_id = ? AND h.status = 'CREDITED' AND lower(trim(h.referrer_wallet)) = ?
           AND EXISTS (SELECT 1 FROM v17_stake_referral_caps
                       WHERE round_id = ? AND referrer_key GLOB 'tg:*')
       ) AND c.round_id = ?
         AND (c.referrer_wallet != '' OR j.recipient_user_id IN (${placeholders}))
         AND c.status = 'CREDITED' AND c.commission_raw = '0'
         AND (j.cards_json IS NOT '[]' OR j.status IS NOT 'COMPLETED' OR EXISTS (
           SELECT 1 FROM quest_cards q WHERE q.source_kind = 'STAKE_REFERRAL' AND q.source_ref = c.credit_id))
       LIMIT ?`,
    ).bind(JSON.stringify([...forms, '']), roundId, key, roundId, roundId, ...forms,
      STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND + 1),
  ]);
  const recorded = counter.results[0]?.used_t1_eq;
  const legacy = new Map();
  let usedCap = 0;
  for (const row of history.results) {
    if (!row.referrer_wallet) throw receiptConflict();
    const { t1Eq } = referralAmounts(row, checkedAward(row));
    if (normalizeTonAddress(row.reward_recipient) !== key) {
      if (!/^[1-9][0-9]*$/.test(row.reward_recipient) || row.old_used == null) throw receiptConflict();
      const remaining = legacy.get(row.reward_recipient) ?? row.old_used;
      legacy.set(row.reward_recipient, remaining - t1Eq);
    }
    usedCap += t1Eq;
  }
  if (history.results.length > STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND ||
      [...legacy.values()].some(remaining => remaining !== 0) || usedCap > STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND ||
      (recorded != null && recorded !== usedCap)) throw receiptConflict();
  return { hasCapRow: recorded != null, usedCap };
}

export class D1V17RewardEngine {
  constructor({ db }) {
    if (!db) throw new Error('Cloudflare D1 binding (env.DB) is required');
    this.db = db;
  }

  /**
   * 原子单事务落库：在同一 D1 db.batch() 内同时完成「预算扣减 + 记录置 CREDITED + promo_balances 累加」，
   * 杜绝三步非原子写库导致的双发、永久吞奖或预算泄漏。
   */
  async _atomicBatchCredit({
    table,
    idCol,
    idVal,
    bucketKey,
    targetWallet,
    amountBig,
    budgetLedger,
    nowSec,
  }) {
    const walletKey = addressKey(targetWallet);
    const aliases = Array.from(new Set([walletKey, targetWallet, ...addressAliases(targetWallet)].filter(Boolean)));
    const placeholders = aliases.map(() => '?').join(', ');

    for (let attempt = 0; attempt < 8; attempt += 1) {
      // 确保目标钱包在 promo_balances 存在余额行
      let balRow = await this.db
        .prepare(`SELECT wallet_address, claimable_raw FROM promo_balances WHERE wallet_address IN (${placeholders}) LIMIT 1`)
        .bind(...aliases)
        .first();
      if (!balRow) {
        await this.db
          .prepare(
            `INSERT OR IGNORE INTO promo_balances (wallet_address, claimable_raw, total_claimed_raw, updated_at)
             VALUES (?, '0', '0', ?)`,
          )
          .bind(walletKey, nowSec)
          .run();
        balRow = await this.db
          .prepare(`SELECT wallet_address, claimable_raw FROM promo_balances WHERE wallet_address IN (${placeholders}) LIMIT 1`)
          .bind(...aliases)
          .first();
      }
      if (!balRow) continue;

      const balWallet = String(balRow.wallet_address);
      const curClaimableStr = String(balRow.claimable_raw || '0');
      const nextClaimableStr = (BigInt(curClaimableStr) + amountBig).toString();

      let budgetPrep = null;
      if (budgetLedger && typeof budgetLedger.prepareAtomicReserve === 'function') {
        budgetPrep = await budgetLedger.prepareAtomicReserve(bucketKey, amountBig.toString(), nowSec);
      }

      const stmts = [];
      // 1) 状态 PENDING -> CREDITED（附带余额与预算快照守卫，防止任何半提交）
      const guardSql =
        ` AND EXISTS (SELECT 1 FROM promo_balances WHERE wallet_address = ? AND claimable_raw = ?)` +
        (budgetPrep ? budgetPrep.guardSql : '');
      const guardArgs = [balWallet, curClaimableStr, ...(budgetPrep ? budgetPrep.guardArgs : [])];
      stmts.push(
        this.db
          .prepare(
            `UPDATE ${table}
             SET status = CASE
               WHEN status = 'PENDING'${guardSql} THEN 'CREDITED'
               ELSE NULL
             END
             WHERE ${idCol} = ?`,
          )
          .bind(...guardArgs, idVal),
      );

      // 2) 预算扣减（仅当主记录已转为 CREDITED 时执行）
      if (budgetPrep) {
        stmts.push(
          this.db
            .prepare(
              `UPDATE promo_budget_ledger
               SET spent_raw = CASE
                     WHEN spent_raw = ?
                      AND EXISTS (SELECT 1 FROM ${table} WHERE ${idCol} = ? AND status = 'CREDITED')
                     THEN ?
                     ELSE NULL
                   END,
                   updated_at = ?
               WHERE bucket_key = ?`,
            )
            .bind(budgetPrep.curSpentStr, idVal, budgetPrep.nextSpentStr, nowSec, budgetPrep.bucketKey),
        );
      }

      // 3) promo_balances 累加（仅当主记录已转为 CREDITED 时执行）
      stmts.push(
        this.db
          .prepare(
            `UPDATE promo_balances
             SET claimable_raw = CASE
                   WHEN claimable_raw = ?
                    AND EXISTS (SELECT 1 FROM ${table} WHERE ${idCol} = ? AND status = 'CREDITED')
                   THEN ?
                   ELSE NULL
                 END,
                 updated_at = ?
             WHERE wallet_address = ?`,
          )
          .bind(curClaimableStr, idVal, nextClaimableStr, nowSec, balWallet),
      );

      try {
        const res = await this.db.batch(stmts);
        if (changes(res?.[0]) === 1 && changes(res?.[stmts.length - 1]) === 1) {
          return { credited: true, duplicate: false };
        }
      } catch (e) {
        if (!/NOT NULL|UNIQUE|constraint/i.test(String(e?.message || e))) throw e;
        // 并发冲突：先检查目标行是否已被并发请求成功置为 CREDITED
        const cur = await this.db
          .prepare(`SELECT status FROM ${table} WHERE ${idCol} = ? LIMIT 1`)
          .bind(idVal)
          .first();
        if (cur && String(cur.status) === 'CREDITED') {
          return { credited: false, duplicate: true };
        }
        continue;
      }
    }
    throw new V17RewardError('CONFLICT', 'reward settlement CAS conflict, please retry');
  }

  async settleStakeReferral(
    { roundId, referrerWallet, refereeWallet, refereeRewardRaw = null, stakeRaw = null, refereeStakeRaw = null, promoEngine = null, budgetLedger = null, questCardEngine = null, recipientUserId = null, identityStore = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const rId = Number(roundId);
    if (!Number.isInteger(rId) || rId < 1) {
      throw new V17RewardError('BAD_ROUND_ID', 'roundId must be a positive integer');
    }
    const pair = validateWalletPair(referrerWallet, refereeWallet);
    if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
      const creditId = buildStakeReferralCreditId(rId, pair.refereeWallet);
      const readCredit = () => this.db.prepare(
        `SELECT c.*, ${rewardReceiptFields}
         FROM stake_referral_credits c ${referralJobJoin}
         WHERE c.credit_id = ? LIMIT 1`,
      ).bind(creditId).first();
      const existing = await readCredit();
      if (existing && String(existing.status) === 'CREDITED') {
        return replayCardReward(existing, 'STAKE_REFERRAL');
      }
      const refKey = addressKey(pair.referrerWallet);
      const pendingBind = existing?.status === 'PENDING_BIND';
      if (pendingBind && addressKey(existing.referrer_wallet) !== refKey) {
        throw new V17RewardError('REFERRAL_CONFLICT', 'Pending referral is assigned to a different wallet');
      }
      const effectiveStake = pendingBind ? existing.referee_reward_raw : (stakeRaw ?? refereeStakeRaw ?? refereeRewardRaw);
      const stakeBig = parsePositiveBigInt(effectiveStake, 'stakeRaw');
      let uid = normalizeTonAddress(pair.referrerWallet) || (recipientUserId ? String(recipientUserId).trim() : null);
      if (!uid && identityStore && typeof identityStore.getTelegramUserIdByWallet === 'function') {
        uid = await identityStore.getTelegramUserIdByWallet(pair.referrerWallet).catch(() => null);
      }
      if (!uid) {
        const calc = computeStakeReferralCards(stakeBig.toString());
        await this.db.batch([
          this.db
            .prepare(
              `INSERT INTO stake_referral_credits
                 (credit_id, round_id, referrer_wallet, referee_wallet, referee_reward_raw, commission_raw, status, created_at)
               VALUES (?, ?, ?, ?, ?, '0', 'PENDING_BIND', ?)
               ON CONFLICT(credit_id) DO UPDATE SET referee_reward_raw = excluded.referee_reward_raw, status = 'PENDING_BIND'
               WHERE stake_referral_credits.status = 'PENDING' AND stake_referral_credits.referrer_wallet = excluded.referrer_wallet`,
            )
            .bind(creditId, rId, pair.referrerWallet, pair.refereeWallet, stakeBig.toString(), Number(nowSec)),
          this.db
            .prepare(
              `INSERT INTO quest_card_promo_jobs
                 (job_id, channel, source_ref, recipient_user_id, cards_json, status, error_detail, created_at, updated_at)
               SELECT ?, 'STAKE_REFERRAL', credit_id, ?, ?, 'NEEDS_REVIEW', 'UNRESOLVABLE_RECIPIENT', ?, ?
               FROM stake_referral_credits
               WHERE credit_id = ? AND status = 'PENDING_BIND' AND referrer_wallet = ?
               ON CONFLICT(channel, source_ref) DO NOTHING`,
            )
            .bind(`qcpj_${creditId}`, refKey, JSON.stringify(calc.cards), Number(nowSec), Number(nowSec), creditId, pair.referrerWallet),
        ]);
        return {
          creditId,
          roundId: rId,
          referrerWallet: pair.referrerWallet,
          refereeWallet: pair.refereeWallet,
          refereeRewardRaw: stakeBig.toString(),
          commissionRaw: '0',
          status: 'PENDING_BIND',
          needsIdentityBind: true,
          createdAt: Number(nowSec),
          duplicate: pendingBind,
          budgetExhausted: false,
          rewardMode: 'QUEST_CARDS',
          cards: calc.cards,
          mintedCards: [],
          truncated: calc.truncated,
          t1Eq: calc.t1Eq,
          rawT1Eq: calc.rawT1Eq,
        };
      }

      const capKey = normalizeTonAddress(uid) ? `wallet:${uid}` : `tg:${uid}`;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const curRow = await readCredit();
        if (curRow && String(curRow.status) === 'CREDITED') {
          return replayCardReward(curRow, 'STAKE_REFERRAL');
        }
        const { hasCapRow, usedCap } = await readReferralCap(this.db, rId, pair.referrerWallet, capKey);
        const remainingCap = Math.max(0, STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND - usedCap);
        const calc = computeStakeReferralCards(stakeBig.toString(), { remainingCapT1Eq: remainingCap });

        if (calc.cards.length === 0) {
          const [, job] = await this.db.batch([
            this.db
              .prepare(
                `INSERT INTO stake_referral_credits
                   (credit_id, round_id, referrer_wallet, referee_wallet, referee_reward_raw, commission_raw, status, created_at)
                 VALUES (?, ?, ?, ?, ?, '0', 'CREDITED', ?)
                 ON CONFLICT(credit_id) DO UPDATE SET status = 'CREDITED'
                 WHERE stake_referral_credits.status != 'CREDITED'`,
              )
              .bind(creditId, rId, pair.referrerWallet, pair.refereeWallet, stakeBig.toString(), Number(nowSec)),
            this.db
              .prepare(
                `INSERT INTO quest_card_promo_jobs
                   (job_id, channel, source_ref, recipient_user_id, cards_json, status, created_at, updated_at)
                 VALUES (?, 'STAKE_REFERRAL', ?, ?, '[]', 'COMPLETED', ?, ?)
                 ON CONFLICT(channel, source_ref) DO UPDATE SET
                   recipient_user_id = excluded.recipient_user_id, cards_json = '[]', status = 'COMPLETED',
                   error_detail = NULL, updated_at = excluded.updated_at
                 WHERE quest_card_promo_jobs.status != 'COMPLETED'`,
              )
              .bind(`qcpj_${creditId}`, creditId, uid, Number(nowSec), Number(nowSec)),
          ]);
          if (changes(job) === 0) return replayCardReward(await readCredit(), 'STAKE_REFERRAL');
          return {
            creditId,
            roundId: rId,
            referrerWallet: pair.referrerWallet,
            refereeWallet: pair.refereeWallet,
            refereeRewardRaw: stakeBig.toString(),
            commissionRaw: '0',
            status: 'CREDITED',
            createdAt: Number(nowSec),
            duplicate: false,
            budgetExhausted: false,
            rewardMode: 'QUEST_CARDS',
            cards: [],
            mintedCards: [],
            truncated: calc.truncated,
            t1Eq: 0,
            rawT1Eq: calc.rawT1Eq,
          };
        }

        const extraPreStatements = [];
        if (!hasCapRow) {
          extraPreStatements.push(
            this.db
              .prepare(
                `INSERT INTO v17_stake_referral_caps (round_id, referrer_key, used_t1_eq, updated_at)
                 VALUES (?, ?, ?, ?)`,
              )
              .bind(rId, capKey, usedCap + calc.t1Eq, Number(nowSec)),
          );
        } else {
          extraPreStatements.push(
            this.db
              .prepare(
                `UPDATE v17_stake_referral_caps
                 SET used_t1_eq = used_t1_eq + ?, updated_at = ?
                 WHERE round_id = ? AND referrer_key = ? AND used_t1_eq = ? AND (used_t1_eq + ?) <= ?`,
              )
              .bind(calc.t1Eq, Number(nowSec), rId, capKey, usedCap, calc.t1Eq, STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND),
            this.db
              .prepare(
                `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
                 VALUES (?, NULL, CASE WHEN (SELECT changes()) = 1 THEN 'STAKE_REFERRAL_CAP_CLAIM' ELSE NULL END, ?, ?, ?)`,
              )
              .bind(`qce_cap_${creditId}`, uid, JSON.stringify({ roundId: rId, creditId, addT1Eq: calc.t1Eq }), Number(nowSec)),
          );
        }

        const extraPostStatements = [
          this.db
            .prepare(
              `INSERT INTO stake_referral_credits
                 (credit_id, round_id, referrer_wallet, referee_wallet, referee_reward_raw, commission_raw, status, created_at)
               VALUES (?, ?, ?, ?, ?, '0', 'CREDITED', ?)
               ON CONFLICT(credit_id) DO UPDATE SET status = 'CREDITED'`,
            )
            .bind(creditId, rId, pair.referrerWallet, pair.refereeWallet, stakeBig.toString(), Number(nowSec)),
        ];
        if (calc.truncated) {
          extraPostStatements.push(
            this.db
              .prepare(
                `INSERT OR IGNORE INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
                 VALUES (?, NULL, 'STAKE_REFERRAL_CAP_TRUNCATED', ?, ?, ?)`,
              )
              .bind(
                `qce_sr_cap_${creditId}`,
                uid,
                JSON.stringify({
                  roundId: rId,
                  creditId,
                  referrerWallet: pair.referrerWallet,
                  refereeWallet: pair.refereeWallet,
                  stakeRaw: stakeBig.toString(),
                  rawCards: calc.rawCards,
                  issuedCards: calc.cards,
                  rawT1Eq: calc.rawT1Eq,
                  issuedT1Eq: calc.t1Eq,
                }),
                Number(nowSec),
              ),
          );
        }

        try {
          const issued = await questCardEngine.issuePromoCards(
            {
              channel: 'STAKE_REFERRAL',
              sourceRef: creditId,
              recipientUserId: uid,
              walletAddress: pair.referrerWallet,
              cards: calc.cards,
              roundId: rId,
              extraPreStatements,
              extraPostStatements,
            },
            nowSec,
          );
          if (issued.alreadyCompleted) return replayCardReward(await readCredit(), 'STAKE_REFERRAL');
          return {
            creditId,
            roundId: rId,
            referrerWallet: pair.referrerWallet,
            refereeWallet: pair.refereeWallet,
            refereeRewardRaw: stakeBig.toString(),
            commissionRaw: '0',
            status: 'CREDITED',
            createdAt: Number(nowSec),
            duplicate: false,
            budgetExhausted: false,
            rewardMode: 'QUEST_CARDS',
            cards: calc.cards,
            mintedCards: issued.cards || [],
            truncated: calc.truncated,
            t1Eq: calc.t1Eq,
            rawT1Eq: calc.rawT1Eq,
          };
        } catch (e) {
          const msg = String(e?.message || e);
          if (e?.code === 'PRE_GUARD_CONFLICT' || /v17_stake_referral_caps|CHECK constraint failed/i.test(msg)) {
            continue;
          }
          throw e;
        }
      }
      throw new V17RewardError('CONFLICT', 'stake referral cap CAS conflict, please retry');
    }
    const rewardBig = parsePositiveBigInt(refereeRewardRaw, 'refereeRewardRaw');
    const commissionBig = computeStakeReferralCommissionRaw(rewardBig);
    if (commissionBig <= 0n) {
      throw new V17RewardError('BAD_AMOUNT', 'computed 8% commission must be positive');
    }
    if (!promoEngine || typeof promoEngine.creditReward !== 'function') {
      throw new V17RewardError('PROMO_ENGINE_REQUIRED', 'promoEngine is required for D1 stake referral settlement');
    }
    const creditId = buildStakeReferralCreditId(rId, pair.refereeWallet);

    await this.db
      .prepare(
        `INSERT OR IGNORE INTO stake_referral_credits
           (credit_id, round_id, referrer_wallet, referee_wallet, referee_reward_raw, commission_raw, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
      )
      .bind(
        creditId,
        rId,
        pair.referrerWallet,
        pair.refereeWallet,
        rewardBig.toString(),
        commissionBig.toString(),
        Number(nowSec),
      )
      .run();

    const row = await this.db
      .prepare('SELECT * FROM stake_referral_credits WHERE credit_id = ? LIMIT 1')
      .bind(creditId)
      .first();
    if (!row) {
      throw new V17RewardError('STORAGE_ERROR', 'failed to persist stake_referral_credits row');
    }
    if (String(row.status) === 'CREDITED') {
      return { ...formatCreditRow(row, { maskReferee: false }), duplicate: true, budgetExhausted: false };
    }

    const effectiveCommission = BigInt(String(row.commission_raw || '0'));
    if (effectiveCommission <= 0n) {
      return { ...formatCreditRow(row, { maskReferee: false }), duplicate: false, budgetExhausted: false };
    }

    // 同库 D1PromoStore 走单事务 db.batch()（零窗口防双发/吞奖/泄漏）
    if (promoEngine.db === this.db) {
      try {
        const out = await this._atomicBatchCredit({
          table: 'stake_referral_credits',
          idCol: 'credit_id',
          idVal: creditId,
          bucketKey: 'stake_referral',
          targetWallet: String(row.referrer_wallet),
          amountBig: effectiveCommission,
          budgetLedger,
          nowSec,
        });
        const latest = await this.db
          .prepare('SELECT * FROM stake_referral_credits WHERE credit_id = ? LIMIT 1')
          .bind(creditId)
          .first();
        return { ...formatCreditRow(latest || { ...row, status: 'CREDITED' }, { maskReferee: false }), duplicate: out.duplicate, budgetExhausted: false };
      } catch (e) {
        if (e instanceof BudgetError && e.code === 'PROMO_BUDGET_EXHAUSTED') {
          return { ...formatCreditRow(row, { maskReferee: false }), duplicate: false, budgetExhausted: true };
        }
        throw e;
      }
    }

    // 外部/测试自定义 promoEngine 降级路径：严格 CAS + 失败原子补偿释放
    let reserved = false;
    if (budgetLedger && typeof budgetLedger.reserve === 'function') {
      try {
        const rsv = await budgetLedger.reserve('stake_referral', effectiveCommission.toString(), nowSec);
        reserved = !rsv?.legacySkipped;
      } catch (e) {
        if (e instanceof BudgetError && e.code === 'PROMO_BUDGET_EXHAUSTED') {
          return { ...formatCreditRow(row, { maskReferee: false }), duplicate: false, budgetExhausted: true };
        }
        throw e;
      }
    }

    const casRes = await this.db
      .prepare("UPDATE stake_referral_credits SET status = 'CREDITED' WHERE credit_id = ? AND status = 'PENDING'")
      .bind(creditId)
      .run();
    if (changes(casRes) !== 1) {
      if (reserved && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('stake_referral', effectiveCommission.toString(), nowSec);
      }
      const latest = await this.db
        .prepare('SELECT * FROM stake_referral_credits WHERE credit_id = ? LIMIT 1')
        .bind(creditId)
        .first();
      return { ...formatCreditRow(latest || row, { maskReferee: false }), duplicate: true, budgetExhausted: false };
    }

    try {
      await promoEngine.creditReward(String(row.referrer_wallet), effectiveCommission, nowSec);
    } catch (e) {
      await this.db
        .prepare("UPDATE stake_referral_credits SET status = 'PENDING' WHERE credit_id = ? AND status = 'CREDITED'")
        .bind(creditId)
        .run();
      if (reserved && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('stake_referral', effectiveCommission.toString(), nowSec);
      }
      throw e;
    }

    return { ...formatCreditRow({ ...row, status: 'CREDITED' }, { maskReferee: false }), duplicate: false, budgetExhausted: false };
  }

  async getUserStakeReferrals(walletAddress, { limit = 50 } = {}) {
    const cleanWallet = String(walletAddress || '').trim();
    if (!cleanWallet) {
      return {
        walletAddress: null,
        totalCommissionRaw: '0',
        creditedRaw: '0',
        pendingRaw: '0',
        count: 0,
        items: [],
      };
    }
    const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
    const aliases = Array.from(new Set([cleanWallet, ...addressAliases(cleanWallet), addressKey(cleanWallet)].filter(Boolean)));
    const placeholders = aliases.map(() => '?').join(', ');
    const read = (withCards) => this.db
      .prepare(
        `SELECT c.*${withCards ? ', j.cards_json AS reward_cards_json, j.status AS reward_job_status' : ''}
         FROM stake_referral_credits c
         ${withCards ? "LEFT JOIN quest_card_promo_jobs j ON j.channel = 'STAKE_REFERRAL' AND j.source_ref = c.credit_id" : ''}
         WHERE c.referrer_wallet IN (${placeholders})
         ORDER BY c.created_at DESC, c.round_id DESC`,
      )
      .bind(...aliases)
      .all();
    const res = await read(true).catch((error) => {
      if (!/no such table:.*quest_card_promo_jobs/i.test(String(error?.message || error))) throw error;
      return read(false);
    });

    const rows = res?.results || [];
    let totalCommission = 0n;
    let credited = 0n;
    let pending = 0n;
    for (const r of rows) {
      if (r.reward_cards_json != null) continue;
      const c = BigInt(String(r.commission_raw || '0'));
      totalCommission += c;
      if (String(r.status) === 'CREDITED') credited += c;
      else pending += c;
    }

    return {
      walletAddress: cleanWallet,
      totalCommissionRaw: totalCommission.toString(),
      creditedRaw: credited.toString(),
      pendingRaw: pending.toString(),
      count: rows.length,
      items: rows.slice(0, lim).map((r) => formatCreditRow(r, { maskReferee: true })),
    };
  }

  async drawRoundAirdrop(
    { roundId, participants, seedHash, prizeRaw = DEFAULT_AIRDROP_PRIZE_RAW, promoEngine = null, budgetLedger = null, questCardEngine = null, isJackpot = false, airdropTier = 'normal', recipientUserId = null, identityStore = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const rId = Number(roundId);
    if (!Number.isInteger(rId) || rId < 1) {
      throw new V17RewardError('BAD_ROUND_ID', 'roundId must be a positive integer');
    }
    if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
      const readDraw = () => this.db.prepare(
        `SELECT d.*, ${rewardReceiptFields}
         FROM round_jackpot_draws d LEFT JOIN quest_card_promo_jobs j
         ON j.channel = 'ROUND_AIRDROP' AND j.source_ref = 'airdrop:' || d.round_id
         WHERE d.round_id = ? LIMIT 1`,
      ).bind(rId).first();
      let existing = await readDraw();
      if (!existing) {
        const picked = await pickDeterministicAirdropWinner(rId, participants, seedHash);
        await this.db.prepare(
          `INSERT OR IGNORE INTO round_jackpot_draws
             (round_id, seed_hash, winner_wallet, prize_raw, status, created_at)
           VALUES (?, ?, ?, '0', 'PENDING', ?)`,
        ).bind(rId, String(seedHash).trim(), picked.winnerWallet, Number(nowSec)).run();
        existing = await readDraw();
      }
      if (existing.status === 'CREDITED') {
        return replayCardReward(existing, 'ROUND_AIRDROP');
      }
      const picked = { winnerWallet: String(existing.winner_wallet) };
      const jackpot = Boolean(isJackpot || String(airdropTier || '').toLowerCase() === 'jackpot');
      const cards = jackpot ? ROUND_AIRDROP_CARD_REWARDS.jackpot : ROUND_AIRDROP_CARD_REWARDS.normal;
      let uid = normalizeTonAddress(picked.winnerWallet) || (recipientUserId ? String(recipientUserId).trim() : null);
      if (!uid && identityStore && typeof identityStore.getTelegramUserIdByWallet === 'function') {
        uid = await identityStore.getTelegramUserIdByWallet(picked.winnerWallet).catch(() => null);
      }
      if (!uid) {
        const winnerKey = addressKey(picked.winnerWallet);
        await this.db.batch([
          this.db
            .prepare(
              `INSERT INTO round_jackpot_draws (round_id, seed_hash, winner_wallet, prize_raw, status, created_at)
               VALUES (?, ?, ?, '0', 'PENDING_BIND', ?)
               ON CONFLICT(round_id) DO UPDATE SET status = 'PENDING_BIND' WHERE round_jackpot_draws.status != 'CREDITED'`,
            )
            .bind(rId, existing.seed_hash, picked.winnerWallet, Number(nowSec)),
          this.db
            .prepare(
              `INSERT INTO quest_card_promo_jobs
                 (job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at)
               VALUES (?, 'ROUND_AIRDROP', ?, ?, NULL, ?, 'NEEDS_REVIEW', 'UNRESOLVABLE_RECIPIENT', ?, ?)
               ON CONFLICT(channel, source_ref) DO UPDATE SET
                 status = 'NEEDS_REVIEW', error_detail = 'UNRESOLVABLE_RECIPIENT', cards_json = excluded.cards_json, updated_at = excluded.updated_at
               WHERE quest_card_promo_jobs.status != 'COMPLETED'`,
            )
            .bind(`qcpj_ad_${rId}`, `airdrop:${rId}`, winnerKey, JSON.stringify(cards), Number(nowSec), Number(nowSec)),
        ]);
        return {
          roundId: rId,
          seedHash: existing.seed_hash,
          winnerWallet: picked.winnerWallet,
          prizeRaw: '0',
          status: 'PENDING_BIND',
          needsIdentityBind: true,
          createdAt: Number(nowSec),
          duplicate: false,
          budgetExhausted: false,
          rewardMode: 'QUEST_CARDS',
          airdropTier: jackpot ? 'jackpot' : 'normal',
          cards,
          mintedCards: [],
        };
      }
      const issued = await questCardEngine.issuePromoCards(
        {
          channel: 'ROUND_AIRDROP',
          sourceRef: `airdrop:${rId}`,
          recipientUserId: uid,
          walletAddress: picked.winnerWallet,
          cards,
          roundId: rId,
          extraPostStatements: [
            this.db
              .prepare(
                `INSERT INTO round_jackpot_draws (round_id, seed_hash, winner_wallet, prize_raw, status, created_at)
                 VALUES (?, ?, ?, '0', 'CREDITED', ?)
                 ON CONFLICT(round_id) DO UPDATE SET status = 'CREDITED'`,
              )
              .bind(rId, existing.seed_hash, picked.winnerWallet, Number(nowSec)),
          ],
        },
        nowSec,
      );
      if (issued.alreadyCompleted) return replayCardReward(await readDraw(), 'ROUND_AIRDROP');
      return {
        roundId: rId,
        seedHash: existing.seed_hash,
        winnerWallet: picked.winnerWallet,
        prizeRaw: '0',
        status: 'CREDITED',
        createdAt: Number(nowSec),
        duplicate: false,
        budgetExhausted: false,
        rewardMode: 'QUEST_CARDS',
        airdropTier: jackpot ? 'jackpot' : 'normal',
        cards,
        mintedCards: issued.cards || [],
      };
    }
    const prizeBig = parsePositiveBigInt(prizeRaw, 'prizeRaw');
    if (!promoEngine || typeof promoEngine.creditReward !== 'function') {
      throw new V17RewardError('PROMO_ENGINE_REQUIRED', 'promoEngine is required for D1 round airdrop draw');
    }

    let row = await this.db
      .prepare('SELECT * FROM round_jackpot_draws WHERE round_id = ? LIMIT 1')
      .bind(rId)
      .first();

    if (row && String(row.status) === 'CREDITED') {
      return { ...formatDrawRow(row, { maskWinner: false }), duplicate: true, budgetExhausted: false };
    }

    if (!row) {
      const picked = await pickDeterministicAirdropWinner(rId, participants, seedHash);
      await this.db
        .prepare(
          `INSERT OR IGNORE INTO round_jackpot_draws
             (round_id, seed_hash, winner_wallet, prize_raw, status, created_at)
           VALUES (?, ?, ?, ?, 'PENDING', ?)`,
        )
        .bind(rId, String(seedHash).trim(), picked.winnerWallet, prizeBig.toString(), Number(nowSec))
        .run();
      row = await this.db
        .prepare('SELECT * FROM round_jackpot_draws WHERE round_id = ? LIMIT 1')
        .bind(rId)
        .first();
      if (!row) {
        throw new V17RewardError('STORAGE_ERROR', 'failed to persist round_jackpot_draws row');
      }
      if (String(row.status) === 'CREDITED') {
        return { ...formatDrawRow(row, { maskWinner: false }), duplicate: true, budgetExhausted: false };
      }
    } else if (String(row.status) === 'PENDING' && String(row.prize_raw) !== prizeBig.toString()) {
      // 允许管理员在 PENDING（如预算不足后）调低奖金重跑
      await this.db
        .prepare("UPDATE round_jackpot_draws SET prize_raw = ? WHERE round_id = ? AND status = 'PENDING'")
        .bind(prizeBig.toString(), rId)
        .run();
      row = { ...row, prize_raw: prizeBig.toString() };
    }

    const effectivePrize = BigInt(String(row.prize_raw || '0'));

    if (promoEngine.db === this.db) {
      try {
        const out = await this._atomicBatchCredit({
          table: 'round_jackpot_draws',
          idCol: 'round_id',
          idVal: rId,
          bucketKey: 'round_airdrop',
          targetWallet: String(row.winner_wallet),
          amountBig: effectivePrize,
          budgetLedger,
          nowSec,
        });
        const latest = await this.db
          .prepare('SELECT * FROM round_jackpot_draws WHERE round_id = ? LIMIT 1')
          .bind(rId)
          .first();
        return { ...formatDrawRow(latest || { ...row, status: 'CREDITED' }, { maskWinner: false }), duplicate: out.duplicate, budgetExhausted: false };
      } catch (e) {
        if (e instanceof BudgetError && e.code === 'PROMO_BUDGET_EXHAUSTED') {
          return { ...formatDrawRow(row, { maskWinner: false }), duplicate: false, budgetExhausted: true };
        }
        throw e;
      }
    }

    let reserved = false;
    if (budgetLedger && typeof budgetLedger.reserve === 'function') {
      try {
        const rsv = await budgetLedger.reserve('round_airdrop', effectivePrize.toString(), nowSec);
        reserved = !rsv?.legacySkipped;
      } catch (e) {
        if (e instanceof BudgetError && e.code === 'PROMO_BUDGET_EXHAUSTED') {
          return { ...formatDrawRow(row, { maskWinner: false }), duplicate: false, budgetExhausted: true };
        }
        throw e;
      }
    }

    const casRes = await this.db
      .prepare("UPDATE round_jackpot_draws SET status = 'CREDITED' WHERE round_id = ? AND status = 'PENDING'")
      .bind(rId)
      .run();
    if (changes(casRes) !== 1) {
      if (reserved && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('round_airdrop', effectivePrize.toString(), nowSec);
      }
      const latest = await this.db
        .prepare('SELECT * FROM round_jackpot_draws WHERE round_id = ? LIMIT 1')
        .bind(rId)
        .first();
      return { ...formatDrawRow(latest || row, { maskWinner: false }), duplicate: true, budgetExhausted: false };
    }

    try {
      await promoEngine.creditReward(String(row.winner_wallet), effectivePrize, nowSec);
    } catch (e) {
      await this.db
        .prepare("UPDATE round_jackpot_draws SET status = 'PENDING' WHERE round_id = ? AND status = 'CREDITED'")
        .bind(rId)
        .run();
      if (reserved && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('round_airdrop', effectivePrize.toString(), nowSec);
      }
      throw e;
    }

    return { ...formatDrawRow({ ...row, status: 'CREDITED' }, { maskWinner: false }), duplicate: false, budgetExhausted: false };
  }

  async listAirdropDraws({ roundId = null, limit = 20, budgetLedger = null } = {}) {
    const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    const byRound = roundId !== null && roundId !== undefined && String(roundId).trim() !== '';
    const read = (withCards) => this.db
      .prepare(
        `SELECT d.*${withCards ? ', j.cards_json AS reward_cards_json, j.status AS reward_job_status' : ''}
         FROM round_jackpot_draws d
         ${withCards ? "LEFT JOIN quest_card_promo_jobs j ON j.channel = 'ROUND_AIRDROP' AND j.source_ref = 'airdrop:' || d.round_id" : ''}
         ${byRound ? 'WHERE d.round_id = ? LIMIT 1' : 'ORDER BY d.round_id DESC LIMIT ?'}`,
      )
      .bind(byRound ? Number(roundId) : lim)
      .all();
    const res = await read(true).catch((error) => {
      if (!/no such table:.*quest_card_promo_jobs/i.test(String(error?.message || error))) throw error;
      return read(false);
    });
    const rows = res?.results || [];
    const bucket = await resolveBucketRemaining(budgetLedger, 'round_airdrop');
    return {
      items: rows.map((r) => formatDrawRow(r, { maskWinner: true })),
      ...bucket,
    };
  }
}
