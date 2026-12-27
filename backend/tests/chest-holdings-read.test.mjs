import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { handleChestPresaleRoutes } from '../src/routes/chest-presale-routes.mjs';
import { addressAliases } from '../src/ton-address.mjs';
import { summarizeUserChestHoldings } from '../src/chest-engine.mjs';

const owner = '0:' + 'ff'.repeat(32);
const other = '0:' + '11'.repeat(32);
const store = db => new D1PresaleStore({ db, hotWalletAddress: '0:' + 'aa'.repeat(32) });

for (const [name, schema] of Object.entries({ fresh: FRESH_SCHEMA, migrated: MIGRATIONS })) {
  test(`[${name}] chest inventory matches full order history without fetching delivery or quotes`, async () => {
    const db = createSqliteD1(schema);
    const add = (id, key, address, amount, status = 'COMPLETED', sku = null) =>
      db.prepare(`INSERT INTO presale_orders
        (order_id,wallet_key,wallet_address,ton_nano,status,sku_id,memo,a9_amount_raw,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'999999999999999999999999',1,2)`)
        .bind(id, key, address, amount, status, sku, id).run();
    await add('sku', owner, other, '990000000', 'COMPLETED', 'chest_gold');
    await add('alias', null, addressAliases(owner)[2].replace(/_/g, '/'), '0004990000000');
    await add('raw', null, owner.toUpperCase(), ' +990000000 ');
    await add('boost', owner, owner, '19990000000');
    await add('other', other, owner, '99990000000');
    await add('legacy-other', null, other, 'bad');
    await add('legacy-one', null, '1', 'bad');
    await add('empty-key', '', owner, '500000000000');
    await add('unknown', owner, owner, '100000000000000000000000000000');
    for (const status of ['REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE','EXPIRED','FAILED',
      'NEEDS_REVIEW','PAYOUT_SENT','PAID_A9','CANCELLED','PENDING_TON']) {
      await add(status, owner, owner, '990000000', status);
    }
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<800)
      INSERT INTO presale_orders(order_id,wallet_key,wallet_address,ton_nano,status,memo,a9_amount_raw,created_at,updated_at)
      SELECT 'o'||i, '${owner}', '${owner}', '990000000', 'EXPIRED', 'm'||i, '100', 1, 2 FROM n`);
    const before = db.dump();
    const presale = store(db);
    const full = await presale.listOrders(owner);
    const sql = [];
    const projected = await store({ prepare(q) { sql.push(q); return db.prepare(q); } }).listChestHoldingOrders(owner);
    assert.equal(sql.length, 1);
    assert.doesNotMatch(sql[0], /SELECT\s+\*|quest_card_|checkout_quote|\bmemo\b/i);
    assert.equal(projected.length, 5);
    const summary = orders => summarizeUserChestHoldings({
      completedShopOrders: orders, shopChests: [{orderId:'boost',tier:'platinum',status:'ACTIVE'}],
    });
    assert.deepEqual(summary(projected), summary(full));
    assert.deepEqual(summary(projected), {bronze:1,silver:1,gold:1,platinum:1,diamond:0,legendary:0,total:4,distinctTypes:4});
    assert.equal(before, db.dump());
    for (const col of ['ton_nano', 'a9_amount_raw', 'bonus_a9_raw', 'refund_ton_nano']) {
      db.exec(`UPDATE presale_orders SET ${col}='bad' WHERE order_id='REFUNDED'`);
      await assert.rejects(presale.listOrders(owner), SyntaxError);
      await assert.rejects(presale.listChestHoldingOrders(owner), SyntaxError);
      // The SQLite adapter may truncate the value on read. A later invalid field must still fail.
      db.exec(`UPDATE presale_orders SET ${col}='0',ton_nano='123'||char(0),refund_ton_nano='bad' WHERE order_id='REFUNDED'`);
      await assert.rejects(presale.listOrders(owner), SyntaxError);
      await assert.rejects(presale.listChestHoldingOrders(owner), SyntaxError);
      db.exec("UPDATE presale_orders SET ton_nano='0',refund_ton_nano='0' WHERE order_id='REFUNDED'");
    }
  });
}

test('completed orders avoid repeated wallet data and keep exact IDs and large amounts', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const id = '宝箱"\\';
  const amount = '900719925474099300000001';
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200)
    INSERT INTO presale_orders(order_id,wallet_key,wallet_address,ton_nano,status,memo,a9_amount_raw,created_at,updated_at)
    SELECT ?||i,?,?,?,'COMPLETED','m'||i,'0',1,2 FROM n`).bind(id,owner,owner,amount).run();
  let query;
  const orders = await store({prepare(sql) { query = sql; return db.prepare(sql); }}).listChestHoldingOrders(owner);
  assert.equal(orders.length, 200);
  assert.deepEqual(orders.find(o => o.orderId === id+'1'), {orderId:id+'1',status:'COMPLETED',skuId:null,tonNano:amount});
  const { results } = await db.prepare(query).bind(owner).all();
  const payload = JSON.stringify(results);
  assert.equal(results.length, orders.length);
  assert.ok(!payload.includes(owner));
  assert.ok(Buffer.byteLength(payload) < 128 * orders.length);

  // SQLite allows BLOBs even in TEXT columns. Another wallet's bad legacy data must stay isolated.
  db.exec("UPDATE presale_orders SET wallet_key=NULL,wallet_address='other',ton_nano=X'FF' WHERE memo='m1'");
  assert.equal((await store(db).listChestHoldingOrders(owner)).length, 199);
});

