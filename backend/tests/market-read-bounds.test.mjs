import test from 'node:test';
import assert from 'node:assert/strict';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { QuestCardEngine, encodeMarketCursor } from '../src/quest-card-engine.mjs';
import { createSqliteD1, createMiniflareD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';

const readOnly = { reconcileExpired: false };
const listings = `INSERT INTO quest_card_listings
  (listing_id,card_id,seller_user_id,buyer_user_id,seller_wallet_key,seller_wallet_address,
   tier,face_value_raw,ask_a9_raw,status,created_at,updated_at)`;

for (const schema of [FRESH_SCHEMA, MIGRATIONS]) {
  const name = schema === FRESH_SCHEMA ? 'fresh' : 'migrated';
  test(`${name} market orders merge roles once, page tied timestamps and never include other users`, async () => {
    const db = createSqliteD1(schema);
    const engine = new D1QuestCardEngine({ db });
    const mine = extra => engine.listUserMarketOrders({ userId: 'me', limit: 2, ...readOnly, ...extra });
    for (const [id, seller, buyer, status, time] of [
      ['a', 'a', 'me', 'FILLED', 9], ['b', 'me', null, 'OPEN', 10], ['c', 'me', 'me', 'FILLED', 10],
      ['d', 'd', 'me', 'FILLED', 10], ['z', 'a', 'b', 'FILLED', 12],
    ]) {
      await db.prepare(`${listings} VALUES(?,?,?,?,'w','w','T2','1','123456789012345678901',?,?,?)`)
        .bind(id, id, seller, buyer, status, time, time).run();
    }
    const before = db.dump();
    const page = await mine();
    const next = await mine({ cursor: page.nextCursor, offset: 100 });
    const offset = await mine({ offset: page.nextOffset });
    assert.deepEqual(next.items, offset.items);
    assert.deepEqual([next.nextCursor, next.nextOffset, next.offset], [null, null, 0]);
    assert.deepEqual([...page.items, ...next.items].map(r => [r.listingId, r.role]),
      [['d','buyer'], ['c','seller'], ['b','seller'], ['a','buyer']]);
    const filtered = await mine({ status: 'FILLED', cursor: page.nextCursor });
    assert.deepEqual(filtered.items.map(r => r.listingId), ['a']);
    assert.deepEqual((await mine({ status: "' OR 1=1 --" })).items, []);
    await assert.rejects(mine({ cursor: 'bad' }), { code: 'BAD_REQUEST' });
    assert.equal(db.dump(), before);
  });

  test(`${name} same-second card order is stable across filtered query plans`, async () => {
    const db = createSqliteD1(schema);
    const engine = new D1QuestCardEngine({db});
    for (const [id,status] of [['z','OWNED'],['a','OWNED'],['b','LISTED']]) {
      await db.prepare(`INSERT INTO quest_cards
        (card_id,owner_user_id,tier,status,source_kind,face_value_raw,created_at,updated_at)
        VALUES (?,'me','T1',?,'CHEST','1',100,100)`).bind(id,status).run();
    }
    for (const filter of [{}, {tier:'T1'}, {status:'OWNED',tier:'T1'}]) {
      const {cards} = await engine.listUserCards('me', {...readOnly,...filter});
      assert.deepEqual(cards.map(c=>c.cardId), filter.status ? ['z','a'] : ['b','z','a']);
    }
  });

  test(`${name} inventory reads only matching rows, counts filtered cards and preserves empty validation`, async () => {
    const db = createSqliteD1(schema);
    const engine = new D1QuestCardEngine({ db });
    const mine = extra => engine.listUserCards('me', { ...readOnly, ...extra });
    for (const [id, owner, tier, status, tradable, fusable] of [
      [1,'me','T1','OWNED',0,1], [2,'me','T1','OWNED',1,0], [3,'me','T1','LISTED',1,1],
      [4,'me','T2','OWNED',1,1], [5,'me','T1','FUSED_BURNED',1,1], [6,'other','T1','OWNED',1,1],
      [7,'me','T1','CONSUMED',1,1], [8,'me','__proto__','OWNED',1,1],
    ]) {
      await db.prepare(`INSERT INTO quest_cards
        (card_id,owner_user_id,tier,status,tradable,fusable,source_kind,face_value_raw,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'CHEST','1',?,?)`).bind(String(id), owner, tier, status, tradable, fusable, id, id).run();
    }
    const before = db.dump();
    let cardRows = 0;
    const batch = db.batch;
    db.batch = async stmts => {
      const result = await batch(stmts);
      cardRows = result[0].results.length;
      return result;
    };
    const all = await mine();
    assert.deepEqual(all.cards.map(c => c.cardId), ['8','7','4','3','2','1']);
    assert.deepEqual(all.summaryByTier.T1, { owned: 2, tradableOwned: 1, fusableOwned: 1, listed: 1 });
    assert.equal(all.summaryByTier.T2.owned, 1);
    assert.deepEqual(Object.keys(all.summaryByTier), ['T1','T2','T3','T4','T5']);
    const filtered = await mine({ status: 'OWNED', tier: ' t1 ' });
    assert.equal(cardRows, 2);
    assert.deepEqual(filtered.cards.map(c => c.cardId), ['2','1']);
    assert.equal(filtered.summaryByTier.T1.listed, 0);
    assert.equal(filtered.summaryByTier.T2.owned, 0);
    assert.deepEqual((await mine({ status: 'FUSED_BURNED' })).cards, []);
    assert.deepEqual((await mine({ status: 'UNKNOWN', tier: 'T9' })).cards, []);
    await assert.rejects(mine({ tier: 'T9' }), { code: 'INVALID_TIER' });
    assert.equal(cardRows, 1);
    assert.equal(db.dump(), before);
  });
}

test('local D1 reads stay bounded on the first and deep pages of both order indexes and trade history', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('Miniflare is not installed');
  t.after(() => local.dispose());
  const { db } = local;
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    ${listings} SELECT printf('l%04d',i), 'c'||i, CASE WHEN i%2=0 THEN 'me' ELSE 'other' END,
    CASE WHEN i%2=1 THEN 'me' ELSE 'other' END, 'w','w','T1','1','2','FILLED',i/2,i/2 FROM n`).run();
  const rowsRead = [];
  const engine = new D1QuestCardEngine({ db: { prepare: sql => ({ bind: (...args) => ({
    async all() {
      const result = await db.prepare(sql).bind(...args).all();
      rowsRead.push(result.meta.rows_read);
      return result;
    },
  }) }) } });
  const orders = extra => engine.listUserMarketOrders({ userId: 'me', limit: 10, ...readOnly, ...extra });
  assert.equal((await orders()).items[0].listingId, 'l2000');
  const boundary = { listingId: 'l0201' };
  const page = await orders({ cursor: encodeMarketCursor({ ...boundary, createdAt: 100 }) });
  const trades = await engine.listMarketTradeHistory({ tier: 'T1', limit: 10,
    cursor: encodeMarketCursor({ ...boundary, filledAt: 100, rangeEnd: 1200, tier: 'T1', period: '7d' }) }, 1300);
  assert.equal(page.items[0].listingId, 'l0200');
  assert.deepEqual(page.items.map(r => r.listingId), trades.items.map(r => r.listingId));
  assert.equal(rowsRead.length, 3);
  for (const n of rowsRead) assert.ok(n > 0 && n < 100, `10 requested, D1 read ${n} rows`);
});

test('local D1 open listings seek through tied prices and continue into longer prices in one batch', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('Miniflare is not installed');
  t.after(() => local.dispose());
  const { db } = local;
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    ${listings} SELECT printf('l%04d',i), 'c'||i,'me',NULL,'w','w','T1','1',
    CASE WHEN i<=1800 THEN '9' ELSE '10' END,'OPEN',i/4,i FROM n`).run();
  const reads = [];
  const engine = new D1QuestCardEngine({ db: {
    prepare: sql => db.prepare(sql),
    async batch(stmts) {
      const result = await db.batch(stmts);
      assert.equal(stmts.length, 3);
      reads.push(result[0].meta.rows_read);
      return result;
    },
  } });
  for (const tier of [null, 'T1']) {
    const cursor = encodeMarketCursor({ ask: '9', createdAt: 449, listingId: 'l1797' });
    const first = await engine.listMarketListings({ ...readOnly, tier, cursor, limit: 10, offset: 900 });
    const second = await engine.listMarketListings({ ...readOnly, tier, cursor: first.nextCursor, limit: 10 });
    assert.equal(first.totalOpen, 2000);
    assert.deepEqual([...first.items, ...second.items].map(x => x.listingId),
      Array.from({ length: 20 }, (_, i) => 'l' + (1798 + i)));
  }
  assert.equal(reads.length, 4);
  await db.prepare("UPDATE quest_card_listings SET tier='T4' WHERE listing_id='l2000'").run();
  const after = (ask, createdAt, listingId, tier) => engine.listMarketListings({
    ...readOnly, tier, limit: 10, cursor: encodeMarketCursor({ ask, createdAt, listingId }),
  });
  for (const analyzed of [false, true]) {
    if (analyzed) await db.prepare('ANALYZE quest_card_listings').run();
    const shallow = await after('9', 2, 'l0010');
    assert.equal(shallow.items[0].listingId, 'l0011');
    assert.equal(shallow.floorByTier.T4.floorA9Raw, '10');
    const sparse = await after('9', 2, 'l0010', 'T4');
    assert.deepEqual(sparse.items.map(x => x.listingId), ['l2000']);
    assert.equal(sparse.nextCursor, null);
    const exhausted = await after('10', 500, 'l2000', 'T4');
    assert.deepEqual(exhausted.items, []);
    assert.equal(exhausted.totalOpen, 1);
    // T4 follows T1 in the index. The last T1 row and the empty page
    // after it should each require at most three reads.
    const last = await after('10', 499, 'l1998', 'T1');
    assert.deepEqual(last.items.map(x => x.listingId), ['l1999']);
    assert.equal(last.nextCursor, null);
    assert.deepEqual((await after('10', 499, 'l1999', 'T1')).items, []);
    for (const n of reads.slice(-2)) assert.ok(n <= 3, `tail read ${n} rows`);
  }
  for (const n of reads) assert.ok(n > 0 && n <= 15, `10 requested, page read ${n} rows`);
});

