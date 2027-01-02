import {canonicalWalletKey, parseTonAddress, formatTonAddress} from '../../../backend/src/vendor/ton-address.js';

export function requireThat(condition, code = 'CHECK_FAILED') {
  if (!condition) throw Object.assign(new Error(code), {code});
}
export function mainnetKey(address) {
  // A normalized mainnet key already has the exact validated output shape.
  // Other spellings still require the address parser and its network checks.
  if (typeof address==='string' && /^0:[0-9a-f]{64}$/.test(address)) return address;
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
export const now = () => Math.floor(Date.now()/1000);
const sharedReads = new Set(['/api/cards/mine', '/api/chests/me', '/api/me/notifications']);
function transportFailure(error) {
  const code = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'TIMEOUT' : 'API_UNAVAILABLE';
  return Object.assign(new Error(code), {code});
}
async function requestProof(connect,challenge) {
  // Once the proof expires there is no usable reply. Let the caller dismiss
  // the picker and wait for a fresh user gesture, never auto-retry a login.
  let timer;
  try {
    const expiry = new Promise((_,reject)=>{
      timer = setTimeout(()=>reject(Object.assign(new Error('TIMEOUT'),{code:'TIMEOUT'})),
        Math.max(0,challenge.expiresAt*1000-Date.now()));
    });
    return await Promise.race([connect(challenge.payload),expiry]);
  } finally { clearTimeout(timer); }
}
// Both entry points share one authenticated transport. Only the direct
// Web client supplies a continuity policy.
export function createSession({surface, origin, request = fetch, expired = () => {}, telegramInitData = ''}, direct) {
  const mini = surface === 'mini';
  const transport = mini ? 'bearer' : 'cookie';
  const site = mini ? 'https://app.a9.lat' : 'https://a9.lat';
  let bearer, until, timer, key, closing, restoring, signingIn, generation = 0;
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
    bearer = until = key = restoring = signingIn = null;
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
    requireThat(!closing, 'SESSION_CHANGED');
    if (!publicRequest && (!key || (mini && (!bearer || performance.now() >= until)))) {
      expire();
      requireThat(false, 'AUTH_REQUIRED');
    }
    const headers = {accept:'application/json'};
    if (body) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['x-idempotency-key'] = idempotencyKey;
    if (mini && bearer) headers.authorization = 'Bearer ' + bearer;
    const version = generation;
    const controller = new AbortController();
    const deadline = setTimeout(()=>controller.abort(),method==='GET' && path.startsWith('/api/presale/delivery/') ? 4500 : 15000);
    let response, result;
    try {
      response = await request('https://api.a9.lat' + path, {
        method, headers, redirect:'error', cache:'no-store', credentials:mini ? 'omit' : 'include',
        body:body && JSON.stringify(body), signal:controller.signal,
      });
      if (version === generation && (publicRequest || response.status !== 401)) {
        result = await response.json();
      }
    } catch (error) {
      // A stale transport failure must not overwrite the new session's state.
      // An empty or non-JSON 429 still carries a usable retry header.
      requireThat(version === generation, 'SESSION_CHANGED');
      if (response?.status !== 429) throw transportFailure(error);
    } finally { clearTimeout(deadline); }
    requireThat(version === generation, 'SESSION_CHANGED');
    if (!publicRequest && response.status === 401) {
      expire();
      requireThat(false,'AUTH_REQUIRED');
    }
    if (response.status === 429) {
      const seconds = response.headers?.get('retry-after')?.trim();
      const delta = /^\d+$/.test(seconds) ? Number(seconds) :
        / GMT$/.test(seconds) ? Math.ceil((Date.parse(seconds)-Date.now())/1000) : NaN;
      const retryAfterSec = Number.isNaN(delta) ? 60 : Math.max(1,Math.min(300,delta));
      const retryAt = Date.now()+1000*Math.max(retryAfterSec,delta||0);
      throw Object.assign(new Error('RATE_LIMITED'), {code:'RATE_LIMITED',status:429,retryAfterSec,
        retryAt:Number.isSafeInteger(retryAt) ? retryAt : Date.now()+retryAfterSec*1000});
    }
    if (!response.ok || result?.ok !== true) {
      const code = result?.error?.code || 'API_UNAVAILABLE';
      throw Object.assign(new Error(code), {code,status:response.status,details:result?.error?.details, proofStatus:result?.error?.proofStatus});
    }
    // A stale envelope can otherwise be lost when the caller receives
    // only data. Never promote such a read to eligibility or a verified claim.
    if (path==='/api/cards/mine' || path==='/api/cards/preview' || path==='/api/cards/claim-newbie') {
      requireThat(!result.stale && !result.degraded && !result.snapshotStale &&
        !result.data?.stale && !result.data?.degraded && !result.data?.snapshotStale,'CARD_CHANGED');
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
    const version = generation;
    const probe = direct && continuity;
    const session = await get(probe ? direct.path(probe) : '/api/auth/session');
    requireThat(version === generation, 'SESSION_CHANGED');
    if (session?.authenticated !== true || key !== wallet || session.walletKey !== wallet ||
        session.transport !== transport || session.network !== '-239') {
      expire();
      requireThat(false, 'SESSION_CHANGED');
    }
    if (probe) direct.validate(session, probe);
    return session;
  }
  // The browser supplies the host-only cookie. Never trust a cached wallet,
  // issue a proof, bind an invite or extend the expiry during a restore.
  async function restore() {
    if (mini || origin !== site || key || closing || signingIn) return null;
    if (restoring) return restoring;
    const flight = restoring = restoreCookie(generation);
    try { return await flight; }
    finally { if (restoring === flight) restoring = null; }
  }
  async function restoreCookie(version) {
    const probe = await run('GET','/api/auth/session',null,null,true);
    requireThat(version === generation, 'SESSION_CHANGED');
    if (!probe?.authenticated) return null;
    const wallet = probe.walletKey;
    requireThat(probe.authenticated === true && probe.transport === 'cookie' &&
      probe.network === '-239' && /^0:[a-f0-9]{64}$/.test(wallet) &&
      mainnetKey(wallet) === wallet && !probe.bearerToken, 'SESSION_CHANGED');
    const user = await run('GET','/api/me',null,null,true);
    requireThat(version === generation && !key && user?.walletKey === wallet &&
      user.network === '-239' && user.purpose === 'cookie' && !user.bearerToken, 'SESSION_CHANGED');
    key = wallet;
    return user;
  }
  async function login(connect) {
    requireThat(!closing && !signingIn, 'SESSION_CHANGED');
    clear();
    const gen = generation;
    signingIn = true;
    try { return await authenticate(connect,gen); }
    finally { if (gen === generation) signingIn = false; }
  }
  async function authenticate(connect,gen) {
    const attempt = Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
    const mode = mini ? {transport,attempt} : {};
    const issue = () => run('POST','/api/auth/ton-proof/payload',mode,null,true);
    let challenge = await issue();
    // Only refresh an expired challenge before it has been offered for signing.
    if (gen === generation && Number.isSafeInteger(challenge?.expiresAt) && challenge.expiresAt <= now()) {
      challenge = await issue();
    }
    requireThat(gen === generation && typeof challenge?.payload === 'string' && challenge.payload &&
      Number.isSafeInteger(challenge.expiresAt) && challenge.expiresAt > now() &&
      (!mini || challenge.attemptToken === attempt),'PROOF_INVALID');
    const {account,connectItems} = await requestProof(connect,challenge);
    requireThat(gen === generation, 'SESSION_CHANGED');
    requireThat(account?.chain === '-239', 'NETWORK_MISMATCH');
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
      // Keep the verified remaining lifetime. Adjusting the phone clock
      // after login must not extend it or trigger a premature sign-out.
      const remaining = user.expiresAt*1000-Date.now();
      requireThat(remaining > 0 && remaining <= 905000,'SESSION_CHANGED');
      until = performance.now()+remaining;
      timer = setTimeout(expire,remaining);
    } else requireThat(!user.bearerToken);
    key = wallet;
    try {
      const session = await check(wallet);
      requireThat(gen === generation, 'SESSION_CHANGED');
      const me = await get('/api/me');
      requireThat(gen === generation && me?.walletKey === wallet && me.network === '-239' &&
        me.purpose === transport && !me.bearerToken, 'SESSION_CHANGED');
      // Server-reported wallet-level Telegram binding state. `/api/auth/session`
      // (authoritative, survives later logins without initData) is preferred;
      // fall back to this login's verify response for older servers.
      if (mini) me.telegramBound = typeof session?.telegramBound === 'boolean'
        ? session.telegramBound : user.telegramBound === true;
      return me;
    } catch (e) { if (gen === generation) clear(); throw e; }
  }
  async function logout() {
    if (closing) return closing;
    if (!key) return clear();
    // Retire previous reads and reviews immediately. Keep the credential
    // only for this one revoke, even when two exit gestures overlap.
    generation++;
    clearTimeout(timer);
    closing = post('/api/auth/logout', {transport}).then(receipt=>{
      requireThat(receipt?.revoked === true && receipt.transport === transport, 'LOGOUT_UNCONFIRMED');
      return receipt;
    }).finally(()=>{ closing = null; clear(); });
    return closing;
  }
  return {generation:()=>generation, revision:()=>revision, get, post, patch:(path,body)=>run('PATCH',path,body),check,restore,login,logout,clear};
}

