// A9 协议 v17.4 本地模拟测试，核对轮次、票据、代币余额和总供应量。
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@contracts/jetton/storage"
import "@contracts/types"
import "helpers"

// 1. OpenRound 权限控制与 [1.30x, 2.00x] 动态价格走廊
get fun `test open round corridor 1.30x to 2.00x and access control`() {
    val env = setup();
    val stranger = testing.treasury("v17-stranger").address;

    expect(net.send(stranger, createMessage({
        bounce: true,
        value: ton("0.1"),
        dest: env.rc,
        body: OpenRound { queryId: 1, twap24hUsdE8: 0, targetPriceUsdE8: 150800 },
    }))).toHaveFailedTx<OpenRound>({ to: env.rc, exitCode: Errors.Unauthorized });

    // P0 = 116000 -> 1.30x = 150800, 2.00x = 232000
    expect(openRound(env, 0, 150799)).toHaveFailedTx<OpenRound>({ to: env.rc, exitCode: Errors.BadTargetPrice });
    expect(openRound(env, 0, 232001)).toHaveFailedTx<OpenRound>({ to: env.rc, exitCode: Errors.BadTargetPrice });

    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val r1 = round(env, 1);
    expect(r1.status).toEqual(STATUS_ACTIVE);
    expect(r1.targetPriceUsdE8).toEqual(150800 as uint128);
    expect(r1.rewardBudgetRaw).toEqual(ROUND_REWARD);
    expect(r1.vestingSeconds).toEqual(VESTING_SECONDS);
    expect(r1.earlyWindowSeconds).toEqual(EARLY_WINDOW);

    expect(openRound(env, 200000, 260000)).toHaveFailedTx<OpenRound>({ to: env.rc, exitCode: Errors.BadRoundStatus });
}

// 2. 前 6 小时和之后分开记账，分别核对本人和指定受益人的退款。
get fun `test first 6h split ledger anti-gaming and beneficiary staking`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val r1 = round(env, 1);

    val alice = user(env, "split-alice", 20000 * A9);
    val bob = user(env, "split-bob", 10000 * A9);
    val dave = testing.treasury("split-dave").address;

    stake(env, alice, 1, 100 * A9);
    stake(env, bob, 1, 2000 * A9);
    stakeFor(env, alice, dave, 1, 500 * A9);

    testing.setNow((r1.stakeOpenAt + (EARLY_WINDOW as uint64)) as uint32);
    stake(env, alice, 1, 10000 * A9);

    val ta = ticketData(env, alice, 1);
    expect(ta.earlyAmountRaw).toEqual((100 * A9) as uint128);
    expect(ta.lateAmountRaw).toEqual((10000 * A9) as uint128);
    expect(ta.amountRaw).toEqual((10100 * A9) as uint128);

    val tb = ticketData(env, bob, 1);
    expect(tb.earlyAmountRaw).toEqual((2000 * A9) as uint128);
    expect(tb.lateAmountRaw).toEqual(0 as uint128);

    val td = ticketData(env, dave, 1);
    expect(td.earlyAmountRaw).toEqual((500 * A9) as uint128);

    val rd = round(env, 1);
    expect(rd.totalStakeRaw).toEqual((12600 * A9) as uint128);
    expect(rd.earlyStakeRaw).toEqual((2600 * A9) as uint128);
    expect(rd.stakeCount).toEqual(4 as uint32);

    val supplyBefore = totalSupply(env);
    expect(settleRound(env, 1, 7)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });

    val aliceBalBefore = balanceOf(env, alice);
    expect(claim(env, alice, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 1) });
    expect(balanceOf(env, alice) - aliceBalBefore).toEqual(9095 * A9);

    val bobBalBefore = balanceOf(env, bob);
    expect(claim(env, bob, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, bob, 1) });
    expect(balanceOf(env, bob) - bobBalBefore).toEqual(1900 * A9);

    expect(claim(env, dave, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, dave, 1) });
    expect(balanceOf(env, dave)).toEqual(475 * A9);

    expect(claim(env, alice, 1)).toHaveFailedTx<TicketClaimReq>({ to: env.rc, exitCode: Errors.NothingToClaim });
    expect(ticketData(env, alice, 1).pending).toEqual(false);

    val expectedBurn = (((ROUND_REWARD + 1) / 2) + TEAM_ROUND + (1130 * A9 as uint128)) as coins;
    expect(supplyBefore - totalSupply(env)).toEqual(expectedBurn);
}

// 3. 提前解押退回 85%、销毁 15%，核对同轮重新锁仓以及封盘后的拒绝结果。
get fun `test early exit in lock window, blocked in push window, and re-entry`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val r1 = round(env, 1);

    val alice = user(env, "ee-alice", 10000 * A9);
    val bob = user(env, "ee-bob", 10000 * A9);

    stake(env, alice, 1, 2000 * A9);
    stake(env, bob, 1, 3000 * A9);

    val supBefore = totalSupply(env);
    val aliceBefore = balanceOf(env, alice);
    val exitTxs = earlyExit(env, alice, 1);
    expect(exitTxs).toHaveSuccessfulTx<TicketEarlyExit>({ to: ticketOf(env, alice, 1) });
    expect(exitTxs).toHaveSuccessfulTx<TicketExitConfirm>({
        from: env.rc, to: ticketOf(env, alice, 1),
        body: TicketExitConfirm { queryId: 1, exitedEarlyRaw: (2000 * A9) as uint128, exitedLateRaw: 0 }.toCell(),
    });
    expect(exitTxs.findTransaction<TicketClaimConfirm>({ from: env.rc }) == null).toEqual(true);
    expect(balanceOf(env, alice) - aliceBefore).toEqual(1700 * A9);
    expect(supBefore - totalSupply(env)).toEqual(300 * A9);

    val taAfter = ticketData(env, alice, 1);
    expect(taAfter.exited).toEqual(true);
    expect(taAfter.principalDone).toEqual(false);
    expect(taAfter.rewardClaimedRaw).toEqual(0 as uint128);
    expect(taAfter.amountRaw).toEqual(0 as uint128);
    expect(taAfter.earlyAmountRaw).toEqual(0 as uint128);
    expect(taAfter.pending).toEqual(false);

    val rdMid = round(env, 1);
    expect(rdMid.totalStakeRaw).toEqual((3000 * A9) as uint128);
    expect(rdMid.earlyStakeRaw).toEqual((3000 * A9) as uint128);

    testing.setNow((r1.stakeOpenAt + (EARLY_WINDOW as uint64) + 100) as uint32);
    stake(env, alice, 1, 1000 * A9);
    val taRe = ticketData(env, alice, 1);
    expect(taRe.exited).toEqual(false);
    expect(taRe.principalDone).toEqual(false);
    expect(taRe.rewardClaimedRaw).toEqual(0 as uint128);
    expect(taRe.earlyAmountRaw).toEqual(0 as uint128);
    expect(taRe.lateAmountRaw).toEqual((1000 * A9) as uint128);

    testing.setNow(r1.stakeCloseAt as uint32);
    expect(earlyExit(env, bob, 1)).toHaveFailedTx<TicketEarlyExitReq>({ to: env.rc, exitCode: Errors.LockClosed });
    expect(ticketData(env, bob, 1).pending).toEqual(false);
    expect(ticketData(env, bob, 1).amountRaw).toEqual((3000 * A9) as uint128);
}

