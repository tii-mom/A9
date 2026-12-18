// A9 管理端短时会话（迁移 0040）。
// A9_ADMIN_TOKEN 只是受控紧急后门；正常写操作必须走带 operatorId/scope/iat/exp/jti 的短时会话。
// Token 本体不入 D1，只存 SHA-256 哈希；operator 只从已验证会话读取，绝不信任 body/header。
import { randomHex } from './auth.mjs';

const encoder = new TextEncoder();
export const ADMIN_SESSION_TTL = 900;
export const ADMIN_MAX_FAILURES = 5;
export const ADMIN_LOCK_SEC = 300;
const codePattern = /^[a-f0-9]{64}$/;
const ADMIN_SCOPES = new Set(['admin:read', 'admin:write']);

function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
async function digest(value) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(String(value)))));
}
function changes(result) {
  return Number(result?.meta?.changes ?? result?.changes ?? 0);
}

export function adminSessionTokenFromHeaders(headers = {}) {
  const get = (name) => {
    if (typeof headers?.get === 'function') return headers.get(name);
    for (const [k, v] of Object.entries(headers || {})) if (String(k).toLowerCase() === name) return v;
    return null;
  };
  const raw = String(get('x-a9-admin-session') || '').trim();
  return codePattern.test(raw) ? raw : null;
}

/**
 * 可信身份层：管理员操作人来自「已验证的 Telegram 身份 → 服务端 allowlist 配置」映射，
 * 绝不来自请求体。env.A9_ADMIN_OPERATORS 形如：
 *   {"123456789":{"operatorId":"ops-alice","scope":"admin:write"}}
 * 其中 key 是 verifyTelegramInitData 返回的 telegramUserId。
 * 静态 A9_ADMIN_TOKEN 只作为紧急后门直接授权，不能签发带任意 operatorId 的会话。
 */
export function parseAdminOperatorAllowlist(env = {}) {
  const raw = String(env.A9_ADMIN_OPERATORS || '').trim();
  if (!raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out = new Map();
  for (const [tgId, entry] of Object.entries(parsed)) {
    if (!/^\d{1,20}$/.test(String(tgId))) continue;
    const operatorId = String(entry?.operatorId || '').trim();
    if (!/^[A-Za-z0-9._-]{2,64}$/.test(operatorId)) continue;
    const scope = String(entry?.scope ?? '').trim();
    // 严格白名单：缺失、空值、拼写错误一律不进入 allowlist，绝不降级为写权限。
    if (!ADMIN_SCOPES.has(scope)) continue;
    out.set(String(tgId), { operatorId, scope });
  }
  return out.size ? out : null;
}

export function adminSessionFailureBucket(headers = {}, tokenFingerprint = '') {
  const get = (name) => {
    if (typeof headers?.get === 'function') return headers.get(name);
    for (const [k, v] of Object.entries(headers || {})) if (String(k).toLowerCase() === name) return v;
    return null;
  };
  const ip = String(get('cf-connecting-ip') || '').trim() || 'unknown';
  return `${ip}:${String(tokenFingerprint || 'none').slice(0, 32)}`;
}

export async function issueAdminSession(db, { operatorId, scope, nowSec, ttlSec = ADMIN_SESSION_TTL } = {}) {
  const id = String(operatorId || '').trim();
  if (!id || !db) throw new Error('operatorId and D1 binding are required for admin sessions');
  // 不设默认值：scope 缺失或不在白名单内必须拒绝签发，不得降级为写权限。
  if (!ADMIN_SCOPES.has(String(scope ?? ''))) {
    throw new Error('admin session scope must be explicitly admin:read or admin:write');
  }
  const allowedScopes = String(scope);
  const token = randomHex(32);
  const hash = await digest(token);
  const jti = randomHex(16);
  const issuedAt = Number(nowSec);
  const expiresAt = issuedAt + Math.min(ADMIN_SESSION_TTL, Math.max(60, Number(ttlSec) || ADMIN_SESSION_TTL));
  await db.prepare(`INSERT INTO admin_sessions(token_hash,operator_id,scope,issued_at,expires_at,revoked_at,jti,created_at)
    VALUES(?,?,?,?,?,NULL,?,?)`).bind(hash, id, allowedScopes, issuedAt, expiresAt, jti, issuedAt).run();
  return { token, operatorId: id, scope: allowedScopes, issuedAt, expiresAt, jti };
}

export async function verifyAdminSession(db, token, { nowSec, requiredScope = 'admin:write' } = {}) {
  if (!db || !codePattern.test(String(token || ''))) return null;
  const hash = await digest(token);
  const row = await db.prepare(`SELECT * FROM admin_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`)
    .bind(hash, Number(nowSec)).first();
  if (!row) return null;
  const scope = String(row.scope || '');
  if (!ADMIN_SCOPES.has(scope) || !ADMIN_SCOPES.has(String(requiredScope || ''))) return null;
  if (requiredScope === 'admin:write' && scope !== 'admin:write') return null;
  return { operatorId: String(row.operator_id), scope, iat: Number(row.issued_at), exp: Number(row.expires_at), jti: String(row.jti) };
}

export async function revokeAdminSession(db, token, nowSec) {
  if (!db || !codePattern.test(String(token || ''))) return false;
  const res = await db.prepare('UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(Number(nowSec), await digest(token)).run();
  return changes(res) === 1;
}

/** 失败计数与短时锁定按 IP + 令牌指纹分桶，绝不按客户端声明的 operator 分桶。 */
export async function checkAdminFailureLock(db, bucket, nowSec) {
  if (!db) return { locked: false, retryAfter: 0 };
  const row = await db.prepare('SELECT failures,locked_until FROM admin_auth_failures WHERE bucket_key = ?').bind(String(bucket)).first();
  const until = Number(row?.locked_until || 0);
  if (until > Number(nowSec)) return { locked: true, retryAfter: until - Number(nowSec) };
  return { locked: false, retryAfter: 0 };
}

export async function recordAdminFailure(db, bucket, nowSec, { maxFailures = ADMIN_MAX_FAILURES, lockSec = ADMIN_LOCK_SEC } = {}) {
  if (!db) return { locked: false, failures: 0 };
  const key = String(bucket);
  const row = await db.prepare('SELECT failures,locked_until FROM admin_auth_failures WHERE bucket_key = ?').bind(key).first();
  let failures = Number(row?.failures || 0) + 1;
  let lockedUntil = Number(row?.locked_until || 0);
  if (lockedUntil <= Number(nowSec)) {
    if (failures >= Number(maxFailures)) {
      lockedUntil = Number(nowSec) + Number(lockSec);
      failures = Number(maxFailures);
    }
  }
  await db.prepare(`INSERT INTO admin_auth_failures(bucket_key,failures,locked_until,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(bucket_key) DO UPDATE SET failures=excluded.failures,locked_until=excluded.locked_until,updated_at=excluded.updated_at`)
    .bind(key, failures, lockedUntil, Number(nowSec)).run();
  return { locked: lockedUntil > Number(nowSec), failures, retryAfter: Math.max(0, lockedUntil - Number(nowSec)) };
}

export async function clearAdminFailures(db, bucket) {
  if (db) await db.prepare('DELETE FROM admin_auth_failures WHERE bucket_key = ?').bind(String(bucket)).run();
}
