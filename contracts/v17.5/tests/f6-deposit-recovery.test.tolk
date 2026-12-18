// F6 (v17.5 deposit recovery): a TicketAddStake that was booked on the ticket
// but whose TicketAddStakeAck never reached the controller must be recoverable
// per deposit (unique depositId), idempotently, and must keep settle/abort
// locked until every pending deposit is resolved.
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

get fun `test normal deposit records and clears its per-deposit acknowledgement`() {
    val env = setup();
    val owner = user(env, "f6-normal-owner", 500 * A9);
    val relayer = testing.treasury("f6-normal-relayer").address;
    openRound(env, P0, 150800);
    val ticket = ticketOf(env, owner, 1);
    val did = depositIdOf(1, 1);

    val txs = stake(env, owner, 1, 100 * A9);
    expect(txs).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    expect(txs).toHaveSuccessfulTx<TicketAddStakeAck>({
        from: ticket, to: env.rc,
        body: TicketAddStakeAck { queryId: 7, depositId: did, roundId: 1, owner }.toCell(),
    });
    expect(txs).toHaveSuccessfulTx<TicketDepositSettled>({
        from: env.rc, to: ticket, body: TicketDepositSettled { depositId: did }.toCell(),
    });

    val rv = round(env, 1);
    expect(rv.pendingDeposits).toEqual(0 as uint32);
    expect(rv.totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(rv.stakeCount).toEqual(1 as uint32);
    expect(pendingDeposit(env, did) == null).toEqual(true);
    expect(rcStorage(env).pendingDepositRecords.isEmpty()).toEqual(true);
    // Ticket returns to its base footprint: applied-deposit replay record deleted.
    expect(ticketDataBits(ticket)).toEqual(1018);
    expect(ticketDataRefs(ticket)).toEqual(0);
    val td = ticketDataAt(ticket);
    expect(td.amountRaw).toEqual((100 * A9) as uint128);
    expect(td.earlyAmountRaw).toEqual((100 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(400 * A9);

    // Retrying an already settled deposit is rejected and changes nothing.
    val retry = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_DEPOSIT_ACK_VALUE, dest: env.rc,
        body: RetryDepositAck { queryId: 77, depositId: did, roundId: 1, owner },
    }));
    expect(retry).toHaveFailedTx<RetryDepositAck>({ to: env.rc, exitCode: Errors.RecoveryNotFound });
    expect(round(env, 1).pendingDeposits).toEqual(0 as uint32);
    expect(balanceOf(env, owner)).toEqual(400 * A9);
}

