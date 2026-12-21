// A9 v17.5 canonical mainnet execution parameters and GRAM budget.
//
// One source of truth for every tool that touches the five mainnet steps:
//   plan generator -> verifier -> preflight/budget -> step signer/executor.
//
// The parameter set below is the exact set that was executed on TON testnet
// (global_id -3) on 2026-12-18 and verified transaction-by-transaction from
// public RPC.  Per-transaction evidence (hashes, fees, deltas) is kept in
// `output/v175-testnet-economics-20261218.json` and summarised in
// `V175_TESTNET_EXECUTION_EVIDENCE`.
//
// Historical differences (do not mix into the canonical set):
//   - the first mainnet plan draft recommended 1.0 GRAM attached to MintOnce
//     with 0.30 GRAM forwarded while the executed testnet message attached
//     0.50 GRAM and forwarded 0.25 GRAM;
//   - the local TVM replay used 5 / 10 GRAM for deployments and 1.0 GRAM for
//     MintOnce.  Those were merely generous emulator values, not budget.
// The canonical mainnet values are the executed testnet values, so the same
// numbers have to be used by the plan, the replay, the testnet rehearsal and
// the budget calculator.
import { normalizeTonAddress } from '../../backend/src/ton-address.mjs';

export const NANO_GRAM = 1_000_000_000n;

/** Every step is sent by one of two simple wallets (deployer or treasury). */
export const V175_STEP_SENDERS = Object.freeze(['deployer', 'treasury']);

/**
 * Canonical parameters for the five mainnet steps.
 * `attachNano` is the internal message value the wallet sends.
 * `forwardNano` is the TON the contract forwards inside the same trace:
 *   - MintOnce `tonAmount` (master -> treasury JettonWallet), and
 *   - AskToTransfer `forwardTonAmount` (treasury JettonWallet -> controller).
 * `totalTonNano` is the MintOnce `totalTonAmount` field (an assertion bound,
 * not an extra payment).
 * `gateNano` = attachNano + perSendBalanceReserveNano (0.10 GRAM), the
 * minimum sender balance checked immediately before each send.
 */
export const V175_MAINNET_EXECUTION = Object.freeze({
  schema: 'a9-v175-execution-params/1',
  network: 'mainnet',
  globalId: -239,
  perSendBalanceReserveNano: '100000000',
  steps: Object.freeze([
    Object.freeze({
      step: 1, id: 'deploy-jetton-master', senderRole: 'deployer',
      attachNano: '500000000', forwardNano: null, totalTonNano: null,
      gateNano: '600000000', dependsOn: Object.freeze([]),
    }),
    Object.freeze({
      step: 2, id: 'mint-once', senderRole: 'treasury',
      attachNano: '500000000', forwardNano: '250000000', totalTonNano: '500000000',
      gateNano: '600000000', dependsOn: Object.freeze(['deploy-jetton-master']),
    }),
    Object.freeze({
      step: 3, id: 'drop-minter-admin', senderRole: 'treasury',
      attachNano: '50000000', forwardNano: null, totalTonNano: null,
      gateNano: '150000000', dependsOn: Object.freeze(['mint-once']),
    }),
    Object.freeze({
      step: 4, id: 'deploy-round-controller', senderRole: 'deployer',
      attachNano: '1500000000', forwardNano: null, totalTonNano: null,
      gateNano: '1600000000', dependsOn: Object.freeze(['drop-minter-admin']),
    }),
    Object.freeze({
      step: 5, id: 'top-up-pool', senderRole: 'treasury',
      attachNano: '400000000', forwardNano: '150000000', totalTonNano: null,
      gateNano: '500000000', dependsOn: Object.freeze(['deploy-round-controller']),
    }),
  ]),
});

/**
 * Measured TON testnet economics for the canonical parameter set.
 * Values are nanoGRAM and come from TonCenter v2 `getTransactions` for the
 * deployer / treasury / JettonMaster / treasuryJettonWallet / RoundController
 * / controllerJettonWallet accounts of the 2026-12-18 run.
 */
