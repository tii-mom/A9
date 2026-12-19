#!/usr/bin/env node
// A9 D-07 — 单人最小受保护管理入口（离线 CLI；默认只读）。
//
// 安全边界：
// - 管理 token / 只读 token / 会话 token 只从环境变量或仓库外文件读取，绝不从命令行参数接收、
//   绝不打印、绝不放进 URL；--json 输出与错误信息也不会回显这些值。
// - 默认全部为只读命令。写命令必须使用显式子命令（alert-test / session-issue / session-revoke-self）
//   并显式 --confirm；不带 --confirm 时只打印将要执行的动作（退出码 2），不发起写请求。
// - webhook-plan 完全离线；webhook-status 只做只读 getWebhookInfo；从不调用 setWebhook。
// - 管理会话签发只接受经 Telegram initData 验签的流程（POST /api/admin/sessions，由服务端验签）。
// - 真实告警测试会向 A9_ADMIN_ALERT_TG_ID 发送一条 Telegram 消息；测试中一律 mock fetch，不真实发送。
import { readFileSync, statSync, realpathSync } from 'node:fs';
import { resolve, relative, isAbsolute, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWebhookPlan, WEBHOOK_URL, TELEGRAM_API } from './telegram-webhook-plan.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BASE_URL = 'https://api.a9.lat';
export const DEFAULT_TIMEOUT_MS = 15000;
export const WEBHOOK_STATUS_SCHEMA = 'a9-ops-webhook-status/1';
export const ALERT_CONFIRM = 'SEND_TEST_ALERT';

export const HELP = [
  'A9 运营控制台（D-07）— 受保护的管理 API 最小 CLI（默认只读，不打印密钥）',
  '',
  'Usage: node operations/ops-console.mjs <command> [options]',
  '',
  '只读命令（GET；使用 A9_ADMIN_READ_TOKEN 或 A9_ADMIN_TOKEN 或管理员会话）：',
  '  health                       GET /api/admin/health（含 alertsConfigured / alertDeliveryDegraded / webhook / refundReserve）',
  '  overview                     GET /api/admin/overview（异常、待复核、准备金、备份状态）',
  '  reviews [--offset N]         GET /api/admin/cards/reviews（卡类待复核队列）',
  '  alerts-status                GET /api/admin/alerts/status（告警配置/投递状态）',
  '  webhook-plan                 离线打印 Webhook 执行计划（不联网、不需要 token）',
  '  webhook-status               只读 getWebhookInfo（需要 A9_BOT_TOKEN；可用管理员只读 token 附带读取 Worker 配置状态）',
  '',
  '写命令（需要 A9_ADMIN_TOKEN 或管理员会话；必须 --confirm；--dry-run 只打印动作）：',
  '  alert-test --confirm         发送一条真实的手动测试告警到 A9_ADMIN_ALERT_TG_ID（POST /api/admin/alerts/test）',
  '  session-issue --init-data-file <file> --confirm',
  '                               用仓库外文件里的 Telegram initData 签发 15 分钟管理员会话',
  '  session-revoke-self --confirm',
  '                               吊销当前管理员会话（需要 A9_ADMIN_SESSION / --session-file）',
  '',
  '通用选项：',
  '  --base-url <url>             默认 https://api.a9.lat；只接受 https，或 localhost/127.0.0.1 的 http',
  '  --json                       输出原始 JSON（错误时也输出 API 错误对象）',
  '  --timeout-ms <ms>            单次请求超时（默认 15000）',
  '  --strict                     仅 health/alerts-status：当前阶段需要但告警/Webhook 降级时退出 1（供发布验收脚本）',
  '  --dry-run                    写命令只打印计划，不发请求、不打印任何密钥值',
  '  --env-file <path>            从仓库外 env 文件读取 A9_* 变量（可选；不覆盖进程环境里已有的值）',
  '  --admin-token-file <path>    仓库外 600 权限文件，内容为 A9_ADMIN_TOKEN',
  '  --read-token-file <path>     仓库外 600 权限文件，内容为 A9_ADMIN_READ_TOKEN（可选）',
  '  --session-file <path>        仓库外 600 权限文件，内容为管理员会话 token（可选）',
  '  --bot-token-file <path>      仓库外 600 权限文件，内容为 A9_BOT_TOKEN（仅 webhook-status 使用）',
  '  --help                       显示本帮助',
  '',
  '环境变量：A9_ADMIN_TOKEN / A9_ADMIN_READ_TOKEN / A9_ADMIN_SESSION / A9_BOT_TOKEN，或对应的 *_FILE。',
  '不要把 token 写入命令行参数、shell history、仓库或聊天；示例见 docs/94。',
  '',
  '退出码：0 成功；1 API/网络/投放失败；2 用法、确认、密钥文件或鉴权配置问题。',
].join('\n');

