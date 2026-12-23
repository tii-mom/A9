// Scheduling hints only. A quote can wake the scanner, never authorize a send.
// The idle probe reads indexed queues, without a chain RPC, heartbeat or signer.
import {setTimeout as sleep} from 'node:timers/promises';

export const HOT_MS = 2000;

export async function deliveryDue(db, now) {
  const row = await db.prepare(`SELECT
    EXISTS (SELECT 1 FROM presale_orders WHERE status IN ('PENDING_PAYMENT','PENDING_TON')
      AND expires_at >= ? AND inbound_tx_hash IS NULL)
    OR EXISTS (SELECT 1 FROM presale_orders WHERE status='PAYMENT_CONFIRMED')
    OR EXISTS (SELECT 1 FROM presale_payouts WHERE status IN ('PENDING','BROADCASTING','RETRY','SENT'))
    OR EXISTS (SELECT 1 FROM quest_card_chest_jobs WHERE status='PENDING'
      AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until < ?)) AS due`)
    .bind(now,now,now).first();
  return row?.due === 1;
}

// Awaited by the only loop, after runOnce has released its tick guard.
// Never shorten a failed tick's cooldown or advance a cursor on a probe.
export async function waitForDelivery(daemon, result, {
  idle = daemon.config.intervalMs, signal, clock = Date.now,
  pause = ms => sleep(ms,undefined,{signal}),
} = {}) {
  const end = clock()+idle;
  const healthy = result?.presale && !result.skipped && !result.presale.skipped &&
    !result.errors?.length && !result.presale.errors?.length && !daemon.state.lastError;
  try {
    if (!healthy || idle <= HOT_MS) return await pause(idle);
    await pause(HOT_MS);
    if (result.queue?.openPayoutCount || result.queue?.pendingConfirmCount || result.presale.paid) return;
    while (!signal?.aborted && clock()<end) {
      try {
        // A slow read-only hint must not postpone the scheduled full scan.
        const stop=new AbortController();
        let due;
        try {
          due=await Promise.race([
            deliveryDue(daemon.ledger,Math.floor(clock()/1000)),
            sleep(Math.max(0,end-clock()),false,{signal:signal ? AbortSignal.any([stop.signal,signal]) : stop.signal}),
          ]);
        } finally { stop.abort(); }
        if (due) return;
      } catch {
        if (signal?.aborted) return;
        // Storage unavailable or old schema. Keep the original periodic scan.
        return await pause(Math.max(0,end-clock()));
      }
      await pause(Math.min(HOT_MS,Math.max(0,end-clock())));
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}
