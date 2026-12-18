#!/usr/bin/env node
// A9 Mac 常驻 Runner 管理工具：安装/启动/停止/自检/恢复预案。
// 默认只打印变更计划（--plan），更改 launchctl 状态必须显式 --apply 且 A9_RUNNER_APPLY=YES。
// 真实私钥永不进入本仓库；签名由 backend/src/payout-daemon.mjs 在受控环境变量/本地文件中使用。
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { readRunnerEnv } from './launch-env.mjs';
import { validateDaemonConfig } from '../backend/src/payout-daemon.mjs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LABEL = 'lat.a9.runner';
export const RUNNER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DAEMON_ENTRY = join(RUNNER_DIR, 'backend/src/payout-daemon.mjs');
export const DEFAULT_PLIST = join(homedir(), 'Library/LaunchAgents', LABEL + '.plist');
export const DEFAULT_ENV_FILE = join(homedir(), '.config/a9/a9-runner.env');
export const DEFAULT_LOG_DIR = join(homedir(), 'Library/Logs/a9-runner');

function xmlEscape(s) {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function buildPlist({ nodePath = process.execPath, daemonEntry = DAEMON_ENTRY, repoDir = RUNNER_DIR, envFile = DEFAULT_ENV_FILE, logDir = DEFAULT_LOG_DIR, live = false } = {}) {
  const args = [nodePath, daemonEntry, '--runner-env', envFile, ...(live ? ['--execute'] : [])];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    ${args.map(a => `<string>${xmlEscape(a)}</string>`).join('\n    ')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>WorkingDirectory</key><string>${xmlEscape(repoDir)}</string>
  <key>StandardOutPath</key><string>${xmlEscape(join(logDir, 'runner.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(join(logDir, 'runner.err.log'))}</string>
</dict>
</plist>
`;
}

export function launchctlCommands(action, { uid = process.getuid?.() ?? 501, plist = DEFAULT_PLIST } = {}) {
  const domain = `gui/${uid}`;
  switch (action) {
    case 'status': return [['launchctl', ['print', `${domain}/${LABEL}`]]];
    // RunAtLoad launches on bootstrap. A second kickstart -k could kill a tick already in progress.
    case 'start': return [['launchctl', ['bootstrap', domain, plist]]];
    case 'stop': return [['launchctl', ['bootout', `${domain}/${LABEL}`]]];
    case 'restart': return [
      ['launchctl', ['kickstart', '-k', `${domain}/${LABEL}`]],
    ];
    default: throw new Error(`unknown action ${action}`);
  }
}

export function runCommand(argv, { exec = spawnSync } = {}) {
  const [cmd, args] = argv;
  const res = exec(cmd, args, { encoding: 'utf8' });
  return { cmd, args, status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || res.error?.message || '' };
}

export function shouldApply(argv) {
  if (argv.includes('--plan') && argv.includes('--apply')) throw new Error('Choose --plan or --apply');
  return argv.includes('--apply') && process.env.A9_RUNNER_APPLY === 'YES';
}

export async function runnerStatus({
  exec = spawnSync, uid, checkConfig = false, envFile = DEFAULT_ENV_FILE, live = false,
} = {}) {
  const results = launchctlCommands('status', { uid }).map(c => runCommand(c, { exec }));
  const loaded = results.some(r => r.status === 0);
  const status = {
    loaded,
    probes: results.map(r => ({ cmd: r.cmd, args: r.args, status: r.status, firstLine: (r.stdout || r.stderr).split('\n')[0] })),
    configCheck: {
      requested: Boolean(checkConfig), performed: false, ok: null,
      note: checkConfig ? '' : '未执行；可另加 --check-config 做离线配置检查',
    },
  };
  if (checkConfig) {
    try {
      const checked = await checkRunner({ envFile, live, exec });
      status.configCheck = { requested: true, performed: true, ...checked };
    } catch (error) {
      status.configCheck = {
        requested: true, performed: true, ok: false, live, error: error?.message || String(error),
      };
    }
  }
  return status;
}

export async function checkRunner({ envFile = DEFAULT_ENV_FILE, live = false, exec } = {}) {
  const env = await readRunnerEnv(envFile, { live, exec });
  const cfg = validateDaemonConfig(env, { executeFlag: live });
  if (cfg.executeLive !== live || !cfg.healthPort) throw new Error('Check runner mode and A9_DAEMON_HEALTH_PORT');
  return { ok: true, network: cfg.network, protocolVersion: cfg.protocolVersion, live, healthPort: cfg.healthPort };
}

export async function installPlan({ plistPath = DEFAULT_PLIST, envFile = DEFAULT_ENV_FILE, logDir = DEFAULT_LOG_DIR, live = false } = {}) {
  const plist = buildPlist({ envFile, logDir, live });
  return {
    plistPath, envFile, logDir, live, plist,
    prerequisites: [
      `由持有人创建 ${envFile}，文件权限 600，使用 backend/.env.example 中的变量。`,
      '密钥留在本机。安装会配置下一次登录自动启动，当前会话启动另用 start。',
      live ? '实盘安装要求单独授权、主网 v17.5、共享 D1、Acton 1.1.0 和全部 OPS 确认项。' : '默认预演，不传 --execute。预演仍会读取节点和写心跳，请使用隔离库。',
    ],
    steps: [
      `node runner/a9-runner.mjs check${live ? ' --live' : ''}`,
      `检查并写入 ${plistPath}，暂不执行 launchctl bootstrap`,
      `单独核准后启动并检查 http://127.0.0.1:<A9_DAEMON_HEALTH_PORT>/health`,
    ],
  };
}

export async function applyInstall({ plistPath = DEFAULT_PLIST, logDir = DEFAULT_LOG_DIR, envFile = DEFAULT_ENV_FILE, live = false, exec } = {}) {
  const checked = await checkRunner({ envFile, live, exec });
  await mkdir(dirname(plistPath), { recursive: true });
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  await writeFile(plistPath, buildPlist({ envFile, logDir, live }), { mode: 0o600, flag: 'wx' });
  return { ...checked, plistPath, started: false };
}

export async function recoverPlan({ dbPath } = {}) {
  const plan = {
    title: 'Runner 重启/异常后的只读恢复核对',
    steps: [
      '1. 先确认进程与心跳：node runner/a9-runner.mjs status；数据库 runner_heartbeats 最近心跳应 < 120 秒。',
      '2. 对账：node operations/reconcile.mjs --db <本地库> --json；重点看 BROADCASTING/RETRY/NEEDS_REVIEW 与 hot_wallet_payout_debits。',
      '3. 任何 BROADCASTING/ambiguous 记录先按持久化的确定性 queryId 去链上查证，禁止直接重发。',
      '4. 获准后用与安装一致的模式启动。实盘启动另需 --live、--apply 和 A9_RUNNER_APPLY=YES。',
      '5. 观察连续 3 个 tick 无新告警后结束；把处理记录写入值班日志。',
    ],
    snapshot: null,
  };
  if (dbPath) {
    const { openReadOnly } = await import('../operations/lib/db.mjs');
    const db = openReadOnly(resolve(dbPath));
    try {
      const hb = db.prepare('SELECT runner_id, role, last_seen_at FROM runner_heartbeats ORDER BY last_seen_at DESC LIMIT 5').all();
      const stuck = db.prepare("SELECT status, COUNT(*) AS c FROM presale_payouts GROUP BY status").all();
      plan.snapshot = { heartbeats: hb, payoutsByStatus: Object.fromEntries(stuck.map(r => [r.status, Number(r.c)])) };
    } catch (error) {
      plan.snapshot = { error: error.message };
    } finally { db.close(); }
  }
  return plan;
}

async function main(argv) {
  const action = argv[0] || 'status';
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const apply = shouldApply(argv);
  const live = argv.includes('--live');
  if (action === 'check') {
    console.log(JSON.stringify(await checkRunner({ live }), null, 2)); return;
  }
  if (action === 'install') {
    const plan = await installPlan({ live });
    if (!apply) { console.log(JSON.stringify({ applied: false, note: '仅计划。安装需 --apply 和 A9_RUNNER_APPLY=YES', ...plan }, null, 2)); return; }
    console.log(JSON.stringify(await applyInstall({ live }), null, 2)); return;
  }
  if (action === 'status') {
    const checkConfig = argv.includes('--check-config');
    const st = await runnerStatus({ uid: arg('--uid') ?? undefined, checkConfig, live });
    console.log(JSON.stringify(st, null, 2));
    if (checkConfig && st.configCheck?.ok !== true) process.exitCode = 1;
    return;
  }
  if (['start', 'stop', 'restart'].includes(action)) {
    const cmds = launchctlCommands(action);
    if (!apply) { console.log(JSON.stringify({ applied: false, live, commands: cmds }, null, 2)); return; }
    if (action !== 'stop') {
      if (await readFile(DEFAULT_PLIST, 'utf8') !== buildPlist({ live })) {
        throw new Error('Runner plist does not match the requested mode, Node path or checkout');
      }
      await checkRunner({ live });
    }
    const results = cmds.map(c => runCommand(c));
    if (results.some(r => r.status !== 0)) process.exitCode = 1;
    console.log(JSON.stringify({ applied: true, results }, null, 2)); return;
  }
  if (action === 'uninstall') {
    if (!apply) { console.log(JSON.stringify({ applied: false, removeAfterStop: DEFAULT_PLIST }, null, 2)); return; }
    const probe = await runnerStatus();
    if (probe.loaded || probe.probes[0].status !== 113) throw new Error('Stop Runner and verify it is unloaded before uninstall');
    const installed = await readFile(DEFAULT_PLIST, 'utf8');
    if (installed !== buildPlist({ live })) throw new Error('Runner plist differs from the requested install mode or path');
    await unlink(DEFAULT_PLIST);
    console.log(JSON.stringify({ removed: DEFAULT_PLIST })); return;
  }
  if (action === 'recover') { console.log(JSON.stringify(await recoverPlan({ dbPath: arg('--db') }), null, 2)); return; }
  console.error('usage: node runner/a9-runner.mjs <status|check|start|stop|restart|install|uninstall|recover> [--live] [--check-config] [--plan|--apply] [--db file]');
  process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
