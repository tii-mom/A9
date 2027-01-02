import { healthSummary } from '../health-summary.mjs';
import { adminRealms,adminRealmsText } from '../realm-admin.mjs';
import { readOpsDashboard } from '../ops-dashboard.mjs';
import { parseOpsAssumptions } from '../ops-funds.mjs';
import { formatOpsReport, formatOpsView } from '../ops-report.mjs';
import { buildOperatorOverview, defaultOperatorSettings } from '../operator-overview.mjs';
import { readTestnetReferrals } from '../mainnet-referrals.mjs';
import { handleMainnetCardReview } from './mainnet-card-review.mjs';
import { knownStakeCount } from '../round-stake-count.mjs';
import { listCardReviews } from '../card-review-queue.mjs';
import { drawVerifiedRoundAirdrop, settleVerifiedStakeReferralsBatch } from '../v17-finality-verifier.mjs';
import { registerAnchor } from '../card-supply-transparency.mjs';
import { activateCapRevision } from '../card-supply-revision.mjs';
import { initializeTestnetWarmupCampaign, setWarmupCampaignStatus } from '../warmup-campaign-init.mjs';
import { multisigAddress } from '../card-supply-anchor.mjs';
// A9 Protocol v17.3 — /api/admin/* 管理与运维只读/写端路由模块。
import { validateAdminPredictionPoolOverride } from '../prediction-config.mjs';
import { expectedChainId } from '../auth.mjs';
import { clientIpFromHeaders, createVerifiedAuditStatement } from '../audit-log.mjs';
import { addressKey, normalizeTonAddress } from '../ton-address.mjs';
import { buildOperationsReadiness, summarizeAdminAlertState } from '../readiness.mjs';

