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
  EXPECTED_PRODUCTION_VARS,
  LEGACY_CONTRACT_ADDRESSES,
  PENDING_CONTRACT_PLACEHOLDERS,
  PRODUCTION_NAMES,
  RELEASE_MIGRATIONS,
  REQUIRED_CLOSED_GATES,
  buildProductionDraft,
  migrationErrors,
  validateRolesConfig,
} from '../lib/production-env.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const D1_ID = '12345678-1234-4234-8234-123456789abc';
const templateText = await readFile(resolve(REPO, 'backend/wrangler.toml'), 'utf8');
const rolesConfig = JSON.parse(await readFile(resolve(REPO, 'operations/config/mainnet.roles.v175.json'), 'utf8'));
// F-04：0001_a9_v175_bootstrap.sql 已在生产 D1 应用，必须保持原始哈希锁定不变；
// 新表/新列统一通过 db/release/0002..0004 增量迁移交付，不得改写 0001。
const migrationSql = await readFile(resolve(REPO, 'backend/db/release/0001_a9_v175_bootstrap.sql'), 'utf8');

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
  assert.equal(draft.stage, 'closed');
  assert.equal(draft.initialReadOnly, true);
  assert.equal(vars.A9_LAUNCH_STAGE, 'closed');
  assert.equal(vars.A9_LIVE_FUNDS_ENABLED, '0');
  assert.equal(vars.A9_BRONZE_LAUNCH_ONLY, '0');
  assert.equal(vars.A9_PUBLIC_READ_ONLY, '1');
  assert.equal(vars.A9_WEB_CHECKOUT_APPROVED, '0');
  assert.equal(vars.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED, '0');
  for (const gate of REQUIRED_CLOSED_GATES) assert.equal(vars[gate], '0', gate);
  assert.equal(vars.A9_PILOT_MODE, 'allowlist');
  assert.equal(vars.A9_PILOT_ALLOWLIST_WALLETS, '');
  assert.equal(vars.A9_REQUIRE_RUNNER_HEARTBEAT, '1');
  assert.deepEqual(draft.gates, Object.fromEntries(REQUIRED_CLOSED_GATES.map(key => [key, 0])));
});

const PILOT_ALLOWLIST = `${syntheticAddress('pilot-wallet-a')}, ${syntheticAddress('pilot-wallet-b')}`;
const DRAFT_BASE = { templateText, rolesConfig, d1Id: D1_ID, jettonMaster: JETTON, roundController: CONTROLLER };

test('D-01 default draft stays closed; public stage opens every reviewed gate and turns read-only off', () => {
  const defaults = buildProductionDraft(DRAFT_BASE);
  assert.equal(defaults.ok, true, defaults.errors.join('; '));
  const closedVars = varsBlock(defaults.toml);
  assert.equal(closedVars.A9_LAUNCH_STAGE, 'closed');
  assert.equal(closedVars.A9_LIVE_FUNDS_ENABLED, '0');
  assert.equal(closedVars.A9_PUBLIC_READ_ONLY, '1');
  assert.equal(closedVars.A9_PILOT_MODE, 'allowlist');
  assert.equal(closedVars.A9_PILOT_ALLOWLIST_WALLETS, '');
  assert.equal(closedVars.A9_BRONZE_LAUNCH_ONLY, '0');
  for (const gate of REQUIRED_CLOSED_GATES) assert.equal(closedVars[gate], '0', gate);

  const pub = buildProductionDraft({ ...DRAFT_BASE, stage: 'public' });
  assert.equal(pub.ok, true, pub.errors.join('; '));
  assert.equal(pub.stage, 'public');
  assert.equal(pub.initialReadOnly, false);
  assert.equal(pub.readyForReviewedDeploy, true);
  assert.deepEqual(pub.gates, Object.fromEntries(REQUIRED_CLOSED_GATES.map(key => [key, 1])));
  const vars = varsBlock(pub.toml);
  assert.equal(vars.A9_LAUNCH_STAGE, 'public');
  assert.equal(vars.A9_LIVE_FUNDS_ENABLED, '1');
  assert.equal(vars.A9_PUBLIC_READ_ONLY, '0');
  assert.equal(vars.A9_PILOT_MODE, 'public');
  assert.equal(vars.A9_PILOT_ALLOWLIST_WALLETS, '');
  assert.equal(vars.A9_BRONZE_LAUNCH_ONLY, '0');
  assert.equal(vars.A9_REQUIRE_RUNNER_HEARTBEAT, '1');
  for (const gate of REQUIRED_CLOSED_GATES) assert.equal(vars[gate], '1', gate);
  // Fixed reviewed bindings stay unchanged in public stage.
  assert.equal(vars.A9_PUBLIC_ORIGIN, 'https://app.a9.lat');
  assert.equal(vars.A9_API_ORIGIN, 'https://api.a9.lat');
  assert.equal(vars.A9_TON_PROOF_DOMAINS, 'app.a9.lat,a9.lat,www.a9.lat');
  assert.equal(vars.A9_ALLOWED_ORIGINS, 'https://app.a9.lat,https://a9.lat,https://www.a9.lat');
  assert.equal(vars.A9_JETTON_MASTER_ADDRESS, JETTON);
  assert.equal(vars.A9_ROUND_CONTROLLER_ADDRESS, CONTROLLER);
});