export const V175_TESTNET_EXECUTION_EVIDENCE = Object.freeze({
  network: 'testnet',
  globalId: -3,
  executedOn: '2026-12-18',
  source: 'output/v175-testnet-economics-20261218.json',
  steps: Object.freeze({
    'deploy-jetton-master': Object.freeze({
      stages: 1, senderDebitNano: '502939941', senderFeeNano: '2939941',
      targetRetainNano: '499926732', targetFeeNano: '73268', refundNano: '0',
      netCostNano: '502939941',
    }),
    'mint-once': Object.freeze({
      stages: 2, senderDebitNano: '500517140', senderFeeNano: '517140',
      forwardNano: '250000000', masterRetainNano: '248794730',
      treasuryWalletRetainNano: '249814866', refundNano: '0',
      netCostNano: '500517140',
    }),
    'drop-minter-admin': Object.freeze({
      stages: 3, senderDebitNano: '50462670', senderFeeNano: '462670',
      targetRetainNano: '49856665', targetFeeNano: '143335', refundNano: '0',
      netCostNano: '50462670',
    }),
    'deploy-round-controller': Object.freeze({
      stages: 4, senderDebitNano: '1518639472', senderFeeNano: '18639472',
      targetRetainNano: '1499801866', targetFeeNano: '198134', refundNano: '0',
      netCostNano: '1518639472',
    }),
    'top-up-pool': Object.freeze({
      stages: 5, senderDebitNano: '400599738', senderFeeNano: '599738',
      forwardNano: '150000000', controllerWalletRetainNano: '974433',
      refundToTreasuryNano: '395725625', refundedTxFeeNano: '132136',
      netCostNano: '4874113',
    }),
  }),
  totals: Object.freeze({
    senderDebitNano: '2577433336',
    retainedNano: '2549169284',
    feesBurnedNano: '28264052',
    deployerDebitNano: '2021579413',
    treasuryDebitNano: '951579548',
    treasuryRefundNano: '395725625',
    treasuryNetCostNano: '555853923',
    netCostNano: '2577433336',
  }),
});

/** Budget defaults that are NOT part of the two-wallet deployment sequence. */
export const V175_OTHER_BUDGET = Object.freeze({
  inventory: Object.freeze({
    a9CapRaw: '10000000000000000', // 10,000,000 A9 = maximum combined 商城 + 池子 initial use
    a9Note: '初始库存上限以 A9 计，不是 GRAM；从 treasury 剩余 18 亿 A9 中按单独授权划转。',
    jettonTransferGasNano: '50000000', // TEP-74 transfer attachment used by presaleHotWallet
    hotWalletFloatGram: '0.2', // 4 x 0.05 GRAM in-flight transfers
    hotWalletAlertGram: '0.1',
  }),
  operations: Object.freeze({
    sharedMultisig: Object.freeze({
      roles: Object.freeze(['multisig', 'keeper', 'roundOpener']),
      minimumGram: '1.0',
      alertGram: '0.2',
      lineItems: Object.freeze([
        Object.freeze({ action: 'OpenRound', minNano: '100000000', source: 'v17.5 tests/helpers.tolk uses 0.10 GRAM; contract has no explicit minimum' }),
        Object.freeze({ action: 'SettleRound / AbortRound / EmergencyAbortRound', minNano: '350000000', source: 'MIN_SETTLE_VALUE contract assertion (tests use 0.40)' }),
        Object.freeze({ action: 'RetrySettlePayouts', minNano: '350000000', source: 'MIN_RETRY_SETTLE_PAYOUTS_VALUE' }),
        Object.freeze({ action: 'RetryUserPayout', minNano: '180000000', source: 'MIN_RETRY_USER_PAYOUT_VALUE' }),
        Object.freeze({ action: 'RetryTicketConfirm', minNano: '120000000', source: 'MIN_RETRY_TICKET_CONFIRM_VALUE (forwards 0.10)' }),
        Object.freeze({ action: 'RetryDepositAck', minNano: '50000000', source: 'MIN_RETRY_DEPOSIT_ACK_VALUE (forwards 0.02)' }),
      ]),
      note: 'keeper、roundOpener、multisig 是同一个 2/3 多签地址，只按该地址计算一次。1.0 GRAM 钱包浮存可覆盖一轮 OpenRound(0.10) + SettleRound/AbortRound(0.35) 后仍有重试余量；发送附款多数留在控制器余额中，不是全部烧掉，也不是固定消耗。',
    }),
    teamWallet: Object.freeze({
      roles: Object.freeze(['teamWallet']),
      minimumGram: '0',
      note: '只接收 A9 销售款，不发交易时不需要常驻 GRAM。',
    }),
  }),
});

/** Round a bigint up to the next multiple of `step`. */
export function ceilTo(value, step) {
  const v = BigInt(value);
  const s = BigInt(step);
  if (s <= 0n) throw new Error('ceilTo step must be positive');
  if (v % s === 0n) return v;
  return v + (s - v % s);
}

export function stepParam(id) {
  const step = V175_MAINNET_EXECUTION.steps.find((item) => item.id === id);
  if (!step) throw new Error(`unknown v17.5 mainnet step: ${id}`);
  return step;
}

