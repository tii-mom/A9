#!/usr/bin/env node
// A9 v17.5 D-04 — read-only market/pool precheck + manual OpenRound proposal CLI.
//
// DEFAULT IS READ-ONLY. This CLI:
//   * never signs, never broadcasts, never sends SettleRound/AbortRound/swap, never opens a round;
//   * fetches market data with HTTP GET only (live mode) and chain state through read-only
//     TonCenter getters; fixture mode performs ZERO network calls;
//   * only writes local JSON artifacts you explicitly request with --out (review requires --out).
//
// Usage:
//   node operations/open-round.mjs preview --example [first|second|active|no-pool] [--out <file>]
//   node operations/open-round.mjs preview --fixtures <fixture.json> [--out <file>]
//   node operations/open-round.mjs preview --config <live-config.json> [--out <file>]
//   node operations/open-round.mjs settle-precheck --example active [--out <file>]
//   node operations/open-round.mjs review --preview <preview.json> --approver <name> --out <proposal.json>
//   node operations/open-round.mjs verify-proposal --proposal <proposal.json> --example first|second|active
//   node operations/open-round.mjs verify-proposal --proposal <proposal.json> --config <live-config.json>
//   node operations/open-round.mjs receipt-check --proposal <proposal.json> --tx-hash <hex> --example <kind>
//   node operations/open-round.mjs receipt-check --proposal <proposal.json> --tx-hash <hex> --config <live-config.json>
//   node operations/open-round.mjs report --preview <preview.json> [--proposal <proposal.json>] [--out <dir>]
//   node operations/open-round.mjs report --example first|second|active|no-pool [--out <dir>]
//   node operations/open-round.mjs thresholds-example [--out <file>]
//
// Exit codes: 0 = command succeeded (preview/report allowed / proposal valid / receipt verified);
//             1 = rule-blocked or verification failed (read JSON/Markdown for reasons; report still writes files);
//             2 = usage / unreadable file / invalid config or fixture.
// `report` and `thresholds-example` are fully offline: they never call fetch or a chain reader.
// --now-sec <epoch> is accepted ONLY for fixture-mode replay; live mode always uses system time.
import { readFile, writeFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  MarketOracleError,
  normalizeConfig,
  normalizeFixture,
  normalizeHexHash,
  previewFromFixture,
  previewLive,
  previewDigest,
  evidenceDigest,
  createProposal,
  verifyProposal,
  verifyReceipt,
  createLiveChainReader,
  sha256Hex,
  buildReviewReport,
  renderReviewMarkdown,
  renderReviewHtml,
  reportSummary,
  buildThresholdRecommendations,
} from './lib/market-oracle.mjs';
import { EXAMPLE_FIXTURES, makeExampleFixture, EXAMPLE_KINDS } from './lib/open-round-example.mjs';

