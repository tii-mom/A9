// Shared fixtures for the round-3 executor tests only (throw-away keys, fake chains).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { buildV175DeploymentPlan, buildOnchainMetadataCell, V175_MAINNET_METADATA_URI } from '../lib/v175-deployment.mjs';
import { loadV175DeploymentInputs } from '../lib/v175-deployment-files.mjs';
import { deriveWallet } from '../lib/ton-wallet-signer.mjs';
import { normalizeTonAddress } from '../../backend/src/ton-address.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(REPO, '.github/ci-tools/package.json'));
const { mnemonicNew } = require('@ton/crypto');

export const m1 = await mnemonicNew(24);
export const m2 = await mnemonicNew(24);
export const wDeployer = await deriveWallet({ mnemonic: m1, version: 'v4r2' });
export const wTreasury = await deriveWallet({ mnemonic: m1, version: 'v5r1' });
export const wPresale = await deriveWallet({ mnemonic: m1, version: 'v3r2' });
export const wTeam = await deriveWallet({ mnemonic: m2, version: 'v4r2' });
export const wMultisig = await deriveWallet({ mnemonic: m2, version: 'v5r1' });
export const wSigner1 = await deriveWallet({ mnemonic: m2, version: 'v3r2' });

const rolesConfig = {
  schema: 'a9-mainnet-roles/1',
  network: 'mainnet',
  protocolVersion: 'v17.5',
  source: 'unit-test-only',
  metadataUri: 'https://app.a9.lat/a9.json',
  roles: {
    deployer: wDeployer.raw,
    treasury: wTreasury.raw,
    presaleHotWallet: wPresale.raw,
    teamWallet: wTeam.raw,
    keeper: wMultisig.raw,
    roundOpener: wMultisig.raw,
    multisig: wMultisig.raw,
  },
  multisig: {
    address: wMultisig.raw, scheme: '2-of-3', threshold: 2,
    signers: [wSigner1.raw, wTreasury.raw, wTeam.raw],
  },
  contractInstances: { jettonMaster: null, roundController: null, stakeTicket: null },
};

export const inputs = await loadV175DeploymentInputs();
export const plan = await buildV175DeploymentPlan({ rolesConfig, rolesSha256: '1'.repeat(64), artifacts: inputs.artifacts });
export const FACTS_METADATA_HASH = await buildOnchainMetadataCell(V175_MAINNET_METADATA_URI).hashHex();
export const CHAIN_NOW = 1_800_000_000;
export const NOW_MS = CHAIN_NOW * 1000;
export const MAINNET_SEQNO = 5000;

export function b64(hex) { return Buffer.from(hex, 'hex').toString('base64'); }
export function sha256Hex(data) { return createHash('sha256').update(data).digest('hex'); }

