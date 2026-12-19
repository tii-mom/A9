// A9 D-15 — 单人运营 Mac 定时任务（launchd）生成/安装/卸载/状态/运行库。
//
// 边界（本库永不执行的）：
// - 不调用 launchctl；只生成 plist 并打印需要业主手动执行的 launchctl 命令。
// - 不执行真实 D1 导出/还原；backup 任务只做本地 SQLite 的 VACUUM INTO 快照。
// - 不发送网络请求；所有网络发送只发生在被调度的既有 CLI 且其自身带 --send 时。
// - 真实安装（--install --confirm）默认写到 $HOME/Library/LaunchAgents；测试必须用 --root <tmp>。
import {
  chmodSync, existsSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, appendFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OPS_ROOT_NAME = 'A9-ops';
export const JOB_NAMES = Object.freeze(['monitor', 'daily-report', 'backup', 'reconcile']);
export const LABEL_PREFIX = 'lat.a9.ops.';
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const PLAN_SCHEMA = 'a9-ops-scheduler-plan/1';
export const STATUS_SCHEMA = 'a9-ops-scheduler-status/1';

export function resolvePaths(root = homedir()) {
  const home = resolve(root);
  const opsRoot = join(home, OPS_ROOT_NAME);
  return {
    root: home,
    opsRoot,
    launchAgentsDir: join(home, 'Library', 'LaunchAgents'),
    logsDir: join(opsRoot, 'logs'),
    stateDir: join(opsRoot, 'state'),
    envFile: join(opsRoot, 'ops.env'),
    envTemplate: join(opsRoot, 'ops.env.example'),
  };
}

export function jobLabel(name) {
  if (!JOB_NAMES.includes(name)) throw new Error(`unknown job: ${name}`);
  return `${LABEL_PREFIX}${name}`;
}

export function plistPathFor(root, name) {
  return join(resolvePaths(root).launchAgentsDir, `${jobLabel(name)}.plist`);
}

export function lockPathFor(root, name) {
  return join(resolvePaths(root).stateDir, `${name}.lock`);
}

export function lastRunPathFor(root, name) {
  return join(resolvePaths(root).stateDir, `${name}.last.json`);
}

export function pausedPathFor(root, name) {
  return join(resolvePaths(root).stateDir, `${name}.paused`);
}

export function logPathFor(root, name) {
  return join(resolvePaths(root).logsDir, `${name}.log`);
}

function utcStamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15); // YYYYMMDD-HHMMSS
}

