// F5: confirm/ack retry recovery for claim and early exit, including lost-ack idempotency.
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

get fun `test real TicketClaimConfirm bounce keeps pending confirm and retries with 0.1 GRAM`() {
    val env = setup();
    val owner = user(env, "f5-claim-owner", 100 * A9);
    val relayer = testing.treasury("f5-claim-relayer").address;
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    val ticket = ticketOf(env, owner, 1);

    val cursor = testing.createTraceIterationCursor(owner, createMessage({
        bounce: true, value: ton("0.22"), dest: ticket, body: TicketClaim { queryId: 3 },
    }));
    val first = cursor.executeTill<TicketClaim>({ to: ticket });
    expect(first).toHaveSuccessfulTx<TicketClaim>({ to: ticket });
    expect(ticketDataAt(ticket).pending).toEqual(true);
    val savedPendingTicket = shardSnapshot(ticket);
    // Inject a transient failure so the real TVM bounce path is exercised.
    corruptTicketRc(env, owner, 1, env.teamWallet);
    val rest = cursor.executeAllRemaining();
    expect(rest).toHaveSuccessfulTx<TicketClaimReq>({ to: env.rc });
    expect(rest).toHaveFailedTx<TicketClaimConfirm>({
        from: env.rc, to: ticket, exitCode: Errors.NotTicket,
    });
    expect(rest).toHaveBouncedTx({ to: env.rc });
    expect(rest).toHaveSuccessfulTx<A9TransferReceipt>({
        from: walletOf(env.master, owner), to: env.rc,
        body: A9TransferReceipt {
            queryId: USER_PAYOUT_QID_PREFIX | 1,
            jettonAmount: 200 * A9,
            senderWallet: env.rcWallet,
        }.toCell(),
    });

    // The payout happened and inFlight cleared, but the unconfirmed ticket stays pending with a pending record.
    val td = ticketDataAt(ticket);
    expect(td.pending).toEqual(true);
    expect(td.principalDone).toEqual(false);
    expect(td.rewardClaimedRaw).toEqual(0 as uint128);
    expect(balanceOf(env, owner)).toEqual(200 * A9);
    val aux = rcStorage(env).aux.load();
    expect(aux.nextPayoutId).toEqual(1 as uint32);
    expect(aux.inFlightPayouts.isEmpty()).toEqual(true);
    expect(aux.failedPayouts.isEmpty()).toEqual(true);
    expect(aux.pendingTicketConfirms.get(ticket).isFound).toEqual(true);
    val pending = pendingTicketConfirm(env, ticket);
    expect(pending != null).toEqual(true);
    expect(pending!.kind).toEqual(1 as uint8);
    expect(pending!.queryId).toEqual(1 as uint64);
    expect(pending!.firstRaw).toEqual((100 * A9) as uint128);
    expect(pending!.secondRaw).toEqual(0 as uint128);

    // Restore the ticket (the transient failure is gone) and retry: 0.12 TON attached, 0.1 TON forwarded.
    restoreShard(ticket, savedPendingTicket);
    val retry = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_RETRY_TICKET_CONFIRM_VALUE,
        dest: env.rc,
        body: RetryTicketConfirm { queryId: 1, ticket },
    }));
    expect(retry).toHaveSuccessfulTx<RetryTicketConfirm>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<TicketClaimConfirm>({
        from: env.rc, to: ticket, value: RETRY_TICKET_CONFIRM_VALUE,
        body: TicketClaimConfirm { queryId: 1, rewardClaimedRaw: (100 * A9) as uint128 }.toCell(),
    });
    expect(retry).toHaveSuccessfulTx<TicketConfirmAck>({
        from: ticket, to: env.rc, body: TicketConfirmAck { queryId: 1 }.toCell(),
    });
    expect(pendingTicketConfirm(env, ticket) == null).toEqual(true);
    val tdAfter = ticketDataAt(ticket);
    expect(tdAfter.pending).toEqual(false);
    expect(tdAfter.principalDone).toEqual(true);
    expect(tdAfter.rewardClaimedRaw).toEqual((100 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(200 * A9);
    expect(rcStorage(env).aux.load().pendingTicketConfirms.isEmpty()).toEqual(true);
    expect(rcStorage(env).aux.load().nextPayoutId).toEqual(1 as uint32);
    val again = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_RETRY_TICKET_CONFIRM_VALUE,
        dest: env.rc,
        body: RetryTicketConfirm { queryId: 1, ticket },
    }));
    expect(again).toHaveFailedTx<RetryTicketConfirm>({
        to: env.rc, exitCode: Errors.NoPendingTicketConfirm,
    });
}

