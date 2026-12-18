import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { validateDeployEnv } from '../src/cf-worker.mjs';

const origin = 'https://a9-pairing.invalid';
const configured = {
  DB: {},
  A9_JETTON_MASTER_ADDRESS: `0:${'11'.repeat(32)}`,
  A9_ROUND_CONTROLLER_ADDRESS: `0:${'22'.repeat(32)}`,
  A9_PRESALE_HOT_WALLET_ADDRESS: `0:${'33'.repeat(32)}`,
  A9_PUBLIC_ORIGIN: origin,
  A9_TON_PROOF_DOMAINS: 'a9-pairing.invalid',
  A9_ALLOWED_ORIGINS: origin,
  A9_TG_BOT_HANDLE: 'A9_FixtureCandidateBot',
  A9_STAKE_SECONDS: '120',
  A9_EARLY_WINDOW_SECONDS: '30',
  A9_OBS_SECONDS: '60',
  A9_ABORT_TIMEOUT_SECONDS: '180',
  A9_VESTING_SECONDS: '600',
};

test('requires the explicit production/mainnet and candidate/testnet pairs', () => {
  const check = (environment, network) => validateDeployEnv({
    ...configured, A9_ENVIRONMENT: environment, A9_NETWORK: network,
  });
  assert.equal(check('production', 'mainnet').ok, true);
  assert.equal(check(' Candidate ', ' TESTNET ').ok, true);
  assert.equal(check('', 'testnet').ok, true);
  assert.equal(check('', '').ok, true);
  for (const [environment, network] of [
    ['production', 'testnet'], ['production', 'typo'], ['candidate', 'mainnet'],
    ['candidate', 'typo'], ['development', 'mainnet'],
  ]) {
    assert.deepEqual(check(environment, network), {
      ok: false, code: 'DEPLOYMENT_NETWORK_MISMATCH', missing: ['A9_ENVIRONMENT|A9_NETWORK'],
    });
  }
  assert.deepEqual(check('', 'mainnet'), {
    ok: false, code: 'PRODUCTION_CONFIG_INCOMPLETE', missing: ['A9_ENVIRONMENT'],
  });
  assert.deepEqual(check('production', ''), {
    ok: false, code: 'PRODUCTION_CONFIG_INCOMPLETE', missing: ['A9_NETWORK'],
  });
  assert.deepEqual(check('candidate', ''), {
    ok: false, code: 'CANDIDATE_CONFIG_INCOMPLETE', missing: ['A9_NETWORK'],
  });
});

test('wrong network makes readiness probes unavailable and prevents scheduled work before DB access', async ({ mock }) => {
  mock.method(console, 'warn', () => {});
  const denyDb = mock.fn(() => assert.fail('unexpected database access'));
  const network = mock.method(globalThis, 'fetch', () => assert.fail('unexpected network access'));
  const env = { ...configured, A9_ENVIRONMENT: 'production', A9_NETWORK: 'testnet', DB: { prepare: denyDb } };
  for (const path of ['/api/config', '/api/health']) {
    const response = await worker.fetch(new Request(origin + path), env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).error.code, 'DEPLOYMENT_NETWORK_MISMATCH');
  }
  await assert.rejects(worker.scheduled({}, env), { code: 'DEPLOYMENT_NETWORK_MISMATCH' });
  await assert.rejects(worker.scheduled({}, { ...env, A9_NETWORK: '' }), { code: 'PRODUCTION_CONFIG_INCOMPLETE' });
  assert.equal(denyDb.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
});
