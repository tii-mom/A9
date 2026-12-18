// Cross-check the v17.4 public wire layout independently of the generated ABI.
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/types"
import "helpers"

get fun `test ordinary claim is exactly 96 bits and a new 1018 bit ticket records the payout`() {
    val env = setup();
    val owner = user(env, "ordinary", 100 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    settleRound(env, 1, 8);
    val ticket = ticketOf(env, owner, 1);
    val acct = testing.getAccountState(ticket)!.storage.state;
    assert (acct is TlbAccountStateActive) throw Errors.BadInput;
    val data = acct.stateInit.data!.beginParse();
    expect(data.remainingBitsCount()).toEqual(1018);
    expect(data.remainingRefsCount()).toEqual(0);
    val qid: uint64 = 0x0102030405060708;
    val plain = beginCell().storeUint(0x52540403, 32).storeUint(qid, 64).endCell();
    expect(TicketClaim { queryId: qid }.toCell().hash()).toEqual(plain.hash());
    val extraFlag = net.send(owner, createMessage({
        bounce: true, value: ton("0.22"), dest: ticket,
        body: beginCell().storeSlice(plain.beginParse()).storeUint(0, 1).endCell(),
    }));
    expect(extraFlag).toHaveFailedTx<TicketClaim>({ to: ticket, exitCode: Errors.BadInput });
    val extraRef = net.send(owner, createMessage({
        bounce: true, value: ton("0.22"), dest: ticket,
        body: beginCell().storeSlice(plain.beginParse()).storeRef(beginCell().endCell()).endCell(),
    }));
    expect(extraRef).toHaveFailedTx<TicketClaim>({ to: ticket, exitCode: Errors.BadInput });
    expect(ticketData(env, owner, 1).pending).toEqual(false);
    expect(balanceOf(env, owner)).toEqual(0 as coins);

    val result = net.send(owner, createMessage({
        bounce: true, value: ton("0.22"), dest: ticket, body: plain,
    }));
    expect(result).toHaveAllSuccessfulTxs();
    // v17.5: internal request/confirm/ack queryId is the ticket's confirmSeq (first request = 1),
    // independent of the user-supplied TicketClaim.queryId.
    val seq: uint64 = 1;
    val req = beginCell().storeUint(0x52540405, 32).storeUint(seq, 64)
        .storeAddress(owner).storeUint(1, 32).storeUint(100 * A9, 128).storeUint(0, 128)
        .storeUint(0, 1).storeUint(0, 128).endCell();
    expect(req.beginParse().remainingBitsCount()).toEqual(780);
    expect(result).toHaveSuccessfulTx<TicketClaimReq>({ from: ticket, to: env.rc, body: req });
    val confirm = beginCell().storeUint(0x52540402, 32).storeUint(seq, 64)
        .storeUint(100 * A9, 128).endCell();
    expect(confirm.beginParse().remainingBitsCount()).toEqual(224);
    expect(result).toHaveSuccessfulTx<TicketClaimConfirm>({ from: env.rc, to: ticket, body: confirm });
    expect(ticketData(env, owner, 1).rewardClaimedRaw).toEqual((100 * A9) as uint128);
    expect(balanceOf(env, owner)).toEqual(200 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY);
    expect(ticketData(env, owner, 1).pending).toEqual(false);
}

get fun `test exit confirms two stake amounts and no reward fields`() {
    val env = setup();
    val owner = user(env, "exit", 300 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    testing.setNow(T0 + EARLY_WINDOW);
    stake(env, owner, 1, 200 * A9);
    val result = earlyExit(env, owner, 1);
    expect(result).toHaveAllSuccessfulTxs();
    val confirm = beginCell().storeUint(0x52540408, 32).storeUint(1, 64)
        .storeUint(100 * A9, 128).storeUint(200 * A9, 128).endCell();
    expect(confirm.beginParse().remainingBitsCount()).toEqual(352);
    expect(result).toHaveSuccessfulTx<TicketExitConfirm>({
        from: env.rc, to: ticketOf(env, owner, 1), body: confirm,
    });
    val t = ticketData(env, owner, 1);
    expect(t.exited).toEqual(true);
    expect(t.amountRaw).toEqual(0 as uint128);
    expect(t.rewardClaimedRaw).toEqual(0 as uint128);
    expect(t.principalDone).toEqual(false);
    expect(balanceOf(env, owner)).toEqual(255 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY - 45 * A9);
}

get fun `test early exit rejects trailing bit or reference`() {
    val env = setup();
    val owner = user(env, "exit-shape", 300 * A9);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 100 * A9);
    val ticket = ticketOf(env, owner, 1);
    val plain = beginCell().storeUint(0x52540306, 32).storeUint(5, 64).endCell();
    val extraBit = net.send(owner, createMessage({
        bounce: true, value: ton("0.34"), dest: ticket,
        body: beginCell().storeSlice(plain.beginParse()).storeUint(0, 1).endCell(),
    }));
    expect(extraBit).toHaveFailedTx<TicketEarlyExit>({ to: ticket, exitCode: Errors.BadInput });
    val extraRef = net.send(owner, createMessage({
        bounce: true, value: ton("0.34"), dest: ticket,
        body: beginCell().storeSlice(plain.beginParse()).storeRef(beginCell().endCell()).endCell(),
    }));
    expect(extraRef).toHaveFailedTx<TicketEarlyExit>({ to: ticket, exitCode: Errors.BadInput });
    expect(ticketData(env, owner, 1).pending).toEqual(false);
    expect(ticketData(env, owner, 1).exited).toEqual(false);
    expect(balanceOf(env, owner)).toEqual(200 * A9);
}
