// A9 Protocol v15 — Cloudflare D1 Persistence Adapters for Social, Prediction & Presale.
// Matches worker/schema.sql tables and mirrors the in-memory engine interfaces 1:1.
import { bindSql } from './d1-statement.mjs';
import { parseOptionalBigInt } from './runtime-utils.mjs';
import {
  rewardForWarmupRank,
  SocialError,
  TEAM_SWITCH_COOLDOWN_SEC,
  DEFAULT_WARMUP_ROUND_CONFIG,
  WARMUP_INTENT_A9_ESTIMATE,
  normalizeWarmupIntentTier,
  warmupConfigUpdate, warmupRoundId, warmupSummary,
  maskWarmupUser,
} from './social-store.mjs';
import {
  GrowthError,
  predictionRoundStats,
  predictionCardRound,
  predictionUserSummary,
  VOUCHER_TTL_MS,
  DEFAULT_FIRST_LOSS_BONUS_RAW,
  DEFAULT_FIRST_LOSS_CAP_RAW,
  PRED_POOL_PER_BET_RAW,
  MAX_PRED_REWARD_PER_USER_RAW,
  computeNextPendingState,
  DAILY_STAMP_KEYS,
  PROGRESSION_TASKS,
  utcDayFromSec,
  prevUtcDay,
  levelFromExp,
  computeEffectiveStreak,
  buildProgressionSummary,
} from './growth-engine.mjs';
import { PresaleEngine, REFERRAL_BPS } from './presale-hotwallet.mjs';
import { CHEST_MALL_CATALOG, CHEST_MALL_NANO_TO_SKU } from './chest-engine.mjs';
import { D1PromoBudgetLedger } from './promo-budget.mjs';
import { ensurePromoBalance } from './d1-promo-store.mjs';
import { addressKey, addressAliases, normalizeTonAddress } from './ton-address.mjs';
import { randomHex } from './auth.mjs';
import { D1PresaleRepo, CHECK_CHEST_AMOUNTS_SQL, isUnique, isNotNullOrConstraint, isMissingTableErr, changes } from './d1-presale-repo.mjs';
import { D1WarmupRewardHolds } from './d1-warmup-reward-holds.mjs';
export { D1PresaleRepo };

// ---------------------------------------------------------------------------
// 1. D1SocialStore (referrals, warmup_registrations, team_groups, team_members)
// ---------------------------------------------------------------------------
export class D1SocialStore {
  constructor({ db }) {
    if (!db) throw new Error('Cloudflare D1 binding (env.DB) is required');
    this.db = db;
  }

  async getReferrer(subjectKey) {
    const subj = String(subjectKey || '').trim();
    if (!subj) return null;
    const candidates = Array.from(new Set([subj, addressKey(subj), ...addressAliases(subj)].filter(Boolean)));
    const ph = candidates.map(() => '?').join(', ');
    const row = await this.db
      .prepare(`SELECT referrer_id FROM referrals WHERE subject_key IN (${ph}) ORDER BY bound_at ASC LIMIT 1`)
      .bind(...candidates)
      .first();
    return row ? String(row.referrer_id) : null;
  }

  async listDirectReferees(referrerKeys = []) {
    const expanded = new Set();
    for (const k of referrerKeys || []) {
      const clean = String(k || '').trim();
      if (!clean) continue;
      expanded.add(clean);
      expanded.add(addressKey(clean));
      for (const a of addressAliases(clean)) expanded.add(a);
    }
    const keys = Array.from(expanded);
    if (!keys.length) return [];
    const ph = keys.map(() => '?').join(', ');
    const res = await this.db
      .prepare(`SELECT DISTINCT subject_key FROM referrals WHERE referrer_id IN (${ph})`)
      .bind(...keys)
      .all();
    return (res?.results || []).map((r) => String(r.subject_key));
  }

  async bindReferral(subjectKey, referrerId, nowSec = Math.floor(Date.now() / 1000), { aliases = [] } = {}) {
    const subj = String(subjectKey || '').trim();
    const ref = String(referrerId || '').trim();
    if (!subj || !ref) return null;

    const canonicalSubject = normalizeTonAddress(subj);
    const canonicalReferrer = normalizeTonAddress(ref);
    if (canonicalSubject && canonicalReferrer) {
      const subjectAliases = [...new Set([canonicalSubject, ...addressAliases(canonicalSubject)])];
      const marks = subjectAliases.map(() => '?').join(', ');
      const existing = await this.getReferrer(canonicalSubject);
      if (existing) return { subjectKey: canonicalSubject, referrerId: existing };
      const result = await this.db.prepare(
        `WITH RECURSIVE ancestors(id) AS (
           VALUES (?) UNION
           SELECT r.referrer_id FROM referrals r JOIN ancestors a ON r.subject_key = a.id
         )
         INSERT OR IGNORE INTO referrals(subject_key, referrer_id, bound_at)
         SELECT ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM ancestors WHERE id IN (${marks}))
           AND NOT EXISTS (SELECT 1 FROM referrals WHERE subject_key IN (${marks}))`,
      ).bind(canonicalReferrer, canonicalSubject, canonicalReferrer, nowSec, ...subjectAliases, ...subjectAliases).run();
      const current = await this.getReferrer(canonicalSubject);
      if (!current) return null;
      return { subjectKey: canonicalSubject, referrerId: current, ...(Number(result?.meta?.changes) ? { boundAt: nowSec } : {}) };
    }

    const allSubjects = [subj, ...aliases.map((a) => String(a || '').trim()).filter(Boolean)];
    const refKey = addressKey(ref);
    for (const s of allSubjects) {
      if (s === ref || addressKey(s) === refKey) return null;
    }

    for (const s of allSubjects) {
      const existing = await bindSql(this.db,
        'SELECT subject_key, referrer_id, bound_at FROM referrals WHERE subject_key = ?', s).first();
      if (existing) {
        if (s !== subj) {
          await bindSql(this.db,
            'INSERT OR IGNORE INTO referrals (subject_key, referrer_id, bound_at) VALUES (?, ?, ?)',
            subj, existing.referrer_id, Number(existing.bound_at)).run();
        }
        return {
          subjectKey: subj,
          referrerId: String(existing.referrer_id),
          boundAt: Number(existing.bound_at),
        };
      }
    }

    // Anti-cycle walk up to depth 8
    const subjectKeys = new Set(allSubjects.map((s) => addressKey(s)));
    let cursor = ref;
    for (let depth = 0; depth < 8 && cursor; depth += 1) {
      const parent = await this.getReferrer(cursor);
      if (!parent) break;
      if (allSubjects.includes(parent) || subjectKeys.has(addressKey(parent))) return null;
      cursor = parent;
    }

    for (const s of allSubjects) {
      await bindSql(this.db,
        'INSERT OR IGNORE INTO referrals (subject_key, referrer_id, bound_at) VALUES (?, ?, ?)',
        s, ref, nowSec).run();
    }
    return { subjectKey: subj, referrerId: ref, boundAt: nowSec };
  }

  async registerWarmup(
    { roundId = 1, walletAddress, referrerWallet = null, referrerId = null, aliases = [] },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    if (!walletAddress) throw new Error('walletAddress required');
    const rId = Number(roundId);
    const rawRef = String(referrerId || referrerWallet || '').trim() || null;
    if (rawRef) await this.bindReferral(walletAddress, rawRef, nowSec, { aliases });
    let effectiveRef = await this.getReferrer(walletAddress);
    if (!effectiveRef && Array.isArray(aliases)) {
      for (const a of aliases) {
        effectiveRef = await this.getReferrer(a);
        if (effectiveRef) break;
      }
    }

    const existing = await bindSql(this.db,
      'SELECT * FROM warmup_registrations WHERE round_id = ? AND wallet_address = ?', rId, walletAddress).first();
    if (existing && existing.status === 'ACTIVE') {
      return this._formatWarmup(existing);
    }

    const isFirstSignup = !existing;
    const validInvites = existing ? Number(existing.valid_invites) : 0;
    const createdAt = existing ? Number(existing.created_at) : nowSec;
    const refToStore = effectiveRef && addressKey(effectiveRef) !== addressKey(walletAddress) ? effectiveRef : null;

    await bindSql(this.db,
      `INSERT INTO warmup_registrations
         (round_id, wallet_address, referrer_wallet, valid_invites, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)
         ON CONFLICT(round_id, wallet_address) DO UPDATE SET
           referrer_wallet = excluded.referrer_wallet,
           status = 'ACTIVE',
           updated_at = excluded.updated_at`,
      rId, walletAddress, refToStore, validInvites, createdAt, nowSec).run();

    // 仅首次报名时累加推荐人有效邀请，封堵反复 cancel -> register 刷榜漏洞
    if (isFirstSignup && refToStore) {
      await bindSql(this.db,
        `UPDATE warmup_registrations
           SET valid_invites = valid_invites + 1, updated_at = ?
           WHERE round_id = ? AND wallet_address = ? AND status = 'ACTIVE'`,
        nowSec, rId, refToStore).run();
    }

    return {
      roundId: rId,
      walletAddress,
      referrerWallet: refToStore,
      validInvites,
      status: 'ACTIVE',
      createdAt,
      updatedAt: nowSec,
    };
  }

  async cancelWarmup({ roundId = 1, walletAddress }, nowSec = Math.floor(Date.now() / 1000)) {
    const rId = Number(roundId);
    const existing = await bindSql(this.db,
      'SELECT * FROM warmup_registrations WHERE round_id = ? AND wallet_address = ?', rId, walletAddress).first();
    if (!existing) return null;
    await bindSql(this.db,
      "UPDATE warmup_registrations SET status = 'CANCELLED', updated_at = ? WHERE round_id = ? AND wallet_address = ?",
      nowSec, rId, walletAddress).run();
    return { ...this._formatWarmup(existing), status: 'CANCELLED', updatedAt: nowSec };
  }

  async getWarmupLeaderboard(roundId = 1, limit = 50) {
    const res = await bindSql(this.db,
      `SELECT wallet_address, valid_invites FROM warmup_registrations
         WHERE round_id = ? AND status = 'ACTIVE'
         ORDER BY valid_invites DESC, created_at ASC LIMIT ?`,
      Number(roundId), Number(limit)).all();
    return (res?.results || []).map((r, i) => ({
      rank: i + 1,
      walletAddress: r.wallet_address,
      validInvites: Number(r.valid_invites),
      estRewardA9: rewardForWarmupRank(i + 1),
    }));
  }

  async createOrBindTeamGroup({ teamId, name, captainWallet, tgGroupHandle, tgChatId = null }, nowSec = Math.floor(Date.now() / 1000)) {
    if (!teamId || !captainWallet) throw new SocialError('BAD_REQUEST', 'teamId and captainWallet required');
    const cur = await bindSql(this.db, 'SELECT * FROM team_groups WHERE team_id = ?', teamId).first();
    if (cur && addressKey(cur.captain_wallet) !== addressKey(captainWallet)) {
      throw new SocialError('NOT_CAPTAIN', 'only captain can bind TG group');
    }
    // 校验队长是否已归属他队及 7 天换队冷却，防止通过新建战队绕过 joinTeam 冷却并造成旧队人数虚高
    const capAliases = addressAliases(captainWallet);
    const capPh = capAliases.map(() => '?').join(', ');
    const prevRow = capAliases.length
      ? await this.db
          .prepare(`SELECT wallet_address, team_id, joined_at FROM team_members WHERE wallet_address IN (${capPh}) LIMIT 1`)
          .bind(...capAliases)
          .first()
      : null;
    const prevTeamId = prevRow?.team_id ? String(prevRow.team_id) : null;
    const prevJoinedAt = prevRow?.joined_at ? Number(prevRow.joined_at) : 0;
    if (prevTeamId && prevTeamId !== teamId && prevJoinedAt > 0 && nowSec < prevJoinedAt + TEAM_SWITCH_COOLDOWN_SEC) {
      throw new SocialError('TEAM_SWITCH_COOLDOWN', '更换战队需间隔 7 天冷却期');
    }
    const nextName = name || cur?.name || teamId;
    const nextHandle = tgGroupHandle || cur?.tg_group_handle || null;
    const nextChatId = tgGroupHandle ? tgChatId : (cur?.tg_chat_id || null);
    // Not verified against Telegram yet: a handle alone is never reported as bound.
    const nextStatus = tgGroupHandle ? 'verifying' : (cur?.bind_status || 'unbound');
    const createdAt = cur ? Number(cur.created_at) : nowSec;
    const memberCount = cur ? Number(cur.member_count) : 1;

    await bindSql(this.db,
      `INSERT INTO team_groups
         (team_id, name, captain_wallet, tg_group_handle, tg_chat_id, bind_status, member_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(team_id) DO UPDATE SET
           name = excluded.name,
           tg_group_handle = excluded.tg_group_handle,
           tg_chat_id = excluded.tg_chat_id,
           bind_status = excluded.bind_status,
           updated_at = excluded.updated_at`,
      teamId, nextName, captainWallet, nextHandle, nextChatId, nextStatus, memberCount, createdAt, nowSec).run();

    const effectiveJoinedAt = prevTeamId === teamId && prevJoinedAt > 0 ? prevJoinedAt : nowSec;
    if (prevRow && prevRow.wallet_address !== captainWallet) {
      await bindSql(this.db, 'DELETE FROM team_members WHERE wallet_address = ?', prevRow.wallet_address).run();
    }
    await bindSql(this.db,
      'INSERT OR REPLACE INTO team_members (wallet_address, team_id, joined_at) VALUES (?, ?, ?)',
      captainWallet, teamId, effectiveJoinedAt).run();

    if (prevTeamId && prevTeamId !== teamId) {
      const prevCntRow = await bindSql(this.db, 'SELECT COUNT(*) AS cnt FROM team_members WHERE team_id = ?', prevTeamId).first();
      await bindSql(this.db,
        'UPDATE team_groups SET member_count = ?, updated_at = ? WHERE team_id = ?',
        Number(prevCntRow?.cnt || 0), nowSec, prevTeamId).run();
    }

    return {
      teamId,
      name: nextName,
      captainWallet,
      tgGroupHandle: nextHandle,
      tgChatId: nextChatId,
      bindStatus: nextStatus,
      memberCount,
      createdAt,
      updatedAt: nowSec,
    };
  }

  async verifyTeamGroupBinding(
    { teamId, captainWallet, telegramUserId, telegramVerifier },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    if (!teamId || !captainWallet) throw new SocialError('BAD_REQUEST', 'teamId and captainWallet required');
    const cur = await bindSql(this.db, 'SELECT * FROM team_groups WHERE team_id = ?', teamId).first();
    if (!cur) throw new SocialError('TEAM_NOT_FOUND', `team ${teamId} not found`);
    if (addressKey(cur.captain_wallet) !== addressKey(captainWallet)) {
      throw new SocialError('NOT_CAPTAIN', 'only captain can verify TG group binding');
    }
    if (!cur.tg_group_handle && !cur.tg_chat_id) {
      throw new SocialError('BAD_REQUEST', 'no Telegram group handle submitted for verification');
    }
    if (typeof telegramVerifier !== 'function') {
      return {
        teamId: cur.team_id,
        name: cur.name,
        captainWallet: cur.captain_wallet,
        tgGroupHandle: cur.tg_group_handle || null,
        tgChatId: cur.tg_chat_id || null,
        bindStatus: cur.bind_status,
        memberCount: Number(cur.member_count || 1),
        createdAt: Number(cur.created_at),
        updatedAt: Number(cur.updated_at),
      };
    }

    const check = await telegramVerifier({
      teamId,
      tgGroupHandle: cur.tg_group_handle,
      tgChatId: cur.tg_chat_id,
      telegramUserId,
    });

    if (!check?.botInGroup || !check?.chatId) {
      const nextStatus = cur.bind_status === 'bound' ? 'expired' : 'verifying';
      await bindSql(this.db,
        'UPDATE team_groups SET bind_status = ?, updated_at = ? WHERE team_id = ?',
        nextStatus, nowSec, teamId).run();
      throw new SocialError('BOT_NOT_IN_GROUP', '机器人尚未加入该群组或无访问权限');
    }

    const canonicalChatId = String(check.chatId);
    const conflict = await bindSql(this.db,
      "SELECT team_id FROM team_groups WHERE tg_chat_id = ? AND bind_status = 'bound' AND team_id != ? LIMIT 1",
      canonicalChatId, teamId).first();
    if (conflict) {
      throw new SocialError('GROUP_ALREADY_BOUND', '该 Telegram 群组已被其他战队绑定');
    }

    if (!check.operatorIsAdmin) {
      if (cur.bind_status === 'bound') {
        await bindSql(this.db,
          "UPDATE team_groups SET bind_status = 'expired', updated_at = ? WHERE team_id = ?",
          nowSec, teamId).run();
      }
      throw new SocialError('NOT_GROUP_ADMIN', '操作者不是该 Telegram 群组的管理员');
    }

    const nextHandle = check.groupHandle ? String(check.groupHandle) : (cur.tg_group_handle || null);
    const nextTgMembers = Number.isFinite(Number(check.tgMemberCount)) ? Number(check.tgMemberCount) : Number(cur.tg_member_count || 0);
    await bindSql(this.db,
      "UPDATE team_groups SET tg_chat_id = ?, tg_group_handle = ?, bind_status = 'bound', tg_member_count = ?, updated_at = ? WHERE team_id = ?",
      canonicalChatId, nextHandle, nextTgMembers, nowSec, teamId).run();

    return {
      teamId: cur.team_id,
      name: cur.name,
      captainWallet: cur.captain_wallet,
      tgGroupHandle: nextHandle,
      tgChatId: canonicalChatId,
      bindStatus: 'bound',
      memberCount: Number(cur.member_count || 1),
      tgMemberCount: nextTgMembers,
      createdAt: Number(cur.created_at),
      updatedAt: nowSec,
    };
  }

