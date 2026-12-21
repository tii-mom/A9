import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PLAN, loadVerifiedMainnetPlan } from '../v175-mainnet-exec.mjs';
import { parseBoc } from '../../backend/src/ton-cell.mjs';
import { formatTonAddress, normalizeTonAddress, parseTonAddress } from '../../backend/src/ton-address.mjs';
import { deriveJettonWalletAddress } from '../../backend/src/v175/address.mjs';
import {
  buildDropMinterAdminBody,
  buildMintOnceBody,
  buildOnchainMetadataCell,
  buildTopUpPoolBody,
  buildTopUpPoolTransferBody,
  buildV175DeploymentPlan,
  V175_FIXED_MAINNET,
  validateV175Roles,
} from '../lib/v175-deployment.mjs';
import {
  createV175DeploymentPlan,
  loadV175DeploymentInputs,
} from '../lib/v175-deployment-files.mjs';

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI = join(REPO, 'operations/deploy-v175.mjs');
const roles = JSON.parse(await readFile(
  join(REPO, 'operations/config/mainnet.roles.v175.json'), 'utf8',
));

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function equalsIgnoringHash(value) {
  const copy = structuredClone(value);
  delete copy.planHash;
  return copy;
}

test('the mainnet executor defaults to the frozen pure TON plan and rejects the retired bundle', async () => {
  assert.equal(DEFAULT_PLAN, join(REPO, 'release-evidence/v175-20261221/v175-mainnet-deployment-plan.json'));
  const current = await loadVerifiedMainnetPlan();
  assert.equal(current.planHash, 'ace0e0fe0b8a1409980cd9d6c5dc3c6d3330f9f45267fb86202288bb9de08eb4');
  assert.deepEqual(roles.contractInstances, {
    jettonMaster: current.addresses.jettonMaster.friendly,
    roundController: current.addresses.roundController.friendly,
    stakeTicket: null,
  });
  assert.deepEqual(roles.jettonWallets, {
    treasuryJettonWallet: current.addresses.treasuryJettonWallet.friendly,
    controllerJettonWallet: current.addresses.controllerJettonWallet.friendly,
  });
  // The frozen input predates the four verified deployment addresses.
  const { jettonWallets, ...beforeDeployment } = roles;
  beforeDeployment.contractInstances = { jettonMaster: null, roundController: null, stakeTicket: null };
  const rolesSha256 = sha256(JSON.stringify(beforeDeployment, null, 2) + '\n');
  assert.equal(rolesSha256, current.inputs.rolesSha256);
  const { artifacts } = await loadV175DeploymentInputs();
  assert.deepEqual(current, await buildV175DeploymentPlan({ rolesConfig: beforeDeployment, rolesSha256, artifacts }));
  await assert.rejects(loadVerifiedMainnetPlan(join(REPO, 'release-evidence/v175-20261219/v175-mainnet-deployment-plan.json')),
    { code: 'PLAN_RETIRED' });
});