export function normalizeBaseUrl(raw) {
  const text = String(raw ?? '').trim() || DEFAULT_BASE_URL;
  let url;
  try { url = new URL(text); } catch { throw new Error('INVALID_BASE_URL'); }
  if (url.username || url.password) throw new Error('INVALID_BASE_URL');
  if (url.search || url.hash) throw new Error('INVALID_BASE_URL');
  if (url.pathname !== '/' && url.pathname !== '') throw new Error('INVALID_BASE_URL');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('INSECURE_BASE_URL');
  return url.origin;
}

function parseArgs(argv = []) {
  const valueFlags = new Set([
    'base-url', 'timeout-ms', 'offset', 'env-file', 'admin-token-file', 'read-token-file',
    'session-file', 'bot-token-file', 'init-data-file', 'expected-webhook-url',
  ]);
  const flags = new Map();
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    if (!arg.startsWith('--')) { positionals.push(arg); continue; }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) { flags.set(body.slice(0, eq), body.slice(eq + 1)); continue; }
    if (valueFlags.has(body)) {
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) throw new Error(`MISSING_VALUE:${body}`);
      flags.set(body, String(argv[++i]));
    } else {
      flags.set(body, true);
    }
  }
  return { flags, positionals };
}

/** 读取仓库外、权限不向组/其他用户开放的密钥文件（只返回值，绝不进入日志/错误消息）。 */
function readSecretFile(path, label) {
  const abs = resolve(String(path));
  let real;
  try { real = realpathSync(abs); } catch { throw new Error(`${label}_FILE_NOT_FOUND`); }
  const rel = relative(REPO_ROOT, real);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error(`${label}_FILE_INSIDE_REPO`);
  let st;
  try { st = statSync(real); } catch { throw new Error(`${label}_FILE_NOT_READABLE`); }
  if (!st.isFile()) throw new Error(`${label}_FILE_NOT_REGULAR`);
  if ((st.mode & 0o077) !== 0) throw new Error(`${label}_FILE_INSECURE_PERMISSIONS_CHMOD_600`);
  const value = readFileSync(real, 'utf8').trim();
  if (!value) throw new Error(`${label}_FILE_EMPTY`);
  return value;
}

function readEnvFile(path) {
  // 极简 KEY=VALUE 解析：不执行 shell、不展开变量、不打印值。
  const out = {};
  let text;
  try { text = readFileSync(resolve(path), 'utf8'); } catch { return out; }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function resolveEnv(flags, env) {
  let base = { ...env };
  const envFile = flags.get('env-file') || env.A9_OPS_ENV_FILE;
  if (envFile) {
    const fileEnv = readEnvFile(envFile);
    base = { ...fileEnv, ...env }; // 真实进程环境优先
  }
  return base;
}

function secretFrom(env, flags, { fileFlag, envName, label }) {
  const flagPath = fileFlag ? flags.get(fileFlag) : null;
  if (flagPath) return readSecretFile(flagPath, label);
  const filePath = env[`${envName}_FILE`];
  if (filePath) return readSecretFile(filePath, label);
  const direct = env[envName];
  return direct && String(direct).trim() ? String(direct).trim() : null;
}

function readAuthHeaders(env, flags) {
  // 只读优先用最小权限的只读 token；其次管理员会话；最后才是静态写后门（只读请求）。
  const readToken = secretFrom(env, flags, { fileFlag: 'read-token-file', envName: 'A9_ADMIN_READ_TOKEN', label: 'ADMIN_READ_TOKEN' });
  if (readToken) return { 'x-a9-admin-token': readToken, source: 'read-token' };
  const session = secretFrom(env, flags, { fileFlag: 'session-file', envName: 'A9_ADMIN_SESSION', label: 'ADMIN_SESSION' });
  if (session) return { 'x-a9-admin-session': session, source: 'session' };
  const writeToken = secretFrom(env, flags, { fileFlag: 'admin-token-file', envName: 'A9_ADMIN_TOKEN', label: 'ADMIN_TOKEN' });
  if (writeToken) return { 'x-a9-admin-token': writeToken, source: 'admin-token' };
  return null;
}

function writeAuthHeaders(env, flags) {
  // 写操作优先短时管理员会话，其次应急静态 token；绝不使用只读 token。
  const session = secretFrom(env, flags, { fileFlag: 'session-file', envName: 'A9_ADMIN_SESSION', label: 'ADMIN_SESSION' });
  if (session) return { 'x-a9-admin-session': session, source: 'session' };
  const writeToken = secretFrom(env, flags, { fileFlag: 'admin-token-file', envName: 'A9_ADMIN_TOKEN', label: 'ADMIN_TOKEN' });
  if (writeToken) return { 'x-a9-admin-token': writeToken, source: 'admin-token' };
  return null;
}

function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) if (s && String(s).length >= 6) out = out.split(String(s)).join('[redacted]');
  return out;
}

