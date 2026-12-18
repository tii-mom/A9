// Model C, two early stakes per real emulator round. No card supply or demand assumed.
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@contracts/types"
import "@tests/helpers"

const LAST_MIXED_ROUND: uint32 = 2435;
const SMALL_PRIZE: uint128 = 431_168_382_135;

fun checkSmallReceipt(env: Env, small: address, id: uint32, payment: coins, claimed: uint128) {
    val before = balanceOf(env, small);
    val result = claim(env, small, id);
    expect(balanceOf(env, small) - before).toEqual(payment as int);
    expect(result).toHaveAllSuccessfulTxs();
    val ticket = ticketData(env, small, id);
    expect(ticket.principalDone).toEqual(true);
    expect(ticket.pending).toEqual(false);
    expect(ticket.rewardClaimedRaw).toEqual(claimed);
}

get fun `test 2435 alternating rounds settle both pools and keep earlier tickets payable`() {
    val env = setup();
    val small = user(env, "small", LAST_MIXED_ROUND * 100 * A9);
    // Reuse the large holder's principal and vested rewards. Never prefund 2.435 billion A9.
    val large = user(env, "large", 1_000_000 * A9);
    var largeBalance = 1_000_000 * A9;
    var allocated = 0;
    var dust = 0;
    var id: uint32 = 1;
    while (id <= LAST_MIXED_ROUND) {
        expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
        stake(env, small, id, 100 * A9);
        stake(env, large, id, 1_000_000 * A9);
        val pass = id % 2 == 1;
        expect(settleRound(env, id, pass ? 8 : 7)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
        val r = round(env, id);
        expect(r.status).toEqual(pass ? STATUS_SUCCEEDED : STATUS_FAILED);
        expect(r.totalStakeRaw).toEqual((1_000_100 * A9) as uint128);
        expect(pstate(env).endAt > 0).toEqual(id == LAST_MIXED_ROUND);
        // Two independent floors, with 1 : 10000 shares. Only the first fifth is payable now.
        if (pass) {
            val smallReward = r.rewardBudgetRaw / 10_001;
            val largeReward = r.rewardBudgetRaw * 10_000 / 10_001;
            expect(smallReward).toEqual(id == 1 ? 287_445_588_090 : SMALL_PRIZE as int);
            allocated += r.rewardBudgetRaw;
            dust += r.rewardBudgetRaw - smallReward - largeReward;
            largeBalance += largeReward / 5;
        } else {
            largeBalance -= 50_000 * A9;
        }
        expect(claim(env, large, id)).toHaveAllSuccessfulTxs();
        expect(balanceOf(env, large)).toEqual(largeBalance as coins);
        if (id == 309 || id == LAST_MIXED_ROUND) {
            val due = preview(env, id, 100 * A9);
            expect(r.rewardBudgetRaw).toEqual((id == 309 ? 4_312_114_989_733_059 : 4_312_114_989_733_060) as uint128);
            expect(due.totalRewardRaw).toEqual(SMALL_PRIZE);
            expect(due.immediateRaw).toEqual(86_233_676_427 as uint128);
            checkSmallReceipt(env, small, id, 100 * A9 + 86_233_676_427, 86_233_676_427);
        }
        id += 1;
    }
    val state = pstate(env);
    val schedule = net.runGetMethod<PoolScheduleView>(env.rc, "get_pool_schedule");
    expect(schedule.scheduledRounds).toEqual(2435 as uint16);
    expect(schedule.scheduledSettled).toEqual(2435 as uint16);
    expect(schedule.remainingSlots).toEqual(0 as uint16);
    expect(schedule.roundActive).toEqual(false);
    expect(schedule.carryOnly).toEqual(false);
    expect(state.successCount).toEqual(1218 as uint32);
    expect(state.endAt).toEqual(round(env, LAST_MIXED_ROUND).settledAt);
    expect(state.poolRemainingRaw + state.carryRaw).toEqual(0);
    expect(state.teamPoolRemainingRaw + state.teamCarryRaw).toEqual(0);
    expect(state.pendingBurnRaw + state.pendingTeamReleaseRaw).toEqual(0);
    expect(allocated).toEqual(5_250_718_685_831_621_954);
    expect(dust).toEqual(1218);
    expect(balanceOf(env, env.teamWallet)).toEqual(600_246_406_570_841_889 as coins);
    // User pool, team pool, and 1217 early-principal losses account for all burns.
    val burned = 1_749_281_314_168_378_046 + 599_753_593_429_158_111 + 1217 * 50_005 * A9;
    expect(totalSupply(env)).toEqual(SUPPLY - burned);
    expect(openRound(env, P0, 150800)).toHaveFailedTx<OpenRound>({ to: env.rc, exitCode: Errors.ProtocolEnded });

    // A closed pool does not cancel either an untouched ticket or an unpaid vested balance.
    expect(preview(env, 1, 100 * A9).totalRewardRaw).toEqual(287_445_588_090 as uint128);
    checkSmallReceipt(env, small, 1, 100 * A9 + 287_445_588_090, 287_445_588_090);
    checkSmallReceipt(env, small, 309, 344_934_705_708, SMALL_PRIZE);
    testing.setNow((state.endAt + VESTING_SECONDS) as uint32);
    checkSmallReceipt(env, small, LAST_MIXED_ROUND, 344_934_705_708, SMALL_PRIZE);
    val userBalances = balanceOf(env, large) + balanceOf(env, small);
    val custody = balanceOf(env, env.rc) + balanceOf(env, env.teamWallet) + balanceOf(env, env.treasury);
    expect(totalSupply(env)).toEqual((custody + userBalances) as coins);
}
