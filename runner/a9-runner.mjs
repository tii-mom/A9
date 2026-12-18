#!/usr/bin/env node
// A9 Mac 常驻 Runner 管理工具：安装/启动/停止/自检/恢复预案。
// 默认只打印计划（--plan），任何 launchctl 调用都必须显式 --apply 且 A9_RUNNER_APPLY=YES。
// 真实私钥永不进入本仓库；签名由 backend/src/payout-daemon.mjs 在受控环境变量/本地文件中使用。
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, chmod, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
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

export function buildPlist({ nodePath = process.execPath, daemonEntry = DAEMON_ENTRY, repoDir = RUNNER_DIR, envFile = DEFAULT_ENV_FILE, logDir = DEFAULT_LOG_DIR } = {}) {
  const args = [daemonEntry];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>set -a; [ -f "${xmlEscape(envFile)}" ] &amp;&amp; source "${xmlEscape(envFile)}"; set +a; cd "${xmlEscape(repoDir)}" &amp;&amp; exec "${xmlEscape(nodePath)}" ${args.map(a => `"${xmlEscape(a)}"`).join(' ')}</string>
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
    case 'start': return [
      ['launchctl', ['bootstrap', domain, plist]],
      ['launchctl', ['kickstart', '-k', `${domain}/${LABEL}`]],
    ];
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
  return { cmd, args, status: res.status ?? (res.error ? 1 : 0), stdout: res.stdout || '', stderr: res.stderr || res.error?.message || '' };
}

export function shouldApply(argv) {
  return argv.includes('--apply') && process.env.A9_RUNNER_APPLY === 'YES';
}

export async function runnerStatus({ exec = spawnSync, uid } = {}) {
  const results = launchctlCommands('status', { uid }).map(c => runCommand(c, { exec }));
  const loaded = results.some(r => r.status === 0);
  return { loaded, probes: results.map(r => ({ cmd: r.cmd, args: r.args, status: r.status, firstLine: (r.stdout || r.stderr).split('\n')[0] })) };
}

export async function installPlan({ plistPath = DEFAULT_PLIST, envFile = DEFAULT_ENV_FILE, logDir = DEFAULT_LOG_DIR } = {}) {
  const plist = buildPlist({ envFile, logDir });
  return {
    plistPath, envFile, logDir, plist,
    prerequisites: [
      `环境文件 ${envFile} 由持有人手工创建，权限 600，包含 A9_PRESALE_* / D1 / TonCenter / 钱包签名所需变量；本工具不会写入任何密钥。`,
      '不得把私钥、助记词或 API Token 写入仓库或 plist；plist 只引用环境文件路径。',
      '首次实盘执行需在环境文件设置 OPS_EXECUTE=1 / OPS_CONFIRM=YES（主网另需 OPS_CONFIRM_MAINNET=YES）并由持有人在批准窗口内人工启动。',
    ],
    steps: [
      `mkdir -p "${dirname(plistPath)}" "${logDir}" && chmod 700 "${logDir}"`,
      `写入 plist 到 ${plistPath}（内容见 plan.plist）`,
      `launchctl bootstrap gui/$UID "${plistPath}"`,
      `launchctl kickstart -k gui/$UID/${LABEL}`,
      `curl -fsS http://127.0.0.1:${process.env.A9_RUNNER_HEALTH_PORT || '<healthPort>'}/health`,
    ],
  };
}

export async function applyInstall({ plistPath = DEFAULT_PLIST, logDir = DEFAULT_LOG_DIR, envFile = DEFAULT_ENV_FILE } = {}) {
  await mkdir(dirname(plistPath), { recursive: true });
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  const plist = buildPlist({ envFile, logDir });
  await writeFile(plistPath, plist, { mode: 0o644 });
  try { await access(envFile, fsConstants.R_OK); } catch {
    return { ok: false, error: 'ENV_FILE_MISSING', envFile, plistPath, note: 'plist 已写入，但环境文件缺失：请先由持有人创建并 chmod 600 后再 bootstrap' };
  }
  const results = launchctlCommands('start', { plist: plistPath }).map(c => runCommand(c));
  return { ok: results.every(r => r.status === 0), plistPath, results };
}

export async function recoverPlan({ dbPath } = {}) {
  const plan = {
    title: 'Runner 重启/异常后的只读恢复核对',
    steps: [
      '1. 先确认进程与心跳：node runner/a9-runner.mjs status；数据库 runner_heartbeats 最近心跳应 < 120 秒。',
      '2. 对账：node operations/reconcile.mjs --db <本地库> --json；重点看 BROADCASTING/RETRY/NEEDS_REVIEW 与 hot_wallet_payout_debits。',
      '3. 任何 BROADCASTING/ambiguous 记录先按持久化的确定性 queryId 去链上查证，禁止直接重发。',
      '4. 确认后启动：node runner/a9-runner.mjs start --apply（需 A9_RUNNER_APPLY=YES）；PayoutDaemon 会按租约、到期禁写与先落状态后广播继续。',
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
  if (action === 'install') {
    const plan = await installPlan();
    if (!apply) { console.log(JSON.stringify({ applied: false, note: '仅计划；加 --apply 且 A9_RUNNER_APPLY=YES 才写入 plist 并 bootstrap', ...plan }, null, 2)); return; }
    console.log(JSON.stringify(await applyInstall(), null, 2)); return;
  }
  if (action === 'status') {
    const st = await runnerStatus({ uid: arg('--uid') });
    console.log(JSON.stringify(st, null, 2)); return;
  }
  if (['start', 'stop', 'restart'].includes(action)) {
    const cmds = launchctlCommands(action === 'restart' ? 'restart' : action, { uid: arg('--uid') });
    if (!apply) { console.log(JSON.stringify({ applied: false, note: '仅计划；加 --apply 且 A9_RUNNER_APPLY=YES 才执行 launchctl', commands: cmds }, null, 2)); return; }
    console.log(JSON.stringify({ applied: true, results: cmds.map(c => runCommand(c)) }, null, 2)); return;
  }
  if (action === 'uninstall') {
    if (!apply) { console.log(JSON.stringify({ applied: false, commands: [['launchctl', ['bootout', `gui/${process.getuid?.() ?? 501}/${LABEL}`]]] }, null, 2)); return; }
    console.log(JSON.stringify(runCommand(['launchctl', ['bootout', `gui/${process.getuid?.() ?? 501}/${LABEL}`]]), null, 2)); return;
  }
  if (action === 'recover') { console.log(JSON.stringify(await recoverPlan({ dbPath: arg('--db') }), null, 2)); return; }
  console.error('usage: node runner/a9-runner.mjs <status|start|stop|restart|install|uninstall|recover> [--plan|--apply] [--db file]');
  process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
