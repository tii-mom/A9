// R39 front-end compatible order API gateway for the isolated Bronze local lab.
//
// This module is wired to the REAL worker modules (D1PresaleStore/PresaleEngine,
// WalletSessions, verifyTonProof, D1QuestCardEngine through the runtime) but it
// only serves the local lab runtime. It never talks to a real chain, never opens
// production switches and never duplicates the engine state machine.
//
// Response envelope matches the R39 front-end (a9-pulse/testnet-web): every /api
// response is `{ ok: true, data: {...} }` or `{ ok: false, code }` with the
// x-a9-release / x-a9-pair headers, plus x-a9-build on order routes.

import {
  WalletSessions,
  SESSION_COOKIE,
  ATTEMPT_COOKIE,
  authCookie,
  cookieValue,
} from './wallet-sessions.mjs';
import { verifyTonProof } from './auth.mjs';
import { inspectWalletStateInit } from './ton-cell.mjs';
import { addressKey, formatTonAddress, parseTonAddress } from './ton-address.mjs';
import { buildV15PresaleTx, encodeTextCommentBoc } from './vendor/v15-tx.js';
import { readCheckoutQuote } from './presale-checkout-quote.mjs';

// ---------------------------------------------------------------------------
// Pinned identities (must match the front-end and R39).
// ---------------------------------------------------------------------------
export const RELEASE = 'A9-R26-web-1';
export const BUILD_ID = 'R39-admission-v2-integrated-offline';
export const PAIR_ID = 'dfdce00ed99b868adeaff381366c4349d2a78e7afd2dd10bb792ea7f0f10a2e7';
export const PROTOCOL = 'v17.4-c';
export const SERVICE_VERSION = '17.4.0';
export const NETWORK = 'testnet';
export const CHAIN_ID = -3;
export const CHECKOUT_PROTOCOL = 'R39-admission-v1';

export const SHOP_RAW = '0:1d1a9dba897c94c01c10bba4eba20a60f5cdc7cbb69a9542d62d5397a27dcd30';
export const SHOP_FRIENDLY = '0QAdGp26iXyUwBwQu6Trogpg9c3Hy7aalULWLVOXon3NMGFG';
export const SHOP_JETTON_RAW = '0:1d0511be16678c2dc2520c25565070ec4177a3ae8100f0e483af2bcac015edc8';
export const MASTER = '0:27343f0a3c53fec6ba6d1c633de944852bab3788eb67d78b39293436647e4db8';
export const CONTROLLER = '0:1398df47013d23e5645575c3646ebc0be78cb6b396cf6ce66de16bbca50e344b';

export const BRONZE_SKU_ID = 'chest_bronze';
export const BRONZE_SKU = Object.freeze({
  skuId: 'chest_bronze',
  labelZh: '青铜宝箱',
  labelEn: 'Bronze Chest',
  rewardVersion: 'fixed-2x-v1',
  priceNano: '990000000',
  deliveryFeeNano: '60000000',
  totalPayNano: '1050000000',
  refundFeeNano: '30000000',
  estimatedNetworkGasNano: '15000000',
  baseA9Raw: '1500000000000',
  cardQuotaA9Raw: '3000000000000',
  guaranteedCards: Object.freeze([{ tier: 'T2', count: 3, faceValueRaw: '1000000000000' }]),
  cardsLabel: '3xT2',
});

export const ATTEMPT_LOCAL_COOKIE = 'a9_lab_attempt';
export const SESSION_LOCAL_COOKIE = 'a9_lab_session';
const SUPPORTED_WALLET_VERSIONS = new Set(['v3r1', 'v3r2', 'v4r2', 'v5beta', 'v5r1']);
const BRONZE_T2_FACE_VALUE_RAW = '1000000000000';

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
const encoder = new TextEncoder();
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
const changesOf = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);
const isHex64 = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) && !/^0+$/.test(value);

export function friendlyTestnet(raw) {
  const p = parseTonAddress(raw);
  if (!p) return raw;
  return formatTonAddress(p.workchain, p.hash, { bounceable: false, testOnly: true });
}

function localCookie(name, value, maxAge) {
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

function parsePlainCookie(headers, name) {
  const raw = headers?.get?.('cookie') ?? '';
  for (const part of String(raw).split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(name + '=')) continue;
    const value = trimmed.slice(name.length + 1);
    return /^[a-f0-9]{64}$/.test(value) ? value : null;
  }
  return null;
}

function readAttemptToken(headers) {
  return cookieValue(headers, ATTEMPT_COOKIE) || parsePlainCookie(headers, ATTEMPT_LOCAL_COOKIE);
}

function readSessionToken(headers) {
  return cookieValue(headers, SESSION_COOKIE) || parsePlainCookie(headers, SESSION_LOCAL_COOKIE);
}

