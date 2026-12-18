// Reconcile actual Jetton balances and supply after settlement and claims.
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@contracts/types"
import "helpers"

get fun `test odd principal amounts reconcile the three receiving wallets and total supply`() {
    val env = setup();
    val a = user(env, "receipt-a", 200 * A9);
    val b = user(env, "receipt-b", 200 * A9);
    val c = user(env, "receipt-c", 200 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, a, 1, 100 * A9 + 3333);
    stake(env, b, 1, 100 * A9 + 7777);
    testing.setNow(T0 + EARLY_WINDOW + 1);
    stake(env, c, 1, 100 * A9 + 9999);
    val a0 = balanceOf(env, a);
    val b0 = balanceOf(env, b);
    val c0 = balanceOf(env, c);
    expect(settleRound(env, 1, 3)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(totalSupply(env)).toEqual(SUPPLY - FIRST_MISS_POOL_BURN - 20_000_001_556);
    expect(balanceOf(env, a)).toEqual(a0);
    expect(balanceOf(env, b)).toEqual(b0);
    expect(balanceOf(env, c)).toEqual(c0);
    claim(env, a, 1);
    claim(env, b, 1);
    claim(env, c, 1);
    expect(balanceOf(env, a) - a0).toEqual(95_000_003_166);
    expect(balanceOf(env, b) - b0).toEqual(95_000_007_388);
    expect(balanceOf(env, c) - c0).toEqual(90_000_008_999);
    expect(balanceOf(env, env.rc)).toEqual(RC_FUNDING - FIRST_MISS_POOL_BURN);
    expect(totalSupply(env)).toEqual(SUPPLY - FIRST_MISS_POOL_BURN - 20_000_001_556);
}

get fun `test 7 intervals refund 95 and 900 at the exact six hour cutoff`() {
    val env = setup();
    val a = user(env, "receipt-a", 100 * A9);
    val b = user(env, "receipt-b", 1000 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    testing.setNow(T0 + EARLY_WINDOW - 1);
    stake(env, a, 1, 100 * A9);
    testing.setNow(T0 + EARLY_WINDOW);
    stake(env, b, 1, 1000 * A9);
    expect(round(env, 1).earlyStakeRaw).toEqual((100 * A9) as uint128);
    expect(settleRound(env, 1, 7)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(balanceOf(env, a)).toEqual(0 as coins);
    expect(balanceOf(env, b)).toEqual(0 as coins);
    claim(env, a, 1);
    claim(env, b, 1);
    expect(balanceOf(env, a)).toEqual(95 * A9);
    expect(balanceOf(env, b)).toEqual(900 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY - FIRST_MISS_POOL_BURN - 105 * A9);
    expect(balanceOf(env, env.rc)).toEqual(RC_FUNDING - FIRST_MISS_POOL_BURN);
}

get fun `test 8 intervals match vesting and actual team wallet credits`() {
    val env = setup();
    val a = user(env, "receipt-a", 100 * A9);
    val b = user(env, "receipt-b", 1000 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, a, 1, 100 * A9);
    testing.setNow(T0 + EARLY_WINDOW);
    stake(env, b, 1, 1000 * A9);
    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(round(env, 1).rewardBudgetRaw).toEqual((5500 * A9) as uint128);
    expect(pstate(env).carryRaw).toEqual(2_869_243_326_488_706 as uint128);
    expect(balanceOf(env, env.teamWallet)).toEqual(942_857_142_857 as coins);
    claim(env, a, 1);
    claim(env, b, 1);
    expect(balanceOf(env, a)).toEqual(200 * A9);
    expect(balanceOf(env, b)).toEqual(2000 * A9);
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + VESTING_SECONDS / 2);
    claim(env, a, 1);
    expect(balanceOf(env, a)).toEqual(400 * A9);
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + VESTING_SECONDS);
    claim(env, a, 1);
    claim(env, b, 1);
    expect(balanceOf(env, a)).toEqual(600 * A9);
    expect(balanceOf(env, b)).toEqual(6000 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY);
    expect(balanceOf(env, env.rc)).toEqual(RC_FUNDING - 5500 * A9 - 942_857_142_857);
}

get fun `test 400 A9 budget on stakes of 100 and 200 leaves one raw unit separate from carry`() {
    val env = setup(2435 * 400 * A9, 0);
    val a = user(env, "receipt-a", 100 * A9);
    val b = user(env, "receipt-b", 200 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, a, 1, 100 * A9);
    stake(env, b, 1, 200 * A9);
    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + VESTING_SECONDS);
    claim(env, a, 1);
    claim(env, b, 1);
    expect(balanceOf(env, a)).toEqual(233_333_333_333 as coins);
    expect(balanceOf(env, b)).toEqual(466_666_666_666 as coins);
    expect(pstate(env).carryRaw).toEqual(0 as uint128);
    expect(balanceOf(env, env.rc)).toEqual(2434 * 400 * A9 + 1);
    expect(totalSupply(env)).toEqual(SUPPLY);
}

