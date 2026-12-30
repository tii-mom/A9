#!/usr/bin/env node
// Offline generator for the private A9 v17.5 production Wrangler draft.
// Reads only reviewed repository files, writes no files, and never handles secrets/network.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { normalizeTonAddress, parseTonAddress } from '../../backend/src/ton-address.mjs';
import { A9_PRESALE_MIN_DEFAULT_RAW, inventoryThresholdErrors } from '../../backend/src/live-funds.mjs';
import {
  LAUNCH_STAGES,
  REQUIRED_GATE_OFF,
  validateLaunchGates,
  wranglerStageVars,
} from './config.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const TEMPLATE_PATH = resolve(REPO_ROOT, 'backend/wrangler.toml');
const ROLES_PATH = resolve(REPO_ROOT, 'operations/config/mainnet.roles.v175.json');
const MIGRATION_PATH = resolve(REPO_ROOT, 'backend/db/release/0001_a9_v175_bootstrap.sql');

export const PRODUCTION_NAMES = Object.freeze({
  workerName: 'a9-v175-prod-api',
  d1Name: 'a9-v175-prod-ledger',
  pagesName: 'a9-v175-prod-web',
});

export const BOOTSTRAP_MIGRATION = Object.freeze({
  path: 'backend/db/release/0001_a9_v175_bootstrap.sql',
  sourceRevision: '0729b7ee7c39aeeeba50eece0b197906b99c4559',
  source: ['backend/db/baseline.sql', 'backend/db/seed.sql'],
  name: '0001_a9_v175_bootstrap.sql',
  sha256: 'b66a2d70f6beaccc4f5bb64a556c67c698bcb1ef384f05615fa49fdac705a586',
  bytes: 58022,
});

// 生产 D1 正式增量迁移序列（严禁重写已应用的 0001，后续变更全部追加到 db/release/）。
export const RELEASE_MIGRATIONS = Object.freeze([
  BOOTSTRAP_MIGRATION,
  Object.freeze({
    path: 'backend/db/release/0002_presale_inbound_to_address.sql',
    source: ['backend/migrations/0047_presale_inbound_to_address.sql'],
    name: '0002_presale_inbound_to_address.sql',
    sha256: '025dd2e5971bfa62f73492686fdcd2924618365ffd9ca55b2491d75a09401a07',
    bytes: 134,
  }),
  Object.freeze({
    path: 'backend/db/release/0003_auth_session_tg_user_id.sql',
    source: ['backend/migrations/0048_auth_session_tg_user_id.sql'],
    name: '0003_auth_session_tg_user_id.sql',
    sha256: '4588f14776211fb1841a920f51e9f2d1f69371dd94cc5bd162aaa2971f2b4dcc',
    bytes: 135,
  }),
  Object.freeze({
    path: 'backend/db/release/0004_presale_gram_and_card_a9_reserves.sql',
    source: ['backend/migrations/0049_presale_gram_and_card_a9_reserves.sql'],
    name: '0004_presale_gram_and_card_a9_reserves.sql',
    sha256: '96fe644f625c4e8347ee8a26e107862d24914c2f28a50a8c5a4f610c050f2257',
    bytes: 1687,
  }),
]);

export const REQUIRED_CLOSED_GATES = REQUIRED_GATE_OFF;

