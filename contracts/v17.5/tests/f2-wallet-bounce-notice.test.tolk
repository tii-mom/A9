// F2: real second-hop Jetton transfer/burn bounces must notify the controller wallet owner.
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

get fun `test second-hop user payout bounce queues failedPayouts and recovers via RetryUserPayout`() {
    val env = setup();
    val alice = user(env, "f2-alice", 1000 * A9);
    val relayer = testing.treasury("f2-user-relayer").address;
    openRound(env, P0, 150800);
    stake(env, alice, 1, 100 * A9);
    settleRound(env, 1, 12);
    val ticket = ticketOf(env, alice, 1);
    val aliceWallet = walletOf(env.master, alice);
    val savedAliceWallet = shardSnapshot(aliceWallet);
    val beforeRcBal = balanceOf(env, env.rc);
    val beforeSupply = totalSupply(env);
    expect(balanceOf(env, alice)).toEqual(900 * A9);

    // Corrupt the recipient wallet so the controller's second-hop InternalTransferStep fails.
    corruptWalletMinter(env.master, alice, env.teamWallet);
    val txs = claim(env, alice, 1);

    expect(txs).toHaveSuccessfulTx<TicketClaimConfirm>({ from: env.rc, to: ticket });
    expect(txs).toHaveFailedTx<InternalTransferStep>({
        from: env.rcWallet, to: aliceWallet, exitCode: JettonErrors.NotValidWallet,
    });
    expect(txs).toHaveSuccessfulTx<A9TransferBounceNotice>({
        from: env.rcWallet, to: env.rc,
        body: A9TransferBounceNotice {
            queryId: USER_PAYOUT_QID_PREFIX | 1,
            jettonAmount: 200 * A9,
        }.toCell(),
    });
    expect(txs.findExternalOutMessage<EvUserPayoutQueued>({ from: env.rc }) != null).toEqual(true);
    val queued = txs.findExternalOutMessage<EvUserPayoutQueued>({ from: env.rc })!.loadBody();
    expect(queued.payoutId).toEqual(1 as uint32);
    expect(queued.recipient).toEqual(alice);
    expect(queued.amountRaw).toEqual((200 * A9) as uint128);
    expect(queued.reason).toEqual(PAYOUT_QUEUE_REASON_BOUNCE);

    // Ticket already confirmed the claim; A9 returned to the controller wallet and is queued.
    val td = ticketData(env, alice, 1);
    expect(td.principalDone).toEqual(true);
    expect(td.rewardClaimedRaw).toEqual((100 * A9) as uint128);
    expect(td.pending).toEqual(false);
    expect(balanceOf(env, alice)).toEqual(900 * A9);
    expect(balanceOf(env, env.rc)).toEqual(beforeRcBal);
    expect(totalSupply(env)).toEqual(beforeSupply);
    val rec = failedPayout(env, 1);
    expect(rec != null).toEqual(true);
    expect(rec!.recipient).toEqual(alice);
    expect(rec!.amountRaw).toEqual((200 * A9) as uint128);
    val aux = rcStorage(env).aux.load();
    expect(aux.nextPayoutId).toEqual(1 as uint32);
    expect(aux.inFlightPayouts.isEmpty()).toEqual(true);
    expect(aux.pendingTicketConfirms.isEmpty()).toEqual(true);

    // Restore the recipient wallet and recover permissionlessly.
    restoreShard(aliceWallet, savedAliceWallet);
    val retry = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_RETRY_USER_PAYOUT_VALUE,
        dest: env.rc,
        body: RetryUserPayout { queryId: 55, payoutId: 1 },
    }));
    expect(retry).toHaveSuccessfulTx<RetryUserPayout>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<A9TransferReceipt>({
        from: aliceWallet, to: env.rc,
        body: A9TransferReceipt {
            queryId: USER_PAYOUT_QID_PREFIX | 2,
            jettonAmount: 200 * A9,
            senderWallet: env.rcWallet,
        }.toCell(),
    });
    expect(retry.findExternalOutMessage<EvUserPayoutRecovered>({ from: env.rc }) != null).toEqual(true);
    expect(balanceOf(env, alice)).toEqual(1100 * A9);
    expect(failedPayout(env, 1) == null).toEqual(true);
    val auxEnd = rcStorage(env).aux.load();
    expect(auxEnd.nextPayoutId).toEqual(2 as uint32);
    expect(auxEnd.inFlightPayouts.isEmpty()).toEqual(true);
    expect(auxEnd.failedPayouts.isEmpty()).toEqual(true);
    expect(totalSupply(env)).toEqual(beforeSupply);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((100 * A9) as uint128);
}

