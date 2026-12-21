// D-02: single authoritative backend control for NEW real-funds intake.
//
// `A9_LIVE_FUNDS_ENABLED` is written by the reviewed launch-stage config/wrangler
// generator (D-01): closed => "0", pilot/public => "1".  Every new-money channel
// (checkout policy + wallet signing review) consults `liveFundsAllows`, so turning
// the switch off closes all new payment intents/signatures while order lookup,
// safe exit, already-paid fulfilment and refunds keep working.
//
// Backwards compatibility: pre-D-01 environments/tests may have neither
// A9_LIVE_FUNDS_ENABLED nor A9_LAUNCH_STAGE.  Only that legacy shape returns
// `null` from liveFundsEnabled and falls back to the existing per-channel gates.
// Production wrangler always sets both variables, and preflight/runtime validation
// rejects a half-configured stage, so a deployed environment can never rely on
// the legacy fallback accidentally.

export const LAUNCH_STAGES = Object.freeze(['closed', 'pilot', 'public']);

// D-05: distinct A9 thresholds (never conflate them).
//
// - A9_PRESALE_MIN_A9_RAW = 2,500 A9: Runner executable/shippable floor. The payout
//   daemon reports inventory.presale.ok against this floor; below it the Runner cannot
//   execute even one order. It is NOT the business stop-new-orders line.
// - A9_HARD_STOP_A9_RAW = 1,000,000 A9: business floor enforced by the Worker's unified
//   new-checkout gate. When a fresh inventory snapshot reports a9AvailableRaw < hardStop,
//   ALL new paid entry points are refused (503 HOT_WALLET_BELOW_HARD_STOP), including
//   card/fuse/market/stake paths that do not need a Runner payout. Existing orders,
//   refunds, claims, exits and order lookup remain available.
// - lowInventoryA9Raw = 3,000,000 A9: operator alert line ("LOW"), never an automatic
//   stop by itself; the Worker hard stop above is the automatic control.
//
// The hard stop is a global "available balance floor". It is an AND condition with the
// per-SKU requiredA9Raw check in the new-checkout gate, NOT a replacement for it. The
// largest single-order A9 demand is chest_legendary = 1,025,000 A9 (> 1,000,000). That
// is safe: between 1,000,000 and 1,025,000 A9 a legendary order is rejected by its
// per-SKU requirement while ordinary SKUs can still be bought; below 1,000,000 no new
// order of any tier is accepted. An owner who wants no new order at all in the
// 1,000,000..1,025,000 band can raise A9_HARD_STOP_A9_RAW (and
// config.inventory.hardStopA9Raw) to >= 1,025,000 A9 (pending confirmation).
export const A9_HARD_STOP_ENV = 'A9_HARD_STOP_A9_RAW';
export const A9_PRESALE_MIN_ENV = 'A9_PRESALE_MIN_A9_RAW';
export const A9_PRESALE_MIN_DEFAULT_RAW = 2_500_000_000_000n; // 2,500 A9
export const A9_MAX_SINGLE_ORDER_A9_RAW = 1_025_000_000_000_000n; // chest_legendary 1,025,000 A9 (per-SKU check)
export const A9_HARD_STOP_DEFAULT_RAW = 1_000_000_000_000_000n; // 1,000,000 A9 business hard stop
const A9_RAW_INTEGER = /^[1-9][0-9]*$/;

/**
 * Validate the reviewed A9 thresholds. `hardStopA9Raw` must be a positive integer
 * string, >= A9_PRESALE_MIN_A9_RAW (2,500 A9) and, when `lowInventoryA9Raw` is
 * supplied, <= the 3,000,000 A9 low-water alert line. It is deliberately NOT required
 * to cover the largest single SKU (see the AND-condition explanation above).
 * Returns human-readable errors (never throws on malformed/number input).
 */
export function inventoryThresholdErrors({
  hardStopA9Raw,
  presaleMinA9Raw = A9_PRESALE_MIN_DEFAULT_RAW.toString(),
  lowInventoryA9Raw = null,
} = {}) {
  const errors = [];
  const hardText = typeof hardStopA9Raw === 'string' ? hardStopA9Raw.trim() : '';
  const minText = typeof presaleMinA9Raw === 'string' ? presaleMinA9Raw.trim() : '';
  const hardOk = A9_RAW_INTEGER.test(hardText);
  const minOk = A9_RAW_INTEGER.test(minText);
  if (!hardOk) errors.push(`${A9_HARD_STOP_ENV} must be a positive integer string of A9 raw units (1 A9 = 1,000,000,000 raw)`);
  if (!minOk) errors.push(`${A9_PRESALE_MIN_ENV} must be a positive integer string of A9 raw units`);
  if (hardOk && minOk) {
    const hardStop = BigInt(hardText);
    const min = BigInt(minText);
    if (hardStop < min) errors.push(`${A9_HARD_STOP_ENV} (${hardText}) must be >= ${A9_PRESALE_MIN_ENV} (${minText})`);
  }
  if (lowInventoryA9Raw !== null && lowInventoryA9Raw !== undefined) {
    const lowText = typeof lowInventoryA9Raw === 'string' ? lowInventoryA9Raw.trim() : '';
    if (!A9_RAW_INTEGER.test(lowText)) {
      errors.push('inventory.lowInventoryA9Raw must be a positive integer string of A9 raw units');
    } else if (hardOk && BigInt(hardText) > BigInt(lowText)) {
      errors.push(`${A9_HARD_STOP_ENV} (${hardText}) must be <= lowInventoryA9Raw (${lowText})`);
    }
  }
  return errors;
}