test('D-01 pilot draft keeps only explicitly listed gates on, requires allowlist and live funds', () => {
  const pilot = buildProductionDraft({
    ...DRAFT_BASE,
    stage: 'pilot',
    launch: {
      allowlistWallets: PILOT_ALLOWLIST,
      gates: { A9_WEB_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: '1', A9_CHEST_OPEN_ENABLED: '1' },
    },
  });
  assert.equal(pilot.ok, true, pilot.errors.join('; '));
  assert.equal(pilot.stage, 'pilot');
  assert.equal(pilot.initialReadOnly, false);
  assert.equal(pilot.readyForReviewedDeploy, true);
  const vars = varsBlock(pilot.toml);
  assert.equal(vars.A9_LAUNCH_STAGE, 'pilot');
  assert.equal(vars.A9_LIVE_FUNDS_ENABLED, '1');
  assert.equal(vars.A9_PUBLIC_READ_ONLY, '0');
  assert.equal(vars.A9_PILOT_MODE, 'allowlist');
  assert.equal(vars.A9_PILOT_ALLOWLIST_WALLETS, PILOT_ALLOWLIST);
  assert.equal(vars.A9_BRONZE_LAUNCH_ONLY, '0');
  assert.equal(vars.A9_REQUIRE_RUNNER_HEARTBEAT, '1');
  assert.equal(vars.A9_WEB_CHECKOUT_APPROVED, '1');
  assert.equal(vars.A9_PRESALE_OPEN, '1');
  assert.equal(vars.A9_CHEST_OPEN_ENABLED, '1');
  for (const gate of ['A9_TELEGRAM_GRAM_CHECKOUT_APPROVED', 'A9_BROADCAST_ENABLED', 'A9_CARD_MARKET_ENABLED',
    'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED']) {
    assert.equal(vars[gate], '0', gate);
  }
  assert.equal(pilot.gates.A9_WEB_CHECKOUT_APPROVED, 1);
  assert.equal(pilot.gates.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED, 0);
  assert.equal(pilot.gates.A9_PRESALE_OPEN, 1);
  assert.equal(pilot.gates.A9_CARD_STAKE_ENABLED, 0);

  // Bronze-only is an additional restriction; pilot may keep or drop it explicitly.
  const bronze = buildProductionDraft({
    ...DRAFT_BASE, stage: 'pilot',
    launch: {
      allowlistWallets: PILOT_ALLOWLIST,
      gates: { A9_TELEGRAM_GRAM_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: '1' },
      bronzeLaunchOnly: '1',
    },
  });
  assert.equal(bronze.ok, true, bronze.errors.join('; '));
  assert.equal(varsBlock(bronze.toml).A9_BRONZE_LAUNCH_ONLY, '1');
});