async function requestJson({ baseUrl, path, method = 'GET', headers = {}, body = null, fetchImpl, timeoutMs }) {
  const url = baseUrl + path;
  const requestHeaders = { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers };
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: requestHeaders,
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR';
    return { ok: false, status: 0, body: null, error: { code: reason, message: `${reason} requesting ${baseUrl}${path}` } };
  }
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!res.ok || !parsed || parsed.ok !== true) {
    const error = parsed?.error && typeof parsed.error === 'object'
      ? { code: String(parsed.error.code || 'HTTP_ERROR'), message: String(parsed.error.message || `HTTP ${res.status}`) }
      : { code: 'HTTP_ERROR', message: `unexpected response (HTTP ${res.status})` };
    return { ok: false, status: res.status, body: parsed, error };
  }
  return { ok: true, status: res.status, body: parsed, error: null };
}

/**
 * 只读 getWebhookInfo。绝不把 Bot Token 放进返回值/错误消息；测试通过 fetchImpl 注入 mock。
 */
export async function fetchWebhookStatus({
  botToken, fetchImpl = globalThis.fetch, expectedUrl = WEBHOOK_URL,
  apiBase = TELEGRAM_API, timeoutMs = DEFAULT_TIMEOUT_MS, now = new Date(),
} = {}) {
  const checkedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  if (!botToken) {
    return { ok: false, error: { code: 'BOT_TOKEN_REQUIRED', message: 'A9_BOT_TOKEN (or --bot-token-file) is required for getWebhookInfo' } };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: { code: 'FETCH_UNAVAILABLE', message: 'fetch is not available' } };
  }
  const base = String(apiBase || TELEGRAM_API).replace(/\/+$/, '');
  const url = `${base}/bot${encodeURIComponent(botToken)}/getWebhookInfo`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET', redirect: 'error', cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'TELEGRAM_TIMEOUT' : 'TELEGRAM_UNREACHABLE';
    return { ok: false, error: { code: reason, message: 'getWebhookInfo request failed (read-only; no state changed)' } };
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok || !body || body.ok !== true || !body.result || typeof body.result !== 'object') {
    const description = redact(String(body?.description || `HTTP ${res.status}`), [botToken]);
    return { ok: false, status: res.status, error: { code: 'TELEGRAM_API_ERROR', message: description } };
  }
  const r = body.result;
  const actualUrl = typeof r.url === 'string' ? r.url : '';
  return {
    ok: true,
    schema: WEBHOOK_STATUS_SCHEMA,
    checkedAt,
    readOnly: true,
    mutated: false,
    expectedUrl,
    url: actualUrl || null,
    urlMatches: actualUrl === expectedUrl,
    pendingUpdateCount: Number.isFinite(Number(r.pending_update_count)) ? Number(r.pending_update_count) : null,
    lastErrorDate: r.last_error_date ?? null,
    lastErrorMessage: r.last_error_message ? redact(String(r.last_error_message), [botToken]) : null,
    maxConnections: r.max_connections ?? null,
    allowedUpdates: Array.isArray(r.allowed_updates) ? r.allowed_updates : null,
    hasCustomCertificate: r.has_custom_certificate === true,
  };
}

function argValue(flags, name, fallback = null) {
  return flags.has(name) ? String(flags.get(name)) : fallback;
}

function printJson(stdout, obj) { stdout.write(JSON.stringify(obj, null, 2) + '\n'); }

