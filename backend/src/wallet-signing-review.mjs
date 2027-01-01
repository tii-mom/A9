import { blindBoxRunnerSql, protectOrdinary, ordinaryCheckoutConflict } from './ordinary-checkout-guard.mjs';
import {formatTonAddress} from './vendor/ton-address.js';
import { directManifest, directSchemaCheck } from './v175/realm-revision.mjs';
import { normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { liveFundsAllows } from './live-funds.mjs';
import { ALL_CHEST_CATALOG as CHEST_MALL_CATALOG, CHEST_REFUND_GAS_NANO } from './chest-engine.mjs';
import { readCheckoutQuote } from './presale-checkout-quote.mjs';
import { BLIND_CHEST_VERSION } from './paid-chest-rewards.mjs';
import { pinnedWalletAddress, pinnedTicketAddress } from './v175/address.mjs';
import { V175_CODE } from './v175/constants.mjs';
import { decodeTicket } from './v174-ticket.mjs';
import { evaluateV174TicketView } from './v174-chain-reader.mjs';
import {
  buildA9FusionFeeTx, buildDualA9MarketTransferTx, buildV15StakeTx,
  buildV15ClaimTx, buildV175ClaimTx, buildV17EarlyExitTx, buildV15PresaleTx,
} from './vendor/v15-tx.js';

function basechain(value, network) {
  if (typeof value !== 'string' || value !== value.trim()) return null;
  const addr = parseTonAddress(value);
  if (addr?.workchain !== 0 || (network === 'mainnet' && addr.testOnly)) return null;
  return normalizeTonAddress(value);
}

function assertMessages(input, expected, network, exactAddress = false) {
  if (input.messages.length !== expected.messages.length || expected.messages.some((canonical, index) => {
    const message = input.messages[index];
    return !message || Object.keys(message).some(key => !['address', 'amount', 'payload'].includes(key))
      || !basechain(message.address, network)
      || (exactAddress ? message.address !== canonical.address
        : normalizeTonAddress(message.address) !== normalizeTonAddress(canonical.address))
      || message.amount !== canonical.amount || message.payload !== canonical.payload;
  })) throw new Error('SIGNING_TRANSACTION_MISMATCH');
}

async function digestInput(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(input)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function reviewPresale({ db, env, wallet, body, nowSec, network, input }) {
  const approved = (wallet.purpose === 'cookie' && env.A9_WEB_CHECKOUT_APPROVED === '1')
    || (wallet.purpose === 'bearer' && env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED === '1');
  if (env.A9_NETWORK !== 'mainnet' || env.A9_PROTOCOL_VERSION !== 'v17.5' ||
      env.A9_PRESALE_OPEN !== '1' || !approved) throw new Error('SIGNING_ACTION_DISABLED');
  const ref = body.refId;
  if (typeof ref !== 'string' || !/^[0-9a-f]{32}$/.test(ref) || body.queryId !== '0' ||
      Object.keys(body).some(k => !['action','refId','transaction','queryId','startProof'].includes(k))) throw new Error('INVALID_SIGNING_REQUEST');
  const owner = basechain(wallet.walletAddress, network);
  const hot = basechain(env.A9_PRESALE_HOT_WALLET_ADDRESS, network);
  const master = basechain(env.A9_JETTON_MASTER_ADDRESS, network);
  // New orders are quoted to teamWallet (sale wallet); presaleHotWallet is only
  // the legacy snapshot payTo and the refund/fulfilment gas wallet. An explicit
  // sale-wallet override that drifts from teamWallet is a config error.
  const rawSale = String(env.A9_PRESALE_SALE_WALLET_ADDRESS || '').trim();
  const rawTeam = String(env.A9_TEAM_WALLET_ADDRESS || '').trim();
  const sale = basechain(rawSale || rawTeam, network);
  if (rawSale && rawTeam && basechain(rawSale, network) !== basechain(rawTeam, network)) {
    throw new Error('SIGNING_STATE_UNAVAILABLE');
  }
  if (!owner || !hot || !master || new Set([owner, hot, master]).size !== 3 ||
      (sale && (sale === owner || sale === master)) ||
      wallet.network !== '-239' || wallet.walletKey !== owner || wallet.accountId !== owner ||
      !['cookie','bearer'].includes(wallet.purpose)) throw new Error('SIGNING_STATE_UNAVAILABLE');

  const row = await db.prepare('SELECT * FROM presale_orders WHERE order_id = ? AND wallet_key = ?').bind(ref, owner).first();
  if (row?.direct_entry === 1) {
    if (!wallet.sessionHash || wallet.sessionHash !== row.direct_session || wallet.purpose !== 'cookie' || env.A9_DIRECT_V1 !== '1' ||
        typeof body.startProof !== 'string' || !/^[a-f0-9]{64}$/.test(body.startProof))
      throw new Error('SIGNING_INTENT_INVALID');
    const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body.startProof));
    if (Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('') !== row.direct_proof)
      throw new Error('SIGNING_INTENT_INVALID');
  } else if (Object.hasOwn(body,'startProof')) throw new Error('INVALID_SIGNING_REQUEST');
  if (!row || row.status !== 'PENDING_PAYMENT' || row.inbound_tx_hash !== null || row.payout_tx_hash !== null ||
      row.wallet_key !== owner || basechain(row.wallet_address, network) !== owner ||
      row.memo !== 'buy:' + ref || row.open_mode !== 'INSTANT' || row.refund_ton_nano !== '0' ||
      !Number.isSafeInteger(row.created_at) || row.created_at <= 0 || row.created_at > nowSec ||
      !Object.hasOwn(CHEST_MALL_CATALOG, row.sku_id) ||
      (env.A9_BRONZE_LAUNCH_ONLY === '1' && CHEST_MALL_CATALOG[row.sku_id].tier !== 'bronze')) throw new Error('SIGNING_INTENT_INVALID');
  if (!Number.isSafeInteger(row.expires_at) || row.expires_at > 0xffffffff || row.expires_at <= nowSec + 30 ||
      input.validUntil > row.expires_at - 30) throw new Error('SIGNING_INTENT_EXPIRED');

  const quote = readCheckoutQuote({
    orderId: ref, walletKey: owner, skuId: row.sku_id, openMode: row.open_mode, a9AmountRaw: row.a9_amount_raw,
    memo: row.memo, createdAt: row.created_at, expiresAt: row.expires_at, tonNano: row.ton_nano,
    checkoutQuoteJson: row.checkout_quote_json,
  });
  const sku = CHEST_MALL_CATALOG[row.sku_id];
  const quotePayTo = quote ? basechain(quote.payTo, network) : null;
  // Only a quantity-bearing blind quote can authorize a vault purchase.
  // Recompute from the catalog even when the order and quote agree.
  const vault = quote && Object.hasOwn(quote, 'quantity');
  if (vault && (row.tg_user_id !== wallet.accountId || sku.chestRewardVersion !== BLIND_CHEST_VERSION ||
      !Number.isInteger(quote.quantity) || quote.quantity < 1 || quote.quantity > 10 ||
      quote.maxBoostA9Raw !== String(BigInt(sku.maxBoostA9Raw) * BigInt(quote.quantity)))) {
    throw new Error('SIGNING_INTENT_INVALID');
  }
  const units = vault ? BigInt(quote.quantity) : 1n;
  const principal = BigInt(sku.priceNano) * units;
  // Accept only the immutable snapshot recipient: current sale wallet (teamWallet)
  // for new orders, or presaleHotWallet for old orders quoted before the switch.
  // This path never creates or re-quotes an order; it only prepares payment for an
  // existing PENDING_PAYMENT order.
  if (!quote || quote.version !== (row.direct_entry === 1 ? 3 : 2) || quote.chestRewardVersion !== sku.chestRewardVersion ||
      quote.expiresAt !== row.expires_at || quote.network !== network ||
      !quotePayTo || (row.direct_entry===1 && quotePayTo!==(sale || hot)) ||
      (quotePayTo !== hot && (!sale || quotePayTo !== sale)) ||
      basechain(quote.jettonMasterAddress, network) !== master ||
      quote.principalNano !== String(principal) || quote.baseA9Raw !== String(BigInt(sku.baseA9Raw) * units) ||
      quote.payTonNano !== String(principal + BigInt(sku.deliveryFeeNano)) ||
      quote.deliveryFeeNano !== sku.deliveryFeeNano || quote.refundFeeNano !== CHEST_REFUND_GAS_NANO ||
      quote.deliveryFeeNano !== (env.A9_PRESALE_DELIVERY_FEE_NANO || sku.deliveryFeeNano) ||
      quote.refundFeeNano !== (env.A9_PRESALE_REFUND_FEE_NANO || CHEST_REFUND_GAS_NANO) ||
      quote.userFaultFeeNano !== (env.A9_PRESALE_USER_FAULT_FEE_NANO || null)) throw new Error('SIGNING_INTENT_INVALID');
  // V3 stores the raw identity. TonConnect requires an exact, non-bounceable
  // friendly recipient on the wire. Build it independently before authorization.
  const payTo = row.direct_entry === 1 ? formatTonAddress(quotePayTo) : quote.payTo;
  const expected = buildV15PresaleTx({ payTo, tonNano: quote.payTonNano, memo: quote.memo,
    expiresAt: quote.expiresAt, nowSec, network });
  assertMessages(input, expected, network, true);

  // One durable preparation per order, including across tabs and retries.
  // Recheck all payment data and any newly observed receipt inside the same D1 statement.
  const intentId = 'web17-pay:' + ref;
  const hash = await digestInput(input);
  const direct = row.direct_entry === 1;
  const blindRunner = blindBoxRunnerSql(row.sku_id, {
    network, vault, required: direct || protectOrdinary(env) || env.A9_REQUIRE_RUNNER_HEARTBEAT === '1',
  });
  const conflict = !direct && protectOrdinary(env) ? await ordinaryCheckoutConflict(db, {
    walletKey: owner, skuId: row.sku_id, openMode: row.open_mode, reviewOrderId: ref,
  }) : null;
  const statement = db.prepare(`INSERT INTO wallet_payment_intents
    (intent_id, wallet_key, network, action, target_address, amount, payload_hash, expires_at, created_at, status${direct?', direct_proof':''})
    SELECT ?, ?, ?, 'presale', ?, ?, ?, ?, ?, 'VERIFIED'${direct?', ?':''}
    FROM presale_orders o
    WHERE order_id=? AND wallet_key=? AND wallet_address=? AND sku_id=? AND open_mode='INSTANT'
      AND ton_nano=? AND a9_amount_raw=? AND memo=? AND created_at=? AND expires_at=? AND checkout_quote_json=?
      ${vault ? 'AND o.tg_user_id=o.wallet_key' : ''}
      AND status='PENDING_PAYMENT' AND inbound_tx_hash IS NULL AND payout_tx_hash IS NULL AND refund_ton_nano='0'
      AND ? > unixepoch('now') AND expires_at > unixepoch('now') + 30
      AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE order_id=o.order_id)
      AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo)
      ${conflict ? `AND NOT EXISTS (${conflict.sql})` : ''}
      ${blindRunner ? `AND EXISTS (${blindRunner})` : ''}
      ${direct ? `AND direct_session=? AND EXISTS(SELECT 1 FROM direct_active_orders WHERE order_id=o.order_id) AND EXISTS(SELECT 1 FROM direct_runner_ready
          WHERE sale=json_extract(o.checkout_quote_json,'$.payTo') AND master=json_extract(o.checkout_quote_json,'$.jettonMasterAddress')) AND ${directSchemaCheck}
        AND NOT EXISTS (SELECT 1 FROM direct_authorizations WHERE order_id=o.order_id)` : ''}
    ON CONFLICT(intent_id) DO NOTHING ${direct ? 'RETURNING intent_id' : ''}`)
    .bind(intentId, owner, wallet.network, quotePayTo, quote.payTonNano, hash, input.validUntil, nowSec,
      ...(direct?[row.direct_proof]:[]), ref, owner, row.wallet_address, row.sku_id, row.ton_nano, row.a9_amount_raw, row.memo, row.created_at,
      row.expires_at, row.checkout_quote_json, input.validUntil, ...(conflict?.args || []), ...(direct?[wallet.sessionHash,directManifest]:[]));
  // D1 changes can include the durable authorization created by the trigger.
  const saved = direct ? await statement.all() : await statement.run();
  if (direct ? saved.results?.length !== 1 || saved.results[0].intent_id !== intentId
             : Number(saved?.meta?.changes ?? saved?.changes ?? 0) !== 1) throw new Error('SIGNING_ORDER_RECHECK_REQUIRED');
  return { intentId, expiresAt: input.validUntil };
}

