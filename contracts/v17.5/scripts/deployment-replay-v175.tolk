// A9 v17.5 mainnet-deployment replay. Emulator only: no wallet keys, signing or network.
// Runs with the v17.5 build products and validates the real contract state transitions.
import "@stdlib/strings"
import "@acton/build"
import "@acton/emulation/network"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@acton/types/message"
import "@acton/types/transaction"
import "@acton/io"
import "@contracts/jetton/storage"
import "@contracts/types"

const REPLAY_NOW: uint32 = 1_797_468_800;
const TOTAL_SUPPLY_RAW: coins = 10_000_000_000_000_000_000;
const REWARD_POOL_RAW: uint128 = 7_000_000_000_000_000_000;
const TEAM_POOL_RAW: uint128 = 1_200_000_000_000_000_000;
const CONTROLLER_FUNDING_RAW: coins = 8_200_000_000_000_000_000;
const TREASURY_REMAINDER_RAW: coins = 1_800_000_000_000_000_000;
const REWARD_BASE_RAW: uint128 = 2_874_743_326_488_706;
const TEAM_BASE_RAW: uint128 = 492_813_141_683_778;
const METADATA_URI: string = "https://app.a9.lat/a9.json";

const JETTON_MASTER_CODE_HASH: uint256 = 0x1295f7ca239e4ae321ccc460c59b76a47886ea6c4634498facc3fceca301de64;
const JETTON_WALLET_CODE_HASH: uint256 = 0x13b0a5e30d8c2cd3a21f1814f587614e95719e6478213d2a39c3ce95878abdda;
const ROUND_CONTROLLER_CODE_HASH: uint256 = 0x64df8bd5d023739db055679df7fbd951d7d8c68faa7c4d131daaf0abd24e129f;
const STAKE_TICKET_CODE_HASH: uint256 = 0x512ee065d7533827a579224f6612902c9959379bb81c9420858df94e1c7cb057;

struct (0x00000015) ReplayMintOnce {
    queryId: uint64
    recipient: address
    tonAmount: coins
    jettonAmount: coins
    totalTonAmount: coins
    forwardPayload: RemainingBitsAndRefs
}

struct (0x0f8a7ea5) ReplayAskToTransfer {
    queryId: uint64
    jettonAmount: coins
    transferRecipient: address
    sendExcessesTo: address?
    customPayload: cell?
    forwardTonAmount: coins
    forwardPayload: RemainingBitsAndRefs
}

fun emptyPayload(): slice {
    return beginCell().storeUint(0, 1).toSlice();
}

fun topUpPayload(rewardRaw: uint128, teamRaw: uint128): slice {
    return beginCell()
        .storeUint(1, 1)
        .storeRef(buildTopUpPoolPayload(rewardRaw, teamRaw))
        .toSlice();
}

fun jettonBalance(master: address, owner: address): coins {
    val wallet = net.runGetMethod<address>(master, "get_wallet_address", [owner]);
    return net.runGetMethod<JettonWalletDataReply>(wallet, "get_wallet_data").jettonBalance;
}

fun requireAccountCode(addr: address, expected: uint256, label: string) {
    val info = testing.getAccountState(addr);
    assert (info != null) throw Errors.BadInput;
    val state = info!.storage.state;
    assert (state is TlbAccountStateActive) throw Errors.BadInput;
    assert (state.stateInit.code!.hash() == expected) throw Errors.BadInput;
    assert (build(label).hash() == expected) throw Errors.BadInput;
}

fun printAddress(label: string, addr: address) {
    println("A9_V175_REPLAY_{}={}", label, addr);
}

