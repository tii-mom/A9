import test from 'node:test';
import assert from 'node:assert/strict';
import cfWorker, { checkEdgeRateLimitAsync, resetEdgeRateLimitBuckets } from '../src/cf-worker.mjs';
import {
  MAX_BODY_BYTES, RATE_LIMIT_GROUPS, checkSharedRateLimit, createD1RateLimitAdapter,
  classifyRateLimitRoute, resolveClientIp,
} from '../src/rate-limit.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const productionEnv = { A9_ENVIRONMENT: 'production', A9_NETWORK: 'mainnet' };
const localEnv = { A9_ENVIRONMENT: 'local', A9_NETWORK: 'testnet', A9_ALLOW_X_FORWARDED_FOR: '1' };

test('生产只信任 cf-connecting-ip，伪造 X-Forwarded-For 无效', () => {
  const headers = { 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '203.0.113.10' };
  assert.equal(resolveClientIp(headers, productionEnv), '203.0.113.10');
  assert.equal(resolveClientIp({ 'x-forwarded-for': '1.2.3.4' }, productionEnv), 'unknown');
  assert.equal(resolveClientIp(headers, localEnv), '203.0.113.10');
  assert.equal(resolveClientIp({ 'x-forwarded-for': '1.2.3.4' }, localEnv), '1.2.3.4');
});

test('资金 / ton-proof / admin / webhook 使用独立额度组', () => {
  assert.equal(classifyRateLimitRoute('POST', '/api/presale/intent'), 'funds');
  assert.equal(classifyRateLimitRoute('POST', '/api/auth/ton-proof/verify'), 'tonProof');
  assert.equal(classifyRateLimitRoute('POST', '/api/admin/prediction/settle'), 'admin');
  assert.equal(classifyRateLimitRoute('POST', '/api/telegram/webhook'), 'webhook');
  assert.notEqual(RATE_LIMIT_GROUPS.funds.limit, RATE_LIMIT_GROUPS.admin.limit);
  assert.equal(RATE_LIMIT_GROUPS.webhook.limit, 2000);
});

test('共享限流适配层优先，溢出桶不影响其它路由', async () => {
  resetEdgeRateLimitBuckets();
  const calls = [];
  const env = {
    A9_RATE_LIMIT_ADAPTER: {
      async check(args) { calls.push(args); return { allowed: false, retryAfter: 7, shared: true }; },
    },
  };
  const blocked = await checkEdgeRateLimitAsync('POST', '/api/presale/intent', '203.0.113.1', 1000, env);
  assert.deepEqual(blocked, { allowed: false, retryAfter: 7, shared: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].group, 'funds');
  assert.equal(await checkSharedRateLimit({}, calls[0]), null, '未配置 adapter 时返回 null 走本地 fallback');
  // 内存限流的溢出分片按 routeKey 隔离
  const local = { A9_RATE_LIMIT_DISABLED: undefined };
  for (let i = 0; i < 25; i += 1) checkEdgeRateLimitAsync('POST', '/api/presale/intent', `1.1.1.${i}`, 2000, local);
  const other = await checkEdgeRateLimitAsync('POST', '/api/auth/ton-proof/verify', '1.1.1.200', 2000, local);
  assert.equal(other.allowed, true, '溢出桶绝不把其它路由一并拒绝');
});

test('D1 共享限流：两个实例绑定同一 D1 共享同一额度', async () => {
  resetEdgeRateLimitBuckets();
  const db = createSqliteD1(FRESH_SCHEMA);
  // 两个「实例」各自持有 adapter，但绑定同一 D1。
  const instanceA = { A9_ENVIRONMENT: 'candidate', A9_NETWORK: 'testnet', A9_SHARED_RATE_LIMIT_D1: '1', A9_REQUIRE_SHARED_RATE_LIMIT: '1', DB: db };
  const instanceB = { ...instanceA };
  const cap = RATE_LIMIT_GROUPS.funds.limit;
  let last = null;
  // 两个实例交替请求，合计到 cap 次都应放行，第 cap+1 次必须被共享额度挡下。
  for (let i = 0; i < cap; i += 1) {
    const inst = i % 2 === 0 ? instanceA : instanceB;
    last = await checkEdgeRateLimitAsync('POST', '/api/presale/intent', '203.0.113.55', 1000, inst);
    assert.equal(last.allowed, true, `第 ${i + 1} 次请求应放行`);
  }
  const blocked = await checkEdgeRateLimitAsync('POST', '/api/presale/intent', '203.0.113.55', 1000, instanceB);
  assert.equal(blocked.allowed, false, '两实例合计超过共享额度必须被挡下');
  assert.equal(blocked.reason, undefined);
  // 不同 IP / 不同组是独立桶，不受影响。
  const otherIp = await checkEdgeRateLimitAsync('POST', '/api/presale/intent', '203.0.113.56', 1000, instanceA);
  assert.equal(otherIp.allowed, true);
  const otherGroup = await checkEdgeRateLimitAsync('POST', '/api/auth/ton-proof/verify', '203.0.113.55', 1000, instanceA);
  assert.equal(otherGroup.allowed, true);
});

