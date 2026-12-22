import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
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
