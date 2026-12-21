import test from 'node:test';
import assert from 'node:assert/strict';
import {
  liveFundsEnabled, liveFundsAllows, validateLaunchStageEnv, liveFundsRequestGate,
  PAYMENT_APPROVAL_GATES, BUSINESS_GATES, ALL_FUNDS_GATES,
} from '../src/live-funds.mjs';
import { checkoutPolicy } from '../src/v175/checkout.mjs';
import { validateCandidateEnv } from '../src/cf-worker.mjs';

const allOpen = Object.fromEntries(ALL_FUNDS_GATES.map((key) => [key, '1']));
const closedGates = Object.fromEntries(ALL_FUNDS_GATES.map((key) => [key, '0']));
// D-05: pilot/public explicitly carry both reviewed A9 thresholds.
const thresholds = { A9_HARD_STOP_A9_RAW: '1000000000000000', A9_PRESALE_MIN_A9_RAW: '2500000000000' };
const base = { ...thresholds, A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.5', A9_REQUIRE_RUNNER_HEARTBEAT: '1', A9_PUBLIC_READ_ONLY: '0', ...allOpen };
const publicEnv = { ...base, A9_LAUNCH_STAGE: 'public', A9_LIVE_FUNDS_ENABLED: '1', A9_PILOT_MODE: 'public', A9_BRONZE_LAUNCH_ONLY: '0', A9_PILOT_ALLOWLIST_WALLETS: '' };
const pilotEnv = { ...base, A9_LAUNCH_STAGE: 'pilot', A9_LIVE_FUNDS_ENABLED: '1', A9_PILOT_MODE: 'allowlist', A9_BRONZE_LAUNCH_ONLY: '0', A9_PILOT_ALLOWLIST_WALLETS: 'UQB7NS9PCL-t1rU8Z9s8U6JIdQNzZpoieMjFcUo5UjAOkqoE', A9_WEB_CHECKOUT_APPROVED: '1', A9_PRESALE_OPEN: '1', ...Object.fromEntries(ALL_FUNDS_GATES.filter((k) => !['A9_WEB_CHECKOUT_APPROVED', 'A9_PRESALE_OPEN'].includes(k)).map((k) => [k, '0'])) };
const closedEnv = { A9_LAUNCH_STAGE: 'closed', A9_LIVE_FUNDS_ENABLED: '0', A9_PUBLIC_READ_ONLY: '1', A9_PILOT_MODE: 'allowlist', A9_BRONZE_LAUNCH_ONLY: '0', A9_REQUIRE_RUNNER_HEARTBEAT: '1', ...closedGates };

test('liveFundsEnabled: explicit switch wins; missing switch is fail-closed when a stage is declared; only fully legacy env falls back', () => {
  assert.equal(liveFundsEnabled({}), null);
  assert.equal(liveFundsAllows({}), true, 'legacy env without stage or switch falls back to per-channel gates');
  assert.equal(liveFundsEnabled({ A9_LIVE_FUNDS_ENABLED: '1' }), true);
  assert.equal(liveFundsEnabled({ A9_LIVE_FUNDS_ENABLED: '0' }), false);
  assert.equal(liveFundsEnabled({ A9_LIVE_FUNDS_ENABLED: 'yes' }), false, 'malformed value fails closed');
  assert.equal(liveFundsEnabled({ A9_LAUNCH_STAGE: 'public' }), false, 'stage declared without switch is never open');
  assert.equal(liveFundsAllows({ A9_LAUNCH_STAGE: 'public' }), false);
  assert.equal(liveFundsEnabled({ A9_LAUNCH_STAGE: 'closed', A9_LIVE_FUNDS_ENABLED: '1' }), true, 'raw switch truth; stage cross-check is separate');
});

test('validateLaunchStageEnv: closed/pilot/public consistent configs pass, unapproved combinations fail closed', () => {
  assert.equal(validateLaunchStageEnv({}), null, 'legacy env is not rejected');
  assert.equal(validateLaunchStageEnv(closedEnv), null);
  assert.equal(validateLaunchStageEnv(pilotEnv), null);
  assert.equal(validateLaunchStageEnv(publicEnv), null);

  const expectCode = (env, code) => {
    const result = validateLaunchStageEnv(env);
    assert.ok(result, `expected failure ${code}`);
    assert.equal(result.ok, false);
    assert.equal(result.code, code, JSON.stringify(result));
  };
  expectCode({ A9_LAUNCH_STAGE: 'public' }, 'LAUNCH_STAGE_FUNDS_INCOMPLETE');
  expectCode({ A9_LIVE_FUNDS_ENABLED: '1' }, 'LAUNCH_STAGE_FUNDS_INCOMPLETE');
  expectCode({ ...publicEnv, A9_LAUNCH_STAGE: 'beta' }, 'INVALID_LAUNCH_STAGE');
  expectCode({ ...publicEnv, A9_LIVE_FUNDS_ENABLED: '0' }, 'LAUNCH_STAGE_FUNDS_MISMATCH');
  expectCode({ ...closedEnv, A9_LIVE_FUNDS_ENABLED: '1' }, 'LAUNCH_STAGE_FUNDS_MISMATCH');
  expectCode({ ...publicEnv, A9_LIVE_FUNDS_ENABLED: 'yes' }, 'LAUNCH_STAGE_FUNDS_MISMATCH');
  expectCode({ ...closedEnv, A9_WEB_CHECKOUT_APPROVED: '1' }, 'LAUNCH_STAGE_CLOSED_WITH_OPEN_GATES');
  expectCode({ ...closedEnv, A9_PUBLIC_READ_ONLY: '0' }, 'LAUNCH_STAGE_CLOSED_WITH_OPEN_GATES');
  expectCode({ ...closedEnv, A9_PILOT_MODE: 'public' }, 'LAUNCH_STAGE_CLOSED_WITH_OPEN_GATES');
  expectCode({ ...publicEnv, A9_PUBLIC_READ_ONLY: '1' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...publicEnv, A9_BRONZE_LAUNCH_ONLY: '1' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...publicEnv, A9_PILOT_MODE: 'allowlist' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...publicEnv, A9_PILOT_ALLOWLIST_WALLETS: pilotEnv.A9_PILOT_ALLOWLIST_WALLETS }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...publicEnv, A9_PRESALE_OPEN: '0' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...publicEnv, A9_REQUIRE_RUNNER_HEARTBEAT: '0' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...pilotEnv, A9_PILOT_MODE: 'public' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...pilotEnv, A9_PILOT_ALLOWLIST_WALLETS: '' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...pilotEnv, A9_WEB_CHECKOUT_APPROVED: '0' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...pilotEnv, A9_PRESALE_OPEN: '0' }, 'LAUNCH_STAGE_GATES_INCOMPLETE');
  expectCode({ ...publicEnv, A9_CARD_FUSE_ENABLED: 'maybe' }, 'LAUNCH_STAGE_GATE_INVALID');
  // D-05: pilot/public must explicitly carry valid A9 inventory thresholds.
  expectCode({ ...publicEnv, A9_HARD_STOP_A9_RAW: undefined }, 'INVENTORY_THRESHOLDS_MISSING');
  expectCode({ ...pilotEnv, A9_PRESALE_MIN_A9_RAW: undefined }, 'INVENTORY_THRESHOLDS_MISSING');
  expectCode({ ...publicEnv, A9_HARD_STOP_A9_RAW: '1000000' }, 'INVENTORY_THRESHOLDS_INVALID');
  expectCode({ ...publicEnv, A9_PRESALE_MIN_A9_RAW: 'abc' }, 'INVENTORY_THRESHOLDS_INVALID');
  expectCode({ ...publicEnv, A9_HARD_STOP_A9_RAW: '1000000000000' }, 'INVENTORY_THRESHOLDS_INVALID');
  expectCode({ ...publicEnv, A9_HARD_STOP_A9_RAW: '1000000000000000', A9_PRESALE_MIN_A9_RAW: '2000000000000000' }, 'INVENTORY_THRESHOLDS_INVALID');
  // Legacy closed environments do not need the new thresholds (no new funds can open).
  assert.equal(validateLaunchStageEnv({ ...closedEnv, A9_HARD_STOP_A9_RAW: undefined, A9_PRESALE_MIN_A9_RAW: undefined }), null);
  // pilot may intentionally leave some channels/business gates closed.
  assert.equal(validateLaunchStageEnv({ ...pilotEnv, A9_CARD_MARKET_ENABLED: '0' }), null);
});

