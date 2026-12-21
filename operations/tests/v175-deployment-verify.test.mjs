import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cellFromBits, serializeBoc } from '../../backend/src/ton-cell.mjs';
import { encodeAddressBits } from '../../backend/src/v175/codec.mjs';
import { V175_CODE } from '../../backend/src/v175/constants.mjs';
import { pinnedWalletAddress } from '../../backend/src/v175/address.mjs';
import { createV175DeploymentPlan } from '../lib/v175-deployment-files.mjs';
import {
  V175_MAINNET_METADATA_URI,
  buildOnchainMetadataCell,
} from '../lib/v175-deployment.mjs';
import {
  serializeV175VerificationReport,
  verifyV175Deployment,
} from '../verify-v175-deployment.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const synth = tag => '0:' + createHash('sha256').update(`a9-v175-${tag}`).digest('hex');
const num = value => ['num', String(value)];
const addressStack = async address => ['slice', {
  bytes: await serializeBoc(cellFromBits(encodeAddressBits(address))),
}];

const REHEARSAL_BUNDLE = await createV175DeploymentPlan();
const ROLES = REHEARSAL_BUNDLE.roles;
const MASTER = REHEARSAL_BUNDLE.contracts.jettonMaster.address.raw;
const CONTROLLER = REHEARSAL_BUNDLE.contracts.roundController.address.raw;

function resealPlanHash(bundle) {
  delete bundle.planHash;
  bundle.planHash = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
  return bundle;
}

test('Acton replays v17.5 deployment, mint, renounce and OP_TOP_UP_POOL in an isolated TVM', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-v175-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'v17.5');
  await cp(join(REPO, 'contracts/v17.5'), project, { recursive: true });
  await rm(join(project, 'gen'), { recursive: true, force: true });
  const build = spawnSync('acton', ['build'], {
    cwd: project,
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
  const run = spawnSync('acton', ['script', 'scripts/deployment-replay-v175.tolk', '--color', 'never'], {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, A9_NETWORK: 'offline' },
    timeout: 120_000,
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const values = Object.fromEntries(run.stdout.split('\n')
    .filter(line => line.startsWith('A9_V175_REPLAY_'))
    .map(line => {
      const split = line.indexOf('=');
      return [line.slice(0, split), line.slice(split + 1).trim().split(' ')[0]];
    }));
  assert.equal(values.A9_V175_REPLAY_OK, '1');
  assert.equal(values.A9_V175_REPLAY_NETWORK, 'emulator');
  assert.equal(values.A9_V175_REPLAY_TOTAL_SUPPLY_RAW, '10000000000000000000');
  assert.equal(values.A9_V175_REPLAY_REWARD_POOL_RAW, '7000000000000000000');
  assert.equal(values.A9_V175_REPLAY_TEAM_POOL_RAW, '1200000000000000000');
  assert.equal(values.A9_V175_REPLAY_TREASURY_BALANCE_RAW, '1800000000000000000');
  assert.equal(values.A9_V175_REPLAY_CONTROLLER_BALANCE_RAW, '8200000000000000000');
  assert.equal(values.A9_V175_REPLAY_JETTON_MASTER_CODE_HASH, '0x' + V175_CODE.jettonMaster);
  assert.equal(values.A9_V175_REPLAY_JETTON_WALLET_CODE_HASH, '0x' + V175_CODE.jettonWallet);
  assert.equal(values.A9_V175_REPLAY_ROUND_CONTROLLER_CODE_HASH, '0x' + V175_CODE.roundController);
  assert.equal(values.A9_V175_REPLAY_STAKE_TICKET_CODE_HASH, '0x' + V175_CODE.stakeTicket);
  assert.notEqual(values.A9_V175_REPLAY_JETTON_MASTER, values.A9_V175_REPLAY_ROUND_CONTROLLER);
  assert.equal(values.A9_V175_REPLAY_KEEPER, values.A9_V175_REPLAY_MULTISIG);
  assert.equal(values.A9_V175_REPLAY_ROUND_OPENER, values.A9_V175_REPLAY_MULTISIG);
  const roleWallets = [
    'DEPLOYER_JETTON_WALLET', 'MULTISIG_JETTON_WALLET', 'TREASURY_JETTON_WALLET',
    'TEAM_JETTON_WALLET', 'PRESALE_JETTON_WALLET', 'CONTROLLER_JETTON_WALLET',
  ].map(key => values[`A9_V175_REPLAY_${key}`]);
  assert.ok(roleWallets.every(Boolean));
  assert.equal(new Set(roleWallets).size, roleWallets.length);
});

test('deployment verifier is offline by default and CLI accepts a compatible unsigned bundle', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-v175-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundlePath = join(dir, 'bundle.json');
  await writeFile(bundlePath, JSON.stringify(REHEARSAL_BUNDLE, null, 2));
  let networkCalls = 0;
  const forbiddenClient = new Proxy({}, {
    get() {
      networkCalls += 1;
      return () => assert.fail('offline verification must not call TonCenter');
    },
  });
  const report = await verifyV175Deployment({
    bundlePath,
    rpc: false,
    tonCenter: forbiddenClient,
    chainReader: forbiddenClient,
  });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.mode, 'offline');
  assert.equal(networkCalls, 0);
  assert.equal(report.summary.contracts.jettonMaster, MASTER);
  assert.equal(report.summary.roles.multisig, ROLES.multisig);

  const cli = spawnSync(process.execPath, [
    'operations/verify-v175-deployment.mjs', '--bundle', bundlePath, '--json',
  ], { cwd: REPO, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.mode, 'offline');
  assert.ok(parsed.checks.some(check => check.name === 'offline.noNetwork'));
});

