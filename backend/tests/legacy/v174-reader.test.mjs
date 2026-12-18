import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAddressSliceBoc } from '../src/toncenter.mjs';
import { readV174Pool, readV174Ticket, readV174TicketPage } from '../src/v174-reader.mjs';
import { localBinding } from '../../ops/v174/samples.mjs';

const rc = '0:' + '11'.repeat(32), owner = '0:' + '22'.repeat(32);
const split = 100_000_000_000n, settled = 1_129_600;
const pin = { ...localBinding(rc, owner), block: 'ab'.repeat(32), now: settled + 604800 };
const num = n => ['num', String(n)];
const hex = n => ['num', n < 0 ? '-0x1' : '0x' + BigInt(n).toString(16)];
const address = (a, kind = 'cell') => [kind, { bytes: encodeAddressSliceBoc(a) }];
const ticket = [
  address(rc), address(owner, 'slice'), ...[1, split, split, 0, -1, split, 0, 0].map(hex),
];
const round = [2, 150800, 0, 1000000, 1086400, settled, split * 2n, split * 2n, split * 10n, 8,
  (1n << 256n) - 1n, 2000, 1209600, 21600, split * 8n, 2].map(num);
const preview = [split * 5n, split, split * 4n, split * 2n].map(hex);
const tickets = {
  get_ticket_address: [address(pin.ticketAddress)], get_ticket_data: ticket,
  get_round: round, get_reward_preview: preview,
};
const pools = {
  get_pool_schedule: [2435, 0, 2435, -1, 0].map(hex),
  get_reward_pool_budget: [7000000000000000000n, 1200000000000000000n, 2874743326488706n, 0].map(hex),
  get_protocol_state: [1, 0, 6997125256673511294n, 0, 1200000000000000000n, 0, 0, 0, 0, 0].map(num),
};
const responses = (stacks, edit = r => r) => req =>
  edit({ ...req, exit_code: 0, stack: structuredClone(stacks[req.method]) });
const unknown = { state: 'unknown', roundId: 1, principalRaw: null, rewardRaw: null,
  rewardClaimedRaw: null, claimableRaw: null, receivedRaw: null };

test('local C reads four pinned v2 stacks, applies prior confirmation once, leaves receipt unknown', async () => {
  const calls = [];
  const result = await readV174Ticket(pin, async req => {
    calls.push(req);
    return responses(tickets)(req);
  });
  const { version, network, block, now } = pin;
  const ctrl = { version, network, block, now, address: rc, codeHash: pin.rcCodeHash };
  assert.deepEqual(calls, [
    { ...ctrl, method: 'get_ticket_address', args: [['tvm.Slice', encodeAddressSliceBoc(owner)], num(1)] },
    { ...ctrl, address: pin.ticketAddress, codeHash: pin.ticketCodeHash, method: 'get_ticket_data', args: [] },
    { ...ctrl, method: 'get_round', args: [num(1)] },
    { ...ctrl, method: 'get_reward_preview', args: [num(1), num(split)] },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    roundId: 1, state: 'ready', receivedRaw: null, amountRaw: '100000000000', refundRaw: '100000000000',
    principalDone: true, exited: false, pending: false, principalRaw: '0', rewardRaw: '200000000000',
    rewardClaimedRaw: '100000000000', claimableRaw: '200000000000', totalRewardRaw: '500000000000',
    immediateRaw: '100000000000', lockedRaw: '400000000000', unlockedLockedRaw: '200000000000',
  });
  const pending = await readV174Ticket(pin, responses({ ...tickets, get_ticket_data: ticket.with(9, num(-1)) }));
  assert.equal(pending.state, 'pending');
  assert.equal(pending.rewardClaimedRaw, '100000000000');
  for (const key of ['principalRaw', 'rewardRaw', 'claimableRaw', 'receivedRaw']) assert.equal(pending[key], null);
});