export const EXPECTED_PRODUCTION_VARS = Object.freeze({
  A9_ENVIRONMENT: 'production',
  A9_PROTOCOL_VERSION: 'v17.5',
  A9_CHEST_REWARD_VERSION: 'blind-box-v3',
  A9_NETWORK: 'mainnet',
  A9_LAUNCH_STAGE: 'closed',
  A9_LIVE_FUNDS_ENABLED: '0',
  A9_PUBLIC_READ_ONLY: '1',
  A9_PILOT_MODE: 'allowlist',
  A9_PILOT_ALLOWLIST_WALLETS: '',
  A9_BRONZE_LAUNCH_ONLY: '0',
  A9_REQUIRE_RUNNER_HEARTBEAT: '1',
  // D-05: business hard stop (1,000,000 A9) and Runner executable floor (2,500 A9).
  // The hard stop is an AND condition with per-SKU requiredA9Raw, not a replacement.
  A9_HARD_STOP_A9_RAW: '1000000000000000',
  A9_PRESALE_MIN_A9_RAW: A9_PRESALE_MIN_DEFAULT_RAW.toString(),
  // D-03/D-07: reserve/gas-floor safety defaults and optional alert/webhook display
  // settings; all are non-secret defaults (no required Secrets added).
  A9_HOT_WALLET_MIN_GRAM_NANO: '100000000',
  A9_REFUND_RESERVE_BUFFER_NANO: '100000000',
  A9_ALERT_REFUND_RESERVE_REQUIRED: '1',
  A9_HOT_WALLET_ALERT_GRAM_NANO: '300000000',
  A9_PRESALE_ALERT_A9_RAW: '3000000000000000',
  A9_GRAM_RESERVE_MODE: 'gas-only',
  A9_STAKE_SECONDS: '86400', A9_EARLY_WINDOW_SECONDS: '21600',
  A9_OBS_SECONDS: '43200', A9_ABORT_TIMEOUT_SECONDS: '604800', A9_VESTING_SECONDS: '1209600',
  A9_ROUND_ORACLE_ENABLED: '0',
  TONCENTER_API_BASE: 'https://toncenter.com/api/v2',
  TONCENTER_V3_API_BASE: 'https://toncenter.com/api/v3',
  A9_TELEGRAM_WEBHOOK_URL: 'https://api.a9.lat/api/telegram/webhook',
  A9_PUBLIC_ORIGIN: 'https://app.a9.lat',
  A9_API_ORIGIN: 'https://api.a9.lat',
  A9_TON_PROOF_DOMAINS: 'app.a9.lat,a9.lat,www.a9.lat',
  A9_ALLOWED_ORIGINS: 'https://app.a9.lat,https://a9.lat,https://www.a9.lat',
  A9_TG_BOT_HANDLE: 'A9_TonBot',
});

export const PENDING_CONTRACT_PLACEHOLDERS = Object.freeze({
  jettonMaster: 'REPLACE_AFTER_V175_JETTON_MASTER_DEPLOY',
  roundController: 'REPLACE_AFTER_V175_ROUND_CONTROLLER_DEPLOY',
});

// Public legacy deployment targets observed in A9mini and v17.4 C. Matching uses
// normalized raw addresses, so EQ/UQ/kQ and raw spellings of the same account
// are all rejected.
export const LEGACY_CONTRACT_ADDRESSES = Object.freeze([
  'EQDyBUBbZ40uzMoLd5LU-WJsn4H1dbHoVNSMXvAsN7PNCsI2',
  'EQDzru935Cka4LC7dmDF4BKXsljlyLGjjf7GlXubHEgv0zPO',
  'kQAUb5IE_8UdFGElDOAP3T8cEqFOUGzRLhb_gS_LeYcNpxIX',
  'kQC6r-aA3gUf0v3LshgTUg4idr1jsYl7K92xr6hNLXB12u4K',
  'kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw',
  'kQBUhcSGhT-VNrkQP8DlmDWbdDt2YM6RpFdR0uONtBgqMCTk',
  'kQAnND8KPFP-xrptHGM96USFK6s3iOtn14s5KTQ2ZH5NuALX',
  'kQATmN9HAT0j5WRVdcNkbrwL54y2s5bPbOZt4Wu8pQ40Sw7X',
]);

export const LEGACY_RESOURCE_NAMES = Object.freeze([
  'a9mini-v15-worker-production',
  'a9mini-v15-worker',
  'a9-mini-app',
  'a9-official-web',
  'a9-unconfigured',
]);

const LEGACY_CONTRACT_KEYS = new Set(
  LEGACY_CONTRACT_ADDRESSES.map(address => normalizeTonAddress(address)).filter(Boolean),
);
const ROLE_NAMES = Object.freeze([
  'deployer', 'treasury', 'presaleHotWallet', 'teamWallet',
  'keeper', 'roundOpener', 'multisig',
]);
const RESOURCE_NAME = /^a9(?:-[a-z0-9]+){2,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;
const UNSAFE_RESOURCE_WORD = /(?:a9[-_]?mini|official-web|unconfigured|legacy|testnet|staging|replace|placeholder)/i;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const sameArray = (left, right) => left.length === right.length && left.every((value, i) => value === right[i]);

function mainnetFriendly(value) {
  if (typeof value !== 'string' || value !== value.trim() || !/^[A-Za-z0-9+/_-]{48}$/.test(value)) return false;
  const parsed = parseTonAddress(value);
  return Boolean(parsed && parsed.workchain === 0 && parsed.testOnly === false);
}

function resourceNameErrors(label, value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) return [`${label} must be a non-empty string`];
  const errors = [];
  if (!RESOURCE_NAME.test(value) || value.length > 63) errors.push(`${label} must match a9-* with lowercase resource tokens and be <=63 chars`);
  if (UNSAFE_RESOURCE_WORD.test(value)) errors.push(`${label} must not reuse an old a9mini, legacy, testnet or placeholder name`);
  if (LEGACY_RESOURCE_NAMES.includes(value)) errors.push(`${label} is a forbidden legacy resource name: ${value}`);
  return errors;
}

