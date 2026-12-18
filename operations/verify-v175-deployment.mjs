#!/usr/bin/env node
// A9 v17.5 deployment verifier. Offline by default; --rpc is the only network path.
// Read-only: this tool never signs, sends messages, or mutates chain/Cloudflare state.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  verifyArtifacts,
  PINNED_CODE_HASH,
  PINNED_VERSION,
  sha256Hex,
} from './lib/contracts.mjs';
import {
  formatTonAddress,
  normalizeTonAddress,
  parseTonAddress,
} from '../backend/src/ton-address.mjs';
import { cellFromBits, parseBoc, serializeBoc } from '../backend/src/ton-cell.mjs';
import { encodeAddressBits } from '../backend/src/v175/codec.mjs';
import { decodeGetterResult } from '../backend/src/v175/read-model.mjs';
import { V175_CODE } from '../backend/src/v175/constants.mjs';
import { pinnedWalletAddress } from '../backend/src/v175/address.mjs';
import { createV175ChainReader } from '../backend/src/v175/chain-reader.mjs';
import { verifyV174CodeHash } from '../backend/src/v174-chain-reader.mjs';
import { TonCenterClient } from '../backend/src/toncenter.mjs';
import {
  V175_DEPLOYMENT_SCHEMA,
  V175_DEPLOYMENT_SCHEMA_V1,
  V175_FIXED_MAINNET,
  V175_MAINNET_METADATA_URI,
  buildJettonMasterData,
  buildMintOnceBody,
  buildDropMinterAdminBody,
  buildOnchainMetadataCell,
  buildRoundControllerData,
  buildStateInit,
  buildTopUpPoolBody,
  buildTopUpPoolTransferBody,
  buildV175StepRecords,
} from './lib/v175-deployment.mjs';
import {
  V175_MAINNET_EXECUTION,
  computeExecutionBudget,
} from './lib/v175-economics.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TOTAL_SUPPLY_RAW = '10000000000000000000';
const REWARD_POOL_RAW = '7000000000000000000';
const TEAM_POOL_RAW = '1200000000000000000';
const REQUIRED_ROLES = ['deployer', 'treasury', 'presaleHotWallet', 'teamWallet', 'keeper', 'roundOpener', 'multisig'];
const OPTIONAL_WALLET_OWNERS = ['deployer', 'presaleHotWallet', 'teamWallet', 'multisig'];
const BUNDLE_CODE_NAMES = ['JettonMaster', 'JettonWallet', 'RoundController', 'StakeTicket'];
const HASH_RE = /^[0-9a-f]{64}$/;
const EXPECTED_TIMING = Object.freeze({
  stakeDurationSeconds: 86400,
  earlyWindowSeconds: 21600,
  observationSeconds: 43200,
  candleCount: 12,
  minQualifiedCandles: 8,
  abortTimeoutSeconds: 604800,
  vestingSeconds: 1209600,
  roleTimelockSeconds: 172800,
});

const ROLE_ALIASES = Object.freeze({
  deployer: ['deployer'],
  treasury: ['treasury'],
  presaleHotWallet: ['presaleHotWallet', 'presale_hot_wallet', 'presale', 'hotWallet'],
  teamWallet: ['teamWallet', 'team_wallet', 'team'],
  keeper: ['keeper'],
  roundOpener: ['roundOpener', 'round_opener', 'opener'],
  multisig: ['multisig', 'multiSig', 'multisigAddress'],
});

const CONTRACT_ALIASES = Object.freeze({
  jettonMaster: ['jettonMaster', 'jetton_master', 'master', 'JettonMaster'],
  roundController: ['roundController', 'round_controller', 'controller', 'rc', 'RoundController'],
});

function recordError(report, code, message) {
  report.errors.push({ code, message });
}

function addCheck(report, name, ok, detail = null) {
  report.checks.push({ name, ok: Boolean(ok), ...(detail === null ? {} : { detail }) });
  return ok;
}

function objectValue(object) {
  if (typeof object === 'string') return object.trim();
  if (!object || typeof object !== 'object' || Array.isArray(object)) return null;
  for (const key of ['address', 'addressRaw', 'account']) {
    if (typeof object[key] === 'string' && object[key].trim()) return object[key].trim();
    if (object[key] && typeof object[key] === 'object' && !Array.isArray(object[key])) {
      const nested = objectValue(object[key]);
      if (nested) return nested;
    }
  }
  for (const key of ['raw', 'addressRaw']) {
    if (typeof object[key] === 'string' && object[key].trim()) return object[key].trim();
  }
  return null;
}

function selectObject(root, names) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
  const lower = new Map(Object.keys(root).map((key) => [key.toLowerCase(), root[key]]));
  for (const name of names) {
    if (Object.hasOwn(root, name)) return root[name];
    const found = lower.get(name.toLowerCase());
    if (found !== undefined) return found;
  }
  return null;
}

function raw(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value.trim())) return BigInt(value.trim()).toString();
  return null;
}

function validAddress(value) {
  const parsed = parseTonAddress(value);
  return parsed && parsed.workchain === 0 ? normalizeTonAddress(value) : null;
}

function isBlank(value) {
  return value === undefined || value === null || value === false || value === ''
    || (Array.isArray(value) && value.length === 0)
    || (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
}

function scanSignedMaterial(value, path = 'bundle', findings = []) {
  if (value === null || value === undefined) return findings;
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanSignedMaterial(item, `${path}[${index}]`, findings));
    return findings;
  }
  if (typeof value !== 'object') return findings;
  for (const [key, child] of Object.entries(value)) {
    const lower = key.toLowerCase();
    const childPath = `${path}.${key}`;
    if (['privatekey', 'private_key', 'secretkey', 'secret_key', 'mnemonic', 'seedphrase', 'seed_phrase'].includes(lower)
        && !isBlank(child)) {
      findings.push(`${childPath} contains secret material`);
    }
    if (['signed', 'isSigned'].includes(key) && child === true) {
      findings.push(`${childPath} marks this as a signed bundle`);
    }
    if (['signature', 'signatures'].includes(lower) && !isBlank(child)) {
      findings.push(`${childPath} is not empty`);
    }
    scanSignedMaterial(child, childPath, findings);
  }
  return findings;
}

