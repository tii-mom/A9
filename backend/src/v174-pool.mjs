// Offline C candidate only, 4450b61. Caller pins all three getter tuples to
// one local block, controller and code version. No account or network access.
const SLOTS = 2435;
const REWARD_LIMIT = 7_000_000_000_000_000_000n;
const TEAM_LIMIT = 1_200_000_000_000_000_000n;
const SUPPLY = 10_000_000_000_000_000_000n;
// The regular 4450b61 Acton profile accepts each deposit from 100 A9.
export const validStakeTranche = n => n === 0n || n >= 100_000_000_000n;

function check(ok, field) {
  if (!ok) throw Error('Invalid v17.4 pool ' + field);
}

function uint(value, width = 128) {
  check(typeof value === 'bigint' || Number.isSafeInteger(value) ||
    (typeof value === 'string' && /^(0|[1-9]\d{0,38})$/.test(value)), 'integer');
  const n = BigInt(value);
  check(n >= 0n && n < (1n << BigInt(width)), 'uint' + width);
  return n;
}

function flag(value) {
  if ([true, -1, -1n, '-1'].includes(value)) return true;
  if ([false, 0, 0n, '0'].includes(value)) return false;
  throw Error('Invalid v17.4 pool flag');
}

const slice = (balance, left) => left ? balance / BigInt(left) : 0n;

export function decodePoolViews({ schedule, budget, protocol }) {
  check(Array.isArray(schedule) && schedule.length === 5, 'get_pool_schedule');
  check(Array.isArray(budget) && budget.length === 4, 'get_reward_pool_budget');
  check(Array.isArray(protocol) && protocol.length === 10, 'get_protocol_state');
  const [scheduledRounds, scheduledSettled, remainingSlots] = [0, 1, 2].map(i => Number(uint(schedule[i], 16)));
  const roundActive = flag(schedule[3]), carryOnly = flag(schedule[4]);
  const [rewardFundedRaw, teamFundedRaw, baseRaw, budgetCarryRaw] = Array.from(budget, v => uint(v));
  const currentRoundId = Number(uint(protocol[0], 32)), successCount = Number(uint(protocol[1], 32));
  const [poolRemainingRaw, carryRaw, teamPoolRemainingRaw, teamCarryRaw] =
    [2, 3, 4, 5].map(i => uint(protocol[i]));
  const lastSuccessAt = uint(protocol[6], 64), endAt = uint(protocol[7], 64);
  const pendingTeamReleaseRaw = uint(protocol[8]), pendingBurnRaw = uint(protocol[9]);
  const completed = currentRoundId - Number(roundActive);
  const ended = endAt > 0n;
  check(scheduledRounds === SLOTS && scheduledSettled + remainingSlots === SLOTS &&
    scheduledSettled <= completed && successCount <= (remainingSlots ? scheduledSettled : completed), 'progress');
  check((successCount > 0) === (lastSuccessAt > 0n) && (!ended || lastSuccessAt <= endAt), 'success time');
  check(carryOnly === (!remainingSlots && !ended) && (!ended || (!roundActive && !remainingSlots)), 'end flags');
  check(rewardFundedRaw <= REWARD_LIMIT && teamFundedRaw <= TEAM_LIMIT &&
    teamPoolRemainingRaw + teamCarryRaw + pendingTeamReleaseRaw <= teamFundedRaw &&
    pendingBurnRaw <= SUPPLY, 'limits');
  // Only the user pool is reserved at open. Reconstruct its balance at the
  // preceding boundary to check the divisor, including the final remainder.
  const before = poolRemainingRaw + (roundActive ? baseRaw : 0n);
  check(before + budgetCarryRaw + teamPoolRemainingRaw + teamCarryRaw +
    pendingTeamReleaseRaw + pendingBurnRaw <= SUPPLY, 'combined reserves');
  check(before + budgetCarryRaw <= rewardFundedRaw && baseRaw === slice(before, remainingSlots), 'reservation');
  check(roundActive ? carryRaw === 0n && baseRaw + budgetCarryRaw > 0n : carryRaw === budgetCarryRaw, 'carry');
  // Starting from an empty deployment, every consumed slot needed at least
  // one unit. New funding cannot reduce the minimum still held for later slots.
  check(!scheduledSettled || (before >= BigInt(remainingSlots) &&
    rewardFundedRaw >= before + budgetCarryRaw + BigInt(scheduledSettled)), 'funding progress');
  if (!scheduledSettled) {
    check(before === rewardFundedRaw && teamPoolRemainingRaw === teamFundedRaw &&
      budgetCarryRaw + teamCarryRaw === 0n, 'initial funds');
  }
  if (!remainingSlots) {
    check(before + teamPoolRemainingRaw === 0n && ended === (budgetCarryRaw === 0n) &&
      (!ended || teamCarryRaw === 0n), 'terminal balance');
  }
  return { scheduledRounds, scheduledSettled, remainingSlots, roundActive, carryOnly,
    rewardFundedRaw, teamFundedRaw, baseRaw, budgetCarryRaw, teamBaseRaw: slice(teamPoolRemainingRaw, remainingSlots),
    currentRoundId, successCount, poolRemainingRaw, carryRaw, teamPoolRemainingRaw, teamCarryRaw,
    lastSuccessAt, endAt, pendingTeamReleaseRaw, pendingBurnRaw };
}

