import {canonicalWalletKey, parseTonAddress, formatTonAddress} from '../../../backend/src/vendor/ton-address.js';

export function requireThat(condition, code = 'CHECK_FAILED') {
  if (!condition) throw Object.assign(new Error(code), {code});
}
export function mainnetKey(address) {
  const parsed = parseTonAddress(address);
  requireThat(parsed.workchain === 0 && !parsed.testOnly, 'NETWORK_MISMATCH');
  return canonicalWalletKey(address);
}
// A display address must round-trip to the same workchain-0 mainnet identity.
export function friendlyWallet(address) {
  requireThat(typeof address === 'string' && /^(?:0:[a-fA-F0-9]{64}|[EU]Q[\w-]{46})$/.test(address));
  return formatTonAddress(mainnetKey(address));
}
export function shortWallet(address) {
  const full = friendlyWallet(address);
  return full.slice(0,4)+'…'+full.slice(-4);
}
const now = () => Math.floor(Date.now()/1000);
const sharedReads = new Set(['/api/cards/mine', '/api/chests/me', '/api/me/notifications']);
export function privateClient({surface, origin, request = fetch, expired = () => {}, telegramInitData = ''}) {
  const mini = surface === 'mini';
  const transport = mini ? 'bearer' : 'cookie';
  const site = mini ? 'https://app.a9.lat' : 'https://a9.lat';
  let bearer, until, timer, key, generation = 0;
  // D-09/D-13: only the mini (bearer) login carries Telegram initData so the
  // server can verify it and bind wallet<->Telegram. It is read from memory on
  // demand (hash/query/WebApp fallback), never persisted or logged.
  const initData = () => {
    try {
      const value = typeof telegramInitData === 'function' ? telegramInitData() : telegramInitData;
      return typeof value === 'string' ? value : '';
    } catch { return ''; }
  };
  const pendingReads = new Map();
  let revision = 0;
  function invalidateReads() {
    revision++;
    pendingReads.clear();
  }
  function clear() {
    invalidateReads();
    clearTimeout(timer);
    bearer = until = key = null;
    generation++;
  }
  function expire() { clear(); expired(); }
  function run(method,...args) {
    if (method === 'GET') return requestData(method,...args);
    invalidateReads();
    return requestData(method,...args).finally(invalidateReads);
  }
  async function requestData(method, path, body, idempotencyKey, publicRequest = false) {
    requireThat(site === origin && /^\/api\/[a-z]/.test(path), 'ORIGIN_FORBIDDEN');
    if (!publicRequest && (!key || (mini && (!bearer || now() >= until)))) {
      expire();
      requireThat(false, 'AUTH_REQUIRED');
    }
    const headers = {accept:'application/json'};
    if (body) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['x-idempotency-key'] = idempotencyKey;
    if (mini && bearer) headers.authorization = 'Bearer ' + bearer;
    const version = generation;
    let response;
    try {
      response = await request('https://api.a9.lat' + path, {
        method, headers, redirect:'error', cache:'no-store', credentials:mini ? 'omit' : 'include',
        body:body && JSON.stringify(body), signal:AbortSignal.timeout(method==='GET' && path.startsWith('/api/presale/delivery/') ? 4500 : 15000),
      });
    } catch (error) {
      // One attempt only: offline/DNS/timeout errors surface as stable codes so
      // the UI can explain what happened; the caller decides whether to retry.
      const code = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'TIMEOUT' : 'API_UNAVAILABLE';
      throw Object.assign(new Error(code), {code});
    }
    requireThat(version === generation, 'SESSION_CHANGED');
    if (!publicRequest && response.status === 401) {
      expire();
      requireThat(false,'AUTH_REQUIRED');
    }
    let result;
    try { result = await response.json(); }
    catch {
      // A proxy may return an empty or HTML 429. The header is still useful.
      if (response.status !== 429) throw Object.assign(new Error('API_UNAVAILABLE'), {code:'API_UNAVAILABLE'});
    }
    requireThat(version === generation, 'SESSION_CHANGED');
    if (response.status === 429) {
      const seconds = response.headers?.get('retry-after')?.trim();
      const delta = /^\d+$/.test(seconds) ? Number(seconds) :
        / GMT$/.test(seconds) ? Math.ceil((Date.parse(seconds)-Date.now())/1000) : NaN;
      const retryAfterSec = Number.isNaN(delta) ? 60 : Math.max(1,Math.min(300,delta));
      throw Object.assign(new Error('RATE_LIMITED'), {code:'RATE_LIMITED',status:429,retryAfterSec,retryAt:Date.now()+1000*Math.max(retryAfterSec,delta||0)});
    }
    if (!response.ok || result?.ok !== true) {
      const code = result?.error?.code || 'API_UNAVAILABLE';
      throw Object.assign(new Error(code), {code,status:response.status,details:result?.error?.details, proofStatus:result?.error?.proofStatus});
    }
    return result.data;
  }
  // Only identical, overlapping display reads. Never share signing, session,
  // order verification or fresh balance requests.
  function get(path) {
    if (!key || !sharedReads.has(path)) return run('GET',path);
    if (pendingReads.has(path)) return pendingReads.get(path);
    const pending = run('GET',path).finally(()=>{
      if (pendingReads.get(path) === pending) pendingReads.delete(path);
    });
    pendingReads.set(path,pending);
    return pending;
  }
  const post = (path,body = {},id) => run('POST',path,body,id);
  async function check(wallet, continuity) {
    const session = await get('/api/auth/session'+(continuity ? '?directCheck='+continuity.nonce : ''));
    if (session?.authenticated !== true || key !== wallet || session.walletKey !== wallet ||
        session.transport !== transport || session.network !== '-239') {
      expire();
      requireThat(false, 'SESSION_CHANGED');
    }
    if (continuity) {
      const tag=session.directSessionCheck;
      requireThat(typeof tag==='string' && /^[a-f0-9]{64}$/.test(tag) &&
        (continuity.tag===undefined || tag===continuity.tag),'SESSION_CHANGED');
      continuity.tag=tag;
    }
    return session;
  }
  // The browser supplies the host-only cookie. Never trust a cached wallet,
  // issue a proof, bind an invite or extend the expiry during a restore.
  async function restore() {
    if (mini || origin !== site || key) return null;
    const version = generation;
    const probe = await run('GET','/api/auth/session',null,null,true);
    if (!probe?.authenticated) return null;
    const wallet = probe.walletKey;
    requireThat(probe.authenticated === true && probe.transport === 'cookie' &&
      probe.network === '-239' && /^0:[a-f0-9]{64}$/.test(wallet) &&
      mainnetKey(wallet) === wallet && !probe.bearerToken, 'SESSION_CHANGED');
    requireThat(version === generation, 'SESSION_CHANGED');
    const user = await run('GET','/api/me',null,null,true);
    requireThat(version === generation && !key && user?.walletKey === wallet &&
      user.network === '-239' && user.purpose === 'cookie' && !user.bearerToken, 'SESSION_CHANGED');
    key = wallet;
    return user;
  }
  async function login(connect) {
    clear();
    const attempt = Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
    const mode = mini ? {transport,attempt} : {};
    const gen = generation;
    const issue = () => run('POST','/api/auth/ton-proof/payload',mode,null,true);
    let challenge = await issue();
    // Only refresh an expired challenge before it has been offered for signing.
    if (gen === generation && Number.isSafeInteger(challenge?.expiresAt) && challenge.expiresAt <= now()) {
      challenge = await issue();
    }
    requireThat(gen === generation && typeof challenge?.payload === 'string' && challenge.payload &&
      Number.isSafeInteger(challenge.expiresAt) && challenge.expiresAt > now() &&
      (!mini || challenge.attemptToken === attempt),'PROOF_INVALID');
    const {account,connectItems} = await connect(challenge.payload);
    requireThat(gen === generation && account.chain === '-239', 'NETWORK_MISMATCH');
    const proof = connectItems?.tonProof?.proof;
    const wallet = mainnetKey(account.address);
    requireThat(proof?.payload === challenge.payload && challenge.expiresAt > now(), 'PROOF_INVALID');
    // D-13: d07-ops accepts `telegramInitData` (alias `initData`) on verify;
    // older servers ignore the extra field. Only sent for the mini channel.
    const launchInitData = mini ? initData() : '';
    const user = await run('POST','/api/auth/ton-proof/verify',{...mode,
      ...(launchInitData ? {telegramInitData:launchInitData} : {}),address:account.address,
      network:account.chain,publicKey:account.publicKey,walletStateInit:account.walletStateInit,proof},null,true);
    requireThat(gen === generation && user?.walletKey === wallet && user.network === '-239');
    if (mini) {
      requireThat(user.transport === transport && /^[a-f0-9]{64}$/.test(user.bearerToken)
        && Number.isSafeInteger(user.expiresAt) && user.expiresAt > now() && user.expiresAt <= now()+905);
      bearer = user.bearerToken;
      until = user.expiresAt;
      timer = setTimeout(expire,until*1000-Date.now());
    } else requireThat(!user.bearerToken);
    key = wallet;
    try {
      const session = await check(wallet);
      const me = await get('/api/me');
      requireThat(me.walletKey === wallet && me.network === '-239' && me.purpose === transport, 'SESSION_CHANGED');
      // Server-reported wallet-level Telegram binding state. `/api/auth/session`
      // (authoritative, survives later logins without initData) is preferred;
      // fall back to this login's verify response for older servers.
      if (mini) me.telegramBound = typeof session?.telegramBound === 'boolean'
        ? session.telegramBound : user.telegramBound === true;
      return me;
    } catch (e) { if (gen === generation) clear(); throw e; }
  }
  async function logout() {
    try { if (key) await post('/api/auth/logout', {transport}); }
    finally { clear(); }
  }
  return {generation:()=>generation,revision:()=>revision, get, post, patch:(path,body)=>run('PATCH',path,body),check,restore,login,logout,clear};
}

