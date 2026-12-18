// F4: ticket storage rent, empty-body top-ups, 0.1 GRAM reserve and 0.12 GRAM deposit gate.
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

get fun `test empty body top-up increases ticket balance without changing ticket data`() {
    val env = setup();
    val owner = user(env, "f4-topup-owner", 100 * A9);
    val rentPayer = testing.treasury("f4-rent-payer").address;
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    val ticket = ticketOf(env, owner, 1);
    val beforeHash = contractDataHash(ticket);
    val beforeBal = testing.getAccountBalance(ticket);
    expect(beforeBal).toEqual(TICKET_MIN_BALANCE);

    val topupOwner = net.send(owner, createMessage({
        bounce: false, value: ton("0.05"), dest: ticket,
    }));
    expect(topupOwner).toHaveSuccessfulTx({ to: ticket });
    val afterOwner = testing.getAccountBalance(ticket);
    expect(afterOwner > beforeBal + ton("0.049")).toEqual(true);
    expect(afterOwner <= beforeBal + ton("0.05")).toEqual(true);
    expect(contractDataHash(ticket)).toEqual(beforeHash);

    val topupOperator = net.send(rentPayer, createMessage({
        bounce: false, value: ton("0.03"), dest: ticket,
    }));
    expect(topupOperator).toHaveSuccessfulTx({ to: ticket });
    val afterOperator = testing.getAccountBalance(ticket);
    expect(afterOperator > afterOwner + ton("0.029")).toEqual(true);
    expect(contractDataHash(ticket)).toEqual(beforeHash);
    val td = ticketData(env, owner, 1);
    expect(td.pending).toEqual(false);
    expect(td.principalDone).toEqual(false);
    expect(td.amountRaw).toEqual((100 * A9) as uint128);
}

get fun `test ticket retains the 0.1 GRAM reserve after stake and after confirmed claim`() {
    val env = setup();
    val owner = user(env, "f4-reserve-owner", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    val ticket = ticketOf(env, owner, 1);
    expect(testing.getAccountBalance(ticket)).toEqual(TICKET_MIN_BALANCE);
    settleRound(env, 1, 8);
    val tx = claim(env, owner, 1);
    expect(tx).toHaveAllSuccessfulTxs();
    expect(rcStorage(env).aux.load().pendingTicketConfirms.isEmpty()).toEqual(true);
    expect(ticketData(env, owner, 1).pending).toEqual(false);
    expect(ticketData(env, owner, 1).principalDone).toEqual(true);
    expect(testing.getAccountBalance(ticket)).toEqual(TICKET_MIN_BALANCE);
    expect(balanceOf(env, owner)).toEqual(200 * A9);
}

get fun `test 0.12 GRAM deposit threshold accepts and 0.11 is tracked-refunded`() {
    val env = setup();
    val owner = user(env, "f4-threshold-owner", 500 * A9);
    openRound(env, P0, 150800);
    val wallet = walletOf(env.master, owner);

    val accepted = transfer(owner, wallet, env.rc, 100 * A9, ton("0.12"), stakePayload(1), ton("0.3"));
    expect(accepted).toHaveSuccessfulTx<TicketAddStake>({ to: ticketOf(env, owner, 1) });
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).stakeCount).toEqual(1 as uint32);
    expect(balanceOf(env, owner)).toEqual(400 * A9);

    val refunded = transfer(owner, wallet, env.rc, 100 * A9, ton("0.11"), stakePayload(1), ton("0.3"));
    expect(refunded).toHaveAllSuccessfulTxs();
    expect(refunded.findExternalOutMessage<EvDepositRefunded>({ from: env.rc }) != null).toEqual(true);
    val refundBody = refunded.findExternalOutMessage<EvDepositRefunded>({ from: env.rc })!.loadBody();
    expect(refundBody.recipient).toEqual(owner);
    expect(refundBody.amountRaw).toEqual((100 * A9) as uint128);
    expect(refunded).toHaveSuccessfulTx<A9TransferReceipt>({
        from: wallet, to: env.rc,
        body: A9TransferReceipt {
            queryId: USER_PAYOUT_QID_PREFIX | 1,
            jettonAmount: 100 * A9,
            senderWallet: env.rcWallet,
        }.toCell(),
    });
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);
    expect(round(env, 1).stakeCount).toEqual(1 as uint32);
    expect(balanceOf(env, owner)).toEqual(400 * A9);
    val aux = rcStorage(env).aux.load();
    expect(aux.nextPayoutId).toEqual(1 as uint32);
    expect(aux.inFlightPayouts.isEmpty()).toEqual(true);
    expect(aux.failedPayouts.isEmpty()).toEqual(true);
    expect(aux.pendingTicketConfirms.isEmpty()).toEqual(true);
}

