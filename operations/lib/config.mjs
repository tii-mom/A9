// A9 operations — config loader/validator for mainnet preflight and monitors (zero dependencies).
//
// D-01 launch stages: a config may declare `launch.stage` = "closed" (default, also when
// `launch`/`launch.stage` is absent), "pilot" (controlled minimal live testing) or "public"
// (full public launch). Stage rules are shared with operations/lib/production-env.mjs and
// operations/preflight.mjs so generator, validator and preflight cannot drift apart.
import { normalizeTonAddress, parseTonAddress } from '../../backend/src/ton-address.mjs';
import { inventoryThresholdErrors } from '../../backend/src/live-funds.mjs';
import { readFile } from 'node:fs/promises';

export const LAUNCH_STAGES = Object.freeze(['closed', 'pilot', 'public']);

export const PAYMENT_APPROVAL_GATES = Object.freeze([
  'A9_WEB_CHECKOUT_APPROVED', 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED',
]);
export const BUSINESS_GATES = Object.freeze([
  'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED',
  'A9_CARD_MARKET_ENABLED', 'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED',
]);
// Keep the reviewed order: two checkout approvals, then seven business gates.
export const REQUIRED_GATE_OFF = Object.freeze([...PAYMENT_APPROVAL_GATES, ...BUSINESS_GATES]);

// Concrete production domains for the real-fund stages (pilot/public). The reviewed wrangler
// template already hard-codes these; pilot/public configs must match them exactly.
export const APPROVED_ROUTES = Object.freeze({
  web: 'https://a9.lat',
  www: 'https://www.a9.lat',
  app: 'https://app.a9.lat',
  api: 'https://api.a9.lat',
  metadataUri: 'https://app.a9.lat/a9.json',
});

// Production Worker secrets that must be injected out-of-band (names only; never values and
// never stored in repository config). Derived from backend/src usage:
// - "A9_BOT_TOKEN" — Telegram initData verification, bot replies, alerts, broadcasts.
// - "A9_TG_WEBHOOK_SECRET" — /api/telegram/webhook authentication (503 when unset).
// - "A9_ADMIN_OPERATORS" — signed admin-session operator allowlist JSON.
// - "A9_ADMIN_TOKEN" — static emergency admin backdoor.
// - "A9_ADMIN_ALERT_TG_ID" — private ops alert Telegram chat id (with the bot token).
export const REQUIRED_PRODUCTION_SECRET_NAMES = Object.freeze([
  'A9_BOT_TOKEN', 'A9_TG_WEBHOOK_SECRET', 'A9_ADMIN_OPERATORS', 'A9_ADMIN_TOKEN', 'A9_ADMIN_ALERT_TG_ID',
]);
// Optional/recommended out-of-band production values (names only).
export const OPTIONAL_PRODUCTION_SECRET_NAMES = Object.freeze([
  'TONCENTER_API_KEY', 'A9_OFFICIAL_CHANNEL_ID',
]);
const KNOWN_SECRET_NAMES = new Set([...REQUIRED_PRODUCTION_SECRET_NAMES, ...OPTIONAL_PRODUCTION_SECRET_NAMES]);

export const REQUIRED_ROLES = ['deployer', 'treasury', 'multisig', 'presaleHotWallet', 'teamWallet', 'keeper', 'roundOpener'];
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

/** Resolve the declared launch stage. Absent `launch` or `launch.stage` means "closed". */
export function launchStageOf(cfg) {
  const launch = cfg?.launch;
  if (launch == null) return 'closed';
  if (typeof launch !== 'object' || Array.isArray(launch)) return null;
  if (launch.stage == null) return 'closed';
  return LAUNCH_STAGES.includes(launch.stage) ? launch.stage : null;
}

function closedGates() {
  const gates = { liveFundsEnabled: false, A9_PILOT_MODE: 'allowlist', A9_REQUIRE_RUNNER_HEARTBEAT: '1', A9_PILOT_ALLOWLIST_WALLETS: '', A9_BRONZE_LAUNCH_ONLY: '0' };
  for (const key of REQUIRED_GATE_OFF) gates[key] = '0';
  return gates;
}

