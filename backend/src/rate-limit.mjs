// A9 限流边界：生产只信 cf-connecting-ip；XFF 仅在显式本地测试模式启用。
// 本地内存桶仅作测试/开发 fallback；生产可注入共享适配层（Durable Object / Cloudflare Rate Limiting）。

import { isStrictDeployEnv } from './runtime-utils.mjs';

export const MAX_BODY_BYTES = 1_048_576;
export { isStrictDeployEnv };

/** 生产环境绝不采信客户端可伪造的 X-Forwarded-For。 */
export function resolveClientIp(headers, env = {}) {
  const get = (name) => {
    if (typeof headers?.get === 'function') return headers.get(name);
    for (const [k, v] of Object.entries(headers || {})) if (String(k).toLowerCase() === name) return v;
    return null;
  };
  const cfIp = String(get('cf-connecting-ip') || '').trim();
  if (cfIp) return cfIp;
  const allowXff = env.A9_ALLOW_X_FORWARDED_FOR === '1' && !isStrictDeployEnv(env);
  if (allowXff) {
    const xff = String(get('x-forwarded-for') || '').trim();
    if (xff) return xff.split(',')[0].trim();
  }
  return 'unknown';
}

export const RATE_LIMIT_GROUPS = Object.freeze({
  funds: { limit: 20, windowSec: 60 },
  tonProof: { limit: 20, windowSec: 60 },
  admin: { limit: 60, windowSec: 60 },
  webhook: { limit: 2000, windowSec: 60 },
  // A page refresh or polling burst must not consume the sign-out budget.
  logout: { limit: 60, windowSec: 60 },
  general: { limit: 60, windowSec: 60 },
});

export function classifyRateLimitRoute(method, pathname) {
  const p = String(pathname || '');
  const m = String(method || '').toUpperCase();
  if (m === 'POST' && p === '/api/auth/logout') return 'logout';
  if (p === '/api/telegram/webhook') return 'webhook';
  if (p.startsWith('/api/admin/')) return 'admin';
  if (p.startsWith('/api/auth/ton-proof/')) return 'tonProof';
  if (/^\/api\/(presale|market|cards|chests|wallet|prediction|progression)\//.test(p) && m !== 'GET') return 'funds';
  return 'general';
}

/**
 * D1 共享限流适配器：把计数放进 D1，两个 Worker 实例绑定同一个 D1 即共享同一额度。
 * 固定窗口 + 原子递增（UPDATE 返回 changes），单条 SQL 完成自增与超限判定，避免读改写竞态。
 * 任何 D1 错误（含缺表）都抛 RATE_LIMIT_BACKEND_UNAVAILABLE，由调用方按 fail-closed 处理。
 */
export function createD1RateLimitAdapter(db, { now = () => Math.floor(Date.now() / 1000) } = {}) {
  if (!db || typeof db.prepare !== 'function') return null;
  return {
    async check({ key, group, limit, windowSec, nowSec } = {}) {
      const bucket = `${group || 'general'}:${String(key || 'unknown')}`;
      const window = Math.max(1, Number(windowSec) || 60);
      const cap = Math.max(1, Number(limit) || 60);
      const ts = Number(nowSec) || now();
      const windowStart = Math.floor(ts / window) * window;
      const retryAfter = windowStart + window - ts;
      try {
        // 计数与放行必须在同一条原子语句里决定：
        // 新窗口插入 hit_count=1；已有窗口仅在 hit_count<cap 时 +1；RETURNING 有行才算成功占额。
        // 多实例同时首次进入同一窗口时，只有真正写入计数的那一次会拿到行，其余拿不到行被拒绝。
        const row = await db.prepare(
          `INSERT INTO rate_limit_counters(bucket_key, window_start, hit_count, updated_at)
           VALUES(?, ?, 1, ?)
           ON CONFLICT(bucket_key, window_start) DO UPDATE SET
             hit_count = rate_limit_counters.hit_count + 1,
             updated_at = excluded.updated_at
           WHERE rate_limit_counters.hit_count < ?
           RETURNING hit_count`,
        ).bind(bucket, windowStart, ts, cap).first();
        return row
          ? { allowed: true, shared: true }
          : { allowed: false, retryAfter, shared: true };
      } catch (e) {
        throw Object.assign(new Error(`RATE_LIMIT_BACKEND_UNAVAILABLE: ${e?.message || String(e)}`), {
          code: 'RATE_LIMIT_BACKEND_UNAVAILABLE', cause: e,
        });
      }
    },
  };
}

/** 共享限流适配层接口：adapter.check({ key, group, limit, windowSec, nowSec }) -> { allowed, retryAfter? }。 */
export async function checkSharedRateLimit(env, { key, group, limit, windowSec, nowSec }) {
  const adapter = env?.A9_RATE_LIMIT_ADAPTER;
  if (!adapter || typeof adapter.check !== 'function') return null;
  return adapter.check({ key, group, limit, windowSec, nowSec });
}

export function assertProductionRateLimitConfig(env = {}) {
  if (!isStrictDeployEnv(env)) return { ok: true };
  const adapter = env.A9_RATE_LIMIT_ADAPTER;
  const cfConfigured = Boolean(adapter && typeof adapter.check === 'function');
  if (!cfConfigured && env.A9_REQUIRE_SHARED_RATE_LIMIT === '1') {
    return { ok: false, code: 'SHARED_RATE_LIMIT_REQUIRED' };
  }
  return { ok: true, shared: cfConfigured };
}
