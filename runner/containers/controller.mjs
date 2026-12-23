import { STAGING } from './staging.mjs';

// Keep the original v2/v3 RPC policy. Only this exact read subscription is
// available to the active, explicitly opted-in private container.
export function deliveryStream(request,env,origin) {
  return env.RUNNER_MODE==='live' && env.A9_DELIVERY_EVENTS_V2==='1'
    && request.method==='POST' && request.url===origin+'/api/streaming/v2/sse'
    && request.headers.get('accept')==='text/event-stream'
    && request.headers.get('content-type')==='application/json';
}

const ttl = 180000;
export async function ensureRunner(ctx, env, profile = STAGING) {
  const c = ctx.container;
  if (!c) throw Error('CONTAINER_UNAVAILABLE');
  const mode = env.RUNNER_MODE;
  if (mode !== 'probe' && mode !== 'live') {
    if (c.running) c.signal(15);
    return 'disabled';
  }
  const mainnet = profile.A9_NETWORK === 'mainnet';
  const settings = { RUNNER_MODE: mode, ...(mainnet && { A9_NETWORK:'mainnet' }) };
  if (mode === 'live') {
    if (env.RUNNER_CONFIRM !== profile.A9_RUNNER_ID
        || (mainnet && (env.OPS_CONFIRM_MAINNET !== 'YES' || env.TONCENTER_TESTNET_API_KEY
          || !/^[1-9]\d{9}$/.test(env.A9_PRESALE_SCAN_START_UTIME) || Number(env.A9_PRESALE_SCAN_START_UTIME) === 1797727755
          || Number(env.A9_PRESALE_SCAN_START_UTIME) > Math.floor(Date.now()/1000))) || !env.A9_ACTON_WALLET || !env.TONCENTER_API_KEY) {
      if (c.running) c.signal(15);
      throw Error('EXECUTION_DISABLED');
    }
    if (env.A9_DELIVERY_EVENTS_V2==='1') settings.A9_DELIVERY_EVENTS_V2='1';
    if (mainnet) Object.assign(settings, {OPS_CONFIRM_MAINNET:'YES', A9_PRESALE_SCAN_START_UTIME:env.A9_PRESALE_SCAN_START_UTIME});
    Object.assign(settings, { RUNNER_CONFIRM:env.RUNNER_CONFIRM, A9_ACTON_WALLET:env.A9_ACTON_WALLET,
      TONCENTER_API_KEY:env.TONCENTER_API_KEY, NODE_EXTRA_CA_CERTS:'/etc/cloudflare/certs/cloudflare-containers-ca.crt',
      SSL_CERT_FILE:'/etc/cloudflare/certs/cloudflare-containers-ca.crt' });
  }
  const generation = (mainnet && mode === 'live' ? mode + ':' + settings.A9_PRESALE_SCAN_START_UTIME : mode)
    + (settings.A9_DELIVERY_EVENTS_V2 ? ':delivery-v2' : '');
  if (c.running) {
    if (await ctx.storage.get('mode') !== generation) {
      c.signal(15);
      return 'draining';
    }
    await c.setInactivityTimeout(ttl);
    return 'running';
  }
  await c.interceptOutboundHttp('ledger.a9.internal',ctx.exports.Ledger({props:{mode}}));
  if (mode === 'live') {
    if (mainnet) await c.interceptOutboundHttps('toncenter.com',ctx.exports.Mainnet);
    else await c.interceptOutboundHttps('testnet.toncenter.com',ctx.exports.Testnet);
  }
  await ctx.storage.put('mode', generation);
  c.start({ enableInternet:false, env:settings });
  await c.setInactivityTimeout(ttl);
  return 'starting';
}