class CliError extends Error {
  constructor(code, message, exitCode = 2) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

const BOOLEAN_FLAGS = new Set(['example', 'help']);
const VALUE_FLAGS = new Set([
  'config', 'fixtures', 'out', 'now-sec', 'preview', 'approver', 'proposal', 'tx-hash',
]);
const COMMANDS = new Set([
  'preview', 'settle-precheck', 'review', 'verify-proposal', 'receipt-check',
  'report', 'thresholds-example', 'help',
]);

function parseArgs(argv) {
  const out = { command: null, flags: {}, values: {} };
  let i = 0;
  if (argv[0] && !argv[0].startsWith('--')) {
    out.command = argv[0];
    i = 1;
  }
  while (i < argv.length) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new CliError('INVALID_ARGS', `unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    let key;
    let value;
    if (eq > 0) {
      key = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];
      if (key === 'example') {
        if (next !== undefined && !next.startsWith('--')) {
          if (!EXAMPLE_KINDS.includes(next)) throw new CliError('INVALID_ARGS', `--example must be one of: ${EXAMPLE_KINDS.join(', ')}`);
          value = next;
          i += 1;
        }
      } else if (next !== undefined && !next.startsWith('--') && key !== 'help') {
        value = next;
        i += 1;
      }
    }
    if (key === 'example') {
      if (value === undefined) out.values.example = 'first';
      else if (EXAMPLE_KINDS.includes(value)) out.values.example = value;
      else throw new CliError('INVALID_ARGS', `--example must be one of: ${EXAMPLE_KINDS.join(', ')}`);
      out.flags.example = true;
    } else if (key === 'help') {
      out.flags.help = true;
    } else if (BOOLEAN_FLAGS.has(key)) {
      out.flags[key] = true;
    } else if (VALUE_FLAGS.has(key)) {
      if (value === undefined) throw new CliError('INVALID_ARGS', `--${key} requires a value`);
      out.values[key] = value;
    } else {
      throw new CliError('INVALID_ARGS', `unknown option --${key}`);
    }
    i += 1;
  }
  return out;
}

function usage() {
  return [
    'A9 v17.5 D-04 read-only open-round toolkit (never signs, never broadcasts, never opens a round).',
    '',
    'Commands:',
    '  preview          [--config <live.json> | --example [first|second|active|no-pool] | --fixtures <file>] [--out <file>]',
    '                   Read-only market + pool + chain pre-calculation; blocked decisions exit 1.',
    '  settle-precheck  [--config <live.json> | --example [first|second|active|no-pool] | --fixtures <file>] [--out <file>]',
    '                   Read-only SettleRound/AbortRound/EmergencyAbortRound guidance for the current round.',
    '  review           --preview <preview.json> --approver <name> --out <proposal.json> [--now-sec <epoch>]',
    '                   Create an UNSIGNED pending-approval proposal binding plan/evidence/chain snapshot.',
    '  verify-proposal  --proposal <proposal.json> (--config <live.json> | --example <kind> | --fixtures <file>) [--now-sec <epoch>]',
    '                   Verify digest, evidence hash, decision, corridor, expiry and current chain snapshot.',
    '  receipt-check    --proposal <proposal.json> --tx-hash <hex> (--config <live.json> | --example <kind> | --fixtures <file>)',
    '                   Read-only verification of tx body, EvRoundOpened event and get_round state.',
    '  report           (--preview <preview.json> | --example <kind> | --fixtures <file>) [--proposal <proposal.json>] [--out <dir>]',
    '                   OFFLINE owner review page (Markdown + self-contained HTML + JSON). No network, no signing.',
    '                   Without --out prints Markdown to stdout; with --out writes open-round-review.{md,html,json} and',
    '                   prints a JSON summary. Exit 0 if allowed, 1 if blocked (files are still written).',
    '  thresholds-example [--out <file>]',
    '                   Print EXAMPLE-ONLY threshold recommendation template (PENDING_OWNER_APPROVAL; not a config).',
    '  help             Show this help.',
    '',
    'Notes:',
    '  * --example/--fixtures are isolated, labeled samples (exampleOnly:true) and make ZERO network calls.',
    '  * Live --config requires exampleOnly:false and performs only GET market reads + read-only getter RPC.',
    '  * --now-sec is accepted ONLY in fixture mode (deterministic replay); live mode uses system time.',
    '  * report is always offline: it reads an existing preview/proposal file or an isolated fixture; it never fetches.',
    '  * No private keys, mnemonics or signing are handled here; multisig creation/execution is manual/external.',
  ].join('\n');
}

async function readJsonFile(path, code) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) {
    throw new CliError(code, `cannot read ${path}: ${error.message}`);
  }
  try { return JSON.parse(text); } catch (error) {
    throw new CliError(code, `cannot parse JSON ${path}: ${error.message}`);
  }
}

async function writeJsonOut(path, value) {
  const absolute = resolve(path);
  const dir = dirname(absolute);
  try {
    await mkdir(dir, { recursive: true });
    const tmp = `${absolute}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, absolute);
  } catch (error) {
    throw new CliError('OUT_WRITE_FAILED', `cannot write ${path}: ${error.message}`);
  }
}