export async function handleAdminRoutes(ctx) {
  const {
    method, pathname, query, body, headers, nowSec,
    env, stateStore, promoEngine, presaleEngine, socialStore, predictionEngine,
    questCardEngine, budgetLedger, v17RewardEngine, rewardChainReader, identityStore, walletSessions,
    auditLog, healthChecker, candleWriter, broadcaster,
    ok, err, safeDecodeParam, authorizeAdmin,
    extractAdminToken, timingSafeEqualStr, resolveUpcomingWarmupRoundId,
  } = ctx;
  if (!pathname.startsWith('/api/admin/')) return null;
  const verifiedAudit = (admin) => ({ actorHint: admin.actorHint, operatorId: admin.operatorId,
    scope: admin.scope, jti: admin.jti, path: pathname, clientIp: clientIpFromHeaders(headers) });
  // D-07：告警/Webhook 运行时状态（只读；不返回任何密钥值，只列缺失名称）。
  const opsDb = () => questCardEngine?.db || walletSessions?.db || env?.DB || null;
  async function readAlertState(now) {
    const db = opsDb();
    if (!db) return null;
    try {
      const rows = await db.prepare('SELECT status, last_sent_at, detail_json FROM admin_alert_state').all();
      return summarizeAdminAlertState(rows?.results || [], now);
    } catch { return null; }
  }
  function buildOpsHealth(ops, state) {
    return {
      alertsConfigured: ops.alertsConfigured,
      alertDeliveryDegraded: ops.alertDeliveryDegraded || Boolean(state && state.stuckClaims > 0),
      alerts: { ...ops.alerts, degraded: ops.alertDeliveryDegraded || Boolean(state && state.stuckClaims > 0), state },
      webhook: ops.webhook,
      admin: ops.admin,
    };
  }

  if (method === 'POST' && pathname === '/api/admin/warmup/initialize') {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin write token', 401);
    const network = String(env.A9_NETWORK || '').trim().toLowerCase();
    const currentRound = stateStore?.getProtocolState?.();
    if (network !== 'testnet' || currentRound?.dataAvailable !== true || !Number.isSafeInteger(currentRound.currentRoundId)) {
      return err('WARMUP_UNAVAILABLE', '测试网轮次或活动状态暂不可用', 503);
    }
    return ok(await initializeTestnetWarmupCampaign({ db: questCardEngine?.db, network,
      roundId: currentRound.currentRoundId + 1, nowSec,
      audit: verifiedAudit(admin) }));
  }

  if (method === 'POST' && pathname === '/api/admin/warmup/status') {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin write token', 401);
    const network = String(env.A9_NETWORK || '').trim().toLowerCase();
    if (!questCardEngine?.db || !['mainnet', 'testnet'].includes(network)) {
      return err('WARMUP_UNAVAILABLE', '奖励活动暂不可用', 503);
    }
    return ok(await setWarmupCampaignStatus({
      db: questCardEngine.db,
      network,
      status: body?.status,
      nowSec,
      audit: verifiedAudit(admin),
    }));
  }

  if (method === 'POST' && pathname === '/api/admin/cards/cap-revision') {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin write token', 401);
    const network = String(env.A9_NETWORK || '').trim().toLowerCase();
    if (!questCardEngine?.db || !['mainnet', 'testnet'].includes(network)) return err('REWARDS_UNAVAILABLE', '发行存证暂不可用', 503);
    return ok(await activateCapRevision({ db: questCardEngine.db, network, chainTxHash: body?.chainTxHash,
      signerAddress: network === 'mainnet' ? multisigAddress : env.A9_SUPPLY_REVISION_SIGNER,
      verifier: ctx.supplyAnchorVerifier, audit: verifiedAudit(admin), nowSec }));
  }

  if (method === 'POST' && pathname === '/api/admin/cards/supply-anchors') {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin write token', 401);
    if (admin.scope !== 'admin:write') return err('UNAUTHORIZED', 'admin write scope required', 401);
    if (expectedChainId(env) !== '-239') return err('NETWORK_MISMATCH', '仅限主网存证', 400);
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine unavailable', 503);
    return ok(await registerAnchor(
      questCardEngine,
      body,
      verifiedAudit(admin),
      nowSec,
      {
        anchorVerifier: ctx.supplyAnchorVerifier || null,
      },
    ));
  }

  const partialMarket = method === 'POST' && pathname.match(/^\/api\/admin\/market\/listings\/([^/]+)\/resolve-partial$/);
  if (partialMarket) {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin write token', 401);
    if (!questCardEngine?.resolvePartialMarketPayment) return err('QUEST_CARDS_DISABLED', 'market resolution unavailable', 503);
    return ok(await questCardEngine.resolvePartialMarketPayment({
      listingId: safeDecodeParam(partialMarket[1], 'listingId'), decision: body?.decision,
      paymentTxHashes: body?.paymentTxHashes, refunds: body?.refunds, agreementRef: body?.agreementRef,
      audit: { actorHint: admin.actorHint, operatorId: admin.operatorId, jti: admin.jti, scope: admin.scope,
        clientIp: clientIpFromHeaders(headers), path: pathname },
    }, nowSec));
  }

  const paidReview = method === 'POST' && pathname.match(/^\/api\/admin\/cards\/paid-intents\/([^/]+)\/reconcile$/);
  if (paidReview) {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin write token', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    if (!questCardEngine?.resolvePaidCardIntent) return err('QUEST_CARDS_DISABLED', 'paid intent review unavailable', 503);
    return ok(await questCardEngine.resolvePaidCardIntent({
      intentId: safeDecodeParam(paidReview[1], 'intentId'), audit: verifiedAudit(admin), nowSec,
    }));
  }

  const stakeReview = method === 'POST' && pathname.match(/^\/api\/admin\/cards\/stake-intents\/([^/]+)\/resolve-no-payment$/);
  if (stakeReview) {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin write token', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    if (!questCardEngine?.resolvePreparedStakeNoPayment) return err('QUEST_CARDS_DISABLED', 'stake review unavailable', 503);
    return ok(await questCardEngine.resolvePreparedStakeNoPayment({
      intentId: safeDecodeParam(stakeReview[1], 'intentId'),
      nowSec,
      audit: verifiedAudit(admin),
    }));
  }

  if (method === 'GET' && pathname === '/api/admin/cards/reviews') {
    const admin = await authorizeAdmin(headers, env, { allowReadOnly: true });
    if (!admin.authorized) return err('UNAUTHORIZED', 'admin session required', 401);
    if (!questCardEngine?.db) return err('QUEST_CARDS_DISABLED', 'review queue unavailable', 503);
    const offset = Number(query?.offset || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return err('BAD_REQUEST', 'invalid offset', 400);
    return ok({ items: await listCardReviews(questCardEngine.db, { offset }) });
  }

  if (method === 'GET' && pathname === '/api/admin/ops-dashboard') {
    const adm = await authorizeAdmin(headers, env, { allowReadOnly: true });
    if (!adm.authorized) return err('UNAUTHORIZED', 'admin session required', 401);
    const db = opsDb();
    if (!db) return err('DATABASE_UNAVAILABLE', 'dashboard unavailable', 503);
    const { gramUsd, period = 'today' } = query || {};
    if (!['today', 'yesterday'].includes(period) || Object.keys(query || {}).some(k => !['period', 'gramUsd'].includes(k))) {
      return err('BAD_REQUEST', 'unsupported dashboard option', 400);
    }
    try { parseOpsAssumptions({ gramUsd }); }
    catch { return err('BAD_REQUEST', 'invalid manual rate', 400); }
    try {
      const dashboard = await readOpsDashboard({ db, env, nowSec, previous: period === 'yesterday', gramUsd });
      const realms=env.A9_REALM_EDITION==='f40'?await adminRealms(db,nowSec):null;
      const viewText=formatOpsView(dashboard)+(realms?'\n\n'+adminRealmsText(realms):'');
      return ok({ ...dashboard, ...(realms?{realms}:{}), dryRun:true, reportText:formatOpsReport(dashboard), viewText });
    } catch {
      return err('OPS_UNAVAILABLE', 'dashboard snapshot unavailable', 503);
    }
  }

  if (method === 'GET' && pathname === '/api/admin/overview') {
    const adm = await authorizeAdmin(headers, env, { allowReadOnly: true });
    if (!adm.authorized) return err('UNAUTHORIZED', 'invalid or missing admin token', 401);
    const db = questCardEngine?.db || walletSessions?.db || env?.DB || null;
    if (!db) return err('DATABASE_UNAVAILABLE', 'operator overview database unavailable', 503);
    let protocolState = null, round = null;
    try { protocolState = stateStore?.getProtocolState?.() || null; } catch { protocolState = null; }
    try {
      const roundId = Number(protocolState?.currentRoundId || 0);
      if (roundId > 0 && typeof stateStore?.getRound === 'function') round = stateStore.getRound(roundId)?.round || null;
    } catch { round = null; }
    const settings = defaultOperatorSettings(env);
    const chainState = (protocolState || round) ? {
      network: protocolState?.network || settings.network,
      generatedAt: Number.isSafeInteger(protocolState?.syncedAt) && protocolState.syncedAt > 0 &&
        protocolState.syncedAt <= nowSec * 1000 + 999 ? new Date(protocolState.syncedAt).toISOString() : null,
      protocolState, round,
    } : null;
    return ok(await buildOperatorOverview({
      db, settings, nowSec, chainState,
      runnerSource: {
        jettonMaster: env.A9_JETTON_MASTER_ADDRESS,
        walletAddress: env.A9_PRESALE_HOT_WALLET_ADDRESS,
      },
    }));
  }

  if (method === 'GET' && pathname === '/api/admin/health') {
    const adm = await authorizeAdmin(headers, env, { allowReadOnly: true });
    if (!adm.authorized) {
      return err('UNAUTHORIZED', 'invalid or missing admin token', 401);
    }
    const ops = buildOperationsReadiness(env);
    const raw = typeof healthChecker === 'function' ? await healthChecker({ nowSec }) : null;
    const alertState = raw?.alerts && Object.hasOwn(raw.alerts,'state')
      ? raw.alerts.state : await readAlertState(nowSec);
    const opsHealth = buildOpsHealth(ops, alertState);
    const summary = healthSummary(env, raw ?? opsHealth, alertState);
    if (typeof healthChecker === 'function') {
      const checks = { ...raw, ...summary };
      const healthy = checks?.ok !== false;
      const merged = {
        alertsConfigured: checks?.alertsConfigured ?? opsHealth.alertsConfigured,
        alertDeliveryDegraded: checks?.alertDeliveryDegraded ?? opsHealth.alertDeliveryDegraded,
        alerts: { ...opsHealth.alerts, ...(checks?.alerts || {}), state: alertState ?? checks?.alerts?.state ?? null },
        webhook: checks?.webhook ?? opsHealth.webhook,
        admin: opsHealth.admin,
        refundReserve: checks?.refundReserve ?? null,
        alertState: alertState ?? checks?.alerts?.state ?? null,
      };
      // 告警缺失/投递降级不改变 ready 判定（避免恢复场景被锁死），但显式出现在管理健康页。
      merged.alerts.degraded = merged.alertDeliveryDegraded;
      return ok(
        {
          service: 'a9mini-v15-worker',
          status: healthy ? 'ok' : 'degraded',
          version: summary.serviceVersion,
          ready: checks.ready === true,
          alive: true,
          ...summary,
          checks,
          ...merged,
        },
        healthy ? 200 : 503,
      );
    }
    return ok({
      service: 'a9mini-v15-worker',
      status: 'ok',
      version: summary.serviceVersion,
      ...summary,
      checks: null,
      ...opsHealth,
      refundReserve: null,
      alertState,
    });
  }

  // D-07：保留给运维脚本/CLI 的告警状态只读端点（与 /api/admin/health 同源）。
  if (method === 'GET' && pathname === '/api/admin/alerts/status') {
    const adm = await authorizeAdmin(headers, env, { allowReadOnly: true });
    if (!adm.authorized) return err('UNAUTHORIZED', 'invalid or missing admin token', 401);
    const ops = buildOperationsReadiness(env);
    const state = await readAlertState(nowSec);
    return ok({
      ...buildOpsHealth(ops, state),
      delivery: {
        channel: 'telegram',
        configured: ops.alertsConfigured,
        degraded: ops.alertDeliveryDegraded || Boolean(state && state.stuckClaims > 0),
        note: '运行时可送达性以 Telegram 真实送达为准；名称存在不等于已注入或可达。',
      },
    });
  }

  // D-07：手动测试告警。显式管理员写权限 + 显式确认字符串才会发送；发送失败不消费任何告警状态。
  if (method === 'POST' && pathname === '/api/admin/alerts/test') {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) {
      return err('UNAUTHORIZED', 'invalid or missing admin write token', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    }
    if (body?.confirm !== 'SEND_TEST_ALERT') {
      return err('CONFIRMATION_REQUIRED', 'body.confirm must be "SEND_TEST_ALERT" to send a real test alert', 400);
    }
    const chatId = String(env.A9_ADMIN_ALERT_TG_ID || '').trim();
    if (!chatId || !String(env.A9_BOT_TOKEN || '').trim()) {
      return err('ALERTS_NOT_CONFIGURED', 'A9_ADMIN_ALERT_TG_ID / A9_BOT_TOKEN are not configured for alert delivery', 503);
    }
    if (!broadcaster || typeof broadcaster.sendAdminAlert !== 'function') {
      return err('ALERT_DELIVERY_UNAVAILABLE', 'alert delivery is not available in this deployment', 503);
    }
    const sentAt = new Date(nowSec * 1000).toISOString();
    const envTag = String(env.A9_ENVIRONMENT || env.A9_NETWORK || 'default').toUpperCase();
    let result;
    try {
      result = await broadcaster.sendAdminAlert({
        chatId,
        text: `[A9 测试告警][${envTag}] 手动测试告警（测试发送，不是故障）：由管理员 ${admin.operatorId || 'unknown'} 于 ${sentAt} 触发。若收到本消息，说明告警通道可达。`,
      });
    } catch { result = { sent: false, reason: 'SEND_FAILED' }; }
    if (result?.sent !== true) {
      return err('ALERT_DELIVERY_FAILED', `test alert was not delivered (${result?.reason || 'SEND_FAILED'})`, 502);
    }
    return ok({ sent: true, sentAt, chatConfigured: true, channel: 'telegram', operatorId: admin.operatorId || null });
  }

  if (method === 'POST' && pathname === '/api/admin/sessions/revoke') {
    // 管理端吊销某钱包的全部会话。操作人只来自已验证的管理会话/紧急后门，绝不信 body.operator。
    const admin = await authorizeAdmin(headers, env);
    const adminClientIp = clientIpFromHeaders(headers);
    const auditAdmin = (statusCode, detail) => auditLog.record({
      action: 'admin.sessions.revoke', path: pathname, method, statusCode,
      actorHint: admin.operatorId || 'admin', operatorId: admin.operatorId, jti: admin.jti,
      clientIp: adminClientIp, createdAt: nowSec, detail,
    });
    if (!admin.authorized) {
      await auditAdmin(admin.code === 'ADMIN_LOCKED' ? 429 : 401, { code: admin.code || 'UNAUTHORIZED', reason: 'admin authentication rejected' });
      return err('UNAUTHORIZED', 'invalid or missing admin token', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    }
    const targetWallet = normalizeTonAddress(body?.walletAddress || body?.walletKey || null);
    if (!targetWallet) {
      await auditAdmin(400, { code: 'BAD_WALLET', reason: 'wallet address required' });
      return err('BAD_REQUEST', 'a valid TON walletAddress is required', 400);
    }
    const adminNetwork = expectedChainId(env);
    if (!adminNetwork) {
      await auditAdmin(503, { code: 'AUTH_NETWORK_NOT_CONFIGURED' });
      return err('AUTH_NETWORK_NOT_CONFIGURED', 'wallet proof network is not configured', 503);
    }
    if (body?.network) {
      const requested = String(body.network).trim().toLowerCase();
      const requestedChain = expectedChainId({ A9_NETWORK: requested }) || (/^-\d+$/.test(requested) ? requested : null);
      if (requestedChain !== adminNetwork) {
        await auditAdmin(409, { code: 'NETWORK_MISMATCH', network: requested });
        return err('NETWORK_MISMATCH', 'requested network does not match this deployment', 409);
      }
    }
    const auditEntry = {
      action: 'admin.sessions.revoke', path: pathname, method, statusCode: 200,
      actorHint: admin.operatorId, operatorId: admin.operatorId, jti: admin.jti,
      clientIp: adminClientIp, createdAt: nowSec,
      detail: { walletKey: targetWallet, network: adminNetwork, target: 'wallet' },
    };
    const db = walletSessions?.db || questCardEngine?.db || null;
    if (db) {
      const revokeStmt = db.prepare('UPDATE auth_wallet_sessions SET revoked_at = ? WHERE wallet_key = ? AND network = ? AND revoked_at IS NULL AND expires_at > ?')
        .bind(nowSec, targetWallet, adminNetwork, nowSec);
      const out = await db.batch([revokeStmt, createVerifiedAuditStatement(db, auditEntry)]);
      const revoked = Number(out?.[0]?.meta?.changes ?? 0);
      return ok({ walletKey: targetWallet, network: adminNetwork, revoked, audit: 'recorded' });
    }
    const revoked = await walletSessions.revokeAll(targetWallet, adminNetwork, nowSec);
    const audit = await auditAdmin(200, { walletKey: targetWallet, network: adminNetwork, revokedCount: revoked, target: 'wallet' });
    return ok({ walletKey: targetWallet, network: adminNetwork, revoked, audit: audit.ok ? 'recorded' : audit.code });
  }

  const review = method === 'POST' && pathname.match(/^\/api\/admin\/v17\/(stake-referral|airdrop)\/(preview|approve)$/);
  if (review) {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'Admin session required', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    return handleMainnetCardReview(ctx, admin, verifiedAudit(admin), review[1], review[2]);
  }

  if (method === 'POST' && pathname === '/api/admin/v17/stake-referral/settle') {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin token', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    // Mainnet / production must not credit admin-supplied reward amounts before the
    // chain-finality/allocation verifier is implemented and independently accepted.
    // No URL/config toggle can bypass this temporary fail-closed guard.
    const settleNet = String(env.A9_NETWORK || '').trim().toLowerCase();
    const settleEnv = String(env.A9_ENVIRONMENT || '').trim().toLowerCase();
    if (settleNet === 'mainnet' || settleEnv === 'production') {
      return handleMainnetCardReview(ctx, admin, verifiedAudit(admin), 'stake-referral', 'execute');
    }
    if (settleEnv === 'candidate' || rewardChainReader) {
      if (settleNet !== 'testnet' || !rewardChainReader || !questCardEngine?.db || !socialStore) {
        return err('V17_CHAIN_SETTLEMENT_UNAVAILABLE', 'Testnet verified reward settlement is unavailable', 503);
      }
      const keys = Object.keys(body || {});
      if (keys.length !== 1 || keys[0] !== 'roundId' || !Number.isSafeInteger(body.roundId) || body.roundId < 1) {
        return err('BAD_REQUEST', 'Only a positive roundId may be supplied', 400);
      }
      return ok(await settleVerifiedStakeReferralsBatch({
        db: questCardEngine.db, questCardEngine, identityStore, budgetLedger, nowSec,
        expectedNetwork: 'testnet', expectedRoundController: env.A9_ROUND_CONTROLLER_ADDRESS,
        chainReader: rewardChainReader, roundId: body.roundId,
        resolveReferrerBindings: readTestnetReferrals,
      }));
    }
    if (!v17RewardEngine) return err('V17_REWARD_DISABLED', 'v17 reward engine not configured', 503);
    if (!questCardEngine && !promoEngine) return err('PROMO_DISABLED', 'quest card / promo engine not configured', 503);
    const roundId = Number(body?.roundId);
    if (!Number.isInteger(roundId) || roundId < 1) {
      return err('BAD_REQUEST', 'roundId (>=1) is required', 400);
    }
    if (Array.isArray(body?.entries)) {
      const results = [];
      for (const entry of body.entries) {
        results.push(
          await v17RewardEngine.settleStakeReferral(
            {
              roundId,
              referrerWallet: entry?.referrerWallet,
              refereeWallet: entry?.refereeWallet,
              refereeRewardRaw: entry?.refereeRewardRaw,
              stakeRaw: entry?.stakeRaw ?? entry?.refereeStakeRaw ?? null,
              promoEngine,
              budgetLedger,
              questCardEngine,
              identityStore,
            },
            nowSec,
          ),
        );
      }
      return ok({ roundId, count: results.length, results });
    }
    return ok(
      await v17RewardEngine.settleStakeReferral(
        {
          roundId,
          referrerWallet: body?.referrerWallet,
          refereeWallet: body?.refereeWallet,
          refereeRewardRaw: body?.refereeRewardRaw,
          stakeRaw: body?.stakeRaw ?? body?.refereeStakeRaw ?? null,
          promoEngine,
          budgetLedger,
          questCardEngine,
          identityStore,
        },
        nowSec,
      ),
    );
  }

  if (method === 'POST' && pathname === '/api/admin/v17/airdrop/draw') {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin token', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    const drawNet = String(env.A9_NETWORK || '').trim().toLowerCase();
    const drawEnv = String(env.A9_ENVIRONMENT || '').trim().toLowerCase();
    if (drawNet === 'mainnet' || drawEnv === 'production') {
      return handleMainnetCardReview(ctx, admin, verifiedAudit(admin), 'airdrop', 'execute');
    }
    if (drawEnv === 'candidate' || rewardChainReader) {
      if (drawNet !== 'testnet' || !rewardChainReader || !questCardEngine?.db || !socialStore) {
        return err('V17_CHAIN_SETTLEMENT_UNAVAILABLE', 'Testnet verified reward settlement is unavailable', 503);
      }
      const keys = Object.keys(body || {});
      if (keys.length !== 1 || keys[0] !== 'roundId' || !Number.isSafeInteger(body.roundId) || body.roundId < 1) {
        return err('BAD_REQUEST', 'Only a positive roundId may be supplied', 400);
      }
      return ok(await drawVerifiedRoundAirdrop({
        db: questCardEngine.db, questCardEngine, identityStore, budgetLedger, nowSec,
        expectedNetwork: 'testnet', expectedRoundController: env.A9_ROUND_CONTROLLER_ADDRESS,
        chainReader: rewardChainReader, roundId: body.roundId,
      }));
    }
    if (!v17RewardEngine) return err('V17_REWARD_DISABLED', 'v17 reward engine not configured', 503);
    if (!questCardEngine && !promoEngine) return err('PROMO_DISABLED', 'quest card / promo engine not configured', 503);
    return ok(
      await v17RewardEngine.drawRoundAirdrop(
        {
          roundId: body?.roundId,
          participants: body?.participants,
          seedHash: body?.seedHash,
          prizeRaw: body?.prizeRaw,
          isJackpot: Boolean(body?.isJackpot),
          airdropTier: body?.airdropTier || 'normal',
          promoEngine,
          budgetLedger,
          questCardEngine,
          identityStore,
        },
        nowSec,
      ),
    );
  }

  // Admin: anomalous inbound transfers (no valid order / wrong sender / amount mismatch ...)
  if (pathname === '/api/admin/presale/anomalies' || pathname.startsWith('/api/admin/presale/anomalies/')) {
    const adm = await authorizeAdmin(headers, env, { allowReadOnly: method === 'GET' });
    if (!adm.authorized) {
      return err('UNAUTHORIZED', 'invalid or missing admin token', 401);
    }
    if (!presaleEngine) return err('PRESALE_DISABLED', 'presale hot wallet not configured', 503);
    if (method === 'GET' && pathname === '/api/admin/presale/anomalies') {
      const list = await presaleEngine.listAnomalies(query.status || 'OPEN');
      return ok(list);
    }
    const m = method === 'POST' && pathname.match(/^\/api\/admin\/presale\/anomalies\/([^/]+)\/resolve$/);
    if (m) {
      const anomalyId = safeDecodeParam(m[1], 'anomalyId');
      const db = presaleEngine.repo?.db || questCardEngine?.db || null;
      // 审计与异常处置（含退款 payout 入队、订单状态变更）在同一 D1 batch 原子提交。
      // operator 只来自已验证身份 adm.operatorId，body.operator 全程不参与。
      const auditStatement = db ? createVerifiedAuditStatement(db, {
        action: 'admin.presale.anomaly.resolve', path: pathname, method, statusCode: 200,
        actorHint: adm.operatorId, operatorId: adm.operatorId, jti: adm.jti,
        clientIp: clientIpFromHeaders(headers), createdAt: nowSec,
        detail: { target: `presale_anomaly:${String(anomalyId).slice(0, 80)}`, decision: body?.decision },
      }) : null;
      const result = await presaleEngine.resolveAnomaly(anomalyId, {
        decision: body?.decision, faultParty: body?.faultParty, operator: adm.operatorId, note: body?.note,
        auditStatement,
      }, nowSec);
      // 已在此处原子落审计，避免 auditedRequest 再写一条旁路记录（标记由路由返回体携带）。
      return ok({ ...result, __atomicAudit: Boolean(db) });
    }
    return err('NOT_FOUND', 'route not found', 404);
  }

  // Admin endpoint for ops/Cron to settle a prediction round explicitly
  if (method === 'POST' && pathname === '/api/admin/prediction/settle') {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin token', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    if (!predictionEngine) return err('PREDICTION_DISABLED', 'prediction engine not configured', 503);
    const roundId = Number(body?.roundId);
    const actualQualified = Number(body?.actualQualified);
    if (!Number.isInteger(roundId) || roundId < 1 || typeof body?.passed !== 'boolean' || !Number.isInteger(actualQualified) || actualQualified < 0 || actualQualified > 12) {
      return err('BAD_REQUEST', 'roundId (>=1), passed (boolean), and actualQualified (0..12) are required', 400);
    }
    const chainItem = stateStore?.getRound?.(roundId) || null;
    const ps = stateStore?.getProtocolState?.() || null;
    if (chainItem?.round) {
      const st = Number(chainItem.round.status);
      if (st !== 2 && st !== 3) {
        return err('ROUND_NOT_FINALIZED', `round #${roundId} is not finalized on-chain (status=${st})`, 409);
      }
      const chainPassed = st === 2;
      const chainQualified = chainItem.round.qualifiedCandles !== undefined && chainItem.round.qualifiedCandles !== null
        ? Number(chainItem.round.qualifiedCandles)
        : actualQualified;
      if (body.passed !== chainPassed || actualQualified !== chainQualified) {
        return err('CHAIN_OUTCOME_MISMATCH', `supplied outcome (${body.passed}/${actualQualified}) mismatches finalized chain round (${chainPassed}/${chainQualified})`, 409);
      }
    } else {
      // 链上状态不可用时强制 fail-closed（主网/生产或明确 dataAvailable=false 一律拒绝凭请求体结算）
      const net = String(env.A9_NETWORK || '').trim().toLowerCase();
      const appEnv = String(env.A9_ENVIRONMENT || '').trim().toLowerCase();
      const mustRequireChain = net === 'mainnet' || appEnv === 'production';
      if (mustRequireChain || !ps || ps.dataAvailable === false) {
        return err('CHAIN_STATE_UNAVAILABLE', 'on-chain state unavailable to verify round finality', 503);
      }
      if (ps.dataAvailable === true) {
        return err('ROUND_NOT_FINALIZED', `round #${roundId} is not available as a finalized on-chain round`, 409);
      }
    }
    const poolArg = validateAdminPredictionPoolOverride(body?.poolA9Raw, predictionEngine.defaultPoolA9Raw);
    return ok(
      await predictionEngine.settleRoundBets(roundId, body.passed, actualQualified, poolArg, nowSec * 1000, { budgetLedger, questCardEngine }),
    );
  }

  // Admin: Pre-Round Warm-Up funnel summary & round schedule config
  if (pathname === '/api/admin/warmup/summary' || pathname === '/api/admin/warmup/round') {
    const adm = await authorizeAdmin(headers, env, { allowReadOnly: method === 'GET' });
    if (!adm.authorized) {
      return err('UNAUTHORIZED', 'invalid or missing admin token', 401);
    }
    if (!socialStore) return err('SOCIAL_DISABLED', 'social store not configured', 503);
    if (method === 'GET' && pathname === '/api/admin/warmup/summary') {
      const roundId = query.roundId ? Number(query.roundId) : resolveUpcomingWarmupRoundId();
      if (!Number.isInteger(roundId) || roundId < 1) {
        return err('BAD_REQUEST', 'roundId must be a positive integer', 400);
      }
      const chainRound = stateStore?.getRound?.(roundId) || null;
      // RoundController counts deposit legs and decrements on full exits. It is
      // neither a unique-wallet tally nor an active-position count.
      const roundControllerStakeCount = chainRound?.round && stateStore.isRoundCountFresh?.(chainRound) === true
        ? knownStakeCount(chainRound.round.stakeCount) : null;
      let readyWalletSet = null;
      let sameDbReadyCount = null;
      if (presaleEngine && typeof presaleEngine.hasCompletedPurchase === 'function') {
        try {
          if (socialStore.db && presaleEngine.repo?.db === socialStore.db
              && typeof presaleEngine.repo.countReadyWarmupWallets === 'function') {
            sameDbReadyCount = await presaleEngine.repo.countReadyWarmupWallets(roundId);
          } else if (typeof presaleEngine.repo?.listCompletedWalletKeys === 'function') {
            readyWalletSet = new Set(await presaleEngine.repo.listCompletedWalletKeys());
          } else if (typeof presaleEngine.repo?.listOrdersByStatus === 'function') {
            const completed = await presaleEngine.repo.listOrdersByStatus('COMPLETED', { limit: null });
            readyWalletSet = new Set(completed.map((o) => o.walletKey || addressKey(o.walletAddress)));
          }
        } catch (_) {
          readyWalletSet = null;
        }
      }
      // No independently verified unique-staker source is available here.
      const summary = await socialStore.getWarmupAdminSummary(roundId, { readyWalletSet });
      return ok({ ...summary,
        ...(sameDbReadyCount === null ? {} : { readyCapitalCount: sameDbReadyCount }),
        diagnostics: { roundControllerStakeCount },
      });
    }
    if (method === 'POST' && pathname === '/api/admin/warmup/round') {
      const roundId = Number(body?.roundId || resolveUpcomingWarmupRoundId());
      return ok(await socialStore.upsertWarmupRoundConfig({
        roundId,
        status: body?.status,
        plannedOpenAt: body?.plannedOpenAt,
        targetUsers: body?.targetUsers,
        chestBaseA9Raw: body?.chestBaseA9Raw,
        chestStepA9Raw: body?.chestStepA9Raw,
        chestMinInvites: body?.chestMinInvites,
        chestMaxInvites: body?.chestMaxInvites,
      }, nowSec));
    }
    return err('NOT_FOUND', 'route not found', 404);
  }

  // Admin: Idempotent 1H TWAP candle upsert into round_candles (used by Keeper/Oracle pipeline)
  const adminCandlesMatch = method === 'POST' && pathname.match(/^\/api\/admin\/rounds\/(\d+)\/candles$/);
  if (adminCandlesMatch) {
    const admin = await authorizeAdmin(headers, env);
    if (!admin.authorized) return err('UNAUTHORIZED', 'invalid or missing admin token', admin.code === 'ADMIN_LOCKED' ? 429 : 401);
    if (typeof candleWriter !== 'function') {
      return err('CANDLE_WRITER_UNAVAILABLE', 'round candle writer not configured', 503);
    }
    const roundId = Number(adminCandlesMatch[1]);
    if (!Number.isInteger(roundId) || roundId < 1) {
      return err('BAD_REQUEST', 'roundId must be a positive integer', 400);
    }
    const rawCandles = Array.isArray(body?.candles) ? body.candles : null;
    if (!rawCandles || rawCandles.length < 1 || rawCandles.length > 12) {
      return err('BAD_REQUEST', 'candles array (1..12 items) is required', 400);
    }
    const seenIdx = new Set();
    const normalized = [];
    for (const item of rawCandles) {
      const idx = Number(item?.candleIndex);
      const pStart = Number(item?.periodStart);
      const pEnd = Number(item?.periodEnd);
      const twapStr = String(item?.twapPriceUsdE8 ?? '').trim();
      const qualRaw = item?.qualified;
      const qualValid = typeof qualRaw === 'boolean' || qualRaw === 0 || qualRaw === 1;
      if (
        !Number.isInteger(idx) || idx < 0 || idx > 11 ||
        seenIdx.has(idx) ||
        !Number.isInteger(pStart) || pStart <= 0 ||
        !Number.isInteger(pEnd) || pEnd <= pStart ||
        !/^\d+$/.test(twapStr) ||
        !qualValid
      ) {
        return err('BAD_REQUEST', 'invalid candle item (require unique candleIndex 0..11, periodEnd > periodStart > 0, integer twapPriceUsdE8, boolean qualified)', 400);
      }
      seenIdx.add(idx);
      normalized.push({
        candleIndex: idx,
        periodStart: pStart,
        periodEnd: pEnd,
        twapPriceUsdE8: twapStr,
        qualified: Boolean(qualRaw),
      });
    }
    normalized.sort((a, b) => a.candleIndex - b.candleIndex);
    await candleWriter(roundId, normalized, nowSec);
    return ok({ roundId, upsertedCount: normalized.length, candles: normalized });
  }

  return null;
}
