import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker, {
  checkEdgeRateLimit,
  resetEdgeRateLimitBuckets,
  edgeRateLimitBucketCount,
  edgeRateLimitOverflowCount,
} from '../src/cf-worker.mjs';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import { evaluateDaemonReadiness } from '../src/payout-daemon.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

test('Phase2-1: 8,000 synthetic IPs across routes never starve new legitimate clients or evict blocked IPs', () => {
  resetEdgeRateLimitBuckets();
  const routes = ['/api/cards/me', '/api/market/listings', '/api/chests/me', '/api/v17/airdrop/draws'];
  // Block one attacker IP on /api/cards/me
  for (let i = 0; i < 60; i += 1) assert.equal(checkEdgeRateLimit('GET', '/api/cards/me', '203.0.113.9', 1000).allowed, true);
  assert.equal(checkEdgeRateLimit('GET', '/api/cards/me', '203.0.113.9', 1000).allowed, false);

  // Fill all 8,000 global exact buckets across 4 routes with 2 requests per synthetic IP
  for (let r = 0; r < routes.length; r += 1) {
    for (let i = 0; i < 2000; i += 1) {
      const ip = `198.18.${r * 8 + (i >> 8)}.${i & 255}`;
      checkEdgeRateLimit('GET', routes[r], ip, 1000);
      checkEdgeRateLimit('GET', routes[r], ip, 1000);
    }
  }
  assert.equal(edgeRateLimitBucketCount(), 8000);
  // Blocked attacker stays blocked (no LRU quota wash)
  assert.equal(checkEdgeRateLimit('GET', '/api/cards/me', '203.0.113.9', 1000).allowed, false);
  // New legitimate client on a 5th route is served via bounded overflow shard instead of BUCKET_CAPACITY
  const newcomer = checkEdgeRateLimit('POST', '/api/auth/ton-proof/payload', '192.0.2.42', 1000);
  assert.equal(newcomer.allowed, true);
  assert.equal(newcomer.overflowShard, true);
  assert.ok(edgeRateLimitOverflowCount() >= 1 && edgeRateLimitOverflowCount() <= 64);
  resetEdgeRateLimitBuckets();
});

test('Phase2-2: 0034 cleanup indexes eliminate full table scans across all 6 scheduled batched deletes', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const queries = [
    ['wallet_proof', 'DELETE FROM auth_wallet_proof_payloads WHERE rowid IN (SELECT rowid FROM auth_wallet_proof_payloads WHERE expires_at <= ? LIMIT ?)', [1800000000, 500]],
    ['wallet_session_expired', 'DELETE FROM auth_wallet_sessions WHERE rowid IN (SELECT rowid FROM auth_wallet_sessions WHERE expires_at <= ? LIMIT ?)', [1800000000, 500]],
    ['wallet_session_revoked', 'DELETE FROM auth_wallet_sessions WHERE rowid IN (SELECT rowid FROM auth_wallet_sessions WHERE revoked_at IS NOT NULL LIMIT ?)', [500]],
    ['ton_proof', 'DELETE FROM auth_ton_proof_payloads WHERE rowid IN (SELECT rowid FROM auth_ton_proof_payloads WHERE expires_at < ? LIMIT ?)', [1800000000, 500]],
    ['idempotency', 'DELETE FROM api_idempotency_keys WHERE rowid IN (SELECT rowid FROM api_idempotency_keys WHERE expires_at < ? LIMIT ?)', [1800000000, 500]],
    ['tg_webhook', 'DELETE FROM telegram_webhook_updates WHERE rowid IN (SELECT rowid FROM telegram_webhook_updates WHERE received_at < ? LIMIT ?)', [1800000000, 500]],
  ];
  for (const [name, sql, args] of queries) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args);
    const details = plan.map((p) => p.detail).join(' | ');
    assert.match(details, /USING (COVERING )?INDEX/i, `${name} must use an index, got: ${details}`);
    assert.doesNotMatch(details, /\bSCAN (auth_wallet_proof_payloads|auth_wallet_sessions|auth_ton_proof_payloads|api_idempotency_keys|telegram_webhook_updates)\b(?! USING)/i, `${name} must not full-table scan: ${details}`);
  }
});

