import assert from 'node:assert/strict';
import test from 'node:test';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { CHEST_MALL_CATALOG } from '../src/chest-engine.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { handleChestPresaleRoutes } from '../src/routes/chest-presale-routes.mjs';

const alice = '0:'+'a'.repeat(64), bob = '0:'+'b'.repeat(64);
const list = (chestEngine, presaleEngine, user = alice, readonly = false) => handleChestPresaleRoutes({
  method:'GET', pathname:'/api/chests/me', env:{A9_PUBLIC_READ_ONLY:readonly ? '1' : '0'}, nowSec:100,
  auth:{wallet:async () => ({accountId:user, walletAddress:user})}, chestEngine, presaleEngine, ok:value=>value,
});
const order = (db, id, key = alice, mode = 'INSTANT') => db.prepare(`INSERT INTO presale_orders
  (order_id,wallet_key,wallet_address,ton_nano,status,memo,a9_amount_raw,created_at,updated_at,open_mode)
  VALUES(?,?,?,'990000000','COMPLETED',?,'9007199254740993',1,2,?)`).bind(id,key,key,id,mode);

for (const schema of [FRESH_SCHEMA, MIGRATIONS]) {
  test('one private chest snapshot, with fresh reads after repair or failed batches '+schema.length, async () => {
    const db = createSqliteD1(schema), batch = db.batch;
    const chest = new D1ChestEngine({db});
    const sales = new D1PresaleStore({db, chestEngine:chest, hotWalletAddress:bob});
    await order(db, 'mine').run();
    await order(db, 'theirs', bob).run();
    const batches = [];
    db.batch = async statements => {
      batches.push(statements);
      const rows = await batch(statements);
      // Both events commit together, after the two reads and before the route returns.
      if (batches.length === 1) await batch([order(db,'later'), db.prepare(`INSERT INTO user_chests
        (chest_id,owner_user_id,source,tier,status,created_at,updated_at)
        VALUES('free',?,'FREE_TIER','silver','OPENED',2,2)`).bind(alice)]);
      return rows;
    };
    const first = await list(chest,sales);
    assert.equal(batches.length,1);
    assert.equal(first.chestHoldings.total,1);
    assert.equal(first.freeChests.length,0);
    const next = await list(chest,sales);
    assert.equal(next.chestHoldings.total,3);
    assert.equal((await list(chest,sales,bob)).chestHoldings.total,1);
    assert.deepEqual(await list(chest,sales,alice,true),next);
    assert.equal(batches.length,3);
    const separate = new D1ChestEngine({db:{...db}});
    assert.deepEqual(await list(separate,sales),next);
    assert.equal(batches.length,3);
    await order(db,'boost',alice,'BOOST').run();
    const repaired = await list(chest,sales);
    assert.deepEqual(repaired.shopChests.map(c=>c.orderId),['boost']);
    assert.equal(repaired.chestHoldings.total,4);
    assert.equal(batches.length,4);
    // Check outside db.batch so the production fallback cannot swallow failed assertions.
    for (const [index, statements] of batches.entries()) {
      assert.equal(statements.length,2);
      assert.match(statements[0]._sql.replace(/\s+/g, ' '),/^SELECT .* FROM user_chests WHERE owner_user_id = \?/);
      assert.match(statements[1]._sql,/CROSS JOIN presale_orders WHERE wallet_key IS owners.target/);
      const owner = index === 2 ? bob : alice;
      assert.deepEqual(statements[0]._args(), [owner, owner]);
    }
    const ok = { success: true, results: [] };
    const invalid = [null, {}, { results: [] }, { success: true }, { success: false, results: [] },
      { success: 'false', results: [] }, { ...ok, error: 'D1 busy' }];
    for (const failure of [[], [ok], [ok,ok,ok], ...invalid.flatMap(row => [[ok,row],[row,ok]]), new Error('D1 busy')]) {
      db.batch = async () => { if (failure instanceof Error) throw failure; return failure; };
      assert.deepEqual(await list(chest,sales),repaired);
    }
    db.batch = batch;
    db.exec("UPDATE presale_orders SET ton_nano='bad' WHERE order_id='mine'");
    assert.equal((await list(chest,sales)).chestHoldings.total,2);
    await assert.rejects(sales.listChestHoldingOrders(alice),SyntaxError);
  });
}

