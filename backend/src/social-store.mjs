// A9 Protocol v15 — Warm-Up Leaderboard, Team / TG-Group Binding & First-Touch Referral Store.
// Backed by in-memory maps locally and schema.sql tables in D1 production.
import { rankedPage } from './ranked-page.mjs';
import { addressKey, addressAliases } from './ton-address.mjs';

export const TEAM_SWITCH_COOLDOWN_SEC = 7 * 86400;

export const WARMUP_TIERS = Object.freeze([
  { minRank: 1, maxRank: 10, rewardA9: 400000 },
  { minRank: 11, maxRank: 25, rewardA9: 160000 },
  { minRank: 26, maxRank: 50, rewardA9: 64000 },
]);

export const WARMUP_INTENT_TIERS = Object.freeze(['100', '1000', '5000', '20000_plus', 'watching']);
export const WARMUP_INTENT_A9_ESTIMATE = Object.freeze({ '100': 100, '1000': 1000, '5000': 5000, '20000_plus': 20000, watching: 0 });
export const DEFAULT_WARMUP_ROUND_CONFIG = Object.freeze({
  status: 'OPEN',
  plannedOpenAt: null,
  targetUsers: 500,
  chestBaseA9Raw: '300000000000',
  chestStepA9Raw: '200000000000',
  chestMinInvites: 2,
  chestMaxInvites: 5,
});

export function warmupRoundId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw new SocialError('BAD_REQUEST', 'roundId must be a positive integer');
  return id;
}

export function warmupConfigUpdate(cur, input, nowSec) {
  const { status, plannedOpenAt, targetUsers, chestBaseA9Raw, chestStepA9Raw, chestMinInvites, chestMaxInvites } = input;
  const nextStatus = status !== undefined ? String(status).trim().toUpperCase() : cur.status;
  if (!['OPEN', 'PAUSED', 'CLOSED'].includes(nextStatus)) throw new SocialError('BAD_REQUEST', 'invalid warmup round status');
  const min = chestMinInvites !== undefined ? Math.max(1, Number(chestMinInvites)) : cur.chestMinInvites;
  return {
    roundId: cur.roundId,
    status: nextStatus,
    plannedOpenAt: plannedOpenAt === undefined ? cur.plannedOpenAt : (plannedOpenAt === null ? null : Number(plannedOpenAt)),
    targetUsers: targetUsers !== undefined ? Math.max(1, Number(targetUsers)) : cur.targetUsers,
    chestBaseA9Raw: chestBaseA9Raw !== undefined ? String(BigInt(String(chestBaseA9Raw))) : cur.chestBaseA9Raw,
    chestStepA9Raw: chestStepA9Raw !== undefined ? String(BigInt(String(chestStepA9Raw))) : cur.chestStepA9Raw,
    chestMinInvites: min,
    chestMaxInvites: Math.max(min, chestMaxInvites === undefined ? cur.chestMaxInvites : Number(chestMaxInvites)),
    createdAt: cur.createdAt || nowSec,
    updatedAt: nowSec,
  };
}

export function warmupSummary(stats, actualOnchainStakers) {
  const stakers = actualOnchainStakers == null ? null : Number(actualOnchainStakers);
  const pct = stakers !== null && stats.totalActive > 0 ? Number(((stakers / stats.totalActive) * 100).toFixed(2)) : null;
  return { ...stats, actualOnchainStakers: stakers, conversionRatePct: pct };
}

const inviteRank = (a, b) => (b.validInvites - a.validInvites) || (b.rawInvites - a.rawInvites) || (a.createdAt - b.createdAt);

export function normalizeWarmupIntentTier(raw) {
  if (raw === undefined) return undefined;
  if (raw === null || String(raw).trim() === '') return null;
  const v = String(raw).trim();
  if (!WARMUP_INTENT_TIERS.includes(v)) {
    throw new SocialError('BAD_INTENT_TIER', `invalid intentTier: ${v}`);
  }
  return v;
}

export function maskWarmupUser(tgUserId, walletAddress = null) {
  if (walletAddress && String(walletAddress).length > 10) {
    const w = String(walletAddress);
    return `${w.slice(0, 4)}...${w.slice(-4)}`;
  }
  const uid = String(tgUserId || '');
  if (uid.length <= 4) return `TG#${uid}`;
  return `TG#${uid.slice(0, 2)}***${uid.slice(-3)}`;
}

export function rewardForWarmupRank(rank) {
  const tier = WARMUP_TIERS.find((t) => rank >= t.minRank && rank <= t.maxRank);
  return tier ? tier.rewardA9 : 0;
}

export class SocialError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * 解析并规范化 Telegram Mini App startapp 归因深链参数（阶段六/阶段五要求）。
 * 仅接受 [A-Za-z0-9_-]{1,64}，拒绝任何注入或畸形参数。
 */