test('D-01 generator rejects unapproved stage combinations and inconsistent overrides', () => {
  const pilot = overrides => buildProductionDraft({ ...DRAFT_BASE, stage: 'pilot', ...overrides });
  // No launch options at all.
  assert.equal(pilot({}).ok, false);
  // Approval without any business gate; business gate without any approval.
  assert.equal(pilot({ launch: { allowlistWallets: PILOT_ALLOWLIST, gates: { A9_WEB_CHECKOUT_APPROVED: '1' } } }).ok, false);
  assert.equal(pilot({ launch: { allowlistWallets: PILOT_ALLOWLIST, gates: { A9_PRESALE_OPEN: '1' } } }).ok, false);
  // Allowlist missing, whitespace-only, malformed, or testnet-only.
  const goodGates = { A9_WEB_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: '1' };
  assert.equal(pilot({ launch: { gates: goodGates } }).ok, false);
  assert.equal(pilot({ launch: { allowlistWallets: ' , ', gates: goodGates } }).ok, false);
  assert.equal(pilot({ launch: { allowlistWallets: 'not-a-wallet', gates: goodGates } }).ok, false);
  const testnet = formatTonAddress(0, createHash('sha256').update('pilot-testnet').digest(), { bounceable: true, testOnly: true });
  const badNet = pilot({ launch: { allowlistWallets: testnet, gates: goodGates } });
  assert.equal(badNet.ok, false);
  assert.ok(badNet.errors.some(error => /entry 1 must be a mainnet basechain/.test(error)));
  assert.ok(!badNet.errors.join(' ').includes(testnet), 'allowlist entries are not echoed');
  // Unknown gate key, unknown launch option, gate value not "0"/"1".
  assert.equal(pilot({ launch: { allowlistWallets: PILOT_ALLOWLIST, gates: { ...goodGates, A9_EXTRA: '1' } } }).ok, false);
  assert.equal(pilot({ launch: { allowlistWallets: PILOT_ALLOWLIST, gates: goodGates, extra: true } }).ok, false);
  assert.equal(pilot({ launch: { allowlistWallets: PILOT_ALLOWLIST, gates: { A9_WEB_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: 'yes' } } }).ok, false);
  assert.equal(pilot({ launch: { allowlistWallets: PILOT_ALLOWLIST, gates: goodGates, bronzeLaunchOnly: '2' } }).ok, false);
  // Stage validation.
  assert.equal(buildProductionDraft({ ...DRAFT_BASE, stage: 'staging' }).ok, false);
  assert.equal(buildProductionDraft({ ...DRAFT_BASE, stage: 'closed', launch: { allowlistWallets: PILOT_ALLOWLIST } }).ok, false);
  assert.equal(buildProductionDraft({ ...DRAFT_BASE, stage: 'public', launch: { allowlistWallets: PILOT_ALLOWLIST } }).ok, false);
});