get fun `test a winning ticket with zero rounded reward returns principal only once`() {
    val env = setup(1, 0, 2434);
    val a = user(env, "no-award-a", 100 * A9);
    val b = user(env, "no-award-b", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, a, 1, 100 * A9);
    stake(env, b, 1, 100 * A9);
    settleRound(env, 1, 8);
    expect(pstate(env).endAt > 0).toEqual(true);
    expect(pstate(env).poolRemainingRaw).toEqual(0 as uint128);
    expect(pstate(env).carryRaw).toEqual(0 as uint128);
    expect(round(env, 1).lockedTotalRaw).toEqual(1 as uint128);
    expect(preview(env, 1, 100 * A9).totalRewardRaw).toEqual(0 as uint128);
    expect(claim(env, a, 1)).toHaveAllSuccessfulTxs();
    expect(claim(env, b, 1)).toHaveAllSuccessfulTxs();
    expect(ticketData(env, a, 1).principalDone).toEqual(true);
    expect(ticketData(env, a, 1).rewardClaimedRaw).toEqual(0 as uint128);
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + VESTING_SECONDS);
    expect(claim(env, a, 1)).toHaveFailedTx<TicketClaimReq>({ to: env.rc, exitCode: Errors.NothingToClaim });
    expect(balanceOf(env, a)).toEqual(100 * A9);
    expect(balanceOf(env, b)).toEqual(100 * A9);
    expect(balanceOf(env, env.rc)).toEqual(1 as coins);
    expect(totalSupply(env)).toEqual(SUPPLY);
}

fun checkCumulative(env: Env, owner: address, elapsed: uint32, expected: uint128) {
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + elapsed);
    val p = preview(env, 1, 100 * A9);
    expect(p.totalRewardRaw).toEqual(133333333333 as uint128);
    expect(p.immediateRaw).toEqual(26666666666 as uint128);
    expect(p.lockedRaw).toEqual(106666666667 as uint128);
    expect(p.immediateRaw + p.unlockedLockedRaw).toEqual(expected);
    expect(claim(env, owner, 1)).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, owner)).toEqual((100 * A9 + expected) as coins);
    expect(ticketData(env, owner, 1).rewardClaimedRaw).toEqual(expected);
    // Preview is cumulative and takes no ticket as input.
    expect(preview(env, 1, 100 * A9).unlockedLockedRaw).toEqual(p.unlockedLockedRaw);
}

get fun `test rounding before linear release reconciles the first second and quarter period`() {
    val env = setup(2435 * 400 * A9, 0);
    val a = user(env, "stages-a", 100 * A9);
    val b = user(env, "stages-b", 200 * A9);
    expect(round(env, 1).lockedTotalRaw).toEqual(0 as uint128);
    openRound(env, P0, 150800);
    expect(round(env, 1).lockedTotalRaw).toEqual(0 as uint128);
    stake(env, a, 1, 100 * A9);
    stake(env, b, 1, 200 * A9);
    settleRound(env, 1, 8);
    expect(round(env, 1).lockedTotalRaw).toEqual((320 * A9) as uint128);
    checkCumulative(env, a, 0, 26666666666);
    checkCumulative(env, a, 1, 26666754849);
    checkCumulative(env, a, 302400, 53333333332);
    checkCumulative(env, a, 604800, 79999999999);
    checkCumulative(env, a, 1209599, 133333245149);
    checkCumulative(env, a, 1209600, 133333333333);
    expect(claim(env, b, 1)).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, env.rc)).toEqual(2434 * 400 * A9 + 1);
    expect(totalSupply(env)).toEqual(SUPPLY);
}

get fun `test round locked total is an aggregate estimate with independent ticket rounding`() {
    val env = setup(2435 * 6, 0);
    val a = user(env, "aggregate-a", 100 * A9);
    val b = user(env, "aggregate-b", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, a, 1, 100 * A9);
    stake(env, b, 1, 100 * A9);
    settleRound(env, 1, 8);
    expect(round(env, 1).lockedTotalRaw).toEqual(5 as uint128);
    expect(preview(env, 1, 100 * A9).lockedRaw).toEqual(3 as uint128);
    claim(env, a, 1);
    claim(env, b, 1);
    expect(balanceOf(env, a)).toEqual(100 * A9);
    expect(balanceOf(env, b)).toEqual(100 * A9);
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + VESTING_SECONDS);
    claim(env, a, 1);
    claim(env, b, 1);
    expect(balanceOf(env, a)).toEqual(100 * A9 + 3);
    expect(balanceOf(env, b)).toEqual(100 * A9 + 3);
    expect(balanceOf(env, env.rc)).toEqual((2434 * 6) as coins);
    expect(totalSupply(env)).toEqual(SUPPLY);
}