export function parseStartAppParam(rawParam) {
  const raw = String(rawParam || '').trim();
  if (!raw || !/^[A-Za-z0-9_-]{1,64}$/.test(raw)) return null;

  // 1) invite_<teamId>_<referrerId> or invite_<referrerId>
  // 注意：TON base64url 友好地址或钱包标识本身可能含 '_'，因此仅当首段是明确战队 ID（G-* / T-* / TM-* / TEAM-*）时才拆出 teamId，其余完整保留为 referrerId。
  if (/^(?:invite|i)_/i.test(raw)) {
    const rest = raw.slice(raw.indexOf('_') + 1);
    if (!rest) return null;
    const teamMatch = rest.match(/^((?:G|T|TM|TEAM)-[A-Za-z0-9-]+)_(.+)$/i);
    if (teamMatch) {
      return {
        raw,
        kind: 'invite',
        teamId: teamMatch[1],
        targetId: teamMatch[1],
        referrerId: teamMatch[2],
      };
    }
    if (/^i_/i.test(raw)) return null;
    if (/^(?:G|T|TM|TEAM)-[A-Za-z0-9-]+$/i.test(rest)) {
      return { raw, kind: 'invite', teamId: rest, targetId: rest, referrerId: null };
    }
    return { raw, kind: 'invite', teamId: null, targetId: null, referrerId: rest };
  }

  // 1b) warmup | warmup_<roundId> | warmup_<roundId>_<referrerId>
  if (/^warmup(?:_(.+))?$/i.test(raw)) {
    const rest = raw.slice('warmup'.length).replace(/^_/, '');
    if (!rest) return { raw, kind: 'warmup', teamId: null, targetId: null, referrerId: null };
    const wm = rest.match(/^(\d+)(?:_(.+))?$/);
    if (wm) {
      return { raw, kind: 'warmup', teamId: null, targetId: wm[1], referrerId: wm[2] || null };
    }
    return { raw, kind: 'warmup', teamId: null, targetId: null, referrerId: rest };
  }

  // 2) (round|burn|proof|bet|chest|gallery)_<targetId>[_<referrerId>]
  const chestM = raw.match(/^chest_(ch_[A-Za-z0-9]+)(?:_(.+))?$/i);
  if (chestM) {
    return {
      raw,
      kind: 'chest',
      teamId: null,
      targetId: chestM[1],
      referrerId: chestM[2] || null,
    };
  }
  const m = raw.match(/^(round|burn|proof|bet|chest|gallery)_([^_]+)(?:_(.+))?$/i);
  if (m) {
    const [, kind, targetId, referrerId] = m;
    return {
      raw,
      kind: kind.toLowerCase(),
      teamId: null,
      targetId: targetId || null,
      referrerId: referrerId || null,
    };
  }

  return null;
}

/**
 * 默认 Telegram Bot API 群权限核验器（当配置了 A9_BOT_TOKEN 且未注入自定义测试核验器时使用）。
 */
export function createTelegramBotGroupVerifier(botToken, fetchImpl = globalThis.fetch) {
  const token = String(botToken || '').trim();
  if (!token || typeof fetchImpl !== 'function') return null;
  // 保持 globalThis 作为默认 fetch 的 receiver，避免 Cloudflare workerd 抛出 Illegal invocation
  const doFetch = fetchImpl === globalThis.fetch ? (...args) => globalThis.fetch(...args) : fetchImpl;
  const baseUrl = `https://api.telegram.org/bot${token}`;
  let cachedBotId = null;

  // A transport failure says nothing about membership. Only explicit Telegram
  // statuses may revoke a previously verified group.
  async function lookup(path) {
    const response = await doFetch(baseUrl + '/' + path);
    if (response.ok === false || response.status >= 400) throw new Error('Telegram unavailable');
    const data = await response.json();
    if (data?.ok !== true || !data.result) throw new Error('Telegram unavailable');
    return data.result;
  }

  async function member(chatId, userId) {
    const result = await lookup(`getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${encodeURIComponent(userId)}`);
    if (!['administrator', 'creator', 'member', 'restricted', 'left', 'kicked'].includes(result.status)) {
      throw new Error('Unknown Telegram role');
    }
    return result;
  }

  return async function verifyWithTelegram({ tgGroupHandle, tgChatId, telegramUserId }) {
    const chatRef = tgChatId || tgGroupHandle;
    if (!chatRef) {
      return { botInGroup: false, operatorIsAdmin: false, chatId: null, reason: 'MISSING_CHAT_REF' };
    }
    if (!cachedBotId) cachedBotId = (await lookup('getMe')).id;
    const chat = await lookup('getChat?chat_id=' + encodeURIComponent(chatRef));
    if (!cachedBotId || !chat.id || !chat.type) throw new Error('Invalid Telegram response');
    if (tgChatId && String(chat.id) !== String(tgChatId)) throw new Error('Group identity changed');
    if (chat.type !== 'group' && chat.type !== 'supergroup') {
      return { botInGroup: false, operatorIsAdmin: false, chatId: null, reason: 'NOT_A_GROUP' };
    }
    const canonicalChatId = String(chat.id);
    const canonicalHandle = chat.username ? `@${chat.username}` : null;

    const bot = await member(canonicalChatId, cachedBotId);
    const botCanSend = bot.status === 'administrator' || bot.status === 'creator'
      || (bot.status === 'member' && chat.permissions?.can_send_messages !== false)
      || (bot.status === 'restricted' && bot.is_member === true && bot.can_send_messages === true);
    if (!botCanSend) {
      return { botInGroup: false, operatorIsAdmin: false, chatId: canonicalChatId, groupHandle: canonicalHandle, reason: 'BOT_NOT_IN_GROUP' };
    }

    const { status } = await member(canonicalChatId, telegramUserId);
    const operatorIsAdmin = status === 'creator' || status === 'administrator';
    const tgMemberCount = operatorIsAdmin ? await lookup('getChatMemberCount?chat_id=' + encodeURIComponent(canonicalChatId)) : 0;
    if (!Number.isSafeInteger(tgMemberCount) || tgMemberCount < 0) throw new Error('Invalid Telegram member count');
    return {
      botInGroup: true,
      operatorIsAdmin,
      chatId: canonicalChatId,
      groupHandle: canonicalHandle,
      tgMemberCount,
      reason: operatorIsAdmin ? 'OK' : 'NOT_GROUP_ADMIN',
    };
  };
}

