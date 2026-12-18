// Local TVM samples compare ticket accounting, payout events and simulated wallet credits.
// Reward totals include the immediate portion and all vested units, in nano-A9.
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

fun claimLedger(env: Env): ProtocolAux {
    val acc = testing.getAccountState(env.rc)!.storage.state;
    assert (acc is TlbAccountStateActive) throw Errors.BadInput;
    return Storage.fromCell(acc.stateInit.data!).aux.load();
}

fun settledStake(env: Env, owner: address, amount: coins): uint32 {
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    expect(stake(env, owner, 1, amount)).toHaveSuccessfulTx<TicketAddStake>({ to: ticketOf(env, owner, 1) });
    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(round(env, 1).status).toEqual(STATUS_SUCCEEDED);
    return round(env, 1).settledAt as uint32;
}

struct ExpectedClaim {
    principal: coins
    reward: coins
    cumulativeReward: coins
}

fun checkClaim(env: Env, owner: address, due: ExpectedClaim) {
    val beforeUser = balanceOf(env, owner);
    val beforeReserve = balanceOf(env, env.rc);
    val beforeSupply = totalSupply(env);
    val beforeId = claimLedger(env).nextPayoutId;
    val ticketAddr = ticketOf(env, owner, 1);
    val expectedSeq = ticketConfirmSeq(ticketAddr) + 1;
    val previous = ticketData(env, owner, 1);
    expect(previous.principalDone).toEqual(due.principal == 0);
    expect(previous.rewardClaimedRaw).toEqual((due.cumulativeReward - due.reward) as uint128);
    val txs = claim(env, owner, 1);
    expect(txs).toHaveAllSuccessfulTxs();
    expect(txs).toHaveSuccessfulTx<TicketClaimConfirm>({
        from: env.rc, to: ticketAddr,
        body: TicketClaimConfirm { queryId: expectedSeq, rewardClaimedRaw: due.cumulativeReward as uint128 }.toCell(),
    });

    val event = txs.findExternalOutMessage<EvClaimed>({ from: env.rc });
    expect(event != null).toEqual(true);
    val receipt = event!.loadBody();
    expect(receipt.owner).toEqual(owner);
    expect(receipt.roundId).toEqual(1 as uint32);
    expect(receipt.principalRaw).toEqual(due.principal as uint128);
    expect(receipt.rewardRaw).toEqual(due.reward as uint128);
    expect(txs.findTransaction<AskToBurnMsg>({ from: env.rc, to: env.rcWallet }) == null).toEqual(true);

    val ticket = ticketData(env, owner, 1);
    expect(ticket.principalDone).toEqual(true);
    expect(ticket.rewardClaimedRaw).toEqual(due.cumulativeReward as uint128);
    expect(ticket.rewardClaimedRaw - previous.rewardClaimedRaw).toEqual(receipt.rewardRaw);
    expect(ticket.pending).toEqual(false);

    val paid = due.principal + due.reward;
    expect(balanceOf(env, owner) - beforeUser).toEqual(paid);
    expect(beforeReserve - balanceOf(env, env.rc)).toEqual(paid);
    expect(totalSupply(env)).toEqual(beforeSupply);
    val ledger = claimLedger(env);
    expect(ledger.failedPayouts.isEmpty()).toEqual(true);
    expect(ledger.inFlightPayouts.isEmpty()).toEqual(true);
    expect(ledger.pendingTicketConfirms.isEmpty()).toEqual(true);
    expect(paid > 0).toEqual(true);
    expect(ledger.nextPayoutId).toEqual(beforeId + 1);
    val recipientWallet = walletOf(env.master, owner);
    expect(txs).toHaveSuccessfulTx<InternalTransferStep>({ from: env.rcWallet, to: recipientWallet });
    expect(txs).toHaveSuccessfulTx<A9TransferReceipt>({
        from: recipientWallet, to: env.rc,
        body: A9TransferReceipt {
            queryId: USER_PAYOUT_QID_PREFIX | (ledger.nextPayoutId as uint64),
            jettonAmount: paid,
            senderWallet: env.rcWallet,
        }.toCell(),
    });
    expect(txs.findTransaction<A9TransferReceipt>({ from: recipientWallet, to: env.rc, success: false }) == null).toEqual(true);
}