/** Deterministic chain facts "steps 1..stage completed" (independent of plan expectations). */
export function factsAt(stage) {
  const econ = plan.parameters.economics;
  const walletCode = plan.code.JettonWallet.codeHash.toLowerCase();
  const facts = {
    globalId: -239,
    masterchainSeqno: 1000 + stage,
    accounts: {},
    master: { state: 'uninitialized', codeCellHash: null },
    controller: { state: 'uninitialized', codeCellHash: null },
    treasuryWallet: { state: 'uninitialized', codeCellHash: null },
    controllerWallet: { state: 'uninitialized', codeCellHash: null },
    senders: {
      deployer: {
        address: plan.roles.deployer,
        state: stage >= 1 ? 'active' : 'uninitialized',
        balanceNano: String(2_200_000_000n - (stage >= 1 ? 500_000_000n : 0n) - (stage >= 4 ? 1_500_000_000n : 0n)),
        codeCellHash: stage >= 1 ? 'aa'.repeat(32) : null,
        seqno: stage >= 4 ? 2 : stage >= 1 ? 1 : 0,
      },
      treasury: {
        address: plan.roles.treasury,
        state: stage >= 2 ? 'active' : 'uninitialized',
        balanceNano: String(1_100_000_000n - (stage >= 2 ? 500_000_000n : 0n) - (stage >= 3 ? 50_000_000n : 0n) - (stage >= 5 ? 400_000_000n : 0n)),
        codeCellHash: stage >= 2 ? 'bb'.repeat(32) : null,
        seqno: stage >= 5 ? 3 : stage >= 3 ? 2 : stage >= 2 ? 1 : 0,
      },
    },
  };
  if (stage >= 1) {
    facts.master = {
      state: 'active', codeCellHash: plan.code.JettonMaster.codeHash.toLowerCase(), balanceNano: '0',
      totalSupplyRaw: '0', mintable: true, adminAddress: plan.roles.treasury, adminRenounced: false,
      metadataCellHash: FACTS_METADATA_HASH, jettonWalletCodeHash: walletCode,
    };
  }
  if (stage >= 2) {
    facts.master.totalSupplyRaw = econ.totalSupplyRaw;
    facts.master.mintable = false;
    facts.treasuryWallet = {
      state: 'active', codeCellHash: walletCode, balanceNano: '0', balanceRaw: econ.totalSupplyRaw,
      ownerAddress: plan.roles.treasury, minterAddress: plan.addresses.jettonMaster.raw, jettonWalletCodeHash: walletCode,
    };
  }
  if (stage >= 3) { facts.master.adminAddress = null; facts.master.adminRenounced = true; }
  if (stage >= 4) {
    facts.controller = {
      state: 'active', codeCellHash: plan.code.RoundController.codeHash.toLowerCase(), balanceNano: '1499801866',
      governance: {
        keeper: plan.roles.keeper, roundOpener: plan.roles.roundOpener, teamWallet: plan.roles.teamWallet,
        treasury: plan.roles.treasury, roleTimelockSeconds: 172800, abortTimeoutSeconds: 604800,
      },
      protocolState: {
        currentRoundId: '0', successCount: '0', poolRemainingRaw: '0', carryRaw: '0', teamPoolRemainingRaw: '0',
        teamCarryRaw: '0', lastSuccessAt: '0', endAt: '0', pendingTeamReleaseRaw: '0', pendingBurnRaw: '0',
      },
      schedule: { scheduledRounds: 2435, scheduledSettled: 0, remainingSlots: 2435, roundActive: false, carryOnly: false },
      jettonWalletAddress: plan.addresses.controllerJettonWallet.raw, pendingRoleUpdate: null,
    };
  }
  if (stage >= 5) {
    facts.controller.protocolState.poolRemainingRaw = econ.rewardPoolRaw;
    facts.controller.protocolState.teamPoolRemainingRaw = econ.teamPoolRaw;
    facts.controllerWallet = {
      state: 'active', codeCellHash: walletCode, balanceNano: '0', balanceRaw: econ.totalPoolRaw,
      ownerAddress: plan.addresses.roundController.raw, minterAddress: plan.addresses.jettonMaster.raw, jettonWalletCodeHash: walletCode,
    };
    facts.treasuryWallet.balanceRaw = '1800000000000000000';
  }
  return facts;
}

