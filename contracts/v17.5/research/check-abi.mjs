// A9 v17.5 ABI and compiled-artifact interface check.
// Usage: node research/check-abi.mjs <candidate-project-dir>
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = process.argv[2]
assert.ok(root, 'pass the candidate project directory')
const loadCode = name => JSON.parse(readFileSync(root + '/build/' + name + '.json', 'utf8'))
const loadAbi = name => JSON.parse(readFileSync(root + '/build/abi/' + name + '.json', 'utf8'))

function loadDeclarations(abi) {
  const types = abi.unique_types
  const type = index => {
    const t = types[index]
    if (t.kind === 'StructRef') return t.struct_name
    if (t.kind === 'mapKV') return ['map', type(t.key_ty_idx), type(t.value_ty_idx)]
    if (t.kind === 'nullable') return ['nullable', type(t.inner_ty_idx)]
    if ('inner_ty_idx' in t) return [t.kind, type(t.inner_ty_idx)]
    return t
  }
  const result = new Map()
  for (const d of abi.declarations) {
    if (!d.fields) continue
    result.set(d.name, {
      prefix: d.prefix ? d.prefix.prefix_num : null,
      fields: d.fields.map(f => [f.name, type(f.ty_idx)]),
    })
  }
  return { result, type }
}

const uint = n => ({ kind: 'uintN', n })
const coins = { kind: 'coins' }
const address = { kind: 'address' }
const bool = { kind: 'bool' }

const contracts = {
  JettonMaster: { version: '16.3.0' },
  JettonWallet: { version: '16.3.0' },
  RoundController: { version: '17.5.0' },
  StakeTicket: { version: '17.5.0' },
}

const built = {}
for (const [name, meta] of Object.entries(contracts)) {
  const code = loadCode(name)
  const abi = loadAbi(name)
  assert.equal(abi.version, meta.version, name + ' ABI version')
  assert.equal(abi.contract_name, name, name + ' ABI contract_name')
  assert.match(code.hash, /^[0-9A-F]{64}$/, name + ' hash')
  const bytes = Buffer.from(code.code_boc64, 'base64').length
  assert.ok(bytes > 0, name + ' BOC bytes')
  built[name] = { hash: code.hash, bytes }
  console.log(name, 'version', abi.version, 'BOC bytes', bytes, 'hash', code.hash)
  var decls = loadDeclarations(abi)
  meta.abi = abi
  meta.decls = decls.result
  meta.incoming = new Set((abi.incoming_messages || []).map(m => decls.type(m.body_ty_idx)))
  meta.getters = new Set((abi.get_methods || []).map(m => m.name))
}

