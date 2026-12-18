/**
 * A9 Worker 共享底层安全与解析工具（单一源）
 * - 统一常量时间字符串比对、严格部署环境判定、可选大整数解析与 Base64/Hex 编解码；
 * - 零外部依赖，兼容 Cloudflare Workers 与 Node.js。
 */

/** 常量时间字符串比较（防时序侧信道；空字符串或长度不等直接返回 false）。 */
export function timingSafeEqualStr(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (!x || !y || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/** 判断是否处于严格部署环境（production / candidate / mainnet）。 */
export function isStrictDeployEnv(env = {}) {
  const e = String(env.A9_ENVIRONMENT || '').trim().toLowerCase();
  const net = String(env.A9_NETWORK || '').trim().toLowerCase();
  return e === 'production' || e === 'candidate' || net === 'mainnet';
}

/** 解析可选非负 BigInt，缺值回落 fallback，负值钳位到 0n。 */
export function parseOptionalBigInt(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = BigInt(String(val).trim());
  return n < 0n ? 0n : n;
}

/** Base64 / Base64URL 解码为 Uint8Array（Workers 与 Node 双兼容）。 */
export function b64ToBytes(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
  if (typeof atob === 'function') {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

/** Uint8Array 转小写十六进制字符串。 */
export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}