get fun `test lost deposit ack blocks settle and is recovered by permissionless retry`() {
    val env = setup();
    val owner = user(env, "f6-lost-owner", 500 * A9);
    val relayer = testing.treasury("f6-lost-relayer").address;
    openRound(env, P0, 150800);
    val ticket = ticketOf(env, owner, 1);
    val did = depositIdOf(1, 1);

    // Execute the real message chain only up to TicketAddStake: the ack and the
    // cleanup message remain undelivered (simulates an ack lost on the way).
    val cursor = testing.createTraceIterationCursor(owner, stakeMessage(env, owner, 1, 100 * A9));
    expect(cursor.executeTill<TicketAddStake>({ to: ticket })).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });

    // State after the ticket booked the deposit but the controller never saw the ack.
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).pendingDeposits).toEqual(1 as uint32);
    val rec = pendingDeposit(env, did);
    expect(rec != null).toEqual(true);
    expect(rec!.roundId).toEqual(1 as uint32);
    expect(rec!.owner).toEqual(owner);
    expect(rec!.amountRaw).toEqual((100 * A9) as uint128);
    expect(rec!.isEarly).toEqual(true);
    expect(ticketDataAt(ticket).amountRaw).toEqual((100 * A9) as uint128);
    // The ticket now holds its replay record (data cell gains a dict ref).
    expect(ticketDataRefs(ticket)).toEqual(1);
    expect(ticketDataBits(ticket)).toEqual(1018);

    // Settlement and emergency abort stay locked while the deposit is unresolved.
    val settleAt = (T0 + STAKE_WINDOW + OBS_WINDOW) as uint32;
    testing.setNow(settleAt);
    val blocked = net.send(env.keeper, createMessage({
        bounce: true, value: ton("0.4"), dest: env.rc,
        body: SettleRound { queryId: 2, roundId: 1, qualifiedCandles: 12, candleHash: 0x1234 as uint256 },
    }));
    expect(blocked).toHaveFailedTx<SettleRound>({ to: env.rc, exitCode: Errors.DepositPending });

    // A forged ack from the owner (not the derived ticket) cannot clear the lock.
    val forgedAck = net.send(owner, createMessage({
        bounce: false, value: ton("0.01"), dest: env.rc,
        body: TicketAddStakeAck { queryId: 7, depositId: did, roundId: 1, owner },
    }));
    expect(forgedAck).toHaveSuccessfulTx<TicketAddStakeAck>({ to: env.rc });
    expect(round(env, 1).pendingDeposits).toEqual(1 as uint32);
    expect(pendingDeposit(env, did) != null).toEqual(true);

    // Underfunded retry is rejected before any message is sent.
    val poor = net.send(relayer, createMessage({
        bounce: true, value: ton("0.01"), dest: env.rc,
        body: RetryDepositAck { queryId: 77, depositId: did, roundId: 1, owner },
    }));
    expect(poor).toHaveFailedTx<RetryDepositAck>({ to: env.rc, exitCode: Errors.NotEnoughValue });
    // Wrong round / owner / depositId bindings are rejected cleanly.
    val wrongOwner = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_DEPOSIT_ACK_VALUE, dest: env.rc,
        body: RetryDepositAck { queryId: 77, depositId: did, roundId: 1, owner: env.teamWallet },
    }));
    expect(wrongOwner).toHaveFailedTx<RetryDepositAck>({ to: env.rc, exitCode: Errors.RecoveryNotFound });
    val wrongRound = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_DEPOSIT_ACK_VALUE, dest: env.rc,
        body: RetryDepositAck { queryId: 77, depositId: did, roundId: 2, owner },
    }));
    expect(wrongRound).toHaveFailedTx<RetryDepositAck>({ to: env.rc, exitCode: Errors.RecoveryNotFound });
    expect(round(env, 1).pendingDeposits).toEqual(1 as uint32);

    // Permissionless retry: controller probes the ticket, ticket re-emits the ack
    // without crediting again, controller clears the record and settles the ticket.
    val retry = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_DEPOSIT_ACK_VALUE, dest: env.rc,
        body: RetryDepositAck { queryId: 77, depositId: did, roundId: 1, owner },
    }));
    expect(retry).toHaveSuccessfulTx<RetryDepositAck>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<TicketDepositAckReq>({ from: env.rc, to: ticket });
    expect(retry).toHaveSuccessfulTx<TicketAddStakeAck>({
        from: ticket, to: env.rc,
        body: TicketAddStakeAck { queryId: 77, depositId: did, roundId: 1, owner }.toCell(),
    });
    expect(retry).toHaveSuccessfulTx<TicketDepositSettled>({
        from: env.rc, to: ticket, body: TicketDepositSettled { depositId: did }.toCell(),
    });
    // Confirmation never credits or pays out: amounts and balances are unchanged.
    val rvAfter = round(env, 1);
    expect(rvAfter.pendingDeposits).toEqual(0 as uint32);
    expect(rvAfter.totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(rvAfter.stakeCount).toEqual(1 as uint32);
    expect(pendingDeposit(env, did) == null).toEqual(true);
    expect(balanceOf(env, owner)).toEqual(400 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY);
    val td = ticketDataAt(ticket);
    expect(td.amountRaw).toEqual((100 * A9) as uint128);
    expect(td.earlyAmountRaw).toEqual((100 * A9) as uint128);
    expect(td.pending).toEqual(false);
    expect(ticketDataRefs(ticket)).toEqual(0);
    expect(ticketDataBits(ticket)).toEqual(1018);

    // Second retry is rejected (already settled) and cannot decrement again.
    val again = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_DEPOSIT_ACK_VALUE, dest: env.rc,
        body: RetryDepositAck { queryId: 78, depositId: did, roundId: 1, owner },
    }));
    expect(again).toHaveFailedTx<RetryDepositAck>({ to: env.rc, exitCode: Errors.RecoveryNotFound });
    expect(round(env, 1).pendingDeposits).toEqual(0 as uint32);

    // The stale original ack (left undelivered above) arriving late is ignored.
    val stale = cursor.executeAllRemaining();
    expect(stale).toHaveSuccessfulTx<TicketAddStakeAck>({ from: ticket, to: env.rc });
    expect(round(env, 1).pendingDeposits).toEqual(0 as uint32);
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(pendingDeposit(env, did) == null).toEqual(true);
    expect(balanceOf(env, owner)).toEqual(400 * A9);

    // With the lock cleared the round can now settle normally.
    val settleOk = net.send(env.keeper, createMessage({
        bounce: true, value: ton("0.4"), dest: env.rc,
        body: SettleRound { queryId: 3, roundId: 1, qualifiedCandles: 12, candleHash: 0x1234 as uint256 },
    }));
    expect(settleOk).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(round(env, 1).status).toEqual(STATUS_SUCCEEDED);
    expect(claim(env, owner, 1)).toHaveAllSuccessfulTxs();
}