test('chest inventory supports old orders before the SKU and bonus columns', async () => {
  for (const n of [4, 12]) {
    const db = createSqliteD1(MIGRATIONS.slice(0,n));
    await db.prepare(`INSERT INTO presale_orders
      (order_id,wallet_key,wallet_address,ton_nano,status,memo,a9_amount_raw,created_at,updated_at)
      VALUES('a',?,?,'990000000','COMPLETED','memo','100',1,2)`).bind(owner,owner).run();
    const presale = store(db);
    assert.equal(await presale.listChestOrdersWithoutRecovery(owner), null);
    assert.deepEqual(await presale.listChestHoldingOrders(owner), await presale.listOrders(owner));
    assert.deepEqual(await presale.repo.listOrdersByWallet(owner, {boostRecovery:true}), await presale.repo.listOrdersByWallet(owner));
  }
});

test('both chest stores reject ineligible assists before writes and preserve group order', async () => {
  const { ChestEngine, CHEST_MALL_CATALOG, shopChestSpec } = await import('../src/chest-engine.mjs');
  for (const sku of Object.values(CHEST_MALL_CATALOG)) assert.equal(shopChestSpec(sku.tier), sku);
  const memory = new ChestEngine();
  const d1 = new D1ChestEngine({db:{prepare(){ assert.fail('unexpected database access'); }}});
  const target = { chestId:'a', source:'FREE_TIER', ownerUserId:'alice', ownerWalletKey:owner,
    requiredAssists:2, currentAssists:0, status:'ACTIVE' };
  const input = { chestId:'a', helperUserId:'bob', helperWalletAddress:other, walletActive:true };
  for (const [fields, helper, code] of [
    [{},{walletActive:false},'WALLET_NOT_ACTIVE'],
    [{source:'SHOP_BOOST', expiresAt:1},{},'ASSIST_NOT_ALLOWED'],
    [{source:'WARMUP_ROUND'},{},'ASSIST_NOT_ALLOWED'],
    [{status:'LOCKED'},{},'CHEST_LOCKED'],
    [{status:'EXPIRED'},{},'CHEST_CLOSED'],
    [{currentAssists:2},{},'ASSIST_FULL'],
    [{},{helperUserId:'alice'},'SELF_ASSIST_FORBIDDEN'],
    [{},{helperWalletAddress:owner},'SELF_ASSIST_FORBIDDEN'],
  ]) {
    const chest = Object.freeze({...target,...fields});
    memory.chests.set('a', chest);
    d1.getChest = async () => chest;
    for (const engine of [memory,d1]) await assert.rejects(engine.assistChest({...input,...helper},100),{code});
  }
  assert.deepEqual(memory.assists,[]);
  memory.chests.clear();
  const rows = ['FREE_TIER','SHOP_BOOST','WARMUP_ROUND','SHOP_BOOST','WARMUP_ROUND','FREE_TIER']
    .map((source,i)=>({source,chest_id:String(i),owner_user_id:'alice',tier:'bronze',created_at:1}));
  for (const row of rows) memory.chests.set(row.chest_id,{...target,chestId:row.chest_id,source:row.source,createdAt:1});
  d1.db.prepare = () => ({bind:()=>({all:async()=>({results:rows})})});
  for (const engine of [memory,d1]) {
    const groups = await engine.listUserChests('alice');
    const ids = group => group.map(c=>c.chestId);
    assert.deepEqual(ids(groups.freeChests),['0','5']);
    assert.deepEqual(ids(groups.shopChests),['3','1']);
    assert.deepEqual(ids(groups.warmupChests),['4','2']);
  }
});