// 4. 所有人提前解押变空轮 -> 原路退回未划拨用户池，不扣团队池，零销毁、不膨胀预算
get fun `test all early exited becomes empty round with zero burn and no budget inflation`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val alice = user(env, "empty-ee-alice", 2000 * A9);
    stake(env, alice, 1, 1000 * A9);
    expect(earlyExit(env, alice, 1)).toHaveSuccessfulTx<TicketEarlyExit>({ to: ticketOf(env, alice, 1) });
    expect(round(env, 1).totalStakeRaw).toEqual(0 as uint128);

    val supBeforeSettle = totalSupply(env);
    expect(settleRound(env, 1, 5)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(totalSupply(env)).toEqual(supBeforeSettle);
    expect(pstate(env).poolRemainingRaw).toEqual(REWARD_POOL);
    expect(pstate(env).carryRaw).toEqual(0 as uint128);
    expect(pstate(env).teamPoolRemainingRaw).toEqual(TEAM_POOL);
    expect(pstate(env).teamCarryRaw).toEqual(0 as uint128);

    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    expect(round(env, 2).rewardBudgetRaw).toEqual(ROUND_REWARD);
}

// 5. 全员 1:1 公平分奖，5x 封顶且超额全部滚存，两池按剩余轮数同步划拨。
get fun `test 1to1 equal split, 5x cap, carry rollover and proportional team release`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val r1 = round(env, 1);

    val alice = user(env, "cap-alice", 2000 * A9);
    val bob = user(env, "cap-bob", 2000 * A9);
    stake(env, alice, 1, 1000 * A9);
    testing.setNow((r1.stakeOpenAt + (EARLY_WINDOW as uint64) + 60) as uint32);
    stake(env, bob, 1, 1000 * A9);

    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    val settled = round(env, 1);
    expect(settled.status).toEqual(STATUS_SUCCEEDED);
    expect(settled.rewardBudgetRaw).toEqual((10000 * A9) as uint128);
    expect(pstate(env).carryRaw).toEqual(ROUND_REWARD - (10000 * A9 as uint128));

    val expectedTeam = ((TEAM_ROUND as int) * (10000 * A9 as int) / (ROUND_REWARD as int)) as coins;
    expect(balanceOf(env, env.teamWallet)).toEqual(expectedTeam);
    expect(pstate(env).teamPoolRemainingRaw).toEqual(TEAM_POOL - TEAM_ROUND);
    expect(pstate(env).teamCarryRaw).toEqual(TEAM_ROUND - (expectedTeam as uint128));

    // 第 2 轮两池均按剩余 2,434 轮取整，再各自加上全额滚存。
    val gross2 = (REWARD_POOL - ROUND_REWARD) / 2434 + (ROUND_REWARD - 10000 * A9);
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    expect(round(env, 2).rewardBudgetRaw).toEqual(gross2);
    stake(env, alice, 2, 1000 * A9);
    stake(env, bob, 2, 1000 * A9);
    val teamBefore2 = balanceOf(env, env.teamWallet);
    val carryBefore2 = pstate(env).teamCarryRaw;
    expect(settleRound(env, 2, 8)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    val teamBase2 = (TEAM_POOL - TEAM_ROUND) / 2434;
    val budget2 = round(env, 2).rewardBudgetRaw;
    val expectedTeam2 = (((teamBase2 + carryBefore2) as int) * (10000 * A9 as int) / (gross2 as int)) as coins;
    expect(budget2).toEqual((10000 * A9) as uint128);
    expect(balanceOf(env, env.teamWallet) - teamBefore2).toEqual(expectedTeam2);
    expect(pstate(env).teamPoolRemainingRaw).toEqual(TEAM_POOL - TEAM_ROUND - teamBase2);
    expect(pstate(env).teamCarryRaw).toEqual(teamBase2 + carryBefore2 - expectedTeam2);

    val pa = preview(env, 1, 1000 * A9 as uint128);
    expect(pa.totalRewardRaw).toEqual((5000 * A9) as uint128);
    expect(pa.immediateRaw).toEqual((1000 * A9) as uint128);
    expect(pa.lockedRaw).toEqual((4000 * A9) as uint128);
}

// 6. 本金与 20% 奖金立即可领，分次领取和到期一次领完的总额相同。
get fun `test 14d linear vesting and full payment after maturity without burning`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val alice = user(env, "vest-alice", 1000 * A9);
    val bob = user(env, "vest-bob", 1000 * A9);
    stake(env, alice, 1, 1000 * A9);
    stake(env, bob, 1, 1000 * A9);

    expect(settleRound(env, 1, 10)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    val tSettle = round(env, 1).settledAt;

    expect(claim(env, alice, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 1) });
    expect(balanceOf(env, alice)).toEqual(2000 * A9);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((1000 * A9) as uint128);

    testing.setNow((tSettle + (VESTING_SECONDS as uint64) / 2) as uint32);
    expect(claim(env, alice, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 1) });
    expect(balanceOf(env, alice)).toEqual(4000 * A9);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((3000 * A9) as uint128);

    testing.setNow((tSettle + (VESTING_SECONDS as uint64) + 10) as uint32);
    val supBeforeBob = totalSupply(env);
    expect(claim(env, bob, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, bob, 1) });
    expect(balanceOf(env, bob)).toEqual(6000 * A9);
    expect(totalSupply(env)).toEqual(supBeforeBob);
    expect(ticketData(env, bob, 1).rewardClaimedRaw).toEqual((5000 * A9) as uint128);

    val supBeforeAlice = totalSupply(env);
    expect(claim(env, alice, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 1) });
    expect(balanceOf(env, alice)).toEqual(6000 * A9);
    expect(totalSupply(env)).toEqual(supBeforeAlice);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((5000 * A9) as uint128);
}

// 7. v17.3 两种旧消息均不可消费新票据。先检查旧消息被拒，再用新消息领取同一额度。
struct (0x52540303) LegacyTicketClaim {
    queryId: uint64
    discount: bool
}

fun checkLegacyClaimRejected(env: Env, owner: address, discount: bool) {
    val ticket = ticketOf(env, owner, 1);
    val beforeTicket = contractDataHash(ticket);
    val beforeController = contractDataHash(env.rc);
    val beforeOwner = balanceOf(env, owner);
    val beforeReserve = balanceOf(env, env.rc);
    val beforeSupply = totalSupply(env);
    val txs = net.send(owner, createMessage({
        bounce: true, value: ton("0.34"), dest: ticket,
        body: LegacyTicketClaim { queryId: 4, discount },
    }));
    expect(txs).toHaveFailedTx<LegacyTicketClaim>({ to: ticket, exitCode: Errors.UnknownMessage });
    expect(txs.findTransaction<TicketClaimReq>({ to: env.rc }) == null).toEqual(true);
    expect(txs.findExternalOutMessage<EvClaimed>({ from: env.rc }) == null).toEqual(true);
    expect(contractDataHash(ticket)).toEqual(beforeTicket);
    expect(contractDataHash(env.rc)).toEqual(beforeController);
    expect(balanceOf(env, owner)).toEqual(beforeOwner);
    expect(balanceOf(env, env.rc)).toEqual(beforeReserve);
    expect(totalSupply(env)).toEqual(beforeSupply);
}

