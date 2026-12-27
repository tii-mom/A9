import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createSqliteD1, createMiniflareD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { handleQuestCardsRoutes } from '../src/routes/quest-cards-routes.mjs';

const alice='0:'+'a'.repeat(64), bob='0:'+'b'.repeat(64);

test('inventory waits for rewards and both release passes before independent reads, every time',async()=>{
  const db=createSqliteD1(MIGRATIONS);
  const engine=new D1QuestCardEngine({db});
  for(const [userId,tier] of [[alice,'T1'],[bob,'T2']]) {
    await engine.mintCard({userId,walletAddress:userId,tier,tradable:true,roundId:1},100);
  }
  const phases=[];
  for(const method of ['claimPendingWalletPromoJobs','_releaseExpiredLocks','_releaseExpiredStakeIntents']){
    const original=engine[method].bind(engine);
    engine[method]=async (...args)=>{const value=await original(...args); phases.push(method); return value;};
  }
  const batch=db.batch;
  db.batch=async stmts=>{
    if(stmts.every(s=>s._sql.startsWith('SELECT'))){
      phases.push('read');
      assert.equal(stmts.length,4);
      assert.equal(new Set(stmts.map(s=>s._sql)).size,4);
    }else{
      assert.deepEqual(stmts.map(s=>s._sql.trim().split(' ')[0]),['UPDATE','UPDATE','SELECT']);
      assert.match(stmts[2]._sql,/signing_prepared_at IS NULL/);
    }
    return batch(stmts);
  };
  const mine=accountId=>handleQuestCardsRoutes({questCardEngine:engine,env:{},method:'GET',query:{},
    pathname:'/api/cards/mine',browserOrigin:'https://a9.lat',nowSec:101,ok:x=>x,
    auth:{wallet:async()=>({accountId,walletAddress:accountId})}});
  for(const owner of [alice,bob]){
    const result=await mine(owner);
    assert.deepEqual(result.cards.map(c=>c.ownerUserId),[owner]);
    assert.deepEqual(phases.splice(0),['claimPendingWalletPromoJobs','_releaseExpiredLocks','_releaseExpiredStakeIntents','read']);
  }
  const results=await Promise.all([mine(alice),mine(bob)]);
  assert.deepEqual(results.map(r=>r.cards[0].ownerUserId),[alice,bob]);
});

test('inventory expiry fails closed and rechecks stake preparation after the candidate read',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA), batch=db.batch;
  const engine=new D1QuestCardEngine({db});
  for(const id of ['unsigned','racing','signed']){
    await db.prepare(`INSERT INTO quest_cards (card_id,owner_user_id,tier,face_value_raw,source_kind,status,locked_round_id,created_at,updated_at)
      VALUES (?,?,'T1','1','CHEST','LOCKED_IN_ROUND',1,1,1)`).bind(id,alice).run();
    await db.prepare(`INSERT INTO quest_card_stake_intents (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,
      card_count,highest_tier,total_face_raw,created_at,updated_at,expires_at,signing_prepared_at)
      VALUES (?,1,?,?,?,?,1,'T1','1',1,1,10,?)`).bind(id,alice,alice,alice,JSON.stringify([id]),id==='signed'?9:null).run();
  }
  const read=()=>engine.listUserCards(alice,{},10);
  for(const failure of [null,{results:null},{success:false,results:[]}]){
    db.batch=async stmts=>[...(await batch(stmts)).slice(0,2),failure];
    await assert.rejects(read(),{code:'CARD_READ_UNAVAILABLE'});
  }
  db.batch=async stmts=>{
    const rows=await batch(stmts);
    if(stmts.length===3){
      assert.deepEqual(rows[2].results.map(r=>r.intent_id).sort(),['racing','unsigned']);
      db.exec("UPDATE quest_card_stake_intents SET signing_prepared_at=10 WHERE intent_id='racing'");
    }
    return rows;
  };
  assert.deepEqual((await read()).cards.map(c=>[c.cardId,c.status]),[
    ['racing','LOCKED_IN_ROUND'],['signed','LOCKED_IN_ROUND'],['unsigned','OWNED'],
  ]);
});

