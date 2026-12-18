import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

fun checkSchedule(env: Env, settled: uint16, active: bool, carryOnly: bool, base: uint128, carry: uint128) {
    val progress = net.runGetMethod<PoolScheduleView>(env.rc, "get_pool_schedule");
    expect(progress.scheduledRounds).toEqual(2435 as uint16);
    expect(progress.scheduledSettled).toEqual(settled);
    expect(progress.remainingSlots).toEqual((2435 - settled) as uint16);
    expect(progress.roundActive).toEqual(active);
    expect(progress.carryOnly).toEqual(carryOnly);
    val (_, _, actualBase, actualCarry) = net.runGetMethod<(uint128, uint128, uint128, uint128)>(env.rc, "get_reward_pool_budget");
    expect(actualBase).toEqual(base);
    expect(actualCarry).toEqual(carry);
}

fun fundBoth(env: Env): SendResultList {
    return transfer(env.treasury, env.treasuryWallet, env.rc, 105 * A9, ton("0.15"),
        topUpPayload(100 * A9, 5 * A9), ton("0.4"));
}

fun expectFundingReturned(env: Env) {
    val before = rcStorage(env);
    val beforeAux = before.aux.load();
    val treasury = balanceOf(env, env.treasury);
    val rc = balanceOf(env, env.rc);
    val currentRound = before.currentRoundId;
    val roundBefore = before.rounds.get(currentRound).loadValue();
    val txs = fundBoth(env);
    expect(txs).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, env.treasury)).toEqual(treasury);
    expect(balanceOf(env, env.rc)).toEqual(rc);
    val after = rcStorage(env);
    val afterAux = after.aux.load();
    // An invalid top-up during an active/finished round is now refunded through
    // the tracked user payout path: only nextPayoutId advances; all pool, round
    // and governance state stays identical and the refund receipt clears in-flight.
    expect(after.poolRemainingRaw).toEqual(before.poolRemainingRaw);
    expect(after.carryRaw).toEqual(before.carryRaw);
    expect(after.teamPoolRemainingRaw).toEqual(before.teamPoolRemainingRaw);
    expect(after.teamCarryRaw).toEqual(before.teamCarryRaw);
    expect(after.currentRoundId).toEqual(currentRound);
    expect(after.successCount).toEqual(before.successCount);
    expect(after.scheduledSettled).toEqual(before.scheduledSettled);
    expect(after.lastSuccessAt).toEqual(before.lastSuccessAt);
    expect(after.endAt).toEqual(before.endAt);
    expect(after.pendingTeamReleaseRaw).toEqual(before.pendingTeamReleaseRaw);
    expect(after.pendingBurnRaw).toEqual(before.pendingBurnRaw);
    expect(after.config.hash()).toEqual(before.config.hash());
    expect(after.rounds.get(currentRound).loadValue().toCell().hash()).toEqual(roundBefore.toCell().hash());
    expect(afterAux.nextPayoutId).toEqual(beforeAux.nextPayoutId + 1);
    expect(afterAux.inFlightPayouts.isEmpty()).toEqual(true);
    expect(afterAux.failedPayouts.isEmpty()).toEqual(true);
    expect(afterAux.pendingTicketConfirms.isEmpty()).toEqual(true);
    expect(afterAux.rewardFundedRaw).toEqual(beforeAux.rewardFundedRaw);
    expect(afterAux.teamFundedRaw).toEqual(beforeAux.teamFundedRaw);
    expect(afterAux.treasury).toEqual(beforeAux.treasury);
    val refund = txs.findExternalOutMessage<EvDepositRefunded>({ from: env.rc });
    expect(refund != null).toEqual(true);
    val refundBody = refund!.loadBody();
    expect(refundBody.recipient).toEqual(env.treasury);
    expect(refundBody.amountRaw).toEqual((105 * A9) as uint128);
    expect(txs).toHaveSuccessfulTx<A9TransferReceipt>({
        from: env.treasuryWallet, to: env.rc,
        body: A9TransferReceipt {
            queryId: USER_PAYOUT_QID_PREFIX | ((beforeAux.nextPayoutId + 1) as uint64),
            jettonAmount: 105 * A9,
            senderWallet: env.rcWallet,
        }.toCell(),
    });
}