function supportedWalletInit(init) {
  if (!init || init.walletKind !== 'standard' || !SUPPORTED_WALLET_VERSIONS.has(init.version)) return false;
  if (init.version === 'v5r1') return String(init.chainId) === String(CHAIN_ID) && init.isSignatureAllowed === true;
  return true;
}

function baseHeaders(ordersPath) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-a9-release': RELEASE,
    'x-a9-pair': PAIR_ID,
  };
  if (ordersPath) headers['x-a9-build'] = BUILD_ID;
  return headers;
}

function okResponse(data, { status = 200, orders = false, cookies = [] } = {}) {
  const res = new Response(JSON.stringify({ ok: true, data }), { status, headers: baseHeaders(orders) });
  for (const cookie of cookies) res.headers.append('set-cookie', cookie);
  return res;
}

function errorResponse(code, status, orders = false, cookies = []) {
  const res = new Response(JSON.stringify({ ok: false, code }), { status, headers: baseHeaders(orders) });
  for (const cookie of cookies) res.headers.append('set-cookie', cookie);
  return res;
}

async function readJson(req) {
  const text = await req.text();
  if (!text || !text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error('MALFORMED_JSON');
    err.code = 'MALFORMED_JSON';
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('OBJECT_BODY_REQUIRED');
    err.code = 'OBJECT_BODY_REQUIRED';
    throw err;
  }
  return parsed;
}

const mapCardRow = (r) => ({
  cardId: r.card_id,
  tier: r.tier,
  faceValueRaw: String(r.face_value_raw),
  status: r.status,
  lockedRoundId: r.locked_round_id == null ? null : Number(r.locked_round_id),
  sourceKind: r.source_kind,
  sourceRef: r.source_ref || null,
});