function xmlEscape(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function shellQuote(value) {
  const s = String(value ?? '');
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function formatCommand(argv) {
  return argv.map(shellQuote).join(' ');
}

export function parseEnvFileText(text = '') {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

export function readOpsEnv(path) {
  try { return parseEnvFileText(readFileSync(path, 'utf8')); } catch { return {}; }
}

export const ENV_EXAMPLE = [
  '# A9 单人运营本机环境文件（仓库外；chmod 600）。不要把 Worker 密钥 / 钱包私钥写在这里。',
  '# 复制为 ops.env 后按实际路径修改；由 ops-scheduler 的 --run-job 读取（不执行 shell）。',
  'A9_LOCAL_DB=/Users/you/A9-ops/data/a9-mainnet.sqlite',
  'A9_CHAIN_STATE=/Users/you/A9-ops/data/chain-state.json',
  'A9_BACKUP_ROOT=/Users/you/A9-ops/backups',
  'A9_MONITOR_STATE=/Users/you/A9-ops/state/monitor-state.json',
  '# 本地告警/日报发送（仅 --send 时使用；可留空则对应任务只会失败退出、不会静默成功）：',
  'A9_ALERT_WEBHOOK_URL=',
  'A9_DAILY_REPORT_WEBHOOK_URL=',
  '# 可选：日报走 Telegram 时使用专用只读 bot token（不要复用 Worker 高权限 token）：',
  'A9_REPORT_BOT_TOKEN=',
  'A9_REPORT_TELEGRAM_CHAT_ID=',
  'A9_OPS_CONFIG=/Users/you/Desktop/A9/operations/config/mainnet.json',
  '',
].join('\n');

function envValue(env, name, fallback = '') {
  const v = env?.[name];
  return v === undefined || v === null || String(v).trim() === '' ? fallback : String(v).trim();
}

function configPathFor(env, repoRoot) {
  return resolve(envValue(env, 'A9_OPS_CONFIG', join(repoRoot, 'operations', 'config', 'mainnet.json')));
}

/**
 * 根据运维环境（ops.env）为任务生成参数；缺失必需变量返回 {missing} 而不是猜默认值。
 * backup 的 `--out` 使用 {{timestamp}} 占位，在运行期替换。
 */
export function buildJobArgs(name, { env = {}, root = homedir(), repoRoot = REPO_ROOT, now = new Date() } = {}) {
  const paths = resolvePaths(root);
  const db = envValue(env, 'A9_LOCAL_DB');
  const backupRoot = envValue(env, 'A9_BACKUP_ROOT');
  const chainState = envValue(env, 'A9_CHAIN_STATE');
  const config = configPathFor(env, repoRoot);
  const missing = [];
  if (!db) missing.push('A9_LOCAL_DB');
  if (name === 'backup' && !backupRoot) missing.push('A9_BACKUP_ROOT');
  if (missing.length) return { missing, args: [], target: null };
  const common = ['--config', config];
  if (name === 'monitor') {
    const args = ['operations/monitor.mjs', ...common, '--db', db];
    if (chainState) args.push('--chain-state', chainState);
    if (backupRoot) args.push('--last-backup', join(backupRoot, 'latest'));
    args.push('--state', envValue(env, 'A9_MONITOR_STATE', join(paths.stateDir, 'monitor-state.json')), '--send');
    return { missing: [], args, target: 'operations/monitor.mjs' };
  }
  if (name === 'daily-report') {
    const args = ['operations/daily-report.mjs', ...common, '--db', db];
    if (chainState) args.push('--chain-state', chainState);
    if (backupRoot) args.push('--last-backup', join(backupRoot, 'latest'));
    const chatId = envValue(env, 'A9_REPORT_TELEGRAM_CHAT_ID');
    if (chatId) args.push('--telegram-chat-id', chatId);
    args.push('--send');
    return { missing: [], args, target: 'operations/daily-report.mjs' };
  }
  if (name === 'backup') {
    return {
      missing: [],
      args: ['operations/backup.mjs', '--db', db, '--out', join(backupRoot, `{{timestamp}}`)],
      target: 'operations/backup.mjs',
    };
  }
  if (name === 'reconcile') {
    return {
      missing: [],
      args: ['operations/reconcile.mjs', '--db', db, '--network', envValue(env, 'A9_OPS_NETWORK', 'mainnet'), '--json'],
      target: 'operations/reconcile.mjs',
    };
  }
  throw new Error(`unknown job: ${name}`);
}

const SCHEDULES = Object.freeze({
  monitor: { kind: 'interval', seconds: 300, human: '每 5 分钟' },
  'daily-report': { kind: 'calendar', hour: 0, minute: 10, human: '每日 00:10（本机时区）' },
  reconcile: { kind: 'calendar', hour: 3, minute: 0, human: '每日 03:00（本机时区）' },
  backup: { kind: 'calendar', hour: 3, minute: 30, human: '每日 03:30（本机时区）' },
});

export function scheduleFor(name) {
  const s = SCHEDULES[name];
  if (!s) throw new Error(`unknown job: ${name}`);
  return s;
}

function jobWarnings(name, env, { root, repoRoot }) {
  const warnings = [];
  const built = buildJobArgs(name, { env, root, repoRoot });
  for (const key of built.missing) warnings.push(`缺少必需环境变量 ${key}（任务会在运行期失败退出并记录 last.json，不会假装成功）`);
  if (name === 'monitor' && !envValue(env, 'A9_ALERT_WEBHOOK_URL')) {
    warnings.push('缺少 A9_ALERT_WEBHOOK_URL：monitor --send 无可用接收端时会退出 1（需配置后再依赖它告警）');
  }
  if (name === 'daily-report' && !envValue(env, 'A9_DAILY_REPORT_WEBHOOK_URL')
      && !(envValue(env, 'A9_REPORT_TELEGRAM_CHAT_ID') && envValue(env, 'A9_REPORT_BOT_TOKEN'))) {
    warnings.push('缺少 A9_DAILY_REPORT_WEBHOOK_URL 或 Telegram 日报配置：daily-report --send 会退出 1');
  }
  if (name === 'backup' && envValue(env, 'A9_LOCAL_DB') && !existsSync(envValue(env, 'A9_LOCAL_DB'))) {
    warnings.push(`A9_LOCAL_DB 指向的文件当前不存在（${envValue(env, 'A9_LOCAL_DB')}）；需先完成授权 D1 导出→本地库流程`);
  }
  if (!envValue(env, 'A9_CHAIN_STATE') && ['monitor', 'daily-report'].includes(name)) {
    warnings.push('未配置 A9_CHAIN_STATE：monitor/日报会跳过链上库存/退款检查（不是错误，但覆盖范围变小）');
  }
  return warnings;
}

export function buildPlan({
  root = homedir(), repoRoot = REPO_ROOT, nodePath = process.execPath, env = {}, now = new Date(),
} = {}) {
  const paths = resolvePaths(root);
  const jobs = JOB_NAMES.map((name) => {
    const built = buildJobArgs(name, { env, root, repoRoot });
    const schedule = scheduleFor(name);
    const plistPath = join(paths.launchAgentsDir, `${jobLabel(name)}.plist`);
    const argv = built.target ? [nodePath, join(repoRoot, 'operations', 'ops-scheduler.mjs'), '--run-job', name, '--root', paths.root] : null;
    const targetArgv = built.target
      ? built.args.map((a) => (a.includes('{{timestamp}}') ? join(envValue(env, 'A9_BACKUP_ROOT', '<A9_BACKUP_ROOT>'), utcStamp(now)) : a))
      : [];
    return {
      name,
      label: jobLabel(name),
      description: {
        monitor: '本地监控：心跳/对账/链快照/准备金/备份新鲜度；有变化时 Webhook 告警',
        'daily-report': '每日中文运营日报；--send 时走 Webhook 或 Telegram',
        backup: '本地 SQLite 一致性快照（VACUUM INTO；不替代真实 D1 导出）',
        reconcile: '本地预售账本对账；异常非零退出',
      }[name],
      schedule,
      plistPath,
      logPath: logPathFor(root, name),
      lockPath: lockPathFor(root, name),
      lastRunPath: lastRunPathFor(root, name),
      pausedPath: pausedPathFor(root, name),
      runnerArgv: argv,
      target: built.target,
      targetArgv,
      commandLine: built.target ? formatCommand([nodePath, join(repoRoot, built.target), ...targetArgv]) : null,
      missing: built.missing,
      warnings: jobWarnings(name, env, { root, repoRoot }),
      requires: name === 'backup' ? ['A9_LOCAL_DB', 'A9_BACKUP_ROOT'] : ['A9_LOCAL_DB'],
    };
  });
  const installCommands = jobs.map((job) => `launchctl bootstrap gui/$(id -u) ${shellQuote(job.plistPath)}`);
  const cronExpressions = Object.freeze({
    monitor: '*/5 * * * *', 'daily-report': '10 0 * * *', reconcile: '0 3 * * *', backup: '30 3 * * *',
  });
  const crontab = jobs.map((job) => ({
    job: job.name,
    expression: cronExpressions[job.name],
    line: `${cronExpressions[job.name]} cd ${shellQuote(repoRoot)} && ${shellQuote(nodePath)} ${shellQuote(join(repoRoot, 'operations', 'ops-scheduler.mjs'))} --run-job ${job.name} --root ${shellQuote(paths.root)}`,
  }));
  return {
    schema: PLAN_SCHEMA,
    generatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    platform: 'darwin',
    mutatesFilesystem: false,
    network: false,
    callsLaunchctl: false,
    root: paths.root,
    opsRoot: paths.opsRoot,
    launchAgentsDir: paths.launchAgentsDir,
    logsDir: paths.logsDir,
    stateDir: paths.stateDir,
    envFile: paths.envFile,
    envTemplate: paths.envTemplate,
    envNames: [...new Set(jobs.flatMap((j) => [j.requires, ...j.missing]).flat())],
    jobs,
    crontab,
    warnings: jobs.flatMap((j) => j.warnings.map((w) => `${j.name}: ${w}`)),
    installSteps: [
      '确认本机已完成“授权 D1 导出 → 导入为本地 SQLite”并更新 A9_CHAIN_STATE（定时任务不自动拉取 D1，本地备份不替代真实 D1 导出）。',
      `准备 ${paths.envFile}（chmod 600，仓库外，仅路径/发送地址；不放 Worker 密钥或钱包私钥），可参考 ${paths.envTemplate}。`,
      '默认只打印计划：node operations/ops-scheduler.mjs --root <home>（不写任何文件）。',
      '经业主授权后安装：node operations/ops-scheduler.mjs --install --confirm（写 LaunchAgents plist；不调用 launchctl）。',
      ...installCommands,
      '手动立即试跑一次（不等待）：launchctl kickstart -k gui/$(id -u)/lat.a9.ops.monitor',
      '查看状态：node operations/ops-scheduler.mjs --status --json（文件/锁/上次结果；不调用 launchctl）。',
    ],
    uninstallSteps: [
      '停止并卸载（建议逐条）：' + JOB_NAMES.map((n) => `launchctl bootout gui/$(id -u) ${shellQuote(plistPathFor(root, n))}`).join(' ; '),
      '删除 plist：node operations/ops-scheduler.mjs --uninstall --confirm（不删除日志/last.json/备份）。',
      '恢复：重新 --install --confirm 后 bootstrap（状态文件与备份保留）。',
    ],
    notes: [
      'launchd 的 RunAtLoad=false、KeepAlive=false；监控用 StartInterval=300，其余用 StartCalendarInterval。',
      'crontab 等价方案见 crontab[]（仍调用 --run-job，从而复用防重锁/日志轮转/last.json；cron 不提供 launchd 的 RunAtLoad/KeepAlive 语义）。',
      '防重叠：--run-job 使用 O_EXCL 锁文件（state/<job>.lock，0600）；已有活锁时本次 tick 直接跳过（退出 0，日志记录 SKIPPED_ALREADY_RUNNING）。',
      '日志轮转：单个日志超过 A9_OPS_LOG_MAX_BYTES（默认 5 MiB）时轮转为 .log.1（保留 1 份），文件 0600、目录 0700。',
      '失败退出码：子进程退出码写入 state/<job>.last.json 并作为 --run-job 的退出码返回（超时映射 124）；launchd 不会因非零退出重试，需看 --status/last.json 或日志。',
      '真实 D1 导出/Time Travel 恢复仍是单独授权的步骤（operations/backup.mjs --remote-plan 只打印命令）。',
    ],
  };
}

export function renderPlist(jobName, { root = homedir(), repoRoot = REPO_ROOT, nodePath = process.execPath } = {}) {
  const paths = resolvePaths(root);
  const schedule = scheduleFor(jobName);
  const label = jobLabel(jobName);
  const argv = [nodePath, join(repoRoot, 'operations', 'ops-scheduler.mjs'), '--run-job', jobName, '--root', paths.root];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...argv.map((a) => `    <string>${xmlEscape(a)}</string>`),
    '  </array>',
    `  <key>WorkingDirectory</key><string>${xmlEscape(repoRoot)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    `    <key>HOME</key><string>${xmlEscape(paths.root)}</string>`,
    `    <key>A9_OPS_ROOT</key><string>${xmlEscape(paths.opsRoot)}</string>`,
    '  </dict>',
    `  <key>StandardOutPath</key><string>${xmlEscape(join(paths.logsDir, `launchd-${jobName}.out.log`))}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(join(paths.logsDir, `launchd-${jobName}.err.log`))}</string>`,
    '  <key>RunAtLoad</key><false/>',
    '  <key>KeepAlive</key><false/>',
    '  <key>ProcessType</key><string>Background</string>',
    '  <key>ThrottleInterval</key><integer>30</integer>',
  ];
  if (schedule.kind === 'interval') {
    lines.push(`  <key>StartInterval</key><integer>${schedule.seconds}</integer>`);
  } else {
    lines.push('  <key>StartCalendarInterval</key>', '  <dict>',
      `    <key>Hour</key><integer>${schedule.hour}</integer>`,
      `    <key>Minute</key><integer>${schedule.minute}</integer>`,
      '  </dict>');
  }
  lines.push('</dict>', '</plist>', '');
  return lines.join('\n');
}

function ensureDir(dir, mode = 0o700) {
  mkdirSync(dir, { recursive: true, mode });
  try { chmodSync(dir, mode); } catch { /* best effort */ }
}

function ensureFile(path, mode = 0o600) {
  if (!existsSync(path)) writeFileSync(path, '', { mode });
  try { chmodSync(path, mode); } catch { /* best effort */ }
}

/** 幂等安装：内容相同则不重写；只写 LaunchAgents plist 与 opsRoot 目录/空日志/env 模板，不调用 launchctl。 */
export function installSchedule({
  root = homedir(), repoRoot = REPO_ROOT, nodePath = process.execPath, env = {}, now = new Date(), jobs = JOB_NAMES,
} = {}) {
  const paths = resolvePaths(root);
  const selected = jobs.filter((j) => JOB_NAMES.includes(j));
  if (!selected.length) throw new Error('no valid jobs selected');
  ensureDir(paths.launchAgentsDir, 0o700);
  ensureDir(paths.opsRoot, 0o700);
  ensureDir(paths.logsDir, 0o700);
  ensureDir(paths.stateDir, 0o700);
  if (!existsSync(paths.envTemplate)) writeFileSync(paths.envTemplate, ENV_EXAMPLE, { mode: 0o600 });
  try { chmodSync(paths.envTemplate, 0o600); } catch { /* best effort */ }
  const installed = [];
  const unchanged = [];
  const failed = [];
  for (const name of selected) {
    const content = renderPlist(name, { root: paths.root, repoRoot, nodePath });
    const plistPath = plistPathFor(paths.root, name);
    try {
      const existing = existsSync(plistPath) ? readFileSync(plistPath, 'utf8') : null;
      if (existing === content) {
        unchanged.push(plistPath);
      } else {
        const tmp = `${plistPath}.tmp-${process.pid}`;
        writeFileSync(tmp, content, { mode: 0o600 });
        renameSync(tmp, plistPath);
        installed.push(plistPath);
      }
      chmodSync(plistPath, 0o600);
      for (const log of [logPathFor(paths.root, name), join(paths.logsDir, `launchd-${name}.out.log`), join(paths.logsDir, `launchd-${name}.err.log`)]) {
        ensureFile(log, 0o600);
      }
    } catch (error) {
      failed.push({ job: name, error: String(error?.message || error) });
    }
  }
  return { ok: failed.length === 0, root: paths.root, opsRoot: paths.opsRoot, launchAgentsDir: paths.launchAgentsDir,
    installed, unchanged, failed, callsLaunchctl: false };
}

export function uninstallSchedule({ root = homedir(), jobs = JOB_NAMES } = {}) {
  const selected = jobs.filter((j) => JOB_NAMES.includes(j));
  if (!selected.length) throw new Error('no valid jobs selected');
  const removed = [];
  const absent = [];
  for (const name of selected) {
    const plistPath = plistPathFor(root, name);
    try { unlinkSync(plistPath); removed.push(plistPath); }
    catch (error) { if (error.code === 'ENOENT') absent.push(plistPath); else throw error; }
  }
  return { ok: true, removed, absent, callsLaunchctl: false };
}

function loopbackPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

export function readLock(root, name, { nowMs = Date.now(), maxAgeMs = DEFAULT_LOCK_MAX_AGE_MS } = {}) {
  const path = lockPathFor(root, name);
  if (!existsSync(path)) return { present: false };
  try {
    const raw = readFileSync(path, 'utf8');
    const info = JSON.parse(raw);
    const alive = loopbackPidAlive(Number(info?.pid));
    const started = Number(info?.startedAt || 0);
    const staleByAge = !Number.isFinite(started) || nowMs - started > maxAgeMs;
    return { present: true, pid: info?.pid ?? null, startedAt: started || null, alive, stale: !alive || staleByAge, path };
  } catch {
    let stale = true;
    try { stale = nowMs - statSync(path).mtimeMs > maxAgeMs; } catch { /* vanished */ }
    return { present: true, pid: null, startedAt: null, alive: false, stale, path };
  }
}

export function readLastRun(root, name) {
  try { return JSON.parse(readFileSync(lastRunPathFor(root, name), 'utf8')); } catch { return null; }
}

export function statusSchedule({ root = homedir(), now = new Date(), jobs = JOB_NAMES } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const nowDate = new Date(nowMs);
  const paths = resolvePaths(root);
  const selected = jobs.filter((j) => JOB_NAMES.includes(j));
  const items = selected.map((name) => {
    const plistPath = plistPathFor(paths.root, name);
    const logPath = logPathFor(paths.root, name);
    let logSize = null;
    try { logSize = statSync(logPath).size; } catch { logSize = null; }
    return {
      name,
      label: jobLabel(name),
      plistInstalled: existsSync(plistPath),
      plistPath,
      paused: existsSync(pausedPathFor(paths.root, name)),
      lock: readLock(paths.root, name, { nowMs }),
      lastRun: readLastRun(paths.root, name),
      log: { path: logPath, exists: logSize !== null, sizeBytes: logSize, rotatedExists: existsSync(`${logPath}.1`) },
    };
  });
  return {
    schema: STATUS_SCHEMA,
    generatedAt: nowDate.toISOString(),
    readOnly: true,
    callsLaunchctl: false,
    root: paths.root,
    opsRoot: paths.opsRoot,
    envFile: paths.envFile,
    envFileExists: existsSync(paths.envFile),
    items,
    installedCount: items.filter((i) => i.plistInstalled).length,
    pausedCount: items.filter((i) => i.paused).length,
    note: '状态基于文件/锁/last.json，不调用 launchctl；真实加载状态用 launchctl print gui/$(id -u)/<label>。',
  };
}

export function pauseSchedule({ root = homedir(), jobs = JOB_NAMES, now = new Date() } = {}) {
  const paths = resolvePaths(root);
  ensureDir(paths.stateDir, 0o700);
  const selected = jobs.filter((j) => JOB_NAMES.includes(j));
  if (!selected.length) throw new Error('no valid jobs selected');
  const written = [];
  for (const name of selected) {
    const path = pausedPathFor(paths.root, name);
    writeFileSync(path, JSON.stringify({ job: name, pausedAt: now.toISOString() }) + '\n', { mode: 0o600 });
    try { chmodSync(path, 0o600); } catch { /* best effort */ }
    written.push(path);
  }
  return { ok: true, paused: written };
}

export function resumeSchedule({ root = homedir(), jobs = JOB_NAMES } = {}) {
  const selected = jobs.filter((j) => JOB_NAMES.includes(j));
  if (!selected.length) throw new Error('no valid jobs selected');
  const removed = [];
  for (const name of selected) {
    try { unlinkSync(pausedPathFor(root, name)); removed.push(name); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { ok: true, resumed: removed };
}

function acquireLock(root, name, nowMs, { maxAgeMs = DEFAULT_LOCK_MAX_AGE_MS } = {}) {
  const path = lockPathFor(root, name);
  ensureDir(dirname(path), 0o700);
  const owner = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: nowMs, owner }) + '\n'); } finally { closeSync(fd); }
      return { acquired: true, path, owner };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const lock = readLock(root, name, { nowMs, maxAgeMs });
      if (lock.present && !lock.stale) return { acquired: false, path, holder: lock };
      try { unlinkSync(path); } catch { /* race: retry */ }
    }
  }
  return { acquired: false, path, holder: readLock(root, name, { nowMs, maxAgeMs }) };
}

function releaseLock(lock) {
  if (!lock?.acquired) return;
  try {
    const info = JSON.parse(readFileSync(lock.path, 'utf8'));
    if (info?.owner === lock.owner) unlinkSync(lock.path);
  } catch { /* already gone/stolen */ }
}

export function rotateLog(logPath, maxBytes = DEFAULT_LOG_MAX_BYTES) {
  ensureDir(dirname(logPath), 0o700);
  try {
    const st = statSync(logPath);
    if (st.size >= maxBytes) {
      try { unlinkSync(`${logPath}.1`); } catch { /* none */ }
      renameSync(logPath, `${logPath}.1`);
    }
  } catch { /* no log yet */ }
  ensureFile(logPath, 0o600);
}

function writeLastRun(root, name, summary) {
  ensureDir(resolvePaths(root).stateDir, 0o700);
  const path = lastRunPathFor(root, name);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { /* best effort */ }
}

function logLine(root, name, text) {
  ensureDir(resolvePaths(root).logsDir, 0o700);
  ensureFile(logPathFor(root, name), 0o600);
  appendFileSync(logPathFor(root, name), `${text}\n`);
  try { chmodSync(logPathFor(root, name), 0o600); } catch { /* best effort */ }
}

function backupTimestamp(date) {
  return utcStamp(date);
}

function updateLatestSymlink(backupRoot, outDir) {
  // 仅当 latest 不存在或已是符号链接时更新；不覆盖真实目录。
  const latest = join(backupRoot, 'latest');
  try {
    const st = lstatSync(latest);
    if (!st.isSymbolicLink()) return { updated: false, reason: 'latest-is-not-a-symlink' };
  } catch (error) { if (error.code !== 'ENOENT') return { updated: false, reason: 'latest-stat-failed' }; }
  const tmp = join(backupRoot, `.latest.tmp-${process.pid}`);
  try {
    try { unlinkSync(tmp); } catch { /* none */ }
    symlinkSync(outDir, tmp, 'dir');
    renameSync(tmp, latest);
    return { updated: true, target: outDir };
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* none */ }
    return { updated: false, reason: String(error?.code || 'symlink-failed') };
  }
}

/**
 * 由 launchd 调用的任务执行器：读取 ops.env → 防重锁 → 日志轮转 → 运行既有 CLI → 写 last.json。
 * 不联网（除被调度的 monitor/daily-report 自身带 --send）；不调用 launchctl。
 */
export function runJob({
  root = homedir(), job, repoRoot = REPO_ROOT, env = process.env, now = new Date(),
  maxLogBytes = DEFAULT_LOG_MAX_BYTES, jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS, lockMaxAgeMs = DEFAULT_LOCK_MAX_AGE_MS,
  spawn = spawnSync, envFile = null,
} = {}) {
  if (!JOB_NAMES.includes(job)) {
    process.stderr.write(`ops-scheduler: unknown --run-job "${job}"\n`);
    return 2;
  }
  const paths = resolvePaths(root);
  const nowDate = now instanceof Date ? now : new Date(now);
  const startedAt = nowDate.toISOString();
  const startedMs = nowDate.getTime();
  if (existsSync(pausedPathFor(paths.root, job))) {
    logLine(paths.root, job, `[${startedAt}] PAUSED — skip ${job}`);
    return 0;
  }
  const lock = acquireLock(paths.root, job, startedMs, { maxAgeMs: lockMaxAgeMs });
  if (!lock.acquired) {
    logLine(paths.root, job, `[${startedAt}] SKIPPED_ALREADY_RUNNING holderPid=${lock.holder?.pid ?? 'unknown'}`);
    writeLastRun(paths.root, job, { job, startedAt, finishedAt: new Date().toISOString(), exitCode: 0, ok: true, skipped: 'ALREADY_RUNNING' });
    return 0;
  }
  try {
    rotateLog(logPathFor(paths.root, job), maxLogBytes);
    const fileEnv = readOpsEnv(envFile || paths.envFile);
    // ops.env 提供默认值；显式进程环境变量优先。
    const merged = { ...fileEnv, ...env };
    const stamp = backupTimestamp(nowDate);
    const built = buildJobArgs(job, { env: merged, root: paths.root, repoRoot, now: nowDate });
    if (built.missing.length || !built.target) {
      const summary = {
        job, startedAt, finishedAt: new Date().toISOString(), exitCode: 2, ok: false,
        error: `MISSING_ENV:${built.missing.join(',')}`,
      };
      logLine(paths.root, job, `[${startedAt}] MISSING_ENV ${built.missing.join(',')}`);
      writeLastRun(paths.root, job, summary);
      return 2;
    }
    const args = built.args.map((a) => a.replaceAll('{{timestamp}}', stamp));
    let backupOutDir = null;
    let backupRoot = null;
    if (job === 'backup') {
      backupOutDir = args[args.indexOf('--out') + 1];
      backupRoot = envValue(merged, 'A9_BACKUP_ROOT');
      // 同一秒重复运行：备份目录必须不存在，追加 -2/-3… 避免覆盖/失败。
      let suffix = 1;
      let candidate = backupOutDir;
      while (existsSync(candidate) && suffix < 50) { suffix += 1; candidate = `${backupOutDir}-${suffix}`; }
      backupOutDir = candidate;
      args[args.indexOf('--out') + 1] = backupOutDir;
      // backup.mjs 用 mkdir(out, {recursive:false}) 保证"绝不覆盖"；父目录由调度器预先创建（0700）。
      ensureDir(backupRoot, 0o700);
    }
    const targetPath = join(repoRoot, built.target);
    logLine(paths.root, job, `[${startedAt}] START ${job}: ${formatCommand([process.execPath, targetPath, ...args])}`);
    const fd = openSync(logPathFor(paths.root, job), 'a', 0o600);
    let result;
    try {
      result = spawn(process.execPath, [targetPath, ...args], {
        cwd: repoRoot,
        env: { ...merged, A9_OPS_ROOT: paths.opsRoot },
        stdio: ['ignore', fd, fd],
        timeout: jobTimeoutMs,
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      result = { status: null, error };
    } finally { closeSync(fd); }
    let exitCode = Number.isInteger(result?.status) ? result.status : (result?.error ? 1 : 124);
    if (result?.signal) exitCode = 124;
    let latest = null;
    if (job === 'backup' && exitCode === 0 && backupOutDir && backupRoot && existsSync(backupOutDir)) {
      latest = updateLatestSymlink(backupRoot, backupOutDir);
    }
    const finishedAt = new Date().toISOString();
    const summary = {
      job, startedAt, finishedAt, exitCode, ok: exitCode === 0,
      ...(result?.signal ? { signal: result.signal } : {}),
      ...(result?.error ? { error: String(result.error.message || result.error) } : {}),
      ...(backupOutDir ? { backupOutDir } : {}),
      ...(latest ? { latest } : {}),
    };
    logLine(paths.root, job, `[${finishedAt}] EXIT ${exitCode} ${job}${latest ? ` latest=${latest.updated}` : ''}`);
    writeLastRun(paths.root, job, summary);
    return exitCode;
  } finally {
    releaseLock(lock);
  }
}

export function listPlistFiles(root = homedir()) {
  try { return readdirSync(resolvePaths(root).launchAgentsDir).filter((f) => f.startsWith(LABEL_PREFIX) && f.endsWith('.plist')).sort(); }
  catch { return []; }
}