get fun `test a batch between rounds is split over the remaining slots and active funding is returned`() {
    val env = setup(100 * A9, 5 * A9);
    val owner = user(env, "batch", 200 * A9);
    checkSchedule(env, 0, false, false, 41067761, 0);
    openRound(env, P0, 150800);
    expectFundingReturned(env);
    checkSchedule(env, 0, true, false, 41067761, 0);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 7);
    expect(fundBoth(env)).toHaveAllSuccessfulTxs();
    checkSchedule(env, 1, false, false, 82152396, 20533880);
    val teamBefore = pstate(env).teamPoolRemainingRaw;
    openRound(env, P0, 150800);
    checkSchedule(env, 1, true, false, 82152396, 20533880);
    stake(env, owner, 2, 100 * A9);
    settleRound(env, 2, 8);
    expect(round(env, 2).rewardBudgetRaw).toEqual(102686276 as uint128);
    expect(teamBefore - pstate(env).teamPoolRemainingRaw).toEqual(4107619);
    expect(balanceOf(env, env.teamWallet)).toEqual(4107619 as coins);
}

get fun `test an empty round and an abort preserve the final slot and the last division remainder`() {
    val env = setup(21, 15, 2433);
    val owner = user(env, "end", 300 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 7);
    checkSchedule(env, 2434, false, false, 11, 5);
    openRound(env, P0, 150800);
    settleRound(env, 2, 8);
    checkSchedule(env, 2434, false, false, 11, 5);
    openRound(env, P0, 150800);
    stake(env, owner, 3, 100 * A9);
    expect(net.send(env.roundOpener, createMessage({
        bounce: true, value: ton("0.1"), dest: env.rc, body: EmergencyAbortRound { queryId: 3 },
    }))).toHaveSuccessfulTx<EmergencyAbortRound>({ to: env.rc });
    checkSchedule(env, 2434, false, false, 11, 5);
    openRound(env, P0, 150800);
    expectFundingReturned(env);
    stake(env, owner, 4, 100 * A9);
    settleRound(env, 4, 8);
    checkSchedule(env, 2435, false, false, 0, 0);
    expect(pstate(env).endAt > 0).toEqual(true);
    expect(balanceOf(env, env.teamWallet)).toEqual(8 as coins);
    expect(round(env, 4).rewardBudgetRaw).toEqual(16 as uint128);
    testing.setNow((pstate(env).endAt + VESTING_SECONDS) as uint32);
    claim(env, owner, 1);
    claim(env, owner, 3);
    claim(env, owner, 4);
    expect(balanceOf(env, owner)).toEqual(295 * A9 + 16);
    expect(balanceOf(env, env.rc)).toEqual(0 as coins);
}