// ---------------------------------------------------------------------------
// Gateway factory
// ---------------------------------------------------------------------------
export function createBronzeOrderGateway({ runtime }) {
  const { db, sessionDb, engine } = runtime;
  const ws = new WalletSessions(sessionDb);

  const nowSecFn = () => runtime.nowSec();
  const state = runtime.state;
  const wallet = runtime.wallet;

  // -------------------------------------------------------------------------
  // Session helpers
  // -------------------------------------------------------------------------
  async function currentSession(headers) {
    const sid = readSessionToken(headers);
    if (!sid) return null;
    const s = await ws.get(sid, String(CHAIN_ID), nowSecFn(), { purpose: 'cookie' });
    if (!s || !s.walletKey) return null;
    // Local lab allowlist: only the single deterministic test wallet is accepted.
    if (s.walletKey !== wallet.address) return null;
    return s;
  }

  // -------------------------------------------------------------------------
  // Order / account projections
  // -------------------------------------------------------------------------
  async function loadOwnerData(ownerKey, orderId = null) {
    const where = orderId ? 'o.wallet_key = ? AND o.order_id = ?' : 'o.wallet_key = ?';
    const binds = orderId ? [ownerKey, orderId] : [ownerKey];
    const ordersRes = await db.prepare(
      `SELECT o.*, j.status AS card_job_status,
          EXISTS(SELECT 1 FROM wallet_payment_intents WHERE intent_id = 'web17-pay:' || o.order_id) AS payment_prepared
       FROM presale_orders o
       LEFT JOIN quest_card_chest_jobs j ON j.order_id = o.order_id
       WHERE ${where}
       ORDER BY o.created_at DESC, o.order_id DESC`,
    ).bind(...binds).all();
    const orders = ordersRes?.results || [];
    const payoutsByOrder = new Map();
    if (orders.length) {
      const ids = orders.map((o) => o.order_id);
      const ph = ids.map(() => '?').join(',');
      const payoutRes = await db.prepare(
        `SELECT * FROM presale_payouts WHERE order_id IN (${ph}) ORDER BY created_at ASC, payout_id ASC`,
      ).bind(...ids).all();
      for (const p of payoutRes?.results || []) {
        if (!payoutsByOrder.has(p.order_id)) payoutsByOrder.set(p.order_id, []);
        payoutsByOrder.get(p.order_id).push(p);
      }
    }
    const cardRes = await db.prepare(
      'SELECT * FROM quest_cards WHERE owner_wallet_key = ? ORDER BY created_at ASC, card_id ASC',
    ).bind(ownerKey).all();
    const allCards = cardRes?.results || [];
    const cardsByOrder = new Map();
    for (const c of allCards) {
      if (c.source_kind !== 'CHEST' || !c.source_ref) continue;
      if (!cardsByOrder.has(c.source_ref)) cardsByOrder.set(c.source_ref, []);
      cardsByOrder.get(c.source_ref).push(c);
    }
    return { orders, payoutsByOrder, cardsByOrder, allCards };
  }

  function projectOrder(row, payouts, cards, nowSec) {
    const quote = readCheckoutQuote({
      orderId: row.order_id,
      walletKey: row.wallet_key,
      skuId: row.sku_id,
      openMode: row.open_mode,
      a9AmountRaw: row.a9_amount_raw,
      memo: row.memo,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      tonNano: row.ton_nano,
      checkoutQuoteJson: row.checkout_quote_json,
    });
    const priceNano = quote ? quote.principalNano : String(row.ton_nano ?? BRONZE_SKU.priceNano);
    const deliveryFeeNano = quote ? quote.deliveryFeeNano : BRONZE_SKU.deliveryFeeNano;
    const totalPayNano = quote ? quote.payTonNano : String(BigInt(row.ton_nano ?? BRONZE_SKU.priceNano) + BigInt(BRONZE_SKU.deliveryFeeNano));
    const refundFeeNano = quote ? quote.refundFeeNano : BRONZE_SKU.refundFeeNano;
    const baseA9Raw = String(row.a9_amount_raw ?? BRONZE_SKU.baseA9Raw);
    const bonusA9Raw = String(row.bonus_a9_raw ?? '0');
    const expiresAt = Number(row.expires_at);
    const status = String(row.status);
    const paymentPrepared = Boolean(Number(row.payment_prepared));
    const a9Payout = payouts.find((p) => p.kind === 'A9') || null;
    const refundPayout = payouts.find((p) => p.kind === 'REFUND') || null;

    const confirmedA9Row = Boolean(a9Payout && String(a9Payout.status) === 'CONFIRMED');
    const validPayoutAmount = Boolean(
      a9Payout && String(a9Payout.order_id) === row.order_id && String(a9Payout.payout_id) === 'a9:' + row.order_id &&
      addressKey(a9Payout.recipient) === row.wallet_key &&
      BigInt(a9Payout.amount) === BigInt(baseA9Raw) + BigInt(bonusA9Raw),
    );

    // Refund view (executor persists send hash on presale_payouts.tx_hash and the
    // exact receipt hash on presale_orders.payout_tx_hash).
    let refundStatus = null;
    let refundNano = '0';
    let refundTxHash = null;
    if (refundPayout) {
      const st = String(refundPayout.status || '');
      if (st === 'CONFIRMED' && status === 'REFUNDED') refundStatus = 'REFUNDED';
      else if (st === 'CONFIRMED') refundStatus = 'INCONSISTENT';
      else if (st === 'PENDING') refundStatus = 'PREPARED';
      else if (st === 'BROADCASTING') refundStatus = 'BROADCAST_UNKNOWN';
      else if (st === 'SENT') refundStatus = 'SENT';
      else refundStatus = st || 'UNKNOWN';
      refundNano = String(refundPayout.amount ?? '0');
      if (refundStatus === 'REFUNDED') refundTxHash = row.payout_tx_hash || null;
    } else if (['REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE'].includes(status)) {
      refundStatus = 'REFUNDED';
      refundNano = String(row.refund_ton_nano ?? '0');
      refundTxHash = row.payout_tx_hash || null;
    }
    const hasRefund = Boolean(refundPayout) || Boolean(refundStatus);
    const refundReason = row.refund_reason || null;

    const payable = !hasRefund && status === 'PENDING_PAYMENT' && expiresAt > nowSec + 30 &&
      !paymentPrepared && !row.inbound_tx_hash && payouts.length === 0;

    const paidStatuses = ['PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_SENT', 'PAYOUT_RETRY', 'COMPLETED', 'PAID_A9'];
    const paymentConfirmed = !hasRefund && Boolean(row.inbound_tx_hash) && paidStatuses.includes(status);
    const a9Sent = paymentConfirmed && Boolean(validPayoutAmount) && a9Payout &&
      ['SENT', 'CONFIRMED'].includes(String(a9Payout.status)) && isHex64(a9Payout.tx_hash);
    const confirmed = Boolean(
      a9Sent && status === 'COMPLETED' && confirmedA9Row && isHex64(row.payout_tx_hash),
    );
    const cardList = cards || [];
    const cardsMatch = cardList.length === 3 &&
      new Set(cardList.map((c) => c.card_id)).size === 3 &&
      cardList.every((c) => c.tier === 'T2' && String(c.face_value_raw) === BRONZE_T2_FACE_VALUE_RAW);
    const delivered = Boolean(confirmed && row.card_job_status === 'DONE' && cardsMatch);

    const stages = {
      paymentConfirmed,
      a9Sent: Boolean(a9Sent),
      a9ReceivedByBuyerWallet: confirmed,
      cardsDelivered: delivered,
    };
    const prePayMask = status === 'PENDING_PAYMENT' && !paymentPrepared && !row.inbound_tx_hash;

    return {
      orderId: row.order_id,
      skuId: row.sku_id,
      status,
      createdAt: Number(row.created_at),
      expiresAt,
      priceNano,
      deliveryFeeNano,
      totalPayNano,
      refundFeeNano,
      baseA9Raw,
      bonusA9Raw,
      checkoutProtocol: CHECKOUT_PROTOCOL,
      expectedChainId: CHAIN_ID,
      expectedSenderKey: row.wallet_key,
      memo: prePayMask ? null : row.memo,
      payToRaw: prePayMask ? null : SHOP_RAW,
      payToFriendly: prePayMask ? null : SHOP_FRIENDLY,
      payable,
      paymentPrepared,
      inboundTxHash: row.inbound_tx_hash || null,
      payoutSendTxHash: a9Sent ? a9Payout.tx_hash : null,
      recipientJettonTxHash: confirmed ? row.payout_tx_hash : null,
      payoutAmbiguous: Boolean(!confirmed && a9Payout && Number(a9Payout.ambiguous) !== 0),
      refundStatus,
      refundNano,
      refundTxHash,
      refundReason,
      cardDeliveryStatus: row.card_job_status || null,
      issuedCardIds: delivered ? cardList.map((c) => c.card_id) : [],
      stages,
      fullyCompleted: Boolean(stages.a9ReceivedByBuyerWallet && stages.cardsDelivered),
    };
  }

  // -------------------------------------------------------------------------
  // Snapshot / identity view
  // -------------------------------------------------------------------------
  async function snapshotData(nowSec) {
    const ledger = await runtime.chain.ledger();
    const capability = Boolean(state.capability);
    const gates = {
      funds: true,
      presale: true,
      stake: false,
      claim: false,
      freeChestOpen: false,
      cardMarket: false,
      cardFuse: false,
      officialCap: false,
      telegramBroadcast: false,
    };
    const effectiveGates = {
      checkoutProtocol: CHECKOUT_PROTOCOL,
      funds: true,
      presale: true,
      stake: false,
      claim: false,
      freeChestOpen: false,
      cardMarket: false,
      cardFuse: false,
      officialCap: false,
      telegramBroadcast: false,
      observationApproved: true,
      paymentReady: capability,
      eligibleSkus: capability ? [BRONZE_SKU_ID] : [],
      availability: capability ? 'OK' : 'RUNNER_UNAVAILABLE',
      presaleReady: capability,
      stakeReady: false,
      claimReady: false,
    };
    const blockTime = nowSec - 1;
    const currentRound = {
      roundId: 10,
      status: 1,
      state: 'STAKING_OPEN',
      stakeOpenAt: nowSec - 5,
      stakeCloseAt: nowSec + 300,
      earlyCloseAt: nowSec + 30,
      observeCloseAt: nowSec + 360,
      abortAt: nowSec + 600,
      settledAt: 0,
      targetPriceUsdE8: '150800',
      twap24hUsdE8: '116000',
      totalStakeRaw: '1000000000000',
      earlyStakeRaw: '0',
      rewardBudgetRaw: '6160164',
      lockedTotalRaw: '0',
      qualifiedCandles: 0,
      immediateBps: 0,
      vestingSeconds: 600,
      earlyWindowSeconds: 30,
      stakeCount: 1,
    };
    return {
      release: RELEASE,
      buildId: BUILD_ID,
      pairId: PAIR_ID,
      productManifestSha256: runtime.productManifestSha256,
      chainId: CHAIN_ID,
      network: NETWORK,
      protocol: PROTOCOL,
      serviceVersion: SERVICE_VERSION,
      profile: 'fast',
      controller: CONTROLLER,
      master: MASTER,
      shopAddress: SHOP_RAW,
      shopFriendly: SHOP_FRIENDLY,
      labLocal: true,
      block: 104550000,
      blockRootHash: 'N9Kjez8FxVkoKVwF8cz8fV7Cqah9SljmO59q7CTw/X4=',
      blockFileHash: 'jnolSGV/huItXdMONyxZ/wDEvQT5uvIbbjJ34SY/S9I=',
      blockTime,
      observedAtMs: Date.now(),
      roundId: 10,
      state: 'STAKING_OPEN',
      currentRound,
      rounds: [
        { roundId: 9, status: 4, state: 'TECHNICAL_ABORTED', totalStakeRaw: '0', qualifiedCandles: 0 },
        { roundId: 8, status: 4, state: 'TECHNICAL_ABORTED', totalStakeRaw: '1000000000000', qualifiedCandles: 0 },
      ],
      timing: {
        stakeDurationSeconds: 120,
        earlyWindowSeconds: 30,
        observationSeconds: 60,
        candleCount: 12,
        minQualifiedCandles: 8,
        abortTimeoutSeconds: 120,
        vestingSeconds: 600,
        roleTimelockSeconds: 60,
      },
      pool: {
        poolRemainingRaw: '9987679672',
        carryRaw: '0',
        successCount: 2,
        scheduledRounds: 2435,
      },
      funds: true,
      gates,
      skus: [{ ...BRONZE_SKU, guaranteedCards: BRONZE_SKU.guaranteedCards.map((c) => ({ ...c })) }],
      health: {
        runnerReady: capability,
        watchOnline: true,
        hasCriticalAlert: false,
        inventory: {
          a9AvailableRaw: String(ledger.shopA9Raw),
          gramAvailableNano: String(ledger.shopGramNano),
          fetchedAt: blockTime,
        },
      },
      effectiveGates,
    };
  }

  // -------------------------------------------------------------------------
  // Route handlers
  // -------------------------------------------------------------------------
  async function handleBootstrap(req, url) {
    return okResponse({
      release: RELEASE,
      buildId: BUILD_ID,
      pairId: PAIR_ID,
      productManifestSha256: runtime.productManifestSha256,
      chainId: CHAIN_ID,
      network: NETWORK,
      protocol: PROTOCOL,
      serviceVersion: SERVICE_VERSION,
      controller: CONTROLLER,
      master: MASTER,
      shopAddress: SHOP_RAW,
      shopFriendly: SHOP_FRIENDLY,
      origin: url.origin,
      apiBase: '/api/',
      labLocal: true,
    });
  }

  async function handleChallenge(req, url) {
    const now = nowSecFn();
    const domain = url.host.toLowerCase();
    const attempt = await ws.issue(null, domain, String(CHAIN_ID), now);
    return okResponse(
      { payload: attempt.payload, expiresAt: attempt.expiresAt, domain },
      {
        cookies: [
          authCookie(ATTEMPT_COOKIE, attempt.browserToken, 900),
          localCookie(ATTEMPT_LOCAL_COOKIE, attempt.browserToken, 900),
        ],
      },
    );
  }

  async function handleVerify(req, url) {
    const now = nowSecFn();
    const domain = url.host.toLowerCase();
    const body = await readJson(req);
    const { address, network, publicKey, walletStateInit, proof } = body;
    const rawNetwork = String(network ?? '');
    if (rawNetwork !== String(CHAIN_ID) || !proof || typeof proof !== 'object' ||
        proof.domain?.value !== domain ||
        typeof walletStateInit !== 'string' || !walletStateInit ||
        ((proof.state_init && proof.state_init !== walletStateInit) ||
          (proof.stateInit && proof.stateInit !== walletStateInit))) {
      return errorResponse('PROOF_DOMAIN_OR_NETWORK_INVALID', 403);
    }
    const attempt = readAttemptToken(req.headers);
    const challenge = attempt
      ? await ws.challenge(proof.payload, attempt, domain, String(CHAIN_ID), now)
      : null;
    if (!challenge) return errorResponse('CHALLENGE_EXPIRED_OR_USED', 403);
    let init;
    try {
      init = await inspectWalletStateInit(walletStateInit);
    } catch {
      return errorResponse('TON_PROOF_INVALID', 403);
    }
    if (!supportedWalletInit(init)) return errorResponse('WALLET_VERSION_OR_NETWORK_UNSUPPORTED', 403);
    try {
      await verifyTonProof({
        address,
        network: rawNetwork,
        publicKey,
        proof: { ...proof, state_init: walletStateInit },
        expectedNetwork: String(CHAIN_ID),
        allowedDomains: [domain],
        nowSec: now,
      });
    } catch (err) {
      const code = err?.code === 'PROOF_WRONG_NETWORK' ? 'PROOF_DOMAIN_OR_NETWORK_INVALID' : 'TON_PROOF_INVALID';
      return errorResponse(code, 403);
    }
    let ownerKey;
    try {
      ownerKey = addressKey(address);
    } catch {
      ownerKey = null;
    }
    if (!ownerKey || ownerKey !== wallet.address) {
      return errorResponse('PILOT_ALLOWLIST_DENIED', 403);
    }
    const oldSid = readSessionToken(req.headers);
    const login = await ws.login(challenge, address, now, oldSid, { purpose: 'cookie', ttlSec: 900 });
    if (!login) return errorResponse('LOGIN_SESSION_FAILED', 403);
    return okResponse(
      {
        authenticated: true,
        chainId: CHAIN_ID,
        walletKey: ownerKey,
        walletAddress: friendlyTestnet(ownerKey),
        walletVersion: init.version,
        allowlisted: true,
        expiresAt: login.expiresAt,
      },
      {
        cookies: [
          authCookie(SESSION_COOKIE, login.sessionToken, 900),
          localCookie(SESSION_LOCAL_COOKIE, login.sessionToken, 900),
          authCookie(ATTEMPT_COOKIE, '', 0),
          localCookie(ATTEMPT_LOCAL_COOKIE, '', 0),
        ],
      },
    );
  }

  async function handleLogout(req) {
    const now = nowSecFn();
    const sid = readSessionToken(req.headers);
    if (sid) await ws.revoke(sid, now);
    return okResponse(
      { authenticated: false },
      {
        cookies: [
          authCookie(SESSION_COOKIE, '', 0),
          localCookie(SESSION_LOCAL_COOKIE, '', 0),
          authCookie(ATTEMPT_COOKIE, '', 0),
          localCookie(ATTEMPT_LOCAL_COOKIE, '', 0),
        ],
      },
    );
  }

  async function handleSession(req) {
    const s = await currentSession(req.headers);
    const gates = {
      funds: true, presale: true, stake: false, claim: false, freeChestOpen: false,
      cardMarket: false, cardFuse: false, officialCap: false, telegramBroadcast: false,
    };
    return okResponse({
      authenticated: Boolean(s),
      chainId: CHAIN_ID,
      walletKey: s ? s.walletKey : null,
      walletAddress: s ? friendlyTestnet(s.walletKey) : null,
      allowlisted: Boolean(s),
      expiresAt: null,
      funds: true,
      gates,
      release: RELEASE,
      pairId: PAIR_ID,
    });
  }

  async function handleWalletRecheck(req, ownerKey) {
    const now = nowSecFn();
    const body = await readJson(req);
    const connectedChain = String(body.chain ?? body.network ?? '');
    let connectedAddr = null;
    try {
      connectedAddr = body.address ? addressKey(body.address) : null;
    } catch {
      connectedAddr = null;
    }
    let walletOk = false;
    if (typeof body.walletStateInit === 'string' && body.walletStateInit.trim()) {
      try {
        const init = await inspectWalletStateInit(body.walletStateInit);
        walletOk = supportedWalletInit(init) && init.addressHashHex === ownerKey.slice(2).toLowerCase();
      } catch {
        walletOk = false;
      }
    }
    if (connectedChain !== String(CHAIN_ID) || connectedAddr !== ownerKey || !walletOk) {
      const sid = readSessionToken(req.headers);
      if (sid) await ws.revoke(sid, now);
      return errorResponse('WALLET_SESSION_MISMATCH', 409, false, [
        authCookie(SESSION_COOKIE, '', 0),
        localCookie(SESSION_LOCAL_COOKIE, '', 0),
      ]);
    }
    return okResponse({
      matched: true,
      walletKey: ownerKey,
      walletAddress: friendlyTestnet(ownerKey),
      chainId: CHAIN_ID,
    });
  }

  async function handleAccount(ownerKey) {
    const now = nowSecFn();
    const { orders: rows, payoutsByOrder, cardsByOrder, allCards } = await loadOwnerData(ownerKey);
    const orders = rows.map((row) =>
      projectOrder(row, payoutsByOrder.get(row.order_id) || [], cardsByOrder.get(row.order_id) || [], now),
    );
    const cards = [...allCards]
      .sort((a, b) => (Number(b.created_at) - Number(a.created_at)) || String(a.card_id).localeCompare(String(b.card_id)))
      .slice(0, 100)
      .map(mapCardRow);
    const portfolio = await runtime.chain.portfolio(ownerKey, now);
    return okResponse({
      walletKey: ownerKey,
      walletAddress: friendlyTestnet(ownerKey),
      allowlisted: true,
      chainPortfolio: portfolio,
      claimWorkflows: {},
      orders,
      cards,
      stakeIntents: [],
      inFlightSummary: {
        pendingOrders: orders
          .filter((o) => !o.fullyCompleted && !['REFUNDED', 'EXPIRED', 'CANCELLED'].includes(o.status))
          .map((o) => o.orderId),
        pendingStakes: [],
      },
    });
  }

  async function handleOrderCreate(req, ownerKey) {
    const now = nowSecFn();
    if (!state.capability) return errorResponse('CHECKOUT_UNAVAILABLE', 503, true);
    const idemKey = (req.headers.get('x-idempotency-key') || '').trim();
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idemKey)) return errorResponse('IDEMPOTENCY_KEY_REQUIRED', 400, true);
    const body = await readJson(req);
    const keys = Object.keys(body);
    if (keys.length !== 1 || typeof body.skuId !== 'string' || !/^chest_[a-z]+$/.test(body.skuId)) {
      return errorResponse('INVALID_SKU_REQUEST', 400, true);
    }
    if (body.skuId !== BRONZE_SKU_ID) return errorResponse('CHECKOUT_UNAVAILABLE', 503, true);

    let created;
    try {
      created = await engine.createOrderIntent(ownerKey, null, now, {
        skuId: BRONZE_SKU_ID,
        openMode: 'INSTANT',
        idempotencyKey: idemKey,
      });
    } catch (e) {
      const code = e?.code || 'ORDER_CREATE_DENIED';
      if (['PRESALE_CLOSED', 'SKU_NOT_OPEN', 'CHECKOUT_UNAVAILABLE', 'MIGRATION_0038_REQUIRED',
        'CARD_SUPPLY_EXHAUSTED', 'CARD_INVENTORY_RECONCILIATION_REQUIRED'].includes(code)) {
        return errorResponse(code === 'SKU_NOT_OPEN' || code === 'PRESALE_CLOSED' ? 'CHECKOUT_UNAVAILABLE' : code, 503, true);
      }
      return errorResponse(code, 409, true);
    }
    const persisted = await db.prepare(
      'SELECT order_id, wallet_key, status, inbound_tx_hash FROM presale_orders WHERE order_id = ? AND wallet_key = ?',
    ).bind(created.orderId, ownerKey).first();
    if (!persisted || persisted.status !== 'PENDING_PAYMENT' || persisted.inbound_tx_hash) {
      return errorResponse('ORDER_RECHECK_REQUIRED', 409, true);
    }
    return okResponse(
      {
        checkoutProtocol: CHECKOUT_PROTOCOL,
        orderId: created.orderId,
        skuId: BRONZE_SKU_ID,
        status: 'PENDING_PAYMENT',
        priceNano: String(created.tonNano),
        deliveryFeeNano: String(created.deliveryFeeNano ?? BRONZE_SKU.deliveryFeeNano),
        totalPayNano: String(created.payTonNano ?? (BigInt(created.tonNano) + BigInt(BRONZE_SKU.deliveryFeeNano))),
        baseA9Raw: String(created.a9AmountRaw ?? created.baseA9Raw),
        expiresAt: Number(created.expiresAt),
        expectedChainId: CHAIN_ID,
        expectedSenderKey: ownerKey,
      },
      { orders: true },
    );
  }

  async function handleOrderPrepare(req, ownerKey, orderId) {
    const now = nowSecFn();
    if (!state.capability) return errorResponse('PAYMENT_UNAVAILABLE', 503, true);
    const body = await readJson(req);
    if (Object.keys(body).length !== 0) return errorResponse('INVALID_REQUEST', 400, true);

    const row = await db.prepare(
      `SELECT o.*, j.status AS card_job_status,
          EXISTS(SELECT 1 FROM wallet_payment_intents WHERE intent_id = 'web17-pay:' || o.order_id) AS payment_prepared
       FROM presale_orders o LEFT JOIN quest_card_chest_jobs j ON j.order_id = o.order_id
       WHERE o.order_id = ? AND o.wallet_key = ? LIMIT 1`,
    ).bind(orderId, ownerKey).first();
    if (!row) return errorResponse('ORDER_NOT_FOUND', 404, true);
    const expiresAt = Number(row.expires_at);
    if (row.status !== 'PENDING_PAYMENT' || row.inbound_tx_hash || expiresAt <= now + 30) {
      return errorResponse('ORDER_UNAVAILABLE', 409, true);
    }
    const intentId = 'web17-pay:' + orderId;
    const existingIntent = await db.prepare('SELECT intent_id FROM wallet_payment_intents WHERE intent_id = ?').bind(intentId).first();
    if (Number(row.payment_prepared) === 1 || existingIntent) {
      return errorResponse('ORDER_RECHECK_REQUIRED', 409, true);
    }
    const payoutRow = await db.prepare('SELECT 1 AS found FROM presale_payouts WHERE order_id = ? LIMIT 1').bind(orderId).first();
    if (payoutRow) return errorResponse('ORDER_UNAVAILABLE', 409, true);

    const hold = projectOrder(row, [], [], now);
    if (!hold.payable || hold.paymentPrepared || hold.memo !== null || hold.payToRaw !== null || hold.payToFriendly !== null) {
      return errorResponse('ORDER_UNAVAILABLE', 409, true);
    }
    const memo = 'buy:' + orderId;
    let transaction;
    try {
      transaction = buildV15PresaleTx({
        payTo: SHOP_FRIENDLY,
        tonNano: hold.totalPayNano,
        memo,
        expiresAt,
        network: 'testnet',
        nowSec: now,
      });
    } catch {
      return errorResponse('ORDER_UNAVAILABLE', 409, true);
    }
    if (!Number.isSafeInteger(transaction.validUntil) || transaction.validUntil <= now + 18) {
      return errorResponse('ORDER_UNAVAILABLE', 409, true);
    }
    const payloadHash = await sha256Hex(JSON.stringify(transaction));
    const inserted = await db.prepare(
      `INSERT OR IGNORE INTO wallet_payment_intents
         (intent_id, wallet_key, network, action, target_address, amount, payload_hash, expires_at, created_at, status)
       SELECT ?, ?, ?, 'web17-presale', ?, ?, ?, ?, ?, 'VERIFIED'
       WHERE EXISTS (
               SELECT 1 FROM presale_orders
               WHERE order_id = ? AND wallet_key = ? AND status = 'PENDING_PAYMENT'
                 AND inbound_tx_hash IS NULL AND expires_at > ?
             )
         AND NOT EXISTS (SELECT 1 FROM wallet_payment_intents WHERE intent_id = ?)
         AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE order_id = ?)`,
    ).bind(
      intentId, ownerKey, String(CHAIN_ID), SHOP_RAW, hold.totalPayNano, payloadHash,
      expiresAt, now, orderId, ownerKey, now + 30, intentId, orderId,
    ).run();
    if (changesOf(inserted) !== 1) return errorResponse('ORDER_RECHECK_REQUIRED', 409, true);

    const prepared = {
      ...hold,
      checkoutProtocol: CHECKOUT_PROTOCOL,
      expectedSenderKey: ownerKey,
      expectedChainId: CHAIN_ID,
      memo,
      payToRaw: SHOP_RAW,
      payToFriendly: SHOP_FRIENDLY,
      transaction,
    };
    return okResponse(prepared, { orders: true });
  }

  async function handleOrderGet(ownerKey, orderId) {
    const now = nowSecFn();
    const { orders: rows, payoutsByOrder, cardsByOrder } = await loadOwnerData(ownerKey, orderId);
    if (!rows.length) return errorResponse('ORDER_NOT_FOUND', 404, true);
    const row = rows[0];
    const cardsRaw = cardsByOrder.get(orderId) || [];
    const order = projectOrder(row, payoutsByOrder.get(orderId) || [], cardsRaw, now);
    return okResponse({ order, cards: cardsRaw.map(mapCardRow) }, { orders: true });
  }

  // -------------------------------------------------------------------------
  // Entry point
  // -------------------------------------------------------------------------
  async function handle(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();
    const headers = req.headers;
    const ordersPath = path.startsWith('/api/orders/');

    try {
      if (path === '/api/bootstrap' && method === 'GET') {
        // Bootstrap is public: front-end fetches it without x-a9 headers.
        // If headers are supplied they must still match the pinned pair.
        if (headers.has('x-a9-release') && headers.get('x-a9-release') !== RELEASE) {
          return errorResponse('FORBIDDEN_HEADER_OR_ORIGIN', 403, false);
        }
        if (headers.has('x-a9-pair') && headers.get('x-a9-pair') !== PAIR_ID) {
          return errorResponse('FORBIDDEN_HEADER_OR_ORIGIN', 403, false);
        }
        return await handleBootstrap(req, url);
      }
      if (!path.startsWith('/api/')) return errorResponse('NOT_FOUND', 404, false);
      if (headers.get('x-a9-release') !== RELEASE || headers.get('x-a9-pair') !== PAIR_ID) {
        return errorResponse('FORBIDDEN_HEADER_OR_ORIGIN', 403, ordersPath);
      }
      const apiPath = path.slice('/api/'.length);

      if (method === 'GET' && apiPath === 'snapshot') {
        return okResponse(await snapshotData(nowSecFn()));
      }
      if (method === 'POST' && apiPath === 'auth/challenge') {
        return await handleChallenge(req, url);
      }
      if (method === 'POST' && apiPath === 'auth/verify') {
        return await handleVerify(req, url);
      }
      if (method === 'POST' && apiPath === 'auth/logout') {
        return await handleLogout(req);
      }
      if (method === 'GET' && apiPath === 'session') {
        return await handleSession(req);
      }

      // Unlaunched features are always rejected, regardless of session state.
      if (/^(stakes|claims)(\/|$)/.test(apiPath)) {
        return errorResponse('NOT_LAUNCHED', 403);
      }

      const session = await currentSession(headers);
      if (!session) return errorResponse('UNAUTHENTICATED', 401, ordersPath);
      const ownerKey = session.walletKey;

      if (method === 'POST' && apiPath === 'wallet/recheck') {
        return await handleWalletRecheck(req, ownerKey);
      }
      if (method === 'GET' && apiPath === 'account') {
        return await handleAccount(ownerKey);
      }
      if (method === 'POST' && apiPath === 'orders/create') {
        return await handleOrderCreate(req, ownerKey);
      }
      const prepareMatch = method === 'POST' && apiPath.match(/^orders\/([0-9a-f]{32})\/prepare$/);
      if (prepareMatch) {
        return await handleOrderPrepare(req, ownerKey, prepareMatch[1]);
      }
      const orderMatch = method === 'GET' && apiPath.match(/^orders\/([0-9a-f]{32})$/);
      if (orderMatch) {
        return await handleOrderGet(ownerKey, orderMatch[1]);
      }
      return errorResponse('NOT_FOUND', 404, ordersPath);
    } catch (e) {
      if (e?.code === 'MALFORMED_JSON' || e?.code === 'OBJECT_BODY_REQUIRED') {
        return errorResponse(e.code, 400, ordersPath);
      }
      return errorResponse('INTERNAL_ERROR', 500, ordersPath);
    }
  }

  return { handle };
}
