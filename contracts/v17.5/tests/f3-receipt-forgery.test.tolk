// F3: success receipts must carry the real sender wallet and cannot be forged by third parties.
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

get fun `test third-party real marker transfer receipt cannot clear controller inFlightPayouts`() {
    val env = setup();
    val alice = user(env, "f3-alice", 1000 * A9);
    val attacker = user(env, "f3-attacker", 500 * A9);
    openRound(env, P0, 150800);
    stake(env, alice, 1, 100 * A9);
    settleRound(env, 1, 12);
    val ticket = ticketOf(env, alice, 1);
    val aliceWallet = walletOf(env.master, alice);
    val attackerWallet = walletOf(env.master, attacker);

    val cursor = testing.createTraceIterationCursor(alice, createMessage({
        bounce: true,
        value: ton("0.22"),
        dest: ticket,
        body: TicketClaim { queryId: 3 },
    }));
    val part = cursor.executeTill<TicketClaimReq>({ to: env.rc });
    expect(part).toHaveSuccessfulTx<TicketClaimReq>({ to: env.rc });
    val inFlight = rcStorage(env).aux.load().inFlightPayouts.get(1);
    expect(inFlight.isFound).toEqual(true);
    val rec = inFlight.loadValue();
    expect(rec.recipient).toEqual(alice);
    expect(rec.amountRaw).toEqual((200 * A9) as uint128);

    // Attacker sends a real marker-tagged Jetton transfer to Alice with the same queryId/amount
    // and sendExcessesTo=controller. Alice's wallet emits A9TransferReceipt naming attacker's wallet.
    val qid = USER_PAYOUT_QID_PREFIX | 1;
    val forged = net.send(attacker, createMessage({
        bounce: true,
        value: ton("0.2"),
        dest: attackerWallet,
        body: AskToTransferMsg {
            queryId: qid,
            jettonAmount: 200 * A9,
            transferRecipient: alice,
            sendExcessesTo: env.rc,
            customPayload: null,
            forwardTonAmount: 0,
            forwardPayload: taggedMarkerPayload(),
        },
    }));
    expect(forged).toHaveSuccessfulTx<InternalTransferStep>({ from: attackerWallet, to: aliceWallet });
    expect(forged).toHaveSuccessfulTx<A9TransferReceipt>({
        from: aliceWallet, to: env.rc,
        body: A9TransferReceipt {
            queryId: qid,
            jettonAmount: 200 * A9,
            senderWallet: attackerWallet,
        }.toCell(),
    });
    // A receipt from a non-recipient-wallet sender is also rejected.
    val fake = net.send(attacker, createMessage({
        bounce: false,
        value: ton("0.05"),
        dest: env.rc,
        body: A9TransferReceipt {
            queryId: qid,
            jettonAmount: 200 * A9,
            senderWallet: env.rcWallet,
        },
    }));
    expect(fake).toHaveSuccessfulTx<A9TransferReceipt>({ from: attacker, to: env.rc });

    // The controller must keep the in-flight record untouched.
    val aux = rcStorage(env).aux.load();
    expect(aux.inFlightPayouts.get(1).isFound).toEqual(true);
    expect(aux.failedPayouts.isEmpty()).toEqual(true);
    expect(failedPayout(env, 1) == null).toEqual(true);
    expect(aux.pendingTicketConfirms.get(ticket).isFound).toEqual(true);
    expect(balanceOf(env, alice)).toEqual(1100 * A9); // alice already received attacker's 200 A9

    // Complete the genuine payout branch of the same claim trace; the real receipt clears it.
    val rest = cursor.executeAllRemaining();
    expect(rest).toHaveSuccessfulTx<A9TransferReceipt>({
        from: aliceWallet, to: env.rc,
        body: A9TransferReceipt {
            queryId: qid,
            jettonAmount: 200 * A9,
            senderWallet: env.rcWallet,
        }.toCell(),
    });
    val auxEnd = rcStorage(env).aux.load();
    expect(auxEnd.inFlightPayouts.isEmpty()).toEqual(true);
    expect(auxEnd.failedPayouts.isEmpty()).toEqual(true);
    expect(auxEnd.pendingTicketConfirms.isEmpty()).toEqual(true);
    expect(balanceOf(env, alice)).toEqual(1300 * A9);
    expect(balanceOf(env, attacker)).toEqual(300 * A9);
    expect(ticketData(env, alice, 1).principalDone).toEqual(true);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((100 * A9) as uint128);
}

get fun `test standard transfer returns excess while marker transfer emits senderWallet receipt`() {
    val env = setup();
    val alice = user(env, "f3-bob-alice", 500 * A9);
    val bob = testing.treasury("f3-bob").address;
    val aliceWallet = walletOf(env.master, alice);
    val bobWallet = walletOf(env.master, bob);

    // Standard TEP-74 transfer without the receipt marker -> ReturnExcessesBack.
    val standard = net.send(alice, createMessage({
        bounce: true,
        value: ton("0.15"),
        dest: aliceWallet,
        body: AskToTransferMsg {
            queryId: 7,
            jettonAmount: 100 * A9,
            transferRecipient: bob,
            sendExcessesTo: alice,
            customPayload: null,
            forwardTonAmount: 0,
            forwardPayload: emptyPayload(),
        },
    }));
    expect(standard).toHaveSuccessfulTx<ReturnExcessesBack>({
        from: bobWallet, to: alice, body: ReturnExcessesBack { queryId: 7 }.toCell(),
    });
    expect(standard).toNotHaveTx<A9TransferReceipt>({ from: bobWallet, to: alice });
    expect(balanceOf(env, alice)).toEqual(400 * A9);
    expect(balanceOf(env, bob)).toEqual(100 * A9);

    // Tagged inline marker (0 bit + marker) -> A9TransferReceipt naming alice's wallet.
    val tagged = net.send(alice, createMessage({
        bounce: true,
        value: ton("0.15"),
        dest: aliceWallet,
        body: AskToTransferMsg {
            queryId: 9,
            jettonAmount: 50 * A9,
            transferRecipient: bob,
            sendExcessesTo: alice,
            customPayload: null,
            forwardTonAmount: 0,
            forwardPayload: taggedMarkerPayload(),
        },
    }));
    expect(tagged).toHaveSuccessfulTx<A9TransferReceipt>({
        from: bobWallet, to: alice,
        body: A9TransferReceipt {
            queryId: 9,
            jettonAmount: 50 * A9,
            senderWallet: aliceWallet,
        }.toCell(),
    });
    expect(tagged).toNotHaveTx<ReturnExcessesBack>({ from: bobWallet, to: alice });
    expect(balanceOf(env, alice)).toEqual(350 * A9);
    expect(balanceOf(env, bob)).toEqual(150 * A9);

    // Raw marker tolerance (no leading Either inline tag).
    val raw = net.send(alice, createMessage({
        bounce: true,
        value: ton("0.15"),
        dest: aliceWallet,
        body: AskToTransferMsg {
            queryId: 10,
            jettonAmount: 10 * A9,
            transferRecipient: bob,
            sendExcessesTo: alice,
            customPayload: null,
            forwardTonAmount: 0,
            forwardPayload: rawMarkerPayload(),
        },
    }));
    expect(raw).toHaveSuccessfulTx<A9TransferReceipt>({
        from: bobWallet, to: alice,
        body: A9TransferReceipt {
            queryId: 10,
            jettonAmount: 10 * A9,
            senderWallet: aliceWallet,
        }.toCell(),
    });
    expect(balanceOf(env, alice)).toEqual(340 * A9);
    expect(balanceOf(env, bob)).toEqual(160 * A9);
}
