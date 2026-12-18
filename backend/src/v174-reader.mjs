// Local C fixtures only (4450b61). runGetter echoes the requested identity and
// arguments with a TonCenter v2 exit_code and stack. A fixture pin is not a block proof.
import { cellFromBits, serializeBoc } from './ton-cell.mjs';
import { decodeTicket, quoteTicket } from './v174-ticket.mjs';
import { decodePoolViews, validStakeTranche } from './v174-pool.mjs';

const RC_CODE = '76ca722edee8cfbb4107d42853345de9330352b0deab6d672694c0ead5ccebae';
const TICKET_CODE = '1ee238d2a4285bd144587705e6fafffbdd42596b9b53c6c6b865700271ddf627';
const ROUND_BITS = [8, 128, 128, 64, 64, 64, 128, 128, 128, 8, 256, 16, 32, 32, 128, 32];
const positiveUint32 = n => Number.isInteger(n) && n > 0 && n <= 0xffffffff;
const rawAddress = s => typeof s === 'string' && /^0:[0-9a-f]{64}$/.test(s);
const addressBits = s => '10000000000' + BigInt('0x' + s.slice(2)).toString(2).padStart(256, '0');
const addressBoc = s => serializeBoc(cellFromBits(addressBits(s)));
const numberArg = n => ['num', String(n)];

function check(valid, field) {
  if (!valid) throw Error('Invalid local v17.4 ' + field);
}

async function deriveTicket({ rc, owner, roundId }) {
  // Initial TicketStorage has 953 bits. The frozen code ref contributes just
  // its verified root hash and depth to the level-zero StateInit hash.
  const data = cellFromBits(addressBits(rc) + addressBits(owner) + roundId.toString(2).padStart(32, '0')
    + '0'.repeat(128 + 128 + 1 + 128 + 2));
  const code = {
    depth: () => 6,
    hash: () => Uint8Array.from(TICKET_CODE.match(/../g), byte => parseInt(byte, 16)),
  };
  return '0:' + await cellFromBits('00110', [code, data]).hashHex();
}

// Numeric widths are unsigned. A bool is a TVM integer 0 or -1. An address
// must match its complete expected single-cell fixture BoC including padding.
function stackItem(item, type) {
  check(Array.isArray(item) && item.length === 2, 'stack item');
  const [kind, raw] = item;
  if (typeof type === 'object') {
    check((kind === 'cell' || kind === 'slice') && raw?.bytes === type.boc, 'address');
    return type.address;
  }
  check(kind === 'num' && typeof raw === 'string', 'number');
  if (type === 'bool' && (raw === '-1' || raw === '-0x1')) return true;
  check(/^(?:0x[0-9a-f]{1,64}|0|[1-9]\d{0,77})$/i.test(raw), 'integer');
  const n = BigInt(raw);
  if (type === 'bool') {
    check(n === 0n, 'boolean');
    return false;
  }
  check(n < (1n << BigInt(type)), 'uint' + type);
  return n;
}

function localReader(pin, runGetter) {
  const { version, network, block, now, rc, rcCodeHash } = pin;
  check(version === '17.4' && network === 'local' && rawAddress(rc) && rcCodeHash === RC_CODE, 'controller');
  check(typeof block === 'string' && /^[0-9a-f]{64}$/.test(block) && positiveUint32(now), 'block');
  return async (method, types, args = []) => {
    const ticket = method === 'get_ticket_data';
    const address = ticket ? pin.ticketAddress : rc;
    const codeHash = ticket ? TICKET_CODE : RC_CODE;
    const identity = { version, network, block, now, address, codeHash, method };
    const result = await runGetter({ ...identity, args: args.map(pair => [...pair]) });
    check(result?.exit_code === 0 && !result.error && result.ok !== false &&
      Object.entries(identity).every(([key, value]) => result[key] === value), 'source');
    check(Array.isArray(result.args) && result.args.length === args.length &&
      args.every(([kind, raw], i) => Array.isArray(result.args[i]) && result.args[i].length === 2 &&
        result.args[i][0] === kind && result.args[i][1] === raw), 'arguments');
    check(Array.isArray(result.stack) && result.stack.length === types.length, method);
    return types.map((type, i) => stackItem(result.stack[i], type));
  };
}

// The trusted caller selects the fixture. Never infer a profile from a response.
const REGULAR = {stake:86400n, early:21600n, observation:43200n, abort:604800n, vest:1209600n};
const FAST = {stake:120n, early:30n, observation:60n, abort:120n, vest:600n};
function settledRound(values, ticket, now, timing) {
  const [status, target, twap, open, close, settledAt, total, early, budget, qualified, candleHash,
    immediateBps, unlockSeconds, earlyWindow, lockedTotal, stakeCount] = values;
  const passed = status === 2n, aborted = status === 4n;
  check(passed || status === 3n || aborted, 'settlement');
  const base = ticket.roundId === 1 && twap === 0n ? 116000n : twap;
  check(base > 0n && target >= base * 13n / 10n && target <= base * 2n, 'target');
  check(open > 0n && close === open + timing.stake && settledAt >= open && settledAt <= now &&
    earlyWindow === timing.early && unlockSeconds === timing.vest, 'timing');
  if (aborted) {
    check(qualified === 0n && candleHash === 0n &&
      (total === 0n || settledAt < close || settledAt >= close + timing.observation + timing.abort), 'abort');
  } else {
    check(settledAt >= close + timing.observation && qualified <= 12n && passed === (qualified >= 8n), 'outcome');
  }
  check(early >= ticket.earlyAmountRaw && total - early >= ticket.lateAmountRaw &&
    [ticket.earlyAmountRaw, ticket.lateAmountRaw, early - ticket.earlyAmountRaw,
      total - early - ticket.lateAmountRaw].every(validStakeTranche) &&
    (settledAt >= open + earlyWindow || early === total) &&
    (total === 0n || stakeCount > 0n), 'stakes');
  check((budget > 0n) === (aborted || total > 0n) && budget <= 7_000_000_000_000_000_000n, 'budget');
  check(immediateBps === (passed && total > 0n ? 2000n : 0n) &&
    lockedTotal === (passed ? budget - budget / 5n : 0n), 'reward split');
  // Misses and aborts retain the original budget. Only a win allocates it.
  return { roundId: ticket.roundId, passed, aborted, settledAt, unlockSeconds,
    totalStakedRaw: total, rewardRaw: passed ? budget : 0n };
}