// A failed lookup must not reach the existing captain bonus path.
export async function checkTeamGroup(verifier, request) {
  if (typeof verifier === 'function') {
    try {
      const check = await verifier(request);
      if (typeof check?.botInGroup === 'boolean' && typeof check.operatorIsAdmin === 'boolean') return check;
    } catch {
      // Never expose a Bot API URL (it includes the token) in an error.
    }
  }
  throw new SocialError('TELEGRAM_CHECK_UNAVAILABLE', '暂时无法核验 Telegram 群，请稍后重试');
}

// A server-side snapshot pins the public group checked before a restricted join.
// Missing or private groups must never be accepted as an unguarded join.
export function assertTeamBinding(teamId, expected, current) {
  if ((expected.teamId !== undefined && expected.teamId !== teamId) ||
      !expected.captainWallet || typeof expected.tgChatId !== 'string' || !expected.tgChatId ||
      typeof expected.tgGroupHandle !== 'string' || !/^@[A-Za-z0-9_]+$/.test(expected.tgGroupHandle) ||
      (current !== undefined && (current?.bindStatus !== 'bound' ||
        current.tgChatId !== expected.tgChatId || current.tgGroupHandle !== expected.tgGroupHandle ||
        addressKey(current.captainWallet) !== addressKey(expected.captainWallet)))) {
    throw new SocialError('GROUP_CHANGED', '目标群已更改，请刷新后重试');
  }
}

export class SocialStore {
  constructor() {
    // key: `${roundId}:${wallet}` -> { roundId, walletAddress, referrerWallet, validInvites, status, updatedAt }
    this.warmups = new Map();
    // v2 pre-round reservations: key `${roundId}:${tgUserId}`
    this.warmupRounds = new Map();
    this.warmupReservations = new Map();
    // teamId -> { teamId, name, captainWallet, tgGroupHandle, tgChatId, bindStatus, members: Set, memberJoinedAt: Map }
    this.teams = new Map();
    this.memberTeam = new Map(); // wallet -> teamId
    this.memberJoinedAt = new Map(); // walletKey -> joinedAtSec
    // subjectKey (walletAddress or tgUserId) -> { subjectKey, referrerId, boundAt }
    this.referrals = new Map();
    // tgUserId -> { tgUserId, settlementPush: boolean, updatedAt: number }
    this.notificationPrefs = new Map();
  }

  /**
   * First-Touch referral attribution binding.
   * - Immutable once bound (never overwritten).
   * - Rejects self-referral (subjectKey === referrerId).
   * - Rejects mutual / cyclic referral chains (e.g. A -> B then B -> A).
   */
  bindReferral(subjectKey, referrerId, nowSec = Math.floor(Date.now() / 1000), { aliases = [] } = {}) {
    const subj = addressKey(subjectKey);
    const ref = addressKey(referrerId);
    if (!subj || !ref) return null;

    const allSubjects = [...new Set([subj, ...aliases.map(addressKey).filter(Boolean)])];
    if (allSubjects.includes(ref)) return null;

    // 若本人或任一关联标识（如 TG ID 与绑定钱包）已有首次归因，保持首次归因不变
    for (const s of allSubjects) {
      const existing = this.referrals.get(s);
      if (existing) {
        if (!this.referrals.has(subj)) {
          this.referrals.set(subj, { subjectKey: subj, referrerId: existing.referrerId, boundAt: existing.boundAt });
        }
        return this.referrals.get(subj);
      }
    }

    const seen = new Set(allSubjects);
    for (let cursor = ref; cursor; cursor = addressKey(this.getReferrer(cursor))) {
      if (seen.has(cursor)) return null;
      seen.add(cursor);
    }

    const rec = { subjectKey: subj, referrerId: ref, boundAt: nowSec };
    for (const s of allSubjects) {
      if (!this.referrals.has(s)) {
        this.referrals.set(s, { subjectKey: s, referrerId: ref, boundAt: nowSec });
      }
    }
    return rec;
  }

  getReferrer(subjectKey) {
    const subj = addressKey(subjectKey);
    if (!subj) return null;
    const direct = this.referrals.get(subj);
    if (direct) return direct.referrerId;
    for (const alias of addressAliases(subj)) {
      const hit = this.referrals.get(alias);
      if (hit) return hit.referrerId;
    }
    const key = addressKey(subj);
    if (key && key !== subj) {
      const hit = this.referrals.get(key);
      if (hit) return hit.referrerId;
    }
    return null;
  }

