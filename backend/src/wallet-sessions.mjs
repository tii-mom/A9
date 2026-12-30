import { addressKey, normalizeTonAddress } from './ton-address.mjs';

const encoder = new TextEncoder();
export const LOGIN_TTL = 900;
export const SESSION_TTL = 7 * 86400;
/** Telegram Web iframe 内 SameSite=Lax Cookie 不可用：短时 Bearer 仅存活 15 分钟且只存内存。 */
export const BEARER_TTL = 900;
export const ATTEMPT_COOKIE = '__Host-a9_attempt';
export const SESSION_COOKIE = '__Host-a9_session';
export const REFERRAL_COOKIE = '__Host-a9_referral';
const tokenPattern = /^[a-f0-9]{64}$/;
const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const changes = (result) => Number(result?.meta?.changes ?? 0);

function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function token() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}
function digest(value) {
  return crypto.subtle.digest('SHA-256', encoder.encode(value)).then((result) => hex(new Uint8Array(result)));
}
export function cookieValue(headers, name) {
  const raw = headers?.get?.('cookie') ?? headers?.cookie ?? headers?.Cookie ?? '';
  const matches = String(raw).split(';').map((value) => value.trim()).filter((value) => value.startsWith(name + '='));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(name.length + 1);
  return tokenPattern.test(value) ? value : null;
}
export function authCookie(name, value, maxAge) {
  return `${name}=${value}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}
/** 从 Authorization: Bearer 中提取钱包会话令牌；不匹配 64 位小写十六进制的返回值一律拒绝。 */
export function bearerValue(headers) {
  const raw = headers?.get?.('authorization') ?? headers?.authorization ?? headers?.Authorization ?? '';
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  const value = match?.[1] || '';
  return tokenPattern.test(value) ? value : null;
}
/** iframe 无法写 __Host-a9_attempt Cookie 时，由前端内存生成一次性尝试令牌。 */
export function isValidAttemptToken(value) {
  return tokenPattern.test(String(value || ''));
}
export function allowedBrowserOrigin(value, env = {}) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (value !== url.origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) return null;
    const allowed = [env.A9_PUBLIC_ORIGIN, ...String(env.A9_ALLOWED_ORIGINS ?? '').split(',')];
    if (allowed.some((origin) => origin?.trim().replace(/\/$/, '') === value)) return value;
  } catch { /* invalid origin */ }
  return null;
}

export class WalletSessions {
  constructor(db = null) {
    this.db = db;
    this.challenges = new Map();
    this.sessions = new Map();
    this.codes = new Map();
  }

  async issue(attempt, domain, network, now) {
    const browserToken = attempt ?? token();
    const payload = token();
    const attemptHash = await digest(browserToken);
    const row = { payload, attempt_hash: attemptHash, expected_domain: domain, network, expires_at: now + LOGIN_TTL, used_at: null };
    if (this.db) {
      await this.db.prepare(
        'INSERT INTO auth_wallet_proof_payloads(payload,attempt_hash,expected_domain,network,expires_at,created_at) VALUES(?,?,?,?,?,?)',
      ).bind(payload, attemptHash, domain, network, row.expires_at, now).run();
    } else {
      for (const [key, challenge] of this.challenges) if (challenge.expires_at <= now) this.challenges.delete(key);
      this.challenges.set(payload, row);
    }
    return { payload, browserToken, expiresAt: row.expires_at };
  }

  async challenge(payload, attempt, domain, network, now) {
    if (!tokenPattern.test(payload ?? '') || !attempt) return null;
    const row = this.db
      ? await this.db.prepare('SELECT * FROM auth_wallet_proof_payloads WHERE payload = ?').bind(payload).first()
      : this.challenges.get(payload);
    if (!row || row.used_at !== null || row.expires_at <= now || row.network !== network || row.expected_domain !== domain || row.attempt_hash !== await digest(attempt)) return null;
    return row;
  }

  async login(challenge, address, now, oldToken, { purpose = 'cookie', ttlSec = SESSION_TTL, tgUserId = null } = {}) {
    const sessionToken = token();
    const tokenHash = await digest(sessionToken);
    const walletKey = addressKey(address);
    const walletAddress = normalizeTonAddress(address);
    const safePurpose = purpose === 'bearer' ? 'bearer' : 'cookie';
    const safeTtl = safePurpose === 'bearer' ? Math.min(BEARER_TTL, Math.max(60, Number(ttlSec) || BEARER_TTL)) : SESSION_TTL;
    const safeTgUserId = tgUserId ? String(tgUserId).trim() : null;
    const row = { wallet_key: walletKey, wallet_address: walletAddress, network: challenge.network, expires_at: now + safeTtl, revoked_at: null, purpose: safePurpose, tg_user_id: safeTgUserId };
    if (this.db) {
      const commands = [
        this.db.prepare('UPDATE auth_wallet_proof_payloads SET used_at=?, session_hash=? WHERE payload=? AND used_at IS NULL AND expires_at > ?')
          .bind(now, tokenHash, challenge.payload, now),
        this.db.prepare('INSERT INTO auth_wallet_sessions(token_hash,wallet_address,wallet_key,network,created_at,expires_at,purpose,tg_user_id) SELECT ?,?,?,?,?,?,?,? FROM auth_wallet_proof_payloads WHERE payload=? AND session_hash=?')
          .bind(tokenHash, walletAddress, walletKey, row.network, now, row.expires_at, safePurpose, safeTgUserId, challenge.payload, tokenHash),
      ];
      if (oldToken && safePurpose === 'cookie') commands.push(this.db.prepare('UPDATE auth_wallet_sessions SET revoked_at=? WHERE token_hash=? AND EXISTS (SELECT 1 FROM auth_wallet_sessions WHERE token_hash=?)')
        .bind(now, await digest(oldToken), tokenHash));
      if (changes((await this.db.batch(commands))[1]) !== 1) return null;
    } else {
      if (challenge.used_at !== null || challenge.expires_at <= now) return null;
      challenge.used_at = now;
      this.sessions.set(tokenHash, row);
      if (safePurpose === 'cookie') await this.revoke(oldToken, now);
    }
    return { sessionToken, walletKey, walletAddress, purpose: safePurpose, expiresAt: row.expires_at, telegramUserId: safeTgUserId, telegramBound: Boolean(safeTgUserId) };
  }

  async get(value, network, now, { purpose = null } = {}) {
    if (!value) return null;
    const hash = await digest(value);
    const row = this.db
      ? await this.db.prepare('SELECT * FROM auth_wallet_sessions WHERE token_hash = ? AND network = ? AND expires_at > ? AND revoked_at IS NULL').bind(hash, network, now).first()
      : this.sessions.get(hash);
    if (!row || row.network !== network || row.expires_at <= now || row.revoked_at !== null) return null;
    const rowPurpose = row.purpose === 'bearer' ? 'bearer' : 'cookie';
    if (purpose && rowPurpose !== purpose) return null;
    const telegramUserId = row.tg_user_id ? String(row.tg_user_id) : null;
    return Object.defineProperty({ accountId: row.wallet_key, walletKey: row.wallet_key, walletAddress: row.wallet_address, network, purpose: rowPurpose, telegramUserId, telegramBound: Boolean(telegramUserId) }, 'sessionHash', {value:hash});
  }

  async revoke(value, now) {
    if (!value) return false;
    const hash = await digest(value);
    if (!this.db) return this.sessions.delete(hash);
    const result = await this.db.prepare('UPDATE auth_wallet_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').bind(now, hash).run();
    return changes(result) === 1;
  }

  /**
   * 吊销某钱包在某条链上的全部有效会话（与身份键 wallet_key + network 对齐）。
   * 返回实际吊销数量；吊销后下一次请求即失效（get() 同时校验 revoked_at）。
   */
  async revokeAll(walletKey, network, now) {
    const key = addressKey(walletKey);
    if (!key || !network) return 0;
    if (this.db) {
      const result = await this.db.prepare(
        'UPDATE auth_wallet_sessions SET revoked_at = ? WHERE wallet_key = ? AND network = ? AND revoked_at IS NULL AND expires_at > ?',
      ).bind(now, key, network, now).run();
      return changes(result);
    }
    let revoked = 0;
    for (const row of this.sessions.values()) {
      if (row.wallet_key === key && row.network === network && row.revoked_at === null && row.expires_at > now) {
        row.revoked_at = now;
        revoked += 1;
      }
    }
    return revoked;
  }

  async readReferralCode(wallet, network) {
    const existing = this.db
      ? await this.db.prepare('SELECT code FROM referral_short_codes WHERE network=? AND wallet_key=?').bind(network, wallet.walletKey).first()
      : this.codes.get(`${network}:${wallet.walletKey}`);
    return existing?.code ?? null;
  }

  async referralCode(wallet, network, now) {
    const key = network + ':' + wallet.walletKey;
    for (let attempt = 0; attempt < 12; attempt++) {
      const existing = this.db
        ? await this.db.prepare('SELECT code FROM referral_short_codes WHERE network=? AND wallet_key=?').bind(network, wallet.walletKey).first()
        : this.codes.get(key);
      if (existing) return existing.code;
      const code = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => alphabet[byte % alphabet.length]).join('');
      if (this.db) {
        const result = await this.db.prepare('INSERT OR IGNORE INTO referral_short_codes (code,wallet_key,network,wallet_address,created_at) VALUES (?,?,?,?,?)')
          .bind(code, wallet.walletKey, network, wallet.walletAddress, now).run();
        if (changes(result)) return code;
      } else if (!this.codes.has(code)) {
        const entry = { code, wallet_key: wallet.walletKey, network };
        this.codes.set(key, entry);
        this.codes.set(code, entry);
        return code;
      }
    }
    throw new Error('REFERRAL_CODE_UNAVAILABLE');
  }

  async resolveReferralCode(code, network) {
    if (!/^[A-Z0-9]{6}$/.test(code)) return null;
    const row = this.db
      ? await this.db.prepare('SELECT wallet_key, network FROM referral_short_codes WHERE code=?').bind(code).first()
      : this.codes.get(code);
    return row?.network === network ? row.wallet_key : null;
  }
}
