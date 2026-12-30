// Public GET only. The same validator handles stdin snapshots and live release checks.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const count = n => Number.isSafeInteger(n) && n >= 0;
export function releaseBlockers(body, now = Date.now()) {
  const data = body?.data;
  const c = data?.checks;
  const rows = c?.runnerHeartbeats;
  const r = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  const age = Math.floor(now / 1000) - r?.lastSeenAt;
  const errors = [];
  if (!count(now) || !count(body?.ts) || now - body.ts > 30000 || body.ts > now + 5000 ||
      [body,data,c].some(x => x?.stale || x?.degraded)) errors.push('STALE');
  if (body?.ok !== true || data?.status !== 'ok' || data.ready !== true || c?.ready !== true ||
      c.ok !== true || !Array.isArray(c.reasons) || c.reasons.length || c.publicReady === false ||
      c.operationalDegraded === true || c.db?.ok !== true || c.db.bound !== true ||
      c.chain?.dataAvailable !== true) errors.push('READINESS');
  if (c?.network !== 'mainnet' || c.protocolVersion !== 'v17.5') errors.push('IDENTITY');
  if (r?.runnerId !== 'a9-v175-prod-runner' || r.network !== 'mainnet' || r.role !== 'payout_daemon' ||
      r.meta?.status !== 'ok' || r.meta.executeLive !== true || !count(r.lastSeenAt) ||
      c.runner?.required !== true || c.runner.status !== 'READY' || !count(c.runner.maxAgeSec) ||
      !c.runner.maxAgeSec || age < -5 || age > Math.min(c.runner.maxAgeSec,120)) errors.push('RUNNER');
  if (c?.refundReserveStatus !== 'OK') errors.push('REFUND');
  if (c?.payouts?.degraded !== false || c.payouts.failed !== 0 || c.payouts.ambiguous !== 0 ||
      !count(c.payouts.pending)) errors.push('PAYOUTS');
  if (c?.alertsConfigured !== true || c.alertDeliveryDegraded !== false ||
      c.webhookConfigured !== true) errors.push('ALERTS');
  return errors;
}

export async function readPublic(path) {
  if (!['health','config','rounds','cards/supply-transparency'].includes(path)) throw Error('PATH');
  const r = await fetch('https://api.a9.lat/api/'+path+'?fresh=1', {
    redirect:'error', credentials:'omit', cache:'no-store', signal:AbortSignal.timeout(15000),
    headers:{'User-Agent':'A9-Mainnet-ReadOnly/1.0',Origin:'https://a9.lat',Referer:'https://a9.lat/'}
  });
  if (r.status !== 200) {
    const body = await r.json().catch(()=>null);
    const code = body?.error?.code;
    const reason = typeof code==='string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'UNKNOWN';
    const ray = r.headers.get('cf-ray') || '';
    const id = /^[a-f0-9]{12,32}-[A-Z]{3}$/.test(ray) ? ' '+ray : '';
    throw Error('HTTP '+path+' '+r.status+' '+reason+id);
  }
  if (!r.headers.get('content-type')?.includes('application/json')) throw Error('CONTENT '+path);
  return r.json();
}

// One forced request at a time, including across isolates. A failed or
// degraded response blocks this run without retries or cached substitutions.
export async function checkBusiness() {
  for (const path of ['config','rounds','health']) {
    const b = await readPublic(path);
    if (path==='health') return releaseBlockers(b);
    if (b?.ok!==true || !b.data || !count(b.ts) || Date.now()-b.ts>30000 || b.ts>Date.now()+5000 ||
        [b,b.data].some(v=>v.stale || v.degraded) ||
        (path==='rounds' ? !Array.isArray(b.data) : b.data.protocolVersion!=='v17.5'))
      return ['INVALID_'+path.toUpperCase()];
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode,...extra] = process.argv.slice(2);
    if (extra.length || !['--live','--stdin','--business'].includes(mode)) throw Error('USAGE');
    const errors = mode === '--business' ? await checkBusiness() : releaseBlockers(mode === '--live' ? await readPublic('health') : JSON.parse(readFileSync(0,'utf8')));
    console.log(errors.length ? 'BLOCK '+errors.join(' ') : 'PASS release health');
    if (errors.length) process.exitCode = 1;
  } catch (e) {
    console.error(/^HTTP |^CONTENT /.test(e.message) ? 'BLOCK '+e.message : 'BLOCK unreadable health or invalid arguments (use --live, --business or --stdin)');
    process.exitCode = 2;
  }
}
