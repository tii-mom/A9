import { normalizeTonAddress } from './ton-address.mjs';
import {
  buildA9FusionFeeTx, buildDualA9MarketTransferTx, buildV15StakeTx,
  buildV15ClaimTx, buildV17EarlyExitTx,
} from './vendor/v15-tx.js';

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
  const action = String(body?.action || '');
  const input = body?.transaction;
  const queryText = String(body?.queryId ?? '');
  if (!db || !userReader) throw new Error('SIGNING_STATE_UNAVAILABLE');
  if (!/^\d{1,20}$/.test(queryText) || BigInt(queryText) > 0xffffffffffffffffn) throw new Error('INVALID_SIGNING_REQUEST');
  if (!input || !Number.isSafeInteger(input.validUntil) || input.validUntil <= nowSec || input.validUntil > nowSec + 300
      || !Array.isArray(input.messages) || Object.keys(input).some((key) => !['validUntil', 'messages'].includes(key))) {
    throw new Error('INVALID_SIGNING_REQUEST');
  }
  const queryId = BigInt(queryText);
  const network = String(env.A9_NETWORK || '').toLowerCase();
  if (!['mainnet', 'testnet'].includes(network) || !normalizeTonAddress(wallet.walletAddress)) throw new Error('SIGNING_STATE_UNAVAILABLE');
  const refId = String(body?.refId || '');
  let row, expected, guard = '', guardArgs = [], expiry = nowSec + 300, roundId = Number(body?.roundId || 0);
  if (action === 'card_fuse' || action === 'official_cap') {
    const kind = action === 'card_fuse' ? 'FUSE' : 'OFFICIAL_CAP';
    const gate = action === 'card_fuse' ? 'A9_CARD_FUSE_ENABLED' : 'A9_CARD_OFFICIAL_CAP_ENABLED';
    if (env[gate] !== '1') throw new Error('SIGNING_ACTION_DISABLED');
    row = await db.prepare('SELECT * FROM quest_card_paid_intents WHERE intent_id = ? AND user_id = ?').bind(refId, wallet.accountId).first();
    if (!row || row.kind !== kind || row.wallet_key !== wallet.walletKey || row.cancelled_at != null || row.output_card_id != null) throw new Error('SIGNING_INTENT_INVALID');
    expiry = Number(row.expires_at);
    guard = ` AND EXISTS (SELECT 1 FROM quest_card_paid_intents WHERE intent_id = ? AND user_id = ? AND wallet_key = ?
      AND kind = ? AND amount_raw = ? AND recipient = ? AND memo = ? AND expires_at = ? AND cancelled_at IS NULL AND output_card_id IS NULL)`;
    guardArgs = [refId, wallet.accountId, wallet.walletKey, kind, row.amount_raw, row.recipient, row.memo, expiry];
  } else if (action === 'card_market') {
    if (env.A9_CARD_MARKET_ENABLED !== '1') throw new Error('SIGNING_ACTION_DISABLED');
    row = await db.prepare('SELECT * FROM quest_card_listings WHERE listing_id = ? AND buyer_user_id = ?').bind(refId, wallet.accountId).first();
    if (!row || !normalizeTonAddress(row.team_fee_wallet_address) || row.buyer_wallet_key !== wallet.walletKey || row.status !== 'LOCKED' || Number(row.payment_submitted) !== 0
        || row.reconcile_status !== 'PAYMENT_PREPARED_BOUNDED') throw new Error('SIGNING_INTENT_INVALID');
    expiry = Number(row.lock_until);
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
    checkStakeWindow(stateStore, roundId, nowSec, input.validUntil);
    expiry = Number(row.expires_at);
    guard = ` AND EXISTS (SELECT 1 FROM quest_card_stake_intents WHERE intent_id = ? AND user_id = ? AND wallet_key = ?
      AND status = 'PENDING' AND signing_prepared_at IS NOT NULL AND round_id = ? AND total_face_raw = ? AND expires_at = ?)`;
    guardArgs = [refId, wallet.accountId, wallet.walletKey, roundId, row.total_face_raw, expiry];
  } else if (!['claim', 'early_exit'].includes(action)) {
    throw new Error('INVALID_SIGNING_REQUEST');
  }
  if (!Number.isSafeInteger(expiry) || expiry <= nowSec || input.validUntil > expiry - (row ? 30 : 0)) throw new Error('SIGNING_INTENT_EXPIRED');
  if (['claim', 'early_exit'].includes(action) && (!Number.isInteger(roundId) || roundId < 1 || roundId > 0xffffffff)) throw new Error('INVALID_SIGNING_REQUEST');
  if (action === 'claim') {
    if (typeof body.instantDiscount !== 'boolean') throw new Error('INVALID_SIGNING_REQUEST');
    if (body.instantDiscount) throw new Error('SIGNING_ACTION_DISABLED');
  }
  const portfolio = await userReader(wallet.walletAddress, { roundIds: roundId ? [roundId] : [], fresh: true });
  if (!portfolio) throw new Error('SIGNING_STATE_UNAVAILABLE');
  if (action === 'stake') checkStakeWindow(stateStore, roundId, nowSec, input.validUntil);
  if (['claim', 'early_exit'].includes(action)) {
    if (!portfolio.ticketsAvailable) throw new Error('SIGNING_STATE_UNAVAILABLE');
    const ticket = portfolio.tickets?.find((item) => Number(item.roundId) === roundId);
    if (!ticket?.ticketAddress) throw new Error('SIGNING_INTENT_INVALID');
    if (typeof ticket.pending !== 'boolean' || typeof ticket.exited !== 'boolean') throw new Error('SIGNING_STATE_UNAVAILABLE');
    if (ticket.pending || ticket.exited) throw new Error('SIGNING_INTENT_INVALID');
    if (action === 'early_exit') {
      checkStakeWindow(stateStore, roundId, nowSec, input.validUntil);
      expected = buildV17EarlyExitTx(ticket.ticketAddress, queryId, { network });
    } else {
      expected = buildV15ClaimTx(ticket.ticketAddress, queryId, { network });
    }
  } else {
    if (!portfolio.balanceAvailable || !normalizeTonAddress(portfolio.jettonWallet)) throw new Error('SIGNING_STATE_UNAVAILABLE');
    const shared = { userJettonWallet: portfolio.jettonWallet, userAddress: wallet.walletAddress, queryId, network, expiresAt: expiry };
    if (action === 'stake') expected = buildV15StakeTx({ ...shared, roundController: env.A9_ROUND_CONTROLLER_ADDRESS, amountA9Raw: row.total_face_raw, roundId });
    else if (action === 'card_market') expected = buildDualA9MarketTransferTx({ ...shared, sellerAddress: row.seller_wallet_address,
      sellerA9Raw: row.seller_net_a9_raw, teamWallet: row.team_fee_wallet_address, teamFeeA9Raw: row.team_fee_a9_raw, memo: row.order_memo });
    else expected = buildA9FusionFeeTx({ ...shared, teamWallet: row.recipient, fusionFeeA9Raw: row.amount_raw, memo: row.memo });
  }
  if (input.messages.length !== expected.messages.length || input.messages.some((message, index) => {
    const canonical = expected.messages[index];
    return !message || Object.keys(message).some((key) => !['address', 'amount', 'payload'].includes(key))
      || normalizeTonAddress(message.address) !== normalizeTonAddress(canonical.address)
      || message.amount !== canonical.amount || message.payload !== canonical.payload;
  })) throw new Error('SIGNING_TRANSACTION_MISMATCH');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(input)));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const intentId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const saved = await db.prepare(`INSERT INTO wallet_payment_intents(intent_id,wallet_key,network,action,target_address,amount,payload_hash,expires_at,created_at,status)
    SELECT ?,?,?,?,?,?,?,?,?,'VERIFIED' WHERE ? > unixepoch('now')${guard}`).bind(intentId, wallet.walletKey, wallet.network, action,
      input.messages.map((message) => message.address).join(','), input.messages.map((message) => message.amount).join(','), hash, input.validUntil, nowSec,
      input.validUntil, ...guardArgs).run();
  if (Number(saved?.meta?.changes ?? saved?.changes ?? 0) !== 1) throw new Error('SIGNING_INTENT_INVALID');
  return { intentId, expiresAt: input.validUntil };
}
