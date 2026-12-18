// Same full initial funding, opposite outcomes. Keep all claims outstanding.
import "@acton/emulation/network"
import "@acton/testing/expect"
import "@contracts/types"
import "@tests/helpers"

fun runTail(pass: bool, count: uint32) {
    val env = setup();
    val holder = user(env, "tail-holder", count * 100 * A9);
    var n: uint32 = 1;
    while (n <= count) {
        expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
        stake(env, holder, n, 100 * A9);
        expect(settleRound(env, n, pass ? 8 : 7)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
        expect(round(env, n).totalStakeRaw).toEqual((100 * A9) as uint128);
        if (n == 2435) {
            val atEnd = net.runGetMethod<PoolScheduleView>(env.rc, "get_pool_schedule");
            expect(atEnd.carryOnly).toEqual(true);
            expect(atEnd.remainingSlots).toEqual(0 as uint16);
            val state = pstate(env);
            expect(state.endAt).toEqual(0 as uint64);
            expect(state.poolRemainingRaw + state.teamPoolRemainingRaw).toEqual(0);
            expect(state.carryRaw).toEqual((pass ? 6_998_782_500_000_000_000 : 2_874_743_326_488_706) as uint128);
            expect(state.teamCarryRaw).toEqual((pass ? 1_199_791_285_714_286_410 : 0) as uint128);
        }
        if (n == 2486) {
            expect(pstate(env).carryRaw).toEqual(1 as uint128);
        }
        n += 1;
    }
    val progress = net.runGetMethod<PoolScheduleView>(env.rc, "get_pool_schedule");
    expect(progress.scheduledSettled).toEqual(2435 as uint16);
    expect(progress.carryOnly).toEqual(pass);
    if (pass) {
        expect(totalSupply(env)).toEqual(SUPPLY);
        expect(balanceOf(env, env.teamWallet)).toEqual(208_799_999_999_304 as coins);
        expect(round(env, 2436).rewardBudgetRaw).toEqual((500 * A9) as uint128);
        expect(pstate(env).carryRaw).toEqual((6_998_782_000 * A9) as uint128);
    } else {
        expect(pstate(env).endAt).toEqual(round(env, 2487).settledAt);
        expect(pstate(env).carryRaw).toEqual(0 as uint128);
        expect(totalSupply(env)).toEqual(SUPPLY - RC_FUNDING - 2487 * 5 * A9);
        expect(balanceOf(env, env.rc)).toEqual(2487 * 95 * A9);
        expect(claim(env, holder, 1)).toHaveAllSuccessfulTxs();
        expect(balanceOf(env, holder)).toEqual(95 * A9);
    }
}

get fun `test 2436 low participation wins leave only carry and continue distributing`() {
    runTail(true, 2436);
}

get fun `test 2487 misses clear the final unit and keep the first principal refundable`() {
    runTail(false, 2487);
}
