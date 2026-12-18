// A9 v17.5 TON-testnet deployment and receipt script (Acton 1.1.0).
// Refuses emulation, non-testnet chains, missing confirmations and drifted
// state. Re-running resumes only from a fully verified deployment stage.
import "@stdlib/strings"
import "@acton/build"
import "@acton/env"
import "@acton/fmt"
import "@acton/io"
import "@acton/emulation/config"
import "@acton/emulation/network"
import "@acton/emulation/scripts"
import "@acton/testing/assert"
import "@acton/tlb/maybe"
import "@acton/types/big_array"
import "@acton/types/transaction"
import "@contracts/types"
import "@contracts/jetton/storage"

const TESTNET_GLOBAL_ID: int = -3
const EXPECTED_METADATA_URI: string = "https://app.a9.lat/a9.json"

const JETTON_MASTER_CODE_HASH: uint256 = 0x1295f7ca239e4ae321ccc460c59b76a47886ea6c4634498facc3fceca301de64
const JETTON_WALLET_CODE_HASH: uint256 = 0x13b0a5e30d8c2cd3a21f1814f587614e95719e6478213d2a39c3ce95878abdda
const ROUND_CONTROLLER_CODE_HASH: uint256 = 0x64df8bd5d023739db055679df7fbd951d7d8c68faa7c4d131daaf0abd24e129f
const STAKE_TICKET_CODE_HASH: uint256 = 0x512ee065d7533827a579224f6612902c9959379bb81c9420858df94e1c7cb057

const TOTAL_SUPPLY_RAW: coins = 10_000_000_000_000_000_000
const REWARD_POOL_RAW: uint128 = 7_000_000_000_000_000_000
const TEAM_POOL_RAW: uint128 = 1_200_000_000_000_000_000
const CONTROLLER_FUNDING_RAW: coins = 8_200_000_000_000_000_000
const TREASURY_REMAINDER_RAW: coins = 1_800_000_000_000_000_000
const REWARD_BASE_RAW: uint128 = 2_874_743_326_488_706

const P0_USD_E8: uint128 = 116000
const MIN_STAKE_RAW: uint128 = 100_000_000_000
const STAKE_DURATION_SECONDS: uint32 = 86400
const EARLY_WINDOW_SECONDS: uint32 = 21600
const OBSERVATION_SECONDS: uint32 = 43200
const CANDLE_COUNT: uint8 = 12
const MIN_QUALIFIED_CANDLES: uint8 = 8
const ABORT_TIMEOUT_SECONDS: uint32 = 604800
const VESTING_SECONDS: uint32 = 1209600
const ROLE_TIMELOCK_SECONDS: uint32 = 172800

const DEPLOY_MASTER_VALUE: coins = ton("0.5")
const MINT_ATTACHED_VALUE: coins = ton("0.5")
const MINT_FORWARD_TON: coins = ton("0.25")
const MINT_TOTAL_TON: coins = ton("0.5")
const DROP_ADMIN_VALUE: coins = ton("0.05")
const DEPLOY_CONTROLLER_VALUE: coins = ton("1.5")
const FUNDING_TRANSFER_VALUE: coins = ton("0.4")
const FUNDING_FORWARD_TON: coins = ton("0.15")
const SEND_GAS_RESERVE: coins = ton("0.1")

const MINT_QUERY_ID: uint64 = 0x411ac882e0968001
const DROP_QUERY_ID: uint64 = 0x411ac882e0968002
const TOP_UP_QUERY_ID: uint64 = 0x411ac882e0968003

fun reqStr(name: string): string {
    val value = env<string>(name);
    if (value == null) {
        Assert.fail(format("missing environment variable {}", name));
    }
    return value!;
}

fun reqAddr(name: string): address {
    val value = env<address>(name);
    if (value == null) {
        Assert.fail(format("missing or invalid address in {}", name));
    }
    return value!;
}

fun requireBasechain(addr: address, label: string) {
    if (addr.getWorkchain() != BASECHAIN) {
        Assert.fail(format("{} must use Basechain workchain 0", label));
    }
}

fun requireTestnet() {
    if (!net.isBroadcasting()) {
        Assert.fail("broadcast mode is required: run acton script --net testnet");
    }

    val config = scripts.fetchConfig();
    var raw = config.getParamRaw(19).beginParse();
    if (raw.remainingBitsCount() != 32 || raw.remainingRefsCount() != 0) {
        Assert.fail("config param 19 is missing or malformed");
    }
    val globalId = raw.loadInt(32);
    if (globalId != TESTNET_GLOBAL_ID) {
        Assert.fail(
            format("only TON testnet is allowed (expected global_id -3, got {})", globalId),
        );
    }
}