function pilotAllowlistErrors(raw) {
  const entries = String(raw ?? '').split(',').map(value => value.trim()).filter(value => value.length > 0);
  if (entries.length === 0) {
    return ['pilot stage requires gates.A9_PILOT_ALLOWLIST_WALLETS to be a non-empty comma-separated list of mainnet wallet addresses'];
  }
  const errors = [];
  entries.forEach((entry, index) => {
    const parsed = parseTonAddress(entry);
    // Mainnet basechain only: fail closed on testnet-only or malformed entries; never echo entries.
    if (!parsed || parsed.workchain !== 0 || parsed.testOnly) {
      errors.push(`pilot allowlist entry ${index + 1} must be a mainnet basechain TON wallet address`);
    }
  });
  return errors;
}

/**
 * Validate the gate block for a stage. Shared by validateConfig() and production-env.mjs.
 * Returns an array of error strings.
 */
export function validateLaunchGates(stage, gates = {}) {
  const errors = [];
  if (!LAUNCH_STAGES.includes(stage)) {
    return ['launch.stage must be one of "closed", "pilot", "public"'];
  }
  const g = gates && typeof gates === 'object' && !Array.isArray(gates) ? gates : {};
  for (const key of REQUIRED_GATE_OFF) {
    if (g[key] !== '0' && g[key] !== '1') errors.push(`gate ${key} must be the string "0" or "1"`);
  }
  if (g.A9_REQUIRE_RUNNER_HEARTBEAT !== '1') errors.push('A9_REQUIRE_RUNNER_HEARTBEAT must be "1" in every launch stage');
  if (!['allowlist', 'public'].includes(g.A9_PILOT_MODE)) errors.push('A9_PILOT_MODE must be allowlist or public');

  if (stage === 'closed') {
    for (const key of REQUIRED_GATE_OFF) {
      if (g[key] !== '0') errors.push(`gate ${key} must default to "0" in closed stage`);
    }
    if (g.liveFundsEnabled !== false) errors.push('liveFundsEnabled must default to false in closed stage');
    if (g.A9_PILOT_MODE !== 'allowlist') errors.push('A9_PILOT_MODE must be "allowlist" in closed stage');
    if ((g.A9_PILOT_ALLOWLIST_WALLETS ?? '') !== '') errors.push('A9_PILOT_ALLOWLIST_WALLETS must be empty in closed stage');
    if ((g.A9_BRONZE_LAUNCH_ONLY ?? '0') !== '0') errors.push('A9_BRONZE_LAUNCH_ONLY must default to "0" in closed stage');
    return errors;
  }

  // Real-fund stages: pilot and public.
  if (g.liveFundsEnabled !== true) errors.push(`liveFundsEnabled must be true in ${stage} stage`);
  if (typeof g.A9_PILOT_ALLOWLIST_WALLETS !== 'string') errors.push('gates.A9_PILOT_ALLOWLIST_WALLETS must be explicitly set in pilot/public stage');
  if (typeof g.A9_BRONZE_LAUNCH_ONLY !== 'string') errors.push('gates.A9_BRONZE_LAUNCH_ONLY must be explicitly set in pilot/public stage');

  if (stage === 'pilot') {
    if (g.A9_PILOT_MODE !== 'allowlist') errors.push('A9_PILOT_MODE must be "allowlist" in pilot stage');
    if (!['0', '1'].includes(g.A9_BRONZE_LAUNCH_ONLY)) errors.push('A9_BRONZE_LAUNCH_ONLY must be "0" or "1" in pilot stage');
    if (typeof g.A9_PILOT_ALLOWLIST_WALLETS === 'string') errors.push(...pilotAllowlistErrors(g.A9_PILOT_ALLOWLIST_WALLETS));
    // Pilot must be an explicit, minimal live test: at least one payment channel approval and
    // at least one business gate switched on; every other gate stays "0" unless explicitly set.
    if (!PAYMENT_APPROVAL_GATES.some(key => g[key] === '1')) {
      errors.push(`pilot stage requires at least one explicitly approved payment channel (${PAYMENT_APPROVAL_GATES.join(' or ')})`);
    }
    if (!BUSINESS_GATES.some(key => g[key] === '1')) {
      errors.push('pilot stage requires at least one explicit business gate set to "1"');
    }
  } else {
    if (g.A9_PILOT_MODE !== 'public') errors.push('A9_PILOT_MODE must be "public" in public stage');
    if (g.A9_PILOT_ALLOWLIST_WALLETS !== '') errors.push('A9_PILOT_ALLOWLIST_WALLETS must be empty in public stage');
    if (g.A9_BRONZE_LAUNCH_ONLY !== '0') errors.push('A9_BRONZE_LAUNCH_ONLY must be "0" in public stage');
    for (const key of REQUIRED_GATE_OFF) {
      if (g[key] !== '1') errors.push(`gate ${key} must be "1" in public stage`);
    }
  }
  return errors;
}