get fun `test both v17.3 claim flags leave a fresh and partially claimed v17.4 ticket unchanged`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val alice = user(env, "legacy-claim-alice", 1000 * A9);
    stake(env, alice, 1, 1000 * A9);
    expect(settleRound(env, 1, 9)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    val start = round(env, 1).settledAt as uint32;
    val reserve = balanceOf(env, env.rc);

    checkLegacyClaimRejected(env, alice, false);
    checkLegacyClaimRejected(env, alice, true);
    expect(claim(env, alice, 1)).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, alice)).toEqual(2000 * A9);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((1000 * A9) as uint128);
    expect(totalSupply(env)).toEqual(SUPPLY);

    testing.setNow(start + VESTING_SECONDS / 2);
    checkLegacyClaimRejected(env, alice, false);
    checkLegacyClaimRejected(env, alice, true);
    expect(claim(env, alice, 1)).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, alice)).toEqual(4000 * A9);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((3000 * A9) as uint128);
    expect(totalSupply(env)).toEqual(SUPPLY);

    testing.setNow(start + VESTING_SECONDS);
    expect(claim(env, alice, 1)).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, alice)).toEqual(6000 * A9);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((5000 * A9) as uint128);
    expect(reserve - balanceOf(env, env.rc)).toEqual(6000 * A9);
    expect(totalSupply(env)).toEqual(SUPPLY);
    expect(claim(env, alice, 1)).toHaveFailedTx<TicketClaimReq>({ to: env.rc, exitCode: Errors.NothingToClaim });
}

// 8. 冲价结束 7 天后中止，核对全额本金退款与下轮预算。
get fun `test 7d abort timeout full 100% principal refund without stop-loss or budget inflation`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val r1 = round(env, 1);
    val alice = user(env, "abort-alice", 5000 * A9);
    testing.setNow((r1.stakeOpenAt + (EARLY_WINDOW as uint64) + 10) as uint32);
    stake(env, alice, 1, 5000 * A9);

    testing.setNow((r1.stakeCloseAt + (OBS_WINDOW as uint64) + (ABORT_TIMEOUT as uint64) - 1) as uint32);
    expect(net.send(alice, createMessage({
        bounce: true, value: ton("0.1"), dest: env.rc, body: AbortRound { queryId: 1 },
    }))).toHaveFailedTx<AbortRound>({ to: env.rc, exitCode: Errors.TooEarly });

    testing.setNow((r1.stakeCloseAt + (OBS_WINDOW as uint64) + (ABORT_TIMEOUT as uint64)) as uint32);
    expect(net.send(alice, createMessage({
        bounce: true, value: ton("0.1"), dest: env.rc, body: AbortRound { queryId: 2 },
    }))).toHaveSuccessfulTx<AbortRound>({ to: env.rc });

    expect(round(env, 1).status).toEqual(STATUS_ABORTED);
    expect(pstate(env).poolRemainingRaw).toEqual(REWARD_POOL);
    expect(pstate(env).carryRaw).toEqual(0 as uint128);

    expect(claim(env, alice, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 1) });
    expect(balanceOf(env, alice)).toEqual(5000 * A9);
    expect(ticketData(env, alice, 1).principalDone).toEqual(true);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual(0 as uint128);

    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    expect(round(env, 2).rewardBudgetRaw).toEqual(ROUND_REWARD);
}

// 9. 核对本组附带足额网络费的无效入金退款。
get fun `test invalid deposits below 100 A9, self-beneficiary, or after close are refunded`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val alice = user(env, "ref-alice", 5000 * A9);

    stake(env, alice, 1, 99 * A9);
    expect(balanceOf(env, alice)).toEqual(5000 * A9);
    expect(round(env, 1).totalStakeRaw).toEqual(0 as uint128);

    // 禁止填 RoundController / rcWallet / JettonMaster 作为代投受益人
    stakeFor(env, alice, env.rc, 1, 200 * A9);
    expect(balanceOf(env, alice)).toEqual(5000 * A9);
    stakeFor(env, alice, env.rcWallet, 1, 200 * A9);
    expect(balanceOf(env, alice)).toEqual(5000 * A9);
    stakeFor(env, alice, env.master, 1, 200 * A9);
    expect(balanceOf(env, alice)).toEqual(5000 * A9);

    stake(env, alice, 1, 100 * A9);
    expect(balanceOf(env, alice)).toEqual(4900 * A9);
    expect(round(env, 1).totalStakeRaw).toEqual((100 * A9) as uint128);

    stake(env, alice, 2, 500 * A9);
    expect(balanceOf(env, alice)).toEqual(4900 * A9);

    testing.setNow(round(env, 1).stakeCloseAt as uint32);
    stake(env, alice, 1, 500 * A9);
    expect(balanceOf(env, alice)).toEqual(4900 * A9);
}

// 10. 三笔本金的最小单位数均为奇数，核对未通关后的领取请求。
get fun `test failed round integer rounding solvency across odd multi-user stakes`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val r1 = round(env, 1);

    val u1 = user(env, "odd-u1", 200 * A9);
    val u2 = user(env, "odd-u2", 200 * A9);
    val u3 = user(env, "odd-u3", 200 * A9);
    val s1: coins = (100 * A9) + 3333;
    val s2: coins = (100 * A9) + 7777;
    val s3: coins = (100 * A9) + 9999;

    stake(env, u1, 1, s1);
    stake(env, u2, 1, s2);
    testing.setNow((r1.stakeOpenAt + (EARLY_WINDOW as uint64) + 1) as uint32);
    stake(env, u3, 1, s3);

    expect(settleRound(env, 1, 3)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    expect(claim(env, u1, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, u1, 1) });
    expect(claim(env, u2, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, u2, 1) });
    expect(claim(env, u3, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, u3, 1) });
}

// 11. 第一轮通关、第二轮未通关，分别核对前轮到期领取和后轮退款。
get fun `test multi-round progression preserves prior round 14d linear vesting`() {
    val env = setup();
    val alice = user(env, "multi-alice", 5000 * A9);

    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, alice, 1, 1000 * A9);
    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });
    val t1 = round(env, 1).settledAt;

    expect(openRound(env, 160000, 208000)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    stake(env, alice, 2, 1000 * A9);
    expect(settleRound(env, 2, 4)).toHaveSuccessfulTx<SettleRound>({ to: env.rc });

    testing.setNow((t1 + (VESTING_SECONDS as uint64) + 60) as uint32);
    val bal0 = balanceOf(env, alice);
    expect(claim(env, alice, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 1) });
    expect(balanceOf(env, alice) - bal0).toEqual(6000 * A9);
    expect(ticketData(env, alice, 1).rewardClaimedRaw).toEqual((5000 * A9) as uint128);

    val bal1 = balanceOf(env, alice);
    expect(claim(env, alice, 2)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 2) });
    expect(balanceOf(env, alice) - bal1).toEqual(950 * A9);
    expect(ticketData(env, alice, 2).rewardClaimedRaw).toEqual(0 as uint128);
    expect(ticketData(env, alice, 2).principalDone).toEqual(true);
}

// 12. 权限校验、Gas 不足校验与 RetrySettlePayouts 无待重试报错
get fun `test auth guards, dual-action gas checks and retry guard`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val alice = user(env, "guard-alice", 1000 * A9);
    val stranger = testing.treasury("guard-stranger").address;
    stake(env, alice, 1, 1000 * A9);

    expect(net.send(alice, createMessage({
        bounce: true, value: ton("0.22"), dest: ticketOf(env, alice, 1), body: TicketEarlyExit { queryId: 9 },
    }))).toHaveFailedTx<TicketEarlyExit>({ to: ticketOf(env, alice, 1), exitCode: Errors.NotEnoughValue });

    expect(net.send(stranger, createMessage({
        bounce: true, value: ton("0.34"), dest: ticketOf(env, alice, 1), body: TicketEarlyExit { queryId: 10 },
    }))).toHaveFailedTx<TicketEarlyExit>({ to: ticketOf(env, alice, 1), exitCode: Errors.NotOwner });

    expect(net.send(stranger, createMessage({
        bounce: true, value: ton("0.35"), dest: env.rc, body: RetrySettlePayouts { queryId: 11 },
    }))).toHaveFailedTx<RetrySettlePayouts>({ to: env.rc, exitCode: Errors.NothingToRetry });
}