fun requireBalance(addr: address, minimum: coins, label: string) {
    val balance = scripts.fetchAccountBalance(addr);
    if (balance < minimum) {
        Assert.fail(format("{} balance is insufficient: {} < {}", label, balance, minimum));
    }
}

fun activeStateInit(addr: address, label: string): StateInit {
    val info = scripts.fetchAccountState(addr);
    if (info == null) {
        Assert.fail(format("{} is not deployed", label));
    }
    val state = info!.storage.state;
    if (state !is TlbAccountStateActive) {
        Assert.fail(format("{} is not an active contract", label));
    }
    return state.stateInit;
}

fun buildOnchainMetadata(metadataUri: string): cell {
    if (metadataUri.calculateLength() == 0) {
        Assert.fail("A9_METADATA_URI must not be empty");
    }
    var metadata: OnchainMetadataReply = { contentDict: [] };
    metadata.contentDict.set("uri".sha256(), metadataUri.prefixWith00());
    return metadata.toCell();
}

fun buildMintOnceBody(treasury: address): cell {
    return beginCell()
        .storeUint(0x00000015, 32)
        .storeUint(MINT_QUERY_ID, 64)
        .storeAddress(treasury)
        .storeCoins(MINT_FORWARD_TON)
        .storeCoins(TOTAL_SUPPLY_RAW)
        .storeCoins(MINT_TOTAL_TON)
        .storeUint(0, 1)
        .endCell();
}

fun buildDropAdminBody(): cell {
    return beginCell().storeUint(0x7431f221, 32).storeUint(DROP_QUERY_ID, 64).endCell();
}

fun buildTopUpPoolBody(): cell {
    return beginCell()
        .storeUint(OP_TOP_UP_POOL, 32)
        .storeUint(REWARD_POOL_RAW, 128)
        .storeUint(TEAM_POOL_RAW, 128)
        .endCell();
}

fun buildTopUpTransferBody(treasury: address, controller: address): cell {
    return beginCell()
        .storeUint(OP_JETTON_TRANSFER, 32)
        .storeUint(TOP_UP_QUERY_ID, 64)
        .storeCoins(CONTROLLER_FUNDING_RAW)
        .storeAddress(controller)
        .storeAddress(treasury)
        .storeMaybeRef(null)
        .storeCoins(FUNDING_FORWARD_TON)
        .storeUint(1, 1)
        .storeRef(buildTopUpPoolBody())
        .endCell();
}

fun sendAndVerify(from: address, msg: OutMessage, label: string) {
    val trace = net.send(from, msg).waitForTrace(false, 30, 3000);
    if (trace == null || trace!.size() == 0) {
        Assert.fail(
            format("{}: transaction trace unavailable; reconcile on-chain before any retry", label),
        );
    }
    println("{}: {} transaction(s) confirmed", label, trace!.size());

    var i = 0;
    while (i < trace!.size()) {
        val item = trace!.at(i);
        val tx = item.tx.load();
        println("  tx[{}] hash=0x{:x} lt={}", i, (item.tx as cell).hash(), item.lt);

        val descr = tx.description.load();
        if (descr is TlbTransOrd) {
            if (descr.aborted) {
                Assert.fail(format("{}: tx[{}] aborted", label, i));
            }
            val compute = descr.computePh;
            if (compute is TlbTrComputeVm) {
                val exitCode = compute.data.load().exitCode;
                if (exitCode != 0 && exitCode != 1) {
                    Assert.fail(
                        format("{}: tx[{}] compute failed with exit code {}", label, i, exitCode),
                    );
                }
            } else {
                val skipped = compute.reason;
                if (skipped !is TlbCSkipNoState || descr.bounce !is TlbNone) {
                    Assert.fail(format("{}: tx[{}] compute skipped unexpectedly", label, i));
                }
            }
            val action = descr.action;
            if (action !is TlbNone) {
                val actionPhase = action.value.load();
                if (!actionPhase.success) {
                    Assert.fail(
                        format(
                            "{}: tx[{}] action failed with result code {}",
                            label,
                            i,
                            actionPhase.resultCode,
                        ),
                    );
                }
            }
        }
        i += 1;
    }
}