get fun `test real TicketExitConfirm bounce keeps pending confirm and retries with 0.1 GRAM`() {
    val env = setup();
    val owner = user(env, "f5-exit-owner", 100 * A9);
    val relayer = testing.treasury("f5-exit-relayer").address;
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    val ticket = ticketOf(env, owner, 1);

    val cursor = testing.createTraceIterationCursor(owner, createMessage({
        bounce: true, value: ton("0.34"), dest: ticket, body: TicketEarlyExit { queryId: 5 },
    }));
    val first = cursor.executeTill<TicketEarlyExit>({ to: ticket });
    expect(first).toHaveSuccessfulTx<TicketEarlyExit>({ to: ticket });
    expect(ticketDataAt(ticket).pending).toEqual(true);
    val savedPendingTicket = shardSnapshot(ticket);
    corruptTicketRc(env, owner, 1, env.teamWallet);
    val rest = cursor.executeAllRemaining();
    expect(rest).toHaveSuccessfulTx<TicketEarlyExitReq>({ to: env.rc });
    expect(rest).toHaveFailedTx<TicketExitConfirm>({
        from: env.rc, to: ticket, exitCode: Errors.NotTicket,
    });
    expect(rest).toHaveBouncedTx({ to: env.rc });
    expect(rest).toHaveSuccessfulTx<AskToBurnMsg>({ from: env.rc, to: env.rcWallet });
    expect(rest).toHaveSuccessfulTx<A9TransferReceipt>({
        from: walletOf(env.master, owner), to: env.rc,
        body: A9TransferReceipt {
            queryId: USER_PAYOUT_QID_PREFIX | 1,
            jettonAmount: 85 * A9,
            senderWallet: env.rcWallet,
        }.toCell(),
    });

    expect(ticketDataAt(ticket).pending).toEqual(true);
    expect(ticketDataAt(ticket).exited).toEqual(false);
    expect(ticketDataAt(ticket).amountRaw).toEqual((100 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(85 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY - 15 * A9);
    expect(round(env, 1).totalStakeRaw).toEqual(0 as uint128);
    val pending = pendingTicketConfirm(env, ticket);
    expect(pending != null).toEqual(true);
    expect(pending!.kind).toEqual(2 as uint8);
    expect(pending!.queryId).toEqual(1 as uint64);
    expect(pending!.firstRaw).toEqual((100 * A9) as uint128);
    expect(pending!.secondRaw).toEqual(0 as uint128);
    expect(rcStorage(env).aux.load().inFlightPayouts.isEmpty()).toEqual(true);

    restoreShard(ticket, savedPendingTicket);
    val retry = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_RETRY_TICKET_CONFIRM_VALUE,
        dest: env.rc,
        body: RetryTicketConfirm { queryId: 1, ticket },
    }));
    expect(retry).toHaveSuccessfulTx<RetryTicketConfirm>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<TicketExitConfirm>({
        from: env.rc, to: ticket, value: RETRY_TICKET_CONFIRM_VALUE,
        body: TicketExitConfirm {
            queryId: 1,
            exitedEarlyRaw: (100 * A9) as uint128,
            exitedLateRaw: 0,
        }.toCell(),
    });
    expect(retry).toHaveSuccessfulTx<TicketConfirmAck>({
        from: ticket, to: env.rc, body: TicketConfirmAck { queryId: 1 }.toCell(),
    });
    expect(pendingTicketConfirm(env, ticket) == null).toEqual(true);
    val tdAfter = ticketDataAt(ticket);
    expect(tdAfter.pending).toEqual(false);
    expect(tdAfter.exited).toEqual(true);
    expect(tdAfter.amountRaw).toEqual(0 as uint128);
    expect(tdAfter.principalDone).toEqual(false);
    expect(tdAfter.rewardClaimedRaw).toEqual(0 as uint128);
    expect(balanceOf(env, owner)).toEqual(85 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY - 15 * A9);
    expect(rcStorage(env).aux.load().pendingTicketConfirms.isEmpty()).toEqual(true);
}