export function validateResourceNames({
  workerName = PRODUCTION_NAMES.workerName,
  d1Name = PRODUCTION_NAMES.d1Name,
  pagesName = PRODUCTION_NAMES.pagesName,
} = {}) {
  const errors = [
    ...resourceNameErrors('workerName', workerName),
    ...resourceNameErrors('d1Name', d1Name),
    ...resourceNameErrors('pagesName', pagesName),
  ];
  if (new Set([workerName, d1Name, pagesName]).size !== 3) {
    errors.push('workerName, d1Name and pagesName must be three distinct resource names');
  }
  return errors;
}

export function validateD1Id(value) {
  if (typeof value !== 'string' || value !== value.trim() || !UUID.test(value) || NIL_UUID.test(value)) {
    return ['d1Id must be the UUID returned by creating the NEW production D1 (all-zero placeholder rejected)'];
  }
  return [];
}

export function validateRolesConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ['roles config must be a JSON object'];
  if (cfg.schema !== 'a9-mainnet-roles/1') errors.push('roles config schema must be a9-mainnet-roles/1');
  if (cfg.network !== 'mainnet') errors.push('roles config network must be mainnet');
  if (cfg.protocolVersion !== 'v17.5') errors.push('roles config protocolVersion must be v17.5');
  if (cfg.metadataUri !== 'https://app.a9.lat/a9.json') errors.push('roles config metadataUri must remain https://app.a9.lat/a9.json');

  const roles = cfg.roles && typeof cfg.roles === 'object' ? cfg.roles : {};
  if (!sameArray(Object.keys(roles).sort(), [...ROLE_NAMES].sort())) {
    errors.push(`roles config must contain exactly: ${ROLE_NAMES.join(', ')}`);
  }
  const normalized = new Map();
  for (const name of ROLE_NAMES) {
    const value = roles[name];
    if (!mainnetFriendly(value)) {
      errors.push(`role ${name} must be a friendly basechain mainnet TON address`);
      continue;
    }
    const key = normalizeTonAddress(value);
    if (!key) errors.push(`role ${name} cannot be normalized`);
    else normalized.set(name, key);
  }

  const governance = ['keeper', 'roundOpener', 'multisig'].map(name => normalized.get(name));
  if (governance.some(Boolean) && !governance.every(value => value && value === governance[0])) {
    errors.push('keeper, roundOpener and multisig must be the same 2/3 multisig contract address');
  }
  const uniqueWallets = ['deployer', 'treasury', 'presaleHotWallet', 'teamWallet'].map(name => normalized.get(name));
  if (uniqueWallets.some(Boolean) && new Set(uniqueWallets.filter(Boolean)).size !== uniqueWallets.filter(Boolean).length) {
    errors.push('deployer, treasury, presaleHotWallet and teamWallet must be four distinct wallets');
  }
  const multisigKey = normalized.get('multisig');
  if (multisigKey && uniqueWallets.includes(multisigKey)) {
    errors.push('multisig contract must be distinct from the four operational wallets');
  }

  const multisig = cfg.multisig && typeof cfg.multisig === 'object' ? cfg.multisig : {};
  if (multisig.scheme !== '2-of-3') errors.push('multisig scheme must be 2-of-3');
  if (Number(multisig.threshold) !== 2) errors.push('multisig threshold must be 2');
  if (multisig.address !== roles.multisig) errors.push('multisig.address must equal roles.multisig');
  const signers = Array.isArray(multisig.signers) ? multisig.signers : [];
  if (signers.length !== 3) errors.push('multisig.signers must contain exactly three wallets');
  const signerKeys = signers.map(value => {
    if (!mainnetFriendly(value)) {
      errors.push('every multisig signer must be a friendly basechain mainnet TON address');
      return null;
    }
    return normalizeTonAddress(value);
  });
  if (signerKeys.filter(Boolean).length !== new Set(signerKeys.filter(Boolean)).size) {
    errors.push('multisig signers must be three distinct wallets');
  }
  for (const name of ['treasury', 'teamWallet']) {
    const key = normalized.get(name);
    if (key && !signerKeys.includes(key)) errors.push(`${name} must remain one of the three multisig signers`);
  }
  return errors;
}