  async joinTeam({ teamId, walletAddress, referrerId = null, aliases = [] }, nowSec = Math.floor(Date.now() / 1000)) {
    const team = await bindSql(this.db, 'SELECT * FROM team_groups WHERE team_id = ?', teamId).first();
    if (!team) throw new Error(`team ${teamId} not found`);

    const memberAliases = addressAliases(walletAddress);
    const aliasPh = memberAliases.map(() => '?').join(', ');
    const prevRow = memberAliases.length
      ? await this.db
          .prepare(`SELECT wallet_address, team_id, joined_at FROM team_members WHERE wallet_address IN (${aliasPh}) LIMIT 1`)
          .bind(...memberAliases)
          .first()
      : null;
    const prevTeamId = prevRow?.team_id ? String(prevRow.team_id) : null;
    const prevJoinedAt = prevRow?.joined_at ? Number(prevRow.joined_at) : 0;
    if (prevTeamId && prevTeamId !== teamId && prevJoinedAt > 0 && nowSec < prevJoinedAt + TEAM_SWITCH_COOLDOWN_SEC) {
      throw new SocialError('TEAM_SWITCH_COOLDOWN', '更换战队需间隔 7 天冷却期');
    }
    if (referrerId) await this.bindReferral(walletAddress, referrerId, nowSec, { aliases });

    const effectiveJoinedAt = prevTeamId === teamId && prevJoinedAt > 0 ? prevJoinedAt : nowSec;
    if (prevRow && prevRow.wallet_address !== walletAddress) {
      await bindSql(this.db, 'DELETE FROM team_members WHERE wallet_address = ?', prevRow.wallet_address).run();
    }
    await bindSql(this.db,
      'INSERT OR REPLACE INTO team_members (wallet_address, team_id, joined_at) VALUES (?, ?, ?)',
      walletAddress, teamId, effectiveJoinedAt).run();

    // 若发生换队，同步重算旧队人数，避免旧队 member_count 虚高
    if (prevTeamId && prevTeamId !== teamId) {
      const prevCntRow = await bindSql(this.db, 'SELECT COUNT(*) AS cnt FROM team_members WHERE team_id = ?', prevTeamId).first();
      await bindSql(this.db,
        'UPDATE team_groups SET member_count = ?, updated_at = ? WHERE team_id = ?',
        Number(prevCntRow?.cnt || 0), nowSec, prevTeamId).run();
    }

    const cntRow = await bindSql(this.db, 'SELECT COUNT(*) AS cnt FROM team_members WHERE team_id = ?', teamId).first();
    const memberCount = Number(cntRow?.cnt || 1);
    await bindSql(this.db,
      'UPDATE team_groups SET member_count = ?, updated_at = ? WHERE team_id = ?',
      memberCount, nowSec, teamId).run();

    return {
      teamId: team.team_id,
      name: team.name,
      captainWallet: team.captain_wallet,
      tgGroupHandle: team.tg_group_handle || null,
      tgChatId: team.tg_chat_id || null,
      bindStatus: team.bind_status,
      memberCount,
      createdAt: Number(team.created_at),
      updatedAt: nowSec,
    };
  }

  async getTeamByWallet(walletAddress) {
    const aliases = addressAliases(walletAddress);
    if (!aliases.length) return null;
    const ph = aliases.map(() => '?').join(', ');
    const t = await this.db.prepare(`SELECT g.* FROM team_members m
      JOIN team_groups g ON g.team_id = m.team_id
      WHERE m.wallet_address IN (${ph}) LIMIT 1`).bind(...aliases).first();
    if (!t) return null;
    return {
      teamId: t.team_id,
      name: t.name,
      captainWallet: t.captain_wallet,
      tgGroupHandle: t.tg_group_handle || null,
      tgChatId: t.tg_chat_id || null,
      bindStatus: t.bind_status,
      memberCount: Number(t.member_count),
      tgMemberCount: Number(t.tg_member_count || 0),
      createdAt: Number(t.created_at),
      updatedAt: Number(t.updated_at),
    };
  }

  async listTeamMemberWallets(teamId) {
    const res = await bindSql(this.db, 'SELECT wallet_address FROM team_members WHERE team_id = ?', String(teamId)).all();
    return (res?.results || []).map((r) => String(r.wallet_address));
  }

  async listTeamMembersWithJoinTime(teamId) {
    const res = await bindSql(this.db, 'SELECT wallet_address, joined_at FROM team_members WHERE team_id = ?', String(teamId)).all();
    return (res?.results || []).map((r) => ({
      walletAddress: String(r.wallet_address),
      joinedAt: Number(r.joined_at || 0),
    }));
  }

  /** 返回全部已通过四重真实核验（bind_status = 'bound' 且具备真实 tg_chat_id）的战队群。 */
  async listBoundTeams() {
    const res = await this.db
      .prepare("SELECT * FROM team_groups WHERE bind_status = 'bound' AND tg_chat_id IS NOT NULL AND tg_chat_id != '' ORDER BY created_at ASC")
      .all();
    return (res?.results || []).map((t) => ({
      teamId: t.team_id,
      name: t.name,
      captainWallet: t.captain_wallet,
      tgGroupHandle: t.tg_group_handle || null,
      tgChatId: t.tg_chat_id || null,
      bindStatus: t.bind_status,
      memberCount: Number(t.member_count),
      tgMemberCount: Number(t.tg_member_count || 0),
      createdAt: Number(t.created_at),
      updatedAt: Number(t.updated_at),
    }));
  }

