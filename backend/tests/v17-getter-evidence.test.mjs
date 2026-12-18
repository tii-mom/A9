// Synthetic TonCenter v2 RPC responses only. Exercise the production stack decoder
// through the finality reader, including actual addr_std slice and cell BoCs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TonCenterClient, encodeAddressSliceBoc, formatFriendlyAddress } from '../src/toncenter.mjs';
import { createTonCenterV17ChainReader } from '../src/v17-finality-verifier.mjs';
import { addressKey } from '../src/ton-address.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';

const RC = '0:' + 'a5'.repeat(32);
const OWNER = '0:' + 'ba'.repeat(32);
const TICKET = '0:' + '0f'.repeat(32);
const raw = (1n << 54n) + 1n;
const num = value => ['num', value < 0 ? '-0x' + (-value).toString(16) : '0x' + value.toString(16)];
const addr = (address, kind = 'slice') => [kind, { bytes: encodeAddressSliceBoc(address) }];
const round = () => [
  2, 150800, 116000, 1700000000, 1700086400, 1700129600, raw, raw - 1n,
  raw * 5n, 8, (1n << 256n) - 1n, 2000, 1209600, 21600, raw * 4n, 2,
].map(num);
const ticket = () => [
  addr(RC), addr(OWNER, 'cell'), num(1), num(raw), num(raw - 1n), ['num', '1'],
  num(-1), ['num', '-1'], num(0), num(0), num(0), num(0),
];

function fixture({ rd = round(), td = ticket(), ticketAddress = [addr(TICKET)] } = {}) {
  const calls = [];
  const tonCenter = new TonCenterClient({
    apiBase: 'https://toncenter.invalid/api/v2', minIntervalMs: 0, maxRetries: 0, testnet: true,
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://toncenter.invalid/api/v2/runGetMethod');
      const request = JSON.parse(options.body);
      calls.push(request);
      const stack = { get_round: rd, get_ticket_address: ticketAddress, get_ticket_data: td }[request.method];
      assert.ok(stack, request.method);
      return Response.json({ ok: true, result: { exit_code: 0, stack } });
    },
  });
  return { tonCenter, reader: createTonCenterV17ChainReader({ tonCenter }), calls };
}

test('v17 reader binds decoded owner, controller and round, preserving exact raw values', async () => {
  const { reader, calls } = fixture();
  const controller = formatFriendlyAddress(0, Buffer.alloc(32, 0xa5), { testnet: true });
  const owner = formatFriendlyAddress(0, Buffer.alloc(32, 0xba), { bounceable: false, testnet: true });
  const rd = await reader.getRound(controller, 1);
  const td = await reader.getTicketData(controller, owner, 1);
  assert.equal(rd.totalStakeRaw, raw.toString());
  assert.equal(rd.earlyStakeRaw, (raw - 1n).toString());
  assert.equal(rd.rewardBudgetRaw, (raw * 5n).toString());
  assert.equal(rd.qualifiedCandles, 8);
  assert.equal(rd.candleHash, '0x' + 'f'.repeat(64));
  assert.deepEqual(td, {
    rc: RC, owner: OWNER, ticketAddress: TICKET, roundId: 1, amountRaw: raw.toString(),
    earlyAmountRaw: (raw - 1n).toString(), lateAmountRaw: '1', weightRaw: raw.toString(),
    principalDone: true, immediateClaimed: true, lockedClaimedRaw: '0', exited: false, forfeited: false, pending: false,
  });
  assert.equal(addressKey(calls[2].address), TICKET);
  assert.deepEqual(calls[1].stack, [['tvm.Slice', encodeAddressSliceBoc(OWNER)], ['num', '1']]);
});

test('v17 finality refuses older or extended layouts while the public client retains legacy access', async () => {
  const legacy = [addr(RC), addr(OWNER), num(1), num(100), num(100), ...Array(4).fill(num(0))];
  for (const rd of [round().slice(0, 15), [...round(), num(0)]]) {
    const { reader, tonCenter } = fixture({ rd });
    await assert.rejects(reader.getRound(RC, 1), /16-field/);
    assert.equal((await tonCenter.fetchRound(RC, 1)).totalStakeRaw, raw.toString());
  }
  for (const td of [legacy, ticket().slice(0, 10), ticket().slice(0, 11), [...ticket(), num(0)]]) {
    await assert.rejects(fixture({ td }).reader.getTicketData(RC, OWNER, 1), /12-field/);
  }
  const old = await fixture({ td: legacy }).tonCenter.fetchUserTicket(RC, OWNER, 1);
  assert.equal(old.amountRaw, '100');
  assert.equal(old.exited, false);
  assert.equal(Object.hasOwn(old, 'owner'), false);
  assert.equal(Object.hasOwn(old, 'rc'), false);
});