fun verifyMasterDeployment(
    master: address,
    treasury: address,
    metadataHash: uint256,
    walletCode: cell,
): MasterStorage {
    val init = activeStateInit(master, "JettonMaster");
    if (init.code!.hash() != JETTON_MASTER_CODE_HASH) {
        Assert.fail("JettonMaster deployed code hash does not match audited v17.5");
    }

    val storage = MasterStorage.fromCell(init.data!);
    if (storage.metadata.hash() != metadataHash) {
        Assert.fail("JettonMaster metadata does not match A9_METADATA_URI");
    }
    if (storage.nextAdminAddress != null) {
        Assert.fail("JettonMaster has an unexpected pending admin");
    }

    val isUnminted = storage.totalSupply == 0 && storage.adminAddress != null &&
    storage.adminAddress! == treasury;
    val isMintedBeforeDrop = storage.totalSupply == TOTAL_SUPPLY_RAW &&
    storage.adminAddress != null &&
    storage.adminAddress! == treasury;
    val isPermanentlyRenounced = storage.totalSupply == TOTAL_SUPPLY_RAW &&
    storage.adminAddress == null;
    if (!isUnminted && !isMintedBeforeDrop && !isPermanentlyRenounced) {
        Assert.fail("JettonMaster supply/admin state is outside the v17.5 deployment lifecycle");
    }

    val data = net.runGetMethod<JettonDataReply>(master, "get_jetton_data");
    if (data.totalSupply != (storage.totalSupply as int)) {
        Assert.fail("JettonMaster getter totalSupply differs from stored supply");
    }
    if (data.mintable != (storage.totalSupply == 0 && storage.adminAddress != null)) {
        Assert.fail("JettonMaster getter mintable flag is inconsistent");
    }
    if (data.adminAddress == null) {
        if (storage.adminAddress != null) {
            Assert.fail("JettonMaster getter adminAddress differs from storage");
        }
    } else {
        if (storage.adminAddress == null || data.adminAddress! != storage.adminAddress!) {
            Assert.fail("JettonMaster getter adminAddress differs from storage");
        }
    }
    if (data.jettonContent.hash() != metadataHash) {
        Assert.fail("JettonMaster getter metadata differs from A9_METADATA_URI");
    }
    if (data.jettonWalletCode.hash() != walletCode.hash()) {
        Assert.fail("JettonMaster getter wallet code hash mismatch");
    }
    if (net.runGetMethod<coins>(master, "get_total_supply") != storage.totalSupply) {
        Assert.fail("JettonMaster get_total_supply mismatch");
    }

    val expectedTreasuryWallet = calcAddressOfJettonWallet(treasury, master, walletCode);
    if (
        net.runGetMethod<address>(master, "get_wallet_address", [treasury]) !=
        expectedTreasuryWallet
    ) {
        Assert.fail("JettonMaster treasury wallet derivation mismatch");
    }
    return storage;
}

fun requireJettonWalletAddress(master: address, owner: address, expected: address, label: string) {
    val actual = net.runGetMethod<address>(master, "get_wallet_address", [owner]);
    if (actual != expected) {
        Assert.fail(format("{} address mismatch: {} != {}", label, actual, expected));
    }
}

fun verifiedJettonWalletBalance(
    wallet: address,
    owner: address,
    master: address,
    walletCode: cell,
): coins {
    val init = activeStateInit(wallet, "JettonWallet");
    if (init.code!.hash() != JETTON_WALLET_CODE_HASH) {
        Assert.fail("JettonWallet deployed code hash does not match audited v17.5");
    }
    val storage = WalletStorage.fromCell(init.data!);
    if (storage.ownerAddress != owner || storage.minterAddress != master) {
        Assert.fail("JettonWallet storage owner/minter mismatch");
    }
    val data = net.runGetMethod<JettonWalletDataReply>(wallet, "get_wallet_data");
    if (data.ownerAddress != owner || data.minterAddress != master) {
        Assert.fail("JettonWallet getter owner/minter mismatch");
    }
    if (data.jettonWalletCode.hash() != walletCode.hash()) {
        Assert.fail("JettonWallet getter code hash mismatch");
    }
    if (data.jettonBalance != storage.jettonBalance) {
        Assert.fail("JettonWallet getter balance differs from storage");
    }
    return storage.jettonBalance;
}

fun requireJettonBalance(
    wallet: address,
    owner: address,
    master: address,
    walletCode: cell,
    expected: coins,
    label: string,
) {
    val actual = verifiedJettonWalletBalance(wallet, owner, master, walletCode);
    if (actual != expected) {
        Assert.fail(format("{} balance mismatch: {} != {}", label, actual, expected));
    }
}