function summarizeHealth(data) {
  const c = data?.checks || {};
  const lines = [];
  lines.push(`A9 管理健康: ${data?.status || 'unknown'} (service ${data?.service || 'a9mini-v15-worker'} ${data?.version || ''})`);
  if (Array.isArray(c.reasons) && c.reasons.length) lines.push(`  ready=false reasons: ${c.reasons.join(', ')}`);
  lines.push(`  alertsConfigured=${data?.alertsConfigured ?? c.alertsConfigured ?? 'unknown'} alertDeliveryDegraded=${data?.alertDeliveryDegraded ?? c.alertDeliveryDegraded ?? 'unknown'}`);
  lines.push(`  webhookConfigured=${data?.webhook?.configured ?? c.webhookConfigured ?? 'unknown'} alertsMissing=${JSON.stringify(data?.alerts?.missing || c.alerts?.missing || [])}`);
  lines.push(`  refundReserveStatus=${data?.refundReserve?.status ?? c.refundReserve?.status ?? 'UNKNOWN'} shortfallNano=${data?.refundReserve?.shortfallNano ?? c.refundReserve?.shortfallNano ?? 'n/a'}`);
  lines.push(`  alertState=${JSON.stringify(data?.alerts?.state ?? data?.alertState ?? null)}`);
  return lines.join('\n');
}

