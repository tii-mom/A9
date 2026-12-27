import test from 'node:test';
import assert from 'node:assert/strict';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { readVaultActivity } from '../src/vault-activity.mjs';
import { addressAliases } from '../src/ton-address.mjs';
import { createSqliteD1, createMiniflareD1, MIGRATIONS } from './helpers/test-env.mjs';

const user = '0:' + 'a'.repeat(64);
const other = '0:' + 'b'.repeat(64);
const args = { accountId: user, walletKey: user };
const inventory = db => new D1QuestCardEngine({ db }).listUserCards(user, { reconcileExpired: false });

test('inventory and activity each use one read batch, preserve wallet identity and reject incomplete claims', async () => {
  const db = createSqliteD1(MIGRATIONS);
  await db.prepare("INSERT INTO quest_card_newbie_claims(user_id,card_count,claimed_at) VALUES(?,20,1)").bind(user).run();
  await db.prepare(`INSERT INTO quest_cards(card_id,owner_user_id,owner_wallet_key,tier,face_value_raw,source_kind,created_at,updated_at)
    VALUES('c',?,?,'T1','1','CHEST',10,10)`).bind(user, other).run();
  const quota = await new D1QuestCardEngine({ db }).getNewbieQuota();
  const before = db.dump();
  let batches = 0;
  const strict = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      stmt.first = stmt.all = () => assert.fail('unexpected standalone read');
      return stmt;
    },
    batch(stmts) { batches++; return db.batch(stmts); },
  };
  const result = await inventory(strict);
  assert.equal(result.newbieClaimed, true);
  assert.deepEqual(result.newbieQuota, quota);
  assert.deepEqual([result.cards[0].ownerUserId, result.cards[0].ownerWalletKey], [user, other]);
  assert.equal(batches, 1);
  await readVaultActivity(strict, args);
  assert.equal(batches, 2);
  assert.equal(db.dump(), before);
  strict.batch = async stmts => {
    const rows = await db.batch(stmts);
    rows[1].results = [];
    return rows;
  };
  await assert.rejects(inventory(strict), {code: 'CARD_READ_UNAVAILABLE'});
});

test('only optional missing tables allow a fallback, required reads always fail closed', async () => {
  const db = createSqliteD1(MIGRATIONS);
  db.exec('DROP TABLE warmup_reward_eligibilities; DROP TABLE quest_card_promo_quotas');
  const result = await inventory(db);
  assert.equal(result.newbieClaimed, false);
  assert.equal(result.newbieQuota, null);
  assert.deepEqual(await readVaultActivity(db, args), { items: [], nextCursor: null });
  db.exec('DROP TABLE quest_card_newbie_claims; DROP TABLE warmup_reservations');
  await assert.rejects(inventory(db), /no such table: quest_card_newbie_claims/);
  await assert.rejects(readVaultActivity(db, args), /no such table: warmup_reservations/);
});

test('vault receipt pages merge aliases with keyed orders, never accept a mismatching explicit owner', async () => {
  const db = createSqliteD1(MIGRATIONS);
  for (const [id, key, addr] of [['a', user, user], ['b', null, addressAliases(user)[1]],
    ['c', user, user], ['d', null, user.toUpperCase()], ['e', other, user], ['f', null, other]]) {
    await db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
      VALUES(?,?,?,'1','1',?,'COMPLETED',55,55)`).bind(id, addr, key, id).run();
  }
  db.exec('ANALYZE');
  const ids = [];
  let cursor;
  do {
    const page = await readVaultActivity(db, { ...args, category: 'chest', limit: 1, cursor });
    ids.push(page.items[0].id);
    cursor = page.nextCursor;
  } while (cursor && ids.length < 6);
  assert.deepEqual(ids, ['order:d','order:c','order:b','order:a']);
});

test('local D1 bounds receipt lookups to a page and runs the inventory projection', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('Miniflare is not installed');
  t.after(() => local.dispose());
  const { db } = local;
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    SELECT 'o'||i,?,?,'1','1','m'||i,'EXPIRED',i,i FROM n`).bind(user,user).run();
  let reads = 0;
  const tracked = {
    prepare: sql => db.prepare(sql),
    async batch(stmts) {
      const result = await db.batch(stmts);
      for (const row of result) reads += row.meta.rows_read;
      return result;
    },
  };
  const page = await readVaultActivity(tracked, { ...args, category: 'chest', limit: 10 });
  assert.equal(page.items[0].id, 'order:o2000');
  assert.ok(reads > 0 && reads < 70, `read ${reads} rows to show 10`);
  // Even a full page belonging to another wallet must not force an
  // expensive intermediate list or return entries from the large account.
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20)
    INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    SELECT 's'||i,?,?,'1','1','s'||i,'EXPIRED',i,i FROM n`).bind(other,other).run();
  reads = 0;
  const small = await readVaultActivity(tracked,{accountId:other,walletKey:other,category:'chest',limit:20});
  assert.equal(small.items.length,20);
  assert.ok(small.items.every(row=>row.id.startsWith('order:s')));
  assert.ok(reads > 0 && reads < 70, `read ${reads} rows to show 20 small-account orders`);
  // Refunds for unrelated orders must not cause one full index scan per item.
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
    INSERT INTO presale_payouts(payout_id,order_id,kind,recipient,amount,query_id,status,tx_hash,created_at,updated_at)
    SELECT 'p'||i,'o'||i,'REFUND','recipient','1','q'||i,'CONFIRMED','hash'||i,i,i FROM n`).run();
  reads = 0;
  assert.deepEqual(await readVaultActivity(tracked,{accountId:other,walletKey:other,category:'chest',limit:20}), small);
  assert.ok(reads > 0 && reads < 1200, `read ${reads} rows with 1000 unrelated refunds`);
  // A page with a refund for every order must still seek directly to the
  // original transactions rather than rescanning the later global history.
  await db.prepare(`UPDATE presale_payouts SET order_id='s'||substr(payout_id,2) WHERE updated_at<=20`).run();
  reads = 0;
  const refunded = await readVaultActivity(tracked,{accountId:other,walletKey:other,category:'chest',limit:20});
  assert.deepEqual(refunded.items.map(r=>r.detail.refundHash), small.items.map(r=>'hash'+r.id.slice('order:s'.length)));
  assert.ok(reads > 0 && reads < 1300, `read ${reads} rows with 20 refunded orders`);
  // All of the page's refunds now sit at the front of the time index.
  await db.prepare(`UPDATE presale_payouts SET updated_at=2000+updated_at WHERE updated_at<=20`).run();
  reads = 0;
  const latest = await readVaultActivity(tracked,{accountId:other,walletKey:other,category:'chest',limit:20});
  assert.deepEqual(latest,refunded);
  assert.ok(reads > 0 && reads < 400, `read ${reads} rows for a page of recent refunds`);
  // A newer unrelated row pushes one match just beyond the probe.
  await db.prepare("UPDATE presale_payouts SET updated_at=3000 WHERE payout_id='p1000'").run();
  assert.deepEqual(await readVaultActivity(tracked,{accountId:other,walletKey:other,category:'chest',limit:20}), refunded);
  assert.deepEqual((await inventory(db)).newbieQuota, await new D1QuestCardEngine({db}).getNewbieQuota());
});

