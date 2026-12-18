import test from 'node:test';
import assert from 'node:assert/strict';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { A9_RAW, DEFAULT_TEAM_WALLET } from '../src/quest-card-engine.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

const SELLER = `0:${'1'.repeat(64)}`;
const BUYER = `0:${'2'.repeat(64)}`;

for (const withVoucher of [false, true]) {
  test(`concurrent reprice rejects lock and preserves state (voucher: ${withVoucher})`, async () => {
    const db = createSqliteD1(MIGRATIONS);
    const engine = new D1QuestCardEngine({ db, teamWalletAddress: DEFAULT_TEAM_WALLET });
    const card = await engine.mintCard({ userId: 'seller', walletAddress: SELLER, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 1000);
    const listing = await engine.createListing({ userId: 'seller', walletAddress: SELLER, cardId: card.cardId, askA9Raw: String(100n * A9_RAW) }, 1001);
    if (withVoucher) {
      await db.prepare("INSERT INTO quest_card_discount_vouchers (voucher_id, user_id, valid_round_id, fee_bps, status, created_at, updated_at) VALUES ('voucher', 'buyer', 6, 200, 'AVAILABLE', 1000, 1000)").run();
    }

    const originalBatch = db.batch.bind(db);
    let injected = false;
    db.batch = async (statements) => {
      if (!injected && statements.some(statement => /THEN 'LOCK' ELSE NULL/.test(statement._sql))) {
        injected = true;
        await engine.updateListingPrice({ userId: 'seller', listingId: listing.listingId, askA9Raw: String(250n * A9_RAW) }, 1002);
      }
      return originalBatch(statements);
    };
    await assert.rejects(
      () => engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: 'buyer', buyerWalletAddress: BUYER, currentRoundId: 6 }, 1003),
      { code: 'PRICE_CHANGED' },
    );
    assert.equal(injected, true);
    const row = await db.prepare('SELECT status, ask_a9_raw, buyer_user_id FROM quest_card_listings WHERE listing_id = ?').bind(listing.listingId).first();
    assert.equal(row.status, 'OPEN');
    assert.equal(row.ask_a9_raw, String(250n * A9_RAW));
    assert.equal(row.buyer_user_id, null);
    const events = await db.prepare("SELECT COUNT(*) AS count FROM quest_card_events WHERE card_id = ? AND event_type = 'LOCK'").bind(card.cardId).first();
    assert.equal(Number(events.count), 0);
    if (withVoucher) {
      const voucher = await db.prepare("SELECT status, used_listing_id FROM quest_card_discount_vouchers WHERE voucher_id = 'voucher'").first();
      assert.equal(voucher.status, 'AVAILABLE');
      assert.equal(voucher.used_listing_id, null);
    }

    const lock = await engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: 'buyer', buyerWalletAddress: BUYER, currentRoundId: 6 }, 1004);
    assert.equal(lock.listing.askA9Raw, String(250n * A9_RAW));
    assert.equal(BigInt(lock.dualTransferPlan.sellerTransfer.a9AmountRaw) + BigInt(lock.dualTransferPlan.teamFeeTransfer.a9AmountRaw), 250n * A9_RAW);
  });
}
