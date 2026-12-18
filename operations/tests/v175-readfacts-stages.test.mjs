import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildV175DeploymentPlan } from '../lib/v175-deployment.mjs';
import { loadV175DeploymentInputs } from '../lib/v175-deployment-files.mjs';
import {
  readFacts,
  evaluatePreconditions,
  evaluatePostconditions,
  completedSteps,
} from '../v175-mainnet-exec.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = JSON.parse(await readFile(join(REPO, 'operations/tests/fixtures/v175-testnet-stage-stacks.json'), 'utf8'));
const inputs = await loadV175DeploymentInputs();
const rolesConfig = {
  schema: 'a9-mainnet-roles/1',
  network: 'mainnet',
  protocolVersion: 'v17.5',
  source: 'testnet-live-stack-fixture',
  metadataUri: 'https://app.a9.lat/a9.json',
  roles: FIXTURE.testnetRoles,
  multisig: FIXTURE.multisig,
  contractInstances: { jettonMaster: null, roundController: null, stakeTicket: null },
};
const plan = await buildV175DeploymentPlan({ rolesConfig, rolesSha256: 'a'.repeat(64), artifacts: inputs.artifacts });

const STAGE_KEYS = ['', 'afterDeploy', 'afterMint', 'afterRenounce', 'afterControllerDeploy', 'afterFunding'];
const failed = (checks) => checks.filter((c) => !c.ok).map((c) => `${c.name}`);

/** A minimal chain adapter backed ONLY by the independent stack fixture. */
function fixtureChain(stage, { failMasterGetter = false, wrongTotalSupplyGetter = false } = {}) {
  const key = STAGE_KEYS[stage];
  const S = key ? FIXTURE.stages[key] : {};
  const codeFor = (addr) => {
    if (addr === plan.addresses.jettonMaster.raw) return plan.code.JettonMaster.codeHash;
    if (addr === plan.addresses.roundController.raw) return plan.code.RoundController.codeHash;
    if (addr === plan.addresses.treasuryJettonWallet.raw || addr === plan.addresses.controllerJettonWallet.raw) return plan.code.JettonWallet.codeHash;
    return null;
  };
  const active = (addr) => {
    if (addr === plan.addresses.jettonMaster.raw) return stage >= 1;
    if (addr === plan.addresses.treasuryJettonWallet.raw) return stage >= 2;
    if (addr === plan.addresses.roundController.raw) return stage >= 4;
    if (addr === plan.addresses.controllerJettonWallet.raw) return stage >= 5;
    if (addr === plan.roles.deployer) return stage >= 1;
    if (addr === plan.roles.treasury) return stage >= 2;
    return false;
  };
  return {
    async globalId() { return -239; },
    async headSeqno() { return 112641914; },
    async account(addr) {
      return {
        state: active(addr) ? 'active' : 'uninitialized',
        balanceNano: addr === plan.roles.deployer ? '2200000000' : addr === plan.roles.treasury ? '1100000000' : '1000000000',
        codeCellHash: active(addr) ? codeFor(addr) : null,
      };
    },
    async walletSeqno(addr) {
      if (addr === plan.roles.deployer) return stage >= 4 ? 2 : stage >= 1 ? 1 : 0;
      if (addr === plan.roles.treasury) return stage >= 5 ? 3 : stage >= 3 ? 2 : stage >= 2 ? 1 : 0;
      return null;
    },
    async runGet(addr, method) {
      if (addr === plan.addresses.jettonMaster.raw) {
        if (method === 'get_jetton_data') {
          if (failMasterGetter) throw new Error('simulated RPC getter failure');
          return S.master_get_jetton_data;
        }
        if (method === 'get_total_supply') {
          if (wrongTotalSupplyGetter) return [['num', '0x1']];
          return S.master_get_total_supply;
        }
        throw new Error(`unexpected master getter ${method}`);
      }
      if (addr === plan.addresses.treasuryJettonWallet.raw && method === 'get_wallet_data') return S.treasuryWallet_get_wallet_data;
      if (addr === plan.addresses.controllerJettonWallet.raw && method === 'get_wallet_data') return S.controllerWallet_get_wallet_data;
      if (addr === plan.addresses.roundController.raw) {
        const map = {
          get_governance_config: 'controller_get_governance_config',
          get_protocol_state: 'controller_get_protocol_state',
          get_pool_schedule: 'controller_get_pool_schedule',
          get_jetton_wallet_address: 'controller_get_jetton_wallet_address',
          get_pending_role_update: 'controller_get_pending_role_update',
        };
        if (map[method] && S[map[method]]) return S[map[method]];
        throw new Error(`unexpected controller getter ${method}`);
      }
      throw new Error(`unexpected getter ${method} on ${addr}`);
    },
  };
}