get fun `test unbooked deposit probe emits no ack and duplicate TicketAddStake is idempotent`() {
    val env = setup();
    val owner = user(env, "f6-dup-owner", 500 * A9);
    val relayer = testing.treasury("f6-dup-relayer").address;
    openRound(env, P0, 150800);
    val ticket = ticketOf(env, owner, 1);
    val did = depositIdOf(1, 1);

    // Lost ack state for deposit #1.
    val cursor = testing.createTraceIterationCursor(owner, stakeMessage(env, owner, 1, 100 * A9));
    expect(cursor.executeTill<TicketAddStake>({ to: ticket })).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });

    // A retry for a never-booked depositId fails on the controller (no record).
    val neverBooked = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_DEPOSIT_ACK_VALUE, dest: env.rc,
        body: RetryDepositAck { queryId: 90, depositId: depositIdOf(1, 2), roundId: 1, owner },
    }));
    expect(neverBooked).toHaveFailedTx<RetryDepositAck>({ to: env.rc, exitCode: Errors.RecoveryNotFound });

    // Redelivering the same TicketAddStake from the controller must not credit
    // again; the ticket only re-emits the ack, which clears the pending record.
    val dup = net.send(env.rc, createMessage({
        bounce: false, value: ton("0.02"), dest: ticket,
        body: TicketAddStake { queryId: 7, depositId: did, roundId: 1, amountRaw: (100 * A9) as uint64, isEarly: true, owner },
    }));
    expect(dup).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    expect(dup).toHaveSuccessfulTx<TicketAddStakeAck>({ from: ticket, to: env.rc });
    expect(dup).toHaveSuccessfulTx<TicketDepositSettled>({ from: env.rc, to: ticket });
    expect(ticketDataAt(ticket).amountRaw).toEqual((100 * A9) as uint128);
    expect(ticketDataAt(ticket).earlyAmountRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).pendingDeposits).toEqual(0 as uint32);
    expect(balanceOf(env, owner)).toEqual(400 * A9);
    expect(pendingDeposit(env, did) == null).toEqual(true);
    expect(ticketDataRefs(ticket)).toEqual(0);

    // A probe to the ticket for an unknown deposit does not answer. Only the
    // controller may probe (a direct third-party probe fails NotTicket below).
    val direct = net.send(relayer, createMessage({
        bounce: false, value: VALUE_TICKET_MSG, dest: ticket,
        body: TicketDepositAckReq { queryId: 54, depositId: did, roundId: 1, owner },
    }));
    expect(direct).toHaveFailedTx<TicketDepositAckReq>({ to: ticket, exitCode: Errors.NotTicket });
    val probe = net.send(env.rc, createMessage({
        bounce: false, value: VALUE_TICKET_MSG, dest: ticket,
        body: TicketDepositAckReq { queryId: 55, depositId: did, roundId: 1, owner },
    }));
    expect(probe).toHaveSuccessfulTx<TicketDepositAckReq>({ to: ticket });
    expect(probe.findTransaction<TicketAddStakeAck>({ from: ticket, to: env.rc }) == null).toEqual(true);
}

