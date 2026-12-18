import assert from 'node:assert/strict';
import { test } from 'node:test';
import { A9_RAW, DEFAULT_TEAM_WALLET, QuestCardEngine } from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { createMiniflareD1, createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

const seller = `0:${'1'.repeat(64)}`;
const buyer = `0:${'2'.repeat(64)}`;
const alternate = `0:${'3'.repeat(64)}`;

async function exerciseLimit(engine, db = null) {
  const listings = [];
  for (let i = 0; i < 4; i++) {
    const card = await engine.mintCard({ userId: 'seller', walletAddress: seller, tier: 'T1', tradable: true }, 1000);
    const listing = await engine.createListing({ userId: 'seller', walletAddress: seller, cardId: card.cardId, askA9Raw: String(100n * A9_RAW) }, 1001);
    listings.push(listing.listingId);
  }
  const results = await Promise.allSettled(listings.slice(0, 3).map(listingId =>
    engine.lockListingForBuy({ listingId, buyerUserId: 'buyer', buyerWalletAddress: buyer }, 1010)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'BUYER_LOCK_LIMIT');
  const remaining = listings[results.findIndex(result => result.status === 'rejected')];
  await assert.rejects(engine.lockListingForBuy({ listingId: remaining, buyerUserId: 'buyer', buyerWalletAddress: alternate }, 1011), { code: 'BUYER_LOCK_LIMIT' });
  await assert.rejects(engine.lockListingForBuy({ listingId: remaining, buyerUserId: 'other', buyerWalletAddress: buyer }, 1011), { code: 'BUYER_LOCK_LIMIT' });
  if (db) {
    await db.prepare("INSERT INTO quest_card_discount_vouchers (voucher_id,user_id,valid_round_id,fee_bps,status,created_at,updated_at) VALUES ('voucher','buyer',1,200,'AVAILABLE',1000,1000)").run();
    await assert.rejects(engine.lockListingForBuy({ listingId: remaining, buyerUserId: 'buyer', buyerWalletAddress: buyer, currentRoundId: 1 }, 1011), { code: 'BUYER_LOCK_LIMIT' });
    const voucher = await db.prepare("SELECT status, used_listing_id FROM quest_card_discount_vouchers WHERE voucher_id = 'voucher'").first();
    assert.deepEqual(voucher, { status: 'AVAILABLE', used_listing_id: null });
  }
  const unlocked = await engine.lockListingForBuy({ listingId: remaining, buyerUserId: 'other', buyerWalletAddress: alternate }, 1011);
  assert.equal(unlocked.listing.status, 'LOCKED');
}

test('buyer lock limit applies to memory and migrated SQLite', async () => {
  await exerciseLimit(new QuestCardEngine({ teamWalletAddress: DEFAULT_TEAM_WALLET }));
  const db = createSqliteD1(MIGRATIONS);
  await exerciseLimit(new D1QuestCardEngine({ db, teamWalletAddress: DEFAULT_TEAM_WALLET }), db);
});

test('real D1 enforces the buyer lock limit during concurrent requests', async (t) => {
  const fixture = await createMiniflareD1(MIGRATIONS);
  if (!fixture) return t.skip('Miniflare is not installed');
  try {
    await exerciseLimit(new D1QuestCardEngine({ db: fixture.db, teamWalletAddress: DEFAULT_TEAM_WALLET }), fixture.db);
  } finally {
    await fixture.dispose();
  }
});
