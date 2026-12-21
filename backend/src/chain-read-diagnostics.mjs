// Public v17.5 reads only. Never emit URLs, headers, payloads, exceptions or cache keys.
const lastWarning = new Map();

export function failureKind(stage, error, trace) {
  if (stage === 'supply') return 'SUPPLY_READ';
  if (stage === 'source') return 'SOURCE_MISSING';
  if (stage === 'd1') return 'D1_CACHE_READ';
  if (stage === 'init') return 'READER_INIT';
  if (stage === 'roundSource') return 'CONTRACT_MISMATCH';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/^TonCenter HTTP 429\b/.test(message)) return 'RPC_429';
  if (/^TonCenter HTTP 5\d\d\b/.test(message)) return 'RPC_5XX';
  if (/^TonCenter HTTP /.test(message)) return 'RPC_HTTP';
  if (error?.name === 'TimeoutError' || trace?.timeout && /^TonCenter (network|JSON)/.test(message)) return 'RPC_TIMEOUT';
  if (/^TonCenter network/.test(message)) return 'RPC_NETWORK';
  if (/^TonCenter JSON|^runGetMethod|^get_jetton_data/.test(message)) return 'RPC_RESPONSE';
  if (message === 'v17.5 missing sync time') return 'SYNC_MISSING';
  if (/^v17\.5 stale (active round|sync time)/.test(message)) return 'SYNC_STALE';
  if (/^v17\.5 network fingerprint/.test(message)) return 'NETWORK_MISMATCH';
  if (message === 'v17.5 invalid or stale controller account') return 'INVALID_CONTROLLER_ACCOUNT';
  if (/disagreement|mismatch|unexpected ProtocolEcon|哈希|code hash|Invalid v17\.5 master|Invalid C round/i.test(message)) return 'CONTRACT_MISMATCH';
  return trace?.attempts === 0 ? 'PRE_RPC_FAILURE' : 'SNAPSHOT_FAILURE';
}

export function publicReadTrace(pathname) {
  const trace = {
    route: ['/api/rounds','/api/config','/api/health','/api/cards/supply-transparency'].includes(pathname) ? pathname : 'detail',
    stage: 'source', started: Date.now(), attempts: 0, timeout: false, d1Failed: false,
    async fetch(url, options) {
      trace.attempts++;
      try {
        return await globalThis.fetch(url, options);
      } catch (error) {
        if (options?.signal?.aborted || error?.name === 'TimeoutError') trace.timeout = true;
        throw error;
      }
    },
  };
  return trace;
}

export function warnPublicRead(trace, stage, error, shared = false, route = trace?.route, outcome = 'unavailable') {
  try {
    const reason = failureKind(stage,error,trace);
    const now = Date.now();
    // Bounded by internal enums, independent of the number of visitors/rounds.
    const bucket = [route,stage,reason,shared,outcome].join(':');
    const previous = lastWarning.get(bucket);
    if (previous != null && now >= previous && now - previous < 30000) return;
    lastWarning.set(bucket,now);
    console.warn(JSON.stringify({
      event:'public_chain_read', route, stage, reason, shared,
      outcome:stage==='d1' ? 'cache-miss' : outcome, cacheSource:trace?.cacheSource ?? null,
      refresh:trace?.sequence ?? null, elapsedMs:trace ? Math.max(0,now-trace.started) : null,
      // The waiter's request may have issued zero calls even when the job retried.
      rpcAttempts:trace?.attempts ?? null, ownRpcAttempts:shared ? 0 : trace?.attempts ?? null,
      d1Failed:trace?.d1Failed ?? null,
      cacheAgeSec:trace?.cacheAgeSec ?? null,
    }));
  } catch { /* diagnostics must never change a response */ }
}
