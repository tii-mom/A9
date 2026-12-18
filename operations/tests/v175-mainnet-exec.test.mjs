import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildV175DeploymentPlan } from '../lib/v175-deployment.mjs';
import { loadV175DeploymentInputs } from '../lib/v175-deployment-files.mjs';
import {
  prepareStep,
  signRequest,
  assertRequestMatchesPlan,
  assertSignedMatchesPlan,
  authorizeSigned,
  submitSigned,
  verifyReceipt,
  recoverStep,
  readJournal,
  completedSteps,
  evaluatePreconditions,
  evaluatePostconditions,
} from '../v175-mainnet-exec.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(REPO, '.github/ci-tools/package.json'));
const { mnemonicNew } = require('@ton/crypto');
const { deriveWallet, buildSignedExternalTransfer } = await import('../lib/ton-wallet-signer.mjs');

// Throw-away mnemonics generated for this test process only (never real funds).
const m1 = await mnemonicNew(24);
const m2 = await mnemonicNew(24);

const wDeployer = await deriveWallet({ mnemonic: m1, version: 'v4r2' });
const wTreasury = await deriveWallet({ mnemonic: m1, version: 'v5r1' });
const wPresale = await deriveWallet({ mnemonic: m1, version: 'v3r2' });
const wTeam = await deriveWallet({ mnemonic: m2, version: 'v4r2' });
const wMultisig = await deriveWallet({ mnemonic: m2, version: 'v5r1' });
const wSigner1 = await deriveWallet({ mnemonic: m2, version: 'v3r2' });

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
    address: wMultisig.raw,
    scheme: '2-of-3',
    threshold: 2,
    signers: [wSigner1.raw, wTreasury.raw, wTeam.raw],
  },
  contractInstances: { jettonMaster: null, roundController: null, stakeTicket: null },
};

const inputs = await loadV175DeploymentInputs();
const plan = await buildV175DeploymentPlan({ rolesConfig, rolesSha256: '1'.repeat(64), artifacts: inputs.artifacts });

/** Build deterministic chain facts representing "steps 1..stage completed". */
function factsAt(stage) {
  const zero = (state = 'uninitialized') => ({ state, balanceNano: '0', codeCellHash: null });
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
  for (let i = 0; i < Math.min(stage, 5); i += 1) {
    const exp = plan.steps[i].expected;
    if (exp.jettonMaster) facts.master = { ...facts.master, ...exp.jettonMaster, ...(exp.jettonMaster.codeHash ? { codeCellHash: exp.jettonMaster.codeHash } : {}) };
    if (exp.treasuryJettonWallet) {
      const { owner, minter, codeHash, ...rest } = exp.treasuryJettonWallet;
      facts.treasuryWallet = { ...facts.treasuryWallet, ...rest, ...(owner ? { ownerAddress: owner } : {}), ...(minter ? { minterAddress: minter } : {}), ...(codeHash ? { jettonWalletCodeHash: codeHash } : {}) };
    }
    if (exp.controllerJettonWallet) {
      const { owner, minter, codeHash, ...rest } = exp.controllerJettonWallet;
      facts.controllerWallet = { ...facts.controllerWallet, ...rest, ...(owner ? { ownerAddress: owner } : {}), ...(minter ? { minterAddress: minter } : {}), ...(codeHash ? { jettonWalletCodeHash: codeHash } : {}) };
    }
  }
  if (stage >= 4) {
    const econ = plan.parameters.economics;
    facts.controller = {
      state: 'active',
      codeCellHash: plan.code.RoundController.codeHash,
      balanceNano: '1499801866',
      governance: {
        keeper: plan.roles.keeper, roundOpener: plan.roles.roundOpener,
        teamWallet: plan.roles.teamWallet, treasury: plan.roles.treasury,
        roleTimelockSeconds: 172800, abortTimeoutSeconds: 604800,
      },
      protocolState: {
        currentRoundId: '0', successCount: '0',
        poolRemainingRaw: stage >= 5 ? econ.rewardPoolRaw : '0',
        carryRaw: '0',
        teamPoolRemainingRaw: stage >= 5 ? econ.teamPoolRaw : '0',
        teamCarryRaw: '0', lastSuccessAt: '0', endAt: '0',
        pendingTeamReleaseRaw: '0', pendingBurnRaw: '0',
      },
      schedule: { scheduledRounds: 2435, scheduledSettled: 0, remainingSlots: 2435, roundActive: false, carryOnly: false },
      jettonWalletAddress: plan.addresses.controllerJettonWallet.raw,
      pendingRoleUpdate: null,
    };
  }
  return facts;
}