test('deployment bundle is deterministic and contains the complete unsigned plan', async () => {
  const first = await createV175DeploymentPlan();
  const second = await createV175DeploymentPlan();
  assert.deepEqual(first, second);
  assert.equal(first.schema, 'a9-v175-deployment-plan/2');
  assert.equal(first.mode, 'UNSIGNED_PLAN_ONLY');
  assert.equal(first.network, 'mainnet');
  assert.equal(first.protocolVersion, 'v17.5');
  assert.deepEqual(first.executionPolicy, {
    dryRun: true, signing: false, broadcast: false, networkAccess: false, walletRequired: false,
  });
  assert.equal(first.inputs.metadataUri, 'https://app.a9.lat/a9.json');
  assert.equal(first.roles.deployer, normalizeTonAddress(roles.roles.deployer));
  assert.equal(first.roles.multisig, first.multisig.raw);
  assert.equal(first.multisig.threshold, 2);
  assert.equal(first.multisig.scheme, '2-of-3');
  assert.equal(first.planHash, sha256(JSON.stringify(equalsIgnoringHash(first))));
  assert.equal(first.steps.length, 5);
  assert.deepEqual(first.steps.map((s) => s.id), [
    'deploy-jetton-master', 'mint-once', 'drop-minter-admin', 'deploy-round-controller', 'top-up-pool',
  ]);
  assert.deepEqual(first.steps.map((s) => s.attachNano), [
    '500000000', '500000000', '50000000', '1500000000', '400000000',
  ]);
  assert.deepEqual(first.steps.map((s) => s.fromRole ?? s.senderRole), [
    'deployer', 'treasury', 'treasury', 'deployer', 'treasury',
  ]);
  assert.equal(first.steps[1].forwardNano, '250000000');
  assert.equal(first.steps[1].totalTonNano, '500000000');
  assert.equal(first.steps[1].body.fields.tonAmountNano, '250000000');
  assert.equal(first.steps[4].forwardNano, '150000000');
  assert.equal(first.steps[0].stateInit.bits, 5);
  assert.equal(first.steps[3].stateInit.refs, 2);
  assert.equal(first.steps[1].stateInit, null);
  assert.deepEqual(first.steps[4].dependsOn, ['deploy-round-controller']);
  assert.equal(first.steps[1].from, first.roles.treasury);
  assert.equal(first.steps[0].to.raw, first.addresses.jettonMaster.raw);
  assert.equal(first.steps[4].to.raw, first.addresses.treasuryJettonWallet.raw);
  assert.equal(first.steps[4].expected.controllerJettonWallet.balanceRaw, '8200000000000000000');
  assert.equal(first.contracts.jettonMaster.address.raw,
    '0:f9111a278b78af87534434838507b2eabe4099c42ba41c49ccc43250bc669b80');
  assert.equal(first.contracts.roundController.address.raw,
    '0:d2d892fb513ccb1fb0c1716a0eba08d8f372004cfa106b77dc1adfb76be7dd88');

  for (const key of ['jettonMaster', 'roundController']) {
    const contract = first.contracts[key];
    assert.match(contract.codeHash, /^[0-9a-f]{64}$/);
    assert.match(contract.data.cellHash, /^[0-9a-f]{64}$/);
    assert.equal(contract.stateInit.bits, 5);
    assert.equal(contract.stateInit.refs, 2);
    const stateInit = parseBoc(contract.stateInit.boc64)[0];
    assert.equal(contract.address.raw, `0:${await stateInit.hashHex()}`);
    assert.equal(contract.address.friendly.startsWith('EQ'), true);
  }
  const masterCode = parseBoc(first.contracts.jettonMaster.codeBoc64)[0];
  const controllerCode = parseBoc(first.contracts.roundController.codeBoc64)[0];
  assert.equal(await masterCode.hashHex(), first.contracts.jettonMaster.codeHash);
  assert.equal(await controllerCode.hashHex(), first.contracts.roundController.codeHash);
});

