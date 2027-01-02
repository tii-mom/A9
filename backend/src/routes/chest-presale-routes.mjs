import {cardPeriod} from '../card-period.mjs';
import {protectedProbe} from '../continuity.mjs';
import {POOL_SKUS} from '../paid-chest-rewards.mjs';
import { checkoutPolicy } from '../v175/checkout.mjs';
import { REALM_S53_SKUS, hasRewardIds, SINGULARITY_SKU } from '../paid-chest-rewards.mjs';
import { protectOrdinary } from '../ordinary-checkout-guard.mjs';
// A9 Protocol v17.3 — 宝箱商城 (/api/presale/*)、免费/助力宝箱 (/api/chests/*) 与退役旧推广查询路由模块。
import {
  ALL_CHEST_CATALOG, getChestCatalog,
  FREE_CHEST_CHAIN,
  summarizeUserChestHoldings,
} from '../chest-engine.mjs';
import { FREE_CHEST_CARD_REWARDS } from '../quest-card-engine.mjs';
import { addressKey, normalizeTonAddress, parseTonAddress } from '../ton-address.mjs';
import { listVault, openVault } from '../blind-vault.mjs';
import { isDirectClosed } from '../presale-hotwallet.mjs';

export async function handleChestPresaleRoutes(ctx) {
  const {
    method, pathname, query, body, headers, nowSec,
    env, stateStore, promoEngine, presaleEngine, socialStore, predictionEngine,
    chestEngine, questCardEngine, budgetLedger, identityStore, walletSessions,
    runnerHeartbeatReader, walletStateResolver, auth, walletAccount, resolveReferrer,
    resolveUpcomingWarmupRoundId, broadcaster, ok, err, pilotAllows, pilotDenied,
    safeDecodeParam, sanitizePublicChest, sanitizePublicErrorMessage,
    runWithIdempotency, checkRunnerHeartbeatGate, resolveRequestedChestSku,
    extractHeader,
  } = ctx;
  if (
    !pathname.startsWith('/api/promo/') &&
    !pathname.startsWith('/api/presale/') &&
    !pathname.startsWith('/api/chests/')
  ) {
    return null;
  }

  const activeCatalog = presaleEngine?.catalog ?? getChestCatalog(env?.A9_CHEST_REWARD_VERSION,env?.A9_REALM_EDITION);
  const launchSkuId = Object.keys(activeCatalog)[0];
  const bronzeLaunchOnly = env?.A9_BRONZE_LAUNCH_ONLY === '1' || presaleEngine?.bronzeLaunchOnly === true;

  // 青铜首发白名单门禁：只开放当前版本青铜档 + INSTANT，免费/助力宝箱等写入口一律硬拒绝。
  if (
    bronzeLaunchOnly &&
    (pathname === '/api/chests' || pathname.startsWith('/api/chests/')) &&
    method !== 'GET' &&
    method !== 'HEAD' &&
    method !== 'OPTIONS'
  ) {
    return err('CHEST_WRITE_DISABLED', '青铜首发期间暂未开放免费/助力宝箱写操作', 403);
  }

  // Promo hot-wallet retired: enforce auth first, then return 410 PROMO_A9_RETIRED (keep read-only balance/claim queries below)
  if (method === 'POST' && pathname === '/api/promo/intent') {
    await walletAccount(body?.walletAddress || null);
    return err('PROMO_A9_RETIRED', '推广奖励已升级为冲关卡，发放后可在金库查看', 410);
  }

  const claimMatch = method === 'GET' && pathname.match(/^\/api\/promo\/claim\/([a-f0-9]+)$/i);
  if (claimMatch) {
    if (!promoEngine) return err('PROMO_DISABLED', 'promo hot wallet not configured', 503);
    const { binding } = await walletAccount();
    const c = await promoEngine.getClaim(claimMatch[1].toLowerCase());
    if (!c || addressKey(c.walletAddress) !== binding.walletKey) return err('NOT_FOUND', 'claim not found', 404);
    return ok({ ...c, payTo: null, payable: false });
  }

  const balMatch = method === 'GET' && pathname.match(/^\/api\/promo\/balance\/(.+)$/);
  if (balMatch) {
    if (!promoEngine) return err('PROMO_DISABLED', 'promo hot wallet not configured', 503);
    const { walletAddress } = await walletAccount(safeDecodeParam(balMatch[1], 'wallet'));
    return ok(await promoEngine.getBalance(walletAddress));
  }

  // Presale hot-wallet (A9 fixed-rate exchange; real entry stays closed in the UI)
  const pqMatch = method === 'GET' && pathname.match(/^\/api\/presale\/quota\/(.+)$/);
  if (pqMatch) {
    if (!presaleEngine) return err('PRESALE_DISABLED', 'presale hot wallet not configured', 503);
    const { walletAddress } = await walletAccount(safeDecodeParam(pqMatch[1], 'wallet'));
    return ok(await presaleEngine.getQuota(walletAddress, nowSec));
  }

  const openBoxes = method === 'POST' && pathname === '/api/presale/boxes/open';
  if (openBoxes || (method === 'GET' && pathname === '/api/presale/boxes')) {
    if (!presaleEngine) return err('PRESALE_DISABLED', '秘境金库暂不可用', 503);
    const {identity} = await walletAccount((openBoxes ? body : query)?.walletAddress || null);
    const network = identity.network === '-239' ? 'mainnet' : identity.network === '-3' ? 'testnet' : null;
    if (!network || network !== presaleEngine.network || !identity.accountId || !identity.walletKey)
      return err('BOX_WALLET_REQUIRED','请连接购买秘境的钱包',403);
    const owner = {network, accountId:String(identity.accountId), walletKey:identity.walletKey};
    // Read or redeem a previously verified entitlement only. Never trust a client payment, inviter or card list.
    const db=presaleEngine.repo.db;
    const hasPeriods=env.A9_REALM_EDITION==='f40'&&db&&await db.prepare(protectedProbe).first();
    const periods=hasPeriods&&cardPeriod(db,{network,now:()=>nowSec,
      identify:async()=>({owner:owner.accountId,wallet:owner.walletKey.toLowerCase()})});
    if (!openBoxes) {
      const boxes=await listVault(presaleEngine.repo,owner);
      if(!periods)return ok({boxes});
      try{
        const [cardOrders,cardInvites]=await Promise.all([periods.list(owner),periods.invitations(owner)]);
        return ok({boxes,cardOrders,cardInvites});
      }catch{return ok({boxes,periodReview:true})}
    }
    if (Object.hasOwn(body??{},'periodOrder')) {
      if(!periods||env.A9_PUBLIC_READ_ONLY==='1'||typeof body.periodOrder!=='string'||!Number.isInteger(body.number)||
        Object.keys(body).some(k=>!['walletAddress','periodOrder','number'].includes(k)))
        return err('INVALID_BOX_SELECTION','请重新核对纯卡秘境',400);
      try{
        const grants=await periods.open(owner,body.periodOrder,body.number);
        return ok({id:body.periodOrder,number:body.number,kind:'CARDS_ONLY',
          cards:grants.filter(g=>g.channel==='PERIOD_BUYER').map(g=>g.tier)});
      }catch{return err('PERIOD_REVIEW','请刷新金库核对原记录',409)}
    }
    if (!body || Object.keys(body).some(k=>!['walletAddress','items'].includes(k)))
      return err('INVALID_BOX_SELECTION','请重新选择秘境',400);
    return ok(await openVault(presaleEngine, owner, body.items, extractHeader(headers,'x-idempotency-key'), nowSec));
  }

  const direct = pathname === '/api/presale/direct-intent';
  if (method === 'POST' && (direct || pathname === '/api/presale/intent')) {
    // 'recover' is an explicit drain mode. '0', missing and unknown values still
    // close this endpoint. Use the dispatcher's exact authenticated lookup path.
    const lookup = direct && ctx.directRecovery === true
      && Object.hasOwn(body ?? {}, 'recoverOnly') && body.recoverOnly === true;
    const drain = lookup && env.A9_DIRECT_V1 === 'recover';
    if (direct && ((!drain && env.A9_DIRECT_V1 !== '1') || env.A9_NETWORK !== 'mainnet' || env.A9_PROTOCOL_VERSION !== 'v17.5'))
      return err('CHECKOUT_CHANNEL_CLOSED', 'Direct checkout disabled', 403);
    if (!presaleEngine) return err('PRESALE_DISABLED', 'presale hot wallet not configured', 503);
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    const skuId = body?.skuId ? String(body.skuId).trim() : null;
    const openMode = body?.openMode ? String(body.openMode).trim().toUpperCase() : undefined;
    const quantity = body?.quantity;
    if (quantity !== undefined && (!Number.isInteger(quantity) || quantity < 1 || quantity > 10 || !skuId))
      return err('INVALID_BOX_QUANTITY','每单可选同档 1–10 个',400);
    const amount = body?.tonAmount ?? body?.gramAmount;
    // A catalog switch can retire the original bronze SKU while its order is still in flight.
    // Only the authenticated lookup may read it, through the same terminal path as drain mode.
    const retiredBronzeLookup = bronzeLaunchOnly && lookup && !Object.hasOwn(activeCatalog, skuId)
      && Object.hasOwn(ALL_CHEST_CATALOG, skuId) && ALL_CHEST_CATALOG[skuId].tier === 'bronze';
    if (bronzeLaunchOnly) {
      if ((openMode || 'INSTANT') !== 'INSTANT') {
        return err('OPEN_MODE_NOT_OPEN', '青铜首发仅支持 INSTANT 模式', 403);
      }
      if (!skuId || (skuId !== launchSkuId && !retiredBronzeLookup)) {
        return err('SKU_NOT_OPEN', `青铜首发仅开放 ${launchSkuId}`, 403);
      }
    }
    if (!skuId && (amount === undefined || amount === null || amount === '')) {
      return err('SKU_REQUIRED', 'skuId is required', 400);
    }
    const idempotencyKey = extractHeader(headers, 'x-idempotency-key') || null;
    if (direct && (identity.purpose !== 'cookie' || !identity.sessionHash || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey || '') || !skuId || openMode !== 'INSTANT' ||
        (Object.hasOwn(body,'recoverOnly') && body.recoverOnly!==true) ||
        Object.keys(body).some(k=>!['walletAddress','skuId','openMode','referrerId','recoverOnly','quantity','poolRevision'].includes(k))))
      return err('INVALID_DIRECT_INTENT','Invalid purchase attempt',400);
    const ref = await resolveReferrer(body?.referrerId, identity.network);
    const previousRef = socialStore ? await resolveReferrer(await socialStore.getReferrer(walletAddress), identity.network) : null;
    const existing = await presaleEngine.getIdempotentOrder(walletAddress, {
      direct, idempotencyKey, skuId, amount, openMode, quantity, accountId:identity.accountId,
      referrerId: socialStore ? (previousRef || ref) : null,
      implicitReferral: !String(body?.referrerId ?? '').trim(),
    });
    // A lookup is terminal even on a miss. Never return a payment capability
    // or enter admission if the repository does not return a matching V3 replay.
    if (drain || retiredBronzeLookup) {
      if (!existing || identity.network !== '-239' || existing.network !== 'mainnet'
          || addressKey(existing.walletAddress) !== identity.walletKey || existing.skuId !== skuId
          || existing.openMode !== 'INSTANT' || existing.checkoutQuoteVersion !== 3
          || existing.paymentAction !== 'RECOVER' || existing.paymentAvailable !== false
          || Object.hasOwn(existing, 'startProof')) {
        return err('ORDER_NOT_FOUND', 'Original order unavailable', 404);
      }
      // Only the identity, tracking snapshot and final-state evidence needed by
      // the direct Web client. The authenticated delivery GET supplies the receipt.
      const fields = ['orderId', 'network', 'walletAddress', 'skuId', 'openMode', 'status',
        'checkoutQuoteVersion', 'paymentAction', 'paymentAvailable', 'directClosed',
        'payTo', 'payTonNano', 'totalA9Raw', 'expiresAt'];
      if (existing.quantity) fields.push('quantity','sealedCount','openedCount');
      return ok(Object.fromEntries(fields.map(key => [key, existing[key]])));
    }
    if (existing) return ok(existing);
    if (ctx.directRecovery || (direct && body.recoverOnly === true)) {
      return err('ORDER_NOT_FOUND','Original order unavailable',404);
    }
    if(env.A9_BUSINESS_VERSION==='S53-v1' && (quantity===undefined || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey||'')))
      return err('BOX_REQUEST_REQUIRED','请选择数量并保留原订单编号',400);
    let inventorySnapshot = null;
    if (presaleEngine.open) {
      const matchedSku = resolveRequestedChestSku(skuId, amount);
      const reqA9Raw = matchedSku
        ? (BigInt(matchedSku.baseA9Raw) + BigInt(matchedSku.maxBoostA9Raw || '0')) * BigInt(quantity ?? 1)
        : BigInt(env.A9_PRESALE_MIN_A9_RAW || '2500000000000');
      const minGramNano = BigInt(env.A9_HOT_WALLET_MIN_GRAM_NANO || '100000000');
      const hb = await checkRunnerHeartbeatGate(['presale', 'payout_daemon', 'daemon'], env, runnerHeartbeatReader, nowSec, {
        flow: 'presale',
        blindBox: Boolean(matchedSku?.blindRewards), prism:matchedSku?.skuId===SINGULARITY_SKU, realms:hasRewardIds(matchedSku?.skuId), finite:POOL_SKUS.includes(matchedSku?.skuId), v11:REALM_S53_SKUS.includes(matchedSku?.skuId), vault: quantity !== undefined,
        requiredA9Raw: reqA9Raw,
        minGramNano,
      });
      if (!hb.ok) return err(hb.code || 'PAYOUT_RUNNER_OFFLINE', sanitizePublicErrorMessage(hb.code || 'PAYOUT_RUNNER_OFFLINE', hb.reason), 503);
      if (hb.inventory && hb.inventory.presale && Number(hb.inventory.presale.fetchedAt || 0) > 0) {
        inventorySnapshot = hb.inventory;
      }
    }
    if (socialStore && ref) await socialStore.bindReferral(walletAddress, ref, nowSec);
    const effectiveRef = socialStore ? await resolveReferrer(await socialStore.getReferrer(walletAddress), identity.network) : null;
    return ok(await presaleEngine.createOrderIntent(walletAddress, amount ?? null, nowSec, { referrerId: effectiveRef, tgUserId: identity.accountId, skuId, openMode, quantity, poolRevision:body?.poolRevision, inventorySnapshot, idempotencyKey, direct, directSession: identity.sessionHash, guardOrdinary: !direct && protectOrdinary(env) }));
  }

  // 自助取消本人未付款订单（需钱包会话）；已入账或已过期订单拒绝。
  const cancelMatch = method === 'POST' && pathname.match(/^\/api\/presale\/orders\/([a-f0-9]{32})\/cancel$/i);
  if (cancelMatch) {
    if (!presaleEngine) return err('PRESALE_DISABLED', 'presale hot wallet not configured', 503);
    const { walletAddress, identity } = await walletAccount(body?.walletAddress || null);
    try {
      return ok(await presaleEngine.cancelUnpaidOrder(walletAddress, cancelMatch[1].toLowerCase(), nowSec, { live: true, ...vaultOwner(identity) }));
    } catch (e) {
      if (e?.code === 'ORDER_NOT_FOUND') return err(e.code, 'order not found', 404);
      if (e?.code === 'ORDER_NOT_CANCELLABLE') return err(e.code, '当前无法撤单，请刷新核对原订单，勿重复付款', 409);
      throw e;
    }
  }

  function vaultOwner(identity) {
    const network = identity.network === '-239' ? 'mainnet' : identity.network === '-3' ? 'testnet' : null;
    return { accountId:identity.accountId ?? null, network };
  }

  function controls(identity) {
    const policy = checkoutPolicy(env);
    const web = ctx.browserOrigin === 'https://a9.lat' && identity.purpose === 'cookie' && policy.web;
    const mini = ctx.browserOrigin === 'https://app.a9.lat' && identity.purpose === 'bearer' &&
      identity.telegramUserId && policy.mini;
    return { ...vaultOwner(identity), walletKey: identity.walletKey, nowSec, bronzeOnly: bronzeLaunchOnly,
      allowCancel: env.A9_PUBLIC_READ_ONLY !== '1',
      allowPay: Boolean((web || mini) && identity.network === '-239' &&
        env.A9_PRESALE_OPEN === '1' && pilotAllows(env, identity.accountId)) };
  }

  // One indexed lookup, including the persisted buyer job and MINTED drop plan.
  // Authentication precedes lookup. A foreign id and an absent id are indistinguishable.
  const delivery = method === 'GET' && pathname.match(/^\/api\/presale\/delivery\/([a-f0-9]{32})$/);
  if (delivery) {
    const { identity } = await walletAccount();
    if (!presaleEngine) return err('PRESALE_DISABLED', 'presale hot wallet not configured', 503);
    const order = await presaleEngine.getOrder(delivery[1], {
      ...vaultOwner(identity), ...(query?.actions === '1' ? controls(identity) : {}),
    });
    const network = identity.network === '-239' ? 'mainnet' : identity.network === '-3' ? 'testnet' : null;
    if (!network || !order || order.network !== network || order.orderId !== delivery[1]
        || addressKey(order.walletAddress) !== identity.walletKey) {
      return err('ORDER_NOT_FOUND', 'order not found', 404);
    }
    const fields = ['orderId','walletAddress','network','status','skuId','openMode','memo','payTo',
      'paymentAvailable','expiresAt','quoteState','checkoutQuoteVersion','tonNano','payTonNano',
      'deliveryFeeNano','refundPolicyVersion','refundFeeNano','userFaultFeeNano','refundTonNano',
      'chestRewardVersion','baseA9Raw','bonusA9Raw','totalA9Raw','cardQuotaA9Raw','inboundTxHash',
      'payoutTxHash','cardDeliveryStatus','issuedCards'];
    if (order.quantity) fields.push('quantity','sealedCount','openedCount','bonusRolled');
    if (Object.hasOwn(order, 'blindReward')) fields.push('blindReward', 'bonusRolled');
    const receipt=Object.fromEntries(fields.map(key => [key, order[key]]));
    if (order.checkoutQuoteVersion === 3) receipt.directClosed = await isDirectClosed(order, presaleEngine.repo);
    // The pre-review order read doubles as the intermediate session check.
    // Leave tracking, final receipt reads, Mini and older orders unchanged.
    if (query?.directCheck && query.review === undefined && order.checkoutQuoteVersion === 3 &&
        order.status === 'PENDING_PAYMENT' && !receipt.directClosed) {
      const tag = await ctx.directCheckTag(identity, auth.transport);
      if (tag) receipt.directSessionCheck = tag;
    }
    if (query?.review==='1' && order.checkoutQuoteVersion===3 && order.status==='PENDING_PAYMENT') {
      const currentPayee=presaleEngine.saleWalletAddress || presaleEngine.hotWalletAddress;
      const payee=parseTonAddress(currentPayee);
      receipt.reviewBound = payee?.workchain===0 && !payee.testOnly &&
        normalizeTonAddress(currentPayee)===normalizeTonAddress(order.payTo) &&
        order.quoteState==='LOCKED' && env.A9_DIRECT_V1==='1' && env.A9_WEB_CHECKOUT_APPROVED==='1'
        && env.A9_PRESALE_OPEN==='1' && pilotAllows(env,identity.accountId)
        && await presaleEngine.repo.directReviewBound(order.orderId,identity);
    }
    return ok(receipt);
  }

  const poMatch = method === 'GET' && pathname.match(/^\/api\/presale\/orders\/(.+)$/);
  if (poMatch) {
    if (!presaleEngine) return err('PRESALE_DISABLED', 'presale hot wallet not configured', 503);
    const { walletAddress, identity } = await walletAccount(safeDecodeParam(poMatch[1], 'wallet'));
    return ok(await presaleEngine.listOrders(walletAddress, controls(identity)));
  }

  if (method === 'GET' && pathname === '/api/chests/me') {
    if (!chestEngine) return err('CHEST_DISABLED', 'chest engine not configured', 503);
    const id = await auth.wallet();
    const { walletAddress } = id;
    let completedShopOrders, lists;
    if (walletAddress && env.A9_PUBLIC_READ_ONLY !== '1' && typeof presaleEngine?.ensureShopBoostChests === 'function') {
      const snapshot = await chestEngine.readChestSnapshot?.(id.accountId, walletAddress, presaleEngine, { groupInstant: true });
      if (snapshot) ({ completedShopOrders, lists } = snapshot);
      else completedShopOrders = await presaleEngine.listChestOrdersWithoutRecovery?.(walletAddress);
      if (!completedShopOrders) {
        try { await presaleEngine.ensureShopBoostChests(walletAddress, nowSec); }
        catch { /* Retry idempotent recovery on the next request. */ }
      }
    }
    lists ??= await chestEngine.listUserChests(id.accountId);
    if (!completedShopOrders && walletAddress && typeof presaleEngine?.listOrders === 'function') {
      try {
        completedShopOrders = typeof presaleEngine.listChestHoldingOrders === 'function'
          ? await presaleEngine.listChestHoldingOrders(walletAddress)
          : await presaleEngine.listOrders(walletAddress);
      } catch { /* Keep available chests if order history is unreadable. */ }
    }
    const chestHoldings = summarizeUserChestHoldings({
      freeChests: lists.freeChests,
      shopChests: lists.shopChests,
      completedShopOrders,
    });
    return ok({
      catalog: Object.values(activeCatalog),
      freeTiers: questCardEngine ? FREE_CHEST_CHAIN.map((tier) => ({ ...tier, rewardCards: FREE_CHEST_CARD_REWARDS[tier.tier] })) : FREE_CHEST_CHAIN,
      ...lists,
      freeChests: questCardEngine ? lists.freeChests.map((chest) => ({ ...chest, rewardCards: FREE_CHEST_CARD_REWARDS[chest.tier] })) : lists.freeChests,
      chestHoldings,
    });
  }

  if (method === 'POST' && pathname === '/api/chests/starter') {
    if (!chestEngine) return err('CHEST_DISABLED', 'chest engine not configured', 503);
    const id = await auth.wallet();
    if (!pilotAllows(env, id.accountId)) return pilotDenied();
    return await runWithIdempotency({
      scope: 'POST:/api/chests/starter',
      userId: id.accountId,
      headers,
      payload: body || {},
      nowSec,
      run: async () => ok(
        await chestEngine.claimStarterBronzeChests(
          { userId: id.accountId, walletAddress: id?.walletAddress || null },
          nowSec,
        ),
      ),
    });
  }

  if (method === 'POST' && pathname === '/api/chests/open-all') {
    if (!chestEngine) return err('CHEST_DISABLED', 'chest engine not configured', 503);
    if (env.A9_CHEST_OPEN_ENABLED !== '1') {
      return err('CHEST_OPEN_DISABLED', '当前真实模式处于只读验收阶段，宝箱开箱入账暂未开放', 403);
    }
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    return ok(
      await chestEngine.openAllChests(
        {
          userId: identity.accountId,
          walletAddress,
          tier: body?.tier ? String(body.tier).trim().toLowerCase() : null,
          promoEngine,
          budgetLedger,
        },
        nowSec,
      ),
    );
  }

  const chestAssistMatch = method === 'POST' && pathname.match(/^\/api\/chests\/([^/]+)\/assist$/);
  if (chestAssistMatch) {
    if (!chestEngine) return err('CHEST_DISABLED', 'chest engine not configured', 503);
    const chestId = safeDecodeParam(chestAssistMatch[1], 'chestId');
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    if (!pilotAllows(env, identity.accountId)) return pilotDenied();
    if (!walletStateResolver) {
      return err('WALLET_STATE_UNAVAILABLE', '链上钱包状态核验服务未配置', 503);
    }
    let walletState;
    try {
      walletState = await walletStateResolver(walletAddress);
    } catch (e) {
      return err('WALLET_STATE_UNAVAILABLE', `无法核验钱包链上状态：${e?.message || 'RPC error'}`, 503);
    }
    // TonCenterClient.fetchWalletAccountState 返回 { state: 'active' | 'uninitialized' | 'frozen', codeBoc }
    const walletActive = walletState?.state === 'active';
    const assistRes = await chestEngine.assistChest(
      {
        chestId,
        helperUserId: identity.accountId,
        helperWalletAddress: walletAddress,
        walletActive,
      },
      nowSec,
    );
    if (broadcaster && typeof broadcaster.notifyChestAssistProgress === 'function' && assistRes?.chest) {
      try {
        await broadcaster.notifyChestAssistProgress({ chest: assistRes.chest, paidBoost: false, addedAssists: 1, nowSec });
      } catch (_) {
        // 提醒推送失败不影响助力成功返回
      }
    }
    return ok(assistRes);
  }

  const chestOpenMatch = method === 'POST' && pathname.match(/^\/api\/chests\/([^/]+)\/open$/);
  if (chestOpenMatch) {
    if (!chestEngine) return err('CHEST_DISABLED', 'chest engine not configured', 503);
    // 独立开箱入账门禁：必须显式设置 A9_CHEST_OPEN_ENABLED=1（与 A9_PRESALE_OPEN 购箱开关完全解耦）
    if (env.A9_CHEST_OPEN_ENABLED !== '1') {
      return err('CHEST_OPEN_DISABLED', '当前真实模式处于只读验收阶段，宝箱开箱入账暂未开放', 403);
    }
    const chestId = safeDecodeParam(chestOpenMatch[1], 'chestId');
    const tgId = await auth.wallet();
    if (!pilotAllows(env, tgId.accountId)) return pilotDenied();
    const targetChest = typeof chestEngine.getChest === 'function' ? await chestEngine.getChest(chestId) : null;
    if (targetChest && targetChest.source === 'WARMUP_ROUND') {
      const binding = tgId;
      const warmupConfig = (socialStore && typeof socialStore.getWarmupRoundConfig === 'function' && targetChest.roundId)
        ? await socialStore.getWarmupRoundConfig(targetChest.roundId).catch(() => null)
        : null;
      return ok(
        await chestEngine.openChest(
          {
            chestId,
            userId: tgId.accountId,
            walletAddress: binding?.walletAddress || null,
            promoEngine,
            predictionEngine,
            budgetLedger,
            questCardEngine,
            warmupConfig,
          },
          nowSec,
        ),
      );
    }
    const { identity, walletAddress } = await walletAccount(body?.walletAddress || null);
    let teamVolumeNano = 0n;
    let teamTgMemberCount = 0;
    if (socialStore && presaleEngine) {
      const selfKey = addressKey(walletAddress);
      const wallets = new Set([walletAddress]);
      const directRefKeys = new Set([selfKey]);
      const minCreatedAtByWallet = new Map();
      if (typeof socialStore.listDirectReferees === 'function') {
        const refs = await socialStore.listDirectReferees([identity.accountId, walletAddress]);
        for (const r of refs) {
          wallets.add(r);
          directRefKeys.add(addressKey(r));
          if (/^\d{1,20}$/.test(String(r)) && identityStore) {
            const refWallet = typeof identityStore.getCurrentWalletAddress === 'function'
              ? await identityStore.getCurrentWalletAddress(String(r))
              : (await identityStore.getBinding?.(String(r), nowSec))?.walletAddress;
            if (refWallet) {
              wallets.add(refWallet);
              directRefKeys.add(addressKey(refWallet));
            }
          }
        }
      }
      // M-1: 严格隔离免费箱战队业绩归属——仅队长可计入战队 TG 群人数与成员入队后成交额；普通成员仅计本人与直推
      const myTeam = await socialStore.getTeamByWallet(walletAddress);
      const isCaptain = Boolean(myTeam && addressKey(myTeam.captainWallet) === selfKey);
      if (isCaptain) {
        if (myTeam.bindStatus === 'bound') teamTgMemberCount = Number(myTeam.tgMemberCount || 0);
        if (typeof socialStore.listTeamMembersWithJoinTime === 'function') {
          const members = await socialStore.listTeamMembersWithJoinTime(myTeam.teamId);
          for (const m of members) {
            if (!m?.walletAddress) continue;
            wallets.add(m.walletAddress);
            const mk = addressKey(m.walletAddress);
            if (!directRefKeys.has(mk)) {
              minCreatedAtByWallet.set(mk, Number(m.joinedAt || 0));
            }
          }
        } else if (typeof socialStore.listTeamMemberWallets === 'function') {
          const members = await socialStore.listTeamMemberWallets(myTeam.teamId);
          for (const m of members) wallets.add(m);
        }
      }
      if (typeof presaleEngine.sumCompletedVolumeNano === 'function') {
        teamVolumeNano = await presaleEngine.sumCompletedVolumeNano([...wallets], { minCreatedAtByWallet });
      }
    }
    return ok(
      await chestEngine.openChest(
        {
          chestId,
          userId: identity.accountId,
          walletAddress,
          teamVolumeNano,
          teamTgMemberCount,
          promoEngine,
          predictionEngine,
          budgetLedger,
          questCardEngine,
        },
        nowSec,
      ),
    );
  }

  if (method === 'GET' && pathname === '/api/chests/crit-feed') {
    if (!chestEngine) return err('CHEST_DISABLED', 'chest engine not configured', 503);
    const list = typeof chestEngine.listRecentCritFeed === 'function'
      ? await chestEngine.listRecentCritFeed({ limit: Number(query.limit) || 12 })
      : [];
    return ok({ items: list });
  }

  const chestGetMatch = method === 'GET' && pathname.match(/^\/api\/chests\/([^/]+)$/);
  if (chestGetMatch) {
    if (!chestEngine) return err('CHEST_DISABLED', 'chest engine not configured', 503);
    const chest = await chestEngine.getChest(safeDecodeParam(chestGetMatch[1], 'chestId'));
    if (!chest) return err('CHEST_NOT_FOUND', 'chest not found', 404);
    return ok(sanitizePublicChest(chest));
  }

  return null;
}
