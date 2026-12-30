import test from 'node:test';
import assert from 'node:assert/strict';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { decodeRoundControllerEventBoc, EV_CLAIMED_OP, EV_INSTANT_CASHOUT_OP, EV_EARLY_EXITED_OP } from '../src/v17-finality-verifier.mjs';
import { readVaultChainActivity } from '../src/vault-chain-activity.mjs';
import { createApiRouter } from '../src/api.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';

const controller = `0:${'a'.repeat(64)}`;
const owner = `0:${'1'.repeat(64)}`;
const other = `0:${'2'.repeat(64)}`;

async function event(op, wallet, first, second, round = 4) {
  const fields = [[op, 32], [2, 2], [0, 1], [0, 8], [BigInt(`0x${wallet.slice(2)}`), 256], [round, 32], [first, 128], [second, 128]];
  const bits = fields.map(([value, width]) => BigInt(value).toString(2).padStart(width, '0')).join('');
  const result = await serializeBoc(cellFromBits(bits));
  return typeof result === 'string' ? result : Buffer.from(result).toString('base64');
}

function tx(lt, bodies = [], options = {}) {
  return {
    account: controller,
    lt: String(lt),
    hash: BigInt(lt).toString(16).padStart(64, '0'),
    now: 1700000000 + lt,
    mc_block_seqno: 1,
    description: { aborted: false, compute_ph: { success: true }, action: { success: true } },
    out_msgs: bodies.map(body => ({ destination: null, message_content: { body } })),
    ...options,
  };
}

test('claim, discount cashout and early exit event fields match the contract', async () => {
  const claim = decodeRoundControllerEventBoc(await event(EV_CLAIMED_OP, owner, 100, 20));
  assert.deepEqual(claim, { op: EV_CLAIMED_OP, type: 'EvClaimed', owner, roundId: 4, principalRaw: '100', rewardRaw: '20' });
  const cashout = decodeRoundControllerEventBoc(await event(EV_INSTANT_CASHOUT_OP, owner, 3, 7));
  assert.equal(cashout.cashoutRaw, '3');
  assert.equal(cashout.burnedRaw, '7');
  const exit = decodeRoundControllerEventBoc(await event(EV_EARLY_EXITED_OP, owner, 85, 15));
  assert.equal(exit.refundRaw, '85');
  assert.equal(exit.burnedRaw, '15');
});

test('bounded cursor scanning isolates the wallet and combines cashout with its claim event', async () => {
  const claim = await event(EV_CLAIMED_OP, owner, 100, 23);
  const cashout = await event(EV_INSTANT_CASHOUT_OP, owner, 3, 7);
  const exit = await event(EV_EARLY_EXITED_OP, owner, 85, 15);
  const otherClaim = await event(EV_CLAIMED_OP, other, 900, 800);
  const bounce = await event(0x52540108, owner, 100, 0);
  const rows = Array.from({ length: 105 }, (_, i) => {
    const lt = 105 - i;
    if (lt === 104) return tx(lt, [claim, cashout]);
    if (lt === 103) return tx(lt, [otherClaim]);
    if (lt === 102) return tx(lt, [claim], { description: { aborted: true } });
    if (lt === 101) return tx(lt, [bounce]);
    if (lt === 100) return tx(lt); // A later retry has no receipt evidence in these events.
    if (lt === 2) return tx(lt, [exit]);
    return tx(lt);
  });
  let calls = 0;
  const tc = { _requestV3: async (path) => {
    calls += 1;
    const query = new URLSearchParams(path.split('?')[1]);
    const end = BigInt(query.get('end_lt') || '999999999');
    return { transactions: rows.filter(row => BigInt(row.lt) <= end).slice(0, Number(query.get('limit'))) };
  } };
  const first = await readVaultChainActivity(tc, controller, owner);
  assert.equal(calls, 2);
  assert.equal(first.status, 'more');
  assert.equal(first.nextCursor, '5');
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].principalRaw, '100');
  assert.equal(first.items[0].rewardRaw, '23');
  assert.equal(first.items[0].cashoutRaw, '3');
  assert.equal(first.items[0].burnedRaw, '7');
  // A subsequent bounce and retry do not convert an emitted event into receipt proof.
  assert.equal(Object.hasOwn(first.items[0], 'received'), false);
  const second = await readVaultChainActivity(tc, controller, owner, first.nextCursor);
  assert.equal(second.status, 'complete');
  assert.equal(second.items[0].refundRaw, '85');
  assert.equal(second.items[0].burnedRaw, '15');
  const stranger = await readVaultChainActivity(tc, controller, other);
  assert.equal(stranger.items.length, 1);
  assert.equal(stranger.items[0].principalRaw, '900');
  await assert.rejects(readVaultChainActivity(tc, controller, owner, '-1'), TypeError);
});

