// One isolated bronze checkout. Never call the bulk scanner, refund path or referral queue.
// The pinned inbound hash is the receiving wallet transaction, not the buyer's root hash.
import { normalizeTonAddress as key } from './ton-address.mjs';
import { parsePilotAllowlist } from './pilot-allowlist.mjs';
import { checkoutSourceAvailable, readCheckoutQuote } from './presale-checkout-quote.mjs';
import { derivePayoutQueryId, retryPaidChestCardJobs, validA9Receipt } from './presale-hotwallet.mjs';
import { TonCenterClient } from './toncenter.mjs';

const amount = '1500000000000';
const total = '1050000000';
function requireCheck(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}

export function testnetOrderScope(env) {
  if (!Object.keys(env).some(k => k.startsWith('A9_TESTNET_ORDER_'))) return null;
  const orderId = env.A9_TESTNET_ORDER_ID;
  const hash = env.A9_TESTNET_ORDER_TX_HASH;
  const { keys, entries, invalid } = parsePilotAllowlist(env.A9_PILOT_ALLOWLIST_WALLETS);
  const buyer = [...keys][0];
  const hot = key(env.A9_PRESALE_HOT_WALLET_ADDRESS);
  const master = key(env.A9_JETTON_MASTER_ADDRESS);
  const ledger = env.A9_SQLITE_PATH || env.CLOUDFLARE_D1_DATABASE_ID;
  requireCheck(env.A9_TESTNET_ORDER_MODE === 'bronze' && env.A9_NETWORK === 'testnet'
    && env.TONCENTER_API_BASE === 'https://testnet.toncenter.com/api/v2'
    && (!env.TONCENTER_V3_API_BASE || env.TONCENTER_V3_API_BASE === 'https://testnet.toncenter.com/api/v3')
    && ledger && ledger === env.A9_TESTNET_ORDER_LEDGER
    && !(env.A9_SQLITE_PATH && env.CLOUDFLARE_D1_DATABASE_ID)
    && env.A9_PILOT_MODE === 'allowlist' && entries.length === 1 && invalid.length === 0
    && buyer?.startsWith('0:') && hot && master && new Set([hot, master, buyer]).size === 3
    && /^[a-f0-9]{32}$/.test(orderId) && /^[a-f0-9]{64}$/.test(hash)
    && env.A9_BROADCAST_ENABLED !== '1' && env.A9_PRESALE_OPEN === '1', 'INVALID_TESTNET_ORDER_SCOPE');
  return Object.freeze({ orderId, hash, hot, master, buyer });
}

