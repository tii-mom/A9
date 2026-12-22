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
  if (!['health','config','cards/supply-transparency'].includes(path)) throw Error('PATH');
  const r = await fetch('https://api.a9.lat/api/'+path+'?fresh=1', {
    redirect:'error', credentials:'omit', cache:'no-store', signal:AbortSignal.timeout(15000),
    headers:{'User-Agent':'A9-Mainnet-ReadOnly/1.0',Origin:'https://a9.lat',Referer:'https://a9.lat/'}
  });
  if (r.status !== 200 || !r.headers.get('content-type')?.includes('application/json')) throw Error('HTTP');
  return r.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode,...extra] = process.argv.slice(2);
    if (extra.length || !['--live','--stdin'].includes(mode)) throw Error('USAGE');
    const errors = releaseBlockers(mode === '--live' ? await readPublic('health') : JSON.parse(readFileSync(0,'utf8')));
    console.log(errors.length ? 'BLOCK '+errors.join(' ') : 'PASS release health');
    if (errors.length) process.exitCode = 1;
  } catch {
    console.error('BLOCK unreadable health or invalid arguments (use --live or --stdin)');
    process.exitCode = 2;
  }
}