test('initial data cells match the frozen v17.5 contract layouts', async () => {
  const plan = await createV175DeploymentPlan();
  const inputs = await loadV175DeploymentInputs();
  const masterData = parseBoc(plan.contracts.jettonMaster.data.boc64)[0];
  assert.equal(masterData.bits, 273);
  assert.equal(masterData.refs.length, 1);
  assert.equal(masterData.readBits(0, 4), 0n);
  assert.equal(masterData.readBits(4, 2), 0b10n);
  assert.equal(masterData.readBits(271, 2), 0n);
  const metadata = masterData.refs[0];
  assert.equal(plan.contracts.jettonMaster.data.cellHash,
    '82692c82c13d686cc6d13a693e8c94279275b09e01bcfbf26516b518c343fc8f');
  assert.equal(await metadata.hashHex(),
    '6f8d03a147be7c909c1e8c92210bc507aee7c3e58ffa9d307fc74d357cbc07df');
  assert.equal(await buildOnchainMetadataCell('https://app.a9.lat/a9.json').hashHex(),
    '6f8d03a147be7c909c1e8c92210bc507aee7c3e58ffa9d307fc74d357cbc07df');
  assert.equal(metadata.bits, 9);
  assert.equal(metadata.refs.length, 1);
  assert.equal(metadata.readBits(0, 8), 0n);
  assert.equal(metadata.readBits(8, 1), 1n);
  const dictRoot = metadata.refs[0];
  assert.equal(dictRoot.bits, 267);
  assert.equal(dictRoot.refs.length, 1);
  const uriValue = dictRoot.refs[0];
  assert.equal(uriValue.bits, 8);
  assert.equal(uriValue.refs.length, 1);
  assert.equal(uriValue.refs[0].bits, Buffer.byteLength('https://app.a9.lat/a9.json') * 8);

  const controllerData = parseBoc(plan.contracts.roundController.data.boc64)[0];
  assert.equal(plan.contracts.roundController.data.cellHash,
    'e6a5d11d8aa09b82f7c8258e0224ea6a2b22ecb3f9594a63ab0e07c71a2fdf66');
  assert.equal(controllerData.bits, 978);
  assert.equal(controllerData.refs.length, 2);
  const config = controllerData.refs[0];
  assert.equal(config.bits, 801);
  assert.equal(config.refs.length, 3);
  assert.equal(config.refs[0].bits, 523);
  assert.equal(config.refs[1].bits, 208);
  assert.equal(config.refs[2].bits, 0);
  assert.equal(config.refs[2].refs.length, 2);
  const aux = controllerData.refs[1];
  assert.equal(aux.bits, 559);
  assert.equal(aux.refs.length, 0);

  const mw = await deriveJettonWalletAddress({
    owner: plan.roles.treasury,
    jettonMaster: plan.addresses.jettonMaster.raw,
    jettonWalletCode: inputs.artifacts.JettonWallet.code_boc64,
  });
  const cw = await deriveJettonWalletAddress({
    owner: plan.addresses.roundController.raw,
    jettonMaster: plan.addresses.jettonMaster.raw,
    jettonWalletCode: inputs.artifacts.JettonWallet.code_boc64,
  });
  assert.equal(plan.addresses.treasuryJettonWallet.raw, mw);
  assert.equal(plan.addresses.controllerJettonWallet.raw, cw);
});

test('operation bodies have exact opcodes, bit layouts and attach budgets', async () => {
  const mint = buildMintOnceBody({
    recipient: roles.roles.treasury,
    queryId: V175_FIXED_MAINNET.mintQueryId,
  });
  assert.equal(mint.bits, 504);
  assert.equal(mint.refs.length, 0);
  assert.equal(mint.readBits(0, 32), 0x15n);
  assert.equal(await mint.hashHex(),
    'c3b63f134f2ea18744f0d5eb33f8e8ee5070075af33dc0a92c0b2c801aea079b');

  const drop = buildDropMinterAdminBody();
  assert.equal(drop.bits, 96);
  assert.equal(drop.refs.length, 0);
  assert.equal(drop.readBits(0, 32), 0x7431f221n);
  assert.equal(await drop.hashHex(),
    'f8bd29fdb1fd5bf880d38fe4767aafe8e254498afcbb3efd3ef04dde6fd8c26f');

  const topUp = buildTopUpPoolBody();
  assert.equal(topUp.bits, 288);
  assert.equal(topUp.refs.length, 0);
  assert.equal(topUp.readBits(0, 32), 0x52540011n);
  assert.equal(await topUp.hashHex(),
    '647da917f5d86c265e92c85cd70bc7449a3eed7cae89e3d566deb5ca8c9fe961');

  const transfer = buildTopUpPoolTransferBody({
    transferRecipient: '0:d2d892fb513ccb1fb0c1716a0eba08d8f372004cfa106b77dc1adfb76be7dd88',
    sendExcessesTo: roles.roles.treasury,
    topUpBody: topUp,
  });
  assert.equal(transfer.bits, 736);
  assert.equal(transfer.refs.length, 1);
  assert.equal(transfer.readBits(0, 32), 0x0f8a7ea5n);
  assert.equal(await transfer.hashHex(),
    '7dcaf03787a661b3f09c383d312edd96f1e71d4b1009a7c2bf31d7f4a98769a8');

  const plan = await createV175DeploymentPlan();
  assert.equal(plan.operations.mintOnce.budget.minimumAttachedNano, '500000000');
  assert.equal(plan.operations.mintOnce.budget.recommendedAttachedNano, '500000000');
  assert.equal(plan.operations.dropMinterAdmin.budget.minimumAttachedNano, '50000000');
  assert.equal(plan.operations.topUpPool.delivery.budget.minimumAttachedNano, '400000000');
  assert.equal(plan.operations.topUpPool.delivery.budget.forwardTonAmountNano, '150000000');
  assert.equal(plan.operations.mintOnce.body.bits, 504);
  assert.equal(plan.operations.dropMinterAdmin.body.bits, 96);
  assert.equal(plan.operations.topUpPool.body.bits, 288);
  assert.equal(plan.operations.topUpPool.delivery.body.bits, 736);
});