test('C checks version, local network, code hashes, uint32 time and derived ticket before any getter', async () => {
  let count = 0;
  const unexpected = () => { count++; };
  for (const change of [
    { version: '17.3' }, { network: 'testnet' }, { network: 'mainnet' }, { rcCodeHash: pin.ticketCodeHash },
    { block: 'x'.repeat(64) }, { block: null }, { now: 0 }, { now: pin.now * 10000 }, { now: String(pin.now) },
    { rc: '-1:' + rc.slice(2) },
  ]) {
    assert.deepEqual(await readV174Ticket({ ...pin, ...change }, unexpected), unknown);
    assert.deepEqual(await readV174Pool({ ...pin, ...change }, unexpected), { state: 'unknown' });
  }
  for (const change of [
    { owner: rc }, { owner: '0:' + '3'.repeat(64) }, { roundId: 2 }, { roundId: '1' }, { roundId: 2 ** 32 },
    { ticketCodeHash: pin.rcCodeHash }, { ticketAddress: '0:1b3a9e4e31b1924a2ed6636bda5e64b69adbf2bfc7ccae840c78dc034c0cea87' },
  ]) assert.equal((await readV174Ticket({ ...pin, ...change }, unexpected)).state, 'unknown');
  assert.equal(count, 0);
});

test('a single foreign, failed, malformed or unavailable getter suppresses the entire affected view', async () => {
  for (const [reader, stacks, rejected] of [[readV174Ticket, tickets, unknown], [readV174Pool, pools, { state: 'unknown' }]]) {
    for (const method of Object.keys(stacks)) {
      for (const change of [
        { version: '17.3' }, { network: 'testnet' }, { address: owner }, { codeHash: 'b'.repeat(64) },
        { block: 'f'.repeat(64) }, { now: pin.now + 1 }, { method: 'get_old' }, { args: [num(9)] },
        { exit_code: 1 }, { exit_code: '0' }, { ok: false }, { error: 'local failure' }, { stack: null },
        { stack: stacks[method].slice(1) }, { stack: [...stacks[method], num(0)] }, { stack: Array(stacks[method].length) },
      ]) {
        const run = responses(stacks, r => r.method === method ? { ...r, ...change } : r);
        assert.deepEqual(await reader(pin, run), rejected, method + ' ' + Object.keys(change));
      }
      const failed = responses(stacks, r => {
        if (r.method === method) throw Error('fixture read failed');
        return r;
      });
      assert.deepEqual(await reader(pin, failed), rejected);
    }
  }
  const wrongStake = responses(tickets, r => {
    if (r.method === 'get_reward_preview') r.args[1][1] = String(split + 1n);
    return r;
  });
  assert.deepEqual(await readV174Ticket(pin, wrongStake), unknown);
});

test('C rejects crossed identities, legacy or malformed stack items and inconsistent round evidence', async () => {
  for (const [method, fields] of [
    ['get_ticket_address', [[0, address(rc)], [0, ['cell', { bytes: encodeAddressSliceBoc(pin.ticketAddress) + 'AAAA' }]]]],
    ['get_ticket_data', [[0, address(owner)], [1, address(rc)], [2, num(2)], [3, num(split + 1n)],
      [4, num(-1)], [6, num(1)], [7, num(split + 1n)], [8, num(-1)], [9, ['num', false]]]],
    ['get_round', [[0, num(1)], [1, num(150799)], [2, num(1n << 128n)], [3, num(999999)],
      [4, num(1086401)], [5, num(settled - 1)], [5, num(pin.now + 1)], [6, num(split)], [7, num(split - 1n)],
      [8, num(0)], [9, num(7)], [9, num(13)], [10, num(1n << 256n)], [11, num(0)], [12, num(600)],
      [13, num(30)], [14, num(split * 8n + 1n)], [15, num(0)]]],
    ['get_reward_preview', [[0, num(split * 5n + 1n)], [1, ['num', ' 100000000000']],
      [2, ['num', String(split * 4n), 'extra']], [3, ['num', 200000000000]], [3, num(split * 2n - 1n)]]],
  ]) {
    for (const [i, bad] of fields) {
      const run = responses({ ...tickets, [method]: tickets[method].with(i, bad) });
      assert.deepEqual(await readV174Ticket(pin, run), unknown, method + '[' + i + ']');
    }
  }
});

