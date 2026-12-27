// D-09 / D-13 / D-14 lightweight tests: Telegram initData/start-param parsing,
// mini login field, actionable error copy and invite link generation.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readLaunch, readTelegramInitData, readTelegramStartParam, readLaunchReferral, parseInviteParam, buildInviteLinks, chestLink, readChestLaunch,
} from './launch.js';
import {privateClient, reviewAndSend} from './client.js';
import {referralDrops,newbieOffer} from './panels.js';
import {failureNotice} from './notices.js';

const wallet = '0:' + '3'.repeat(64);
const t = (zh) => zh;
const RAW_INIT = 'query_id=AA&user=%7B%22id%22%3A123%7D&auth_date=1700000000&hash=abcdef';
const encoded = encodeURIComponent(RAW_INIT);

function encodeInit(overrides = {}) {
  return new URLSearchParams({query_id:'AA', user:'{"id":123}', auth_date:'1700000000', hash:'abcdef', ...overrides}).toString();
}

test('D-09 readTelegramInitData: hash first, then query, then Telegram WebApp; decodes once and catches bad input', () => {
  const hashA = '#tgWebAppData=' + encodeURIComponent(RAW_INIT) + '&tgWebAppVersion=9';
  const searchB = '?tgWebAppData=' + encodeURIComponent(RAW_INIT.replace('abcdef', 'bbbbbb')) + '&lang=en';
  const webApp = {initData: RAW_INIT.replace('abcdef', 'cccccc')};

  // Priority: hash > query > window.Telegram.WebApp.initData.
  assert.equal(readTelegramInitData({hash:hashA, search:searchB, webApp}), RAW_INIT);
  assert.equal(readTelegramInitData({hash:'', search:searchB, webApp}), RAW_INIT.replace('abcdef', 'bbbbbb'));
  assert.equal(readTelegramInitData({hash:'#/team?ref=CAND01', search:'', webApp}), RAW_INIT.replace('abcdef', 'cccccc'));
  assert.equal(readTelegramInitData({hash:'', search:'', webApp}), RAW_INIT.replace('abcdef', 'cccccc'));

  // No source -> empty string (caller shows the "identity unavailable" hint).
  assert.equal(readTelegramInitData({hash:'#/market', search:'?lang=en', webApp:null}), '');
  assert.equal(readTelegramInitData({}), '');
  // A malformed/implausible tgWebAppData is treated as absent, not sent as a credential.
  assert.equal(readTelegramInitData({hash:'#tgWebAppData=%E0%A4%A', search:'', webApp:null}), '');
  assert.equal(readTelegramInitData({hash:'#tgWebAppData=fixture', search:'', webApp:null}), '');

  // Query-encoded (double-encoded) initData is decoded safely.
  assert.equal(readTelegramInitData({hash:'#tgWebAppData=' + encodeURIComponent(encoded), search:'', webApp:null}), RAW_INIT);
  // Hash launch data in the query string still works for query-based launch entry points.
  assert.equal(readTelegramInitData({hash:'#/round', search:'?tgWebAppData=' + encodeURIComponent(RAW_INIT), webApp:null}), RAW_INIT);
  // A throwing/garbage WebApp object does not break parsing.
  assert.equal(readTelegramInitData({hash:'', search:'', webApp:{get initData(){ throw new Error('blocked'); }}}), '');
});

