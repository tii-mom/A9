// Offline rehearsal only. No writer, deployment adapter, production bindings or credentials.
// A local observation can veto a cutover. It cannot authorize an actual change.
import { fullChainHash } from '../../src/presale-hotwallet.mjs';
import { rollbackPlan } from './direct-upgrade.mjs';
import { addressKey } from '../../src/ton-address.mjs';

const blocked = reason => ({mode:'BLOCKED', reason, fullLegacyStackReady:false});
const cursorOK = row => row?.direct_reader === 3 && /^[1-9][0-9]*$/.test(row.last_lt)
  && typeof row.last_hash==='string' && /^(?:[0-9a-fA-F]{64}|[A-Za-z0-9+/]{43}=)$/.test(row.last_hash)
  && fullChainHash(row.last_hash)!==null;

// Capture AFTER acquiring the next lease, BEFORE its first tick. The previous
// process can publish a newer heartbeat between the two samples. Never count
// that heartbeat, or another write within the same clock second, as a new tick.
export async function captureTakeover(db,{runnerId,leader,previous}){
  if (!runnerId || runnerId!==previous?.runnerId || previous.mode!=='RETAIN_V3')
    throw Error('INVALID_HANDOVER');
  await leader.assertOwner();
  const row=await db.prepare(`SELECT lease_epoch AS term,unixepoch() AS acquired,
      h.last_seen_at AS lastSeen FROM runner_leases l
      JOIN runner_heartbeats h ON l.lease_key='container:'||h.runner_id
      WHERE h.runner_id=? AND l.lease_until>unixepoch()`).bind(runnerId).first();
  await leader.assertOwner();
  if(!row || row.term!==previous.term+1 || row.lastSeen<previous.heartbeat || row.lastSeen>row.acquired)
    throw Error('UNVERIFIED_TAKEOVER');
  return Object.freeze({runnerId,term:row.term,acquired:row.acquired});
}

// Observe while the retained V3 leader owns the lease and is between ticks.
// A cursor that advanced must have the PREVIOUS observed anchor as its direct
// predecessor. A missing interval requires another audit, not an assumption.
export async function observeRetention(db, {expectedEpoch, runnerId, leader, sale, hot, master,
  previous, takeover, remote, binding, remoteDb} = {}) {
  if (remote || binding || remoteDb) throw Error('SHADOW_REMOTE_FORBIDDEN');
  if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1 || !runnerId || !leader?.assertOwner)
    return blocked('INVALID_SCOPE');
  const keys = [addressKey(sale),addressKey(hot)];
  if (!keys.every(Boolean) || keys[0] === keys[1] || !master) return blocked('INVALID_WALLETS');
  await leader.assertOwner();
  const plan = await rollbackPlan(db,{expectedEpoch});
  if (plan.mode !== 'RETAIN_V3') return blocked('RETAIN_V3_REQUIRED');
  const {results} = await db.prepare(`
    SELECT s.wallet_address,s.direct_reader,s.last_lt,s.last_hash,s.direct_prior_lt,s.direct_prior_hash,
           l.lease_epoch,h.last_seen_at
    FROM chain_scan_cursors s
    JOIN direct_control c ON c.id=1 AND c.enabled=0 AND c.epoch=?
    JOIN direct_dispatch_ready d ON d.runner_id=? AND d.sale=? AND d.master=?
    JOIN runner_heartbeats h ON h.runner_id=d.runner_id AND json_extract(h.meta_json,'$.directHot')=?
    JOIN runner_leases l ON l.lease_key='container:'||d.runner_id AND l.lease_until>unixepoch()
       AND length(trim(l.owner_id))>0 AND l.lease_epoch>0
    WHERE s.wallet_address IN (?,?)
      AND NOT EXISTS(SELECT 1 FROM runner_leases x WHERE x.lease_until>=unixepoch()
        AND ((x.lease_key GLOB 'container:*' AND x.lease_key<>l.lease_key)
             OR x.lease_key GLOB 'presale_payout:*'))
      AND NOT EXISTS(SELECT 1 FROM chain_scan_cursors WHERE wallet_address GLOB 'v2-gap:*')
      AND NOT EXISTS(SELECT 1 FROM runner_heartbeats x WHERE x.role=h.role AND x.network=h.network
        AND x.runner_id<>d.runner_id AND x.last_seen_at>=unixepoch()-180)
    ORDER BY s.wallet_address`).bind(expectedEpoch,runnerId,sale,master,hot,...keys).all();
  await leader.assertOwner();
  if (results?.length !== 2 || !results.every(cursorOK)
      || fullChainHash(results[0].last_hash)===fullChainHash(results[1].last_hash)) return blocked('SERVICE_EVIDENCE_MISSING');
  const [{lease_epoch:term,last_seen_at:heartbeat}] = results;
  if (previous) {
    if (previous.mode!=='RETAIN_V3' || previous.epoch!==expectedEpoch || previous.runnerId!==runnerId ||
        previous.master!==master || previous.sale!==sale || previous.hot!==hot ||
        !Number.isSafeInteger(previous.term) || previous.term+1!==term ||
        takeover?.runnerId!==runnerId || takeover.term!==term || !Number.isSafeInteger(takeover.acquired) ||
        takeover.acquired<previous.heartbeat || heartbeat<=takeover.acquired ||
        !Number.isSafeInteger(previous.heartbeat) || previous.heartbeat>=heartbeat)
      return blocked('NO_FRESH_SUCCESSOR');
    for (const row of results) {
      const prior=previous.cursors?.[row.wallet_address];
      if (!cursorOK(prior)) return blocked('MISSING_ANCHOR');
      const same=row.last_lt===prior.last_lt && row.last_hash===prior.last_hash;
      const next=BigInt(row.last_lt)>BigInt(prior.last_lt) &&
        row.direct_prior_lt===prior.last_lt && row.direct_prior_hash===prior.last_hash;
      if (!same && !next) return blocked('CURSOR_DISCONTINUITY');
    }
  }
  return { ...plan, runnerId, sale, hot, master, term, heartbeat,
    cursors:Object.fromEntries(results.map(row=>[row.wallet_address,row])) };
}