test('共享限流后端不可用：生产关键入口 fail-closed，local 退回内存桶', async () => {
  resetEdgeRateLimitBuckets();
  const broken = {
    A9_ENVIRONMENT: 'production', A9_NETWORK: 'mainnet',
    A9_SHARED_RATE_LIMIT_D1: '1', A9_REQUIRE_SHARED_RATE_LIMIT: '1',
    A9_RATE_LIMIT_ADAPTER: { async check() { throw new Error('D1 unavailable'); } },
  };
  const funds = await checkEdgeRateLimitAsync('POST', '/api/presale/intent', '203.0.113.77', 1000, broken);
  assert.equal(funds.allowed, false);
  assert.equal(funds.reason, 'RATE_LIMIT_BACKEND_UNAVAILABLE');
  const general = await checkEdgeRateLimitAsync('GET', '/api/config', '203.0.113.77', 1000, broken);
  assert.equal(general.allowed, true, 'general 组不受 fail-closed 影响，避免整站不可访问');
  // local 环境后端故障可退回内存桶
  const localBroken = {
    A9_ENVIRONMENT: 'local', A9_NETWORK: 'testnet',
    A9_RATE_LIMIT_ADAPTER: { async check() { throw new Error('rpc down'); } },
  };
  const local = await checkEdgeRateLimitAsync('POST', '/api/presale/intent', '203.0.113.88', 1000, localBroken);
  assert.equal(local.allowed, true);
});

test('createD1RateLimitAdapter 缺表时抛 RATE_LIMIT_BACKEND_UNAVAILABLE', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  db.exec('DROP TABLE rate_limit_counters');
  const adapter = createD1RateLimitAdapter(db);
  await assert.rejects(
    () => adapter.check({ key: 'x', group: 'funds', limit: 5, windowSec: 60, nowSec: 1000 }),
    /RATE_LIMIT_BACKEND_UNAVAILABLE/,
  );
});

