// Only immutable, verified chain inputs cross isolates. Never serialize a Response
// from the router, deployment switches, D1 results, headers, or any credentials.
import { V175_CODE } from './constants.mjs';
import { normalizeTonAddress } from '../ton-address.mjs';

export const PUBLIC_PATHS = new Set(['/api/config', '/api/rounds', '/api/cards/supply-transparency']);
export const RPC_BUDGET_MS = 5200;
export const DISPLAY_LIMIT_MS = 60000;
export const REFRESH_AFTER_MS = 8000;
export const VERIFIED_TTL_MS = 15000;

const IDENTITY_HEADERS = ['cookie','authorization','proxy-authorization','x-a9-session','x-telegram-init-data',
  'x-a9-admin-token','x-a9-admin-session','x-api-key','x-telegram-bot-api-secret-token'];
export const PUBLIC_VARY = ['Origin',...IDENTITY_HEADERS].join(', ');

export function hasIdentity(headers) {
  return IDENTITY_HEADERS.some(name => headers.has(name));
}

export function snapshotAge(snapshot) {
  const at = snapshot?.ps?.syncedAt;
  return Number.isSafeInteger(at) && at > 0 ? Date.now() - at : Infinity;
}

// The network, controller, code and origin must match even for a cache hit.
function valid(snapshot, controller) {
  const {ps,rounds} = snapshot ?? {};
  const age = snapshotAge(snapshot);
  return age >= -5000 && age <= DISPLAY_LIMIT_MS && ps?.dataAvailable === true
    && ps.protocolVersion === 'v17.5' && ps.controller === controller && ps.codeVerified === true
    && ps.codeHash === V175_CODE.roundController && typeof ps.adminRenounced === 'boolean'
    && Number.isSafeInteger(ps.currentRoundId) && ps.currentRoundId >= 0 && Array.isArray(rounds)
    && (ps.currentRoundId === 0 ? rounds.length === 0 : rounds.at(-1)?.roundId === ps.currentRoundId)
    && rounds.every(row => row.controller === controller && row.protocolVersion === ps.protocolVersion
      && row.round && row.chainFetchedAt * 1000 === ps.syncedAt);
}

async function openSnapshotCache(origin, env, cache) {
  if (!cache) return null;
  const controller = normalizeTonAddress(env.A9_ROUND_CONTROLLER_ADDRESS);
  const target = JSON.stringify([env.A9_NETWORK,env.A9_PROTOCOL_VERSION,env.A9_ENVIRONMENT,
    env.A9_PUBLIC_READ_ONLY,env.A9_DB_NAMESPACE,env.TONCENTER_API_BASE,env.TONCENTER_V3_API_BASE,
    controller,env.A9_JETTON_MASTER_ADDRESS,env.A9_TEAM_WALLET_ADDRESS,V175_CODE]);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(target)));
  const id = Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('');
  const key = new Request(origin + '/.internal/verified-chain/v1/' + id);
  return {
    async read() {
      const hit = await cache.match(key);
      if (hit?.status !== 200 || hit.headers.get('x-a9-snapshot') !== id) return null;
      const data = await hit.json();
      return valid(data,controller) ? data : null;
    },
    async write({ps,rounds}) {
      if (!valid({ps,rounds},controller)) return;
      const ttl = Math.floor((DISPLAY_LIMIT_MS - Math.max(0,snapshotAge({ps})))/1000);
      if (ttl < 1) return;
      // Always re-check syncedAt on read. Cache residence must never extend chain age.
      const body = JSON.stringify({ps,rounds},(_,v)=>typeof v === 'bigint' ? String(v) : v);
      await cache.put(key,new Response(body,{headers:{
        'content-type':'application/json','cache-control':'public, max-age='+ttl,'x-a9-snapshot':id,
      }}));
    },
  };
}

// The timer covers throttle queues, retries, response bodies and the entire
// fan-out, not a separate budget per RPC. Never hand its signal to a payment.
export function publicDeadline(trace) {
  const signal = AbortSignal.timeout(RPC_BUDGET_MS);
  const timeout = () => new DOMException('Public RPC budget exhausted','TimeoutError');
  return {
    signal,
    fetch(url, options) {
      if (signal.aborted) throw timeout();
      return trace.fetch(url,{...options,signal:AbortSignal.any([signal,options.signal])});
    },
    async run(task) {
      let onAbort;
      const limit = new Promise((_,reject) => {
        onAbort = () => reject(timeout());
        signal.addEventListener('abort',onAbort,{once:true});
      });
      try {
        if (signal.aborted) throw timeout();
        return await Promise.race([task(),limit]);
      } finally {
        signal.removeEventListener('abort',onAbort);
      }
    },
  };
}

// Include the cache lookup in coalescing. Otherwise staggered match() calls
// can miss a fast rejection and start a second round of RPCs for the same burst.
const lookups = new Map();
function lookup(origin, env, target) {
  const key = origin + '|' + target;
  if (lookups.has(key)) return lookups.get(key);
  // A hung cache operation must not pin the shared slot or consume the RPC budget.
  const signal = AbortSignal.timeout(150);
  const read = openSnapshotCache(origin,env,globalThis.caches.default)
    .then(async edge=>({edge,hit:await edge.read()}));
  const miss = new Promise(resolve=>signal.addEventListener('abort',()=>resolve({}),{once:true}));
  const task = Promise.race([read,miss]).finally(()=>lookups.delete(key));
  lookups.set(key,task);
  return task;
}

// Use one in-isolate flight for the two representations of the same block.
// An error is never retained, and only the job that owns the slot can clear it.
export async function displaySnapshot({env, origin, target, ctx, local, flight, report, transient}) {
  let edge;
  let previous = local();
  let source = previous ? 'memory' : 'miss';
  if (snapshotAge(previous) >= REFRESH_AFTER_MS && globalThis.caches?.default) {
    try {
      const result = await lookup(origin,env,target);
      edge = result.edge;
      const hit = result.hit;
      if (hit && snapshotAge(hit) < snapshotAge(previous)) { previous = hit; source = 'edge'; }
    } catch { /* Cache API outage is a miss, never evidence of a chain failure. */ }
    const current = local();
    if (snapshotAge(current) < snapshotAge(previous)) { previous = current; source = 'memory'; }
  }
  const age = snapshotAge(previous);
  const fresh = age >= -5000 && age < VERIFIED_TTL_MS;
  if (fresh && (age < REFRESH_AFTER_MS || !ctx?.waitUntil)) return {snapshot:previous};

  const {job, shared} = flight();
  if (!shared) {
    job.trace.cacheSource = source;
    job.trace.cacheAgeSec = Number.isFinite(age) ? Math.floor(age/1000) : null;
  }
  async function publish(snapshot) {
    if (!edge || job.published) return;
    job.published = true;
    try { await edge.write(snapshot); } catch { /* best effort */ }
  }
  if (fresh) {
    if (!shared) ctx.waitUntil(job.promise.then(publish,error=>report(job,error,false,'background')));
    return {snapshot:previous};
  }
  // Keep a shared refresh alive if the first visitor navigates away.
  if (!shared && ctx?.waitUntil) ctx.waitUntil(job.promise.then(()=>{},()=>{}));
  try {
    const snapshot = await job.promise;
    return {snapshot,publish:()=>publish(snapshot)};
  } catch (error) {
    const elapsed = snapshotAge(previous);
    const fallback = transient(job,error) && elapsed >= 0 && elapsed <= DISPLAY_LIMIT_MS;
    report(job,error,shared,fallback ? 'display-only' : 'unavailable');
    return fallback ? {snapshot:previous,stale:true} : null;
  }
}