get fun `test lost ack retry is idempotent and does not pay twice`() {
    val env = setup();
    val owner = user(env, "f5-ack-owner", 100 * A9);
    val relayer = testing.treasury("f5-ack-relayer").address;
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    val ticket = ticketOf(env, owner, 1);
    expect(claim(env, owner, 1)).toHaveAllSuccessfulTxs();
    expect(claim(env, owner, 1)).toHaveFailedTx<TicketClaimReq>({ to: env.rc, exitCode: Errors.NothingToClaim });
    expect(pendingTicketConfirm(env, ticket) == null).toEqual(true);
    val ticketHash = contractDataHash(ticket);
    val ownerBal = balanceOf(env, owner);
    val supply = totalSupply(env);
    val nextPayout = rcStorage(env).aux.load().nextPayoutId;
    expect(ownerBal).toEqual(200 * A9);
    expect(nextPayout).toEqual(1 as uint32);

    // Simulate the ticket-confirmed / ack-lost state: pending record remains after ticket is already confirmed.
    setPendingConfirm(env, ticket, TicketConfirmPending {
        kind: 1,
        queryId: 1,
        firstRaw: (100 * A9) as uint128,
        secondRaw: 0,
    });
    expect(pendingTicketConfirm(env, ticket) != null).toEqual(true);
    // Caller sending only 0.1 TON is rejected cleanly before any action.
    val underfunded = net.send(relayer, createMessage({
        bounce: true, value: ton("0.1"), dest: env.rc, body: RetryTicketConfirm { queryId: 1, ticket },
    }));
    expect(underfunded).toHaveFailedTx<RetryTicketConfirm>({
        to: env.rc, exitCode: Errors.NotEnoughValue,
    });
    expect(pendingTicketConfirm(env, ticket) != null).toEqual(true);

    val retry = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_RETRY_TICKET_CONFIRM_VALUE,
        dest: env.rc,
        body: RetryTicketConfirm { queryId: 1, ticket },
    }));
    expect(retry).toHaveSuccessfulTx<RetryTicketConfirm>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<TicketClaimConfirm>({
        from: env.rc, to: ticket, value: RETRY_TICKET_CONFIRM_VALUE,
        body: TicketClaimConfirm { queryId: 1, rewardClaimedRaw: (100 * A9) as uint128 }.toCell(),
    });
    expect(retry).toHaveSuccessfulTx<TicketConfirmAck>({
        from: ticket, to: env.rc, body: TicketConfirmAck { queryId: 1 }.toCell(),
    });
    expect(retry).toNotHaveTx<AskToTransferMsg>({ from: env.rc, to: env.rcWallet });
    expect(pendingTicketConfirm(env, ticket) == null).toEqual(true);
    expect(contractDataHash(ticket)).toEqual(ticketHash);
    expect(balanceOf(env, owner)).toEqual(ownerBal);
    expect(totalSupply(env)).toEqual(supply);
    expect(ticketData(env, owner, 1).pending).toEqual(false);
    expect(ticketData(env, owner, 1).principalDone).toEqual(true);
    expect(ticketData(env, owner, 1).rewardClaimedRaw).toEqual((100 * A9) as uint128);
    val auxEnd = rcStorage(env).aux.load();
    expect(auxEnd.nextPayoutId).toEqual(nextPayout);
    expect(auxEnd.inFlightPayouts.isEmpty()).toEqual(true);
    expect(auxEnd.failedPayouts.isEmpty()).toEqual(true);
    expect(auxEnd.pendingTicketConfirms.isEmpty()).toEqual(true);
}

