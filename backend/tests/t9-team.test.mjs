import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { SocialStore, createTelegramBotGroupVerifier, TEAM_SWITCH_COOLDOWN_SEC } from '../src/social-store.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { addressAliases } from '../src/ton-address.mjs';
import { TEST_APP_ORIGIN, createSqliteD1, FRESH_SCHEMA, makeV4R2Wallet, proveWalletSession } from './helpers/test-env.mjs';

const sqlite = () => new D1SocialStore({ db: createSqliteD1(FRESH_SCHEMA) });
const valid = { botInGroup: true, operatorIsAdmin: true, chatId: '-100234' };
const race = async attempts => (await Promise.allSettled(attempts))
  .map(r => r.status === 'fulfilled' ? 'ok' : r.reason?.code).sort();

for (const build of [() => new SocialStore(), sqlite]) {
  const label = build().constructor.name;
  test(label + ' concurrent replays preserve first join, aliases and seven-day cooldown', async () => {
    const store = build();
    const other = store.db ? new D1SocialStore({ db: store.db }) : store;
    const wallet = '0:' + 'ab'.repeat(32);
    const friendly = addressAliases(wallet)[1];
    for (const id of ['T-A', 'T-B']) await store.createOrBindTeamGroup({ teamId:id, captainWallet:id }, 999);
    const join = async (target, id, time, address = wallet) => target.joinTeam({teamId:id, walletAddress:address}, time);
    await Promise.all(Array.from({length:32}, (_, i) => join(i%2 ? store : other, 'T-A', 1000+i, i%2 ? friendly : wallet)));
    assert.deepEqual((await store.listTeamMembersWithJoinTime('T-A')).map(m => m.joinedAt).sort((a,b)=>a-b), [999,1000]);
    assert.equal((await store.getTeamByWallet(wallet)).memberCount, 2);
    assert.equal(await store.getReferrer(wallet), null);
    await assert.rejects(join(other,'T-B',1000+TEAM_SWITCH_COOLDOWN_SEC-1), {code:'TEAM_SWITCH_COOLDOWN'});
    await join(other,'T-B',1000+TEAM_SWITCH_COOLDOWN_SEC,friendly);
    assert.equal((await store.getTeamByWallet(wallet)).teamId, 'T-B');
    assert.equal((await store.getTeamByWallet('T-A')).memberCount, 1);
    assert.deepEqual(await race([join(store,'T-A',1000,'new'), join(other,'T-B',1000,'new')]), ['TEAM_SWITCH_COOLDOWN','ok']);
    assert.deepEqual(await race([join(store,'T-A',1000,'new-captain'),
      Promise.resolve().then(() => other.createOrBindTeamGroup({teamId:'T-C', captainWallet:'new-captain'},1001))]), ['TEAM_SWITCH_COOLDOWN','ok']);
    for (const id of ['T-A','T-B']) {
      assert.equal((await store.getTeamByWallet(id)).memberCount, (await store.listTeamMemberWallets(id)).length);
    }
  });

  test(label + ' private group by ID, one captain, one bound team, stale checks and verifier failure', async () => {
    const store = build();
    const bind = async (teamId, captainWallet, tgChatId='-100234') =>
      store.createOrBindTeamGroup({teamId, captainWallet, tgChatId}, 1000);
    assert.deepEqual(await race([bind('T-A','one'),bind('T-A','other')]), ['NOT_CAPTAIN','ok']);
    assert.equal(await store.getTeamByWallet('other'), null);
    assert.equal((await bind('T-B','two')).bindStatus, 'verifying');
    const verify = (teamId, captainWallet, telegramVerifier) =>
      store.verifyTeamGroupBinding({teamId, captainWallet, telegramUserId:'8', telegramVerifier}, 1001);
    const ok = async request => {
      assert.equal(request.tgChatId, '-100234');
      assert.equal(request.tgGroupHandle, null);
      return valid;
    };
    await assert.rejects(verify('T-A','one'), {code:'TELEGRAM_CHECK_UNAVAILABLE'});
    await assert.rejects(verify('T-A','one',async()=>{throw Error('offline');}), {code:'TELEGRAM_CHECK_UNAVAILABLE'});
    await assert.rejects(verify('T-A','one',async()=>({...valid,operatorIsAdmin:false})), {code:'NOT_GROUP_ADMIN'});
    assert.deepEqual(await race([verify('T-A','one',ok),verify('T-B','two',ok)]), ['GROUP_ALREADY_BOUND','ok']);
    assert.equal((await verify('T-A','one',ok)).bindStatus, 'bound');
    assert.equal((await bind('T-A','one')).bindStatus,'bound');
    assert.equal((await store.listBoundTeams()).length,1);
    for (const response of [new Response('bad'),new Response('',{status:429}),new Response('',{status:503})]) {
      const outage=createTelegramBotGroupVerifier('mock',async()=>response);
      await assert.rejects(verify('T-A','one',outage),{code:'TELEGRAM_CHECK_UNAVAILABLE'});
      assert.equal((await store.getTeamByWallet('one')).bindStatus,'bound');
    }
    const fresh=await verify('T-A','one',async()=>{
      await store.joinTeam({teamId:'T-A',walletAddress:'new'},1001);
      return valid;
    });
    assert.equal(fresh.memberCount,2);
    await assert.rejects(verify('T-A','one',async()=>{
      await bind('T-A','one','-100567');
      return valid;
    }), {code:'GROUP_CHANGED'});
    const changed = await store.getTeamByWallet('one');
    assert.equal(changed.tgChatId,'-100567');
    assert.equal(changed.bindStatus,'verifying');
    assert.equal(changed.memberCount,2);
  });
}

