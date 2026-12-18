// Short processing leases reuse migration 0028/0041 (monotonic lease_epoch fencing).
const memoryLeases = new Map();

export async function acquireDeliveryLease(db, key, nowSec, ttlSec = 120) {
  const owner = crypto.randomUUID(), until = nowSec + ttlSec;
  if (db) {
    const result = await db.prepare(`INSERT INTO runner_leases(lease_key,owner_id,lease_until,updated_at,lease_epoch) VALUES(?,?,?,?,1)
      ON CONFLICT(lease_key) DO UPDATE SET owner_id=excluded.owner_id,lease_until=excluded.lease_until,
        updated_at=excluded.updated_at,lease_epoch=runner_leases.lease_epoch+1
      WHERE runner_leases.lease_until <= ?`).bind(key, owner, until, nowSec, nowSec).run();
    if (Number(result?.meta?.changes ?? result?.changes ?? 0) !== 1) return null;
    const row = await db.prepare('SELECT lease_epoch FROM runner_leases WHERE lease_key = ?').bind(key).first();
    return { key, owner, epoch: Number(row?.lease_epoch || 0) };
  }
  const cur = memoryLeases.get(key);
  if ((cur?.until || 0) > nowSec) return null;
  const epoch = Number(cur?.epoch || 0) + 1;
  memoryLeases.set(key, { owner, until, epoch });
  return { key, owner, epoch };
}

export async function releaseDeliveryLease(db, lease) {
  if (!lease) return;
  const epochGuard = lease.epoch === null || lease.epoch === undefined ? '' : ' AND lease_epoch = ?';
  const args = [lease.key, lease.owner];
  if (epochGuard) args.push(Number(lease.epoch));
  if (db) await db.prepare(`DELETE FROM runner_leases WHERE lease_key=? AND owner_id=?${epochGuard}`).bind(...args).run();
  else if (memoryLeases.get(lease.key)?.owner === lease.owner
      && (!epochGuard || Number(memoryLeases.get(lease.key)?.epoch || 0) === Number(lease.epoch))) {
    memoryLeases.delete(lease.key);
  }
}