test('v17 rejects mismatched identities and untrusted or ambiguous address cells', async () => {
  for (const [index, item] of [[0, addr(OWNER)], [1, addr(RC)], [2, num(2)]]) {
    const td = ticket().with(index, item);
    await assert.rejects(fixture({ td }).reader.getTicketData(RC, OWNER, 1), /mismatch/);
  }
  const bits = '100' + '0'.repeat(8) + BigInt('0x' + OWNER.slice(2)).toString(2).padStart(256, '0');
  for (const cell of [cellFromBits(bits + '0'), cellFromBits(bits, [cellFromBits('1')]), cellFromBits('00')]) {
    const td = ticket().with(1, ['slice', { bytes: await serializeBoc(cell) }]);
    await assert.rejects(fixture({ td }).reader.getTicketData(RC, OWNER, 1), /owner address/);
  }
  for (const ticketAddress of [[addr(TICKET), addr(TICKET)], [num(4)]]) {
    const { reader, calls } = fixture({ ticketAddress });
    await assert.rejects(reader.getTicketData(RC, OWNER, 1), /address/);
    assert.equal(calls.length, 1);
  }
});

test('v17 RoundView rejects incorrect bit widths, unsafe timestamps and inconsistent deposits', async () => {
  for (const [index, value] of [[0, 256], [5, 1n << 53n], [6, 1n << 128n], [7, raw + 1n], [8, -1],
    [9, 256], [10, 1n << 256n], [11, 65536], [12, 1n << 32n], [15, 1n << 32n]]) {
    const rd = round().with(index, num(value));
    await assert.rejects(fixture({ rd }).reader.getRound(RC, 1), /get_round/);
  }
  const { reader, calls } = fixture();
  for (const id of [0, 2 ** 32, -1, '1.1', [1]]) {
    await assert.rejects(reader.getRound(RC, id), /roundId/);
    await assert.rejects(reader.getTicketData(RC, OWNER, id), /roundId/);
  }
  assert.equal(calls.length, 0);
});

test('v17 validates both stake buckets, flags and the fully exited ticket', async () => {
  for (const [index, value] of [[3, 1n << 128n], [4, raw], [5, 0], [6, 2], [7, -2], [8, 1n << 128n],
    [9, -1], [9, 1], [10, -2], [11, 2]]) {
    const td = ticket().with(index, num(value));
    await assert.rejects(fixture({ td }).reader.getTicketData(RC, OWNER, 1), /get_ticket_data/);
  }
  const exited = ticket().fill(num(0), 3).with(9, num(-1));
  const td = await fixture({ td: exited }).reader.getTicketData(RC, OWNER, 1);
  assert.equal(td.exited, true);
  assert.equal(td.amountRaw, '0');
  await assert.rejects(fixture({ td: exited.with(9, num(0)) }).reader.getTicketData(RC, OWNER, 1), /exit balance/);
});

test('public portfolio rejects a C ticket and other ambiguous stacks instead of using legacy fields', async () => {
  const candidate = [addr(RC), addr(OWNER), num(1), num(100), num(90), num(10), num(0), num(0), num(0), num(0)];
  for (const td of [candidate, [...candidate,num(0)], [...ticket(),num(0)], ticket().with(4,num(5)), ticket().with(2,num(2))]) {
    const pf = await fixture({td}).tonCenter.fetchUserPortfolio(OWNER,{roundControllerAddress:RC, roundIds:[1]});
    assert.equal(pf.ticketsAvailable, false);
    assert.deepEqual(pf.tickets, []);
  }
});

test('v17 portfolio never accepts a truncated ticket as a nine-field historical one', async () => {
  const legacy = [addr(RC), addr(OWNER), num(1), num(100), num(100), ...Array(4).fill(num(0))];
  const read = (td, strictV17) => fixture({td}).tonCenter.fetchUserPortfolio(OWNER,
    {roundControllerAddress:RC, roundIds:[1], strictV17});
  assert.equal((await read(legacy,false)).tickets.length,1);
  assert.equal((await read(legacy,true)).ticketsAvailable,false);
  assert.equal((await read(ticket().slice(0,9),true)).ticketsAvailable,false);
  assert.equal((await read(ticket(),true)).ticketsAvailable,true);
});