/**
 * GRAM budget for the five-step deployment, reproducible from the canonical
 * parameters and the measured testnet transaction costs.
 *
 * Returns per-sender and per-step numbers in nanoGRAM (as decimal strings):
 *  - minimumStartNano: smallest starting balance that passes every
 *    (attach + 0.10 GRAM) gate in sequence AND keeps the 0.10 GRAM post buffer;
 *  - recommendedStartNano: minimum rounded up to 0.1 GRAM;
 *  - netCostNano: actual cumulative debit minus refunds measured on testnet;
 *  - afterRecommendedNano: remaining wallet balance after all five steps.
 */
export function computeExecutionBudget(params = V175_MAINNET_EXECUTION, evidence = V175_TESTNET_EXECUTION_EVIDENCE) {
  const senders = {};
  let totalMinimum = 0n;
  let totalRecommended = 0n;
  let totalNetCost = 0n;
  let totalFees = 0n;
  for (const senderRole of V175_STEP_SENDERS) {
    const own = params.steps.filter((step) => step.senderRole === senderRole);
    const rows = [];
    let runningNet = 0n;
    let gateMinimum = 0n;
    let grossDebit = 0n;
    let senderFees = 0n;
    for (const step of own) {
      const measured = evidence.steps[step.id];
      if (!measured) throw new Error(`missing testnet economics evidence for ${step.id}`);
      const gate = BigInt(step.gateNano);
      const requiredStartForGate = runningNet + gate;
      if (requiredStartForGate > gateMinimum) gateMinimum = requiredStartForGate;
      const debit = BigInt(measured.senderDebitNano);
      const net = BigInt(measured.netCostNano);
      grossDebit += debit;
      senderFees += BigInt(measured.senderFeeNano);
      rows.push({
        step: step.step,
        id: step.id,
        attachNano: String(step.attachNano),
        gateNano: String(step.gateNano),
        debitNano: String(debit),
        netCostNano: String(net),
        gateMinimumStartNano: String(requiredStartForGate),
      });
      runningNet += net;
    }
    const postBufferMinimum = runningNet + BigInt(params.perSendBalanceReserveNano);
    const minimumStart = gateMinimum > postBufferMinimum ? gateMinimum : postBufferMinimum;
    const recommendedStart = ceilTo(minimumStart, 100_000_000n);
    totalMinimum += minimumStart;
    totalRecommended += recommendedStart;
    totalNetCost += runningNet;
    totalFees += senderFees;
    senders[senderRole] = {
      role: senderRole,
      steps: rows,
      grossDebitNano: grossDebit.toString(),
      senderFeesNano: senderFees.toString(),
      netCostNano: runningNet.toString(),
      gateMinimumStartNano: gateMinimum.toString(),
      postBufferMinimumStartNano: postBufferMinimum.toString(),
      minimumStartNano: minimumStart.toString(),
      recommendedStartNano: recommendedStart.toString(),
      afterRecommendedNano: (recommendedStart - runningNet).toString(),
    };
  }
  const totalRetained = BigInt(evidence.totals.retainedNano);
  return {
    schema: 'a9-v175-gram-budget/1',
    unit: 'nanoGRAM',
    network: params.network,
    paramsSchema: params.schema,
    perSendBalanceReserveNano: params.perSendBalanceReserveNano,
    senders,
    deployment: {
      minimumStartTotalNano: totalMinimum.toString(),
      recommendedStartTotalNano: totalRecommended.toString(),
      netCostNano: totalNetCost.toString(),
      senderFeesNano: totalFees.toString(),
      retainedInNewAccountsNano: totalRetained.toString(),
      feesBurnedNano: evidence.totals.feesBurnedNano,
      grossSenderDebitNano: evidence.totals.senderDebitNano,
      treasuryRefundNano: evidence.totals.treasuryRefundNano,
      minimumStartTotalGram: Number(totalMinimum) / 1e9,
      recommendedStartTotalGram: Number(totalRecommended) / 1e9,
      netCostGram: Number(totalNetCost) / 1e9,
    },
    nonDeployment: V175_OTHER_BUDGET,
  };
}

/**
 * Group role entries that share one on-chain address so shared balances are
 * never counted more than once (multisig / keeper / roundOpener).
 */
export function groupRolesByAddress(rolesConfig) {
  const groups = new Map();
  for (const [role, info] of Object.entries(rolesConfig?.roles || {})) {
    if (!info || typeof info.address !== 'string') continue;
    const raw = normalizeTonAddress(info.address) || info.address;
    if (!groups.has(raw)) groups.set(raw, { raw, roles: [], minTonGram: 0, alertBelowGram: 0 });
    const group = groups.get(raw);
    group.roles.push(role);
    // For a shared address take the strictest single role value, never sum aliases.
    group.minTonGram = Math.max(group.minTonGram, Number(info.minTonGram || 0));
    group.alertBelowGram = Math.max(group.alertBelowGram, Number(info.alertBelowGram || 0));
  }
  return [...groups.values()];
}