test('inventory retains SQLite timestamp order including wide integers, REAL, UTF-8 and ties',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA);
  const engine=new D1QuestCardEngine({db});
  const times=['9007199254740992','9007199254740993','-9223372036854775808','\uE000','😀','1.5','1.500000000000001','10','10'];
  for(const [i,time] of times.entries()){
    await db.prepare(`INSERT INTO quest_cards (card_id,owner_user_id,tier,face_value_raw,source_kind,created_at,updated_at)
      VALUES (?,?,'T1','1','CHEST',?,?)`).bind('c'+i,alice,time,time).run();
  }
  const expected=await db.prepare('SELECT card_id FROM quest_cards ORDER BY created_at DESC,status,tier,rowid').all();
  const actual=await engine.listUserCards(alice,{reconcileExpired:false},10);
  assert.deepEqual(actual.cards.map(c=>c.cardId),expected.results.map(r=>r.card_id));
});

test('inventory resets expanded fields for compact rows and preserves a frozen D1 response',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA), batch=db.batch;
  const engine=new D1QuestCardEngine({db});
  const read=async()=> (await engine.listUserCards(alice,{reconcileExpired:false},100)).cards;
  db.batch=async stmts=>{
    const rows=await batch(stmts);
    rows[0].results.forEach(Object.freeze);
    Object.freeze(rows[0].results);
    return rows;
  };
  const add=db.prepare(`INSERT INTO quest_cards
    (card_id,owner_user_id,owner_wallet_key,tier,face_value_raw,source_kind,source_ref,locked_round_id,created_at,updated_at)
    VALUES (?,?,?,'T1',?,'CHEST',?,?,?,?)`);
  await add.bind('a',alice,bob,'77','legacy',3,20,25).run();
  await add.bind('b',alice,alice,'100000000000',null,null,20,20).run();
  await add.bind('c',alice,alice,'100000000000',null,null,10,10).run();
  const cards=await read();
  assert.deepEqual(cards.map(c=>[c.cardId,c.ownerWalletKey,c.faceValueRaw,c.sourceRef,c.lockedRoundId,c.updatedAt]),[
    ['a',bob,'77','legacy',3,25],['b',alice,'100000000000',null,null,20],['c',alice,'100000000000',null,null,10],
  ]);
  await add.bind('d',alice,alice,'100000000000',null,null,30,30).run();
  assert.deepEqual((await read()).map(c=>c.cardId),['d','a','b','c']);
  assert.deepEqual(cards.map(c=>c.cardId),['a','b','c']);
});

