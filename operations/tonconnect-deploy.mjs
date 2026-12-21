// No arguments => isolated rehearsal. There is deliberately no HTTP mode switch.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createExecutorChain } from './v175-mainnet-exec.mjs';
import { resolveGuardDir } from './lib/v175-exec-safe.mjs';
import { frozenPlan, deploymentDesk, publicPlan, PLAN_HASH } from './lib/tonconnect-deploy.mjs';

const host = '127.0.0.1';
const assets = new URL('../output/mainnet-tonconnect-deploy/', import.meta.url);
const sha = data => createHash('sha256').update(data).digest('hex');

export function launchOptions(argv) {
  if (!argv.length || (argv.length === 1 && argv[0] === '--simulate')) return { rehearsal: true };
  const step = /^--authorize-step=([1-5])$/.exec(argv[0])?.[1];
  const manifest = /^--manifest=(https:\/\/(?:app\.)?a9\.lat\/tonconnect-manifest\.json)$/.exec(argv[2])?.[1];
  if (!step || !manifest || argv.length !== 3 || argv[1] !== '--plan-hash=' + PLAN_HASH || process.env.A9_EXEC_GUARD_DIR)
    throw Error('EXPLICIT_SINGLE_STEP_REQUIRED');
  return { rehearsal: false, authorizedStep: Number(step), manifest };
}

// No RPC broadcast method, configurable host, custom headers or redirects.
export function permittedRPC(url, method) {
  const u = new URL(url);
  return u.origin === 'https://toncenter.com' && !u.username && !u.password && (
    (method === 'GET' && /^\/api\/(v2\/(getConfigParam|getMasterchainInfo|getAddressInformation)|v3\/(transactions|masterchainInfo))$/.test(u.pathname))
    || (method === 'POST' && u.pathname === '/api/v2/runGetMethod'));
}
function readOnlyChain() {
  let earliest = 0;
  const client = createExecutorChain({ fetchImpl: async (url, init = {}) => {
    if (!permittedRPC(url, init.method ?? 'GET')) throw Error('RPC_DENIED');
    await sleep(Math.max(0, earliest - Date.now()));
    earliest = Date.now() + 1200;
    return fetch(url, { ...init, redirect: 'error' });
  } });
  const { sendBoc, ...chain } = client;
  return chain;
}

export async function start(argv = [], port = 4599) {
  const options = launchOptions(argv);
  const plan = await frozenPlan();
  const html = await readFile(new URL('./tonconnect-deploy.html', import.meta.url));
  const files = new Map([['/', ['text/html; charset=utf-8', html]], ['/index.html', ['text/html; charset=utf-8', html]]]);
  if (!options.rehearsal) {
    const sdk = await readFile(new URL('tonconnect-ui.min.js', assets));
    if (sha(sdk) !== 'd276fd28973f6fe8129750fcff7379fc48a5d2cb6e047b09438dafc85d4d5261') throw Error('SDK_CHANGED');
    files.set('/tonconnect-ui.min.js', ['text/javascript', sdk]);
  }
  const sim = options.rehearsal ? (await import('./lib/tonconnect-rehearsal.mjs')).simulate(plan) : null;
  const guardDir = sim ? await mkdtemp(join(tmpdir(), 'a9-tc-sim-')) : resolveGuardDir();
  const desk = deploymentDesk({ plan, guardDir, chain: sim?.chain ?? readOnlyChain(), facts: sim?.facts });
  const view = publicPlan(plan);
  const server = createServer(async (req, res) => {
    const local = host + ':' + server.address().port;
    const reply = (status, data, type = 'application/json') => {
      res.writeHead(status, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; " +
          "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; " +
          (sim ? "connect-src 'self'; img-src 'self' data:" : "connect-src 'self' https: wss:; img-src 'self' data: blob: https:"),
      });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    };
    try {
      if (req.headers.host !== local) return reply(403, {});
      if (req.method === 'GET') {
        if (req.url === '/plan.json') return reply(200, { ...view, ...options });
        if (req.url === '/status') return reply(200, await desk.status());
        const file = files.get(req.url);
        return file ? reply(200, file[1], file[0]) : reply(404, {});
      }
      if (req.method !== 'POST' || req.headers.origin !== 'http://' + local ||
          req.headers['content-type'] !== 'application/json' || req.headers['x-a9-desk'] !== '1') return reply(403, {});
      let body = '';
      for await (const part of req) {
        body += part;
        if (body.length > 140000) return reply(413, {});
      }
      const input = JSON.parse(body);
      const { step } = input;
      if (!sim && options.authorizedStep !== step) return reply(403, {});
      if (req.url === '/prepare') return reply(200, await desk.prepare(input));
      if (req.url === '/receipt') {
        await desk.accept({ step, boc: sim ? sim.wallet(step) : input.boc });
        return reply(200, { pending: true });
      }
      if (req.url === '/check') return reply(200, { verified: !!await desk.check(step) });
      return reply(404, {});
    } catch (e) {
      const code = /^[A-Z0-9_]{2,48}$/.test(e.code || '') ? e.code : 'CHECK_FAILED';
      return reply(409, { code });
    }
  });
  if (sim) server.on('close', () => rm(guardDir, { recursive: true, force: true }).catch(() => {}));
  await new Promise((ok, fail) => server.once('error', fail).listen(port, host, ok));
  return server;
}

export async function main() {
  try {
    const server = await start(process.argv.slice(2), Number(process.env.A9_DEPLOY_UI_PORT || 4599));
    console.log(process.argv.length === 2 || process.argv[2] === '--simulate' ? '本地模拟 · 不连接钱包或主网' : '主网单步 · 钱包确认后会广播');
    console.log('http://' + host + ':' + server.address().port);
  } catch { console.error('启动被阻止，请核对冻结文件、参数和本机端口。'); process.exitCode = 1; }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