function normalizeBundle(bundle) {
  const rolesRoot = bundle?.roles || bundle?.roleAddresses || bundle?.wallets || {};
  const contractsRoot = bundle?.contracts || bundle?.contractInstances || bundle?.deployments?.contracts
    || bundle?.deployments || {};
  const roles = {};
  for (const [role, aliases] of Object.entries(ROLE_ALIASES)) {
    const entry = selectObject(rolesRoot, aliases);
    roles[role] = validAddress(objectValue(entry));
  }
  const contracts = {};
  for (const [name, aliases] of Object.entries(CONTRACT_ALIASES)) {
    const entry = selectObject(contractsRoot, aliases);
    contracts[name] = {
      address: validAddress(objectValue(entry)),
      codeHash: entry && typeof entry === 'object' && typeof entry.codeHash === 'string'
        ? entry.codeHash.trim().replace(/^0x/i, '').toLowerCase() : null,
    };
  }
  const funding = bundle?.funding || bundle?.funds || {};
  return {
    schema: bundle?.schema ?? null,
    network: String(bundle?.network || '').trim().toLowerCase(),
    protocolVersion: String(bundle?.protocolVersion || bundle?.version || '').trim().toLowerCase(),
    metadataUri: String(
      bundle?.metadataUri || bundle?.inputs?.metadataUri || bundle?.routes?.metadataUri || bundle?.metadata?.uri || ''
    ).trim(),
    roles,
    contracts,
    expected: {
      totalSupplyRaw: raw(
        bundle?.expected?.totalSupplyRaw ?? funding.totalSupplyRaw ?? bundle?.totalSupplyRaw,
        TOTAL_SUPPLY_RAW,
      ),
      rewardPoolRaw: raw(
        bundle?.expected?.rewardPoolRaw ?? funding.rewardPoolRaw ?? bundle?.rewardPoolRaw,
        REWARD_POOL_RAW,
      ),
      teamPoolRaw: raw(
        bundle?.expected?.teamPoolRaw ?? funding.teamPoolRaw ?? bundle?.teamPoolRaw,
        TEAM_POOL_RAW,
      ),
    },
  };
}

function applyRoleFile(normalized, roleFile) {
  if (!roleFile || typeof roleFile !== 'object') return;
  for (const role of REQUIRED_ROLES) {
    const supplied = selectObject(roleFile.roles, ROLE_ALIASES[role]);
    const address = validAddress(objectValue(supplied));
    if (address) normalized.roles[role] = address;
  }
  if (typeof roleFile.metadataUri === 'string' && roleFile.metadataUri.trim()) {
    normalized.metadataUri = roleFile.metadataUri.trim();
  }
}

