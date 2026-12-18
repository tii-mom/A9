// Measure 2435 normal, non-empty, passing rounds on an isolated Acton VM.
// Use synthetic prices, distinct candle hashes, 36h per round, one 100 A9 stake per round.
// Hold all claim rights until after measurement. No application, RPC, signing or chain calls.
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/transaction"
import "@acton/types/message"
import "@acton/tlb/maybe"
import "@acton/io"
import "@contracts/types"
import "@tests/helpers"

const GROWTH_COUNT: uint32 = 2435;

fun snapshotGrowth(env: Env, n: uint32) {
    val acc = testing.getAccountState(env.rc)!;
    val state = acc.storage.state;
    assert (state is TlbAccountStateActive) throw Errors.BadInput;
    val data = state.stateInit.data!;
    val (cells,bits,refs) = data.calculateSizeStrict(10000);
    val storage = Storage.fromCell(data);
    expect(storage.currentRoundId).toEqual(n);
    expect(storage.successCount).toEqual(n);
    expect(storage.aux.load().inFlightPayouts.isEmpty()).toEqual(true);
    expect(storage.aux.load().failedPayouts.isEmpty()).toEqual(true);
    println("DATA,{},{},{},{}",n,cells,bits,refs);
    println("ACCOUNT,{},{},{}",n,acc.storageStat.used.cells as int,acc.storageStat.used.bits as int);
}

get fun `test controller storage and ordinary round compute costs`() {
    val env = setup();
    val alice = user(env, "growth-a", GROWTH_COUNT * 100 * A9);
    snapshotGrowth(env, 0);
    var i: uint32 = 1;
    while (i <= GROWTH_COUNT) {
        val start = T0 + (i-1) * (STAKE_WINDOW + OBS_WINDOW);
        testing.setNow(start as uint32);
        val op = openRound(env, P0, 150800);
        expect(op).toHaveSuccessfulTx<OpenRound>({to: env.rc});
        val ogas = op.findTransaction<OpenRound>({to: env.rc})!.getUsedGas();
        expect(stake(env, alice, i, 100 * A9)).toHaveSuccessfulTx<TicketAddStake>({to: ticketOf(env,alice,i)});
        testing.setNow((start + STAKE_WINDOW + OBS_WINDOW) as uint32);
        val settle = net.send(env.keeper, createMessage({
            bounce: true, value: ton("0.4"), dest: env.rc,
            body: SettleRound {queryId: i as uint64, roundId: i, qualifiedCandles: 8,
                candleHash: beginCell().storeUint(i,32).endCell().hash() as uint256},
        }));
        expect(settle).toHaveSuccessfulTx<SettleRound>({to: env.rc});
        val tx = settle.findTransaction<SettleRound>({to: env.rc})!;
        val descr = tx.description.load();
        assert (descr is TlbTransOrd) throw Errors.BadInput;
        val rent = descr.storagePh;
        assert (!(rent is TlbNone)) throw Errors.BadInput;
        println("ROUND,{},{},{},{}",i,ogas,tx.getUsedGas(),rent.value.storageFeesCollected as int);
        if (i == 1 || i == 10 || i == 50 || i == 100 || i == 200 || i == 250 || i == 500 || i == 512 || i == 513 || i == 600 || i == 1000 || i == 1500 || i == 2000 || i == GROWTH_COUNT) {
            snapshotGrowth(env,i);
            val rd = round(env, i);
            expect(rd.status).toEqual(STATUS_SUCCEEDED);
            expect(rd.rewardBudgetRaw).toEqual((500 * A9) as uint128);
        }
        i += 1;
    }
    expect(round(env, 1).rewardBudgetRaw).toEqual((500 * A9) as uint128);
    expect(balanceOf(env,alice)).toEqual(0 as coins);
    expect(totalSupply(env)).toEqual(SUPPLY);
}
