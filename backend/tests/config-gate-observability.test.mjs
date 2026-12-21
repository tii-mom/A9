import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { validateDeployEnv } from '../src/cf-worker.mjs';

const origin = 'https://worker.example';
const marker = 'synthetic-private-marker';

test('deployment 503 keeps its public contract; operator log only names absent production bindings', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const env = { A9_ENVIRONMENT: 'production', A9_PUBLIC_ORIGIN: `https://${marker}.example` };
  const expected = validateDeployEnv(env);
  assert.equal(expected.code, 'PRODUCTION_CONFIG_INCOMPLETE');
  for (const path of ['/api/health', '/api/config', `/api/user/${marker}`]) {
    const res = await worker.fetch(new Request(`${origin}${path}?local=${marker}`, {
      headers: { 'cf-connecting-ip': '192.0.2.123', ...(path.includes(marker) ? { authorization: `Bearer ${marker}` } : {}) },
    }), env);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { ok: false, error: { code: expected.code,
      message: 'Deployment environment missing required bindings/config: ' + expected.missing.join(', '),
      missing: expected.missing } });
    const [raw] = warnings.mock.calls.at(-1).arguments;
    const log = JSON.parse(raw);
    assert.equal(log.action, 'edge.config_rejected');
    assert.equal(log.statusCode, 503);
    assert.equal(log.path, path.startsWith('/api/user/') ? null : path);
    assert.equal(log.clientIp, null);
    assert.deepEqual(log.detail, { code: expected.code, missingBindings: [
      'DB', 'A9_JETTON_MASTER_ADDRESS', 'A9_ROUND_CONTROLLER_ADDRESS',
      'A9_PRESALE_HOT_WALLET_ADDRESS', 'A9_TON_PROOF_DOMAINS', 'A9_ALLOWED_ORIGINS',
    ] });
    assert(!raw.includes(marker));
    assert(!raw.includes('192.0.2.123'));
  }
  assert.equal(warnings.mock.callCount(), 3);
});

test('candidate rejection is uncacheable without exporting candidate diagnostics to the operator log', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const res = await worker.fetch(new Request(origin + '/api/config'), { A9_ENVIRONMENT: 'candidate' });
  const body = await res.json();
  assert.equal(body.error.code, 'CANDIDATE_CONFIG_INCOMPLETE');
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(JSON.parse(warnings.mock.calls[0].arguments[0]).detail, { code: body.error.code });
});

test('origin rejection does not persist private path, query, header, IP or body', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const res = await worker.fetch(new Request(origin + '/api/orders/' + marker + '?ref=' + marker, {
    method: 'POST', body: marker, headers: {
      origin: 'https://untrusted.example', authorization: 'Bearer ' + marker, 'cf-connecting-ip':'192.0.2.123',
    },
  }), { A9_ALLOWED_ORIGINS: origin });
  assert.equal(res.status,403);
  const [raw] = warnings.mock.calls.at(-1).arguments;
  assert.equal(JSON.parse(raw).path,null);
  assert.equal(JSON.parse(raw).action,'edge.origin_forbidden');
  assert.doesNotMatch(raw,/192\.0\.2\.123|synthetic-private-marker|untrusted\.example/);
});
