#!/usr/bin/env node
/**
 * A9 外部可用性与只读健康探活脚本。
 * 并行检测 /api/health 与 /api/config：校验 HTTP 200、ok=true、协议版本与响应延迟。
 * latencyMs 是完整 JSON 读取和解析耗时；headersLatencyMs 只计到响应头。
 * 拒绝跳转和非 HTTPS 外部源；本地测试网、回环 daemon 可显式使用 HTTP。
 * 用法：
 *   node ops/scripts/external-uptime-check.mjs --base-url https://api.a9.lat --max-ms 3000
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function probeOrigin(input, label, allowHttpLoopback) {
  let u;
  try { u = new URL(String(input ?? '').trim()); } catch { throw new Error(label + ' must be an absolute origin'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (allowHttpLoopback && loopback && u.protocol === 'http:'))
      || u.username || u.password || u.href !== u.origin + '/') {
    throw new Error(label + ' must be an HTTPS origin without credentials, path or query (HTTP only for an allowed loopback)');
  }
  return u.origin;
}

// Diagnostics use the same requests and acceptance rules. Report only fixed
// health fields. Error text, URLs, wallet and runner details stay out of logs.
export async function diagnoseUptime(options) {
  const probes = {};
  try {
    await runCheck(options, probes);
    return { ok: true, probes };
  } catch (error) {
    // Return only fixed reasons. Do not expose upstream messages or response bodies.
    const reasons = new Map([
      ['unexpected network', 'NETWORK'], ['unexpected protocolVersion', 'PROTOCOL'],
      ['unexpected readiness phase', 'PHASE'], ['chain data unavailable', 'CHAIN_UNAVAILABLE'],
      ['chain data missing or stale', 'SYNC_TIME'], ['invalid round readiness state', 'ROUND_STATE'],
      ['payout runner not ready', 'RUNNER_UNAVAILABLE'], ['payout queue metrics unavailable', 'QUEUE_UNKNOWN'],
      ['service is alive but not business-ready', 'NOT_READY'],
    ]);
    const failure = reasons.get(error?.message)
      || (error?.message?.startsWith?.('payout queue backlog age exceeded ') ? 'QUEUE_BACKLOG' : 'PROBE_FAILED');
    return { ok: false, failure, probes };
  }
}

export function checkUptime(options) {
  return runCheck(options);
}

async function runCheck({
  baseUrl,
  daemonUrl = '',
  maxMs = 4000,
  timeoutMs = 8000,
  maxQueueAgeSec = 600,
  fetchImpl = globalThis.fetch,
  monotonicNow = () => performance.now(),
  expectedNetwork = 'mainnet',
  expectedProtocolVersion = 'v17',
  expectedPhase = 'auto',
  nowSec: fixedNowSec,
} = {}, probes) {
  if (!['mainnet','testnet'].includes(expectedNetwork) || expectedProtocolVersion !== 'v17'
      || !['auto','readonly','funds'].includes(expectedPhase)) throw new Error('invalid expected network, protocolVersion or phase');
  const cleanBase = probeOrigin(baseUrl, 'baseUrl', expectedNetwork === 'testnet');
  const cleanDaemon = daemonUrl ? probeOrigin(daemonUrl, 'daemonUrl', true) : '';
  const budgetMs = Math.max(100, Math.floor(Number(maxMs) || 4000));
  const reqTimeoutMs = Math.max(200, Math.floor(Number(timeoutMs) || 8000));

  async function readProbe(origin, path, label) {
    const url = origin + path;
    const started = monotonicNow();
    const detail = probes && (probes[path] = { status: null });
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'GET', redirect: 'manual', headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(reqTimeoutMs),
      });
    } catch (error) {
      if (detail) {
        detail.latencyMs = Math.ceil(monotonicNow() - started);
        detail.transport = error?.name === 'TimeoutError' ? 'TIMEOUT'
          : error?.cause?.code === 'ECONNRESET' ? 'RESET' : 'UNAVAILABLE';
      }
      throw error;
    }
    const headersLatencyMs = Math.ceil(monotonicNow() - started);
    if (detail) Object.assign(detail, { status: res.status, headersLatencyMs });
    if (res.redirected || (res.status >= 300 && res.status < 400) || (res.url && res.url !== url)) {
      throw new Error('Probe ' + label + ' refused a redirect or unexpected response URL');
    }
    const failed = !res.ok || res.status !== 200;
    const httpError = () => new Error('Probe ' + label + ' failed: status=' + res.status);
    if (failed && !detail) throw httpError();
    const body = await res.json().catch(() => null);
    const latencyMs = Math.ceil(monotonicNow() - started);
    if (detail) {
      Object.assign(detail, { latencyMs, overBudget: latencyMs > budgetMs, json: body != null });
      const checks = body?.data?.checks;
      const available = path === '/api/health' ? checks?.chain?.dataAvailable : body?.data?.poolState?.dataAvailable;
      if (typeof available === 'boolean') detail.chainAvailable = available;
      if (path === '/api/health') {
        if (typeof checks?.db?.ok === 'boolean') detail.dbOk = checks.db.ok;
        if (typeof checks?.ready === 'boolean') detail.ready = checks.ready;
        const reasons = Array.isArray(checks?.reasons) ? checks.reasons : [];
        detail.reasons = ['CHAIN_UNAVAILABLE','DATABASE_UNAVAILABLE','NETWORK_UNCONFIGURED',
          'PROTOCOL_MISMATCH','RUNNER_UNAVAILABLE','HEARTBEAT_GUARD_DISABLED'].filter(code => reasons.includes(code));
      }
      const timing = res.headers?.get?.('server-timing') || '';
      const calls = timing.split(',').map(s => s.trim()).filter(s => /^(?:center|account|getter)_\d{1,3};dur=\d{1,7}$/.test(s));
      if (calls.length) detail.providerCalls = calls.slice(0, 16);
    }
    if (failed) throw httpError();
    if (!body) throw new Error('Probe ' + label + ' failed: invalid JSON');
    if (latencyMs > budgetMs) throw new Error('Probe ' + label + ' latency ' + latencyMs + 'ms exceeded ' + budgetMs + 'ms budget');
    return { status: res.status, headersLatencyMs, latencyMs, body };
  }
  async function probeEndpoint(path) {
    const { status, headersLatencyMs, latencyMs, body } = await readProbe(cleanBase, path, path);
    if (body.ok !== true || !body.data) throw new Error('Probe ' + path + ' failed: status=' + status);
    const receivedMs = fixedNowSec === undefined ? Date.now() : fixedNowSec * 1000;
    return { path, status, headersLatencyMs, latencyMs, data: body.data, receivedMs };
  }

  const requests = [probeEndpoint('/api/health'), probeEndpoint('/api/config')];
  // Preserve the normal fail-fast behaviour. Diagnostics wait for both results,
  // even when the first response is a 503 and the other is still in flight.
  if (probes) await Promise.allSettled(requests);
  const [health, config] = await Promise.all(requests);
  const checks = health.data.checks;
  if (health.data.alive !== true || health.data.ready !== true || checks?.ready !== true)
    throw new Error('service is alive but not business-ready');
  if (config.data.network !== expectedNetwork || checks.network !== expectedNetwork)
    throw new Error('unexpected network');
  if (config.data.protocolVersion !== expectedProtocolVersion || checks.protocolVersion !== expectedProtocolVersion)
    throw new Error('unexpected protocolVersion');
  if (!['readonly','funds'].includes(checks.phase) || (expectedPhase !== 'auto' && checks.phase !== expectedPhase))
    throw new Error('unexpected readiness phase');
  if (config.data.poolState?.dataAvailable !== true || checks.chain?.dataAvailable !== true)
    throw new Error('chain data unavailable');
  // A snapshot may be produced during the request. Check future skew at each
  // receipt, and expire both snapshots when the slower response has arrived.
  const checkedMs = Math.max(config.receivedMs, health.receivedMs);
  const nowSec = Math.floor(checkedMs / 1000);
  for (const [source, timestamp] of [[config, config.data.syncedAt], [health, checks.chain.syncedAt]]) {
    const syncedMs = Number(timestamp);
    if (!Number.isSafeInteger(checkedMs) || !Number.isSafeInteger(syncedMs) || syncedMs <= 0
        || syncedMs - source.receivedMs > 5000 || checkedMs - syncedMs > 60000) {
      throw new Error('chain data missing or stale');
    }
  }
  const roundId = config.data.poolState.currentRoundId;
  if (!Number.isSafeInteger(roundId) || roundId < 0 || checks.chain.state !== (roundId === 0 ? 'NO_ROUND' : 'AVAILABLE'))
    throw new Error('invalid round readiness state');
  let matchedRunner = null;
  if (checks.phase === 'funds' || checks.runner?.required) {
    const maxAge = Math.min(180, Number(checks.runner?.maxAgeSec || 120));
    matchedRunner = checks.runnerHeartbeats?.find((r) => r.role === 'payout_daemon' && r.network === expectedNetwork
      && r.meta?.status === 'ok' && r.meta.executeLive === true && Number(r.lastSeenAt) > 0 && nowSec >= Number(r.lastSeenAt)
      && nowSec - Number(r.lastSeenAt) <= maxAge) || null;
    if (checks.runner?.required !== true || checks.runner.status !== 'READY' || !matchedRunner) {
      throw new Error('payout runner not ready');
    }
    const queueBudget = Number(maxQueueAgeSec);
    if (!Number.isSafeInteger(queueBudget) || queueBudget < 0) throw new Error('invalid queue age budget');
    if (queueBudget > 0) {
      const { oldestOpenPayoutAgeSec: oldestPayout, oldestPendingConfirmAgeSec: oldestOrder } = matchedRunner.meta.queue || {};
      if (![oldestPayout, oldestOrder].every(age => Number.isSafeInteger(age) && age >= 0)) {
        throw new Error('payout queue metrics unavailable');
      }
      if (oldestPayout > queueBudget || oldestOrder > queueBudget) {
        throw new Error(`payout queue backlog age exceeded ${queueBudget}s budget (payout=${oldestPayout}s, order=${oldestOrder}s)`);
      }
    }
  } else if (checks.runner?.status !== 'NOT_REQUIRED' && checks.runner?.status !== 'READY') {
    throw new Error('missing runner readiness state');
  }
  let daemonProbe = null;
  if (cleanDaemon) {
    const { status, headersLatencyMs, latencyMs, body } = await readProbe(cleanDaemon, '/readyz', 'daemon /readyz');
    if (body.ready !== true) throw new Error('Probe daemon /readyz failed: status=' + status);
    daemonProbe = { status, latencyMs, headersLatencyMs, ready: true, reasons: body.reasons || [] };
  }
  return {
    ok: true,
    ready: true,
    phase: checks.phase,
    baseUrl: cleanBase,
    health: { status: health.status, latencyMs: health.latencyMs, headersLatencyMs: health.headersLatencyMs, version: health.data.version || null },
    config: {
      status: config.status,
      latencyMs: config.latencyMs,
      headersLatencyMs: config.headersLatencyMs,
      network: config.data.network || null,
      protocolVersion: config.data.protocolVersion || null,
      dataAvailable: Boolean(config.data.poolState?.dataAvailable),
    },
    ...(daemonProbe ? { daemon: daemonProbe } : {}),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  let baseUrl = process.env.A9_UPTIME_URL || '';
  let daemonUrl = process.env.A9_DAEMON_URL || '';
  let maxMs = Number(process.env.A9_UPTIME_MAX_MS || 4000);
  let maxQueueAgeSec = Number(process.env.A9_UPTIME_MAX_QUEUE_AGE_SEC || 600);
  let expectedNetwork = process.env.A9_UPTIME_NETWORK || 'mainnet';
  let expectedPhase = process.env.A9_UPTIME_PHASE || 'auto';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--base-url' && args[i + 1]) {
      baseUrl = args[i + 1];
      i += 1;
    } else if (args[i] === '--daemon-url' && args[i + 1]) {
      daemonUrl = args[i + 1];
      i += 1;
    } else if (args[i] === '--max-ms' && args[i + 1]) {
      maxMs = Number(args[i + 1]);
      i += 1;
    } else if (args[i] === '--max-queue-age-sec' && args[i + 1]) {
      maxQueueAgeSec = Number(args[i + 1]);
      i += 1;
    } else if (args[i] === '--network' && args[i + 1]) {
      expectedNetwork = args[++i];
    } else if (args[i] === '--phase' && args[i + 1]) {
      expectedPhase = args[++i];
    }
  }
  try {
    const run = args.includes('--diagnostics') ? diagnoseUptime : checkUptime;
    const result = await run({ baseUrl, daemonUrl, maxMs, maxQueueAgeSec, expectedNetwork, expectedPhase });
    if (!result.ok) process.exitCode = 1;
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: e?.message || String(e) }));
    process.exitCode = 1;
  }
}