/** Resolve the Worker hard-stop threshold. Production without it fails closed. */
export function resolveInventoryHardStop(env = {}) {
  const raw = env?.[A9_HARD_STOP_ENV];
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!text) {
    const production = String(env?.A9_ENVIRONMENT || '').trim().toLowerCase() === 'production';
    if (production) {
      return { ok: false, code: 'INVENTORY_HARD_STOP_UNCONFIGURED', reason: `${A9_HARD_STOP_ENV} is not configured for production` };
    }
    // Legacy non-production environments/tests keep the reviewed default instead of
    // silently allowing unlimited new checkout. Never used for a production deployment.
    return { ok: true, value: A9_HARD_STOP_DEFAULT_RAW, legacy: true };
  }
  if (!A9_RAW_INTEGER.test(text)) {
    return { ok: false, code: 'INVENTORY_HARD_STOP_INVALID', reason: `${A9_HARD_STOP_ENV} must be a positive integer string` };
  }
  return { ok: true, value: BigInt(text) };
}

/** Resolve the Runner executable/shippable floor; malformed/missing values use 2,500 A9. */
export function resolvePresaleMinA9Raw(env = {}) {
  const raw = env?.[A9_PRESALE_MIN_ENV];
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  return A9_RAW_INTEGER.test(text) ? BigInt(text) : A9_PRESALE_MIN_DEFAULT_RAW;
}
export const PAYMENT_APPROVAL_GATES = Object.freeze([
  'A9_WEB_CHECKOUT_APPROVED', 'A9_TELEGRAM_GRAM_CHECKOUT_APPROVED',
]);
export const BUSINESS_GATES = Object.freeze([
  'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED',
  'A9_CARD_MARKET_ENABLED', 'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED',
]);
export const ALL_FUNDS_GATES = Object.freeze([...PAYMENT_APPROVAL_GATES, ...BUSINESS_GATES]);

const str = (value) => (value === undefined || value === null ? undefined : String(value).trim());

/** true = open, false = closed, null = legacy environment without the switch. */
export function liveFundsEnabled(env = {}) {
  const live = str(env?.A9_LIVE_FUNDS_ENABLED);
  const stage = str(env?.A9_LAUNCH_STAGE);
  if (live === undefined || live === '') {
    // Declared stage without the authoritative switch is never treated as open.
    return stage === undefined || stage === '' ? null : false;
  }
  if (live === '1') return true;
  if (live === '0') return false;
  return false; // malformed value fails closed
}

/** Whether new money intake is allowed (legacy environments fall back to their gates). */
export function liveFundsAllows(env = {}) {
  const resolved = liveFundsEnabled(env);
  return resolved === null ? true : resolved;
}

/**
 * Startup/first-request cross-check of the stage variables against each other and the
 * raw gate flags.  Returns null when consistent (or legacy/unset), otherwise a
 * validateCandidateEnv-style {ok:false, code, missing} object.  This is the runtime
 * last line of defence against hand-edited config drifting from the reviewed stage.
 */