const okChecks = (checks) => checks.filter((c) => !c.ok).map((c) => c.name);
function rejectsCode(fn, code) {
  return assert.rejects(fn, (error) => { assert.equal(error.code, code, error.message); return true; });
}
function throwsCode(fn, code) {
  assert.throws(fn, (error) => { assert.equal(error.code, code, error.message); return true; });
}

test('executor preconditions refuse wrong network, wrong amount and premature steps', () => {
  const f0 = factsAt(0);
  assert.deepEqual(okChecks(evaluatePreconditions(plan, plan.steps[0], f0)), []);
  assert.ok(okChecks(evaluatePreconditions(plan, plan.steps[1], f0)).includes('jettonMaster.active'));

  const wrongNet = { ...f0, globalId: -3 };
  assert.ok(okChecks(evaluatePreconditions(plan, plan.steps[0], wrongNet)).includes('network.mainnet'));

  const poor = structuredClone(f0);
  poor.senders.deployer.balanceNano = '599999999';
  assert.ok(okChecks(evaluatePreconditions(plan, plan.steps[0], poor)).includes('sender.balanceGate'));

  const amountTampered = structuredClone(plan.steps[0]);
  amountTampered.attachNano = '400000000';
  assert.ok(okChecks(evaluatePostconditions(plan, amountTampered, factsAt(1))).length === 0, 'postconditions only judge chain state');

  const wrongPost = factsAt(1);
  wrongPost.master.metadataCellHash = '00'.repeat(32);
  assert.ok(okChecks(evaluatePostconditions(plan, plan.steps[0], wrongPost)).includes('jettonMaster.metadata'));
  wrongPost.master.adminAddress = plan.roles.deployer;
  assert.ok(okChecks(evaluatePostconditions(plan, plan.steps[0], wrongPost)).includes('jettonMaster.adminTreasury'));
});

test('deploy message builder requires the target StateInit and rejects a StateInit for another address', () => {
  assert.throws(() => buildSignedExternalTransfer({
    wallet: wDeployer, secretKey: wDeployer.secretKey, seqno: 0, deployed: false,
    to: plan.steps[0].to.raw, valueNano: plan.steps[0].attachNano, bodyBoc64: plan.steps[0].body.boc64,
    targetInitBoc64: plan.steps[3].stateInit.boc64, bounce: false, timeout: 1_900_000_000,
  }), (e) => e.code === 'TARGET_INIT_MISMATCH');
  const nominal = buildSignedExternalTransfer({
    wallet: wDeployer, secretKey: wDeployer.secretKey, seqno: 0, deployed: false,
    to: plan.steps[0].to.raw, valueNano: plan.steps[0].attachNano, bodyBoc64: plan.steps[0].body.boc64,
    targetInitBoc64: plan.steps[0].stateInit.boc64, bounce: false, timeout: 1_900_000_000,
  });
  assert.equal(nominal.hasTargetInit, true);
  assert.equal(nominal.destinationRaw, plan.steps[0].to.raw);
  assert.equal(nominal.bodyHashHex, plan.steps[0].body.cellHash);
});