/**
 * Expected Worker [env.production.vars] values derived from a validated stage + config gates.
 * Shared by preflight (exact candidate match) and production-env (generated draft).
 * For closed, values are always the reviewed closed defaults.
 */
export function wranglerStageVars(stage, gates = {}) {
  const resolvedStage = LAUNCH_STAGES.includes(stage) ? stage : 'closed';
  const closed = resolvedStage === 'closed';
  const pilot = resolvedStage === 'pilot';
  const g = gates && typeof gates === 'object' ? gates : {};
  const vars = {
    A9_LAUNCH_STAGE: resolvedStage,
    A9_LIVE_FUNDS_ENABLED: closed ? '0' : '1',
    A9_PUBLIC_READ_ONLY: closed ? '1' : '0',
    A9_PILOT_MODE: resolvedStage === 'public' ? 'public' : 'allowlist',
    A9_PILOT_ALLOWLIST_WALLETS: pilot ? String(g.A9_PILOT_ALLOWLIST_WALLETS ?? '') : '',
    A9_BRONZE_LAUNCH_ONLY: closed ? '0' : String(g.A9_BRONZE_LAUNCH_ONLY ?? '0'),
  };
  for (const key of REQUIRED_GATE_OFF) vars[key] = closed ? '0' : (g[key] === '1' ? '1' : '0');
  return vars;
}

export function closedGateBlock() {
  return closedGates();
}