async function writeTextOut(path, text) {
  const absolute = resolve(path);
  const dir = dirname(absolute);
  try {
    await mkdir(dir, { recursive: true });
    const tmp = `${absolute}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, absolute);
  } catch (error) {
    throw new CliError('OUT_WRITE_FAILED', `cannot write ${path}: ${error.message}`);
  }
}

async function prepareOutDir(path) {
  const absolute = resolve(path);
  try {
    const existing = await stat(absolute).catch(() => null);
    if (existing !== null && !existing.isDirectory()) {
      throw new Error('path exists and is not a directory');
    }
    await mkdir(absolute, { recursive: true });
  } catch (error) {
    throw new CliError('OUT_WRITE_FAILED', `cannot use --out directory ${path}: ${error.message}`);
  }
  return absolute;
}

function parseNowSec(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value.trim())) {
    throw new CliError('INVALID_ARGS', '--now-sec must be a positive Unix epoch in seconds');
  }
  return Number(value);
}

function fixtureSource(args) {
  if (args.flags.example) {
    return { kind: 'example', value: args.values.example, fixture: structuredClone(EXAMPLE_FIXTURES[args.values.example]) };
  }
  if (args.values.fixtures !== undefined) {
    return { kind: 'fixtures', value: args.values.fixtures, fixture: null };
  }
  return null;
}

function rejectMixedSources(args) {
  if (args.flags.example && args.values.fixtures !== undefined) {
    throw new CliError('INVALID_ARGS', 'use either --example or --fixtures, not both');
  }
  if (args.values.config !== undefined && (args.flags.example || args.values.fixtures !== undefined)) {
    throw new CliError('INVALID_ARGS', 'use either --config (live read-only) or --example/--fixtures (isolated sample), not both');
  }
}

async function loadFixtureSource(args) {
  const source = fixtureSource(args);
  if (!source) return null;
  if (source.kind === 'example') return source;
  const fixture = await readJsonFile(source.value, 'FIXTURE_UNREADABLE');
  return { kind: 'fixtures', value: source.value, fixture };
}

function liveClock() {
  return Math.floor(Date.now() / 1000);
}

async function previewOrThrow(args) {
  rejectMixedSources(args);
  const source = await loadFixtureSource(args);
  if (source) {
    if (args.values['now-sec'] !== undefined) {
      throw new CliError('INVALID_ARGS', 'preview does not accept --now-sec; fixture evidence uses its declared asOfSec');
    }
    try {
      return previewFromFixture(source.fixture);
    } catch (error) {
      if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
      throw error;
    }
  }
  if (args.values.config === undefined) {
    throw new CliError('USAGE', 'preview requires --config <live.json>, --example [first|second|active], or --fixtures <file>');
  }
  if (args.values['now-sec'] !== undefined) {
    throw new CliError('INVALID_ARGS', 'live preview does not accept --now-sec; system time is used');
  }
  const rawConfig = await readJsonFile(args.values.config, 'CONFIG_UNREADABLE');
  try {
    return await previewLive({ config: rawConfig, env: process.env, nowSec: liveClock });
  } catch (error) {
    if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
    throw error;
  }
}

function emit(value, outPath) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function commandPreview(args) {
  const preview = await previewOrThrow(args);
  if (args.values.out !== undefined) await writeJsonOut(args.values.out, preview);
  emit(preview);
  return preview.decision.allowed ? 0 : 1;
}

async function commandSettlePrecheck(args) {
  const preview = await previewOrThrow(args);
  const output = {
    schema: 'a9-open-round-settle-command/1',
    readOnly: true,
    authorized: false,
    manualReviewRequired: true,
    mode: preview.mode,
    exampleOnly: preview.exampleOnly,
    asOfSec: preview.asOfSec,
    evidenceHash: preview.evidenceHash,
    settlementPrecheck: preview.settlementPrecheck,
    chain: preview.evidence.chain,
    warning: 'Read-only guidance only: no SettleRound/AbortRound/EmergencyAbortRound/CancelEmptyRound is encoded, signed or sent.',
  };
  if (args.values.out !== undefined) await writeJsonOut(args.values.out, output);
  emit(output);
  return 0;
}

async function commandReview(args) {
  if (args.values.preview === undefined) throw new CliError('USAGE', 'review requires --preview <preview.json>');
  if (args.values.approver === undefined) throw new CliError('USAGE', 'review requires --approver <name>');
  if (args.values.out === undefined) throw new CliError('USAGE', 'review requires --out <proposal.json> (no implicit write path)');
  if (args.values.config !== undefined || args.flags.example || args.values.fixtures !== undefined) {
    throw new CliError('INVALID_ARGS', 'review is offline: it reads the preview file only; do not pass live/fixture source options');
  }
  const preview = await readJsonFile(args.values.preview, 'PREVIEW_UNREADABLE');
  const isFixturePreview = typeof preview?.mode === 'string' && preview.mode.startsWith('fixture-');
  let nowSec;
  if (args.values['now-sec'] !== undefined) {
    if (!isFixturePreview) {
      throw new CliError('INVALID_ARGS', '--now-sec is only allowed for fixture-mode previews; live review uses system time');
    }
    nowSec = parseNowSec(args.values['now-sec']);
  } else {
    nowSec = isFixturePreview ? preview.asOfSec : liveClock();
  }
  let proposal;
  try {
    proposal = await createProposal({ preview, approver: args.values.approver, nowSec });
  } catch (error) {
    if (error instanceof MarketOracleError) {
      throw new CliError(error.code, error.message, ['PREVIEW_EXPIRED', 'PREVIEW_NOT_ALLOWED', 'PREVIEW_HASH_MISMATCH', 'EVIDENCE_HASH_MISMATCH',
        'CLOCK_BEFORE_EVIDENCE', 'PREVIEW_DECISION_MISMATCH', 'PREVIEW_INVALID', 'APPROVER_INVALID', 'APPROVER_REQUIRED'].includes(error.code) ? 1 : 2);
    }
    throw error;
  }
  await writeJsonOut(args.values.out, proposal);
  emit(proposal);
  return 0;
}

async function resolveVerifyChain(args) {
  rejectMixedSources(args);
  const source = await loadFixtureSource(args);
  if (source) {
    let fixture;
    try { fixture = normalizeFixture(source.fixture); } catch (error) {
      if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
      throw error;
    }
    let nowSec;
    if (args.values['now-sec'] !== undefined) nowSec = parseNowSec(args.values['now-sec']);
    else nowSec = fixture.asOfSec;
    return {
      currentChainSnapshot: fixture.chain,
      nowSec,
      expectedConfig: fixture.config,
      chainStateSource: { mode: 'isolated-fixture', source: source.kind === 'example' ? `example:${source.value}` : source.value, exampleOnly: true },
    };
  }
  if (args.values.config === undefined) {
    throw new CliError('USAGE', 'requires --config <live.json> (read-only chain check) or --example/--fixtures (isolated fixture chain snapshot)');
  }
  if (args.values['now-sec'] !== undefined) {
    throw new CliError('INVALID_ARGS', '--now-sec is only allowed in fixture mode; live verification uses system time');
  }
  const rawConfig = await readJsonFile(args.values.config, 'CONFIG_UNREADABLE');
  let config;
  try {
    config = normalizeConfig(rawConfig);
  } catch (error) {
    if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
    throw error;
  }
  if (config.exampleOnly !== false) {
    throw new CliError('EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE', 'config.exampleOnly=true cannot be used for live reads; use --example or --fixtures');
  }
  let reader;
  let currentChainSnapshot;
  try {
    reader = createLiveChainReader({ config, env: process.env, nowSec: liveClock });
    currentChainSnapshot = await reader.readChainSnapshot();
  } catch (error) {
    if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
    throw error;
  }
  return {
    currentChainSnapshot,
    nowSec: liveClock(),
    expectedConfig: config,
    chainStateSource: { mode: 'live-readonly', source: 'TonCenter getters', exampleOnly: false },
  };
}

async function commandVerifyProposal(args) {
  if (args.values.proposal === undefined) throw new CliError('USAGE', 'verify-proposal requires --proposal <proposal.json>');
  const proposal = await readJsonFile(args.values.proposal, 'PROPOSAL_UNREADABLE');
  const chainCtx = await resolveVerifyChain(args);
  const result = await verifyProposal({
    proposal,
    nowSec: chainCtx.nowSec,
    currentChainSnapshot: chainCtx.currentChainSnapshot,
    requireChainCheck: true,
    expectedConfig: chainCtx.expectedConfig,
  });
  const output = { ...result, checkedAtSec: chainCtx.nowSec, chainStateSource: chainCtx.chainStateSource };
  if (args.values.out !== undefined) await writeJsonOut(args.values.out, output);
  emit(output);
  return result.ok ? 0 : 1;
}

async function commandReceiptCheck(args) {
  if (args.values.proposal === undefined) throw new CliError('USAGE', 'receipt-check requires --proposal <proposal.json>');
  if (args.values['tx-hash'] === undefined) throw new CliError('USAGE', 'receipt-check requires --tx-hash <hex>');
  const txHash = args.values['tx-hash'];
  const proposal = await readJsonFile(args.values.proposal, 'PROPOSAL_UNREADABLE');
  rejectMixedSources(args);
  const source = await loadFixtureSource(args);
  let receipt;
  let chainStateSource;
  if (source) {
    let fixture;
    try { fixture = normalizeFixture(source.fixture); } catch (error) {
      if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
      throw error;
    }
    const requestedHash = normalizeHexHash(txHash);
    const planNextRoundId = proposal?.plan?.nextRoundId;
    let targetRound = null;
    if (fixture.chain.protocolState.currentRoundId === planNextRoundId) targetRound = fixture.chain.currentRound;
    if (targetRound === null && fixture.receipt?.round) targetRound = fixture.receipt.round;
    const lookupUnavailableReason = fixture.receipt === null
      ? 'fixture does not contain a synthetic receipt transaction; isolated sample only'
      : null;
    const transaction = fixture.receipt && requestedHash && fixture.receipt.txHash === requestedHash
      ? fixture.receipt.transaction
      : null;
    receipt = await verifyReceipt({
      proposal,
      txHash,
      transaction,
      targetRound,
      lookupUnavailableReason: fixture.receipt !== null && transaction === null ? null : lookupUnavailableReason,
      roundError: targetRound === null ? 'fixture chain/receipt has no get_round state for the proposed round' : null,
      expectedConfig: fixture.config,
    });
    chainStateSource = { mode: 'isolated-fixture', source: source.kind === 'example' ? `example:${source.value}` : source.value, exampleOnly: true };
  } else if (args.values.config !== undefined) {
    if (args.values['now-sec'] !== undefined) {
      throw new CliError('INVALID_ARGS', 'receipt-check live mode uses system time; --now-sec is fixture-only');
    }
    const rawConfig = await readJsonFile(args.values.config, 'CONFIG_UNREADABLE');
    let config;
    try { config = normalizeConfig(rawConfig); } catch (error) {
      if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
      throw error;
    }
    if (config.exampleOnly !== false) throw new CliError('EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE', 'config.exampleOnly=true cannot be used for live reads');
    let reader;
    try { reader = createLiveChainReader({ config, env: process.env, nowSec: liveClock }); } catch (error) {
      if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
      throw error;
    }
    const planNextRoundId = proposal?.plan?.nextRoundId;
    let targetRound = null;
    let roundError = null;
    if (Number.isSafeInteger(planNextRoundId)) {
      try { targetRound = await reader.readRound(planNextRoundId); } catch (error) { roundError = error?.message || String(error); }
    } else roundError = 'proposal.plan.nextRoundId is missing/invalid';
    let transaction = null;
    let lookupError = null;
    try { transaction = await reader.lookupTransaction(txHash); } catch (error) { lookupError = { code: error?.code || 'TX_LOOKUP_FAILED', message: error?.message || String(error) }; }
    receipt = await verifyReceipt({
      proposal, txHash, transaction, targetRound,
      lookupError,
      roundError,
      nowSec: liveClock(),
      expectedConfig: config,
    });
    chainStateSource = { mode: 'live-readonly', source: 'TonCenter getters + v3 transaction lookup', exampleOnly: false };
  } else {
    throw new CliError('USAGE', 'receipt-check requires --config <live.json> (read-only chain lookup) or --example/--fixtures (isolated fixture)');
  }
  const output = { ...receipt, chainStateSource };
  if (args.values.out !== undefined) await writeJsonOut(args.values.out, output);
  emit(output);
  return receipt.ok ? 0 : 1;
}

async function commandReport(args) {
  if (args.values.config !== undefined) {
    throw new CliError('INVALID_ARGS', 'report is offline; run preview --config <live.json> first, then report --preview <preview.json>');
  }
  if (args.values['now-sec'] !== undefined) {
    throw new CliError('INVALID_ARGS', 'report uses the preview asOfSec; --now-sec is not accepted');
  }
  const modeCount = [
    args.values.preview !== undefined,
    args.flags.example === true,
    args.values.fixtures !== undefined,
  ].filter(Boolean).length;
  if (modeCount !== 1) {
    throw new CliError('USAGE', 'report requires exactly one of --preview <preview.json>, --example <kind>, or --fixtures <file>');
  }
  let preview;
  if (args.flags.example) {
    try {
      preview = previewFromFixture(structuredClone(EXAMPLE_FIXTURES[args.values.example]));
    } catch (error) {
      if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
      throw error;
    }
  } else if (args.values.fixtures !== undefined) {
    const fixture = await readJsonFile(args.values.fixtures, 'FIXTURE_UNREADABLE');
    try {
      preview = previewFromFixture(fixture);
    } catch (error) {
      if (error instanceof MarketOracleError) throw new CliError(error.code, error.message);
      throw error;
    }
  } else {
    preview = await readJsonFile(args.values.preview, 'PREVIEW_UNREADABLE');
  }
  let proposal = null;
  if (args.values.proposal !== undefined) {
    proposal = await readJsonFile(args.values.proposal, 'PROPOSAL_UNREADABLE');
  }
  let report;
  try {
    report = await buildReviewReport({ preview, proposal });
  } catch (error) {
    if (error instanceof MarketOracleError) {
      throw new CliError(error.code, error.message, ['PREVIEW_INVALID', 'PROPOSAL_INVALID'].includes(error.code) ? 2 : 1);
    }
    throw error;
  }
  const markdown = renderReviewMarkdown(report);
  const html = renderReviewHtml(report);
  if (args.values.out === undefined) {
    process.stdout.write(markdown);
    return report.allowed ? 0 : 1;
  }
  const dir = await prepareOutDir(args.values.out);
  const mdPath = resolve(dir, 'open-round-review.md');
  const htmlPath = resolve(dir, 'open-round-review.html');
  const jsonPath = resolve(dir, 'open-round-review.json');
  await writeTextOut(mdPath, markdown);
  await writeTextOut(htmlPath, html);
  await writeJsonOut(jsonPath, report);
  const files = {
    markdown: { path: mdPath, sha256: 'sha256:' + sha256Hex(markdown) },
    html: { path: htmlPath, sha256: 'sha256:' + sha256Hex(html) },
    json: { path: jsonPath, sha256: 'sha256:' + sha256Hex(JSON.stringify(report, null, 2) + '\n') },
  };
  const summary = reportSummary(report, files);
  emit(summary);
  return report.allowed ? 0 : 1;
}

async function commandThresholdsExample(args) {
  if (args.flags.example || ['config', 'fixtures', 'now-sec', 'preview', 'approver', 'proposal', 'tx-hash']
    .some((key) => args.values[key] !== undefined)) {
    throw new CliError('INVALID_ARGS', 'thresholds-example takes no source options; only --out <file> is supported');
  }
  const template = buildThresholdRecommendations();
  if (args.values.out !== undefined) await writeJsonOut(args.values.out, template);
  emit(template);
  return 0;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CliError) {
      process.stdout.write(JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }, null, 2) + '\n');
      return error.exitCode;
    }
    throw error;
  }
  if (args.flags.help || args.command === 'help' || args.command === null) {
    process.stdout.write(usage() + '\n');
    return args.command === null && !args.flags.help ? 2 : 0;
  }
  if (!COMMANDS.has(args.command)) {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'UNKNOWN_COMMAND', message: `unknown command: ${args.command}` } }, null, 2) + '\n');
    return 2;
  }
  try {
    if (args.command === 'preview') return await commandPreview(args);
    if (args.command === 'settle-precheck') return await commandSettlePrecheck(args);
    if (args.command === 'review') return await commandReview(args);
    if (args.command === 'verify-proposal') return await commandVerifyProposal(args);
    if (args.command === 'receipt-check') return await commandReceiptCheck(args);
    if (args.command === 'report') return await commandReport(args);
    if (args.command === 'thresholds-example') return await commandThresholdsExample(args);
    throw new CliError('UNKNOWN_COMMAND', `unknown command: ${args.command}`);
  } catch (error) {
    if (error instanceof CliError) {
      process.stdout.write(JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }, null, 2) + '\n');
      return error.exitCode;
    }
    if (error instanceof MarketOracleError) {
      process.stdout.write(JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }, null, 2) + '\n');
      return 1;
    }
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: error?.message || String(error) } }, null, 2) + '\n');
    return 2;
  }
}

process.exitCode = await main();
