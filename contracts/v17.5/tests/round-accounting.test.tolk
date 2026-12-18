// Reconcile supply, per-round reserves and the recipient wallet independently.
import "@acton/emulation/network"
import "@acton/testing/expect"
import "@contracts/types"
import "helpers"

get fun `test first miss burns the full team base and leaves principal available to claim`() {
    val env = setup();
    val alice = user(env, "terms-early", 100 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, alice, 1, 100 * A9);
    expect(settleRound(env, 1, 7)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });

    val ps = pstate(env);
    expect(round(env, 1).status).toEqual(STATUS_FAILED);
    expect(ps.carryRaw).toEqual(1_437_371_663_244_353 as uint128);
    expect(ps.teamPoolRemainingRaw).toEqual(1_199_507_186_858_316_222 as uint128);
    expect(ps.teamCarryRaw).toEqual(0 as uint128);
    expect(totalSupply(env)).toEqual(SUPPLY - FIRST_MISS_POOL_BURN - 5 * A9);
    expect(balanceOf(env, alice)).toEqual(0 as coins);
    expect(claim(env, alice, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 1) });
    expect(balanceOf(env, alice)).toEqual(95 * A9);
}

get fun `test a miss after a pass burns current team base and rounds up half the prior team carry`() {
    val env = setup();
    val alice = user(env, "terms-carry", 201 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, alice, 1, 101 * A9);
    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    val prevCarry = pstate(env).teamCarryRaw;
    expect(prevCarry).toEqual(492_726_570_255_207 as uint128);
    // An odd carry distinguishes ceiling from floor in the burn formula.
    expect(prevCarry % 2).toEqual(1);
    val supply1 = totalSupply(env);

    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val budget = round(env, 2).rewardBudgetRaw;
    stake(env, alice, 2, 100 * A9);
    expect(settleRound(env, 2, 7)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    val ps = pstate(env);
    expect(ps.teamPoolRemainingRaw).toEqual(1_199_014_373_716_632_444 as uint128);
    expect(ps.teamCarryRaw).toEqual(prevCarry / 2);
    val burned = (budget + 1) / 2 + (prevCarry + 1) / 2 + TEAM_ROUND + 5 * A9;
    expect(totalSupply(env)).toEqual(supply1 - burned);
}