function splitTickets(tickets, miss, allocated) {
  const refund = (early, late) => miss ? early * 19n / 20n + late * 9n / 10n : early + late;
  let early = 0n, late = 0n;
  for (const t of tickets) {
    early += t.early;
    late += t.late;
  }
  const total = early + late, principal = refund(early, late);
  let principalDustRaw = principal, rewardDustRaw = allocated;
  const shares = tickets.map(t => {
    const principalRaw = refund(t.early, t.late);
    const rewardRaw = allocated * (t.early + t.late) / total;
    const immediateRaw = rewardRaw / 5n;
    principalDustRaw -= principalRaw;
    rewardDustRaw -= rewardRaw;
    return { principalRaw, rewardRaw, immediateRaw, lockedRaw: rewardRaw - immediateRaw };
  });
  return { shares, principalBurnRaw: total - principal, principalDustRaw, rewardDustRaw };
}

// Replay successful funding and settlement accounting. The balances below
// include the reservation until settlement. views() projects contract storage.
// A rejection changes no pools. Refunds and wallet credits need separate evidence.
export class PoolLedger {
  #user = { funded: 0n, remaining: 0n, carry: 0n };
  #team = { funded: 0n, remaining: 0n, carry: 0n };
  #left = SLOTS;
  #round = 0;
  #wins = 0;
  #lastWin = 0;
  #ended = 0;
  #opened = 0;
  #lastClose = 0;
  #timing = { early:21600, stake:86400, settle:129600, timeout:604800 };

  // Only selected by the separate local fast-round rehearsal.
  static fastFixture() {
    const ledger = new PoolLedger();
    ledger.#timing = { early:30, stake:120, settle:180, timeout:120 };
    return ledger;
  }