test('incomplete or failed scans keep a retry cursor and do not claim payout receipt', async () => {
  const claim = await event(EV_CLAIMED_OP, owner, 100, 20);
  const pending = tx(9, [claim], { mc_block_seqno: 0 });
  const pendingResult = await readVaultChainActivity({ _requestV3: async () => ({ transactions: [pending] }) }, controller, owner);
  assert.deepEqual(pendingResult, { items: [], nextCursor: null, complete: false, status: 'unavailable' });
  const malformed = await readVaultChainActivity({ _requestV3: async () => ({ transactions: [tx(9, ['invalid'])] }) }, controller, owner);
  assert.equal(malformed.status, 'unavailable');
  const firstPage = Array.from({ length: 50 }, (_, i) => tx(100 - i, i === 0 ? [claim] : []));
  let calls = 0;
  const result = await readVaultChainActivity({ _requestV3: async () => {
    if (++calls === 1) return { transactions: firstPage };
    throw new Error('RPC unavailable');
  } }, controller, owner);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.nextCursor, '50');
  assert.equal(result.items.length, 1);
  assert.equal(Object.hasOwn(result.items[0], 'received'), false);
  const retry = await readVaultChainActivity({ _requestV3: async () => ({ transactions: [tx(50)] }) }, controller, owner, result.nextCursor);
  assert.equal(retry.status, 'complete');
  assert.equal(retry.items.length, 0);
});

test('chain activity authenticates the wallet and ignores a caller-supplied address', async () => {
  const claim = await event(EV_CLAIMED_OP, owner, 100, 20);
  const stranger = await event(EV_CLAIMED_OP, other, 900, 0);
  const token = 'b'.repeat(64);
  const walletSessions = { get: async (value) => value === token ? { accountId: owner, walletKey: owner, walletAddress: owner, network: '-3' } : null };
  const env = { A9_NETWORK: 'testnet', A9_ROUND_CONTROLLER_ADDRESS: controller, TONCENTER_API_BASE: 'https://unit.test/api/v2', TONCENTER_API_KEY: 'unit' };
  const router = createApiRouter({ env, walletSessions });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ transactions: [tx(2, [claim]), tx(1, [stranger])] });
  try {
    const request = (cookie, view) => router({ method: 'GET', pathname: '/api/cards/chain-activity', query: { walletAddress: other, view }, headers: { cookie }, nowSec: 200 });
    assert.equal((await request('')).status, 401);
    const response = await request(`__Host-a9_session=${token}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.data.items.length, 1);
    assert.equal(response.body.data.items[0].principalRaw, '100');
    const ledger = (await request(`__Host-a9_session=${token}`, 'ledger')).body.data;
    assert.equal(ledger.walletKey, owner);
    assert.equal(ledger.items.length, 1);
    assert.equal(ledger.items[0].type, 'claim');
    assert.equal(ledger.items[0].status, 'SUBMITTED');
    assert.deepEqual(ledger.items[0].flows, []);
    assert.equal(ledger.items[0].detail.rewardRaw, '20');
    assert.equal(ledger.items[0].detail.principalRaw, '100');
    assert.equal(ledger.items[0].detail.roundId, 4);
    assert.equal(ledger.complete, true);
    assert.equal(ledger.nextCursor, null);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('TonCenter v3 response accepts real base64 hashes, raw uppercase account and retries a 429', async () => {
  const rc = 'kQBUhcSGhT-VNrkQP8DlmDWbdDt2YM6RpFdR0uONtBgqMCTk';
  const wallet = '0:b1274e7279ac155a5b0de527c9fa86da8e08769457df47e3bb79b1ffb3fc2a41';
  const record = {
    lt: '113781024000005', hash: 'CwcmIstBQBcIWBBwgxhjTrC54WeZqZznZ0TUZATaZcY=',
    account: '0:5485C486853F9536B9103FC0E598359B743B7660CE91A45751D2E38DB4182A30',
    now: 1796293336, mc_block_seqno: 101949881,
    description: { aborted: false, compute_ph: { success: true }, action: { success: true } },
    out_msgs: [
      { destination: null, message_content: { body: 'te6cckEBAQEATAAAk1JUAQWAFiTpzk81gqtLYbyk+T9Q21HBDtKK++j8d282P/Z/hUggAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAvu4jE+QAQ82k6+w==' } },
      { destination: null, message_content: { body: 'te6cckEBAQEATAAAk1JUAQqAFiTpzk81gqtLYbyk+T9Q21HBDtKK++j8d282P/Z/hUggAAAAgAAAAAAAAAAAAA0JC5I9AAAAAAAAAAAAAAAeanBVOQAQ85dv4w==' } },
    ],
  };
  let calls = 0;
  const tc = new TonCenterClient({ apiBase: 'https://unit.test/api/v2', apiKey: 'unit', maxRetries: 1, minIntervalMs: 0,
    fetchImpl: async () => ++calls === 1 ? new Response('rate limited', { status: 429 }) : Response.json({ transactions: [record] }) });
  const result = await readVaultChainActivity(tc, rc, wallet);
  assert.equal(calls, 2);
  assert.equal(result.status, 'complete');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].txHash, '0b072622cb414017085810708318634eb0b9e16799a99ce76744d46404da65c6');
  assert.equal(result.items[0].rewardRaw, '419860000000000');
  assert.equal(result.items[0].cashoutRaw, '114660000000000');
  assert.equal(Object.hasOwn(result.items[0], 'received'), false);
});