test('D-14 start parameters: tgWebAppStartParam/startapp/start, initData start_param and ref priority', () => {
  const launchHash = '#tgWebAppData=' + encodeURIComponent(RAW_INIT) + '&tgWebAppStartParam=invite_CAND01';
  assert.equal(readTelegramStartParam({hash:launchHash, search:'', webApp:null}, RAW_INIT), 'invite_CAND01');
  assert.equal(readTelegramStartParam({hash:'#/round', search:'?startapp=invite_CAND01', webApp:null}), 'invite_CAND01');
  assert.equal(readTelegramStartParam({hash:'#/round', search:'?start=invite_CAND01', webApp:null}), 'invite_CAND01');
  assert.equal(readTelegramStartParam({hash:'#/round', search:'', webApp:{initDataUnsafe:{start_param:'invite_CAND01'}}}), 'invite_CAND01');
  const withStart = encodeInit({start_param:'invite_CAND01'});
  assert.equal(readTelegramStartParam({hash:'#tgWebAppData=' + encodeURIComponent(withStart), search:'', webApp:null}), 'invite_CAND01');

  // Launch referral captured from start parameters before a bare `ref`.
  assert.deepEqual(
    (({code,startapp,ref,source}) => ({code,startapp,ref,source}))(
      readLaunchReferral({hash:launchHash, search:'?ref=OTHER1', webApp:null})),
    {code:'CAND01', startapp:'invite_CAND01', ref:'CAND01', source:'startparam'});
  assert.deepEqual(
    (({code,startapp,ref,source}) => ({code,startapp,ref,source}))(
      readLaunchReferral({hash:'#/round', search:'?startapp=invite_CAND01', webApp:null})),
    {code:'CAND01', startapp:'invite_CAND01', ref:'CAND01', source:'startparam'});
  // Web fallback link shape and query-ref both carry the bare code as `ref`.
  for (const env of [{hash:'#/team?ref=CAND01', search:'', webApp:null}, {hash:'#/team', search:'?ref=CAND01', webApp:null}]) {
    assert.deepEqual((({code,startapp,ref,source}) => ({code,startapp,ref,source}))(readLaunchReferral(env)),
      {code:'CAND01', startapp:null, ref:'CAND01', source:'ref'});
  }
  // Plain 6-char startapp is forwarded as `ref` (server rejects bare startapp).
  assert.deepEqual((({code,startapp,ref}) => ({code,startapp,ref}))(
    readLaunchReferral({hash:'#/round', search:'?startapp=CAND01', webApp:null})),
  {code:'CAND01', startapp:null, ref:'CAND01'});
  // Team invite shapes pass through as startapp and keep the referrer code.
  assert.deepEqual((({code,startapp}) => ({code,startapp}))(
    readLaunchReferral({hash:'', search:'?startapp=invite_G-TEAM1_CAND01', webApp:null})),
  {code:'CAND01', startapp:'invite_G-TEAM1_CAND01'});
  // Non-invite launch params and junk never become a referral.
  assert.equal(readLaunchReferral({hash:'#/round', search:'?startapp=round_2', webApp:null}), null);
  assert.equal(readLaunchReferral({hash:'#/round', search:'?start=round_2', webApp:null}), null);
  assert.equal(readLaunchReferral({hash:'', search:'?ref=A9DEMO', webApp:null})?.code, 'A9DEMO');
  assert.equal(readLaunchReferral({hash:'', search:'?startapp=invite_%3Cscript%3E', webApp:null}), null);
});

test('one launch resolves both routes and referrals with key priority before URL priority', () => {
  const hash = '#/market?sku=chest_gold&ref=ABC123';
  assert.deepEqual(readLaunch({hash, search:'?ref=ZZZZZZ'}), {
    target:{skuId:'chest_gold',ref:'ABC123'},
    pendingReferral:{code:'ABC123',ref:'ABC123',raw:'ABC123',source:'ref',startapp:null},
  });
  const override = {hash:hash+'&start=ZZZZZZ', search:'?tgWebAppStartParam=shop_chest_bronze_123ABC'};
  assert.deepEqual(readLaunch(override).target, {skuId:'chest_bronze',ref:'123ABC'});
  assert.equal(readLaunch(override).pendingReferral.code,'123ABC');
  assert.deepEqual(readLaunch({hash:hash+'&ref=B22222', search:'?ref=C33333'}), {target:null,pendingReferral:null});
});

