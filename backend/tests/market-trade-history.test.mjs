import test from 'node:test';
import assert from 'node:assert/strict';
import { QuestCardEngine } from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { createApiRouter } from '../src/api.mjs';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';

const now = 1_800_000_000;
const samples = [
  { listingId: 'a', tier: 'T2', askA9Raw: '123456789012345678901', updatedAt: now - 10, status: 'FILLED' },
  { listingId: 'b', tier: 'T2', askA9Raw: '1000000000', updatedAt: now - 10, status: 'FILLED' },
  { listingId: 'c', tier: 'T2', askA9Raw: '2000000000', updatedAt: now - 6 * 86400, status: 'FILLED' },
  { listingId: 'old', tier: 'T2', askA9Raw: '3000000000', updatedAt: now - 7 * 86400 - 1, status: 'FILLED' },
  { listingId: 'other', tier: 'T3', askA9Raw: '4000000000', updatedAt: now - 20, status: 'FILLED' },
  { listingId: 'open', tier: 'T2', askA9Raw: '5000000000', updatedAt: now - 20, status: 'OPEN' },
];

async function makeEngine(kind) {
  if (kind === 'memory') {
    const engine = new QuestCardEngine();
    for (const record of samples) engine.listings.set(record.listingId, { ...record });
    return engine;
  }
  const db = createSqliteD1(kind === 'migrated' ? MIGRATIONS : FRESH_SCHEMA);
  for (const record of samples) {
    await db.prepare(`INSERT INTO quest_card_listings
      (listing_id, card_id, seller_user_id, seller_wallet_key, seller_wallet_address, tier, face_value_raw, ask_a9_raw, status, created_at, updated_at)
      VALUES (?, ?, 'seller', 'seller', 'seller', ?, '1', ?, ?, ?, ?)`)
      .bind(record.listingId, `card_${record.listingId}`, record.tier, record.askA9Raw, record.status, record.updatedAt, record.updatedAt).run();
  }
  return new D1QuestCardEngine({ db });
}

for (const backend of ['memory', 'schema', 'migrated']) {
  test(`${backend} trade history filters confirmed fills and keeps the time range across pages`, async () => {
    const engine = await makeEngine(backend);
    const first = await engine.listMarketTradeHistory({ tier: 'T2', period: '7d', limit: 1 }, now);
    assert.equal(first.rangeStart, now - 7 * 86400);
    assert.equal(first.rangeEnd, now);
    assert.equal(first.hasMore, true);
    assert.equal(first.items[0].listingId, 'b');
    const second = await engine.listMarketTradeHistory({ tier: 'T2', period: '7d', limit: 1, cursor: first.nextCursor }, now + 30);
    assert.equal(second.rangeEnd, now);
    assert.equal(second.items[0].listingId, 'a');
    assert.equal(second.items[0].askA9Raw, '123456789012345678901');
    const third = await engine.listMarketTradeHistory({ tier: 'T2', period: '7d', limit: 1, cursor: second.nextCursor }, now + 60);
    assert.deepEqual(third.items.map((item) => item.listingId), ['c']);
    assert.equal(third.hasMore, false);
    assert.equal(third.nextCursor, null);
    const today = await engine.listMarketTradeHistory({ tier: 'T2', period: 'today' }, now);
    assert.equal(today.rangeStart, Math.floor(now / 86400) * 86400);
    assert.deepEqual(today.items.map((item) => item.listingId), ['b', 'a']);
    assert.deepEqual((await engine.listMarketTradeHistory({ tier: 'T5' }, now)).items, []);
    await assert.rejects(engine.listMarketTradeHistory({ tier: 'T3', cursor: first.nextCursor }, now + 1), { code: 'BAD_REQUEST' });
    await assert.rejects(engine.listMarketTradeHistory({ tier: 'T2', period: 'month' }, now), { code: 'BAD_REQUEST' });
    await assert.rejects(engine.listMarketTradeHistory({ tier: 'T2', limit: 0 }, now), { code: 'BAD_REQUEST' });
    await assert.rejects(engine.listMarketTradeHistory({ tier: 'T2', cursor: 'invalid' }, now), { code: 'BAD_REQUEST' });
  });
}

test('public trade history route validates query and returns an API envelope', async () => {
  const engine = await makeEngine('schema');
  const router = createApiRouter({ questCardEngine: engine });
  const response = await router({ method: 'GET', pathname: '/api/market/trades', query: { tier: 'T2', period: '7d' }, headers: {}, nowSec: now });
  assert.equal(response.status, 200);
  assert.equal(response.body.data.items.length, 3);
  const bad = await router({ method: 'GET', pathname: '/api/market/trades', query: { tier: 'T9' }, headers: {}, nowSec: now });
  assert.equal(bad.status, 400);
});

test('live trade history does not report an empty in-memory store as real market data', async () => {
  const engine = new QuestCardEngine({ requireOnchainVerification: true });
  const router = createApiRouter({ questCardEngine: engine });
  const response = await router({ method: 'GET', pathname: '/api/market/trades', query: { tier: 'T2' }, headers: {}, nowSec: now });
  assert.equal(response.status, 503);
  assert.equal(response.body.error.code, 'TRADE_HISTORY_UNAVAILABLE');
});