get fun `test 12-year ticket with 0.1 GRAM reserve claims without extra top-up`() {
    val env = setup();
    val owner = user(env, "f4-12y-owner", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    val ticket = ticketOf(env, owner, 1);
    testing.setNow((T0 + 12 * 365 * 86400) as uint32);
    val tx = claim(env, owner, 1);
    expect(tx).toHaveAllSuccessfulTxs();
    val td = ticketDataAt(ticket);
    expect(td.principalDone).toEqual(true);
    expect(td.pending).toEqual(false);
    expect(td.rewardClaimedRaw).toEqual((500 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(600 * A9);
    val leftover = testing.getAccountBalance(ticket);
    expect(leftover > 0).toEqual(true);
    // Lock the shrunk safety margin: with 1270-byte ticket code, the 12y claim leaves ~0.00953 GRAM.
    expect(leftover < ton("0.011")).toEqual(true);
}

get fun `test 21-year ticket without top-up fails safely with principal intact`() {
    val env = setup();
    val owner = user(env, "f4-21y-fail", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    val ticket = ticketOf(env, owner, 1);
    testing.setNow((T0 + 21 * 365 * 86400) as uint32);
    val tx = claim(env, owner, 1);
    // 21 years of storage fees exceed the 0.1 GRAM base reserve: the ticket's
    // compute phase is skipped and aborted before any state change (safety
    // property unchanged; 1018-bit ticket data moves the boundary slightly).
    expect(tx).toHaveTx<TicketClaim>({ to: ticket, computePhaseSkipped: true });
    expect(tx.findExternalOutMessage<EvClaimed>({ from: env.rc }) == null).toEqual(true);
    // 21 years of rent exceeds the 0.1 GRAM reserve of the 1018-bit ticket:
    // the account is frozen before compute, so no principal or state moved.
    val frozen = testing.getAccountState(ticket)!.storage.state;
    expect(frozen is TlbAccountStateFrozen).toEqual(true);
    expect(balanceOf(env, owner)).toEqual(0 as coins);
    val aux = rcStorage(env).aux.load();
    expect(aux.inFlightPayouts.isEmpty()).toEqual(true);
    expect(aux.failedPayouts.isEmpty()).toEqual(true);
    expect(aux.pendingTicketConfirms.isEmpty()).toEqual(true);
}

get fun `test 21-year ticket claims in full after operator rent top-ups`() {
    val env = setup();
    val owner = user(env, "f4-21y-topup", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    val ticket = ticketOf(env, owner, 1);
    val ownerWallet = walletOf(env.master, owner);
    // Plain empty-body top-up keeps the ticket alive; TopUpTons tops up both Jetton wallets.
    expect(net.send(owner, createMessage({ bounce: false, value: ton("0.5"), dest: ticket })))
        .toHaveSuccessfulTx({ to: ticket });
    expect(net.send(owner, createMessage({ bounce: false, value: ton("1"), dest: ownerWallet, body: TopUpTons {} })))
        .toHaveSuccessfulTx<TopUpTons>({ to: ownerWallet });
    expect(net.send(owner, createMessage({ bounce: false, value: ton("1"), dest: env.rcWallet, body: TopUpTons {} })))
        .toHaveSuccessfulTx<TopUpTons>({ to: env.rcWallet });
    testing.setNow((T0 + 21 * 365 * 86400) as uint32);
    val tx = claim(env, owner, 1);
    expect(tx).toHaveAllSuccessfulTxs();
    val td = ticketDataAt(ticket);
    expect(td.principalDone).toEqual(true);
    expect(td.pending).toEqual(false);
    expect(td.rewardClaimedRaw).toEqual((500 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(600 * A9);
    expect(testing.getAccountBalance(ticket)).toEqual(TICKET_MIN_BALANCE);
    expect(rcStorage(env).aux.load().pendingTicketConfirms.isEmpty()).toEqual(true);
    expect(rcStorage(env).aux.load().inFlightPayouts.isEmpty()).toEqual(true);
}

get fun `test exhausted 28-year ticket freezes and claim fails safely without A9 loss`() {
    val env = setup();
    val owner = user(env, "f4-28y-frozen", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    val ticket = ticketOf(env, owner, 1);
    val beforeRcBal = balanceOf(env, env.rc);
    testing.setNow((T0 + 28 * 365 * 86400) as uint32);
    val tx = claim(env, owner, 1);
    expect(tx).toHaveTx<TicketClaim>({ to: ticket, computePhaseSkipped: true });
    expect(tx.findExternalOutMessage<EvClaimed>({ from: env.rc }) == null).toEqual(true);
    val state = testing.getAccountState(ticket);
    expect(state != null).toEqual(true);
    val st = state!.storage.state;
    expect(st is TlbAccountStateFrozen).toEqual(true);
    expect(balanceOf(env, owner)).toEqual(0 as coins);
    expect(balanceOf(env, env.rc)).toEqual(beforeRcBal);
    expect(rcStorage(env).aux.load().inFlightPayouts.isEmpty()).toEqual(true);
    expect(rcStorage(env).aux.load().failedPayouts.isEmpty()).toEqual(true);
}