test('full five-step path: prepare -> offline sign -> authorize -> submit once -> receipt verified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-exec-'));
  let stage = 0;
  let sendCount = 0;
  const chain = {
    async sendBoc() { sendCount += 1; return { ok: true, result: { hash: 'mock' } }; },
  };
  const readFactsImpl = async () => factsAt(stage);
  try {
    for (const step of plan.steps) {
      const sendsBefore = sendCount;
      assert.deepEqual(completedSteps(plan, factsAt(stage)), Array.from({ length: stage }, (_, i) => i + 1));
      const request = await prepareStep({ plan, stepNumber: step.step, chain, stateDir: dir, now: 1_800_000_000_000, readFactsImpl });
      assert.equal(request.planHash, plan.planHash);
      // request tampering is rejected
      const badReq = structuredClone(request); badReq.step.attachNano = '1';
      throwsCode(() => assertRequestMatchesPlan(badReq, plan), 'REQUEST_HASH_MISMATCH');

      const signed = await signRequest({ request, plan, mnemonic: m1, now: 1_800_000_000_000 });
      assert.equal(signed.from, step.from);
      assert.equal(signed.hasTargetInit, Boolean(step.stateInit));
      assert.equal(signed.deployed, step.step === 1 ? false : (step.senderRole === 'deployer' ? true : step.step === 2 ? false : true));
      if (!signed.deployed) assert.ok(signed.bocBase64.length > 100);
      const badSigned = structuredClone(signed); badSigned.attachNano = '1';
      throwsCode(() => assertSignedMatchesPlan(badSigned, plan), 'SIGNED_PAYLOAD_MISMATCH');
      const badBoc = structuredClone(signed); badBoc.bocBase64 = Buffer.from([1, 2, 3]).toString('base64');
      assert.throws(() => assertSignedMatchesPlan(badBoc, plan), (e) => ['SIGNED_TRANSFER_INVALID', 'INVALID_BOC', 'SIGNED_HASH_MISMATCH'].includes(e.code));

      // read-only submit refuses and does not send
      await rejectsCode(
        submitSigned({ plan, signed, authorization: signed, chain, stateDir: dir, broadcast: false, now: 1_800_000_000_000, readFactsImpl }),
        'BAD_AUTHORIZATION',
      );
      assert.equal(sendCount, sendsBefore);

      const authorization = await authorizeSigned({ signed, plan, approvedBy: 'owner-test', ttlMinutes: 30, now: 1_800_000_000_000 });
      const expired = { ...authorization, expiresAt: new Date(1_800_000_000_000 - 1).toISOString() };
      await rejectsCode(submitSigned({ plan, signed, authorization: expired, chain, stateDir: dir, broadcast: true, now: 1_800_000_000_000, readFactsImpl }), 'AUTHORIZATION_EXPIRED');
      const wrongHash = { ...authorization, externalMessageHashHex: '00'.repeat(32) };
      await rejectsCode(submitSigned({ plan, signed, authorization: wrongHash, chain, stateDir: dir, broadcast: true, now: 1_800_000_000_000, readFactsImpl }), 'AUTH_HASH_MISMATCH');
      assert.equal(sendCount, sendsBefore);

      const result = await submitSigned({ plan, signed, authorization, chain, stateDir: dir, broadcast: true, now: 1_800_000_000_000, readFactsImpl });
      assert.equal(result.status, 'broadcast-accepted');
      assert.equal(sendCount, sendsBefore + 1);

      // duplicate submission is refused even before receipt verification
      await rejectsCode(
        submitSigned({ plan, signed, authorization, chain, stateDir: dir, broadcast: true, now: 1_800_000_000_000, readFactsImpl }),
        'DUPLICATE_BROADCAST_BLOCKED',
      );
      assert.equal(sendCount, sendsBefore + 1);

      // receipt cannot be verified before the chain state advances
      const premature = await verifyReceipt({ plan, stepNumber: step.step, chain, stateDir: dir, signed, readFactsImpl, findTxImpl: async () => null, now: () => 1_800_000_000_000 });
      assert.equal(premature.ok, false);

      stage = step.step; // simulated chain applies the step
      const mockedTx = { txHashHex: String(step.step).repeat(64).slice(0, 64), lt: String(100 + step.step), utime: 1_800_000_000, feeNano: '123', inValueNano: '0', outValueNano: step.attachNano, outCount: 1 };
      const receipt = await verifyReceipt({ plan, stepNumber: step.step, chain, stateDir: dir, signed, readFactsImpl, findTxImpl: async (_c, from, hash) => {
        assert.equal(from, step.from);
        assert.equal(hash, signed.externalMessageHashHex);
        return mockedTx;
      }, now: () => 1_800_000_000_000 });
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.equal(receipt.tx.txHashHex, mockedTx.txHashHex);
      const journal = await readJournal(dir, step.step);
      assert.equal(journal.status, 'receipt-verified');
      assert.equal(journal.receipt.tx.txHashHex, mockedTx.txHashHex);
    }
    assert.deepEqual(completedSteps(plan, factsAt(5)), [1, 2, 3, 4, 5]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('interrupted broadcast: unknown result stays non-replayable until receipt or expired recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-exec-recover-'));
  const now = 1_800_000_000_000;
  let stage = 0;
  let attempts = 0;
  const chain = {
    async sendBoc() { attempts += 1; throw new Error('network reset after request body sent'); },
  };
  const readFactsImpl = async () => factsAt(stage);
  try {
    const request = await prepareStep({ plan, stepNumber: 1, chain, stateDir: dir, now, readFactsImpl });
    const signed = await signRequest({ request, plan, mnemonic: m1, now });
    const authorization = await authorizeSigned({ signed, plan, approvedBy: 'owner-test', ttlMinutes: 30, now });
    const result = await submitSigned({ plan, signed, authorization, chain, stateDir: dir, broadcast: true, now, readFactsImpl });
    assert.equal(result.status, 'broadcast-unknown');
    assert.equal(attempts, 1);
    const journal = await readJournal(dir, 1);
    assert.equal(journal.status, 'broadcast-unknown');

    // Never blindly resend after an unknown result.
    await rejectsCode(
      submitSigned({ plan, signed, authorization, chain, stateDir: dir, broadcast: true, now: now + 1000, readFactsImpl }),
      'DUPLICATE_BROADCAST_BLOCKED',
    );
    await rejectsCode(
      prepareStep({ plan, stepNumber: 1, chain, stateDir: dir, now: now + 1000, readFactsImpl }),
      'STEP_ALREADY_ATTEMPTED',
    );
    assert.equal(attempts, 1);

    // Not expired yet: recovery says pending/unknown.
    const pending = await recoverStep({ plan, stepNumber: 1, chain, stateDir: dir, now: now + 1000, readFactsImpl, findTxImpl: async () => null });
    assert.equal(pending.status, 'pending-or-unknown');

    // Chain never saw the message and the signed timeout has passed -> allow a fresh prepare.
    const expired = await recoverStep({ plan, stepNumber: 1, chain, stateDir: dir, now: now + 2 * 3600 * 1000, readFactsImpl, findTxImpl: async () => null });
    assert.equal(expired.status, 'expired-unconfirmed');
    assert.equal((await readJournal(dir, 1)).status, 'expired-unconfirmed');
    const again = await prepareStep({ plan, stepNumber: 1, chain, stateDir: dir, now: now + 2 * 3600 * 1000, readFactsImpl });
    assert.equal(again.step.step, 1);

    // If the chain did advance, recovery marks the step receipt-verified instead.
    stage = 1;
    const recovered = await recoverStep({ plan, stepNumber: 1, chain, stateDir: dir, now: now + 3 * 3600 * 1000, readFactsImpl, findTxImpl: async () => null });
    assert.equal(recovered.status, 'receipt-verified');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('submit refuses a stale seqno and receipt refuses a mismatched post-state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-exec-seqno-'));
  const now = 1_800_000_000_000;
  const chain = { async sendBoc() { throw new Error('must not send'); } };
  try {
    const request = await prepareStep({ plan, stepNumber: 1, chain, stateDir: dir, now, readFactsImpl: async () => factsAt(0) });
    const signed = await signRequest({ request, plan, mnemonic: m1, now });
    const authorization = await authorizeSigned({ signed, plan, approvedBy: 'owner-test', ttlMinutes: 30, now });

    // Someone else already sent from the wallet: on-chain seqno is now 1 while the signed message uses 0.
    const staleFacts = factsAt(1);
    staleFacts.master = { state: 'uninitialized', codeCellHash: null };
    staleFacts.treasuryWallet = { state: 'uninitialized', codeCellHash: null };
    staleFacts.controller = { state: 'uninitialized', codeCellHash: null };
    staleFacts.controllerWallet = { state: 'uninitialized', codeCellHash: null };
    staleFacts.senders.deployer.balanceNano = '1697060059';
    await assert.rejects(
      submitSigned({ plan, signed, authorization, chain, stateDir: dir, broadcast: true, now, readFactsImpl: async () => staleFacts }),
      (error) => { assert.ok(['SEQNO_STALE', 'SENDER_STATE_CHANGED'].includes(error.code), error.message); return true; },
    );
    assert.equal(await readJournal(dir, 1), null);

    // Correct state but the master balance/pool does not match the receipt expectation for step 5.
    const wrong = factsAt(5);
    wrong.controller.protocolState.poolRemainingRaw = '1';
    const receipt = await verifyReceipt({ plan, stepNumber: 5, chain, stateDir: dir, signed, readFactsImpl: async () => wrong, findTxImpl: async () => null, now: () => now });
    assert.equal(receipt.ok, false);
    assert.ok(receipt.failedPostconditions.includes('roundController.rewardPool'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