test('the 7/12 refund rounds down per tranche, abort returns both tranches only at valid times', async () => {
  const early = 137000000003n, late = 211000000017n;
  const mixed = [address(rc), address(owner), ...[1, early + late, early, late, 0, 0, 0, 0].map(num)];
  const quote = (aborted, at) => readV174Ticket({ ...pin, now: at }, responses({
    ...tickets, get_ticket_data: mixed, get_reward_preview: [0, 0, 0, 0].map(num),
    get_round: [aborted ? 4 : 3, 150800, 0, 1000000, 1086400, at, early + late, early, 2874743326488706n,
      aborted ? 0 : 7, aborted ? 0 : 1, 0, 1209600, 21600, 0, 2].map(num),
  }));
  assert.equal((await quote(false, settled)).claimableRaw, '320050000017');
  assert.deepEqual(await quote(true, 1021599), unknown);
  assert.equal((await quote(true, 1021600)).claimableRaw, '348000000020');
  assert.equal((await quote(true, 1021601)).claimableRaw, '348000000020');
  assert.equal((await quote(true, 1086399)).claimableRaw, '348000000020');
  assert.deepEqual(await quote(true, 1086400), unknown);
  assert.deepEqual(await quote(true, settled + 604799), unknown);
  assert.equal((await quote(true, settled + 604800)).claimableRaw, '348000000020');
});

test('the 100 A9 fixture minimum applies to stake tranches, not reward dust', async () => {
  const tiny = [address(rc), address(owner), ...[1, 1, 1, 0, 0, 0, 0, 0].map(num)];
  assert.deepEqual(await readV174Ticket(pin, responses({
    ...tickets, get_ticket_data: tiny, get_reward_preview: [0,0,0,0].map(num),
    get_round: [3,150800,0,1000000,1086400,settled,1,1,2874743326488706n,7,1,0,1209600,21600,0,1].map(num),
  })), unknown);
});

test('round-wide locked 5 can coexist with two locked shares of 3', async () => {
  const result = await readV174Ticket({ ...pin, now: settled }, responses({
    ...tickets, get_round: round.with(8, num(6)).with(14, num(5)),
    get_ticket_data: ticket.with(6, num(0)).with(7, num(0)), get_reward_preview: [3, 0, 3, 0].map(num),
  }));
  assert.equal(result.lockedRaw, '3');
  assert.equal(result.claimableRaw, '100000000000');
});

test('the three controller views retain integer precision, reserved funds and end time', async () => {
  const { version, network, block, now, rcCodeHash } = pin;
  const controller = { version, network, block, now, rcCodeHash, rc };
  const result = await readV174Pool(controller, responses(pools));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    state: 'ready', currentRoundId: 1, successCount: 0, lastSuccessAt: '0', endAt: '0',
    scheduledRounds: 2435, scheduledSettled: 0, remainingSlots: 2435, roundActive: true, carryOnly: false,
    rewardFundedRaw: '7000000000000000000', teamFundedRaw: '1200000000000000000',
    baseRaw: '2874743326488706', budgetCarryRaw: '0', teamBaseRaw: '492813141683778',
    poolRemainingRaw: '6997125256673511294', carryRaw: '0', teamPoolRemainingRaw: '1200000000000000000',
    teamCarryRaw: '0', pendingTeamReleaseRaw: '0', pendingBurnRaw: '0',
  });
  const end = 1_000_000 + 2487 * 129600;
  const terminal = {
    get_pool_schedule: [2435, 2435, 0, 0, 0].map(num),
    get_reward_pool_budget: [7000000000000000000n, 1200000000000000000n, 0, 0].map(num),
    get_protocol_state: [2487, 0, 0, 0, 0, 0, 0, end, 0, 0].map(hex),
  };
  assert.deepEqual(await readV174Pool({ ...controller, now: end - 1 }, responses(terminal)), { state: 'unknown' });
  assert.equal((await readV174Pool({ ...controller, now: end }, responses(terminal))).endAt, String(end));
  assert.deepEqual(await readV174Pool(controller, responses({
    ...pools, get_reward_pool_budget: pools.get_reward_pool_budget.with(2, num(2874743326488707n)),
  })), { state: 'unknown' });
});

