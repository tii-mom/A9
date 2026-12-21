import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cellFromBits, parseBoc, serializeBoc } from '../src/ton-cell.mjs';
import { parseTonAddress } from '../src/ton-address.mjs';
import {
  OP, EVENTS, ERRORS, ROUND_STATUS, PAYOUT_QUEUE_REASON, TICKET_CONFIRM_KIND, AMOUNTS_NANO, RETRY_MIN_VALUE_NANO,
  V175_ROUND_CONTROLLER_VERSION, V175_STAKE_TICKET_VERSION, V175_JETTON_VERSION, V175_PROTOCOL_VERSION, A9_RECEIPT_REQUEST_OP,
  MESSAGE_SPECS, encodeMessage, encodeMessageBitsString, decodeMessage, messageBitLength, resolveMessageSpec, V175CodecError,
  depositId, splitDepositId,
  GETTER_LAYOUTS, decodeGetterResult, decodeGetRoundStack, decodeGetPendingDepositStack, decodeGetPendingTicketConfirmStack,
  decodeGetFailedPayoutStack, decodeGetProtocolStateStack, decodeGetGovernanceConfigStack, decodeGetPendingRoleUpdateStack,
  decodeGetRewardPoolBudgetStack, decodeGetPoolScheduleStack, decodeGetRewardPreviewStack, decodeGetTicketDataStack, decodeGetWalletDataStack,
  V175ReadModelError,
  V175OpsError, buildRetryDepositAck, buildRetryTicketConfirm, buildRetryUserPayout, buildRetrySettlePayouts,
  evaluateSettleGate, classifyContractError, isDepositPendingError,
  TICKET_STORAGE_INIT_BITS, JETTON_WALLET_STORAGE_INIT_BITS, ticketStorageInitBits, jettonWalletStorageInitBits,
  deriveTicketAddress, deriveJettonWalletAddress, resolveCodeCell, V175AddressError,
} from '../src/v175/index.mjs';

// ============================================================================
// 合约产物 / ABI 读取（contracts/v17.5；可被 A9_V175_CONTRACTS_ROOT 覆盖以便独立复制仓库）
// ============================================================================
const CONTRACTS_ROOT = process.env.A9_V175_CONTRACTS_ROOT
  ? new URL(`file://${process.env.A9_V175_CONTRACTS_ROOT.replace(/\/?$/, '/')}`)
  : new URL('../../contracts/v17.5/', import.meta.url);
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, CONTRACTS_ROOT), 'utf8'));
const ABIS = Object.fromEntries(['RoundController', 'StakeTicket', 'JettonMaster', 'JettonWallet']
  .map((name) => [name, readJson(`build/abi/${name}.json`)]));
const BUILDS = Object.fromEntries(['RoundController', 'StakeTicket', 'JettonMaster', 'JettonWallet']
  .map((name) => [name, readJson(`build/${name}.json`)]));
const ARTIFACTS_SHA = readFileSync(new URL('artifacts.sha256', CONTRACTS_ROOT), 'utf8');

const ADDR = {
  A: '0:' + '11'.repeat(32),
  B: '0:' + '22'.repeat(32),
  C: '0:' + '33'.repeat(32),
  D: '0:' + '44'.repeat(32),
};
const QID = (n) => 0x9e3779b97f4a7c15n + BigInt(n);

// 与 MESSAGE_SPECS 一一对应的合法样例（含 uint64 边界外的常见值、coins 4 字节值）。
const SAMPLE = {
  OpenRound: { queryId: QID(1), twap24hUsdE8: 11600000000n, targetPriceUsdE8: 13000000000n },
  SettleRound: { queryId: QID(2), roundId: 7, qualifiedCandles: 9, candleHash: BigInt('0x' + 'ab'.repeat(32)) },
  AbortRound: { queryId: QID(3) },
  RetrySettlePayouts: { queryId: QID(4) },
  CancelEmptyRound: { queryId: QID(5) },
  EmergencyAbortRound: { queryId: QID(6) },
  ProposeRoleUpdate: { queryId: QID(7), keeper: ADDR.A, roundOpener: ADDR.B, teamWallet: ADDR.C },
  ExecuteRoleUpdate: { queryId: QID(8) },
  CancelRoleUpdate: { queryId: QID(9) },
  AcceptRoleUpdate: { queryId: QID(10) },
  RetryUserPayout: { queryId: QID(11), payoutId: 42 },
  RetryTicketConfirm: { queryId: QID(12), ticket: ADDR.A },
  RetryDepositAck: { queryId: QID(13), depositId: depositId(7, 3), roundId: 7, owner: ADDR.B },
  TicketAddStake: { queryId: QID(14), depositId: depositId(9, 1), roundId: 9, amountRaw: 1500000000n, isEarly: true, owner: ADDR.C },
  TicketAddStakeAck: { queryId: QID(15), depositId: depositId(9, 1), roundId: 9, owner: ADDR.C },
  TicketDepositAckReq: { queryId: QID(16), depositId: depositId(9, 1), roundId: 9, owner: ADDR.C },
  TicketDepositSettled: { depositId: depositId(9, 1) },
  TicketClaimConfirm: { queryId: QID(17), rewardClaimedRaw: 5000000000n },
  TicketExitConfirm: { queryId: QID(18), exitedEarlyRaw: 1000000000n, exitedLateRaw: 2000000000n },
  TicketConfirmAck: { queryId: QID(19) },
  TicketClaim: { queryId: QID(20) },
  TicketClaimReq: { queryId: QID(21), owner: ADDR.D, roundId: 11, earlyAmountRaw: 100n, lateAmountRaw: 200n, principalDone: false, rewardClaimedRaw: 300n },
  TicketEarlyExit: { queryId: QID(22) },
  TicketEarlyExitReq: { queryId: QID(23), owner: ADDR.D, roundId: 11, earlyAmountRaw: 400n, lateAmountRaw: 500n },
  A9TransferBounceNotice: { queryId: QID(24), jettonAmount: 1500000000n },
  A9BurnBounceNotice: { queryId: QID(25), jettonAmount: 1500000000n },
  A9TransferReceipt: { queryId: QID(26), jettonAmount: 1500000000n, senderWallet: ADDR.A },
  ReturnExcessesIgnore: { queryId: QID(27) },
  TopUpTons: {},
};

// 精确位长（opcode 32 + 字段；coins=1500000000 为 4 字节 → 4+32=36 bits）。
const EXPECTED_BITS = {
  OpenRound: 352, SettleRound: 392, AbortRound: 96, RetrySettlePayouts: 96, CancelEmptyRound: 96, EmergencyAbortRound: 96,
  ProposeRoleUpdate: 897, ExecuteRoleUpdate: 96, CancelRoleUpdate: 96, AcceptRoleUpdate: 96, RetryUserPayout: 128,
  RetryTicketConfirm: 363, RetryDepositAck: 459,
  TicketAddStake: 524, TicketAddStakeAck: 459, TicketDepositAckReq: 459, TicketDepositSettled: 96, TicketClaimConfirm: 224,
  TicketExitConfirm: 352, TicketConfirmAck: 96, TicketClaim: 96, TicketClaimReq: 780, TicketEarlyExit: 96,
  TicketEarlyExitReq: 651,
  A9TransferBounceNotice: 132, A9BurnBounceNotice: 132, A9TransferReceipt: 399, ReturnExcessesIgnore: 96, TopUpTons: 32,
};

// 明确要求的消息操作码（含文档表格中的数值）。
const REQUIRED_OPCODES = {
  RetryDepositAck: 0x5254000e, TicketDepositAckReq: 0x52540308, TicketDepositSettled: 0x52540309,
  TicketAddStake: 0x52540301, TicketAddStakeAck: 0x52540302, TicketClaimConfirm: 0x52540402, TicketExitConfirm: 0x52540408,
  TicketConfirmAck: 0x52540409, RetryTicketConfirm: 0x5254000d, RetryUserPayout: 0x5254000c, RetrySettlePayouts: 0x52540005,
  SettleRound: 0x52540002, AbortRound: 0x52540003, EmergencyAbortRound: 0x52540007, CancelEmptyRound: 0x52540006,
  OpenRound: 0x52540001, TicketClaimReq: 0x52540405, TicketEarlyExitReq: 0x52540307, A9TransferReceipt: 0x6a9a0003,
  A9TransferBounceNotice: 0x6a9a0001, A9BurnBounceNotice: 0x6a9a0002,
};

