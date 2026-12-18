// F1: a real TicketAddStake bounce must roll back the round and queue a retryable refund.
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

get fun `test real rich bounce of TicketAddStake rolls back round and queues retryable refund`() {
    val env = setup();
    val owner = user(env, "f1-owner", 500 * A9);
    val relayer = testing.treasury("f1-relayer").address;
    openRound(env, P0, 150800);
    expect(stake(env, owner, 1, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticketOf(env, owner, 1) });
    val beforeRound = round(env, 1);
    expect(beforeRound.totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(beforeRound.earlyStakeRaw).toEqual((100 * A9) as uint128);
    expect(beforeRound.stakeCount).toEqual(1 as uint32);
    val beforeOwnerBal = balanceOf(env, owner);
    val beforeRcBal = balanceOf(env, env.rc);
    expect(beforeOwnerBal).toEqual(400 * A9);
    val ticket = ticketOf(env, owner, 1);

    // Force a real TVM bounce at the ticket: the stored owner no longer matches TicketAddStake.owner.
    corruptTicketOwner(env, owner, 1, env.teamWallet);
    val txs = stake(env, owner, 1, 100 * A9);

    expect(txs).toHaveSuccessfulTx<TransferNotification>({ from: env.rcWallet, to: env.rc });
    expect(txs).toHaveFailedTx<TicketAddStake>({ to: ticket, exitCode: Errors.NotOwner });
    expect(txs).toHaveBouncedTx({ to: env.rc });
    expect(txs.findExternalOutMessage<EvDepositBounced>({ from: env.rc }) != null).toEqual(true);
    val bounced = txs.findExternalOutMessage<EvDepositBounced>({ from: env.rc })!.loadBody();
    expect(bounced.roundId).toEqual(1 as uint32);
    expect(bounced.amountRaw).toEqual((100 * A9) as uint128);
    expect(bounced.isEarly).toEqual(true);
    expect(txs.findExternalOutMessage<EvUserPayoutQueued>({ from: env.rc }) != null).toEqual(true);
    val queued = txs.findExternalOutMessage<EvUserPayoutQueued>({ from: env.rc })!.loadBody();
    expect(queued.payoutId).toEqual(1 as uint32);
    expect(queued.recipient).toEqual(owner);
    expect(queued.amountRaw).toEqual((100 * A9) as uint128);
    expect(queued.reason).toEqual(PAYOUT_QUEUE_REASON_DEPOSIT_REFUND);

    // Exact rollback: only the original stake remains; the failed deposit is held in the controller
    // wallet as a retryable payout, so the owner's wallet balance is reduced by the queued amount.
    val afterRound = round(env, 1);
    expect(afterRound.totalStakeRaw).toEqual(beforeRound.totalStakeRaw);
    expect(afterRound.earlyStakeRaw).toEqual(beforeRound.earlyStakeRaw);
    expect(afterRound.stakeCount).toEqual(beforeRound.stakeCount);
    expect(balanceOf(env, owner)).toEqual(beforeOwnerBal - 100 * A9);
    expect(balanceOf(env, env.rc)).toEqual(beforeRcBal + 100 * A9);
    val td = ticketDataAt(ticket);
    expect(td.amountRaw).toEqual((100 * A9) as uint128);
    expect(td.earlyAmountRaw).toEqual((100 * A9) as uint128);
    expect(td.principalDone).toEqual(false);
    expect(td.pending).toEqual(false);
    expect(td.rewardClaimedRaw).toEqual(0 as uint128);

    val aux = rcStorage(env).aux.load();
    expect(aux.nextPayoutId).toEqual(1 as uint32);
    expect(aux.inFlightPayouts.isEmpty()).toEqual(true);
    expect(aux.pendingTicketConfirms.isEmpty()).toEqual(true);
    val rec = failedPayout(env, 1);
    expect(rec != null).toEqual(true);
    expect(rec!.recipient).toEqual(owner);
    expect(rec!.amountRaw).toEqual((100 * A9) as uint128);

    // Anyone can retry the queued refund; the receipt clears the new in-flight record.
    val retry = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_RETRY_USER_PAYOUT_VALUE,
        dest: env.rc,
        body: RetryUserPayout { queryId: 99, payoutId: 1 },
    }));
    expect(retry).toHaveSuccessfulTx<RetryUserPayout>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<InternalTransferStep>({ from: env.rcWallet, to: walletOf(env.master, owner) });
    expect(retry).toHaveSuccessfulTx<A9TransferReceipt>({
        from: walletOf(env.master, owner), to: env.rc,
        body: A9TransferReceipt {
            queryId: USER_PAYOUT_QID_PREFIX | 2,
            jettonAmount: 100 * A9,
            senderWallet: env.rcWallet,
        }.toCell(),
    });
    expect(retry.findExternalOutMessage<EvUserPayoutRecovered>({ from: env.rc }) != null).toEqual(true);
    val recovered = retry.findExternalOutMessage<EvUserPayoutRecovered>({ from: env.rc })!.loadBody();
    expect(recovered.payoutId).toEqual(1 as uint32);
    expect(recovered.recipient).toEqual(owner);
    expect(recovered.amountRaw).toEqual((100 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(beforeOwnerBal);
    expect(balanceOf(env, env.rc)).toEqual(beforeRcBal);
    expect(failedPayout(env, 1) == null).toEqual(true);
    val auxEnd = rcStorage(env).aux.load();
    expect(auxEnd.nextPayoutId).toEqual(2 as uint32);
    expect(auxEnd.inFlightPayouts.isEmpty()).toEqual(true);
    expect(auxEnd.failedPayouts.isEmpty()).toEqual(true);
    expect(auxEnd.pendingTicketConfirms.isEmpty()).toEqual(true);
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).stakeCount).toEqual(1 as uint32);
    expect(ticketDataAt(ticket).amountRaw).toEqual((100 * A9) as uint128);
    // Restored-from-bounce ticket is never rewritten by the refund.
    expect(ticketDataAt(ticket).pending).toEqual(false);
}