get fun `test replayed exit confirm after re-stake does not remove the new stake`() {
    val env = setup();
    val owner = user(env, "f5-replay-owner", 300 * A9);
    val relayer = testing.treasury("f5-replay-relayer").address;
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    val ticket = ticketOf(env, owner, 1);
    expect(earlyExit(env, owner, 1)).toHaveAllSuccessfulTxs();
    val tdExit = ticketDataAt(ticket);
    expect(tdExit.exited).toEqual(true);
    expect(tdExit.amountRaw).toEqual(0 as uint128);
    expect(balanceOf(env, owner)).toEqual(285 * A9); // 300 - 100 staked + 85 refunded

    // Re-stake 100 A9 in the same lock window; the ticket now holds a fresh stake.
    expect(stake(env, owner, 1, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    expect(ticketDataAt(ticket).amountRaw).toEqual((100 * A9) as uint128);
    expect(ticketDataAt(ticket).earlyAmountRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(185 * A9);

    // Simulate the lost-ack state from the earlier exit and replay the same exit confirm.
    setPendingConfirm(env, ticket, TicketConfirmPending {
        kind: 2,
        queryId: 1,
        firstRaw: (100 * A9) as uint128,
        secondRaw: 0,
    });
    val retry = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_RETRY_TICKET_CONFIRM_VALUE,
        dest: env.rc,
        body: RetryTicketConfirm { queryId: 1, ticket },
    }));
    expect(retry).toHaveSuccessfulTx<TicketExitConfirm>({
        from: env.rc, to: ticket, value: RETRY_TICKET_CONFIRM_VALUE,
        body: TicketExitConfirm {
            queryId: 1,
            exitedEarlyRaw: (100 * A9) as uint128,
            exitedLateRaw: 0,
        }.toCell(),
    });
    expect(retry).toHaveSuccessfulTx<TicketConfirmAck>({ from: ticket, to: env.rc });
    expect(pendingTicketConfirm(env, ticket) == null).toEqual(true);
    val td = ticketData(env, owner, 1);
    expect(td.amountRaw).toEqual((100 * A9) as uint128);
    expect(td.earlyAmountRaw).toEqual((100 * A9) as uint128);
    expect(td.exited).toEqual(false);
    expect(td.pending).toEqual(false);
    expect(td.principalDone).toEqual(false);
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(185 * A9);
}

