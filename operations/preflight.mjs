#!/usr/bin/env node
// A9 v17.5 preflight: verifies contract artifacts + ops config before any deployment step.
// Read-only; never touches Cloudflare, chain or keys. Exit 0 = local candidate passes.
//
// D-01 launch stages: the stage is declared in the ops config (`launch.stage`; absent =
// closed) and mirrored in the candidate Wrangler file as `A9_LAUNCH_STAGE`. `--production`
// compares the candidate Wrangler byte-for-byte against the reviewed template, allowing
// only resource names, D1 id, role/contract bindings and the stage-consistent gate values
// expected by config. It never reads secret values.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  loadConfig, validateConfig, isValidTonAddress, isFriendlyAddress, launchStageOf, wranglerStageVars,
} from './lib/config.mjs';
import { normalizeTonAddress } from '../backend/src/ton-address.mjs';
import { inventoryThresholdErrors } from '../backend/src/live-funds.mjs';
import { verifyArtifacts } from './lib/contracts.mjs';
import { LEGACY_CONTRACT_ADDRESSES, LEGACY_RESOURCE_NAMES } from './lib/production-env.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_CONTRACT_KEYS = new Set(LEGACY_CONTRACT_ADDRESSES.map(address => normalizeTonAddress(address)).filter(Boolean));
const PRODUCTION_WRANGLER_REQUIREMENT = 'production requires --wrangler with reviewed template, real Worker, D1, contract and matching role addresses, stage-consistent gates and closed allowlist';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function gitCommit() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : 'unknown';
}

