import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatTonAddress } from '../../backend/src/ton-address.mjs';
import {
  BOOTSTRAP_MIGRATION,
  LEGACY_CONTRACT_ADDRESSES,
  PENDING_CONTRACT_PLACEHOLDERS,
  PRODUCTION_NAMES,
  REQUIRED_CLOSED_GATES,
  buildProductionDraft,
  migrationErrors,
  validateRolesConfig,
} from '../lib/production-env.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const D1_ID = '12345678-1234-4234-8234-123456789abc';
const templateText = await readFile(resolve(REPO, 'backend/wrangler.toml'), 'utf8');
const rolesConfig = JSON.parse(await readFile(resolve(REPO, 'operations/config/mainnet.roles.v175.json'), 'utf8'));
const migrationSql = [
  await readFile(resolve(REPO, 'backend/db/baseline.sql'), 'utf8'),
  await readFile(resolve(REPO, 'backend/db/seed.sql'), 'utf8'),
].join('\n');

function syntheticAddress(label) {
  const hash = createHash('sha256').update(`a9-v175-prod:${label}`).digest();
  return formatTonAddress(0, hash, { bounceable: true, testOnly: false });
}

const JETTON = syntheticAddress('jetton-master');
const CONTROLLER = syntheticAddress('round-controller');

function varsBlock(toml) {
  const lines = toml.split('\n');
  const start = lines.findIndex(line => line.trim() === '[env.production.vars]');
  assert.ok(start >= 0);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) { end = i; break; }
  }
  const values = {};
  for (const line of lines.slice(start + 1, end)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*$/);
    if (match) {
      if (Object.hasOwn(values, match[1])) values[match[1]] = `${values[match[1]]}\n${match[2]}`;
      else values[match[1]] = match[2];
    }
  }
  return values;
}

test('production draft is byte-deterministic and uses the new isolated resource names', () => {
  const input = { templateText, rolesConfig, d1Id: D1_ID, jettonMaster: JETTON, roundController: CONTROLLER };
  const first = buildProductionDraft(input);
  const second = buildProductionDraft(input);
  assert.equal(first.ok, true, first.errors.join('; '));
  assert.equal(first.toml, second.toml);
  assert.equal(first.tomlSha256, second.tomlSha256);
  assert.deepEqual(first.names, {
    workerName: 'a9-v175-prod-api',
    d1Name: 'a9-v175-prod-ledger',
    pagesName: 'a9-v175-prod-web',
  });
  assert.match(first.toml, /^name = "a9-v175-prod-api"$/m);
  assert.match(first.toml, /^database_name = "a9-v175-prod-ledger"$/m);
  assert.match(first.toml, new RegExp(`^database_id = "${D1_ID}"$`, 'm'));
  assert.match(first.toml, /^migrations_dir = "db\/release"$/m);
  assert.match(first.toml, /^crons = \["\*\/1 \* \* \* \*"\]$/m);
  assert.doesNotMatch(first.toml, /a9mini-v15|a9-mini-app|a9-unconfigured|REPLACE_NEW_A9_D1/);
});

test('all payment and business gates are closed and the worker starts read-only', () => {
  const draft = buildProductionDraft({
    templateText, rolesConfig, d1Id: D1_ID, jettonMaster: JETTON, roundController: CONTROLLER,
  });
  assert.equal(draft.ok, true, draft.errors.join('; '));
  const vars = varsBlock(draft.toml);
  assert.equal(vars.A9_PUBLIC_READ_ONLY, '1');
  assert.equal(vars.A9_WEB_CHECKOUT_APPROVED, '0');
  assert.equal(vars.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED, '0');
  for (const gate of REQUIRED_CLOSED_GATES) assert.equal(vars[gate], '0', gate);
  assert.equal(vars.A9_PILOT_MODE, 'allowlist');
  assert.equal(vars.A9_PILOT_ALLOWLIST_WALLETS, '');
  assert.equal(vars.A9_REQUIRE_RUNNER_HEARTBEAT, '1');
  assert.deepEqual(draft.gates, Object.fromEntries(REQUIRED_CLOSED_GATES.map(key => [key, 0])));
});

test('domains, role addresses and contract bindings match the approved v17.5 role table', () => {
  const draft = buildProductionDraft({
    templateText, rolesConfig, d1Id: D1_ID, jettonMaster: JETTON, roundController: CONTROLLER,
  });
  assert.equal(draft.ok, true, draft.errors.join('; '));
  const vars = varsBlock(draft.toml);
  assert.equal(vars.A9_PUBLIC_ORIGIN, 'https://app.a9.lat');
  assert.equal(vars.A9_API_ORIGIN, 'https://api.a9.lat');
  assert.equal(vars.A9_TON_PROOF_DOMAINS, 'app.a9.lat,a9.lat,www.a9.lat');
  assert.equal(vars.A9_ALLOWED_ORIGINS, 'https://app.a9.lat,https://a9.lat,https://www.a9.lat');
  assert.equal(vars.A9_PRESALE_HOT_WALLET_ADDRESS, rolesConfig.roles.presaleHotWallet);
  assert.equal(vars.A9_TEAM_WALLET_ADDRESS, rolesConfig.roles.teamWallet);
  assert.equal(vars.A9_JETTON_MASTER_ADDRESS, JETTON);
  assert.equal(vars.A9_ROUND_CONTROLLER_ADDRESS, CONTROLLER);
  assert.equal(vars.A9_JETTON_MASTER_ADDRESS === vars.A9_ROUND_CONTROLLER_ADDRESS, false);
  assert.equal(validateRolesConfig(rolesConfig).length, 0);
});