test('Telegram verifier checks both members and posting permissions with local API responses', async () => {
  async function check({ username, type='supergroup', bot={status:'member'}, speak=true, operator='administrator' }={}) {
    const ref = username ? '@'+username : '-100234';
    const verifier = createTelegramBotGroupVerifier('mock', async url => {
      const { pathname, searchParams } = new URL(url);
      const method = pathname.split('/').at(-1);
      if (method === 'getChat') assert.equal(searchParams.get('chat_id'),ref);
      const result = {
        getMe:{ id:9 }, getChat:{ id:-100234,type,username,permissions:{can_send_messages:speak} },
        getChatMember:searchParams.get('user_id') === '9' ? bot : { status:operator }, getChatMemberCount:10,
      }[method];
      assert.ok(result);
      return Response.json({ok:true,result});
    });
    return verifier({ telegramUserId:'8', ...(username ? {tgGroupHandle:ref} : {tgChatId:ref}) });
  }
  assert.equal((await check({username:'public_group'})).groupHandle,'@public_group');
  assert.equal((await check({type:'group',operator:'creator'})).reason,'OK');
  assert.equal((await check({type:'channel'})).reason,'NOT_A_GROUP');
  assert.equal((await check({operator:'member'})).reason,'NOT_GROUP_ADMIN');
  assert.equal((await check({speak:false})).reason,'BOT_NOT_IN_GROUP');
  for (const bot of [{status:'left'},{status:'restricted',is_member:true,can_send_messages:false}]) {
    assert.equal((await check({bot})).reason,'BOT_NOT_IN_GROUP');
  }
});

test('existing webhook recognizes the group command without binding anyone', async () => {
  const socialStore = new SocialStore();
  const replies=[];
  const route = createApiRouter({env:{A9_TG_WEBHOOK_SECRET:'local'},socialStore,
    broadcaster:{sendBotReply:async reply=>{replies.push(reply);return {sent:true};}}});
  const result=await route({method:'POST',pathname:'/api/telegram/webhook',headers:{'x-telegram-bot-api-secret-token':'local'},
    body:{message:{text:'/start@A9_TonBot t9',chat:{type:'supergroup',id:-100234},from:{id:8}}}});
  assert.equal(result.status,200);
  assert.equal(replies.length,1);
  assert.ok(replies[0].inlineKeyboard.flat().some(item=>item.url==='https://t.me/A9_TonBot?startapp=team'));
  assert.equal(socialStore.getReferrer('8'),null);
  assert.equal(socialStore.teams.size,0);
});