  _formatWarmup(r) {
    return {
      roundId: Number(r.round_id),
      walletAddress: r.wallet_address,
      referrerWallet: r.referrer_wallet || null,
      validInvites: Number(r.valid_invites),
      status: r.status,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  _formatReservationRow(r) {
    if (!r) return null;
    return {
      roundId: Number(r.round_id),
      tgUserId: String(r.tg_user_id),
      walletAddress: r.wallet_address || null,
      walletKey: r.wallet_key || null,
      walletActive: Number(r.wallet_active || 0) === 1,
      referrerTgId: r.referrer_tg_id || null,
      intentTier: r.intent_tier || null,
      remindEnabled: Number(r.remind_enabled ?? 1) === 1,
      remindedAt: r.reminded_at === null || r.reminded_at === undefined ? null : Number(r.reminded_at),
      rawInvites: Number(r.raw_invites || 0),
      validInvites: Number(r.valid_invites || 0),
      status: String(r.status),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  async getWarmupRoundConfig(roundId) {
    const rId = Number(roundId || 1);
    try {
      const r = await bindSql(this.db, 'SELECT * FROM warmup_rounds WHERE round_id = ? LIMIT 1', rId).first();
      if (!r) return { roundId: rId, ...DEFAULT_WARMUP_ROUND_CONFIG };
      return {
        roundId: Number(r.round_id),
        status: String(r.status || 'OPEN'),
        plannedOpenAt: r.planned_open_at === null || r.planned_open_at === undefined ? null : Number(r.planned_open_at),
        targetUsers: Number(r.target_users || DEFAULT_WARMUP_ROUND_CONFIG.targetUsers),
        chestBaseA9Raw: String(r.chest_base_a9_raw || DEFAULT_WARMUP_ROUND_CONFIG.chestBaseA9Raw),
        chestStepA9Raw: String(r.chest_step_a9_raw || DEFAULT_WARMUP_ROUND_CONFIG.chestStepA9Raw),
        chestMinInvites: Number(r.chest_min_invites || DEFAULT_WARMUP_ROUND_CONFIG.chestMinInvites),
        chestMaxInvites: Number(r.chest_max_invites || DEFAULT_WARMUP_ROUND_CONFIG.chestMaxInvites),
        createdAt: Number(r.created_at || 0),
        updatedAt: Number(r.updated_at || 0),
      };
    } catch (e) {
      if (/no such table/i.test(String(e?.message || e))) return { roundId: rId, ...DEFAULT_WARMUP_ROUND_CONFIG };
      throw e;
    }
  }

  async upsertWarmupRoundConfig({ roundId, ...input }, nowSec = Math.floor(Date.now() / 1000)) {
    const rId = warmupRoundId(roundId);
    const next = warmupConfigUpdate(await this.getWarmupRoundConfig(rId), input, nowSec);
    await bindSql(this.db,
      `INSERT INTO warmup_rounds
         (round_id, status, planned_open_at, target_users, chest_base_a9_raw, chest_step_a9_raw, chest_min_invites, chest_max_invites, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(round_id) DO UPDATE SET
           status = excluded.status,
           planned_open_at = excluded.planned_open_at,
           target_users = excluded.target_users,
           chest_base_a9_raw = excluded.chest_base_a9_raw,
           chest_step_a9_raw = excluded.chest_step_a9_raw,
           chest_min_invites = excluded.chest_min_invites,
           chest_max_invites = excluded.chest_max_invites,
           updated_at = excluded.updated_at`,
      rId, next.status, next.plannedOpenAt, next.targetUsers, next.chestBaseA9Raw, next.chestStepA9Raw,
        next.chestMinInvites, next.chestMaxInvites, next.createdAt, next.updatedAt).run();
    return this.getWarmupRoundConfig(rId);
  }

  async _findActiveReservationRowByRef(roundId, refId) {
    const rId = Number(roundId);
    const clean = String(refId || '').trim();
    if (!clean) return null;
    const direct = await bindSql(this.db,
      "SELECT * FROM warmup_reservations WHERE round_id = ? AND tg_user_id = ? AND status = 'ACTIVE' LIMIT 1",
      rId, clean).first();
    if (direct) return direct;
    const refKey = addressKey(clean);
    if (!refKey) return null;
    return bindSql(this.db,
      "SELECT * FROM warmup_reservations WHERE round_id = ? AND wallet_key = ? AND status = 'ACTIVE' LIMIT 1",
      rId, refKey).first();
  }

  async _recomputeReferrerInvites(roundId, refId, nowSec) {
    const rId = Number(roundId);
    const refRow = await this._findActiveReservationRowByRef(rId, refId);
    if (!refRow) return null;
    const refUid = String(refRow.tg_user_id);
    const refWallet = refRow.wallet_address ? String(refRow.wallet_address) : null;
    const refKey = refRow.wallet_key ? String(refRow.wallet_key) : null;
    const candidates = Array.from(new Set([refUid, refWallet, refKey].filter(Boolean)));
    const ph = candidates.map(() => '?').join(', ');
    const agg = await this.db
      .prepare(
        `SELECT
           COUNT(*) AS raw_cnt,
           SUM(CASE WHEN wallet_key IS NOT NULL AND wallet_active = 1 THEN 1 ELSE 0 END) AS valid_cnt
         FROM warmup_reservations
         WHERE round_id = ? AND status = 'ACTIVE' AND tg_user_id != ? AND referrer_tg_id IN (${ph})`,
      )
      .bind(rId, refUid, ...candidates)
      .first();
    const rawInvites = Number(agg?.raw_cnt || 0);
    const validInvites = Number(agg?.valid_cnt || 0);
    await bindSql(this.db,
      'UPDATE warmup_reservations SET raw_invites = ?, valid_invites = ?, updated_at = ? WHERE round_id = ? AND tg_user_id = ?',
      rawInvites, validInvites, nowSec, rId, refUid).run();
    return { tgUserId: refUid, rawInvites, validInvites };
  }

  async reserveWarmup(
    { roundId = 1, tgUserId, walletAddress = null, walletActive = false, referrerId = null, intentTier = undefined, remindEnabled = undefined, rewardCampaign = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const rId = Number(roundId);
    const uid = String(tgUserId || '').trim();
    if (!uid || !Number.isInteger(rId) || rId < 1) throw new SocialError('BAD_REQUEST', 'valid roundId and tgUserId required');
    const cfg = await this.getWarmupRoundConfig(rId);
    if (cfg.status !== 'OPEN') throw new SocialError('WARMUP_CLOSED', '本轮预热预约当前未开放');

    const normIntent = normalizeWarmupIntentTier(intentTier);
    const cleanWallet = walletAddress ? String(walletAddress).trim() : null;
    const wKey = cleanWallet ? addressKey(cleanWallet) : null;
    if (wKey) {
      const conflict = await bindSql(this.db,
        'SELECT tg_user_id FROM warmup_reservations WHERE round_id = ? AND wallet_key = ? AND tg_user_id != ? LIMIT 1',
        rId, wKey, uid).first();
      if (conflict) throw new SocialError('WALLET_ALREADY_RESERVED', '该 TON 钱包已在本轮完成预热预约');
    }

    const rawRef = String(referrerId || '').trim() || null;
    const subjectKeys = [...new Set([uid, cleanWallet, wKey, ...addressAliases(uid), ...(cleanWallet ? addressAliases(cleanWallet) : [])].filter(Boolean))];
    const subjectMarks = subjectKeys.map(() => '?').join(', ');
    const storedRef = (await this.getReferrer(uid)) || (cleanWallet ? await this.getReferrer(cleanWallet) : null) || rawRef;
    const effectiveRef = storedRef && storedRef !== uid && (!wKey || addressKey(storedRef) !== wKey) ? storedRef : null;

    const existing = await bindSql(this.db,
      'SELECT * FROM warmup_reservations WHERE round_id = ? AND tg_user_id = ? LIMIT 1', rId, uid).first();
    const isNewSignup = !existing;

    const nextWallet = cleanWallet || existing?.wallet_address || null;
    const nextWalletKey = wKey || existing?.wallet_key || null;
    const nextWalletActive = (Number(existing?.wallet_active || 0) === 1 || (Boolean(cleanWallet) && Boolean(walletActive))) ? 1 : 0;
    const nextRef = existing?.referrer_tg_id || effectiveRef || null;
    const nextIntent = normIntent !== undefined ? normIntent : (existing?.intent_tier ?? null);
    const nextRemind = remindEnabled !== undefined ? (remindEnabled ? 1 : 0) : Number(existing?.remind_enabled ?? 1);

    try {
      const reservationStatement = this.db
        .prepare(
          `INSERT INTO warmup_reservations
           (round_id, tg_user_id, wallet_address, wallet_key, wallet_active, referrer_tg_id, intent_tier, remind_enabled, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, (SELECT referrer_id FROM referrals WHERE subject_key IN (${subjectMarks}) ORDER BY bound_at ASC LIMIT 1), ?, ?, 'ACTIVE', ?, ?)
           ON CONFLICT(round_id, tg_user_id) DO UPDATE SET
             wallet_address = excluded.wallet_address,
             wallet_key = excluded.wallet_key,
             wallet_active = excluded.wallet_active,
             referrer_tg_id = COALESCE(warmup_reservations.referrer_tg_id, excluded.referrer_tg_id),
             intent_tier = excluded.intent_tier,
             remind_enabled = excluded.remind_enabled,
             status = 'ACTIVE',
             updated_at = excluded.updated_at`,
        )
        .bind(rId, uid, nextWallet, nextWalletKey, nextWalletActive, ...subjectKeys, nextIntent, nextRemind, existing ? Number(existing.created_at) : nowSec, nowSec);
      const statements = [];
      if (rawRef && rawRef !== uid && (!wKey || addressKey(rawRef) !== wKey)) {
        const canonicalRef = normalizeTonAddress(rawRef) || rawRef;
        statements.push(this.db.prepare(`WITH RECURSIVE ancestors(id) AS (
          VALUES (?) UNION SELECT r.referrer_id FROM referrals r JOIN ancestors a ON r.subject_key=a.id
        ) INSERT OR IGNORE INTO referrals(subject_key,referrer_id,bound_at)
          SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM ancestors WHERE id IN (${subjectMarks}))
          AND NOT EXISTS (SELECT 1 FROM referrals WHERE subject_key IN (${subjectMarks}))`)
          .bind(canonicalRef, normalizeTonAddress(uid) || uid, canonicalRef, nowSec, ...subjectKeys, ...subjectKeys));
      }
      statements.push(reservationStatement);
      if (nextRef) {
        statements.push(this.db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
          VALUES (?,CASE WHEN EXISTS (SELECT 1 FROM warmup_reservations
            WHERE round_id=? AND tg_user_id=? AND referrer_tg_id=?) THEN 'WARMUP_REFERRAL_VERIFIED' ELSE NULL END,'{}',?)`)
          .bind(`qce_${randomHex(12)}`, rId, uid, nextRef, nowSec));
      }
      if (rewardCampaign && nextRef && nextWalletKey && nextWalletActive && rId <= 10) {
        const inviter = await this._findActiveReservationRowByRef(rId, nextRef);
        if (inviter?.wallet_key && inviter.wallet_key !== nextWalletKey) {
          const reward = new D1WarmupRewardHolds({ db: this.db }).buildReserveStatement({
            campaignId: rewardCampaign.campaignId, network: rewardCampaign.network,
            roundId: rId, inviterKey: String(inviter.wallet_key), inviteeKey: nextWalletKey, excludeLegacyChest: true,
          }, nowSec);
          statements.push(reward.statement);
        }
      }
      await this.db.batch(statements);
    } catch (e) {
      const currentRef = (await this.getReferrer(uid)) || (cleanWallet ? await this.getReferrer(cleanWallet) : null);
      if (currentRef && nextRef && currentRef !== nextRef) {
        throw new SocialError('REFERRAL_CHANGED', '邀请关系已更新，请重试预约');
      }
      if (/UNIQUE|constraint/i.test(String(e?.message || e))) {
        throw new SocialError('WALLET_ALREADY_RESERVED', '该 TON 钱包已在本轮完成预热预约');
      }
      throw e;
    }

    // 权威 COUNT(*) 重算：同时更新本人（若为推荐人恢复 ACTIVE）及上级推荐人的有效计数，彻底杜绝并发双计与取消漂移
    await this._recomputeReferrerInvites(rId, uid, nowSec);
    let referrerUpdated = null;
    const saved = await this.db.prepare('SELECT * FROM warmup_reservations WHERE round_id = ? AND tg_user_id = ? LIMIT 1').bind(rId, uid).first();
    if (saved?.referrer_tg_id) {
      const updated = await this._recomputeReferrerInvites(rId, saved.referrer_tg_id, nowSec);
      if (updated && updated.tgUserId !== uid) referrerUpdated = updated;
    }

    return { reservation: this._formatReservationRow(saved), referrerUpdated, isNewSignup };
  }

  async syncWarmupWalletForUser({ tgUserId, walletAddress, walletActive = false, roundIds = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(tgUserId || '').trim();
    const cleanWallet = String(walletAddress || '').trim();
    if (!uid || !cleanWallet) return [];
    const wKey = addressKey(cleanWallet);
    const allowed = Array.isArray(roundIds) ? new Set(roundIds.map(Number)) : null;
    let rows = [];
    try {
      const res = await bindSql(this.db, "SELECT * FROM warmup_reservations WHERE tg_user_id = ? AND status = 'ACTIVE'", uid).all();
      rows = res?.results || [];
    } catch (e) {
      if (/no such table/i.test(String(e?.message || e))) return [];
      throw e;
    }
    const updates = [];
    for (const r of rows) {
      const rId = Number(r.round_id);
      if (allowed && !allowed.has(rId)) continue;
      const conflict = await bindSql(this.db,
        'SELECT 1 AS hit FROM warmup_reservations WHERE round_id = ? AND wallet_key = ? AND tg_user_id != ? LIMIT 1',
        rId, wKey, uid).first();
      if (conflict?.hit) continue;
      const nextActive = (Number(r.wallet_active || 0) === 1 || walletActive) ? 1 : 0;
      try {
        await bindSql(this.db,
          'UPDATE warmup_reservations SET wallet_address = ?, wallet_key = ?, wallet_active = ?, updated_at = ? WHERE round_id = ? AND tg_user_id = ?',
          cleanWallet, wKey, nextActive, nowSec, rId, uid).run();
      } catch (e) {
        if (/UNIQUE|constraint/i.test(String(e?.message || e))) continue;
        throw e;
      }
      let referrerUpdated = null;
      if (r.referrer_tg_id) {
        const updated = await this._recomputeReferrerInvites(rId, r.referrer_tg_id, nowSec);
        if (updated && updated.tgUserId !== uid) referrerUpdated = updated;
      }
      const fresh = await this.db.prepare('SELECT * FROM warmup_reservations WHERE round_id = ? AND tg_user_id = ? LIMIT 1').bind(rId, uid).first();
      updates.push({ roundId: rId, reservation: this._formatReservationRow(fresh), referrerUpdated });
    }
    return updates;
  }

  async cancelWarmupReservation({ roundId = 1, tgUserId, network = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const rId = Number(roundId);
    const uid = String(tgUserId || '').trim();
    const existing = await this.db.prepare('SELECT * FROM warmup_reservations WHERE round_id = ? AND tg_user_id = ? LIMIT 1').bind(rId, uid).first();
    if (!existing) return null;
    const cancel = this.db.prepare("UPDATE warmup_reservations SET status = 'CANCELLED', updated_at = ? WHERE round_id = ? AND tg_user_id = ?")
      .bind(nowSec, rId, uid);
    const table = await this.db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='warmup_reward_eligibilities'").first();
    if (table && existing.wallet_key && ['mainnet', 'testnet'].includes(network)) {
      await this.db.batch([cancel, this.db.prepare(`UPDATE warmup_reward_eligibilities SET status='CANCELLED',updated_at=?
        WHERE network=? AND round_id=? AND (invitee_key=? OR inviter_key=?) AND status='PENDING'`)
        .bind(nowSec, network, rId, existing.wallet_key, existing.wallet_key)]);
    } else await cancel.run();
    let referrerUpdated = null;
    if (existing.referrer_tg_id) {
      const updated = await this._recomputeReferrerInvites(rId, existing.referrer_tg_id, nowSec);
      if (updated && updated.tgUserId !== uid) referrerUpdated = updated;
    }
    return { ...this._formatReservationRow(existing), status: 'CANCELLED', updatedAt: nowSec, referrerUpdated };
  }

  async getWarmupReservation(roundId, tgUserId) {
    const row = await this.db
      .prepare('SELECT * FROM warmup_reservations WHERE round_id = ? AND tg_user_id = ? LIMIT 1')
      .bind(Number(roundId), String(tgUserId || '').trim())
      .first();
    return this._formatReservationRow(row);
  }

  async getWarmupRoundStats(roundId) {
    const rId = Number(roundId);
    const row = await bindSql(this.db,
      `SELECT
           COUNT(*) AS total_registered,
           SUM(CASE WHEN wallet_key IS NOT NULL THEN 1 ELSE 0 END) AS wallet_bound,
           SUM(CASE WHEN wallet_active = 1 THEN 1 ELSE 0 END) AS active_wallet,
           SUM(CASE WHEN remind_enabled = 1 THEN 1 ELSE 0 END) AS remind_enabled
         FROM warmup_reservations
         WHERE round_id = ? AND status = 'ACTIVE'`,
      rId).first();
    return {
      roundId: rId,
      totalRegistered: Number(row?.total_registered || 0),
      walletBoundCount: Number(row?.wallet_bound || 0),
      activeWalletCount: Number(row?.active_wallet || 0),
      remindEnabledCount: Number(row?.remind_enabled || 0),
    };
  }

  async getWarmupLeaderboardV2(roundId = 1, limit = 50) {
    const res = await bindSql(this.db,
      `SELECT tg_user_id, wallet_address, wallet_key, valid_invites, raw_invites
         FROM warmup_reservations
         WHERE round_id = ? AND status = 'ACTIVE'
         ORDER BY valid_invites DESC, raw_invites DESC, created_at ASC LIMIT ?`,
      Number(roundId), Number(limit)).all();
    return (res?.results || []).map((r, i) => ({
      rank: i + 1,
      label: maskWarmupUser(r.tg_user_id, r.wallet_address),
      walletAddress: maskWarmupUser(r.tg_user_id, r.wallet_address),
      validInvites: Number(r.valid_invites || 0),
      rawInvites: Number(r.raw_invites || 0),
      walletBound: Boolean(r.wallet_key),
    }));
  }

  async getWarmupAdminSummary(roundId, { readyWalletSet = null, actualOnchainStakers = null } = {}) {
    const rId = Number(roundId);
    const config = await this.getWarmupRoundConfig(rId);
    // The rank index serves a bounded Top 20. Keep aggregate and leaderboard in one D1 read batch.
    const tiers = Object.keys(WARMUP_INTENT_A9_ESTIMATE);
    const tierCounts = tiers.map((_, i) => `COUNT(CASE WHEN status = 'ACTIVE' AND intent_tier = ? THEN 1 END) AS t${i}`);
    const [statsResult, leadersResult] = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) AS n,
        COUNT(CASE WHEN status = 'ACTIVE' THEN 1 END) AS active,
        COUNT(CASE WHEN status = 'ACTIVE' AND wallet_key IS NOT NULL AND wallet_key <> '' THEN 1 END) AS bound,
        COUNT(CASE WHEN status = 'ACTIVE' AND wallet_active = 1 THEN 1 END) AS wallet_active,
        COUNT(CASE WHEN status = 'ACTIVE' AND COALESCE(remind_enabled, 1) = 1 THEN 1 END) AS remind_enabled,
        COUNT(CASE WHEN status = 'ACTIVE' AND reminded_at <> 0 THEN 1 END) AS reminded,
        ${tierCounts.join(', ')} FROM warmup_reservations WHERE round_id = ?`).bind(...tiers, rId),
      this.db.prepare(`SELECT tg_user_id, wallet_address, valid_invites, raw_invites, intent_tier
        FROM warmup_reservations WHERE round_id = ? AND status = 'ACTIVE' AND (valid_invites > 0 OR raw_invites > 0)
        ORDER BY valid_invites DESC, raw_invites DESC, created_at ASC LIMIT 20`).bind(rId),
    ]);
    const stats = statsResult.results[0];
    const totalActive = stats.active;
    const totalCancelled = stats.n - totalActive;
    const { bound: walletBoundCount, wallet_active: activeWalletCount, remind_enabled: remindEnabledCount, reminded: remindedCount } = stats;
    const intentBreakdown = Object.fromEntries(tiers.map((tier, i) => [tier, stats[`t${i}`]]));
    intentBreakdown.unset = totalActive - Object.values(intentBreakdown).reduce((a, b) => a + b, 0);
    const estimatedIntentA9Min = tiers.reduce((sum, tier) => sum + intentBreakdown[tier] * WARMUP_INTENT_A9_ESTIMATE[tier], 0);
    const topInviters = leadersResult.results.map((r, i) => ({
      rank: i + 1, tgUserId: String(r.tg_user_id), walletAddress: r.wallet_address || null,
      validInvites: Number(r.valid_invites || 0), rawInvites: Number(r.raw_invites || 0), intentTier: r.intent_tier || null,
    }));
    // Compatibility for independently backed adapters or explicit callers; never exceed D1's bind limit.
    let readyCapitalCount = 0;
    if (readyWalletSet?.size) {
      const keys = [...readyWalletSet].filter(key => typeof key === 'string' && key.length);
      for (let i = 0; i < keys.length; i += 80) {
        const chunk = keys.slice(i, i + 80);
        const row = await this.db.prepare(`SELECT COUNT(*) AS n FROM warmup_reservations
          WHERE round_id = ? AND status = 'ACTIVE' AND wallet_key IN (${chunk.map(() => '?').join(',')})`)
          .bind(rId, ...chunk).first();
        readyCapitalCount += row.n;
      }
    }
    return warmupSummary({
      roundId: rId, config, totalActive, totalCancelled, walletBoundCount, activeWalletCount,
      readyCapitalCount: readyWalletSet == null ? null : readyCapitalCount,
      remindEnabledCount, remindedCount, intentBreakdown, estimatedIntentA9Min, topInviters,
    }, actualOnchainStakers);
  }

  async listPendingWarmupReminders(roundId, limit = 25) {
    const res = await bindSql(this.db,
      `SELECT * FROM warmup_reservations
         WHERE round_id = ? AND status = 'ACTIVE' AND remind_enabled = 1 AND reminded_at IS NULL
         ORDER BY created_at ASC LIMIT ?`,
      Number(roundId), Number(limit)).all();
    return (res?.results || []).map((r) => this._formatReservationRow(r));
  }

  async markWarmupReminded(roundId, tgUserId, nowSec = Math.floor(Date.now() / 1000)) {
    const res = await this.db
      .prepare('UPDATE warmup_reservations SET reminded_at = ?, updated_at = ? WHERE round_id = ? AND tg_user_id = ? AND reminded_at IS NULL')
      .bind(nowSec, nowSec, Number(roundId), String(tgUserId || '').trim())
      .run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) === 1;
  }

  async getNotificationPrefs(tgUserId) {
    const uid = String(tgUserId || '').trim();
    if (!uid) throw new SocialError('BAD_REQUEST', 'tgUserId required');
    const row = await bindSql(this.db,
      'SELECT tg_user_id, settlement_push, updated_at FROM user_notification_prefs WHERE tg_user_id = ?',
      uid).first();
    return {
      tgUserId: uid,
      settlementPush: row ? Number(row.settlement_push) === 1 : true,
      hourlyCandlePush: false,
      subscribedExplicitly: Boolean(row),
      updatedAt: row ? Number(row.updated_at) : null,
    };
  }

  async setNotificationPrefs(tgUserId, { settlementPush }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(tgUserId || '').trim();
    if (!uid) throw new SocialError('BAD_REQUEST', 'tgUserId required');
    const next = Boolean(settlementPush);
    await bindSql(this.db,
      `INSERT INTO user_notification_prefs (tg_user_id, settlement_push, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(tg_user_id) DO UPDATE SET
           settlement_push = excluded.settlement_push,
           updated_at = excluded.updated_at`,
      uid, next ? 1 : 0, Number(nowSec)).run();
    return {
      tgUserId: uid,
      settlementPush: next,
      hourlyCandlePush: false,
      subscribedExplicitly: true,
      updatedAt: Number(nowSec),
    };
  }

  async ensureDefaultNotificationPrefs(tgUserId, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(tgUserId || '').trim();
    if (!uid) throw new SocialError('BAD_REQUEST', 'tgUserId required');
    await bindSql(this.db,
      'INSERT OR IGNORE INTO user_notification_prefs (tg_user_id, settlement_push, updated_at) VALUES (?, 1, ?)',
      uid, Number(nowSec)).run();
    return this.getNotificationPrefs(uid);
  }

  async disableSettlementPush(tgUserId, nowSec = Math.floor(Date.now() / 1000)) {
    return this.setNotificationPrefs(tgUserId, { settlementPush: false }, nowSec);
  }

  async listSettlementPushSubscribers({ limit = 25 } = {}) {
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 25)));
    const res = await bindSql(this.db,
      `SELECT tg_user_id FROM user_notification_prefs
         WHERE settlement_push = 1
         ORDER BY updated_at ASC, tg_user_id ASC
         LIMIT ?`,
      lim).all();
    return (res?.results || []).map((r) => String(r.tg_user_id));
  }

  async listPendingSettlementPushUsers(roundId, { limit = 25, maxUpdatedAt = null } = {}) {
    const rId = Math.floor(Number(roundId));
    if (!Number.isInteger(rId) || rId < 1) return [];
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 25)));
    const prefix = `settle_dm:${rId}:`;
    const cutoff = maxUpdatedAt !== null && maxUpdatedAt !== undefined && Number(maxUpdatedAt) > 0
      ? Number(maxUpdatedAt)
      : null;
    const sql = cutoff !== null
      ? `SELECT p.tg_user_id
         FROM user_notification_prefs p
         WHERE p.settlement_push = 1
           AND p.updated_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM tg_broadcast_events e
             WHERE e.event_key = ? || p.tg_user_id
           )
         ORDER BY p.updated_at ASC, p.tg_user_id ASC
         LIMIT ?`
      : `SELECT p.tg_user_id
         FROM user_notification_prefs p
         WHERE p.settlement_push = 1
           AND NOT EXISTS (
             SELECT 1 FROM tg_broadcast_events e
             WHERE e.event_key = ? || p.tg_user_id
           )
         ORDER BY p.updated_at ASC, p.tg_user_id ASC
         LIMIT ?`;
    const res = cutoff !== null
      ? await bindSql(this.db, sql, cutoff, prefix, lim).all()
      : await bindSql(this.db, sql, prefix, lim).all();
    return (res?.results || []).map((r) => String(r.tg_user_id));
  }
}

