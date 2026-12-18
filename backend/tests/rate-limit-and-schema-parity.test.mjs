#!/usr/bin/env node
// 边缘限流（容量上限有界拒绝，不清表）+ 安全响应头 + 空库 Schema/迁移一致性。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import cfWorker, {
  checkEdgeRateLimit,
  resetEdgeRateLimitBuckets,
  edgeRateLimitBucketCount,
  edgeRateLimitOverflowCount,
} from '../src/cf-worker.mjs';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATHNAME = '/api/presale/intent';

await test('rate limiter prunes expired buckets instead of clearing the table', () => {
  resetEdgeRateLimitBuckets();
  const env = {};
  // 先制造一个高频客户端
  for (let i = 0; i < 20; i += 1) {
    assert.equal(checkEdgeRateLimit('POST', PATHNAME, '10.0.0.1', 1000, env).allowed, true);
  }
  const blocked = checkEdgeRateLimit('POST', PATHNAME, '10.0.0.1', 1001, env);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'LIMIT_REACHED');
  assert.ok(blocked.retryAfter >= 1);
  // 键轮换攻击：大量一次性（count=1）新 IP 不得把旧高频/已封禁计数挤掉
  for (let i = 0; i < 8500; i += 1) checkEdgeRateLimit('POST', PATHNAME, `10.1.${i >> 8}.${i & 255}`, 1001, env);
  assert.ok(edgeRateLimitBucketCount() <= 8000, 'bucket count must stay bounded');
  const stillBlocked = checkEdgeRateLimit('POST', PATHNAME, '10.0.0.1', 1002, env);
  assert.equal(stillBlocked.allowed, false, 'the original client must still be limited after a key-rotation flood');
  // 时间前进到窗口之后，过期桶被回收，新键重新可用
  const later = 1000 + 61;
  assert.equal(checkEdgeRateLimit('POST', PATHNAME, '10.9.9.9', later, env).allowed, true);
  resetEdgeRateLimitBuckets();
});

await test('per-route quota and overflow shard fallback prevent global bucket-capacity DoS without evicting blocked clients', () => {
  resetEdgeRateLimitBuckets();
  const env = {};
  // 先在目标路由打满一个恶意 IP 至封禁
  for (let i = 0; i < 20; i += 1) assert.equal(checkEdgeRateLimit('POST', PATHNAME, '172.16.0.0', 5000, env).allowed, true);
  assert.equal(checkEdgeRateLimit('POST', PATHNAME, '172.16.0.0', 5000, env).allowed, false);

  // 8,000 个合成 IP 各发 2 次请求试图塞满精确桶
  for (let i = 1; i <= 8000; i += 1) {
    const ip = `172.${16 + ((i >> 12) & 0x0f)}.${(i >> 8) & 0xff}.${i & 0xff}`;
    checkEdgeRateLimit('POST', PATHNAME, ip, 5000, env);
    checkEdgeRateLimit('POST', PATHNAME, ip, 5000, env);
  }
  // 1) 单路由精确桶上限（2,000）与全局上限（8,000）受严格约束，内存有界
  assert.ok(edgeRateLimitBucketCount() <= 2000, 'single route must not monopolize all 8,000 buckets');
  assert.ok(edgeRateLimitOverflowCount() > 0 && edgeRateLimitOverflowCount() <= 64);
  // 2) 原封禁 IP 仍严格受限，绝不能借轮换洗白额度
  const stillBlocked = checkEdgeRateLimit('POST', PATHNAME, '172.16.0.0', 5000, env);
  assert.equal(stillBlocked.allowed, false);
  assert.equal(stillBlocked.reason, 'LIMIT_REACHED');
  // 3) 另一条路由不受 /api/presale/intent 饱和影响，直接获得独立精确桶
  const otherRoute = checkEdgeRateLimit('GET', '/api/market/listings', '198.51.100.10', 5000, env);
  assert.equal(otherRoute.allowed, true);
  assert.notEqual(otherRoute.overflowShard, true);
  // 4) 窗口过期后所有溢出与精确桶自动回收
  assert.equal(checkEdgeRateLimit('POST', PATHNAME, '172.31.0.99', 5065, env).allowed, true);
  resetEdgeRateLimitBuckets();
});

await test('disabled limiter bypasses everything', () => {
  resetEdgeRateLimitBuckets();
  assert.equal(checkEdgeRateLimit('POST', PATHNAME, '1.2.3.4', 1, { A9_RATE_LIMIT_DISABLED: '1' }).allowed, true);
});