export async function runOpsConsole({
  argv = [], env = process.env, fetchImpl = globalThis.fetch,
  stdout = process.stdout, stderr = process.stderr, now = new Date(),
} = {}) {
  const write = (s) => stdout.write(s);
  const warn = (s) => stderr.write(s);
  let parsed;
  try { parsed = parseArgs(argv); } catch (error) {
    warn(`ops-console: ${error.message}\n`);
    return 2;
  }
  const { flags, positionals } = parsed;
  const command = positionals[0] || 'help';
  if (flags.has('help') || command === 'help' || command === '--help') { write(HELP + '\n'); return 0; }
  const json = flags.has('json');
  let baseUrl;
  try { baseUrl = normalizeBaseUrl(argValue(flags, 'base-url', env.A9_API_BASE_URL || DEFAULT_BASE_URL)); }
  catch (error) {
    warn(`ops-console: ${error.message}\n`);
    return 2;
  }
  const timeoutMs = (() => {
    const n = Number(argValue(flags, 'timeout-ms', DEFAULT_TIMEOUT_MS));
    return Number.isFinite(n) && n >= 1000 && n <= 60000 ? Math.floor(n) : DEFAULT_TIMEOUT_MS;
  })();
  let resolvedEnv;
  try { resolvedEnv = resolveEnv(flags, env); } catch (error) { warn(`ops-console: ${error.message}\n`); return 2; }
  const knownCommands = new Set([
    'health', 'overview', 'reviews', 'alerts-status', 'webhook-plan', 'webhook-status',
    'alert-test', 'session-issue', 'session-revoke-self',
  ]);
  if (!knownCommands.has(command)) {
    warn(`ops-console: unknown command "${command}" (use --help)\n`);
    return 2;
  }
  if (command === 'webhook-plan') {
    const plan = buildWebhookPlan({ env: resolvedEnv, nowIso: now instanceof Date ? now.toISOString() : new Date(now).toISOString() });
    if (json) { printJson(stdout, plan); return 0; }
    write([
      'A9 Telegram Webhook 只读计划（离线；不联网、不修改 Telegram 状态）',
      `目标 URL: ${plan.webhookUrl}`,
      `本机环境变量: ${plan.env.map((e) => `${e.name}=${e.state}`).join(' ')}`,
      '',
      ...plan.steps.map((s) => [`[${s.id}] ${s.title}${s.execute ? '' : '（不执行）'}`, s.command ? `  命令: ${s.command}` : null, s.expected ? `  期望: ${s.expected}` : null].filter(Boolean).join('\n')),
      '',
      '完整计划/排查/回退请加 --json 或使用 operations/telegram-webhook-plan.mjs。',
    ].join('\n') + '\n');
    return 0;
  }
  if (command === 'webhook-status') {
    const expectedUrl = argValue(flags, 'expected-webhook-url', WEBHOOK_URL);
    let botToken = null;
    try { botToken = secretFrom(resolvedEnv, flags, { fileFlag: 'bot-token-file', envName: 'A9_BOT_TOKEN', label: 'BOT_TOKEN' }); }
    catch (error) { warn(`ops-console: ${error.message}\n`); return 2; }
    let worker = null;
    let workerSkipped = null;
    const readHeaders = readAuthHeaders(resolvedEnv, flags);
    if (readHeaders) {
      const health = await requestJson({ baseUrl, path: '/api/admin/health', headers: readHeaders, fetchImpl, timeoutMs });
      worker = health.ok
        ? {
            ok: true, checkedAt: new Date(now).toISOString(), status: health.body.data?.status,
            alertsConfigured: health.body.data?.alertsConfigured ?? null,
            alertDeliveryDegraded: health.body.data?.alertDeliveryDegraded ?? null,
            webhook: health.body.data?.webhook ?? null,
          }
        : { ok: false, checkedAt: new Date(now).toISOString(), error: health.error };
    } else workerSkipped = 'no_admin_token';
    if (!botToken) {
      const result = {
        schema: WEBHOOK_STATUS_SCHEMA, readOnly: true, mutated: false,
        ok: false, error: { code: 'BOT_TOKEN_REQUIRED', message: 'A9_BOT_TOKEN (or --bot-token-file) is required for getWebhookInfo' },
        worker, workerSkipped,
      };
      if (json) printJson(stdout, result); else warn(`ops-console: ${result.error.code}: ${result.error.message}\n`);
      return 2;
    }
    const telegram = await fetchWebhookStatus({ botToken, fetchImpl, expectedUrl, timeoutMs, now });
    const result = {
      schema: WEBHOOK_STATUS_SCHEMA, readOnly: true, mutated: false,
      ok: telegram.ok, checkedAt: telegram.checkedAt || new Date(now).toISOString(),
      urlMatches: telegram.urlMatches === true,
      telegram: telegram.ok ? telegram : null,
      ...(telegram.ok ? {} : { error: telegram.error }),
      worker, workerSkipped,
    };
    if (json) printJson(stdout, result);
    else {
      if (!telegram.ok) warn(`ops-console: ${telegram.error.code}: ${telegram.error.message}\n`);
      else {
        write([
          'A9 Telegram Webhook 只读状态（getWebhookInfo，未修改任何状态）',
          `  url: ${telegram.url || '(empty)'}`,
          `  expected: ${telegram.expectedUrl} -> ${telegram.urlMatches ? 'MATCH' : 'MISMATCH'}`,
          `  pendingUpdateCount: ${telegram.pendingUpdateCount ?? 'n/a'}`,
          `  lastErrorDate: ${telegram.lastErrorDate ?? 'none'} lastErrorMessage: ${telegram.lastErrorMessage ?? 'none'}`,
          `  worker: ${worker ? (worker.ok ? `status=${worker.status} alertsConfigured=${worker.alertsConfigured} alertDeliveryDegraded=${worker.alertDeliveryDegraded} webhookSecretConfigured=${worker.webhook?.secretConfigured}` : `unavailable (${worker.error?.code})`) : `skipped (${workerSkipped})`}`,
        ].join('\n') + '\n');
      }
    }
    if (!telegram.ok) return 1;
    if (worker && !worker.ok) return 1;
    return telegram.urlMatches ? 0 : 1;
  }
  if (command === 'alert-test') {
    let headers;
    try { headers = writeAuthHeaders(resolvedEnv, flags); } catch (error) { warn(`ops-console: ${error.message}\n`); return 2; }
    const confirmed = flags.has('confirm');
    const plan = {
      action: 'alert-test',
      method: 'POST',
      url: `${baseUrl}/api/admin/alerts/test`,
      body: { confirm: ALERT_CONFIRM },
      note: '会向 A9_ADMIN_ALERT_TG_ID 发送一条真实 Telegram 测试告警（不是故障）。',
    };
    if (flags.has('dry-run') || !confirmed) {
      if (json) printJson(stdout, { ...plan, executed: false, reason: flags.has('dry-run') ? 'dry-run' : 'confirmation-required' });
      else write([
        '[未执行] 手动测试告警计划（真实发送一条 Telegram 消息）',
        `  需要: 管理员写权限（A9_ADMIN_TOKEN 或管理员会话），当前: ${headers ? headers.source : '未配置'}`,
        `  请求: POST ${plan.url} body=${JSON.stringify(plan.body)}`,
        '  确认: 重新执行并加 --confirm；仅打印请加 --dry-run。',
      ].join('\n') + '\n');
      return flags.has('dry-run') ? 0 : 2;
    }
    if (!headers) { warn('ops-console: ADMIN_TOKEN_REQUIRED (set A9_ADMIN_TOKEN or A9_ADMIN_SESSION / *_FILE)\n'); return 2; }
    const res = await requestJson({
      baseUrl, path: '/api/admin/alerts/test', method: 'POST', headers,
      body: { confirm: ALERT_CONFIRM }, fetchImpl, timeoutMs,
    });
    if (json) printJson(stdout, res.body ?? res.error);
    else if (res.ok) write(`测试告警已发送: sentAt=${res.body.data?.sentAt ?? 'n/a'} channel=${res.body.data?.channel ?? 'telegram'}\n`);
    else warn(`ops-console: ${res.error.code}: ${res.error.message}\n`);
    return res.ok ? 0 : 1;
  }
  if (command === 'session-issue') {
    const initFile = flags.get('init-data-file');
    const plan = {
      action: 'session-issue', method: 'POST', url: `${baseUrl}/api/admin/sessions`,
      body: { initData: '<from --init-data-file, never printed>' },
      note: '服务端会用 A9_BOT_TOKEN 验签 initData 并按 A9_ADMIN_OPERATORS 白名单签发 900 秒管理员会话。',
    };
    if (!initFile || flags.has('dry-run') || !flags.has('confirm')) {
      if (json) printJson(stdout, { ...plan, executed: false, reason: flags.has('dry-run') ? 'dry-run' : (!initFile ? 'init-data-file-required' : 'confirmation-required') });
      else write([
        '[未执行] 管理员会话签发计划（Telegram initData 验签；不打印 initData）',
        `  请求: POST ${plan.url}`,
        `  initData 文件: ${initFile ? '<provided outside repo, chmod 600>' : '未提供（--init-data-file）'}`,
        '  确认: 提供 --init-data-file 并加 --confirm。',
      ].join('\n') + '\n');
      return flags.has('dry-run') ? 0 : 2;
    }
    let initData;
    try { initData = readSecretFile(initFile, 'INIT_DATA'); } catch (error) { warn(`ops-console: ${error.message}\n`); return 2; }
    const res = await requestJson({
      baseUrl, path: '/api/admin/sessions', method: 'POST',
      body: { initData }, fetchImpl, timeoutMs,
    });
    if (json) printJson(stdout, res.body ?? res.error);
    else if (res.ok) {
      write([
        '管理员会话已签发（15 分钟；token 只显示一次，请立即存入密码管理器，勿落盘/入聊天）',
        `  operatorId: ${res.body.data?.operatorId}`,
        `  scope: ${res.body.data?.scope}`,
        `  exp: ${res.body.data?.exp} (${new Date(res.body.data.exp * 1000).toISOString()})`,
        `  token: ${res.body.data?.token}`,
        '  用法: export A9_ADMIN_SESSION=<token> 或写入仓库外 chmod 600 文件后 --session-file。',
      ].join('\n') + '\n');
    } else warn(`ops-console: ${res.error.code}: ${res.error.message}\n`);
    return res.ok ? 0 : 1;
  }
  if (command === 'session-revoke-self') {
    let headers;
    try { headers = writeAuthHeaders(resolvedEnv, flags); } catch (error) { warn(`ops-console: ${error.message}\n`); return 2; }
    if (flags.has('dry-run') || !flags.has('confirm')) {
      if (json) printJson(stdout, { action: 'session-revoke-self', method: 'POST', url: `${baseUrl}/api/admin/sessions/revoke-self`, executed: false, reason: flags.has('dry-run') ? 'dry-run' : 'confirmation-required' });
      else write('[未执行] 吊销当前管理员会话：POST /api/admin/sessions/revoke-self（加 --confirm）\n');
      return flags.has('dry-run') ? 0 : 2;
    }
    if (!headers) { warn('ops-console: ADMIN_SESSION_REQUIRED (set A9_ADMIN_SESSION / --session-file)\n'); return 2; }
    const res = await requestJson({ baseUrl, path: '/api/admin/sessions/revoke-self', method: 'POST', headers, body: {}, fetchImpl, timeoutMs });
    if (json) printJson(stdout, res.body ?? res.error);
    else if (res.ok) write('当前管理员会话已吊销。\n');
    else warn(`ops-console: ${res.error.code}: ${res.error.message}\n`);
    return res.ok ? 0 : 1;
  }
  // Remaining commands are read-only GETs.
  let headers;
  try { headers = readAuthHeaders(resolvedEnv, flags); } catch (error) { warn(`ops-console: ${error.message}\n`); return 2; }
  if (!headers) {
    warn('ops-console: ADMIN_READ_TOKEN_REQUIRED (set A9_ADMIN_READ_TOKEN, A9_ADMIN_TOKEN or A9_ADMIN_SESSION / *_FILE)\n');
    return 2;
  }
  let path;
  if (command === 'health') path = '/api/admin/health';
  else if (command === 'alerts-status') path = '/api/admin/alerts/status';
  else if (command === 'overview') path = '/api/admin/overview';
  else {
    const offset = Number(argValue(flags, 'offset', '0'));
    if (!Number.isSafeInteger(offset) || offset < 0) { warn('ops-console: --offset must be a non-negative integer\n'); return 2; }
    path = `/api/admin/cards/reviews?offset=${offset}`;
  }
  const res = await requestJson({ baseUrl, path, headers, fetchImpl, timeoutMs });
  if (json) {
    printJson(stdout, res.body ?? res.error);
    const d = res.body?.data;
    if (res.ok && ['health', 'alerts-status'].includes(command) && flags.has('strict')
        && d?.alerts?.required === true && (d.alertDeliveryDegraded === true || d.webhook?.degraded === true)) {
      warn('ops-console: strict check failed: alerts/webhook degraded for the current stage\n');
      return 1;
    }
    return res.ok ? 0 : 1;
  }
  if (!res.ok) { warn(`ops-console: ${res.error.code}: ${res.error.message}\n`); return 1; }
  const data = res.body.data;
  if (command === 'health') {
    write(summarizeHealth(data) + '\n');
    if (flags.has('strict') && data?.alerts?.required === true
        && (data.alertDeliveryDegraded === true || data.webhook?.degraded === true)) {
      warn('ops-console: strict check failed: alerts/webhook degraded for the current stage\n');
      return 1;
    }
    return 0;
  }
  if (command === 'alerts-status') {
    write([
      'A9 告警/投递状态（只读）',
      `  alertsConfigured=${data?.alertsConfigured} alertDeliveryDegraded=${data?.alertDeliveryDegraded}`,
      `  missing=${JSON.stringify(data?.alerts?.missing || [])} state=${JSON.stringify(data?.alerts?.state ?? null)}`,
      `  webhookConfigured=${data?.webhook?.configured} webhookSecretConfigured=${data?.webhook?.secretConfigured}`,
    ].join('\n') + '\n');
    if (flags.has('strict') && data?.alerts?.required === true
        && (data.alertDeliveryDegraded === true || data.webhook?.degraded === true)) {
      warn('ops-console: strict check failed: alerts/webhook degraded for the current stage\n');
      return 1;
    }
    return 0;
  }
  if (command === 'overview') {
    const risk = data?.risk || {};
    write([
      `A9 运营总览 ${data?.generatedAt || ''} · ${data?.network || ''}`,
      `  pauseNewRisk=${risk.pauseNewRisk === true} pauseReasons=${JSON.stringify(risk.pauseReasons || [])}`,
      `  exceptions.total=${data?.exceptions?.total ?? 'n/a'} reserve=${data?.reserve?.status ?? data?.wallets?.refundReserveStatus ?? 'UNKNOWN'} shortfall=${data?.reserve?.suggestedTopUpGramNano ?? 'n/a'}`,
      `  backup=${JSON.stringify(data?.backup ?? null)}`,
      '  完整数据请加 --json（只读）。',
    ].join('\n') + '\n');
    return 0;
  }
  const items = Array.isArray(data?.items) ? data.items : [];
  write(`A9 卡类待复核队列: ${items.length} 项${items.length ? '' : '（或已到末尾）'}\n`);
  for (const item of items.slice(0, 20)) {
    write(`  - ${JSON.stringify({ id: item.id ?? item.reviewId ?? item.intentId ?? null, kind: item.kind ?? item.type ?? null, status: item.status ?? null, createdAt: item.createdAt ?? item.created_at ?? null })}\n`);
  }
  if (items.length > 20) write(`  … 其余 ${items.length - 20} 项请加 --json 查看。\n`);
  return 0;
}

const invokedDirectly = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  try {
    process.exitCode = await runOpsConsole({ argv: process.argv.slice(2), env: process.env });
  } catch (error) {
    process.stderr.write(`ops-console: ${error?.message || 'unexpected error'}\n`);
    process.exitCode = 1;
  }
}