test('verification report serialization preserves bigint evidence as decimal strings', () => {
  const parsed = JSON.parse(serializeV175VerificationReport({
    ok: true,
    checks: [{ name: 'bigint', balanceRaw: 12345678901234567890n }],
  }));
  assert.equal(parsed.checks[0].balanceRaw, '12345678901234567890');
});

test('offline verifier rejects signed material, duplicate roles and malformed v17.5 expectations', async () => {
  const signed = structuredClone(REHEARSAL_BUNDLE);
  signed.transactions = [{ signature: 'not-allowed' }];
  let result = await verifyV175Deployment({ bundle: signed });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'SIGNED_BUNDLE_REJECTED'));

  const duplicate = structuredClone(REHEARSAL_BUNDLE);
  duplicate.roles.treasury = duplicate.roles.multisig;
  result = await verifyV175Deployment({ bundle: duplicate });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'ROLE_ADDRESS_DUPLICATE'));

  const badPool = structuredClone(REHEARSAL_BUNDLE);
  badPool.funding = { rewardPoolRaw: '6999999999999999999' };
  result = await verifyV175Deployment({ bundle: badPool });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'INVALID_REWARD_POOL_EXPECTATION'));
});

test('offline verifier rejects tampered code, contract cells, operations, parameters and metadata even after resealing planHash', async () => {
  const cases = [
    ['BUNDLE_PLAN_SCHEMA_MISMATCH', bundle => {
      bundle.inputs.metadataUri = 'https://example.invalid/a9.json';
    }],
    ['BUNDLE_CODE_ARTIFACT_MISMATCH', bundle => {
      bundle.code.JettonWallet.codeBoc64 = bundle.code.JettonMaster.codeBoc64;
    }],
    ['BUNDLE_CONTRACT_CELL_MISMATCH', bundle => {
      bundle.contracts.roundController.data.boc64 = bundle.contracts.jettonMaster.data.boc64;
    }],
    ['BUNDLE_OPERATION_BODY_MISMATCH', bundle => {
      bundle.operations.mintOnce.body.boc64 = bundle.operations.dropMinterAdmin.body.boc64;
    }],
    ['BUNDLE_PARAMETER_MISMATCH', bundle => {
      bundle.parameters.economics.rewardPoolRaw = '1';
    }],
    ['BUNDLE_STEPS_MISMATCH', bundle => {
      bundle.steps[0].attachNano = '1';
    }],
    ['BUNDLE_STEPS_MISMATCH', bundle => {
      bundle.steps[3].body.boc64 = bundle.steps[1].body.boc64;
    }],
    ['BUNDLE_STEPS_MISMATCH', bundle => {
      bundle.steps[4].expected.roundController.poolRemainingRaw = '1';
    }],
    ['BUNDLE_EXECUTION_PARAMETERS_MISMATCH', bundle => {
      bundle.parameters.execution.perSendBalanceReserveNano = '0';
    }],
    ['BUNDLE_EXECUTION_BUDGET_MISMATCH', bundle => {
      bundle.budget.deployment.netCostNano = '1';
    }],
    ['BUNDLE_PLAN_SCHEMA_MISMATCH', bundle => {
      bundle.schema = 'a9-v175-deployment-plan/1'; // legacy v1 is only accepted for testnet evidence
    }],
  ];
  for (const [expectedCode, mutate] of cases) {
    const bundle = structuredClone(REHEARSAL_BUNDLE);
    mutate(bundle);
    resealPlanHash(bundle);
    const result = await verifyV175Deployment({ bundle });
    assert.equal(result.ok, false, expectedCode);
    assert.ok(result.errors.some(error => error.code === expectedCode), `${expectedCode}: ${JSON.stringify(result.errors)}`);
  }
});