test('fixture plan derives the actual captured testnet chain addresses', () => {
  assert.equal(plan.addresses.jettonMaster.raw, '0:da0454c395cd691204bfd27ed5c98c4dcbae9f88d2a43903cd515bca12b95438');
  assert.equal(plan.addresses.roundController.raw, '0:93840c19fd864417fa9d1cfe63ec558537ee484a9bcdb8e44d1f4af42899cf50');
  assert.equal(plan.addresses.treasuryJettonWallet.raw, '0:21d9ac39376ad60066af46aeb2286c1d72fbefa8476cb1fb4a16e03f3c9aea15');
  assert.equal(plan.addresses.controllerJettonWallet.raw, '0:9384ee989a192a78e98ce5e88331654d593fcd65fddad42caabc6358d21d544b');
  assert.equal(plan.steps[1].expected.jettonMaster.mintable, false, 'plan must expect mintable=false after mint (getter semantics)');
});

test('real readFacts path drives pre/post conditions across all five stages from independent TVM/RPC stacks', async () => {
  // Stage 0: nothing deployed.
  const f0 = await readFacts(fixtureChain(0), plan);
  assert.equal(f0.master.state, 'uninitialized');
  assert.deepEqual(failed(evaluatePreconditions(plan, plan.steps[0], f0)), []);
  assert.deepEqual(completedSteps(plan, f0), []);

  // Stage 1: JettonMaster deployed, not minted (totalSupply 0, mintable true, admin treasury).
  const f1 = await readFacts(fixtureChain(1), plan);
  assert.equal(f1.master.state, 'active');
  assert.equal(f1.master.totalSupplyRaw, '0');
  assert.equal(f1.master.mintable, true);
  assert.equal(f1.master.adminAddress, plan.roles.treasury);
  assert.equal(f1.master.adminRenounced, false);
  assert.equal(f1.master.metadataCellHash, plan.steps[0].expected.jettonMaster.metadataCellHash);
  assert.equal(f1.master.jettonWalletCodeHash, plan.code.JettonWallet.codeHash.toLowerCase());
  assert.deepEqual(failed(evaluatePostconditions(plan, plan.steps[0], f1)), []);
  assert.deepEqual(failed(evaluatePreconditions(plan, plan.steps[1], f1)), [], 'step 2 must be preparable after deploy');

  // Stage 2: minted, NOT renounced. totalSupply==10B makes getter mintable=false; admin is still treasury.
  const f2 = await readFacts(fixtureChain(2), plan);
  assert.equal(f2.master.totalSupplyRaw, '10000000000000000000');
  assert.equal(f2.master.totalSupplyGetterRaw, '10000000000000000000');
  assert.equal(f2.master.mintable, false, 'getter flag after mint is false (totalSupply != 0)');
  assert.equal(f2.master.adminAddress, plan.roles.treasury);
  assert.equal(f2.master.adminRenounced, false);
  assert.equal(f2.treasuryWallet.state, 'active');
  assert.equal(f2.treasuryWallet.balanceRaw, '10000000000000000000');
  assert.equal(f2.treasuryWallet.ownerAddress, plan.roles.treasury);
  assert.equal(f2.treasuryWallet.minterAddress, plan.addresses.jettonMaster.raw);
  assert.equal(f2.treasuryWallet.jettonWalletCodeHash, plan.code.JettonWallet.codeHash.toLowerCase());
  assert.deepEqual(failed(evaluatePostconditions(plan, plan.steps[1], f2)), [], 'minted-not-renounced postcondition must pass with mintable=false');
  assert.deepEqual(failed(evaluatePreconditions(plan, plan.steps[2], f2)), [], 'drop must be allowed after full treasury receipt');
  assert.deepEqual(completedSteps(plan, f2), [1, 2]);

  // Stage 3: permanently renounced (admin null / adminRenounced true / mintable false / supply 10B).
  const f3 = await readFacts(fixtureChain(3), plan);
  assert.equal(f3.master.adminAddress, null);
  assert.equal(f3.master.adminRenounced, true);
  assert.equal(f3.master.mintable, false);
  assert.equal(f3.master.totalSupplyRaw, '10000000000000000000');
  assert.deepEqual(failed(evaluatePostconditions(plan, plan.steps[2], f3)), []);
  assert.deepEqual(failed(evaluatePreconditions(plan, plan.steps[3], f3)), [], 'controller deployment must be allowed only after renounce');
  assert.deepEqual(completedSteps(plan, f3), [1, 2, 3]);

  // Stage 4: controller deployed, pools still empty; governance read through v2 stacks.
  const f4 = await readFacts(fixtureChain(4), plan);
  assert.equal(f4.controller.state, 'active');
  assert.equal(f4.controller.readError, undefined);
  assert.equal(f4.controller.governance.keeper, plan.roles.keeper);
  assert.equal(f4.controller.governance.treasury, plan.roles.treasury);
  assert.equal(String(f4.controller.protocolState.poolRemainingRaw), '0');
  assert.equal(f4.controller.jettonWalletAddress, plan.addresses.controllerJettonWallet.raw);
  assert.equal(f4.controller.pendingRoleUpdate, null);
  assert.deepEqual(failed(evaluatePostconditions(plan, plan.steps[3], f4)), []);
  assert.deepEqual(failed(evaluatePreconditions(plan, plan.steps[4], f4)), [], 'top-up must be allowed after controller deployment');
  assert.deepEqual(completedSteps(plan, f4), [1, 2, 3, 4]);

  // Stage 5: funded 82亿 A9 (70亿 reward + 12亿 team); treasury wallet remainder 18亿.
  const f5 = await readFacts(fixtureChain(5), plan);
  assert.equal(f5.controllerWallet.balanceRaw, '8200000000000000000');
  assert.equal(f5.treasuryWallet.balanceRaw, '1800000000000000000');
  assert.equal(String(f5.controller.protocolState.poolRemainingRaw), '7000000000000000000');
  assert.equal(String(f5.controller.protocolState.teamPoolRemainingRaw), '1200000000000000000');
  assert.deepEqual(failed(evaluatePostconditions(plan, plan.steps[4], f5)), []);
  assert.deepEqual(completedSteps(plan, f5), [1, 2, 3, 4, 5]);
});