export function validateLaunchStageEnv(env = {}) {
  const stage = str(env?.A9_LAUNCH_STAGE);
  const live = str(env?.A9_LIVE_FUNDS_ENABLED);
  if ((stage === undefined || stage === '') && (live === undefined || live === '')) return null;
  if (stage === undefined || stage === '') {
    return { ok: false, code: 'LAUNCH_STAGE_FUNDS_INCOMPLETE', missing: ['A9_LAUNCH_STAGE'] };
  }
  if (!LAUNCH_STAGES.includes(stage)) {
    return { ok: false, code: 'INVALID_LAUNCH_STAGE', missing: ['A9_LAUNCH_STAGE'] };
  }
  if (live === undefined || live === '') {
    return { ok: false, code: 'LAUNCH_STAGE_FUNDS_INCOMPLETE', missing: ['A9_LIVE_FUNDS_ENABLED'] };
  }
  if (!['0', '1'].includes(live)) {
    return { ok: false, code: 'LAUNCH_STAGE_FUNDS_MISMATCH', missing: ['A9_LIVE_FUNDS_ENABLED'] };
  }
  const gate = (key) => str(env?.[key]);
  const openGates = ALL_FUNDS_GATES.filter((key) => gate(key) === '1');
  const badGates = ALL_FUNDS_GATES.filter((key) => !['0', '1', undefined, ''].includes(gate(key)));
  if (badGates.length) return { ok: false, code: 'LAUNCH_STAGE_GATE_INVALID', missing: badGates };

  if (stage === 'closed') {
    if (live !== '0') return { ok: false, code: 'LAUNCH_STAGE_FUNDS_MISMATCH', missing: ['A9_LIVE_FUNDS_ENABLED'] };
    const missing = [];
    if (str(env.A9_PUBLIC_READ_ONLY ?? '1') !== '1') missing.push('A9_PUBLIC_READ_ONLY');
    if (str(env.A9_PILOT_MODE ?? 'allowlist') !== 'allowlist') missing.push('A9_PILOT_MODE');
    if (openGates.length) missing.push(...openGates);
    if (str(env.A9_BRONZE_LAUNCH_ONLY ?? '0') !== '0') missing.push('A9_BRONZE_LAUNCH_ONLY');
    if (missing.length) return { ok: false, code: 'LAUNCH_STAGE_CLOSED_WITH_OPEN_GATES', missing };
    return null;
  }

  if (live !== '1') return { ok: false, code: 'LAUNCH_STAGE_FUNDS_MISMATCH', missing: ['A9_LIVE_FUNDS_ENABLED'] };
  const missing = [];
  if (str(env.A9_PUBLIC_READ_ONLY ?? '0') !== '0') missing.push('A9_PUBLIC_READ_ONLY');
  if (str(env.A9_REQUIRE_RUNNER_HEARTBEAT ?? '0') !== '1') missing.push('A9_REQUIRE_RUNNER_HEARTBEAT');
  if (stage === 'pilot') {
    if (str(env.A9_PILOT_MODE ?? '') !== 'allowlist') missing.push('A9_PILOT_MODE');
    if (!str(env.A9_PILOT_ALLOWLIST_WALLETS ?? '')) missing.push('A9_PILOT_ALLOWLIST_WALLETS');
    if (!PAYMENT_APPROVAL_GATES.some((key) => gate(key) === '1')) missing.push('PAYMENT_APPROVAL_GATES');
    if (!BUSINESS_GATES.some((key) => gate(key) === '1')) missing.push('BUSINESS_GATES');
  } else {
    // public: full feature launch, no allowlist, no bronze limitation, all gates on.
    if (str(env.A9_PILOT_MODE ?? '') !== 'public') missing.push('A9_PILOT_MODE');
    if (str(env.A9_BRONZE_LAUNCH_ONLY ?? '0') !== '0') missing.push('A9_BRONZE_LAUNCH_ONLY');
    if (str(env.A9_PILOT_ALLOWLIST_WALLETS ?? '') !== '') missing.push('A9_PILOT_ALLOWLIST_WALLETS');
    for (const key of ALL_FUNDS_GATES) if (gate(key) !== '1') missing.push(key);
  }
  if (missing.length) return { ok: false, code: 'LAUNCH_STAGE_GATES_INCOMPLETE', missing };
  // D-05: pilot/public must explicitly carry both reviewed A9 thresholds. The hard stop
  // shape (positive integer, >= 2,500 A9, <= low-water line when present) is enforced here
  // at boot as a last line of defence behind preflight/the reviewed generator.
  const thresholdMissing = [A9_HARD_STOP_ENV, A9_PRESALE_MIN_ENV].filter((key) => {
    const value = str(env?.[key]);
    return value === undefined || value === '';
  });
  if (thresholdMissing.length) {
    return { ok: false, code: 'INVENTORY_THRESHOLDS_MISSING', missing: thresholdMissing };
  }
  const thresholdErrors = inventoryThresholdErrors({
    hardStopA9Raw: String(env.A9_HARD_STOP_A9_RAW).trim(),
    presaleMinA9Raw: String(env.A9_PRESALE_MIN_A9_RAW).trim(),
  });
  if (thresholdErrors.length) {
    return { ok: false, code: 'INVENTORY_THRESHOLDS_INVALID', missing: [A9_HARD_STOP_ENV, A9_PRESALE_MIN_ENV], errors: thresholdErrors };
  }
  return null;
}

/** The channel policy used by /api/config and the central new-checkout guard. */
export function liveFundsRequestGate(env = {}) {
  const stageCheck = validateLaunchStageEnv(env);
  if (stageCheck) return stageCheck;
  if (!liveFundsAllows(env)) {
    return { ok: false, code: 'LIVE_FUNDS_DISABLED', missing: ['A9_LIVE_FUNDS_ENABLED'] };
  }
  return null;
}
