#!/usr/bin/env node
/**
 * 隔离候选环境配置防漂移校验脚本（零外部依赖）。
 * 校验项：TOML 语法/重复键/错误类型、目标环境名、测试网与独立 Bot、
 * 测试网时序、三个指定地址（JettonMaster / RoundController / TeamWallet）、
 * 七项业务开关全部关闭、白名单为空、以及 [env.production] 段与基线零漂移。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPECTED_CANDIDATE = Object.freeze({
  workerName: 'a9-v17-testnet-candidate',
  databaseName: 'a9mini-v17-candidate',
  databaseId: 'a408ed6c-01b7-4786-9019-7dd64f49c242',
  allowedCrons: [],
  vars: Object.freeze({
    A9_ENVIRONMENT: 'candidate',
    A9_PROTOCOL_VERSION: 'v17',
    A9_NETWORK: 'testnet',
    A9_STAKE_SECONDS: '120',
    A9_EARLY_WINDOW_SECONDS: '30',
    A9_OBS_SECONDS: '60',
    A9_ABORT_TIMEOUT_SECONDS: '120',
    A9_VESTING_SECONDS: '600',
    A9_PRESALE_OPEN: '0',
    A9_CHEST_OPEN_ENABLED: '0',
    A9_BROADCAST_ENABLED: '0',
    A9_CARD_MARKET_ENABLED: '0',
    A9_CARD_FUSE_ENABLED: '0',
    A9_CARD_OFFICIAL_CAP_ENABLED: '0',
    A9_CARD_STAKE_ENABLED: '0',
    A9_REQUIRE_RUNNER_HEARTBEAT: '1',
    A9_REQUIRE_LATEST_MIGRATION: '1',
    A9_PILOT_MODE: 'allowlist',
    A9_PILOT_ALLOWLIST_WALLETS: '',
    A9_TG_BOT_HANDLE: 'A9_TestnetBot',
    A9_PUBLIC_ORIGIN: 'https://a9-v17-testnet-candidate.pages.dev',
    A9_API_ORIGIN: 'https://a9-v17-testnet-candidate.pages.dev',
    A9_TON_PROOF_DOMAINS: 'a9-v17-testnet-candidate.pages.dev',
    A9_ALLOWED_ORIGINS: 'https://a9-v17-testnet-candidate.pages.dev',
    A9_JETTON_MASTER_ADDRESS: 'kQAaIzJIm5SDksAPh3GtGV7WnGRxGXfZUUjxLD17SVeTgNNw',
    A9_ROUND_CONTROLLER_ADDRESS: 'kQBUhcSGhT-VNrkQP8DlmDWbdDt2YM6RpFdR0uONtBgqMCTk',
    A9_TEAM_WALLET_ADDRESS: 'kQB0IgvjnXY0wmuwwy_XVrCvxZenxENQTT3minXY0dGM3Gvr',
  }),
});

/** 严格极简 TOML 解析器：支持节、数组节、字符串/数字/布尔/数组值，显式检测重复键。 */
export function parseStrictWranglerToml(text) {
  const sections = new Map();
  const arraySections = new Map();
  const duplicateKeys = [];
  const syntaxErrors = [];
  let currentMap = new Map();
  let currentPath = '__root__';
  sections.set(currentPath, currentMap);

  const lines = String(text || '').split(/\r?\n/);
  let inMultilineArray = null;

  function parseScalar(raw, lineNo) {
    const s = raw.trim();
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      return { type: 'string', value: JSON.parse(s) };
    }
    if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
      return { type: 'string', value: s.slice(1, -1) };
    }
    if (s === 'true' || s === 'false') {
      return { type: 'boolean', value: s === 'true' };
    }
    if (/^-?\d+(?:\.\d+)?$/.test(s)) {
      return { type: 'number', value: Number(s) };
    }
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return { type: 'array', value: [] };
      // Split top-level commas outside quotes/braces
      const items = [];
      let buf = '';
      let q = null;
      let depth = 0;
      for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (q) {
          buf += ch;
          if (ch === q && inner[i - 1] !== '\\') q = null;
          continue;
        }
        if (ch === '"' || ch === "'") { q = ch; buf += ch; continue; }
        if (ch === '{' || ch === '[') { depth += 1; buf += ch; continue; }
        if (ch === '}' || ch === ']') { depth -= 1; buf += ch; continue; }
        if (ch === ',' && depth === 0) {
          if (buf.trim()) items.push(parseScalar(buf.trim(), lineNo));
          buf = '';
          continue;
        }
        buf += ch;
      }
      if (buf.trim()) items.push(parseScalar(buf.trim(), lineNo));
      return { type: 'array', value: items };
    }
    if (s.startsWith('{') && s.endsWith('}')) {
      return { type: 'inline_table', value: s };
    }
    syntaxErrors.push(`line ${lineNo}: unsupported TOML value ${s}`);
    return { type: 'invalid', value: s };
  }

  function stripComment(line) {
    let q = null;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (q) {
        if (ch === q && line[i - 1] !== '\\') q = null;
        continue;
      }
      if (ch === '"' || ch === "'") { q = ch; continue; }
      if (ch === '#') return line.slice(0, i);
    }
    return line;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const cleaned = stripComment(lines[i]).trim();
    if (!cleaned) continue;

    if (inMultilineArray) {
      inMultilineArray.buf += ' ' + cleaned;
      if (cleaned.includes(']')) {
        const parsed = parseScalar(inMultilineArray.buf, inMultilineArray.lineNo);
        inMultilineArray.targetMap.set(inMultilineArray.key, parsed);
        inMultilineArray = null;
      }
      continue;
    }

    const arrSecMatch = cleaned.match(/^\[\[([A-Za-z0-9_.-]+)\]\]$/);
    if (arrSecMatch) {
      const secName = arrSecMatch[1];
      if (!arraySections.has(secName)) arraySections.set(secName, []);
      const entry = new Map();
      arraySections.get(secName).push(entry);
      currentMap = entry;
      currentPath = `${secName}[${arraySections.get(secName).length - 1}]`;
      continue;
    }

    const secMatch = cleaned.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (secMatch) {
      const secName = secMatch[1];
      if (sections.has(secName)) {
        duplicateKeys.push(`duplicate section [${secName}] at line ${lineNo}`);
      }
      currentMap = new Map();
      sections.set(secName, currentMap);
      currentPath = secName;
      continue;
    }

    const eqIdx = cleaned.indexOf('=');
    if (eqIdx < 1) {
      syntaxErrors.push(`line ${lineNo}: malformed assignment "${cleaned}"`);
      continue;
    }
    const key = cleaned.slice(0, eqIdx).trim();
    const rawVal = cleaned.slice(eqIdx + 1).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      syntaxErrors.push(`line ${lineNo}: invalid key "${key}"`);
      continue;
    }
    if (currentMap.has(key)) {
      duplicateKeys.push(`duplicate key "${currentPath}.${key}" at line ${lineNo}`);
      continue;
    }
    if (rawVal.startsWith('[') && !rawVal.endsWith(']')) {
      inMultilineArray = { key, buf: rawVal, lineNo, targetMap: currentMap };
      continue;
    }
    currentMap.set(key, parseScalar(rawVal, lineNo));
  }

  return { sections, arraySections, duplicateKeys, syntaxErrors };
}