// ---------------------------------------------------------------------------
// 2. D1PredictionEngine (prediction_rounds, prediction_bets, prediction_rewards)
// ---------------------------------------------------------------------------

export class D1PredictionEngine {
  constructor({
    db,
    defaultPoolA9Raw = '1000000000000000',
    firstLossBonusRaw = DEFAULT_FIRST_LOSS_BONUS_RAW,
    firstLossCapRaw = DEFAULT_FIRST_LOSS_CAP_RAW,
    maxRewardPerUserRaw = MAX_PRED_REWARD_PER_USER_RAW,
    poolPerBetRaw = PRED_POOL_PER_BET_RAW,
    budgetLedger = null,
    questCardEngine = null,
  }) {
    if (!db) throw new Error('Cloudflare D1 binding (env.DB) is required');
    this.db = db;
    this.defaultPoolA9Raw = BigInt(defaultPoolA9Raw);
    this.firstLossBonusRaw = parseOptionalBigInt(firstLossBonusRaw, DEFAULT_FIRST_LOSS_BONUS_RAW);
    this.firstLossCapRaw = parseOptionalBigInt(firstLossCapRaw, DEFAULT_FIRST_LOSS_CAP_RAW);
    this.maxRewardPerUserRaw = parseOptionalBigInt(maxRewardPerUserRaw, MAX_PRED_REWARD_PER_USER_RAW);
    this.poolPerBetRaw = parseOptionalBigInt(poolPerBetRaw, PRED_POOL_PER_BET_RAW);
    this.budgetLedger = budgetLedger;
    this.questCardEngine = questCardEngine;
  }

  async placeBet({ roundId, userId, side, guessSlots = null, referrerId = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const rId = Number(roundId);
    const uid = String(userId || '').trim();
    const normSide = String(side || '').toUpperCase();
    if (!uid || !Number.isInteger(rId) || rId < 1) throw new GrowthError('BAD_REQUEST', 'valid roundId and userId required');
    if (normSide !== 'PASS' && normSide !== 'BURN') throw new GrowthError('BAD_REQUEST', 'side must be PASS or BURN');

    const settled = await bindSql(this.db, 'SELECT winning_side FROM prediction_rounds WHERE round_id = ?', rId).first();
    if (settled) throw new GrowthError('ROUND_SETTLED', `round ${rId} prediction already settled`);

    const existing = await bindSql(this.db, 'SELECT user_id FROM prediction_bets WHERE round_id = ? AND user_id = ?', rId, uid).first();
    if (existing) throw new GrowthError('ALREADY_BET', 'user already placed a prediction for this round');

    const slots = guessSlots === null || guessSlots === undefined ? null : Number(guessSlots);
    if (slots !== null && (!Number.isInteger(slots) || slots < 0 || slots > 12)) {
      throw new GrowthError('BAD_REQUEST', 'guessSlots must be 0..12');
    }

    const cleanRef = referrerId && String(referrerId).trim() !== uid ? String(referrerId).trim() : null;
    await bindSql(this.db,
      `INSERT INTO prediction_bets (round_id, user_id, side, guess_slots, referrer_id, status, reward_raw, created_at)
         VALUES (?, ?, ?, ?, ?, 'OPEN', '0', ?)`,
      rId, uid, normSide, slots, cleanRef, nowSec).run();

    return {
      roundId: rId,
      userId: uid,
      side: normSide,
      guessSlots: slots,
      referrerId: cleanRef,
      status: 'OPEN',
      rewardRaw: '0',
      createdAt: nowSec,
    };
  }

  async getInviteBoostCount(roundId, userId) {
    if (!roundId || !userId) return 0;
    const row = await this.db
      .prepare('SELECT COUNT(DISTINCT user_id) AS cnt FROM prediction_bets WHERE round_id = ? AND referrer_id = ?')
      .bind(Number(roundId), String(userId).trim())
      .first();
    return Math.min(5, Number(row?.cnt || 0));
  }

  async getRoundStats(roundId) {
    const rId = Number(roundId);
    const row = await this.db.prepare(`
      SELECT COUNT(*) AS total, COUNT(CASE WHEN side='PASS' THEN 1 END) AS passed,
        (SELECT winning_side FROM prediction_rounds WHERE round_id = ?) AS winner
      FROM prediction_bets WHERE round_id = ?`).bind(rId, rId).first();
    return predictionRoundStats(rId, row.passed, row.total - row.passed, row.winner);
  }

  async _ensureUserStatsRow(uid, nowSec) {
    await bindSql(this.db,
      `INSERT OR IGNORE INTO prediction_rewards
         (user_id, pending_activation_raw, activated_raw, pending_expires_at, total_settled, total_won, streak, updated_at)
         VALUES (?, '0', '0', NULL, 0, 0, 0, ?)`,
      uid, nowSec).run();
  }

  /**
   * 单用户原子结算辅助：通过 NOT NULL 子查询守卫保证 prediction_bets 仍为 OPEN
   * 且 prediction_rewards 的 pending_activation_raw/total_settled 快照未发生并发变更；
   * 全程绝不触碰 activated_raw，彻底杜绝并发 activateToPromo 导致的已激活奖励复活双花。
   */
  async _assertVoucherTable0017() {
    try {
      await this.db.prepare('SELECT 1 FROM pending_reward_vouchers LIMIT 1').first();
    } catch (e) {
      if (isMissingTableErr(e)) {
        throw new GrowthError(
          'MIGRATION_0017_REQUIRED',
          'pending_reward_vouchers 表缺失，请先执行 0017_actuarial_reservations_and_vouchers.sql 迁移',
        );
      }
      throw e;
    }
  }

  _buildAtomicSettlePair(rId, item, curStats, nowMs, nowSec) {
    const nextState = computeNextPendingState(curStats.pendingActivationRaw, curStats.pendingExpiresAt, item.deltaPending, nowMs);
    const nextPending = nextState.nextPendingRaw.toString();
    const nextExpiresAt = nextState.nextExpiresAt;
    const nextSettled = curStats.totalSettled + 1;
    const nextWon = curStats.totalWon + (item.isWin ? 1 : 0);
    const nextStreak = item.isWin ? curStats.streak + 1 : 0;
    const stmts = [
      bindSql(this.db,
        `UPDATE prediction_rewards
           SET pending_activation_raw = (
                 SELECT ?
                 FROM prediction_bets
                 WHERE round_id = ? AND user_id = ? AND status = 'OPEN'
                   AND EXISTS (
                     SELECT 1 FROM prediction_rewards
                     WHERE user_id = ? AND pending_activation_raw = ? AND total_settled = ?
                   )
               ),
               pending_expires_at = ?,
               total_settled = ?,
               total_won = ?,
               streak = ?,
               updated_at = ?
           WHERE user_id = ?`,
        nextPending,
          rId,
          item.userId,
          item.userId,
          curStats.pendingActivationRaw.toString(),
          curStats.totalSettled,
          nextExpiresAt,
          nextSettled,
          nextWon,
          nextStreak,
          nowSec,
          item.userId),
      bindSql(this.db,
        "UPDATE prediction_bets SET status = ?, reward_raw = ? WHERE round_id = ? AND user_id = ? AND status = 'OPEN'",
        item.targetStatus, item.rewardRaw.toString(), rId, item.userId),
    ];
    if (item.deltaPending > 0n) {
      const voucherId = item.isWin ? `pred_win:${rId}:${item.userId}` : `pred_fl:${rId}:${item.userId}`;
      const sourceKind = item.isWin ? 'PREDICTION_WIN' : 'PREDICTION_FIRST_LOSS';
      stmts.push(
        bindSql(this.db,
          `INSERT OR IGNORE INTO pending_reward_vouchers
               (voucher_id, user_id, source_bucket, source_kind, source_ref, amount_raw, expires_at_ms, status, activation_id, legacy_backfilled, resolved_at, created_at, updated_at)
             SELECT ?, ?, 'prediction', ?, ?, ?, ?, 'PENDING', NULL, 0, NULL, ?, ?
             WHERE EXISTS (SELECT 1 FROM prediction_bets WHERE round_id = ? AND user_id = ? AND status = ?)`,
          voucherId, item.userId, sourceKind, `round:${rId}`, item.deltaPending.toString(), nextExpiresAt, nowSec, nowSec,
            rId, item.userId, item.targetStatus),
      );
    }
    return stmts;
  }

  async _settleSingleUserWithCas(rId, item, nowMs, nowSec, { budgetLedger = null } = {}) {
    const useAtomicBudget = Boolean(item.deltaPending > 0n && budgetLedger && typeof budgetLedger.prepareAtomicReserve === 'function');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const betRow = await bindSql(this.db,
        'SELECT status FROM prediction_bets WHERE round_id = ? AND user_id = ?', rId, item.userId).first();
      if (!betRow || String(betRow.status) !== 'OPEN') return false;

      await this._ensureUserStatsRow(item.userId, nowSec);
      let st = await this._getUserStatsRow(item.userId);
      if (st.pendingActivationRaw > 0n && st.pendingExpiresAt !== null && nowMs > st.pendingExpiresAt) {
        await this.reclaimExpiredVouchers(nowMs, { budgetLedger, userId: item.userId, limit: 1 });
        st = await this._getUserStatsRow(item.userId);
      }
      const pair = this._buildAtomicSettlePair(rId, item, st, nowMs, nowSec);
      if (useAtomicBudget) {
        const budgetPrep = await budgetLedger.prepareAtomicReserve('prediction', item.deltaPending, nowSec);
        if (budgetPrep) {
          pair.push(
            budgetPrep.buildStrictUpdateStmt(
              ' AND EXISTS (SELECT 1 FROM prediction_bets WHERE round_id = ? AND user_id = ? AND status = ?)',
              [rId, item.userId, item.targetStatus],
            ),
          );
        }
      }
      try {
        await this.db.batch(pair);
        return true;
      } catch (e) {
        const msg = String(e?.message || e);
        if (/NOT NULL|UNIQUE|constraint/i.test(msg)) continue;
        throw e;
      }
    }
    throw new GrowthError('SETTLE_CONFLICT', `concurrent settlement conflict for user ${item.userId}`);
  }

  async settleRoundBets(roundId, passed, actualQualified, poolA9Raw = this.defaultPoolA9Raw, nowMs = Date.now(), { batchSize = 25, budgetLedger = this.budgetLedger, questCardEngine = this.questCardEngine } = {}) {
    const rId = Number(roundId);
    const already = await bindSql(this.db, 'SELECT winning_side FROM prediction_rounds WHERE round_id = ?', rId).first();
    if (already) throw new GrowthError('ROUND_SETTLED', `round ${rId} already settled`);

    const winSide = passed ? 'PASS' : 'BURN';
    const rawPool = BigInt(poolA9Raw);
    const nowSec = Math.floor(nowMs / 1000);
    const chunkSize = Math.max(1, Math.min(50, Number(batchSize) || 25));

    const betsRes = await bindSql(this.db,
      'SELECT * FROM prediction_bets WHERE round_id = ? ORDER BY created_at ASC, user_id ASC', rId).all();
    const bets = betsRes?.results || [];

    if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
      const { issue, summary } = predictionCardRound(questCardEngine, rId, winSide, nowSec);
      for (const b of bets) {
        const uid = String(b.user_id);
        const isWin = b.side === winSide;
        if (String(b.status) !== 'OPEN') {
          // Include persisted results when resuming an interrupted round.
          if (isWin) summary.winnersCount++;
          else if (String(b.status) === 'LOST_FIRST_BONUS') summary.firstLossBonusCount++;
          continue;
        }
        const targetStatus = await issue(uid, isWin);
        await this._ensureUserStatsRow(uid, nowSec);
        await this.db.batch([
          bindSql(this.db,
            "UPDATE prediction_bets SET status = ?, reward_raw = '0' WHERE round_id = ? AND user_id = ? AND status = 'OPEN'",
            targetStatus, rId, uid),
          bindSql(this.db,
            `UPDATE prediction_rewards
               SET total_settled = total_settled + 1,
                   total_won = total_won + ?,
                   streak = CASE WHEN ? = 1 THEN streak + 1 ELSE 0 END,
                   updated_at = ?
               WHERE user_id = ?`,
            isWin ? 1 : 0, isWin ? 1 : 0, nowSec, uid),
        ]);
      }
      await bindSql(this.db,
        'INSERT OR IGNORE INTO prediction_rounds (round_id, winning_side, actual_qualified, settled_at) VALUES (?, ?, ?, ?)',
        rId, winSide, Number(actualQualified), nowSec).run();
      return summary;
    }
    const dynamicCap = this.poolPerBetRaw > 0n ? BigInt(bets.length) * this.poolPerBetRaw : rawPool;
    const effectivePool = rawPool < dynamicCap ? rawPool : dynamicCap;

    const winners = [];
    const losers = [];
    let totalWeight = 0n;
    let firstLossRemaining = this.firstLossCapRaw;
    let firstLossBonusCount = 0;
    let firstLossBonusDistributed = 0n;

    // 一次聚合查询获取全轮邀请加成，消除每个 winner 的 N+1 查询
    const inviteRowsRes = await bindSql(this.db,
      `SELECT referrer_id, COUNT(DISTINCT user_id) AS cnt
         FROM prediction_bets
         WHERE round_id = ? AND referrer_id IS NOT NULL
         GROUP BY referrer_id`,
      rId).all();
    const inviteBoostMap = new Map();
    for (const row of inviteRowsRes?.results || []) {
      inviteBoostMap.set(String(row.referrer_id), Math.min(5, Number(row.cnt || 0)));
    }

    for (const b of bets) {
      if (b.side === winSide) {
        const exactBoost = b.guess_slots !== null && Number(b.guess_slots) === Number(actualQualified) ? 5n : 0n;
        const inviteBoost = BigInt(inviteBoostMap.get(String(b.user_id)) || 0);
        const rawW = 10n + exactBoost + inviteBoost;
        const weight = rawW > 20n ? 20n : rawW;
        winners.push({ bet: b, weight });
        totalWeight += weight;
      } else {
        const alreadyBonus = String(b.status) === 'LOST_FIRST_BONUS';
        const st = await this._getUserStatsRow(b.user_id);
        const isFirstSettled = String(b.status) === 'OPEN' ? st.totalSettled === 0 : alreadyBonus;
        if (isFirstSettled && this.firstLossBonusRaw > 0n && firstLossRemaining >= this.firstLossBonusRaw) {
          firstLossRemaining -= this.firstLossBonusRaw;
          firstLossBonusCount += 1;
          firstLossBonusDistributed += this.firstLossBonusRaw;
          losers.push({
            userId: b.user_id,
            status: String(b.status),
            isWin: false,
            targetStatus: 'LOST_FIRST_BONUS',
            rewardRaw: this.firstLossBonusRaw,
            deltaPending: this.firstLossBonusRaw,
          });
        } else {
          losers.push({
            userId: b.user_id,
            status: String(b.status),
            isWin: false,
            targetStatus: 'LOST',
            rewardRaw: 0n,
            deltaPending: 0n,
          });
        }
      }
    }

    let distributed = 0n;
    let openBudgetNeed = 0n;
    const pendingItems = [];
    for (const item of losers) {
      if (item.status === 'OPEN') {
        pendingItems.push(item);
        openBudgetNeed += item.deltaPending;
      }
    }
    for (const { bet, weight } of winners) {
      let amt = totalWeight > 0n ? (effectivePool * weight) / totalWeight : 0n;
      if (this.maxRewardPerUserRaw > 0n && amt > this.maxRewardPerUserRaw) {
        amt = this.maxRewardPerUserRaw;
      }
      distributed += amt;
      if (String(bet.status) === 'OPEN') {
        openBudgetNeed += amt;
        pendingItems.push({
          userId: bet.user_id,
          status: String(bet.status),
          isWin: true,
          targetStatus: 'WON_PENDING_ACTIVATION',
          rewardRaw: amt,
          deltaPending: amt,
        });
      }
    }

    if (openBudgetNeed > 0n) {
      await this._assertVoucherTable0017();
    }

