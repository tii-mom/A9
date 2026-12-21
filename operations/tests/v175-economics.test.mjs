import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  V175_MAINNET_EXECUTION,
  V175_TESTNET_EXECUTION_EVIDENCE,
  computeExecutionBudget,
  groupRolesByAddress,
} from '../lib/v175-economics.mjs';
import { computeBudget } from '../launch-budget.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = JSON.parse(await readFile(join(REPO, 'operations/config/mainnet.example.json'), 'utf8'));

test('canonical execution params match the executed testnet evidence and are internally consistent', () => {
  assert.equal(V175_MAINNET_EXECUTION.network, 'mainnet');
  assert.equal(V175_MAINNET_EXECUTION.globalId, -239);
  assert.deepEqual(V175_MAINNET_EXECUTION.steps.map((s) => s.step), [1, 2, 3, 4, 5]);
  assert.deepEqual(V175_MAINNET_EXECUTION.steps.map((s) => s.id), [
    'deploy-jetton-master', 'mint-once', 'drop-minter-admin', 'deploy-round-controller', 'top-up-pool',
  ]);
  assert.equal(V175_MAINNET_EXECUTION.steps[0].attachNano, V175_TESTNET_EXECUTION_EVIDENCE.steps['deploy-jetton-master'].senderDebitNano.slice(0, 0) + '500000000');
  assert.equal(V175_MAINNET_EXECUTION.steps[1].attachNano, '500000000');
  assert.equal(V175_MAINNET_EXECUTION.steps[1].forwardNano, '250000000');
  assert.equal(V175_MAINNET_EXECUTION.steps[1].totalTonNano, '500000000');
  assert.equal(V175_MAINNET_EXECUTION.steps[2].attachNano, '50000000');
  assert.equal(V175_MAINNET_EXECUTION.steps[3].attachNano, '1500000000');
  assert.equal(V175_MAINNET_EXECUTION.steps[4].attachNano, '400000000');
  assert.equal(V175_MAINNET_EXECUTION.steps[4].forwardNano, '150000000');
  for (const step of V175_MAINNET_EXECUTION.steps) {
    assert.equal(BigInt(step.gateNano), BigInt(step.attachNano) + BigInt(V175_MAINNET_EXECUTION.perSendBalanceReserveNano));
    const ev = V175_TESTNET_EXECUTION_EVIDENCE.steps[step.id];
    assert.equal(BigInt(ev.netCostNano) > 0n, true, `${step.id} net cost must be positive`);
  }
  // step 5 net cost = debit - refunds measured in testnet
  assert.equal(
    BigInt(V175_TESTNET_EXECUTION_EVIDENCE.steps['top-up-pool'].senderDebitNano) - BigInt(V175_TESTNET_EXECUTION_EVIDENCE.steps['top-up-pool'].refundToTreasuryNano),
    BigInt(V175_TESTNET_EXECUTION_EVIDENCE.steps['top-up-pool'].netCostNano),
  );
  // retained + burned fees = gross sender debit (no double counting)
  const t = V175_TESTNET_EXECUTION_EVIDENCE.totals;
  assert.equal(BigInt(t.retainedNano) + BigInt(t.feesBurnedNano), BigInt(t.senderDebitNano));
  assert.equal(BigInt(t.netCostNano), BigInt(t.deployerDebitNano) + BigInt(t.treasuryNetCostNano));
});

test('deployment budget is reproducible from measured testnet transactions', () => {
  const b = computeExecutionBudget();
  assert.equal(b.senders.deployer.grossDebitNano, '2021579413');
  assert.equal(b.senders.deployer.minimumStartNano, '2121579413');
  assert.equal(b.senders.deployer.recommendedStartNano, '2200000000');
  assert.equal(b.senders.treasury.grossDebitNano, '951579548');
  assert.equal(b.senders.treasury.netCostNano, '555853923');
  assert.equal(b.senders.treasury.minimumStartNano, '1050979810');
  assert.equal(b.senders.treasury.recommendedStartNano, '1100000000');
  assert.equal(b.deployment.minimumStartTotalNano, '3172559223');
  assert.equal(b.deployment.recommendedStartTotalNano, '3300000000');
  assert.equal(b.deployment.netCostNano, '2577433336');
  assert.equal(b.deployment.feesBurnedNano, '28264052');
  assert.equal(b.deployment.retainedInNewAccountsNano, '2549169284');
  assert.equal(b.deployment.treasuryRefundNano, '395725625');
  // legacy/old recommendation was 1.2 deployer / 1.0 treasury; new budget must be higher and not silently reuse it
  assert.ok(BigInt(b.senders.deployer.minimumStartNano) > 1_200_000_000n);
  assert.ok(BigInt(b.senders.treasury.minimumStartNano) > 1_000_000_000n);
});

test('shared multisig/keeper/roundOpener address is counted once and live balances give net top-up', () => {
  const groups = groupRolesByAddress(EXAMPLE);
  const multisigGroup = groups.find((g) => g.raw === EXAMPLE.roles.multisig.address);
  assert.deepEqual([...multisigGroup.roles].sort(), ['keeper', 'multisig', 'roundOpener']);

  const balances = {
    generatedAt: '2026-12-18T00:00:00.000Z', globalId: -239, masterchainSeqno: 1,
    wallets: groups.map((g) => ({
      address: g.raw,
      state: g.roles.includes('multisig') ? 'active' : 'uninitialized',
      balanceNano: g.roles.includes('deployer') ? '0' : g.roles.includes('treasury') ? '500000000' : g.roles.includes('multisig') ? '999952066' : '0',
    })),
  };
  const b = computeBudget(EXAMPLE, { balances });
  const byRole = (role) => b.addressPlan.find((a) => a.roles.includes(role));
  assert.equal(byRole('deployer').shortfallNano, String(2_200_000_000n));
  assert.equal(byRole('treasury').shortfallNano, String(600_000_000n));
  assert.equal(byRole('multisig').shortfallNano, String(1_000_000_000n - 999_952_066n));
  assert.equal(byRole('presaleHotWallet').shortfallNano, '200000000');
  assert.equal(byRole('teamWallet').shortfallNano, '0');
  assert.equal(byRole('keeper'), byRole('multisig'));
  assert.equal(b.addressPlan.filter((a) => a.roles.includes('keeper')).length, 1);
  assert.equal(b.planRequirement.totalRecommendedGram, '4.5');
  assert.equal(b.totalsWithBalances.shortfallNano, String(2_200_000_000n + 600_000_000n + (1_000_000_000n - 999_952_066n) + 200_000_000n));
});

test('config role minima that disagree with the canonical budget are visibly flagged', () => {
  const stale = structuredClone(EXAMPLE);
  stale.roles.deployer.minTonGram = '1.2';
  const b = computeBudget(stale);
  const plan = b.addressPlan.find((a) => a.roles.includes('deployer'));
  assert.equal(plan.configMatchesBudget, false);
  assert.equal(plan.requiredStartNano, '2200000000');
});