// ---- RoundController ----
{
  const d = contracts.RoundController.decls
  assert.deepEqual(d.get('Storage').fields, [
    ['config', ['cellOf', 'ProtocolConfig']],
    ['rounds', ['map', uint(32), 'RoundData']],
    ['currentRoundId', uint(32)],
    ['successCount', uint(32)],
    ['poolRemainingRaw', uint(128)],
    ['carryRaw', uint(128)],
    ['teamPoolRemainingRaw', uint(128)],
    ['teamCarryRaw', uint(128)],
    ['lastSuccessAt', uint(64)],
    ['endAt', uint(64)],
    ['pendingTeamReleaseRaw', uint(128)],
    ['pendingBurnRaw', uint(128)],
    ['aux', ['cellOf', 'ProtocolAux']],
    ['pendingDepositRecords', ['map', uint(64), 'PendingDepositRecord']],
    ['scheduledSettled', uint(16)],
  ])
  assert.deepEqual(d.get('ProtocolAux').fields, [
    ['rewardFundedRaw', uint(128)],
    ['teamFundedRaw', uint(128)],
    ['treasury', address],
    ['nextPayoutId', uint(32)],
    ['pendingRoleUpdate', ['nullable', ['cellOf', 'PendingRoleUpdate']]],
    ['inFlightPayouts', ['map', uint(32), 'UserPayoutRecord']],
    ['failedPayouts', ['map', uint(32), 'UserPayoutRecord']],
    ['pendingTicketConfirms', ['map', address, 'TicketConfirmPending']],
  ])
  assert.deepEqual(d.get('RoundMeta').fields, [
    ['candleHash', uint(256)],
    ['immediateBps', uint(16)],
    ['stakeCount', uint(32)],
    ['baseRewardRaw', uint(128)],
    ['pendingDeposits', uint(32)],
    ['nextDepositSeq', uint(32)],
  ])
  assert.deepEqual(d.get('PendingDepositRecord').fields, [
    ['roundId', uint(32)], ['owner', address], ['amountRaw', uint(128)], ['isEarly', bool],
  ])
  const roundViewFields = d.get('RoundView').fields.map(([name]) => name)
  assert.equal(roundViewFields[roundViewFields.length - 1], 'pendingDeposits', 'RoundView.pendingDeposits')
  assert.deepEqual(d.get('TicketConfirmPending').fields, [
    ['kind', uint(8)], ['queryId', uint(64)], ['firstRaw', uint(128)], ['secondRaw', uint(128)],
  ])
  assert.deepEqual(d.get('TicketAddStakeAck'), {
    prefix: 0x52540302,
    fields: [['queryId', uint(64)], ['depositId', uint(64)], ['roundId', uint(32)], ['owner', address]],
  })
  assert.deepEqual(d.get('TicketAddStake'), {
    prefix: 0x52540301,
    fields: [
      ['queryId', uint(64)], ['depositId', uint(64)], ['roundId', uint(32)],
      ['amountRaw', uint(64)], ['isEarly', bool], ['owner', address],
    ],
  })
  assert.deepEqual(d.get('RetryDepositAck'), {
    prefix: 0x5254000E,
    fields: [['queryId', uint(64)], ['depositId', uint(64)], ['roundId', uint(32)], ['owner', address]],
  })
  assert.deepEqual(d.get('TicketDepositAckReq'), {
    prefix: 0x52540308,
    fields: [['queryId', uint(64)], ['depositId', uint(64)], ['roundId', uint(32)], ['owner', address]],
  })
  assert.deepEqual(d.get('TicketDepositSettled'), {
    prefix: 0x52540309, fields: [['depositId', uint(64)]],
  })
  assert.deepEqual(d.get('TicketClaimConfirm'), {
    prefix: 0x52540402,
    fields: [['queryId', uint(64)], ['rewardClaimedRaw', uint(128)]],
  })
  assert.deepEqual(d.get('TicketExitConfirm'), {
    prefix: 0x52540408,
    fields: [['queryId', uint(64)], ['exitedEarlyRaw', uint(128)], ['exitedLateRaw', uint(128)]],
  })
  assert.deepEqual(d.get('TicketConfirmAck'), {
    prefix: 0x52540409, fields: [['queryId', uint(64)]],
  })
  assert.deepEqual(d.get('RetryTicketConfirm'), {
    prefix: 0x5254000D, fields: [['queryId', uint(64)], ['ticket', address]],
  })
  assert.deepEqual(d.get('RetryUserPayout'), {
    prefix: 0x5254000C, fields: [['queryId', uint(64)], ['payoutId', uint(32)]],
  })
  assert.deepEqual(d.get('A9TransferBounceNotice'), {
    prefix: 0x6A9A0001, fields: [['queryId', uint(64)], ['jettonAmount', coins]],
  })
  assert.deepEqual(d.get('A9BurnBounceNotice'), {
    prefix: 0x6A9A0002, fields: [['queryId', uint(64)], ['jettonAmount', coins]],
  })
  assert.deepEqual(d.get('A9TransferReceipt'), {
    prefix: 0x6A9A0003, fields: [['queryId', uint(64)], ['jettonAmount', coins], ['senderWallet', address]],
  })
  for (const name of [
    'OpenRound', 'SettleRound', 'AbortRound', 'CancelEmptyRound', 'EmergencyAbortRound',
    'ProposeRoleUpdate', 'AcceptRoleUpdate', 'ExecuteRoleUpdate', 'CancelRoleUpdate',
    'RetrySettlePayouts', 'RetryUserPayout', 'RetryTicketConfirm', 'RetryDepositAck', 'TransferNotification',
    'TicketAddStakeAck', 'TicketClaimReq', 'TicketEarlyExitReq', 'TicketConfirmAck', 'A9TransferBounceNotice',
    'A9BurnBounceNotice', 'A9TransferReceipt', 'ReturnExcessesIgnore', 'TopUpTons',
  ]) assert.ok(contracts.RoundController.incoming.has(name), 'RoundController incoming ' + name)
  for (const name of [
    'get_protocol_state', 'get_round', 'get_reward_preview', 'get_jetton_wallet_address',
    'get_ticket_address', 'get_pending_role_update', 'get_pool_schedule', 'get_reward_pool_budget',
    'get_governance_config', 'get_failed_payout', 'get_pending_ticket_confirm', 'get_pending_deposit',
  ]) assert.ok(contracts.RoundController.getters.has(name), 'RoundController getter ' + name)
}