for (const schema of [FRESH_SCHEMA, MIGRATIONS]) {
  test('only equivalent INSTANT purchases without a matching chest share a summary row '+schema.length, async () => {
    const db = createSqliteD1(schema), batch = db.batch;
    const chest = new D1ChestEngine({db});
    const sales = new D1PresaleStore({db, chestEngine:chest, hotWalletAddress:bob});
    await batch([...Array.from({length:100},(_,i)=>order(db,'o'+i)),order(db,'0'),order(db,'other',bob)]);
    db.exec(`UPDATE presale_orders SET ton_nano='0004990000000' WHERE order_id='o1';
      UPDATE presale_orders SET wallet_key=NULL WHERE order_id='o2';
      INSERT INTO user_chests(chest_id,owner_user_id,source,tier,order_id,status,created_at,updated_at)
        VALUES('a','${alice}','SHOP_BOOST','gold','0','OPENED',1,1),
              ('b','${alice}','SHOP_BOOST','gold','o3','CANCELLED',2,2)`);
    const expected = await list(chest,sales,alice,true);
    assert.equal(expected.chestHoldings.total,101);
    assert.equal(expected.chestHoldings.gold,1);
    assert.equal(expected.chestHoldings.silver,1);
    assert.equal((await chest.readChestSnapshot(alice,alice,sales)).completedShopOrders.length,101);
    let result, corrupt = false;
    db.batch = async statements => {
      const rows = await batch(statements);
      result = rows[1].results;
      if (corrupt) corrupt(result[0]);
      return rows;
    };
    assert.deepEqual(await list(chest,sales),expected);
    assert.equal(result.length,1);
    const linked = JSON.parse(result[0].item);
    assert.equal(linked.length,101);
    assert.equal(linked.some(([id])=>id===0),false);
    assert.ok(linked.some(([id])=>id==='0'));
    db.exec('DELETE FROM user_chests');
    const unpaired = await list(chest,sales,alice,true);
    assert.deepEqual(await list(chest,sales),unpaired);
    assert.equal(result.length,1);
    const unlinked = JSON.parse(result[0].item);
    assert.equal(unlinked.length,101);
    assert.deepEqual(unlinked.filter(([id])=>id!==0).map(([id])=>id),['o2']);
    assert.equal(unlinked.filter(([id,,,price])=>id===0&&price==='990000000').length,99);
    assert.equal(unlinked.filter(([id,,,price])=>id===0&&price==='0004990000000').length,1);
    for (const mutate of [r=>delete r.quantity, r=>r.quantity=0, r=>r.quantity=1.5, r=>r.item='[]',
      r=>r.bronze=-1, r=>r.gold=0.5, r=>r.silver='0', r=>r.item='[[]]']) {
      corrupt = mutate;
      assert.deepEqual(await list(chest,sales),unpaired);
    }
    db.batch = batch;
    db.exec("UPDATE presale_orders SET a9_amount_raw='9007199254740993'||rowid");
    const grouped = await chest.readChestSnapshot(alice,alice,sales,{groupInstant:true});
    assert.equal(grouped.completedShopOrders.length,3);
    assert.deepEqual(await list(chest,sales),unpaired);
    db.exec("UPDATE presale_orders SET bonus_a9_raw='bad' WHERE order_id='o7'");
    assert.deepEqual(await list(chest,sales),await list(chest,sales,alice,true));
    assert.equal((await list(chest,sales)).chestHoldings.total,0);
  });
}

