// A9 operations — config loader/validator for mainnet preflight and monitors (zero dependencies).
import { normalizeTonAddress, parseTonAddress } from '../../backend/src/ton-address.mjs';
import { readFile } from 'node:fs/promises';

const REQUIRED_GATE_OFF = [
  'A9_WEB_CHECKOUT_APPROVED', 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED',
  'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED',
  'A9_CARD_MARKET_ENABLED', 'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED',
];
const REQUIRED_ROLES = ['deployer', 'treasury', 'multisig', 'presaleHotWallet', 'teamWallet', 'keeper', 'roundOpener'];
const governance = new Set(['keeper', 'roundOpener', 'multisig']);
export function isValidTonAddress(value, { allowRaw = true, allowFriendly = true } = {}) {
  if (typeof value !== 'string' || value !== value.trim()) return false;
  const parsed = parseTonAddress(value);
  if (!parsed || parsed.workchain !== 0 || parsed.testOnly) return false;
  return parsed.testOnly === null ? allowRaw && value.startsWith('0:') : allowFriendly;
}

export function isFriendlyAddress(value) {
  return isValidTonAddress(value, { allowRaw: false });
}

export function normalizeRoleSet(roles) {
  return REQUIRED_ROLES.filter(name => roles?.[name]?.address);
}

export async function loadConfig(path) {
  const text = await readFile(path, 'utf8');
  return JSON.parse(text);
}

/**
 * Validate an ops config. Returns { ok, errors, warnings, summary }.
 * errors => preflight fails (must block production).
 */
export function validateConfig(cfg) {
  const errors = [];
  const warnings = [];
  if (!cfg || typeof cfg !== 'object') return { ok: false, errors: ['config is not an object'], warnings, summary: {} };
  if (cfg.network !== 'mainnet') errors.push('network must be "mainnet"');
  if (cfg.protocolVersion !== 'v17.5') errors.push('protocolVersion must be "v17.5"');
  if (cfg.exampleOnly === true) warnings.push('example config: placeholder addresses are used, production preflight cannot pass');

  const gates = cfg.gates || {};
  for (const name of REQUIRED_GATE_OFF) {
    if (gates[name] !== '0') errors.push(`gate ${name} must default to "0" in repository samples`);
  }
  if (gates.liveFundsEnabled !== false) errors.push('liveFundsEnabled must default to false');
  if (gates.A9_REQUIRE_RUNNER_HEARTBEAT !== '1') errors.push('A9_REQUIRE_RUNNER_HEARTBEAT must be "1"');
  if (!['allowlist', 'public'].includes(gates.A9_PILOT_MODE)) errors.push('A9_PILOT_MODE must be allowlist or public');

  const roles = cfg.roles || {};
  const seen = new Map();
  let placeholders = 0;
  for (const name of REQUIRED_ROLES) {
    const role = roles[name];
    if (!role) { errors.push(`role ${name} is missing`); continue; }
    if (!isValidTonAddress(role.address)) errors.push(`role ${name} has an invalid TON address`);
    const key = normalizeTonAddress(role.address);
    if (role.placeholder === true || !key || /^0:([0-9a-f])\1{63}$/.test(key)) placeholders += 1;
    const previous = seen.get(key);
    if (previous && !(governance.has(name) && governance.has(previous))) {
      errors.push(`role ${name} duplicates address of ${previous}`);
    }
    if (key) seen.set(key, name);
    const min = Number(role.minTonGram ?? 0);
    const alert = Number(role.alertBelowGram ?? 0);
    if (!Number.isFinite(min) || min < 0) errors.push(`role ${name} minTonGram invalid`);
    if (!Number.isFinite(alert) || alert < 0) errors.push(`role ${name} alertBelowGram invalid`);
    if (alert > min) warnings.push(`role ${name} alertBelowGram exceeds minTonGram`);
  }
  if (roles.multisig && roles.multisig.scheme !== '2-of-3') errors.push('multisig scheme must be 2-of-3');
  const routes = cfg.routes || {};
  for (const key of ['web', 'www', 'app', 'api', 'metadataUri']) {
    if (typeof routes[key] !== 'string' || !/^https:\/\//.test(routes[key])) errors.push(`routes.${key} must be https`);
  }
  if (routes.metadataUri && !routes.metadataUri.startsWith('https://app.a9.lat/')) {
    warnings.push('metadataUri differs from the audited https://app.a9.lat/a9.json entry; master/controller addresses change with it');
  }

  const econ = cfg.economics || {};
  const p0 = BigInt(econ.p0UsdE8 ?? '0');
  const target = BigInt(econ.firstTargetUsdE8 ?? '0');
  const mult = BigInt(econ.targetMultiplierBps ?? '0');
  if (p0 !== 116000n || target !== 174000n) errors.push('first round must use 116000 / 174000 USD E8');
  if (mult !== 15000n) errors.push('targetMultiplierBps must be 15000 (1.5x per owner decision)');
  if (p0 > 0n && target !== (p0 * mult) / 10000n) errors.push('firstTargetUsdE8 must equal p0UsdE8 * 1.5');
  if (String(econ.rewardPoolRaw) !== '7000000000000000000') errors.push('rewardPoolRaw must be 7,000,000,000 A9 raw');
  if (String(econ.teamPoolRaw) !== '1200000000000000000') errors.push('teamPoolRaw must be 1,200,000,000 A9 raw');
  if (Number(econ.scheduledRounds) !== 2435) errors.push('scheduledRounds must be 2435');
  const inv = cfg.inventory || {};
  const chest = BigInt(inv.initialChestA9Raw ?? '-1');
  const pool = BigInt(inv.initialPoolA9Raw ?? '0');
  if (chest < 0n || pool < 0n || chest + pool > 10_000_000n * 10n ** 9n ||
      (econ.initialChestA9Raw != null && BigInt(econ.initialChestA9Raw) !== chest)) {
    errors.push('combined initial chest and pool allocation invalid or over 10,000,000 A9');
  }
  const hardStop = BigInt(inv.hardStopA9Raw ?? '0');
  const low = BigInt(inv.lowInventoryA9Raw ?? '0');
  if (hardStop < 0n || low < hardStop) errors.push('inventory thresholds invalid (lowInventory < hardStop)');

  const alerts = cfg.alerts || {};
  if (!(Number(alerts.runnerHeartbeatMaxStaleSec) >= 30 && Number(alerts.runnerHeartbeatMaxStaleSec) <= 180)) {
    errors.push('alerts.runnerHeartbeatMaxStaleSec must be within 30..180');
  }
  if (!(Number(alerts.backupMaxAgeHours) > 0)) errors.push('alerts.backupMaxAgeHours must be positive');

  // Never allow obvious secrets in a config file.
  const raw = JSON.stringify(cfg);
  if (/(?:seed_phrase|mnemonic|private_key|api_token|bot_token|secret_key)/i.test(raw)) {
    errors.push('config must not contain secret-like fields (secrets are injected at deploy time, never stored in repo config)');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: { roles: normalizeRoleSet(roles), placeholderRoles: placeholders, gatesClosed: REQUIRED_GATE_OFF.every(n => gates[n] === '0') },
  };
}
