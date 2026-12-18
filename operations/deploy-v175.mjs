#!/usr/bin/env node
// Generate a deterministic, unsigned v17.5 mainnet deployment plan.
// Always dry-run: this command has no wallet, signing or broadcast path.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createV175DeploymentPlan } from './lib/v175-deployment-files.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN = new Set([
  '--execute', '--send', '--broadcast', '--sign', '--deploy', '--submit',
]);
const OPTIONS_WITH_VALUE = new Set(['--roles', '--contracts', '--out']);

function parseArgs(argv) {
  const out = { dryRun: false, roles: null, contracts: null, output: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (FORBIDDEN.has(arg)) {
      const error = new Error(`${arg} is forbidden: this tool only emits an unsigned offline plan`);
      error.exitCode = 2;
      throw error;
    }
    if (arg === '--dry-run' || arg === '--plan-only') {
      out.dryRun = true;
      continue;
    }
    if (OPTIONS_WITH_VALUE.has(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        const error = new Error(`${arg} requires a path`);
        error.exitCode = 2;
        throw error;
      }
      i += 1;
      if (arg === '--roles') out.roles = resolve(REPO_ROOT, value);
      if (arg === '--contracts') out.contracts = resolve(REPO_ROOT, value);
      if (arg === '--out') out.output = resolve(REPO_ROOT, value);
      continue;
    }
    const error = new Error(`unsupported argument: ${arg}`);
    error.exitCode = 2;
    throw error;
  }
  return out;
}

export async function runDeploymentCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const plan = await createV175DeploymentPlan({
    ...(args.roles ? { rolesPath: args.roles } : {}),
    ...(args.contracts ? { contractsDir: args.contracts } : {}),
  });
  const json = JSON.stringify(plan, null, 2) + '\n';
  if (args.output) {
    await mkdir(dirname(args.output), { recursive: true });
    await writeFile(args.output, json);
  }
  return { plan, json };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { json } = await runDeploymentCli();
    process.stdout.write(json);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.exitCode || 1;
  }
}