test('D-14 parseInviteParam/buildInviteLinks: only existing server attribution shapes; safe bot-handle fallback', () => {
  assert.equal(parseInviteParam('invite_CAND01').startapp, 'invite_CAND01');
  assert.equal(parseInviteParam('i_CAND01').startapp, 'invite_CAND01');
  assert.equal(parseInviteParam('CAND01').startapp, null);
  assert.equal(parseInviteParam('CAND01').ref, 'CAND01');
  assert.equal(parseInviteParam('invite_toolong123'), null);
  assert.equal(parseInviteParam('ref_CAND01').code, 'CAND01');
  assert.equal(parseInviteParam(''), null);

  assert.deepEqual(buildInviteLinks({code:'CAND01', botHandle:'A9_TonBot'}), {
    code:'CAND01', telegram:'https://t.me/A9_TonBot?startapp=invite_CAND01',
    web:'https://a9.lat/#/team?ref=CAND01', link:'https://t.me/A9_TonBot?startapp=invite_CAND01',
  });
  assert.equal(buildInviteLinks({code:'cand01', botHandle:'@A9_TonBot'}).code, 'CAND01');
  for (const botHandle of ['', '@', 'bad handle', 'bot/../x', null, undefined, 'A9_TonBot?start=x']) {
    const links = buildInviteLinks({code:'CAND01', botHandle});
    assert.equal(links.telegram, null, String(botHandle));
    assert.equal(links.link, 'https://a9.lat/#/team?ref=CAND01');
  }
  assert.equal(buildInviteLinks({code:'bad', botHandle:'A9_TonBot'}), null);
  assert.equal(buildInviteLinks({code:'CAND01'}).telegram, null);
  // The generated link is consumed by the same parser (invite_<code> -> startapp).
  const link = new URL(buildInviteLinks({code:'CAND01', botHandle:'A9_TonBot'}).telegram);
  assert.equal(link.searchParams.get('startapp'), 'invite_CAND01');
  assert.equal(parseInviteParam(link.searchParams.get('startapp')).code, 'CAND01');
});

function harness({surface = 'mini', initData = '', verifyError = null} = {}) {
  const mini = surface === 'mini';
  const transport = mini ? 'bearer' : 'cookie';
  const now = Math.floor(Date.now()/1000);
  const calls = [];
  let verifyCount = 0;
  async function request(url, init = {}) {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({url, method:init.method, body, headers:init.headers, path});
    if (verifyError && path === '/api/auth/ton-proof/verify') {
      verifyCount += 1;
      return {ok:false, status:401, json:async()=>({ok:false, error:{code:verifyError}})};
    }
    let data;
    if (path === '/api/auth/ton-proof/payload') {
      data = {payload:'candidate-proof', expiresAt:now+300, ...(mini ? {attemptToken:body?.attempt} : {})};
    } else if (path === '/api/auth/ton-proof/verify') {
      data = {walletKey:wallet, network:'-239', transport, ...(mini ? {bearerToken:'ab'.repeat(32), expiresAt:now+600, telegramBound:Boolean(initData)} : {})};
    } else if (path === '/api/auth/session') {
      data = {authenticated:true, walletKey:wallet, transport, network:'-239'};
    } else if (path === '/api/me') {
      data = {walletKey:wallet, network:'-239', purpose:transport, referralCode:'CAND01'};
    } else throw new Error('unexpected '+path);
    return {ok:true, status:200, json:async()=>({ok:true, data:structuredClone(data)})};
  }
  const connect = async payload => {
    assert.equal(payload, 'candidate-proof');
    return {account:{chain:'-239', address:wallet, publicKey:'11'.repeat(32), walletStateInit:'te6ccgEBAQEAAgAAAA=='},
      connectItems:{tonProof:{proof:{payload}}}};
  };
  return {calls, request, connect, get verifyCount(){ return verifyCount; }};
}

