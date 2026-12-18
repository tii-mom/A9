// Model C. One early stake each round, all 100 receipts redeemed after the final vesting period.
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@contracts/types"
import "@tests/helpers"

fun sequence(passesFirst: bool, expectedPrize: coins, expectedCarry: uint128) {
    val env = setup();
    val holder = user(env, "sample", 100_000_000 * A9);
    var id: uint32 = 1;
    var allocated = 0;
    while (id <= 100) {
        expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
        stake(env, holder, id, 1_000_000 * A9);
        val pass = passesFirst ? id <= 50 : id > 50;
        expect(settleRound(env, id, pass ? 8 : 7)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
        val r = round(env, id);
        expect(r.status).toEqual(pass ? STATUS_SUCCEEDED : STATUS_FAILED);
        expect(r.totalStakeRaw).toEqual((1_000_000 * A9) as uint128);
        if (pass) { allocated += r.rewardBudgetRaw; }
        id += 1;
    }
    // Fixed raw-unit checkpoints from research/pools.mjs. Pool burns exclude principal losses.
    val state = pstate(env);
    val schedule = net.runGetMethod<PoolScheduleView>(env.rc, "get_pool_schedule");
    expect(schedule.scheduledSettled).toEqual(100 as uint16);
    expect(schedule.remainingSlots).toEqual(2335 as uint16);
    expect(state.successCount).toEqual(50 as uint32);
    expect(state.endAt).toEqual(0 as uint64);
    expect(state.poolRemainingRaw).toEqual(6_712_525_667_351_129_400 as uint128);
    expect(state.carryRaw).toEqual(expectedCarry);
    expect(state.teamPoolRemainingRaw).toEqual(1_150_718_685_831_622_200 as uint128);
    expect(state.teamCarryRaw).toEqual(0 as uint128);
    expect(state.pendingBurnRaw + state.pendingTeamReleaseRaw).toEqual(0);
    expect(allocated).toEqual(expectedPrize as int);
    val teamReceived = balanceOf(env, env.teamWallet);
    expect(teamReceived).toEqual(24_640_657_084_188_900 as coins);
    val prizeBurn = REWARD_POOL - state.poolRemainingRaw - expectedCarry - expectedPrize;
    val teamBurn = TEAM_POOL - state.teamPoolRemainingRaw - teamReceived;
    expect(prizeBurn).toEqual(140_862_422_997_946_597);
    expect(teamBurn).toEqual(24_640_657_084_188_900);
    expect(totalSupply(env)).toEqual(SUPPLY - prizeBurn - teamBurn - 50 * 50_000 * A9);

    expect(balanceOf(env, holder)).toEqual(0 as coins);
    testing.setNow((round(env, 100).settledAt + VESTING_SECONDS) as uint32);
    id = 1;
    var received = 0;
    while (id <= 100) {
        val pass = passesFirst ? id <= 50 : id > 50;
        val prize = pass ? round(env, id).rewardBudgetRaw : (0 as uint128);
        expect(claim(env, holder, id)).toHaveAllSuccessfulTxs();
        val t = ticketData(env, holder, id);
        expect(t.principalDone).toEqual(true);
        expect(t.pending).toEqual(false);
        expect(t.rewardClaimedRaw).toEqual(prize);
        received += pass ? 1_000_000 * A9 + prize : 950_000 * A9;
        expect(balanceOf(env, holder)).toEqual(received as coins);
        id += 1;
    }
    expect(received).toEqual(97_500_000 * A9 + expectedPrize);
    val rcExpected = state.poolRemainingRaw + state.carryRaw + state.teamPoolRemainingRaw + state.teamCarryRaw;
    expect(balanceOf(env, env.rc)).toEqual(rcExpected as coins);
    expect(totalSupply(env)).toEqual(1_700_000_000 * A9 + received + teamReceived + rcExpected);
}

get fun `test 100 rounds 50 passes before 50 misses then redeem all 100 tickets`() {
    sequence(true, 143_737_166_324_435_300, 2_874_743_326_488_703);
}
get fun `test 100 rounds 50 misses before 50 passes then redeem all 100 tickets`() {
    sequence(false, 146_611_909_650_924_003, 0);
}
