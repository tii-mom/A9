import test from 'node:test';
import assert from 'node:assert/strict';
import { ChestEngine } from '../src/chest-engine.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

test('both chest stores open a paid batch sequentially, stop on failure and keep exact totals', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const memory = new ChestEngine(), persistent = new D1ChestEngine({ db });
  for (const [id, time, tier, status] of [['b',2,'bronze','READY'], ['a',1,'bronze','ACTIVE'],
      ['c',3,'bronze','READY'], ['d',4,'gold','READY'], ['e',5,'bronze','OPENED']]) {
    memory.chests.set(id,{chestId:id, ownerUserId:'user-1234', tier, status, source:'SHOP_BOOST',
      boostA9Raw:'700',maxBoostA9Raw:'1000',createdAt:time,updatedAt:time,openedAt:time});
    await db.prepare(`INSERT INTO user_chests (chest_id,owner_user_id,tier,status,source,boost_a9_raw,
      max_boost_a9_raw,created_at,updated_at,opened_at) VALUES (?,'user-1234',?,?,'SHOP_BOOST','700','1000',?,?,?)`)
      .bind(id,tier,status,time,time,time).run();
  }
  const feed=await persistent.listRecentCritFeed();
  assert.deepEqual(feed, await memory.listRecentCritFeed());
  assert.equal(feed[0].actor,'TG·**1234');
  const args={userId:' user-1234 ',walletAddress:'wallet',tier:' Bronze ',budgetLedger:null};
  for (const engine of [memory,persistent]) {
    const calls=[];
    let fail=true, active=false;
    engine.openChest=async ({chestId,userId,walletAddress,budgetLedger},now)=>{
      assert.deepEqual([active,userId,walletAddress,budgetLedger,now],[false,'user-1234','wallet',null,8]);
      active=true; calls.push(chestId); await Promise.resolve(); active=false;
      if (fail && chestId==='b') throw Error('stop');
      return {chest:{baseA9Raw:'1'},rewardA9Raw:'9007199254740993',isCrit:true,critTier:'jackpot',budgetCapped:true};
    };
    await assert.rejects(engine.openAllChests({...args,walletAddress:null},8),{code:'WALLET_REQUIRED'});
    await assert.rejects(engine.openAllChests(args,8),/stop/);
    assert.deepEqual(calls,['a','b']);
    fail=false; calls.length=0;
    const {results,...summary}=await engine.openAllChests(args,8);
    assert.deepEqual(calls,['a','b','c']);
    assert.equal(results.length,3);
    assert.deepEqual(summary,{openedCount:3,tier:'bronze',totalBaseA9Raw:'3',totalRewardA9Raw:'27021597764222979',
      critCount:3,legendaryCount:3,budgetCappedCount:3});
  }
});

test('D1 keeps legacy null chest identifiers as strings on both read paths', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1ChestEngine({ db });
  for (const status of ['READY', 'OPENED']) {
    await db.prepare(`INSERT INTO user_chests (chest_id,owner_user_id,tier,status,source,boost_a9_raw,
      max_boost_a9_raw,created_at,updated_at,opened_at) VALUES (NULL,'owner','bronze',?,'SHOP_BOOST','700','1000',1,1,1)`)
      .bind(status).run();
  }
  assert.equal((await engine.listRecentCritFeed())[0].chestId, 'null');
  engine.openChest = async ({ chestId }) => { assert.equal(chestId, 'null'); return {}; };
  for (const tier of [undefined, 'bronze']) {
    assert.equal((await engine.openAllChests({ userId:'owner', walletAddress:'wallet', tier })).openedCount, 1);
  }
});
