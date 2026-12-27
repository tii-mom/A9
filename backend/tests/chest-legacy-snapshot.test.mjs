import assert from 'node:assert/strict';
import test from 'node:test';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { addressAliases } from '../src/ton-address.mjs';
import { handleChestPresaleRoutes } from '../src/routes/chest-presale-routes.mjs';

const owner = '0:' + 'a'.repeat(64), other = '0:' + 'b'.repeat(64);
for (const schema of [FRESH_SCHEMA, MIGRATIONS]) {
  test('legacy BOOST can skip repair only on an exact authenticated snapshot '+schema.length, async () => {
    const db = createSqliteD1(schema), chest = new D1ChestEngine({db});
    const sales = new D1PresaleStore({db, chestEngine:chest, hotWalletAddress:other});
    const list = () => handleChestPresaleRoutes({
      method:'GET', pathname:'/api/chests/me', env:{}, nowSec:100, ok:value=>value,
      auth:{wallet:async()=>({accountId:owner, walletAddress:owner})}, chestEngine:chest, presaleEngine:sales,
    });
    for (const [id,wallet] of [['mine',owner],['unrelated',other]]) {
      await db.prepare("INSERT INTO presale_orders(order_id,wallet_key,wallet_address,ton_nano,a9_amount_raw,memo,status,open_mode,created_at,updated_at) VALUES(?,NULL,?,'000990000000','9007199254740993',?,'COMPLETED','BOOST',1,1)")
        .bind(id,addressAliases(wallet)[2],id).run();
    }
    let repairs=0;
    const ensure=sales.ensureShopBoostChests.bind(sales);
    sales.ensureShopBoostChests=(...args)=>{ repairs++;return ensure(...args); };
    const first=await list();
    assert.deepEqual(first.shopChests.map(c=>c.orderId),['mine']);
    assert.equal(repairs,1);
    const snapshot=()=>chest.readChestSnapshot(owner,owner,sales);
    const before=db.dump();
    assert.deepEqual(await list(),first);
    assert.equal(repairs,1);
    assert.equal(db.dump(),before);
    assert.equal(await sales.listChestOrdersWithoutRecovery(owner),null);
    assert.equal((await chest.readChestSnapshot(other,owner,sales)).completedShopOrders,null);
    await db.prepare('UPDATE presale_orders SET tg_user_id=? WHERE order_id=?').bind(owner,'mine').run();
    assert.equal((await snapshot()).completedShopOrders.length,1);
    for (const [mismatch,restore] of [
      ['owner_user_id',owner], ['owner_wallet_key',owner], ['source','SHOP_BOOST'], ['tier','bronze'], ['order_id','mine'],
    ]) {
      const update=value=>db.prepare('UPDATE user_chests SET '+mismatch+'=?').bind(value).run();
      await update('wrong');
      assert.equal((await snapshot()).completedShopOrders,null,mismatch);
      await update(restore);
    }
    db.exec("UPDATE presale_orders SET tg_user_id='other' WHERE order_id='mine'");
    assert.equal((await snapshot()).completedShopOrders,null);
  });
}