get fun `test pending deposit blocks emergency abort until bounce resolves`() {
    val env = setup();
    val owner = user(env, "f1-abort-owner", 500 * A9);
    openRound(env, P0, 150800);
    val ticket = ticketOf(env, owner, 1);
    expect(stake(env, owner, 1, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    corruptTicketOwner(env, owner, 1, env.teamWallet);

    val cursor = testing.createTraceIterationCursor(owner, stakeMessage(env, owner, 1, 100 * A9));
    expect(cursor.executeTill<TransferNotification>({ to: env.rc }))
        .toHaveSuccessfulTx<TransferNotification>({ from: env.rcWallet, to: env.rc });
    expect(round(env, 1).totalStakeRaw).toEqual((200 * A9) as uint128);
    expect(round(env, 1).stakeCount).toEqual(2 as uint32);
    expect(rcStorage(env).rounds.get(1).loadValue().meta.load().pendingDeposits).toEqual(1 as uint32);

    val abortEarly = net.send(env.roundOpener, createMessage({
        bounce: true, value: ton("0.1"), dest: env.rc, body: EmergencyAbortRound { queryId: 3 },
    }));
    expect(abortEarly).toHaveFailedTx<EmergencyAbortRound>({ to: env.rc, exitCode: Errors.DepositPending });
    expect(round(env, 1).status).toEqual(STATUS_ACTIVE);
    expect(round(env, 1).totalStakeRaw).toEqual((200 * A9) as uint128);

    val rest = cursor.executeAllRemaining();
    expect(rest).toHaveFailedTx<TicketAddStake>({ to: ticket, exitCode: Errors.NotOwner });
    expect(rest).toHaveBouncedTx({ to: env.rc });
    val after = round(env, 1);
    expect(after.status).toEqual(STATUS_ACTIVE);
    expect(after.totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(after.earlyStakeRaw).toEqual((100 * A9) as uint128);
    expect(after.stakeCount).toEqual(1 as uint32);
    expect(rcStorage(env).rounds.get(1).loadValue().meta.load().pendingDeposits).toEqual(0 as uint32);
    expect(failedPayout(env, 1) != null).toEqual(true);

    // Once the bounce resolved, the emergency abort is allowed and the aborted round stats match the ticket.
    val abortOk = net.send(env.roundOpener, createMessage({
        bounce: true, value: ton("0.1"), dest: env.rc, body: EmergencyAbortRound { queryId: 4 },
    }));
    expect(abortOk).toHaveSuccessfulTx<EmergencyAbortRound>({ to: env.rc });
    val aborted = round(env, 1);
    expect(aborted.status).toEqual(STATUS_ABORTED);
    expect(aborted.totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(aborted.earlyStakeRaw).toEqual((100 * A9) as uint128);
    expect(aborted.stakeCount).toEqual(1 as uint32);
    expect(ticketData(env, owner, 1).amountRaw).toEqual((100 * A9) as uint128);
}

get fun `test pending deposit blocks settle until bounce resolves`() {
    val env = setup();
    val owner = user(env, "f1-settle-owner", 500 * A9);
    openRound(env, P0, 150800);
    val ticket = ticketOf(env, owner, 1);
    expect(stake(env, owner, 1, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    corruptTicketOwner(env, owner, 1, env.teamWallet);

    val cursor = testing.createTraceIterationCursor(owner, stakeMessage(env, owner, 1, 100 * A9));
    expect(cursor.executeTill<TransferNotification>({ to: env.rc }))
        .toHaveSuccessfulTx<TransferNotification>({ from: env.rcWallet, to: env.rc });
    expect(round(env, 1).totalStakeRaw).toEqual((200 * A9) as uint128);
    val settleAt = (T0 + STAKE_WINDOW + OBS_WINDOW) as uint32;
    testing.setNow(settleAt);
    val settleBlocked = net.send(env.keeper, createMessage({
        bounce: true, value: ton("0.4"), dest: env.rc,
        body: SettleRound { queryId: 2, roundId: 1, qualifiedCandles: 12, candleHash: 0x1234 as uint256 },
    }));
    expect(settleBlocked).toHaveFailedTx<SettleRound>({ to: env.rc, exitCode: Errors.DepositPending });
    expect(round(env, 1).status).toEqual(STATUS_ACTIVE);

    val rest = cursor.executeAllRemaining();
    expect(rest).toHaveFailedTx<TicketAddStake>({ to: ticket, exitCode: Errors.NotOwner });
    expect(rest).toHaveBouncedTx({ to: env.rc });
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).stakeCount).toEqual(1 as uint32);
    expect(rcStorage(env).rounds.get(1).loadValue().meta.load().pendingDeposits).toEqual(0 as uint32);
    expect(failedPayout(env, 1) != null).toEqual(true);

    val settleOk = net.send(env.keeper, createMessage({
        bounce: true, value: ton("0.4"), dest: env.rc,
        body: SettleRound { queryId: 3, roundId: 1, qualifiedCandles: 12, candleHash: 0x1234 as uint256 },
    }));
    expect(settleOk).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(round(env, 1).status).toEqual(STATUS_SUCCEEDED);
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).rewardBudgetRaw).toEqual((500 * A9) as uint128);
    expect(pstate(env).pendingTeamReleaseRaw).toEqual(0 as uint128);
    // Restore the test-only ticket owner corruption, then the genuine ticket can claim;
    // the bounced deposit remains recoverable separately.
    corruptTicketOwner(env, owner, 1, owner);
    expect(claim(env, owner, 1)).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, owner)).toEqual(500 * A9);
    val retry = net.send(testing.treasury("f1-settle-relayer").address, createMessage({
        bounce: true, value: MIN_RETRY_USER_PAYOUT_VALUE, dest: env.rc,
        body: RetryUserPayout { queryId: 99, payoutId: 1 },
    }));
    expect(retry).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, owner)).toEqual(600 * A9);
}

get fun `test forged rich bounce from a non-ticket sender is ignored`() {
    val env = setup();
    val owner = user(env, "f1-forger-owner", 500 * A9);
    val forger = testing.treasury("f1-forger").address;
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    val originalBody = TicketAddStake {
        queryId: 7,
        depositId: ((1 as uint64) << 32) | 1,
        roundId: 1,
        amountRaw: (100 * A9) as uint64,
        isEarly: true,
        owner: forger,
    }.toCell();
    val richBody = beginCell()
        .storeUint(0xFFFFFFFE, 32)
        .storeUint(0, 8)
        .storeUint(0, 32)
        .storeRef(originalBody)
        .endCell();
    val forged = createMessage({
        bounce: false,
        value: ton("0.2"),
        dest: env.rc,
        body: richBody,
    }).bounced();
    testing.processSingleTraceStep(forger, forged);
    // No state change: the sender is not the expected ticket derived from the bounced owner.
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).stakeCount).toEqual(1 as uint32);
    val aux = rcStorage(env).aux.load();
    expect(aux.nextPayoutId).toEqual(0 as uint32);
    expect(aux.failedPayouts.isEmpty()).toEqual(true);
    expect(failedPayout(env, 1) == null).toEqual(true);
}
