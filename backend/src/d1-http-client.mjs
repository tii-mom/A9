// A9 Protocol W2 — Cloudflare D1 REST API & local SQLite-file persistence adapters.
// Exposes the exact Cloudflare Worker env.DB interface (prepare/bind/first/all/run/batch)
// so an external signing daemon (payout-daemon.mjs) shares the SAME production D1 ledger
// with cf-worker.mjs without any in-memory split.

import { DatabaseSync } from 'node:sqlite';

function stripLeadingSqlComments(sql) {
  let s = String(sql || '');
  while (true) {
    s = s.trimStart();
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl >= 0 ? s.slice(nl + 1) : '';
      continue;
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = end >= 0 ? s.slice(end + 2) : '';
      continue;
    }
    break;
  }
  return s;
}

export function isReadOnlySql(sql) {
  const cleaned = stripLeadingSqlComments(sql);
  if (!cleaned) return false;
  // PRAGMA can mutate connection/database state even without "=" (e.g. optimize).
  // Treat every PRAGMA conservatively; callers must explicitly recover uncertain writes.
  if (!/^(?:SELECT|EXPLAIN)\b/i.test(cleaned)) return false;
  if (/\bPRAGMA\b/i.test(cleaned)) return false;
  if (/;\s*\S/.test(cleaned)) return false;
  if (/\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX)\b/i.test(cleaned)) return false;
  return true;
}

/**
 * Create a Cloudflare D1-compatible client backed by Cloudflare's D1 HTTP REST API.
 * Credentials are strictly injected via environment variables (never stored in repo).
 */
