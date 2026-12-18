// Verify both TEP-89 discovery responses for the shared Jetton master.
// Use the published wire prefixes independently of the contract's message aliases.
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "helpers"

struct (0x2c76b973) ProvideWalletAddress {
    queryId: uint64
    owner: address
    includeOwner: bool
}

struct (0xd1735400) TakeWalletAddress {
    queryId: uint64
    wallet: address?
    owner: Cell<address>?
}

fun checkDiscovery(includeOwner: bool, queryId: uint64) {
    val master = deployMaster(testing.treasury("discovery-admin").address);
    val requester = testing.treasury("discovery-requester").address;
    val owner = testing.treasury("discovery-owner").address;
    val expectedWallet = net.runGetMethod<address>(master, "get_wallet_address", [owner]);
    val txs = net.send(requester, createMessage({
        bounce: true,
        value: ton("0.10"),
        dest: master,
        body: ProvideWalletAddress { queryId, owner, includeOwner },
    }));
    expect(txs).toHaveSuccessfulTx<ProvideWalletAddress>({ from: requester, to: master });
    val expectedOwner: Cell<address>? = includeOwner ? owner.toCell() : null;
    expect(txs).toHaveSuccessfulTx<TakeWalletAddress>({
        from: master, to: requester,
        body: TakeWalletAddress { queryId, wallet: expectedWallet, owner: expectedOwner }.toCell(),
    });
}

get fun `test TEP89 response matches getter without owner reference`() {
    checkDiscovery(false, 89001);
}

get fun `test TEP89 response matches getter with owner reference`() {
    checkDiscovery(true, 89002);
}