export async function reviewAndSend({client, wallet, current, send, intent, strictReview = false, continuity, prepareDirect}) {
  const assertConnected = () => {
    const account = current();
    requireThat(account?.chain === '-239' && mainnetKey(account.address) === wallet, 'SESSION_CHANGED');
  };
  assertConnected();
  if (prepareDirect) {
    // No reusable checked state. Accept only the one authenticated read for
    // this preparation. The independent post-review session probe stays last.
    requireThat(strictReview && !intent && /^[a-f0-9]{32}$/.test(continuity?.nonce) &&
      /^[a-f0-9]{64}$/.test(continuity?.tag), 'SESSION_CHANGED');
    let checkedId;
    intent = await prepareDirect({get: async path => {
      requireThat(!checkedId && /^\/api\/presale\/delivery\/[a-f0-9]{32}$/.test(path), 'SESSION_CHANGED');
      const order = await client.get(path+'?directCheck='+continuity.nonce);
      requireThat(order?.directSessionCheck === continuity.tag && order.network === 'mainnet' &&
        mainnetKey(order.walletAddress) === wallet && order.checkoutQuoteVersion === 3 &&
        path === '/api/presale/delivery/'+order.orderId, 'SESSION_CHANGED');
      checkedId = order.orderId;
      return order;
    }});
    requireThat(checkedId && intent?.action === 'presale' && intent.refId === checkedId &&
      /^[a-f0-9]{64}$/.test(intent.startProof), 'SIGNING_ORDER_RECHECK_REQUIRED');
  } else {
    await client.check(wallet,continuity);
  }
  assertConnected();
  const tx = intent.transaction;
  const payload = JSON.stringify(intent);
  let reviewed;
  try { reviewed = await client.post('/api/wallet/signing-review',intent); }
  catch (error) {
    if (strictReview && ['API_UNAVAILABLE','TIMEOUT','RATE_LIMITED'].includes(error?.code))
      throw Object.assign(error,{code:'SIGNING_REVIEW_UNKNOWN'});
    throw error;
  }
  requireThat(reviewed?.intentId && reviewed.expiresAt === tx.validUntil && tx.validUntil > now() &&
    (intent.action !== 'presale' || reviewed.intentId === 'web17-pay:' + intent.refId) &&
    payload === JSON.stringify(intent), 'SIGNING_ORDER_RECHECK_REQUIRED');
  assertConnected();
  if (strictReview && intent.startProof) {
    await client.check(wallet,continuity);
    const receipt = await client.get('/api/presale/delivery/'+intent.refId+'?review=1');
    requireThat(receipt?.reviewBound===true && receipt.orderId===intent.refId &&
      receipt.quoteState==='LOCKED' && receipt.checkoutQuoteVersion===3 && receipt.paymentAvailable===false &&
      tx.messages?.length===1 && friendlyWallet(receipt.payTo)===tx.messages[0].address && receipt.payTonNano===tx.messages[0].amount &&
      receipt.status==='PENDING_PAYMENT' && mainnetKey(receipt.walletAddress)===wallet,'SIGNING_ORDER_RECHECK_REQUIRED');
    assertConnected();
    requireThat(tx.validUntil > now() && payload === JSON.stringify(intent),'SIGNING_ORDER_RECHECK_REQUIRED');
  }
  const submitted = await send({...tx,from:wallet,network:'-239'});
  requireThat(submitted?.boc, 'SUBMISSION_UNKNOWN');
}