fun verifyOptionalEmptyJettonWallet(
    wallet: address,
    owner: address,
    master: address,
    walletCode: cell,
    label: string,
) {
    if (scripts.isContractDeployed(wallet)) {
        requireJettonBalance(
            wallet,
            owner,
            master,
            walletCode,
            0,
            label,
        );
    }
}

fun verifyControllerConfig(
    controller: address,
    keeper: address,
    roundOpener: address,
    teamWallet: address,
    treasury: address,
    master: address,
    walletCode: cell,
    ticketCode: cell,
): Storage {
    val init = activeStateInit(controller, "RoundController");
    if (init.code!.hash() != ROUND_CONTROLLER_CODE_HASH) {
        Assert.fail("RoundController deployed code hash does not match audited v17.5");
    }

    val storage = Storage.fromCell(init.data!);
    val config = storage.config.load();
    if (
        config.keeper != keeper || config.roundOpener != roundOpener ||
        config.jettonMaster != master
    ) {
        Assert.fail("RoundController governance/master binding mismatch");
    }

    val econ = config.econ.load();
    if (
        econ.teamWallet != teamWallet || econ.p0UsdE8 != P0_USD_E8 ||
        econ.minStakeRaw != MIN_STAKE_RAW
    ) {
        Assert.fail("RoundController economic configuration mismatch");
    }

    val timing = config.timing.load();
    if (
        timing.stakeDurationSeconds != STAKE_DURATION_SECONDS ||
        timing.earlyWindowSeconds != EARLY_WINDOW_SECONDS ||
        timing.observationSeconds != OBSERVATION_SECONDS ||
        timing.candleCount != CANDLE_COUNT ||
        timing.minQualifiedCandles != MIN_QUALIFIED_CANDLES ||
        timing.abortTimeoutSeconds != ABORT_TIMEOUT_SECONDS ||
        timing.vestingSeconds != VESTING_SECONDS ||
        timing.roleTimelockSeconds != ROLE_TIMELOCK_SECONDS
    ) {
        Assert.fail("RoundController fixed v17.5 timing mismatch");
    }

    val codes = config.codes.load();
    if (
        codes.jettonWalletCode.hash() != walletCode.hash() ||
        codes.ticketCode.hash() != ticketCode.hash()
    ) {
        Assert.fail("RoundController embedded JettonWallet/StakeTicket code mismatch");
    }

    val aux = storage.aux.load();
    if (
        aux.treasury != treasury || aux.pendingRoleUpdate != null || aux.nextPayoutId != 0 ||
        !aux.inFlightPayouts.isEmpty() ||
        !aux.failedPayouts.isEmpty() ||
        !aux.pendingTicketConfirms.isEmpty()
    ) {
        Assert.fail("RoundController treasury/aux state is not pristine");
    }
    if (
        !storage.rounds.isEmpty() || !storage.pendingDepositRecords.isEmpty() ||
        storage.currentRoundId != 0 ||
        storage.successCount != 0 ||
        storage.scheduledSettled != 0 ||
        storage.lastSuccessAt != 0 ||
        storage.endAt != 0 ||
        storage.carryRaw != 0 ||
        storage.teamCarryRaw != 0 ||
        storage.pendingTeamReleaseRaw != 0 ||
        storage.pendingBurnRaw != 0
    ) {
        Assert.fail("RoundController has unexpected round/ledger state before launch");
    }

    val governance = net.runGetMethod<GovernanceConfigView>(controller, "get_governance_config");
    if (
        governance.keeper != keeper || governance.roundOpener != roundOpener ||
        governance.teamWallet != teamWallet ||
        governance.treasury != treasury ||
        governance.roleTimelockSeconds != ROLE_TIMELOCK_SECONDS ||
        governance.abortTimeoutSeconds != ABORT_TIMEOUT_SECONDS
    ) {
        Assert.fail("RoundController get_governance_config mismatch");
    }

    val schedule = net.runGetMethod<PoolScheduleView>(controller, "get_pool_schedule");
    if (
        schedule.scheduledRounds != SCHEDULED_ROUNDS || schedule.scheduledSettled != 0 ||
        schedule.remainingSlots != SCHEDULED_ROUNDS ||
        schedule.roundActive ||
        schedule.carryOnly
    ) {
        Assert.fail("RoundController initial pool schedule mismatch");
    }
    return storage;
}