function contractAddressErrors(label, value, roleKeys) {
  const errors = [];
  if (typeof value !== 'string' || value !== value.trim()) return [`${label} must be a mainnet friendly TON address`];
  if (!mainnetFriendly(value)) return [`${label} must be a friendly Basechain mainnet TON address (EQ.../UQ...)`];
  const normalized = normalizeTonAddress(value);
  if (!normalized) return [`${label} cannot be normalized`];
  if (LEGACY_CONTRACT_KEYS.has(normalized)) errors.push(`${label} is a forbidden legacy v17/v17.4/testnet contract address`);
  if (roleKeys.has(normalized)) errors.push(`${label} must not reuse an operational wallet or multisig address`);
  return errors;
}

function prodVarsSection(lines) {
  const start = lines.findIndex(line => line.trim() === '[env.production.vars]');
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) { end = i; break; }
  }
  return { start, end };
}

function lineValue(block, key) {
  const matches = [];
  for (const line of block) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*$/);
    if (match?.[1] === key) matches.push(match[2]);
  }
  return matches;
}

function prodVarLineIndexes(lines, key) {
  const section = prodVarsSection(lines);
  if (!section) return [];
  const hits = [];
  for (let i = section.start + 1; i < section.end; i += 1) {
    if (new RegExp('^\\s*' + key + '\\s*=').test(lines[i])) hits.push(i);
  }
  return hits;
}

function replaceUnique(lines, from, to, label) {
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) if (lines[i] === from) hits.push(i);
  if (hits.length !== 1) throw new Error(`${label} expected exactly one reviewed template line`);
  lines[hits[0]] = to;
}

function replaceProdVar(lines, from, to, label) {
  const section = prodVarsSection(lines);
  if (!section) throw new Error('template missing [env.production.vars]');
  const hits = [];
  for (let i = section.start + 1; i < section.end; i += 1) {
    if (lines[i] === from) hits.push(i);
  }
  if (hits.length !== 1) throw new Error(`${label} expected exactly one production variable line`);
  lines[hits[0]] = to;
}

function validateTemplateBlock(lines, errors) {
  const section = prodVarsSection(lines);
  if (!section) {
    errors.push('Wrangler template is missing [env.production.vars]');
    return;
  }
  const block = lines.slice(section.start + 1, section.end);
  for (const key of REQUIRED_CLOSED_GATES) {
    const values = lineValue(block, key);
    if (values.length !== 1 || values[0] !== '0') errors.push(`Wrangler template production gate ${key} must exist once with value "0"`);
  }
  for (const [key, expected] of Object.entries(EXPECTED_PRODUCTION_VARS)) {
    const values = lineValue(block, key);
    if (values.length !== 1 || values[0] !== expected) {
      errors.push(`Wrangler template production ${key} must be ${JSON.stringify(expected)}`);
    }
  }
  // D-05: the template must carry both reviewed A9 thresholds and the business hard
  // stop must be a positive integer >= 2,500 A9 and <= the alert line when configured.
  const thresholdErrors = inventoryThresholdErrors({
    hardStopA9Raw: lineValue(block, 'A9_HARD_STOP_A9_RAW')[0] ?? '',
    presaleMinA9Raw: lineValue(block, 'A9_PRESALE_MIN_A9_RAW')[0] ?? '',
  });
  for (const error of thresholdErrors) errors.push(`Wrangler template production: ${error}`);
}

/**
 * Pure builder: same inputs always produce byte-identical TOML and metadata.
 * With pending contract sentinels this intentionally returns draft-only output.
 */
