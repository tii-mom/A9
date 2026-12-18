// A9 — 管理写操作审计（allowlist 字段，绝不落凭证）。
//
// 记录位置：D1 `admin_audit_logs`（迁移 0027）或内存（本地测试 / 无 DB 环境）。
// AuditLog.record 是旁路审计，失败不改变已成功的业务结果。
// 资金管理处置使用 createAuditStatement 与业务原子提交，审计失败则全部回滚。

export const AUDIT_TABLE = 'admin_audit_logs';

/** 唯一允许写入 detail_json 的字段。任何未列出的键都会被丢弃。 */
export const AUDIT_DETAIL_ALLOWLIST = Object.freeze([
  'walletKey', 'walletAddress', 'network', 'revokedCount', 'alreadyLoggedOut',
  'reason', 'code', 'target', 'actorRole', 'sessionScope', 'rejectedAt',
  'listingId', 'intentId', 'verificationResult', 'decision', 'agreementRef', 'resolutionEventId',
  'approvalId', 'reviewerKeyIds', 'batchId', 'anchorKind', 'snapshotSeq', 'roundId', 'chainTxHash', 'payloadSha256',
]);

/** 这些键一旦出现说明调用方混入了凭证，直接拒绝整条 detail。 */
const FORBIDDEN_KEYS = /token|authorization|cookie|proof|secret|password|signature|initdata|init_data/i;
const VALUE_MAX = 200;
const DETAIL_MAX_KEYS = 16;

export function sanitizeAuditDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const out = {};
  let keys = 0;
  for (const key of AUDIT_DETAIL_ALLOWLIST) {
    if (!Object.prototype.hasOwnProperty.call(detail, key)) continue;
    if (FORBIDDEN_KEYS.test(key)) continue;
    const raw = detail[key];
    if (raw === null || raw === undefined) continue;
    if (typeof raw === 'object') continue;
    let value = String(raw);
    if (value.length > VALUE_MAX) value = `${value.slice(0, VALUE_MAX)}…`;
    out[key] = value;
    keys += 1;
    if (keys >= DETAIL_MAX_KEYS) break;
  }
  return Object.keys(out).length ? out : null;
}

export function clientIpFromHeaders(headers = {}) {
  // 只信任平台注入的 cf-connecting-ip；不接受客户端可伪造的 X-Forwarded-For。
  const get = (name) => {
    if (typeof headers.get === 'function') return headers.get(name);
    for (const [k, v] of Object.entries(headers || {})) if (String(k).toLowerCase() === name) return v;
    return null;
  };
  const ip = String(get('cf-connecting-ip') || '').trim();
  return ip || null;
}

// Financial resolutions include this statement in the same D1 transaction as the state change.
// A missing audit table must roll the entire resolution back.
export function createAuditStatement(db, entry) {
  // 兼容未应用 0040 的老库：常规审计仍使用 0027 的 8 列形式。
  return db.prepare(`INSERT INTO ${AUDIT_TABLE}(action,path,method,actor_hint,client_ip,status_code,detail_json,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).bind(
    String(entry.action).slice(0, 64), String(entry.path).slice(0, 200), String(entry.method).slice(0, 10),
    String(entry.actorHint || 'admin').slice(0, 80), entry.clientIp || null, entry.statusCode,
    JSON.stringify(sanitizeAuditDetail(entry.detail)), entry.createdAt,
  );
}

/** 管理写操作原子审计：含已验证 operatorId/jti；缺列时直接抛错，与业务写一起回滚（迁移 0040 必需）。 */
export function createVerifiedAuditStatement(db, entry) {
  return db.prepare(`INSERT INTO ${AUDIT_TABLE}(action,path,method,actor_hint,client_ip,status_code,detail_json,created_at,operator_id,jti)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(
    String(entry.action).slice(0, 64), String(entry.path).slice(0, 200), String(entry.method).slice(0, 10),
    String(entry.actorHint || 'admin').slice(0, 80), entry.clientIp || null, entry.statusCode,
    JSON.stringify(sanitizeAuditDetail(entry.detail)), entry.createdAt,
    String(entry.operatorId || '').slice(0, 80) || null, String(entry.jti || '').slice(0, 64) || null,
  );
}

export class AuditLog {
  constructor({ db = null, now = () => Math.floor(Date.now() / 1000) } = {}) {
    this.db = db;
    this.rows = [];
    this.now = now;
    this.seq = 0;
    this.failures = 0;
  }

  /**
   * @param {{action:string, path:string, method:string, actorHint?:string|null,
   *          clientIp?:string|null, statusCode:number, detail?:object|null,
   *          createdAt?:number}} entry
   * @returns {Promise<{ok:boolean, code?:string}>}
   */
  async record(entry = {}) {
    const action = String(entry.action || '').trim().slice(0, 64) || 'unknown';
    const path = String(entry.path || '').slice(0, 200);
    const method = String(entry.method || '').toUpperCase().slice(0, 10);
    const actorHint = entry.actorHint ? String(entry.actorHint).slice(0, 80) : null;
    const clientIp = entry.clientIp ? String(entry.clientIp).slice(0, 64) : null;
    const statusCode = Number.isInteger(entry.statusCode) ? entry.statusCode : 0;
    const detail = sanitizeAuditDetail(entry.detail);
    const createdAt = Number.isInteger(entry.createdAt) ? entry.createdAt : this.now();
    const detailJson = detail ? JSON.stringify(detail) : null;
    const operatorId = entry.operatorId ? String(entry.operatorId).slice(0, 80) : null;
    const jti = entry.jti ? String(entry.jti).slice(0, 64) : null;

    if (!this.db) {
      this.seq += 1;
      this.rows.push({
        id: this.seq, action, path, method, actorHint, operatorId, jti, clientIp, statusCode, detailJson, createdAt,
        detail: detail || null,
      });
      if (this.rows.length > 500) this.rows.shift();
      return { ok: true };
    }
    try {
      const entry = { action, path, method, actorHint, operatorId, jti, clientIp, statusCode, detail, createdAt };
      await (operatorId ? createVerifiedAuditStatement(this.db, entry) : createAuditStatement(this.db, entry)).run();
      return { ok: true };
    } catch (e) {
      const message = String(e?.message || e);
      this.failures += 1;
      const code = /no such table|does not exist|no such column/i.test(message) ? 'AUDIT_TABLE_MISSING' : 'AUDIT_WRITE_FAILED';
      // 审计失败只在服务端可见，绝不改变已成功的业务响应语义。
      console.error(`[a9-audit] ${code}: ${message}`);
      return { ok: false, code };
    }
  }

  async listRecent({ limit = 50, action = null } = {}) {
    const capped = Math.min(Math.max(Number(limit) || 50, 1), 200);
    if (!this.db) {
      const rows = action ? this.rows.filter((r) => r.action === action) : this.rows;
      return rows.slice(-capped).reverse();
    }
    const sql = action
      ? `SELECT * FROM ${AUDIT_TABLE} WHERE action = ? ORDER BY created_at DESC, id DESC LIMIT ?`
      : `SELECT * FROM ${AUDIT_TABLE} ORDER BY created_at DESC, id DESC LIMIT ?`;
    const stmt = this.db.prepare(sql);
    const res = action ? await stmt.bind(action, capped).all() : await stmt.bind(capped).all();
    return (res?.results || []).map((r) => ({
      id: Number(r.id),
      action: r.action,
      path: r.path,
      method: r.method,
      actorHint: r.actor_hint || null,
      clientIp: r.client_ip || null,
      statusCode: Number(r.status_code),
      detailJson: r.detail_json || null,
      createdAt: Number(r.created_at),
    }));
  }
}