get fun `test stale bounce for an already acknowledged deposit is ignored`() {
    val env = setup();
    val owner = user(env, "f6-bounce-owner", 500 * A9);
    openRound(env, P0, 150800);
    val ticket = ticketOf(env, owner, 1);
    val did = depositIdOf(1, 1);
    expect(stake(env, owner, 1, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    expect(round(env, 1).pendingDeposits).toEqual(0 as uint32);

    // Simulate a late RichBounce of TicketAddStake delivered from the real ticket
    // address for a deposit that is already acknowledged: must not roll back the
    // round totals or queue a refund.
    val originalBody = TicketAddStake {
        queryId: 7, depositId: did, roundId: 1, amountRaw: (100 * A9) as uint64, isEarly: true, owner,
    }.toCell();
    val richBody = beginCell()
        .storeUint(0xFFFFFFFE, 32)
        .storeUint(0, 8)
        .storeUint(0, 32)
        .storeRef(originalBody)
        .endCell();
    val staleBounce = createMessage({
        bounce: false, value: ton("0.2"), dest: env.rc, body: richBody,
    }).bounced();
    testing.processSingleTraceStep(ticket, staleBounce);

    val rv = round(env, 1);
    expect(rv.totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(rv.earlyStakeRaw).toEqual((100 * A9) as uint128);
    expect(rv.stakeCount).toEqual(1 as uint32);
    expect(rv.pendingDeposits).toEqual(0 as uint32);
    val aux = rcStorage(env).aux.load();
    expect(aux.failedPayouts.isEmpty()).toEqual(true);
    expect(pendingDeposit(env, did) == null).toEqual(true);
    expect(ticketDataAt(ticket).amountRaw).toEqual((100 * A9) as uint128);
}

get fun `test same user reusing queryId gets distinct deposit recovery records`() {
    val env = setup();
    val owner = user(env, "f6-reuse-owner", 500 * A9);
    val relayer = testing.treasury("f6-reuse-relayer").address;
    openRound(env, P0, 150800);
    val ticket = ticketOf(env, owner, 1);
    val d1 = depositIdOf(1, 1);
    val d2 = depositIdOf(1, 2);

    // First deposit settles normally.
    expect(stake(env, owner, 1, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    expect(pendingDeposit(env, d1) == null).toEqual(true);

    // Second deposit uses the same user transfer queryId (7) and loses its ack.
    val cursor = testing.createTraceIterationCursor(owner, stakeMessage(env, owner, 1, 100 * A9));
    expect(cursor.executeTill<TicketAddStake>({ to: ticket })).toHaveSuccessfulTx<TicketAddStake>({ to: ticket });
    expect(round(env, 1).pendingDeposits).toEqual(1 as uint32);
    val rec2 = pendingDeposit(env, d2);
    expect(rec2 != null).toEqual(true);
    expect(rec2!.owner).toEqual(owner);
    expect(rec2!.amountRaw).toEqual((100 * A9) as uint128);
    expect(pendingDeposit(env, d1) == null).toEqual(true);

    // Recovery is bound to the exact depositId; the older settled id cannot be reused.
    val wrong = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_DEPOSIT_ACK_VALUE, dest: env.rc,
        body: RetryDepositAck { queryId: 91, depositId: d1, roundId: 1, owner },
    }));
    expect(wrong).toHaveFailedTx<RetryDepositAck>({ to: env.rc, exitCode: Errors.RecoveryNotFound });
    val retry = net.send(relayer, createMessage({
        bounce: true, value: MIN_RETRY_DEPOSIT_ACK_VALUE, dest: env.rc,
        body: RetryDepositAck { queryId: 92, depositId: d2, roundId: 1, owner },
    }));
    expect(retry).toHaveSuccessfulTx<RetryDepositAck>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<TicketAddStakeAck>({
        from: ticket, to: env.rc,
        body: TicketAddStakeAck { queryId: 92, depositId: d2, roundId: 1, owner }.toCell(),
    });

    val rv = round(env, 1);
    expect(rv.pendingDeposits).toEqual(0 as uint32);
    expect(rv.totalStakeRaw).toEqual((200 * A9) as uint128);
    expect(rv.stakeCount).toEqual(2 as uint32);
    expect(ticketDataAt(ticket).amountRaw).toEqual((200 * A9) as uint128);
    expect(ticketDataAt(ticket).earlyAmountRaw).toEqual((200 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(300 * A9);
    expect(pendingDeposit(env, d1) == null).toEqual(true);
    expect(pendingDeposit(env, d2) == null).toEqual(true);
    expect(rcStorage(env).pendingDepositRecords.isEmpty()).toEqual(true);
    expect(ticketDataRefs(ticket)).toEqual(0);
    // The very first deposited principal was not doubled or refunded.
    expect(totalSupply(env)).toEqual(SUPPLY);
}