// 13. 解押确认前又有追加锁仓，分两次核对票据的早、晚两段剩余本金。
get fun `test concurrent TicketAddStake during in-flight EarlyExit preserves new stake`() {
    val env = setup();
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({ to: env.rc });
    val r1 = round(env, 1);
    val alice = user(env, "race-alice", 10000 * A9);

    stake(env, alice, 1, 1000 * A9);
    testing.setNow((r1.stakeOpenAt + (EARLY_WINDOW as uint64) + 60) as uint32);
    stake(env, alice, 1, 500 * A9);
    val ticketAddr = ticketOf(env, alice, 1);

    // Start a real exit request but pause after the ticket accepted it (snapshot early=1000, late=500).
    val cursor = testing.createTraceIterationCursor(alice, createMessage({
        bounce: true, value: ton("0.34"), dest: ticketAddr, body: TicketEarlyExit { queryId: 5 },
    }));
    expect(cursor.executeTill<TicketEarlyExit>({ to: ticketAddr })).toHaveSuccessfulTx<TicketEarlyExit>({ to: ticketAddr });
    expect(ticketData(env, alice, 1).pending).toEqual(true);
    expect(ticketConfirmSeq(ticketAddr)).toEqual(1 as uint64);

    // New 2000 A9 arrives after the request snapshot but before its confirm.
    expect(stake(env, alice, 1, 2000 * A9)).toHaveSuccessfulTx<TicketAddStake>({ to: ticketAddr });
    val beforeConfirm = ticketData(env, alice, 1);
    expect(beforeConfirm.earlyAmountRaw).toEqual((1000 * A9) as uint128);
    expect(beforeConfirm.lateAmountRaw).toEqual((2500 * A9) as uint128);

    val rest = cursor.executeAllRemaining();
    expect(rest).toHaveSuccessfulTx<TicketExitConfirm>({
        from: env.rc, to: ticketAddr,
        body: TicketExitConfirm {
            queryId: 1,
            exitedEarlyRaw: (1000 * A9) as uint128,
            exitedLateRaw: (500 * A9) as uint128,
        }.toCell(),
    });
    val afterPartial = ticketData(env, alice, 1);
    expect(afterPartial.earlyAmountRaw).toEqual(0 as uint128);
    expect(afterPartial.lateAmountRaw).toEqual((2000 * A9) as uint128);
    expect(afterPartial.amountRaw).toEqual((2000 * A9) as uint128);
    expect(afterPartial.exited).toEqual(false);
    expect(afterPartial.pending).toEqual(false);
    expect(afterPartial.principalDone).toEqual(false);
    expect(afterPartial.rewardClaimedRaw).toEqual(0 as uint128);

    // A second real exit request uses confirmSeq=2 and removes the preserved 2000 A9.
    expect(earlyExit(env, alice, 1)).toHaveAllSuccessfulTxs();
    val afterFull = ticketData(env, alice, 1);
    expect(afterFull.amountRaw).toEqual(0 as uint128);
    expect(afterFull.exited).toEqual(true);
    expect(afterFull.principalDone).toEqual(false);
    expect(afterFull.rewardClaimedRaw).toEqual(0 as uint128);
}

fun control(env: Env, sender: address, body: cell): SendResultList {
    return net.send(sender, createMessage({ bounce: true, value: ton("0.1"), dest: env.rc, body }));
}

get fun `test cancel empty round and reject occupied round`() {
    val env = setup();
    openRound(env, 0, 150800);
    val cancel = CancelEmptyRound { queryId: 1 }.toCell();
    expect(control(env, env.keeper, cancel)).toHaveFailedTx<CancelEmptyRound>({to: env.rc, exitCode: Errors.Unauthorized});
    expect(control(env, env.roundOpener, cancel)).toHaveSuccessfulTx<CancelEmptyRound>({to: env.rc});
    expect(pstate(env).carryRaw).toEqual(0 as uint128);
    expect(pstate(env).poolRemainingRaw).toEqual(REWARD_POOL);
    expect(round(env, 1).status).toEqual(STATUS_ABORTED);
    openRound(env, P0, 150800);
    stake(env, user(env, "occupied", MIN_STAKE as coins), 2, MIN_STAKE as coins);
    expect(control(env, env.roundOpener, cancel)).toHaveFailedTx<CancelEmptyRound>({to: env.rc, exitCode: Errors.RoundNotEmpty});
}

// 14. 紧急中止严格限缩至 24H 锁仓期，进入 12H 冲价观察期后抛 Errors.LockClosed
get fun `test emergency refund works in lock window and rejects during observation`() {
    val env = setup();
    openRound(env, 0, 150800);
    val owner = user(env, "emergency", MIN_STAKE as coins);
    stake(env, owner, 1, MIN_STAKE as coins);
    val body = EmergencyAbortRound { queryId: 1 }.toCell();
    expect(control(env, env.keeper, body)).toHaveFailedTx<EmergencyAbortRound>({to: env.rc, exitCode: Errors.Unauthorized});
    expect(control(env, env.roundOpener, body)).toHaveSuccessfulTx<EmergencyAbortRound>({to: env.rc});
    expect(claim(env, owner, 1)).toHaveAllSuccessfulTxs();
    expect(balanceOf(env, owner)).toEqual(MIN_STAKE as coins);
    expect(ticketData(env, owner, 1).principalDone).toEqual(true);
    expect(ticketData(env, owner, 1).rewardClaimedRaw).toEqual(0 as uint128);
    expect(claim(env, owner, 1)).toHaveFailedTx<TicketClaimReq>({ to: env.rc, exitCode: Errors.NothingToClaim });
    expect(balanceOf(env, owner)).toEqual(MIN_STAKE as coins);
    expect(totalSupply(env)).toEqual(SUPPLY);
    expect(pstate(env).carryRaw).toEqual(0 as uint128);
    expect(pstate(env).poolRemainingRaw).toEqual(REWARD_POOL);
    expect(pstate(env).teamPoolRemainingRaw).toEqual(TEAM_POOL);

    // 第 2 轮进入观察期后必须拒绝紧急中止
    openRound(env, P0, 150800);
    stake(env, owner, 2, MIN_STAKE as coins);
    testing.setNow(round(env, 2).stakeCloseAt as uint32);
    expect(control(env, env.roundOpener, body)).toHaveFailedTx<EmergencyAbortRound>({to: env.rc, exitCode: Errors.LockClosed});
    expect(round(env, 2).status).toEqual(STATUS_ACTIVE);
}

