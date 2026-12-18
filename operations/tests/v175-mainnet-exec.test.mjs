import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildV175DeploymentPlan, buildOnchainMetadataCell, V175_MAINNET_METADATA_URI } from '../lib/v175-deployment.mjs';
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
  expectedInternalHashForStep,
  validateSenderTransaction,
  findInboundTransaction,
  findTargetTransaction,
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
const FACTS_METADATA_HASH = await buildOnchainMetadataCell(V175_MAINNET_METADATA_URI).hashHex();

/**
 * Independent in-memory chain simulator. It is driven by plan roles/economics/code
 * hashes and contract getter semantics — it does NOT copy plan.steps[].expected.
 * The real readFacts() path is exercised separately in v175-readfacts-stages.test.mjs
 * against raw TVM/RPC stacks.
 */
function factsAt(stage) {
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
      totalSupplyRaw: '0',
      // contract getter: mintable = totalSupply == 0 && adminAddress != null
      mintable: true,
      adminAddress: plan.roles.treasury,
      adminRenounced: false,
      metadataCellHash: FACTS_METADATA_HASH,
      jettonWalletCodeHash: walletCode,
    };
  }
  if (stage >= 2) {
    // Minted: totalSupply=10B => getter mintable=false, while adminAddress remains treasury.
    facts.master.totalSupplyRaw = econ.totalSupplyRaw;
    facts.master.mintable = false;
    facts.treasuryWallet = {
      state: 'active', codeCellHash: walletCode, balanceNano: '0',
      balanceRaw: econ.totalSupplyRaw,
      ownerAddress: plan.roles.treasury,
      minterAddress: plan.addresses.jettonMaster.raw,
      jettonWalletCodeHash: walletCode,
    };
  }
  if (stage >= 3) {
    facts.master.adminAddress = null;
    facts.master.adminRenounced = true;
  }
  if (stage >= 4) {
    facts.controller = {
      state: 'active',
      codeCellHash: plan.code.RoundController.codeHash.toLowerCase(),
      balanceNano: '1499801866',
      governance: {
        keeper: plan.roles.keeper, roundOpener: plan.roles.roundOpener,
        teamWallet: plan.roles.teamWallet, treasury: plan.roles.treasury,
        roleTimelockSeconds: 172800, abortTimeoutSeconds: 604800,
      },
      protocolState: {
        currentRoundId: '0', successCount: '0',
        poolRemainingRaw: '0', carryRaw: '0', teamPoolRemainingRaw: '0', teamCarryRaw: '0',
        lastSuccessAt: '0', endAt: '0', pendingTeamReleaseRaw: '0', pendingBurnRaw: '0',
      },
      schedule: { scheduledRounds: 2435, scheduledSettled: 0, remainingSlots: 2435, roundActive: false, carryOnly: false },
      jettonWalletAddress: plan.addresses.controllerJettonWallet.raw,
      pendingRoleUpdate: null,
    };
  }
  if (stage >= 5) {
    facts.controller.protocolState.poolRemainingRaw = econ.rewardPoolRaw;
    facts.controller.protocolState.teamPoolRemainingRaw = econ.teamPoolRaw;
    facts.controllerWallet = {
      state: 'active', codeCellHash: walletCode, balanceNano: '0',
      balanceRaw: econ.totalPoolRaw,
      ownerAddress: plan.addresses.roundController.raw,
      minterAddress: plan.addresses.jettonMaster.raw,
      jettonWalletCodeHash: walletCode,
    };
    facts.treasuryWallet.balanceRaw = '1800000000000000000';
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

test('P0-03: signed BOC bound to exact plan content; validly-signed wrong transfer, expired, tampered fields and unsupported version are rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-exec-signed-'));
  const now = 1_800_000_000_000;
  const readFactsImpl = async () => factsAt(0);
  let sends = 0;
  const chain = { async sendBoc() { sends += 1; return { ok: true, result: { hash: 'should-not-send' } }; } };
  try {
    const request = await prepareStep({ plan, stepNumber: 1, chain, stateDir: dir, now, readFactsImpl });
    const signed = await signRequest({ request, plan, mnemonic: m1, now });
    assert.equal(signed.timeout, 1_800_003_600);

    // (a) The same wallet signs a structurally valid transfer with the same seqno/timeout/
    // target/body/init but value=1 nano instead of the plan's attach amount. The JSON record
    // is updated to carry the alt BOC's hashes so only content binding can catch it.
    const alt = buildSignedExternalTransfer({
      wallet: wDeployer, secretKey: wDeployer.secretKey, seqno: 0, deployed: false,
      to: plan.steps[0].to.raw, valueNano: '1', bodyBoc64: plan.steps[0].body.boc64,
      targetInitBoc64: plan.steps[0].stateInit.boc64, bounce: false, timeout: signed.timeout,
    });
    const swapped = {
      ...signed,
      bocBase64: alt.bocBase64,
      externalMessageHashHex: alt.externalMessageHashHex,
      transferHashHex: alt.transferHashHex,
    };
    await assert.rejects(() => assertSignedMatchesPlan(swapped, plan), (e) => e.code === 'SIGNED_MESSAGE_CONTENT_MISMATCH');
    const fakeAuth = { schema: 'a9-v175-step-authorization/1', planHash: plan.planHash, step: 1, from: plan.steps[0].from, to: plan.steps[0].to.raw, attachNano: plan.steps[0].attachNano, externalMessageHashHex: swapped.externalMessageHashHex, approvedBy: 'unit-test', expiresAt: new Date(now + 600000).toISOString(), approvedAt: new Date(now).toISOString(), scope: 'single-step-single-broadcast' };
    await assert.rejects(() => submitSigned({ plan, signed: swapped, authorization: fakeAuth, chain, stateDir: dir, broadcast: true, now, readFactsImpl }), (e) => ['SIGNED_MESSAGE_CONTENT_MISMATCH', 'AUTH_PAYLOAD_HASH_MISMATCH'].includes(e.code));
    assert.equal(sends, 0, 'no broadcast may happen for a mismatched signed BOC');

    // (b) A validly-signed transfer to the OTHER deploy target (controller + its StateInit)
    // is caught by the same content binding (destination/init/body differ from step 1).
    const alt2 = buildSignedExternalTransfer({
      wallet: wDeployer, secretKey: wDeployer.secretKey, seqno: 0, deployed: false,
      to: plan.steps[3].to.raw, valueNano: plan.steps[3].attachNano, bodyBoc64: plan.steps[3].body.boc64,
      targetInitBoc64: plan.steps[3].stateInit.boc64, bounce: false, timeout: signed.timeout,
    });
    const swappedInit = { ...signed, bocBase64: alt2.bocBase64, externalMessageHashHex: alt2.externalMessageHashHex, transferHashHex: alt2.transferHashHex };
    await assert.rejects(() => assertSignedMatchesPlan(swappedInit, plan), (e) => e.code === 'SIGNED_MESSAGE_CONTENT_MISMATCH');

    // (c) Expiry comes from the BOC itself; both verify and authorize reject an expired message.
    await assert.rejects(() => assertSignedMatchesPlan(signed, plan, { now: signed.timeout * 1000, requireUnexpired: true }), (e) => e.code === 'SIGNED_EXPIRED');
    await assert.rejects(() => authorizeSigned({ signed, plan, approvedBy: 'unit-test', now: signed.timeout * 1000 }), (e) => e.code === 'SIGNED_EXPIRED');

    // (d) Unsupported wallet version and JSON fields that disagree with the BOC are rejected.
    await assert.rejects(() => assertSignedMatchesPlan({ ...signed, walletVersion: 'v2r1' }, plan), (e) => e.code === 'UNSUPPORTED_WALLET_VERSION');
    await assert.rejects(() => assertSignedMatchesPlan({ ...signed, seqno: 1 }, plan), (e) => e.code === 'SIGNED_SEQNO_MISMATCH');
    await assert.rejects(() => assertSignedMatchesPlan({ ...signed, timeout: signed.timeout + 1 }, plan), (e) => e.code === 'SIGNED_TIMEOUT_MISMATCH');
    await assert.rejects(() => assertSignedMatchesPlan({ ...signed, externalMessageHashHex: '00'.repeat(32) }, plan), (e) => e.code === 'SIGNED_HASH_MISMATCH');

    // (e) Public key that does not derive the plan sender address is rejected.
    await assert.rejects(() => assertSignedMatchesPlan({ ...signed, publicKeyHex: wTeam.publicKey.toString('hex') }, plan), (e) => ['SIGNED_WALLET_VERSION_MISMATCH', 'SIGNED_TRANSFER_INVALID'].includes(e.code));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0-03: v3r2 first-send (inactive wallet with StateInit) is supported and bound to the plan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-exec-v3-'));
  const now = 1_800_000_000_000;
  try {
    const m3 = await mnemonicNew(24);
    const wV3 = await deriveWallet({ mnemonic: m3, version: 'v3r2' });
    const rolesV3 = { ...rolesConfig, roles: { ...rolesConfig.roles, deployer: wV3.raw } };
    const planV3 = await buildV175DeploymentPlan({ rolesConfig: rolesV3, rolesSha256: '2'.repeat(64), artifacts: inputs.artifacts });
    const f0 = {
      globalId: -239, masterchainSeqno: 1, accounts: {},
      master: { state: 'uninitialized' }, controller: { state: 'uninitialized' },
      treasuryWallet: { state: 'uninitialized' }, controllerWallet: { state: 'uninitialized' },
      senders: {
        deployer: { address: planV3.roles.deployer, state: 'uninitialized', balanceNano: '2200000000', codeCellHash: null, seqno: 0 },
        treasury: { address: planV3.roles.treasury, state: 'uninitialized', balanceNano: '1100000000', codeCellHash: null, seqno: 0 },
      },
    };
    const chain = { async sendBoc() { return { ok: true }; } };
    const request = await prepareStep({ plan: planV3, stepNumber: 1, chain, stateDir: dir, now, readFactsImpl: async () => f0 });
    const signed = await signRequest({ request, plan: planV3, mnemonic: m3, now });
    assert.equal(signed.walletVersion, 'v3r2');
    assert.equal(signed.deployed, false);
    assert.equal(signed.hasTargetInit, true);
    assert.equal(signed.from, planV3.steps[0].from);
    // The produced BOC passes the same deep plan-content verification used by authorize/submit.
    const checked = await assertSignedMatchesPlan(signed, planV3, { now, requireUnexpired: true });
    assert.equal(checked.verification.signatureLayout, 'front');
    assert.equal(checked.verification.hasInit, true);
    assert.equal(checked.verification.initHashHex, (await import('../lib/ton-wallet-signer.mjs')).walletInitHashHex({ version: 'v3r2', publicKey: wV3.publicKey }));
    // authorization must succeed and bind the payload hash and actual timeout
    const auth = await authorizeSigned({ signed, plan: planV3, approvedBy: 'unit-test', now });
    assert.equal(auth.signedPayloadHashHex, checked.verification.signedPayloadHashHex);
    assert.equal(auth.signedValidUntil, signed.timeout);
    // A signed record claiming v4r2 (wrong version for this address) is rejected.
    await assert.rejects(() => assertSignedMatchesPlan({ ...signed, walletVersion: 'v4r2' }, planV3), (e) => ['SIGNED_WALLET_VERSION_MISMATCH', 'SIGNED_TRANSFER_INVALID', 'SIGNED_LAYOUT_MISMATCH'].includes(e.code));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
      await assert.rejects(() => assertSignedMatchesPlan(badSigned, plan), (e) => e.code === 'SIGNED_PAYLOAD_MISMATCH');
      const badBoc = structuredClone(signed); badBoc.bocBase64 = Buffer.from([1, 2, 3]).toString('base64');
      await assert.rejects(() => assertSignedMatchesPlan(badBoc, plan), (e) => ['SIGNED_TRANSFER_INVALID', 'INVALID_BOC', 'SIGNED_HASH_MISMATCH'].includes(e.code));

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
      // Evidence objects follow the shape produced by the v3 validators (ok + tx fields).
      const mockedSender = { ok: true, reasons: [], txHashHex: String(step.step).repeat(64).slice(0, 64), lt: String(100 + step.step), now: 1_800_000_000, exitCode: 0, outCount: 1 };
      const mockedTarget = { ok: true, reasons: [], txHashHex: String(step.step).repeat(64).slice(0, 64).replace(/^./, 'f'), lt: String(200 + step.step), now: 1_800_000_000, exitCode: 0 };
      const receipt = await verifyReceipt({ plan, stepNumber: step.step, chain, stateDir: dir, signed, readFactsImpl, findTxImpl: async (_c, from, hash, expectedInternalHashHex, stepArg) => {
        assert.equal(from, step.from);
        assert.equal(hash, signed.externalMessageHashHex);
        assert.equal(stepArg.step, step.step);
        assert.match(expectedInternalHashHex, /^[0-9a-f]{64}$/);
        return mockedSender;
      }, findTargetTxImpl: async (_c, _plan, stepArg, targetMatch) => {
        assert.equal(stepArg.step, step.step);
        assert.ok(targetMatch === null || typeof targetMatch === 'object');
        return mockedTarget;
      }, now: () => 1_800_000_000_000 });
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.equal(receipt.senderTx.txHashHex, mockedSender.txHashHex);
      assert.equal(receipt.targetTx.txHashHex, mockedTarget.txHashHex);
      const journal = await readJournal(dir, step.step);
      assert.equal(journal.status, 'receipt-verified');
      assert.equal(journal.receipt.senderTx.txHashHex, mockedSender.txHashHex);
      assert.equal(journal.receipt.targetTx.txHashHex, mockedTarget.txHashHex);
      assert.equal(journal.receipt.planHash, plan.planHash);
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
    const recoveredNoEvidence = await recoverStep({ plan, stepNumber: 1, chain, stateDir: dir, now: now + 3 * 3600 * 1000, readFactsImpl, findTxImpl: async () => null });
    assert.equal(recoveredNoEvidence.status, 'state-only-unverified', 'state alone must not mark receipt-verified');
    const fakeSenderOk = { ok: true, txHashHex: 'cd'.repeat(32), lt: '123', exitCode: 0 };
    const fakeTargetOk = { ok: true, txHashHex: 'ef'.repeat(32), lt: '124', exitCode: 0 };
    const recovered = await recoverStep({ plan, stepNumber: 1, chain, stateDir: dir, now: now + 3 * 3600 * 1000, readFactsImpl, findTxImpl: async () => fakeSenderOk, findTargetTxImpl: async () => fakeTargetOk });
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


// ---------------------------------------------------------------------------
// P0-04 receipt evidence (TonCenter v3 shapes) & concurrency / gating tests
// ---------------------------------------------------------------------------

const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64');

function fakeSenderTx(step, expectedInternalHashHex, { account = step.from, extHashBase64 = b64('11'.repeat(32)), outOverrides = {}, descOverrides = {}, outCount = 1 } = {}) {
  const out = {
    hash: b64(expectedInternalHashHex),
    source: step.from,
    destination: step.to.raw,
    value: step.attachNano,
    bounce: step.bounce,
    ihr_fee: '0',
    opcode: '0x0',
    message_content: { hash: b64(step.body.cellHash) },
    init_state: step.stateInit ? { hash: b64(step.stateInit.cellHash) } : null,
    ...outOverrides,
  };
  const outs = [out];
  for (let i = 1; i < outCount; i += 1) outs.push({ ...out, hash: b64('99'.repeat(32)) });
  return {
    account,
    hash: b64('aa'.repeat(32)),
    lt: '100', now: 1_800_000_000, total_fees: '123',
    orig_status: 'uninit', end_status: 'active',
    in_msg: { hash: extHashBase64, destination: step.from, source: null, value: null },
    out_msgs: outs,
    description: {
      type: 'ord', aborted: false,
      compute_ph: { success: true, exit_code: 0 },
      action: { success: true, valid: true, result_code: 0, tot_actions: 1, msgs_created: 1 },
      ...descOverrides,
    },
  };
}

function fakeTargetTx(step, expectedInternalHashHex, { endStatus = 'active', overrides = {} } = {}) {
  return {
    account: step.to.raw,
    hash: b64('bb'.repeat(32)),
    lt: '200', now: 1_800_000_000, total_fees: '45',
    end_status: endStatus,
    in_msg: { hash: b64(expectedInternalHashHex), destination: step.to.raw },
    out_msgs: [],
    description: { type: 'ord', aborted: false, compute_ph: { success: true, exit_code: 0 }, action: { success: true, valid: true, result_code: 0, tot_actions: 1, msgs_created: 1 } },
    ...overrides,
  };
}

test('P0-04: v3 transaction validators require exact out-message binding and successful execution', async () => {
  const step = plan.steps[0];
  const intHash = expectedInternalHashForStep(step);
  assert.match(intHash, /^[0-9a-f]{64}$/);

  const good = fakeSenderTx(step, intHash);
  assert.equal(validateSenderTransaction(good, step, intHash).ok, true);
  const bad = (mutate, label) => {
    const tx = structuredClone(good);
    mutate(tx);
    const result = validateSenderTransaction(tx, step, intHash);
    assert.equal(result.ok, false, `${label} must be rejected`);
    assert.ok(result.reasons.length > 0, `${label} must explain why`);
  };
  bad((t) => { t.description.compute_ph.exit_code = 1; }, 'non-zero exit code');
  bad((t) => { t.description.compute_ph.success = false; }, 'compute failure');
  bad((t) => { t.description.aborted = true; }, 'aborted tx');
  bad((t) => { t.description.action.success = false; }, 'action failure');
  bad((t) => { t.description.action.tot_actions = 2; }, 'extra action');
  bad((t) => { t.out_msgs[0].destination = plan.steps[3].to.raw; }, 'wrong destination');
  bad((t) => { t.out_msgs[0].value = '1'; }, 'wrong amount');
  bad((t) => { t.out_msgs[0].message_content.hash = b64('00'.repeat(32)); }, 'wrong body hash');
  bad((t) => { t.out_msgs[0].init_state = null; }, 'missing StateInit');
  bad((t) => { t.out_msgs[0].bounce = !step.bounce; }, 'wrong bounce flag');
  bad((t) => { t.out_msgs.push({ ...t.out_msgs[0], hash: b64('98'.repeat(32)) }); }, 'extra out message');
  bad((t) => { t.account = plan.roles.treasury; }, 'wrong sender account');

  // findInboundTransaction matches by external message hash or exact out-message fields.
  const chainStub = { async transactionsV3({ account }) { return account === step.from ? [good] : []; } };
  const foundByInternal = await findInboundTransaction(chainStub, step.from, 'ab'.repeat(32), intHash, step);
  assert.equal(foundByInternal.ok, true);
  assert.equal(foundByInternal.matchedByOutMessageFields, true);
  assert.equal(foundByInternal.matchedByExternal, false);
  const foundByExternal = await findInboundTransaction(chainStub, step.from, '11'.repeat(32), intHash, step);
  assert.equal(foundByExternal.ok, true);
  assert.equal(foundByExternal.matchedByExternal, true);
  // External-hash normalisation differences fall back to exact out-message fields.
  const fallback = await findInboundTransaction(chainStub, step.from, '33'.repeat(32), intHash, step);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.matchedByExternal, false);
  assert.equal(fallback.matchedByOutMessageFields, true);
  assert.equal(fallback.externalMessageHashMatched, false);
  assert.match(fallback.note || '', /external message hash .* differs/);
  // External hash matches but the out-message content is wrong -> invalid evidence.
  const badExtTx = fakeSenderTx(step, intHash, { outOverrides: { value: '1' } });
  const badExtChain = { async transactionsV3({ account }) { return account === step.from ? [badExtTx] : []; } };
  const badExtFound = await findInboundTransaction(badExtChain, step.from, '11'.repeat(32), intHash, step);
  assert.equal(badExtFound.ok, false);
  assert.equal(badExtFound.matchedByExternal, true);
  const emptyChain = { async transactionsV3() { return []; } };
  assert.equal(await findInboundTransaction(emptyChain, step.from, '33'.repeat(32), intHash, step), null);

  // target transaction: must consume the expected internal message and succeed.
  const targetGood = fakeTargetTx(step, intHash);
  const targetChain = { async transactionsV3({ account }) { return account === step.to.raw ? [targetGood] : []; } };
  assert.equal((await findTargetTransaction(targetChain, plan, step, intHash)).ok, true);
  const failedTarget = { ...targetGood, description: { ...targetGood.description, compute_ph: { success: false, exit_code: 9 } } };
  const failedChain = { async transactionsV3({ account }) { return account === step.to.raw ? [failedTarget] : []; } };
  assert.equal((await findTargetTransaction(failedChain, plan, step, intHash)).ok, false);
  const nullChain = { async transactionsV3() { return []; } };
  assert.equal(await findTargetTransaction(nullChain, plan, step, intHash), null);
});

test('P0-04: state-only is never receipt-verified, prior-step gating blocks the next prepare, concurrent submit sends once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-exec-p004-'));
  const now = 1_800_000_000_000;
  let stage = 0;
  let sends = 0;
  const readFactsImpl = async () => factsAt(stage);
  const chain = { async sendBoc() { sends += 1; await new Promise((r) => setTimeout(r, 30)); return { ok: true, result: { hash: 'mock' } }; } };
  try {
    const request = await prepareStep({ plan, stepNumber: 1, chain, stateDir: dir, now, readFactsImpl });
    const signed = await signRequest({ request, plan, mnemonic: m1, now });
    const auth = await authorizeSigned({ signed, plan, approvedBy: 'unit-test', now });

    // Two concurrent submits: exactly one broadcast must leave the process.
    const results = await Promise.allSettled([
      submitSigned({ plan, signed, authorization: auth, chain, stateDir: dir, broadcast: true, now, readFactsImpl }),
      submitSigned({ plan, signed, authorization: auth, chain, stateDir: dir, broadcast: true, now, readFactsImpl }),
    ]);
    const okCount = results.filter((r) => r.status === 'fulfilled').length;
    assert.equal(okCount, 1, `exactly one submit must win: ${JSON.stringify(results.map((r) => r.status === 'rejected' ? r.reason.code : 'ok'))}`);
    assert.equal(sends, 1, 'only one sendBoc call allowed');
    const loser = results.find((r) => r.status === 'rejected');
    assert.ok(['CONCURRENT_SUBMIT', 'DUPLICATE_BROADCAST_BLOCKED'].includes(loser.reason.code));

    // Chain applied step 1 but no transaction evidence is available: postconditions pass,
    // yet receipt must be state-only and must NOT unlock step 2.
    stage = 1;
    const stateOnly = await verifyReceipt({
      plan, stepNumber: 1, chain, stateDir: dir, signed, readFactsImpl,
      findTxImpl: async () => null, findTargetTxImpl: async () => null, now: () => now,
    });
    assert.equal(stateOnly.ok, false);
    assert.equal(stateOnly.classification, 'state-only');
    assert.equal((await readJournal(dir, 1)).status, 'broadcast-accepted', 'journal must not be marked receipt-verified on state alone');
    await rejectsCode(
      prepareStep({ plan, stepNumber: 2, chain, stateDir: dir, now, readFactsImpl }),
      'PRIOR_STEP_NOT_VERIFIED',
    );

    // Wrong sender tx (valid hash but failed compute) is also not accepted.
    const intHash = expectedInternalHashForStep(plan.steps[0]);
    const badSender = fakeSenderTx(plan.steps[0], intHash);
    badSender.description.compute_ph.exit_code = 1;
    const badReceipt = await verifyReceipt({
      plan, stepNumber: 1, chain, stateDir: dir, signed, readFactsImpl,
      findTxImpl: async () => validateSenderTransaction(badSender, plan.steps[0], intHash),
      findTargetTxImpl: async () => ({ ok: true, txHashHex: 'ef'.repeat(32) }), now: () => now,
    });
    assert.equal(badReceipt.ok, false);
    assert.equal(badReceipt.classification, 'sender-tx-invalid');
    await rejectsCode(prepareStep({ plan, stepNumber: 2, chain, stateDir: dir, now, readFactsImpl }), 'PRIOR_STEP_NOT_VERIFIED');

    // Real matching evidence: receipt verified; then and only then may step 2 be prepared.
    const goodSender = validateSenderTransaction(fakeSenderTx(plan.steps[0], intHash), plan.steps[0], intHash);
    assert.equal(goodSender.ok, true);
    const receipt = await verifyReceipt({
      plan, stepNumber: 1, chain, stateDir: dir, signed, readFactsImpl,
      findTxImpl: async () => goodSender, findTargetTxImpl: async () => ({ ok: true, txHashHex: 'ef'.repeat(32), endStatus: 'active' }), now: () => now,
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.classification, 'verified');
    const journal = await readJournal(dir, 1);
    assert.equal(journal.status, 'receipt-verified');
    assert.equal(journal.receipt.senderTx.ok, true);
    assert.equal(journal.receipt.targetTx.ok, true);
    const next = await prepareStep({ plan, stepNumber: 2, chain, stateDir: dir, now, readFactsImpl });
    assert.equal(next.step.step, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