test('fast and 14-day readers never substitute one another or infer timing from a response', async () => {
  const {readV174FastTicket} = await import('../src/v174-reader.mjs');
  const local = {...pin, now:1000195};
  const data = {...tickets,
    get_ticket_data:ticket.with(6,num(0)).with(7,num(0)),
    get_round:round.with(4,num(1000120)).with(5,num(1000180)).with(12,num(600)).with(13,num(30)),
    get_reward_preview:[5n*split,split,4n*split,10000000000n].map(num),
  };
  assert.deepEqual(await readV174FastTicket(pin,responses(tickets)),unknown);
  assert.deepEqual(await readV174Ticket(local,responses(data)),unknown);
  assert.equal((await readV174FastTicket(local,responses(data))).claimableRaw,'210000000000');
  for (const [index,value] of [[4,1000121],[5,1000179],[12,1209600],[13,31]]) {
    assert.deepEqual(await readV174FastTicket(local,responses({...data,
      get_round:data.get_round.with(index,num(value))})),unknown);
  }
});

const { roundId, ticketAddress, ...pagePin } = pin;
const page = { ...pagePin, profile: 'regular', ticketRefs: [{ roundId, ticketAddress }] };
const noPage = { state: 'unknown', tickets: null, claimableRaw: null, lockedRaw: null, receivedRaw: null };

test('C page counts ready amounts once and never treats a confirmed claim as a wallet receipt', async () => {
  const result = await readV174TicketPage(page, responses(tickets));
  assert.equal(result.state, 'ready');
  assert.equal(result.claimableRaw, '200000000000');
  assert.equal(result.lockedRaw, '200000000000');
  assert.equal(result.tickets[0].rewardClaimedRaw, '100000000000');
  assert.equal(result.tickets[0].ticketAddress, ticketAddress);
  assert.equal(result.receivedRaw, null);
  assert.equal(result.tickets[0].receivedRaw, null);
  assert.ok(!('canClaim' in result.tickets[0]));
  const paid = await readV174TicketPage(page, responses({
    ...tickets, get_ticket_data: ticket.with(7, num(300000000000n)),
  }));
  assert.equal(paid.claimableRaw, '0');
  assert.equal(paid.receivedRaw, null);
  const pending = await readV174TicketPage(page, responses({
    ...tickets, get_ticket_data: ticket.with(9, num(-1)),
  }));
  assert.equal(pending.state, 'pending');
  assert.equal(pending.claimableRaw, '0');
  assert.equal(pending.tickets[0].claimableRaw, null);
  assert.equal(pending.lockedRaw, '200000000000');
});

