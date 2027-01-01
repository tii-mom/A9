import {businessNetwork} from '../v175/business.mjs';
import {ensureOpeningBalance} from '../business-balance.mjs';
import { readTransparency } from '../card-supply-transparency.mjs';
import { QUEST_CARD_TIERS } from '../quest-card-engine.mjs';
// A9 Protocol v17.3 — 冲关卡 (/api/cards/*) 与二级交易市场 (/api/market/*) 路由模块。
export async function handleQuestCardsRoutes(ctx) {
  const {
    method, pathname, query, body, headers, nowSec, browserOrigin,
    env, stateStore, questCardEngine, userReader, broadcaster,
    auth, walletAccount, ok, err, pilotAllows, pilotDenied,
    safeDecodeParam, runWithIdempotency,
  } = ctx;
  if (!pathname.startsWith('/api/cards/') && !pathname.startsWith('/api/market/')) {
    return null;
  }

  async function starterReady(identity,cardId,listingId){
    // The A9-only reader checks the actual card inside the store, after
    // ownership checks and idempotency replay, using the same write batch.
    if (questCardEngine?.starterFunds) return true;
    const network=businessNetwork(env);
    if(!network||!questCardEngine?.db)return true;
    const db=questCardEngine.db;
    const card=listingId?
      await db.prepare('SELECT c.source_kind,l.seller_wallet_key FROM quest_cards c JOIN quest_card_listings l USING(card_id) WHERE l.listing_id=?').bind(String(listingId).trim()).first():
      await db.prepare('SELECT source_kind FROM quest_cards WHERE card_id=? AND owner_user_id=?').bind(String(cardId??'').trim(),identity.accountId).first();
    if(card?.source_kind!=='NEWBIE_FREE')return true;
    if(!await ensureOpeningBalance(db,env,identity.walletKey,network,nowSec))return false;
    return !listingId||card.seller_wallet_key===identity.walletKey||
      await ensureOpeningBalance(db,env,card.seller_wallet_key,network,nowSec);
  }

  // ---------------------------------------------------------------------
  // Quest Cards (冲关卡 5-Tier Non-Principal Entry Pass) & A9 Secondary Market
  // ---------------------------------------------------------------------
  if (method === 'GET' && pathname === '/api/cards/supply-transparency') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine unavailable', 503);
    return ok(await readTransparency(questCardEngine, stateStore?.getProtocolState?.()?.currentRoundId,
      { persistCache: env.A9_PUBLIC_READ_ONLY !== '1', publicRead: env.A9_PROTOCOL_VERSION === 'v17.5' }));
  }

  if (method === 'POST' && pathname === '/api/cards/claim-newbie') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    const id = await auth.wallet();
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    const binding = id;
    return ok(await questCardEngine.claimNewbieCards({ userId: id.accountId, walletAddress: binding?.walletAddress || null }, nowSec));
  }

  // Unlike the Vault read below, trying combinations may neither claim pending
  // rewards nor unlock expired listings/intents. Never take the owner from URL
  // parameters. Only fields needed to show and re-check a selection may leave.
  if (method === 'GET' && pathname === '/api/cards/preview') {
    const { accountId, walletKey } = await auth.wallet();
    if (!walletKey || accountId !== walletKey) return err('AUTH_REQUIRED', 'wallet session required', 401);
    if (!questCardEngine?.listUserCards) return err('QUEST_CARDS_DISABLED', 'quest card engine unavailable', 503);
    const result = await questCardEngine.listUserCards(accountId, { status: 'OWNED', reconcileExpired: false }, nowSec);
    if (!Array.isArray(result?.cards)) return err('CARD_READ_UNAVAILABLE', '冲关卡数据暂不可用', 503);
    const cards = [];
    for (const card of result.cards) {
      if (card?.status !== 'OWNED' || card.lockedRoundId !== null ||
          card.ownerUserId !== accountId || card.ownerWalletKey !== walletKey ||
          !Object.hasOwn(QUEST_CARD_TIERS, card.tier) || card.faceValueRaw !== QUEST_CARD_TIERS[card.tier].faceValueRaw ||
          typeof card.sourceKind !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(card.sourceKind) ||
          card.sourceKind === 'SAMPLE' || (card.sourceKind === 'NEWBIE_FREE' && card.tier !== 'T1') ||
          typeof card.cardId !== 'string' || !/^qc_[a-f0-9]{12}$/.test(card.cardId)) continue;
      const { cardId, serialNo, tier, sourceKind, faceValueRaw, ownerUserId, ownerWalletKey, status, lockedRoundId } = card;
      cards.push({ cardId, serialNo, tier, sourceKind, faceValueRaw, ownerUserId, ownerWalletKey, status, lockedRoundId });
    }
    return ok({ cards });
  }

  if (method === 'GET' && pathname === '/api/cards/mine') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    const id = await auth.wallet();
    if (env.A9_PUBLIC_READ_ONLY !== '1' && browserOrigin && typeof questCardEngine.claimPendingWalletPromoJobs === 'function') {
      const binding = id;
      if (binding?.walletAddress) {
        await questCardEngine.claimPendingWalletPromoJobs({
          userId: id.accountId,
          walletAddress: binding.walletAddress,
          broadcaster,
          nowSec,
        }).catch(() => {});
      }
    }
    return ok(await questCardEngine.listUserCards(id.accountId, {
      status: query.status || null, tier: query.tier || null, reconcileExpired: env.A9_PUBLIC_READ_ONLY !== '1',
    }));
  }

  if (pathname === '/api/cards/payment-intents' && method === 'GET') {
    if (!questCardEngine?.listPaidCardIntents) return err('QUEST_CARDS_DISABLED', '付款单查询不可用', 503);
    const { accountId } = await auth.wallet();
    return ok(await questCardEngine.listPaidCardIntents(accountId));
  }

  if (pathname === '/api/cards/payment-intents' && method === 'POST') {
    if (!questCardEngine?.createPaidCardIntent || !questCardEngine.requireOnchainVerification || !questCardEngine.onchainTransferVerifier) {
      return err('QUEST_CARDS_DISABLED', '付款单链上核验未配置', 503);
    }
    const kind = body?.kind;
    if (kind !== 'FUSE' && kind !== 'OFFICIAL_CAP') return err('BAD_REQUEST', '未知的冲关卡付款类型', 400);
    const gate = kind === 'FUSE' ? 'A9_CARD_FUSE_ENABLED' : 'A9_CARD_OFFICIAL_CAP_ENABLED';
    if (env[gate] !== '1') return err('CARD_PAYMENT_DISABLED', '当前付款通道暂未开放', 403);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    return ok(await questCardEngine.createPaidCardIntent({
      userId: identity.accountId, walletAddress, kind, tier: body?.tier, cardIds: body?.cardIds,
    }, nowSec));
  }

  const paidCardConfirm = method === 'POST' && pathname.match(/^\/api\/cards\/payment-intents\/(qpi_[a-f0-9]+)\/confirm$/);
  if (paidCardConfirm) {
    if (!questCardEngine?.confirmPaidCardIntent) return err('QUEST_CARDS_DISABLED', '付款核验不可用', 503);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    return ok(await questCardEngine.confirmPaidCardIntent({
      intentId: paidCardConfirm[1], userId: identity.accountId, walletAddress,
    }, nowSec));
  }

  if (method === 'POST' && pathname === '/api/cards/fuse') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    if (env.A9_CARD_FUSE_ENABLED !== '1') return err('CARD_FUSE_DISABLED', '当前冲关卡付费合成暂未开放', 403);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    if (questCardEngine.requireOnchainVerification) {
      return err('PAYMENT_INTENT_REQUIRED', '请先创建付款单，再按原单核验', 409);
    }
    return await runWithIdempotency({
      scope: 'POST:/api/cards/fuse',
      userId: identity.accountId,
      headers,
      payload: body || {},
      nowSec,
      run: async () => ok(await questCardEngine.fuseCards({
        userId: identity.accountId,
        walletAddress,
        cardIds: body?.cardIds,
        fusionFeeTxHash: body?.fusionFeeTxHash || null,
        fusionFeeMemo: body?.fusionFeeMemo || null,
      }, nowSec)),
    });
  }

  if (method === 'POST' && pathname === '/api/cards/stake-intent') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    if (env.A9_CARD_STAKE_ENABLED !== '1') return err('CARD_STAKE_DISABLED', '当前冲关卡插卡锁仓通道暂未开放', 403);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    const serverRoundId = Number(stateStore?.getProtocolState?.()?.currentRoundId || 0);
    const requestedRoundId = body?.roundId !== undefined && body?.roundId !== null ? Number(body.roundId) : 0;
    if (serverRoundId > 0 && requestedRoundId > 0 && requestedRoundId !== serverRoundId) {
      return err('ROUND_MISMATCH', `仅允许在服务端当前轮次 #${serverRoundId} 进行插卡预登记`, 409);
    }
    const strictVerification = questCardEngine.requireOnchainVerification;
    if (strictVerification && !questCardEngine.stakeDepositVerifier) {
      return err('ONCHAIN_VERIFIER_UNAVAILABLE', '本次锁仓入账核验未配置', 503);
    }
    if (strictVerification && (serverRoundId <= 0 || !userReader)) {
      return err('STAKE_STATE_UNAVAILABLE', '当前轮次或锁仓票据不可用，请稍后重试', 503);
    }
    const roundId = serverRoundId > 0 ? serverRoundId : requestedRoundId;
    if (strictVerification) {
      const current = stateStore?.getRound?.(roundId)?.round;
      if (Number(current?.status) !== 1 || !current.stakeOpenAt || nowSec < Number(current.stakeOpenAt)
          || !current.stakeCloseAt || nowSec >= Number(current.stakeCloseAt)) {
        return err('STAKE_ROUND_CLOSED', '当前轮次未开放锁仓', 409);
      }
    }
    let baselineStakeRaw = '0';
    if (userReader && roundId > 0) {
      try {
        const portfolio = await userReader(walletAddress, { fromRound: roundId, toRound: roundId, roundIds: [roundId] });
        const curTicket = (portfolio?.tickets || []).find((t) => Number(t.roundId) === roundId);
        if (curTicket) {
          return err('ROUND_ALREADY_PARTICIPATED', '每轮只能锁仓冲关一次，提前解押后也不可再次参与', 409);
        }
        const amount = String(curTicket ? curTicket.amountRaw ?? curTicket.principalRaw ?? '' : '0');
        if (!portfolio?.ticketsAvailable || !/^\d+$/.test(amount)) {
          if (strictVerification) return err('STAKE_STATE_UNAVAILABLE', '无法确认现有锁仓金额，请稍后重试', 503);
        } else {
          baselineStakeRaw = amount;
        }
      } catch (_) {
        if (strictVerification) return err('STAKE_STATE_UNAVAILABLE', '无法读取锁仓票据，请稍后重试', 503);
      }
    }
    return ok(await questCardEngine.createStakeIntent({
      userId: identity.accountId,
      walletAddress,
      roundId,
      cardIds: body?.cardIds,
      baselineStakeRaw,
    }, nowSec));
  }

  const stakePrepareMatch = method === 'POST' && pathname.match(/^\/api\/cards\/stake-intent\/([^/]+)\/signing-prepare$/);
  if (stakePrepareMatch) {
    if (env.A9_CARD_STAKE_ENABLED !== '1') return err('CARD_STAKE_DISABLED', '当前冲关卡插卡锁仓通道暂未开放', 403);
    if (!questCardEngine?.stakeDepositVerifier || typeof questCardEngine.prepareStakeSigning !== 'function') {
      return err('ONCHAIN_VERIFIER_UNAVAILABLE', '本次锁仓入账核验未配置', 503);
    }
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    return ok(await questCardEngine.prepareStakeSigning({
      intentId: safeDecodeParam(stakePrepareMatch[1], 'intentId'), userId: identity.accountId, walletAddress,
    }, nowSec));
  }

  const stakeCancelMatch = method === 'POST' && pathname.match(/^\/api\/cards\/stake-intent\/([^/]+)\/cancel$/);
  if (stakeCancelMatch) {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    const id = await auth.wallet();
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    return ok(await questCardEngine.cancelStakeIntent({
      intentId: safeDecodeParam(stakeCancelMatch[1], 'intentId'),
      userId: id.accountId,
    }, nowSec));
  }

  // 售后核销：即使插卡新入口关闸，已有 PENDING 预登记单仍允许核销完成或释放
  if (method === 'POST' && pathname === '/api/cards/stake-verify') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    return ok(await questCardEngine.verifyStakeIntent({
      intentId: body?.intentId,
      userId: identity.accountId,
      walletAddress,
      stakeTxHash: body?.stakeTxHash,
      onchainStakeRaw: body?.onchainStakeRaw,
      userReader,
    }, nowSec));
  }

  if (method === 'GET' && pathname === '/api/market/trades') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    if (questCardEngine.requireOnchainVerification && !questCardEngine.db) {
      return err('TRADE_HISTORY_UNAVAILABLE', '成交记录暂不可用，请稍后重试', 503);
    }
    return ok(await questCardEngine.listMarketTradeHistory({
      tier: query.tier, period: query.period ?? '7d', limit: query.limit ?? 50, cursor: query.cursor ?? null,
    }, nowSec));
  }

  if (method === 'GET' && pathname === '/api/market/listings') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    const { view } = query;
    if (view !== undefined && view !== 'page' && view !== 'floors') {
      return err('BAD_REQUEST', 'unsupported market view', 400);
    }
    const serverRoundId = Number(stateStore?.getProtocolState?.()?.currentRoundId || 0);
    const curRoundId = serverRoundId > 0 ? serverRoundId : (query.roundId ? Number(query.roundId) : 0);
    return ok(await questCardEngine.listMarketListings({
      view,
      tier: query.tier || null,
      limit: query.limit ? Number(query.limit) : 50,
      offset: query.offset ? Number(query.offset) : 0,
      cursor: query.cursor || null,
      roundId: curRoundId > 0 ? curRoundId : null,
      reconcileExpired: env.A9_PUBLIC_READ_ONLY !== '1',
    }, nowSec));
  }

  if (method === 'POST' && pathname === '/api/market/listings') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    if (env.A9_CARD_MARKET_ENABLED !== '1') return err('CARD_MARKET_DISABLED', '当前冲关卡二级交易市场暂未开放', 403);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    if(!await starterReady(identity,body?.cardId,null))return err('BALANCE_PENDING','可用余额待核对',409);
    return await runWithIdempotency({
      scope: 'POST:/api/market/listings',
      userId: identity.accountId,
      headers,
      payload: body || {},
      nowSec,
      run: async (operationId) => ok(await questCardEngine.createListing({
        operationId,
        userId: identity.accountId,
        walletAddress,
        cardId: body?.cardId,
        askA9Raw: body?.askA9Raw,
      }, nowSec)),
    });
  }

  // 售后撤单：即使市场关闸，已上架 OPEN 挂单仍允许卖家撤回
  const marketCancelMatch = (method === 'DELETE' && pathname.match(/^\/api\/market\/listings\/([^/]+)$/)) ||
    (method === 'POST' && pathname.match(/^\/api\/market\/listings\/([^/]+)\/cancel$/));
  if (marketCancelMatch) {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    const id = await auth.wallet();
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    return ok(await questCardEngine.cancelListing({ userId: id.accountId, listingId: safeDecodeParam(marketCancelMatch[1], 'listingId') }, nowSec));
  }

  const marketRepriceMatch = method === 'PATCH' && pathname.match(/^\/api\/market\/listings\/([^/]+)$/);
  if (marketRepriceMatch) {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    if (env.A9_CARD_MARKET_ENABLED !== '1') return err('CARD_MARKET_DISABLED', '当前冲关卡二级交易市场暂未开放', 403);
    const id = await auth.wallet();
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    if(!await starterReady(id,null,safeDecodeParam(marketRepriceMatch[1],'listingId')))return err('BALANCE_PENDING','可用余额待核对',409);
    return ok(await questCardEngine.updateListingPrice({
      userId: id.accountId,
      listingId: safeDecodeParam(marketRepriceMatch[1], 'listingId'),
      askA9Raw: body?.askA9Raw,
    }, nowSec));
  }

  if (method === 'GET' && pathname === '/api/market/orders/mine') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    const id = await auth.wallet();
    return ok(await questCardEngine.listUserMarketOrders({
      userId: id.accountId,
      status: query.status || null,
      offset: query.offset ? Number(query.offset) : 0,
      cursor: query.cursor || null,
      limit: query.limit ? Number(query.limit) : 50,
      reconcileExpired: env.A9_PUBLIC_READ_ONLY !== '1',
    }, nowSec));
  }

  const marketLockMatch = method === 'POST' && pathname.match(/^\/api\/market\/listings\/([^/]+)\/lock$/);
  if (marketLockMatch) {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    if (env.A9_CARD_MARKET_ENABLED !== '1') return err('CARD_MARKET_DISABLED', '当前冲关卡二级交易市场暂未开放', 403);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    const listingId = safeDecodeParam(marketLockMatch[1], 'listingId');
    const serverRoundId = Number(stateStore?.getProtocolState?.()?.currentRoundId || 0);
    const curRoundId = serverRoundId > 0 ? serverRoundId : (body?.roundId ? Number(body.roundId) : 0);
    if(!await starterReady(identity,null,listingId))return err('BALANCE_PENDING','可用余额待核对',409);
    return await runWithIdempotency({
      scope: 'POST:/api/market/listings/lock',
      userId: identity.accountId,
      headers,
      payload: { ...(body || {}), listingId },
      nowSec,
      run: async (operationId) => ok(await questCardEngine.lockListingForBuy({
        operationId,
        listingId,
        buyerUserId: identity.accountId,
        buyerWalletAddress: walletAddress,
        currentRoundId: curRoundId > 0 ? curRoundId : null,
      }, nowSec)),
    });
  }

  const paymentPrepareMatch = method === 'POST' && pathname.match(/^\/api\/market\/listings\/([^/]+)\/payment-prepare$/);
  if (paymentPrepareMatch) {
    if (env.A9_CARD_MARKET_ENABLED !== '1') return err('CARD_MARKET_DISABLED', '当前冲关卡市场暂未开放', 403);
    if (typeof questCardEngine?.prepareListingPayment !== 'function') {
      return err('QUEST_CARDS_DISABLED', '订单付款准备不可用', 503);
    }
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    if(!await starterReady(identity,null,safeDecodeParam(paymentPrepareMatch[1],'listingId')))return err('BALANCE_PENDING','可用余额待核对',409);
    return ok(await questCardEngine.prepareListingPayment({
      listingId: safeDecodeParam(paymentPrepareMatch[1], 'listingId'),
      buyerUserId: identity.accountId,
      walletAddress,
      memo: body?.memo,
    }, nowSec));
  }

  // 售后确认：即使市场关闸，关闸前已锁单/已付款的买家仍可提交原付款凭据核对与履约
  const marketConfirmMatch = method === 'POST' && pathname.match(/^\/api\/market\/listings\/([^/]+)\/confirm$/);
  if (marketConfirmMatch) {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    const { identity } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    const serverRoundId = Number(stateStore?.getProtocolState?.()?.currentRoundId || 0);
    const curRoundId = serverRoundId > 0 ? serverRoundId : (body?.roundId ? Number(body.roundId) : 0);
    return ok(await questCardEngine.confirmListingTrade({
      listingId: safeDecodeParam(marketConfirmMatch[1], 'listingId'),
      buyerUserId: identity.accountId,
      txHash: body?.txHash,
      sellerPaidA9Raw: body?.sellerPaidA9Raw,
      teamFeePaidA9Raw: body?.teamFeePaidA9Raw,
      memo: body?.memo,
      paymentSubmitted: Boolean(body?.paymentSubmitted),
      currentRoundId: curRoundId > 0 ? curRoundId : null,
    }, nowSec));
  }

  if (method === 'POST' && pathname === '/api/market/official-cap') {
    if (!questCardEngine) return err('QUEST_CARDS_DISABLED', 'quest card engine not configured', 503);
    if (env.A9_CARD_OFFICIAL_CAP_ENABLED !== '1') return err('OFFICIAL_CAP_DISABLED', '当前官方封顶价购卡通道暂未开放', 403);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    if (questCardEngine.requireOnchainVerification) {
      return err('PAYMENT_INTENT_REQUIRED', '请先创建付款单，再按原单核验', 409);
    }
    return ok(await questCardEngine.buyOfficialCapCard({
      userId: identity.accountId,
      walletAddress,
      tier: body?.tier,
      txHash: body?.txHash,
      paidA9Raw: body?.paidA9Raw,
      memo: body?.memo || null,
    }, nowSec));
  }

  return null;
}