async function readState(engine, scope) {
  const { orderId, buyer, hash, hot, master } = scope;
  const repo = engine.repo;
  const order = await repo.getOrder(orderId);
  const q = readCheckoutQuote(order);
  requireCheck(engine.network === 'testnet' && key(engine.hotWalletAddress) === hot
    && key(engine.jettonMasterAddress) === master && checkoutSourceAvailable(q, engine)
    && q.orderId === orderId && q.skuId === 'chest_bronze' && q.openMode === 'INSTANT'
    && q.walletKey === buyer && key(order.walletAddress) === buyer && q.memo === 'buy:' + orderId
    && q.principalNano === '990000000' && q.deliveryFeeNano === '60000000' && q.payTonNano === total
    && q.baseA9Raw === amount && order.bonusA9Raw === 0n && order.refundTonNano === 0n
    && q.expiresAt === order.expiresAt && q.expiresAt > q.createdAt, 'TESTNET_ORDER_MISMATCH');
  const counts = await repo.db.prepare(`SELECT (SELECT count(*) FROM presale_orders) AS orders,
    (SELECT count(*) FROM presale_inbound_txs) AS deposits, (SELECT count(*) FROM presale_payouts) AS payouts`).first();
  const unpaid = order.status === 'PENDING_PAYMENT';
  const queued = !unpaid && order.status !== 'PAYMENT_CONFIRMED';
  requireCheck(counts?.orders === 1 && counts.deposits === Number(!unpaid)
    && counts.payouts === Number(queued), 'TESTNET_ORDER_LEDGER_NOT_ISOLATED');
  if (unpaid) {
    requireCheck(!order.inboundTxHash && !order.payoutTxHash, 'TESTNET_ORDER_UNEXPECTED_HISTORY');
    return { order };
  }
  const inbound = await repo.getInbound(order.inboundTxHash);
  requireCheck(inbound?.orderId === orderId && inbound.decision === 'CONFIRM'
    && key(inbound.sender) === buyer && inbound.valueNano === total && inbound.memo === q.memo
    && inbound.createdAt >= q.createdAt && inbound.createdAt <= q.expiresAt
    && TonCenterClient.normalizeTxHashHex(inbound.txHash) === hash, 'TESTNET_ORDER_INBOUND_MISMATCH');
  if (!queued) return { order, inbound };
  const payout = await repo.getPayout('a9:' + orderId);
  const queryId = await derivePayoutQueryId({ kind: 'A9', orderId, inboundTxHash: inbound.txHash, attempt: 1 });
  const allowed = { PENDING: 'PAYOUT_PENDING', BROADCASTING: 'PAYOUT_PENDING', SENT: 'PAYOUT_SENT',
    RETRY: 'PAYOUT_RETRY', CONFIRMED: 'COMPLETED' };
  requireCheck(payout?.kind === 'A9' && payout.orderId === orderId && payout.inboundTxHash === inbound.txHash
    && payout.amount === amount && key(payout.recipient) === buyer && payout.queryId === queryId
    && order.status === allowed[payout.status] && (payout.attempts === 1
      || (payout.attempts === 0 && (payout.status === 'PENDING' || payout.status === 'CONFIRMED')))
    && (payout.status !== 'PENDING' || (!payout.attempts && !payout.ambiguous && !payout.txHash && !order.payoutTxHash)),
  'TESTNET_ORDER_PAYOUT_MISMATCH');
  return { order, inbound, payout };
}

async function scan(tc, scope, order, now) {
  // Always rescan from the immutable checkout boundary, never trust a bulk cursor.
  const page = await tc.fetchInboundTransfersSince(scope.hot, { startUtime: order.createdAt, requireMasterchainFinality: true });
  requireCheck(page?.scanComplete === true && page.reachedCursor === true && !page.truncated
    && !page.hasUnfinalized && Array.isArray(page.transfers) && page.transfers.length === 1,
  'TESTNET_ORDER_SCAN_INCOMPLETE_OR_MULTIPLE');
  const [tx] = page.transfers;
  requireCheck(tx?.finality === 'finalized' && !tx.bounced && !tx.aborted
    && Number.isSafeInteger(tx.mcBlockSeqno) && tx.mcBlockSeqno > 0
    && Number.isSafeInteger(tx.utime) && tx.utime >= order.createdAt && tx.utime <= Math.min(now, order.expiresAt)
    && /^(?:(?:0x)?[a-f0-9]{64}|[a-z0-9+/_-]{43}=?)$/i.test(tx.txHash)
    && TonCenterClient.normalizeTxHashHex(tx.txHash) === scope.hash && key(tx.from) === scope.buyer
    && key(tx.to) === scope.hot && tx.valueNano === total && tx.memo === order.memo, 'TESTNET_ORDER_DEPOSIT_MISMATCH');
  return tx;
}