    const hasAtomicBudget = Boolean(budgetLedger && typeof budgetLedger.prepareAtomicReserve === 'function');
    // 全轮预算熔断预检（只读校验，不提前落库）：预算不足直接抛 PROMO_BUDGET_EXHAUSTED（零写入），
    // 彻底消除“先扣预算后中断留空占”与“提交后超时误释放预算”两类预算/凭证失衡。
    if (openBudgetNeed > 0n && hasAtomicBudget) {
      await budgetLedger.prepareAtomicReserve('prediction', openBudgetNeed, nowSec);
    }

    let reservedBudget = 0n;
    if (openBudgetNeed > 0n && !hasAtomicBudget && budgetLedger && typeof budgetLedger.reserve === 'function') {
      await budgetLedger.reserve('prediction', openBudgetNeed, nowSec);
      reservedBudget = openBudgetNeed;
    }

    // 第二阶段：分批（每批 <= 25 人）在同一 db.batch() 内原子提交预算扣减 + 凭证写入 + 账本结算；
    // 任何单条 CAS 冲突整批回滚并回退到单用户同事务 CAS，不在结算完成前写 prediction_rounds。
    let settledBudget = 0n;
    try {
      for (let i = 0; i < pendingItems.length; i += chunkSize) {
        const slice = pendingItems.slice(i, i + chunkSize);
        const ensureStmts = slice.map((item) =>
          bindSql(this.db,
            `INSERT OR IGNORE INTO prediction_rewards
               (user_id, pending_activation_raw, activated_raw, pending_expires_at, total_settled, total_won, streak, updated_at)
               VALUES (?, '0', '0', NULL, 0, 0, 0, ?)`,
            item.userId, nowSec),
        );
        if (ensureStmts.length) await this.db.batch(ensureStmts);

        const batchStmts = [];
        let sliceBudgetNeed = 0n;
        for (const item of slice) {
          let st = await this._getUserStatsRow(item.userId);
          if (st.pendingActivationRaw > 0n && st.pendingExpiresAt !== null && nowMs > st.pendingExpiresAt) {
            await this.reclaimExpiredVouchers(nowMs, { budgetLedger, userId: item.userId, limit: 1 });
            st = await this._getUserStatsRow(item.userId);
          }
          const pair = this._buildAtomicSettlePair(rId, item, st, nowMs, nowSec);
          batchStmts.push(...pair);
          sliceBudgetNeed += item.deltaPending;
        }
        if (sliceBudgetNeed > 0n && hasAtomicBudget) {
          const budgetPrep = await budgetLedger.prepareAtomicReserve('prediction', sliceBudgetNeed, nowSec);
          if (budgetPrep) {
            batchStmts.push(budgetPrep.buildStrictUpdateStmt());
          }
        }

        try {
          await this.db.batch(batchStmts);
          settledBudget += sliceBudgetNeed;
        } catch (e) {
          const msg = String(e?.message || e);
          if (!/NOT NULL|UNIQUE|constraint/i.test(msg)) throw e;
          for (const item of slice) {
            const changed = await this._settleSingleUserWithCas(rId, item, nowMs, nowSec, { budgetLedger: hasAtomicBudget ? budgetLedger : null });
            if (changed) settledBudget += item.deltaPending;
          }
        }
      }
    } catch (e) {
      if (!hasAtomicBudget) {
        const unspent = reservedBudget > settledBudget ? reservedBudget - settledBudget : 0n;
        if (unspent > 0n && budgetLedger && typeof budgetLedger.release === 'function') {
          await budgetLedger.release('prediction', unspent, nowSec).catch(() => {});
        }
      }
      throw e;
    }

    // 仅非原子回退路径才需退还多预留差额；原子路径已与凭证同事务精确扣减
    if (!hasAtomicBudget) {
      const excessBudget = reservedBudget > settledBudget ? reservedBudget - settledBudget : 0n;
      if (excessBudget > 0n && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('prediction', excessBudget, nowSec).catch(() => {});
      }
    }

    // 全部注单结清后才落库 prediction_rounds 终态标记，确保半途失败可安全续跑
    const remainOpenRow = await bindSql(this.db,
      "SELECT COUNT(*) AS cnt FROM prediction_bets WHERE round_id = ? AND status = 'OPEN'", rId).first();
    if (Number(remainOpenRow?.cnt || 0) > 0) {
      throw new GrowthError('SETTLE_INCOMPLETE', `round ${rId} still has unsettled OPEN bets`);
    }
    await bindSql(this.db,
      'INSERT OR IGNORE INTO prediction_rounds (round_id, winning_side, actual_qualified, settled_at) VALUES (?, ?, ?, ?)',
      rId, winSide, Number(actualQualified), nowSec).run();

    return {
      roundId: rId,
      winSide,
      winnersCount: winners.length,
      effectivePoolRaw: effectivePool.toString(),
      distributedRaw: distributed.toString(),
      firstLossBonusCount,
      firstLossBonusDistributedRaw: firstLossBonusDistributed.toString(),
    };
  }

  async _getActivationById(activationId) {
    if (!activationId) return null;
    const row = await bindSql(this.db,
      'SELECT * FROM prediction_activations WHERE activation_id = ? LIMIT 1', String(activationId)).first();
    if (!row) return null;
    return {
      activationId: String(row.activation_id),
      userId: String(row.user_id),
      walletKey: String(row.wallet_key),
      walletAddress: String(row.wallet_address),
      activatedRaw: String(row.amount_raw),
      createdAt: Number(row.created_at),
    };
  }

  async creditPendingBonus(
    userId,
    amountRaw,
    nowMs = Date.now(),
    { sourceBucket = null, sourceKind = null, sourceRef = null, voucherId = null, budgetLedger = this.budgetLedger } = {},
  ) {
    const uid = String(userId || '').trim();
    const amt = BigInt(amountRaw || 0n);
    if (!uid || amt <= 0n) return { userId: uid, pendingActivationRaw: '0' };
    if (sourceBucket) await this._assertVoucherTable0017();
    const nowSec = Math.floor(nowMs / 1000);
    await this._ensureUserStatsRow(uid, nowSec);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let st = await this._getUserStatsRow(uid);
      if (st.pendingActivationRaw > 0n && st.pendingExpiresAt !== null && nowMs > st.pendingExpiresAt) {
        await this.reclaimExpiredVouchers(nowMs, { budgetLedger, userId: uid, limit: 1 });
        st = await this._getUserStatsRow(uid);
      }
      const curStr = st.pendingActivationRaw.toString();
      const next = computeNextPendingState(st.pendingActivationRaw, st.pendingExpiresAt, amt, nowMs);
      const nextPending = next.nextPendingRaw.toString();
      const stmts = [
        bindSql(this.db,
          `UPDATE prediction_rewards
             SET pending_activation_raw = CASE WHEN pending_activation_raw = ? THEN ? ELSE NULL END,
                 pending_expires_at = ?, updated_at = ?
             WHERE user_id = ?`,
          curStr, nextPending, next.nextExpiresAt, nowSec, uid),
      ];
      if (sourceBucket) {
        const vId = voucherId ? String(voucherId) : `v_${sourceKind || 'BONUS'}_${uid}_${nowMs}_${randomHex(4)}`;
        stmts.push(
          bindSql(this.db,
            `INSERT OR IGNORE INTO pending_reward_vouchers
                 (voucher_id, user_id, source_bucket, source_kind, source_ref, amount_raw, expires_at_ms, status, activation_id, legacy_backfilled, resolved_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', NULL, 0, NULL, ?, ?)`,
            vId, uid, String(sourceBucket), String(sourceKind || 'PENDING_BONUS'), String(sourceRef || vId), amt.toString(), next.nextExpiresAt, nowSec, nowSec),
        );
      }
      try {
        await this.db.batch(stmts);
        return { userId: uid, pendingActivationRaw: nextPending, pendingExpiresAt: next.nextExpiresAt };
      } catch (e) {
        if (/NOT NULL|UNIQUE|constraint/i.test(String(e?.message || e))) continue;
        throw e;
      }
    }
    throw new GrowthError('CREDIT_CONFLICT', 'concurrent pending bonus update conflict, please retry');
  }

  /**
   * Atomically deduct prediction_rewards.pending_activation_raw, mark PENDING vouchers ACTIVATED,
   * credit promo_balances.claimable_raw, and record a unique prediction_activations ledger row in ONE D1 batch.
   * - Exact expiry boundary (nowMs === pendingExpiresAt) remains activatable; only nowMs > pendingExpiresAt expires.
   * - On expiry, reclaims expired vouchers back to their original source buckets before throwing VOUCHER_EXPIRED.
   */
  async activateToPromo(userId, walletAddress, promoEngine, { qualified = false, nowMs = Date.now(), activationId = null, budgetLedger = this.budgetLedger } = {}) {
    const uid = String(userId || '').trim();
    const wallet = String(walletAddress || '').trim();
    if (!uid || !wallet) throw new GrowthError('BAD_REQUEST', 'userId and walletAddress required');
    if (qualified !== true) {
      throw new GrowthError(
        'ACTIVATION_REQUIREMENT_UNMET',
        '请先在宝箱商城购任意宝箱（0.99 GRAM 起）、链上锁仓，或直邀 1 位好友购箱后再激活',
      );
    }
    if (!promoEngine || promoEngine.db !== this.db) {
      throw new GrowthError(
        'PROMO_LEDGER_UNAVAILABLE',
        '推广账本未绑定到同一数据库，拒绝扣减待激活奖励',
      );
    }

    const actId = activationId ? String(activationId).trim().slice(0, 80) : `act:${uid}:${randomHex(8)}`;
    const nowSec = Math.floor(nowMs / 1000);
    const walletKey = addressKey(wallet);
    let hasVoucherTable = true;
    try {
      await this.db.prepare('SELECT 1 FROM pending_reward_vouchers LIMIT 1').first();
    } catch (e) {
      if (isMissingTableErr(e)) hasVoucherTable = false;
      else throw e;
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existing = await this._getActivationById(actId);
      if (existing) {
        if (existing.userId !== uid) {
          throw new GrowthError('ACTIVATION_ID_CONFLICT', 'activationId belongs to another user');
        }
        return { ...existing, idempotent: true };
      }

      const st = await this._getUserStatsRow(uid);
      if (st.pendingActivationRaw <= 0n) {
        return { userId: uid, walletAddress: wallet, activatedRaw: '0', activationId: null, idempotent: false };
      }

      if (st.pendingExpiresAt !== null && nowMs > st.pendingExpiresAt) {
        if (hasVoucherTable) {
          await this.reclaimExpiredVouchers(nowMs, { budgetLedger, userId: uid, limit: 1 });
        } else {
          await bindSql(this.db,
            `UPDATE prediction_rewards
               SET pending_activation_raw = '0', pending_expires_at = NULL, updated_at = ?
               WHERE user_id = ? AND pending_activation_raw = ? AND pending_expires_at = ?`,
            nowSec, uid, st.pendingActivationRaw.toString(), st.pendingExpiresAt).run();
        }
        throw new GrowthError('VOUCHER_EXPIRED', '待激活预言奖励已过期');
      }

      const amt = st.pendingActivationRaw;
      const nextActivated = st.activatedRaw + amt;

      const balRow = await ensurePromoBalance(this.db, wallet, walletKey, nowSec);
      if (!balRow) continue;
      const targetBalKey = String(balRow.wallet_address);
      const curClaimable = String(balRow.claimable_raw || '0');
      const nextClaimable = (BigInt(curClaimable) + amt).toString();

      const stmts = [
        bindSql(this.db,
          `INSERT INTO prediction_activations (activation_id, user_id, wallet_key, wallet_address, amount_raw, created_at)
             VALUES (
               ?, ?, ?, ?,
               (SELECT pending_activation_raw FROM prediction_rewards
                 WHERE user_id = ? AND pending_activation_raw = ?
                   AND (pending_expires_at IS NULL OR pending_expires_at >= ?)
                   AND EXISTS (SELECT 1 FROM promo_balances WHERE wallet_address = ? AND claimable_raw = ?)),
               ?
             )`,
          actId, uid, walletKey, wallet, uid, amt.toString(), nowMs, targetBalKey, curClaimable, nowSec),
        bindSql(this.db,
          `UPDATE prediction_rewards
             SET pending_activation_raw = '0', activated_raw = ?, pending_expires_at = NULL, updated_at = ?
             WHERE user_id = ? AND pending_activation_raw = ?`,
          nextActivated.toString(), nowSec, uid, amt.toString()),
        bindSql(this.db,
          `UPDATE promo_balances
             SET claimable_raw = ?, updated_at = ?
             WHERE wallet_address = ? AND claimable_raw = ?`,
          nextClaimable, nowSec, targetBalKey, curClaimable),
      ];
      if (hasVoucherTable) {
        stmts.push(
          bindSql(this.db,
            `UPDATE pending_reward_vouchers
               SET status = 'ACTIVATED', activation_id = ?, resolved_at = ?, updated_at = ?
               WHERE user_id = ? AND status = 'PENDING' AND expires_at_ms >= ?`,
            actId, nowSec, nowSec, uid, nowMs),
        );
      }

      try {
        await this.db.batch(stmts);
        return { userId: uid, walletAddress: wallet, activatedRaw: amt.toString(), activationId: actId, idempotent: false };
      } catch (e) {
        const msg = String(e?.message || e);
        if (/NOT NULL|UNIQUE|constraint/i.test(msg)) {
          continue;
        }
        throw e;
      }
    }
    throw new GrowthError('ACTIVATION_CONFLICT', 'concurrent activation conflict, please retry');
  }

  /**
   * Batched, resumable reclamation of expired 48H pending reward vouchers (expires_at_ms < nowMs).
   * Atomically updates pending_reward_vouchers, prediction_rewards, and promo_budget_ledger in ONE db.batch()
   * per user so concurrent activateToPromo or new grants NEVER double-credit or double-release.
   */
  async reclaimExpiredVouchers(nowMs = Date.now(), { budgetLedger = this.budgetLedger, userId = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit || 50))));
    const nowSec = Math.floor(nowMs / 1000);
    let candidateUsers = [];
    try {
      if (userId) {
        candidateUsers = [String(userId).trim()];
      } else {
        const vRes = await bindSql(this.db,
          `SELECT DISTINCT user_id FROM pending_reward_vouchers
             WHERE status = 'PENDING' AND expires_at_ms < ?
             ORDER BY expires_at_ms ASC LIMIT ?`,
          nowMs, safeLimit).all();
        const set = new Set((vRes?.results || []).map((r) => String(r.user_id)));
        if (set.size < safeLimit) {
          const pRes = await bindSql(this.db,
            `SELECT user_id FROM prediction_rewards
               WHERE pending_activation_raw != '0' AND pending_expires_at IS NOT NULL AND pending_expires_at < ?
               ORDER BY pending_expires_at ASC LIMIT ?`,
            nowMs, safeLimit - set.size).all();
          for (const r of pRes?.results || []) set.add(String(r.user_id));
        }
        candidateUsers = [...set];
      }
    } catch (e) {
      if (isMissingTableErr(e)) {
        return { processedUsers: 0, reclaimedVouchers: 0, reclaimedRaw: '0', byBucket: {} };
      }
      throw e;
    }

    let processedUsers = 0;
    let reclaimedVouchers = 0;
    let reclaimedRaw = 0n;
    const byBucket = {};

    for (const uid of candidateUsers) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const st = await this._getUserStatsRow(uid);
        const vRowsRes = await bindSql(this.db,
          `SELECT voucher_id, source_bucket, amount_raw, expires_at_ms
             FROM pending_reward_vouchers
             WHERE user_id = ? AND status = 'PENDING' AND expires_at_ms < ?
             ORDER BY created_at ASC`,
          uid, nowMs).all();
        const expiredVouchers = vRowsRes?.results || [];
        const vaultExpired = st.pendingActivationRaw > 0n && st.pendingExpiresAt !== null && nowMs > st.pendingExpiresAt;
        if (expiredVouchers.length === 0 && !vaultExpired) break;

        const bucketSums = new Map();
        let voucherSum = 0n;
        for (const v of expiredVouchers) {
          const amt = BigInt(String(v.amount_raw || '0'));
          voucherSum += amt;
          const b = String(v.source_bucket);
          bucketSums.set(b, (bucketSums.get(b) || 0n) + amt);
        }

        const nextPending = vaultExpired
          ? 0n
          : (st.pendingActivationRaw >= voucherSum ? st.pendingActivationRaw - voucherSum : 0n);
        const nextExpiresAt = (vaultExpired || nextPending === 0n) ? null : st.pendingExpiresAt;

        const stmts = [];
        if (st.pendingActivationRaw > 0n || vaultExpired) {
          stmts.push(
            bindSql(this.db,
              `UPDATE prediction_rewards
                 SET pending_activation_raw = CASE
                       WHEN pending_activation_raw = ?
                        AND (pending_expires_at IS NULL OR pending_expires_at < ? OR ? = 0)
                       THEN ? ELSE NULL END,
                     pending_expires_at = ?,
                     updated_at = ?
                 WHERE user_id = ?`,
              st.pendingActivationRaw.toString(),
                nowMs,
                vaultExpired ? 1 : 0,
                nextPending.toString(),
                nextExpiresAt,
                nowSec,
                uid),
          );
        }

        for (const v of expiredVouchers) {
          stmts.push(
            bindSql(this.db,
              `UPDATE pending_reward_vouchers
                 SET status = CASE WHEN status = 'PENDING' AND expires_at_ms < ? THEN 'EXPIRED_RELEASED' ELSE NULL END,
                     resolved_at = ?,
                     updated_at = ?
                 WHERE voucher_id = ?`,
              nowMs, nowSec, nowSec, String(v.voucher_id)),
          );
        }

        const sortedBuckets = [...bucketSums.entries()].sort((a, b) => a[0].localeCompare(b[0]));
        for (const [bucket, sum] of sortedBuckets) {
          if (sum > 0n && budgetLedger && typeof budgetLedger.prepareAtomicRelease === 'function') {
            const relPrep = await budgetLedger.prepareAtomicRelease(bucket, sum, nowSec);
            if (relPrep) stmts.push(relPrep.buildStrictUpdateStmt());
          }
        }

        if (stmts.length === 0) break;
        try {
          await this.db.batch(stmts);
          processedUsers += 1;
          reclaimedVouchers += expiredVouchers.length;
          reclaimedRaw += voucherSum;
          for (const [bucket, sum] of sortedBuckets) {
            byBucket[bucket] = (BigInt(byBucket[bucket] || '0') + sum).toString();
          }
          break;
        } catch (e) {
          if (/NOT NULL|UNIQUE|constraint/i.test(String(e?.message || e))) continue;
          throw e;
        }
      }
    }

    return { processedUsers, reclaimedVouchers, reclaimedRaw: reclaimedRaw.toString(), byBucket };
  }

  async listPendingVouchers(userId = null, { status = null } = {}) {
    try {
      let sql = 'SELECT * FROM pending_reward_vouchers WHERE 1=1';
      const args = [];
      if (userId) {
        sql += ' AND user_id = ?';
        args.push(String(userId).trim());
      }
      if (status) {
        sql += ' AND status = ?';
        args.push(String(status).trim());
      }
      sql += ' ORDER BY created_at ASC';
      const res = await this.db.prepare(sql).bind(...args).all();
      return (res?.results || []).map((r) => ({
        voucherId: String(r.voucher_id),
        userId: String(r.user_id),
        sourceBucket: String(r.source_bucket),
        sourceKind: String(r.source_kind),
        sourceRef: String(r.source_ref),
        amountRaw: String(r.amount_raw),
        expiresAtMs: Number(r.expires_at_ms),
        status: String(r.status),
        activationId: r.activation_id || null,
        legacyBackfilled: Number(r.legacy_backfilled || 0) === 1,
        resolvedAt: r.resolved_at === null || r.resolved_at === undefined ? null : Number(r.resolved_at),
        createdAt: Number(r.created_at || 0),
        updatedAt: Number(r.updated_at || 0),
      }));
    } catch (e) {
      if (isMissingTableErr(e)) return [];
      throw e;
    }
  }

  async getUserSummary(userId, roundId = null) {
    const uid = String(userId || '').trim();
    const st = await this._getUserStatsRow(uid);
    let currentBet = null;
    if (roundId) {
      const row = await bindSql(this.db,
        'SELECT * FROM prediction_bets WHERE round_id = ? AND user_id = ?', Number(roundId), uid).first();
      if (row) {
        currentBet = {
          roundId: Number(row.round_id),
          userId: row.user_id,
          side: row.side,
          guessSlots: row.guess_slots === null || row.guess_slots === undefined ? null : Number(row.guess_slots),
          referrerId: row.referrer_id || null,
          status: row.status,
          rewardRaw: String(row.reward_raw),
          createdAt: Number(row.created_at),
        };
      }
    }
    const inviteBoostCount = roundId ? await this.getInviteBoostCount(roundId, uid) : 0;
    return predictionUserSummary(uid, st, currentBet, inviteBoostCount);
  }

  async listExpiringPendingVaults({ nowMs = Date.now(), windowMs = 6 * 3600 * 1000, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const deadlineMs = Number(nowMs) + Number(windowMs);
    const res = await bindSql(this.db,
      `SELECT user_id, pending_activation_raw, pending_expires_at
         FROM prediction_rewards
         WHERE pending_activation_raw != '0'
           AND pending_expires_at IS NOT NULL
           AND pending_expires_at > ?
           AND pending_expires_at <= ?
         ORDER BY pending_expires_at ASC
         LIMIT ?`,
      Number(nowMs), deadlineMs, safeLimit).all();
    return (res?.results || [])
      .filter((r) => {
        try { return BigInt(r.pending_activation_raw || '0') > 0n; } catch { return false; }
      })
      .map((r) => ({
        userId: String(r.user_id),
        pendingActivationRaw: String(r.pending_activation_raw),
        pendingExpiresAt: Number(r.pending_expires_at),
      }));
  }

  async _getUserStatsRow(uid) {
    const row = await bindSql(this.db, 'SELECT * FROM prediction_rewards WHERE user_id = ?', uid).first();
    if (!row) {
      return {
        pendingActivationRaw: 0n,
        activatedRaw: 0n,
        pendingExpiresAt: null,
        totalSettled: 0,
        totalWon: 0,
        streak: 0,
      };
    }
    return {
      pendingActivationRaw: BigInt(row.pending_activation_raw || '0'),
      activatedRaw: BigInt(row.activated_raw || '0'),
      pendingExpiresAt: row.pending_expires_at === null || row.pending_expires_at === undefined ? null : Number(row.pending_expires_at),
      totalSettled: Number(row.total_settled || 0),
      totalWon: Number(row.total_won || 0),
      streak: Number(row.streak || 0),
    };
  }
}

