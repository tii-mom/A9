#!/usr/bin/env node
// A9 v17.5 preflight: verifies contract artifacts + ops config before any deployment step.
// Read-only; never touches Cloudflare, chain or keys. Exit 0 = local candidate passes.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { loadConfig, validateConfig, isValidTonAddress } from './lib/config.mjs';
import { normalizeTonAddress } from '../backend/src/ton-address.mjs';
import { verifyArtifacts } from './lib/contracts.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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
  if (!/^A9_PUBLIC_READ_ONLY\s*=\s*"1"/m.test(prod)) {
    issues.push('wrangler.toml production must default to A9_PUBLIC_READ_ONLY="1"');
  }
  if (!/^A9_REQUIRE_RUNNER_HEARTBEAT\s*=\s*"1"/m.test(prod)) issues.push('wrangler.toml production must set A9_REQUIRE_RUNNER_HEARTBEAT="1"');
  if (/^A9_PILOT_ALLOWLIST_WALLETS\s*=\s*"[^"]+"/m.test(prod)) issues.push('wrangler.toml production allowlist must default empty');
  return issues;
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
  if (cfg) {
    const validated = validateConfig(cfg);
    report.config = validated;
    if (!validated.ok) { report.ok = false; report.errors.push(...validated.errors); }
    report.warnings.push(...validated.warnings);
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
    try {
      if (!wranglerPath) throw new Error();
      const file = await readFile(resolve(wranglerPath), 'utf8');
      wranglerSha256 = digest(file);
      const template = await readFile(templatePath, 'utf8');
      // Only allow substitutions in the reviewed template, not arbitrary TOML overrides.
      let expected = template;
      const addresses = new Set();
      const roleAddresses = new Set(Object.values(cfg?.roles || {}).map(r => normalizeTonAddress(r?.address)));
      const values = {
        'a9-unconfigured': /^a9-(?!unconfigured)[a-z0-9-]+$/,
        REPLACE_NEW_A9_D1: /^a9-[a-z0-9-]+$/,
        REPLACE_NEW_A9_D1_ID: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i,
      };
      const lines = file.split('\n');
      const base = template.split('\n');
      for (const [placeholder, pattern] of Object.entries(values)) {
        const line = base.findIndex(l => l.endsWith('"'+placeholder+'"'));
        const value = lines[line]?.split('"')[1];
        if (!value || !pattern.test(value) || /^0[-0]+$/.test(value)) throw new Error();
        expected = expected.replace('"'+placeholder+'"','"'+value+'"');
      }
      for (const [key, role] of Object.entries({JETTON_MASTER:null, ROUND_CONTROLLER:null, PRESALE_HOT_WALLET:'presaleHotWallet',TEAM_WALLET:'teamWallet'})) {
        const field = 'A9_'+key+'_ADDRESS = "';
        const address = lines[base.indexOf(field+'"')]?.split('"')[1];
        const raw = normalizeTonAddress(address);
        if (!isValidTonAddress(address) || /^0:([a-f0-9])\1{63}$/.test(raw) || addresses.has(raw)
          || (!role && roleAddresses.has(raw))
          || (role && raw !== normalizeTonAddress(cfg?.roles?.[role]?.address))) throw new Error();
        addresses.add(raw);
        expected = expected.replace(field+'"',field+address+'"');
      }
      if (file !== expected || cfg?.gates?.A9_PILOT_MODE !== 'allowlist') throw new Error();
    } catch {
      gateIssues.push('production requires --wrangler with reviewed template, real Worker, D1, contract and matching role addresses, closed allowlist');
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
    errors: report.errors,
    warnings: report.warnings,
    contracts: report.manifest?.contracts,
    config: report.config?.summary,
  };
  if (process.argv.includes('--json')) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(report.ok ? 'A9 v17.5 本地预检通过（仅本地候选，不代表上线授权）' : 'A9 v17.5 本地预检失败');
    if (report.manifest?.gitCommit) console.log('commit:', report.manifest.gitCommit);
    for (const [name, info] of Object.entries(report.manifest?.contracts || {})) console.log(`  ${name}: ${info.codeHash} v${info.version}`);
    for (const w of report.warnings) console.log('  warning:', w);
    for (const e of report.errors) console.log('  error:', e);
  }
  process.exit(report.ok ? 0 : 1);
}