test('listing seeks preserve binary prefixes, embedded NUL, Unicode and price-length transitions', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const engine = new D1QuestCardEngine({ db });
  const ids = ['a', 'a\0', 'a\0b', 'a\x01', 'aé', 'a中', 'a\uffff', 'a😀', '10'];
  for (const [index, id] of ids.entries()) {
    await db.prepare(`${listings} VALUES (?,?,'me',NULL,'w','w','T5','1',?,'OPEN',1,1)`)
      .bind(id, 'c' + index, id === '10' ? '10' : '9').run();
  }
  for (const tier of [null, 'T5']) {
    let cursor = null;
    for (const id of ids) {
      const page = await engine.listMarketListings({ ...readOnly, tier, cursor, limit: 1 });
      assert.deepEqual(page.items.map(x => x.listingId), [id]);
      cursor = page.nextCursor;
    }
    assert.equal(cursor, null);
  }
});

test('market projections preserve the full response fields and cursor format in both stores', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const memory = new QuestCardEngine();
  const big = '123456789012345678900';
  for (const [id, tier, ask, status] of [
    ['a','T4',big,'OPEN'], ['b','T1','10','OPEN'], ['c','T1','9','OPEN'],
    ['d','T1','9','OPEN'], ['e','T4','3','FILLED'], ['f','T1','1','CANCELLED'],
  ]) {
    memory.listings.set(id, { listingId:id, cardId:id, tier, status, askA9Raw:ask, createdAt:5, updatedAt:5 });
    await db.prepare(`${listings} VALUES (?,?,'me',NULL,'w','w',?,'1',?,?,5,5)`).bind(id,id,tier,ask,status).run();
  }
  for (const store of [memory, new D1QuestCardEngine({ db })]) {
    const read = args => store.listMarketListings({ ...readOnly, roundId:3, limit:1, ...args }, 100);
    const full = await read();
    assert.equal(full.totalOpen, 4);
    assert.equal(full.tradeHistory.length, 1);
    const prices = await read({ view:'floors' });
    assert.deepEqual(Object.values(prices.floorByTier).map(x => x.floorA9Raw), ['9',null,null,big,null]);
    const after = { cursor:full.nextCursor, offset:2000 };
    for (const args of [{}, {tier:' t1 '}, {offset:2}, after, { ...after,tier:'T4' }, {tier:'T2'}]) {
      const { items, limit, offset, nextOffset, nextCursor } = await read(args);
      assert.deepEqual(await read({ ...args, view:'page' }), { items, limit, offset, nextOffset, nextCursor });
      assert.deepEqual(await read({ ...args, view:'floors' }), prices);
    }
    for (const view of ['page','floors']) {
      await assert.rejects(read({ view, cursor:'bad' }), { code:'BAD_REQUEST' });
      await assert.rejects(read({ view, tier:'T9' }), { code:'INVALID_TIER' });
    }
  }
});