fun checkEmptyClaim(env: Env, owner: address) {
    val beforeUser = balanceOf(env, owner);
    val beforeReserve = balanceOf(env, env.rc);
    val beforeSupply = totalSupply(env);
    val beforeTicket = contractDataHash(ticketOf(env, owner, 1));
    val beforeLedger = claimLedger(env).toCell().hash();
    val txs = claim(env, owner, 1);
    expect(txs).toHaveFailedTx<TicketClaimReq>({ to: env.rc, exitCode: Errors.NothingToClaim });
    expect(txs.findExternalOutMessage<EvClaimed>({ from: env.rc }) == null).toEqual(true);
    expect(txs.findTransaction<TicketClaimConfirm>({ from: env.rc }) == null).toEqual(true);
    expect(txs.findTransaction<AskToTransferMsg>({ from: env.rc, to: env.rcWallet }) == null).toEqual(true);
    expect(txs.findTransaction<AskToBurnMsg>({ from: env.rc, to: env.rcWallet }) == null).toEqual(true);
    expect(ticketData(env, owner, 1).pending).toEqual(false);
    expect(contractDataHash(ticketOf(env, owner, 1))).toEqual(beforeTicket);
    expect(claimLedger(env).toCell().hash()).toEqual(beforeLedger);
    expect(balanceOf(env, owner)).toEqual(beforeUser);
    expect(balanceOf(env, env.rc)).toEqual(beforeReserve);
    expect(totalSupply(env)).toEqual(beforeSupply);
}

get fun `test a missed round returns principal once without recording any reward`() {
    val env = setup();
    val owner = user(env, "missed-refund", 100 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, owner, 1, 100 * A9);
    expect(settleRound(env, 1, 7)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(round(env, 1).status).toEqual(STATUS_FAILED);
    checkClaim(env, owner, { principal: 95 * A9, reward: 0, cumulativeReward: 0 });
    checkEmptyClaim(env, owner);
    expect(balanceOf(env, owner)).toEqual(95 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY - FIRST_MISS_POOL_BURN - 5 * A9);
}

get fun `test an aborted round returns the entire principal once without recording any reward`() {
    val env = setup();
    val amount: coins = 100 * A9 + 1;
    val owner = user(env, "aborted-refund", amount);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    testing.setNow(T0 + EARLY_WINDOW);
    stake(env, owner, 1, amount);
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + ABORT_TIMEOUT);
    expect(net.send(owner, createMessage({
        bounce: true, value: ton("0.1"), dest: env.rc, body: AbortRound { queryId: 2 },
    }))).toHaveSuccessfulTx<AbortRound>({ to: env.rc });
    expect(round(env, 1).status).toEqual(STATUS_ABORTED);
    checkClaim(env, owner, { principal: amount, reward: 0, cumulativeReward: 0 });
    checkEmptyClaim(env, owner);
    expect(balanceOf(env, owner)).toEqual(amount);
    expect(balanceOf(env, env.rc)).toEqual(RC_FUNDING);
    expect(totalSupply(env)).toEqual(SUPPLY);
}

get fun `test zero immediate reward does not reopen principal while one raw unit vests`() {
    val env = setup(2435, 0);
    val owner = user(env, "zero-immediate", 100 * A9);
    val start = settledStake(env, owner, 100 * A9);
    expect(round(env, 1).rewardBudgetRaw).toEqual(1 as uint128);
    checkClaim(env, owner, { principal: 100 * A9, reward: 0, cumulativeReward: 0 });
    testing.setNow(start + VESTING_SECONDS - 1);
    checkEmptyClaim(env, owner);
    testing.setNow(start + VESTING_SECONDS);
    checkClaim(env, owner, { principal: 0, reward: 1, cumulativeReward: 1 });
    checkEmptyClaim(env, owner);
    expect(balanceOf(env, owner)).toEqual(100 * A9 + 1);
    expect(balanceOf(env, env.rc)).toEqual(2434 as coins);
    expect(totalSupply(env)).toEqual(SUPPLY);
}