function serializable(view) {
  return Object.fromEntries(Object.entries(view).map(([key, value]) =>
    [key, typeof value === 'bigint' ? String(value) : value]));
}

export const readV174Ticket = (input, runGetter) => readTicket(input, runGetter, REGULAR);
export const readV174FastTicket = (input, runGetter) => readTicket(input, runGetter, FAST);

async function readTicket(input, runGetter, timing) {
  const pin = { ...input };
  const { rc, owner, roundId, now, ticketAddress, ticketCodeHash } = pin;
  try {
    const get = localReader(pin, runGetter);
    check(rawAddress(owner) && owner !== rc && positiveUint32(roundId) && ticketCodeHash === TICKET_CODE &&
      ticketAddress === await deriveTicket(pin), 'ticket binding');
    const ownerBoc = await addressBoc(owner);
    await get('get_ticket_address', [{ address: ticketAddress, boc: await addressBoc(ticketAddress) }],
      [['tvm.Slice', ownerBoc], numberArg(roundId)]);
    const ticket = await get('get_ticket_data', [
      { address: rc, boc: await addressBoc(rc) }, { address: owner, boc: ownerBoc },
      32, 128, 128, 128, 'bool', 128, 'bool', 'bool',
    ]);
    const decoded = decodeTicket(ticket);
    check(decoded.roundId === roundId, 'round');
    const round = settledRound(await get('get_round', ROUND_BITS, [numberArg(roundId)]), decoded, now, timing);
    const preview = await get('get_reward_preview', [128, 128, 128, 128],
      [numberArg(roundId), numberArg(decoded.amountRaw)]);
    const quote = quoteTicket({ ticket, preview, round, now });
    // A claim confirmation alone cannot establish wallet credit.
    return { roundId, state: quote.pending ? 'pending' : 'ready', ...serializable(quote), receivedRaw: null };
  } catch {
    return { roundId: positiveUint32(roundId) ? roundId : null, state: 'unknown', principalRaw: null,
      rewardRaw: null, rewardClaimedRaw: null, claimableRaw: null, receivedRaw: null };
  }
}

export async function readV174Pool(input, runGetter) {
  try {
    const pin = { ...input };
    const get = localReader(pin, runGetter);
    const schedule = await get('get_pool_schedule', [16, 16, 16, 'bool', 'bool']);
    const budget = await get('get_reward_pool_budget', [128, 128, 128, 128]);
    const protocol = await get('get_protocol_state', [32, 32, 128, 128, 128, 128, 64, 64, 128, 128]);
    const pool = decodePoolViews({ schedule, budget, protocol });
    check(pool.lastSuccessAt <= pin.now && pool.endAt <= pin.now, 'pool time');
    return { state: 'ready', ...serializable(pool) };
  } catch {
    return { state: 'unknown' };
  }
}

// Local C only. The caller supplies one trusted snapshot and the list of known
// settled ticket addresses. Totals cover that page only, never a wallet balance.
// Keep separate from legacy fetchUserPortfolio and its 9/12-field accounting.
export async function readV174TicketPage(input, runGetter) {
  try {
    const { version, network, block, now, rc, rcCodeHash, ticketCodeHash, owner, profile, ticketRefs } = input;
    const pin = { version, network, block, now, rc, rcCodeHash, ticketCodeHash, owner };
    const read = profile === 'regular' ? readV174Ticket : profile === 'fast' ? readV174FastTicket : null;
    // Match the existing 10-round page bound. Copy all references before the first await.
    check(read && Array.isArray(ticketRefs) && ticketRefs.length > 0 && ticketRefs.length <= 10, 'page');
    const ids = new Set(), addresses = new Set();
    const selection = Array.from(ticketRefs, ref => {
      const { roundId, ticketAddress } = ref;
      check(Object.keys(ref).length === 2 && Object.hasOwn(ref, 'roundId') && Object.hasOwn(ref, 'ticketAddress') &&
        positiveUint32(roundId) && rawAddress(ticketAddress) && !ids.has(roundId) && !addresses.has(ticketAddress), 'selection');
      ids.add(roundId);
      addresses.add(ticketAddress);
      return { ...pin, roundId, ticketAddress };
    });

    let claimable = 0n, locked = 0n, pending = false;
    const tickets = [];
    for (const item of selection) {
      const quote = await read(item, runGetter);
      check(quote.state === 'ready' || quote.state === 'pending', 'page ticket');
      if (quote.state === 'pending') pending = true;
      else claimable += BigInt(quote.claimableRaw);
      locked += BigInt(quote.lockedRaw) - BigInt(quote.unlockedLockedRaw);
      tickets.push({ ...quote, ticketAddress: item.ticketAddress });
    }
    return { ...pin, profile, state: pending ? 'pending' : 'ready', tickets,
      claimableRaw: String(claimable), lockedRaw: String(locked), receivedRaw: null };
  } catch {
    // A missing or inconsistent ticket must not masquerade as a zero or partial total.
    return { state: 'unknown', tickets: null, claimableRaw: null, lockedRaw: null, receivedRaw: null };
  }
}