get fun `test stale claim confirm with old sequence cannot rewrite confirmed reward`() {
    val env = setup();
    val owner = user(env, "f5-stale-claim", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    val ticket = ticketOf(env, owner, 1);
    expect(claim(env, owner, 1)).toHaveAllSuccessfulTxs();
    expect(ticketConfirmSeq(ticket)).toEqual(1 as uint64);
    expect(ticketData(env, owner, 1).principalDone).toEqual(true);
    expect(ticketData(env, owner, 1).rewardClaimedRaw).toEqual((100 * A9) as uint128);

    // An old/different sequence confirmation must be ignored entirely.
    val stale = net.send(env.rc, createMessage({
        bounce: false,
        value: VALUE_TICKET_MSG,
        dest: ticket,
        body: TicketClaimConfirm { queryId: 99, rewardClaimedRaw: 0 },
    }));
    expect(stale).toHaveSuccessfulTx<TicketClaimConfirm>({ to: ticket });
    expect(stale.findTransaction<TicketConfirmAck>({ from: ticket, to: env.rc }) == null).toEqual(true);
    val td = ticketData(env, owner, 1);
    expect(td.principalDone).toEqual(true);
    expect(td.rewardClaimedRaw).toEqual((100 * A9) as uint128);
    expect(td.pending).toEqual(false);
    expect(pendingTicketConfirm(env, ticket) == null).toEqual(true);
    expect(balanceOf(env, owner)).toEqual(200 * A9);
}

get fun `test stale exit confirm with old sequence cannot subtract re-staked amount`() {
    val env = setup();
    val owner = user(env, "f5-stale-exit", 300 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    val ticket = ticketOf(env, owner, 1);
    expect(earlyExit(env, owner, 1)).toHaveAllSuccessfulTxs();
    expect(stake(env, owner, 1, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    expect(ticketConfirmSeq(ticket)).toEqual(1 as uint64);
    expect(ticketData(env, owner, 1).earlyAmountRaw).toEqual((100 * A9) as uint128);

    val stale = net.send(env.rc, createMessage({
        bounce: false,
        value: VALUE_TICKET_MSG,
        dest: ticket,
        body: TicketExitConfirm { queryId: 99, exitedEarlyRaw: (100 * A9) as uint128, exitedLateRaw: 0 },
    }));
    expect(stale).toHaveSuccessfulTx<TicketExitConfirm>({ to: ticket });
    expect(stale.findTransaction<TicketConfirmAck>({ from: ticket, to: env.rc }) == null).toEqual(true);
    val td = ticketData(env, owner, 1);
    expect(td.earlyAmountRaw).toEqual((100 * A9) as uint128);
    expect(td.amountRaw).toEqual((100 * A9) as uint128);
    expect(td.exited).toEqual(false);
    expect(td.pending).toEqual(false);
    expect(balanceOf(env, owner)).toEqual(185 * A9);
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
}

get fun `test old confirm and old ack cannot touch new pending request`() {
    val env = setup();
    val owner = user(env, "f5-old-confirm", 300 * A9);
    val relayer = testing.treasury("f5-old-confirm-relayer").address;
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    val ticket = ticketOf(env, owner, 1);
    // Request 1: exit confirmed with sequence 1.
    expect(earlyExit(env, owner, 1)).toHaveAllSuccessfulTxs();
    expect(ticketConfirmSeq(ticket)).toEqual(1 as uint64);
    // Re-stake and start request 2 with the same user queryId 5; ticket sequence becomes 2.
    expect(stake(env, owner, 1, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    val cursor = testing.createTraceIterationCursor(owner, createMessage({
        bounce: true, value: ton("0.34"), dest: ticket, body: TicketEarlyExit { queryId: 5 },
    }));
    expect(cursor.executeTill<TicketEarlyExit>({ to: ticket })).toHaveSuccessfulTx<TicketEarlyExit>({ to: ticket });
    expect(ticketConfirmSeq(ticket)).toEqual(2 as uint64);
    expect(ticketData(env, owner, 1).pending).toEqual(true);

    // Old confirm (sequence 1) arriving while request 2 is pending must not clear pending or move funds.
    val stale = net.send(env.rc, createMessage({
        bounce: false,
        value: VALUE_TICKET_MSG,
        dest: ticket,
        body: TicketExitConfirm { queryId: 1, exitedEarlyRaw: (100 * A9) as uint128, exitedLateRaw: 0 },
    }));
    expect(stale).toHaveSuccessfulTx<TicketExitConfirm>({ to: ticket });
    expect(stale.findTransaction<TicketConfirmAck>({ from: ticket, to: env.rc }) == null).toEqual(true);
    val mid = ticketData(env, owner, 1);
    expect(mid.pending).toEqual(true);
    expect(mid.amountRaw).toEqual((100 * A9) as uint128);
    expect(mid.exited).toEqual(false);

    // Let the controller process request 2, so pendingTicketConfirms now holds sequence 2.
    val rcPart = cursor.executeTill<TicketEarlyExitReq>({ to: env.rc });
    expect(rcPart).toHaveSuccessfulTx<TicketEarlyExitReq>({ to: env.rc });
    val pending = pendingTicketConfirm(env, ticket);
    expect(pending != null).toEqual(true);
    expect(pending!.queryId).toEqual(2 as uint64);
    expect(pending!.kind).toEqual(2 as uint8);
    // An old ack (sequence 1) from the ticket address must not clear the new pending record.
    val oldAck = net.send(ticket, createMessage({
        bounce: false,
        value: ton("0.01"),
        dest: env.rc,
        body: TicketConfirmAck { queryId: 1 },
    }));
    expect(oldAck).toHaveSuccessfulTx<TicketConfirmAck>({ to: env.rc });
    val stillPending = pendingTicketConfirm(env, ticket);
    expect(stillPending != null).toEqual(true);
    expect(stillPending!.queryId).toEqual(2 as uint64);

    // New confirm (sequence 2) applies once and its ack clears pending.
    val rest = cursor.executeAllRemaining();
    expect(rest).toHaveSuccessfulTx<TicketExitConfirm>({
        from: env.rc, to: ticket, value: VALUE_TICKET_MSG,
        body: TicketExitConfirm { queryId: 2, exitedEarlyRaw: (100 * A9) as uint128, exitedLateRaw: 0 }.toCell(),
    });
    expect(pendingTicketConfirm(env, ticket) == null).toEqual(true);
    val end = ticketData(env, owner, 1);
    expect(end.amountRaw).toEqual(0 as uint128);
    expect(end.exited).toEqual(true);
    expect(end.pending).toEqual(false);
    expect(balanceOf(env, owner)).toEqual(270 * A9); // 300 - 100 + 85 - 100 + 85
    // Retry with a mismatched sequence is rejected cleanly, and a valid retry after ack loss remains possible.
    val mismatch = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_TICKET_CONFIRM_VALUE, dest: env.rc,
        body: RetryTicketConfirm { queryId: 1, ticket },
    }));
    expect(mismatch).toHaveFailedTx<RetryTicketConfirm>({ to: env.rc, exitCode: Errors.NoPendingTicketConfirm });
}