for (const schema of [FRESH_SCHEMA, MIGRATIONS]) {
  test('catalog counters keep all six tiers, isolate legacy rows and check raw exceptions '+schema.length, async () => {
    const db = createSqliteD1(schema);
    const chest = new D1ChestEngine({db});
    const sales = new D1PresaleStore({db, chestEngine:chest, hotWalletAddress:bob});
    const packs = Object.values(CHEST_MALL_CATALOG);
    for (const [i,pack] of packs.entries()) {
      for (let j=0; j<=i; j++) await order(db,pack.tier+j).run();
      await db.prepare('UPDATE presale_orders SET sku_id=?,ton_nano=?,a9_amount_raw=? WHERE sku_id IS NULL')
        .bind(pack.skuId,pack.priceNano,pack.baseA9Raw).run();
    }
    await order(db,'outside',bob).run();
    db.exec("UPDATE presale_orders SET wallet_key=NULL,sku_id='chest_bronze' WHERE order_id='outside'");
    const query = () => sales.prepareChestHoldings(alice,true,alice);
    const check = async () => {
      const expected = await list(chest,sales,alice,true);
      assert.deepEqual(await list(chest,sales),expected);
      const snapshot = await chest.readChestSnapshot(alice,alice,sales,{groupInstant:true});
      assert.deepEqual(snapshot.completedShopOrders.map(o=>o.quantity),[1,2,3,4,5,6]);
    };
    const stmt = query().statement;
    const plan = await db.prepare('EXPLAIN QUERY PLAN '+stmt._sql).bind(...stmt._args()).all();
    assert.doesNotMatch(JSON.stringify(plan.results),/TEMP B-TREE FOR GROUP BY/);
    const {results:[row]} = await stmt.all();
    assert.equal(row.quantity,22);
    assert.deepEqual(JSON.parse(row.item).map(([id])=>id),['outside']);
    await check();
    db.exec("UPDATE presale_orders SET bonus_a9_raw=' +444 ',refund_ton_nano='12' WHERE order_id='bronze0'");
    await check();
    for (const col of ['bonus_a9_raw','refund_ton_nano','ton_nano','a9_amount_raw']) {
      db.exec(`UPDATE presale_orders SET ${col}='1'||char(0) WHERE order_id='silver0'`);
      const q = query();
      const data = await q.statement.all();
      assert.throws(()=>q.decode(data,alice,[]),SyntaxError);
      assert.deepEqual(await list(chest,sales),await list(chest,sales,alice,true));
      db.exec(`UPDATE presale_orders SET ${col}='1' WHERE order_id='silver0'`);
    }
  });
}

test('refreshing statistics still seeks the wallet and legacy keys instead of scanning all buyers', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const sales = new D1PresaleStore({db,hotWalletAddress:bob});
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
    INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,sku_id,created_at,updated_at)
    SELECT 'o'||i,'w'||(i%5),'w'||(i%5),'990000000','1500000000000','m'||i,'COMPLETED','chest_bronze',i,i FROM n`);
  for (const analyze of [false,true]) {
    if (analyze) db.exec('ANALYZE presale_orders');
    const q = sales.prepareChestHoldings('w0',true,'w0');
    const {results} = await db.prepare('EXPLAIN QUERY PLAN '+q.statement._sql).bind(...q.statement._args()).all();
    assert.ok(results.some(r=>/SEARCH presale_orders .*wallet_key=/.test(r.detail)));
    assert.ok(results.every(r=>!/SCAN presale_orders|TEMP B-TREE FOR GROUP BY/.test(r.detail)));
    assert.equal(q.decode(await q.statement.all(),'w0',[])[0].quantity,100);
  }
});

test('price pairs validate syntax, never reclassify a SKU or suppress invalid expired orders', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const sales = new D1PresaleStore({db,hotWalletAddress:bob});
  for (const id of ['silver','expired','unknown']) await order(db,id).run();
  db.exec(`UPDATE presale_orders SET sku_id='chest_silver',a9_amount_raw='1500000000000';
    UPDATE presale_orders SET status='EXPIRED' WHERE order_id='expired';
    UPDATE presale_orders SET sku_id='outside_catalog' WHERE order_id='unknown'`);
  const read = async () => {
    const q = sales.prepareChestHoldings(alice,true,alice);
    return q.decode(await q.statement.all(),alice,[]);
  };
  assert.deepEqual((await read()).map(({tier,quantity})=>[tier,quantity]),[['silver',1]]);
  for (const col of ['bonus_a9_raw','refund_ton_nano','ton_nano','a9_amount_raw']) {
    db.exec(`UPDATE presale_orders SET ${col}=${col}||char(0) WHERE order_id='expired'`);
    await assert.rejects(read,SyntaxError);
    db.exec(`UPDATE presale_orders SET ${col}=substr(${col},1) WHERE order_id='expired'`);
    assert.equal((await read()).length,1);
  }
});