// The last scheduled win leaves one raw unit for users and nine for the team.
fun checkLastCarry(pass: bool) {
    val env = setup(500 * A9 + 1, 4001 * A9, 2434);
    val owner = user(env, "last-carry", 200 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    expect(pstate(env).teamCarryRaw).toEqual(9 as uint128);
    checkSchedule(env, 2435, false, true, 0, 1);
    expectFundingReturned(env);
    openRound(env, P0, 150800);
    checkSchedule(env, 2435, true, true, 0, 1);
    settleRound(env, 2, 7);
    checkSchedule(env, 2435, false, true, 0, 1);
    openRound(env, P0, 150800);
    stake(env, owner, 3, 100 * A9);
    settleRound(env, 3, pass ? 8 : 7);
    checkSchedule(env, 2435, false, false, 0, 0);
    val st = pstate(env);
    expect(st.endAt > 0).toEqual(true);
    expect(st.teamCarryRaw + st.teamPoolRemainingRaw).toEqual(0);
    expect(balanceOf(env, env.teamWallet)).toEqual((4001 * A9 - (pass ? 0 : 9)) as coins);
    expect(totalSupply(env)).toEqual((SUPPLY - (pass ? 0 : 5 * A9 + 10)) as coins);
    expectFundingReturned(env);
    expect(openRound(env, P0, 150800)).toHaveFailedTx<OpenRound>({ to: env.rc, exitCode: Errors.ProtocolEnded });
    testing.setNow((st.endAt + VESTING_SECONDS) as uint32);
    claim(env, owner, 1);
    claim(env, owner, 3);
    expect(balanceOf(env, owner)).toEqual((pass ? 700 * A9 + 1 : 695 * A9) as coins);
    expect(balanceOf(env, env.rc)).toEqual(0 as coins);
}

get fun `test a carry only win pays both tails without opening another period`() {
    checkLastCarry(true);
}

get fun `test a carry only miss burns both tails and leaves principal available`() {
    checkLastCarry(false);
}

get fun `test a dormant ticket confirms its full payout after 2435 round intervals`() {
    val env = setup();
    val owner = user(env, "dormant", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    testing.setNow((T0 + 2435 * (STAKE_WINDOW + OBS_WINDOW)) as uint32);
    expect(claim(env, owner, 1)).toHaveAllSuccessfulTxs();
    val t = ticketData(env, owner, 1);
    expect(t.principalDone).toEqual(true);
    expect(t.pending).toEqual(false);
    expect(t.rewardClaimedRaw).toEqual((500 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(600 * A9);
    expect(claim(env, owner, 1)).toHaveFailedTx<TicketClaimReq>({ to: env.rc, exitCode: Errors.NothingToClaim });
    expect(balanceOf(env, owner)).toEqual(600 * A9);
}

get fun `test a zero initial slice waits for funding rather than ending the protocol`() {
    val env = setup(2434, 0);
    expect(openRound(env, P0, 150800)).toHaveFailedTx<OpenRound>({to: env.rc, exitCode: Errors.BudgetNotReady});
    expect(pstate(env).endAt).toEqual(0 as uint64);
    transfer(env.treasury, env.treasuryWallet, env.rc, 1, ton("0.15"), topUpPayload(1, 0), ton("0.4"));
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    checkSchedule(env, 0, true, false, 1, 0);
}

get fun `test a 12-year late ticket claims directly with the 0.1 GRAM ticket reserve`() {
    val env = setup();
    val owner = user(env, "dormant-12y", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    testing.setNow((T0 + 12 * 365 * 86400) as uint32);
    val ticket = ticketOf(env, owner, 1);
    val tx = claim(env, owner, 1);
    expect(tx).toHaveAllSuccessfulTxs();
    expect(tx).toHaveSuccessfulTx<TicketClaim>({ to: ticket });
    expect(ticketData(env, owner, 1).pending).toEqual(false);
    expect(ticketData(env, owner, 1).principalDone).toEqual(true);
    expect(ticketData(env, owner, 1).rewardClaimedRaw).toEqual((500 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(600 * A9);
    expect(testing.getAccountState(ticket) != null).toEqual(true);
    expect(testing.getAccountBalance(ticket) > 0).toEqual(true);
}

get fun `test a 21-year ticket with exhausted rent fails safely before changing principal`() {
    val env = setup();
    val owner = user(env, "dormant-21y", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    testing.setNow((T0 + 21 * 365 * 86400) as uint32);
    val ticket = ticketOf(env, owner, 1);
    val tx = claim(env, owner, 1);
    expect(tx).toHaveTx<TicketClaim>({ to: ticket, computePhaseSkipped: true });
    expect(tx.findExternalOutMessage<EvClaimed>({ from: env.rc }) == null).toEqual(true);
    val frozen = testing.getAccountState(ticket)!.storage.state;
    expect(frozen is TlbAccountStateFrozen).toEqual(true);
    expect(balanceOf(env, owner)).toEqual(0 as coins);
    expect(rcStorage(env).aux.load().inFlightPayouts.isEmpty()).toEqual(true);
    expect(rcStorage(env).aux.load().failedPayouts.isEmpty()).toEqual(true);
}