test('legacy a9mini resource names and legacy contract addresses are rejected', () => {
  const valid = {
    templateText, rolesConfig, d1Id: D1_ID, jettonMaster: JETTON, roundController: CONTROLLER,
  };
  const badNames = [
    { workerName: 'a9mini-v15-worker-production' },
    { d1Name: 'a9-mini-ledger' },
    { pagesName: 'a9-mini-app' },
    { workerName: 'a9-official-web' },
    { workerName: 'a9-v175-prod-ledger' },
  ];
  for (const patch of badNames) {
    assert.equal(buildProductionDraft({ ...valid, ...patch }).ok, false, JSON.stringify(patch));
  }
  for (const legacy of LEGACY_CONTRACT_ADDRESSES) {
    const asJetton = buildProductionDraft({ ...valid, jettonMaster: legacy });
    assert.equal(asJetton.ok, false, legacy);
    assert.ok(asJetton.errors.some(error => /legacy|mainnet/i.test(error)), legacy);
  }
  const testnet = formatTonAddress(0, createHash('sha256').update('test-only').digest(), {
    bounceable: true, testOnly: true,
  });
  assert.equal(buildProductionDraft({ ...valid, roundController: testnet }).ok, false);
  assert.equal(buildProductionDraft({ ...valid, d1Id: '00000000-0000-0000-0000-000000000000' }).ok, false);
  assert.equal(buildProductionDraft({
    ...valid, jettonMaster: rolesConfig.roles.teamWallet,
  }).ok, false);
});

test('role validation rejects governance drift and signer mismatch', () => {
  const changedKeeper = structuredClone(rolesConfig);
  changedKeeper.roles.keeper = syntheticAddress('not-multisig');
  assert.ok(validateRolesConfig(changedKeeper).some(error => /same 2\/3 multisig/.test(error)));

  const changedSigner = structuredClone(rolesConfig);
  changedSigner.multisig.signers[2] = syntheticAddress('not-team');
  assert.ok(validateRolesConfig(changedSigner).some(error => /teamWallet must remain/.test(error)));

  const wrongDomain = structuredClone(rolesConfig);
  wrongDomain.metadataUri = 'https://example.invalid/a9.json';
  assert.ok(validateRolesConfig(wrongDomain).some(error => /metadataUri/.test(error)));
});

test('pending contracts produce a non-deployable draft and real contract addresses enable reviewed readiness', () => {
  const base = { templateText, rolesConfig, d1Id: D1_ID };
  const refused = buildProductionDraft(base);
  assert.equal(refused.ok, false);
  assert.ok(refused.errors.some(error => /--allow-pending-contracts/.test(error)));

  const pending = buildProductionDraft({ ...base, allowPendingContracts: true });
  assert.equal(pending.ok, true, pending.errors.join('; '));
  assert.equal(pending.draftOnly, true);
  assert.equal(pending.readyForReviewedDeploy, false);
  assert.equal(pending.templateHasReadOnly, true);
  assert.ok(pending.toml.includes(PENDING_CONTRACT_PLACEHOLDERS.jettonMaster));
  assert.ok(pending.toml.includes(PENDING_CONTRACT_PLACEHOLDERS.roundController));
  assert.ok(pending.warnings.some(warning => /preflight/.test(warning)));

  const complete = buildProductionDraft({
    templateText,
    rolesConfig,
    d1Id: D1_ID,
    jettonMaster: JETTON,
    roundController: CONTROLLER,
  });
  assert.equal(complete.ok, true, complete.errors.join('; '));
  assert.equal(complete.templateHasReadOnly, true);
  assert.equal(complete.draftOnly, false);
  assert.equal(complete.readyForReviewedDeploy, true);
  assert.equal(varsBlock(complete.toml).A9_PUBLIC_READ_ONLY, '1');
});

test('first migration digest is pinned and CLI emits only an offline draft to stdout', () => {
  assert.deepEqual(migrationErrors(migrationSql), []);
  assert.equal(
    createHash('sha256').update(migrationSql).digest('hex'),
    GOLD_BOOTSTRAP_SHA256,
  );
  assert.ok(migrationErrors(`${migrationSql}\n-- changed`).length > 0);

  const prepared = spawnSync(process.execPath, ['backend/db/init-local.mjs', '--prepare'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.equal(prepared.status, 0, prepared.stderr);
  const cli = (...args) => spawnSync(process.execPath, [
    'operations/lib/production-env.mjs', ...args,
  ], { cwd: REPO, encoding: 'utf8' });
  const ok = cli('--d1-id', D1_ID, '--allow-pending-contracts');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^name = "a9-v175-prod-api"$/m);
  assert.match(ok.stdout, /^A9_PUBLIC_READ_ONLY = "1"$/m);
  assert.match(ok.stdout, /REPLACE_AFTER_V175_JETTON_MASTER_DEPLOY/);
  assert.match(ok.stderr, /WARNING: pending-contract sentinels/);

  const rejected = cli(
    '--d1-id', D1_ID,
    '--jetton-master', LEGACY_CONTRACT_ADDRESSES[0],
    '--round-controller', CONTROLLER,
  );
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /forbidden legacy/);
});

const GOLD_BOOTSTRAP_SHA256 = 'b66a2d70f6beaccc4f5bb64a556c67c698bcb1ef384f05615fa49fdac705a586';