test('C page excludes a pending 140 A9 claim alongside a 95 A9 refund, without double counting', async () => {
  const second = localBinding(rc, owner, 2);
  const select = { ...page, now: 1329600,
    ticketRefs: [...page.ticketRefs, { roundId: 2, ticketAddress: second.ticketAddress }] };
  const failed = {
    ...tickets,
    get_ticket_data: ticket.with(6, num(0)).with(7, num(0)),
    get_round: [3, 150800, 0, 1000000, 1086400, settled, split, split, split * 4n, 7,
      1, 0, 1209600, 21600, 0, 1].map(num),
    get_reward_preview: [0, 0, 0, 0].map(num),
  };
  const passed = {
    get_ticket_address: [address(second.ticketAddress)],
    get_ticket_data: ticket.with(2, num(2)).with(6, num(0)).with(7, num(0)),
    get_round: [2, 150800, 116000, 1200000, 1286400, select.now, split * 2n, split * 2n, split * 4n, 8,
      2, 2000, 1209600, 21600, 320000000000n, 2].map(num),
    get_reward_preview: [200000000000n, 40000000000n, 160000000000n, 0].map(num),
  };
  const read = request => responses(request.address === second.ticketAddress ||
    request.args.some(pair => pair[1] === '2') ? passed : failed)(request);
  const ready = await readV174TicketPage(select, read);
  assert.equal(ready.claimableRaw, '235000000000');
  assert.deepEqual(ready.tickets.map(t => t.claimableRaw), ['95000000000', '140000000000']);
  assert.equal(ready.tickets[1].principalRaw, '100000000000');
  assert.equal(ready.tickets[1].rewardRaw, '40000000000');
  passed.get_ticket_data = passed.get_ticket_data.with(9, num(-1));
  const result = await readV174TicketPage(select, read);
  assert.equal(result.state, 'pending');
  assert.equal(result.claimableRaw, '95000000000');
  assert.equal(result.lockedRaw, '160000000000');
  assert.deepEqual(result.tickets.map(t => t.claimableRaw), ['95000000000', null]);
  passed.get_ticket_data = passed.get_ticket_data.slice(0, 9);
  assert.deepEqual(await readV174TicketPage(select, read), noPage);
});

test('C page rejects empty, duplicate or unbound selections and never attempts an external read', async () => {
  let calls = 0;
  const ref = page.ticketRefs[0];
  for (const change of [
    { version: '17.3' }, { network: 'mainnet' }, { network: 'testnet' }, { profile: 'unrecognized' },
    { profile: null }, { owner: rc }, { rcCodeHash: pin.ticketCodeHash }, { ticketCodeHash: pin.rcCodeHash },
    { ticketRefs: [] }, { ticketRefs: null }, { ticketRefs: [null] }, { ticketRefs: [ref, ref] },
    { ticketRefs: [ref, { ...ref, roundId: 2 }] }, { ticketRefs: [ref, { ...ref, ticketAddress: owner }] },
    { ticketRefs: [{ ...ref, roundId: '1' }] }, { ticketRefs: [{ ...ref, ticketAddress: rc }] },
    { ticketRefs: [{ ...ref, owner: rc }] }, { ticketRefs: Array.from({length: 11}, (_, i) => {
      const { roundId, ticketAddress } = localBinding(rc, owner, i + 1);
      return { roundId, ticketAddress };
    }) },
  ]) {
    assert.deepEqual(await readV174TicketPage({ ...page, ...change }, () => { calls++; }), noPage);
  }
  assert.equal(calls, 0);
});

test('C page refuses 9/12 fields, mismatched blocks, timing, responses and failed getters', async () => {
  for (const td of [ticket.slice(0, 9), [...ticket, num(0), num(0)]]) {
    assert.deepEqual(await readV174TicketPage(page, responses({ ...tickets, get_ticket_data: td })), noPage);
  }
  for (const change of [{ block: 'f'.repeat(64) }, { now: pin.now + 1 }, { codeHash: pin.rcCodeHash },
    { version: '17.3' }, { exit_code: 1 }]) {
    const read = responses(tickets, r => r.method === 'get_ticket_data' ? { ...r, ...change } : r);
    assert.deepEqual(await readV174TicketPage(page, read), noPage);
  }
  assert.deepEqual(await readV174TicketPage(page, () => { throw Error('unavailable'); }), noPage);
  assert.deepEqual(await readV174TicketPage({ ...page, profile: 'fast' }, responses(tickets)), noPage);
});