fun verifyControllerState(
    controller: address,
    keeper: address,
    roundOpener: address,
    teamWallet: address,
    treasury: address,
    master: address,
    walletCode: cell,
    ticketCode: cell,
    funded: bool,
) {
    val storage = verifyControllerConfig(
        controller,
        keeper,
        roundOpener,
        teamWallet,
        treasury,
        master,
        walletCode,
        ticketCode,
    );
    val aux = storage.aux.load();
    val expectedReward: uint128 = funded ? REWARD_POOL_RAW : 0;
    val expectedTeam: uint128 = funded ? TEAM_POOL_RAW : 0;
    val expectedRewardBase: uint128 = funded ? REWARD_BASE_RAW : 0;
    if (
        storage.poolRemainingRaw != expectedReward ||
        storage.teamPoolRemainingRaw != expectedTeam ||
        aux.rewardFundedRaw != expectedReward ||
        aux.teamFundedRaw != expectedTeam
    ) {
        Assert.fail("RoundController funding state does not match deployment stage");
    }

    val state = net.runGetMethod<ProtocolStateView>(controller, "get_protocol_state");
    if (
        state.currentRoundId != 0 || state.successCount != 0 ||
        state.poolRemainingRaw != expectedReward ||
        state.carryRaw != 0 ||
        state.teamPoolRemainingRaw != expectedTeam ||
        state.teamCarryRaw != 0 ||
        state.lastSuccessAt != 0 ||
        state.endAt != 0 ||
        state.pendingTeamReleaseRaw != 0 ||
        state.pendingBurnRaw != 0
    ) {
        Assert.fail("RoundController get_protocol_state mismatch");
    }

    val (rewardFunded, teamFunded, rewardBase, rewardCarry) = net.runGetMethod<(
        uint128,
        uint128,
        uint128,
        uint128,
    )>(controller, "get_reward_pool_budget");
    if (
        rewardFunded != expectedReward || teamFunded != expectedTeam ||
        rewardBase != expectedRewardBase ||
        rewardCarry != 0
    ) {
        Assert.fail("RoundController get_reward_pool_budget mismatch");
    }
}

fun verifyControllerWalletBinding(
    controller: address,
    master: address,
    expectedWallet: address,
) {
    if (net.runGetMethod<address>(controller, "get_jetton_wallet_address") != expectedWallet) {
        Assert.fail("RoundController get_jetton_wallet_address mismatch");
    }
    requireJettonWalletAddress(master, controller, expectedWallet, "controller JettonWallet");
}

fun verifyCompleteDeployment(
    master: address,
    controller: address,
    treasury: address,
    treasuryWallet: address,
    controllerWallet: address,
    keeper: address,
    roundOpener: address,
    teamWallet: address,
    metadataHash: uint256,
    walletCode: cell,
    ticketCode: cell,
) {
    val masterStorage = verifyMasterDeployment(master, treasury, metadataHash, walletCode);
    if (masterStorage.totalSupply != TOTAL_SUPPLY_RAW || masterStorage.adminAddress != null) {
        Assert.fail("JettonMaster is not permanently renounced with the fixed 10B supply");
    }
    requireJettonBalance(
        treasuryWallet,
        treasury,
        master,
        walletCode,
        TREASURY_REMAINDER_RAW,
        "treasury JettonWallet",
    );
    requireJettonBalance(
        controllerWallet,
        controller,
        master,
        walletCode,
        CONTROLLER_FUNDING_RAW,
        "controller JettonWallet",
    );
    verifyControllerWalletBinding(controller, master, controllerWallet);
    verifyControllerState(
        controller,
        keeper,
        roundOpener,
        teamWallet,
        treasury,
        master,
        walletCode,
        ticketCode,
        true,
    );
}