// 15. 角色时间锁两步交接（新 roundOpener 必须链上确认）+ 非法地址校验 + 治理只读视图
get fun `test two-step role rotation timelock, validation and governance getter`() {
    val env = setup();
    val gov0 = govConfig(env);
    expect(gov0.keeper).toEqual(env.keeper);
    expect(gov0.roundOpener).toEqual(env.roundOpener);
    expect(gov0.teamWallet).toEqual(env.teamWallet);
    expect(gov0.treasury).toEqual(env.treasury);
    expect(gov0.roleTimelockSeconds).toEqual(172800 as uint32);

    // 禁止把角色设为主控自身 / rcWallet / JettonMaster
    expect(control(env, env.roundOpener, ProposeRoleUpdate { queryId: 1, keeper: env.rc, roundOpener: env.keeper, teamWallet: env.teamWallet }.toCell()))
        .toHaveFailedTx<ProposeRoleUpdate>({to: env.rc, exitCode: Errors.InvalidRoleAddress});
    expect(control(env, env.roundOpener, ProposeRoleUpdate { queryId: 2, keeper: env.keeper, roundOpener: env.rcWallet, teamWallet: env.teamWallet }.toCell()))
        .toHaveFailedTx<ProposeRoleUpdate>({to: env.rc, exitCode: Errors.InvalidRoleAddress});

    val propose = ProposeRoleUpdate { queryId: 1, keeper: env.teamWallet, roundOpener: env.keeper, teamWallet: env.treasury }.toCell();
    val accept = AcceptRoleUpdate { queryId: 5 }.toCell();
    val execute = ExecuteRoleUpdate { queryId: 2 }.toCell();

    control(env, env.roundOpener, propose);
    expect(control(env, env.roundOpener, propose)).toHaveFailedTx<ProposeRoleUpdate>({to: env.rc, exitCode: Errors.UpdateAlreadyPending});
    control(env, env.roundOpener, CancelRoleUpdate { queryId: 3 }.toCell());
    expect(control(env, env.roundOpener, execute)).toHaveFailedTx<ExecuteRoleUpdate>({to: env.rc, exitCode: Errors.NoPendingUpdate});

    openRound(env, 0, 150800);
    control(env, env.roundOpener, propose);
    val proposal = net.runGetMethod<Cell<PendingRoleUpdate>?>(env.rc, "get_pending_role_update");
    val account = testing.getAccountState(env.rc)!.storage.state;
    assert (account is TlbAccountStateActive) throw Errors.BadInput;
    val root = account.stateInit.data!.beginParse();
    expect(root.remainingBitsCount()).toEqual(978); // 含已结算计划轮数 uint16 与入金记录 map 标志位
    expect(root.remainingRefsCount() <= 4).toEqual(true);
    expect((proposal! as cell).beginParse().remainingBitsCount()).toEqual(866);
    expect(proposal!.load().executeAfter).toEqual((T0 + 172800) as uint64);
    expect(proposal!.load().newOpenerAccepted).toEqual(false);

    expect(control(env, env.roundOpener, execute)).toHaveFailedTx<ExecuteRoleUpdate>({to: env.rc, exitCode: Errors.RoleUpdateNotAccepted});

    // 非新 roundOpener 不得确认接任
    expect(control(env, env.teamWallet, accept)).toHaveFailedTx<AcceptRoleUpdate>({to: env.rc, exitCode: Errors.Unauthorized});
    expect(control(env, env.keeper, accept)).toHaveSuccessfulTx<AcceptRoleUpdate>({to: env.rc});
    expect(control(env, env.roundOpener, execute)).toHaveFailedTx<ExecuteRoleUpdate>({to: env.rc, exitCode: Errors.TooEarly});

    testing.setNow(T0 + 172800);
    expect(control(env, env.roundOpener, execute)).toHaveFailedTx<ExecuteRoleUpdate>({to: env.rc, exitCode: Errors.BadRoundStatus});
    control(env, env.roundOpener, CancelEmptyRound { queryId: 4 }.toCell());
    expect(control(env, env.roundOpener, execute)).toHaveSuccessfulTx<ExecuteRoleUpdate>({to: env.rc});

    val gov1 = govConfig(env);
    expect(gov1.keeper).toEqual(env.teamWallet);
    expect(gov1.roundOpener).toEqual(env.keeper);
    expect(gov1.teamWallet).toEqual(env.treasury);
    expect(control(env, env.roundOpener, propose)).toHaveFailedTx<ProposeRoleUpdate>({to: env.rc, exitCode: Errors.Unauthorized});
    expect(control(env, env.keeper, propose)).toHaveSuccessfulTx<ProposeRoleUpdate>({to: env.rc});
}

// 16. 在开轮前分批注资，累计上限分别核对。
get fun `test funding starts at zero and treasury can top up across batches before opening`() {
    val env = setup(0, 0);
    val reward: uint128 = 2 * ROUND_REWARD;
    val team: uint128 = 2 * TEAM_ROUND;
    val initial: coins = (reward + team) as coins;
    expect(openRound(env, P0, 150800)).toHaveFailedTx<OpenRound>({to: env.rc, exitCode: Errors.BudgetNotReady});

    val unrelated = user(env, "unauthorized-funder", 100 * A9);
    transfer(unrelated, walletOf(env.master, unrelated), env.rc, 100 * A9, ton("0.15"),
        topUpPayload(100 * A9, 0), ton("0.4"));
    expect(balanceOf(env, unrelated)).toEqual(100 * A9);
    expect(pstate(env).poolRemainingRaw).toEqual(0 as uint128);

    // 第 1 批：treasury 直充
    transfer(env.treasury, env.treasuryWallet, env.rc, initial, ton("0.15"), topUpPayload(reward, team), ton("0.4"));
    expect(balanceOf(env, env.rc)).toEqual(initial);
    expect(pstate(env).poolRemainingRaw).toEqual(reward);
    expect(pstate(env).teamPoolRemainingRaw).toEqual(team);

    // 第 2 批：treasury 仍可直接追充
    transfer(env.treasury, env.treasuryWallet, env.rc, ROUND_REWARD as coins, ton("0.15"), topUpPayload(ROUND_REWARD, 0), ton("0.4"));
    expect(pstate(env).poolRemainingRaw).toEqual(reward + ROUND_REWARD);

    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    expect(round(env, 1).rewardBudgetRaw).toEqual((reward + ROUND_REWARD) / 2435);
}

get fun `test cumulative reward and team funding limits reject excess and return funds`() {
    val env = setup(REWARD_POOL - MIN_STAKE, TEAM_POOL - MIN_STAKE);
    val wallet = walletOf(env.master, env.roundOpener);
    transfer(env.treasury, env.treasuryWallet, env.roundOpener, (4 * MIN_STAKE) as coins, 0, emptyPayload(), ton("0.2"));
    // 在允许补资的窗口验证上限，避免开轮期间的退款掩盖超额拒绝。
    transfer(env.roundOpener, wallet, env.rc, (2 * MIN_STAKE) as coins, ton("0.15"),
        topUpPayload(MIN_STAKE, MIN_STAKE), ton("0.4"));
    expect(balanceOf(env, env.roundOpener)).toEqual((2 * MIN_STAKE) as coins);
    val (rewardFunded, teamFunded, _, _) = net.runGetMethod<(uint128, uint128, uint128, uint128)>(env.rc, "get_reward_pool_budget");
    expect(rewardFunded).toEqual(REWARD_POOL);
    expect(teamFunded).toEqual(TEAM_POOL);
    transfer(env.roundOpener, wallet, env.rc, MIN_STAKE as coins, ton("0.15"), topUpPayload(MIN_STAKE, 0), ton("0.4"));
    transfer(env.roundOpener, wallet, env.rc, MIN_STAKE as coins, ton("0.15"), topUpPayload(0, MIN_STAKE), ton("0.4"));
    expect(balanceOf(env, env.roundOpener)).toEqual((2 * MIN_STAKE) as coins);
    expect(pstate(env).teamPoolRemainingRaw).toEqual(TEAM_POOL);
    expect(pstate(env).poolRemainingRaw).toEqual(REWARD_POOL);
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    expect(round(env, 1).rewardBudgetRaw).toEqual(ROUND_REWARD);
    expect(pstate(env).poolRemainingRaw + round(env, 1).rewardBudgetRaw).toEqual(REWARD_POOL);
}