test('compact inventory preserves distinct wallet keys, raw amounts, source text and card flags', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const keys = [user, other, '1', null, ''];
  const amount = '009007199254740993001234567890';
  const reference = '箱子 "quote" \\ test\nsource';
  for (const [i, key] of keys.entries()) {
    await db.prepare(`INSERT INTO quest_cards(card_id,serial_no,owner_user_id,owner_wallet_key,
      tier,face_value_raw,tradable,fusable,source_kind,source_ref,status,locked_round_id,created_at,updated_at)
      VALUES(?,?,?,?,'T2',?,?,?,'CHEST',?,'LOCKED_IN_ROUND',17,10,12)`)
      .bind('c'+i,i+1,user,key,amount,i%2,(i+1)%2,reference).run();
  }
  const batch = db.batch;
  let payload;
  db.batch = async statements => {
    const result = await batch(statements);
    payload = JSON.stringify(result[0].results);
    return result;
  };
  const before = db.dump();
  const { cards } = await inventory(db);
  assert.equal(payload.includes(user), false);
  assert.equal(cards.length, keys.length);
  for (const [i, card] of cards.entries()) {
    assert.deepEqual([card.cardId, card.serialNo, card.ownerUserId, card.ownerWalletKey], ['c'+i, i+1, user, keys[i] || null]);
    assert.deepEqual([card.tier, card.faceValueRaw, card.tradable, card.fusable], ['T2', amount, i%2 === 1, i%2 === 0]);
    assert.deepEqual([card.sourceKind, card.sourceRef, card.status, card.lockedRoundId, card.createdAt, card.updatedAt],
      ['CHEST', reference, 'LOCKED_IN_ROUND', 17, 10, 12]);
  }
  assert.equal(before, db.dump());
});

test('only explicitly marked, canonical cards can omit ownership and lock fields', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const price = '100000000000';
  const cases = [
    ['plain',user,'T1',price,'OWNED',null,1],
    ['locked',other,'T1',price,'LOCKED_IN_ROUND',4,2],
    ['same',user,'T1','0'+price,'OWNED',null,1],
    ['unknown',user,'legacy',price,'OWNED',null,1],
    ['moved',other,'T1',price,'OWNED',null,1],
    ['zero',user,'T1','0','OWNED',null,1],
    ['different-time',user,'T1',price,'OWNED',null,2],
    ['retained-lock',user,'T1',price,'OWNED',4,1],
  ];
  for (const [id,wallet,tier,amount,status,lock,updated] of cases) {
    await db.prepare("INSERT INTO quest_cards(card_id,owner_user_id,owner_wallet_key,tier,face_value_raw,source_kind,status,locked_round_id,created_at,updated_at) VALUES(?,?,?,?,?,'CHEST',?,?,1,?)")
      .bind(id,user,wallet,tier,amount,status,lock,updated).run();
  }
  const batch = db.batch;
  let tuples, corrupt;
  db.batch = async stmts => {
    const rows = await batch(stmts);
    tuples = Object.fromEntries(rows[0].results.map(({card}) => {
      const data = JSON.parse(card);
      return [data[0],data];
    }));
    if (corrupt) rows[0].results[0].card = JSON.stringify(corrupt);
    return rows;
  };
  const { cards } = await inventory(db);
  assert.equal(cards.length,cases.length);
  for (const [id,wallet,tier,amount,status,lock,updated] of cases) {
    const c = cards.find(row => row.cardId === id);
    assert.deepEqual([c.ownerWalletKey,c.tier,c.faceValueRaw,c.status,c.lockedRoundId,c.updatedAt],
      [wallet,tier,amount,status,lock,updated]);
    assert.equal(tuples[id].length,id==='plain'?9:13);
  }
  assert.equal(tuples.plain[8],0);
  for (const bad of [tuples.locked.slice(0,8),tuples.locked.slice(0,9),tuples.zero.slice(0,9),
    tuples.plain.with(2,['T1']),tuples.plain.with(2,'legacy'),tuples.plain.with(2,'__proto__'),tuples.plain.with(8,'0')]) {
    corrupt = bad;
    await assert.rejects(inventory(db),{code:'CARD_READ_UNAVAILABLE'});
  }
});
