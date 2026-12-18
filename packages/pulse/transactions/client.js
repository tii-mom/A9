import {canonicalWalletKey, parseTonAddress} from '../../../backend/src/vendor/ton-address.js';

export function requireThat(condition, code = 'CHECK_FAILED') {
  if (!condition) throw Object.assign(new Error(code), {code});
}
export function mainnetKey(address) {
  const parsed = parseTonAddress(address);
  requireThat(parsed.workchain === 0 && !parsed.testOnly, 'NETWORK_MISMATCH');
  return canonicalWalletKey(address);
}
const now = () => Math.floor(Date.now()/1000);
export function privateClient({surface, origin, request = fetch, expired = () => {}}) {
  const mini = surface === 'mini';
  const transport = mini ? 'bearer' : 'cookie';
  const site = mini ? 'https://app.a9.lat' : 'https://a9.lat';
  let bearer, until, timer, key, generation = 0;
  function clear() {
    clearTimeout(timer);
    bearer = until = key = null;
    generation++;
  }
  function expire() { clear(); expired(); }
  async function run(method, path, body, idempotencyKey, publicRequest = false) {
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
    const response = await request('https://api.a9.lat' + path, {
      method, headers, redirect:'error', cache:'no-store', credentials:mini ? 'omit' : 'include',
      body:body && JSON.stringify(body), signal:AbortSignal.timeout(15000),
    });
    const result = await response.json();
    requireThat(version === generation, 'SESSION_CHANGED');
    if (!response.ok || result?.ok !== true) {
      if (!publicRequest && response.status === 401) expire();
      const code = result?.error?.code || 'API_UNAVAILABLE';
      throw Object.assign(new Error(code), {code,details:result?.error?.details, proofStatus:result?.error?.proofStatus});
    }
    return result.data;
  }
  const get = path => run('GET',path);
  const post = (path,body = {},id) => run('POST',path,body,id);
  async function check(wallet) {
    const session = await get('/api/auth/session');
    if (!session?.authenticated || key !== wallet || session.walletKey !== wallet ||
        session.transport !== transport || session.network !== '-239') {
      expire();
      requireThat(false, 'SESSION_CHANGED');
    }
  }
  async function login(connect) {
    clear();
    const attempt = Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
    const mode = mini ? {transport,attempt} : {};
    const challenge = await run('POST','/api/auth/ton-proof/payload',mode,null,true);
    requireThat(challenge?.payload && challenge.expiresAt > now() && (!mini || challenge.attemptToken === attempt));
    const gen = generation;
    const {account,connectItems} = await connect(challenge.payload);
    requireThat(gen === generation && account.chain === '-239', 'NETWORK_MISMATCH');
    const proof = connectItems?.tonProof?.proof;
    const wallet = mainnetKey(account.address);
    requireThat(proof?.payload === challenge.payload && challenge.expiresAt > now(), 'PROOF_INVALID');
    const user = await run('POST','/api/auth/ton-proof/verify',{...mode,address:account.address,
      network:account.chain,publicKey:account.publicKey,walletStateInit:account.walletStateInit,proof},null,true);
    requireThat(user?.walletKey === wallet && user.network === '-239');
    if (mini) {
      requireThat(user.transport === transport && /^[a-f0-9]{64}$/.test(user.bearerToken)
        && Number.isSafeInteger(user.expiresAt) && user.expiresAt > now() && user.expiresAt <= now()+905);
      bearer = user.bearerToken;
      until = user.expiresAt;
      timer = setTimeout(expire,until*1000-Date.now());
    } else requireThat(!user.bearerToken);
    key = wallet;
    try {
      await check(wallet);
      const me = await get('/api/me');
      requireThat(me.walletKey === wallet && me.network === '-239' && me.purpose === transport, 'SESSION_CHANGED');
      return me;
    } catch (e) { clear(); throw e; }
  }
  async function logout() {
    try { if (key) await post('/api/auth/logout', {transport}); }
    finally { clear(); }
  }
  return {get, post, patch:(path,body)=>run('PATCH',path,body),check,login,logout,clear};
}

export async function reviewAndSend({client, wallet, current, send, intent}) {
  const assertConnected = () => {
    const account = current();
    requireThat(account?.chain === '-239' && mainnetKey(account.address) === wallet, 'SESSION_CHANGED');
  };
  assertConnected();
  await client.check(wallet);
  const tx = intent.transaction;
  const payload = JSON.stringify(intent);
  const reviewed = await client.post('/api/wallet/signing-review',intent);
  requireThat(reviewed?.intentId && reviewed.expiresAt === tx.validUntil && tx.validUntil > now() &&
    (intent.action !== 'presale' || reviewed.intentId === 'web17-pay:' + intent.refId) &&
    payload === JSON.stringify(intent), 'SIGNING_ORDER_RECHECK_REQUIRED');
  assertConnected();
  const submitted = await send({...tx,from:wallet,network:'-239'});
  requireThat(submitted?.boc, 'SUBMISSION_UNKNOWN');
}