test('native D1 inventory reads 5000 cards once and keeps insertion order at equal seconds',async t=>{
  const local=await createMiniflareD1();
  if(!local)return t.skip('Miniflare unavailable');
  t.after(()=>local.dispose());
  const {db}=local, reads=[];
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO quest_cards(card_id,owner_user_id,owner_wallet_key,tier,face_value_raw,source_kind,created_at,updated_at)
    SELECT 'o'||i,'u','u','T1','1','CHEST',i/3,i/3 FROM n`).run();
  const tracked={prepare:sql=>db.prepare(sql),batch:async stmts=>{
    const rows=await db.batch(stmts);
    reads.push(rows.map(r=>r.meta.rows_read));
    return rows;
  }};
  const result=await new D1QuestCardEngine({db:tracked}).listUserCards('u',{},10);
  assert.deepEqual(reads.map(a=>a.length),[3,4]);
  assert.equal(reads[1][0],5000);
  assert.equal(result.cards.length,5000);
  assert.deepEqual(result.cards.slice(0,3).map(c=>c.cardId),['o4998','o4999','o5000']);
});

test('market waits for release, reads one consistent batch, never serves a previous page on failure',async()=>{
  const db=createSqliteD1(MIGRATIONS);
  const engine=new D1QuestCardEngine({db});
  const batch=db.batch;
  const calls=[];
  db.batch=async stmts=>{
    calls.push(stmts.map(s=>s._sql.trim().split(' ')[0]));
    await setImmediate();
    return batch(stmts);
  };
  const read=()=>engine.listMarketListings({roundId:1},100);
  assert.equal((await read()).totalOpen,0);
  assert.deepEqual(calls,[['UPDATE','UPDATE'],['SELECT','SELECT','SELECT','SELECT']]);
  db.batch=async()=>{throw Error('cleanup failed');};
  await assert.rejects(read(),/cleanup failed/);
  db.batch=stmts=>stmts.length===4 ? Promise.reject(Error('read failed')) : batch(stmts);
  await assert.rejects(read(),/read failed/);
  for (const failure of [null, {results:null}, {success:false,results:[]}]){
    db.batch=async stmts=>stmts.length===4 ? [failure,...(await batch(stmts)).slice(1)] : batch(stmts);
    await assert.rejects(read(),{code:'CARD_READ_UNAVAILABLE'});
    await assert.rejects(engine.listUserCards(alice),{code:'CARD_READ_UNAVAILABLE'});
  }
});

test('team join isolates members and returns null for an unknown wallet in one read',async()=>{
  const db=createSqliteD1(MIGRATIONS);
  const store=new D1SocialStore({db});
  await store.createOrBindTeamGroup({teamId:'TM-A',name:'Alpha',captainWallet:alice},100);
  let reads=0;
  const prepare=db.prepare;
  db.prepare=sql=>{reads++;return prepare(sql);};
  assert.equal((await store.getTeamByWallet(alice)).name,'Alpha');
  assert.equal(await store.getTeamByWallet(bob),null);
  assert.equal(reads,2);
});

test('portfolio uses at most four slots including balance, ordered tickets, per-wallet partial failures and no-round reads',async()=>{
  const tc=new TonCenterClient({apiBase:'https://offline.invalid',protocolVersion:'v17.5'});
  const opts={jettonMasterAddress:'m',roundControllerAddress:'r',roundIds:[1,2,3,4,5,6]};
  const active=new Map(), peak=new Map();
  const hop=async owner=>{
    active.set(owner,(active.get(owner)||0)+1);
    peak.set(owner,Math.max(peak.get(owner)||0,active.get(owner)));
    await setImmediate();
    active.set(owner,active.get(owner)-1);
  };
  tc.fetchUserJettonWallet=async(_,owner)=>{
    await hop(owner);
    if(owner===bob) throw Error('unavailable');
    return {jettonWallet:owner,a9BalanceRaw:'10',balanceAvailable:true};
  };
  tc.fetchAccountBalanceNano=async owner=>{
    await hop(owner);
    if(owner===bob) throw Error('offline');
    return 32060000001n;
  };
  const visited=[];
  tc.fetchUserTicket=async(_,owner,roundId,options)=>{
    assert.equal(options.protocolVersion,'v17.5');
    visited.push(roundId);
    await hop(owner);
    if(roundId===1) await setImmediate();
    if(owner===alice && roundId===2) throw Error('unverified');
    return {owner,roundId,amountRaw:'1'};
  };
  const a=tc.fetchUserPortfolio(alice,opts);
  assert.deepEqual(visited,[1,2]);
  const [left,right]=await Promise.all([a,tc.fetchUserPortfolio(bob,opts)]);
  assert.deepEqual([...peak.values()],[4,4]);
  assert.deepEqual([left.gramBalanceAvailable,left.gramNano],[true,'32060000001']);
  assert.deepEqual([right.gramBalanceAvailable,right.gramNano],[false,null]);
  assert.equal(left.ticketsAvailable,false);
  assert.equal(left.a9BalanceRaw,'10');
  assert.deepEqual(left.tickets.map(t=>t.roundId),[1,3,4,5,6]);
  assert.equal(right.ticketsAvailable,true);
  assert.equal(right.a9BalanceRaw,null);
  for(const [result,owner] of [[left,alice],[right,bob]]){
    assert.equal(result.onchainAvailable,false);
    assert.ok(result.tickets.every(t=>t.owner===owner));
  }
  visited.length=0;
  assert.equal((await tc.fetchUserPortfolio(alice,{...opts,roundIds:[]})).a9BalanceRaw,'10');
  assert.deepEqual(visited,[]);
});

test('owner-only user enrichment isolates concurrent wallets and fails closed on a partial D1 failure',async()=>{
  const {createApiRouter}=await import('../src/api.mjs');
  const seen=[];
  const read=async owner=>{seen.push(owner); await setImmediate();return {walletAddress:owner};};
  let failing=false;
  const route=createApiRouter({
    env:{A9_NETWORK:'mainnet'}, stateStore:{getProtocolState:()=>({currentRoundId:0})},
    walletSessions:{get:async()=>({walletKey:alice,walletAddress:alice,accountId:alice})},
    promoEngine:{getBalance:read},presaleEngine:{getQuota:async owner=>{
      if(failing) throw Error('offline quota failure');
      return read(owner);
    }},
    socialStore:{getTeamByWallet:async owner=>{await read(owner);return null;}},
    userReader:async wallet=>({tickets:[],ticketsAvailable:true,balanceAvailable:true,a9BalanceRaw:wallet===alice?'10':'20'}),
  });
  const get=owner=>route({method:'GET',pathname:'/api/user/'+encodeURIComponent(owner)});
  const [a,b]=await Promise.all([get(alice),get(bob)]);
  assert.equal(a.body.data.privateDataVisible,true);
  assert.equal(a.body.data.promo.walletAddress,alice);
  assert.equal(b.body.data.privateDataVisible,false);
  assert.equal(b.body.data.promo,null);
  assert.equal(b.body.data.presaleQuota,null);
  assert.equal(b.body.data.team,null);
  assert.deepEqual(seen,[alice,alice,alice]);
  failing=true;
  const failure=await get(alice);
  assert.ok(failure.status>=500);
  assert.equal(failure.body.data,undefined);
});

test('balance and tickets are session-only projections, independent of team and alias reads',async()=>{
  const {createApiRouter}=await import('../src/api.mjs');
  const {formatTonAddress,parseTonAddress,normalizeTonAddress}=await import('../src/ton-address.mjs');
  const friendly=formatTonAddress(0,parseTonAddress(alice).hash);
  for(const role of ['none','member','captain']){
    for(const wallet of [alice,friendly]){
      let calls=0, lookups=0;
      const route=createApiRouter({
        env:{A9_NETWORK:'mainnet'},stateStore:{getProtocolState:()=>({currentRoundId:0})},
        walletSessions:{get:async()=>({walletKey:alice,walletAddress:alice,accountId:alice})},
        userReader:async owner=>{
          assert.equal(normalizeTonAddress(owner),alice);lookups++;
          return {protocolVersion:'v17.5',ticketsAvailable:true,tickets:[],balanceAvailable:true,a9BalanceRaw:'12',extra:'internal'};
        },
        promoEngine:{getBalance:async()=>{calls++;return {};}},
        presaleEngine:{getQuota:async()=>{calls++;return {};}},
        socialStore:{getTeamByWallet:async()=>{calls++;return role==='none'?null:{teamId:'demo',captainWallet:role==='member'?bob:alice};}},
        chestEngine:{getCaptainFoundingBonusStatus:async()=>{calls++;return {paid:true};}},
      });
      const get=(key,view)=>route({method:'GET',pathname:'/api/user/'+encodeURIComponent(key),query:{view}});
      const [balance,tickets,denied]=await Promise.all([get(wallet,'balance'),get(wallet,'tickets'),get(bob,'tickets')]);
      assert.equal(denied.status,403);
      assert.equal((await get(wallet,'other')).status,400);
      for(const {body:{data}} of [balance,tickets]){
        assert.equal(data.privateDataVisible,true);
        assert.equal(data.a9BalanceRaw,'12');
        for(const key of ['team','promo','presaleQuota','extra'])assert.ok(!Object.hasOwn(data,key));
      }
      assert.equal(balance.body.data.lockedRaw,'0');
      assert.deepEqual(balance.body.data.tickets,[]);
      const otherNetwork=formatTonAddress(0,parseTonAddress(alice).hash,{testOnly:true});
      assert.equal((await get(otherNetwork,'balance')).status,400);
      assert.deepEqual(tickets.body.data.tickets,[]);
      assert.equal(tickets.body.data.ticketRange.currentRoundId,0);
      assert.equal(lookups,2);
      assert.equal(calls,0);
      const full=await get(wallet);
      assert.equal(full.body.data.team?.role??'none',role);
      assert.equal(calls,role==='captain'?4:3);
    }
  }
});
test('expired wallet projection cannot read chain, invalid ticket arrays cannot imply zero',async()=>{
  const {createApiRouter}=await import('../src/api.mjs');
  let active=false,reads=0;
  const route=createApiRouter({env:{A9_NETWORK:'mainnet'},stateStore:{getProtocolState:()=>({currentRoundId:0})},
    walletSessions:{get:async()=>active?{walletKey:alice}:null},
    userReader:async()=>{reads++;return {ticketsAvailable:true,tickets:{},balanceAvailable:false};}});
  const get=()=>route({method:'GET',pathname:'/api/user/'+encodeURIComponent(alice),query:{view:'balance'}});
  assert.equal((await get()).status,401);
  assert.equal(reads,0);
  active=true;
  const {body:{data}}=await get();
  assert.equal(data.ticketsAvailable,false);
  assert.equal(data.lockedRaw,null);
  assert.equal(data.claimableRaw,null);
});

test('ticket projection includes identity for rechecks and strips unconsumed ticket fields',async()=>{
  const {createApiRouter}=await import('../src/api.mjs');
  const route=createApiRouter({env:{A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5'},
    stateStore:{getProtocolState:()=>({currentRoundId:1})},
    walletSessions:{get:async()=>({walletKey:alice})},
    userReader:async()=>({ticketsAvailable:true,tickets:[{roundId:1,owner:alice,amountRaw:'50',
      pending:false,exited:false,principalDone:false,rewardClaimedRaw:'0',internalField:'omit'}]})});
  const get=async view=>(await route({method:'GET',pathname:'/api/user/'+encodeURIComponent(alice),query:{view}})).body.data.tickets[0];
  const ticket=await get('tickets');
  assert.equal(ticket.owner,alice);
  assert.equal(ticket.amountRaw,'50');
  assert.equal(ticket.canClaim,false);
  assert.ok(!Object.hasOwn(ticket,'internalField'));
  assert.deepEqual(Object.keys(await get('balance')),['roundState','exited','pending','rewardClaimedRaw','claimableRewardRaw','lockedRemainingRaw']);
});

test('fresh portfolio requires the matching session, isolates wallets and preserves native zero',async()=>{
  const {createApiRouter}=await import('../src/api.mjs');
  const cache=new Map();
  let session=null, reads=0;
  const route=createApiRouter({env:{A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5'},
    stateStore:{getProtocolState:()=>({currentRoundId:0})},
    walletSessions:{get:async()=>session && {walletKey:session}},
    userReader:async(owner,{fresh})=>{
      if (!fresh && cache.has(owner)) return cache.get(owner);
      const data={gramNano:String(reads++),gramBalanceAvailable:true};
      cache.set(owner,data);
      return data;
    }});
  const get=async(wallet,fresh)=>route({method:'GET',pathname:'/api/user/'+encodeURIComponent(wallet),
    query:{view:'balance',fresh}});
  assert.equal((await get(alice,'1')).status,401);
  assert.equal(reads,0);
  session=alice;
  const zero=(await get(alice)).body.data;
  assert.equal(zero.gramNano,'0');
  assert.equal(zero.gramBalanceAvailable,true);
  assert.equal((await get(alice)).body.data.gramNano,'0');
  assert.equal((await get(alice,'1')).body.data.gramNano,'1');
  session=bob;
  assert.equal((await get(bob)).body.data.gramNano,'2');
  session=alice;
  assert.equal((await get(alice)).body.data.gramNano,'1');
  const {body:{data:config}}=await route({method:'GET',pathname:'/api/config',query:{}});
  assert.equal(config.p0UsdE8,'116000');
  assert.equal(config.targetMultiplierBps,15000);
  assert.equal(config.estimatedTargetPriceUsdE8,'174000');
});
