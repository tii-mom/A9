// A9 Protocol v17.3 — 预热预约 (/api/warmup/*)、战队 (/api/team/*)、预测、集章与 v17 返佣空投路由模块。
import { createTelegramBotGroupVerifier, parseStartAppParam } from '../social-store.mjs';
import { restrictedTeam, teamAccess } from '../team-trial.mjs';
import { computeWarmupChestCards } from '../quest-card-engine.mjs';
import { addressKey, normalizeTonAddress } from '../ton-address.mjs';
import { authCookie, REFERRAL_COOKIE } from '../wallet-sessions.mjs';
import { D1WarmupRewardHolds } from '../d1-warmup-reward-holds.mjs';
import { WARMUP_REWARD_CAMPAIGN } from '../warmup-reward-pool.mjs';

function logWarmupExtraUnavailable(step, roundId) {
  // Keep an operational signal without exposing wallet IDs or database errors.
  console.warn('[a9-warmup] optional step unavailable after reservation', { step, roundId });
}

async function warmupExtra(step, roundId, run) {
  try {
    return await run();
  } catch {
    logWarmupExtraUnavailable(step, roundId);
    return null;
  }
}

export async function handleSocialPredictionRoutes(ctx) {
  const {
    method, pathname, query, body, origin, nowSec, browserOrigin,
    env, stateStore, socialStore, predictionEngine, progressionEngine,
    chestEngine, questCardEngine, budgetLedger, v17RewardEngine,
    identityStore, walletSessions,
    walletStateResolver, telegramGroupVerifier, auth, walletAccount,
    resolveReferrer, resolveUpcomingWarmupRoundId, buildWarmupInviteLink,
    ok, err, pilotAllows, pilotDenied, safeDecodeParam, sanitizeTeamView,
  } = ctx;
  if (
    !pathname.startsWith('/api/warmup/') &&
    !pathname.startsWith('/api/team/') &&
    !pathname.startsWith('/api/referral/') &&
    !pathname.startsWith('/api/prediction/') &&
    !pathname.startsWith('/api/progression/') &&
    !pathname.startsWith('/api/v17/')
  ) {
    return null;
  }

  if (method === 'GET' && pathname === '/api/warmup/rewards') {
    const id = await auth.wallet();
    const network = String(env.A9_NETWORK || '').trim().toLowerCase();
    if (!['mainnet', 'testnet'].includes(network) || !socialStore?.db) return err('REWARDS_UNAVAILABLE', '奖励暂不可用', 503);
    try {
      const rows = await socialStore.db.prepare(`SELECT h.eligibility_id AS eligibilityId,h.campaign_id AS campaignId,
        h.round_id AS roundId,h.status,h.prize_tier AS tier,h.confirm_after AS confirmAfter,h.updated_at AS updatedAt,
        c.card_id AS cardId FROM warmup_reward_eligibilities h
        LEFT JOIN quest_cards c ON c.source_kind='WARMUP_REWARD' AND c.source_ref=h.eligibility_id
        WHERE h.network=? AND h.inviter_key=? AND h.status IN ('PENDING','CONFIRMED')
        ORDER BY h.created_at DESC,h.eligibility_id DESC LIMIT 20`).bind(network, id.walletKey).all();
      return ok({ items: rows.results || [] });
    } catch (error) {
      if (/no such table/i.test(String(error?.message || error))) return err('MIGRATION_0038_REQUIRED', '奖励暂不可用', 503);
      throw error;
    }
  }

  const warmupClaim = method === 'POST' && pathname.match(/^\/api\/warmup\/rewards\/(wrh_[a-f0-9]+)\/claim$/);
  if (warmupClaim) {
    const id = await auth.wallet();
    const network = String(env.A9_NETWORK || '').trim().toLowerCase();
    if (!['mainnet', 'testnet'].includes(network) || !socialStore?.db || !questCardEngine) return err('REWARDS_UNAVAILABLE', '奖励暂不可用', 503);
    const hold = await socialStore.db.prepare(`SELECT campaign_id FROM warmup_reward_eligibilities
      WHERE eligibility_id=? AND network=? AND inviter_key=? AND status='CONFIRMED'`)
      .bind(warmupClaim[1], network, id.walletKey).first();
    if (!hold) return err('NOT_FOUND', '奖励不存在或尚未确认', 404);
    const card = await new D1WarmupRewardHolds({ db: socialStore.db }).claim({
      campaignId: hold.campaign_id, network, eligibilityId: warmupClaim[1], inviterKey: id.walletKey,
      walletAddress: id.walletAddress, cardEngine: questCardEngine,
    }, nowSec);
    return ok(card);
  }

  if (method === 'GET' && pathname === '/api/warmup/current') {
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const ps = stateStore?.getProtocolState?.() || null;
    const currentOnchainRoundId = Number(ps?.currentRoundId || 0);
    const requestedRoundId = query.roundId ? Number(query.roundId) : resolveUpcomingWarmupRoundId();
    if (!Number.isInteger(requestedRoundId) || requestedRoundId < 1) {
      return err('BAD_REQUEST', 'roundId must be a positive integer', 400);
    }
    const [configResult, statsResult] = await Promise.allSettled([
      Promise.resolve().then(() => typeof socialStore.getWarmupRoundConfig === 'function'
        ? socialStore.getWarmupRoundConfig(requestedRoundId)
        : { roundId: requestedRoundId, status: 'OPEN', plannedOpenAt: null, targetUsers: 500 }),
      Promise.resolve().then(() => typeof socialStore.getWarmupRoundStats === 'function'
        ? socialStore.getWarmupRoundStats(requestedRoundId)
        : { roundId: requestedRoundId, totalRegistered: 0, walletBoundCount: 0, activeWalletCount: 0, remindEnabledCount: 0 }),
    ]);
    if (configResult.status === 'rejected') throw configResult.reason;
    if (statsResult.status === 'rejected') throw statsResult.reason;
    const config = configResult.value;
    const stats = statsResult.value;

    let myReservation = null;
    let myWarmupChest = null;
    let inviteDeepLink = null;
    let rewardCampaign = null;
    try {
      const id = await auth.wallet();
      if (typeof socialStore.getWarmupReservation === 'function') {
        myReservation = await socialStore.getWarmupReservation(requestedRoundId, id.accountId);
      }
      if (chestEngine && typeof chestEngine.getWarmupRoundChest === 'function') {
        myWarmupChest = await chestEngine.getWarmupRoundChest(id.accountId, requestedRoundId);
      }
      inviteDeepLink = await buildWarmupInviteLink(requestedRoundId, id);
    } catch (_) {
      // 匿名浏览仍可查看公开预约人数与目标进度
    }
    const rewardNetwork = String(env.A9_NETWORK || '').trim().toLowerCase();
    if (socialStore.db && ['mainnet', 'testnet'].includes(rewardNetwork)) {
      try {
        const campaign = await socialStore.db.prepare(`SELECT c.capacity,
          (SELECT COUNT(*) FROM warmup_reward_eligibilities h WHERE h.campaign_id=c.campaign_id
            AND h.network=c.network AND h.status IN ('PENDING','CONFIRMED')) AS used,
          CASE WHEN (SELECT COALESCE(SUM(i.initial_count),0) FROM warmup_reward_inventory i WHERE i.campaign_id=c.campaign_id)=c.capacity
            AND NOT EXISTS (SELECT 1 FROM warmup_reward_inventory i LEFT JOIN quest_card_supply_reservations r
              ON r.batch_id='batch_1' AND r.pool_key=i.tier || '_TRADABLE' AND r.owner_type='WARMUP_POOL' AND r.owner_ref=i.campaign_id
              WHERE i.campaign_id=c.campaign_id AND (r.owner_ref IS NULL OR r.initial_count<>i.initial_count
                OR r.reserved_count<>i.initial_count-i.allocated_count)) THEN 1 ELSE 0 END AS inventory_ready
          FROM warmup_reward_campaigns c WHERE c.campaign_id=? AND c.network=? AND c.status='OPEN'`)
          .bind(WARMUP_REWARD_CAMPAIGN.id, rewardNetwork).first();
        if (campaign) rewardCampaign = {
          enabled: String(env.A9_CHEST_OPEN_ENABLED || '') === '1' && Number(campaign.inventory_ready) === 1 && requestedRoundId <= 10,
          remainingSlots: Math.max(0, Number(campaign.capacity) - Number(campaign.used)),
          confirmationSeconds: WARMUP_REWARD_CAMPAIGN.confirmationSeconds,
          perRoundLimit: WARMUP_REWARD_CAMPAIGN.perRoundLimit,
          campaignLimit: WARMUP_REWARD_CAMPAIGN.campaignLimit,
        };
      } catch (error) {
        if (!/no such table/i.test(String(error?.message || error))) throw error;
      }
    }
    const minInvites = Number(config.chestMinInvites);
    const maxInvites = Number(config.chestMaxInvites);
    const questCardTiers = Number.isInteger(minInvites) && Number.isInteger(maxInvites)
      && minInvites > 0 && maxInvites >= minInvites && maxInvites <= 20
      ? Array.from({ length: maxInvites - minInvites + 1 }, (_, index) => {
          const invites = minInvites + index;
          return { invites, cards: computeWarmupChestCards(invites, config) };
        })
      : [];
    return ok({
      roundId: requestedRoundId,
      currentOnchainRoundId,
      open: config.status === 'OPEN',
      config: questCardEngine ? { ...config, questCardTiers } : config,
      stats,
      myReservation,
      myWarmupChest,
      inviteDeepLink,
      rewardCampaign,
    });
  }

  if (method === 'POST' && pathname === '/api/warmup/register') {
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const id = await auth.wallet();
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    const targetRoundId = body?.roundId ? Number(body.roundId) : resolveUpcomingWarmupRoundId();
    if (!Number.isInteger(targetRoundId) || targetRoundId < 1) {
      return err('BAD_REQUEST', 'roundId must be a positive integer', 400);
    }
    const rewardNetwork = String(env.A9_NETWORK || '').trim().toLowerCase();
    let rewardCampaign = null;
    if (socialStore.db && ['mainnet', 'testnet'].includes(rewardNetwork)) {
      try {
        rewardCampaign = await socialStore.db.prepare(`SELECT campaign_id FROM warmup_reward_campaigns
          WHERE campaign_id=? AND network=? AND status='OPEN'`).bind(WARMUP_REWARD_CAMPAIGN.id, rewardNetwork).first();
      } catch (error) {
        if (!/no such table/i.test(String(error?.message || error))) throw error;
      }
    }
    if (rewardCampaign) {
      if (!questCardEngine || typeof chestEngine?.getWarmupRoundChest !== 'function') {
        return err('REWARDS_UNAVAILABLE', '预热奖励暂不可用', 503);
      }
      const ps = stateStore?.getProtocolState?.();
      if (ps?.dataAvailable !== true || !Number.isInteger(ps.currentRoundId) || ps.currentRoundId < 0) {
        return err('WARMUP_ROUND_UNAVAILABLE', '下轮信息暂不可用，请稍后重试', 503);
      }
      if (targetRoundId !== ps.currentRoundId + 1) return err('WARMUP_ROUND_CHANGED', '预热关卡已更新，请刷新后重试', 409);
    }
    const binding = id;
    const boundWallet = binding?.walletAddress || null;
    let walletActive = false;
    let walletStateUnavailable = !boundWallet || typeof walletStateResolver !== 'function';
    if (boundWallet && walletStateResolver) {
      try {
        const ws = await walletStateResolver(boundWallet);
        walletStateUnavailable = !ws || typeof ws.state !== 'string';
        walletActive = ws?.state === 'active';
      } catch (_) {
        walletStateUnavailable = true;
      }
    }
    const referrerId = await resolveReferrer(body?.referrerId, id.network);
    // 历史已绑定的邀请人同样会产生奖励暂留，必须与本次请求携带的邀请码一同纳入钱包状态校验
    let hasEffectiveReferrer = Boolean(referrerId);
    if (!hasEffectiveReferrer && typeof socialStore.getReferrer === 'function') {
      hasEffectiveReferrer = Boolean((await socialStore.getReferrer(id.accountId))
        || (boundWallet ? await socialStore.getReferrer(boundWallet) : null));
    }
    if (rewardCampaign && String(env.A9_CHEST_OPEN_ENABLED || '') === '1' && hasEffectiveReferrer) {
      if (walletStateUnavailable) return err('WARMUP_WALLET_UNAVAILABLE', '钱包状态暂不可核验，请稍后重试', 503);
      if (!walletActive) return err('WARMUP_WALLET_INACTIVE', '钱包尚未激活，暂无法确认邀请奖励', 409);
    }
    const result = await socialStore.reserveWarmup(
      {
        roundId: targetRoundId,
        tgUserId: id.accountId,
        walletAddress: boundWallet,
        walletActive,
        referrerId,
        intentTier: body?.intentTier,
        remindEnabled: body?.remindEnabled,
        rewardCampaign: rewardCampaign && String(env.A9_CHEST_OPEN_ENABLED || '') === '1'
          ? { campaignId: rewardCampaign.campaign_id, network: rewardNetwork } : null,
      },
      nowSec,
    );
    // The reservation is already committed. Extras must not make it look
    // unsuccessful, and must keep their existing stock and idempotency rules.
    let warmupChest = null;
    let starterGiftStatus = 'NOT_CONFIGURED';
    if (chestEngine) {
      const chestCfg = await warmupExtra('chest_config', targetRoundId, async () => {
        const cfg = await socialStore.getWarmupRoundConfig?.(targetRoundId) || {};
        return {
          baseA9Raw: cfg.chestBaseA9Raw,
          stepA9Raw: cfg.chestStepA9Raw,
          minInvites: cfg.chestMinInvites,
          maxInvites: cfg.chestMaxInvites,
        };
      });
      if (chestCfg && typeof chestEngine.ensureWarmupRoundChest === 'function') {
        warmupChest = await warmupExtra('warmup_chest', targetRoundId, async () => {
          const existing = rewardCampaign ? await chestEngine.getWarmupRoundChest(id.accountId, targetRoundId) : null;
          if (rewardCampaign && !existing) return null;
          const resultChest = await chestEngine.ensureWarmupRoundChest({
            userId: id.accountId,
            roundId: targetRoundId,
            walletAddress: boundWallet,
            validInvites: result.reservation.validInvites,
            config: chestCfg,
          }, nowSec);
          return resultChest?.chest || null;
        });
      }
      if (typeof chestEngine.claimStarterBronzeChests === 'function') {
        try {
          const starter = await chestEngine.claimStarterBronzeChests({
            userId: id.accountId, walletAddress: boundWallet,
          }, nowSec);
          starterGiftStatus = starter?.created ? 'GRANTED'
            : starter?.chests?.length > 0 ? 'ALREADY_GRANTED' : 'UNAVAILABLE';
        } catch (e) {
          if (e?.code === 'PROMO_CARD_QUOTA_EXHAUSTED') {
            starterGiftStatus = 'QUOTA_EXHAUSTED';
          } else {
            starterGiftStatus = 'UNAVAILABLE';
            logWarmupExtraUnavailable('starter_gift', targetRoundId);
          }
        }
      }
      if (chestCfg && result.referrerUpdated && typeof chestEngine.syncWarmupChestProgress === 'function') {
        await warmupExtra('referrer_chest', targetRoundId, async () => {
          const referrerId = result.referrerUpdated.tgUserId;
          const legacyChest = rewardCampaign ? await chestEngine.getWarmupRoundChest(referrerId, targetRoundId) : null;
          if (rewardCampaign && !legacyChest) return;
          await chestEngine.syncWarmupChestProgress({
            userId: referrerId,
            roundId: targetRoundId,
            validInvites: result.referrerUpdated.validInvites,
            config: chestCfg,
          }, nowSec);
        });
      }
    }
    return ok({
      roundId: targetRoundId,
      reservation: result.reservation,
      stats: await warmupExtra('round_stats', targetRoundId, async () =>
        await socialStore.getWarmupRoundStats?.(targetRoundId) || null),
      warmupChest,
      starterGranted: starterGiftStatus === 'GRANTED',
      starterGiftStatus,
      inviteDeepLink: await warmupExtra('invite_link', targetRoundId, () => buildWarmupInviteLink(targetRoundId, id)),
    });
  }

  if (method === 'POST' && pathname === '/api/warmup/cancel') {
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const id = await auth.wallet();
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    const targetRoundId = body?.roundId ? Number(body.roundId) : resolveUpcomingWarmupRoundId();
    const resCancel = await socialStore.cancelWarmupReservation({ roundId: targetRoundId, tgUserId: id.accountId, network: String(env.A9_NETWORK || '').trim().toLowerCase() }, nowSec);
    if (resCancel?.referrerUpdated && chestEngine && typeof chestEngine.syncWarmupChestProgress === 'function') {
      const cfg = typeof socialStore.getWarmupRoundConfig === 'function'
        ? await socialStore.getWarmupRoundConfig(targetRoundId)
        : {};
      await chestEngine.syncWarmupChestProgress(
        {
          userId: resCancel.referrerUpdated.tgUserId,
          roundId: targetRoundId,
          validInvites: resCancel.referrerUpdated.validInvites,
          config: {
            baseA9Raw: cfg.chestBaseA9Raw,
            stepA9Raw: cfg.chestStepA9Raw,
            minInvites: cfg.chestMinInvites,
            maxInvites: cfg.chestMaxInvites,
          },
        },
        nowSec,
      );
    }
    const stats = typeof socialStore.getWarmupRoundStats === 'function'
      ? await socialStore.getWarmupRoundStats(targetRoundId)
      : null;
    return ok({ roundId: targetRoundId, reservation: resCancel, stats });
  }

  if (method === 'GET' && pathname === '/api/warmup/leaderboard') {
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const roundId = Number(query.roundId || resolveUpcomingWarmupRoundId());
    // 步骤 2 口径对齐：移除旧版 WARMUP_TIERS（单轮 800 万 A9）兜底回退，仅返回 v2 预约邀请榜
    if (typeof socialStore.getWarmupLeaderboardV2 === 'function') {
      return ok(await socialStore.getWarmupLeaderboardV2(roundId, 50));
    }
    return ok([]);
  }

  if (method === 'POST' && pathname === '/api/team/bind-tg') {
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const { identity, walletAddress } = await walletAccount(body?.captainWallet || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    // Binding also enrolls the captain. Only pre-existing groups enter a trial.
    if (restrictedTeam(env, body?.teamId)) return pilotDenied();
    // 仅提交群名时始终进入 verifying 待核验状态，必须经 /api/team/verify-tg 核验机器人入群与管理员权限后才转为 bound
    return ok(await socialStore.createOrBindTeamGroup({
      teamId: body?.teamId, name: body?.name, captainWallet: walletAddress, tgGroupHandle: body?.tgGroupHandle, tgChatId: body?.tgChatId ?? null,
    }, nowSec));
  }

  if (method === 'POST' && pathname === '/api/team/verify-tg') {
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const { identity, binding, walletAddress } = await walletAccount(body?.captainWallet || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    const verifier = telegramGroupVerifier || createTelegramBotGroupVerifier(env.A9_BOT_TOKEN);
    const telegramId = await identityStore.getTelegramUserIdByWallet(walletAddress);
    if (!telegramId) return err('TELEGRAM_NOT_LINKED', '请先在提醒设置中关联并验证 Telegram 身份', 409);
    const team = await socialStore.verifyTeamGroupBinding(
      {
        teamId: body?.teamId,
        captainWallet: walletAddress,
        telegramUserId: telegramId,
        telegramVerifier: verifier,
      },
      nowSec,
    );
    const view = sanitizeTeamView(team, binding.walletKey);
    if (chestEngine && !restrictedTeam(env, team.teamId)) {
      if (env.A9_CHEST_OPEN_ENABLED === '1' && !pilotAllows(env, identity.accountId)) {
        view.captainBonus = { granted: false, reason: 'PILOT_ACCESS_DENIED', amountRaw: '0' };
      } else if (env.A9_CHEST_OPEN_ENABLED === '1') {
        view.captainBonus = await chestEngine.grantCaptainFoundingBonus(
          {
            teamId: team.teamId,
            tgChatId: team.tgChatId || null,
            captainUserId: identity.accountId,
            captainWallet: walletAddress,
            tgMemberCount: team.tgMemberCount,
            teamMemberCount: Number(team.memberCount || 0),
            predictionEngine,
            budgetLedger,
            questCardEngine,
          },
          nowSec,
        );
      } else {
        view.captainBonus = { granted: false, reason: 'CHEST_OPEN_DISABLED', amountRaw: '0' };
      }
      if (typeof chestEngine.getCaptainFoundingBonusStatus === 'function') {
        try {
          const st = await chestEngine.getCaptainFoundingBonusStatus({
            teamId: team.teamId,
            captainWallet: team.captainWallet,
          });
          view.captainVaultPaid = Boolean(st.paid);
          view.foundingBonusPaid = Boolean(st.paid);
          view.captainVaultPaidAt = st.createdAt || null;
        } catch (_) {}
      }
    }
    return ok(view);
  }

  if (method === 'POST' && pathname === '/api/referral/attribution') {
    if (!browserOrigin) return err('ORIGIN_FORBIDDEN', 'request origin is not allowed', 403);
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const wallet = await auth.wallet();
    const rawStartApp = body?.startapp ?? body?.startParam ?? null;
    const parsed = rawStartApp ? parseStartAppParam(rawStartApp) : null;
    if (rawStartApp && !parsed) return err('BAD_STARTAPP', 'invalid startapp deep-link parameter', 400);
    const ref = String(body?.ref ?? parsed?.referrerId ?? body?.referrerId ?? '').trim();
    const referrer = await resolveReferrer(ref, wallet.network);
    if (!referrer && ref) return err('BAD_REFERRAL', 'unknown referral code', 400);
    const bound = referrer ? await socialStore.bindReferral(wallet.walletKey, referrer, nowSec) : null;
    const referrerId = await socialStore.getReferrer(wallet.walletKey);
    const referrerWallet = normalizeTonAddress(referrerId);
    const code = referrerWallet ? await walletSessions.referralCode({ walletKey: referrerWallet, walletAddress: referrerWallet }, wallet.network, nowSec) : null;
    return { ...ok({ walletKey: wallet.walletKey, parsed, bound, referrerId }), cookies: code ? [authCookie(REFERRAL_COOKIE, code, 30 * 86400)] : [] };
  }

  if (method === 'POST' && pathname === '/api/team/join') {
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const { identity, binding, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (restrictedTeam(env, body?.teamId)) {
      if (typeof body?.teamId!=='string' || Object.keys(body).length!==1) return pilotDenied();
      const {status,group} = await teamAccess(ctx,body.teamId,binding.walletKey);
      if (status==='closed') return pilotDenied();
      if (status==='missing') return err('TEAM_NOT_FOUND','战队不存在，请核对队号',404);
      if (status==='unavailable') return err('TELEGRAM_CHECK_UNAVAILABLE','群权限暂时无法确认，请稍后重试',503);
      if (status!=='ready') return err('GROUP_CHANGED','群权限已变化，请联系队长重新核验',409);
      const team = await socialStore.joinTeam({teamId:body.teamId,walletAddress,verifiedGroup:group},nowSec);
      return ok(sanitizeTeamView(team,binding.walletKey));
    }
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    const team = await socialStore.joinTeam({ teamId: body?.teamId, walletAddress, referrerId: await resolveReferrer(body?.referrerId, identity.network), aliases: [identity.accountId] }, nowSec);
    return ok(sanitizeTeamView(team, binding.walletKey));
  }

  // 战队查询访问边界（P0-H）：必须为已验签且绑定该钱包的本人，严禁向匿名或跨用户泄露内部 tgChatId、私人关联与后台绑定状态。
  const teamMatch = method === 'GET' && pathname.match(/^\/api\/team\/(.+)$/);
  if (teamMatch) {
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    const requestedWallet = safeDecodeParam(teamMatch[1], 'wallet');
    const { binding, walletAddress } = await walletAccount(requestedWallet);
    const team = await socialStore.getTeamByWallet(walletAddress);
    let captainBonusStatus = null;
    if (
      team &&
      addressKey(team.captainWallet) === binding.walletKey &&
      chestEngine &&
      typeof chestEngine.getCaptainFoundingBonusStatus === 'function'
    ) {
      try {
        captainBonusStatus = await chestEngine.getCaptainFoundingBonusStatus({
          teamId: team.teamId,
          captainWallet: team.captainWallet,
        });
      } catch (_) {
        captainBonusStatus = null;
      }
    }
    const view = sanitizeTeamView(team, binding.walletKey, captainBonusStatus);
    if (team && restrictedTeam(env, team.teamId)) {
      view.t9Access = (await teamAccess(ctx,team.teamId,binding.walletKey,team)).status;
      // Previously issued clients also require the public handle to show a return link.
      if (view.t9Access!=='ready') view.tgGroupHandle = null;
    }
    return ok(view);
  }

  // 24H PASS/BURN prediction (M-3: requires bound active TON wallet; userId = verified Telegram user id).
  if (method === 'POST' && pathname === '/api/prediction/bet') {
    if (!predictionEngine) return err('PREDICTION_DISABLED', 'prediction engine not configured', 503);
    const { identity: id, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    if (body?.userId && String(body.userId) !== id.accountId) return err('FORBIDDEN', 'userId does not match the signed-in Telegram user', 403);
    if (walletStateResolver) {
      let ws = null;
      try {
        ws = await walletStateResolver(walletAddress);
      } catch (e) {
        return err('WALLET_STATE_UNAVAILABLE', `无法核验钱包链上状态：${e?.message || 'RPC error'}`, 503);
      }
      if (ws?.state !== 'active') {
        return err('WALLET_NOT_ACTIVE', '预测竞猜需要已激活（active）的 TON 链上钱包', 400);
      }
    }

    // 严格依据服务端链上轮次与锁仓截止时间判断预测窗口（防止 12H 冲价明牌后下注）
    const requestedRoundId = Number(body?.roundId);
    const ps = stateStore?.getProtocolState?.() || null;
    if (ps && ps.dataAvailable === false) {
      return err('CHAIN_STATE_UNAVAILABLE', 'on-chain round state unavailable for prediction betting', 503);
    }
    const chainRound = Number.isInteger(requestedRoundId) && requestedRoundId > 0
      ? stateStore?.getRound?.(requestedRoundId)
      : null;
    if (ps?.dataAvailable === true || chainRound) {
      const currentRoundId = Number(ps?.currentRoundId || 0);
      if (!Number.isInteger(requestedRoundId) || requestedRoundId <= 0 || (currentRoundId > 0 && requestedRoundId !== currentRoundId)) {
        return err('ROUND_NOT_OPEN', 'prediction betting is only open for the active on-chain round', 400);
      }
      if (!chainRound || !chainRound.round || Number(chainRound.round.status) !== 1) {
        return err('ROUND_NOT_OPEN', 'target round is not open for prediction betting', 400);
      }
      const stakeOpenAt = Number(chainRound.round.stakeOpenAt || 0);
      const stakeCloseAt = Number(chainRound.round.stakeCloseAt || 0);
      if (stakeOpenAt > 0 && nowSec < stakeOpenAt) {
        return err('ROUND_NOT_OPEN', 'prediction betting has not opened yet', 400);
      }
      if (stakeCloseAt <= 0 || nowSec >= stakeCloseAt) {
        return err('BETTING_CLOSED', 'prediction betting closed when staking ended', 400);
      }
    }

    const ref = await resolveReferrer(body?.referrerId, id.network);
    if (socialStore && ref) await socialStore.bindReferral(id.accountId, ref, nowSec);
    return ok(await predictionEngine.placeBet({
      roundId: body?.roundId, userId: id.accountId, side: body?.side, guessSlots: body?.guessSlots ?? null, referrerId: ref,
    }, nowSec));
  }

  const predStatsMatch = method === 'GET' && pathname.match(/^\/api\/prediction\/round\/(\d+)$/);
  if (predStatsMatch) {
    if (!predictionEngine) return err('PREDICTION_DISABLED', 'prediction engine not configured', 503);
    return ok(await predictionEngine.getRoundStats(Number(predStatsMatch[1])));
  }

  const predUserMatch = method === 'GET' && pathname.match(/^\/api\/prediction\/user\/(.+)$/);
  if (predUserMatch) {
    if (!predictionEngine) return err('PREDICTION_DISABLED', 'prediction engine not configured', 503);
    const id = await auth.wallet();
    const requested = safeDecodeParam(predUserMatch[1], 'userId');
    if (requested !== 'me' && requested !== id.accountId) return err('FORBIDDEN', 'cannot read another user\'s prediction record', 403);
    const roundId = query.roundId ? Number(query.roundId) : stateStore.getProtocolState().currentRoundId;
    return ok(await predictionEngine.getUserSummary(id.accountId, roundId));
  }

  if (method === 'POST' && pathname === '/api/prediction/activate') {
    const { identity } = await walletAccount(body?.walletAddress || null);
    if (body?.userId && String(body.userId) !== identity.accountId) return err('FORBIDDEN', 'userId does not match the signed-in Telegram user', 403);
    return err('PROMO_A9_RETIRED', '推广奖励已升级为冲关卡，发放后可在金库查看', 410);
  }

  // ---------------------------------------------------------------------
  // Unified Chest Mall & Viral Social Assist Endpoints
  // ---------------------------------------------------------------------

  // Phase 3: Handbook Stamp & Non-Financial Progression (strictly tied to verified Telegram user)
  const progUserMatch = method === 'GET' && pathname.match(/^\/api\/progression\/(?:user\/)?(.+)$/);
  if (progUserMatch) {
    if (!progressionEngine) return err('PROGRESSION_DISABLED', 'progression engine not configured', 503);
    const id = await auth.wallet();
    const requested = safeDecodeParam(progUserMatch[1], 'userId');
    if (requested !== 'me' && requested !== id.accountId) {
      return err('FORBIDDEN', 'cannot read another user\'s progression record', 403);
    }
    const roundId = query.roundId ? Number(query.roundId) : (stateStore.getProtocolState().currentRoundId || 1);
    let hasPredictionBet = false;
    if (predictionEngine && roundId) {
      const predSummary = await predictionEngine.getUserSummary(id.accountId, roundId);
      hasPredictionBet = Boolean(predSummary?.currentBet);
    }
    return ok(await progressionEngine.getUserSummary(id.accountId, nowSec, { hasPredictionBet }));
  }

  if (method === 'POST' && pathname === '/api/progression/claim') {
    if (!progressionEngine) return err('PROGRESSION_DISABLED', 'progression engine not configured', 503);
    const id = await auth.wallet();
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    if (body?.userId && String(body.userId) !== id.accountId) {
      return err('FORBIDDEN', 'userId does not match the signed-in Telegram user', 403);
    }
    const roundId = body?.roundId ? Number(body.roundId) : (stateStore.getProtocolState().currentRoundId || 1);
    let hasPredictionBet = false;
    if (predictionEngine && roundId) {
      const predSummary = await predictionEngine.getUserSummary(id.accountId, roundId);
      hasPredictionBet = Boolean(predSummary?.currentBet);
    }
    return ok(
      await progressionEngine.claimTask(
        {
          userId: id.accountId,
          taskKey: body?.taskKey,
          hasPredictionBet,
        },
        nowSec,
      ),
    );
  }

  // ---------------------------------------------------------------------
  // v17.0: 8% Pass-Round Stake Referral Credits & Per-Round Equal Airdrop Draws
  // ---------------------------------------------------------------------
  if (method === 'GET' && pathname === '/api/v17/stake-referral/me') {
    if (!v17RewardEngine) return err('V17_REWARD_DISABLED', 'v17 reward engine not configured', 503);
    const id = await auth.wallet();
    const binding = id;
    if (!binding?.walletAddress) {
      return ok({
        bound: false,
        walletAddress: null,
        totalCommissionRaw: '0',
        creditedRaw: '0',
        pendingRaw: '0',
        count: 0,
        items: [],
      });
    }
    const limit = query.limit ? Number(query.limit) : 50;
    const data = await v17RewardEngine.getUserStakeReferrals(binding.walletAddress, { limit });
    return ok({ bound: true, ...data });
  }

  if (method === 'GET' && pathname === '/api/v17/airdrop/draws') {
    if (!v17RewardEngine) return err('V17_REWARD_DISABLED', 'v17 reward engine not configured', 503);
    const roundId = query.roundId !== undefined && query.roundId !== '' ? Number(query.roundId) : null;
    if (roundId !== null && (!Number.isInteger(roundId) || roundId < 1)) {
      return err('BAD_REQUEST', 'roundId must be a positive integer', 400);
    }
    const limit = query.limit ? Number(query.limit) : 20;
    return ok(await v17RewardEngine.listAirdropDraws({ roundId, limit, budgetLedger }));
  }

  return null;
}