for (const surface of ['mini', 'web']) {
  test(surface+' never replays an order, signing review or ambiguous wallet submission',async t=>{
    const h=harness({surface});
    const attempts=[];
    let approved=false, sends=0;
    const expiresAt=Math.floor(Date.now()/1000)+180;
    const client=privateClient({surface,origin:surface==='mini'?'https://app.a9.lat':'https://a9.lat',
      request:async(url,init)=>{
        const path=new URL(url).pathname;
        if (!['/api/presale/intent','/api/wallet/signing-review'].includes(path)) return h.request(url,init);
        attempts.push(init.method+' '+path);
        if (!approved) return Response.json({ok:false,error:{code:'UNAVAILABLE'}},{status:503});
        return Response.json({ok:true,data:{intentId:'web17-pay:local',expiresAt}});
      }});
    t.after(()=>client.clear());
    await client.login(h.connect);
    const review=()=>reviewAndSend({client,wallet,current:()=>({chain:'-239',address:wallet}),
      intent:{action:'presale',refId:'local',transaction:{validUntil:expiresAt}},
      send:async()=>{sends++;throw Error('unknown wallet result');}});
    await assert.rejects(client.post('/api/presale/intent'),{code:'UNAVAILABLE'});
    await assert.rejects(review(),{code:'UNAVAILABLE'});
    assert.equal(sends,0);
    approved=true;
    await assert.rejects(review(),/unknown wallet result/);
    assert.deepEqual(attempts,['POST /api/presale/intent','POST /api/wallet/signing-review','POST /api/wallet/signing-review']);
    assert.equal(sends,1);
  });

  test(`D-13 ${surface} login carries telegramInitData only where supported and keeps initData out of URL/headers`, async () => {
    const h = harness({surface, initData: surface === 'mini' ? RAW_INIT : ''});
    const client = privateClient({surface, origin: surface === 'mini' ? 'https://app.a9.lat' : 'https://a9.lat',
      request: h.request, telegramInitData: surface === 'mini' ? RAW_INIT : ''});
    try {
      const me = await client.login(h.connect);
      assert.equal(me.walletKey, wallet);
      if (surface === 'mini') {
        assert.equal(me.telegramBound, true);
        assert.equal(me.referralCode, 'CAND01');
      }
      const verify = h.calls.find(call => call.path === '/api/auth/ton-proof/verify');
      assert.ok(verify, 'verify called');
      if (surface === 'mini') {
        assert.equal(verify.body.telegramInitData, RAW_INIT);
        assert.equal(verify.body.transport, 'bearer');
        // /payload does not need the initData; it must not be repeated there.
        assert.equal('telegramInitData' in h.calls.find(call => call.path === '/api/auth/ton-proof/payload').body, false);
      } else {
        assert.equal('telegramInitData' in verify.body, false);
        assert.equal('telegramInitData' in h.calls.find(call => call.path === '/api/auth/ton-proof/payload').body, false);
      }
      // Never leaked into request URLs or headers (only the verify JSON body).
      assert.equal(h.calls.some(call => call.url.includes('auth_date') || JSON.stringify(call.headers).includes('auth_date')), false);
    } finally { client.clear(); }
  });
}

test('D-09/D-13 mini login without initData still signs in; binding hint is false and verify omits the field', async () => {
  const h = harness({surface:'mini', initData:''});
  const client = privateClient({surface:'mini', origin:'https://app.a9.lat', request:h.request,
    telegramInitData: () => ''});
  try {
    const me = await client.login(h.connect);
    assert.equal(me.walletKey, wallet);
    assert.equal(me.telegramBound, false);
    const verify = h.calls.find(call => call.path === '/api/auth/ton-proof/verify');
    assert.equal('telegramInitData' in verify.body, false);
  } finally { client.clear(); }
});

test('D-09 initData is read at sign-in time via the provider (late Telegram WebApp.initData)', async () => {
  let current = '';
  const h = harness({surface:'mini'});
  const client = privateClient({surface:'mini', origin:'https://app.a9.lat', request:h.request,
    telegramInitData: () => current});
  try {
    await client.login(h.connect);
    assert.equal('telegramInitData' in h.calls.find(call => call.path === '/api/auth/ton-proof/verify').body, false);
    client.clear();
    current = RAW_INIT;
    const h2 = harness({surface:'mini', initData:RAW_INIT});
    // Same client re-used would need the harness; a fresh client with the provider proves the read happens per login.
    const client2 = privateClient({surface:'mini', origin:'https://app.a9.lat', request:h2.request,
      telegramInitData: () => current});
    try {
      const me = await client2.login(h2.connect);
      assert.equal(me.telegramBound, true);
      assert.equal(h2.calls.find(call => call.path === '/api/auth/ton-proof/verify').body.telegramInitData, RAW_INIT);
    } finally { client2.clear(); }
  } finally { client.clear(); }
});