export function buildProductionDraft({
  templateText,
  rolesConfig,
  d1Id,
  workerName = PRODUCTION_NAMES.workerName,
  d1Name = PRODUCTION_NAMES.d1Name,
  pagesName = PRODUCTION_NAMES.pagesName,
  jettonMaster = null,
  roundController = null,
  allowPendingContracts = false,
  stage = 'closed',
  launch = null,
  hardStopA9Raw = null,
  presaleMinA9Raw = null,
} = {}) {
  const errors = [];
  const warnings = [];
  if (typeof templateText !== 'string' || !templateText.trim()) errors.push('templateText is required');
  errors.push(...validateResourceNames({ workerName, d1Name, pagesName }));
  errors.push(...validateD1Id(d1Id));
  errors.push(...validateRolesConfig(rolesConfig));

  const templateLines = typeof templateText === 'string' ? templateText.replaceAll('\r\n', '\n').split('\n') : [];
  if (templateLines.length) validateTemplateBlock(templateLines, errors);

  // D-01 launch stage: closed by default; pilot/public require explicit stage-consistent gates.
  let stageGates = null;
  if (!LAUNCH_STAGES.includes(stage)) {
    errors.push(`stage must be one of ${LAUNCH_STAGES.join(', ')}`);
  } else if (stage === 'closed') {
    if (launch != null) errors.push('launch overrides are only accepted with stage "pilot"');
    stageGates = {
      liveFundsEnabled: false, A9_PILOT_MODE: 'allowlist', A9_REQUIRE_RUNNER_HEARTBEAT: '1',
      A9_PILOT_ALLOWLIST_WALLETS: '', A9_BRONZE_LAUNCH_ONLY: '0',
      ...Object.fromEntries(REQUIRED_GATE_OFF.map(key => [key, '0'])),
    };
  } else if (stage === 'public') {
    if (launch != null) errors.push('launch overrides are only accepted with stage "pilot"');
    stageGates = {
      liveFundsEnabled: true, A9_PILOT_MODE: 'public', A9_REQUIRE_RUNNER_HEARTBEAT: '1',
      A9_PILOT_ALLOWLIST_WALLETS: '', A9_BRONZE_LAUNCH_ONLY: '0',
      ...Object.fromEntries(REQUIRED_GATE_OFF.map(key => [key, '1'])),
    };
  } else {
    // pilot: explicit allowlist and explicit gates; live funds on; every unlisted gate stays "0".
    if (!launch || typeof launch !== 'object' || Array.isArray(launch)) {
      errors.push('pilot stage requires launch options: { gates, allowlistWallets, bronzeLaunchOnly? }');
    }
    const supplied = launch && typeof launch === 'object' && !Array.isArray(launch) ? launch : {};
    for (const key of Object.keys(supplied)) {
      if (!['gates', 'allowlistWallets', 'bronzeLaunchOnly'].includes(key)) errors.push(`pilot launch.${key} is not a supported option`);
    }
    if (!supplied.gates || typeof supplied.gates !== 'object' || Array.isArray(supplied.gates)) {
      errors.push('pilot stage requires launch.gates listing the payment/business gates switched to "1"');
    }
    const suppliedGates = supplied.gates && typeof supplied.gates === 'object' && !Array.isArray(supplied.gates) ? supplied.gates : {};
    for (const key of Object.keys(suppliedGates)) {
      if (!REQUIRED_GATE_OFF.includes(key)) errors.push(`pilot launch.gates.${key} is not a supported payment/business gate`);
    }
    stageGates = {
      liveFundsEnabled: true, A9_PILOT_MODE: 'allowlist', A9_REQUIRE_RUNNER_HEARTBEAT: '1',
      A9_PILOT_ALLOWLIST_WALLETS: typeof supplied.allowlistWallets === 'string' ? supplied.allowlistWallets : '',
      A9_BRONZE_LAUNCH_ONLY: supplied.bronzeLaunchOnly ?? '0',
    };
    for (const key of REQUIRED_GATE_OFF) {
      const value = suppliedGates[key];
      stageGates[key] = value === undefined ? '0' : String(value);
    }
  }
  if (stageGates) errors.push(...validateLaunchGates(stage, stageGates));
  const stageVars = wranglerStageVars(stage, stageGates || {});
  // D-05: operator-tunable reviewed thresholds. Defaults are the reviewed template values
  // (1,000,000 A9 business hard stop / 2,500 A9 Runner executable floor); any override
  // must still satisfy the preflight contract and is emitted into the draft.
  const thresholds = {
    A9_HARD_STOP_A9_RAW: hardStopA9Raw == null ? EXPECTED_PRODUCTION_VARS.A9_HARD_STOP_A9_RAW : String(hardStopA9Raw).trim(),
    A9_PRESALE_MIN_A9_RAW: presaleMinA9Raw == null ? EXPECTED_PRODUCTION_VARS.A9_PRESALE_MIN_A9_RAW : String(presaleMinA9Raw).trim(),
  };
  const thresholdErrors = inventoryThresholdErrors({
    hardStopA9Raw: thresholds.A9_HARD_STOP_A9_RAW,
    presaleMinA9Raw: thresholds.A9_PRESALE_MIN_A9_RAW,
  });
  errors.push(...thresholdErrors);

  const roleKeys = new Set();
  for (const role of Object.values(rolesConfig?.roles || {})) {
    const key = normalizeTonAddress(role);
    if (key) roleKeys.add(key);
  }
  for (const signer of rolesConfig?.multisig?.signers || []) {
    const key = normalizeTonAddress(signer);
    if (key) roleKeys.add(key);
  }

  const pendingJetton = jettonMaster == null || jettonMaster === '';
  const pendingController = roundController == null || roundController === '';
  if ((pendingJetton || pendingController) && !allowPendingContracts) {
    errors.push('v17.5 JettonMaster and RoundController addresses are required unless --allow-pending-contracts is explicit');
  }
  const resolvedJetton = pendingJetton ? PENDING_CONTRACT_PLACEHOLDERS.jettonMaster : jettonMaster;
  const resolvedController = pendingController ? PENDING_CONTRACT_PLACEHOLDERS.roundController : roundController;
  if (!pendingJetton) errors.push(...contractAddressErrors('jettonMaster', jettonMaster, roleKeys));
  if (!pendingController) errors.push(...contractAddressErrors('roundController', roundController, roleKeys));
  if (!pendingJetton && !pendingController && normalizeTonAddress(jettonMaster) === normalizeTonAddress(roundController)) {
    errors.push('JettonMaster and RoundController must be two distinct contract addresses');
  }
  if (pendingJetton || pendingController) {
    warnings.push('pending-contract sentinels make this an offline DRAFT only; it must not be deployed or pass production preflight');
  }

  const lines = [...templateLines];
  const templateHasReadOnly = prodVarLineIndexes(templateLines, 'A9_PUBLIC_READ_ONLY').length === 1;
  let toml = null;
  try {
    replaceUnique(lines, 'name = "a9-unconfigured"', `name = "${workerName}"`, 'production Worker name');
    replaceUnique(lines, 'database_name = "REPLACE_NEW_A9_D1"', `database_name = "${d1Name}"`, 'production D1 name');
    replaceUnique(lines, 'database_id = "REPLACE_NEW_A9_D1_ID"', `database_id = "${d1Id}"`, 'production D1 id');
    replaceProdVar(lines, 'A9_PRESALE_HOT_WALLET_ADDRESS = ""',
      `A9_PRESALE_HOT_WALLET_ADDRESS = "${rolesConfig?.roles?.presaleHotWallet || ''}"`,
      'A9_PRESALE_HOT_WALLET_ADDRESS');
    replaceProdVar(lines, 'A9_TEAM_WALLET_ADDRESS = ""',
      `A9_TEAM_WALLET_ADDRESS = "${rolesConfig?.roles?.teamWallet || ''}"`,
      'A9_TEAM_WALLET_ADDRESS');
    replaceProdVar(lines, 'A9_JETTON_MASTER_ADDRESS = ""',
      `A9_JETTON_MASTER_ADDRESS = "${resolvedJetton}"`,
      'A9_JETTON_MASTER_ADDRESS');
    replaceProdVar(lines, 'A9_ROUND_CONTROLLER_ADDRESS = ""',
      `A9_ROUND_CONTROLLER_ADDRESS = "${resolvedController}"`,
      'A9_ROUND_CONTROLLER_ADDRESS');

    if (!prodVarsSection(lines)) throw new Error('template missing [env.production.vars]');
    for (const [key, expectedValue] of Object.entries({ ...stageVars, ...thresholds })) {
      const hits = prodVarLineIndexes(lines, key);
      if (hits.length !== 1) throw new Error(`production ${key} must exist exactly once`);
      lines[hits[0]] = `${key} = "${expectedValue}"`;
    }

    const rendered = lines.join('\n');
    const renderedLines = rendered.split('\n');
    const finalSection = prodVarsSection(renderedLines);
    if (!finalSection) throw new Error('generated draft missing [env.production.vars]');
    const finalBlock = renderedLines.slice(finalSection.start + 1, finalSection.end);
    if (stageGates) {
      const expectedVars = { ...EXPECTED_PRODUCTION_VARS, ...stageVars, ...thresholds };
      for (const [key, expected] of Object.entries(expectedVars)) {
        const values = lineValue(finalBlock, key);
        if (values.length !== 1 || values[0] !== expected) errors.push(`generated production ${key} must be exactly ${JSON.stringify(expected)}`);
      }
    }
    if (errors.length === 0) toml = rendered;
  } catch (error) {
    errors.push(`cannot render reviewed template: ${error.message}`);
  }

  const gates = Object.fromEntries(REQUIRED_CLOSED_GATES.map(key => [key, stageGates?.[key] === '1' ? 1 : 0]));
  const pendingContracts = pendingJetton || pendingController;
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    toml,
    tomlSha256: toml ? sha256(toml) : null,
    names: { workerName, d1Name, pagesName },
    stage: LAUNCH_STAGES.includes(stage) ? stage : null,
    initialReadOnly: stage === 'closed',
    gates,
    templateHasReadOnly,
    draftOnly: pendingContracts,
    readyForReviewedDeploy: errors.length === 0 && !pendingContracts && templateHasReadOnly,
    contracts: { jettonMaster: resolvedJetton, roundController: resolvedController },
    migration: { ...BOOTSTRAP_MIGRATION },
    releaseMigrations: RELEASE_MIGRATIONS.map((m) => ({ ...m })),
  };
}