// ---------------------------------------------------------------------------
// 2b. D1ProgressionEngine (user_progression, user_task_claims)
// ---------------------------------------------------------------------------
export class D1ProgressionEngine {
  constructor({ db }) {
    if (!db) throw new Error('Cloudflare D1 binding (env.DB) is required');
    this.db = db;
  }

  async _getUserRow(uid) {
    const row = await bindSql(this.db, 'SELECT * FROM user_progression WHERE user_id = ?', uid).first();
    if (!row) {
      return {
        userId: uid,
        exp: 0,
        level: 1,
        checkinStreak: 0,
        lastCheckinDay: null,
        totalStamps: 0,
        updatedAt: 0,
      };
    }
    return {
      userId: String(row.user_id),
      exp: Number(row.exp || 0),
      level: Number(row.level || 1),
      checkinStreak: Number(row.checkin_streak || 0),
      lastCheckinDay: row.last_checkin_day || null,
      totalStamps: Number(row.total_stamps || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  async getUserSummary(userId, nowSec = Math.floor(Date.now() / 1000), { hasPredictionBet = false } = {}) {
    const uid = String(userId || '').trim();
    if (!uid) throw new GrowthError('BAD_REQUEST', 'userId required');
    const todayStr = utcDayFromSec(nowSec);
    // Read a single snapshot. Past predictions unlock one achievement,
    // so only their existence matters, even for years of daily activity.
    const [profile, claims] = await this.db.batch([
      this.db.prepare(`
        SELECT p.exp, p.checkin_streak AS checkinStreak, p.last_checkin_day AS lastCheckinDay,
          p.total_stamps AS totalStamps, EXISTS (
            SELECT 1 FROM user_task_claims WHERE user_id = member.uid AND task_key = 'daily_prediction'
          ) AS hasEverPredicted
        FROM (SELECT ? AS uid) member LEFT JOIN user_progression p ON p.user_id = member.uid`).bind(uid),
      this.db.prepare(`
        SELECT task_key, period_key FROM user_task_claims
        WHERE user_id = ? AND period_key IN (?, 'ONCE') ORDER BY period_key, task_key`).bind(uid, todayStr),
    ]);
    if (profile?.success === false || profile?.results?.length !== 1 ||
        claims?.success === false || !Array.isArray(claims?.results)) {
      throw new Error('Incomplete progression summary');
    }
    const todayClaims = [], onceClaims = [];
    for (const claim of claims.results) {
      (claim.period_key === todayStr ? todayClaims : onceClaims).push(claim.task_key);
    }
    return buildProgressionSummary({
      ...profile.results[0], userId: uid, todayStr, todayClaims, onceClaims, hasPredictionBet,
    });
  }

  async claimTask({ userId, taskKey, hasPredictionBet = false }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(userId || '').trim();
    const tKey = String(taskKey || '').trim();
    if (!uid || !tKey) throw new GrowthError('BAD_REQUEST', 'userId and taskKey required');
    const task = PROGRESSION_TASKS[tKey];
    if (!task) throw new GrowthError('UNKNOWN_TASK', `unknown progression task: ${tKey}`);

    const todayStr = utcDayFromSec(nowSec);
    const periodKey = task.periodType === 'ONCE' ? 'ONCE' : todayStr;

    const existing = await bindSql(this.db,
      'SELECT 1 AS hit FROM user_task_claims WHERE user_id = ? AND task_key = ? AND period_key = ?',
      uid, tKey, periodKey).first();
    if (existing) {
      throw new GrowthError('ALREADY_CLAIMED', '该手账印章已盖章领取，不可重复领取');
    }

    const u = await this._getUserRow(uid);
    const curStreak = computeEffectiveStreak(u.checkinStreak, u.lastCheckinDay, todayStr);

    if (tKey === 'daily_prediction' && !hasPredictionBet) {
      throw new GrowthError('TASK_PREREQUISITE_UNMET', '请先参与本轮 0 GRAM 12H 达标竞猜后再盖章');
    }
    if (tKey === 'daily_full_bonus') {
      const cntRow = await bindSql(this.db,
        `SELECT COUNT(DISTINCT task_key) AS cnt FROM user_task_claims
           WHERE user_id = ? AND period_key = ? AND task_key IN ('daily_checkin', 'daily_prediction', 'daily_observe', 'daily_share')`,
        uid, todayStr).first();
      if (Number(cntRow?.cnt || 0) < DAILY_STAMP_KEYS.length) {
        throw new GrowthError('TASK_PREREQUISITE_UNMET', '集齐今日全部 4 枚日常印章后方可领取满章加赠');
      }
    }
    if (tKey === 'ach_first_stamp' && u.totalStamps < 1) {
      throw new GrowthError('TASK_PREREQUISITE_UNMET', '需至少完成 1 次手账盖章后解锁');
    }
    if (tKey === 'ach_streak_3' && curStreak < 3) {
      throw new GrowthError('TASK_PREREQUISITE_UNMET', '连续打卡满 3 天后解锁');
    }
    if (tKey === 'ach_pred_pioneer') {
      let hasEverPred = Boolean(hasPredictionBet);
      if (!hasEverPred) {
        const predClaim = await bindSql(this.db,
          "SELECT 1 AS hit FROM user_task_claims WHERE user_id = ? AND task_key = 'daily_prediction' LIMIT 1",
          uid).first();
        hasEverPred = Boolean(predClaim);
      }
      if (!hasEverPred) {
        throw new GrowthError('TASK_PREREQUISITE_UNMET', '需完成至少 1 次 12H 达标竞猜后解锁');
      }
    }
    if (tKey === 'ach_stamp_10' && u.totalStamps < 10) {
      throw new GrowthError('TASK_PREREQUISITE_UNMET', '累计集齐 10 枚手账印章后解锁');
    }

    // 原子唯一插入防并发重复发奖：仅当 INSERT OR IGNORE 实际写入 1 行时才累加 EXP
    const ins = await bindSql(this.db,
      `INSERT OR IGNORE INTO user_task_claims (user_id, task_key, period_key, exp_awarded, claimed_at)
         VALUES (?, ?, ?, ?, ?)`,
      uid, tKey, periodKey, task.exp, nowSec).run();
    const changed = Number(ins?.meta?.changes ?? ins?.changes ?? 0);
    if (changed !== 1) {
      throw new GrowthError('ALREADY_CLAIMED', '该手账印章已盖章领取，不可重复领取');
    }

    let nextStreak = u.checkinStreak;
    let nextCheckinDay = u.lastCheckinDay;
    if (tKey === 'daily_checkin') {
      if (u.lastCheckinDay === todayStr) {
        nextStreak = Math.max(1, u.checkinStreak);
      } else if (u.lastCheckinDay === prevUtcDay(todayStr)) {
        nextStreak = u.checkinStreak + 1;
      } else {
        nextStreak = 1;
      }
      nextCheckinDay = todayStr;
    }

    const nextExp = u.exp + task.exp;
    const nextLevel = levelFromExp(nextExp);
    const stampDelta = task.kind === 'daily' ? 1 : 0;
    const nextStamps = u.totalStamps + stampDelta;

    await bindSql(this.db,
      `INSERT INTO user_progression (user_id, exp, level, checkin_streak, last_checkin_day, total_stamps, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           exp = user_progression.exp + ?,
           level = (user_progression.exp + ?) / 200 + 1,
           checkin_streak = ?,
           last_checkin_day = ?,
           total_stamps = user_progression.total_stamps + ?,
           updated_at = ?`,
      uid,
        nextExp,
        nextLevel,
        nextStreak,
        nextCheckinDay,
        nextStamps,
        nowSec,
        task.exp,
        task.exp,
        nextStreak,
        nextCheckinDay,
        stampDelta,
        nowSec).run();

    return {
      claimedTask: tKey,
      periodKey,
      expAwarded: task.exp,
      progression: await this.getUserSummary(uid, nowSec, { hasPredictionBet }),
    };
  }
}

/**
 * Idempotent reconciliation & backfill for pre-0017 legacy presale orders.
 * - For determinable active/paid/pending-referral legacy orders, atomically reserves their
 *   unreserved bonus + 6% referral exposure into presale_promo (legacy_backfilled = 0) so
 *   new orders CANNOT crowd out pre-0017 paid orders and payouts settle cleanly without NEEDS_REVIEW.
 * - If budget headroom is exhausted or SKU/obligation is ambiguous, records OPEN
 *   LEGACY_PRESALE_UNRESERVED items in actuarial_reconciliation_items which ALSO protect
 *   new-order budget headroom during createOrderAtomic.
 */
export async function reconcileLegacyPresaleOrders(db, nowSec = Math.floor(Date.now() / 1000), { budgetLedger = null } = {}) {
  const ledger = budgetLedger || new D1PromoBudgetLedger({ db });
  await db.prepare(`UPDATE actuarial_reconciliation_items
    SET evidenced_raw = '0', unexplained_raw = recorded_raw,
        detail_json = json_remove(detail_json, '$.hasCreditAndBudgetEvidence'), updated_at = ?
    WHERE category = 'LEGACY_REFERRAL_CREDITING_REVIEW' AND status = 'OPEN' AND evidenced_raw != '0'`)
    .bind(nowSec).run();
  const res = await db
    .prepare(
      `SELECT o.*, c.status AS credit_status, c.amount_raw AS credit_amount_raw
       FROM presale_orders o
       LEFT JOIN presale_order_reservations r ON r.order_id = o.order_id
       LEFT JOIN presale_referral_credits c ON c.order_id = o.order_id
       WHERE r.order_id IS NULL
       ORDER BY o.created_at ASC`,
    )
    .all();
  const rows = res?.results || [];
  let backfilled = 0;
  let reservedBudgetCount = 0;
  let reconciliationLogged = 0;
  let skippedTerminal = 0;

  for (const row of rows) {
    const status = String(row.status || '');
    const isExpiredUnpaid = ['PENDING_PAYMENT', 'PENDING_TON'].includes(status)
      && Number(row.expires_at || 0) > 0 && Number(row.expires_at) < nowSec;
    const isClosedRefund = ['REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE', 'EXPIRED', 'CANCELLED', 'DUST_IGNORED'].includes(status);
    const hasPendingReferral = ['PENDING', 'CREDITING', 'NEEDS_REVIEW'].includes(String(row.credit_status || ''));
    const isCompletedNoPendingRef = status === 'COMPLETED' && !hasPendingReferral;

    if (isExpiredUnpaid || isClosedRefund || isCompletedNoPendingRef) {
      skippedTerminal += 1;
      continue;
    }

    const skuId = row.sku_id || CHEST_MALL_NANO_TO_SKU[String(row.ton_nano || '')] || null;
    const pack = skuId ? CHEST_MALL_CATALOG[skuId] : null;
    const baseA9Raw = BigInt(row.a9_amount_raw || '0');
    const bonusRolled = Number(row.bonus_rolled || 0) === 1;
    const bonusA9Raw = BigInt(row.bonus_a9_raw || '0');
    const hasRef = Boolean(row.referrer_id && addressKey(row.referrer_id) !== (row.wallet_key || addressKey(row.wallet_address)));
    const expectedRefRaw = hasRef ? (baseA9Raw * REFERRAL_BPS) / 100n : 0n;

    if (!pack) {
      const itemId = `legacy_presale_ambiguous:${row.order_id}`;
      const ins = await bindSql(db,
        `INSERT OR IGNORE INTO actuarial_reconciliation_items
             (item_id, category, entity_key, recorded_raw, evidenced_raw, unexplained_raw, detail_json, status, created_at, updated_at)
           VALUES (?, 'LEGACY_PRESALE_UNRESERVED', ?, ?, '0', ?, ?, 'OPEN', ?, ?)`,
        itemId,
          String(row.order_id),
          baseA9Raw.toString(),
          baseA9Raw.toString(),
          JSON.stringify({ orderId: row.order_id, status, tonNano: String(row.ton_nano || '0'), reason: 'unknown_legacy_sku' }),
          nowSec,
          nowSec).run();
      if (changes(ins) === 1) reconciliationLogged += 1;
      continue;
    }

    const reservedBonusRaw = bonusRolled ? bonusA9Raw : BigInt(pack.maxBoostA9Raw || '0');
    const settledBonusRaw = bonusRolled ? bonusA9Raw : 0n;
    const bonusStatus = bonusRolled ? 'SETTLED' : (reservedBonusRaw > 0n ? 'RESERVED' : 'SETTLED');
    const creditStatus = String(row.credit_status || '');
    const referralAmbiguous = hasRef && (creditStatus === 'CREDITING' || creditStatus === 'NEEDS_REVIEW');
    const referralStatus = !hasRef
      ? 'NONE'
      : (creditStatus === 'CREDITED' ? 'CREDITED' : 'RESERVED');
    const resStatus = bonusStatus === 'SETTLED' && (referralStatus === 'NONE' || referralStatus === 'CREDITED')
      ? 'COMPLETED'
      : ((status === 'NEEDS_REVIEW' || referralAmbiguous) ? 'NEEDS_REVIEW' : 'ACTIVE');

    // 对处于 CREDITING / NEEDS_REVIEW 的存量返佣，旧版可能已完成预算扣减及/或推广余额入账：
    // 严禁自动重复扣减 presale_promo 预算！先核查既有入账与扣账证据，并转入对账清单保留责任。
    const bonusAutoReserve = bonusStatus === 'RESERVED' ? reservedBonusRaw : 0n;
    const referralAutoReserve = (referralStatus === 'RESERVED' && !referralAmbiguous) ? expectedRefRaw : 0n;
    const autoReserveNeed = bonusAutoReserve + referralAutoReserve;

    if (referralAmbiguous && expectedRefRaw > 0n) {
      // The old ledger has no per-order budget or balance entry for an interrupted credit.
      const disputedRaw = BigInt(row.credit_amount_raw || '0');
      const holdRaw = disputedRaw > 0n ? disputedRaw : expectedRefRaw;
      const itemId = `legacy_referral_review:${row.order_id}`;
      const insAmb = await bindSql(db,
        `INSERT OR IGNORE INTO actuarial_reconciliation_items
             (item_id, category, entity_key, recorded_raw, evidenced_raw, unexplained_raw, detail_json, status, created_at, updated_at)
           VALUES (?, 'LEGACY_REFERRAL_CREDITING_REVIEW', ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
        itemId,
          String(row.order_id),
          holdRaw.toString(),
          '0',
          holdRaw.toString(),
          JSON.stringify({
            orderId: row.order_id,
            orderStatus: status,
            creditStatus,
            referrer: String(row.referrer_id || ''),
            expectedRefRaw: expectedRefRaw.toString(),
            holdRaw: holdRaw.toString(),
            reason: 'legacy_referral_crediting_or_needs_review_no_auto_deduct',
          }),
          nowSec,
          nowSec).run();
      if (changes(insAmb) === 1) reconciliationLogged += 1;
    }

    let reservedInBudget = false;
    if (autoReserveNeed > 0n && typeof ledger?.prepareAtomicReserve === 'function') {
      const legacyFlag = referralAmbiguous ? 1 : 0;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        let budgetPrep = null;
        try {
          budgetPrep = await ledger.prepareAtomicReserve('presale_promo', autoReserveNeed, nowSec);
        } catch (e) {
          if (e?.code === 'PROMO_BUDGET_EXHAUSTED') break;
          throw e;
        }
        if (!budgetPrep) break;
        try {
          const out = await db.batch([
            bindSql(db,
              `INSERT INTO presale_order_reservations
                   (order_id, sku_id, base_a9_raw, reserved_bonus_raw, settled_bonus_raw, released_bonus_raw,
                    reserved_referral_raw, referral_bps, max_boost_bps, bonus_status, referral_status, status,
                    legacy_backfilled, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, '0', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              String(row.order_id),
                skuId,
                baseA9Raw.toString(),
                reservedBonusRaw.toString(),
                settledBonusRaw.toString(),
                expectedRefRaw.toString(),
                hasRef ? Number(REFERRAL_BPS) : 0,
                Number(pack.maxBoostBps || 0),
                bonusStatus,
                referralStatus,
                resStatus,
                legacyFlag,
                nowSec,
                nowSec),
            budgetPrep.buildStrictUpdateStmt(
              ' AND EXISTS (SELECT 1 FROM presale_order_reservations WHERE order_id = ?)',
              [String(row.order_id)],
            ),
          ]);
          if (changes(out?.[0]) === 1) {
            backfilled += 1;
            reservedBudgetCount += 1;
            reservedInBudget = true;
          }
          break;
        } catch (e) {
          if (isUnique(e)) {
            reservedInBudget = true; // already backfilled concurrently
            break;
          }
          if (isNotNullOrConstraint(e)) continue;
          throw e;
        }
      }
    }

    if (!reservedInBudget) {
      const insRes = await bindSql(db,
        `INSERT OR IGNORE INTO presale_order_reservations
             (order_id, sku_id, base_a9_raw, reserved_bonus_raw, settled_bonus_raw, released_bonus_raw,
              reserved_referral_raw, referral_bps, max_boost_bps, bonus_status, referral_status, status,
              legacy_backfilled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, '0', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        String(row.order_id),
          skuId,
          baseA9Raw.toString(),
          reservedBonusRaw.toString(),
          settledBonusRaw.toString(),
          expectedRefRaw.toString(),
          hasRef ? Number(REFERRAL_BPS) : 0,
          Number(pack.maxBoostBps || 0),
          bonusStatus,
          referralStatus,
          resStatus,
          nowSec,
          nowSec).run();
      if (changes(insRes) === 1) backfilled += 1;

      if (autoReserveNeed > 0n) {
        const itemId = `legacy_presale_unreserved:${row.order_id}`;
        const insRec = await bindSql(db,
          `INSERT OR IGNORE INTO actuarial_reconciliation_items
               (item_id, category, entity_key, recorded_raw, evidenced_raw, unexplained_raw, detail_json, status, created_at, updated_at)
             VALUES (?, 'LEGACY_PRESALE_UNRESERVED', ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
          itemId,
            String(row.order_id),
            autoReserveNeed.toString(),
            autoReserveNeed.toString(),
            '0',
            JSON.stringify({
              orderId: row.order_id,
              status,
              skuId,
              bonusStatus,
              referralStatus,
              reservedBonusRaw: reservedBonusRaw.toString(),
              reservedReferralRaw: expectedRefRaw.toString(),
              reason: 'budget_exhausted_during_reconcile',
            }),
            nowSec,
            nowSec).run();
        if (changes(insRec) === 1) reconciliationLogged += 1;
      }
    }
  }

