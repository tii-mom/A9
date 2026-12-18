// Offline Acton v1.1.0, A9 v17.5 candidate. All native amounts are nanoGRAM.
// net.send injects the first internal message. The user's external request,
// outbound wallet execution and first forward fee are outside this scope.
// User excess credits include costs of receive transactions on Acton treasury.
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/transaction"
import "@acton/types/message"
import "@acton/tlb/maybe"
import "@acton/io"
import "@acton/fmt"
import "@acton/types/big_array"
import "@contracts/types"
import "@tests/helpers"

struct NativeState {
    ownerGram: int
    ticketGram: int
    rcGram: int
    rcWalletGram: int
    ownerWalletGram: int
    masterGram: int
}

fun grams(addr: address): int {
    val account = testing.getAccountState(addr);
    if (account == null) { return 0; }
    return account.storage.balance.grams as int;
}

fun stateNow(env: Env, owner: address): NativeState {
    return {
        ownerGram: grams(owner),
        ticketGram: grams(ticketOf(env, owner, 1)),
        rcGram: grams(env.rc),
        rcWalletGram: grams(env.rcWallet),
        ownerWalletGram: grams(walletOf(env.master, owner)),
        masterGram: grams(env.master),
    };
}

fun observe(env: Env, owner: address, label: string, before: NativeState, txs: SendResultList, attached: int) {
    expect(txs).toHaveAllSuccessfulTxs();
    val after = stateNow(env, owner);
    val ownerWallet = walletOf(env.master, owner);
    val ticket = ticketOf(env, owner, 1);
    val ticketDelta = after.ticketGram - before.ticketGram;
    val rcDelta = after.rcGram - before.rcGram;
    val rcWalletDelta = after.rcWalletGram - before.rcWalletGram;
    val ownerWalletDelta = after.ownerWalletGram - before.ownerWalletGram;
    val masterDelta = after.masterGram - before.masterGram;
    val otherDelta = rcDelta + rcWalletDelta + ownerWalletDelta + masterDelta;
    val credited = after.ownerGram - before.ownerGram;
    var totalFees = 0;
    var userFee = 0;
    var forwarded = 0;
    var returned = 0;
    var i = 0;
    while (i < txs.size()) {
        val tx = txs.at(i).tx.load();
        val dest = tx.getAccountAddress();
        val fee = tx.totalFees.grams as int;
        totalFees += fee;
        val info = tx.messages.load().inMsg.unwrap().load().info;
        val value = info.value.grams as int;
        if (i == 0) {
            expect(value).toEqual(attached);
        } else {
            forwarded += info.fwdFee as int;
        }
        if (dest == owner) {
            returned += value;
            userFee += fee;
        }
        val who = dest == owner ? "owner" : dest == ownerWallet ? "ownerJW" : dest == ticket ? "ticket" :
            dest == env.rc ? "controller" : dest == env.rcWallet ? "controllerJW" : dest == env.master ? "master" : "unexpected";
        expect(dest == owner || dest == ownerWallet || dest == ticket || dest == env.rc || dest == env.rcWallet || dest == env.master).toEqual(true);
        println("TX {} {} in={} fee={} inbound_fwd={}", label, who, value, fee, info.fwdFee);
        i += 1;
    }
    val spent = attached - credited;
    val network = spent - ticketDelta - otherDelta;
    println("ROW {} txs={} attach={} returns={} receiveFee={}", label, i, attached, returned, userFee);
    println("ROW {} credit={} spend={} ticketDelta={} rcDelta={}", label, credited, spent, ticketDelta, rcDelta);
    println("ROW {} rcJWDelta={} ownerJWDelta={} masterDelta={}", label, rcWalletDelta, ownerWalletDelta, masterDelta);
    println("ROW {} feeSum={} fwdSum={} network={} diff={}", label, totalFees, forwarded, network, network - totalFees - forwarded);
    expect(credited).toEqual(returned - userFee);
    expect(network).toEqual(totalFees + forwarded);
    expect(after.ticketGram).toEqual(TICKET_MIN_BALANCE);
}

fun startSample(): (Env, address) {
    val env = setup();
    val owner = user(env, "fee-example", 100 * A9);
    expect(openRound(env, 0, 150800)).toHaveSuccessfulTx<OpenRound>({to: env.rc});
    return (env, owner);
}

fun measureEntry(env: Env, owner: address, label: string) {
    val before = stateNow(env, owner);
    val txs = stake(env, owner, 1, 100 * A9);
    observe(env, owner, label, before, txs, 300_000_000);
    expect(balanceOf(env, owner)).toEqual(0 as coins);
}

fun measureClaim(env: Env, owner: address, label: string, expected: coins) {
    val before = stateNow(env, owner);
    val txs = claim(env, owner, 1);
    observe(env, owner, label, before, txs, 220_000_000);
    expect(balanceOf(env, owner)).toEqual(expected);
}

get fun `test stake and claim on day zero seven and fourteen`() {
    val (env, owner) = startSample();
    measureEntry(env, owner, "stake_split");
    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({to: env.rc});
    measureClaim(env, owner, "pass_0", 200 * A9);
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + VESTING_SECONDS / 2);
    measureClaim(env, owner, "pass_7", 400 * A9);
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + VESTING_SECONDS);
    measureClaim(env, owner, "pass_14", 600 * A9);
}

get fun `test stake and claim once at full vesting`() {
    val (env, owner) = startSample();
    measureEntry(env, owner, "stake_once");
    expect(settleRound(env, 1, 8)).toHaveSuccessfulTx<SettleRound>({to: env.rc});
    testing.setNow(T0 + STAKE_WINDOW + OBS_WINDOW + VESTING_SECONDS);
    measureClaim(env, owner, "once_14", 600 * A9);
}

get fun `test stake and claim after a miss`() {
    val (env, owner) = startSample();
    measureEntry(env, owner, "stake_miss");
    expect(settleRound(env, 1, 7)).toHaveSuccessfulTx<SettleRound>({to: env.rc});
    measureClaim(env, owner, "miss_0", 95 * A9);
}

get fun `test stake and exit after one hour`() {
    val (env, owner) = startSample();
    measureEntry(env, owner, "stake_exit");
    testing.setNow(T0 + 3600);
    val before = stateNow(env, owner);
    val txs = earlyExit(env, owner, 1);
    observe(env, owner, "exit_1h", before, txs, 340_000_000);
    expect(balanceOf(env, owner)).toEqual(85 * A9);
}