get fun `test vesting pays only new raw units and settles the last second in full`() {
    val env = setup();
    val stakeRaw: coins = 100 * A9 + 1;
    val owner = user(env, "vesting-seconds", stakeRaw);
    val start = settledStake(env, owner, stakeRaw);
    val locked: coins = stakeRaw * 4;
    val first = locked / VESTING_SECONDS;
    val penultimate = locked * (VESTING_SECONDS - 1) / VESTING_SECONDS;
    expect(preview(env, 1, stakeRaw as uint128).unlockedLockedRaw).toEqual(0 as uint128);
    checkClaim(env, owner, { principal: stakeRaw, reward: stakeRaw, cumulativeReward: stakeRaw });
    checkEmptyClaim(env, owner);

    testing.setNow(start + 1);
    expect(preview(env, 1, stakeRaw as uint128).unlockedLockedRaw).toEqual(first as uint128);
    checkClaim(env, owner, { principal: 0, reward: first, cumulativeReward: stakeRaw + first });
    checkEmptyClaim(env, owner);

    testing.setNow(start + VESTING_SECONDS - 1);
    checkClaim(env, owner, {
        principal: 0, reward: penultimate - first, cumulativeReward: stakeRaw + penultimate,
    });
    testing.setNow(start + VESTING_SECONDS);
    checkClaim(env, owner, {
        principal: 0, reward: locked - penultimate, cumulativeReward: 5 * stakeRaw,
    });
    expect(balanceOf(env, owner)).toEqual(stakeRaw * 6);
    expect(totalSupply(env)).toEqual(SUPPLY);
    checkEmptyClaim(env, owner);
}

get fun `test after a partial claim the final second remains reserved until maturity`() {
    val env = setup();
    val stakeRaw: coins = 100 * A9 + 1;
    val owner = user(env, "vesting-prior", stakeRaw);
    val start = settledStake(env, owner, stakeRaw);
    val locked: coins = stakeRaw * 4;
    val half = locked / 2;
    testing.setNow(start + VESTING_SECONDS / 2);
    checkClaim(env, owner, {
        principal: stakeRaw, reward: stakeRaw + half, cumulativeReward: 3 * stakeRaw,
    });
    testing.setNow(start + VESTING_SECONDS - 1);
    // The last second holds the difference between the full amount and the rounded-down release.
    val remaining = (locked + VESTING_SECONDS - 1) / VESTING_SECONDS;
    checkClaim(env, owner, {
        principal: 0, reward: locked - half - remaining, cumulativeReward: 5 * stakeRaw - remaining,
    });
    expect(balanceOf(env, owner)).toEqual(stakeRaw * 6 - remaining);
    checkEmptyClaim(env, owner);
    testing.setNow(start + VESTING_SECONDS);
    checkClaim(env, owner, { principal: 0, reward: remaining, cumulativeReward: 5 * stakeRaw });
    expect(balanceOf(env, owner)).toEqual(stakeRaw * 6);
    expect(totalSupply(env)).toEqual(SUPPLY);
    checkEmptyClaim(env, owner);
}

get fun `test one raw unit stays locked until maturity and is then paid exactly once`() {
    // The first round awards 10 raw units, of which 8 vest.
    val env = setup(2435 * 10, 0);
    val owner = user(env, "vesting-dust", 100 * A9);
    val start = settledStake(env, owner, 100 * A9);
    testing.setNow(start + VESTING_SECONDS - 1);
    checkClaim(env, owner, { principal: 100 * A9, reward: 9, cumulativeReward: 9 });
    checkEmptyClaim(env, owner);
    expect(balanceOf(env, env.rc)).toEqual((2434 * 10 + 1) as coins);
    expect(totalSupply(env)).toEqual(SUPPLY);
    testing.setNow(start + VESTING_SECONDS);
    checkClaim(env, owner, { principal: 0, reward: 1, cumulativeReward: 10 });
    expect(balanceOf(env, owner)).toEqual(100 * A9 + 10);
    expect(balanceOf(env, env.rc)).toEqual((2434 * 10) as coins);
    expect(totalSupply(env)).toEqual(SUPPLY);
    checkEmptyClaim(env, owner);
}