// ============================================================================
// ABI 辅助
// ============================================================================
function abiTypeName(abi, idx) {
  const t = abi.unique_types[idx];
  if (!t) throw new Error(`missing unique_types[${idx}]`);
  if (t.kind === 'uintN') return `uint${t.n}`;
  if (t.kind === 'intN') return `int${t.n}`;
  if (t.kind === 'bool') return 'bool';
  if (t.kind === 'address') return 'address';
  if (t.kind === 'coins') return 'coins';
  if (t.kind === 'cell') return 'cell';
  if (t.kind === 'StructRef') return t.struct_name;
  if (t.kind === 'cellOf') return `cell<${abiTypeName(abi, t.inner_ty_idx)}>`;
  if (t.kind === 'nullable') return `(${abiTypeName(abi, t.inner_ty_idx)})?`;
  if (t.kind === 'mapKV') return `map<${abiTypeName(abi, t.key_ty_idx)},${abiTypeName(abi, t.value_ty_idx)}>`;
  if (t.kind === 'tensor') return `(${t.items_ty_idx.map((i) => abiTypeName(abi, i)).join(', ')})`;
  return t.kind;
}
const declsByName = (abi) => new Map(abi.declarations.filter((d) => d.name).map((d) => [d.name, d]));
function messageDecl(abi, name) {
  const d = declsByName(abi).get(name);
  return d && d.prefix ? { opcode: d.prefix.prefix_num, fields: d.fields.map((f) => [f.name, abiTypeName(abi, f.ty_idx)]) } : null;
}