// A second login with the same address still invalidates an earlier review.
export function signerGuard(client,wallet,current) {
  const generation = client.generation?.();
  return () => {
    const account = current();
    requireThat(generation === client.generation?.() && account?.chain === '-239' &&
      mainnetKey(account.address) === wallet, 'SESSION_CHANGED');
  };
}

// A double click must not race a second review or wallet prompt. Server-side
// single-use authorization remains authoritative across clients and reloads.
const pending = new WeakMap(), submitted = new WeakSet();
export async function sendReviewed(client,wallet,intent,assertConnected,send,recheck,nowSec) {
  assertConnected();
  const tx = intent.transaction;
  const first = intent.roundId===1 && ['stake','claim','early_exit'].includes(intent.action);
  const currentTime = first && nowSec ? nowSec : now;
  const unexpired = () => {
    const at=currentTime();
    return Number.isSafeInteger(at) && at>0 && tx.validUntil>at;
  };
  const key = [wallet,intent.action,intent.refId].join('/');
  const active = pending.get(client) ?? new Set();
  requireThat(!active.has(key) && !submitted.has(intent) && Number.isSafeInteger(tx?.validUntil) &&
    unexpired(), 'SIGNING_ORDER_RECHECK_REQUIRED');
  const payload = JSON.stringify(intent);
  pending.set(client,active);
  active.add(key);
  try {
    let reviewed;
    try { reviewed = await client.post('/api/wallet/signing-review',intent); }
    catch (error) {
      if (['API_UNAVAILABLE','TIMEOUT','RATE_LIMITED'].includes(error?.code))
        throw Object.assign(error,{code:'SIGNING_REVIEW_UNKNOWN'});
      throw error;
    }
    requireThat(reviewed?.intentId && reviewed.expiresAt === tx.validUntil && unexpired() &&
      (intent.action !== 'card_period' || reviewed.intentId === 'a9cards:'+intent.refId) &&
      (intent.action !== 'presale' || reviewed.intentId === 'web17-pay:' + intent.refId) &&
      payload === JSON.stringify(intent), 'SIGNING_ORDER_RECHECK_REQUIRED');
    assertConnected();
    if (recheck) {
      await recheck(tx);
      assertConnected();
      requireThat(unexpired() && payload === JSON.stringify(intent),'SIGNING_ORDER_RECHECK_REQUIRED');
    }
    // A missing response may still mean the user signed. Never hand the
    // same prepared object to the bridge a second time.
    submitted.add(intent);
    const result = await send({...tx,from:wallet,network:'-239'});
    assertConnected();
    requireThat(typeof result?.boc === 'string' && result.boc.trim(), 'SUBMISSION_UNKNOWN');
  } finally { active.delete(key); }
}