get fun `test scheduled reserve plus full carry matches four consecutive round budgets`() {
    val env = setup();
    // 每次锁 40 万 A9，封顶 200 万 A9，连续三轮都有余款转入下一轮。
    val owner = user(env, "dynamic-reward-staker", 1_200_000 * A9);
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    expect(round(env, 1).rewardBudgetRaw).toEqual(ROUND_REWARD);
    stake(env, owner, 1, 400_000 * A9);
    expect(settleRound(env, 1, 12)).toHaveSuccessfulTx<SettleRound>({to: env.rc});
    expect(round(env, 1).rewardBudgetRaw).toEqual((2_000_000 * A9) as uint128);
    expect(pstate(env).poolRemainingRaw).toEqual(6_997_125_256_673_511_294 as uint128);
    expect(pstate(env).carryRaw).toEqual(874_743_326_488_706 as uint128);
    val (_, _, base, carry) = net.runGetMethod<(uint128, uint128, uint128, uint128)>(env.rc, "get_reward_pool_budget");
    expect(base).toEqual(ROUND_REWARD);
    expect(carry).toEqual(874_743_326_488_706 as uint128);
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    expect(round(env, 2).rewardBudgetRaw).toEqual(base + carry);
    stake(env, owner, 2, 400_000 * A9);
    expect(settleRound(env, 2, 12)).toHaveSuccessfulTx<SettleRound>({to: env.rc});
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    val st = pstate(env);
    expect(round(env, 3).rewardBudgetRaw).toEqual(4_624_229_979_466_118 as uint128);
    expect(st.poolRemainingRaw + st.carryRaw + round(env, 3).rewardBudgetRaw).toEqual((6_996_000_000 * A9) as uint128);
    stake(env, owner, 3, 400_000 * A9);
    expect(settleRound(env, 3, 12)).toHaveSuccessfulTx<SettleRound>({to: env.rc});
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    expect(round(env, 4).rewardBudgetRaw).toEqual(5_498_973_305_954_824 as uint128);
    expect(pstate(env).carryRaw).toEqual(0 as uint128);
    expect(pstate(env).poolRemainingRaw + round(env, 4).rewardBudgetRaw).toEqual((6_994_000_000 * A9) as uint128);
}

// 17. 空轮撤销与锁仓期急停均精确恢复 base 与 carry（不再误扩滚存）
get fun `test both aborts restore the base and full carry to their respective balances`() {
    val env = setup();
    val cancel = CancelEmptyRound { queryId: 1 }.toCell();
    val emergency = EmergencyAbortRound { queryId: 2 }.toCell();
    val owner = user(env, "carry-builder", 400_000 * A9 + MIN_STAKE);
    openRound(env, P0, 150800);
    stake(env, owner, 1, 400_000 * A9);
    settleRound(env, 1, 12);
    val before = pstate(env);
    expect(before.poolRemainingRaw).toEqual(REWARD_POOL - ROUND_REWARD);
    expect(before.carryRaw).toEqual(874_743_326_488_706 as uint128);

    openRound(env, P0, 150800);
    expect(round(env, 2).rewardBudgetRaw).toEqual(3_749_486_652_977_412 as uint128);
    expect(pstate(env).carryRaw).toEqual(0 as uint128);
    expect(control(env, env.roundOpener, cancel)).toHaveSuccessfulTx<CancelEmptyRound>({to: env.rc});
    expect(pstate(env).poolRemainingRaw).toEqual(before.poolRemainingRaw);
    expect(pstate(env).carryRaw).toEqual(before.carryRaw);

    openRound(env, P0, 150800);
    expect(round(env, 3).rewardBudgetRaw).toEqual(3_749_486_652_977_412 as uint128);
    stake(env, owner, 3, MIN_STAKE as coins);
    expect(round(env, 3).totalStakeRaw).toEqual(MIN_STAKE);
    expect(control(env, env.roundOpener, emergency)).toHaveSuccessfulTx<EmergencyAbortRound>({to: env.rc});
    expect(pstate(env).poolRemainingRaw).toEqual(before.poolRemainingRaw);
    expect(pstate(env).carryRaw).toEqual(before.carryRaw);
}

get fun `test scheduled budget rounds down one unit below an exact multiple of 2435`() {
    val env = setup(2435 * ROUND_REWARD - 1, 0);
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    expect(round(env, 1).rewardBudgetRaw).toEqual(ROUND_REWARD - 1);
    expect(pstate(env).poolRemainingRaw).toEqual(2434 * ROUND_REWARD);
}