  listDirectReferees(referrerKeys = []) {
    const keySet = new Set();
    for (const k of referrerKeys || []) {
      const clean = String(k || '').trim();
      if (!clean) continue;
      keySet.add(clean);
      keySet.add(addressKey(clean));
    }
    if (!keySet.size) return [];
    const out = new Set();
    for (const [subj, rec] of this.referrals.entries()) {
      if (keySet.has(rec.referrerId) || keySet.has(addressKey(rec.referrerId))) {
        out.add(subj);
      }
    }
    return Array.from(out);
  }

  registerWarmup(
    { roundId = 1, walletAddress, referrerWallet = null, referrerId = null, aliases = [] },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    if (!walletAddress) throw new Error('walletAddress required');
    const rawRef = String(referrerId || referrerWallet || '').trim() || null;
    if (rawRef) {
      this.bindReferral(walletAddress, rawRef, nowSec, { aliases });
    }
    let effectiveRef = this.getReferrer(walletAddress);
    if (!effectiveRef && Array.isArray(aliases)) {
      for (const a of aliases) {
        effectiveRef = this.getReferrer(a);
        if (effectiveRef) break;
      }
    }

    const key = `${Number(roundId)}:${addressKey(walletAddress)}`;
    const existing = this.warmups.get(key);
    if (existing && existing.status === 'ACTIVE') return existing;

    const isFirstSignup = !existing;
    const rec = {
      roundId: Number(roundId),
      walletAddress,
      referrerWallet: effectiveRef && addressKey(effectiveRef) !== addressKey(walletAddress) ? effectiveRef : null,
      validInvites: existing?.validInvites || 0,
      status: 'ACTIVE',
      createdAt: existing?.createdAt || nowSec,
      updatedAt: nowSec,
    };
    this.warmups.set(key, rec);

    // 仅在首次报名时计入推荐人有效邀请，防止反复 cancel -> register 刷榜
    if (isFirstSignup && rec.referrerWallet) {
      const refKey = `${Number(roundId)}:${addressKey(rec.referrerWallet)}`;
      const ref = this.warmups.get(refKey);
      if (ref && ref.status === 'ACTIVE') {
        ref.validInvites += 1;
        ref.updatedAt = nowSec;
      }
    }
    return rec;
  }

  cancelWarmup({ roundId = 1, walletAddress }, nowSec = Math.floor(Date.now() / 1000)) {
    const key = `${Number(roundId)}:${addressKey(walletAddress)}`;
    const rec = this.warmups.get(key);
    if (!rec) return null;
    rec.status = 'CANCELLED';
    rec.updatedAt = nowSec;
    return rec;
  }

  getWarmupLeaderboard(roundId = 1, limit = 50) {
    const active = rankedPage(this.warmups.values(), limit,
      (a, b) => (b.validInvites - a.validInvites) || (a.createdAt - b.createdAt),
      r => r.roundId === Number(roundId) && r.status === 'ACTIVE');

    return active.map((r, i) => ({
      rank: i + 1,
      walletAddress: r.walletAddress,
      validInvites: r.validInvites,
      estRewardA9: rewardForWarmupRank(i + 1),
    }));
  }

  createOrBindTeamGroup({ teamId, name, captainWallet, tgGroupHandle, tgChatId = null }, nowSec = Math.floor(Date.now() / 1000)) {
    if (!teamId || !captainWallet) throw new SocialError('BAD_REQUEST', 'teamId and captainWallet required');
    const cur = this.teams.get(teamId) || {
      teamId,
      name: name || teamId,
      captainWallet,
      tgGroupHandle: null,
      tgChatId: null,
      bindStatus: 'unbound',
      members: new Set(),
      memberJoinedAt: new Map(),
      createdAt: nowSec,
      updatedAt: nowSec,
    };
    if (addressKey(cur.captainWallet) !== addressKey(captainWallet)) {
      throw new SocialError('NOT_CAPTAIN', 'only captain can bind TG group');
    }
    this._enroll(cur, captainWallet, nowSec);
    if (name) cur.name = name;
    const alreadyBound = cur.bindStatus === 'bound' && cur.tgChatId === String(tgChatId)
      && cur.tgGroupHandle === (tgGroupHandle || null);
    if (!alreadyBound && (tgGroupHandle || tgChatId)) {
      cur.tgGroupHandle = tgGroupHandle || null;
      cur.tgChatId = tgChatId ? String(tgChatId) : null;
      cur.bindStatus = 'verifying';
    }
    cur.updatedAt = nowSec;
    this.teams.set(teamId, cur);
    return this.formatTeam(cur);
  }

