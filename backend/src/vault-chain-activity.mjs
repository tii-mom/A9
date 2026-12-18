import { addressKey, normalizeTonAddress } from './ton-address.mjs';
import { TonCenterClient } from './toncenter.mjs';
import { decodeRoundControllerEventBoc } from './v17-finality-verifier.mjs';
import { parseBoc } from './ton-cell.mjs';

const PAGE_SIZE = 50;
const MAX_PAGES = 2;

/** Scan at most 100 controller transactions. Events indicate a payout attempt, not receipt. */
export async function readVaultChainActivity(tonCenter, controller, wallet, cursor = null) {
  if (!normalizeTonAddress(controller) || !normalizeTonAddress(wallet)) throw new TypeError('invalid address');
  if (cursor !== null && (!/^\d{1,20}$/.test(String(cursor)) || BigInt(cursor) < 1n || BigInt(cursor) > 18446744073709551615n)) {
    throw new TypeError('invalid cursor');
  }
  let nextCursor = cursor ? String(cursor) : null;
  const items = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ account: controller, limit: String(PAGE_SIZE), sort: 'desc' });
    if (nextCursor) params.set('end_lt', nextCursor);
    let rows;
    try {
      const response = await tonCenter._requestV3(`/transactions?${params}`);
      if (!response || response.ok === false || response.success === false || response.error ||
          (response.errors && (!Array.isArray(response.errors) || response.errors.length)) || Number(response.code) >= 400 ||
          !Array.isArray(response.transactions) || response.transactions.length > PAGE_SIZE) throw new Error('invalid response');
      rows = response.transactions;
    } catch (_) {
      return { items, nextCursor, complete: false, status: 'unavailable' };
    }
    if (!rows.length) return { items, nextCursor: null, complete: true, status: 'complete' };
    const pageItems = [];
    let previousLt = nextCursor ? BigInt(nextCursor) + 1n : null;
    let oldestLt = null;
    let invalid = false;
    for (const tx of rows) {
      const hash = TonCenterClient.normalizeTxHashHex(tx?.hash);
      if (!/^\d{1,20}$/.test(String(tx?.lt || '')) || !/^[a-f0-9]{64}$/.test(hash || '') ||
          addressKey(tx?.account) !== addressKey(controller) || !Number.isSafeInteger(tx?.now) || tx.now <= 0 ||
          !tx.description || !Array.isArray(tx.out_msgs)) { invalid = true; break; }
      const lt = BigInt(tx.lt);
      if (lt < 1n || (previousLt !== null && lt >= previousLt)) { invalid = true; break; }
      previousLt = lt;
      oldestLt = lt;
      if (tx.description.aborted === true) continue;
      if (tx.description.aborted !== false) { invalid = true; break; }
      const events = [];
      for (const message of tx.out_msgs) {
        if (message?.destination || !message?.message_content?.body) continue;
        try {
          const body = message.message_content.body;
          const roots = parseBoc(body);
          if (!Array.isArray(roots) || roots.length !== 1 || roots[0].bits < 32) throw new Error('invalid event');
          const event = decodeRoundControllerEventBoc(body);
          if (event && ['EvClaimed', 'EvInstantCashout', 'EvEarlyExited'].includes(event.type) && addressKey(event.owner) === addressKey(wallet)) events.push(event);
        } catch (_) { invalid = true; break; }
      }
      if (invalid) break;
      if (!events.length) continue;
      if (tx.description.compute_ph?.success !== true || tx.description.action?.success !== true ||
          !Number.isSafeInteger(tx.mc_block_seqno) || tx.mc_block_seqno <= 0) { invalid = true; break; }
      const grouped = new Map();
      for (const event of events) {
        const row = grouped.get(event.roundId) || { roundId: event.roundId, txHash: hash, time: tx.now };
        if (event.type === 'EvClaimed') { row.principalRaw = event.principalRaw; row.rewardRaw = event.rewardRaw; }
        if (event.type === 'EvInstantCashout') { row.cashoutRaw = event.cashoutRaw; row.burnedRaw = event.burnedRaw; }
        if (event.type === 'EvEarlyExited') { row.refundRaw = event.refundRaw; row.burnedRaw = event.burnedRaw; }
        grouped.set(event.roundId, row);
      }
      pageItems.push(...grouped.values());
    }
    // Retry this whole page after incomplete, malformed, or unfinalized data.
    if (invalid || oldestLt === null) return { items, nextCursor, complete: false, status: 'unavailable' };
    items.push(...pageItems);
    if (rows.length < PAGE_SIZE || oldestLt <= 1n) return { items, nextCursor: null, complete: true, status: 'complete' };
    nextCursor = (oldestLt - 1n).toString();
  }
  return { items, nextCursor, complete: false, status: 'more' };
}