function verifiedRound(stateStore, rc, roundId, nowSec) {
  const ps = stateStore?.getProtocolState?.();
  const entry = stateStore?.getRound?.(roundId);
  const round = entry?.round;
  if (!rc || !ps?.dataAvailable || ps.codeVerified !== true || ps.codeHash !== V175_CODE.roundController ||
      ps.protocolVersion !== 'v17.5' || normalizeTonAddress(ps.controller) !== rc ||
      !Number.isSafeInteger(ps.currentRoundId) || ps.currentRoundId < roundId ||
      !Number.isSafeInteger(ps.syncedAt) || ps.syncedAt > nowSec * 1000 + 5000 || nowSec * 1000 - ps.syncedAt > 60000 ||
      !round || entry.roundId !== roundId || entry.protocolVersion !== 'v17.5' || normalizeTonAddress(entry.controller) !== rc ||
      !Number.isSafeInteger(round.pendingDeposits) || round.pendingDeposits < 0 || round.pendingDeposits > 0xffffffff ||
      stateStore.isRoundCountFresh?.(entry) !== true || stateStore.isRoundReadDegraded?.(entry) === true) {
    throw new Error('SIGNING_STATE_UNAVAILABLE');
  }
  return round;
}

async function checkV175Ticket({ ticket, network, owner, rc, round, roundId, stateStore, action, nowSec }) {
  const derived = await pinnedTicketAddress({ rc, owner, roundId });
  if (ticket.protocolVersion !== 'v17.5' || ticket.roundId !== roundId || ticket.owner !== owner || ticket.rc !== rc ||
      basechain(ticket.ticketAddress, network) !== derived || ticket.ticketAddressRaw !== derived ||
      typeof ticket.principalDone !== 'boolean') throw new Error('SIGNING_INTENT_INVALID');
  const tuple = [rc, owner, roundId, ticket.amountRaw, ticket.earlyAmountRaw, ticket.lateAmountRaw,
    ticket.principalDone, ticket.rewardClaimedRaw, ticket.exited, ticket.pending];
  let view;
  try {
    const decoded = decodeTicket(tuple);
    const timing = stateStore.getTiming();
    if (!timing?.stakeDurationSeconds || (action === 'early_exit' &&
        (ticket.principalDone || BigInt(round.earlyStakeRaw) < decoded.earlyAmountRaw ||
         BigInt(round.totalStakeRaw) - BigInt(round.earlyStakeRaw) < decoded.lateAmountRaw))) throw new Error();
    view = evaluateV174TicketView({ protocolVersion: 'v17.5', decoded, tuple, ticketAddress: derived, round, timing,
      nowSec, controller: rc, network });
  } catch { throw new Error('SIGNING_STATE_UNAVAILABLE'); }
  if (action === 'claim' ? (!view.canClaim || round.pendingDeposits !== 0) : !view.canEarlyExit) {
    throw new Error('SIGNING_INTENT_INVALID');
  }
}