function serializeSectionSnapshot(parsed, prefix) {
  const out = {};
  for (const [secName, map] of parsed.sections.entries()) {
    if (secName === prefix || secName.startsWith(`${prefix}.`)) {
      out[secName] = Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
    }
  }
  for (const [arrName, list] of parsed.arraySections.entries()) {
    if (arrName === prefix || arrName.startsWith(`${prefix}.`)) {
      out[`[[${arrName}]]`] = list.map((m) => Object.fromEntries([...m.entries()].sort(([a], [b]) => a.localeCompare(b))));
    }
  }
  return JSON.stringify(out);
}

/**
 * 校验目标 TOML 的候选环境配置是否完全符合预期，并可选比对生产段基线零变化。
 * @param {string} tomlText
 * @param {{ targetEnv?: string, baselineTomlText?: string, expected?: typeof EXPECTED_CANDIDATE }} opts
 */
export function verifyCandidateConfig(tomlText, opts = {}) {
  const targetEnv = opts.targetEnv ?? 'candidate';
  const expected = opts.expected ?? EXPECTED_CANDIDATE;
  const errors = [];

  if (targetEnv !== 'candidate') {
    errors.push(`ENV_MISMATCH: expected targetEnv="candidate", got "${String(targetEnv)}"`);
  }

  const parsed = parseStrictWranglerToml(tomlText);
  for (const err of parsed.syntaxErrors) errors.push(`TOML_SYNTAX: ${err}`);
  for (const dup of parsed.duplicateKeys) errors.push(`DUPLICATE_KEY: ${dup}`);

  const envSec = parsed.sections.get('env.candidate');
  if (!envSec) {
    errors.push('MISSING_SECTION: [env.candidate] is missing');
  } else {
    const nameEntry = envSec.get('name');
    if (!nameEntry || nameEntry.type !== 'string' || nameEntry.value !== expected.workerName) {
      errors.push(`WORKER_NAME_MISMATCH: expected "${expected.workerName}", got ${JSON.stringify(nameEntry ?? null)}`);
    }
  }

  const d1List = parsed.arraySections.get('env.candidate.d1_databases') || [];
  if (d1List.length !== 1) {
    errors.push(`D1_BINDING_COUNT: expected 1 [[env.candidate.d1_databases]], got ${d1List.length}`);
  } else {
    const db = d1List[0];
    const binding = db.get('binding');
    const dbName = db.get('database_name');
    const dbId = db.get('database_id');
    // Referral subjects use canonical wallet keys without an embedded chain ID.
    // A test binding must never share the production attribution ledger.
    for (const production of parsed.arraySections.get('env.production.d1_databases') || []) {
      if (dbId?.value && dbId.value === production.get('database_id')?.value) {
        errors.push('D1_NETWORK_COLLISION: candidate and production must use different databases');
      }
    }
    if (binding?.type !== 'string' || binding.value !== 'DB') errors.push('D1_BINDING_INVALID: binding must be "DB"');
    if (dbName?.type !== 'string' || dbName.value !== expected.databaseName) {
      errors.push(`D1_NAME_MISMATCH: expected "${expected.databaseName}", got ${JSON.stringify(dbName ?? null)}`);
    }
    if (dbId?.type !== 'string' || dbId.value !== expected.databaseId) {
      errors.push(`D1_ID_MISMATCH: expected "${expected.databaseId}", got ${JSON.stringify(dbId ?? null)}`);
    }
  }

  const trigSec = parsed.sections.get('env.candidate.triggers');
  if (!trigSec || !trigSec.has('crons')) {
    errors.push('MISSING_TRIGGERS: [env.candidate.triggers].crons is missing');
  } else {
    const crons = trigSec.get('crons');
    if (crons.type !== 'array') {
      errors.push(`CRONS_TYPE_INVALID: expected array, got ${crons.type}`);
    } else {
      const actualCrons = crons.value.map((x) => (x.type === 'string' ? x.value : `__invalid_${x.type}`));
      if (JSON.stringify(actualCrons) !== JSON.stringify(expected.allowedCrons)) {
        errors.push(`CRONS_MISMATCH: expected ${JSON.stringify(expected.allowedCrons)}, got ${JSON.stringify(actualCrons)}`);
      }
    }
  }

  const varsSec = parsed.sections.get('env.candidate.vars');
  if (!varsSec) {
    errors.push('MISSING_SECTION: [env.candidate.vars] is missing');
  } else {
    for (const [k, expVal] of Object.entries(expected.vars)) {
      if (!varsSec.has(k)) {
        errors.push(`MISSING_VAR: [env.candidate.vars].${k} is missing`);
        continue;
      }
      const entry = varsSec.get(k);
      if (entry.type !== 'string') {
        errors.push(`VAR_TYPE_INVALID: ${k} must be string, got ${entry.type} (${JSON.stringify(entry.value)})`);
        continue;
      }
      if (entry.value !== expVal) {
        errors.push(`VAR_MISMATCH: ${k} expected "${expVal}", got "${entry.value}"`);
      }
    }
    // 严禁候选配置复用生产 Bot 或生产域名
    const bot = varsSec.get('A9_TG_BOT_HANDLE')?.value;
    if (typeof bot === 'string' && bot.toLowerCase() === 'a9_tonbot') {
      errors.push('PROD_BOT_FORBIDDEN: candidate must never use A9_TonBot');
    }
  }

  // 确认生产段未被改动
  if (opts.baselineTomlText !== undefined) {
    const baseParsed = parseStrictWranglerToml(opts.baselineTomlText);
    const baseProd = serializeSectionSnapshot(baseParsed, 'env.production');
    const curProd = serializeSectionSnapshot(parsed, 'env.production');
    if (baseProd !== curProd) {
      errors.push('PRODUCTION_SECTION_DRIFT: [env.production] changed relative to baseline');
    }
  }

  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let configPath = '';
  let baselinePath = '';
  let targetEnv = 'candidate';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--config') configPath = args[++i] || '';
    else if (args[i] === '--baseline') baselinePath = args[++i] || '';
    else if (args[i] === '--env') targetEnv = args[++i] || '';
  }
  if (!configPath) {
    console.error('Usage: node verify-candidate-config.mjs --config <path> [--baseline <path>] [--env candidate]');
    process.exit(2);
  }
  const tomlText = readFileSync(configPath, 'utf8');
  const baselineTomlText = baselinePath ? readFileSync(baselinePath, 'utf8') : undefined;
  const res = verifyCandidateConfig(tomlText, { targetEnv, baselineTomlText });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exit(1);
}