fun main() {
    if (!(env<string>("OPS_EXECUTE") ?? "").equalTo("YES")) {
        Assert.fail("OPS_EXECUTE=YES is required");
    }
    if (!(env<string>("OPS_CONFIRM") ?? "").equalTo("YES")) {
        Assert.fail("OPS_CONFIRM=YES is required");
    }
    requireTestnet();

    val deployer = scripts.wallet(reqStr("A9_DEPLOY_WALLET"));
    val treasury = scripts.wallet(reqStr("A9_TREASURY_WALLET"));
    val keeper = reqAddr("A9_KEEPER_ADDRESS");
    val roundOpener = reqAddr("A9_ROUND_OPENER_ADDRESS");
    val teamWallet = reqAddr("A9_TEAM_WALLET_ADDRESS");
    val metadataUri = reqStr("A9_METADATA_URI");
    val expectedMaster = reqAddr("A9_EXPECTED_JETTON_MASTER");
    val expectedController = reqAddr("A9_EXPECTED_ROUND_CONTROLLER");

    requireBasechain(deployer.address, "deployer");
    requireBasechain(treasury.address, "treasury");
    requireBasechain(keeper, "keeper");
    requireBasechain(roundOpener, "roundOpener");
    requireBasechain(teamWallet, "teamWallet");
    if (!metadataUri.equalTo(EXPECTED_METADATA_URI)) {
        Assert.fail("A9_METADATA_URI must equal the audited mainnet URI");
    }
    if (keeper != roundOpener) {
        Assert.fail("keeper and roundOpener must be the same governance address");
    }
    if (
        deployer.address == treasury.address || deployer.address == keeper ||
        deployer.address == teamWallet ||
        treasury.address == keeper ||
        treasury.address == teamWallet ||
        keeper == teamWallet
    ) {
        Assert.fail("deployer, treasury, governance and teamWallet must be distinct");
    }

    val masterCode = build("JettonMaster");
    val walletCode = build("JettonWallet");
    val controllerCode = build("RoundController");
    val ticketCode = build("StakeTicket");
    if (
        masterCode.hash() != JETTON_MASTER_CODE_HASH ||
        walletCode.hash() != JETTON_WALLET_CODE_HASH ||
        controllerCode.hash() != ROUND_CONTROLLER_CODE_HASH ||
        ticketCode.hash() != STAKE_TICKET_CODE_HASH
    ) {
        Assert.fail("local v17.5 build hashes do not match the audited deployment snapshot");
    }

    val metadata = buildOnchainMetadata(metadataUri);
    val metadataHash = metadata.hash();
    val masterInit = ContractState {
        code: masterCode,
        data: MasterStorage {
            totalSupply: 0,
            adminAddress: treasury.address,
            nextAdminAddress: null,
            metadata,
        }.toCell(),
    };
    val master = AutoDeployAddress { stateInit: masterInit }.calculateAddress();

    val protocolConfig = ProtocolConfig {
        keeper,
        roundOpener,
        jettonMaster: master,
        econ: ProtocolEcon {
            teamWallet,
            p0UsdE8: P0_USD_E8,
            minStakeRaw: MIN_STAKE_RAW,
        }.toCell(),
        timing: ProtocolTiming {
            stakeDurationSeconds: STAKE_DURATION_SECONDS,
            earlyWindowSeconds: EARLY_WINDOW_SECONDS,
            observationSeconds: OBSERVATION_SECONDS,
            candleCount: CANDLE_COUNT,
            minQualifiedCandles: MIN_QUALIFIED_CANDLES,
            abortTimeoutSeconds: ABORT_TIMEOUT_SECONDS,
            vestingSeconds: VESTING_SECONDS,
            roleTimelockSeconds: ROLE_TIMELOCK_SECONDS,
        }.toCell(),
        codes: ProtocolCodes {
            jettonWalletCode: walletCode,
            ticketCode,
        }.toCell(),
    };
    val controllerInit = ContractState {
        code: controllerCode,
        data: Storage {
            config: protocolConfig.toCell(),
            rounds: [],
            currentRoundId: 0,
            successCount: 0,
            poolRemainingRaw: 0,
            carryRaw: 0,
            teamPoolRemainingRaw: 0,
            teamCarryRaw: 0,
            lastSuccessAt: 0,
            endAt: 0,
            pendingTeamReleaseRaw: 0,
            pendingBurnRaw: 0,
            aux: initialProtocolAux(treasury.address).toCell(),
            pendingDepositRecords: [],
            scheduledSettled: 0,
        }.toCell(),
    };
    val controller = AutoDeployAddress { stateInit: controllerInit }.calculateAddress();

    val treasuryWallet = calcAddressOfJettonWallet(treasury.address, master, walletCode);
    val controllerWallet = calcAddressOfJettonWallet(controller, master, walletCode);
    if (master != expectedMaster) {
        Assert.fail(
            format("derived JettonMaster {} does not match A9_EXPECTED_JETTON_MASTER", master),
        );
    }
    if (controller != expectedController) {
        Assert.fail(
            format(
                "derived RoundController {} does not match A9_EXPECTED_ROUND_CONTROLLER",
                controller,
            ),
        );
    }

    println("=== A9 v17.5 TESTNET DEPLOYMENT ===");
    println("network global_id = -3");
    println("JettonMaster       = {}", master);
    println("RoundController    = {}", controller);
    println("Treasury           = {}", treasury.address);
    println("TreasuryWallet     = {}", treasuryWallet);
    println("ControllerWallet   = {}", controllerWallet);
    println("Deployer           = {}", deployer.address);
    println("Keeper             = {}", keeper);
    println("RoundOpener        = {}", roundOpener);
    println("TeamWallet         = {}", teamWallet);

    if (scripts.isContractDeployed(controller) && !scripts.isContractDeployed(master)) {
        Assert.fail("RoundController exists without JettonMaster; refusing every write");
    }

    // Stage 1: deploy JettonMaster.
    if (!scripts.isContractDeployed(master)) {
        if (scripts.isContractDeployed(controller)) {
            Assert.fail("RoundController exists before JettonMaster deployment");
        }
        verifyOptionalEmptyJettonWallet(
            treasuryWallet,
            treasury.address,
            master,
            walletCode,
            "pre-mint treasury JettonWallet",
        );
        requireBalance(
            deployer.address,
            DEPLOY_MASTER_VALUE + SEND_GAS_RESERVE,
            "deployer before JettonMaster deploy",
        );
        println("[1/5] deploying JettonMaster (0.5 GRAM)");
        sendAndVerify(
            deployer.address,
            createMessage({
                bounce: false,
                value: DEPLOY_MASTER_VALUE,
                dest: { stateInit: masterInit },
                body: TopUpTons {},
            }),
            "step1-deploy-master",
        );
    } else {
        println("[1/5] SKIP: JettonMaster is already deployed; verifying identity and state");
    }
    var masterStorage = verifyMasterDeployment(master, treasury.address, metadataHash, walletCode);

    // Stage 2: mint exactly 10B A9 to treasury and verify the actual JettonWallet receipt.
    if (masterStorage.totalSupply == 0) {
        if (scripts.isContractDeployed(controller)) {
            Assert.fail("RoundController exists before MintOnce");
        }
        verifyOptionalEmptyJettonWallet(
            treasuryWallet,
            treasury.address,
            master,
            walletCode,
            "pre-mint treasury JettonWallet",
        );
        requireBalance(
            treasury.address,
            MINT_ATTACHED_VALUE + SEND_GAS_RESERVE,
            "treasury before MintOnce",
        );
        println("[2/5] sending MintOnce for the fixed 10B A9 supply");
        sendAndVerify(
            treasury.address,
            createMessage({
                bounce: true,
                value: MINT_ATTACHED_VALUE,
                dest: master,
                body: buildMintOnceBody(treasury.address),
            }),
            "step2-mint-once",
        );
        masterStorage = verifyMasterDeployment(master, treasury.address, metadataHash, walletCode);
        if (masterStorage.totalSupply != TOTAL_SUPPLY_RAW || masterStorage.adminAddress == null) {
            Assert.fail("MintOnce did not produce the required minted-before-renouncement state");
        }
    } else {
        println("[2/5] SKIP: MintOnce is already completed");
    }
    requireJettonWalletAddress(master, treasury.address, treasuryWallet, "treasury JettonWallet");

    // Stage 3: permanently renounce mint authority only after the 10B receipt is verified.
    if (masterStorage.adminAddress != null) {
        if (scripts.isContractDeployed(controller)) {
            Assert.fail("RoundController exists before permanent minter renouncement");
        }
        requireJettonBalance(
            treasuryWallet,
            treasury.address,
            master,
            walletCode,
            TOTAL_SUPPLY_RAW,
            "treasury JettonWallet before permanent minter renouncement",
        );
        requireBalance(
            treasury.address,
            DROP_ADMIN_VALUE + SEND_GAS_RESERVE,
            "treasury before DropMinterAdmin",
        );
        println("[3/5] sending DropMinterAdmin");
        sendAndVerify(
            treasury.address,
            createMessage({
                bounce: true,
                value: DROP_ADMIN_VALUE,
                dest: master,
                body: buildDropAdminBody(),
            }),
            "step3-drop-minter-admin",
        );
    } else {
        println("[3/5] SKIP: JettonMaster admin is already permanently renounced");
    }
    masterStorage = verifyMasterDeployment(master, treasury.address, metadataHash, walletCode);
    if (masterStorage.totalSupply != TOTAL_SUPPLY_RAW || masterStorage.adminAddress != null) {
        Assert.fail("JettonMaster is not minted and permanently renounced");
    }

    // Stage 4: deploy RoundController only after permanent renouncement and receipt checks.
    if (!scripts.isContractDeployed(controller)) {
        if (!scripts.isContractDeployed(master)) {
            Assert.fail("JettonMaster disappeared before RoundController deployment");
        }
        requireJettonBalance(
            treasuryWallet,
            treasury.address,
            master,
            walletCode,
            TOTAL_SUPPLY_RAW,
            "treasury JettonWallet before controller deploy",
        );
        verifyOptionalEmptyJettonWallet(
            controllerWallet,
            controller,
            master,
            walletCode,
            "pre-funding controller JettonWallet",
        );
        requireBalance(
            deployer.address,
            DEPLOY_CONTROLLER_VALUE + SEND_GAS_RESERVE,
            "deployer before RoundController deploy",
        );
        println("[4/5] deploying RoundController (1.5 GRAM)");
        sendAndVerify(
            deployer.address,
            createMessage({
                bounce: false,
                value: DEPLOY_CONTROLLER_VALUE,
                dest: { stateInit: controllerInit },
                body: TopUpTons {},
            }),
            "step4-deploy-controller",
        );
    } else {
        println("[4/5] SKIP: RoundController is already deployed; verifying identity and state");
    }
    verifyControllerConfig(
        controller,
        keeper,
        roundOpener,
        teamWallet,
        treasury.address,
        master,
        walletCode,
        ticketCode,
    );
    verifyControllerWalletBinding(controller, master, controllerWallet);

    // Detect whether funding is pending, completed, or drifted.
    val controllerWalletDeployed = scripts.isContractDeployed(controllerWallet);
    var funded = false;
    if (controllerWalletDeployed) {
        val balance = verifiedJettonWalletBalance(
            controllerWallet,
            controller,
            master,
            walletCode,
        );
        if (balance == 0) {
            funded = false;
        } else if (balance == CONTROLLER_FUNDING_RAW) {
            funded = true;
        } else {
            Assert.fail(format("unexpected controller JettonWallet balance {}", balance));
        }
    }

    if (!funded) {
        requireJettonBalance(
            treasuryWallet,
            treasury.address,
            master,
            walletCode,
            TOTAL_SUPPLY_RAW,
            "treasury JettonWallet before pool funding",
        );
        verifyControllerState(
            controller,
            keeper,
            roundOpener,
            teamWallet,
            treasury.address,
            master,
            walletCode,
            ticketCode,
            false,
        );

        // Stage 5: one 8.2B A9 transfer must fund 7B reward + 1.2B team exactly.
        requireBalance(
            treasury.address,
            FUNDING_TRANSFER_VALUE + SEND_GAS_RESERVE,
            "treasury before OP_TOP_UP_POOL",
        );
        println("[5/5] funding RoundController with 8.2B A9 (7B reward + 1.2B team)");
        sendAndVerify(
            treasury.address,
            createMessage({
                bounce: true,
                value: FUNDING_TRANSFER_VALUE,
                dest: treasuryWallet,
                body: buildTopUpTransferBody(treasury.address, controller),
            }),
            "step5-fund-controller",
        );
    } else {
        println("[5/5] SKIP: RoundController funding is already completed");
    }

    // Final receipt: all addresses, balances, governance and pool state must agree.
    verifyCompleteDeployment(
        master,
        controller,
        treasury.address,
        treasuryWallet,
        controllerWallet,
        keeper,
        roundOpener,
        teamWallet,
        metadataHash,
        walletCode,
        ticketCode,
    );
    masterStorage = verifyMasterDeployment(master, treasury.address, metadataHash, walletCode);

    println("A9_V175_TESTNET_DEPLOYMENT_OK=1");
    println("A9_JETTON_MASTER_ADDRESS={}", master);
    println("A9_ROUND_CONTROLLER_ADDRESS={}", controller);
    println("A9_TREASURY_JETTON_WALLET={}", treasuryWallet);
    println("A9_CONTROLLER_JETTON_WALLET={}", controllerWallet);
    println("A9_TOTAL_SUPPLY_RAW={}", masterStorage.totalSupply);
    println("A9_REWARD_POOL_RAW={}", REWARD_POOL_RAW);
    println("A9_TEAM_POOL_RAW={}", TEAM_POOL_RAW);
    println("A9_TREASURY_REMAINDER_RAW={}", TREASURY_REMAINDER_RAW);
    println("A9_CONTROLLER_FUNDING_RAW={}", CONTROLLER_FUNDING_RAW);
    println("A9_METADATA_URI_HASH=0x{:x}", metadataHash);
}