test('D-09/D-13 invalid initData fails closed with one attempt and a clear message (no retry loop)', async () => {
  const h = harness({surface:'mini', initData:RAW_INIT, verifyError:'TELEGRAM_INIT_DATA_INVALID'});
  const client = privateClient({surface:'mini', origin:'https://app.a9.lat', request:h.request,
    telegramInitData: RAW_INIT});
  try {
    await assert.rejects(() => client.login(h.connect), error => {
      assert.equal(error.code, 'TELEGRAM_INIT_DATA_INVALID');
      assert.match(failureNotice(error, t), /Telegram.*重新打开/);
      return true;
    });
    assert.equal(h.verifyCount, 1);
    assert.equal(h.calls.filter(call => call.path === '/api/auth/ton-proof/verify').length, 1);
    assert.equal(h.calls.some(call => call.path === '/api/auth/session' || call.path === '/api/me'), false);
  } finally { client.clear(); }
});

test('D-09 network/timeout/non-JSON failures surface stable codes; fetch is attempted once', async () => {
  for (const [thrown, expected] of [
    [Object.assign(new TypeError('fetch failed'), {}), 'API_UNAVAILABLE'],
    [Object.assign(new Error('timeout'), {name:'TimeoutError'}), 'TIMEOUT'],
  ]) {
    let count = 0;
    const client = privateClient({surface:'mini', origin:'https://app.a9.lat',
      request: async () => { count += 1; throw thrown; }, telegramInitData: RAW_INIT});
    try {
      await assert.rejects(() => client.login(async payload => ({account:{chain:'-239',address:wallet},
        connectItems:{tonProof:{proof:{payload}}}})), error => {
        assert.equal(error.code, expected);
        assert.ok(failureNotice(error, t).length > 0);
        return true;
      });
      assert.equal(count, 1);
    } finally { client.clear(); }
  }
  const client = privateClient({surface:'mini', origin:'https://app.a9.lat',
    request: async () => ({ok:false, status:502, json:async()=>{ throw new SyntaxError('bad json'); }}), telegramInitData:''});
  try {
    await assert.rejects(() => client.login(async () => ({})), error => error.code === 'API_UNAVAILABLE');
  } finally { client.clear(); }
});

test('D-09/D-13 failureNotice maps channel/quote/auth errors to actionable Chinese copy and stays quiet for unknown codes', () => {
  for (const code of ['CHECKOUT_CHANNEL_CLOSED','LIVE_FUNDS_DISABLED']) {
    const message = failureNotice({code}, t);
    assert.match(message, /新支付/);
    assert.doesNotMatch(message, /重复付款/);
  }
  const requires = failureNotice({code:'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA'}, t);
  assert.match(requires, /Telegram/);
  assert.match(requires, /重新打开并登录，或改用网页版支付/);
  assert.match(failureNotice({code:'TELEGRAM_INIT_DATA_INVALID'}, t), /Telegram.*过期|Telegram 启动身份/);
  assert.match(failureNotice({code:'TELEGRAM_LINK_CONFLICT'}, t), /钱包和账号不匹配.*原钱包和账号登录/);
  assert.match(failureNotice({code:'QUOTE_CHANGED'}, t), /重新查看订单/);
  assert.match(failureNotice({code:'AUTH_REQUIRED'}, t), /重新连接钱包/);
  assert.match(failureNotice({code:'SESSION_CHANGED'}, t), /重新连接钱包/);
  assert.match(failureNotice({code:'API_UNAVAILABLE'}, t), /网络或服务/);
  assert.match(failureNotice({code:'TIMEOUT'}, t), /超时/);
  for (const code of ['NEWBIE_CARD_QUOTA_EXHAUSTED','PROMO_CARD_QUOTA_EXHAUSTED']) {
    assert.match(failureNotice({code}, t), /新人 20 张 T1 已领完/);
    assert.match(failureNotice({code}, (zh, en) => en), /Starter T1 cards are all claimed/);
  }
  assert.equal(failureNotice({code:'SOME_NEW_CODE'}, t), '');
  assert.equal(failureNotice({}, t), '');
  // English copy is available too (language toggle uses t(zh,en)).
  const en = failureNotice({code:'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA'}, (zh, english) => english);
  assert.match(en, /Telegram/);
  assert.match(en, /website/);
});