function secretNameErrors(launch, { required }) {
  const errors = [];
  const list = launch?.requiredSecrets;
  if (list === undefined || list === null) {
    if (required) errors.push('launch.requiredSecrets must declare the production secret names (names only; never values) for pilot/public stage');
    return errors;
  }
  if (!Array.isArray(list)) {
    errors.push('launch.requiredSecrets must be an array of production secret names (names only)');
    return errors;
  }
  const names = new Set();
  list.forEach((value, index) => {
    if (typeof value !== 'string' || !KNOWN_SECRET_NAMES.has(value)) {
      // Never echo an unrecognized entry: it could accidentally be a pasted secret value.
      errors.push(`launch.requiredSecrets entry ${index + 1} must be a known production secret name`);
      return;
    }
    names.add(value);
  });
  if (required) {
    const missing = REQUIRED_PRODUCTION_SECRET_NAMES.filter(name => !names.has(name));
    if (missing.length) errors.push(`launch.requiredSecrets missing required production secret name(s): ${missing.join(', ')}`);
  }
  return errors;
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

  // --- Launch stage (absent launch/stage = closed) --------------------------------------
  const launch = cfg.launch;
  let stage = 'closed';
  if (launch != null) {
    if (typeof launch !== 'object' || Array.isArray(launch)) {
      errors.push('launch must be an object with stage "closed", "pilot" or "public"');
      stage = null;
    } else {
      for (const key of Object.keys(launch)) {
        if (!['stage', 'approvalRef', 'requiredSecrets'].includes(key)) errors.push(`launch.${key} is not a recognized launch field`);
      }
      if (launch.stage == null) stage = 'closed';
      else if (LAUNCH_STAGES.includes(launch.stage)) stage = launch.stage;
      else {
        stage = null;
        errors.push('launch.stage must be one of "closed", "pilot", "public"');
      }
    }
  }
  const strict = stage === 'pilot' || stage === 'public';

  const gates = cfg.gates || {};
  if (stage) errors.push(...validateLaunchGates(stage, gates));

  if (strict) {
    const approvalRef = typeof launch?.approvalRef === 'string' ? launch.approvalRef.trim() : '';
    if (!approvalRef) {
      errors.push(`launch.approvalRef must be a non-empty owner authorization reference in ${stage} stage`);
    } else if (/^(todo|tbd|placeholder|replace|example|changeme|none|n\/a)\b/i.test(approvalRef)) {
      errors.push('launch.approvalRef must be a real authorization reference, not a placeholder');
    }
    errors.push(...secretNameErrors(launch, { required: true }));
  } else if (launch && typeof launch === 'object' && !Array.isArray(launch)) {
    if (launch.requiredSecrets !== undefined) errors.push(...secretNameErrors(launch, { required: false }));
  }

  // --- Roles ----------------------------------------------------------------------------
  const roles = cfg.roles || {};
  const seen = new Map();
  let placeholders = 0;
  for (const name of REQUIRED_ROLES) {
    const role = roles[name];
    if (!role) { errors.push(`role ${name} is missing`); continue; }
    if (!isValidTonAddress(role.address)) errors.push(`role ${name} has an invalid TON address`);
    else if (strict && !isFriendlyAddress(role.address)) errors.push(`role ${name} must be a friendly mainnet basechain TON address in ${stage} stage`);
    const key = normalizeTonAddress(role.address);
    if (role.placeholder === true || !key || /^0:([0-9a-f])\1{63}$/.test(key)) placeholders += 1;
    if (strict && role.placeholder === true) errors.push(`role ${name} must not be a placeholder in ${stage} stage`);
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

  // Multisig: scheme/shape always when signers are present; strict 2-of-3 signer rules for
  // pilot/public. Production configs must name three valid, distinct wallets with treasury
  // and teamWallet among them and the multisig contract distinct from its signers.
  const multisig = roles.multisig;
  if (multisig) {
    if (multisig.scheme !== '2-of-3') errors.push('multisig scheme must be 2-of-3');
    const signerRules = (isStrict) => {
      const signers = multisig.signers;
      if (!Array.isArray(signers) || signers.length !== 3) {
        errors.push('multisig.signers must contain exactly three wallets');
        return;
      }
      const keys = [];
      signers.forEach((signer, index) => {
        if (!isValidTonAddress(signer)) {
          errors.push(`multisig signer ${index + 1} has an invalid TON address`);
          return;
        }
        if (isStrict && !isFriendlyAddress(signer)) errors.push(`multisig signer ${index + 1} must be a friendly mainnet basechain TON address`);
        keys.push(normalizeTonAddress(signer));
      });
      const valid = keys.filter(Boolean);
      if (valid.length !== new Set(valid).size) errors.push('multisig signers must be three distinct wallets');
      if (isStrict) {
        const multisigKey = normalizeTonAddress(multisig.address);
        if (!isFriendlyAddress(multisig.address)) errors.push('multisig.address must be a friendly mainnet basechain TON address');
        if (multisigKey && valid.includes(multisigKey)) errors.push('multisig contract address must be distinct from its three signers');
        for (const name of ['treasury', 'teamWallet']) {
          const walletKey = normalizeTonAddress(roles[name]?.address);
          if (walletKey && !valid.includes(walletKey)) errors.push(`${name} must remain one of the three multisig signers`);
        }
        for (const name of ['keeper', 'roundOpener']) {
          if (normalizeTonAddress(roles[name]?.address) !== multisigKey) errors.push(`role ${name} must use the same 2/3 multisig address as multisig`);
        }
      }
    };
    if (strict) {
      signerRules(true);
      if (Number(multisig.threshold) !== 2) errors.push('multisig.threshold must be 2 for the 2-of-3 scheme');
      if (multisig.signerCount != null && Number(multisig.signerCount) !== 3) errors.push('multisig.signerCount must be 3');
    } else if (multisig.signers !== undefined || multisig.threshold !== undefined || multisig.signerCount !== undefined) {
      signerRules(false);
      if (multisig.threshold != null && Number(multisig.threshold) !== 2) errors.push('multisig.threshold must be 2 for the 2-of-3 scheme');
      if (multisig.signerCount != null && Number(multisig.signerCount) !== 3) errors.push('multisig.signerCount must be 3');
    }
  }

  // --- Routes ---------------------------------------------------------------------------
  const routes = cfg.routes || {};
  for (const key of ['web', 'www', 'app', 'api', 'metadataUri']) {
    if (typeof routes[key] !== 'string' || !/^https:\/\//.test(routes[key])) errors.push(`routes.${key} must be https`);
  }
  if (strict) {
    for (const [key, expected] of Object.entries(APPROVED_ROUTES)) {
      if (routes[key] !== expected) errors.push(`routes.${key} must be exactly ${expected} in ${stage} stage`);
    }
  }
  if (routes.metadataUri && !routes.metadataUri.startsWith('https://app.a9.lat/')) {
    warnings.push('metadataUri differs from the audited https://app.a9.lat/a9.json entry; master/controller addresses change with it');
  }

  // --- Economics / inventory / alerts ---------------------------------------------------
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
  // D-05 inventory thresholds: A9_HARD_STOP_A9_RAW (Worker business hard stop) and the
  // operator low-water alert line. Both must be explicit positive integer strings;
  // hardStop >= A9_PRESALE_MIN_A9_RAW (2,500 A9) and hardStop <= lowInventoryA9Raw.
  // The hard stop is NOT required to cover the largest single SKU (chest_legendary
  // 1,025,000 A9): per-SKU requiredA9Raw is a separate AND condition.
  const invThresholdErrors = inventoryThresholdErrors({
    hardStopA9Raw: typeof inv.hardStopA9Raw === 'string' ? inv.hardStopA9Raw : '',
    lowInventoryA9Raw: typeof inv.lowInventoryA9Raw === 'string' ? inv.lowInventoryA9Raw : '',
  });
  if (invThresholdErrors.length) errors.push(...invThresholdErrors);

  const alerts = cfg.alerts || {};
  if (!(Number(alerts.runnerHeartbeatMaxStaleSec) >= 30 && Number(alerts.runnerHeartbeatMaxStaleSec) <= 180)) {
    errors.push('alerts.runnerHeartbeatMaxStaleSec must be within 30..180');
  }
  if (!(Number(alerts.backupMaxAgeHours) > 0)) errors.push('alerts.backupMaxAgeHours must be positive');

  // Never allow obvious secrets in a config file. `launch.requiredSecrets` holds declared
  // NAMES only and is validated above against a fixed allowlist, so exclude that one array
  // from the heuristic (e.g. "A9_BOT_TOKEN" is a name, not a secret value).
  let scanTarget = cfg;
  if (launch && typeof launch === 'object' && !Array.isArray(launch) && Array.isArray(launch.requiredSecrets)) {
    scanTarget = { ...cfg, launch: { ...launch, requiredSecrets: launch.requiredSecrets.map(() => '<declared-secret-name>') } };
  }
  const raw = JSON.stringify(scanTarget);
  if (/(?:seed_phrase|mnemonic|private_key|api_token|bot_token|secret_key)/i.test(raw)) {
    errors.push('config must not contain secret-like fields (secrets are injected at deploy time, never stored in repo config)');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      roles: normalizeRoleSet(roles),
      placeholderRoles: placeholders,
      gatesClosed: REQUIRED_GATE_OFF.every(n => gates[n] === '0'),
      launchStage: stage ?? 'invalid',
      requiredSecrets: Array.isArray(launch?.requiredSecrets) ? [...launch.requiredSecrets] : [],
    },
  };
}
