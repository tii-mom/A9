// The active simulator may process orders. A cutover rehearsal additionally
// requires closed intake, no live leases and no evidence of a foreign network.
import {checkStandaloneSeeds, readD1Catalog, catalogDigest} from './d1-catalog.mjs';
import {P3} from './p3-pins.mjs';

const digest = snapshot => catalogDigest([P3.sql,
  snapshot.map(({part,id,name,type,sql}) => [part,id,name,type,sql])]);

export async function fingerprint(db) {
  return digest(await readD1Catalog(db));
}

export async function checkJointSnapshot(db, snapshot, {closed = false} = {}) {
  try {
    if (!P3.catalogs.includes(await digest(snapshot))) {
      return [closed ? 'MIGRATION_SCHEMA_MISMATCH' : 'P3_CATALOG'];
    }
    const issues = await checkStandaloneSeeds(db);
    const direct = snapshot.some(r => r.type === 'table' && r.name === 'direct_control');
    const guards = closed ? `,
      ((SELECT active FROM p0_market WHERE id=1) IS 0
       AND (SELECT accepting FROM p0_season WHERE id=1) IS 0
       AND (SELECT enabled FROM p3_scope WHERE id=1) IS 0
       ${direct ? 'AND NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled IS NOT 0) AND NOT EXISTS(SELECT 1 FROM direct_order_epoch e WHERE NOT EXISTS(SELECT 1 FROM direct_control c WHERE c.id=1 AND c.epoch>=e.epoch))' : ''}
       AND NOT EXISTS(SELECT 1 FROM runner_leases WHERE typeof(lease_until)!='integer' OR lease_until>=unixepoch())
       AND NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE typeof(lease_until)!='integer' OR lease_until>=unixepoch())
      ) AS stopped,
      (EXISTS(SELECT 1 FROM runner_heartbeats WHERE network IS NOT 'testnet')
       OR EXISTS(SELECT 1 FROM presale_box_openings WHERE network IS NOT 'testnet')
       OR EXISTS(SELECT 1 FROM presale_orders WHERE json_extract(checkout_quote_json,'$.network') <> 'testnet')
      ) AS foreign_network` : '';
    const r = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM p0_market WHERE id=1) AS market,
      (SELECT COUNT(*) FROM p0_season WHERE id=1) AS season,
      (SELECT COUNT(*) FROM p3_scope WHERE id=1) AS scope,
      (SELECT COUNT(*) FROM p3_supply) AS tiers,
      (EXISTS(SELECT 1 FROM p3_audit) OR EXISTS(SELECT 1 FROM p3_order_audit)) AS drift,
      EXISTS(SELECT 1 FROM p3_legacy l LEFT JOIN p0_orders s USING(order_id) LEFT JOIN presale_orders o USING(order_id)
      WHERE s.version IS NOT 'S53-legacy' OR o.checkout_quote_json IS NOT l.quote OR s.wallet IS NOT o.wallet_key) AS legacy
      ${guards}`).first();
    if (r.market !== 1 || r.season !== 1 || r.scope !== 1 || r.tiers !== 3 || r.drift !== 0 || r.legacy !== 0) {
      issues.push('P3_SEED_OR_LEDGER');
    }
    if (closed && r.stopped !== 1) issues.push('JOINT_WRITERS_ACTIVE');
    if (closed && r.foreign_network !== 0) issues.push('JOINT_NETWORK_MISMATCH');
    return issues;
  } catch {
    return ['P3_UNAVAILABLE'];
  }
}

export async function checkP3(db) {
  try {
    return await checkJointSnapshot(db, await readD1Catalog(db));
  } catch {
    return ['P3_UNAVAILABLE'];
  }
}