test('D-01 public draft with pending contract sentinels stays an explicit non-deployable draft', () => {
  const pending = buildProductionDraft({
    templateText, rolesConfig, d1Id: D1_ID, stage: 'public', allowPendingContracts: true,
  });
  assert.equal(pending.ok, true, pending.errors.join('; '));
  assert.equal(pending.stage, 'public');
  assert.equal(pending.draftOnly, true);
  assert.equal(pending.readyForReviewedDeploy, false);
  assert.ok(pending.toml.includes(PENDING_CONTRACT_PLACEHOLDERS.jettonMaster));
  assert.ok(pending.warnings.some(warning => /preflight/.test(warning)));

  const refused = buildProductionDraft({ templateText, rolesConfig, d1Id: D1_ID, stage: 'public' });
  assert.equal(refused.ok, false);
  assert.ok(refused.errors.some(error => /--allow-pending-contracts/.test(error)));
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

test('release migrations (0001 frozen + 0002..0004 incremental) digests are pinned and CLI emits only an offline draft to stdout', async () => {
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
  assert.equal(RELEASE_MIGRATIONS.length, 4);
  for (const m of RELEASE_MIGRATIONS) {
    const content = await readFile(resolve(REPO, m.path));
    assert.equal(content.length, m.bytes, `${m.name} bytes mismatch`);
    assert.equal(createHash('sha256').update(content).digest('hex'), m.sha256, `${m.name} sha256 mismatch`);
  }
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

  // D-01 CLI: default (no --stage) stays closed; public and pilot emit their reviewed vars.
  const closedCli = cli('--d1-id', D1_ID, '--jetton-master', JETTON, '--round-controller', CONTROLLER);
  assert.equal(closedCli.status, 0, closedCli.stderr);
  assert.match(closedCli.stdout, /^A9_LAUNCH_STAGE = "closed"$/m);
  assert.match(closedCli.stdout, /^A9_PUBLIC_READ_ONLY = "1"$/m);
  assert.match(closedCli.stdout, /^A9_LIVE_FUNDS_ENABLED = "0"$/m);

  const publicCli = cli(
    '--d1-id', D1_ID, '--stage', 'public',
    '--jetton-master', JETTON, '--round-controller', CONTROLLER,
  );
  assert.equal(publicCli.status, 0, publicCli.stderr);
  assert.match(publicCli.stdout, /^A9_LAUNCH_STAGE = "public"$/m);
  assert.match(publicCli.stdout, /^A9_LIVE_FUNDS_ENABLED = "1"$/m);
  assert.match(publicCli.stdout, /^A9_PUBLIC_READ_ONLY = "0"$/m);
  assert.match(publicCli.stdout, /^A9_PILOT_MODE = "public"$/m);
  assert.match(publicCli.stdout, /^A9_PILOT_ALLOWLIST_WALLETS = ""$/m);
  assert.match(publicCli.stdout, /^A9_CARD_STAKE_ENABLED = "1"$/m);
  assert.doesNotMatch(publicCli.stdout, /REPLACE_AFTER_V175_/);

  const pilotCli = cli(
    '--d1-id', D1_ID, '--stage', 'pilot',
    '--pilot-allowlist', PILOT_ALLOWLIST,
    '--pilot-gates', 'A9_WEB_CHECKOUT_APPROVED,A9_PRESALE_OPEN',
    '--jetton-master', JETTON, '--round-controller', CONTROLLER,
  );
  assert.equal(pilotCli.status, 0, pilotCli.stderr);
  assert.match(pilotCli.stdout, /^A9_LAUNCH_STAGE = "pilot"$/m);
  assert.match(pilotCli.stdout, /^A9_PUBLIC_READ_ONLY = "0"$/m);
  assert.match(pilotCli.stdout, /^A9_PILOT_MODE = "allowlist"$/m);
  assert.ok(pilotCli.stdout.includes(`A9_PILOT_ALLOWLIST_WALLETS = "${PILOT_ALLOWLIST}"`));
  assert.match(pilotCli.stdout, /^A9_WEB_CHECKOUT_APPROVED = "1"$/m);
  assert.match(pilotCli.stdout, /^A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = "0"$/m);
  assert.match(pilotCli.stdout, /^A9_PRESALE_OPEN = "1"$/m);
  assert.match(pilotCli.stdout, /^A9_CARD_STAKE_ENABLED = "0"$/m);

  // Pilot requires explicit allowlist + gates; pilot flags are rejected for other stages.
  const pilotNoAllowlist = cli(
    '--d1-id', D1_ID, '--stage', 'pilot', '--pilot-gates', 'A9_WEB_CHECKOUT_APPROVED,A9_PRESALE_OPEN',
    '--jetton-master', JETTON, '--round-controller', CONTROLLER,
  );
  assert.notEqual(pilotNoAllowlist.status, 0);
  assert.match(pilotNoAllowlist.stderr, /allowlist/i);
  const publicWithPilotFlags = cli(
    '--d1-id', D1_ID, '--stage', 'public', '--pilot-gates', 'A9_WEB_CHECKOUT_APPROVED,A9_PRESALE_OPEN',
    '--jetton-master', JETTON, '--round-controller', CONTROLLER,
  );
  assert.notEqual(publicWithPilotFlags.status, 0);
  assert.match(publicWithPilotFlags.stderr, /only valid with --stage pilot/);

  // Pilot bronze-launch-only flag: default 0, explicit 0/1 emitted; invalid values and non-pilot rejected.
  const pilotBaseArgs = [
    '--d1-id', D1_ID, '--stage', 'pilot',
    '--pilot-allowlist', PILOT_ALLOWLIST,
    '--pilot-gates', 'A9_WEB_CHECKOUT_APPROVED,A9_PRESALE_OPEN',
    '--jetton-master', JETTON, '--round-controller', CONTROLLER,
  ];
  assert.match(pilotCli.stdout, /^A9_BRONZE_LAUNCH_ONLY = "0"$/m);
  const pilotBronzeOne = cli(...pilotBaseArgs, '--bronze-launch-only', '1');
  assert.equal(pilotBronzeOne.status, 0, pilotBronzeOne.stderr);
  assert.match(pilotBronzeOne.stdout, /^A9_BRONZE_LAUNCH_ONLY = "1"$/m);
  const pilotBronzeZero = cli(...pilotBaseArgs, '--bronze-launch-only', '0');
  assert.equal(pilotBronzeZero.status, 0, pilotBronzeZero.stderr);
  assert.match(pilotBronzeZero.stdout, /^A9_BRONZE_LAUNCH_ONLY = "0"$/m);
  for (const badValue of ['2', 'yes']) {
    const badBronze = cli(...pilotBaseArgs, '--bronze-launch-only', badValue);
    assert.notEqual(badBronze.status, 0, `value=${badValue}`);
    assert.match(badBronze.stderr, /bronze-launch-only/i, `value=${badValue}`);
    assert.equal(badBronze.stdout, '', `value=${badValue}`);
  }
  for (const otherStage of ['closed', 'public']) {
    const bronzeWrongStage = cli(
      '--d1-id', D1_ID, '--stage', otherStage, '--bronze-launch-only', '1',
      '--jetton-master', JETTON, '--round-controller', CONTROLLER,
    );
    assert.notEqual(bronzeWrongStage.status, 0, otherStage);
    assert.match(bronzeWrongStage.stderr, /only valid with --stage pilot/, otherStage);
  }
  const pilotBronzeJson = cli(...pilotBaseArgs, '--bronze-launch-only', '1', '--json');
  assert.equal(pilotBronzeJson.status, 0, pilotBronzeJson.stderr);
  const pilotBronzeMeta = JSON.parse(pilotBronzeJson.stdout);
  assert.equal(pilotBronzeMeta.stage, 'pilot');
  assert.equal(varsBlock(pilotBronzeMeta.toml).A9_BRONZE_LAUNCH_ONLY, '1');
  assert.match(pilotBronzeMeta.toml, /^A9_BRONZE_LAUNCH_ONLY = "1"$/m);
});

test('D-05 A9 thresholds: template/draft/CLI carry 1,000,000 A9 hard stop and 2,500 A9 Runner floor; invalid values fail', () => {
  const base = { templateText, rolesConfig, d1Id: D1_ID, jettonMaster: JETTON, roundController: CONTROLLER };
  for (const stageArgs of [
    {},
    { stage: 'public' },
    { stage: 'pilot', launch: { allowlistWallets: PILOT_ALLOWLIST, gates: { A9_WEB_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: '1' } } },
  ]) {
    const draft = buildProductionDraft({ ...base, ...stageArgs });
    assert.equal(draft.ok, true, draft.errors.join('; '));
    const vars = varsBlock(draft.toml);
    assert.equal(vars.A9_HARD_STOP_A9_RAW, '1000000000000000');
    assert.equal(vars.A9_PRESALE_MIN_A9_RAW, '2500000000000');
    assert.equal(vars.A9_HARD_STOP_A9_RAW, EXPECTED_PRODUCTION_VARS.A9_HARD_STOP_A9_RAW);
    assert.equal(vars.A9_PRESALE_MIN_A9_RAW, EXPECTED_PRODUCTION_VARS.A9_PRESALE_MIN_A9_RAW);
  }
  // Operator-tunable reviewed values (e.g. owner raises the hard stop or the Runner floor).
  const raised = buildProductionDraft({ ...base, hardStopA9Raw: '2000000000000000', presaleMinA9Raw: '5000000000000' });
  assert.equal(raised.ok, true, raised.errors.join('; '));
  const raisedVars = varsBlock(raised.toml);
  assert.equal(raisedVars.A9_HARD_STOP_A9_RAW, '2000000000000000');
  assert.equal(raisedVars.A9_PRESALE_MIN_A9_RAW, '5000000000000');

  // Invalid overrides fail; never silently coerced to defaults.
  for (const [hard, min, pattern] of [
    ['', null, /A9_HARD_STOP_A9_RAW/],
    ['0', null, /A9_HARD_STOP_A9_RAW/],
    ['abc', null, /A9_HARD_STOP_A9_RAW/],
    ['1000000000000', null, />= A9_PRESALE_MIN_A9_RAW/], // 1,000 A9 < 2,500 A9
    ['6000000000000', '7000000000000', />= A9_PRESALE_MIN_A9_RAW/],
    [null, 'abc', /A9_PRESALE_MIN_A9_RAW/],
    [null, '0', /A9_PRESALE_MIN_A9_RAW/],
  ]) {
    const draft = buildProductionDraft({
      ...base,
      ...(hard === null ? {} : { hardStopA9Raw: hard }),
      ...(min === null || min === undefined ? {} : { presaleMinA9Raw: min }),
    });
    assert.equal(draft.ok, false, `hard=${hard} min=${min}`);
    assert.ok(draft.errors.some(error => pattern.test(error)), draft.errors.join('; '));
  }
  // A hand-edited template with missing/invalid threshold values is rejected even for closed.
  for (const [from, to] of [
    ['A9_HARD_STOP_A9_RAW = "1000000000000000"', 'A9_HARD_STOP_A9_RAW = "0"'],
    ['A9_HARD_STOP_A9_RAW = "1000000000000000"', 'A9_HARD_STOP_A9_RAW = "1000000000000"'],
    ['A9_PRESALE_MIN_A9_RAW = "2500000000000"', 'A9_PRESALE_MIN_A9_RAW = "-1"'],
  ]) {
    assert.ok(templateText.includes(from));
    const draft = buildProductionDraft({ ...base, templateText: templateText.replace(from, to) });
    assert.equal(draft.ok, false, `${from} -> ${to}`);
  }

  // CLI: default and public output include both thresholds; reviewed overrides are emitted.
  const cli = (...args) => spawnSync(process.execPath, ['operations/lib/production-env.mjs', ...args], {
    cwd: REPO, encoding: 'utf8',
  });
  const cliDefault = cli('--d1-id', D1_ID, '--jetton-master', JETTON, '--round-controller', CONTROLLER);
  assert.equal(cliDefault.status, 0, cliDefault.stderr);
  assert.match(cliDefault.stdout, /^A9_HARD_STOP_A9_RAW = "1000000000000000"$/m);
  assert.match(cliDefault.stdout, /^A9_PRESALE_MIN_A9_RAW = "2500000000000"$/m);
  const cliPublic = cli('--d1-id', D1_ID, '--stage', 'public', '--jetton-master', JETTON, '--round-controller', CONTROLLER);
  assert.equal(cliPublic.status, 0, cliPublic.stderr);
  assert.match(cliPublic.stdout, /^A9_HARD_STOP_A9_RAW = "1000000000000000"$/m);
  assert.match(cliPublic.stdout, /^A9_PRESALE_MIN_A9_RAW = "2500000000000"$/m);
  const cliRaised = cli('--d1-id', D1_ID,
    '--hard-stop-a9-raw', '2000000000000000', '--presale-min-a9-raw', '5000000000000',
    '--jetton-master', JETTON, '--round-controller', CONTROLLER);
  assert.equal(cliRaised.status, 0, cliRaised.stderr);
  assert.match(cliRaised.stdout, /^A9_HARD_STOP_A9_RAW = "2000000000000000"$/m);
  assert.match(cliRaised.stdout, /^A9_PRESALE_MIN_A9_RAW = "5000000000000"$/m);
  const cliBad = cli('--d1-id', D1_ID, '--hard-stop-a9-raw', '1000000000000',
    '--jetton-master', JETTON, '--round-controller', CONTROLLER);
  assert.notEqual(cliBad.status, 0);
  assert.match(cliBad.stderr, /A9_HARD_STOP_A9_RAW/);
});

const GOLD_BOOTSTRAP_SHA256 = 'b66a2d70f6beaccc4f5bb64a556c67c698bcb1ef384f05615fa49fdac705a586';