test('role validation rejects wrong networks, duplicates, test-only addresses and stale instances', async () => {
  assert.equal(validateV175Roles(roles).ok, true);

  const cases = [
    (c) => { c.network = 'testnet'; },
    (c) => { c.protocolVersion = 'v17.4'; },
    (c) => { c.metadataUri = 'https://example.com/a9.json'; },
    (c) => { c.roles.treasury = c.roles.deployer; },
    (c) => { c.roles.keeper = c.roles.deployer; },
    (c) => { c.multisig.threshold = 1; },
    (c) => { c.multisig.signers[1] = c.multisig.signers[0]; },
    (c) => { c.roles.teamWallet = '0:' + 'f'.repeat(64); },
    (c) => {
      const parsed = parseTonAddress(c.roles.teamWallet);
      c.roles.teamWallet = formatTonAddress(0, parsed.hash, { testOnly: true });
    },
  ];
  for (const mutate of cases) {
    const copy = structuredClone(roles);
    mutate(copy);
    assert.equal(validateV175Roles(copy).ok, false);
  }

  const inputs = await loadV175DeploymentInputs();
  const stale = structuredClone(inputs.rolesConfig);
  stale.contractInstances.jettonMaster = 'EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv';
  await assert.rejects(
    buildV175DeploymentPlan({
      rolesConfig: stale,
      rolesSha256: inputs.rolesSha256,
      artifacts: inputs.artifacts,
    }),
    /does not match|INVALID_ROLES|OLD_OR_MISMATCHED/,
  );
});

test('CLI is dry-run by default, writes optional output, and forbids execution flags', async () => {
  const ok = spawnSync(process.execPath, [CLI], { cwd: REPO, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const plan = JSON.parse(ok.stdout);
  assert.equal(plan.mode, 'UNSIGNED_PLAN_ONLY');
  assert.equal(plan.executionPolicy.signing, false);

  const dir = await mkdtemp(join(tmpdir(), 'a9-v175-plan-'));
  const out = join(dir, 'plan.json');
  const written = spawnSync(process.execPath, [CLI, '--out', out], { cwd: REPO, encoding: 'utf8' });
  assert.equal(written.status, 0, written.stderr);
  assert.equal(await readFile(out, 'utf8'), written.stdout);

  for (const flag of ['--execute', '--sign', '--broadcast', '--send']) {
    const denied = spawnSync(process.execPath, [CLI, flag], { cwd: REPO, encoding: 'utf8' });
    assert.equal(denied.status, 2, `${flag} must be rejected`);
    assert.match(denied.stderr, /forbidden|unsigned offline plan/);
  }
});