test('a getter read failure is explicit (readError) and never treated as a safe state', async () => {
  const f = await readFacts(fixtureChain(2, { failMasterGetter: true }), plan);
  assert.equal(f.master.state, 'active');
  assert.match(f.master.readError || '', /get_jetton_data: simulated RPC getter failure/);
  assert.equal(f.master.totalSupplyRaw, undefined);
  assert.equal('adminAddress' in f.master, false);
  const pre = evaluatePreconditions(plan, plan.steps[1], f);
  assert.ok(failed(pre).includes('jettonMaster.gettersReadable'), `expected gettersReadable failure: ${JSON.stringify(failed(pre))}`);
  assert.ok(failed(pre).includes('jettonMaster.notMinted'));
  assert.equal(pre.every((c) => c.ok), false);
  const post = evaluatePostconditions(plan, plan.steps[1], f);
  assert.equal(post.every((c) => c.ok), false);
});

test('cross-check getter mismatch (get_total_supply vs get_jetton_data) is rejected', async () => {
  const f = await readFacts(fixtureChain(2, { wrongTotalSupplyGetter: true }), plan);
  assert.match(f.master.readError || '', /differs from get_jetton_data\.totalSupply/);
  assert.equal(f.master.totalSupplyGetterRaw, '1');
  const pre = evaluatePreconditions(plan, plan.steps[1], f);
  assert.ok(failed(pre).includes('jettonMaster.gettersReadable'));
});

test('old bug regression: generic decoder now decodes get_jetton_data instead of swallowing an unknown-getter error', async () => {
  const { decodeGetterResult } = await import('../../backend/src/v175/read-model.mjs');
  const stack = FIXTURE.stages.afterMint.master_get_jetton_data;
  const d = decodeGetterResult('get_jetton_data', stack);
  assert.equal(d.totalSupplyRaw, '10000000000000000000');
  assert.equal(d.mintable, false);
  assert.equal(d.adminAddress, plan.roles.treasury);
  assert.equal(d.adminRenounced, false);
  assert.equal(await d.jettonContent.hashHex(), '6f8d03a147be7c909c1e8c92210bc507aee7c3e58ffa9d307fc74d357cbc07df');
  assert.equal(await d.jettonWalletCode.hashHex(), '13b0a5e30d8c2cd3a21f1814f587614e95719e6478213d2a39c3ce95878abdda');
  // The old P0-01 path called decodeGetterResult('get_jetton_data') under getterOrNull and swallowed.
  // After the fix this same call must succeed (not throw) and must not report a "null" admin.
  assert.equal('error' in d, false);
});
