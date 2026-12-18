// A9 协议 v16.3 — TEP-74 兼容钱包：A9 收款回执与第二跳 bounce 通知扩展
import "@stdlib/gas-payments"
import "storage"

contract JettonWallet {
    author: "A9 Protocol"
    version: "16.3.0"
    description: "TEP-74-compatible A9 Jetton Wallet with opt-in transfer receipt and second-hop bounce notifications for controller payouts."
    storage: WalletStorage
    incomingMessages: AllowedMessageToWallet
}

type AllowedMessageToWallet = AskToTransfer | AskToBurn | InternalTransferStep | TopUpTons

const OP_INTERNAL_TRANSFER_STEP: uint32 = 0x178d4519;
const OP_BURN_NOTIFICATION_FOR_MINTER: uint32 = 0x7bdd97de;

fun onBouncedMessage(in: InMessageBounced) {
    // Outgoing wallet messages use Only256BitsOfBody, which truncates the
    // original body after the opcode, queryId and jetton amount. Do not parse
    // the full struct here: the truncated transferInitiator/burnInitiator
    // address would underflow. Read only the prefix needed for recovery.
    in.bouncedBody.skipBouncedPrefix();
    if (in.bouncedBody.remainingBitsCount() < 32) { return; }
    val op = in.bouncedBody.loadUint(32) as uint32;
    if (op != OP_INTERNAL_TRANSFER_STEP && op != OP_BURN_NOTIFICATION_FOR_MINTER) { return; }
    if (in.bouncedBody.remainingBitsCount() < 64) { return; }
    val queryId = in.bouncedBody.loadUint(64) as uint64;
    if (in.bouncedBody.remainingBitsCount() < 4) { return; }
    val restored = in.bouncedBody.loadCoins();
    if (restored <= 0) { return; }
    var storage = lazy WalletStorage.load();
    storage.jettonBalance += restored;
    storage.save();
    // A9 v17.5: the standard wallet only restores itself on a second-hop
    // bounce. Notify its owner so the owner contract can record a failed
    // payout/team release/burn. The notice is funded by the returned bounce
    // value and failures are ignored (never a second bounce loop).
    if (op == OP_INTERNAL_TRANSFER_STEP) {
        createMessage({
            bounce: BounceMode.NoBounce,
            value: 0,
            dest: storage.ownerAddress,
            body: A9TransferBounceNotice { queryId, jettonAmount: restored },
        }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
    } else {
        createMessage({
            bounce: BounceMode.NoBounce,
            value: 0,
            dest: storage.ownerAddress,
            body: A9BurnBounceNotice { queryId, jettonAmount: restored },
        }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
    }
}

fun onInternalMessage(in: InMessage) {
    val msg = lazy AllowedMessageToWallet.fromSlice(in.body);

    match (msg) {
        InternalTransferStep => {
            var storage = lazy WalletStorage.load();
            if (in.senderAddress != storage.minterAddress) {
                val initiator = msg.transferInitiator;
                assert (initiator != null) throw JettonErrors.NotValidWallet;
                assert (
                    in.senderAddress == calcAddressOfJettonWallet(initiator!, storage.minterAddress, contract.getCode())
                ) throw JettonErrors.NotValidWallet;
            }
            storage.jettonBalance += msg.jettonAmount;
            storage.save();
            // forwardPayload is a TEP-74 Either: an inline payload keeps its
            // leading 0 tag bit before our 32-bit marker. Accept both the raw
            // marker and the tagged form so the A9 wallet is tolerant of the
            // representation used by the incoming transfer.
            val fid = msg.forwardPayload;
            val wantsReceipt =
                (fid.remainingBitsCount() >= 32 && fid.preloadUint(32) == A9_RECEIPT_REQUEST_OP) ||
                (fid.remainingBitsCount() >= 33 && fid.preloadUint(1) == 0
                    && fid.preloadUint(33) == (A9_RECEIPT_REQUEST_OP as int));

            if (msg.forwardTonAmount != 0) {
                createMessage({
                    bounce: BounceMode.NoBounce,
                    dest: storage.ownerAddress,
                    value: msg.forwardTonAmount,
                    body: TransferNotificationForRecipient {
                        queryId: msg.queryId,
                        jettonAmount: msg.jettonAmount,
                        transferInitiator: msg.transferInitiator,
                        forwardPayload: msg.forwardPayload,
                    },
                }).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
            }

            if (msg.sendExcessesTo != null) {
                val toLeave = contract.getOriginalBalance() - in.valueCoins + contract.getStorageDuePayment();
                reserveToncoinsOnBalance(max(toLeave, calculateJettonWalletMinStorageFee()), RESERVE_MODE_AT_MOST);
                if (wantsReceipt) {
                    createMessage({
                        bounce: BounceMode.NoBounce,
                        dest: msg.sendExcessesTo,
                        value: 0,
                        body: A9TransferReceipt {
                            queryId: msg.queryId,
                            jettonAmount: msg.jettonAmount,
                            senderWallet: in.senderAddress,
                        },
                    }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
                } else {
                    createMessage({
                        bounce: BounceMode.NoBounce,
                        dest: msg.sendExcessesTo,
                        value: 0,
                        body: ReturnExcessesBack { queryId: msg.queryId },
                    }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
                }
            }
        }

        AskToTransfer => {
            msg.forwardPayload.checkIsCorrectTlbEither();
            assert (msg.transferRecipient.getWorkchain() == MY_WORKCHAIN) throw JettonErrors.WrongWorkchain;
            checkAmountIsEnoughToTransfer(in.valueCoins, msg.forwardTonAmount, in.originalForwardFee);

            var storage = lazy WalletStorage.load();
            assert (in.senderAddress == storage.ownerAddress) throw JettonErrors.NotOwner;
            assert (storage.jettonBalance >= msg.jettonAmount) throw JettonErrors.BalanceError;
            storage.jettonBalance -= msg.jettonAmount;
            storage.save();

            createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                dest: calcDeployedJettonWallet(msg.transferRecipient, storage.minterAddress, contract.getCode()),
                value: 0,
                body: InternalTransferStep {
                    queryId: msg.queryId,
                    jettonAmount: msg.jettonAmount,
                    transferInitiator: storage.ownerAddress,
                    sendExcessesTo: msg.sendExcessesTo,
                    forwardTonAmount: msg.forwardTonAmount,
                    forwardPayload: msg.forwardPayload,
                },
            }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }

        AskToBurn => {
            checkAmountIsEnoughToBurn(in.valueCoins);

            var storage = lazy WalletStorage.load();
            assert (in.senderAddress == storage.ownerAddress) throw JettonErrors.NotOwner;
            assert (storage.jettonBalance >= msg.jettonAmount) throw JettonErrors.BalanceError;
            storage.jettonBalance -= msg.jettonAmount;
            storage.save();

            createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                dest: storage.minterAddress,
                value: 0,
                body: BurnNotificationForMinter {
                    queryId: msg.queryId,
                    jettonAmount: msg.jettonAmount,
                    burnInitiator: storage.ownerAddress,
                    sendExcessesTo: msg.sendExcessesTo,
                },
            }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }

        TopUpTons => {}
        else => throw 0xFFFF,
    }
}

get fun get_wallet_data(): JettonWalletDataReply {
    val storage = lazy WalletStorage.load();
    return {
        jettonBalance: storage.jettonBalance,
        ownerAddress: storage.ownerAddress,
        minterAddress: storage.minterAddress,
        jettonWalletCode: contract.getCode(),
    };
}