  views() {
    const u = this.#user, t = this.#team, active = this.#opened > 0;
    const base = slice(u.remaining, this.#left);
    return decodePoolViews({
      schedule: [SLOTS, SLOTS - this.#left, this.#left, active, this.#left === 0 && !this.#ended],
      budget: [u.funded, t.funded, base, u.carry],
      protocol: [this.#round, this.#wins, active ? u.remaining - base : u.remaining, active ? 0n : u.carry,
        t.remaining, t.carry, this.#lastWin, this.#ended, 0n, 0n],
    });
  }

  // Cross-check against the replayed history as well as the tuple shapes.
  // A plausible carry by itself cannot prove which round produced it.
  verify(getters) {
    const observed = decodePoolViews(getters);
    for (const [field, value] of Object.entries(this.views())) check(observed[field] === value, field);
    return observed;
  }

  fund(rewardRaw, teamRaw) {
    const reward = uint(rewardRaw), team = uint(teamRaw);
    check(!this.#opened && this.#left > 0 && reward + team > 0n &&
      this.#user.funded + reward <= REWARD_LIMIT && this.#team.funded + team <= TEAM_LIMIT, 'deposit');
    this.#user.funded += reward;
    this.#user.remaining += reward;
    this.#team.funded += team;
    this.#team.remaining += team;
  }

  open(at) {
    check(!this.#ended && this.#round < 0xffffffff, '204 ended');
    check(!this.#opened && Number.isSafeInteger(at) && at > 0 && at <= 0xffffffff && at >= this.#lastClose, 'open time');
    check(slice(this.#user.remaining, this.#left) + this.#user.carry > 0n, '205 budget not ready');
    this.#opened = at;
    return ++this.#round;
  }

  // Each pair is an already-booked ticket [earlyRaw, lateRaw]. The exercise
  // uses the selected timing profile and an explicit abort marker.
  settle({ roundId, at, candles, tickets }) {
    check(this.#opened && roundId === this.#round, 'active round');
    const aborted = candles === 'abort', elapsed = at - this.#opened, timing = this.#timing;
    check(Array.isArray(tickets) && (aborted || (Number.isInteger(candles) && candles >= 0 && candles <= 12)), 'outcome');
    check(Number.isSafeInteger(at) && at <= 0xffffffff && elapsed >= 0 && (aborted
      ? !tickets.length || elapsed < timing.stake || elapsed >= timing.settle + timing.timeout : elapsed >= timing.settle), 'settlement time');
    let total = 0n;
    const stakes = Array.from(tickets, pair => {
      check(Array.isArray(pair) && pair.length === 2, 'ticket');
      const early = uint(pair[0]), late = uint(pair[1]);
      check(early + late > 0n, 'empty ticket');
      check(validStakeTranche(early) && validStakeTranche(late), 'minimum stake');
      check(elapsed >= timing.early || late === 0n, 'late stake before cutoff');
      total += early + late;
      return { early, late };
    });
    check(total <= SUPPLY, 'stake');
    const u = this.#user, t = this.#team;
    const normal = !aborted && total > 0n, win = normal && candles >= 8;
    const userBase = slice(u.remaining, this.#left), teamBase = slice(t.remaining, this.#left);
    const budget = userBase + u.carry;
    let allocatedRaw = 0n, teamReleasedRaw = 0n, rewardBurnRaw = 0n, teamBurnRaw = 0n;
    if (normal) {
      u.remaining -= userBase;
      t.remaining -= teamBase;
      this.#left = Math.max(0, this.#left - 1);
      if (win) {
        ++this.#wins;
        this.#lastWin = at;
        allocatedRaw = budget < 5n * total ? budget : 5n * total;
        u.carry = budget - allocatedRaw;
        teamReleasedRaw = (teamBase + t.carry) * allocatedRaw / budget;
        t.carry += teamBase - teamReleasedRaw;
      } else {
        u.carry = budget / 2n;
        rewardBurnRaw = budget - u.carry;
        const retained = u.carry + u.remaining === 0n ? 0n : t.carry / 2n;
        teamBurnRaw = teamBase + t.carry - retained;
        t.carry = retained;
      }
      if (u.remaining + u.carry === 0n) this.#ended = at;
    }
    this.#lastClose = at;
    this.#opened = 0;
    // get_round preserves the reserved budget on misses and aborts. It
    // clears it on an empty normal settlement and caps it on a win.
    const rewardBudgetRaw = aborted || (normal && !win) ? budget : allocatedRaw;
    return { roundId, rewardBudgetRaw, allocatedRaw, teamReleasedRaw, rewardBurnRaw, teamBurnRaw,
      ...splitTickets(stakes, normal && !win, allocatedRaw) };
  }
}