get fun `test first round waits for 2435 raw units without ending the protocol`() {
    val env = setup(2434, 0);
    expect(openRound(env, P0, 150800)).toHaveFailedTx<OpenRound>({to: env.rc, exitCode: Errors.BudgetNotReady});
    expect(pstate(env).poolRemainingRaw).toEqual(2434 as uint128);
    expect(pstate(env).endAt).toEqual(0 as uint64);
    transfer(env.treasury, env.treasuryWallet, env.rc, 1, ton("0.15"), topUpPayload(1, 0), ton("0.4"));
    expect(openRound(env, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    expect(round(env, 1).rewardBudgetRaw).toEqual(1 as uint128);
    expect(pstate(env).poolRemainingRaw).toEqual(2434 as uint128);
}

// 18. 低网络费的无效入金样本，核对失败队列、最低金额和重试结果。
get fun `test low-gas invalid deposit queues recoverable payout and settles permissionlessly`() {
    val env = setup();
    val alice = user(env, "lowgas-alice", 500 * A9);
    val stranger = testing.treasury("lowgas-relayer").address;
    openRound(env, P0, 150800);

    // 附带仅 0.01 GRAM forwardTonAmount (< 0.06 GRAM) 直接错转入主控 -> 不得吞币，记录 payoutId = 1
    transfer(alice, walletOf(env.master, alice), env.rc, 250 * A9, ton("0.01"), emptyPayload(), ton("0.2"));
    expect(balanceOf(env, alice)).toEqual(250 * A9);
    val rec = failedPayout(env, 1);
    expect(rec != null).toEqual(true);
    expect(rec!.recipient).toEqual(alice);
    expect(rec!.amountRaw).toEqual((250 * A9) as uint128);

    // 任何人皆可代发 RetryUserPayout 将误转 A9 原路退回 alice
    expect(net.send(stranger, createMessage({
        bounce: true, value: MIN_RETRY_USER_PAYOUT_VALUE, dest: env.rc, body: RetryUserPayout { queryId: 88, payoutId: 1 },
    }))).toHaveSuccessfulTx<RetryUserPayout>({ to: env.rc });
    expect(balanceOf(env, alice)).toEqual(500 * A9);
    expect(failedPayout(env, 1) == null).toEqual(true);

    // 二次重放同一 payoutId 必须抛 RecoveryNotFound
    expect(net.send(stranger, createMessage({
        bounce: true, value: MIN_RETRY_USER_PAYOUT_VALUE, dest: env.rc, body: RetryUserPayout { queryId: 89, payoutId: 1 },
    }))).toHaveFailedTx<RetryUserPayout>({ to: env.rc, exitCode: Errors.RecoveryNotFound });

    // 小于 1 A9 粉尘低 Gas 转账不得占用 failedPayouts 存储
    transfer(alice, walletOf(env.master, alice), env.rc, (A9 / 2), ton("0.01"), emptyPayload(), ton("0.2"));
    expect(failedPayout(env, 2) == null).toEqual(true);
}

// 19. 主控可用 GRAM 不足时，核对领取被退回后票据未扣本金、未 pending，且不存在幽灵出账。
get fun `test insufficient net TON due to storage due fails safely before burning ticket`() {
    testing.setNow(T0);
    val treasury = testing.treasury("due-treasury");
    val keeper = testing.treasury("due-keeper");
    val opener = testing.treasury("due-opener");
    val team = testing.treasury("due-team");
    val master = deployMaster(treasury.address);
    net.send(treasury.address, createMessage({
        bounce: true, value: ton("1"), dest: master,
        body: MintOnceMsg { queryId: 1, recipient: treasury.address, tonAmount: ton("0.3"), jettonAmount: SUPPLY, totalTonAmount: ton("0.5"), forwardPayload: emptyPayload() },
    }));
    net.send(treasury.address, createMessage({ bounce: true, value: ton("0.05"), dest: master, body: DropMinterAdmin { queryId: 2 } }));
    val cfg = ProtocolConfig {
        keeper: keeper.address, roundOpener: opener.address, jettonMaster: master,
        econ: ProtocolEcon { teamWallet: team.address, p0UsdE8: P0, minStakeRaw: MIN_STAKE }.toCell(),
        timing: ProtocolTiming {
            stakeDurationSeconds: STAKE_WINDOW, earlyWindowSeconds: EARLY_WINDOW, observationSeconds: OBS_WINDOW,
            candleCount: CANDLES, minQualifiedCandles: MIN_QUALIFIED, abortTimeoutSeconds: ABORT_TIMEOUT, vestingSeconds: VESTING_SECONDS,
        }.toCell(),
        codes: ProtocolCodes { jettonWalletCode: build("JettonWallet"), ticketCode: build("StakeTicket") }.toCell(),
    };
    val init = ContractState {
        code: build("RoundController"),
        data: Storage {
            config: cfg.toCell(), rounds: [], currentRoundId: 0, successCount: 0,
            poolRemainingRaw: 0, carryRaw: 0, teamPoolRemainingRaw: 0, teamCarryRaw: 0,
            lastSuccessAt: 0, endAt: 0, pendingTeamReleaseRaw: 0, pendingBurnRaw: 0,
            aux: initialProtocolAux(treasury.address).toCell(),
            pendingDepositRecords: [],
        }.toCell(),
    };
    val rc = AutoDeployAddress { stateInit: init }.calculateAddress();
    // 仅给 RC 部署最小储备 0.11 TON（不注入 10 TON 缓冲）
    expect(net.send(testing.treasury("due-deployer").address, createMessage({
        bounce: false, value: ton("0.11"), dest: { stateInit: init }, body: TopUpTons {},
    }))).toHaveSuccessfulDeploy({ to: rc });
    val env = Env {
        master, rc, rcWallet: walletOf(master, rc), keeper: keeper.address, roundOpener: opener.address,
        treasury: treasury.address, treasuryWallet: walletOf(master, treasury.address), teamWallet: team.address,
    };
    transfer(treasury.address, env.treasuryWallet, rc, (REWARD_POOL + TEAM_POOL) as coins, ton("0.15"), topUpPayload(REWARD_POOL, TEAM_POOL), ton("0.4"));

    val alice = user(env, "due-alice", 1000 * A9);
    openRound(env, P0, 150800);
    stake(env, alice, 1, 1000 * A9);
    settleRound(env, 1, 12);
    val ticket = ticketOf(env, alice, 1);

    // v17.5: the ticket keeps 0.1 GRAM so it still handles the request after 7 years,
    // but the minimally funded controller can no longer process the incoming claim.
    testing.setNow((T0 + 7 * 365 * 86400) as uint32);
    val txs = claim(env, alice, 1);
    expect(txs).toHaveSuccessfulTx<TicketClaim>({ to: ticket });
    expect(txs).toHaveTx<TicketClaimReq>({ to: env.rc, computePhaseSkipped: true });
    expect(txs.findExternalOutMessage<EvClaimed>({ from: env.rc }) == null).toEqual(true);
    expect(txs).toHaveSuccessfulTx<ReturnExcessesIgnore>({ from: ticket, to: alice });
    val td = ticketDataAt(ticket);
    expect(td.pending).toEqual(false);
    expect(td.principalDone).toEqual(false);
    expect(td.rewardClaimedRaw).toEqual(0 as uint128);
    expect(td.amountRaw).toEqual((1000 * A9) as uint128);
    expect(balanceOf(env, alice)).toEqual(0 as coins);
    // The minimal controller froze during storage collection and never wrote any payout state.
    val rcState = testing.getAccountState(env.rc);
    expect(rcState != null).toEqual(true);
    val rst = rcState!.storage.state;
    expect(rst is TlbAccountStateFrozen).toEqual(true);
}

// 20. 奖池耗尽自动写入 endAt 终局并清空团队尾数
get fun `test pool exhaustion sets endAt on settlement and prevents further rounds`() {
    val env2 = setup(1, 1000 * A9, 2434);
    val bob = user(env2, "exhaust-bob", 1000 * A9);
    expect(openRound(env2, P0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env2.rc});
    expect(pstate(env2).poolRemainingRaw).toEqual(0 as uint128);
    expect(pstate(env2).endAt).toEqual(0 as uint64);
    expect(round(env2, 1).rewardBudgetRaw).toEqual(1 as uint128);
    stake(env2, bob, 1, 1000 * A9);
    expect(settleRound(env2, 1, 12)).toHaveSuccessfulTx<SettleRound>({to: env2.rc});
    expect(pstate(env2).carryRaw).toEqual(0 as uint128);
    expect(pstate(env2).endAt > 0).toEqual(true);
    expect(pstate(env2).endAt).toEqual(round(env2, 1).settledAt);
    expect(pstate(env2).teamPoolRemainingRaw).toEqual(0 as uint128);
    expect(pstate(env2).teamCarryRaw).toEqual(0 as uint128);
    expect(balanceOf(env2, env2.teamWallet)).toEqual(1000 * A9);
    expect(openRound(env2, P0, 150800)).toHaveFailedTx<OpenRound>({ to: env2.rc, exitCode: Errors.ProtocolEnded });
}

get fun `test successive cancellations do not increase reopened budgets`() {
    val env = setup();
    val cancel = CancelEmptyRound { queryId: 1 }.toCell();
    var id: uint32 = 1;
    while (id <= 3) {
        openRound(env, P0, 150800);
        expect(round(env, id).rewardBudgetRaw).toEqual(ROUND_REWARD);
        expect(control(env, env.roundOpener, cancel)).toHaveSuccessfulTx<CancelEmptyRound>({to: env.rc});
        expect(pstate(env).poolRemainingRaw).toEqual(REWARD_POOL);
        expect(pstate(env).carryRaw).toEqual(0 as uint128);
        id += 1;
    }
}

get fun `test two deposits followed by one full exit allow empty cancellation`() {
    val env = setup();
    openRound(env, P0, 150800);
    val owner = user(env, "cancel-exited", 200 * A9);
    stake(env, owner, 1, 100 * A9);
    stake(env, owner, 1, 100 * A9);
    earlyExit(env, owner, 1);
    expect(round(env, 1).totalStakeRaw).toEqual(0 as uint128);
    expect(round(env, 1).stakeCount).toEqual(1 as uint32);
    expect(control(env, env.roundOpener, CancelEmptyRound { queryId: 1 }.toCell()))
        .toHaveSuccessfulTx<CancelEmptyRound>({to: env.rc});
}

// 21. 验证正常领奖由 A9TransferReceipt 精确清空 inFlightPayouts，且伪造 ReturnExcesses 无效
get fun `test normal payout clears inFlightPayouts and rejects spoofed ReturnExcesses`() {
    val env = setup();
    val alice = user(env, "inflight-alice", 1000 * A9);
    val attacker = testing.treasury("inflight-attacker").address;
    openRound(env, P0, 150800);
    stake(env, alice, 1, 1000 * A9);
    settleRound(env, 1, 12);

    // 伪造 ReturnExcesses 发送给 RC 不得破坏状态
    expect(net.send(attacker, createMessage({
        bounce: false, value: ton("0.05"), dest: env.rc, body: ReturnExcessesIgnore { queryId: USER_PAYOUT_QID_PREFIX | 1 },
    }))).toHaveSuccessfulTx<ReturnExcessesIgnore>({ to: env.rc });

    expect(claim(env, alice, 1)).toHaveSuccessfulTx<TicketClaim>({ to: ticketOf(env, alice, 1) });
    val aux = rcStorage(env).aux.load();
    expect(aux.inFlightPayouts.isEmpty()).toEqual(true);
    expect(aux.failedPayouts.isEmpty()).toEqual(true);
    expect(aux.pendingTicketConfirms.isEmpty()).toEqual(true);
}

// 22. 真实 JettonTransfer bounce 进入 failedPayouts 后经 RetryUserPayout 100% 挽救出账
get fun `test real JettonTransfer bounce queues failedPayouts and recovers via RetryUserPayout`() {
    testing.setNow(T0);
    val treasury = testing.treasury("bnc-treasury");
    val keeper = testing.treasury("bnc-keeper");
    val opener = testing.treasury("bnc-opener");
    val team = testing.treasury("bnc-team");
    val alice = testing.treasury("bnc-alice");
    val stranger = testing.treasury("bnc-relayer").address;
    val master = deployMaster(treasury.address);
    net.send(treasury.address, createMessage({
        bounce: true, value: ton("1"), dest: master,
        body: MintOnceMsg { queryId: 1, recipient: treasury.address, tonAmount: ton("0.3"), jettonAmount: SUPPLY, totalTonAmount: ton("0.5"), forwardPayload: emptyPayload() },
    }));
    net.send(treasury.address, createMessage({ bounce: true, value: ton("0.05"), dest: master, body: DropMinterAdmin { queryId: 2 } }));
    val cfg = ProtocolConfig {
        keeper: keeper.address, roundOpener: opener.address, jettonMaster: master,
        econ: ProtocolEcon { teamWallet: team.address, p0UsdE8: P0, minStakeRaw: MIN_STAKE }.toCell(),
        timing: ProtocolTiming {
            stakeDurationSeconds: STAKE_WINDOW, earlyWindowSeconds: EARLY_WINDOW, observationSeconds: OBS_WINDOW,
            candleCount: CANDLES, minQualifiedCandles: MIN_QUALIFIED, abortTimeoutSeconds: ABORT_TIMEOUT, vestingSeconds: VESTING_SECONDS,
        }.toCell(),
        codes: ProtocolCodes { jettonWalletCode: build("JettonWallet"), ticketCode: build("StakeTicket") }.toCell(),
    };
    // 构造主控账面有奖池但 JettonWallet 尚缺 A9 余额的测试场景以触发真实 OP_JETTON_TRANSFER bounce
    val init = ContractState {
        code: build("RoundController"),
        data: Storage {
            config: cfg.toCell(), rounds: [], currentRoundId: 0, successCount: 0,
            poolRemainingRaw: 2435 * 1000 * A9, carryRaw: 0, teamPoolRemainingRaw: 0, teamCarryRaw: 0,
            lastSuccessAt: 0, endAt: 0, pendingTeamReleaseRaw: 0, pendingBurnRaw: 0,
            aux: initialProtocolAux(treasury.address).toCell(),
            pendingDepositRecords: [],
        }.toCell(),
    };
    val rc = AutoDeployAddress { stateInit: init }.calculateAddress();
    net.send(testing.treasury("bnc-deployer").address, createMessage({ bounce: false, value: ton("10"), dest: { stateInit: init }, body: TopUpTons {} }));
    val env = Env {
        master, rc, rcWallet: walletOf(master, rc), keeper: keeper.address, roundOpener: opener.address,
        treasury: treasury.address, treasuryWallet: walletOf(master, treasury.address), teamWallet: team.address,
    };
    transfer(treasury.address, env.treasuryWallet, alice.address, 200 * A9, 0, emptyPayload(), ton("0.2"));

    openRound(env, P0, 150800);
    stake(env, alice.address, 1, 100 * A9);
    settleRound(env, 1, 12);
    // 通关后 Alice 应领：100 本金 + 100 秒提 (20%) = 200 A9，但 rcWallet 仅有 100 A9 -> 必然触发真实 OP_JETTON_TRANSFER bounce!
    claim(env, alice.address, 1);
    expect(ticketData(env, alice.address, 1).principalDone).toEqual(true);
    expect(ticketData(env, alice.address, 1).rewardClaimedRaw).toEqual((100 * A9) as uint128);
    expect(balanceOf(env, alice.address)).toEqual(100 * A9);

    // 验证 bounced handler 把 200 A9 精准写入 failedPayouts，inFlightPayouts 已清零
    val rec = failedPayout(env, 1);
    expect(rec != null).toEqual(true);
    expect(rec!.recipient).toEqual(alice.address);
    expect(rec!.amountRaw).toEqual((200 * A9) as uint128);
    val accMid = testing.getAccountState(env.rc)!.storage.state;
    assert (accMid is TlbAccountStateActive) throw Errors.BadInput;
    expect(Storage.fromCell(accMid.stateInit.data!).aux.load().inFlightPayouts.isEmpty()).toEqual(true);

    // 给 rcWallet 补足 A9 后，任何人都可发 RetryUserPayout 将 200 A9 全额挽救打给 Alice
    transfer(treasury.address, env.treasuryWallet, rc, 200 * A9, 0, emptyPayload(), ton("0.2"));
    val balBefore = balanceOf(env, alice.address);
    expect(net.send(stranger, createMessage({
        bounce: true, value: MIN_RETRY_USER_PAYOUT_VALUE, dest: env.rc, body: RetryUserPayout { queryId: 101, payoutId: 1 },
    }))).toHaveSuccessfulTx<RetryUserPayout>({ to: env.rc });
    expect(balanceOf(env, alice.address) - balBefore).toEqual(200 * A9);
    expect(ticketData(env, alice.address, 1).rewardClaimedRaw).toEqual((100 * A9) as uint128);
    expect(failedPayout(env, 1) == null).toEqual(true);
    val accEnd = testing.getAccountState(env.rc)!.storage.state;
    assert (accEnd is TlbAccountStateActive) throw Errors.BadInput;
    val auxEnd = Storage.fromCell(accEnd.stateInit.data!).aux.load();
    expect(auxEnd.inFlightPayouts.isEmpty()).toEqual(true);
    expect(auxEnd.failedPayouts.isEmpty()).toEqual(true);
}