async function rpcFixture() {
  const artifact = async name => JSON.parse(
    await readFile(join(REPO, 'contracts/v17.5/build', `${name}.json`), 'utf8'),
  ).code_boc64;
  const [masterCode, controllerCode, walletCode] = await Promise.all([
    artifact('JettonMaster'), artifact('RoundController'), artifact('JettonWallet'),
  ]);
  const owners = new Map(Object.entries(ROLES).map(([name, address]) => [name, address]));
  owners.set('roundController', CONTROLLER);
  const walletByOwner = new Map();
  const walletData = new Map();
  for (const [label, owner] of owners) {
    const address = await pinnedWalletAddress({ owner, jettonMaster: MASTER });
    walletByOwner.set(JSON.stringify(await addressStack(owner)), address);
    const balance = label === 'treasury'
      ? '1800000000000000000' : label === 'roundController' ? '8200000000000000000' : '0';
    walletData.set(address, { owner, balance });
  }
  const methods = {
    get_total_supply: async () => [num('10000000000000000000')],
    get_governance_config: async () => [
      await addressStack(ROLES.keeper),
      await addressStack(ROLES.roundOpener),
      await addressStack(ROLES.teamWallet),
      await addressStack(ROLES.treasury),
      num(172800),
      num(604800),
    ],
  };
  const snapshot = {
    protocolVersion: 'v17.5',
    serviceVersion: '17.5.0',
    codeHash: V175_CODE.roundController,
    codeVerified: true,
    protocolState: {
      currentRoundId: 0, successCount: 0, poolRemainingRaw: '7000000000000000000', carryRaw: '0',
      teamPoolRemainingRaw: '1200000000000000000', teamCarryRaw: '0', lastSuccessAt: 0, endAt: 0,
      pendingTeamReleaseRaw: '0', pendingBurnRaw: '0',
    },
    poolSchedule: {
      scheduledRounds: 2435, scheduledSettled: 0, remainingSlots: 2435, roundActive: false, carryOnly: false,
    },
    rewardPoolBudget: {
      rewardFundedRaw: '7000000000000000000', teamFundedRaw: '1200000000000000000',
      baseRaw: '2874743326488706', teamBaseRaw: '492813141683778', budgetCarryRaw: '0',
    },
    controllerStorage: {
      protocolVersion: 'v17.5',
      keeper: ROLES.keeper,
      roundOpener: ROLES.roundOpener,
      jettonMaster: MASTER,
      treasury: ROLES.treasury,
      economics: { teamWallet: ROLES.teamWallet, p0UsdE8: 116000n, minStakeRaw: 100000000000n },
      timing: {
        stakeDurationSeconds: 86400, earlyWindowSeconds: 21600, observationSeconds: 43200,
        candleCount: 12, minQualifiedCandles: 8, abortTimeoutSeconds: 604800,
        vestingSeconds: 1209600, roleTimelockSeconds: 172800,
      },
      auxFlags: {
        nextPayoutId: 0,
        pendingRoleUpdate: false,
        inFlightPayouts: false,
        failedPayouts: false,
        pendingTicketConfirms: false,
        pendingDepositRecords: false,
      },
    },
  };
  const calls = [];
  const tonCenter = {
    async fetchWalletAccountState(address) {
      calls.push(['account', address]);
      if (address === MASTER) return { state: 'active', codeBoc: masterCode };
      if (address === CONTROLLER) return { state: 'active', codeBoc: controllerCode };
      return { state: 'active', codeBoc: walletCode };
    },
    async fetchJettonMasterState() {
      calls.push(['masterState']);
      return {
        totalSupplyRaw: '10000000000000000000',
        mintable: false,
        adminAddress: null,
        adminRenounced: true,
      };
    },
    async runGetMethod(address, method, args = []) {
      calls.push([method, address]);
      if (address === MASTER && method === 'get_wallet_address') {
        const wallet = walletByOwner.get(JSON.stringify(args[0]));
        assert.ok(wallet, 'wallet owner argument is known');
        return [await addressStack(wallet)];
      }
      if (address === MASTER && methods[method]) return methods[method]();
      if (address === CONTROLLER && methods[method]) return methods[method]();
      if (address === MASTER && method === 'get_jetton_data') {
        return [
          num('10000000000000000000'),
          num('0'),
          ['null'],
          ['cell', { bytes: await serializeBoc(buildOnchainMetadataCell(V175_MAINNET_METADATA_URI)) }],
          ['cell', { bytes: walletCode }],
        ];
      }
      if (address === CONTROLLER && method === 'get_pending_role_update') return [['null']];
      if (method === 'get_wallet_data') {
        const data = walletData.get(address);
        assert.ok(data, `wallet data exists for ${address}`);
        return [
          num(data.balance),
          await addressStack(data.owner),
          await addressStack(MASTER),
          ['cell', { bytes: walletCode }],
        ];
      }
      assert.fail(`unexpected getter ${method} on ${address}`);
    },
  };
  return {
    calls,
    snapshot,
    tonCenter,
    chainReader: { readProtocolAndPool: async () => snapshot },
  };
}

