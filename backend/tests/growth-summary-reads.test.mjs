import test from 'node:test';
import assert from 'node:assert/strict';
import {D1PredictionEngine, D1ProgressionEngine} from '../src/d1-growth-store.mjs';
import {PredictionEngine, ProgressionEngine, utcDayFromSec} from '../src/growth-engine.mjs';
import {createSqliteD1, createMiniflareD1, MIGRATIONS} from './helpers/test-env.mjs';

test('D1 counts both sides and reads the winner even for a round without any bets',async()=>{
  const db=createSqliteD1(MIGRATIONS);
  const engine=new D1PredictionEngine({db});
  const memory=new PredictionEngine();
  assert.deepEqual(await engine.getRoundStats(1),memory.getRoundStats(1));
  await db.prepare("INSERT INTO prediction_rounds VALUES(2,'BURN',0,99)").run();
  memory.settledRounds.set(2,'BURN');
  for(const [i,side] of ['PASS','BURN','BURN'].entries()){
    const bet={userId:'a'+i,side,roundId:1};
    memory.bets.set('1:'+bet.userId,bet);
    await db.prepare('INSERT INTO prediction_bets(round_id,user_id,side,created_at) VALUES (1,?,?,1)').bind(bet.userId,side).run();
  }
  for(const r of [1,2])assert.deepEqual(await engine.getRoundStats(r),memory.getRoundStats(r));
});

test('a long prediction history unlocks one achievement without loading previous days or another user',async t=>{
  const local=await createMiniflareD1();
  if(!local)return t.skip('Miniflare is not installed');
  t.after(()=>local.dispose());
  const {db}=local;
  const now=1800000000;
  const today=utcDayFromSec(now);
  await db.prepare(`WITH RECURSIVE days(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM days WHERE i<1000)
    INSERT INTO user_task_claims SELECT 'a','daily_prediction',date(?, '-'||i||' day'),1,1 FROM days`).bind(today).run();
  await db.prepare(`INSERT INTO user_task_claims VALUES
    ('a','daily_share',?,1,1),('a','daily_checkin',?,1,1),('a','ach_first_stamp','ONCE',1,1)`).bind(today,today).run();
  let batches=0;
  const engine=new D1ProgressionEngine({db:{
    prepare:sql=>db.prepare(sql),
    async batch(statements){
      batches++;
      const rows=await db.batch(statements);
      const reads=rows.reduce((sum,r)=>sum+r.meta.rows_read,0);
      assert.ok(reads<30,`unexpected history scan of ${reads} rows`);
      return rows;
    },
  }});
  const result=await engine.getUserSummary('a',now);
  assert.equal(batches,1);
  assert.deepEqual(result.todayClaims,['daily_checkin','daily_share']);
  assert.deepEqual(result.achievementsClaimed,['ach_first_stamp']);
  assert.ok(result.unlockableAchievements.includes('ach_pred_pioneer'));
  const fresh=new ProgressionEngine();
  for(const hasPredictionBet of [true,false]){
    assert.deepEqual(await engine.getUserSummary('b',now,{hasPredictionBet}),fresh.getUserSummary('b',now,{hasPredictionBet}));
  }
  const truncated=new D1ProgressionEngine({db:{prepare:sql=>db.prepare(sql),batch:async()=>[{results:[{}]}]}});
  await assert.rejects(truncated.getUserSummary('a',now),/Incomplete progression summary/);
});