// ---- StakeTicket ----
{
  const d = contracts.StakeTicket.decls
  assert.deepEqual(d.get('TicketStorage').fields, [
    ['rc', address], ['owner', address], ['roundId', uint(32)],
    ['earlyAmountRaw', uint(128)], ['lateAmountRaw', uint(128)], ['principalDone', bool],
    ['rewardClaimedRaw', uint(128)], ['exited', bool], ['pending', bool], ['confirmSeq', uint(64)],
    ['appliedDeposits', ['map', uint(64), uint(8)]],
  ])
  assert.deepEqual(d.get('TicketView').fields.map(([name]) => name), [
    'rc', 'owner', 'roundId', 'amountRaw', 'earlyAmountRaw', 'lateAmountRaw',
    'principalDone', 'rewardClaimedRaw', 'exited', 'pending',
  ])
  assert.deepEqual(d.get('TicketAddStake').fields.map(([name]) => name),
    ['queryId', 'depositId', 'roundId', 'amountRaw', 'isEarly', 'owner'])
  assert.deepEqual(d.get('TicketConfirmAck'), { prefix: 0x52540409, fields: [['queryId', uint(64)]] })
  for (const name of [
    'TicketAddStake', 'TicketClaimConfirm', 'TicketExitConfirm', 'TicketClaim', 'TicketEarlyExit',
    'TicketDepositAckReq', 'TicketDepositSettled',
  ]) assert.ok(contracts.StakeTicket.incoming.has(name), 'StakeTicket incoming ' + name)
  assert.ok(contracts.StakeTicket.getters.has('get_ticket_data'))
  assert.ok(!contracts.StakeTicket.decls.has('TicketConfirm'), 'legacy TicketConfirm removed')
}

// ---- JettonWallet ----
{
  const d = contracts.JettonWallet.decls
  assert.deepEqual(d.get('A9TransferBounceNotice'), {
    prefix: 0x6A9A0001, fields: [['queryId', uint(64)], ['jettonAmount', coins]],
  })
  assert.deepEqual(d.get('A9BurnBounceNotice'), {
    prefix: 0x6A9A0002, fields: [['queryId', uint(64)], ['jettonAmount', coins]],
  })
  assert.deepEqual(d.get('A9TransferReceipt'), {
    prefix: 0x6A9A0003, fields: [['queryId', uint(64)], ['jettonAmount', coins], ['senderWallet', address]],
  })
  assert.deepEqual(d.get('WalletStorage').fields, [
    ['jettonBalance', coins], ['ownerAddress', address], ['minterAddress', address],
  ])
  for (const name of ['AskToTransfer', 'AskToBurn', 'InternalTransferStep', 'TopUpTons']) {
    assert.ok(contracts.JettonWallet.incoming.has(name), 'JettonWallet incoming ' + name)
  }
  assert.ok(contracts.JettonWallet.getters.has('get_wallet_data'))
}

// ---- JettonMaster ----
{
  const d = contracts.JettonMaster.decls
  assert.deepEqual(d.get('MasterStorage').fields.map(([name]) => name),
    ['totalSupply', 'adminAddress', 'nextAdminAddress', 'metadata'])
  for (const name of ['get_jetton_data', 'get_wallet_address', 'get_total_supply']) {
    assert.ok(contracts.JettonMaster.getters.has(name), 'JettonMaster getter ' + name)
  }
}

for (const name of ['RoundController', 'StakeTicket', 'JettonWallet', 'JettonMaster']) {
  assert.doesNotMatch(JSON.stringify(contracts[name].abi),
    /instantDiscount|forfeited|burnedLockedRaw|EvInstantCashout|immediateClaimed|lockedClaimedRaw/)
}
console.log('A9 v17.5 ABI and message layouts verified for', Object.keys(contracts).join(', '))