  return { scanned: rows.length, backfilled, reservedBudgetCount, reconciliationLogged, skippedTerminal };
}

// Fixed, internal catalog only. No order or user data is interpolated in SQL.
const mallPacks = Object.values(CHEST_MALL_CATALOG);
const knownSku = mallPacks.map(({ skuId }) => `sku_id = '${skuId}'`).join(' OR ');
const mallCounts = mallPacks.map(({ tier, skuId }) => `COUNT(*) FILTER (WHERE sku_id = '${skuId}') AS ${tier}`).join(', ');
// A CASE uses direct comparisons. An IN list builds a temporary index that
// adds a read per matching order in the local D1 engine.
// A price pair proves decimal syntax only. The order SKU still decides
// the tier, and only completed orders can ever contribute to a holding.
const plainAmounts = `bonus_a9_raw = '0' AND refund_ton_nano = '0' AND CASE ton_nano ${mallPacks.map(({ priceNano, baseA9Raw }) =>
  `WHEN '${priceNano}' THEN a9_amount_raw = '${baseA9Raw}'`
).join(' ')} END`;

/** D1-backed presale engine (production). Constructor options match PresaleHotWalletEngine + `db`. */
export class D1PresaleStore extends PresaleEngine {
  constructor({ db, ...opts }) {
    super({ ...opts, repo: new D1PresaleRepo({ db }) });
  }

  // Return a usable inventory only if this wallet has no pending BOOST repair.
  // A missing legacy column or failed read must still take the normal recovery path.
  async listChestOrdersWithoutRecovery(walletAddress) {
    if (this.chestEngine?.db !== this.repo.db) return null;
    return this.listChestHoldingOrders(walletAddress, { beforeRecovery: true }).catch(() => null);
  }

  // Display-only inventory. Keep the same legacy address and BigInt checks as listOrders,
  // including malformed historical amounts, without loading quotes or card deliveries.
  async listChestHoldingOrders(walletAddress, { beforeRecovery = false } = {}) {
    let query, result;
    try {
      query = this.prepareChestHoldings(walletAddress, beforeRecovery);
      result = await query.statement.all();
    } catch (error) {
      if (beforeRecovery) throw error;
      // Older schemas or historical binary values cannot use this JSON projection.
      if (!/no such column:\s*(?:sku_id|bonus_a9_raw)\b|JSON cannot hold BLOB values/i.test(String(error?.message || error))) throw error;
      return this.listOrders(walletAddress);
    }
    return query.decode(result);
  }

  prepareChestHoldings(walletAddress, beforeRecovery, inventoryOwner = null) {
    const key = addressKey(walletAddress);
    // Numeric markers cannot collide with TEXT statuses. Only 2 allows same-snapshot verification.
    const state = beforeRecovery
      ? `CASE WHEN status = 'COMPLETED' AND open_mode = 'BOOST' AND bonus_rolled IS NOT 1
          AND (wallet_key IS NULL OR NOT EXISTS (SELECT 1 FROM user_chests c WHERE c.order_id = presale_orders.order_id
            AND c.source = 'SHOP_BOOST' AND c.owner_wallet_key = presale_orders.wallet_key))
          THEN CASE WHEN wallet_key IS NULL AND bonus_rolled = 0 AND (tg_user_id IS NULL OR tg_user_id = ?)
                    THEN 2 ELSE 1 END ELSE status END`
      : 'status';
    const group = beforeRecovery && !!inventoryOwner;
    const id = group ? `CASE WHEN wallet_key IS NOT NULL AND status = 'COMPLETED' AND open_mode = 'INSTANT'
      AND NOT EXISTS (SELECT 1 FROM user_chests WHERE owner_user_id = ?
        AND source = 'SHOP_BOOST' AND order_id IS NOT NULL) THEN 0 ELSE order_id END` : 'order_id';
    const args = group ? [inventoryOwner, key, inventoryOwner, key] : beforeRecovery ? [key, key] : [key];
    const item = `json_array(${id}, ${state}, sku_id, ton_nano, a9_amount_raw, bonus_a9_raw, refund_ton_nano,
                             CASE WHEN wallet_key IS NULL THEN wallet_address ELSE 1 END)`;
    // Count only unlinked INSTANT orders. Exact catalog prices take the short
    // path. Other digit-only amounts also need no BigInt conversion for counts.
    // An unknown SKU, a legacy owner or any nondecimal field needs full checks.
    const projection = group ? `COUNT(*) AS quantity, ${mallCounts},
      json_group_array(${item}) FILTER (WHERE CASE
        WHEN ${id} IS NOT 0 THEN 1
        WHEN (${knownSku}) IS NOT TRUE THEN 1
        WHEN ${plainAmounts} THEN 0
        ELSE typeof(ton_nano) <> 'text' OR typeof(a9_amount_raw) <> 'text'
          OR typeof(bonus_a9_raw) <> 'text' OR typeof(refund_ton_nano) <> 'text'
          OR ${CHECK_CHEST_AMOUNTS_SQL} END) AS item` : `${item} AS item`;
    // addressKey always returns text. The two keys are disjoint, and keeping
    // them on the left prevents a full order scan after statistics refresh.
    const source = group
      ? 'FROM (SELECT ? AS target UNION ALL SELECT NULL) AS owners CROSS JOIN presale_orders WHERE wallet_key IS owners.target'
      : 'FROM presale_orders WHERE (wallet_key = ? OR wallet_key IS NULL)';
    const invalid = group
      ? `CASE WHEN ${plainAmounts} THEN 0 ELSE ${CHECK_CHEST_AMOUNTS_SQL} END`
      : CHECK_CHEST_AMOUNTS_SQL;
    const statement = this.repo.db.prepare(`SELECT ${projection} ${source}
      AND (status = 'COMPLETED' OR ${invalid})`).bind(...args);
    return { statement, decode: (result, userId, chests) => this._decodeChestHoldings(result, key, beforeRecovery, userId, chests, group) };
  }

  _decodeChestHoldings(result, key, beforeRecovery, userId, chests, group) {
    if (beforeRecovery && (result.success === false || !Array.isArray(result.results))) return null;
    const orders = [];
    const totals = group ? { ...result.results[0] } : null;
    if (group && (result.results.length !== 1 || typeof totals.item !== 'string')) return null;
    const rows = group ? JSON.parse(totals.item) : result.results;
    if (!Array.isArray(rows)) return null;
    // Each detailed row was also counted by its SKU. Subtract it before
    // applying individual checks, even for legacy wallets belonging to others.
    if (group) {
      for (const fields of rows) {
        const tier = CHEST_MALL_CATALOG[fields?.[2]]?.tier;
        if (tier) {
          if (!Number.isSafeInteger(totals[tier]) || totals[tier] < 1) return null;
          totals[tier]--;
        }
      }
      let n = rows.length;
      for (const { tier } of mallPacks) {
        if (!Number.isSafeInteger(totals[tier]) || totals[tier] < 0) return null;
        n += totals[tier];
      }
      if (n !== totals.quantity) return null;
    }
    // One previously verified spelling, scoped to this query and wallet.
    let legacyTiers, verifiedOwner;
    // The WHERE clause proves a keyed match (1). Legacy addresses are TEXT and still need normalization.
    for (const row of rows) {
      const fields = group ? row : JSON.parse(row.item);
      if (!Array.isArray(fields) || fields.length !== 8) return null;
      const [orderId, status, skuId, ton, amount, bonus, refund, owner] = fields;
      if (group && orderId !== 0 && orderId !== null && typeof orderId !== 'string') return null;
      const sameOwner = verifiedOwner && owner === verifiedOwner;
      if (owner !== 1 && !sameOwner && addressKey(owner) !== key) continue;
      if (beforeRecovery && (status === 1 || (status === 2 && !chests))) return null;
      const tonNano = BigInt(ton || '0').toString();
      BigInt(amount || '0');
      BigInt(bonus || '0');
      BigInt(refund || '0');
      if (beforeRecovery && status === 2) {
        // Unkeyed orders require an exact match in this authenticated wallet's own batch.
        if (userId !== key || !orderId || (!sameOwner && normalizeTonAddress(owner) !== key)) return null;
        verifiedOwner = owner;
        if (!legacyTiers) {
          legacyTiers = new Map();
          for (const c of chests) {
            if (c.source === 'SHOP_BOOST' && c.ownerUserId === key && c.ownerWalletKey === key &&
                c.chestId && c.orderId) {
              if (legacyTiers.has(c.orderId)) return null;
              legacyTiers.set(c.orderId, c.tier);
            }
          }
        }
        const tier = CHEST_MALL_CATALOG[skuId || CHEST_MALL_NANO_TO_SKU[tonNano]]?.tier;
        if (!tier || legacyTiers.get(orderId) !== tier) return null;
      } else if (status !== 'COMPLETED') continue;
      if (group && orderId === 0) {
        // Distinct amounts need separate validation but not separate JS records.
        if (owner !== 1 || status !== 'COMPLETED') return null;
        const tier = CHEST_MALL_CATALOG[skuId || CHEST_MALL_NANO_TO_SKU[tonNano]]?.tier;
        if (tier) totals[tier]++;
      } else orders.push({ orderId, status: 'COMPLETED', skuId, tonNano });
    }
    if (group) for (const { tier } of mallPacks) {
      if (totals[tier]) orders.push({ orderId: 0, status: 'COMPLETED', tier, quantity: totals[tier] });
    }
    return orders;
  }
}