test('liveFundsRequestGate: closed switch blocks even when all other gates are on', () => {
  assert.equal(liveFundsRequestGate(publicEnv), null);
  const closed = liveFundsRequestGate({ ...publicEnv, A9_LIVE_FUNDS_ENABLED: '0' });
  assert.equal(closed.code, 'LAUNCH_STAGE_FUNDS_MISMATCH');
  const legacyClosed = liveFundsRequestGate({ A9_LIVE_FUNDS_ENABLED: '0', ...allOpen });
  assert.equal(legacyClosed.ok, false, 'switch without the rest of the stage pair is still fail-closed');
  assert.ok(['LIVE_FUNDS_DISABLED', 'LAUNCH_STAGE_FUNDS_INCOMPLETE'].includes(legacyClosed.code));
});

test('checkoutPolicy: the single live-funds switch closes BOTH channels; no approval can override it', () => {
  const env = { A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.5', A9_REQUIRE_RUNNER_HEARTBEAT: '1', A9_PUBLIC_READ_ONLY: '0', A9_WEB_CHECKOUT_APPROVED: '1', A9_TELEGRAM_GRAM_CHECKOUT_APPROVED: '1' };
  assert.deepEqual(checkoutPolicy({ ...env, A9_LIVE_FUNDS_ENABLED: '1' }), { web: true, mini: true });
  assert.deepEqual(checkoutPolicy({ ...env, A9_LIVE_FUNDS_ENABLED: '0' }), { web: false, mini: false });
  assert.deepEqual(checkoutPolicy({ ...env, A9_LAUNCH_STAGE: 'closed', A9_LIVE_FUNDS_ENABLED: '0' }), { web: false, mini: false });
  // legacy env (no switch at all) keeps its old per-channel behaviour for old tests/deployments.
  assert.deepEqual(checkoutPolicy(env), { web: true, mini: true });
  // channel approvals themselves are still independent.
  assert.deepEqual(checkoutPolicy({ ...env, A9_LIVE_FUNDS_ENABLED: '1', A9_TELEGRAM_GRAM_CHECKOUT_APPROVED: '0' }), { web: true, mini: false });
});

test('validateCandidateEnv: a drifed launch stage / live-funds pair fails worker validation before missing-var noise', () => {
  const mismatch = validateCandidateEnv({ A9_ENVIRONMENT: 'production', A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.5', A9_LAUNCH_STAGE: 'public', A9_LIVE_FUNDS_ENABLED: '0' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'LAUNCH_STAGE_FUNDS_MISMATCH');
  const closedOpen = validateCandidateEnv({ A9_ENVIRONMENT: 'production', A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.5', A9_LAUNCH_STAGE: 'closed', A9_LIVE_FUNDS_ENABLED: '0', A9_WEB_CHECKOUT_APPROVED: '1' });
  assert.equal(closedOpen.code, 'LAUNCH_STAGE_CLOSED_WITH_OPEN_GATES');
  assert.ok(closedOpen.missing.includes('A9_WEB_CHECKOUT_APPROVED'));
  // a half-set stage is rejected even when the rest of the env looks like a candidate.
  const half = validateCandidateEnv({ A9_ENVIRONMENT: 'candidate', A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.5', A9_LIVE_FUNDS_ENABLED: '1' });
  assert.equal(half.code, 'LAUNCH_STAGE_FUNDS_INCOMPLETE');
});

test('all nine gates are enumerated exactly once (2 approvals + 7 business)', () => {
  assert.equal(PAYMENT_APPROVAL_GATES.length, 2);
  assert.equal(BUSINESS_GATES.length, 7);
  assert.equal(new Set(ALL_FUNDS_GATES).size, 9);
});
