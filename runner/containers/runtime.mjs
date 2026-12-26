import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { waitForDelivery } from '../../backend/src/delivery-schedule.mjs';
import { D1PresaleRepo } from '../../backend/src/d1-presale-repo.mjs';

// Separate from the existing per-payout wallet lease. Fence the full tick, including
// scans and approved single-case refunds. Never release while a send is in flight.
export function leadership(db, { runnerId = 'a9-v175-testnet-staging-runner', ttl = 60, clock = () => Math.floor(Date.now()/1000) } = {}) {
  const repo = new D1PresaleRepo({ db });
  const key = 'container:' + runnerId;
  const owner = randomUUID();
  let epoch = null, draining = false, timer, renewal;
  const active = row => !draining && epoch !== null && row?.owner === owner && row.epoch === epoch && row.until > clock();
  async function assertOwner() {
    if (!active(await repo.getRunnerLease(key))) throw Error('RUNNER_FENCED');
  }
  function drain() { draining = true; clearInterval(timer); }
  async function acquire() {
    if (draining || epoch !== null) return false;
    if (!await repo.acquireRunnerLease(key,owner,ttl,clock())) return false;
    const row = await repo.getRunnerLease(key);
    if (row?.owner !== owner || !Number.isSafeInteger(row.epoch) || row.epoch < 1) throw Error('LEASE_UNAVAILABLE');
    epoch = row.epoch;
    await assertOwner();
    timer = setInterval(() => {
      if (renewal) return;
      renewal = repo.renewRunnerLease(key,owner,ttl,clock(),epoch)
        .then(ok => { if (!ok) drain(); },drain).finally(() => { renewal = null; });
    }, Math.floor(ttl * 1000 / 3));
    return true;
  }
  async function close() {
    drain();
    await renewal;
    if (epoch !== null) await repo.releaseRunnerLease(key, owner, epoch);
    epoch = null;
  }
  function guard(send) {
    return async instruction => {
      await assertOwner();
      if (draining) throw Error('RUNNER_DRAINING');
      return send(instruction);
    };
  }
  // A read-only witness for this instance, never an instruction to acquire,
  // renew or release. A draining/expired/stale leader cannot claim a new term.
  async function checkoutTerm(id) {
    if (id !== runnerId || draining || epoch === null) return null;
    const row = await repo.getRunnerLease(key);
    return active(row) ? epoch : null;
  }
  return {acquire, assertOwner, guard, drain, close, checkoutTerm};
}

export async function supervise({ daemon, leader, signal, report, interval = 10000 }) {
  signal.addEventListener('abort',leader.drain,{once:true});
  const pause = () => sleep(interval, undefined, {signal}).catch(e => { if (!signal.aborted) throw e; });
  try {
    while (!signal.aborted && !await leader.acquire()) {
      report('standby');
      await pause();
    }
    while (!signal.aborted) {
      await leader.assertOwner();
      if (signal.aborted) break;
      daemon.deliveryEvents?.start();
      const result = await daemon.runOnce();
      report(!result.skipped && !daemon.state.lastError && !result.errors?.length ? 'ready' : 'degraded');
      if (daemon.deliveryEvents) await daemon.deliveryEvents.wait(daemon,result,{idle:interval,signal});
      else await waitForDelivery(daemon,result,{idle:interval,signal});
    }
  } finally {
    daemon.deliveryEvents?.stop();
    signal.removeEventListener('abort',leader.drain);
    await leader.close();
  }
}