function validateNormalized(normalized, report) {
  if (!['mainnet', 'testnet'].includes(normalized.network)) {
    recordError(report, 'INVALID_NETWORK', 'bundle network must be mainnet or testnet');
  }
  if (!['v17.5', '17.5.0'].includes(normalized.protocolVersion)) {
    recordError(report, 'INVALID_PROTOCOL_VERSION', 'bundle protocolVersion must identify v17.5');
  }
  try {
    const uri = new URL(normalized.metadataUri);
    if (uri.protocol !== 'https:') recordError(report, 'INVALID_METADATA_URI', 'metadataUri must use https');
  } catch {
    recordError(report, 'INVALID_METADATA_URI', 'bundle metadataUri is missing or invalid');
  }
  for (const role of REQUIRED_ROLES) {
    if (!normalized.roles[role]) recordError(report, 'INVALID_ROLE', `${role} must be a basechain TON address`);
  }
  for (const name of ['jettonMaster', 'roundController']) {
    if (!normalized.contracts[name].address) {
      recordError(report, 'INVALID_CONTRACT_ADDRESS', `${name} must be a basechain TON address`);
    }
  }
  if (normalized.roles.keeper && normalized.roles.roundOpener && normalized.roles.multisig) {
    const same = normalized.roles.keeper === normalized.roles.roundOpener
      && normalized.roles.keeper === normalized.roles.multisig;
    if (!addCheck(report, 'roles.multisigBinding', same)) {
      recordError(report, 'ROLE_BINDING_MISMATCH', 'keeper, roundOpener and multisig must be the same multisig address');
    }
  }
  const distinctRoles = ['deployer', 'treasury', 'presaleHotWallet', 'teamWallet', 'multisig']
    .map((name) => normalized.roles[name]).filter(Boolean);
  if (new Set(distinctRoles).size !== distinctRoles.length) {
    recordError(report, 'ROLE_ADDRESS_DUPLICATE',
      'deployer, treasury, presaleHotWallet, teamWallet and multisig must be distinct');
  }
  const master = normalized.contracts.jettonMaster.address;
  const controller = normalized.contracts.roundController.address;
  if (master && controller && master === controller) {
    recordError(report, 'CONTRACT_ADDRESS_DUPLICATE', 'jettonMaster and roundController must be distinct');
  }
  if (master && distinctRoles.includes(master)) {
    recordError(report, 'CONTRACT_ROLE_COLLISION', 'jettonMaster address collides with a role wallet');
  }
  if (controller && distinctRoles.includes(controller)) {
    recordError(report, 'CONTRACT_ROLE_COLLISION', 'roundController address collides with a role wallet');
  }
  for (const [name, entry] of Object.entries(normalized.contracts)) {
    if (!entry.codeHash) continue;
    const expected = PINNED_CODE_HASH[name === 'jettonMaster' ? 'JettonMaster' : 'RoundController'].toLowerCase();
    if (entry.codeHash !== expected) {
      recordError(report, 'BUNDLE_CODE_HASH_MISMATCH', `${name}.codeHash does not match the pinned v17.5 build`);
    }
  }
  if (normalized.expected.totalSupplyRaw !== TOTAL_SUPPLY_RAW) {
    recordError(report, 'INVALID_SUPPLY_EXPECTATION', `expected totalSupplyRaw must be ${TOTAL_SUPPLY_RAW}`);
  }
  if (normalized.expected.rewardPoolRaw !== REWARD_POOL_RAW) {
    recordError(report, 'INVALID_REWARD_POOL_EXPECTATION', `expected rewardPoolRaw must be ${REWARD_POOL_RAW}`);
  }
  if (normalized.expected.teamPoolRaw !== TEAM_POOL_RAW) {
    recordError(report, 'INVALID_TEAM_POOL_EXPECTATION', `expected teamPoolRaw must be ${TEAM_POOL_RAW}`);
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cellRecord(record, label) {
  if (!isRecord(record) || typeof record.boc64 !== 'string' || !record.boc64) {
    throw new Error(`${label} is missing boc64`);
  }
  const roots = parseBoc(record.boc64);
  if (roots.length !== 1) throw new Error(`${label} BoC must have exactly one root`);
  else return roots[0];
}

async function checkCellSummary(record, expectedCell, label) {
  const root = cellRecord(record, label);
  const hash = await root.hashHex();
  if (Number(record.bits) !== root.bits || Number(record.refs) !== root.refs.length) {
    throw new Error(`${label} bits/refs do not match its BoC`);
  }
  if (record.cellHash !== hash) throw new Error(`${label} cellHash does not match its BoC`);
  if (record.bocSha256 !== sha256Hex(Buffer.from(record.boc64, 'base64'))) {
    throw new Error(`${label} bocSha256 does not match its BoC`);
  }
  if (expectedCell && hash !== await expectedCell.hashHex()) {
    throw new Error(`${label} does not match the independently derived cell`);
  }
}

function addressViewMatches(actual, expectedRaw) {
  const parsed = parseTonAddress(expectedRaw);
  if (!parsed || !isRecord(actual) || normalizeTonAddress(actual.raw) !== expectedRaw) return false;
  const friendly = [
    formatTonAddress(parsed.workchain, parsed.hash, { bounceable: true, testOnly: false }),
    formatTonAddress(parsed.workchain, parsed.hash, { bounceable: true, testOnly: true }),
  ];
  const nonBounceable = [
    formatTonAddress(parsed.workchain, parsed.hash, { bounceable: false, testOnly: false }),
    formatTonAddress(parsed.workchain, parsed.hash, { bounceable: false, testOnly: true }),
  ];
  return friendly.includes(actual.friendly) && nonBounceable.includes(actual.nonBounceable);
}

async function readArtifactsForVerifier(contractsDir) {
  const dir = resolve(contractsDir);
  const artifacts = {};
  for (const name of BUNDLE_CODE_NAMES) {
    artifacts[name] = JSON.parse(await readFile(join(dir, 'build', `${name}.json`), 'utf8'));
  }
  return artifacts;
}

async function verifyBundlePayload(loadedBundle, normalized, contractsDir, report) {
  const errorsBefore = report.errors.length;
  // v2 is the five-step mainnet plan.  v1 is accepted only as historical
  // testnet evidence (docs/77); it must never be used for a mainnet broadcast.
  const isV2Mainnet = loadedBundle.schema === V175_DEPLOYMENT_SCHEMA && normalized.network === 'mainnet';
  const isV2Testnet = loadedBundle.schema === V175_DEPLOYMENT_SCHEMA && normalized.network === 'testnet';
  const isV2 = isV2Mainnet || isV2Testnet;
  const isLegacyTestnet = loadedBundle.schema === V175_DEPLOYMENT_SCHEMA_V1 && normalized.network === 'testnet';
  const payloadOk = (isV2 || isLegacyTestnet)
    && loadedBundle.mode === 'UNSIGNED_PLAN_ONLY'
    && isRecord(loadedBundle.executionPolicy)
    && loadedBundle.executionPolicy.dryRun === true
    && loadedBundle.executionPolicy.signing === false
    && loadedBundle.executionPolicy.broadcast === false
    && loadedBundle.executionPolicy.networkAccess === false
    && loadedBundle.executionPolicy.walletRequired === false
    && loadedBundle.inputs?.metadataUri === V175_MAINNET_METADATA_URI
    && /^[0-9a-f]{64}$/.test(String(loadedBundle.inputs?.rolesSha256 || ''))
    && HASH_RE.test(String(loadedBundle.planHash || ''));
  addCheck(report, 'bundle.planSchemaAndPolicy', payloadOk);
  if (!payloadOk) {
    recordError(report, 'BUNDLE_PLAN_SCHEMA_MISMATCH',
      'bundle must be a complete unsigned v17.5 plan (v2 mainnet or legacy v1 testnet evidence) with the fixed metadata URI and closed execution policy');
  }

  const hashCopy = { ...loadedBundle };
  delete hashCopy.planHash;
  const computedPlanHash = sha256Hex(Buffer.from(JSON.stringify(hashCopy)));
  const planHashOk = computedPlanHash === loadedBundle.planHash;
  addCheck(report, 'bundle.planHash', planHashOk, {
    stored: loadedBundle.planHash || null,
    computed: computedPlanHash,
  });
  if (!planHashOk) recordError(report, 'BUNDLE_PLAN_HASH_MISMATCH', 'bundle content does not match planHash');

  let artifacts;
  try {
    artifacts = await readArtifactsForVerifier(contractsDir);
  } catch (error) {
    recordError(report, 'BUNDLE_ARTIFACT_UNREADABLE', `cannot reload verified artifacts: ${error.message}`);
    return;
  }

  const codeOk = BUNDLE_CODE_NAMES.every((name) => {
    const entry = loadedBundle.code?.[name];
    return isRecord(entry)
      && entry.codeBoc64 === artifacts[name].code_boc64
      && entry.codeHash === PINNED_CODE_HASH[name].toLowerCase()
      && entry.version === PINNED_VERSION[name]
      && loadedBundle.inputs?.codeBocSha256?.[name]
        === sha256Hex(Buffer.from(entry.codeBoc64, 'base64'));
  });
  addCheck(report, 'bundle.codeArtifacts', codeOk);
  if (!codeOk) {
    recordError(report, 'BUNDLE_CODE_ARTIFACT_MISMATCH',
      'bundle code BoCs, hashes, versions or digests do not match the pinned v17.5 artifacts');
  }

  const roles = normalized.roles;
  let masterRaw;
  let controllerRaw;
  let masterData;
  let controllerData;
  let masterInit;
  let controllerInit;
  try {
    masterData = buildJettonMasterData({ admin: roles.treasury, metadataUri: normalized.metadataUri });
    masterInit = buildStateInit(artifacts.JettonMaster, masterData);
    masterRaw = `0:${await masterInit.hashHex()}`;
    controllerData = buildRoundControllerData({
      keeper: roles.keeper,
      roundOpener: roles.roundOpener,
      teamWallet: roles.teamWallet,
      treasury: roles.treasury,
      jettonMaster: masterRaw,
      params: V175_FIXED_MAINNET,
      jettonWalletCode: artifacts.JettonWallet,
      ticketCode: artifacts.StakeTicket,
    });
    controllerInit = buildStateInit(artifacts.RoundController, controllerData);
    controllerRaw = `0:${await controllerInit.hashHex()}`;
  } catch (error) {
    recordError(report, 'BUNDLE_CONTRACT_DERIVATION_FAILED', error.message);
    return;
  }

  const contractsOk = addressViewMatches(loadedBundle.addresses?.jettonMaster, masterRaw)
    && addressViewMatches(loadedBundle.addresses?.roundController, controllerRaw)
    && addressViewMatches(loadedBundle.contracts?.jettonMaster?.address, masterRaw)
    && addressViewMatches(loadedBundle.contracts?.roundController?.address, controllerRaw);
  addCheck(report, 'bundle.contractAddresses', contractsOk, {
    jettonMaster: masterRaw,
    roundController: controllerRaw,
  });
  if (!contractsOk) {
    recordError(report, 'BUNDLE_CONTRACT_ADDRESS_MISMATCH',
      'bundle contract addresses do not match StateInit derived from the pinned artifacts and roles');
  }

  const contractCells = [
    ['contracts.jettonMaster.codeBoc64', loadedBundle.contracts?.jettonMaster?.codeBoc64,
      artifacts.JettonMaster.code_boc64],
  ];
  const contractCodeOk = loadedBundle.contracts?.jettonMaster?.codeBoc64 === artifacts.JettonMaster.code_boc64
    && loadedBundle.contracts?.roundController?.codeBoc64 === artifacts.RoundController.code_boc64
    && loadedBundle.contracts?.jettonMaster?.codeHash?.toLowerCase() === PINNED_CODE_HASH.JettonMaster.toLowerCase()
    && loadedBundle.contracts?.roundController?.codeHash?.toLowerCase() === PINNED_CODE_HASH.RoundController.toLowerCase()
    && contractCells.every(([, actual, expected]) => actual === expected);
  addCheck(report, 'bundle.contractCode', contractCodeOk);
  if (!contractCodeOk) {
    recordError(report, 'BUNDLE_CONTRACT_CODE_MISMATCH',
      'bundle contract code does not match the pinned v17.5 JettonMaster/RoundController artifacts');
  }

  const cellChecks = [
    ['contracts.jettonMaster.data', loadedBundle.contracts?.jettonMaster?.data, masterData],
    ['contracts.jettonMaster.stateInit', loadedBundle.contracts?.jettonMaster?.stateInit, masterInit],
    ['contracts.roundController.data', loadedBundle.contracts?.roundController?.data, controllerData],
    ['contracts.roundController.stateInit', loadedBundle.contracts?.roundController?.stateInit, controllerInit],
  ];
  for (const [label, record, expected] of cellChecks) {
    try {
      await checkCellSummary(record, expected, label);
    } catch (error) {
      recordError(report, 'BUNDLE_CONTRACT_CELL_MISMATCH', error.message);
    }
  }
  addCheck(report, 'bundle.contractCells', report.errors.length === errorsBefore
    || !report.errors.slice(errorsBefore).some((error) => error.code === 'BUNDLE_CONTRACT_CELL_MISMATCH'));

  const treasuryWalletRaw = await pinnedWalletAddress({ owner: roles.treasury, jettonMaster: masterRaw });
  const controllerWalletRaw = await pinnedWalletAddress({ owner: controllerRaw, jettonMaster: masterRaw });
  const walletAddressesOk = addressViewMatches(loadedBundle.addresses?.treasuryJettonWallet, treasuryWalletRaw)
    && addressViewMatches(loadedBundle.addresses?.controllerJettonWallet, controllerWalletRaw);
  addCheck(report, 'bundle.derivedWalletAddresses', walletAddressesOk, {
    treasuryJettonWallet: treasuryWalletRaw,
    controllerJettonWallet: controllerWalletRaw,
  });
  if (!walletAddressesOk) {
    recordError(report, 'BUNDLE_WALLET_ADDRESS_MISMATCH',
      'bundle treasury/controller JettonWallet addresses do not match sharded v17.5 derivation');
  }

  const economics = loadedBundle.parameters?.economics || {};
  const timing = loadedBundle.parameters?.timing || {};
  const parametersOk = String(economics.p0UsdE8) === V175_FIXED_MAINNET.p0UsdE8
    && String(economics.minStakeRaw) === V175_FIXED_MAINNET.minStakeRaw
    && String(economics.totalSupplyRaw) === V175_FIXED_MAINNET.totalSupplyRaw
    && String(economics.rewardPoolRaw) === V175_FIXED_MAINNET.rewardPoolRaw
    && String(economics.teamPoolRaw) === V175_FIXED_MAINNET.teamPoolRaw
    && String(economics.totalPoolRaw) === V175_FIXED_MAINNET.totalPoolRaw
    && Number(economics.scheduledRounds) === 2435
    && Number(economics.maxRewardMultiplier) === 5
    && Number(economics.immediateBps) === 2000
    && Object.entries(EXPECTED_TIMING).every(([key, value]) => Number(timing[key]) === value);
  addCheck(report, 'bundle.parameters', parametersOk);
  if (!parametersOk) recordError(report, 'BUNDLE_PARAMETER_MISMATCH', 'bundle economics/timing differ from the fixed v17.5 deployment');

  const operations = loadedBundle.operations || {};
  const mintBody = buildMintOnceBody({ recipient: roles.treasury });
  const dropBody = buildDropMinterAdminBody();
  const topUpBody = buildTopUpPoolBody();
  const topUpTransferBody = buildTopUpPoolTransferBody({
    transferRecipient: controllerRaw,
    sendExcessesTo: roles.treasury,
    topUpBody,
  });
  try {
    await checkCellSummary(operations.mintOnce?.body, mintBody, 'operations.mintOnce.body');
    await checkCellSummary(operations.dropMinterAdmin?.body, dropBody, 'operations.dropMinterAdmin.body');
    await checkCellSummary(operations.topUpPool?.body, topUpBody, 'operations.topUpPool.body');
    await checkCellSummary(operations.topUpPool?.delivery?.body, topUpTransferBody, 'operations.topUpPool.delivery.body');
  } catch (error) {
    recordError(report, 'BUNDLE_OPERATION_BODY_MISMATCH', error.message);
  }
  const operationsOk = normalizeTonAddress(operations.mintOnce?.to?.raw) === masterRaw
    && normalizeTonAddress(operations.mintOnce?.from) === roles.treasury
    && String(operations.mintOnce?.queryId) === V175_FIXED_MAINNET.mintQueryId
    && String(operations.mintOnce?.fields?.jettonAmountRaw) === V175_FIXED_MAINNET.totalSupplyRaw
    && normalizeTonAddress(operations.dropMinterAdmin?.to?.raw) === masterRaw
    && normalizeTonAddress(operations.dropMinterAdmin?.from) === roles.treasury
    && String(operations.dropMinterAdmin?.queryId) === V175_FIXED_MAINNET.dropQueryId
    && normalizeTonAddress(operations.topUpPool?.to?.raw) === controllerRaw
    && normalizeTonAddress(operations.topUpPool?.from) === roles.treasury
    && normalizeTonAddress(operations.topUpPool?.sendFromJettonWallet?.raw) === treasuryWalletRaw
    && String(operations.topUpPool?.fields?.rewardRaw) === V175_FIXED_MAINNET.rewardPoolRaw
    && String(operations.topUpPool?.fields?.teamRaw) === V175_FIXED_MAINNET.teamPoolRaw
    && String(operations.topUpPool?.fields?.jettonAmountRaw) === V175_FIXED_MAINNET.totalPoolRaw
    && !report.errors.some((error) => error.code === 'BUNDLE_OPERATION_BODY_MISMATCH');
  addCheck(report, 'bundle.operations', operationsOk);
  if (!operationsOk && !report.errors.some((error) => error.code === 'BUNDLE_OPERATION_BODY_MISMATCH')) {
    recordError(report, 'BUNDLE_OPERATION_MISMATCH', 'bundle operation recipients, fields or query IDs are invalid');
  }

  const deploymentOrder = Array.isArray(loadedBundle.deploymentOrder) ? loadedBundle.deploymentOrder : [];
  const initBody = cellFromBits((0xd372158c).toString(2).padStart(32, '0'));
  let deploymentOrderOk = deploymentOrder.length === 2;
  try {
    if (deploymentOrderOk) {
      const first = deploymentOrder[0];
      const second = deploymentOrder[1];
      await checkCellSummary(first?.stateInit, masterInit, 'deploymentOrder[0].stateInit');
      await checkCellSummary(second?.stateInit, controllerInit, 'deploymentOrder[1].stateInit');
      await checkCellSummary(first?.initBody, initBody, 'deploymentOrder[0].initBody');
      await checkCellSummary(second?.initBody, initBody, 'deploymentOrder[1].initBody');
      deploymentOrderOk = first.action === 'deploy-contract'
        && first.contract === 'JettonMaster'
        && normalizeTonAddress(first.from) === roles.deployer
        && normalizeTonAddress(first.to?.raw) === masterRaw
        && second.action === 'deploy-contract'
        && second.contract === 'RoundController'
        && normalizeTonAddress(second.from) === roles.deployer
        && normalizeTonAddress(second.to?.raw) === controllerRaw;
    }
  } catch (error) {
    deploymentOrderOk = false;
    recordError(report, 'BUNDLE_DEPLOYMENT_ORDER_MISMATCH', error.message);
  }
  addCheck(report, 'bundle.deploymentOrder', deploymentOrderOk);
  if (!deploymentOrderOk && !report.errors.some((error) => error.code === 'BUNDLE_DEPLOYMENT_ORDER_MISMATCH')) {
    recordError(report, 'BUNDLE_DEPLOYMENT_ORDER_MISMATCH',
      'deployment order must contain the two exact deployer-sent v17.5 StateInit deployments');
  }

  if (isV2) {
    let expectedSteps = null;
    try {
      expectedSteps = await buildV175StepRecords({
        roles,
        masterRaw,
        controllerRaw,
        treasuryWalletRaw,
        controllerWalletRaw,
        masterStateInit: masterInit,
        controllerStateInit: controllerInit,
        mintBody,
        dropBody,
        topUpBody,
        topUpTransferBody,
        metadataCellHash: await buildOnchainMetadataCell(normalized.metadataUri).hashHex(),
        walletCodeHash: PINNED_CODE_HASH.JettonWallet.toLowerCase(),
        ticketCodeHash: PINNED_CODE_HASH.StakeTicket.toLowerCase(),
        params: V175_FIXED_MAINNET,
      });
    } catch (error) {
      recordError(report, 'BUNDLE_STEPS_BUILD_FAILED', `cannot rebuild expected five steps: ${error.message}`);
    }
    const steps = Array.isArray(loadedBundle.steps) ? loadedBundle.steps : [];
    let stepsOk = Boolean(expectedSteps) && steps.length === 5;
    if (stepsOk) {
      for (let i = 0; i < 5; i += 1) {
        if (!isDeepStrictEqual(steps[i], expectedSteps[i])) {
          stepsOk = false;
          recordError(report, 'BUNDLE_STEPS_MISMATCH',
            `steps[${i}] must equal the independently rebuilt step ${expectedSteps[i].step} (${expectedSteps[i].id})`);
          break;
        }
      }
    } else if (Boolean(expectedSteps)) {
      recordError(report, 'BUNDLE_STEPS_MISMATCH', 'mainnet v2 plan must contain exactly the five ordered steps');
    }
    addCheck(report, 'bundle.steps', stepsOk, { count: steps.length });

    const expectedExecution = {
      schema: V175_MAINNET_EXECUTION.schema,
      network: normalized.network,
      globalId: normalized.network === 'testnet' ? -3 : V175_MAINNET_EXECUTION.globalId,
      perSendBalanceReserveNano: V175_MAINNET_EXECUTION.perSendBalanceReserveNano,
      steps: V175_MAINNET_EXECUTION.steps.map((item) => ({ ...item, dependsOn: [...item.dependsOn] })),
    };
    const executionOk = isDeepStrictEqual(loadedBundle.parameters?.execution, expectedExecution);
    addCheck(report, 'bundle.executionParameters', executionOk);
    if (!executionOk) {
      recordError(report, 'BUNDLE_EXECUTION_PARAMETERS_MISMATCH',
        'parameters.execution must equal the canonical v17.5 mainnet execution parameter set');
    }
    const expectedBudget = computeExecutionBudget(normalized.network === 'testnet'
      ? { ...V175_MAINNET_EXECUTION, network: 'testnet', globalId: -3 }
      : V175_MAINNET_EXECUTION);
    const budgetOk = isDeepStrictEqual(loadedBundle.budget, JSON.parse(JSON.stringify(expectedBudget)));
    addCheck(report, 'bundle.executionBudget', budgetOk);
    if (!budgetOk) {
      recordError(report, 'BUNDLE_EXECUTION_BUDGET_MISMATCH',
        'budget must equal the reproducible budget derived from the canonical execution parameters');
    }
  } else {
    // Legacy v1 testnet evidence never carries the five-step mainnet records.
    const legacyHasMainnetSteps = Array.isArray(loadedBundle.steps) && loadedBundle.steps.length > 0;
    addCheck(report, 'bundle.legacyTestnetOnly', !legacyHasMainnetSteps && !isV2Mainnet);
    if (legacyHasMainnetSteps) {
      recordError(report, 'BUNDLE_LEGACY_HAS_STEPS', 'legacy testnet evidence must not contain mainnet execution steps');
    }
  }
}

async function addressStack(address) {
  return ['slice', { bytes: await serializeBoc(cellFromBits(encodeAddressBits(address))) }];
}

function stackCell(item, label) {
  if (!Array.isArray(item) || item[0] !== 'cell') throw new Error(`${label} must be a cell stack item`);
  const bytes = typeof item[1] === 'string' ? item[1] : item[1]?.bytes;
  if (typeof bytes !== 'string' || !bytes) throw new Error(`${label} is missing BoC bytes`);
  const roots = parseBoc(bytes);
  if (roots.length !== 1) throw new Error(`${label} BoC must have exactly one root`);
  return roots[0];
}

function withDetail(value, fields) {
  return Object.fromEntries(fields.map((field) => [field, typeof value?.[field] === 'bigint'
    ? value[field].toString() : value?.[field]]));
}

async function verifyMaster(tc, normalized, report) {
  const master = normalized.contracts.jettonMaster.address;
  const account = await tc.fetchWalletAccountState(master);
  if (account.state !== 'active' || !account.codeBoc) throw new Error('JettonMaster account is not active');
  await verifyV174CodeHash(account.codeBoc, V175_CODE.jettonMaster, 'JettonMaster');
  addCheck(report, 'jettonMaster.code', true, { codeHash: V175_CODE.jettonMaster });

  const state = await tc.fetchJettonMasterState(master);
  const stateOk = state.totalSupplyRaw === normalized.expected.totalSupplyRaw
    && state.mintable === false && state.adminAddress === null && state.adminRenounced === true;
  addCheck(report, 'jettonMaster.state', stateOk, withDetail(state, ['totalSupplyRaw', 'mintable', 'adminAddress', 'adminRenounced']));
  if (!stateOk) {
    recordError(report, 'JETTON_MASTER_STATE_MISMATCH',
      'master must have exact 10B supply, no active admin and permanently renounced mint authority');
  }

  const total = decodeGetterResult('get_total_supply', await tc.runGetMethod(master, 'get_total_supply'));
  const totalText = String(total);
  const totalOk = totalText === normalized.expected.totalSupplyRaw;
  addCheck(report, 'jettonMaster.totalSupplyGetter', totalOk, { totalSupplyRaw: totalText });
  if (!totalOk) recordError(report, 'TOTAL_SUPPLY_GETTER_MISMATCH', `get_total_supply=${totalText}`);

  const dataStack = await tc.runGetMethod(master, 'get_jetton_data');
  if (!Array.isArray(dataStack) || dataStack.length !== 5) {
    recordError(report, 'JETTON_MASTER_DATA_SHAPE', 'get_jetton_data must return five stack entries');
    return;
  }
  const expectedMetadata = buildOnchainMetadataCell(normalized.metadataUri);
  const content = stackCell(dataStack[3], 'get_jetton_data.jetton_content');
  const walletCode = stackCell(dataStack[4], 'get_jetton_data.jetton_wallet_code');
  const contentHash = await content.hashHex();
  const metadataHash = await expectedMetadata.hashHex();
  const walletCodeHash = await walletCode.hashHex();
  const contentCodeOk = contentHash === metadataHash
    && walletCodeHash === V175_CODE.jettonWallet.toLowerCase();
  addCheck(report, 'jettonMaster.metadataAndWalletCode', contentCodeOk, {
    metadataCellHash: contentHash,
    expectedMetadataCellHash: metadataHash,
    walletCodeHash,
  });
  if (!contentCodeOk) {
    recordError(report, 'JETTON_MASTER_CONTENT_MISMATCH',
      'on-chain TEP-64 metadata cell or embedded JettonWallet code does not match the reviewed v17.5 plan');
  }
}

async function verifyController(tc, chainReader, normalized, report) {
  const controller = normalized.contracts.roundController.address;
  const account = await tc.fetchWalletAccountState(controller);
  if (account.state !== 'active' || !account.codeBoc) throw new Error('RoundController account is not active');
  await verifyV174CodeHash(account.codeBoc, V175_CODE.roundController, 'RoundController');
  addCheck(report, 'roundController.code', true, { codeHash: V175_CODE.roundController });

  const snapshot = await chainReader.readProtocolAndPool();
  const storage = snapshot.controllerStorage;
  const snapshotIdentityOk = snapshot.protocolVersion === 'v17.5'
    && snapshot.serviceVersion === '17.5.0'
    && snapshot.codeHash === V175_CODE.roundController
    && snapshot.codeVerified === true;
  addCheck(report, 'roundController.snapshotIdentity', snapshotIdentityOk, {
    protocolVersion: snapshot.protocolVersion,
    serviceVersion: snapshot.serviceVersion,
    codeHash: snapshot.codeHash,
    codeVerified: snapshot.codeVerified,
  });
  if (!snapshotIdentityOk) {
    recordError(report, 'CONTROLLER_SNAPSHOT_IDENTITY_MISMATCH',
      'controller snapshot is not the verified v17.5 RoundController');
  }
  const roleConfigOk = storage.keeper === normalized.roles.keeper
    && storage.roundOpener === normalized.roles.roundOpener
    && storage.jettonMaster === normalized.contracts.jettonMaster.address
    && storage.treasury === normalized.roles.treasury
    && String(storage.economics?.teamWallet) === normalized.roles.teamWallet;
  addCheck(report, 'roundController.storageConfig', roleConfigOk, {
    keeper: storage.keeper,
    roundOpener: storage.roundOpener,
    jettonMaster: storage.jettonMaster,
    treasury: storage.treasury,
    teamWallet: storage.economics?.teamWallet ?? null,
  });
  if (!roleConfigOk) {
    recordError(report, 'CONTROLLER_CONFIG_MISMATCH',
      'controller keeper/opener/master/treasury/teamWallet do not match the bundle');
  }

  const timing = storage.timing || {};
  const timingOk = Object.entries(EXPECTED_TIMING).every(([key, value]) => Number(timing[key]) === value)
    && String(storage.economics?.p0UsdE8) === '116000'
    && String(storage.economics?.minStakeRaw) === '100000000000';
  addCheck(report, 'roundController.economicsTiming', timingOk, { timing, economics: storage.economics });
  if (!timingOk) {
    recordError(report, 'CONTROLLER_ECON_TIMING_MISMATCH', 'econ/timing differs from the reviewed mainnet v17.5 values');
  }

  const protocol = snapshot.protocolState || {};
  const schedule = snapshot.poolSchedule || {};
  const budget = snapshot.rewardPoolBudget || {};
  const poolOk = String(protocol.currentRoundId) === '0'
    && String(protocol.successCount) === '0'
    && String(protocol.poolRemainingRaw) === normalized.expected.rewardPoolRaw
    && String(protocol.carryRaw) === '0'
    && String(protocol.teamPoolRemainingRaw) === normalized.expected.teamPoolRaw
    && String(protocol.teamCarryRaw) === '0'
    && String(protocol.lastSuccessAt) === '0'
    && String(protocol.endAt) === '0'
    && String(protocol.pendingTeamReleaseRaw) === '0'
    && String(protocol.pendingBurnRaw) === '0'
    && String(schedule.scheduledRounds) === '2435'
    && String(schedule.scheduledSettled) === '0'
    && String(schedule.remainingSlots) === '2435'
    && schedule.roundActive === false
    && schedule.carryOnly === false
    && String(budget.rewardFundedRaw) === normalized.expected.rewardPoolRaw
    && String(budget.teamFundedRaw) === normalized.expected.teamPoolRaw
    && String(budget.baseRaw) === '2874743326488706'
    && String(budget.teamBaseRaw) === '492813141683778'
    && String(budget.budgetCarryRaw) === '0';
  addCheck(report, 'roundController.pools', poolOk, {
    protocolState: protocol,
    poolSchedule: schedule,
    rewardPoolBudget: budget,
  });
  if (!poolOk) {
    recordError(report, 'CONTROLLER_POOL_MISMATCH',
      'controller is not in the post-deployment 7B/1.2B funded state with all 2,435 slots open');
  }

  const governance = decodeGetterResult(
    'get_governance_config',
    await tc.runGetMethod(controller, 'get_governance_config'),
  );
  const governanceOk = governance.keeper === normalized.roles.keeper
    && governance.roundOpener === normalized.roles.roundOpener
    && governance.teamWallet === normalized.roles.teamWallet
    && governance.treasury === normalized.roles.treasury
    && Number(governance.roleTimelockSeconds) === EXPECTED_TIMING.roleTimelockSeconds
    && Number(governance.abortTimeoutSeconds) === EXPECTED_TIMING.abortTimeoutSeconds;
  addCheck(report, 'roundController.governanceGetter', governanceOk, governance);
  if (!governanceOk) {
    recordError(report, 'GOVERNANCE_GETTER_MISMATCH', 'get_governance_config does not match the bundle');
  }

  const pendingRoleUpdate = decodeGetterResult(
    'get_pending_role_update',
    await tc.runGetMethod(controller, 'get_pending_role_update'),
  );
  const auxFlags = storage.auxFlags || null;
  const pristineAuxOk = pendingRoleUpdate === null
    && auxFlags !== null
    && Number(auxFlags.nextPayoutId) === 0
    && auxFlags.pendingRoleUpdate === false
    && auxFlags.inFlightPayouts === false
    && auxFlags.failedPayouts === false
    && auxFlags.pendingTicketConfirms === false
    && auxFlags.pendingDepositRecords === false;
  addCheck(report, 'roundController.pristineAux', pristineAuxOk, {
    pendingRoleUpdate: pendingRoleUpdate === null ? null : 'PRESENT',
    auxFlags,
  });
  if (!pristineAuxOk) {
    recordError(report, 'CONTROLLER_AUX_NOT_PRISTINE',
      'controller has a pending role update, payout, ticket confirmation or deposit record');
  }
}

async function verifyWallet(tc, master, owner, expectedBalanceRaw, allowUninitialized, report, label) {
  const derived = await pinnedWalletAddress({ owner, jettonMaster: master });
  const returned = decodeGetterResult(
    'get_wallet_address',
    await tc.runGetMethod(master, 'get_wallet_address', [await addressStack(owner)]),
  );
  if (returned !== derived) {
    recordError(report, 'JETTON_WALLET_DERIVATION_MISMATCH', `${label} get_wallet_address=${returned}, derived=${derived}`);
    return { owner, address: derived, state: 'derivation_failed', balanceRaw: null };
  }
  const account = await tc.fetchWalletAccountState(derived);
  if (account.state === 'uninitialized' && allowUninitialized) {
    if (expectedBalanceRaw !== null && expectedBalanceRaw !== '0') {
      recordError(report, 'JETTON_WALLET_MISSING', `${label} wallet must exist with balance ${expectedBalanceRaw}`);
    }
    return { owner, address: derived, state: account.state, balanceRaw: '0' };
  }
  if (account.state !== 'active' || !account.codeBoc) {
    recordError(report, 'JETTON_WALLET_NOT_ACTIVE', `${label} jetton wallet is ${account.state}`);
    return { owner, address: derived, state: account.state, balanceRaw: null };
  }
  await verifyV174CodeHash(account.codeBoc, V175_CODE.jettonWallet, `${label}.JettonWallet`);
  const data = decodeGetterResult(
    'get_wallet_data',
    await tc.runGetMethod(derived, 'get_wallet_data'),
  );
  const codeHash = await data.jettonWalletCode.hashHex();
  const identityOk = data.ownerAddress === owner && data.minterAddress === master
    && codeHash === V175_CODE.jettonWallet;
  if (!identityOk) {
    recordError(report, 'JETTON_WALLET_IDENTITY_MISMATCH', `${label} wallet owner/minter/code mismatch`);
  }
  const balanceRaw = String(data.jettonBalance);
  if (expectedBalanceRaw !== null && balanceRaw !== expectedBalanceRaw) {
    recordError(report, 'JETTON_BALANCE_MISMATCH',
      `${label} balance=${balanceRaw}, expected=${expectedBalanceRaw}`);
  }
  return { owner, address: derived, state: account.state, balanceRaw, codeHash };
}

async function verifyWallets(tc, normalized, report) {
  const master = normalized.contracts.jettonMaster.address;
  const controller = normalized.contracts.roundController.address;
  const wallets = [];
  wallets.push(await verifyWallet(tc, master, normalized.roles.treasury, '1800000000000000000', false, report, 'treasury'));
  wallets.push(await verifyWallet(tc, master, controller, '8200000000000000000', false, report, 'roundController'));
  for (const role of OPTIONAL_WALLET_OWNERS) {
    wallets.push(await verifyWallet(tc, master, normalized.roles[role], '0', true, report, role));
  }
  const sum = wallets.reduce((total, item) => total + BigInt(item.balanceRaw || '0'), 0n);
  const conservationOk = sum === BigInt(normalized.expected.totalSupplyRaw);
  addCheck(report, 'jettonWallets.initialDistribution', conservationOk, {
    totalSupplyRaw: normalized.expected.totalSupplyRaw,
    accountedBalanceRaw: sum.toString(),
    wallets,
  });
  if (!conservationOk) {
    recordError(report, 'INITIAL_DISTRIBUTION_MISMATCH',
      `accounted role-wallet supply ${sum} != total supply ${normalized.expected.totalSupplyRaw}`);
  }
}

function resolveApiKey(network, env) {
  const specific = network === 'testnet' ? env.TONCENTER_TESTNET_API_KEY : env.TONCENTER_MAINNET_API_KEY;
  return specific || env.TONCENTER_API_KEY || env.A9_TONCENTER_API_KEY || '';
}

/**
 * Verify a v17.5 unsigned deployment bundle.
 * `rpc` defaults to false. Passing a fake `tonCenter`/`chainReader` is for offline tests.
 */
export async function verifyV175Deployment({
  bundle,
  bundlePath = null,
  rolesPath = null,
  contractsDir = join(REPO, 'contracts/v17.5'),
  rpc = false,
  tonCenter = null,
  chainReader = null,
  apiBase = null,
  apiKey = null,
  env = process.env,
} = {}) {
  const report = {
    schema: 'a9-v175-deployment-verify/1',
    mode: rpc ? 'rpc' : 'offline',
    ok: false,
    network: null,
    protocolVersion: null,
    errors: [],
    warnings: [],
    checks: [],
    summary: null,
  };
  let loadedBundle = bundle;
  if (!loadedBundle && bundlePath) {
    try {
      loadedBundle = JSON.parse(await readFile(resolve(bundlePath), 'utf8'));
    } catch (error) {
      recordError(report, 'BUNDLE_UNREADABLE', `cannot read bundle: ${error.message}`);
      return report;
    }
  }
  if (!loadedBundle || typeof loadedBundle !== 'object' || Array.isArray(loadedBundle)) {
    recordError(report, 'BUNDLE_INVALID', 'bundle must be a JSON object');
    return report;
  }
  const signedFindings = scanSignedMaterial(loadedBundle);
  addCheck(report, 'bundle.unsigned', signedFindings.length === 0, signedFindings);
  if (signedFindings.length) {
    recordError(report, 'SIGNED_BUNDLE_REJECTED', signedFindings.join('; '));
  }

  const normalized = normalizeBundle(loadedBundle);
  if (rolesPath) {
    try {
      applyRoleFile(normalized, JSON.parse(await readFile(resolve(rolesPath), 'utf8')));
    } catch (error) {
      recordError(report, 'ROLE_FILE_UNREADABLE', `cannot read expected roles: ${error.message}`);
    }
  }
  report.network = normalized.network || null;
  report.protocolVersion = normalized.protocolVersion || null;
  report.summary = {
    metadataUri: normalized.metadataUri || null,
    roles: normalized.roles,
    contracts: {
      jettonMaster: normalized.contracts.jettonMaster.address,
      roundController: normalized.contracts.roundController.address,
    },
    expected: normalized.expected,
  };

  const artifacts = await verifyArtifacts(contractsDir);
  addCheck(report, 'artifacts.v175', artifacts.ok, artifacts.errors);
  if (!artifacts.ok) {
    for (const message of artifacts.errors) recordError(report, 'ARTIFACT_VERIFY_FAILED', message);
  }
  validateNormalized(normalized, report);
  if (report.errors.length) return report;
  await verifyBundlePayload(loadedBundle, normalized, contractsDir, report);
  if (report.errors.length) return report;

  if (!rpc) {
    addCheck(report, 'offline.bundleShape', true, {
      roles: Object.keys(normalized.roles).length,
      contracts: Object.keys(normalized.contracts).length,
    });
    addCheck(report, 'offline.noNetwork', true, { rpcEnabled: false });
    report.ok = report.errors.length === 0;
    return report;
  }

  let tc = tonCenter;
  if (!tc) {
    const base = apiBase || (normalized.network === 'testnet'
      ? 'https://testnet.toncenter.com/api/v2'
      : 'https://toncenter.com/api/v2');
    tc = new TonCenterClient({
      apiBase: base,
      protocolVersion: 'v17.5',
      testnet: normalized.network === 'testnet',
      apiKey: apiKey === null ? resolveApiKey(normalized.network, env) : apiKey,
    });
  }
  let reader = chainReader;
  if (!reader) {
    reader = createV175ChainReader({
      tonCenter: tc,
      network: normalized.network,
      roundController: normalized.contracts.roundController.address,
      jettonMaster: normalized.contracts.jettonMaster.address,
      teamWallet: normalized.roles.teamWallet,
      nowSec: () => Math.floor(Date.now() / 1000),
    });
  }

  const run = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      const code = String(error?.code || 'RPC_VERIFY_FAILED');
      recordError(report, code, `${name}: ${error?.message || error}`);
    }
  };
  await run('jettonMaster', () => verifyMaster(tc, normalized, report));
  await run('roundController', () => verifyController(tc, reader, normalized, report));
  await run('jettonWallets', () => verifyWallets(tc, normalized, report));
  report.ok = report.errors.length === 0;
  return report;
}

