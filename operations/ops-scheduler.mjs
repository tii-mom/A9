#!/usr/bin/env node
// A9 D-15 — 单人运营 Mac 定时任务 CLI（默认只打印计划；--install --confirm 才会写 plist）。
//
// 不会调用 launchctl（只打印需要业主手动执行的 bootstrap/bootout/kickstart 命令）。
// 不会执行真实 D1 导出/还原；backup 任务只做本地 SQLite 快照（不替代真实 D1 导出授权）。
// 不发起任何网络请求；monitor/daily-report 的 --send 只在其自身运行时发生。
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_JOB_TIMEOUT_MS, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOCK_MAX_AGE_MS, ENV_EXAMPLE, JOB_NAMES, PLAN_SCHEMA,
  REPO_ROOT, buildPlan, formatCommand, installSchedule, pauseSchedule, readOpsEnv, readLastRun, renderPlist,
  resumeSchedule, runJob, statusSchedule, uninstallSchedule,
} from './lib/ops-scheduler.mjs';

export const HELP = [
  'A9 运营定时任务（D-15，macOS launchd）— 默认只打印计划，不写文件、不调用 launchctl',
  '',
  'Usage: node operations/ops-scheduler.mjs [options]',
  '',
  '  （无动作参数）            打印计划：jobs / plist 位置 / 调度 / 目标命令 / 安装与恢复步骤',
  '  --json                   以 JSON 输出计划/状态/安装结果',
  '  --install --confirm      写入 <root>/Library/LaunchAgents/lat.a9.ops.*.plist（默认 root=$HOME；测试用 --root <tmp>）',
  '  --uninstall --confirm    删除这些 plist（保留日志/last.json/备份；不调用 launchctl bootout）',
  '  --status                 只读状态：plist 是否安装、暂停标记、锁、上次运行结果、日志大小',
  '  --pause --confirm        写入暂停标记；之后每个 tick 的 --run-job 直接跳过（不改 launchd）',
  '  --resume --confirm       移除暂停标记，恢复调度',
  '  --dry-run                与 --install/--uninstall/--pause/--resume 合用：只打印将发生的变化',
  '  --root <dir>             重定向 home（默认 $HOME）；测试必须指向临时目录，绝不真实安装',
  '  --job <name>             仅针对一个任务：monitor | daily-report | backup | reconcile',
  '  --repo <dir>             仓库根（默认本文件所在仓库）',
  '  --node <path>            运行任务所用 node 绝对路径（默认当前 process.execPath）',
  '  --env-file <path>        运维环境文件（默认 <root>/A9-ops/ops.env）；只读名称/提示，不打印值',
  '  --run-job <name>         （内部）由 plist 调用：读取 ops.env → 防重锁 → 日志轮转 → 运行既有 CLI → 写 last.json',
  '  --help                   显示本帮助',
  '',
  '安全提示：真实安装属生产变更，需业主授权并手动执行 launchctl 命令；本轮未真实安装、未加载。',
  '任务：monitor 每 5 分钟；daily-report 每日 00:10；reconcile 每日 03:00；backup 本地 SQLite 每日 03:30。',
  '本地备份不替代真实 D1 导出；真实导出/Time Travel/还原仍需单独授权。',
].join('\n');

function parse(argv) {
  const valueFlags = new Set(['root', 'repo', 'node', 'env-file', 'job', 'run-job']);
  const flags = new Map();
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? '');
    if (!a.startsWith('--')) { positionals.push(a); continue; }
    const body = a.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) { flags.set(body.slice(0, eq), body.slice(eq + 1)); continue; }
    if (valueFlags.has(body)) {
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) throw new Error(`MISSING_VALUE:${body}`);
      flags.set(body, String(argv[++i]));
    } else flags.set(body, true);
  }
  return { flags, positionals };
}

function resolveJobs(flags) {
  if (!flags.has('job')) return [...JOB_NAMES];
  const name = String(flags.get('job'));
  if (!JOB_NAMES.includes(name)) throw new Error(`UNKNOWN_JOB:${name}`);
  return [name];
}

