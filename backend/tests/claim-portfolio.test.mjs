import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';

const now = 1_799_000_000;
const passed = { status: 2, settledAt: now, stakeOpenAt: now - 129600, stakeCloseAt: now - 43200,
  totalStakeRaw: '200000000000', rewardBudgetRaw: '400000000000', qualifiedCandles: 8 };
const base = { roundId: 1, ticketAddress: 'ticket-1', pending: false, principalDone: false, immediateClaimed: false,
  exited: false, forfeited: false, earlyAmountRaw: '100000000000', lateAmountRaw: '0',
  amountRaw: '100000000000', lockedClaimedRaw: '0' };

async function portfolio(tickets, round = passed, ticketsAvailable = true) {
  const route = createApiRouter({
    stateStore: {
      getProtocolState: () => ({ currentRoundId: 2, dataAvailable: true }),
      getRound: roundId => ({ roundId, round: roundId === 1 ? round : { ...passed, status: 3, qualifiedCandles: 7 } }),
    },
    userReader: async () => ({ tickets, ticketsAvailable, a9BalanceRaw: null, balanceAvailable: false }),
  });
  const { status, body } = await route({ method: 'GET', pathname: '/api/user/TEST', nowSec: now });
  assert.equal(status, 200);
  return body.data;
}

test('portfolio counts actionable claims only and preserves the pending quote without fabricating its submitted amount', async () => {
  const pending = { ...base, pending: true };
  assert.equal((await portfolio([base])).claimableRaw, '140000000000');
  const single = await portfolio([pending]);
  assert.equal(single.claimableRaw, '0');
  assert.equal(single.lockedRaw, '160000000000');
  assert.equal(single.tickets[0].claimableTotalRaw, '140000000000');
  assert.equal(single.tickets[0].canClaim, false);
  assert.equal(single.tickets[0].actionableClaimRaw, '0');
  assert.equal(single.tickets[0].pendingAmountRaw, null);
  const mixed = await portfolio([pending, { ...base, roundId: 2, ticketAddress: 'ticket-2' }]);
  assert.equal(mixed.claimableRaw, '95000000000');
  assert.equal(mixed.tickets[1].actionableClaimRaw, mixed.claimableRaw);
  assert.equal(mixed.a9BalanceRaw, null);
});

test('principal settlement alone never proves receipt, including a miss or technical abort without rewards', async () => {
  for (const status of [2,3,4]) {
    const [ticket] = (await portfolio([{ ...base, principalDone: true, immediateClaimed: status === 2 }], { ...passed, status })).tickets;
    assert.equal(ticket.actualPrincipalReceivedRaw, null);
    assert.equal(ticket.actualRewardReceivedRaw, status === 2 ? null : '0');
    assert.equal(ticket.settledQuotaTotalRaw, status === 2 ? '40000000000' : '0');
  }
});

test('missing ticket or settlement inputs keep totals unknown, a verified zero budget still allows principal', async () => {
  assert.equal((await portfolio([], passed, false)).claimableRaw, null);
  assert.equal((await portfolio([base], { ...passed, rewardBudgetRaw: '0' })).claimableRaw, base.amountRaw);
  for (const round of [null, ...['totalStakeRaw','rewardBudgetRaw','settledAt'].map(key => ({ ...passed, [key]: null }))]) {
    const result = await portfolio([base], round);
    assert.equal(result.claimableRaw, null);
    assert.equal(result.lockedRaw, null);
    assert.equal(result.tickets[0].canClaim, false);
    assert.equal(result.tickets[0].claimableTotalRaw, null);
    assert.equal(result.tickets[0].lockedRemainingRaw, null);
  }
});

test('an incomplete receipt, split or round never enables a second claim or invents a zero', async () => {
  const paid = { ...base, principalDone:true, immediateClaimed:true, lockedClaimedRaw:'10000000000' };
  const miss = { ...passed, status:3, qualifiedCandles:7 };
  for (const [ticket, round] of [
    [{ ...base, lateAmountRaw:null }, miss], [{ ...base, principalDone:null }, miss],
    [{ ...base, earlyAmountRaw:'90000000000' }, miss], [base, { ...passed, status:null }],
    [{ ...paid, lockedClaimedRaw:null }, { ...passed, settledAt:now - 604800 }],
    [paid, { ...passed, rewardBudgetRaw:null }], [base, { ...miss, settledAt:now + 1 }],
    [{ ...base, amountRaw:'not-an-amount' }, miss],
  ]) {
    const data = await portfolio([ticket], round);
    assert.equal(data.claimableRaw, null);
    assert.equal(data.lockedRaw, null);
    assert.equal(data.tickets[0].canClaim, false);
    assert.equal(data.tickets[0].lockedClaimedRaw, ticket.lockedClaimedRaw);
  }
});

test('unknown current round is not proof of zero open tickets or zero rewards', async () => {
  for (const currentRoundId of [null, 0, 3]) {
    const route = createApiRouter({
      stateStore:{ getProtocolState:() => ({ currentRoundId, dataAvailable:currentRoundId !== null }) },
      userReader:async () => ({ tickets:[], ticketsAvailable:true, balanceAvailable:true,
        a9BalanceRaw:'457', onchainAvailable:true }),
    });
    const { body:{data} } = await route({ method:'GET', pathname:'/api/user/TEST', nowSec:now });
    assert.equal(data.ticketsAvailable,currentRoundId !== null);
    assert.equal(data.onchainAvailable,currentRoundId !== null);
    assert.equal(data.claimableRaw,currentRoundId === null ? null : '0');
    assert.equal(data.lockedRaw,currentRoundId === null ? null : '0');
    assert.equal(data.ticketRange.currentRoundId,currentRoundId);
    assert.equal(data.a9BalanceRaw,'457');
    assert.equal(data.balanceAvailable,true);
  }
});