function cliArg(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function printHuman(report) {
  console.log(`A9 v17.5 deployment verification: ${report.ok ? 'OK' : 'FAILED'} (${report.mode})`);
  if (report.network) console.log(`network: ${report.network}`);
  if (report.protocolVersion) console.log(`protocolVersion: ${report.protocolVersion}`);
  for (const check of report.checks) {
    console.log(`  ${check.ok ? 'ok' : 'FAIL'} ${check.name}`);
  }
  if (report.summary?.contracts?.jettonMaster) console.log(`jettonMaster: ${report.summary.contracts.jettonMaster}`);
  if (report.summary?.contracts?.roundController) console.log(`roundController: ${report.summary.contracts.roundController}`);
  for (const warning of report.warnings) console.log(`warning [${warning.code}]: ${warning.message}`);
  for (const error of report.errors) console.log(`error [${error.code}]: ${error.message}`);
}

export function serializeV175VerificationReport(report) {
  return JSON.stringify(
    report,
    (_key, value) => typeof value === 'bigint' ? value.toString() : value,
    2,
  );
}

function usage() {
  return [
    'Usage: node operations/verify-v175-deployment.mjs --bundle <unsigned.json> [options]',
    '',
    'Options:',
    '  --rpc                 Read TON via TonCenter getters (default: offline, no network)',
    '  --roles <file>        Expected owner role file; overrides bundle role/material expectations',
    '  --contracts <dir>     v17.5 artifact directory (default: contracts/v17.5)',
    '  --api-base <url>      TonCenter v2 API base used only with --rpc',
    '  --api-key-env <name>  Read the TonCenter key from this environment variable',
    '  --json                Print the full machine-readable report',
    '  --help                Show this help',
    '',
    'Set TONCENTER_MAINNET_API_KEY / TONCENTER_TESTNET_API_KEY for normal --rpc use.',
    'This command is read-only and never signs or sends transactions.',
  ].join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(usage());
    process.exitCode = 0;
  } else {
    const bundlePath = cliArg(args, '--bundle');
    if (!bundlePath) {
      console.error('--bundle <unsigned.json> is required');
      console.error(usage());
      process.exitCode = 2;
    } else {
      const apiKeyEnv = cliArg(args, '--api-key-env');
      const report = await verifyV175Deployment({
        bundlePath,
        rolesPath: cliArg(args, '--roles'),
        contractsDir: resolve(cliArg(args, '--contracts') || join(REPO, 'contracts/v17.5')),
        rpc: args.includes('--rpc'),
        apiBase: cliArg(args, '--api-base'),
        apiKey: apiKeyEnv ? (process.env[apiKeyEnv] || '') : null,
      });
      if (args.includes('--json')) console.log(serializeV175VerificationReport(report));
      else printHuman(report);
      process.exitCode = report.ok ? 0 : 1;
    }
  }
}