for (const [name, schema] of Object.entries({ fresh: FRESH_SCHEMA, migrated: MIGRATIONS })) {
  test(`[${name}] wallet BOOST recovery keeps the full-history order and validates before creating any chest`, async () => {
    const db = createSqliteD1(schema);
    const calls = [];
    const engine = new D1PresaleStore({ db, hotWalletAddress: other, chestEngine: {
      async createShopBoostChest(order, time) { calls.push({ order, time }); return order; },
    } });
    const aliases = addressAliases(owner);
    const add = (id, key, address, mode, rolled, status, account = null, nano = '000990000000') =>
      db.prepare(`INSERT INTO presale_orders
        (order_id,wallet_key,wallet_address,ton_nano,status,memo,a9_amount_raw,created_at,updated_at,
         open_mode,bonus_rolled,tg_user_id,expires_at)
        VALUES(?,?,?,?,?,?,'99999999999999999999999',100,100,?,?,?,?)`)
        .bind(id,key,address,nano,status,id,mode,rolled,account,1000-Number(id)).run();
    await add('1',null,aliases[2].replace(/_/g,'/'),'BOOST',0,'COMPLETED');
    await add('2',owner,aliases[1],'BOOST',0,'COMPLETED','12345');
    await add('3',other,owner,'BOOST',0,'COMPLETED');
    await add('4',null,other,'BOOST',0,'COMPLETED',null,'bad');
    await add('5',owner,owner,'BOOST',1,'COMPLETED');
    await add('6',owner,owner,'INSTANT',0,'COMPLETED');
    await add('7',owner,owner,'BOOST',0,'REFUNDED');
    await add('8',null,owner.toUpperCase(),'BOOST',0,'COMPLETED',null,' +4990000000 ');
    await add('9',owner,owner,'BOOST',0,'COMPLETED');
    await add('10','',owner,'BOOST',0,'COMPLETED');
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
      INSERT INTO presale_orders(order_id,wallet_key,wallet_address,ton_nano,status,memo,a9_amount_raw,created_at,updated_at)
      SELECT 'h'||i,'${owner}','${owner}','990000000','EXPIRED','h'||i,'10',100,100 FROM n`);
    for (const analyzed of [false,true]) {
      if (analyzed) db.exec('ANALYZE');
      const before = db.dump();
      const all = await engine.repo.listOrdersByWallet(owner);
      const filtered = await engine.repo.listOrdersByWallet(owner, {boostRecovery:true});
      assert.deepEqual(filtered, all.filter(o => o.openMode === 'BOOST' && o.status === 'COMPLETED'));
      assert.equal(filtered.length, 5);
      calls.length = 0;
      const recovered = await engine.ensureShopBoostChests(aliases[3],101);
      const expected = filtered.filter(o => !o.bonusRolled).map(o => ({
        orderId:o.orderId, userId:o.tgUserId || owner, walletAddress:o.walletAddress,
        skuId:o.orderId === '8' ? 'chest_silver' : 'chest_bronze',
      }));
      assert.deepEqual(recovered,expected);
      assert.deepEqual(calls,expected.map(order => ({order,time:101})));
      assert.equal(db.dump(),before);
    }
    calls.length = 0;
    db.exec("UPDATE presale_orders SET ton_nano='123'||char(0), refund_ton_nano='bad' WHERE order_id='7'");
    await assert.rejects(engine.ensureShopBoostChests(owner,102), SyntaxError);
    assert.deepEqual(calls,[]);
  });
}

for (const [name, schema] of Object.entries({ fresh: FRESH_SCHEMA, migrated: MIGRATIONS })) {
  test(`[${name}] chest inventory reads ordinary history once and falls back before any BOOST repair`, async () => {
    const db = createSqliteD1(schema);
    let reads = 0, failOnce = false;
    const tracked = { prepare(sql) {
      const stmt = db.prepare(sql);
      if (/FROM presale_orders/i.test(sql)) {
        reads++;
        if (failOnce) {
          failOnce = false;
          stmt.all = async () => ({success:false, results:[]});
        }
      }
      return stmt;
    }};
    const chestEngine = new D1ChestEngine({ db:tracked });
    const presaleEngine = new D1PresaleStore({ db:tracked, hotWalletAddress:other, chestEngine });
    const list = (readonly = false) => handleChestPresaleRoutes({
      method:'GET', pathname:'/api/chests/me', env:{A9_PUBLIC_READ_ONLY:readonly ? '1' : '0'}, nowSec:100,
      auth:{wallet:async () => ({accountId:owner, walletAddress:owner})}, chestEngine, presaleEngine, ok:value => value,
    });
    const add = (id, key, address, mode, rolled, status = 'COMPLETED') => db.prepare(`INSERT INTO presale_orders
      (order_id,wallet_key,wallet_address,ton_nano,status,memo,a9_amount_raw,created_at,updated_at,open_mode,bonus_rolled)
      VALUES(?,?,?,'000990000000',?,?,'9007199254740993',1,2,?,?)`).bind(id,key,address,status,id,mode,rolled).run();
    await add('instant', owner, owner, 'INSTANT', 0);
    await add('rolled', owner, owner, 'BOOST', 1);
    await add('refund', owner, owner, 'BOOST', 0, 'REFUNDED');
    await add('other', other, owner, 'BOOST', 0);
    await add('legacy-other', null, other, 'BOOST', 0);
    const before = db.dump();
    const ordinary = await list();
    assert.equal(reads, 1);
    assert.equal(ordinary.chestHoldings.bronze, 2);
    assert.equal(db.dump(), before);
    assert.deepEqual(await list(true), ordinary);
    failOnce = true;
    assert.deepEqual(await list(), ordinary);

    await add('legacy', null, addressAliases(owner)[2], 'BOOST', 0);
    db.exec("UPDATE presale_orders SET refund_ton_nano='bad' WHERE order_id='refund'");
    const invalid = await list();
    assert.deepEqual(invalid.shopChests, []);
    assert.equal(invalid.chestHoldings.total, 0);
    db.exec("UPDATE presale_orders SET refund_ton_nano='0' WHERE order_id='refund'");
    assert.deepEqual((await list(true)).shopChests, []);
    const repaired = await list();
    assert.deepEqual(repaired.shopChests.map(c => c.orderId), ['legacy']);
    assert.equal(repaired.chestHoldings.bronze, 3);
    assert.deepEqual(await list(), repaired);
    db.exec(`UPDATE presale_orders SET wallet_key='${owner}' WHERE order_id='legacy'`);
    reads = 0;
    assert.deepEqual(await list(), repaired);
    assert.equal(reads, 1);
    db.exec(`UPDATE user_chests SET owner_wallet_key='${other}' WHERE order_id='legacy'`);
    assert.equal(await presaleEngine.listChestOrdersWithoutRecovery(owner), null);
  });
}