test('--rpc path verifies code, getters, roles, treasury, wallets, supply and pools', async () => {
  const fixture = await rpcFixture();
  const report = await verifyV175Deployment({
    bundle: REHEARSAL_BUNDLE,
    rpc: true,
    tonCenter: fixture.tonCenter,
    chainReader: fixture.chainReader,
  });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.mode, 'rpc');
  for (const name of [
    'jettonMaster.code', 'jettonMaster.state', 'jettonMaster.totalSupplyGetter',
    'jettonMaster.metadataAndWalletCode',
    'roundController.code', 'roundController.snapshotIdentity', 'roundController.storageConfig',
    'roundController.economicsTiming', 'roundController.pools', 'roundController.governanceGetter',
    'roundController.pristineAux', 'jettonWallets.initialDistribution',
  ]) {
    assert.ok(report.checks.some(check => check.name === name && check.ok), `missing passing ${name}`);
  }
  assert.ok(fixture.calls.some(([name]) => name === 'get_governance_config'));
  assert.ok(fixture.calls.some(([name]) => name === 'get_wallet_data'));
  assert.ok(fixture.calls.some(([name]) => name === 'get_jetton_data'));
  assert.ok(fixture.calls.some(([name]) => name === 'get_pending_role_update'));
});

test('--rpc verifier fails closed on controller config, metadata, pending aux and wallet-balance drift', async () => {
  const configDrift = await rpcFixture();
  configDrift.snapshot.controllerStorage.economics.teamWallet = synth('wrong-team');
  let report = await verifyV175Deployment({
    bundle: REHEARSAL_BUNDLE,
    rpc: true,
    tonCenter: configDrift.tonCenter,
    chainReader: configDrift.chainReader,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some(error => error.code === 'CONTROLLER_CONFIG_MISMATCH'));

  const balanceDrift = await rpcFixture();
  const original = balanceDrift.tonCenter.runGetMethod.bind(balanceDrift.tonCenter);
  balanceDrift.tonCenter.runGetMethod = async (address, method, args = []) => {
    const stack = await original(address, method, args);
    if (method === 'get_wallet_data' && stack[0][1] === '1800000000000000000') {
      return [[stack[0][0], '1800000000000000001'], ...stack.slice(1)];
    }
    return stack;
  };
  report = await verifyV175Deployment({
    bundle: REHEARSAL_BUNDLE,
    rpc: true,
    tonCenter: balanceDrift.tonCenter,
    chainReader: balanceDrift.chainReader,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some(error => error.code === 'JETTON_BALANCE_MISMATCH'));

  const metadataDrift = await rpcFixture();
  const originalData = metadataDrift.tonCenter.runGetMethod.bind(metadataDrift.tonCenter);
  metadataDrift.tonCenter.runGetMethod = async (address, method, args = []) => {
    const stack = await originalData(address, method, args);
    if (address === MASTER && method === 'get_jetton_data') {
      return [
        ...stack.slice(0, 3),
        ['cell', { bytes: await serializeBoc(buildOnchainMetadataCell('https://evil.example/a9.json')) }],
        stack[4],
      ];
    }
    return stack;
  };
  report = await verifyV175Deployment({
    bundle: REHEARSAL_BUNDLE,
    rpc: true,
    tonCenter: metadataDrift.tonCenter,
    chainReader: metadataDrift.chainReader,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some(error => error.code === 'JETTON_MASTER_CONTENT_MISMATCH'));

  const auxDrift = await rpcFixture();
  auxDrift.snapshot.controllerStorage.auxFlags.pendingRoleUpdate = true;
  report = await verifyV175Deployment({
    bundle: REHEARSAL_BUNDLE,
    rpc: true,
    tonCenter: auxDrift.tonCenter,
    chainReader: auxDrift.chainReader,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some(error => error.code === 'CONTROLLER_AUX_NOT_PRISTINE'));
});