  /**
   * 阶段五：核验机器人入群状态、操作者群管理员权限及防同名群冲突。
   * - 若原先已绑定但机器人被移出或操作者失去群管理员权限，状态自动降级为 'expired'。
   * - 若目标群（按真实 tgChatId 唯一标识）已被其他战队绑定，拒绝绑定（GROUP_ALREADY_BOUND）。
   */
  async verifyTeamGroupBinding(
    { teamId, captainWallet, telegramUserId, telegramVerifier },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    if (!teamId || !captainWallet) throw new SocialError('BAD_REQUEST', 'teamId and captainWallet required');
    const cur = this.teams.get(teamId);
    if (!cur) throw new SocialError('TEAM_NOT_FOUND', `team ${teamId} not found`);
    if (addressKey(cur.captainWallet) !== addressKey(captainWallet)) {
      throw new SocialError('NOT_CAPTAIN', 'only captain can verify TG group binding');
    }
    if (!cur.tgGroupHandle && !cur.tgChatId) {
      throw new SocialError('BAD_REQUEST', 'no Telegram group handle submitted for verification');
    }
    const { tgGroupHandle, tgChatId, bindStatus } = cur;
    const check = await checkTeamGroup(telegramVerifier, { teamId, tgGroupHandle, tgChatId, telegramUserId });
    if (cur.tgGroupHandle !== tgGroupHandle || cur.tgChatId !== tgChatId ||
        (cur.bindStatus === 'expired' && bindStatus !== 'expired')) {
      throw new SocialError('GROUP_CHANGED', '目标群已更改，请刷新后重试');
    }

    if (!check?.botInGroup || !check?.chatId) {
      if (cur.bindStatus === 'bound') cur.bindStatus = 'expired';
      cur.updatedAt = nowSec;
      throw new SocialError('BOT_NOT_IN_GROUP', '机器人尚未加入该群组或无访问权限');
    }

    const canonicalChatId = String(check.chatId);
    // 防同名群或群 ID 冒用：同一真实 tgChatId 不能被两个战队同时绑定
    for (const other of this.teams.values()) {
      if (other.teamId !== teamId && other.tgChatId === canonicalChatId && other.bindStatus === 'bound') {
        throw new SocialError('GROUP_ALREADY_BOUND', '该 Telegram 群组已被其他战队绑定');
      }
    }

    if (!check.operatorIsAdmin) {
      if (cur.bindStatus === 'bound') {
        cur.bindStatus = 'expired';
        cur.updatedAt = nowSec;
      }
      throw new SocialError('NOT_GROUP_ADMIN', '操作者不是该 Telegram 群组的管理员');
    }

    cur.tgChatId = canonicalChatId;
    if (Object.hasOwn(check, 'groupHandle')) cur.tgGroupHandle = check.groupHandle || null;
    if (Number.isFinite(Number(check.tgMemberCount))) cur.tgMemberCount = Number(check.tgMemberCount);
    cur.bindStatus = 'bound';
    cur.updatedAt = nowSec;
    return this.formatTeam(cur);
  }