export function createD1HttpClient({
  accountId,
  databaseId,
  apiToken,
  apiBase = 'https://api.cloudflare.com/client/v4',
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  maxRetries = 3,
} = {}) {
  if (!accountId || !databaseId || !apiToken) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID, and CLOUDFLARE_API_TOKEN are required');
  }
  const baseUrl = `${String(apiBase).replace(/\/+$/, '')}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  return createTransport(baseUrl, { authorization: `Bearer ${apiToken}` }, fetchImpl, timeoutMs, maxRetries);
}

// No Cloudflare management credentials or user-configurable destination in the container.
const privateClients = new WeakMap();
export function createRunnerD1Client(fetchImpl = globalThis.fetch, network = 'testnet') {
  if (!['testnet','mainnet'].includes(network)) throw Error('INVALID_LEDGER_NETWORK');
  const route = network === 'mainnet' ? '/v1/mainnet/query' : '/v1/query';
  const db = createTransport('http://ledger.a9.internal' + route, {}, fetchImpl, 15000, 2);
  privateClients.set(db, network);
  return db;
}
export function isRunnerD1Client(db, network = null) {
  return privateClients.has(db) && (!network || privateClients.get(db) === network);
}

function createTransport(baseUrl, headers, fetchImpl, timeoutMs, maxRetries) {
  const doFetch = fetchImpl === globalThis.fetch && typeof globalThis.fetch === 'function'
    ? (...args) => globalThis.fetch(...args)
    : fetchImpl;

  async function execStatements(items) {
    const canRetry = Array.isArray(items) && items.length > 0 && items.every((x) => isReadOnlySql(x?.sql));
    const payload = items.length === 1
      ? { sql: items[0].sql, params: items[0].params }
      : { batch: items.map((x) => ({ sql: x.sql, params: x.params })) };
    const retries = canRetry ? Math.max(0, Math.min(5, Math.floor(Number(maxRetries) || 0))) : 0;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
      let res;
      try {
        res = await doFetch(baseUrl, {
          method: 'POST',
          // A 307/308 redirect can resend the POST outside our retry policy.
          redirect: 'error',
          headers: {
            ...headers,
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
          ...(signal ? { signal } : {}),
        });
      } catch (e) {
        // 写请求以及任何超时或中止错误均表明远端可能已提交事务，严禁静默重放，必须交给调用方查状态恢复
        const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError' || /timeout|aborted/i.test(String(e?.message || ''));
        if (canRetry && !isTimeout && attempt < retries) {
          await new Promise((r) => setTimeout(r, 200 * (2 ** attempt)));
          continue;
        }
        throw e;
      }

      if (canRetry && (res.status === 429 || res.status >= 500) && attempt < retries) {
        try { res.body?.cancel?.(); } catch {}
        await new Promise((r) => setTimeout(r, 200 * (2 ** attempt)));
        continue;
      }

      const body = await res.json().catch(() => null);
      const errors = body?.errors ?? [];
      if (!res.ok || body?.success !== true || !Array.isArray(body.result)
          || !Array.isArray(errors) || errors.length || body.error) {
        const msg = (Array.isArray(errors) && errors.map((e) => e?.message).join('; ')) || `D1 HTTP ${res.status}`;
        throw new Error(`D1 HTTP query failed: ${msg}`);
      }
      // Some callers check only the first update. Every statement must have its own
      // receipt before exposing any result. An incomplete reply does not prove rollback.
      if (body.result.length !== items.length) {
        throw new Error('D1 HTTP result count mismatch');
      }
      return body.result.map((entry, i) => {
        const statementErrors = entry?.errors ?? [];
        if (entry?.success !== true || entry.error || !Array.isArray(statementErrors) || statementErrors.length) {
          throw new Error(`D1 statement ${i + 1} failed: ${entry?.error || 'unconfirmed status'}`);
        }
        if (!Array.isArray(entry.results)
            || entry.results.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
          throw new Error(`D1 statement ${i + 1} invalid results`);
        }
        const changes = entry.meta?.changes === undefined && isReadOnlySql(items[i].sql)
          ? 0 : entry.meta?.changes;
        if (!Number.isSafeInteger(changes) || changes < 0) {
          throw new Error(`D1 statement ${i + 1} invalid changes`);
        }
        return {
          success: entry.success,
          results: entry.results,
          meta: {
            changes,
            last_row_id: entry?.meta?.last_row_id ?? null,
          },
        };
      });
    }
    throw new Error('D1 HTTP query failed after retries');
  }

  function makeStmt(sql, params = []) {
    return {
      sql,
      params,
      bind(...args) {
        return makeStmt(sql, args);
      },
      async first() {
        const [out] = await execStatements([{ sql, params }]);
        return out.results[0] ?? null;
      },
      async all() {
        const [out] = await execStatements([{ sql, params }]);
        return out;
      },
      async run() {
        const [out] = await execStatements([{ sql, params }]);
        return out;
      },
    };
  }

  return {
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      if (!Array.isArray(stmts) || stmts.length === 0) return [];
      return execStatements(stmts.map((s) => ({ sql: s.sql, params: s.params || [] })));
    },
  };
}

/**
 * Create a Cloudflare D1-compatible client backed by a persistent local SQLite file
 * (used for isolated testnet crash-recovery drills and standalone VPS SQLite mode).
 */
export function createSqliteFileD1(filePath) {
  if (!filePath) throw new Error('SQLite database file path is required');
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  const plain = (row) => (row && typeof row === 'object' ? { ...row } : row);

  const makeStmt = (sql, args = []) => {
    const run = () => {
      const s = db.prepare(sql);
      const isReadQuery = /^\s*(SELECT|PRAGMA|WITH)/i.test(sql);
      const hasReturning = /\bRETURNING\b/i.test(sql);
      if (isReadQuery || hasReturning) {
        const rows = s.all(...args).map(plain);
        return { success: true, results: rows, meta: { changes: isReadQuery ? 0 : rows.length } };
      }
      const r = s.run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes || 0), last_row_id: Number(r.lastInsertRowid || 0) } };
    };
    return {
      sql,
      args,
      bind(...a) { return makeStmt(sql, a); },
      async first() { return run().results[0] ?? null; },
      async all() { return run(); },
      async run() { return run(); },
      _run: run,
    };
  };

  return {
    prepare(sql) { return makeStmt(sql); },
    async batch(stmts) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = stmts.map((s) => s._run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
    },
    exec(sql) {
      db.exec(sql);
    },
    close() {
      db.close();
    },
  };
}
