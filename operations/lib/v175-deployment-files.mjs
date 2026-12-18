// File-loading adapter for the offline v17.5 deployment plan.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyArtifacts } from './contracts.mjs';
import { buildV175DeploymentPlan } from './v175-deployment.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_V175_ROLES = join(REPO_ROOT, 'operations/config/mainnet.roles.v175.json');
export const DEFAULT_V175_CONTRACTS = join(REPO_ROOT, 'contracts/v17.5');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function loadV175DeploymentInputs({
  rolesPath = DEFAULT_V175_ROLES,
  contractsDir = DEFAULT_V175_CONTRACTS,
} = {}) {
  const rolesResolved = resolve(REPO_ROOT, rolesPath);
  const contractsResolved = resolve(REPO_ROOT, contractsDir);
  const rolesBytes = await readFile(rolesResolved);
  const rolesConfig = JSON.parse(rolesBytes.toString('utf8'));
  const verified = await verifyArtifacts(contractsResolved);
  if (!verified.ok) {
    throw new Error(`v17.5 artifacts failed verification: ${verified.errors.join('; ')}`);
  }
  const artifacts = {};
  for (const name of ['JettonMaster', 'JettonWallet', 'RoundController', 'StakeTicket']) {
    const bytes = await readFile(join(contractsResolved, 'build', `${name}.json`));
    const artifact = JSON.parse(bytes.toString('utf8'));
    artifacts[name] = artifact;
  }
  return {
    rolesConfig,
    rolesSha256: sha256(rolesBytes),
    artifacts,
    rolesPath: rolesResolved,
    contractsDir: contractsResolved,
  };
}

export async function createV175DeploymentPlan(options = {}) {
  const inputs = await loadV175DeploymentInputs(options);
  return buildV175DeploymentPlan({
    rolesConfig: inputs.rolesConfig,
    rolesSha256: inputs.rolesSha256,
    artifacts: inputs.artifacts,
  });
}