fun main() {
    testing.setNow(REPLAY_NOW);

    // Deliberately separate accounts: deployer != multisig != treasury != team != presale.
    val deployer = testing.treasury("v175-role-deployer");
    val multisig = testing.treasury("v175-role-multisig");
    val treasury = testing.treasury("v175-role-treasury");
    val team = testing.treasury("v175-role-team");
    val presale = testing.treasury("v175-role-presale");

    val masterCode = build("JettonMaster");
    val walletCode = build("JettonWallet");
    val controllerCode = build("RoundController");
    val ticketCode = build("StakeTicket");
    assert (masterCode.hash() == JETTON_MASTER_CODE_HASH) throw Errors.BadInput;
    assert (walletCode.hash() == JETTON_WALLET_CODE_HASH) throw Errors.BadInput;
    assert (controllerCode.hash() == ROUND_CONTROLLER_CODE_HASH) throw Errors.BadInput;
    assert (ticketCode.hash() == STAKE_TICKET_CODE_HASH) throw Errors.BadInput;

    // JettonMaster StateInit uses the final metadata URI and treasury as initial minter admin.
    var metadata: OnchainMetadataReply = { contentDict: [] };
    metadata.contentDict.set("uri".sha256(), METADATA_URI.prefixWith00());
    val metadataCell = metadata.toCell();
    val masterStorage = MasterStorage {
        totalSupply: 0,
        adminAddress: treasury.address,
        nextAdminAddress: null,
        metadata: metadataCell,
    };
    val masterInit = ContractState { code: masterCode, data: masterStorage.toCell() };
    val master = AutoDeployAddress { stateInit: masterInit }.calculateAddress();
    expect(net.send(deployer.address, createMessage({
        bounce: false,
        value: ton("0.5"),
        dest: { stateInit: masterInit },
        body: TopUpTons {},
    }))).toHaveSuccessfulDeploy({ to: master });
    requireAccountCode(master, JETTON_MASTER_CODE_HASH, "JettonMaster");

    val initial = net.runGetMethod<JettonDataReply>(master, "get_jetton_data");
    expect(initial.totalSupply).toEqual(0);
    expect(initial.mintable).toEqual(true);
    expect(initial.adminAddress).toEqual(treasury.address);
    expect(initial.jettonWalletCode.hash()).toEqual(JETTON_WALLET_CODE_HASH);
    expect(initial.jettonContent.hash()).toEqual(metadataCell.hash());

    // MintOnce creates exactly 10B A9 to treasury; the admin remains until custody is verified.
    expect(net.send(treasury.address, createMessage({
        bounce: true,
        value: ton("0.5"),
        dest: master,
        body: ReplayMintOnce {
            queryId: 1,
            recipient: treasury.address,
            tonAmount: ton("0.25"),
            jettonAmount: TOTAL_SUPPLY_RAW,
            totalTonAmount: ton("0.5"),
            forwardPayload: emptyPayload(),
        },
    }))).toHaveSuccessfulTx<ReplayMintOnce>({ to: master });

    val minted = net.runGetMethod<JettonDataReply>(master, "get_jetton_data");
    expect(minted.totalSupply).toEqual(TOTAL_SUPPLY_RAW as int);
    expect(minted.mintable).toEqual(false);
    expect(minted.adminAddress).toEqual(treasury.address);
    expect(minted.jettonWalletCode.hash()).toEqual(JETTON_WALLET_CODE_HASH);

    val treasuryWallet = calcAddressOfJettonWallet(treasury.address, master, walletCode);
    expect(net.runGetMethod<address>(master, "get_wallet_address", [treasury.address]))
        .toEqual(treasuryWallet);
    val treasuryWalletData = net.runGetMethod<JettonWalletDataReply>(treasuryWallet, "get_wallet_data");
    expect(treasuryWalletData.jettonBalance).toEqual(TOTAL_SUPPLY_RAW);
    expect(treasuryWalletData.ownerAddress).toEqual(treasury.address);
    expect(treasuryWalletData.minterAddress).toEqual(master);
    expect(treasuryWalletData.jettonWalletCode.hash()).toEqual(JETTON_WALLET_CODE_HASH);

    // DropMinterAdmin permanently revokes mint authority; a subsequent mint must fail.
    expect(net.send(treasury.address, createMessage({
        bounce: true,
        value: ton("0.05"),
        dest: master,
        body: DropMinterAdmin { queryId: 2 },
    }))).toHaveSuccessfulTx<DropMinterAdmin>({ to: master });
    val renounced = net.runGetMethod<JettonDataReply>(master, "get_jetton_data");
    expect(renounced.adminAddress == null).toEqual(true);
    expect(renounced.mintable).toEqual(false);
    expect(net.send(treasury.address, createMessage({
        bounce: true,
        value: ton("0.5"),
        dest: master,
        body: ReplayMintOnce {
            queryId: 3,
            recipient: treasury.address,
            tonAmount: ton("0.25"),
            jettonAmount: TOTAL_SUPPLY_RAW,
            totalTonAmount: ton("0.5"),
            forwardPayload: emptyPayload(),
        },
    }))).toHaveFailedTx<ReplayMintOnce>({ to: master, exitCode: JettonErrors.MintClosed });

    // Build the final RoundController StateInit with multisig as keeper/roundOpener and mainnet timing.
    val timing = ProtocolTiming {
        stakeDurationSeconds: 86400,
        earlyWindowSeconds: 21600,
        observationSeconds: 43200,
        candleCount: 12,
        minQualifiedCandles: 8,
        abortTimeoutSeconds: 604800,
        vestingSeconds: 1209600,
        roleTimelockSeconds: 172800,
    };
    val config = ProtocolConfig {
        keeper: multisig.address,
        roundOpener: multisig.address,
        jettonMaster: master,
        econ: ProtocolEcon {
            teamWallet: team.address,
            p0UsdE8: 116000,
            minStakeRaw: 100_000_000_000,
        }.toCell(),
        timing: timing.toCell(),
        codes: ProtocolCodes {
            jettonWalletCode: walletCode,
            ticketCode,
        }.toCell(),
    };
    val controllerStorage = Storage {
        config: config.toCell(),
        rounds: [],
        currentRoundId: 0,
        successCount: 0,
        scheduledSettled: 0,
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
    };
    val controllerInit = ContractState { code: controllerCode, data: controllerStorage.toCell() };
    val controller = AutoDeployAddress { stateInit: controllerInit }.calculateAddress();
    expect(net.send(deployer.address, createMessage({
        bounce: false,
        value: ton("1.5"),
        dest: { stateInit: controllerInit },
        body: TopUpTons {},
    }))).toHaveSuccessfulDeploy({ to: controller });
    requireAccountCode(controller, ROUND_CONTROLLER_CODE_HASH, "RoundController");

    val rcInfo = testing.getAccountState(controller)!;
    val rcState = rcInfo.storage.state;
    assert (rcState is TlbAccountStateActive) throw Errors.BadInput;
    val decodedController = Storage.fromCell(rcState.stateInit.data!);
    val decodedConfig = decodedController.config.load();
    val decodedEcon = decodedConfig.econ.load();
    val decodedTiming = decodedConfig.timing.load();
    val decodedCodes = decodedConfig.codes.load();
    expect(decodedConfig.keeper).toEqual(multisig.address);
    expect(decodedConfig.roundOpener).toEqual(multisig.address);
    expect(decodedConfig.jettonMaster).toEqual(master);
    expect(decodedEcon.teamWallet).toEqual(team.address);
    expect(decodedEcon.p0UsdE8).toEqual(116000);
    expect(decodedEcon.minStakeRaw).toEqual(100_000_000_000);
    expect(decodedTiming.stakeDurationSeconds).toEqual(86400);
    expect(decodedTiming.earlyWindowSeconds).toEqual(21600);
    expect(decodedTiming.observationSeconds).toEqual(43200);
    expect(decodedTiming.candleCount).toEqual(12);
    expect(decodedTiming.minQualifiedCandles).toEqual(8);
    expect(decodedTiming.abortTimeoutSeconds).toEqual(604800);
    expect(decodedTiming.vestingSeconds).toEqual(1209600);
    expect(decodedTiming.roleTimelockSeconds).toEqual(172800);
    expect(decodedCodes.jettonWalletCode.hash()).toEqual(JETTON_WALLET_CODE_HASH);
    expect(decodedCodes.ticketCode.hash()).toEqual(STAKE_TICKET_CODE_HASH);
    expect(decodedController.aux.load().treasury).toEqual(treasury.address);

    val gov = net.runGetMethod<GovernanceConfigView>(controller, "get_governance_config");
    expect(gov.keeper).toEqual(multisig.address);
    expect(gov.roundOpener).toEqual(multisig.address);
    expect(gov.teamWallet).toEqual(team.address);
    expect(gov.treasury).toEqual(treasury.address);
    expect(gov.roleTimelockSeconds).toEqual(172800);
    expect(gov.abortTimeoutSeconds).toEqual(604800);

    // OP_TOP_UP_POOL funds 7B reward pool + 1.2B team pool in one counted Jetton transfer.
    expect(net.send(treasury.address, createMessage({
        bounce: true,
        value: ton("0.4"),
        dest: treasuryWallet,
        body: ReplayAskToTransfer {
            queryId: 0x1750001,
            jettonAmount: CONTROLLER_FUNDING_RAW,
            transferRecipient: controller,
            sendExcessesTo: treasury.address,
            customPayload: null,
            forwardTonAmount: ton("0.15"),
            forwardPayload: topUpPayload(REWARD_POOL_RAW, TEAM_POOL_RAW),
        },
    }))).toHaveSuccessfulTx<AskToTransfer>({ from: treasury.address, to: treasuryWallet });

    val controllerWallet = calcAddressOfJettonWallet(controller, master, walletCode);
    expect(net.runGetMethod<address>(master, "get_wallet_address", [controller]))
        .toEqual(controllerWallet);
    expect(net.runGetMethod<address>(controller, "get_jetton_wallet_address"))
        .toEqual(controllerWallet);
    val controllerWalletData = net.runGetMethod<JettonWalletDataReply>(controllerWallet, "get_wallet_data");
    expect(controllerWalletData.jettonBalance).toEqual(CONTROLLER_FUNDING_RAW);
    expect(controllerWalletData.ownerAddress).toEqual(controller);
    expect(controllerWalletData.minterAddress).toEqual(master);
    expect(controllerWalletData.jettonWalletCode.hash()).toEqual(JETTON_WALLET_CODE_HASH);
    expect(jettonBalance(master, treasury.address)).toEqual(TREASURY_REMAINDER_RAW);
    expect(jettonBalance(master, controller)).toEqual(CONTROLLER_FUNDING_RAW);
    expect(net.runGetMethod<coins>(master, "get_total_supply")).toEqual(TOTAL_SUPPLY_RAW);

    // The top-up getter, schedule, protocol state and raw storage must agree exactly.
    val state = net.runGetMethod<ProtocolStateView>(controller, "get_protocol_state");
    expect(state.currentRoundId).toEqual(0);
    expect(state.successCount).toEqual(0);
    expect(state.poolRemainingRaw).toEqual(REWARD_POOL_RAW);
    expect(state.carryRaw).toEqual(0);
    expect(state.teamPoolRemainingRaw).toEqual(TEAM_POOL_RAW);
    expect(state.teamCarryRaw).toEqual(0);
    expect(state.lastSuccessAt).toEqual(0);
    expect(state.endAt).toEqual(0);
    expect(state.pendingTeamReleaseRaw).toEqual(0);
    expect(state.pendingBurnRaw).toEqual(0);

    val schedule = net.runGetMethod<PoolScheduleView>(controller, "get_pool_schedule");
    expect(schedule.scheduledRounds).toEqual(2435);
    expect(schedule.scheduledSettled).toEqual(0);
    expect(schedule.remainingSlots).toEqual(2435);
    expect(schedule.roundActive).toEqual(false);
    expect(schedule.carryOnly).toEqual(false);

    val (rewardFunded, teamFunded, rewardBase, rewardCarry) =
        net.runGetMethod<(uint128, uint128, uint128, uint128)>(controller, "get_reward_pool_budget");
    expect(rewardFunded).toEqual(REWARD_POOL_RAW);
    expect(teamFunded).toEqual(TEAM_POOL_RAW);
    expect(rewardBase).toEqual(REWARD_BASE_RAW);
    expect(rewardCarry).toEqual(0);

    val fundedState = testing.getAccountState(controller)!.storage.state;
    assert (fundedState is TlbAccountStateActive) throw Errors.BadInput;
    val fundedStorage = Storage.fromCell(fundedState.stateInit.data!);
    val fundedAux = fundedStorage.aux.load();
    expect(fundedAux.rewardFundedRaw).toEqual(REWARD_POOL_RAW);
    expect(fundedAux.teamFundedRaw).toEqual(TEAM_POOL_RAW);
    expect(fundedStorage.poolRemainingRaw).toEqual(REWARD_POOL_RAW);
    expect(fundedStorage.teamPoolRemainingRaw).toEqual(TEAM_POOL_RAW);
    expect(fundedStorage.carryRaw).toEqual(0);
    expect(fundedStorage.teamCarryRaw).toEqual(0);

    // Every configured wallet derives to the same pinned JettonWallet StateInit as the master getter.
    val teamWallet = calcAddressOfJettonWallet(team.address, master, walletCode);
    val presaleWallet = calcAddressOfJettonWallet(presale.address, master, walletCode);
    val multisigWallet = calcAddressOfJettonWallet(multisig.address, master, walletCode);
    val deployerWallet = calcAddressOfJettonWallet(deployer.address, master, walletCode);
    expect(net.runGetMethod<address>(master, "get_wallet_address", [team.address])).toEqual(teamWallet);
    expect(net.runGetMethod<address>(master, "get_wallet_address", [presale.address])).toEqual(presaleWallet);
    expect(net.runGetMethod<address>(master, "get_wallet_address", [multisig.address])).toEqual(multisigWallet);
    expect(net.runGetMethod<address>(master, "get_wallet_address", [deployer.address])).toEqual(deployerWallet);

    println("A9_V175_REPLAY_OK=1");
    println("A9_V175_REPLAY_NETWORK=emulator");
    printAddress("DEPLOYER", deployer.address);
    printAddress("MULTISIG", multisig.address);
    printAddress("KEEPER", gov.keeper);
    printAddress("ROUND_OPENER", gov.roundOpener);
    printAddress("TREASURY", treasury.address);
    printAddress("TEAM_WALLET", team.address);
    printAddress("PRESALE_HOT_WALLET", presale.address);
    printAddress("JETTON_MASTER", master);
    printAddress("ROUND_CONTROLLER", controller);
    printAddress("TREASURY_JETTON_WALLET", treasuryWallet);
    printAddress("CONTROLLER_JETTON_WALLET", controllerWallet);
    printAddress("TEAM_JETTON_WALLET", teamWallet);
    printAddress("PRESALE_JETTON_WALLET", presaleWallet);
    printAddress("MULTISIG_JETTON_WALLET", multisigWallet);
    printAddress("DEPLOYER_JETTON_WALLET", deployerWallet);
    println("A9_V175_REPLAY_JETTON_MASTER_CODE_HASH=0x{:x}", masterCode.hash());
    println("A9_V175_REPLAY_JETTON_WALLET_CODE_HASH=0x{:x}", walletCode.hash());
    println("A9_V175_REPLAY_ROUND_CONTROLLER_CODE_HASH=0x{:x}", controllerCode.hash());
    println("A9_V175_REPLAY_STAKE_TICKET_CODE_HASH=0x{:x}", ticketCode.hash());
    println("A9_V175_REPLAY_TOTAL_SUPPLY_RAW={}", TOTAL_SUPPLY_RAW);
    println("A9_V175_REPLAY_REWARD_POOL_RAW={}", REWARD_POOL_RAW);
    println("A9_V175_REPLAY_TEAM_POOL_RAW={}", TEAM_POOL_RAW);
    println("A9_V175_REPLAY_REWARD_BASE_RAW={}", REWARD_BASE_RAW);
    println("A9_V175_REPLAY_TEAM_BASE_RAW={}", TEAM_BASE_RAW);
    println("A9_V175_REPLAY_TREASURY_BALANCE_RAW={}", TREASURY_REMAINDER_RAW);
    println("A9_V175_REPLAY_CONTROLLER_BALANCE_RAW={}", CONTROLLER_FUNDING_RAW);
}
