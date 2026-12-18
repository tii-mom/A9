import { addressKey, parseTonAddress } from './ton-address.mjs';

// Pinned to the independently verified v17.3 deployment on TON testnet (-3).
const master = addressKey('kQADOkFa-DzTNOGulJOmJtqdbNpGMo5qWMhEANfkeh4_C1OT');
export const FAST_CONTROLLER = addressKey('kQAzM96qmzNzSSms_V8JEviQ8OXpdDzuhW0flHzfKHT7OSHK');
export const FAST_TIMING = Object.freeze({
  stakeDurationSeconds: 120, earlyWindowSeconds: 30, observationSeconds: 60,
  candleCount: 12, minQualifiedCandles: 8, abortTimeoutSeconds: 120,
  vestingSeconds: 600, roleTimelockSeconds: 60,
});

export function isIsolatedFast(env) {
  const jm = env.A9_JETTON_MASTER_ADDRESS, rc = env.A9_ROUND_CONTROLLER_ADDRESS;
  return env.A9_NETWORK === 'testnet' && addressKey(jm) === master && addressKey(rc) === FAST_CONTROLLER
    && parseTonAddress(jm).testOnly !== false && parseTonAddress(rc).testOnly !== false;
}

export function referencesIsolatedFast(env) {
  const pair = [env.A9_JETTON_MASTER_ADDRESS, env.A9_ROUND_CONTROLLER_ADDRESS].map(addressKey);
  return pair.includes(master) || pair.includes(FAST_CONTROLLER);
}

export function fastBindingErrors(env) {
  if (!referencesIsolatedFast(env)) return [];
  if (!isIsolatedFast(env) || env.A9_ENVIRONMENT !== 'candidate' || env.A9_PROTOCOL_VERSION !== 'v17') {
    return ['ISOLATED_FAST_PAIR'];
  }
  const t = FAST_TIMING;
  const required = {
    A9_STAKE_SECONDS: t.stakeDurationSeconds, A9_EARLY_WINDOW_SECONDS: t.earlyWindowSeconds,
    A9_OBS_SECONDS: t.observationSeconds, A9_ABORT_TIMEOUT_SECONDS: t.abortTimeoutSeconds,
    A9_VESTING_SECONDS: t.vestingSeconds,
  };
  // The three remaining values are fixed in contract storage, not Worker overrides.
  const optional = { A9_CANDLE_COUNT:t.candleCount, A9_MIN_QUALIFIED:t.minQualifiedCandles, A9_ROLE_TIMELOCK_SECONDS:t.roleTimelockSeconds };
  return Object.entries({ ...required, ...optional })
    .filter(([key, value]) => (key in required || env[key] !== undefined) && String(env[key]) !== String(value))
    .map(([key]) => key);
}