/** Confirm the repository's wrangler.toml production section keeps every gate closed. */
export async function checkWranglerGates(path) {
  const issues = [];
  let text;
  try { text = await readFile(path, 'utf8'); } catch { return ['backend/wrangler.toml not readable']; }
  const prodStart = text.indexOf('[env.production.vars]');
  if (prodStart < 0) issues.push('wrangler.toml missing [env.production] section');
  const prod = prodStart >= 0 ? text.slice(prodStart).split(/\n\s*\[/, 1)[0] : '';
  for (const key of ['A9_WEB_CHECKOUT_APPROVED', 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED',
    'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED', 'A9_CARD_MARKET_ENABLED',
    'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED']) {
    const m = prod.match(new RegExp('^' + key + '\\s*=\\s*"([^"]*)"', 'm'));
    if (!m) issues.push(`wrangler.toml production missing ${key}`);
    else if (m[1] !== '0') issues.push(`wrangler.toml production ${key} must default to "0"`);
  }
  const defaults = {
    A9_LAUNCH_STAGE: 'closed',
    A9_LIVE_FUNDS_ENABLED: '0',
    A9_PUBLIC_READ_ONLY: '1',
    A9_PILOT_MODE: 'allowlist',
    A9_BRONZE_LAUNCH_ONLY: '0',
  };
  for (const [key, expected] of Object.entries(defaults)) {
    const m = prod.match(new RegExp('^' + key + '\\s*=\\s*"([^"]*)"', 'm'));
    if (!m) issues.push(`wrangler.toml production missing default ${key}`);
    else if (m[1] !== expected) issues.push(`wrangler.toml production ${key} must default to "${expected}"`);
  }
  if (!/^A9_REQUIRE_RUNNER_HEARTBEAT\s*=\s*"1"/m.test(prod)) issues.push('wrangler.toml production must set A9_REQUIRE_RUNNER_HEARTBEAT="1"');
  if (!/^A9_PILOT_ALLOWLIST_WALLETS\s*=\s*""/m.test(prod)) issues.push('wrangler.toml production must default to empty A9_PILOT_ALLOWLIST_WALLETS');
  // D-05: both inventory thresholds are required in the reviewed production template.
  const thresholdErrors = inventoryThresholdErrors({
    hardStopA9Raw: (prod.match(/^A9_HARD_STOP_A9_RAW\s*=\s*"([^"]*)"/m) || [])[1] ?? '',
    presaleMinA9Raw: (prod.match(/^A9_PRESALE_MIN_A9_RAW\s*=\s*"([^"]*)"/m) || [])[1] ?? '',
  });
  for (const error of thresholdErrors) issues.push(`wrangler.toml production: ${error}`);
  return issues;
}

/**
 * Build the only candidate Wrangler text allowed for this config/stage: the reviewed
 * template with resource names, D1 id, role/contract bindings and stage variables replaced.
 * Anything else (extra lines, comments, fixed vars, allowlist content) must stay identical.
 * Returns { issues, expectedText } and never echoes secret or allowlist values.
 */
function expectedProductionWrangler({ templateText, candidateText, cfg, stage }) {
  const issues = [];
  const base = templateText.split('\n');
  const candidate = candidateText.split('\n');
  const expected = [...base];
  const strict = stage !== 'closed';
  // Address and gate variables also appear in [env.candidate.vars]; only the production
  // block is allowed to vary. (Look up by key inside [env.production.vars].)
  const prodStart = base.findIndex(line => line.trim() === '[env.production.vars]');
  let prodEnd = base.length;
  for (let i = prodStart + 1; i >= 0 && i < base.length; i += 1) {
    if (prodStart >= 0 && /^\s*\[/.test(base[i])) { prodEnd = i; break; }
  }
  const valueAt = (index) => {
    const line = candidate[index];
    if (typeof line !== 'string') return undefined;
    const match = line.match(/^\s*[A-Za-z0-9_]+\s*=\s*"([^"]*)"\s*$/);
    return match ? match[1] : undefined;
  };
  const uniqueBaseIndex = (predicate, label, { inProduction = false } = {}) => {
    const hits = [];
    base.forEach((line, index) => {
      if (inProduction && !(index > prodStart && index < prodEnd)) return;
      if (predicate(line, index)) hits.push(index);
    });
    if (hits.length !== 1) { issues.push(`reviewed template missing unique ${label}`); return -1; }
    return hits[0];
  };

  // 1) Resource names and D1 binding placeholders.
  const resourceLines = [
    { line: 'name = "a9-unconfigured"', pattern: /^a9-(?!unconfigured)[a-z0-9-]+$/, label: 'Worker name' },
    { line: 'database_name = "REPLACE_NEW_A9_D1"', pattern: /^a9-[a-z0-9-]+$/, label: 'D1 database name' },
    { line: 'database_id = "REPLACE_NEW_A9_D1_ID"', pattern: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i, label: 'D1 database id' },
  ];
  for (const item of resourceLines) {
    const index = uniqueBaseIndex(line => line === item.line, item.label);
    if (index < 0) continue;
    const value = valueAt(index);
    const unsafeLegacyResource = typeof value === 'string' && (LEGACY_RESOURCE_NAMES.includes(value)
      || /(?:a9[-_]?mini|official-web|unconfigured|legacy|testnet|staging|replace|placeholder)/i.test(value));
    if (!value || !item.pattern.test(value) || /^0[-0]+$/.test(value) || unsafeLegacyResource) {
      issues.push(`candidate ${item.label} is missing or invalid`);
      continue;
    }
    expected[index] = item.line.replace(/"[^"]*"/, `"${value}"`);
  }

  // 2) Contract and role-address bindings.
  const roleAddresses = new Set(Object.values(cfg?.roles || {}).map(role => normalizeTonAddress(role?.address)).filter(Boolean));
  for (const signer of cfg?.roles?.multisig?.signers || []) {
    const key = normalizeTonAddress(signer);
    if (key) roleAddresses.add(key);
  }
  const addresses = new Set();
  const bindings = [
    ['JETTON_MASTER', null], ['ROUND_CONTROLLER', null],
    ['PRESALE_HOT_WALLET', 'presaleHotWallet'], ['TEAM_WALLET', 'teamWallet'],
  ];
  for (const [key, role] of bindings) {
    const field = `A9_${key}_ADDRESS = "`;
    const index = uniqueBaseIndex(line => line.startsWith(field) && line.endsWith('"'), `A9_${key}_ADDRESS`, { inProduction: true });
    if (index < 0) continue;
    const address = valueAt(index);
    const raw = normalizeTonAddress(address);
    let ok = typeof address === 'string' && isValidTonAddress(address) && Boolean(raw)
      && !/^0:([a-f0-9])\1{63}$/.test(raw);
    if (ok && strict) ok = isFriendlyAddress(address);
    if (ok && !role && strict && LEGACY_CONTRACT_KEYS.has(raw)) ok = false;
    if (ok && !role && (addresses.has(raw) || roleAddresses.has(raw))) ok = false;
    if (ok && role && raw !== normalizeTonAddress(cfg?.roles?.[role]?.address)) ok = false;
    if (!ok) {
      issues.push(`candidate A9_${key}_ADDRESS binding is missing or invalid for stage ${stage}`);
      continue;
    }
    if (!role) addresses.add(raw);
    expected[index] = `${field}${address}"`;
  }

  // 3) Stage variables: exact value expected from the validated config stage/gates.
  const stageVars = wranglerStageVars(stage, cfg?.gates || {});
  for (const [key, expectedValue] of Object.entries(stageVars)) {
    const index = uniqueBaseIndex(line => new RegExp('^' + key + '\\s*=\\s*"').test(line), key, { inProduction: true });
    if (index < 0) continue;
    const actual = valueAt(index);
    if (actual !== expectedValue) {
      issues.push(key === 'A9_PILOT_ALLOWLIST_WALLETS'
        ? `candidate ${key} must match the config allowlist for stage ${stage}`
        : `candidate ${key} must be ${JSON.stringify(expectedValue)} for stage ${stage}`);
      continue;
    }
    expected[index] = `${key} = "${expectedValue}"`;
  }

  // 3b) D-05 inventory thresholds: the candidate may tune them (reviewed config change),
  // but the Worker hard stop must equal config inventory.hardStopA9Raw and both values
  // must satisfy the reviewed contract (positive integer, hardStop >= 2,500 A9 and
  // <= low-water line, A9_HARD_STOP_A9_RAW / A9_PRESALE_MIN_A9_RAW present).
  const hardStopIndex = uniqueBaseIndex(line => /^A9_HARD_STOP_A9_RAW\s*=\s*"/.test(line), 'A9_HARD_STOP_A9_RAW', { inProduction: true });
  const presaleMinIndex = uniqueBaseIndex(line => /^A9_PRESALE_MIN_A9_RAW\s*=\s*"/.test(line), 'A9_PRESALE_MIN_A9_RAW', { inProduction: true });
  if (hardStopIndex >= 0 && presaleMinIndex >= 0) {
    const actualHard = valueAt(hardStopIndex);
    const actualMin = valueAt(presaleMinIndex);
    const cfgHard = typeof cfg?.inventory?.hardStopA9Raw === 'string' ? cfg.inventory.hardStopA9Raw.trim() : '';
    const cfgLow = typeof cfg?.inventory?.lowInventoryA9Raw === 'string' ? cfg.inventory.lowInventoryA9Raw.trim() : '';
    if (!actualHard || actualHard !== cfgHard) {
      issues.push('candidate A9_HARD_STOP_A9_RAW must equal config inventory.hardStopA9Raw');
    } else if (!actualMin) {
      issues.push('candidate A9_PRESALE_MIN_A9_RAW is missing');
    } else {
      const thresholdIssues = inventoryThresholdErrors({
        hardStopA9Raw: actualHard,
        presaleMinA9Raw: actualMin,
        lowInventoryA9Raw: cfgLow || '',
      });
      if (thresholdIssues.length) {
        for (const issue of thresholdIssues) issues.push(`candidate ${issue}`);
      } else {
        expected[hardStopIndex] = `A9_HARD_STOP_A9_RAW = "${actualHard}"`;
        expected[presaleMinIndex] = `A9_PRESALE_MIN_A9_RAW = "${actualMin}"`;
      }
    }
  }

  // 4) Everything else must match the reviewed template byte-for-byte. Report drift first
  // so line insertions/removals are always visible even if indexed lookups also complain.
  const expectedText = expected.join('\n');
  if (candidateText !== expectedText && !issues.some(issue => issue.startsWith('candidate differs'))) {
    issues.unshift('candidate differs from the reviewed template outside approved stage, resource and binding substitutions');
  }
  return { issues, expectedText };
}

export async function preflight({ configPath, contractsDir, wranglerPath, requireProduction = false } = {}) {
  const report = { ok: true, errors: [], warnings: [], contracts: null, config: null, manifest: null };
  const artifactsDir = resolve(contractsDir || join(repoRoot, 'contracts/v17.5'));
  const artifacts = await verifyArtifacts(artifactsDir);
  report.contracts = artifacts;
  if (!artifacts.ok) { report.ok = false; report.errors.push(...artifacts.errors); }

  let cfg = null;
  try {
    cfg = await loadConfig(resolve(configPath || join(repoRoot, 'operations/config/mainnet.example.json')));
  } catch (error) {
    report.ok = false;
    report.errors.push(`cannot load config: ${error.message}`);
  }
  if (!cfg) { report.ok = false; report.errors.push('missing configuration'); }
  let stage = 'closed';
  if (cfg) {
    const validated = validateConfig(cfg);
    report.config = validated;
    if (!validated.ok) { report.ok = false; report.errors.push(...validated.errors); }
    report.warnings.push(...validated.warnings);
    stage = launchStageOf(cfg) ?? 'closed';
    if (requireProduction) {
      if (cfg.exampleOnly === true) { report.ok = false; report.errors.push('production preflight requires a real (non-example) config'); }
      if (validated.summary.placeholderRoles) { report.ok = false; report.errors.push('production configuration includes placeholder addresses'); }
      const roleNames = Object.keys(cfg.roles || {});
      for (const name of roleNames) {
        if (cfg.roles[name]?.placeholder === true) { report.ok = false; report.errors.push(`role ${name} is still a placeholder address`); }
      }
    }
  }
  const templatePath = join(repoRoot, 'backend/wrangler.toml');
  const gateIssues = await checkWranglerGates(templatePath);
  const digest = data => createHash('sha256').update(data).digest('hex');
  let wranglerSha256 = null;
  if (requireProduction) {
    const problems = [];
    let file = null;
    let template = null;
    if (!wranglerPath) {
      problems.push('missing --wrangler');
    } else {
      try {
        file = await readFile(resolve(wranglerPath), 'utf8');
        wranglerSha256 = digest(file);
      } catch {
        problems.push('candidate Wrangler file is not readable');
      }
      try {
        template = await readFile(templatePath, 'utf8');
      } catch {
        problems.push('reviewed Wrangler template is not readable');
      }
    }
    if (file != null && template != null) {
      const check = expectedProductionWrangler({ templateText: template, candidateText: file, cfg, stage });
      problems.push(...check.issues);
    }
    if (problems.length) {
      gateIssues.push(`${PRODUCTION_WRANGLER_REQUIREMENT} (${problems.slice(0, 6).join('; ')})`);
    }
  }
  report.wranglerGateIssues = gateIssues;
  for (const issue of gateIssues) report.errors.push(issue);
  if (gateIssues.length) report.ok = false;

  let dependencies = null, lockfileSha256 = null;
  try {
    dependencies = JSON.parse(await readFile(join(repoRoot, '.github/ci-tools/package.json'), 'utf8')).dependencies || null;
    lockfileSha256 = digest(await readFile(join(repoRoot, '.github/ci-tools/pnpm-lock.yaml')));
  } catch {
    report.errors.push('candidate dependency manifest or lockfile unavailable');
    report.ok = false;
  }
  const manifest = {
    schema: 'a9-preflight/1',
    generatedAt: new Date().toISOString(),
    network: cfg?.network ?? null,
    protocolVersion: cfg?.protocolVersion ?? null,
    launchStage: stage,
    requiredSecrets: Array.isArray(cfg?.launch?.requiredSecrets) ? [...cfg.launch.requiredSecrets] : [],
    gitCommit: gitCommit(),
    node: process.version,
    toolchain: { acton: '1.1.0', node: process.version, packageManager: 'pnpm@11.25.0' },
    dependencies,
    contracts: Object.fromEntries(Object.entries(artifacts.contracts || {}).map(([k, v]) => [k, { codeHash: v.codeHash ?? null, version: v.version ?? null }])),
    configSha256: cfg ? digest(JSON.stringify(cfg)) : null,
    configSchema: cfg?.schema ?? null,
    requireProduction, wranglerSha256, lockfileSha256,
    ok: false,
  };
  report.manifest = manifest;
  manifest.ok = report.ok;
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = arg('--config');
  const contractsDir = arg('--contracts');
  const out = arg('--manifest-out');
  const requireProduction = process.argv.includes('--production');
  const report = await preflight({ configPath, contractsDir, requireProduction, wranglerPath: arg('--wrangler') });
  if (out) {
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(dirname(resolve(out)), { recursive: true });
    await writeFile(resolve(out), JSON.stringify(report.manifest, null, 2) + '\n');
  }
  const summary = {
    ok: report.ok,
    stage: report.manifest?.launchStage,
    requiredSecrets: report.manifest?.requiredSecrets,
    errors: report.errors,
    warnings: report.warnings,
    contracts: report.manifest?.contracts,
    config: report.config?.summary,
  };
  if (process.argv.includes('--json')) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(report.ok ? 'A9 v17.5 本地预检通过（仅本地候选，不代表上线授权）' : 'A9 v17.5 本地预检失败');
    if (report.manifest?.gitCommit) console.log('commit:', report.manifest.gitCommit);
    if (report.manifest?.launchStage) console.log('stage:', report.manifest.launchStage);
    for (const [name, info] of Object.entries(report.manifest?.contracts || {})) console.log(`  ${name}: ${info.codeHash} v${info.version}`);
    for (const w of report.warnings) console.log('  warning:', w);
    for (const e of report.errors) console.log('  error:', e);
  }
  process.exit(report.ok ? 0 : 1);
}