function normalizeExpected(spec, sample) {
  const out = {};
  for (const [name, type] of spec.fields) {
    const v = sample[name];
    if (type === 'bool') out[name] = v;
    else if (type === 'address') out[name] = `${parseTonAddress(v).workchain}:${Array.from(parseTonAddress(v).hash, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    else out[name] = BigInt(v);
  }
  return out;
}

// ============================================================================
// 1. ABI / 版本 / 哈希 / getter 列表
// ============================================================================
test('ABI versions match v17.5 contracts (RoundController/StakeTicket 17.5.0, Jetton 16.3.0)', () => {
  assert.equal(ABIS.RoundController.version, '17.5.0');
  assert.equal(ABIS.StakeTicket.version, '17.5.0');
  assert.equal(ABIS.JettonMaster.version, '16.3.0');
  assert.equal(ABIS.JettonWallet.version, '16.3.0');
  assert.equal(V175_ROUND_CONTROLLER_VERSION, ABIS.RoundController.version);
  assert.equal(V175_STAKE_TICKET_VERSION, ABIS.StakeTicket.version);
  assert.equal(V175_JETTON_VERSION, ABIS.JettonWallet.version);
  assert.equal(V175_JETTON_VERSION, ABIS.JettonMaster.version);
  assert.equal(V175_PROTOCOL_VERSION, 'v17.5');
  assert.equal(ABIS.RoundController.contract_name, 'RoundController');
  assert.equal(ABIS.StakeTicket.contract_name, 'StakeTicket');
});

test('four contract artifacts and ABIs match artifacts.sha256 and build code hashes', async () => {
  const entries = new Map(ARTIFACTS_SHA.trim().split('\n').map((line) => {
    const [hash, file] = line.trim().split(/\s+/);
    return [file, hash];
  }));
  assert.equal(entries.size, 8);
  for (const name of ['JettonMaster', 'JettonWallet', 'RoundController', 'StakeTicket']) {
    for (const file of [`build/${name}.json`, `build/abi/${name}.json`]) {
      const bytes = readFileSync(new URL(file, CONTRACTS_ROOT));
      const actual = createHash('sha256').update(bytes).digest('hex');
      assert.equal(actual, entries.get(file), `artifacts.sha256 mismatch for ${file}`);
    }
    const build = BUILDS[name];
    assert.match(build.hash, /^[0-9A-F]{64}$/);
    const [codeRoot] = parseBoc(build.code_boc64);
    assert.equal((await codeRoot.hashHex()).toLowerCase(), build.hash.toLowerCase(), `${name} code BoC hash`);
  }
});

test('every message spec matches ABI struct prefix opcode and field order/types exactly', () => {
  for (const name of Object.keys(MESSAGE_SPECS)) {
    const spec = MESSAGE_SPECS[name];
    let found = null;
    for (const abiName of ['RoundController', 'StakeTicket', 'JettonWallet', 'JettonMaster']) {
      const decl = messageDecl(ABIS[abiName], name);
      if (decl) { found = { abiName, ...decl }; break; }
    }
    assert.ok(found, `${name} must be declared in a v17.5 ABI`);
    assert.equal(spec.opcode, found.opcode, `${name} opcode vs ABI prefix`);
    assert.deepEqual(spec.fields, found.fields, `${name} fields vs ABI`);
    assert.equal(spec.opcode, resolveMessageSpec(name).opcode);
    assert.equal(resolveMessageSpec(spec.opcode).name, name);
  }
  for (const [name, opcode] of Object.entries(REQUIRED_OPCODES)) {
    assert.equal(OP[{
      RetryDepositAck: 'RETRY_DEPOSIT_ACK', TicketDepositAckReq: 'TICKET_DEPOSIT_ACK_REQ', TicketDepositSettled: 'TICKET_DEPOSIT_SETTLED',
      TicketAddStake: 'TICKET_ADD_STAKE', TicketAddStakeAck: 'TICKET_ADD_STAKE_ACK', TicketClaimConfirm: 'TICKET_CLAIM_CONFIRM',
      TicketExitConfirm: 'TICKET_EXIT_CONFIRM', TicketConfirmAck: 'TICKET_CONFIRM_ACK', RetryTicketConfirm: 'RETRY_TICKET_CONFIRM',
      RetryUserPayout: 'RETRY_USER_PAYOUT', RetrySettlePayouts: 'RETRY_SETTLE_PAYOUTS', SettleRound: 'SETTLE_ROUND', AbortRound: 'ABORT_ROUND',
      EmergencyAbortRound: 'EMERGENCY_ABORT_ROUND', CancelEmptyRound: 'CANCEL_EMPTY_ROUND', OpenRound: 'OPEN_ROUND',
      TicketClaimReq: 'TICKET_CLAIM_REQ', TicketEarlyExitReq: 'TICKET_EARLY_EXIT_REQ', A9TransferReceipt: 'A9_TRANSFER_RECEIPT',
      A9TransferBounceNotice: 'A9_TRANSFER_BOUNCE_NOTICE', A9BurnBounceNotice: 'A9_BURN_BOUNCE_NOTICE',
    }[name]], opcode, `OP constant for ${name}`);
    assert.equal(MESSAGE_SPECS[name].opcode, opcode, `spec opcode for ${name}`);
  }
  assert.equal(A9_RECEIPT_REQUEST_OP, 0x6a9a0004);
  assert.ok(!Object.values(MESSAGE_SPECS).some((s) => s.opcode === A9_RECEIPT_REQUEST_OP));
});

test('RoundController/StakeTicket/Jetton ABI incoming and outgoing message sets match the adapter surface', () => {
  const incoming = (abi) => abi.incoming_messages.map((m) => declsByName(abi).get(m.body_ty_idx)?.name || abi.unique_types[m.body_ty_idx]?.struct_name || abi.unique_types[m.body_ty_idx]?.kind || 'cell');
  const outgoing = (abi) => abi.outgoing_messages.map((m) => declsByName(abi).get(m.body_ty_idx)?.name || abi.unique_types[m.body_ty_idx]?.struct_name || abi.unique_types[m.body_ty_idx]?.kind || 'cell');
  assert.deepEqual(incoming(ABIS.RoundController).sort(), [
    'OpenRound', 'SettleRound', 'AbortRound', 'CancelEmptyRound', 'EmergencyAbortRound', 'ProposeRoleUpdate', 'AcceptRoleUpdate',
    'ExecuteRoleUpdate', 'CancelRoleUpdate', 'RetrySettlePayouts', 'RetryUserPayout', 'RetryTicketConfirm', 'RetryDepositAck',
    'TransferNotification', 'TicketAddStakeAck', 'TicketClaimReq', 'TicketEarlyExitReq', 'TicketConfirmAck',
    'A9TransferBounceNotice', 'A9BurnBounceNotice', 'A9TransferReceipt', 'ReturnExcessesIgnore', 'TopUpTons',
  ].sort());
  assert.deepEqual(outgoing(ABIS.RoundController), ['cell', 'ReturnExcessesIgnore', 'TicketDepositSettled', 'TicketClaimConfirm', 'TicketExitConfirm', 'TicketDepositAckReq', 'TicketAddStake']);
  assert.deepEqual(incoming(ABIS.StakeTicket).sort(), ['TicketAddStake', 'TicketClaimConfirm', 'TicketExitConfirm', 'TicketClaim', 'TicketEarlyExit', 'TicketDepositAckReq', 'TicketDepositSettled'].sort());
  assert.deepEqual(outgoing(ABIS.StakeTicket), ['TicketExcesses', 'TicketAddStakeAck', 'TicketClaimReq', 'TicketEarlyExitReq', 'TicketConfirmAck']);
  assert.ok(incoming(ABIS.JettonWallet).includes('TopUpTons'));
  assert.deepEqual(outgoing(ABIS.JettonWallet), ['A9TransferBounceNotice', 'A9BurnBounceNotice', 'TransferNotificationForRecipient', 'A9TransferReceipt', 'ReturnExcessesBack', 'InternalTransferStep', 'BurnNotificationForMinter']);
  // 适配层覆盖核心消息
  for (const name of ['RetryDepositAck', 'TicketDepositAckReq', 'TicketDepositSettled', 'TicketAddStake', 'TicketAddStakeAck', 'TicketClaimConfirm', 'TicketExitConfirm', 'TicketConfirmAck', 'RetryTicketConfirm', 'RetryUserPayout', 'RetrySettlePayouts', 'SettleRound', 'AbortRound', 'EmergencyAbortRound', 'CancelEmptyRound', 'OpenRound', 'TicketClaimReq', 'TicketEarlyExitReq', 'A9TransferReceipt', 'A9TransferBounceNotice', 'A9BurnBounceNotice']) {
    assert.ok(MESSAGE_SPECS[name], `adapter must define ${name}`);
  }
});

test('getter list and return type layouts match ABI declarations field-by-field', () => {
  assert.deepEqual(ABIS.RoundController.get_methods.map((m) => m.name), [
    'get_protocol_state', 'get_round', 'get_reward_preview', 'get_jetton_wallet_address', 'get_ticket_address',
    'get_pending_role_update', 'get_pool_schedule', 'get_reward_pool_budget', 'get_governance_config',
    'get_failed_payout', 'get_pending_ticket_confirm', 'get_pending_deposit',
  ]);
  assert.deepEqual(ABIS.StakeTicket.get_methods.map((m) => m.name), ['get_ticket_data']);
  assert.deepEqual(ABIS.JettonWallet.get_methods.map((m) => m.name), ['get_wallet_data']);
  assert.deepEqual(ABIS.JettonMaster.get_methods.map((m) => m.name), ['get_jetton_data', 'get_wallet_address', 'get_total_supply']);

  const findGetter = (name) => {
    for (const abi of Object.values(ABIS)) {
      const g = abi.get_methods.find((m) => m.name === name);
      if (g) return { abi, method: g };
    }
    throw new Error(`getter ${name} not in any ABI`);
  };
  for (const [name, layout] of Object.entries(GETTER_LAYOUTS)) {
    const { abi, method } = findGetter(name);
    const ret = abi.unique_types[method.return_ty_idx];
    if (layout.shape === 'struct') {
      assert.equal(ret.kind, 'StructRef', `${name} returns struct`);
      const decl = declsByName(abi).get(ret.struct_name);
      assert.deepEqual(decl.fields.map((f) => [f.name, abiTypeName(abi, f.ty_idx)]), layout.fields, `${name} struct fields`);
    } else if (layout.shape === 'nullableStruct') {
      assert.equal(ret.kind, 'nullable', `${name} returns nullable struct`);
      assert.equal(ret.stack_width, layout.fields.length + 1, `${name} nullable stack width (fields + typeid)`);
      const inner = abi.unique_types[ret.inner_ty_idx];
      assert.equal(inner.kind, 'StructRef');
      const decl = declsByName(abi).get(inner.struct_name);
      assert.deepEqual(decl.fields.map((f) => [f.name, abiTypeName(abi, f.ty_idx)]), layout.fields, `${name} nullable struct fields`);
    } else if (layout.shape === 'nullableCellStruct') {
      assert.equal(ret.kind, 'nullable', `${name} returns nullable cell`);
      const inner = abi.unique_types[ret.inner_ty_idx];
      assert.equal(inner.kind, 'cellOf');
      const struct = abi.unique_types[inner.inner_ty_idx];
      assert.equal(struct.kind, 'StructRef');
      const decl = declsByName(abi).get(struct.struct_name);
      assert.deepEqual(decl.fields.map((f) => [f.name, abiTypeName(abi, f.ty_idx)]), layout.fields, `${name} cell struct fields`);
    } else if (layout.shape === 'tensor') {
      assert.equal(ret.kind, 'tensor');
      assert.deepEqual(ret.items_ty_idx.map((i) => abiTypeName(abi, i)), layout.fields.map(([, type]) => type));
    } else if (layout.shape === 'jetton-master') {
      assert.equal(ret.kind, 'StructRef', `${name} returns JettonDataReply struct`);
      const decl = declsByName(abi).get(ret.struct_name);
      assert.equal(decl.name, 'JettonDataReply', `${name} struct name`);
      assert.deepEqual(
        decl.fields.map((f) => [f.name, abiTypeName(abi, f.ty_idx)]),
        [
          ['totalSupply', 'int'],
          ['mintable', 'bool'],
          ['adminAddress', 'addressOpt'],
          ['jettonContent', 'cell<OnchainMetadataReply>'],
          ['jettonWalletCode', 'cell'],
        ],
        `${name} ABI fields`,
      );
      assert.deepEqual(
        layout.fields.map(([field]) => field),
        ['totalSupplyRaw', 'mintable', 'adminAddress', 'jettonContent', 'jettonWalletCode'],
        `${name} layout field order`,
      );
    } else if (layout.shape === 'address') {
      assert.equal(ret.kind, 'address');
    } else if (layout.shape === 'coins') {
      assert.equal(ret.kind, 'coins');
    } else {
      assert.fail(`unknown layout shape ${layout.shape}`);
    }
  }
  // 特别锁定 RoundView 末尾为 pendingDeposits（v17.5 E1）。
  assert.equal(GETTER_LAYOUTS.get_round.fields.at(-1)[0], 'pendingDeposits');
  const roundDecl = declsByName(ABIS.RoundController).get('RoundView');
  assert.equal(roundDecl.fields.at(-1).name, 'pendingDeposits');
  assert.equal(abiTypeName(ABIS.RoundController, roundDecl.fields.at(-1).ty_idx), 'uint32');
  const ticketDecl = declsByName(ABIS.StakeTicket).get('TicketStorage');
  assert.deepEqual(ticketDecl.fields.map((f) => f.name).slice(-2), ['confirmSeq', 'appliedDeposits']);
});

test('error codes, events, statuses and retry amounts mirror the v17.5 sources', () => {
  for (const err of ABIS.RoundController.thrown_errors) {
    if (!err.name.startsWith('Errors.')) continue;
    const short = err.name.slice('Errors.'.length);
    assert.equal(ERRORS[short], err.err_code, `ERRORS.${short}`);
  }
  assert.equal(ERRORS.RecoveryNotFound, 247);
  assert.equal(ERRORS.NoPendingTicketConfirm, 249);
  assert.equal(ERRORS.DepositPending, 250);
  assert.equal(ERRORS.NotEnoughValue, 234);
  assert.equal(ERRORS.NothingToRetry, 240);
  // ABI 事件前缀
  const evBySlug = new Map();
  for (const ev of ABIS.RoundController.emitted_events) {
    const decl = declsByName(ABIS.RoundController).get(ABIS.RoundController.unique_types[ev.body_ty_idx].struct_name);
    const slug = decl.name.replace(/^Ev/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toUpperCase();
    evBySlug.set(slug, decl.prefix.prefix_num);
  }
  assert.deepEqual(EVENTS, Object.fromEntries(evBySlug));
  assert.deepEqual(ROUND_STATUS, { UNOPENED: 0, ACTIVE: 1, SUCCEEDED: 2, FAILED: 3, ABORTED: 4 });
  assert.deepEqual(PAYOUT_QUEUE_REASON, { BOUNCE: 1, LOW_GAS_DEPOSIT: 2, DEPOSIT_REFUND: 3 });
  assert.deepEqual(TICKET_CONFIRM_KIND, { CLAIM: 1, EARLY_EXIT: 2 });
  // 金额门槛（nanoGRAM / nanoTON）
  assert.equal(AMOUNTS_NANO.MIN_RETRY_DEPOSIT_ACK_VALUE, 50_000_000n);
  assert.equal(AMOUNTS_NANO.MIN_RETRY_TICKET_CONFIRM_VALUE, 120_000_000n);
  assert.equal(AMOUNTS_NANO.MIN_RETRY_USER_PAYOUT_VALUE, 180_000_000n);
  assert.equal(AMOUNTS_NANO.MIN_RETRY_SETTLE_PAYOUTS_VALUE, 350_000_000n);
  assert.equal(AMOUNTS_NANO.MIN_DEPOSIT_VALUE, 100_000_000n);
  assert.equal(AMOUNTS_NANO.MIN_DEPOSIT_REQUIRED, 120_000_000n);
  assert.equal(AMOUNTS_NANO.RETRY_TICKET_CONFIRM_VALUE, 100_000_000n);
  assert.equal(AMOUNTS_NANO.RETRY_DEPOSIT_ACK_FORWARD_VALUE, 20_000_000n);
  assert.equal(AMOUNTS_NANO.DEPOSIT_SETTLED_VALUE, 5_000_000n);
  assert.equal(AMOUNTS_NANO.TICKET_MIN_BALANCE, 100_000_000n);
  assert.equal(RETRY_MIN_VALUE_NANO.RetryDepositAck, 50_000_000n);
  assert.equal(RETRY_MIN_VALUE_NANO.RetryTicketConfirm, 120_000_000n);
  assert.equal(RETRY_MIN_VALUE_NANO.RetryUserPayout, 180_000_000n);
  assert.equal(RETRY_MIN_VALUE_NANO.RetrySettlePayouts, 350_000_000n);
});

// ============================================================================
// 2. 消息编解码：精确位长 + round-trip
// ============================================================================
test('all v17.5 messages encode to exact bit lengths and round-trip through Cell and BoC', async () => {
  for (const name of Object.keys(MESSAGE_SPECS)) {
    const spec = MESSAGE_SPECS[name];
    const sample = SAMPLE[name];
    assert.ok(sample, `sample for ${name}`);
    const cell = encodeMessage(name, sample);
    assert.equal(cell.bits, EXPECTED_BITS[name], `${name} bit length`);
    assert.equal(messageBitLength(name, sample), EXPECTED_BITS[name], `${name} messageBitLength`);
    assert.equal(cell.refs.length, 0);
    const bits = encodeMessageBitsString(name, sample);
    assert.equal(bits.length, EXPECTED_BITS[name]);
    assert.equal(parseInt(bits.slice(0, 32), 2), spec.opcode, `${name} opcode bits`);
    const expected = normalizeExpected(spec, sample);

    const decodedCell = decodeMessage(cell, { expectedName: name });
    assert.equal(decodedCell.name, name);
    assert.equal(decodedCell.opcode, spec.opcode);
    assert.deepEqual(decodedCell.fields, expected, `${name} round-trip from Cell`);

    const boc = await serializeBoc(cell);
    const [root] = parseBoc(boc);
    assert.equal(root.bits, EXPECTED_BITS[name]);
    const decodedBoc = decodeMessage(boc);
    assert.equal(decodedBoc.name, name);
    assert.deepEqual(decodedBoc.fields, expected, `${name} round-trip from BoC`);

    // 编码后解码再编码逐 bit 一致
    assert.equal(encodeMessageBitsString(decodedBoc.name, decodedBoc.fields), bits);
  }
});

test('specific documented bit lengths (depositId 524/459/96, claim 780/224/352, receipts with coins) are locked', () => {
  assert.equal(encodeMessage('TicketAddStake', SAMPLE.TicketAddStake).bits, 524);
  assert.equal(encodeMessage('TicketAddStakeAck', SAMPLE.TicketAddStakeAck).bits, 459);
  assert.equal(encodeMessage('TicketDepositAckReq', SAMPLE.TicketDepositAckReq).bits, 459);
  assert.equal(encodeMessage('RetryDepositAck', SAMPLE.RetryDepositAck).bits, 459);
  assert.equal(encodeMessage('TicketDepositSettled', SAMPLE.TicketDepositSettled).bits, 96);
  assert.equal(encodeMessage('TicketClaimReq', SAMPLE.TicketClaimReq).bits, 780);
  assert.equal(encodeMessage('TicketClaimConfirm', SAMPLE.TicketClaimConfirm).bits, 224);
  assert.equal(encodeMessage('TicketExitConfirm', SAMPLE.TicketExitConfirm).bits, 352);
  assert.equal(encodeMessage('RetryTicketConfirm', SAMPLE.RetryTicketConfirm).bits, 363);
  assert.equal(encodeMessage('RetryUserPayout', SAMPLE.RetryUserPayout).bits, 128);

  // coins 为变长 VarUInteger 16：0 → 4 bits；1 字节 → 12 bits；8 字节 → 68 bits；15 字节 → 124 bits。
  const receipt = (jettonAmount) => encodeMessage('A9TransferReceipt', { queryId: 1n, jettonAmount, senderWallet: ADDR.A });
  assert.equal(receipt(0n).bits, 32 + 64 + 4 + 267);
  assert.equal(receipt(255n).bits, 32 + 64 + 12 + 267);
  assert.equal(receipt(256n).bits, 32 + 64 + 20 + 267);
  assert.equal(receipt((1n << 64n) - 1n).bits, 32 + 64 + 68 + 267);
  assert.equal(receipt((1n << 120n) - 1n).bits, 32 + 64 + 124 + 267);
  assert.equal(decodeMessage(receipt((1n << 120n) - 1n)).fields.jettonAmount, (1n << 120n) - 1n);
  assert.equal(decodeMessage(receipt(0n)).fields.jettonAmount, 0n);
  assert.throws(() => receipt(1n << 120n), (e) => e instanceof V175CodecError && e.code === 'FIELD_OUT_OF_RANGE');
  const notice = encodeMessage('A9TransferBounceNotice', { queryId: 5n, jettonAmount: 0n });
  assert.equal(notice.bits, 96 + 4);
  assert.equal(decodeMessage(notice).fields.jettonAmount, 0n);
  const burn = encodeMessage('A9BurnBounceNotice', { queryId: 6n, jettonAmount: 255n });
  assert.equal(burn.bits, 96 + 12);
  assert.deepEqual(decodeMessage(burn).fields, { queryId: 6n, jettonAmount: 255n });
});

test('depositId high 32 bits appear in TicketAddStake/Ack/Req/RetryDepositAck and decode identically', () => {
  const id = depositId(0x01020304, 0x05060708);
  assert.equal(id, 0x0102030405060708n);
  const fields = { queryId: 9n, depositId: id, roundId: 0x01020304, owner: ADDR.B };
  for (const name of ['TicketAddStakeAck', 'TicketDepositAckReq', 'RetryDepositAck']) {
    const cell = encodeMessage(name, fields);
    const decoded = decodeMessage(cell);
    assert.equal(decoded.name, name);
    assert.equal(decoded.fields.depositId, id);
    assert.equal(decoded.fields.depositId >> 32n, 0x01020304n);
    assert.equal(decoded.fields.depositId & 0xffffffffn, 0x05060708n);
    assert.equal(decoded.fields.roundId, 0x01020304n);
    assert.equal(decoded.fields.owner, ADDR.B);
  }
  const addStake = decodeMessage(encodeMessage('TicketAddStake', SAMPLE.TicketAddStake));
  assert.deepEqual(Object.keys(addStake.fields), ['queryId', 'depositId', 'roundId', 'amountRaw', 'isEarly', 'owner']);
  assert.equal(addStake.fields.depositId, depositId(9, 1));
  const ack = decodeMessage(encodeMessage('TicketAddStakeAck', SAMPLE.TicketAddStakeAck));
  assert.deepEqual(Object.keys(ack.fields), ['queryId', 'depositId', 'roundId', 'owner']);
  assert.equal(ack.fields.depositId, depositId(9, 1));
});

test('depositId()/splitDepositId() pure helpers cover boundaries', () => {
  assert.equal(depositId(1, 0), 0x0000000100000000n);
  assert.equal(depositId(0, 0), 0n);
  assert.equal(depositId(0, 1), 1n);
  assert.equal(depositId(0xffffffff, 0xffffffff), 0xffffffffffffffffn);
  assert.deepEqual(splitDepositId(depositId(1, 0)), { roundId: 1, seq: 0 });
  assert.deepEqual(splitDepositId(depositId(7, 3)), { roundId: 7, seq: 3 });
  assert.deepEqual(splitDepositId('0xffffffffffffffff'), { roundId: 0xffffffff, seq: 0xffffffff });
  assert.deepEqual(splitDepositId(0x0102030405060708n), { roundId: 0x01020304, seq: 0x05060708 });
  assert.throws(() => depositId(-1, 0), RangeError);
  assert.throws(() => depositId(1, 0x100000000), RangeError);
  assert.throws(() => splitDepositId(1n << 64n), RangeError);
  assert.throws(() => splitDepositId(-1n), RangeError);
});

test('codec rejects malformed bodies strictly (trailing bits, refs, unknown opcode, bad fields)', () => {
  const cell = encodeMessage('TicketClaimConfirm', SAMPLE.TicketClaimConfirm);
  assert.equal(cell.bits, 224);
  // 追加 1 bit → 多余位必须拒绝（防止附加数据/旧布局绕过）
  const bits = encodeMessageBitsString('TicketClaimConfirm', SAMPLE.TicketClaimConfirm);
  assert.throws(() => decodeMessage(cellFromBits(`${bits}0`)), (e) => e instanceof V175CodecError && e.code === 'TRAILING_BITS');
  // 截断
  assert.throws(() => decodeMessage(cellFromBits(bits.slice(0, -1))), (e) => e.code === 'TRUNCATED_BODY');
  // 带引用
  assert.throws(() => decodeMessage(cellFromBits(bits, [cellFromBits('0')])), (e) => e.code === 'UNEXPECTED_REFS');
  // 未知操作码
  assert.throws(() => decodeMessage(cellFromBits('00000000000000000000000000000000')), (e) => e.code === 'UNKNOWN_MESSAGE');
  // 长度不足 32 位
  assert.throws(() => decodeMessage(cellFromBits('101')), (e) => e.code === 'TRUNCATED_BODY');
  // expectedName 不符
  assert.throws(() => decodeMessage(cell, { expectedName: 'TicketExitConfirm' }), (e) => e.code === 'UNEXPECTED_MESSAGE');
  // 字段校验
  assert.throws(() => encodeMessage('TicketAddStake', { ...SAMPLE.TicketAddStake, isEarly: 1 }), (e) => e.code === 'INVALID_FIELD');
  assert.throws(() => encodeMessage('TicketAddStake', { ...SAMPLE.TicketAddStake, roundId: -1 }), (e) => e.code === 'FIELD_OUT_OF_RANGE');
  assert.throws(() => encodeMessage('TicketAddStake', { ...SAMPLE.TicketAddStake, owner: 'not-an-address' }), (e) => e.code === 'INVALID_ADDRESS');
  assert.throws(() => encodeMessage('TicketAddStake', { ...SAMPLE.TicketAddStake, extra: 1 }), (e) => e.code === 'INVALID_FIELDS');
  const { owner: _omit, ...missing } = SAMPLE.TicketAddStake;
  assert.throws(() => encodeMessage('TicketAddStake', missing), (e) => e.code === 'MISSING_FIELD');
  assert.throws(() => encodeMessage('UnknownMessage', {}), (e) => e.code === 'UNKNOWN_MESSAGE');
  assert.throws(() => decodeMessage('not-a-boc'), (e) => e.code === 'INVALID_BOC');
});

// ============================================================================
// 3. getter 只读模型解析
// ============================================================================
const numItem = (v) => ['num', '0x' + BigInt(v).toString(16)];
const boolItem = (v) => ['num', v ? '-1' : '0'];
const hashBits = (hex64) => hex64.replace(/^0x/i, '').split('').map((c) => parseInt(c, 16).toString(2).padStart(4, '0')).join('');
const rawAddressBits = (address) => `10000000000${hashBits(Buffer.from(parseTonAddress(address).hash).toString('hex'))}`;
async function addrItem(address) {
  const boc = await serializeBoc(cellFromBits(rawAddressBits(address)));
  return ['slice', { bytes: boc }];
}
const cellItem = async (bits) => ['cell', { bytes: await serializeBoc(cellFromBits(bits)) }];

test('get_round parses all 17 RoundView fields with pendingDeposits last', async () => {
  const values = {
    status: 1, targetPriceUsdE8: 13000000000n, twap24hUsdE8: 11600000000n, stakeOpenAt: 1700000000n, stakeCloseAt: 1700086400n,
    settledAt: 1700129600n, totalStakeRaw: 500000000000n, earlyStakeRaw: 100000000000n, rewardBudgetRaw: 700000000000n,
    qualifiedCandles: 9, candleHash: BigInt('0x' + 'cd'.repeat(32)), immediateBps: 2000, vestingSeconds: 1209600,
    earlyWindowSeconds: 21600, lockedTotalRaw: 560000000000n, stakeCount: 12, pendingDeposits: 2,
  };
  const stack = await Promise.all(GETTER_LAYOUTS.get_round.fields.map(async ([name, type]) => {
    if (type === 'address') return addrItem(values[name]);
    if (type === 'bool') return boolItem(values[name]);
    return numItem(values[name]);
  }));
  const round = decodeGetRoundStack(stack);
  assert.deepEqual(Object.keys(round), GETTER_LAYOUTS.get_round.fields.map(([name]) => name));
  assert.equal(Object.keys(round).at(-1), 'pendingDeposits');
  assert.deepEqual(round, values);
  assert.equal(typeof round.status, 'number');
  assert.equal(typeof round.stakeOpenAt, 'bigint');
  assert.equal(typeof round.candleHash, 'bigint');
  assert.deepEqual(decodeGetterResult('get_round', stack), values);

  // 16 字段（旧 v17.4 C 布局）必须拒绝
  assert.throws(() => decodeGetRoundStack(stack.slice(0, 16)), (e) => e instanceof V175ReadModelError && e.code === 'INVALID_GETTER_STACK');
  // 非法状态码拒绝
  const badStatus = [...stack];
  badStatus[0] = numItem(9);
  assert.throws(() => decodeGetRoundStack(badStatus), V175ReadModelError);
  // 非 uint32 范围拒绝
  const badPending = [...stack];
  badPending[16] = numItem(1n << 32n);
  assert.throws(() => decodeGetRoundStack(badPending), V175ReadModelError);
});

test('get_protocol_state / get_governance_config / get_pool_schedule / get_reward_pool_budget / get_reward_preview parse types', async () => {
  const protoValues = [5, 4, 100n, 11n, 200n, 22n, 1700000000n, 1800000000n, 300n, 400n];
  const protoStack = protoValues.map(numItem);
  const proto = decodeGetProtocolStateStack(protoStack);
  assert.deepEqual(proto, {
    currentRoundId: 5, successCount: 4, poolRemainingRaw: 100n, carryRaw: 11n, teamPoolRemainingRaw: 200n, teamCarryRaw: 22n,
    lastSuccessAt: 1700000000n, endAt: 1800000000n, pendingTeamReleaseRaw: 300n, pendingBurnRaw: 400n,
  });
  assert.deepEqual(decodeGetterResult('get_protocol_state', protoStack), proto);

  const govStack = [await addrItem(ADDR.A), await addrItem(ADDR.B), await addrItem(ADDR.C), await addrItem(ADDR.D), numItem(172800), numItem(604800)];
  assert.deepEqual(decodeGetGovernanceConfigStack(govStack), {
    keeper: ADDR.A, roundOpener: ADDR.B, teamWallet: ADDR.C, treasury: ADDR.D, roleTimelockSeconds: 172800, abortTimeoutSeconds: 604800,
  });

  assert.deepEqual(decodeGetPoolScheduleStack([numItem(2435), numItem(3), numItem(2432), boolItem(true), boolItem(false)]), {
    scheduledRounds: 2435, scheduledSettled: 3, remainingSlots: 2432, roundActive: true, carryOnly: false,
  });
  assert.deepEqual(decodeGetRewardPoolBudgetStack([numItem(1n), numItem(2n), numItem(3n), numItem(4n)]), {
    rewardFundedRaw: 1n, teamFundedRaw: 2n, baseRaw: 3n, budgetCarryRaw: 4n,
  });
  assert.deepEqual(decodeGetRewardPreviewStack([numItem(10n), numItem(2n), numItem(8n), numItem(3n)]), {
    totalRewardRaw: 10n, immediateRaw: 2n, lockedRaw: 8n, unlockedLockedRaw: 3n,
  });
  assert.throws(() => decodeGetPoolScheduleStack([numItem(1), numItem(2)]), V175ReadModelError);
});

test('nullable getters: get_pending_deposit / get_pending_ticket_confirm / get_failed_payout (N fields + typeid slot)', async () => {
  // get_pending_deposit: [roundId, owner, amountRaw, isEarly, typeid]
  const presentDeposit = [numItem(7), await addrItem(ADDR.A), numItem(123n), boolItem(true), numItem(0x2a)];
  assert.deepEqual(decodeGetPendingDepositStack(presentDeposit), { roundId: 7, owner: ADDR.A, amountRaw: 123n, isEarly: true });
  assert.deepEqual(decodeGetterResult('get_pending_deposit', presentDeposit), { roundId: 7, owner: ADDR.A, amountRaw: 123n, isEarly: true });
  const absentDeposit = [numItem(0), numItem(0), numItem(0), boolItem(false), numItem(0)];
  assert.equal(decodeGetPendingDepositStack(absentDeposit), null);
  assert.equal(decodeGetPendingDepositStack([['null'], ['null'], ['null'], ['null'], ['num', '0']]), null);

  // get_pending_ticket_confirm: [kind, queryId, firstRaw, secondRaw, typeid]
  const presentConfirm = [numItem(1), numItem(0x123456789abcdef0n), numItem(111n), numItem(0n), numItem(0x2b)];
  assert.deepEqual(decodeGetPendingTicketConfirmStack(presentConfirm), {
    kind: 1, queryId: 0x123456789abcdef0n, firstRaw: 111n, secondRaw: 0n,
  });
  const exitConfirm = [numItem(2), numItem(9n), numItem(100n), numItem(200n), numItem(0x2c)];
  assert.deepEqual(decodeGetPendingTicketConfirmStack(exitConfirm), { kind: 2, queryId: 9n, firstRaw: 100n, secondRaw: 200n });
  assert.equal(decodeGetPendingTicketConfirmStack([numItem(0), numItem(0), numItem(0), numItem(0), numItem(0)]), null);
  const badKind = [numItem(3), numItem(1n), numItem(0n), numItem(0n), numItem(0x2d)];
  assert.throws(() => decodeGetPendingTicketConfirmStack(badKind), V175ReadModelError);

  // get_failed_payout: [recipient, amountRaw, typeid]
  const presentPayout = [await addrItem(ADDR.B), numItem(555n), numItem(0x2e)];
  assert.deepEqual(decodeGetFailedPayoutStack(presentPayout), { recipient: ADDR.B, amountRaw: 555n });
  assert.equal(decodeGetFailedPayoutStack([numItem(0), numItem(0), numItem(0)]), null);

  // 栈宽度不符合（少 typeid / 多槽）拒绝
  assert.throws(() => decodeGetPendingDepositStack(presentDeposit.slice(0, 4)), V175ReadModelError);
  assert.throws(() => decodeGetFailedPayoutStack([numItem(1), numItem(2), numItem(3), numItem(4)]), V175ReadModelError);
});

test('get_pending_role_update returns null or decodes PendingRoleUpdate from cell<...>', async () => {
  assert.equal(decodeGetPendingRoleUpdateStack([['null']]), null);
  assert.equal(decodeGetPendingRoleUpdateStack([['num', '0']]), null);
  // Real TON testnet TonCenter v2 response for an empty nullable Cell.
  assert.equal(decodeGetPendingRoleUpdateStack([['list', { '@type': 'tvm.list', elements: [] }]]), null);
  const bits = rawAddressBits(ADDR.A) + rawAddressBits(ADDR.B) + rawAddressBits(ADDR.C) + (1700000000n).toString(2).padStart(64, '0') + '1';
  const parsed = decodeGetPendingRoleUpdateStack([await cellItem(bits)]);
  assert.deepEqual(parsed, { keeper: ADDR.A, roundOpener: ADDR.B, teamWallet: ADDR.C, executeAfter: 1700000000n, newOpenerAccepted: true });
  assert.throws(() => decodeGetPendingRoleUpdateStack([['num', '1']]), V175ReadModelError);
  const trailingRoleCell = await cellItem(bits + '0');
  assert.throws(() => decodeGetPendingRoleUpdateStack([trailingRoleCell]), V175ReadModelError);
});

test('get_ticket_data and get_wallet_data decode 10/4 fields; address getters normalize friendly input', async () => {
  const ticketStack = [
    await addrItem(ADDR.A), await addrItem(ADDR.B), numItem(4), numItem(1000n), numItem(400n), numItem(600n),
    boolItem(false), numItem(50n), boolItem(false), boolItem(true),
  ];
  assert.deepEqual(decodeGetTicketDataStack(ticketStack), {
    rc: ADDR.A, owner: ADDR.B, roundId: 4, amountRaw: 1000n, earlyAmountRaw: 400n, lateAmountRaw: 600n,
    principalDone: false, rewardClaimedRaw: 50n, exited: false, pending: true,
  });
  const walletCode = cellFromBits('10');
  const walletStack = [numItem(999n), await addrItem(ADDR.B), await addrItem(ADDR.C), ['cell', { bytes: await serializeBoc(walletCode) }]];
  const wallet = decodeGetWalletDataStack(walletStack);
  assert.equal(wallet.jettonBalance, 999n);
  assert.equal(wallet.ownerAddress, ADDR.B);
  assert.equal(wallet.minterAddress, ADDR.C);
  assert.equal(wallet.jettonWalletCode.bits, 2);
  assert.equal(decodeGetterResult('get_jetton_wallet_address', [await addrItem(ADDR.D)]), ADDR.D);
  assert.equal(decodeGetterResult('get_total_supply', [numItem(10_000_000_000_000_000_000n)]), 10_000_000_000_000_000_000n);
  // 地址栈项也可直接是 raw / friendly 字符串
  assert.equal(decodeGetterResult('get_ticket_address', [ADDR.A]), ADDR.A);
  // 畸形地址/数值拒绝
  const badAddressCell = await serializeBoc(cellFromBits('1'));
  assert.throws(() => decodeGetterResult('get_ticket_address', [['slice', { bytes: badAddressCell }]]), V175ReadModelError);
  assert.throws(() => decodeGetterResult('get_protocol_state', [numItem(-1)]), V175ReadModelError);
  assert.throws(() => decodeGetterResult('get_unknown', []), V175ReadModelError);
});

// ============================================================================
// 4. 运维重试动作参数校验
// ============================================================================
test('RetryDepositAck requires >= 0.05 GRAM, a live pending deposit record (247) and matching round/owner', () => {
  const id = depositId(7, 3);
  const pendingDeposit = { roundId: 7, owner: ADDR.B, amountRaw: 100n, isEarly: true };
  const base = { queryId: QID(101), depositId: id, pendingDeposit, valueNano: 50_000_000n };
  const action = buildRetryDepositAck(base);
  assert.equal(action.action, 'RetryDepositAck');
  assert.equal(action.opcode, 0x5254000e);
  assert.equal(action.valueNano, 50_000_000n);
  assert.equal(action.minValueNano, 50_000_000n);
  assert.equal(action.forwardValueNano, 20_000_000n);
  assert.deepEqual(action.fields, { queryId: QID(101), depositId: id, roundId: 7n, owner: ADDR.B });
  assert.equal(action.body.bits, 459);
  const decoded = decodeMessage(action.body, { expectedName: 'RetryDepositAck' });
  assert.deepEqual(decoded.fields, action.fields);

  // 0.049999999 GRAM 拒绝（NotEnoughValue=234）
  assert.throws(() => buildRetryDepositAck({ ...base, valueNano: 49_999_999n }), (e) => e instanceof V175OpsError && e.code === 'MIN_VALUE_NOT_MET' && e.contractCode === 234);
  // 无记录 → RecoveryNotFound(247)
  assert.throws(() => buildRetryDepositAck({ ...base, pendingDeposit: null }), (e) => e.code === 'RECOVERY_NOT_FOUND' && e.contractCode === 247);
  // 未读取 pendingDeposit → fail-closed
  assert.throws(() => buildRetryDepositAck({ ...base, pendingDeposit: undefined }), (e) => e.contractCode === 247);
  // depositId 高 32 位与记录 roundId 不一致
  assert.throws(() => buildRetryDepositAck({ ...base, depositId: depositId(8, 3) }), (e) => e.code === 'DEPOSIT_RECORD_MISMATCH' && e.contractCode === 247);
  // owner 与记录不一致
  assert.throws(() => buildRetryDepositAck({ ...base, owner: ADDR.C }), (e) => e.code === 'DEPOSIT_RECORD_MISMATCH');
  // 显式一致参数允许
  assert.equal(buildRetryDepositAck({ ...base, roundId: 7, owner: ADDR.B }).body.bits, 459);
  // 显式不一致 roundId 拒绝
  assert.throws(() => buildRetryDepositAck({ ...base, roundId: 8 }), (e) => e.code === 'DEPOSIT_RECORD_MISMATCH');
  // 超过 uint64 queryId
  assert.throws(() => buildRetryDepositAck({ ...base, queryId: 1n << 64n }), (e) => e.code === 'INVALID_QUERY_ID');
});

test('RetryTicketConfirm requires >= 0.12 GRAM and queryId must come from get_pending_ticket_confirm (249)', () => {
  const pendingConfirm = { kind: 1, queryId: 777n, firstRaw: 10n, secondRaw: 0n };
  const base = { ticket: ADDR.A, pendingConfirm, valueNano: 120_000_000n };
  const action = buildRetryTicketConfirm(base);
  assert.equal(action.action, 'RetryTicketConfirm');
  assert.equal(action.opcode, 0x5254000d);
  assert.equal(action.forwardValueNano, 100_000_000n);
  assert.deepEqual(action.fields, { queryId: 777n, ticket: ADDR.A });
  assert.equal(action.body.bits, 363);
  assert.deepEqual(decodeMessage(action.body, { expectedName: 'RetryTicketConfirm' }).fields, action.fields);
  // 显式传入相同 queryId 允许；不同 queryId → NoPendingTicketConfirm(249)
  assert.equal(buildRetryTicketConfirm({ ...base, queryId: 777n }).body.bits, 363);
  assert.throws(() => buildRetryTicketConfirm({ ...base, queryId: 778n }), (e) => e.code === 'NO_PENDING_TICKET_CONFIRM' && e.contractCode === 249);
  // 0.1 GRAM（旧值）与 0.119999999 GRAM 均被拒（NotEnoughValue=234）
  assert.throws(() => buildRetryTicketConfirm({ ...base, valueNano: 100_000_000n }), (e) => e.code === 'MIN_VALUE_NOT_MET' && e.contractCode === 234);
  assert.throws(() => buildRetryTicketConfirm({ ...base, valueNano: 119_999_999n }), (e) => e.code === 'MIN_VALUE_NOT_MET');
  // 无 pending confirm → 249（不得盲用旧 queryId 重试）
  assert.throws(() => buildRetryTicketConfirm({ ...base, pendingConfirm: null }), (e) => e.code === 'NO_PENDING_TICKET_CONFIRM' && e.contractCode === 249);
  assert.throws(() => buildRetryTicketConfirm({ ...base, pendingConfirm: undefined }), (e) => e.contractCode === 249);
  assert.throws(() => buildRetryTicketConfirm({ ...base, ticket: '1:' + 'aa'.repeat(32) }), (e) => e.code === 'INVALID_ADDRESS');
});

test('RetryUserPayout requires >= 0.18 GRAM and RetrySettlePayouts requires >= 0.35 GRAM', () => {
  const user = buildRetryUserPayout({ queryId: 1n, payoutId: 9, valueNano: 180_000_000n });
  assert.equal(user.action, 'RetryUserPayout');
  assert.equal(user.opcode, 0x5254000c);
  assert.equal(user.body.bits, 128);
  assert.deepEqual(decodeMessage(user.body).fields, { queryId: 1n, payoutId: 9n });
  assert.throws(() => buildRetryUserPayout({ queryId: 1n, payoutId: 9, valueNano: 179_999_999n }), (e) => e.code === 'MIN_VALUE_NOT_MET' && e.contractCode === 234);
  assert.throws(() => buildRetryUserPayout({ queryId: 1n, payoutId: 2 ** 32, valueNano: 180_000_000n }), (e) => e.code === 'INVALID_PAYOUT_ID');

  const settle = buildRetrySettlePayouts({ queryId: 2n, valueNano: 350_000_000n });
  assert.equal(settle.action, 'RetrySettlePayouts');
  assert.equal(settle.opcode, 0x52540005);
  assert.equal(settle.body.bits, 96);
  assert.deepEqual(decodeMessage(settle.body).fields, { queryId: 2n });
  assert.throws(() => buildRetrySettlePayouts({ queryId: 2n, valueNano: 349_999_999n }), (e) => e.code === 'MIN_VALUE_NOT_MET' && e.contractCode === 234);
  assert.throws(() => buildRetrySettlePayouts({ queryId: 2n, valueNano: 'not-a-number' }), (e) => e.code === 'INVALID_AMOUNT');
});

test('DepositPending(250), NoPendingTicketConfirm(249), RecoveryNotFound(247) retry semantics are locked', () => {
  const gateOpen = evaluateSettleGate({ pendingDeposits: 0 });
  assert.deepEqual(gateOpen, { canSettleOrAbort: true, pendingDeposits: 0, blocked: false, blockedBy: null, retryAfter: null });
  const gateClosed = evaluateSettleGate({ pendingDeposits: 2 });
  assert.equal(gateClosed.canSettleOrAbort, false);
  assert.equal(gateClosed.blocked, true);
  assert.deepEqual(gateClosed.blockedBy, { code: 250, name: 'DepositPending' });
  assert.equal(gateClosed.retryAfter, 'wait_for_deposit_ack_bounce_or_retry_deposit_ack');
  assert.match(gateClosed.guidance, /RetryDepositAck/);
  assert.equal(evaluateSettleGate(0).canSettleOrAbort, true);
  assert.equal(evaluateSettleGate(1).blocked, true);
  assert.throws(() => evaluateSettleGate({ pendingDeposits: -1 }), V175OpsError);

  const p250 = classifyContractError(250);
  assert.equal(p250.code, 250);
  assert.equal(p250.name, 'DepositPending');
  assert.equal(p250.retryable, true);
  assert.equal(p250.immediate, false);
  assert.equal(p250.strategy, 'wait_pending_deposit_ack_or_retry_deposit_ack');
  assert.ok(p250.ops.includes('RetryDepositAck'));

  const p249 = classifyContractError('Errors.NoPendingTicketConfirm');
  assert.equal(p249.code, 249);
  assert.equal(p249.name, 'NoPendingTicketConfirm');
  assert.equal(p249.retryable, false);
  assert.equal(p249.immediate, false);
  assert.equal(p249.strategy, 'refresh_pending_confirm');
  assert.ok(p249.ops.some((op) => op.includes('get_pending_ticket_confirm')));
  assert.equal(classifyContractError('NoPendingTicketConfirm').code, 249);
  assert.equal(classifyContractError(new Error('contract failed: Errors.NoPendingTicketConfirm')).code, 249);
  assert.equal(classifyContractError({ exitCode: 249 }).name, 'NoPendingTicketConfirm');

  const p247 = classifyContractError(247);
  assert.equal(p247.name, 'RecoveryNotFound');
  assert.equal(p247.retryable, false);
  assert.equal(p247.strategy, 'drop_retry');

  assert.equal(classifyContractError(234).strategy, 'increase_attached_value');
  assert.equal(classifyContractError(234).retryable, true);
  assert.equal(classifyContractError(240).strategy, 'drop_retry');
  assert.equal(classifyContractError(225).strategy, 'not_allowed_in_observation_window');
  assert.equal(classifyContractError(999).strategy, 'manual_review');
  assert.equal(classifyContractError(999).retryable, false);

  assert.equal(isDepositPendingError(250), true);
  assert.equal(isDepositPendingError({ contractCode: 250 }), true);
  assert.equal(isDepositPendingError(249), false);
  assert.equal(isDepositPendingError('DepositPending'), true);
});

// ============================================================================
// 5. 地址派生（StateInit 哈希）
// ============================================================================
test('deriveTicketAddress matches manual v17.5 StakeTicket StateInit (1018-bit init data) and is deterministic', async () => {
  assert.equal(TICKET_STORAGE_INIT_BITS, 1018);
  const ticketCode = BUILDS.StakeTicket;
  const args = { rc: ADDR.A, owner: ADDR.B, roundId: 12, ticketCode };

  const bits = ticketStorageInitBits(args);
  assert.equal(bits.length, 1018);
  assert.equal(bits.slice(0, 11), '10000000000');
  // 独立手工拼接（不复用 address.mjs 的拼接逻辑）
  const manualBits = rawAddressBits(ADDR.A) + rawAddressBits(ADDR.B) + (12n).toString(2).padStart(32, '0')
    + '0'.repeat(128 + 128) + '0' + '0'.repeat(128) + '0' + '0' + '0'.repeat(64) + '0';
  assert.equal(manualBits.length, 1018);
  assert.equal(bits, manualBits);
  const [codeRoot] = parseBoc(ticketCode.code_boc64);
  const stateInit = cellFromBits('00110', [codeRoot, cellFromBits(manualBits)]);
  const expected = `0:${await stateInit.hashHex()}`;
  assert.match(expected, /^0:[0-9a-f]{64}$/);

  const derived = await deriveTicketAddress(args);
  assert.equal(derived, expected);
  assert.equal(await deriveTicketAddress(args), derived);
  // 任一字段变化 → 地址变化
  assert.notEqual(await deriveTicketAddress({ ...args, roundId: 13 }), derived);
  assert.notEqual(await deriveTicketAddress({ ...args, owner: ADDR.C }), derived);
  assert.notEqual(await deriveTicketAddress({ ...args, rc: ADDR.C }), derived);
  // 不同代码（例如旧版/别的票）→ 地址变化
  const otherCode = { code_boc64: BUILDS.JettonWallet.code_boc64 };
  assert.notEqual(await deriveTicketAddress({ ...args, ticketCode: otherCode }), derived);
  // 也接受 Cell 对象
  assert.equal(await deriveTicketAddress({ ...args, ticketCode: codeRoot }), derived);

  // 非法参数 fail-closed
  await assert.rejects(() => deriveTicketAddress({ ...args, owner: 'bad' }), (e) => e instanceof V175AddressError && e.code === 'INVALID_ADDRESS');
  await assert.rejects(() => deriveTicketAddress({ ...args, owner: '0:' + 'aa'.repeat(31) }), V175AddressError);
  await assert.rejects(() => deriveTicketAddress({ ...args, rc: 'not-an-address' }), (e) => e.code === 'INVALID_ADDRESS');
  await assert.rejects(() => deriveTicketAddress({ ...args, roundId: 2 ** 32 }), (e) => e.code === 'FIELD_OUT_OF_RANGE');
  await assert.rejects(() => deriveTicketAddress({ ...args, ticketCode: 'not-a-boc' }), (e) => e.code === 'INVALID_CODE');
  await assert.rejects(() => deriveTicketAddress({ ...args, ticketCode: null }), (e) => e.code === 'INVALID_CODE');
});

test('deriveJettonWalletAddress matches sharded v17.5 TEP-74 WalletStorage StateInit', async () => {
  assert.equal(JETTON_WALLET_STORAGE_INIT_BITS, 538);
  const args = { owner: ADDR.B, jettonMaster: ADDR.C, jettonWalletCode: BUILDS.JettonWallet };
  const bits = jettonWalletStorageInitBits(args);
  assert.equal(bits.length, 538);
  assert.equal(bits, '0000' + rawAddressBits(ADDR.B) + rawAddressBits(ADDR.C));
  const [codeRoot] = parseBoc(BUILDS.JettonWallet.code_boc64);
  const stateInit = cellFromBits('1010000110', [codeRoot, cellFromBits(bits)]);
  const stateHash = Uint8Array.from(await stateInit.hash());
  const ownerHash = parseTonAddress(ADDR.B).hash;
  stateHash[0] = ownerHash[0];
  const expected = `0:${Array.from(stateHash, b => b.toString(16).padStart(2, '0')).join('')}`;
  const derived = await deriveJettonWalletAddress(args);
  assert.equal(derived, expected);
  assert.equal(await deriveJettonWalletAddress(args), derived);
  assert.notEqual(await deriveJettonWalletAddress({ ...args, owner: ADDR.D }), derived);
  assert.notEqual(await deriveJettonWalletAddress({ ...args, jettonMaster: ADDR.D }), derived);
  // 复用 resolveCodeCell 的 artifact / Cell 形式
  const resolvedCode = resolveCodeCell(BUILDS.JettonWallet, 'code');
  assert.equal(resolvedCode.bits, codeRoot.bits);
  assert.equal(await resolvedCode.hashHex(), await codeRoot.hashHex());
  await assert.rejects(() => deriveJettonWalletAddress({ ...args, jettonMaster: 'bad' }), (e) => e.code === 'INVALID_ADDRESS');
  await assert.rejects(() => deriveJettonWalletAddress({ ...args, jettonWalletCode: {} }), (e) => e.code === 'INVALID_CODE');

  // Real v17.5 TON testnet deployment (2026-12-18): master getter returned this wallet.
  assert.equal(
    await deriveJettonWalletAddress({
      owner: '0:21b8f1547690278a24b081f61a94f0a2ee7e927cbd7370740c9cae699a93425d',
      jettonMaster: '0:da0454c395cd691204bfd27ed5c98c4dcbae9f88d2a43903cd515bca12b95438',
      jettonWalletCode: BUILDS.JettonWallet,
    }),
    '0:21d9ac39376ad60066af46aeb2286c1d72fbefa8476cb1fb4a16e03f3c9aea15',
  );
});