test('join API enforces session, owner and pilot; no new referral or bonus from invite or replay', async () => {
  const env={A9_NETWORK:'testnet',A9_PILOT_MODE:'allowlist',A9_PUBLIC_ORIGIN:TEST_APP_ORIGIN,A9_CHEST_OPEN_ENABLED:'1'};
  const socialStore=sqlite();
  let grants=0;
  const route=createApiRouter({env,socialStore,chestEngine:{grantCaptainFoundingBonus:async()=>{grants++;}}});
  const user=await makeV4R2Wallet(), headers=await proveWalletSession(route,user);
  const join=(teamId,h=headers) => route({method:'POST',pathname:'/api/team/join',headers:h,body:{teamId},nowSec:1001});
  const id='T-1005';
  await socialStore.createOrBindTeamGroup({teamId:id,captainWallet:'owner',tgChatId:'-100234'},1000);
  assert.equal((await join(id,{origin:TEST_APP_ORIGIN})).status,401);
  assert.equal((await join(id)).body.error.code,'PILOT_ACCESS_DENIED');
  env.A9_PILOT_ALLOWLIST_WALLETS=user.address;
  assert.equal((await join('T-404')).body.error.code,'TEAM_NOT_FOUND');
  assert.equal(await socialStore.getTeamByWallet(user.address),null);
  const results=await Promise.all(Array.from({length:12},()=>join(id)));
  for (const result of results) {
    assert.equal(result.status,200);
    assert.equal(result.body.data.memberCount,2);
    assert.equal('tgChatId' in result.body.data,false);
  }
  assert.equal(await socialStore.getReferrer(user.address),null);
  await socialStore.bindReferral(user.address,'0:'+'cd'.repeat(32),1002);
  await join(id);
  assert.equal(await socialStore.getReferrer(user.address),'0:'+'cd'.repeat(32));
  assert.equal(grants,0);
  const stranger=await makeV4R2Wallet();
  assert.equal((await route({method:'GET',pathname:'/api/team/'+stranger.address,headers,nowSec:1003})).status,403);
});

test('D1 explicit legacy referral and join commit together or roll back together', async () => {
  const store = sqlite();
  const walletAddress = '0:'+'a1'.repeat(32), referrerId = '0:'+'b2'.repeat(32);
  const join = (teamId, wallet = walletAddress, ref = referrerId) =>
    store.joinTeam({teamId, walletAddress:wallet, referrerId:ref},1001);
  await store.createOrBindTeamGroup({teamId:'T-A',captainWallet:'cap'},1000);
  await store.createOrBindTeamGroup({teamId:'T-B',captainWallet:'second'},1000);
  await assert.rejects(join('T-unknown'), {code:'TEAM_NOT_FOUND'});
  assert.equal(await store.getReferrer(walletAddress), null);
  await assert.rejects(join('T-A','second','legacy-ref'), {code:'TEAM_SWITCH_COOLDOWN'});
  assert.equal(await store.getReferrer('second'), null);
  const batch=store.db.batch;
  store.db.batch=statements=>batch(statements.map(stmt => stmt._sql.includes('INTO referrals')
    ? store.db.prepare('SELECT * FROM unavailable_referral_store') : stmt));
  await assert.rejects(join('T-A'),/unavailable_referral_store/);
  store.db.batch=batch;
  assert.equal(await store.getTeamByWallet(walletAddress),null);
  assert.equal((await store.getTeamByWallet('cap')).memberCount,1);
  await join('T-A');
  assert.equal(await store.getReferrer(walletAddress), referrerId);
  await join('T-A',walletAddress,'0:'+'c3'.repeat(32));
  assert.equal(await store.getReferrer(walletAddress), referrerId);
  await store.joinTeam({teamId:'T-A',walletAddress:referrerId},1002);
  await assert.rejects(join('T-B',referrerId,'0:'+'c3'.repeat(32)), {code:'TEAM_SWITCH_COOLDOWN'});
  assert.equal(await store.getReferrer(referrerId),null);
});