get fun `test duplicate claim while pending has no payout and a controller receipt precedes wallet credit`() {
    val env = setup();
    val owner = user(env, "vesting-pending", 100 * A9);
    val start = settledStake(env, owner, 100 * A9);
    val ticket = ticketOf(env, owner, 1);
    val reserve = balanceOf(env, env.rc);
    val cursor = testing.createTraceIterationCursor(owner, createMessage({
        bounce: true, value: ton("0.22"), dest: ticket,
        body: TicketClaim { queryId: 42 },
    }));
    expect(cursor.executeTill<TicketClaim>({ to: ticket })).toHaveAllSuccessfulTxs();
    expect(ticketData(env, owner, 1).pending).toEqual(true);
    val duplicate = claim(env, owner, 1);
    expect(duplicate).toHaveFailedTx<TicketClaim>({ to: ticket, exitCode: Errors.TicketPending });
    expect(duplicate.findTransaction<TicketClaimReq>({ to: env.rc }) == null).toEqual(true);
    expect(ticketData(env, owner, 1).pending).toEqual(true);
    expect(claimLedger(env).nextPayoutId).toEqual(0 as uint32);

    // The emitted controller event alone cannot establish the user's actual wallet balance.
    val firstSeq = ticketConfirmSeq(ticket);
    expect(firstSeq).toEqual(1 as uint64);
    val accepted = cursor.executeTill<TicketClaimReq>({ to: env.rc });
    expect(accepted).toHaveAllSuccessfulTxs();
    val receipt = accepted.findExternalOutMessage<EvClaimed>({ from: env.rc })!.loadBody();
    expect(receipt.principalRaw).toEqual((100 * A9) as uint128);
    expect(receipt.rewardRaw).toEqual((100 * A9) as uint128);
    val inFlight = claimLedger(env).inFlightPayouts.get(1).loadValue();
    expect(inFlight.recipient).toEqual(owner);
    expect(inFlight.amountRaw).toEqual(receipt.principalRaw + receipt.rewardRaw);
    expect(balanceOf(env, owner)).toEqual(0 as coins);
    expect(balanceOf(env, env.rc)).toEqual(reserve);

    expect(ticketData(env, owner, 1).principalDone).toEqual(false);
    expect(ticketData(env, owner, 1).rewardClaimedRaw).toEqual(0 as uint128);
    val delivered = cursor.executeAllRemaining();
    expect(delivered).toHaveAllSuccessfulTxs();
    expect(delivered).toHaveSuccessfulTx<TicketClaimConfirm>({
        from: env.rc, to: ticket,
        body: TicketClaimConfirm { queryId: firstSeq, rewardClaimedRaw: (100 * A9) as uint128 }.toCell(),
    });
    expect(ticketData(env, owner, 1).principalDone).toEqual(true);
    expect(ticketData(env, owner, 1).rewardClaimedRaw).toEqual((100 * A9) as uint128);
    expect(ticketData(env, owner, 1).pending).toEqual(false);
    expect(claimLedger(env).inFlightPayouts.isEmpty()).toEqual(true);
    expect(claimLedger(env).pendingTicketConfirms.isEmpty()).toEqual(true);
    expect(balanceOf(env, owner)).toEqual(200 * A9);
    expect(reserve - balanceOf(env, env.rc)).toEqual(200 * A9);
    checkEmptyClaim(env, owner);
    testing.setNow(start + VESTING_SECONDS);
    checkClaim(env, owner, { principal: 0, reward: 400 * A9, cumulativeReward: 500 * A9 });
    expect(balanceOf(env, owner)).toEqual(600 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY);
}

get fun `test split and single claims on equal stakes leave only the pro rata rounding unit`() {
    // 10 A9 + 1 raw in this round. The two users have equal stakes but different schedules.
    val budget: coins = 10 * A9 + 1;
    val env = setup((2435 * budget) as uint128, 0);
    val alice = user(env, "vesting-split", 100 * A9);
    val bob = user(env, "vesting-once", 100 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, alice, 1, 100 * A9);
    stake(env, bob, 1, 100 * A9);
    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    val rd = round(env, 1);
    expect(rd.rewardBudgetRaw).toEqual(budget as uint128);
    checkClaim(env, alice, { principal: 100 * A9, reward: A9, cumulativeReward: A9 });
    testing.setNow((rd.settledAt as uint32) + VESTING_SECONDS / 2);
    checkClaim(env, alice, { principal: 0, reward: 2 * A9, cumulativeReward: 3 * A9 });
    testing.setNow((rd.settledAt as uint32) + VESTING_SECONDS);
    checkClaim(env, bob, { principal: 100 * A9, reward: 5 * A9, cumulativeReward: 5 * A9 });
    checkClaim(env, alice, { principal: 0, reward: 2 * A9, cumulativeReward: 5 * A9 });
    expect(balanceOf(env, alice)).toEqual(105 * A9);
    expect(balanceOf(env, bob)).toEqual(balanceOf(env, alice));
    expect(balanceOf(env, env.rc)).toEqual((pstate(env).poolRemainingRaw as coins) + 1);
    expect(balanceOf(env, env.treasury) + balanceOf(env, env.rc) +
        balanceOf(env, alice) + balanceOf(env, bob)).toEqual(totalSupply(env));
    checkEmptyClaim(env, alice);
    checkEmptyClaim(env, bob);
}
