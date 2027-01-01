// All values used by the UI are milliseconds. Only the optional server
// projection uses UTC seconds. A plan never produces a STAKING_OPEN row.
const week = 604800000;
const seconds = n => Number.isSafeInteger(n) && n >= 1e9 && n <= 0xffffffff;
const clocks = new WeakMap();

function mismatch(code) {
  throw Object.assign(Error(code), {code,transient:code==='STALE_CONFIG'});
}

// Keep no user identifiers or financial data. A one-way marker can suppress
// an obsolete plan after reload, never enable any action. In storage-restricted
// WebViews retain the same guard in memory for the lifetime of the document.
export function firstSnapshot(data, settings, scope = globalThis.document) {
  const {network,config,roundId,state} = data;
  const plan = config.firstRound;
  const key = 'a9.first.seen.' + network + '.' + config.contracts?.roundController;
  const phase = roundId > 1 ? 4 : state === 'STAKING_OPEN' ? 1 :
    state === 'OBSERVING' ? 2 : state === 'NO_ROUND' || state === 'UNOPENED' ? 0 : 3;
  const old = scope && clocks.get(scope);
  const last = old?.key === key ? old : {key,phase:0};
  if (scope) {
    let seen = last.phase;
    try {
      const saved = localStorage.getItem(key);
      if (/^[1-4]$/.test(saved)) seen = Math.max(seen, Number(saved));
      // Do not introduce storage in read-only views or untouched later rounds.
      if (phase && (roundId === 1 || saved || last.active || plan) &&
          phase > Number(saved || 0) && config.contracts?.roundController) {
        localStorage.setItem(key,String(phase));
      }
    } catch { /* private or read-only storage */ }
    if (phase < seen) mismatch('ROUND_MISMATCH');
    last.phase = phase;
    clocks.set(scope,last);
  }
  if (phase || plan?.enabled === false || config.poolState.endAt > 0) return null;
  last.active = true;
  const first = {
    plannedOpenAt:null, serverTime:null, received:settings.receivedMono,
    revision:null, reminders:config.firstRoundReminder === true, changed:false,
  };
  if (!plan) {
    first.changed = last.target != null;
    return first;
  }
  const revision = plan.revision;
  const invalid = () => ({...first, invalid:true, reminders:false});
  if (plan.network !== network || plan.roundId !== 1 || !Number.isSafeInteger(revision) || revision < 0 ||
      typeof plan.published !== 'boolean' || (plan.published && !revision) || plan.stale || plan.degraded || plan.isDemo || plan.mode === 'demo') return invalid();
  const target = plan.published ? plan.plannedOpenAt : null;
  if (target !== null && !seconds(target)) return invalid();
  // Revisions are per plan, not per poll. Reject a late schedule even if a
  // reverse proxy attached a new timestamp or both GETs finished together.
  if (last.revision > revision || last.revision === revision && last.target !== target) mismatch('STALE_CONFIG');
  first.plannedOpenAt = target === null ? null : target * 1000;
  if (seconds(plan.serverTime)) {
    const stamp = plan.serverTime * 1000;
    // The indexer may have synced before this HTTP response. syncedAt is
    // never used as a clock, and absent server time cannot produce seconds.
    if (stamp >= config.syncedAt - 5000 && stamp <= config.syncedAt + 60000 &&
        (settings.ts == null || Number.isSafeInteger(settings.ts) && Math.abs(settings.ts - stamp) <= 5000)) {
      if (stamp < last.stamp) mismatch('STALE_CONFIG');
      first.serverTime = last.stamp = stamp;
    }
  }
  first.changed = last.revision != null && last.target !== target;
  last.revision = first.revision = revision;
  last.target = target;
  return first;
}

// Display state only. The private client must independently re-read the
// actual round, wallet, cards, previous participation and safety window.
export function firstTime(data, mono = performance.now()) {
  const first = data?.first;
  const actual = data?.roundId === 1 && data.state === 'STAKING_OPEN';
  const stamp = actual ? data.serverTime : first?.serverTime;
  const received = actual ? data.roundReceived : first?.received;
  const at = stamp && mono >= received ? stamp + (mono - received) : null;
  const target = actual ? data.stakeCloseAt : first?.plannedOpenAt ?? null;
  const start = !actual && target ? target - week : null;
  const value = {phase:'inactive',at,target,start,seconds:null,delay:null};
  if (!actual && !first) return value;
  if (first?.invalid) value.phase = 'unsynced';
  else if (!target) value.phase = 'pending';
  else if (!at || actual && at < data.stakeOpenAt) value.phase = 'unsynced';
  else if (start && at < start) {
    value.phase = 'early';
    value.delay = Math.min(2147483647,Math.ceil(start - at));
  } else if (at >= target) {
    value.phase = actual ? 'closed' : stamp < target ? 'verifying' : 'waiting';
  } else {
    const left = target - at;
    value.phase = !actual ? 'countdown' : left > 30000 ? 'open' : 'closing';
    value.seconds = Math.ceil(left / 1000);
    value.delay = Math.ceil(left % 1000 || 1000);
  }
  return value;
}