for (const schema of [FRESH_SCHEMA, MIGRATIONS]) {
  test('compact chest rows retain every value and reject incomplete snapshots '+schema.length, async () => {
    const db = createSqliteD1(schema), batch = db.batch;
    const chest = new D1ChestEngine({db});
    const sales = new D1PresaleStore({db, chestEngine:chest, hotWalletAddress:other});
    const snapshot = () => chest.readChestSnapshot(owner,owner,sales);
    const alias = addressAliases(owner)[2];
    for (const [i,address] of [alias,alias,other,alias,owner.toUpperCase()].entries()) {
      const id = '单"'+i;
      await db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,ton_nano,a9_amount_raw,memo,
        status,open_mode,created_at,updated_at) VALUES(?,?,'990000000','9007199254740993',?,'COMPLETED','BOOST',3,3)`)
        .bind(id,address,id).run();
      if (address === other) continue;
      await db.prepare(`INSERT INTO user_chests(chest_id,owner_user_id,owner_wallet_key,source,tier,order_id,
        slot_index,base_a9_raw,boost_a9_raw,max_boost_a9_raw,required_assists,current_assists,status,expires_at,
        opened_at,created_at,updated_at) VALUES(?,?,?,'SHOP_BOOST','bronze',?,2,'9007199254740993','3','5',6,4,
        'OPENED',12,8,3,10)`).bind('ch-'+id,owner,owner,id).run();
    }
    db.exec(`INSERT INTO user_chests(chest_id,owner_user_id,owner_wallet_key,source,tier,created_at,updated_at)
      VALUES('free','${owner}',NULL,'FREE_TIER','silver',1,2),('warm','${owner}','1','WARMUP_ROUND','bronze',2,3)`);
    let tuples;
    db.batch = async queries => {
      const rows = await batch(queries);
      tuples = rows[0].results.map(row => JSON.parse(row.chest));
      return rows;
    };
    const expected = await chest.listUserChests(owner);
    const found = await snapshot();
    assert.deepEqual(tuples.slice(0,2).map(row => row.slice(1,3)),[[owner,null],[owner,'1']]);
    assert.ok(tuples.slice(2).every(row => row[1] === 0 && row[2] === 0));
    const marked = tuples[2];
    assert.deepEqual(found.lists,expected);
    assert.equal(found.lists.shopChests[0].baseA9Raw,'9007199254740993');
    assert.deepEqual(found.completedShopOrders.map(o=>o.orderId).sort(),[0,1,3,4].map(i=>'单"'+i));
    assert.equal((await chest.readChestSnapshot(other,other,sales)).completedShopOrders,null);
    for (const bad of ['null','{}','[1]','[',undefined,
      JSON.stringify(marked.with(1,'0')), JSON.stringify(marked.with(2,null)), JSON.stringify(marked.slice(0,-1)),
      JSON.stringify(marked.with(4,['bronze'])), JSON.stringify(marked.with(6,{}))]) {
      db.batch = async queries => {
        const rows = await batch(queries);
        rows[0].results[0].chest = bad;
        return rows;
      };
      assert.equal(await snapshot(),null);
      const reply = await handleChestPresaleRoutes({
        method:'GET',pathname:'/api/chests/me',env:{},nowSec:11,ok:value=>value,
        auth:{wallet:async()=>({accountId:owner,walletAddress:owner})},chestEngine:chest,presaleEngine:sales,
      });
      assert.deepEqual(reply.shopChests,expected.shopChests);
      assert.equal(reply.chestHoldings.total,4);
    }
  });

  test('legacy null identifiers and noncanonical wallet keys never certify a BOOST '+schema.length, async () => {
    const db = createSqliteD1(schema), chest = new D1ChestEngine({db});
    const sales = new D1PresaleStore({db, chestEngine:chest, hotWalletAddress:other});
    await db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,ton_nano,a9_amount_raw,memo,
        status,open_mode,created_at,updated_at) VALUES('o',?,'990000000','1','m','COMPLETED','BOOST',1,1)`)
      .bind(addressAliases(owner)[2]).run();
    await db.prepare(`INSERT INTO user_chests(chest_id,owner_user_id,owner_wallet_key,source,tier,order_id,created_at,updated_at)
        VALUES(NULL,?,?,'SHOP_BOOST','bronze','o',1,1)`).bind(owner,owner).run();
    const snapshot = () => chest.readChestSnapshot(owner,owner,sales);
    assert.equal((await chest.listUserChests(owner)).shopChests[0].chestId,'null');
    assert.equal((await snapshot()).completedShopOrders,null);
    for (const key of [owner.toUpperCase(), addressAliases(owner)[2], '0', null]) {
      await db.prepare("UPDATE user_chests SET chest_id='null', owner_wallet_key=?").bind(key).run();
      assert.equal((await snapshot()).completedShopOrders,null);
    }
    await db.prepare("UPDATE user_chests SET owner_wallet_key=?").bind(owner).run();
    assert.deepEqual((await snapshot()).lists,await chest.listUserChests(owner));
  });
}