function checkStakeWindow(stateStore, roundId, nowSec, validUntil) {
  const round = stateStore?.getRound?.(roundId)?.round;
  const open = Number(round?.stakeOpenAt);
  const close = Number(round?.stakeCloseAt);
  if (!Number.isSafeInteger(roundId) || roundId < 1 || roundId > 0xffffffff ||
      Number(stateStore?.getProtocolState?.()?.currentRoundId) !== roundId ||
      Number(round?.status) !== 1 || !Number.isSafeInteger(open) || open <= 0 ||
      !Number.isSafeInteger(close) || close > 0xffffffff || !Number.isSafeInteger(nowSec) || nowSec < open || nowSec >= close) {
    throw new Error('SIGNING_INTENT_INVALID');
  }
  // The controller must receive the message before close. Keep the same
  // delivery margin as the order check without changing the stored expiry.
  if (validUntil > close - 30) throw new Error('SIGNING_INTENT_EXPIRED');
}

// Reconstruct the messages using server-owned orders and freshly read chain data.
export async function reviewWalletTransaction({ db, env, stateStore, userReader, wallet, body, nowSec }) {
  // The API's channel and availability gates match exact action names.
  // Do not coerce arrays or other client data into an action after those gates.
  if (typeof body?.action !== 'string') throw new Error('INVALID_SIGNING_REQUEST');
  const action = body.action;
  // D-02 defence-in-depth: every NEW-risk signing action (new payment, card purchase/
  // market/fuse/stake) also requires the authoritative live-funds switch, even if a
  // caller reached this function without the central /api new-checkout guard.
  // Existing obligations (claim / early_exit) stay available with the switch off.
  if (['presale', 'card_fuse', 'official_cap', 'card_market', 'stake'].includes(action) && !liveFundsAllows(env)) {
    throw new Error('LIVE_FUNDS_DISABLED');
  }
  const input = body?.transaction;
  const queryText = String(body?.queryId ?? '');
  if (!db || (action !== 'presale' && !userReader)) throw new Error('SIGNING_STATE_UNAVAILABLE');
  if (!/^\d{1,20}$/.test(queryText) || BigInt(queryText) > 0xffffffffffffffffn) throw new Error('INVALID_SIGNING_REQUEST');
  if (!input || !Number.isSafeInteger(nowSec) || nowSec <= 0 || !Number.isSafeInteger(input.validUntil) || input.validUntil <= nowSec || input.validUntil > nowSec + 300
      || !Array.isArray(input.messages) || Object.keys(input).some((key) => !['validUntil', 'messages'].includes(key))) {
    throw new Error('INVALID_SIGNING_REQUEST');
  }
  const queryId = BigInt(queryText);
  const network = String(env.A9_NETWORK || '').toLowerCase();
  if (!['mainnet', 'testnet'].includes(network) || !normalizeTonAddress(wallet.walletAddress)) throw new Error('SIGNING_STATE_UNAVAILABLE');
  if (action === 'presale') return reviewPresale({ db, env, wallet, body, nowSec, network, input });
  const e1 = env.A9_PROTOCOL_VERSION === 'v17.5';
  const owner = basechain(wallet.walletAddress, network);
  const rc = basechain(env.A9_ROUND_CONTROLLER_ADDRESS, network);
  if (e1 && (!owner || owner !== wallet.walletKey || wallet.network !== (network === 'mainnet' ? '-239' : '-3') ||
      typeof body.queryId !== 'string' || queryText !== queryId.toString())) throw new Error('INVALID_SIGNING_REQUEST');
  const refId = String(body?.refId || '');
  let row, expected, businessKey = null, guard = '', guardArgs = [], expiry = nowSec + 300,
    roundId = Number(body?.roundId || 0);
  if (action === 'card_fuse' || action === 'official_cap') {
    const kind = action === 'card_fuse' ? 'FUSE' : 'OFFICIAL_CAP';
    const gate = action === 'card_fuse' ? 'A9_CARD_FUSE_ENABLED' : 'A9_CARD_OFFICIAL_CAP_ENABLED';
    if (env[gate] !== '1') throw new Error('SIGNING_ACTION_DISABLED');
    row = await db.prepare('SELECT * FROM quest_card_paid_intents WHERE intent_id = ? AND user_id = ?').bind(refId, wallet.accountId).first();
    if (!row || row.kind !== kind || row.wallet_key !== wallet.walletKey || row.cancelled_at != null || row.output_card_id != null) throw new Error('SIGNING_INTENT_INVALID');
    expiry = Number(row.expires_at);
    businessKey = { kind, intentId: row.intent_id };
    guard = ` AND EXISTS (SELECT 1 FROM quest_card_paid_intents WHERE intent_id = ? AND user_id = ? AND wallet_key = ?
      AND kind = ? AND amount_raw = ? AND recipient = ? AND memo = ? AND expires_at = ? AND cancelled_at IS NULL AND output_card_id IS NULL)`;
    guardArgs = [refId, wallet.accountId, wallet.walletKey, kind, row.amount_raw, row.recipient, row.memo, expiry];
  } else if (action === 'card_market') {
    if (env.A9_CARD_MARKET_ENABLED !== '1') throw new Error('SIGNING_ACTION_DISABLED');
    row = await db.prepare('SELECT * FROM quest_card_listings WHERE listing_id = ? AND buyer_user_id = ?').bind(refId, wallet.accountId).first();
    if (!row || !normalizeTonAddress(row.team_fee_wallet_address) || row.buyer_wallet_key !== wallet.walletKey || row.status !== 'LOCKED' || Number(row.payment_submitted) !== 0
        || row.reconcile_status !== 'PAYMENT_PREPARED_BOUNDED') throw new Error('SIGNING_INTENT_INVALID');
    expiry = Number(row.lock_until);
    businessKey = { listingId: row.listing_id, orderMemo: row.order_memo };
    guard = ` AND EXISTS (SELECT 1 FROM quest_card_listings WHERE listing_id = ? AND buyer_user_id = ? AND buyer_wallet_key = ?
      AND status = 'LOCKED' AND payment_submitted = 0 AND reconcile_status = 'PAYMENT_PREPARED_BOUNDED'
      AND seller_wallet_address = ? AND seller_net_a9_raw = ? AND team_fee_a9_raw = ? AND team_fee_wallet_address = ? AND order_memo = ? AND lock_until = ?)`;
    guardArgs = [refId, wallet.accountId, wallet.walletKey, row.seller_wallet_address, row.seller_net_a9_raw, row.team_fee_a9_raw, row.team_fee_wallet_address, row.order_memo, expiry];
  } else if (action === 'stake') {
    if (env.A9_CARD_STAKE_ENABLED !== '1') throw new Error('SIGNING_ACTION_DISABLED');
    row = await db.prepare('SELECT * FROM quest_card_stake_intents WHERE intent_id = ? AND user_id = ?').bind(refId, wallet.accountId).first();
    if (!row || row.wallet_key !== wallet.walletKey || row.status !== 'PENDING' || row.signing_prepared_at == null
        || !/^qsi_[a-f0-9]+$/.test(refId) || BigInt(`0x${refId.slice(4)}`) !== queryId) throw new Error('SIGNING_INTENT_INVALID');
    roundId = Number(row.round_id);
    businessKey = { roundId, intentId: row.intent_id };
    if (e1 && (body.roundId !== roundId || row.stake_tx_hash != null || row.card_verified !== 0 ||
        basechain(row.wallet_address, network) !== owner || !/^[1-9]\d{0,19}$/.test(row.total_face_raw) ||
        BigInt(row.total_face_raw) < 100_000_000_000n || BigInt(row.total_face_raw) > 0xffffffffffffffffn)) {
      throw new Error('SIGNING_INTENT_INVALID');
    }
    checkStakeWindow(stateStore, roundId, nowSec, input.validUntil);
    expiry = Number(row.expires_at);
    guard = ` AND EXISTS (SELECT 1 FROM quest_card_stake_intents WHERE intent_id = ? AND user_id = ? AND wallet_key = ?
      AND status = 'PENDING' AND signing_prepared_at IS NOT NULL AND round_id = ? AND total_face_raw = ? AND expires_at = ?
      ${e1 ? 'AND signing_prepared_at = ? AND wallet_address = ? AND stake_tx_hash IS NULL AND card_verified = 0' : ''})`;
    guardArgs = [refId, wallet.accountId, wallet.walletKey, roundId, row.total_face_raw, expiry];
    if (e1) guardArgs.push(row.signing_prepared_at, row.wallet_address);
  } else if (!['claim', 'early_exit'].includes(action)) {
    throw new Error('INVALID_SIGNING_REQUEST');
  }
  if (!Number.isSafeInteger(expiry) || expiry <= nowSec || input.validUntil > expiry - (row ? 30 : 0)) throw new Error('SIGNING_INTENT_EXPIRED');
  if (['claim', 'early_exit'].includes(action) && (!Number.isInteger(roundId) || roundId < 1 || roundId > 0xffffffff)) throw new Error('INVALID_SIGNING_REQUEST');
  if (action === 'claim') {
    if (!(e1 && body.instantDiscount === undefined) && typeof body.instantDiscount !== 'boolean') throw new Error('INVALID_SIGNING_REQUEST');
    if (body.instantDiscount) throw new Error('SIGNING_ACTION_DISABLED');
  }
  const portfolio = await userReader(wallet.walletAddress, { roundIds: roundId ? [roundId] : [], fresh: true });
  if (!portfolio) throw new Error('SIGNING_STATE_UNAVAILABLE');
  const roundAction = ['claim', 'early_exit', 'stake'].includes(action);
  if (e1 && roundAction && (portfolio.protocolVersion !== 'v17.5' || body.roundId !== roundId)) throw new Error('SIGNING_STATE_UNAVAILABLE');
  const round = e1 && roundAction ? verifiedRound(stateStore, rc, roundId, nowSec) : null;
  if (action === 'stake') checkStakeWindow(stateStore, roundId, nowSec, input.validUntil);
  if (['claim', 'early_exit'].includes(action)) {
    if (!portfolio.ticketsAvailable) throw new Error('SIGNING_STATE_UNAVAILABLE');
    const ticket = portfolio.tickets?.find((item) => Number(item.roundId) === roundId);
    if (!ticket?.ticketAddress) throw new Error('SIGNING_INTENT_INVALID');
    if (typeof ticket.pending !== 'boolean' || typeof ticket.exited !== 'boolean') throw new Error('SIGNING_STATE_UNAVAILABLE');
    if (ticket.pending || ticket.exited) throw new Error('SIGNING_INTENT_INVALID');
    businessKey = action === 'claim' && e1
      ? { roundId, ticket: ticket.ticketAddress, claimableTotalRaw: ticket.claimableTotalRaw,
          rewardClaimedRaw: ticket.rewardClaimedRaw }
      : action === 'claim'
        ? { roundId, ticket: ticket.ticketAddress,
            amountRaw: ticket.amountRaw ?? null, principalDone: ticket.principalDone ?? null,
            rewardClaimedRaw: ticket.rewardClaimedRaw ?? null,
            immediateClaimed: ticket.immediateClaimed ?? null, lockedClaimedRaw: ticket.lockedClaimedRaw ?? null }
        : { roundId, ticket: ticket.ticketAddress, amountRaw: ticket.amountRaw, principalDone: ticket.principalDone };
    if (e1) await checkV175Ticket({ ticket, network, owner, rc, round, roundId, stateStore, action, nowSec });
    if (action === 'early_exit') {
      checkStakeWindow(stateStore, roundId, nowSec, input.validUntil);
      expected = buildV17EarlyExitTx(ticket.ticketAddress, queryId, { network, nowSec, stakeCloseAt: round?.stakeCloseAt });
    } else {
      expected = e1 ? buildV175ClaimTx(ticket.ticketAddress, queryId, { network, nowSec })
        : buildV15ClaimTx(ticket.ticketAddress, queryId, { network });
    }
  } else {
    if (!portfolio.balanceAvailable || !normalizeTonAddress(portfolio.jettonWallet)) throw new Error('SIGNING_STATE_UNAVAILABLE');
    const shared = { userJettonWallet: portfolio.jettonWallet, userAddress: wallet.walletAddress, queryId, network, expiresAt: expiry };
    if (action === 'stake') {
      if (e1) {
        const jettonMaster = basechain(env.A9_JETTON_MASTER_ADDRESS, network);
        if (!jettonMaster || !/^(0|[1-9]\d{0,19})$/.test(portfolio.a9BalanceRaw) ||
            BigInt(portfolio.a9BalanceRaw) < BigInt(row.total_face_raw) || [jettonMaster, rc].includes(owner) ||
            basechain(portfolio.jettonWallet, network) !== await pinnedWalletAddress({ owner, jettonMaster })) {
          throw new Error('SIGNING_INTENT_INVALID');
        }
      }
      expected = buildV15StakeTx({ ...shared, roundController: env.A9_ROUND_CONTROLLER_ADDRESS, amountA9Raw: row.total_face_raw,
        roundId, nowSec, stakeCloseAt: round?.stakeCloseAt, protocolVersion: e1 ? 'v17.5' : 'v17' });
    }
    else if (action === 'card_market') expected = buildDualA9MarketTransferTx({ ...shared, sellerAddress: row.seller_wallet_address,
      sellerA9Raw: row.seller_net_a9_raw, teamWallet: row.team_fee_wallet_address, teamFeeA9Raw: row.team_fee_a9_raw, memo: row.order_memo });
    else expected = buildA9FusionFeeTx({ ...shared, teamWallet: row.recipient, fusionFeeA9Raw: row.amount_raw, memo: row.memo });
  }
  assertMessages(input, expected, network);
  const hash = await digestInput(input);
  if (!businessKey) throw new Error('SIGNING_STATE_UNAVAILABLE');
  // Expiry only stops wallet submission; it does not prove an earlier transfer was unpaid.
  // Keep one durable signing token per server-owned business state and never replace it.
  const intentId = 'review:' + action + ':' + await digestInput({ action, businessKey });
  const saved = await db.prepare(`INSERT INTO wallet_payment_intents(intent_id,wallet_key,network,action,target_address,amount,payload_hash,expires_at,created_at,status)
    SELECT ?,?,?,?,?,?,?,?,?,'VERIFIED' WHERE ? > unixepoch('now')${guard}
    ON CONFLICT(intent_id) DO NOTHING`).bind(intentId, wallet.walletKey, wallet.network, action,
      input.messages.map((message) => message.address).join(','), input.messages.map((message) => message.amount).join(','), hash, input.validUntil, nowSec,
      input.validUntil, ...guardArgs).run();
  if (Number(saved?.meta?.changes ?? saved?.changes ?? 0) !== 1) {
    const prior = await db.prepare('SELECT intent_id FROM wallet_payment_intents WHERE intent_id = ?').bind(intentId).first();
    if (!prior) throw new Error('SIGNING_INTENT_INVALID');
    throw new Error('SIGNING_ORDER_RECHECK_REQUIRED');
  }
  return { intentId, expiresAt: input.validUntil };
}