function formatPlanHuman(plan) {
  const lines = [];
  lines.push('A9 单人运营定时任务计划（只打印；未写文件、未调用 launchctl、未联网）');
  lines.push(`root=${plan.root}`);
  lines.push(`opsRoot=${plan.opsRoot}`);
  lines.push(`envFile=${plan.envFile}${plan.envFileExists === false ? '（尚未创建；可参考 envTemplate）' : ''}`);
  lines.push('');
  for (const job of plan.jobs) {
    lines.push(`[${job.name}] ${job.label} — ${job.description}`);
    lines.push(`  调度: ${job.schedule.human}`);
    lines.push(`  plist: ${job.plistPath}`);
    lines.push(`  执行: ${job.commandLine || '（缺少必需 env，无法生成实际命令）'}`);
    if (job.missing.length) lines.push(`  缺少必需 env: ${job.missing.join(', ')}`);
    for (const w of job.warnings) lines.push(`  警告: ${w}`);
  }
  if (plan.warnings.length) {
    lines.push('');
    lines.push('[警告]');
    for (const w of plan.warnings) lines.push(`  - ${w}`);
  }
  lines.push('');
  lines.push('[安装步骤（需业主授权；本工具不会执行 launchctl）]');
  for (const s of plan.installSteps) lines.push(`  - ${s}`);
  lines.push('');
  lines.push('[卸载/恢复]');
  for (const s of plan.uninstallSteps) lines.push(`  - ${s}`);
  lines.push('');
  lines.push('[crontab 等价方案（仅文本，不安装；仍经 --run-job 复用防重锁/日志轮转/last.json）]');
  for (const c of plan.crontab) lines.push(`  ${c.line}`);
  lines.push('');
  lines.push('[说明]');
  for (const s of plan.notes) lines.push(`  - ${s}`);
  return lines.join('\n');
}

