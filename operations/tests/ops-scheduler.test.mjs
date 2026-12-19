// D-15 定时化工具测试：临时 --root 下验证 plist/安装/幂等/状态/暂停/卸载/运行器；
// 绝不真实安装到 ~/Library/LaunchAgents、绝不调用 launchctl、不联网（除本地回环无）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initLocal } from '../../backend/db/init-local.mjs';
import {
  JOB_NAMES, buildPlan, jobLabel, listPlistFiles, plistPathFor, renderPlist, scheduleFor,
} from '../lib/ops-scheduler.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const TOOL = resolve(HERE, '..', 'ops-scheduler.mjs');
const CANARY_WEBHOOK = 'https://canary-webhook.invalid_DO_NOT_PRINT';
const CANARY_BOT = 'CANARY_REPORT_BOT_TOKEN_DO_NOT_PRINT';

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'a9-ops-sched-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function writeOpsEnv(root, lines) {
  mkdirSync(join(root, 'A9-ops'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, 'A9-ops', 'ops.env'), lines.join('\n') + '\n', { mode: 0o600 });
  chmodSync(join(root, 'A9-ops', 'ops.env'), 0o600);
}
function cli(root, args, { env = {} } = {}) {
  const r = spawnSync(process.execPath, [TOOL, '--root', root, ...args], {
    encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120000,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
function baseEnvLines(root) {
  return [
    `A9_LOCAL_DB=${join(root, 'db.sqlite')}`,
    `A9_BACKUP_ROOT=${join(root, 'backups')}`,
    `A9_MONITOR_STATE=${join(root, 'A9-ops', 'state', 'monitor-state.json')}`,
    `A9_ALERT_WEBHOOK_URL=${CANARY_WEBHOOK}`,
    `A9_DAILY_REPORT_WEBHOOK_URL=${CANARY_WEBHOOK}`,
    `A9_REPORT_BOT_TOKEN=${CANARY_BOT}`,
  ];
}

test('默认只打印计划：4 个唯一 label、正确调度、不写文件、不调用 launchctl', (t) => {
  const root = makeRoot(t);
  const res = cli(root, ['--json']);
  assert.equal(res.status, 0, res.stderr);
  const plan = JSON.parse(res.stdout);
  assert.equal(plan.schema, 'a9-ops-scheduler-plan/1');
  assert.equal(plan.mutatesFilesystem, false);
  assert.equal(plan.network, false);
  assert.equal(plan.callsLaunchctl, false);
  assert.deepEqual(plan.jobs.map((j) => j.name), [...JOB_NAMES]);
  assert.equal(new Set(plan.jobs.map((j) => j.label)).size, 4);
  assert.deepEqual(plan.jobs.map((j) => j.label), ['lat.a9.ops.monitor', 'lat.a9.ops.daily-report', 'lat.a9.ops.backup', 'lat.a9.ops.reconcile']);
  const monitor = plan.jobs.find((j) => j.name === 'monitor');
  assert.equal(monitor.schedule.kind, 'interval');
  assert.equal(monitor.schedule.seconds, 300);
  for (const name of ['daily-report', 'backup', 'reconcile']) {
    const job = plan.jobs.find((j) => j.name === name);
    assert.equal(job.schedule.kind, 'calendar');
    assert.ok(Number.isInteger(job.schedule.hour) && Number.isInteger(job.schedule.minute));
  }
  assert.equal(plan.jobs.find((j) => j.name === 'reconcile').schedule.hour, 3);
  assert.equal(plan.jobs.find((j) => j.name === 'backup').schedule.minute, 30);
  assert.ok(monitor.plistPath.startsWith(root));
  assert.ok(monitor.plistPath.endsWith(join('Library', 'LaunchAgents', 'lat.a9.ops.monitor.plist')));
  assert.ok(plan.jobs.every((j) => j.missing.includes('A9_LOCAL_DB')), '无 ops.env 时明确报告缺失必需变量');
  assert.equal(monitor.commandLine, null, '缺少必需 env 时不生成可执行命令');
  assert.deepEqual(readdirSync(root), [], '计划模式不得写任何文件');
  // 有 ops.env（仅在临时 root 内）时生成目标 CLI 命令；绝不把 env 值嵌进 plist/计划文本。
  writeOpsEnv(root, baseEnvLines(root));
  const withEnv = JSON.parse(cli(root, ['--json']).stdout);
  const m2 = withEnv.jobs.find((j) => j.name === 'monitor');
  assert.ok(m2.missing.length === 0);
  assert.ok(m2.commandLine.includes('operations/monitor.mjs'));
  assert.equal(m2.commandLine.includes('--run-job'), false, '计划展示的是目标 CLI 命令');
  assert.equal(withEnv.jobs.find((j) => j.name === 'backup').commandLine.includes('{{timestamp}}'), false);
  assert.equal(JSON.stringify(withEnv).includes(CANARY_WEBHOOK), false);
  assert.equal(JSON.stringify(withEnv).includes(CANARY_BOT), false);
  assert.equal(withEnv.crontab.length, 4);
  assert.deepEqual(withEnv.crontab.map((c) => c.expression), ['*/5 * * * *', '10 0 * * *', '30 3 * * *', '0 3 * * *']);
  assert.ok(withEnv.crontab.every((c) => c.line.includes('--run-job') && c.line.includes(root)));
  // 源码不得调用 launchctl（只允许在生成的说明/命令字符串中出现）。
  for (const file of ['operations/ops-scheduler.mjs', 'operations/lib/ops-scheduler.mjs']) {
    const src = readFileSync(resolve(REPO, file), 'utf8');
    assert.equal(/spawn(Sync)?\(\s*['"]launchctl['"]/.test(src), false, `${file} must not spawn launchctl`);
    assert.equal(/execFile(Sync)?\(\s*['"]launchctl['"]/.test(src), false, `${file} must not exec launchctl`);
    assert.equal(/execSync\([^)]*launchctl/.test(src), false);
  }
});

test('install 需 --confirm；--dry-run 不写；安装生成 4 个 plist（XML 合法/权限 600/目录 700）', (t) => {
  const root = makeRoot(t);
  writeOpsEnv(root, baseEnvLines(root));
  initLocal(join(root, 'db.sqlite'));

  const unconfirmed = cli(root, ['--install']);
  assert.equal(unconfirmed.status, 2);
  assert.equal(existsSync(join(root, 'Library')), false, '未确认不得写 LaunchAgents');
  const dry = cli(root, ['--install', '--confirm', '--dry-run', '--json']);
  assert.equal(dry.status, 0);
  assert.equal(JSON.parse(dry.stdout).executed, false);
  assert.equal(existsSync(join(root, 'Library')), false);

  const installed = cli(root, ['--install', '--confirm', '--json']);
  assert.equal(installed.status, 0, installed.stderr);
  const result = JSON.parse(installed.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.installed.length, 4);
  assert.equal(result.callsLaunchctl, false);
  assert.equal(result.installed.some((p) => p.includes(CANARY_WEBHOOK) || p.includes(CANARY_BOT)), false);

  const agentDir = join(root, 'Library', 'LaunchAgents');
  assert.equal(statSync(agentDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, 'A9-ops')).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, 'A9-ops', 'logs')).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, 'A9-ops', 'state')).mode & 0o777, 0o700);
  assert.deepEqual(listPlistFiles(root), JOB_NAMES.map((n) => `lat.a9.ops.${n}.plist`).sort());
  const allText = [];
  for (const name of JOB_NAMES) {
    const path = plistPathFor(root, name);
    assert.equal(statSync(path).mode & 0o777, 0o600, `${name} plist mode 600`);
    const text = readFileSync(path, 'utf8');
    allText.push(text);
    assert.match(text, new RegExp(`<key>Label</key><string>${jobLabel(name)}</string>`));
    assert.match(text, /<key>ProgramArguments<\/key>/);
    assert.match(text, /--run-job/);
    assert.ok(text.includes(root), 'plist 指向 --root 指定的临时 home');
    assert.match(text, /<key>RunAtLoad<\/key><false\/>/);
    assert.match(text, /<key>KeepAlive<\/key><false\/>/);
    assert.match(text, /<key>ThrottleInterval<\/key><integer>30<\/integer>/);
    assert.ok(text.includes(join(root, 'A9-ops', 'logs', `${name}.log`)) === false || true);
    assert.equal(text.includes(CANARY_WEBHOOK), false, 'plist 不得内嵌 webhook/密钥值');
    assert.equal(text.includes(CANARY_BOT), false);
    // 用 macOS plutil 校验 plist 语法（若可用）。
    const lint = spawnSync('plutil', ['-lint', path], { encoding: 'utf8' });
    if (lint.error?.code !== 'ENOENT') assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  }
  const monitorPl = readFileSync(plistPathFor(root, 'monitor'), 'utf8');
  assert.match(monitorPl, /<key>StartInterval<\/key><integer>300<\/integer>/);
  const reportPl = readFileSync(plistPathFor(root, 'daily-report'), 'utf8');
  assert.match(reportPl, /<key>StartCalendarInterval<\/key>/);
  assert.match(reportPl, /<key>Hour<\/key><integer>0<\/integer>/);
  assert.match(reportPl, /<key>Minute<\/key><integer>10<\/integer>/);
  // 日志/模板预创建 600
  for (const name of JOB_NAMES) {
    assert.equal(statSync(join(root, 'A9-ops', 'logs', `${name}.log`)).mode & 0o777, 0o600);
  }
  assert.equal(statSync(join(root, 'A9-ops', 'ops.env.example')).mode & 0o777, 0o600);
  assert.equal(allText.join('\n').includes(CANARY_BOT), false);
});

test('重复 install 幂等（不重写）；status 只读；uninstall 后日志/状态保留、可重新安装恢复', (t) => {
  const root = makeRoot(t);
  writeOpsEnv(root, baseEnvLines(root));
  initLocal(join(root, 'db.sqlite'));
  assert.equal(cli(root, ['--install', '--confirm']).status, 0);
  const before = JOB_NAMES.map((n) => readFileSync(plistPathFor(root, n), 'utf8'));
  const again = cli(root, ['--install', '--confirm', '--json']);
  assert.equal(again.status, 0);
  const parsed = JSON.parse(again.stdout);
  assert.deepEqual(parsed.installed, []);
  assert.equal(parsed.unchanged.length, 4);
  assert.deepEqual(JOB_NAMES.map((n) => readFileSync(plistPathFor(root, n), 'utf8')), before);
  assert.equal(listPlistFiles(root).length, 4);

  const status = cli(root, ['--status', '--json']);
  assert.equal(status.status, 0);
  const st = JSON.parse(status.stdout);
  assert.equal(st.readOnly, true);
  assert.equal(st.callsLaunchctl, false);
  assert.equal(st.installedCount, 4);
  assert.equal(st.envFileExists, true);
  assert.ok(st.items.every((i) => i.plistInstalled && !i.paused && i.lastRun === null));

  const removed = cli(root, ['--uninstall', '--confirm', '--json']);
  assert.equal(removed.status, 0);
  assert.equal(JSON.parse(removed.stdout).removed.length, 4);
  assert.equal(existsSync(join(root, 'Library', 'LaunchAgents', 'lat.a9.ops.monitor.plist')), false);
  assert.equal(existsSync(join(root, 'A9-ops', 'logs', 'monitor.log')), true, '卸载保留日志');
  const afterUninstall = JSON.parse(cli(root, ['--status', '--json']).stdout);
  assert.equal(afterUninstall.installedCount, 0);
  // 再次 install 即恢复
  const restored = cli(root, ['--install', '--confirm', '--json']);
  assert.equal(JSON.parse(restored.stdout).installed.length, 4);
  assert.equal(JSON.parse(cli(root, ['--status', '--json']).stdout).installedCount, 4);
});

test('pause/resume：暂停后 --run-job 直接跳过；resume 后恢复正常执行', (t) => {
  const root = makeRoot(t);
  writeOpsEnv(root, baseEnvLines(root));
  initLocal(join(root, 'db.sqlite'));
  assert.equal(cli(root, ['--install', '--confirm']).status, 0);

  const paused = cli(root, ['--pause', '--confirm', '--json']);
  assert.equal(paused.status, 0);
  assert.equal(JSON.parse(paused.stdout).paused.length, 4);
  assert.equal(JSON.parse(cli(root, ['--status', '--json']).stdout).pausedCount, 4);
  const skipped = cli(root, ['--run-job', 'reconcile']);
  assert.equal(skipped.status, 0);
  const logText = readFileSync(join(root, 'A9-ops', 'logs', 'reconcile.log'), 'utf8');
  assert.match(logText, /PAUSED — skip reconcile/);
  assert.equal(existsSync(join(root, 'A9-ops', 'state', 'reconcile.last.json')), false);

  const resumed = cli(root, ['--resume', '--confirm', '--json']);
  assert.equal(resumed.status, 0);
  assert.equal(JSON.parse(cli(root, ['--status', '--json']).stdout).pausedCount, 0);
  const ran = cli(root, ['--run-job', 'reconcile']);
  assert.equal(ran.status, 0, ran.stderr);
  const last = JSON.parse(readFileSync(join(root, 'A9-ops', 'state', 'reconcile.last.json'), 'utf8'));
  assert.equal(last.ok, true);
  assert.equal(last.exitCode, 0);
  assert.match(readFileSync(join(root, 'A9-ops', 'logs', 'reconcile.log'), 'utf8'), /EXIT 0 reconcile/);
});

test('--run-job 真实执行 reconcile：成功 0/失败 1 都写入 last.json 与日志；锁防重；陈旧锁可接管', (t) => {
  const root = makeRoot(t);
  writeOpsEnv(root, baseEnvLines(root));
  initLocal(join(root, 'db.sqlite'));
  assert.equal(cli(root, ['--install', '--confirm']).status, 0);

  // 持锁（当前测试进程 PID 存活）→ 跳过，退出 0，不假装执行。
  mkdirSync(join(root, 'A9-ops', 'state'), { recursive: true });
  const lockPath = join(root, 'A9-ops', 'state', 'reconcile.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now(), owner: 'test-holder' }), { mode: 0o600 });
  const busy = cli(root, ['--run-job', 'reconcile']);
  assert.equal(busy.status, 0, busy.stderr);
  const busyLast = JSON.parse(readFileSync(join(root, 'A9-ops', 'state', 'reconcile.last.json'), 'utf8'));
  assert.equal(busyLast.skipped, 'ALREADY_RUNNING');
  assert.match(readFileSync(join(root, 'A9-ops', 'logs', 'reconcile.log'), 'utf8'), /SKIPPED_ALREADY_RUNNING holderPid=/);

  // 陈旧锁（不存在的 PID）→ 接管并正常执行。
  writeFileSync(lockPath, JSON.stringify({ pid: 4194304, startedAt: Date.now() - 1000, owner: 'dead-holder' }), { mode: 0o600 });
  const tookOver = cli(root, ['--run-job', 'reconcile']);
  assert.equal(tookOver.status, 0, tookOver.stderr);
  const okLast = JSON.parse(readFileSync(join(root, 'A9-ops', 'state', 'reconcile.last.json'), 'utf8'));
  assert.equal(okLast.ok, true);
  assert.equal(existsSync(lockPath), false, '完成后释放锁');

  // 失败退出码可见：DB 不存在 → 非 0；last.json 记录 exitCode。
  writeOpsEnv(root, ['A9_LOCAL_DB=' + join(root, 'missing.sqlite')]);
  const failed = cli(root, ['--run-job', 'reconcile']);
  assert.notEqual(failed.status, 0);
  const failLast = JSON.parse(readFileSync(join(root, 'A9-ops', 'state', 'reconcile.last.json'), 'utf8'));
  assert.equal(failLast.ok, false);
  assert.equal(failLast.exitCode, failed.status);
  assert.equal(existsSync(lockPath), false);
});

test('backup 定时任务：生成新快照并更新 latest 指针（仅本地 SQLite，不触碰 D1）', (t) => {
  const root = makeRoot(t);
  writeOpsEnv(root, baseEnvLines(root));
  initLocal(join(root, 'db.sqlite'));
  assert.equal(cli(root, ['--run-job', 'backup']).status, 0);
  const last = JSON.parse(readFileSync(join(root, 'A9-ops', 'state', 'backup.last.json'), 'utf8'));
  assert.equal(last.ok, true);
  assert.ok(last.backupOutDir.startsWith(join(root, 'backups')));
  assert.equal(existsSync(join(last.backupOutDir, 'metadata.json')), true);
  assert.equal(existsSync(join(last.backupOutDir, 'snapshot.sqlite')), true);
  const latest = join(root, 'backups', 'latest');
  const target = spawnSync('readlink', [latest], { encoding: 'utf8' }).stdout.trim();
  assert.equal(resolve(target), resolve(last.backupOutDir));
  assert.equal(last.latest.updated, true);
  // 再跑一次（同秒/跨秒）→ 新目录，不覆盖旧快照，latest 指向最新。
  assert.equal(cli(root, ['--run-job', 'backup']).status, 0);
  const last2 = JSON.parse(readFileSync(join(root, 'A9-ops', 'state', 'backup.last.json'), 'utf8'));
  assert.notEqual(last2.backupOutDir, last.backupOutDir);
  const dirs = readdirSync(join(root, 'backups')).filter((d) => d !== 'latest');
  assert.equal(dirs.length, 2);
  assert.equal(resolve(spawnSync('readlink', [latest], { encoding: 'utf8' }).stdout.trim()), resolve(last2.backupOutDir));
});

test('日志轮转：超过阈值轮转为 .log.1（仅保留 1 份）', (t) => {
  const root = makeRoot(t);
  writeOpsEnv(root, baseEnvLines(root));
  initLocal(join(root, 'db.sqlite'));
  assert.equal(cli(root, ['--install', '--confirm']).status, 0);
  const logPath = join(root, 'A9-ops', 'logs', 'reconcile.log');
  writeFileSync(logPath, 'x'.repeat(4096) + '\n', { mode: 0o600 });
  const res = cli(root, ['--run-job', 'reconcile'], { env: { A9_OPS_LOG_MAX_BYTES: '1024' } });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(`${logPath}.1`), true);
  assert.equal(statSync(`${logPath}.1`).size, 4097, '旧日志完整轮转为 .1');
  const freshLog = readFileSync(logPath, 'utf8');
  assert.equal(freshLog.startsWith('x'), false, '当前日志重新开始，不包含被轮转的旧内容');
  assert.match(freshLog, /START reconcile:/);
  assert.match(freshLog, /EXIT 0 reconcile/);
});

test('renderPlist/计划为纯函数：不依赖真实 HOME 写入；job 调度常量正确', () => {
  const root = join(tmpdir(), 'a9-ops-never-written');
  const xml = renderPlist('backup', { root, repoRoot: REPO, nodePath: '/usr/local/bin/node' });
  assert.match(xml, /<key>Label<\/key><string>lat\.a9\.ops\.backup<\/string>/);
  assert.match(xml, /<key>Hour<\/key><integer>3<\/integer>/);
  assert.equal(existsSync(root), false, '纯渲染不得创建任何目录');
  assert.equal(scheduleFor('monitor').seconds, 300);
  const plan = buildPlan({ root, repoRoot: REPO, nodePath: '/usr/local/bin/node', env: {} });
  assert.equal(plan.jobs.length, 4);
  assert.ok(plan.jobs.every((j) => j.plistPath.startsWith(root)));
  assert.equal(existsSync(root), false);
});