test('chest links keep only a validated target and referral across both launch transports',()=>{
  const chestId='ch_123456789abc',skuId='chest_legendary',code='AA1212';
  for (const surface of ['web','mini']) {
    for (const target of [{chestId},{skuId}]) {
      const url=new URL(chestLink({surface,code:'aa1212',...target}));
      const env=surface==='mini' ? {webApp:{initData:RAW_INIT+'&start_param='+url.searchParams.get('startapp')}} : url;
      assert.deepEqual(readChestLaunch(env),{...target,ref:code});
      assert.equal(readLaunchReferral(env).ref,code);
      assert.equal(readLaunchReferral(env).startapp,null);
    }
    for (const invalid of [{chestId,skuId},{chestId:'../abc'},{skuId:'chest_unknown'},{chestId,code:'AA1212&ref=BB0000'}])
      assert.equal(chestLink({surface,code,...invalid}),null);
  }
  assert.equal(readChestLaunch({hash:'#/rewards?chestId='+chestId+'&chestId='+chestId}),null);
  assert.equal(readChestLaunch({hash:'#/rewards?chestId='+chestId+'&ref=A22222&ref=B33333'}),null);
  assert.equal(readLaunchReferral({hash:'#/rewards?chestId='+chestId+'&ref=A22222&ref=B33333'}),null);
  assert.equal(readLaunchReferral({hash:'#/market?sku=malformed&ref=A22222'}),null);
  assert.equal(readChestLaunch({hash:'#tgWebAppStartParam=shop_ch_123456789abc_AA1212'}),null);
  assert.equal(readChestLaunch({search:'?startapp=assist_ch_123456789abc_AA1212%26x'}),null);
});

test('eligibility and referral display fail closed on missing, malformed or depleted data',()=>{
  const quota={claimable:true,perUserCount:7,remainingCount:7};
  const mine={newbieQuota:quota,newbieClaimed:false};
  assert.equal(newbieOffer(mine),7);
  assert.equal(newbieOffer({...mine,newbieClaimed:true}),0);
  assert.equal(newbieOffer({newbieQuota:quota}),0);
  for (const change of [{claimable:false},{remainingCount:6},{tier:'T2'},{perUserCount:'7'},{exhausted:true},{remainingClaims:0}]) {
    assert.equal(newbieOffer({...mine,newbieQuota:{...quota,...change}}),0);
  }
  const read=items=>referralDrops({questCards:{enabled:true,chestReferralDrops:{chest_bronze:items}}},'chest_bronze');
  assert.equal(read([{tier:'T4',count:9}]),'T4 × 9');
  for (const item of [null,{tier:'<img>',count:2},{tier:'T1',count:0},{tier:'T2',count:'2'}])
    assert.equal(read([item]),'');
  assert.equal(referralDrops({},'chest_bronze'),'');
});

test('inventory sharing ends on completion, mutation or session change and excludes review requests',async()=>{
  const h=harness({surface:'web'});
  let reads=0,writes=0;
  const client=privateClient({surface:'web',origin:'https://a9.lat',request:async(url,init)=>{
    const path=new URL(url).pathname;
    if(!['/api/cards/mine','/api/wallet/signing-review'].includes(path)) return h.request(url,init);
    assert.equal(init.cache,'no-store');
    const n=init.method==='GET' ? ++reads : ++writes;
    return {ok:true,json:async()=>({ok:true,data:{n}})};
  }});
  await client.login(h.connect);
  const mine=()=>client.get('/api/cards/mine');
  assert.deepEqual(await Promise.all([mine(),mine()]),[{n:1},{n:1}]);
  assert.equal((await mine()).n,2);
  const old=mine();
  const reviews=[1,2].map(()=>client.post('/api/wallet/signing-review',{}));
  const fresh=mine();
  await Promise.all(reviews);
  assert.equal(writes,2);
  assert.notEqual((await old).n,(await fresh).n);
  const stale=mine();
  client.clear();
  await assert.rejects(stale,{code:'SESSION_CHANGED'});
  await assert.rejects(mine(),{code:'AUTH_REQUIRED'});
});