test('scheduled cleanup removes only a bounded batch of expired rate counters', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 502)
    INSERT INTO rate_limit_counters(bucket_key,window_start,hit_count,updated_at)
    SELECT 'old:' || n, ?, 1, ? FROM seq`).bind(now - 90000, now - 90000).run();
  await db.prepare('INSERT INTO rate_limit_counters(bucket_key,window_start,hit_count,updated_at) VALUES(?,?,?,?)')
    .bind('fresh', now, 1, now).run();
  await cfWorker.scheduled({}, { DB: db, A9_NETWORK: 'testnet' });
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM rate_limit_counters WHERE bucket_key LIKE 'old:%'").first()).n, 2);
  assert.equal((await db.prepare("SELECT hit_count FROM rate_limit_counters WHERE bucket_key = 'fresh'").first()).hit_count, 1);
});

const env = {
  DB: createSqliteD1(FRESH_SCHEMA),
  A9_ENVIRONMENT: 'local', A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17',
  A9_PUBLIC_ORIGIN: 'https://app.example', A9_TON_PROOF_DOMAINS: 'app.example',
  A9_ALLOWED_ORIGINS: 'https://app.example',
  A9_JETTON_MASTER_ADDRESS: '0:' + '1'.repeat(64),
  A9_ROUND_CONTROLLER_ADDRESS: '0:' + '2'.repeat(64),
  A9_PRESALE_HOT_WALLET_ADDRESS: '0:' + '3'.repeat(64),
  A9_PILOT_MODE: 'public', A9_PRESALE_OPEN: '0', A9_CHEST_OPEN_ENABLED: '0',
  A9_BROADCAST_ENABLED: '0', A9_CARD_MARKET_ENABLED: '0', A9_CARD_FUSE_ENABLED: '0',
  A9_CARD_OFFICIAL_CAP_ENABLED: '0', A9_CARD_STAKE_ENABLED: '0',
  A9_REQUIRE_RUNNER_HEARTBEAT: '1',
};

test('only an allowed browser origin can read Retry-After on a shared 429', async () => {
  const limited = {...env, A9_RATE_LIMIT_ADAPTER: {check: async () => ({allowed:false, retryAfter:27})}};
  for (const origin of ['https://app.example', 'https://other.example']) {
    const response = await cfWorker.fetch(new Request('https://api.example/api/auth/session', {headers:{origin}}), limited);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '27');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const allowed = origin === 'https://app.example';
    assert.equal(response.headers.get('access-control-allow-origin'), allowed ? origin : null);
    assert.equal(response.headers.get('access-control-expose-headers'), allowed ? 'Retry-After' : null);
  }
});

test('超大请求体在 Worker 边缘被拒绝（413）', async () => {
  resetEdgeRateLimitBuckets();
  const oversized = 'x'.repeat(MAX_BODY_BYTES + 1);
  const res = await cfWorker.fetch(new Request('https://api.example/api/presale/intent', {
    method: 'POST', headers: { origin: 'https://app.example', 'content-type': 'application/json' }, body: oversized,
  }), env);
  assert.equal(res.status, 413);
  const body = await res.json();
  assert.equal(body.error.code, 'PAYLOAD_TOO_LARGE');
  const ok = await cfWorker.fetch(new Request('https://api.example/api/presale/intent', {
    method: 'POST', headers: { origin: 'https://app.example', 'content-type': 'application/json' }, body: '{}',
  }), env);
  assert.notEqual(ok.status, 413);
});

test('streamed bodies are limited by UTF-8 bytes and invalid JSON is rejected', async () => {
  const url = 'https://api.example/api/presale/intent';
  const request = (body) => new Request(url, { method: 'POST',
    headers: { origin: 'https://app.example', 'content-type': 'application/json' }, body, duplex: 'half' });
  resetEdgeRateLimitBuckets();
  const oversized = JSON.stringify({ text: '\u4e2d'.repeat(400000) });
  assert.ok(oversized.length < MAX_BODY_BYTES);
  assert.ok(new TextEncoder().encode(oversized).byteLength > MAX_BODY_BYTES);
  const large = await cfWorker.fetch(request(oversized), env);
  assert.equal(large.status, 413);
  assert.equal((await large.json()).error.code, 'PAYLOAD_TOO_LARGE');
  const malformed = await cfWorker.fetch(request('{bad'), env);
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, 'INVALID_JSON');
  const invalidUtf8 = await cfWorker.fetch(request(new Uint8Array([0xff])), env);
  assert.equal(invalidUtf8.status, 400);
  assert.equal((await invalidUtf8.json()).error.code, 'INVALID_JSON');
});

// 让每条 D1 语句异步让出，模拟两个 Worker 实例在同一窗口真正交错执行。
// 旧实现「UPDATE 失败 → SELECT → INSERT OR IGNORE → 无条件放行」会在此重现并发超放。
function makeAsyncD1(base, delayMs = 1) {
  const original = base.prepare;
  base.prepare = (sql) => {
    const stmt = original(sql);
    return {
      bind(...args) { stmt.bind(...args); return this; },
      async first() { if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); return stmt.first(); },
      async run() { if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); return stmt.run(); },
      async all() { return stmt.all(); },
    };
  };
  return base;
}

test('共享限流额度=1：两个独立适配器并发首次进入同一窗口，恰好放行 1 次', async () => {
  const db = makeAsyncD1(createSqliteD1(FRESH_SCHEMA));
  const adapterA = createD1RateLimitAdapter(db);
  const adapterB = createD1RateLimitAdapter(db);
  const args = { key: '203.0.113.99', group: 'funds', limit: 1, windowSec: 60, nowSec: 1000 };
  const results = await Promise.all([adapterA.check(args), adapterB.check(args)]);
  assert.equal(results.filter((r) => r.allowed).length, 1, '额度=1 时并发只允许一次占额');
  const row = await db.prepare('SELECT hit_count FROM rate_limit_counters WHERE bucket_key = ? AND window_start = ?')
    .bind('funds:203.0.113.99', 960).first();
  assert.equal(Number(row.hit_count), 1, '入账数必须等于放行数');
});

test('共享限流：放行次数与入账数严格相等且不超上限', async () => {
  const db = makeAsyncD1(createSqliteD1(FRESH_SCHEMA));
  const adapters = [createD1RateLimitAdapter(db), createD1RateLimitAdapter(db)];
  const cap = 5;
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    adapters[i % 2].check({ key: 'bucket-x', group: 'funds', limit: cap, windowSec: 60, nowSec: 1000 })));
  assert.equal(results.filter((r) => r.allowed).length, cap, '并发放行总数不得超过额度');
  const row = await db.prepare('SELECT hit_count FROM rate_limit_counters WHERE bucket_key = ? AND window_start = ?')
    .bind('funds:bucket-x', 960).first();
  assert.equal(Number(row.hit_count), cap, '成功占额数必须等于实际放行数');
});

test('critical groups require an explicit shared decision even when an adapter returns no result', async () => {
  const env = {...productionEnv, A9_REQUIRE_SHARED_RATE_LIMIT:'1'};
  const decide = (adapter, path = '/api/presale/intent') =>
    checkEdgeRateLimitAsync('POST',path,'192.0.2.44',1000,{...env,A9_RATE_LIMIT_ADAPTER:adapter});
  assert.equal((await decide({})).reason,'SHARED_RATE_LIMIT_REQUIRED');
  for (const reply of [undefined, null, {}, {allowed:'false'}, {allowed:1}]) {
    const adapter = {check:async () => reply};
    for (const path of ['/api/presale/intent','/api/auth/ton-proof/verify','/api/admin/test','/api/telegram/webhook']) {
      assert.deepEqual(await decide(adapter,path),
        {allowed:false,retryAfter:30,reason:'RATE_LIMIT_BACKEND_UNAVAILABLE',shared:false});
    }
    assert.equal((await decide(adapter,'/api/config')).allowed,true);
  }
  assert.deepEqual(await decide({check:async () => ({allowed:true})}),{allowed:true});
});