test('market projections reconcile before reading, reject incomplete batches and refresh after repricing', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const engine = new D1QuestCardEngine({ db });
  const batch = db.batch;
  const reads = [];
  db.batch = async stmts => {
    reads.push(stmts.map(s => s._sql.trim().split(' ')[0]));
    return batch(stmts);
  };
  await db.prepare(`${listings} VALUES ('l','c','s',NULL,'w','w','T1','1','4','OPEN',5,5)`).run();
  for (const view of ['page','floors']) {
    const read = () => engine.listMarketListings({ view, roundId:2 }, 100);
    for (const ask of ['10','9']) {
      await db.prepare('UPDATE quest_card_listings SET ask_a9_raw=?').bind(ask).run();
      const data = await read();
      assert.equal(view === 'floors' ? data.floorByTier.T1.floorA9Raw : data.items[0].askA9Raw, ask);
      assert.deepEqual(reads.splice(0), [['UPDATE','UPDATE'],['SELECT']]);
    }
    const bad = [null, { success:false, results:[] }];
    if (view === 'floors') bad.push({ results:[] }, { results:[{ T1:'9' }] });
    const wrapped = db.batch;
    for (const result of bad) {
      db.batch = async stmts => stmts.length === 1 ? [result] : batch(stmts);
      await assert.rejects(read(), { code:'CARD_READ_UNAVAILABLE' });
    }
    db.batch = wrapped;
  }
});

test('local D1 projected listings read just the requested page or one floor per active tier', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('Miniflare is not installed');
  t.after(() => local.dispose());
  const { db } = local;
  const reads = [];
  const engine = new D1QuestCardEngine({ db: {
    prepare: sql => db.prepare(sql),
    async batch(stmts) {
      const rows = await db.batch(stmts);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].meta.rows_written, 0);
      reads.push(rows[0].meta.rows_read);
      return rows;
    },
  } });
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    ${listings} SELECT 'l'||i,'c'||i,'me',NULL,'w','w','T'||(i%5+1),'1',i,'OPEN',1,1 FROM n`).run();
  for (const analyze of [false,true]) {
    if (analyze) await db.prepare('ANALYZE quest_card_listings').run();
    const read = view => engine.listMarketListings({ ...readOnly, view, roundId:1, limit:10 });
    const prices = await read('floors');
    assert.deepEqual(Object.values(prices.floorByTier).map(x => x.floorA9Raw), ['5','1','2','3','4']);
    assert.equal((await read('page')).items.length, 10);
    assert.deepEqual(reads.splice(0), [5,11]);
  }
});
