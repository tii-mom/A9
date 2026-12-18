// v17.5 协议版本接入回归：版本解析、只读就绪、生产门禁与 wrangler 默认值一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProtocolVersion, formatServiceProtocolVersion, isV174Protocol, isV175Protocol } from '../src/v15-indexer.mjs';
import { buildReadiness } from '../src/readiness.mjs';
import { validateCandidateEnv } from '../src/cf-worker.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('v17.5 is a first-class protocol version and never aliases v17.4', () => {
  assert.equal(resolveProtocolVersion('v17.5'), 'v17.5');
  assert.equal(formatServiceProtocolVersion('v17.5'), '17.5.0');
  assert.equal(isV175Protocol('v17.5'), true);
  assert.equal(isV174Protocol('v17.5'), false);
  assert.throws(() => resolveProtocolVersion('v99'), /Unsupported A9_PROTOCOL_VERSION/);
});

test('wrangler.toml defaults to v17.5 with all business gates closed', () => {
  const toml = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
  assert.ok(!/A9_PROTOCOL_VERSION\s*=\s*"v17"/.test(toml), 'old v17 default must not remain');
  const versions = [...toml.matchAll(/A9_PROTOCOL_VERSION\s*=\s*"([^"]+)"/g)].map(m => m[1]);
  assert.ok(versions.length >= 3);
  assert.deepEqual([...new Set(versions)], ['v17.5']);
  for (const key of ['A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED',
    'A9_CARD_MARKET_ENABLED', 'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED']) {
    const matches = [...toml.matchAll(new RegExp('^' + key + '\\s*=\\s*"([^"]*)"', 'gm'))];
    assert.ok(matches.length > 0, `${key} missing`);
    for (const m of matches) assert.equal(m[1], '0', `${key} must be closed`);
  }
});

test('readiness accepts v17.5 and reports the 17.5.0 service version', () => {
  const r = buildReadiness({
    env: { A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.5' },
    ps: { protocolState: { currentRoundId: 1 } },
    dbOk: true, dbBound: true, heartbeats: [], missingMigrations: [], nowSec: 1800000000,
  });
  assert.equal(r.protocolVersion, 'v17.5');
  assert.equal(r.serviceVersion, '17.5.0');
  const legacy = buildReadiness({
    env: { A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v99' },
    ps: { protocolState: { currentRoundId: 1 } },
    dbOk: true, dbBound: true, heartbeats: [], missingMigrations: [], nowSec: 1800000000,
  });
  assert.equal(legacy.protocolVersion, 'v99');
  assert.equal(legacy.serviceVersion, '17.3.0');
});

test('candidate env v17.5 fails closed when required addresses are absent', () => {
  const base = {
    DB: {}, A9_ENVIRONMENT: 'candidate', A9_PROTOCOL_VERSION: 'v17.5', A9_NETWORK: 'testnet',
    A9_STAKE_SECONDS: '86400', A9_EARLY_WINDOW_SECONDS: '21600', A9_OBS_SECONDS: '43200',
    A9_ABORT_TIMEOUT_SECONDS: '604800', A9_VESTING_SECONDS: '1209600',
  };
  const bad = validateCandidateEnv(base);
  assert.equal(bad.ok, false);
  assert.ok(bad.missing?.length > 0 || bad.code);
});

test('v175 adapter API is importable from the backend package', async () => {
  const v175 = await import('../src/v175/index.mjs');
  assert.ok(typeof v175.depositId === 'function' || v175.depositId);
  assert.ok(v175.MESSAGE_SPECS || v175.constants || v175.OP_RETRY_DEPOSIT_ACK);
});