test('Phase2-3: public /api/market/trades gets short shared cache only without private headers, while private routes stay no-store', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const env = {
    DB: db,
    A9_NETWORK: 'testnet',
    A9_PROTOCOL_VERSION: 'v17',
    A9_PUBLIC_ORIGIN: 'https://a9-v17-testnet-candidate.pages.dev',
    A9_API_ORIGIN: 'https://a9-v17-testnet-candidate.pages.dev',
    A9_ALLOWED_ORIGINS: 'https://a9-v17-testnet-candidate.pages.dev',
    A9_TON_PROOF_DOMAINS: 'a9-v17-testnet-candidate.pages.dev',
    A9_TG_BOT_HANDLE: 'A9_TestnetBot',
    A9_JETTON_MASTER_ADDRESS: 'kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw',
    A9_ROUND_CONTROLLER_ADDRESS: 'kQBUhcSGhT-VNrkQP8DlmDWbdDt2YM6RpFdR0uONtBgqMCTk',
    A9_PRESALE_HOT_WALLET_ADDRESS: 'kQD_atnwZbQa7ww2Ev2eLM2qCyPEMkXtVNyT1FOEsSLczEra',
  };
  const pubRes = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/market/trades?tier=T1&period=7d'), env);
  assert.equal(pubRes.status, 200);
  assert.match(pubRes.headers.get('cache-control') || '', /^public, max-age=5, s-maxage=5/);

  // Same public route with Cookie must NEVER be shared-cached
  const cookieRes = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/market/trades?tier=T1&period=7d', {
    headers: { cookie: '__Host-a9_session=secret_tok' },
  }), env);
  assert.equal(cookieRes.status, 200);
  assert.equal(cookieRes.headers.get('cache-control'), 'no-store');

  // Private session route must always be no-store
  const sessRes = await worker.fetch(new Request('https://a9-v17-testnet-candidate.pages.dev/api/auth/session'), env);
  assert.equal(sessRes.status, 200);
  assert.equal(sessRes.headers.get('cache-control'), 'no-store');
});

test('Phase2-4: D1PresaleRepo enforces FIFO batch limits, reports queue age metrics, and daemon readiness separates liveness vs readiness', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const repo = new D1PresaleRepo({ db });
  const now = 1_800_000_000;
  for (let i = 0; i < 65; i += 1) {
    await db.prepare(
      `INSERT INTO presale_payouts (payout_id, order_id, kind, recipient, amount, query_id, status, attempts, created_at, updated_at)
       VALUES (?, ?, 'A9_PAYOUT', 'kQTest', '1000000000', ?, 'PENDING', 0, ?, ?)`,
    ).bind(`pay_${i}`, `ord_${i}`, String(1000 + i), now - (1000 - i), now - (1000 - i)).run();
  }
  const batch = await repo.listOpenPayouts({ limit: 50 });
  assert.equal(batch.length, 50);
  assert.equal(batch[0].payoutId, 'pay_0', 'FIFO oldest payout first');

  const metrics = await repo.getQueueMetrics(now);
  assert.equal(metrics.openPayoutCount, 65);
  assert.equal(metrics.oldestOpenPayoutAgeSec, 1000);

  // Daemon readiness checks
  const rInit = evaluateDaemonReadiness({ ticks: 0, lastTickAt: 0, lastError: null }, { intervalMs: 15000 }, now);
  assert.equal(rInit.alive, true);
  assert.equal(rInit.ready, false);
  assert.ok(rInit.reasons.includes('NO_TICK_COMPLETED'));

  const rErr = evaluateDaemonReadiness({ ticks: 2, lastTickAt: now - 5, lastError: 'rpc fail' }, { intervalMs: 15000 }, now);
  assert.equal(rErr.ready, false);
  assert.ok(rErr.reasons.includes('LAST_TICK_ERROR'));

  const rStale = evaluateDaemonReadiness({ ticks: 2, lastTickAt: now - 500, lastError: null }, { intervalMs: 15000 }, now);
  assert.equal(rStale.ready, false);
  assert.ok(rStale.reasons.includes('TICK_STALE'));

  const rOk = evaluateDaemonReadiness({
    ticks: 3,
    lastTickAt: now - 10,
    lastError: null,
    lastSummary: { presale: { skipped: false }, inventory: { presale: { ok: true } } },
  }, { intervalMs: 15000 }, now);
  assert.equal(rOk.alive, true);
  assert.equal(rOk.ready, true);
  assert.deepEqual(rOk.reasons, []);
});