get fun `test second-hop team release bounce records pendingTeamReleaseRaw and retries`() {
    val env = setup();
    val alice = user(env, "f2-team-alice", 1000 * A9);
    val relayer = testing.treasury("f2-team-relayer").address;
    // Pre-deploy the team wallet so the fault injection is possible before settle.
    transfer(env.treasury, env.treasuryWallet, env.teamWallet, 1 * A9, 0, emptyPayload(), ton("0.2"));
    openRound(env, P0, 150800);
    stake(env, alice, 1, 100 * A9);
    val teamWallet = walletOf(env.master, env.teamWallet);
    val savedTeamWallet = shardSnapshot(teamWallet);
    val beforeTeamBal = balanceOf(env, env.teamWallet);
    val beforeRcBal = balanceOf(env, env.rc);
    corruptWalletMinter(env.master, env.teamWallet, env.rc);

    val txs = settleRound(env, 1, 12);
    val settled = txs.findExternalOutMessage<EvRoundSettled>({ from: env.rc })!.loadBody();
    expect(settled.teamReleasedRaw > 0).toEqual(true);
    expect(txs).toHaveFailedTx<InternalTransferStep>({
        from: env.rcWallet, to: teamWallet, exitCode: JettonErrors.NotValidWallet,
    });
    expect(txs).toHaveSuccessfulTx<A9TransferBounceNotice>({
        from: env.rcWallet, to: env.rc,
        body: A9TransferBounceNotice {
            queryId: TEAM_QID_PREFIX | 1,
            jettonAmount: settled.teamReleasedRaw as coins,
        }.toCell(),
    });
    expect(pstate(env).pendingTeamReleaseRaw).toEqual(settled.teamReleasedRaw);
    expect(pstate(env).pendingBurnRaw).toEqual(0 as uint128);
    expect(balanceOf(env, env.teamWallet)).toEqual(beforeTeamBal);
    expect(balanceOf(env, env.rc)).toEqual(beforeRcBal);

    restoreShard(teamWallet, savedTeamWallet);
    val retry = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_SETTLE_VALUE,
        dest: env.rc,
        body: RetrySettlePayouts { queryId: 66 },
    }));
    expect(retry).toHaveSuccessfulTx<RetrySettlePayouts>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<InternalTransferStep>({ from: env.rcWallet, to: teamWallet });
    expect(retry).toHaveSuccessfulTx<A9TransferReceipt>({
        from: teamWallet, to: env.rc,
        body: A9TransferReceipt {
            queryId: TEAM_QID_PREFIX | 66,
            jettonAmount: settled.teamReleasedRaw as coins,
            senderWallet: env.rcWallet,
        }.toCell(),
    });
    expect(balanceOf(env, env.teamWallet)).toEqual(beforeTeamBal + (settled.teamReleasedRaw as coins));
    expect(balanceOf(env, env.rc)).toEqual(beforeRcBal - (settled.teamReleasedRaw as coins));
    expect(pstate(env).pendingTeamReleaseRaw).toEqual(0 as uint128);
    expect(pstate(env).pendingBurnRaw).toEqual(0 as uint128);
}

get fun `test second-hop burn bounce records pendingBurnRaw and retries without double burn`() {
    val env = setup();
    val alice = user(env, "f2-burn-alice", 1000 * A9);
    val relayer = testing.treasury("f2-burn-relayer").address;
    openRound(env, P0, 150800);
    stake(env, alice, 1, 100 * A9);
    val savedMaster = shardSnapshot(env.master);
    val beforeRcBal = balanceOf(env, env.rc);
    // Make the burn notification fail at the master (BalanceError), producing a real second-hop bounce.
    corruptMasterSupply(env.master, 0 as coins);

    val txs = settleRound(env, 1, 7);
    val settled = txs.findExternalOutMessage<EvRoundSettled>({ from: env.rc })!.loadBody();
    expect(settled.teamReleasedRaw).toEqual(0 as uint128);
    expect(settled.burnedRaw > 0).toEqual(true);
    expect(txs).toHaveSuccessfulTx<AskToBurnMsg>({ from: env.rc, to: env.rcWallet });
    expect(txs).toHaveFailedTx<BurnNotificationForMinter>({
        to: env.master, exitCode: JettonErrors.BalanceError,
    });
    expect(txs).toHaveSuccessfulTx<A9BurnBounceNotice>({
        from: env.rcWallet, to: env.rc,
        body: A9BurnBounceNotice {
            queryId: 2,
            jettonAmount: settled.burnedRaw as coins,
        }.toCell(),
    });
    expect(pstate(env).pendingBurnRaw).toEqual(settled.burnedRaw);
    expect(pstate(env).pendingTeamReleaseRaw).toEqual(0 as uint128);
    expect(balanceOf(env, env.rc)).toEqual(beforeRcBal);
    expect(totalSupply(env)).toEqual(0 as coins);

    restoreShard(env.master, savedMaster);
    val beforeSupply = totalSupply(env);
    expect(beforeSupply).toEqual(SUPPLY);
    val retry = net.send(relayer, createMessage({
        bounce: true,
        value: MIN_SETTLE_VALUE,
        dest: env.rc,
        body: RetrySettlePayouts { queryId: 66 },
    }));
    expect(retry).toHaveSuccessfulTx<RetrySettlePayouts>({ to: env.rc });
    expect(retry).toHaveSuccessfulTx<AskToBurnMsg>({ from: env.rc, to: env.rcWallet });
    expect(retry).toHaveSuccessfulTx<BurnNotificationForMinter>({ to: env.master });
    expect(totalSupply(env)).toEqual(beforeSupply - (settled.burnedRaw as coins));
    expect(balanceOf(env, env.rc)).toEqual(beforeRcBal - (settled.burnedRaw as coins));
    expect(pstate(env).pendingBurnRaw).toEqual(0 as uint128);
    expect(pstate(env).pendingTeamReleaseRaw).toEqual(0 as uint128);
    val aux = rcStorage(env).aux.load();
    expect(aux.inFlightPayouts.isEmpty()).toEqual(true);
    expect(aux.failedPayouts.isEmpty()).toEqual(true);
}