export const okChecks = (checks) => checks.filter((c) => !c.ok).map((c) => c.name);
export function rejectsCode(fn, code, label = '') {
  return import('node:assert/strict').then(({ default: assert }) => assert.rejects(fn, (error) => {
    assert.equal(error.code, code, `${label} expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  }));
}

/** Tiny deterministic in-memory TonCenter-v3-like chain simulator. */
export function makeChain({ chainNow = { nowSec: CHAIN_NOW, seqno: MAINNET_SEQNO } } = {}) {
  const state = {
    txByAccount: new Map(), chainNow: { ...chainNow }, sends: 0, sendBehavior: 'ok',
    failAccounts: new Set(), incompleteAccounts: new Set(), failChainTime: false, failSendBoc: false,
    lt: 1000,
  };
  const norm = (a) => normalizeTonAddress(a) || a;
  const chain = {
    state,
    addTxs(entries) {
      for (const { account, tx } of entries) {
        const key = norm(account);
        if (!state.txByAccount.has(key)) state.txByAccount.set(key, []);
        state.txByAccount.get(key).push(structuredClone({ ...tx, account: key }));
      }
    },
    setTxs(entries) {
      state.txByAccount.clear();
      this.addTxs(entries);
    },
    async transactionsV3({ account, limit = 100, offset = 0 }) {
      const key = norm(account);
      if (state.failAccounts.has(key)) throw new Error(`mock RPC failure for ${key}`);
      const all = (state.txByAccount.get(key) || []).slice().sort((a, b) => (BigInt(b.lt || 0) > BigInt(a.lt || 0) ? 1 : BigInt(b.lt || 0) < BigInt(a.lt || 0) ? -1 : 0));
      const page = all.slice(offset, offset + limit);
      if (state.incompleteAccounts.has(key)) return { transactions: page, complete: false, fetched: page.length, limit };
      return page;
    },
    async chainTime() {
      if (state.failChainTime) throw new Error('mock chainTime failure');
      return { ...state.chainNow };
    },
    async sendBoc() {
      state.sends += 1;
      if (state.sendBehavior === 'throw' || state.failSendBoc) throw new Error('network reset after request body sent');
      if (state.sendBehavior === 'unknown') return { ok: false, error: 'mock unknown response' };
      return { ok: true, result: { hash: 'mock-broadcast' } };
    },
  };
  return chain;
}

function nextLt() { return String(1_000_000_000_000 + Math.floor(Math.random() * 1e9)); }

export function makeSenderTx(step, extHashHex, {
  inMsgHashB64 = null, outHashHex = null, outOverrides = {}, descOverrides = {}, now = CHAIN_NOW, account = step.from,
  txHashSeed = null, inMsgOverrides = {}, extraOutMsgs = [], endStatus = 'active',
} = {}) {
  const outHash = outHashHex || sha256Hex(`onchain-out:${step.step}:${extHashHex}:${now}:${txHashSeed || ''}`);
  const out = {
    hash: b64(outHash), source: step.from, destination: step.to.raw, value: step.attachNano, bounce: step.bounce,
    ihr_fee: '0', opcode: '0x0', message_content: { hash: b64(step.body.cellHash) },
    init_state: step.stateInit ? { hash: b64(step.stateInit.cellHash) } : null, ...outOverrides,
  };
  const tx = {
    account,
    hash: b64(txHashSeed ? sha256Hex(`sender-tx:${txHashSeed}`) : sha256Hex(`sender-tx:${outHash}`)),
    lt: nextLt(), now, total_fees: '123', orig_status: 'active', end_status: endStatus,
    in_msg: { hash: inMsgHashB64 ?? b64(extHashHex), destination: step.from, source: null, value: null, ...inMsgOverrides },
    out_msgs: [out, ...extraOutMsgs],
    description: {
      type: 'ord', aborted: false, bounced: false,
      compute_ph: { success: true, exit_code: 0 },
      action: { success: true, valid: true, result_code: 0, tot_actions: 1, msgs_created: 1 },
      ...descOverrides,
    },
  };
  return { tx, out, outHashHex: outHash };
}

export function makeTargetTx(step, senderOutHashHex, {
  outMsgs = [], now = CHAIN_NOW, descOverrides = {}, inOverrides = {}, endStatus = 'active', txHashSeed = null, account = step.to.raw,
} = {}) {
  return {
    account,
    hash: b64(txHashSeed ? sha256Hex(`target-tx:${txHashSeed}`) : sha256Hex(`target-tx:${step.step}:${senderOutHashHex}`)),
    lt: nextLt(), now, total_fees: '45', orig_status: 'active', end_status: endStatus,
    in_msg: {
      hash: b64(senderOutHashHex), source: step.from, destination: step.to.raw, value: step.attachNano, bounce: step.bounce,
      bounced: false, message_content: { hash: b64(step.body.cellHash) },
      init_state: step.stateInit ? { hash: b64(step.stateInit.cellHash) } : null, ...inOverrides,
    },
    out_msgs: outMsgs,
    description: {
      type: 'ord', aborted: false, bounced: false,
      compute_ph: { success: true, exit_code: 0 },
      action: { success: true, valid: true, result_code: 0, tot_actions: 1, msgs_created: 1 },
      ...descOverrides,
    },
  };
}

export function makeFollowTx({ account, outMsg, now = CHAIN_NOW, outMsgs = [], descOverrides = {}, endStatus = 'active', txHashSeed = null }) {
  return {
    account,
    hash: b64(txHashSeed ? sha256Hex(`follow-tx:${txHashSeed}`) : sha256Hex(`follow-tx:${account}:${outMsg.hash}`)),
    lt: nextLt(), now, total_fees: '31', orig_status: 'active', end_status: endStatus,
    in_msg: {
      hash: outMsg.hash, source: outMsg.source, destination: outMsg.destination, value: outMsg.value, bounce: outMsg.bounce ?? false,
      bounced: false, message_content: { hash: outMsg.message_content?.hash || b64(sha256Hex('follow-body')) },
      init_state: null,
    },
    out_msgs: outMsgs,
    description: {
      type: 'ord', aborted: false, bounced: false,
      compute_ph: { success: true, exit_code: 0 },
      action: { success: true, valid: true, result_code: 0, tot_actions: 1, msgs_created: 1 },
      ...descOverrides,
    },
  };
}

/**
 * Build all realistic transactions for a successful step.  `modes` lets tests
 * remove downstream hops or inject invalid content.
 *   opts.downstream = true|false (default true)
 *   opts.mode = 'ok' | 'target-invalid' | 'no-hop1' | 'no-hop2' | 'extra-hop-invalid'
 */
export function buildSuccessTxs(step, extHashHex, opts = {}) {
  const { downstream = true, now = CHAIN_NOW, senderOptions = {}, targetMutator = null } = opts;
  const sender = makeSenderTx(step, extHashHex, { now, ...senderOptions });
  const entries = [{ account: step.from, tx: sender.tx }];
  let target;
  if (step.step === 2) {
    const hop1Out = {
      hash: b64(sha256Hex(`mint-hop:${sender.outHashHex}`)), source: step.to.raw,
      destination: plan.addresses.treasuryJettonWallet.raw, value: step.forwardNano, bounce: true,
      ihr_fee: '0', message_content: { hash: b64(sha256Hex('mint-body')) }, init_state: null, opcode: '0x178d4519',
    };
    target = makeTargetTx(step, sender.outHashHex, { outMsgs: downstream ? [hop1Out] : [], now });
    if (targetMutator) targetMutator(target, { hop1Out });
    entries.push({ account: step.to.raw, tx: target });
    if (downstream) {
      const walletTx = makeFollowTx({ account: plan.addresses.treasuryJettonWallet.raw, outMsg: hop1Out, now });
      entries.push({ account: plan.addresses.treasuryJettonWallet.raw, tx: walletTx });
    }
  } else if (step.step === 5) {
    const hop1Out = {
      hash: b64(sha256Hex(`topup-hop1:${sender.outHashHex}`)), source: step.to.raw,
      destination: plan.addresses.controllerJettonWallet.raw, value: '398800065', bounce: true,
      ihr_fee: '0', message_content: { hash: b64(sha256Hex('hop1-body')) }, init_state: null, opcode: '0x178d4519',
    };
    const hop2Out = {
      hash: b64(sha256Hex(`topup-hop2:${hop1Out.hash}`)), source: plan.addresses.controllerJettonWallet.raw,
      destination: plan.addresses.roundController.raw, value: step.forwardNano, bounce: false,
      ihr_fee: '0', message_content: { hash: b64(sha256Hex('hop2-body')) }, init_state: null, opcode: '0x7362d09c',
    };
    const excessOut = {
      hash: b64(sha256Hex(`topup-excess:${hop1Out.hash}`)), source: plan.addresses.controllerJettonWallet.raw,
      destination: step.from, value: '247078963', bounce: false, ihr_fee: '0',
      message_content: { hash: b64(sha256Hex('excess-body')) }, init_state: null, opcode: '0xd53276db',
    };
    target = makeTargetTx(step, sender.outHashHex, { outMsgs: downstream ? [hop1Out] : [], now });
    if (targetMutator) targetMutator(target, { hop1Out, hop2Out, excessOut });
    entries.push({ account: step.to.raw, tx: target });
    if (downstream) {
      const ctrlWalletTx = makeFollowTx({ account: plan.addresses.controllerJettonWallet.raw, outMsg: hop1Out, now, outMsgs: [hop2Out, excessOut] });
      entries.push({ account: plan.addresses.controllerJettonWallet.raw, tx: ctrlWalletTx });
      const ctrlTx = makeFollowTx({
        account: plan.addresses.roundController.raw, outMsg: hop2Out, now,
        outMsgs: [
          { hash: b64(sha256Hex('controller-log')), source: plan.addresses.roundController.raw, destination: null, value: null, bounce: null, message_content: { hash: b64(sha256Hex('controller-log-body')) }, opcode: '0x5254010b' },
          { hash: b64(sha256Hex('controller-excess')), source: plan.addresses.roundController.raw, destination: step.from, value: '148778798', bounce: false, message_content: { hash: b64(sha256Hex('controller-excess-body')) }, opcode: '0xd53276db' },
        ],
      });
      entries.push({ account: plan.addresses.roundController.raw, tx: ctrlTx });
    }
  } else {
    target = makeTargetTx(step, sender.outHashHex, { outMsgs: [], now });
    if (targetMutator) targetMutator(target, {});
    entries.push({ account: step.to.raw, tx: target });
  }
  return { entries, senderTx: sender.tx, senderOutHashHex: sender.outHashHex, targetTx: target, targetInMsgHashHash: null };
}

export async function makeDirs(prefix = 'a9-r3-') {
  const stateDir = await mkdtemp(join(tmpdir(), `${prefix}state-`));
  const guardDir = await mkdtemp(join(tmpdir(), `${prefix}guard-`));
  return { stateDir, guardDir, cleanup: async () => { await rm(stateDir, { recursive: true, force: true }); await rm(guardDir, { recursive: true, force: true }); } };
}

export { normalizeTonAddress };