// No normal runner heartbeat, cursor, referral processing or shared-wallet writes.
// A consumed attempt can only reconcile; the persisted claim survives process restarts.
export async function runTestnetOrder({ engine, scope, tc, verify, send, execute, nowSec, checkInventory }) {
  const { orderId, hot, buyer } = scope;
  const started = Date.now();
  const now = () => nowSec + Math.floor(Math.max(0, Date.now() - started) / 1000);
  const read = () => readState(engine, scope);
  let { order, payout } = await read();
  const needsDeposit = order.status === 'PENDING_PAYMENT';
  const canSend = !payout || payout.status === 'PENDING';
  if (canSend) {
    const tx = await scan(tc, scope, order, now());
    if (needsDeposit) {
      const plan = await engine.planInbound(tx, now(), { requireIndexedTime: true });
      requireCheck(plan.action === 'CONFIRM' && plan.orderId === orderId, 'TESTNET_ORDER_NOT_PAYABLE');
    }
    if (!execute) return { status: 'PREVIEW', paid: 0 };
    requireCheck(await checkInventory(), 'TESTNET_ORDER_INVENTORY_UNAVAILABLE');
    if (needsDeposit) {
      const decision = await engine.ingestInbound(tx, now(), { requireIndexedTime: true, onlyConfirmOrderId: orderId });
      requireCheck(decision.action === 'CONFIRM' && decision.applied, 'TESTNET_ORDER_INBOUND_CONFLICT');
    }
    if ((await read()).order.status === 'PAYMENT_CONFIRMED') {
      await engine.queueConfirmedPayouts(now(), { onlyOrderId: orderId });
    }
    ({ order, payout } = await read());
    requireCheck(payout, 'TESTNET_ORDER_QUEUE_CONFLICT');
  } else if (!execute) return { status: 'PREVIEW_RECONCILE_ONLY', paid: 0 };

  const singleOrder = {
    orderId,
    async beforeClaim(p) {
      const current = await read();
      requireCheck(canSend && current.payout?.status === 'PENDING' && current.payout.queryId === p.queryId
        && current.order.checkoutQuoteJson === order.checkoutQuoteJson, 'TESTNET_ORDER_CLAIM_BLOCKED');
    },
    async beforeSend(ix) {
      const state = await read();
      const p = state.payout;
      requireCheck(p?.status === 'BROADCASTING' && p.attempts === 1 && p.queryId === ix.queryId
        && ix.orderId === orderId && ix.payoutId === p.payoutId && key(ix.recipient) === buyer
        && ix.op === '0x0f8a7ea5' && ix.jettonAmountRaw === amount && ix.attachedTonNano === '50000000'
        && key(ix.fromHotWallet) === hot && key(ix.sendExcessesTo) === hot
        && state.order.checkoutQuoteJson === order.checkoutQuoteJson, 'TESTNET_ORDER_SEND_BLOCKED');
    },
  };
  let paid = 0;
  if (payout.status === 'CONFIRMED') {
    // Do not repair a missing card or report success from two status strings alone.
    const r = await verify(payout);
    const receipt = r?.a9Receipt;
    requireCheck(r?.state === 'CONFIRMED' && r.scanComplete === true && !r.scanIncomplete && !r.rpcError && !r.error
      && validA9Receipt(receipt, order.payoutTxHash, payout) && r.txHash === order.payoutTxHash
      && receipt.senderTxHash === payout.txHash && receipt.chainId === '-3' && receipt.master === scope.master
      && receipt.senderOwner === hot && receipt.queryId === payout.queryId && r.matchedQueryId === payout.queryId,
    'TESTNET_ORDER_RECEIPT_MISMATCH');
  } else {
    const result = await engine.processPayouts(now(), {
      singleOrder, a9Broadcaster: canSend ? send : null,
      verifier: async (p, options) => {
        const r = await verify(p, options);
        if (r?.state === 'CONFIRMED') {
          const confirmed = await read();
          requireCheck(confirmed.payout?.queryId === p.queryId && confirmed.payout.status === p.status
            && confirmed.order.checkoutQuoteJson === order.checkoutQuoteJson, 'TESTNET_ORDER_CHECKOUT_CHANGED');
          requireCheck(r.matchedQueryId === payout.queryId, 'TESTNET_ORDER_WRONG_RECEIPT');
        }
        if (options?.preflight && r?.state !== 'CONFIRMED') {
          requireCheck(r?.state === 'NOT_FOUND' && r.scanComplete === true && !r.maxFailedAttempt,
            'TESTNET_ORDER_RECONCILE_ONLY');
        }
        return r;
      },
    });
    requireCheck(!result.skipped && !result.errors.length && !result.retry && !result.review,
      'TESTNET_ORDER_RECONCILE_ONLY');
    paid = result.broadcast;
  }
  const latest = await read();
  if (latest.order.status !== 'COMPLETED') {
    return { status: latest.payout?.status === 'PENDING' ? 'BLOCKED' : 'RECONCILE_ONLY', paid };
  }
  await retryPaidChestCardJobs({ db: engine.repo.db, questCardEngine: engine.questCardEngine,
    nowSec: now(), onlyOrderId: orderId });
  const delivered = await engine.getOrder(orderId);
  return { status: delivered?.cardDeliveryStatus === 'DONE' ? 'DELIVERED' : 'CARDS_PENDING', paid };
}
