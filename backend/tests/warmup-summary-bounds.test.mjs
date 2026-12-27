import test from 'node:test';
import assert from 'node:assert/strict';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import { SocialStore } from '../src/social-store.mjs';
import { createApiRouter } from '../src/api.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

async function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const memory = new SocialStore(), d1 = new D1SocialStore({ db }), repo = new D1PresaleRepo({ db });
  const buys = new Set();
  for (let i=0; i<250; i++) {
    const roundId=i%7===0?2:1, walletKey=i%19===0?null:'w'+i, uid='user'+i;
    const r={ roundId,tgUserId:uid,walletKey,walletAddress:walletKey,walletActive:i%2===0,
      remindEnabled:i%4!==0,remindedAt:i%5===0?i:0,intentTier:['100','1000','5000','20000_plus','watching','',null,'unexpected'][i%8],
      rawInvites:i%17,validInvites:i%13,status:i%9===0?'CANCELLED':'ACTIVE',createdAt:i+1,updatedAt:i+1 };
    memory.warmupReservations.set(roundId+':'+uid,{...r,intentTier:r.intentTier||null});
    await db.prepare(`INSERT INTO warmup_reservations (round_id,tg_user_id,wallet_key,wallet_address,wallet_active,remind_enabled,reminded_at,
      intent_tier,raw_invites,valid_invites,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(roundId,uid,walletKey,walletKey,+r.walletActive,+r.remindEnabled,r.remindedAt,r.intentTier,r.rawInvites,r.validInvites,r.status,r.createdAt,r.updatedAt).run();
    if (walletKey && i%3!==0) {
      buys.add(walletKey);
      for(let k=0;k<2;k++) await db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
        VALUES(?,?,?,'1','1',?,'COMPLETED',1,1)`).bind('o'+i+'-'+k,walletKey,walletKey,'memo'+i+'-'+k).run();
    }
  }
  return {db, memory, d1, repo, buys};
}

test('grouped D1 summary is identical to reference store for mixed statuses/tiers, zero and unknown; winners bounded to 20', async()=>{
  const {db,memory,d1,repo,buys}=await fixture();
  const outputs=[];
  const batch=db.batch; db.batch=async stmts=>{
    const res=await batch(stmts); outputs.push(...res.map(x=>x.results.length)); return res;
  };
  for(const roundId of [1,2,99]){
    for(const readyWalletSet of [null,new Set(),buys]){
      const opts={readyWalletSet,actualOnchainStakers:3};
      const actual=await d1.getWarmupAdminSummary(roundId,opts);
      assert.deepEqual(actual,await memory.getWarmupAdminSummary(roundId,opts));
      if(readyWalletSet===buys)assert.equal(await repo.countReadyWarmupWallets(roundId),actual.readyCapitalCount);
    }
  }
  assert.ok(outputs.includes(20)); assert.ok(outputs.every(n=>n<=20));
});

test('same-D1 admin route never fetches global wallets; missing purchase history remains unavailable, not zero',async()=>{
  const {db,d1,repo,memory,buys}=await fixture();
  let oldCalls=0;repo.listCompletedWalletKeys=async()=>{oldCalls++;throw Error('unexpected all-time list')};
  const router=createApiRouter({env:{A9_ADMIN_READ_TOKEN:'unit-test-read-token'},
    stateStore:{getRound:()=>null},socialStore:d1,presaleEngine:{repo,hasCompletedPurchase:async()=>false}});
  const read=()=>router({method:'GET',pathname:'/api/admin/warmup/summary',query:{roundId:'1'},headers:{'x-a9-admin-token':'unit-test-read-token'}});
  const current=await read();assert.equal(current.status,200);
  assert.equal(current.body.data.readyCapitalCount,(await memory.getWarmupAdminSummary(1,{readyWalletSet:buys})).readyCapitalCount);
  db.exec('DROP TABLE presale_orders'); // isolated, disposable in-memory fixture only
  const unknown=await read();assert.equal(unknown.status,200);assert.equal(unknown.body.data.readyCapitalCount,null);
  assert.equal(unknown.body.data.totalActive,current.body.data.totalActive);assert.equal(oldCalls,0);
});

test('bounded buyer query uses a wallet-key index, no schema changes needed', async()=>{
  const {db,repo}=await fixture();
  const prepare=db.prepare;let countSql='';
  db.prepare=sql=>{ if(sql.includes('FROM warmup_reservations w')) countSql=sql; return prepare(sql); };
  await repo.countReadyWarmupWallets(1);
  const plan=await prepare('EXPLAIN QUERY PLAN '+countSql).bind(1).all();
  assert.match(plan.results.map(r=>r.detail).join('\n'),/SEARCH p(?: EXISTS)? USING (?:COVERING )?INDEX \S+ \(wallet_key=\?/);
});

test('warmup updates share limits, partial changes and stable leaderboard ties', async()=>{
  const memory = new SocialStore(), d1 = new D1SocialStore({db:createSqliteD1(FRESH_SCHEMA)});
  for (const input of [
    {roundId:2,status:' paused ',targetUsers:20,chestMinInvites:8,plannedOpenAt:400,chestStepA9Raw:'00017'},
    {roundId:2,plannedOpenAt:null,chestMaxInvites:3,status:'open'},
  ]) {
    const expected = memory.upsertWarmupRoundConfig(input,100);
    assert.equal(expected.chestMaxInvites,8);
    assert.deepEqual(await d1.upsertWarmupRoundConfig(input,100),expected);
  }
  for (let i=0;i<60;i++) memory.warmupReservations.set(i,{
    tgUserId:String(i),roundId:2,status:'ACTIVE',validInvites:i===59?2:1,rawInvites:2,createdAt:1,
  });
  const summary = memory.getWarmupAdminSummary(2,{actualOnchainStakers:5});
  assert.deepEqual(summary.topInviters.map(r=>r.tgUserId),['59',...Array.from({length:19},(_,i)=>String(i))]);
  assert.equal(summary.conversionRatePct,8.33);
});

test('leaderboard keeps earlier entries on ties through repeated bounded sorts', () => {
  const store = new SocialStore();
  const entries = Array.from({ length: 1500 }, (_, i) => ({
    roundId: 2, status: i % 7 ? 'ACTIVE' : 'CANCELLED', walletAddress: String(i),
    validInvites: Math.floor(i / 9), createdAt: 10,
  }));
  for (const row of entries) store.warmups.set(row.walletAddress, row);
  const sorted = entries.filter(r => r.status === 'ACTIVE').sort((a, b) => b.validInvites - a.validInvites);
  for (const limit of [0, 1, 11, 50, 2000, -1, '3']) {
    assert.deepEqual(store.getWarmupLeaderboard(2, limit).map(r => r.walletAddress),
      sorted.slice(0, limit).map(r => r.walletAddress));
  }
});