  joinTeam({ teamId, walletAddress, referrerId = null, aliases = [], verifiedGroup = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const team = this.teams.get(teamId);
    if (verifiedGroup !== null) assertTeamBinding(teamId, verifiedGroup, team ?? null);
    if (!team) throw new SocialError('TEAM_NOT_FOUND', '战队不存在，请核对队号');
    this._enroll(team, walletAddress, nowSec, referrerId, aliases);
    return this.formatTeam(team);
  }

  _enroll(team, walletAddress, nowSec, referrerId, aliases) {
    const { teamId } = team;
    const wKey = addressKey(walletAddress);
    const prevTeamId = this._teamIdByWallet(walletAddress);
    if (prevTeamId && prevTeamId !== teamId) {
      const prevJoinedAt = Number(this.memberJoinedAt.get(wKey) || 0);
      if (prevJoinedAt > 0 && nowSec < prevJoinedAt + TEAM_SWITCH_COOLDOWN_SEC) {
        throw new SocialError('TEAM_SWITCH_COOLDOWN', '更换战队需间隔 7 天冷却期');
      }
    }
    if (referrerId) {
      this.bindReferral(walletAddress, referrerId, nowSec, { aliases });
    }
    if (prevTeamId === teamId) return;
    if (prevTeamId) {
      for (const alias of addressAliases(walletAddress)) this.memberTeam.delete(alias);
      const prevTeam = this.teams.get(prevTeamId);
      if (prevTeam) {
        for (const m of prevTeam.members) {
          if (addressKey(m) === wKey) prevTeam.members.delete(m);
        }
        prevTeam.memberJoinedAt?.delete(wKey);
        prevTeam.updatedAt = nowSec;
      }
    }
    team.members.add(wKey);
    if (!team.memberJoinedAt) team.memberJoinedAt = new Map();
    if (prevTeamId !== teamId || !team.memberJoinedAt.has(wKey)) {
      team.memberJoinedAt.set(wKey, nowSec);
      this.memberJoinedAt.set(wKey, nowSec);
    }
    team.updatedAt = nowSec;
    this.memberTeam.set(wKey, teamId);
  }

  _teamIdByWallet(walletAddress) {
    return this.memberTeam.get(addressKey(walletAddress));
  }

  getTeamByWallet(walletAddress) {
    const teamId = this._teamIdByWallet(walletAddress);
    return teamId ? this.getTeamById(teamId) : null;
  }

  getTeamById(teamId) {
    const team = this.teams.get(teamId);
    return team ? this.formatTeam(team) : null;
  }

  /** 返回全部已通过四重真实核验（bindStatus === 'bound' 且具备真实 tgChatId）的战队群。 */
  listBoundTeams() {
    const out = [];
    for (const t of this.teams.values()) {
      if (t.bindStatus === 'bound' && t.tgChatId) {
        out.push(this.formatTeam(t));
      }
    }
    return out;
  }

  listTeamMemberWallets(teamId) {
    const t = this.teams.get(teamId);
    return t ? Array.from(t.members) : [];
  }

  listTeamMembersWithJoinTime(teamId) {
    const t = this.teams.get(teamId);
    if (!t) return [];
    return Array.from(t.members, (walletAddress) => ({
      walletAddress,
      joinedAt: Number(t.memberJoinedAt?.get(addressKey(walletAddress)) ?? t.createdAt ?? 0),
    }));
  }

  formatTeam(t) {
    return {
      teamId: t.teamId,
      name: t.name,
      captainWallet: t.captainWallet,
      tgGroupHandle: t.tgGroupHandle,
      tgChatId: t.tgChatId,
      bindStatus: t.bindStatus,
      memberCount: t.members.size,
      tgMemberCount: Number(t.tgMemberCount || 0),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  }

  // -------------------------------------------------------------------------
  // Warm-Up v2: Pre-Round Reservations, Intent Tiers & Viral Chest Linkage
  // -------------------------------------------------------------------------
  getWarmupRoundConfig(roundId) {
    const rId = Number(roundId || 1);
    const saved = this.warmupRounds.get(rId);
    return {
      roundId: rId,
      ...DEFAULT_WARMUP_ROUND_CONFIG,
      ...(saved || {}),
    };
  }

  upsertWarmupRoundConfig(input, nowSec = Math.floor(Date.now() / 1000)) {
    const rId = warmupRoundId(input.roundId);
    const next = warmupConfigUpdate(this.getWarmupRoundConfig(rId), input, nowSec);
    if (!Number.isFinite(next.targetUsers)) next.targetUsers = DEFAULT_WARMUP_ROUND_CONFIG.targetUsers;
    this.warmupRounds.set(rId, next);
    return next;
  }

  _recomputeReferrerInvites(roundId, refId, nowSec) {
    const rId = Number(roundId);
    const refRec = this._findActiveReservationByRef(rId, refId);
    if (!refRec) return null;
    const candidates = new Set([refRec.tgUserId, refRec.walletAddress, refRec.walletKey].filter(Boolean));
    let rawInvites = 0;
    let validInvites = 0;
    for (const r of this.warmupReservations.values()) {
      if (r.roundId !== rId || r.status !== 'ACTIVE' || r.tgUserId === refRec.tgUserId) continue;
      if (!r.referrerTgId || !candidates.has(addressKey(r.referrerTgId))) continue;
      rawInvites += 1;
      if (r.walletKey && r.walletActive) validInvites += 1;
    }
    refRec.rawInvites = rawInvites;
    refRec.validInvites = validInvites;
    refRec.updatedAt = nowSec;
    return { tgUserId: refRec.tgUserId, rawInvites, validInvites };
  }

  _walletReservedByOther(roundId, walletKey, uid) {
    for (const other of this.warmupReservations.values()) {
      if (other.roundId === roundId && other.walletKey === walletKey && other.tgUserId !== uid) return true;
    }
    return false;
  }

  _refreshReferrer(rec, nowSec) {
    if (!rec.referrerTgId) return null;
    const updated = this._recomputeReferrerInvites(rec.roundId, rec.referrerTgId, nowSec);
    return updated && updated.tgUserId !== rec.tgUserId ? updated : null;
  }

  reserveWarmup(
    { roundId = 1, tgUserId, walletAddress = null, walletActive = false, referrerId = null, intentTier = undefined, remindEnabled = undefined },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const rId = Number(roundId);
    const uid = String(tgUserId || '').trim();
    if (!uid || !Number.isInteger(rId) || rId < 1) throw new SocialError('BAD_REQUEST', 'valid roundId and tgUserId required');
    const cfg = this.getWarmupRoundConfig(rId);
    if (cfg.status !== 'OPEN') throw new SocialError('WARMUP_CLOSED', '本轮预热预约当前未开放');

    const normIntent = normalizeWarmupIntentTier(intentTier);
    const cleanWallet = walletAddress ? String(walletAddress).trim() : null;
    const wKey = cleanWallet ? addressKey(cleanWallet) : null;
    if (wKey && this._walletReservedByOther(rId, wKey, uid)) {
      throw new SocialError('WALLET_ALREADY_RESERVED', '该 TON 钱包已在本轮完成预热预约');
    }

    const rawRef = String(referrerId || '').trim() || null;
    if (rawRef && rawRef !== uid) {
      this.bindReferral(uid, rawRef, nowSec, { aliases: cleanWallet ? [cleanWallet] : [] });
    }
    const storedRef = this.getReferrer(uid) || (cleanWallet ? this.getReferrer(cleanWallet) : null);
    const effectiveRef = storedRef && storedRef !== uid && (!wKey || addressKey(storedRef) !== wKey) ? storedRef : null;

    const key = `${rId}:${uid}`;
    const existing = this.warmupReservations.get(key);
    const isNewSignup = !existing;
    const rec = existing || {
      roundId: rId,
      tgUserId: uid,
      walletAddress: null,
      walletKey: null,
      walletActive: false,
      referrerTgId: effectiveRef,
      intentTier: null,
      remindEnabled: true,
      remindedAt: null,
      rawInvites: 0,
      validInvites: 0,
      status: 'ACTIVE',
      createdAt: nowSec,
      updatedAt: nowSec,
    };

    rec.status = 'ACTIVE';
    if (cleanWallet) {
      rec.walletAddress = cleanWallet;
      rec.walletKey = wKey;
      rec.walletActive = Boolean(rec.walletActive || walletActive);
    }
    if (!rec.referrerTgId && effectiveRef) rec.referrerTgId = effectiveRef;
    if (normIntent !== undefined) rec.intentTier = normIntent;
    if (remindEnabled !== undefined) rec.remindEnabled = Boolean(remindEnabled);
    rec.updatedAt = nowSec;
    this.warmupReservations.set(key, rec);

    this._recomputeReferrerInvites(rId, uid, nowSec);
    const referrerUpdated = this._refreshReferrer(rec, nowSec);
    return { reservation: this._formatReservation(rec), referrerUpdated, isNewSignup };
  }

  _findActiveReservationByRef(roundId, refId) {
    const rId = Number(roundId);
    const clean = String(refId || '').trim();
    if (!clean) return null;
    const direct = this.warmupReservations.get(`${rId}:${clean}`);
    if (direct && direct.status === 'ACTIVE') return direct;
    const refKey = addressKey(clean);
    for (const r of this.warmupReservations.values()) {
      if (r.roundId === rId && r.status === 'ACTIVE' && r.walletKey && r.walletKey === refKey) return r;
    }
    return null;
  }

  syncWarmupWalletForUser({ tgUserId, walletAddress, walletActive = false, roundIds = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(tgUserId || '').trim();
    const cleanWallet = String(walletAddress || '').trim();
    if (!uid || !cleanWallet) return [];
    const wKey = addressKey(cleanWallet);
    const allowed = Array.isArray(roundIds) ? new Set(roundIds.map(Number)) : null;
    const updates = [];

    for (const rec of this.warmupReservations.values()) {
      if (rec.tgUserId !== uid || rec.status !== 'ACTIVE') continue;
      if (allowed && !allowed.has(rec.roundId)) continue;
      if (this._walletReservedByOther(rec.roundId, wKey, uid)) continue;
      rec.walletAddress = cleanWallet;
      rec.walletKey = wKey;
      rec.walletActive = Boolean(rec.walletActive || walletActive);
      rec.updatedAt = nowSec;
      const referrerUpdated = this._refreshReferrer(rec, nowSec);
      updates.push({ roundId: rec.roundId, reservation: this._formatReservation(rec), referrerUpdated });
    }
    return updates;
  }

  cancelWarmupReservation({ roundId = 1, tgUserId }, nowSec = Math.floor(Date.now() / 1000)) {
    const rId = Number(roundId);
    const uid = String(tgUserId || '').trim();
    const rec = this.warmupReservations.get(`${rId}:${uid}`);
    if (!rec) return null;
    rec.status = 'CANCELLED';
    rec.updatedAt = nowSec;
    const referrerUpdated = this._refreshReferrer(rec, nowSec);
    return { ...this._formatReservation(rec), referrerUpdated };
  }

  getWarmupReservation(roundId, tgUserId) {
    const rec = this.warmupReservations.get(`${Number(roundId)}:${String(tgUserId || '').trim()}`);
    return rec ? this._formatReservation(rec) : null;
  }

  getWarmupRoundStats(roundId) {
    const rId = Number(roundId);
    let totalRegistered = 0;
    let walletBoundCount = 0;
    let activeWalletCount = 0;
    let remindEnabledCount = 0;
    for (const r of this.warmupReservations.values()) {
      if (r.roundId !== rId || r.status !== 'ACTIVE') continue;
      totalRegistered += 1;
      if (r.walletKey) walletBoundCount += 1;
      if (r.walletActive) activeWalletCount += 1;
      if (r.remindEnabled) remindEnabledCount += 1;
    }
    return { roundId: rId, totalRegistered, walletBoundCount, activeWalletCount, remindEnabledCount };
  }

  getWarmupLeaderboardV2(roundId = 1, limit = 50) {
    const rId = Number(roundId);
    return rankedPage(this.warmupReservations.values(), limit, inviteRank,
      r => r.roundId === rId && r.status === 'ACTIVE')
      .map((r, i) => ({
        rank: i + 1,
        label: maskWarmupUser(r.tgUserId, r.walletAddress),
        walletAddress: maskWarmupUser(r.tgUserId, r.walletAddress),
        validInvites: r.validInvites,
        rawInvites: r.rawInvites,
        walletBound: Boolean(r.walletKey),
      }));
  }

  getWarmupAdminSummary(roundId, { readyWalletSet = null, actualOnchainStakers = null } = {}) {
    if (readyWalletSet) readyWalletSet = new Set([...readyWalletSet].map(addressKey));
    const rId = Number(roundId);
    const config = this.getWarmupRoundConfig(rId);
    const intentBreakdown = { '100': 0, '1000': 0, '5000': 0, '20000_plus': 0, watching: 0, unset: 0 };
    let totalActive = 0;
    let totalCancelled = 0;
    let walletBoundCount = 0;
    let activeWalletCount = 0;
    let remindEnabledCount = 0;
    let remindedCount = 0;
    let readyCapitalCount = 0;
    let estimatedIntentA9Min = 0;
    const leaders = [];

    for (const r of this.warmupReservations.values()) {
      if (r.roundId !== rId) continue;
      if (r.status !== 'ACTIVE') {
        totalCancelled += 1;
        continue;
      }
      totalActive += 1;
      // Bound the leaderboard during the scan. Preserve insertion order on exact ties.
      if ((r.rawInvites > 0 || r.validInvites > 0) && (leaders.length < 20 || inviteRank(r, leaders[19]) < 0)) {
        if (leaders.length === 20) leaders.pop();
        let pos = leaders.length;
        while (pos && inviteRank(r, leaders[pos - 1]) < 0) pos--;
        leaders.splice(pos, 0, r);
      }
      if (r.walletKey) walletBoundCount += 1;
      if (r.walletActive) activeWalletCount += 1;
      if (r.remindEnabled) remindEnabledCount += 1;
      if (r.remindedAt) remindedCount += 1;
      if (readyWalletSet && r.walletKey && readyWalletSet.has(r.walletKey)) readyCapitalCount += 1;
      if (r.intentTier && Object.prototype.hasOwnProperty.call(intentBreakdown, r.intentTier)) {
        intentBreakdown[r.intentTier] += 1;
        estimatedIntentA9Min += WARMUP_INTENT_A9_ESTIMATE[r.intentTier] || 0;
      } else {
        intentBreakdown.unset += 1;
      }
    }
    const topInviters = leaders.map((r, i) => ({
      rank: i + 1,
      tgUserId: r.tgUserId,
      walletAddress: r.walletAddress,
      validInvites: r.validInvites,
      rawInvites: r.rawInvites,
      intentTier: r.intentTier,
    }));
    return warmupSummary({
      roundId: rId, config, totalActive, totalCancelled, walletBoundCount, activeWalletCount,
      readyCapitalCount: readyWalletSet == null ? null : readyCapitalCount,
      remindEnabledCount, remindedCount, intentBreakdown, estimatedIntentA9Min, topInviters,
    }, actualOnchainStakers);
  }

  listPendingWarmupReminders(roundId, limit = 25) {
    const rId = Number(roundId);
    return rankedPage(this.warmupReservations.values(), limit, (a, b) => a.createdAt - b.createdAt,
      r => r.roundId === rId && r.status === 'ACTIVE' && r.remindEnabled && !r.remindedAt)
      .map((r) => this._formatReservation(r));
  }

  markWarmupReminded(roundId, tgUserId, nowSec = Math.floor(Date.now() / 1000)) {
    const rec = this.warmupReservations.get(`${Number(roundId)}:${String(tgUserId || '').trim()}`);
    if (!rec || rec.remindedAt) return false;
    rec.remindedAt = nowSec;
    rec.updatedAt = nowSec;
    return true;
  }

  getNotificationPrefs(tgUserId) {
    const uid = String(tgUserId || '').trim();
    if (!uid) throw new SocialError('BAD_REQUEST', 'tgUserId required');
    const rec = this.notificationPrefs.get(uid);
    return {
      tgUserId: uid,
      settlementPush: rec ? Boolean(rec.settlementPush) : true,
      hourlyCandlePush: false,
      subscribedExplicitly: Boolean(rec),
      updatedAt: rec ? Number(rec.updatedAt) : null,
    };
  }

  setNotificationPrefs(tgUserId, { settlementPush }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(tgUserId || '').trim();
    if (!uid) throw new SocialError('BAD_REQUEST', 'tgUserId required');
    this.notificationPrefs.set(uid, {
      tgUserId: uid,
      settlementPush: Boolean(settlementPush),
      updatedAt: Number(nowSec),
    });
    return this.getNotificationPrefs(uid);
  }

  ensureDefaultNotificationPrefs(tgUserId, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(tgUserId || '').trim();
    return this.notificationPrefs.has(uid)
      ? this.getNotificationPrefs(uid)
      : this.setNotificationPrefs(uid, { settlementPush: true }, nowSec);
  }

  disableSettlementPush(tgUserId, nowSec = Math.floor(Date.now() / 1000)) {
    return this.setNotificationPrefs(tgUserId, { settlementPush: false }, nowSec);
  }

  listSettlementPushSubscribers({ limit = 25, maxUpdatedAt = null } = {}) {
    const lim = Math.max(1, Math.min(10000, Math.floor(Number(limit) || 25)));
    const cutoff = maxUpdatedAt !== null && maxUpdatedAt !== undefined && Number(maxUpdatedAt) > 0
      ? Number(maxUpdatedAt)
      : null;
    return rankedPage(this.notificationPrefs.values(), lim,
      (a, b) => (a.updatedAt - b.updatedAt) || String(a.tgUserId).localeCompare(String(b.tgUserId)),
      r => r.settlementPush && (cutoff === null || Number(r.updatedAt || 0) <= cutoff))
      .map((r) => String(r.tgUserId));
  }

  _formatReservation(r) {
    return {
      roundId: Number(r.roundId),
      tgUserId: String(r.tgUserId),
      walletAddress: r.walletAddress || null,
      walletKey: r.walletKey || null,
      walletActive: Boolean(r.walletActive),
      referrerTgId: r.referrerTgId || null,
      intentTier: r.intentTier || null,
      remindEnabled: Boolean(r.remindEnabled),
      remindedAt: r.remindedAt ? Number(r.remindedAt) : null,
      rawInvites: Number(r.rawInvites || 0),
      validInvites: Number(r.validInvites || 0),
      status: r.status,
      createdAt: Number(r.createdAt),
      updatedAt: Number(r.updatedAt),
    };
  }
}