async function queryAllRows(db, sql) {
  const res = await db.prepare(sql).all();
  return Array.isArray(res) ? res : (res?.results || []);
}

/**
 * Read-only BigInt historical ledger reconciliation for prediction activations -> promo_balances.
 * - Accepts either a Cloudflare D1 binding (`createSqliteD1` / Miniflare) or a read-only `node:sqlite` DatabaseSync.
 * - For ledger-backed activations (`prediction_activations`), verifies credit against the ORIGINAL `wallet_key`
 *   recorded on each activation row so subsequent wallet rebinding NEVER triggers a false positive.
 * - For legacy pre-0008 activations lacking `prediction_activations` rows, marks records as
 *   `MANUAL_REVIEW_INSUFFICIENT_EVIDENCE` (distinguishing missing bindings, rebound/shortfall, and mixed promo balances).
 * - Uses pure `BigInt` decimal strings throughout (safe well beyond 64-bit SQLite INTEGER limits).
 */
export async function reconcilePredictionLedger(db) {
  const rewards = await queryAllRows(
    db,
    'SELECT user_id, pending_activation_raw, activated_raw, updated_at FROM prediction_rewards',
  );
  const bindings = new Map(
    (await queryAllRows(db, 'SELECT tg_user_id, wallet_address, wallet_key FROM wallet_bindings')).map((r) => [
      String(r.tg_user_id),
      r,
    ]),
  );

  let activationRows = [];
  try {
    activationRows = await queryAllRows(
      db,
      'SELECT activation_id, user_id, wallet_key, wallet_address, amount_raw, created_at FROM prediction_activations',
    );
  } catch {
    activationRows = [];
  }

  const promoTotalByWallet = new Map();
  for (const r of await queryAllRows(db, 'SELECT wallet_address, claimable_raw, total_claimed_raw FROM promo_balances')) {
    const key = addressKey(r.wallet_address);
    const total = BigInt(r.claimable_raw || '0') + BigInt(r.total_claimed_raw || '0');
    promoTotalByWallet.set(key, (promoTotalByWallet.get(key) || 0n) + total);
  }

  const ledgerByUserWallet = new Map();
  const globalLedgerByWallet = new Map();
  for (const r of activationRows) {
    const uid = String(r.user_id);
    const origKey = addressKey(r.wallet_key || r.wallet_address);
    const amt = BigInt(r.amount_raw || '0');
    if (!ledgerByUserWallet.has(uid)) ledgerByUserWallet.set(uid, new Map());
    const uMap = ledgerByUserWallet.get(uid);
    uMap.set(origKey, (uMap.get(origKey) || 0n) + amt);
    globalLedgerByWallet.set(origKey, (globalLedgerByWallet.get(origKey) || 0n) + amt);
  }

  const rewardsByUser = new Map(rewards.map((r) => [String(r.user_id), r]));
  const allUserIds = new Set([...rewardsByUser.keys(), ...ledgerByUserWallet.keys()]);

  const findings = [];
  let okUsers = 0;

  for (const uid of allUserIds) {
    const pr = rewardsByUser.get(uid) || null;
    const activated = BigInt(pr?.activated_raw || '0');
    const uWallets = ledgerByUserWallet.get(uid) || new Map();

    let ledgerSum = 0n;
    const missingOriginalWallets = [];
    for (const [origKey, wAmt] of uWallets.entries()) {
      ledgerSum += wAmt;
      const promoTotal = promoTotalByWallet.get(origKey) || 0n;
      const globalExpected = globalLedgerByWallet.get(origKey) || wAmt;
      if (promoTotal < wAmt || promoTotal < globalExpected) {
        missingOriginalWallets.push({
          walletKeyTail: origKey.slice(-6),
          ledgerExpectedRaw: wAmt.toString(),
          globalWalletLedgerRaw: globalExpected.toString(),
          promoTotalRaw: promoTotal.toString(),
        });
      }
    }

    if (activated === 0n && ledgerSum === 0n) continue;

    if (ledgerSum > activated) {
      findings.push({
        userIdTail: uid.slice(-4),
        status: 'DISCREPANCY_LEDGER_EXCEEDS_ACTIVATED',
        reason: activated === 0n ? 'ledger_exists_with_zero_activated' : 'ledger_sum_exceeds_activated_raw',
        activatedRaw: activated.toString(),
        ledgerSumRaw: ledgerSum.toString(),
        excessRaw: (ledgerSum - activated).toString(),
        ...(missingOriginalWallets.length > 0 ? { shortfalls: missingOriginalWallets } : {}),
      });
      continue;
    }

    if (missingOriginalWallets.length > 0) {
      findings.push({
        userIdTail: uid.slice(-4),
        status: 'DISCREPANCY_MISSING_PROMO_CREDIT',
        reason: 'original_wallet_promo_shortfall',
        activatedRaw: activated.toString(),
        ledgerSumRaw: ledgerSum.toString(),
        shortfalls: missingOriginalWallets,
      });
      continue;
    }

    const legacyRemainder = activated - ledgerSum;
    if (legacyRemainder > 0n) {
      const bind = bindings.get(uid);
      if (!bind) {
        findings.push({
          userIdTail: uid.slice(-4),
          status: 'MANUAL_REVIEW_INSUFFICIENT_EVIDENCE',
          reason: 'legacy_pre_0008_missing_wallet_binding',
          activatedRaw: activated.toString(),
          ledgerSumRaw: ledgerSum.toString(),
          legacyUnbackedRaw: legacyRemainder.toString(),
          promoTotalCurrentWalletRaw: null,
        });
        continue;
      }
      const curKey = addressKey(bind.wallet_key || bind.wallet_address);
      const curPromoTotal = promoTotalByWallet.get(curKey) || 0n;
      const curLedgerOnSameWallet = uWallets.get(curKey) || 0n;
      const remainingPromoOnCur = curPromoTotal > curLedgerOnSameWallet ? curPromoTotal - curLedgerOnSameWallet : 0n;
      findings.push({
        userIdTail: uid.slice(-4),
        status: 'MANUAL_REVIEW_INSUFFICIENT_EVIDENCE',
        reason: remainingPromoOnCur < legacyRemainder
          ? 'legacy_pre_0008_shortfall_or_wallet_rebound'
          : 'legacy_pre_0008_unbacked_or_mixed_promo',
        activatedRaw: activated.toString(),
        ledgerSumRaw: ledgerSum.toString(),
        legacyUnbackedRaw: legacyRemainder.toString(),
        promoTotalCurrentWalletRaw: curPromoTotal.toString(),
      });
      continue;
    }

    okUsers += 1;
  }

  return {
    checkedUsers: allUserIds.size,
    okUsers,
    findings,
  };
}

/**
 * Idempotent reconciliation & backfill for pre-0017 legacy 48H pending vault balances.
 * - ONLY backfills pending_reward_vouchers (with legacy_backfilled = 1, never re-deducting promo_budget_ledger)
 *   when source, amount, expiry window, and unactivated status reconcile 1:1 with prediction_rewards.pending_activation_raw.
 * - Unattributable or mismatched legacy balances are NEVER guessed or auto-reclaimed; they remain claimable under
 *   existing rules and are logged to actuarial_reconciliation_items for manual audit.
 */
export async function backfillLegacyPendingVouchers(db, nowSec = Math.floor(Date.now() / 1000)) {
  const rowsRes = await db
    .prepare(
      `SELECT user_id, pending_activation_raw, pending_expires_at
       FROM prediction_rewards
       WHERE pending_activation_raw != '0'
       ORDER BY user_id ASC`,
    )
    .all();
  const rows = rowsRes?.results || [];
  let scanned = 0;
  let alreadyCovered = 0;
  let backfilledUsers = 0;
  let backfilledVouchers = 0;
  let reconciliationLogged = 0;

  for (const r of rows) {
    const uid = String(r.user_id);
    const pendingRaw = BigInt(String(r.pending_activation_raw || '0'));
    if (pendingRaw <= 0n) continue;
    scanned += 1;

    const existingRes = await bindSql(db,
      "SELECT voucher_id, amount_raw FROM pending_reward_vouchers WHERE user_id = ? AND status = 'PENDING'",
      uid).all();
    const existingRows = existingRes?.results || [];
    const existingIds = new Set(existingRows.map((x) => String(x.voucher_id)));
    let existingSum = 0n;
    for (const x of existingRows) existingSum += BigInt(String(x.amount_raw || '0'));

    if (existingSum === pendingRaw) {
      alreadyCovered += 1;
      continue;
    }

    const expiresAtMs = r.pending_expires_at === null || r.pending_expires_at === undefined ? null : Number(r.pending_expires_at);
    const remainingNeed = pendingRaw > existingSum ? pendingRaw - existingSum : 0n;

    if (expiresAtMs === null || remainingNeed === 0n) {
      const itemId = `legacy_pending_unattributable:${uid}`;
      const ins = await db
        .prepare(
          `INSERT OR IGNORE INTO actuarial_reconciliation_items
             (item_id, category, entity_key, recorded_raw, evidenced_raw, unexplained_raw, detail_json, status, created_at, updated_at)
           VALUES (?, 'LEGACY_PENDING_UNATTRIBUTABLE', ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
        )
        .bind(
          itemId,
          uid,
          pendingRaw.toString(),
          existingSum.toString(),
          (pendingRaw > existingSum ? pendingRaw - existingSum : existingSum - pendingRaw).toString(),
          JSON.stringify({ userId: uid, pendingExpiresAt: expiresAtMs, reason: expiresAtMs === null ? 'missing_expiry_timestamp' : 'existing_vouchers_exceed_pending' }),
          nowSec,
          nowSec,
        )
        .run();
      if (changes(ins) === 1) reconciliationLogged += 1;
      continue;
    }

    const windowStartSec = Math.floor((expiresAtMs - VOUCHER_TTL_MS) / 1000) - 1;
    const windowEndSec = Math.ceil(expiresAtMs / 1000);

    const lastActRow = await bindSql(db,
      'SELECT MAX(created_at) AS last_act FROM prediction_activations WHERE user_id = ?', uid).first();
    const lastActSec = Number(lastActRow?.last_act || 0);
    const minGrantSec = Math.max(windowStartSec, lastActSec);

    const candidates = [];

    // 1) Free Bronze / Silver & Warmup chests opened inside window after last activation
    const chestRes = await bindSql(db,
      `SELECT chest_id, source, tier, base_a9_raw, boost_a9_raw, opened_at
         FROM user_chests
         WHERE owner_user_id = ? AND status = 'OPENED'
           AND (source = 'WARMUP_ROUND' OR (source = 'FREE_TIER' AND tier IN ('bronze', 'silver')))
           AND opened_at IS NOT NULL AND opened_at >= ? AND opened_at <= ?
         ORDER BY opened_at ASC`,
      uid, minGrantSec, windowEndSec).all();
    for (const c of chestRes?.results || []) {
      const vId = `chest:${c.chest_id}`;
      if (existingIds.has(vId)) continue;
      const amt = BigInt(String(c.base_a9_raw || '0')) + BigInt(String(c.boost_a9_raw || '0'));
      if (amt <= 0n) continue;
      const isWarmup = String(c.source) === 'WARMUP_ROUND';
      candidates.push({
        voucherId: vId,
        sourceBucket: isWarmup ? 'warmup' : 'free_chest_captain',
        sourceKind: isWarmup ? 'WARMUP_CHEST' : 'FREE_CHEST',
        sourceRef: String(c.chest_id),
        amountRaw: amt,
        grantAtSec: Number(c.opened_at),
      });
    }

    // 2) Captain founding bonus granted inside window after last activation
    const capRes = await bindSql(db,
      `SELECT team_id, amount_raw, created_at
         FROM captain_founding_bonuses
         WHERE captain_user_id = ? AND created_at >= ? AND created_at <= ?
         ORDER BY created_at ASC`,
      uid, minGrantSec, windowEndSec).all();
    for (const cb of capRes?.results || []) {
      const vId = `captain:${cb.team_id}`;
      if (existingIds.has(vId)) continue;
      const amt = BigInt(String(cb.amount_raw || '0'));
      if (amt <= 0n) continue;
      candidates.push({
        voucherId: vId,
        sourceBucket: 'free_chest_captain',
        sourceKind: 'CAPTAIN_FOUNDING',
        sourceRef: String(cb.team_id),
        amountRaw: amt,
        grantAtSec: Number(cb.created_at),
      });
    }

    // 3) Settled prediction win / first-loss bonuses settled inside window after last activation
    const predRes = await bindSql(db,
      `SELECT b.round_id, b.status, b.reward_raw, pr.settled_at
         FROM prediction_bets b
         JOIN prediction_rounds pr ON pr.round_id = b.round_id
         WHERE b.user_id = ?
           AND b.status IN ('WON_PENDING_ACTIVATION', 'LOST_FIRST_BONUS')
           AND b.reward_raw != '0'
           AND pr.settled_at >= ? AND pr.settled_at <= ?
         ORDER BY pr.settled_at ASC`,
      uid, minGrantSec, windowEndSec).all();
    for (const pb of predRes?.results || []) {
      const isWin = String(pb.status) === 'WON_PENDING_ACTIVATION';
      const vId = `${isWin ? 'pred_win' : 'pred_fl'}:${pb.round_id}:${uid}`;
      if (existingIds.has(vId)) continue;
      const amt = BigInt(String(pb.reward_raw || '0'));
      if (amt <= 0n) continue;
      candidates.push({
        voucherId: vId,
        sourceBucket: 'prediction',
        sourceKind: isWin ? 'PREDICTION_WIN' : 'PREDICTION_FIRST_LOSS',
        sourceRef: `round:${pb.round_id}`,
        amountRaw: amt,
        grantAtSec: Number(pb.settled_at),
      });
    }

    let evidencedSum = 0n;
    for (const c of candidates) evidencedSum += c.amountRaw;

    if (candidates.length > 0 && evidencedSum === remainingNeed) {
      const stmts = candidates.map((c) =>
        bindSql(db,
          `INSERT OR IGNORE INTO pending_reward_vouchers
               (voucher_id, user_id, source_bucket, source_kind, source_ref, amount_raw, expires_at_ms, status, activation_id, legacy_backfilled, resolved_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', NULL, 1, NULL, ?, ?)`,
          c.voucherId,
            uid,
            c.sourceBucket,
            c.sourceKind,
            c.sourceRef,
            c.amountRaw.toString(),
            expiresAtMs,
            c.grantAtSec,
            nowSec),
      );
      const out = await db.batch(stmts);
      const inserted = out.reduce((n, resItem) => n + changes(resItem), 0);
      if (inserted > 0) {
        backfilledUsers += 1;
        backfilledVouchers += inserted;
      }
    } else {
      const totalEvidenced = existingSum + evidencedSum;
      const diff = pendingRaw > totalEvidenced ? pendingRaw - totalEvidenced : totalEvidenced - pendingRaw;
      const itemId = `legacy_pending_unattributable:${uid}`;
      const ins = await bindSql(db,
        `INSERT OR IGNORE INTO actuarial_reconciliation_items
             (item_id, category, entity_key, recorded_raw, evidenced_raw, unexplained_raw, detail_json, status, created_at, updated_at)
           VALUES (?, 'LEGACY_PENDING_UNATTRIBUTABLE', ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
        itemId,
          uid,
          pendingRaw.toString(),
          totalEvidenced.toString(),
          diff.toString(),
          JSON.stringify({
            userId: uid,
            pendingExpiresAt: expiresAtMs,
            candidateCount: candidates.length,
            reason: 'source_amount_mismatch',
          }),
          nowSec,
          nowSec).run();
      if (changes(ins) === 1) reconciliationLogged += 1;
    }
  }

  return { scanned, alreadyCovered, backfilledUsers, backfilledVouchers, reconciliationLogged };
}