for (const [label,build] of [['memory',()=>new SocialStore()],['D1',sqlite]]) {
  test(label+' · mixed addresses, first-touch isolation and switch exactly on day seven',async()=>{
    const s=build(), other=s.db ? new D1SocialStore({db:s.db}) : s;
    const a='0:'+'fa'.repeat(32), ref='0:'+'bc'.repeat(32), second='0:'+'cd'.repeat(32);
    const aliases=[a,a.toUpperCase(),...addressAliases(a).slice(1,3),addressAliases(a)[1].replaceAll('-','+').replaceAll('_','/')];
    for (const teamId of ['T-1005','G-22']) await s.createOrBindTeamGroup({teamId,captainWallet:teamId},100);
    const move=async(store,teamId,i,at,referrerId)=>store.joinTeam({teamId,walletAddress:aliases[i%aliases.length],referrerId},at);
    await assert.rejects(move(s,'T-MISSING',1,101,ref),{code:'TEAM_NOT_FOUND'});
    assert.equal(await s.getReferrer(a),null);
    await Promise.all(Array.from({length:25},(_,i)=>move(i%2?s:other,'T-1005',i,105)));
    const counts=async()=>Promise.all(['T-1005','G-22'].map(async id=>{
      const count=(await s.getTeamByWallet(id)).memberCount;
      assert.equal(count,(await s.listTeamMemberWallets(id)).length);
      return count;
    }));
    assert.deepEqual(await counts(),[2,1]);
    await assert.rejects(move(s,'G-22',2,105+TEAM_SWITCH_COOLDOWN_SEC-1,second),{code:'TEAM_SWITCH_COOLDOWN'});
    assert.equal(await s.getReferrer(a),null);
    assert.deepEqual(await counts(),[2,1]);
    await s.bindReferral(aliases[1],ref,106);
    await move(other,'T-1005',3,305);
    await move(other,'G-22',4,105+TEAM_SWITCH_COOLDOWN_SEC);
    assert.equal(await s.getReferrer(aliases[2]),ref);
    assert.deepEqual(await counts(),[1,2]);
    await assert.rejects(move(s,'T-1005',0,106+TEAM_SWITCH_COOLDOWN_SEC,second),{code:'TEAM_SWITCH_COOLDOWN'});
    assert.equal(await s.getReferrer(a),ref);
  });

  test(label+' · revoked membership invalidates stale success, private group loses its handle',async()=>{
    const store=build(),teamId='T-1005',captainWallet='cap';
    const verify=(fn,at)=>store.verifyTeamGroupBinding({teamId,captainWallet,telegramUserId:'7',telegramVerifier:fn},at);
    const yes=async()=>({...valid,groupHandle:'@public_group'});
    await store.createOrBindTeamGroup({teamId,captainWallet,tgGroupHandle:'@public_group'},100);
    assert.equal((await verify(yes,101)).bindStatus,'bound');
    const start=Promise.withResolvers(), release=Promise.withResolvers();
    const late=verify(async()=>{start.resolve();await release.promise;return yes();},102);
    await start.promise;
    await assert.rejects(verify(async()=>({...valid,operatorIsAdmin:false}),103),{code:'NOT_GROUP_ADMIN'});
    release.resolve();
    await assert.rejects(late,{code:'GROUP_CHANGED'});
    assert.equal((await store.getTeamByWallet(captainWallet)).bindStatus,'expired');
    assert.equal((await store.listBoundTeams()).length,0);
    const privateGroup=await verify(async()=>({...valid,groupHandle:null}),104);
    assert.equal(privateGroup.tgGroupHandle,null);
    await assert.rejects(verify(async()=>({...valid,botInGroup:false}),105),{code:'BOT_NOT_IN_GROUP'});
    assert.equal((await store.getTeamByWallet(captainWallet)).bindStatus,'expired');
  });
}

test('pilot in join route: new proof sessions independently allow and deny, no paid actions',async()=>{
  const a=await makeV4R2Wallet(), b=await makeV4R2Wallet();
  const env={A9_NETWORK:'testnet',A9_PILOT_MODE:'allowlist',A9_PUBLIC_ORIGIN:TEST_APP_ORIGIN,
    A9_PILOT_ALLOWLIST_WALLETS:addressAliases(a.address)[1]};
  const socialStore=sqlite();
  const route=createApiRouter({env,socialStore});
  const teamId='T-1005';
  await socialStore.createOrBindTeamGroup({teamId,captainWallet:'owner'},100);
  const first=await proveWalletSession(route,a), second=await proveWalletSession(route,b);
  const join=headers=>route({method:'POST',pathname:'/api/team/join',headers,body:{teamId},nowSec:1001});
  assert.equal((await join(second)).body.error.code,'PILOT_ACCESS_DENIED');
  assert.equal(await socialStore.getTeamByWallet(b.address),null);
  assert.equal((await join(first)).body.data.teamId,teamId);
  const get=(wallet,headers)=>route({method:'GET',pathname:'/api/team/'+wallet.address,headers,nowSec:1002});
  assert.equal((await get(a,first)).body.data.teamId,teamId);
  assert.equal((await get(a,second)).status,403);
  assert.equal((await get(b,second)).body.data,null);
  env.A9_PILOT_ALLOWLIST_WALLETS=a.address+',bad-entry';
  assert.equal((await join(first)).body.error.code,'PILOT_ACCESS_DENIED');
  assert.equal((await socialStore.getTeamByWallet(a.address)).memberCount,2);
  assert.equal(await socialStore.getReferrer(a.address),null);
  assert.equal(await socialStore.getReferrer(b.address),null);
});