await test('cancel order and vault activity routes enforce dedicated per-minute quotas', () => {
  resetEdgeRateLimitBuckets();
  const env = {};
  const cancelPath = '/api/presale/orders/9dba9d5dd60dcdda9ee0b33db7c763fc/cancel';
  for (let i = 0; i < 20; i += 1) {
    assert.equal(checkEdgeRateLimit('POST', cancelPath, '203.0.113.10', 8000, env).allowed, true);
  }
  const blockedCancel = checkEdgeRateLimit('POST', cancelPath, '203.0.113.10', 8000, env);
  assert.equal(blockedCancel.allowed, false);
  assert.equal(blockedCancel.reason, 'LIMIT_REACHED');

  for (let i = 0; i < 10; i += 1) {
    assert.equal(checkEdgeRateLimit('GET', '/api/cards/chain-activity', '203.0.113.11', 8000, env).allowed, true);
  }
  assert.equal(checkEdgeRateLimit('GET', '/api/cards/chain-activity', '203.0.113.11', 8000, env).allowed, false);

  for (let i = 0; i < 30; i += 1) {
    assert.equal(checkEdgeRateLimit('GET', '/api/cards/activity', '203.0.113.12', 8000, env).allowed, true);
  }
  assert.equal(checkEdgeRateLimit('GET', '/api/cards/activity', '203.0.113.12', 8000, env).allowed, false);
  resetEdgeRateLimitBuckets();
});

async function callWorker(env, request) {
  return cfWorker.fetch(request, env, null);
}

await test('API responses carry HSTS, nosniff and no credentialed wildcard CORS', async () => {
  const missing = await callWorker({}, new Request('https://api.a9.lat/api/config', { method: 'GET' }));
  assert.equal(missing.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.equal(missing.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(missing.headers.get('access-control-allow-origin'), null);

  const preflight = await callWorker({ A9_ALLOWED_ORIGINS: 'https://a9.lat' },
    new Request('https://api.a9.lat/api/presale/intent', { method: 'OPTIONS', headers: { origin: 'https://a9.lat' } }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://a9.lat');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(preflight.headers.get('vary'), 'Origin');
  assert.match(preflight.headers.get('access-control-allow-headers'), /x-idempotency-key/);
  assert.equal(preflight.headers.get('strict-transport-security'), 'max-age=31536000');

  const forbidden = await callWorker({ A9_ALLOWED_ORIGINS: 'https://a9.lat' },
    new Request('https://api.a9.lat/api/presale/intent', {
      method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}',
    }));
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get('strict-transport-security'), 'max-age=31536000');
});

await test('migration ledger has no numbering gap and matches schema.sql table set', async () => {
  const files = readdirSync(path.join(WORKER_DIR, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  const numbers = files.map((f) => Number(f.slice(0, 4)));
  for (let i = 0; i < numbers.length; i += 1) assert.equal(numbers[i], i + 1, `migration numbering gap at ${files[i]}`);
  assert.equal(files.length, numbers.length);
  // 本任务新增的迁移必须同时出现在迁移清单与空库 schema 中
  assert.ok(files.includes('0027_admin_audit_logs.sql'));
  assert.ok(MIGRATIONS.some((m) => m.includes('0027_admin_audit_logs.sql')));

  const fromMigrations = createSqliteD1(MIGRATIONS);
  const fromSchema = createSqliteD1(FRESH_SCHEMA);
  const names = async (db) => {
    const res = await db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return res.results.map((r) => `${r.type}:${r.name}`);
  };
  const a = await names(fromMigrations);
  const b = await names(fromSchema);
  assert.deepEqual(b, a, 'schema.sql must match the full migration chain');

  const cols = async (db) => {
    const res = await db.prepare('PRAGMA table_info(admin_audit_logs)').all();
    return res.results.map((r) => r.name);
  };
  const expected = ['id', 'action', 'path', 'method', 'actor_hint', 'client_ip', 'status_code', 'detail_json', 'created_at', 'operator_id', 'jti'];
  assert.deepEqual(await cols(fromMigrations), expected);
  assert.deepEqual(await cols(fromSchema), expected);
  // 迁移可重复执行
  fromMigrations.exec(readFileSync(path.join(WORKER_DIR, 'migrations/0027_admin_audit_logs.sql'), 'utf8'));
});

console.log(`\n${passed} tests passed`);