function formatStatusHuman(status) {
  const lines = [];
  lines.push(`A9 运营定时任务状态（文件/锁/last.json；未调用 launchctl） root=${status.root}`);
  lines.push(`envFile=${status.envFile} exists=${status.envFileExists} installed=${status.installedCount}/${status.items.length} paused=${status.pausedCount}`);
  for (const item of status.items) {
    lines.push(`[${item.name}] plistInstalled=${item.plistInstalled} paused=${item.paused} logBytes=${item.log.sizeBytes ?? 'none'} rotated=${item.log.rotatedExists}`);
    lines.push(`  lock: ${item.lock.present ? `pid=${item.lock.pid} alive=${item.lock.alive} stale=${item.lock.stale}` : 'none'}`);
    if (item.lastRun) {
      lines.push(`  lastRun: ok=${item.lastRun.ok} exitCode=${item.lastRun.exitCode} startedAt=${item.lastRun.startedAt} finishedAt=${item.lastRun.finishedAt}${item.lastRun.skipped ? ` skipped=${item.lastRun.skipped}` : ''}${item.lastRun.error ? ` error=${item.lastRun.error}` : ''}`);
    } else lines.push('  lastRun: none');
  }
  lines.push(`提示: ${status.note}`);
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr) {
  let parsed;
  try { parsed = parse(argv); } catch (error) { stderr.write(`ops-scheduler: ${error.message}\n`); return 2; }
  const { flags, positionals } = parsed;
  if (flags.has('help') || positionals.includes('help') || positionals.includes('--help')) { stdout.write(HELP + '\n'); return 0; }
  if (positionals.length) { stderr.write(`ops-scheduler: unexpected argument "${positionals[0]}" (use --help)\n`); return 2; }
  const root = resolve(String(flags.get('root') || homedir()));
  const repoRoot = resolve(String(flags.get('repo') || REPO_ROOT));
  const nodePath = resolve(String(flags.get('node') || process.execPath));
  const json = flags.has('json');
  const dryRun = flags.has('dry-run');
  const confirmed = flags.has('confirm');
  const opsRoot = resolve(root, 'A9-ops');
  const envFile = resolve(String(flags.get('env-file') || resolve(opsRoot, 'ops.env')));
  const fileEnv = readOpsEnv(envFile);
  const mergedEnv = { ...fileEnv, ...env };

  // 内部执行模式：由 launchd plist 调用；不要求 --confirm，不打印计划。
  if (flags.has('run-job')) {
    const job = String(flags.get('run-job'));
    if (!JOB_NAMES.includes(job)) { stderr.write(`ops-scheduler: unknown --run-job "${job}"\n`); return 2; }
    const maxLogBytes = Number(env.A9_OPS_LOG_MAX_BYTES || DEFAULT_LOG_MAX_BYTES);
    const jobTimeoutMs = Number(env.A9_OPS_JOB_TIMEOUT_MS || DEFAULT_JOB_TIMEOUT_MS);
    const lockMaxAgeMs = Number(env.A9_OPS_LOCK_MAX_AGE_MS || DEFAULT_LOCK_MAX_AGE_MS);
    return runJob({
      root, job, repoRoot, env, envFile,
      maxLogBytes: Number.isFinite(maxLogBytes) && maxLogBytes >= 1024 ? maxLogBytes : DEFAULT_LOG_MAX_BYTES,
      jobTimeoutMs: Number.isFinite(jobTimeoutMs) && jobTimeoutMs >= 1000 ? jobTimeoutMs : DEFAULT_JOB_TIMEOUT_MS,
      lockMaxAgeMs: Number.isFinite(lockMaxAgeMs) && lockMaxAgeMs >= 1000 ? lockMaxAgeMs : DEFAULT_LOCK_MAX_AGE_MS,
    });
  }

  let jobs;
  try { jobs = resolveJobs(flags); } catch (error) { stderr.write(`ops-scheduler: ${error.message}\n`); return 2; }

  const planInput = { root, repoRoot, nodePath, env: mergedEnv };
  const plan = buildPlan(planInput);
  // envFileExists 只用于展示，不读取/打印值。
  plan.envFile = envFile;
  plan.envFileExists = existsSync(envFile);

  if (flags.has('status')) {
    const status = statusSchedule({ root, jobs, now: new Date() });
    status.envFile = envFile;
    if (json) stdout.write(JSON.stringify(status, null, 2) + '\n');
    else stdout.write(formatStatusHuman(status) + '\n');
    return 0;
  }

  const mutation = flags.has('install') ? 'install'
    : flags.has('uninstall') ? 'uninstall'
      : flags.has('pause') ? 'pause'
        : flags.has('resume') ? 'resume' : null;
  if (!mutation) {
    if (json) stdout.write(JSON.stringify(plan, null, 2) + '\n');
    else stdout.write(formatPlanHuman(plan) + '\n');
    return 0;
  }
  const needsConfirm = ['install', 'uninstall', 'pause', 'resume'].includes(mutation);
  if ((dryRun || !confirmed)) {
    const would = {
      action: mutation, dryRun, confirmed, executed: false,
      reason: dryRun ? 'dry-run' : 'confirmation-required',
      jobs,
      mutations: mutation === 'install'
        ? jobs.map((j) => ({ type: 'write-plist', path: plan.jobs.find((p) => p.name === j).plistPath }))
        : mutation === 'uninstall'
          ? jobs.map((j) => ({ type: 'remove-plist', path: plan.jobs.find((p) => p.name === j).plistPath }))
          : jobs.map((j) => ({ type: mutation === 'pause' ? 'write-paused-marker' : 'remove-paused-marker', job: j })),
    };
    if (json) stdout.write(JSON.stringify(would, null, 2) + '\n');
    else {
      stdout.write(`[未执行] ${mutation} 计划（${dryRun ? 'dry-run' : '需要 --confirm'}）\n`);
      for (const m of would.mutations) stdout.write(`  - ${JSON.stringify(m)}\n`);
      if (!dryRun && needsConfirm) stdout.write('确认后加 --confirm；--confirm 不清除 --dry-run。\n');
    }
    return dryRun ? 0 : 2;
  }
  try {
    if (mutation === 'install') {
      const result = installSchedule({ root, repoRoot, nodePath, env: mergedEnv, jobs });
      if (json) stdout.write(JSON.stringify({ ...result, dryRun: false, plan: undefined }, null, 2) + '\n');
      else {
        stdout.write(`已写入 LaunchAgents plist（未调用 launchctl；需业主手动 bootstrap）：\n`);
        for (const p of result.installed) stdout.write(`  + ${p}\n`);
        for (const p of result.unchanged) stdout.write(`  = ${p}（已是最新，未重写）\n`);
        for (const f of result.failed) stdout.write(`  ! ${f.job}: ${f.error}\n`);
        stdout.write('\n下一步（手动、需授权）：\n');
        for (const p of jobs) stdout.write(`  launchctl bootstrap gui/$(id -u) ${plan.jobs.find((j) => j.name === p).plistPath}\n`);
      }
      return result.ok ? 0 : 1;
    }
    if (mutation === 'uninstall') {
      const result = uninstallSchedule({ root, jobs });
      if (json) stdout.write(JSON.stringify(result, null, 2) + '\n');
      else {
        stdout.write('已删除 plist（未调用 launchctl bootout；日志/last.json/备份保留）：\n');
        for (const p of result.removed) stdout.write(`  - ${p}\n`);
        for (const p of result.absent) stdout.write(`  = ${p}（本就不存在）\n`);
        stdout.write('真实停止加载请手动执行：launchctl bootout gui/$(id -u) <plist>\n');
      }
      return 0;
    }
    if (mutation === 'pause') {
      const result = pauseSchedule({ root, jobs, now: new Date() });
      if (json) stdout.write(JSON.stringify(result, null, 2) + '\n');
      else stdout.write(`已写入暂停标记（之后 tick 直接跳过；恢复用 --resume --confirm）：\n${result.paused.map((p) => `  ${p}`).join('\n')}\n`);
      return 0;
    }
    const result = resumeSchedule({ root, jobs });
    if (json) stdout.write(JSON.stringify(result, null, 2) + '\n');
    else stdout.write(`已恢复（移除暂停标记）: ${result.resumed.join(', ') || '（无标记）'}\n`);
    return 0;
  } catch (error) {
    stderr.write(`ops-scheduler: ${error?.message || error}\n`);
    return 1;
  }
}

const invokedDirectly = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  try { process.exitCode = main(process.argv.slice(2), process.env); }
  catch (error) { process.stderr.write(`ops-scheduler: ${error?.message || 'unexpected error'}\n`); process.exitCode = 1; }
}