export function renderProductionWrangler(options) {
  const draft = buildProductionDraft(options);
  if (!draft.ok) throw new Error(draft.errors.join('; '));
  return draft.toml;
}

export function migrationErrors(sql) {
  const bytes = Buffer.from(sql);
  const errors = [];
  if (bytes.length !== BOOTSTRAP_MIGRATION.bytes) {
    errors.push(`bootstrap migration byte length ${bytes.length} does not match reviewed ${BOOTSTRAP_MIGRATION.bytes}`);
  }
  if (sha256(bytes) !== BOOTSTRAP_MIGRATION.sha256) {
    errors.push(`bootstrap migration SHA-256 does not match reviewed ${BOOTSTRAP_MIGRATION.sha256}`);
  }
  return errors;
}

async function runCli() {
  const { values, positionals } = parseArgs({
    strict: true,
    allowPositionals: false,
    options: {
      'd1-id': { type: 'string', multiple: true },
      'worker-name': { type: 'string', multiple: true },
      'd1-name': { type: 'string', multiple: true },
      'pages-name': { type: 'string', multiple: true },
      'jetton-master': { type: 'string', multiple: true },
      'round-controller': { type: 'string', multiple: true },
      'allow-pending-contracts': { type: 'boolean', default: false },
      stage: { type: 'string', multiple: true },
      'pilot-allowlist': { type: 'string', multiple: true },
      'pilot-gates': { type: 'string', multiple: true },
      'bronze-launch-only': { type: 'string', multiple: true },
      'hard-stop-a9-raw': { type: 'string', multiple: true },
      'presale-min-a9-raw': { type: 'string', multiple: true },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (positionals.length) throw new Error('positional arguments are not accepted');
  const once = name => {
    const value = values[name];
    if (value == null) return undefined;
    if (!Array.isArray(value) || value.length !== 1) throw new Error(`--${name} must be supplied exactly once`);
    return value[0];
  };
  if (values.help) {
    console.log([
      'Usage: node operations/lib/production-env.mjs --d1-id <NEW_D1_UUID> [options]',
      '  --jetton-master <EQ...> --round-controller <EQ...>',
      '  --allow-pending-contracts  emit a non-deployable draft with explicit sentinels',
      '  --stage closed|pilot|public  launch stage (default closed: read-only, all gates 0)',
      '  --pilot-allowlist <EQ...,UQ...>  pilot-only non-empty wallet allowlist (matches config gates.A9_PILOT_ALLOWLIST_WALLETS)',
      '  --pilot-gates <GATE,GATE>  pilot-only payment/business gates switched to "1" (all other gates stay "0")',
      '  --bronze-launch-only 0|1  pilot-only A9_BRONZE_LAUNCH_ONLY (default 0)',
      '  --hard-stop-a9-raw <N>  reviewed D-05 business hard stop (default A9_HARD_STOP_A9_RAW=1000000000000000 = 1,000,000 A9)',
      '  --presale-min-a9-raw <N>  reviewed D-05 Runner executable floor (default A9_PRESALE_MIN_A9_RAW=2500000000000 = 2,500 A9)',
      '  --worker-name / --d1-name / --pages-name  override approved defaults',
      '  --json  include metadata and the TOML draft as JSON',
      'Offline only: prints to stdout, writes no files, reads no secrets and makes no network calls.',
    ].join('\n'));
    return;
  }
  const d1Id = once('d1-id');
  if (!d1Id) throw new Error('--d1-id <NEW_D1_UUID> is required');
  const [templateText, rolesText, migrationSql] = await Promise.all([
    readFile(TEMPLATE_PATH, 'utf8'),
    readFile(ROLES_PATH, 'utf8'),
    readFile(MIGRATION_PATH, 'utf8'),
  ]);
  const rolesConfig = JSON.parse(rolesText);
  const stage = once('stage') ?? 'closed';
  const pilotAllowlist = once('pilot-allowlist');
  const pilotGatesText = once('pilot-gates');
  const bronzeLaunchOnlyRaw = once('bronze-launch-only');
  if (stage !== 'pilot' && (pilotAllowlist !== undefined || pilotGatesText !== undefined || bronzeLaunchOnlyRaw !== undefined)) {
    throw new Error('--pilot-allowlist, --pilot-gates and --bronze-launch-only are only valid with --stage pilot');
  }
  let bronzeLaunchOnly;
  if (bronzeLaunchOnlyRaw !== undefined) {
    if (bronzeLaunchOnlyRaw !== '0' && bronzeLaunchOnlyRaw !== '1') {
      throw new Error('--bronze-launch-only must be "0" or "1"');
    }
    bronzeLaunchOnly = bronzeLaunchOnlyRaw;
  }
  let launch = null;
  if (stage === 'pilot') {
    const gateNames = String(pilotGatesText ?? '').split(',').map(value => value.trim()).filter(Boolean);
    launch = {
      allowlistWallets: pilotAllowlist ?? '',
      gates: Object.fromEntries(gateNames.map(name => [name, '1'])),
      bronzeLaunchOnly: bronzeLaunchOnly ?? '0',
    };
  }
  const draft = buildProductionDraft({
    templateText,
    rolesConfig,
    d1Id,
    workerName: once('worker-name') ?? PRODUCTION_NAMES.workerName,
    d1Name: once('d1-name') ?? PRODUCTION_NAMES.d1Name,
    pagesName: once('pages-name') ?? PRODUCTION_NAMES.pagesName,
    jettonMaster: once('jetton-master') ?? null,
    roundController: once('round-controller') ?? null,
    allowPendingContracts: values['allow-pending-contracts'],
    stage,
    launch,
    hardStopA9Raw: once('hard-stop-a9-raw') ?? null,
    presaleMinA9Raw: once('presale-min-a9-raw') ?? null,
  });
  draft.errors.push(...migrationErrors(migrationSql));
  draft.ok = draft.errors.length === 0;
  if (!draft.ok) throw new Error(draft.errors.join('; '));

  const metadata = {
    ok: true,
    draftOnly: draft.draftOnly,
    readyForReviewedDeploy: draft.readyForReviewedDeploy,
    warnings: draft.warnings,
    names: draft.names,
    stage: draft.stage,
    inventoryThresholds: {
      A9_HARD_STOP_A9_RAW: draft.toml ? lineValue(draft.toml.split('\n'), 'A9_HARD_STOP_A9_RAW')[0] : null,
      A9_PRESALE_MIN_A9_RAW: draft.toml ? lineValue(draft.toml.split('\n'), 'A9_PRESALE_MIN_A9_RAW')[0] : null,
    },
    initialReadOnly: draft.initialReadOnly,
    gates: draft.gates,
    contracts: draft.contracts,
    migration: draft.migration,
    templateSha256: sha256(templateText),
    rolesSha256: sha256(rolesText),
    tomlSha256: draft.tomlSha256,
  };
  if (values.json) {
    console.log(JSON.stringify({ ...metadata, toml: draft.toml }, null, 2));
  } else {
    for (const warning of draft.warnings) console.error(`WARNING: ${warning}`);
    process.stdout.write(draft.toml);
    if (!draft.toml.endsWith('\n')) process.stdout.write('\n');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runCli();
  } catch (error) {
    console.error(`production-env: ${error.message}`);
    process.exitCode = 1;
  }
}
