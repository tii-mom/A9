import test from 'node:test';
import assert from 'node:assert/strict';
import { D1QuestCardEngine, MARKET_REVIEW_ESCALATION_SEC } from '../src/d1-quest-card-store.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

test('unresolved market payment leaves normal lock state within 24h and escalates after 24h', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db, teamWalletAddress: '0:' + '1'.repeat(64), requireOnchainVerification: true,
    onchainTransferVerifier: async () => ({ verified: false, pending: true }) });
  const now = 1_800_000_000;
  await db.prepare(`INSERT INTO quest_card_listings
    (listing_id,card_id,seller_user_id,seller_wallet_key,seller_wallet_address,tier,face_value_raw,ask_a9_raw,
     status,buyer_user_id,buyer_wallet_key,buyer_wallet_address,order_memo,lock_until,seller_net_a9_raw,team_fee_a9_raw,
     created_at,updated_at,locked_at,payment_submitted,reconcile_status,team_fee_wallet_address)
    VALUES (?,?,?,?,?,'T2','100','100','LOCKED',?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('listing-escalate','card-escalate','seller','0:' + '2'.repeat(64),'0:' + '2'.repeat(64),
      'buyer','0:' + '3'.repeat(64),'0:' + '3'.repeat(64),'mkt:escalate',now - 180,'96','4',now - 400,now - 400,now - 200,0,'PAYMENT_PREPARED_BOUNDED','0:' + '1'.repeat(64)).run();
  const verifyNoPayment = async () => ({ state: 'PENDING', coveredThrough: now + 1 });
  const recent = await engine.reconcileExpiredMarketPayments(now, { verifyNoPayment });
  assert.equal(recent[0].status, 'ONCHAIN_TX_PENDING');
  const reviewTime = now + MARKET_REVIEW_ESCALATION_SEC + 1;
  const verifyTransfer = engine.onchainTransferVerifier;
  engine.onchainTransferVerifier = async () => ({ rpcError: true });
  assert.equal((await engine.reconcileExpiredMarketPayments(reviewTime, { verifyNoPayment }))[0].status,
    'ONCHAIN_VERIFIER_UNAVAILABLE');
  engine.onchainTransferVerifier = verifyTransfer;
  const old = await engine.reconcileExpiredMarketPayments(reviewTime + 1, { verifyNoPayment });
  assert.equal(old[0].status, 'REFUND_REVIEW');
  assert.equal((await db.prepare('SELECT reconcile_status FROM quest_card_listings WHERE listing_id = ?').bind('listing-escalate').first()).reconcile_status, 'REFUND_REVIEW');
  const event = await db.prepare(`SELECT event_type, actor_user_id, detail_json
    FROM quest_card_events WHERE event_id = ?`).bind('qce_market_escalated_listing-escalate').first();
  assert.equal(event.event_type, 'MARKET_RECONCILIATION_ESCALATED');
  assert.equal(event.actor_user_id, 'system');
  assert.equal(JSON.parse(event.detail_json).reason, 'EVIDENCE_UNRESOLVED_24H');
});
