// Offline/read-only CLI tests for D-04: preview / review / verify-proposal / receipt-check.
// Fixture-mode tests never use the network; the live-mode test talks ONLY to a local fake
// server on 127.0.0.1 and audits every request method/path to prove read-only behavior.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import {
  previewFromFixture,
  createProposal,
  verifyProposal,
  verifyReceipt,
  buildOpenRoundBody,
  proposalDigest,
  previewDigest,
  evidenceDigest,
  chainStateDigest,
  normalizeHexHash,
  sha256Hex,
  REPORT_SCHEMA,
  THRESHOLD_RECOMMENDATIONS_SCHEMA,
} from '../lib/market-oracle.mjs';
import {
  makeExampleFixture, EXAMPLE_ADDRESSES, EXAMPLE_POLICY, EXAMPLE_AS_OF_SEC,
  EXAMPLE_WINDOW_END_SEC, EXAMPLE_TIMING,
} from '../lib/open-round-example.mjs';
import { cellFromBits, serializeBoc } from '../../backend/src/ton-cell.mjs';
import { encodeAddressBits } from '../../backend/src/v175/codec.mjs';
import { TON_CHAIN_IDENTITIES } from '../../backend/src/v174-chain-reader.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const CLI = fileURLToPath(new URL('../open-round.mjs', import.meta.url));
const clone = (value) => structuredClone(value);

function runCli(args, { env = {}, timeout = 60000 } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, ...env },
  });
  let json = null;
  try { json = JSON.parse(result.stdout); } catch { /* non-JSON (help/errors) */ }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

/** Async CLI runner: needed while an in-process fake HTTP server must stay responsive. */
function runCliAsync(args, { env = {}, timeout = 60000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: REPO,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* non-JSON */ }
      resolvePromise({ status: code, stdout, stderr, json });
    });
  });
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'a9-d04-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const abi = (n, bits) => BigInt(n).toString(2).padStart(bits, '0');

function evRoundOpenedBits({ roundId, twap, target, budget, stakeOpenAt, stakeCloseAt }) {
  return abi(0x52540101, 32) + abi(roundId, 32) + abi(twap, 128) + abi(target, 128)
    + abi(budget, 128) + abi(stakeOpenAt, 64) + abi(stakeCloseAt, 64);
}

/** Build a synthetic (fixture-only, never broadcast) after-open chain + receipt for receipt-check tests. */
async function makeAfterOpenFixture(proposal, { stakeOpenAt: openOverride = null, inMsgBodyBoc = null, txHash = 'ab'.repeat(32) } = {}) {
  const fx = makeExampleFixture('first');
  const base1 = BigInt(fx.chain.rewardPoolBudget.baseRaw);
  const stakeOpenAt = openOverride ?? (EXAMPLE_AS_OF_SEC + 15);
  const stakeCloseAt = stakeOpenAt + 86400;
  const chain = fx.chain;
  chain.block = { seqno: 1000002 };
  chain.observedAtSec = EXAMPLE_AS_OF_SEC + 20;
  chain.protocolState = {
    ...chain.protocolState,
    currentRoundId: 1,
    successCount: 0,
    poolRemainingRaw: (BigInt(chain.protocolState.poolRemainingRaw) - base1).toString(),
    carryRaw: '0',
    teamPoolRemainingRaw: chain.protocolState.teamPoolRemainingRaw,
    teamCarryRaw: '0',
    lastSuccessAt: 0,
    endAt: 0,
  };
  chain.poolSchedule = { scheduledRounds: 2435, scheduledSettled: 0, remainingSlots: 2435, roundActive: true, carryOnly: false };
  chain.rewardPoolBudget = {
    rewardFundedRaw: chain.rewardPoolBudget.rewardFundedRaw,
    teamFundedRaw: chain.rewardPoolBudget.teamFundedRaw,
    baseRaw: base1.toString(),
    carryRaw: '0',
  };
  chain.currentRound = {
    status: 1,
    targetPriceUsdE8: '174000',
    twap24hUsdE8: '116000',
    stakeOpenAt,
    stakeCloseAt,
    settledAt: 0,
    totalStakeRaw: '0',
    earlyStakeRaw: '0',
    rewardBudgetRaw: base1.toString(),
    qualifiedCandles: 0,
    candleHash: '0x' + '00'.repeat(32),
    immediateBps: 0,
    vestingSeconds: EXAMPLE_TIMING.vestingSeconds,
    earlyWindowSeconds: EXAMPLE_TIMING.earlyWindowSeconds,
    lockedTotalRaw: '0',
    stakeCount: 0,
    pendingDeposits: 0,
  };
  const eventCell = cellFromBits(evRoundOpenedBits({
    roundId: 1, twap: 116000, target: 174000, budget: base1, stakeOpenAt, stakeCloseAt,
  }));
  const eventBoc = await serializeBoc(eventCell);
  const transaction = {
    hash: txHash,
    account: EXAMPLE_ADDRESSES.roundController,
    now: stakeOpenAt,
    mc_block_seqno: 12345,
    lt: '1',
    description: { aborted: false, compute_ph: { success: true, exit_code: 0 } },
    in_msg: {
      source: EXAMPLE_ADDRESSES.roundOpener,
      destination: EXAMPLE_ADDRESSES.roundController,
      value: '100000000',
      bounced: false,
      message_content: { body: inMsgBodyBoc ?? proposal.openRound.bodyBocBase64 },
    },
    out_msgs: [
      { source: EXAMPLE_ADDRESSES.roundController, destination: null, message_content: { body: eventBoc } },
    ],
  };
  fx.receipt = { txHash, transaction, note: 'SYNTHETIC FIXTURE RECEIPT — not a real chain transaction' };
  return fx;
}

test('CLI preview --example: first/second allowed, active blocked with settlement precheck; JSON output and exit codes', (t) => {
  const dir = tempDir(t);

  const firstOut = join(dir, 'first-preview.json');
  const first = runCli(['preview', '--example', 'first', '--out', firstOut]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.ok(first.json && first.json.schema === 'a9-open-round-preview/1');
  assert.equal(first.json.decision.allowed, true);
  assert.equal(first.json.exampleOnly, true);
  assert.equal(first.json.productionReady, false);
  assert.equal(first.json.authorized, false);
  assert.equal(first.json.readOnly, true);
  assert.equal(first.json.plan.basePriceUsdE8, '116000');
  assert.equal(first.json.plan.targetPriceUsdE8, '174000');
  assert.equal(first.json.plan.openRound.queryId, first.json.plan.openRound.queryId);
  assert.equal(first.json.transport.externalNetworkCalls, 0);
  assert.equal(first.json.transport.fixture, true);
  assert.equal(first.json.settlementPrecheck.applicable, false);
  assert.deepEqual(JSON.parse(readFileSync(firstOut, 'utf8')), first.json);
  assert.equal(evidenceDigest(first.json.evidence), first.json.evidenceHash);
  assert.equal(previewDigest(first.json), first.json.previewHash);

  const second = runCli(['preview', '--example=second']);
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.equal(second.json.plan.roundId, 2);
  assert.equal(second.json.plan.basePriceUsdE8, '171667');
  assert.equal(second.json.plan.targetPriceUsdE8, '257501');

  const activeOut = join(dir, 'active-preview.json');
  const active = runCli(['preview', '--example', 'active', '--out', activeOut]);
  assert.equal(active.status, 1, 'blocked preview must exit 1');
  assert.equal(active.json.decision.allowed, false);
  assert.ok(active.json.decision.reasonCodes.includes('ROUND_ALREADY_ACTIVE'));
  assert.equal(active.json.plan, null);
  assert.equal(active.json.calculation.basePriceUsdE8, '171667');
  assert.equal(active.json.settlementPrecheck.applicable, true);
  assert.equal(active.json.settlementPrecheck.canSubmitSettle, true);
  assert.equal(active.json.settlementPrecheck.observation.qualifiedCandles, 8);
  assert.equal(active.json.settlementPrecheck.observation.passed, true);
  assert.equal(active.json.settlementPrecheck.recommended, 'SettleRound');
  assert.equal(active.json.settlementPrecheck.actions.SettleRound.opcode, '0x52540002');
  assert.equal(active.json.settlementPrecheck.actions.EmergencyAbortRound.eligible, false);
  assert.equal(existsSync(activeOut), true, '--out is still written for a blocked preview');

  const settle = runCli(['settle-precheck', '--example', 'active']);
  assert.equal(settle.status, 0, settle.stderr + settle.stdout);
  assert.equal(settle.json.readOnly, true);
  assert.equal(settle.json.authorized, false);
  assert.equal(settle.json.settlementPrecheck.applicable, true);
  assert.equal(settle.json.settlementPrecheck.canSubmitSettle, true);
  assert.equal(settle.json.settlementPrecheck.observation.qualifiedCandles, 8);
  assert.equal(settle.json.settlementPrecheck.recommended, 'SettleRound');
  assert.match(settle.json.settlementPrecheck.observation.candleHash, /^0x[0-9a-f]{64}$/);

  // --fixtures with no-pool sample is blocked with NO_POOL.
  const noPoolPath = join(dir, 'no-pool.json');
  writeFileSync(noPoolPath, JSON.stringify(makeExampleFixture('no-pool')));
  const noPool = runCli(['preview', '--fixtures', noPoolPath]);
  assert.equal(noPool.status, 1);
  assert.ok(noPool.json.decision.reasonCodes.includes('NO_POOL'));
  assert.equal(noPool.json.exampleOnly, true);

  // Usage / invalid input errors exit 2.
  const badExample = runCli(['preview', '--example', 'nope']);
  assert.equal(badExample.status, 2);
  assert.equal(badExample.json.error.code, 'INVALID_ARGS');
  assert.equal(runCli(['preview']).status, 2);
  assert.equal(runCli(['preview', '--example', 'first', '--fixtures', noPoolPath]).status, 2);
  assert.equal(runCli(['preview', '--example', 'first', '--now-sec', '1797552060']).status, 2);
  assert.equal(runCli(['unknown-command']).status, 2);
  assert.equal(runCli(['--help']).status, 0);
});

test('CLI fixture preview makes ZERO network calls (preload fetch spy records nothing)', (t) => {
  const dir = tempDir(t);
  const spyLog = join(dir, 'fetch-spy.log');
  const preload = join(dir, 'fetch-spy.mjs');
  writeFileSync(preload, [
    "import { appendFileSync } from 'node:fs';",
    'globalThis.fetch = async (...args) => {',
    "  appendFileSync(process.env.A9_FETCH_SPY_LOG, 'FETCH ' + String(args[0]) + '\\n');",
    "  throw new Error('network forbidden in this test');",
    '};',
  ].join('\n'));
  const res = runCli(['preview', '--example', 'first'], {
    env: { A9_FETCH_SPY_LOG: spyLog, NODE_OPTIONS: `--import=file://${preload}` },
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(existsSync(spyLog), false, 'fixture preview must not call global fetch');
  assert.equal(res.json.transport.externalNetworkCalls, 0);
  assert.equal(res.json.decision.allowed, true);
  // The preload really did replace fetch: a live preview attempt with exampleOnly=true must fail
  // before any fetch and must still not write the spy log.
  const cfgPath = join(dir, 'example-config-live-attempt.json');
  const exampleConfig = { ...clone(makeExampleFixture('first').config), rpc: { apiBase: 'https://toncenter.example.invalid/api/v2' } };
  writeFileSync(cfgPath, JSON.stringify(exampleConfig));
  const blocked = runCli(['preview', '--config', cfgPath], {
    env: { A9_FETCH_SPY_LOG: spyLog, NODE_OPTIONS: `--import=file://${preload}` },
  });
  assert.equal(blocked.status, 2);
  assert.equal(blocked.json.error.code, 'EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE');
  assert.equal(existsSync(spyLog), false);
});

test('CLI review -> verify-proposal happy path; unsigned pending proposal binds plan/evidence/body/snapshot', async (t) => {
  const dir = tempDir(t);
  const previewPath = join(dir, 'preview.json');
  const proposalPath = join(dir, 'proposal.json');
  const first = runCli(['preview', '--example', 'first', '--out', previewPath]);
  assert.equal(first.status, 0);
  const preview = first.json;

  const noOut = runCli(['review', '--preview', previewPath, '--approver', 'owner-example']);
  assert.equal(noOut.status, 2, 'review must require explicit --out');
  assert.equal(noOut.json.error.code, 'USAGE');

  const review = runCli(['review', '--preview', previewPath, '--approver', 'owner-example', '--out', proposalPath]);
  assert.equal(review.status, 0, review.stderr + review.stdout);
  const proposal = review.json;
  assert.equal(proposal.schema, 'a9-open-round-proposal/1');
  assert.equal(proposal.authorized, false);
  assert.equal(proposal.toolSigns, false);
  assert.equal(proposal.toolBroadcasts, false);
  assert.equal(proposal.readOnly, true);
  assert.equal(proposal.approver, 'owner-example');
  assert.equal(proposal.approval.requestedApprover, 'owner-example');
  assert.equal(proposal.approval.approvedBy, null);
  assert.equal(proposal.approval.approvalState, 'PENDING_HUMAN_MULTISIG');
  assert.deepEqual(proposal.approval.signatures, []);
  assert.equal(proposal.approval.broadcastByTool, false);
  assert.equal(proposal.createdAtSec, preview.asOfSec);
  assert.equal(proposal.expiresAtSec, preview.expiresAtSec);
  assert.equal(proposal.evidenceHash, preview.evidenceHash);
  assert.equal(proposal.plan.targetPriceUsdE8, '174000');
  assert.equal(proposal.chainSnapshotHash, chainStateDigest(preview.evidence.chain));
  assert.equal(chainStateDigest(proposal.chainSnapshot), proposal.chainSnapshotHash);
  assert.equal(proposal.proposalDigest, proposalDigest(proposal));
  assert.match(proposal.proposalDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(proposal.openRound.opcode, '0x52540001');
  assert.equal(proposal.openRound.name, 'OpenRound');
  assert.equal(proposal.openRound.bodyBits, 32 + 64 + 128 + 128);
  assert.equal(proposal.openRound.queryId, proposal.plan.openRound.queryId);
  assert.equal(proposal.openRound.twap24hUsdE8, '116000');
  assert.equal(proposal.openRound.targetPriceUsdE8, '174000');
  assert.match(proposal.openRound.bodyBocBase64, /^[A-Za-z0-9+/]+=*$/);
  assert.match(proposal.openRound.bodyBocSha256, /^[0-9a-f]{64}$/);
  assert.match(proposal.openRound.bodyCellHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(readFileSync(proposalPath, 'utf8')), proposal);
  assert.ok(proposal.manualReview.steps.length >= 5);
  assert.ok(proposal.multisigGap.includes('NOT implemented'));

  // Re-encode the body independently and inspect its TL-B fields.
  const parsed = await import('../../backend/src/ton-cell.mjs');
  const roots = parsed.parseBoc(proposal.openRound.bodyBocBase64);
  assert.equal(roots.length, 1);
  const { decodeMessage } = await import('../../backend/src/v175/codec.mjs');
  const decoded = decodeMessage(roots[0], { expectedName: 'OpenRound' });
  assert.equal(decoded.opcode, 0x52540001);
  assert.equal(decoded.fields.queryId.toString(), proposal.openRound.queryId);
  assert.equal(decoded.fields.twap24hUsdE8.toString(), '116000');
  assert.equal(decoded.fields.targetPriceUsdE8.toString(), '174000');
  assert.equal(await roots[0].hashHex(), proposal.openRound.bodyCellHash);

  const verify = runCli(['verify-proposal', '--proposal', proposalPath, '--example', 'first']);
  assert.equal(verify.status, 0, verify.stderr + verify.stdout);
  assert.equal(verify.json.ok, true);
  assert.equal(verify.json.reasonCodes.length, 0);
  assert.equal(verify.json.chainStateChecked, true);
  assert.equal(verify.json.productionReady, false);
  assert.equal(verify.json.exampleOnly, true);
  assert.equal(verify.json.authorized, false);

  // Expiry boundary: exactly at expiresAt ok; one second later rejected.
  const atExpiry = runCli(['verify-proposal', '--proposal', proposalPath, '--example', 'first', '--now-sec', String(proposal.expiresAtSec)]);
  assert.equal(atExpiry.status, 0, atExpiry.stdout);
  assert.equal(atExpiry.json.ok, true);
  const expired = runCli(['verify-proposal', '--proposal', proposalPath, '--example', 'first', '--now-sec', String(proposal.expiresAtSec + 1)]);
  assert.equal(expired.status, 1);
  assert.equal(expired.json.ok, false);
  assert.ok(expired.json.reasonCodes.includes('PROPOSAL_EXPIRED'));

  // review itself refuses an expired preview at the boundary.
  const reviewExpired = runCli(['review', '--preview', previewPath, '--approver', 'owner-example', '--out', join(dir, 'late.json'), '--now-sec', String(preview.expiresAtSec + 1)]);
  assert.equal(reviewExpired.status, 1);
  assert.equal(reviewExpired.json.error.code, 'PREVIEW_EXPIRED');
  assert.equal(existsSync(join(dir, 'late.json')), false, 'expired review must not write a proposal');

  // review refuses a blocked preview.
  const activePreviewPath = join(dir, 'active.json');
  const blockedPreview = runCli(['preview', '--example', 'active', '--out', activePreviewPath]);
  assert.equal(blockedPreview.status, 1);
  const reviewBlocked = runCli(['review', '--preview', activePreviewPath, '--approver', 'owner-example', '--out', join(dir, 'blocked.json')]);
  assert.equal(reviewBlocked.status, 1);
  assert.equal(reviewBlocked.json.error.code, 'PREVIEW_NOT_ALLOWED');
  assert.equal(existsSync(join(dir, 'blocked.json')), false);
});

test('CLI verify-proposal rejects tampered proposal, changed chain snapshot and mismatched fixtures', async (t) => {
  const dir = tempDir(t);
  const previewPath = join(dir, 'preview.json');
  const proposalPath = join(dir, 'proposal.json');
  assert.equal(runCli(['preview', '--example', 'first', '--out', previewPath]).status, 0);
  assert.equal(runCli(['review', '--preview', previewPath, '--approver', 'owner-example', '--out', proposalPath]).status, 0);
  const proposal = JSON.parse(readFileSync(proposalPath, 'utf8'));

  // Simple tamper: target changed without recomputing digest.
  const tampered = clone(proposal);
  tampered.plan.targetPriceUsdE8 = '150799';
  tampered.openRound.targetPriceUsdE8 = '150799';
  const tamperedPath = join(dir, 'tampered.json');
  writeFileSync(tamperedPath, JSON.stringify(tampered));
  const resTampered = runCli(['verify-proposal', '--proposal', tamperedPath, '--example', 'first']);
  assert.equal(resTampered.status, 1);
  assert.equal(resTampered.json.ok, false);
  assert.ok(resTampered.json.reasonCodes.includes('PROPOSAL_DIGEST_MISMATCH'));

  // Current chain snapshot changed (fixture where round 1 is now opened/active) -> reject.
  const afterFixture = await makeAfterOpenFixture(proposal);
  const afterPath = join(dir, 'after-open.json');
  writeFileSync(afterPath, JSON.stringify(afterFixture));
  const resChanged = runCli(['verify-proposal', '--proposal', proposalPath, '--fixtures', afterPath]);
  assert.equal(resChanged.status, 1);
  assert.equal(resChanged.json.ok, false);
  assert.ok(resChanged.json.reasonCodes.includes('CHAIN_STATE_CHANGED'));

  // Fixture chain for a different round state (second-round fixture has currentRoundId=1 too) -> changed.
  const secondPath = join(dir, 'second.json');
  writeFileSync(secondPath, JSON.stringify(makeExampleFixture('second')));
  const resSecond = runCli(['verify-proposal', '--proposal', proposalPath, '--fixtures', secondPath]);
  assert.equal(resSecond.status, 1);
  assert.ok(resSecond.json.reasonCodes.includes('CHAIN_STATE_CHANGED'));

  // Live-style verification forbids --now-sec overrides; fixture mode allows it.
  const badNowLive = runCli(['verify-proposal', '--proposal', proposalPath, '--example', 'first', '--now-sec', 'abc']);
  assert.equal(badNowLive.status, 2);
  const exampleConfigPath = join(dir, 'example-config.json');
  writeFileSync(exampleConfigPath, JSON.stringify({ ...clone(makeExampleFixture('first').config), rpc: { apiBase: 'https://toncenter.example.invalid/api/v2' } }));
  const exampleCfgRes = runCli(['verify-proposal', '--proposal', proposalPath, '--config', exampleConfigPath]);
  assert.equal(exampleCfgRes.status, 2);
  assert.equal(exampleCfgRes.json.error.code, 'EXAMPLE_CONFIG_REQUIRES_FIXTURE_MODE');

  // Library-level: forged proposal with recomputed digest is still rejected by corridor/rule checks.
  const preview = previewFromFixture(makeExampleFixture('first'));
  for (const badTarget of ['150799', '232001']) {
    const forged = clone(proposal);
    const badBody = await buildOpenRoundBody({ queryId: forged.plan.openRound.queryId, twap24hUsdE8: '116000', targetPriceUsdE8: badTarget });
    forged.plan.targetPriceUsdE8 = badTarget;
    forged.plan.openRound.targetPriceUsdE8 = badTarget;
    forged.openRound.targetPriceUsdE8 = badTarget;
    forged.openRound.bodyBocBase64 = badBody.bodyBocBase64;
    forged.openRound.bodyBocSha256 = badBody.bodyBocSha256;
    forged.openRound.bodyCellHash = badBody.bodyCellHash;
    forged.openRound.fields = badBody.fields;
    forged.proposalDigest = proposalDigest(forged);
    const res = await verifyProposal({ proposal: forged, nowSec: forged.createdAtSec, currentChainSnapshot: preview.evidence.chain });
    assert.equal(res.ok, false);
    assert.ok(res.reasonCodes.includes('PLAN_MISMATCH'));
    assert.ok(res.reasonCodes.includes('TARGET_OUTSIDE_CONTRACT_CORRIDOR'));
    assert.ok(res.reasonCodes.includes('FIRST_ROUND_PRICE_MISMATCH'));
  }

  // Evidence tamper with recomputed previewHash and proposalDigest still fails evidence hash binding.
  const evTampered = clone(proposal);
  evTampered.preview.evidence.sources[0].hours[23].priceUsdE8 = '180001';
  evTampered.preview.previewHash = previewDigest(evTampered.preview);
  evTampered.previewHash = evTampered.preview.previewHash;
  evTampered.proposalDigest = proposalDigest(evTampered);
  const resEv = await verifyProposal({ proposal: evTampered, nowSec: evTampered.createdAtSec, currentChainSnapshot: preview.evidence.chain });
  assert.equal(resEv.ok, false);
  assert.ok(resEv.reasonCodes.includes('EVIDENCE_HASH_MISMATCH'));

  // Chain check cannot be skipped silently: no snapshot -> CHAIN_STATE_NOT_CHECKED.
  const resNoChain = await verifyProposal({ proposal, nowSec: proposal.createdAtSec, currentChainSnapshot: null, requireChainCheck: true });
  assert.equal(resNoChain.ok, false);
  assert.ok(resNoChain.reasonCodes.includes('CHAIN_STATE_NOT_CHECKED'));
  // Explicit offline structural-only mode reports chainStateChecked:false (never used by CLI).
  const resOffline = await verifyProposal({ proposal, nowSec: proposal.createdAtSec, currentChainSnapshot: null, requireChainCheck: false });
  assert.equal(resOffline.ok, true);
  assert.equal(resOffline.chainStateChecked, false);

  // Reviewed-config binding: a self-consistent proposal for another controller, or with different
  // thresholds than the reviewed config, must not pass live verification.
  const goodConfig = makeExampleFixture('first').config;
  const okCfg = await verifyProposal({ proposal, nowSec: proposal.createdAtSec, currentChainSnapshot: preview.evidence.chain, expectedConfig: goodConfig });
  assert.equal(okCfg.ok, true, JSON.stringify(okCfg.reasons));
  const otherController = '0:' + '99'.repeat(32);
  const wrongController = clone(goodConfig);
  wrongController.contracts.roundController = otherController;
  const resWrongCfg = await verifyProposal({ proposal, nowSec: proposal.createdAtSec, currentChainSnapshot: preview.evidence.chain, expectedConfig: wrongController });
  assert.equal(resWrongCfg.ok, false);
  assert.ok(resWrongCfg.reasonCodes.includes('CONFIG_MISMATCH'));
  const looserPolicy = clone(goodConfig);
  looserPolicy.policy.sources.maxSourceGapBps = 9999;
  const resPolicyCfg = await verifyProposal({ proposal, nowSec: proposal.createdAtSec, currentChainSnapshot: preview.evidence.chain, expectedConfig: looserPolicy });
  assert.equal(resPolicyCfg.ok, false);
  assert.ok(resPolicyCfg.reasonCodes.includes('CONFIG_MISMATCH'));
});

test('CLI receipt-check: verifies OpenRound tx body + EvRoundOpened + get_round state (synthetic fixture receipt)', async (t) => {
  const dir = tempDir(t);
  const previewPath = join(dir, 'preview.json');
  const proposalPath = join(dir, 'proposal.json');
  assert.equal(runCli(['preview', '--example', 'first', '--out', previewPath]).status, 0);
  assert.equal(runCli(['review', '--preview', previewPath, '--approver', 'owner-example', '--out', proposalPath]).status, 0);
  const proposal = JSON.parse(readFileSync(proposalPath, 'utf8'));

  const after = await makeAfterOpenFixture(proposal);
  const afterPath = join(dir, 'after-open.json');
  writeFileSync(afterPath, JSON.stringify(after));
  const txHash = after.receipt.txHash;

  const good = runCli(['receipt-check', '--proposal', proposalPath, '--tx-hash', txHash, '--fixtures', afterPath]);
  assert.equal(good.status, 0, good.stderr + good.stdout);
  assert.equal(good.json.schema, 'a9-open-round-receipt/1');
  assert.equal(good.json.ok, true);
  assert.equal(good.json.stateConfirmed, true);
  assert.equal(good.json.txConfirmed, true);
  assert.equal(good.json.eventConfirmed, true);
  assert.equal(good.json.body.queryId, proposal.openRound.queryId);
  assert.equal(good.json.body.twap24hUsdE8, '116000');
  assert.equal(good.json.body.targetPriceUsdE8, '174000');
  assert.equal(good.json.event.roundId, 1);
  assert.equal(good.json.event.stakeOpenAt, EXAMPLE_AS_OF_SEC + 15);
  assert.equal(good.json.roundState.status, 1);
  assert.equal(good.json.authorized, false);
  assert.equal(good.json.chainStateSource.exampleOnly, true);

  // Receipt checked after the round settled SUCCEEDED: get_round.rewardBudgetRaw may now be the
  // distributable budget; tx body/EvRoundOpened still bind the opening budget and state matches.
  const settled = await makeAfterOpenFixture(proposal);
  settled.receipt.transaction.now = EXAMPLE_AS_OF_SEC + 50000;
  settled.chain.currentRound.status = 2;
  settled.chain.currentRound.rewardBudgetRaw = '123456789';
  settled.chain.currentRound.settledAt = EXAMPLE_AS_OF_SEC + 43200;
  settled.chain.currentRound.qualifiedCandles = 8;
  settled.chain.poolSchedule.roundActive = false;
  const settledPath = join(dir, 'settled-receipt.json');
  writeFileSync(settledPath, JSON.stringify(settled));
  const settledRes = runCli(['receipt-check', '--proposal', proposalPath, '--tx-hash', txHash, '--fixtures', settledPath]);
  assert.equal(settledRes.status, 0, settledRes.stderr + settledRes.stdout);
  assert.equal(settledRes.json.ok, true);
  assert.equal(settledRes.json.stateConfirmed, true);
  assert.equal(settledRes.json.eventConfirmed, true);
  assert.ok(settledRes.json.warnings.some((w) => w.includes('SUCCEEDED')));

  // Real chain lookup is not available in fixture: requested unknown hash -> TX_NOT_FOUND; no receipt data -> unavailable.
  const notFound = runCli(['receipt-check', '--proposal', proposalPath, '--tx-hash', 'cd'.repeat(32), '--fixtures', afterPath]);
  assert.equal(notFound.status, 1);
  assert.equal(notFound.json.ok, false);
  assert.ok(notFound.json.reasonCodes.includes('TX_NOT_FOUND'));
  const firstPath = join(dir, 'first.json');
  writeFileSync(firstPath, JSON.stringify(makeExampleFixture('first')));
  const noReceipt = runCli(['receipt-check', '--proposal', proposalPath, '--tx-hash', txHash, '--example', 'first']);
  assert.equal(noReceipt.status, 1);
  assert.equal(noReceipt.json.ok, false);
  assert.ok(noReceipt.json.reasonCodes.includes('TX_LOOKUP_UNAVAILABLE'));
  assert.ok(noReceipt.json.reasonCodes.includes('ROUND_STATE_UNAVAILABLE'));

  // Wrong target in the tx body -> body/target mismatch, state still matches proposal, verification fails.
  const badBody = await buildOpenRoundBody({ queryId: proposal.openRound.queryId, twap24hUsdE8: '116000', targetPriceUsdE8: '174001' });
  const tamperedTx = await makeAfterOpenFixture(proposal, { inMsgBodyBoc: badBody.bodyBocBase64 });
  const tamperedPath = join(dir, 'tampered-receipt.json');
  writeFileSync(tamperedPath, JSON.stringify(tamperedTx));
  const tamperedRes = runCli(['receipt-check', '--proposal', proposalPath, '--tx-hash', txHash, '--fixtures', tamperedPath]);
  assert.equal(tamperedRes.status, 1);
  assert.equal(tamperedRes.json.ok, false);
  assert.equal(tamperedRes.json.txConfirmed, false);
  assert.ok(tamperedRes.json.reasonCodes.includes('TX_TARGET_PRICE_MISMATCH'));
  assert.ok(tamperedRes.json.reasonCodes.includes('TX_BODY_HASH_MISMATCH'));

  // Opening after proposal expiry is rejected even when tx/state agree.
  const late = await makeAfterOpenFixture(proposal, { stakeOpenAt: proposal.expiresAtSec + 10 });
  const latePath = join(dir, 'late-receipt.json');
  writeFileSync(latePath, JSON.stringify(late));
  const lateRes = runCli(['receipt-check', '--proposal', proposalPath, '--tx-hash', txHash, '--fixtures', latePath]);
  assert.equal(lateRes.status, 1);
  assert.equal(lateRes.json.ok, false);
  assert.ok(lateRes.json.reasonCodes.includes('OPENED_AFTER_EXPIRY'));
  assert.equal(lateRes.json.txConfirmed, true);
  assert.equal(lateRes.json.stateConfirmed, false);

  // Receipt with wrong source (not roundOpener) is rejected.
  const wrongSource = await makeAfterOpenFixture(proposal);
  wrongSource.receipt.transaction.in_msg.source = '0:' + '99'.repeat(32);
  const wrongSrcPath = join(dir, 'wrong-source.json');
  writeFileSync(wrongSrcPath, JSON.stringify(wrongSource));
  const wrongSrcRes = runCli(['receipt-check', '--proposal', proposalPath, '--tx-hash', txHash, '--fixtures', wrongSrcPath]);
  assert.equal(wrongSrcRes.status, 1);
  assert.ok(wrongSrcRes.json.reasonCodes.includes('TX_SOURCE_NOT_ROUND_OPENER'));
});

// ---------------------------------------------------------------------------
// Live-mode (local fake TonCenter + market server) read-only audit
// ---------------------------------------------------------------------------

async function startLocalFakeServer() {
  const log = [];
  const state = { opened: false, roundStack: null, tx: null };
  const num = (n) => ['num', '0x' + BigInt(n).toString(16)];
  const addr = async (a) => ['slice', { bytes: await serializeBoc(cellFromBits(encodeAddressBits(a))) }];
  const POOL = 7_000_000_000_000_000_000n;
  const TEAM = 1_200_000_000_000_000_000n;
  const BASE1 = POOL / 2435n;
  const hoursFor = (windowEndSec, price) => Array.from({ length: 24 }, (_, i) => [windowEndSec - (23 - i) * 3600, String(price)]);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let bodyText = '';
      for await (const chunk of req) bodyText += chunk;
      let body = null;
      if (bodyText) { try { body = JSON.parse(bodyText); } catch { body = bodyText; } }
      log.push({ method: req.method, path: url.pathname, search: url.search, body });
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (url.pathname === '/market/a9' || url.pathname === '/market/b9') {
        if (req.method !== 'GET') return send(405, { error: 'GET only' });
        const windowEnd = Number(url.searchParams.get('windowEnd'));
        const isPrimary = url.pathname === '/market/a9';
        return send(200, {
          hours: hoursFor(windowEnd, isPrimary ? 116000 : 116001),
          gramUsdE8: isPrimary ? '200000000' : '200100000',
          // Snapshot is collected NOW; the 24h hourly buckets still end at the round-aligned windowEnd.
          generatedAtSec: Math.floor(Date.now() / 1000),
        });
      }
      if (url.pathname === '/api/v2/getMasterchainInfo') {
        return send(200, { ok: true, result: { init: { workchain: -1, root_hash: TON_CHAIN_IDENTITIES.testnet.initRootHash }, last: { seqno: 123456 } } });
      }
      if (url.pathname === '/api/v2/getAddressInformation') {
        const address = url.searchParams.get('address');
        if (address === EXAMPLE_ADDRESSES.roundController || address === EXAMPLE_ADDRESSES.pool) {
          return send(200, { ok: true, result: { state: 'active', sync_utime: Math.floor(Date.now() / 1000), frozen_hash: null, suspended: false } });
        }
        return send(200, { ok: true, result: { state: 'uninitialized', sync_utime: Math.floor(Date.now() / 1000) } });
      }
      if (url.pathname === '/api/v2/runGetMethod' && req.method === 'POST') {
        const { address, method } = body || {};
        let stack = null;
        if (address === EXAMPLE_ADDRESSES.roundController) {
          if (method === 'get_protocol_state') stack = [num(0), num(0), num(POOL), num(0), num(TEAM), num(0), num(0), num(0), num(0), num(0)];
          else if (method === 'get_pool_schedule') stack = [num(2435), num(0), num(2435), num(0), num(0)];
          else if (method === 'get_reward_pool_budget') stack = [num(POOL), num(TEAM), num(BASE1), num(0)];
          else if (method === 'get_governance_config') stack = [await addr(EXAMPLE_ADDRESSES.keeper), await addr(EXAMPLE_ADDRESSES.roundOpener), await addr(EXAMPLE_ADDRESSES.teamWallet), await addr(EXAMPLE_ADDRESSES.treasury), num(172800), num(604800)];
          else if (method === 'get_round') {
            const requestedId = String(body?.stack?.[0]?.[1] ?? '0');
            stack = (state.opened && requestedId === '1' && state.roundStack)
              ? state.roundStack
              : [num(0), num(0), num(0), num(0), num(0), num(0), num(0), num(0), num(0), num(0), num(0), num(0), num(1209600), num(21600), num(0), num(0), num(0)];
          }
        } else if (address === EXAMPLE_ADDRESSES.pool && method === 'get_reserves') {
          stack = [num(1_000_000_000_000_000n), num(580_000_000_000n)];
        }
        if (!stack) return send(200, { ok: false, error: `unexpected getter ${method} on ${address}` });
        return send(200, { ok: true, result: { exit_code: 0, stack } });
      }
      if (url.pathname === '/api/v3/transactions') {
        const hash = url.searchParams.get('hash');
        return send(200, { ok: true, transactions: state.tx && hash === state.tx.hash ? [state.tx] : [] });
      }
      return send(404, { ok: false, error: 'not found' });
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  state.makeOpenedRoundStack = ({ target, twap, stakeOpenAt, stakeCloseAt, rewardBudgetRaw, totalStakeRaw }) => [
    num(1), num(target), num(twap), num(stakeOpenAt), num(stakeCloseAt), num(0),
    num(totalStakeRaw), num(0), num(rewardBudgetRaw), num(0), num(0), num(0),
    num(1209600), num(21600), num(0), num(0), num(0),
  ];
  return { server, port, log, state };
}

test('CLI live read-only preview/verify against local fake servers: market GET only, no write/broadcast requests', async (t) => {
  const dir = tempDir(t);
  const { server, port, log } = await startLocalFakeServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = {
    schema: 'a9-open-round-config/1',
    exampleOnly: false,
    network: 'testnet',
    contracts: {
      roundController: EXAMPLE_ADDRESSES.roundController,
      jettonMaster: EXAMPLE_ADDRESSES.jettonMaster,
      poolAddress: EXAMPLE_ADDRESSES.pool,
      teamWallet: EXAMPLE_ADDRESSES.teamWallet,
    },
    expected: { roundOpener: EXAMPLE_ADDRESSES.roundOpener, keeper: EXAMPLE_ADDRESSES.keeper },
    rpc: { apiBase: `http://127.0.0.1:${port}/api/v2`, minIntervalMs: 0, maxRetries: 0, timeoutMs: 5000 },
    pool: { getter: { method: 'get_reserves', a9Slot: 0, gramSlot: 1 } },
    policy: clone(EXAMPLE_POLICY),
    sources: [
      { id: 'local-primary', provider: 'generic', url: `http://127.0.0.1:${port}/market/a9?windowStart={windowStartSec}&windowEnd={windowEndSec}`, data: 'both', timeoutMs: 3000, retries: 0 },
      { id: 'local-secondary', provider: 'generic', url: `http://127.0.0.1:${port}/market/b9?windowStart={windowStartSec}&windowEnd={windowEndSec}`, data: 'both', timeoutMs: 3000, retries: 0 },
    ],
  };
  const configPath = join(dir, 'live-config.json');
  writeFileSync(configPath, JSON.stringify(config));
  const previewPath = join(dir, 'live-preview.json');
  const previewRun = await runCliAsync(['preview', '--config', configPath, '--out', previewPath]);
  assert.equal(previewRun.status, 0, previewRun.stderr + previewRun.stdout);
  const preview = previewRun.json;
  assert.equal(preview.mode, 'live-readonly');
  assert.equal(preview.exampleOnly, false);
  assert.equal(preview.productionReady, true);
  assert.equal(preview.authorized, false);
  assert.equal(preview.decision.allowed, true, JSON.stringify(preview.decision.reasons));
  assert.equal(preview.plan.roundId, 1);
  assert.equal(preview.plan.basePriceUsdE8, '116000');
  assert.equal(preview.plan.targetPriceUsdE8, '174000');
  assert.equal(preview.transport.marketFetch, 'GET');
  assert.equal(preview.transport.marketSourcesConfigured, 2);
  assert.equal(preview.transport.marketSourcesCollected, 2);
  assert.equal(preview.evidence.sources.length, 2);
  assert.equal(preview.evidence.sources[0].kind, 'http-json');
  assert.ok(preview.evidence.sources[0].origin.includes('/market/a9'));
  assert.equal(evidenceDigest(preview.evidence), preview.evidenceHash);

  // Audit every request made so far: market endpoints GET only; no writes anywhere.
  const marketRequests = log.filter((r) => r.path.startsWith('/market/'));
  assert.equal(marketRequests.length, 2);
  for (const r of marketRequests) assert.equal(r.method, 'GET');
  const allowedRunGet = new Set(['get_protocol_state', 'get_pool_schedule', 'get_reward_pool_budget', 'get_governance_config', 'get_round', 'get_reserves']);
  const nonGet = log.filter((r) => r.method !== 'GET');
  assert.ok(nonGet.length >= 6, 'chain getter RPCs are read-only POST /runGetMethod');
  for (const r of nonGet) {
    assert.equal(r.path, '/api/v2/runGetMethod', 'the only non-GET request allowed is read-only get-method RPC');
    assert.ok(allowedRunGet.has(r.body?.method), `unexpected getter ${r.body?.method}`);
  }
  assert.ok(!log.some((r) => /sendBoc|sendTransaction|wallet|transfer|swap|broadcast/i.test(r.path)), 'no write/broadcast path may be requested');
  assert.ok(!log.some((r) => r.path.startsWith('/market/') && r.method !== 'GET'));

  // Live review uses system time; verify live against the same fake chain.
  const proposalPath = join(dir, 'live-proposal.json');
  const reviewRun = runCli(['review', '--preview', previewPath, '--approver', 'owner-live', '--out', proposalPath]);
  assert.equal(reviewRun.status, 0, reviewRun.stderr + reviewRun.stdout);
  const proposal = reviewRun.json;
  assert.equal(proposal.exampleOnly, false);
  assert.equal(proposal.authorized, false);
  assert.ok(proposal.createdAtSec >= preview.asOfSec && proposal.createdAtSec <= preview.expiresAtSec);
  assert.equal(proposal.proposalDigest, proposalDigest(proposal));
  const liveNowOverride = runCli(['review', '--preview', previewPath, '--approver', 'owner-live', '--out', join(dir, 'live-override.json'), '--now-sec', String(preview.asOfSec)]);
  assert.equal(liveNowOverride.status, 2, '--now-sec must be rejected for live previews');
  assert.equal(liveNowOverride.json.error.code, 'INVALID_ARGS');
  const verifyRun = await runCliAsync(['verify-proposal', '--proposal', proposalPath, '--config', configPath]);
  assert.equal(verifyRun.status, 0, verifyRun.stderr + verifyRun.stdout);
  assert.equal(verifyRun.json.ok, true, JSON.stringify(verifyRun.json.reasons));
  assert.equal(verifyRun.json.chainStateChecked, true);
  assert.equal(verifyRun.json.productionReady, true);
  assert.equal(verifyRun.json.exampleOnly, false);
  assert.ok(verifyRun.json.chainStateSource.mode === 'live-readonly');

  // Re-audit all requests: still no write/broadcast methods or paths.
  for (const r of log) {
    assert.ok(r.method === 'GET' || (r.method === 'POST' && r.path === '/api/v2/runGetMethod'), `unexpected request ${r.method} ${r.path}`);
    if (r.method === 'POST') assert.ok(allowedRunGet.has(r.body?.method));
  }
  assert.ok(!log.some((r) => /sendBoc|sendTransaction|transfer|swap|broadcast/i.test(r.path)));
});

test('CLI live receipt-check via fake TonCenter get_round + v3 transactions: read-only, no write requests', async (t) => {
  const dir = tempDir(t);
  const { server, port, log, state } = await startLocalFakeServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = {
    schema: 'a9-open-round-config/1',
    exampleOnly: false,
    network: 'testnet',
    contracts: {
      roundController: EXAMPLE_ADDRESSES.roundController,
      jettonMaster: EXAMPLE_ADDRESSES.jettonMaster,
      poolAddress: EXAMPLE_ADDRESSES.pool,
      teamWallet: EXAMPLE_ADDRESSES.teamWallet,
    },
    expected: { roundOpener: EXAMPLE_ADDRESSES.roundOpener, keeper: EXAMPLE_ADDRESSES.keeper },
    rpc: { apiBase: `http://127.0.0.1:${port}/api/v2`, minIntervalMs: 0, maxRetries: 0, timeoutMs: 5000 },
    pool: { getter: { method: 'get_reserves', a9Slot: 0, gramSlot: 1 } },
    policy: clone(EXAMPLE_POLICY),
    sources: [
      { id: 'local-primary', provider: 'generic', url: `http://127.0.0.1:${port}/market/a9?windowStart={windowStartSec}&windowEnd={windowEndSec}`, data: 'both', timeoutMs: 3000, retries: 0 },
      { id: 'local-secondary', provider: 'generic', url: `http://127.0.0.1:${port}/market/b9?windowStart={windowStartSec}&windowEnd={windowEndSec}`, data: 'both', timeoutMs: 3000, retries: 0 },
    ],
  };
  const configPath = join(dir, 'live-config.json');
  const previewPath = join(dir, 'live-preview.json');
  const proposalPath = join(dir, 'live-proposal.json');
  writeFileSync(configPath, JSON.stringify(config));
  const previewRun = await runCliAsync(['preview', '--config', configPath, '--out', previewPath]);
  assert.equal(previewRun.status, 0, previewRun.stderr + previewRun.stdout);
  const reviewRun = runCli(['review', '--preview', previewPath, '--approver', 'owner-live', '--out', proposalPath]);
  assert.equal(reviewRun.status, 0, reviewRun.stderr + reviewRun.stdout);
  const proposal = reviewRun.json;

  // Synthetic on-chain opening (fixture only): opened round 1 state + v3 transaction.
  const base1 = BigInt(makeExampleFixture('first').chain.rewardPoolBudget.baseRaw);
  const stakeOpenAt = proposal.createdAtSec + 1;
  const stakeCloseAt = stakeOpenAt + 86400;
  state.roundStack = state.makeOpenedRoundStack({
    target: 174000, twap: 116000, stakeOpenAt, stakeCloseAt,
    rewardBudgetRaw: base1.toString(), totalStakeRaw: '0',
  });
  const eventBoc = await serializeBoc(cellFromBits(evRoundOpenedBits({
    roundId: 1, twap: 116000, target: 174000, budget: base1, stakeOpenAt, stakeCloseAt,
  })));
  const txHash = 'ef'.repeat(32);
  state.tx = {
    hash: txHash,
    account: EXAMPLE_ADDRESSES.roundController,
    now: stakeOpenAt,
    mc_block_seqno: 12347,
    lt: '1',
    description: { aborted: false, compute_ph: { success: true, exit_code: 0 } },
    in_msg: {
      source: EXAMPLE_ADDRESSES.roundOpener,
      destination: EXAMPLE_ADDRESSES.roundController,
      value: '100000000',
      message_content: { body: proposal.openRound.bodyBocBase64 },
    },
    out_msgs: [{ message_content: { body: eventBoc } }],
  };
  state.opened = true;

  const res = await runCliAsync(['receipt-check', '--proposal', proposalPath, '--tx-hash', txHash, '--config', configPath]);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(res.json.ok, true, JSON.stringify(res.json.reasons));
  assert.equal(res.json.stateConfirmed, true);
  assert.equal(res.json.txConfirmed, true);
  assert.equal(res.json.eventConfirmed, true);
  assert.equal(res.json.body.queryId, proposal.openRound.queryId);
  assert.equal(res.json.body.targetPriceUsdE8, '174000');
  assert.equal(res.json.event.roundId, 1);
  assert.equal(res.json.roundState.roundId, 1);
  assert.equal(res.json.chainStateSource.mode, 'live-readonly');
  assert.equal(res.json.exampleOnly, false);
  assert.equal(res.json.productionReady, true);

  // The live receipt path used only read-only GETs and POST /runGetMethod; v3 lookup was GET.
  const nonGet = log.filter((r) => r.method !== 'GET');
  const allowedRunGet = new Set(['get_protocol_state', 'get_pool_schedule', 'get_reward_pool_budget', 'get_governance_config', 'get_round', 'get_reserves']);
  for (const r of nonGet) {
    assert.equal(r.path, '/api/v2/runGetMethod');
    assert.ok(allowedRunGet.has(r.body?.method));
  }
  assert.ok(log.some((r) => r.path === '/api/v2/runGetMethod' && r.body?.method === 'get_round' && String(r.body?.stack?.[0]?.[1]) === '1'));
  assert.ok(log.some((r) => r.path === '/api/v3/transactions' && r.method === 'GET' && r.search.includes(txHash)));
  assert.ok(!log.some((r) => /sendBoc|sendTransaction|transfer|swap|broadcast/i.test(r.path)));
});

test('CLI report --example: first/second allowed with review files; active/no-pool blocked exit 1 with Chinese reasons; stdout mode prints Markdown', (t) => {
  const dir = tempDir(t);
  const firstDir = join(dir, 'review-first');
  const first = runCli(['report', '--example', 'first', '--out', firstDir]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.equal(first.json.schema, 'a9-open-round-report-summary/1');
  assert.equal(first.json.readOnly, true);
  assert.equal(first.json.authorized, false);
  assert.equal(first.json.manualReviewRequired, true);
  assert.equal(first.json.exampleOnly, true);
  assert.equal(first.json.banner, '隔离样例，不是真实数据');
  assert.equal(first.json.allowed, true);
  assert.equal(first.json.blocked, false);
  assert.equal(first.json.decisionAllowed, true);
  assert.equal(first.json.integrityOk, true);
  assert.equal(first.json.reasonCodes.length, 0);
  assert.equal(first.json.firstRound, true);
  assert.equal(first.json.basePriceUsdE8, '116000');
  assert.equal(first.json.targetPriceUsdE8, '174000');
  assert.match(first.json.queryId, /^\d+$/);
  assert.match(first.json.bodyBocSha256, /^[0-9a-f]{64}$/);
  assert.match(first.json.bodyCellHash, /^[0-9a-f]{64}$/);
  assert.equal(first.json.proposalDigest, null);
  assert.equal(existsSync(first.json.files.markdown.path), true);
  assert.equal(existsSync(first.json.files.html.path), true);
  assert.equal(existsSync(first.json.files.json.path), true);
  const md = readFileSync(first.json.files.markdown.path, 'utf8');
  const html = readFileSync(first.json.files.html.path, 'utf8');
  const report = JSON.parse(readFileSync(first.json.files.json.path, 'utf8'));
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(report.exampleOnly, true);
  assert.equal(report.allowed, true);
  assert.equal(report.pricing.basePriceUsdE8, '116000');
  assert.equal(report.pricing.targetPriceUsdE8, '174000');
  assert.equal(first.json.files.markdown.sha256, 'sha256:' + sha256Hex(md));
  assert.equal(first.json.files.html.sha256, 'sha256:' + sha256Hex(html));
  assert.equal(first.json.files.json.sha256, 'sha256:' + sha256Hex(JSON.stringify(report, null, 2) + '\n'));

  for (const needle of [
    '# A9 v17.5 开轮复核页', '隔离样例，不是真实数据', '未签名', '不广播', '人工复核清单', '2/3 多签逐笔确认',
    '0x52540001', '0.00116', '0.00174', '证据哈希', '批准人', 'queryId', '人工确认', '批准人/审批状态',
    first.json.queryId, first.json.bodyBocSha256, first.json.evidenceHash, first.json.previewHash,
  ]) {
    assert.ok(md.includes(needle), `report markdown missing ${needle}`);
  }
  for (const needle of [
    '隔离样例，不是真实数据', '未签名', '0.00116', '0.00174', '0x52540001', '2/3 多签', '人工复核清单',
    'Content-Security-Policy', first.json.queryId, first.json.evidenceHash, first.json.previewHash,
  ]) {
    assert.ok(html.includes(needle), `report html missing ${needle}`);
  }
  assert.equal(/<script/i.test(html), false, 'report HTML must not contain scripts');
  assert.equal(/<link/i.test(html), false, 'report HTML must not contain external links');
  assert.equal(/\shref=/i.test(html), false, 'report HTML must not contain href links');
  assert.equal(/\ssrc=/i.test(html), false, 'report HTML must not reference external resources');
  assert.equal(/@import/i.test(html), false, 'report HTML must not import external CSS');
  assert.equal(/url\(/i.test(html), false, 'report HTML CSS must not fetch urls');
  assert.equal(/<iframe/i.test(html), false, 'report HTML must not contain iframes');

  const second = runCli(['report', '--example', 'second', '--out', join(dir, 'review-second')]);
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.equal(second.json.firstRound, false);
  assert.equal(second.json.basePriceUsdE8, '171667');
  assert.equal(second.json.targetPriceUsdE8, '257501');
  const secondMd = readFileSync(second.json.files.markdown.path, 'utf8');
  for (const needle of ['171667', '257501', '4120024', '后续轮', '隔离样例，不是真实数据']) {
    assert.ok(secondMd.includes(needle), `second report missing ${needle}`);
  }

  const active = runCli(['report', '--example', 'active', '--out', join(dir, 'review-active')]);
  assert.equal(active.status, 1, 'blocked report must exit 1 (files are still written)');
  assert.equal(active.json.allowed, false);
  assert.equal(active.json.blocked, true);
  assert.equal(active.json.decisionAllowed, false);
  assert.equal(active.json.integrityOk, true);
  assert.ok(active.json.reasonCodes.includes('ROUND_ALREADY_ACTIVE'));
  assert.ok(active.json.reasonCodes.includes('PREVIOUS_ROUND_NOT_SETTLED'));
  assert.equal(active.json.queryId, null);
  assert.equal(active.json.proposalDigest, null);
  const activeMd = readFileSync(active.json.files.markdown.path, 'utf8');
  const activeHtml = readFileSync(active.json.files.html.path, 'utf8');
  for (const needle of ['已阻断开轮', 'ROUND_ALREADY_ACTIVE', 'PREVIOUS_ROUND_NOT_SETTLED', '活动轮结算预检', '不签名']) {
    assert.ok(activeMd.includes(needle), `active report markdown missing ${needle}`);
  }
  for (const needle of ['已阻断开轮', 'ROUND_ALREADY_ACTIVE', '活动轮结算预检', '隔离样例，不是真实数据']) {
    assert.ok(activeHtml.includes(needle), `active report html missing ${needle}`);
  }

  const noPool = runCli(['report', '--example', 'no-pool', '--out', join(dir, 'review-nopool')]);
  assert.equal(noPool.status, 1, 'no-pool report must exit 1');
  assert.equal(noPool.json.allowed, false);
  assert.equal(noPool.json.blocked, true);
  assert.deepEqual(noPool.json.reasonCodes, ['NO_POOL']);
  assert.equal(noPool.json.exampleOnly, true);
  assert.equal(noPool.json.queryId, null);
  const noPoolMd = readFileSync(noPool.json.files.markdown.path, 'utf8');
  assert.ok(noPoolMd.includes('未配置或未部署 STON.fi A9/GRAM 池'));
  assert.ok(noPoolMd.includes('隔离样例，不是真实数据'));
  assert.ok(noPoolMd.includes('NO_POOL'));
  assert.ok(readFileSync(noPool.json.files.html.path, 'utf8').includes('隔离样例，不是真实数据'));

  // Without --out: Markdown on stdout, no JSON summary.
  const stdoutFirst = runCli(['report', '--example', 'first']);
  assert.equal(stdoutFirst.status, 0, stdoutFirst.stderr + stdoutFirst.stdout);
  assert.equal(stdoutFirst.json, null);
  assert.ok(stdoutFirst.stdout.startsWith('# A9 v17.5 开轮复核页'));
  for (const needle of ['隔离样例，不是真实数据', '0.00116', '0.00174', '2/3 多签', '未签名', '不广播']) {
    assert.ok(stdoutFirst.stdout.includes(needle), `stdout report missing ${needle}`);
  }
  const stdoutActive = runCli(['report', '--example', 'active']);
  assert.equal(stdoutActive.status, 1);
  assert.ok(stdoutActive.stdout.includes('ROUND_ALREADY_ACTIVE'));
  assert.ok(stdoutActive.stdout.includes('已阻断开轮'));

  // Usage errors exit 2 and never write a review page.
  assert.equal(runCli(['report']).status, 2);
  assert.equal(runCli(['report', '--example', 'first', '--fixtures', join(dir, 'x.json')]).status, 2);
  assert.equal(runCli(['report', '--config', join(dir, 'c.json')]).status, 2);
  assert.equal(runCli(['report', '--preview', join(dir, 'nope.json')]).status, 2);
  assert.equal(runCli(['report', '--example', 'first', '--now-sec', String(EXAMPLE_AS_OF_SEC)]).status, 2);
});

test('CLI report --proposal shows unsigned multisig fields; tampered preview/proposal blocked; thresholds-example is an example template not a config', (t) => {
  const dir = tempDir(t);
  const previewPath = join(dir, 'preview.json');
  const previewRun = runCli(['preview', '--example', 'first', '--out', previewPath]);
  assert.equal(previewRun.status, 0, previewRun.stderr + previewRun.stdout);
  const proposalPath = join(dir, 'proposal.json');
  const reviewRun = runCli(['review', '--preview', previewPath, '--approver', 'owner-example', '--out', proposalPath]);
  assert.equal(reviewRun.status, 0, reviewRun.stderr + reviewRun.stdout);

  const reviewDir = join(dir, 'review');
  const res = runCli(['report', '--preview', previewPath, '--proposal', proposalPath, '--out', reviewDir]);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(res.json.allowed, true);
  assert.equal(res.json.approver, 'owner-example');
  assert.equal(res.json.approvalState, 'PENDING_HUMAN_MULTISIG');
  assert.equal(res.json.approvedBy, null);
  assert.equal(res.json.signatures, 0);
  assert.ok(res.json.proposalDigest);
  const md = readFileSync(res.json.files.markdown.path, 'utf8');
  const html = readFileSync(res.json.files.html.path, 'utf8');
  for (const needle of ['owner-example', 'PENDING_HUMAN_MULTISIG', 'null（工具不代签）', '0x52540001', '待批提案', '批准人']) {
    assert.ok(md.includes(needle), `proposal report markdown missing ${needle}`);
  }
  assert.ok(md.includes(res.json.queryId));
  assert.ok(html.includes('owner-example') && html.includes('PENDING_HUMAN_MULTISIG'));
  assert.ok(html.includes('0x52540001'));

  // Tampered preview plan → previewHash mismatch; report blocked with explicit integrity reason.
  const preview = JSON.parse(readFileSync(previewPath, 'utf8'));
  preview.plan.targetPriceUsdE8 = '174001';
  const tamperedPreviewPath = join(dir, 'preview-tampered.json');
  writeFileSync(tamperedPreviewPath, JSON.stringify(preview));
  const tp = runCli(['report', '--preview', tamperedPreviewPath, '--out', join(dir, 'review-tampered-preview')]);
  assert.equal(tp.status, 1, tp.stderr + tp.stdout);
  assert.equal(tp.json.allowed, false);
  assert.equal(tp.json.blocked, true);
  assert.equal(tp.json.integrityOk, false);
  assert.ok(tp.json.reasonCodes.includes('REPORT_INTEGRITY_FAILURE'));
  assert.ok(readFileSync(tp.json.files.markdown.path, 'utf8').includes('REPORT_INTEGRITY_FAILURE'));
  assert.ok(readFileSync(tp.json.files.markdown.path, 'utf8').includes('哈希复算不一致'));

  // Tampered proposal (approver changed) → proposalDigest mismatch; blocked.
  const proposal = JSON.parse(readFileSync(proposalPath, 'utf8'));
  proposal.approver = 'mallory';
  const tamperedProposalPath = join(dir, 'proposal-tampered.json');
  writeFileSync(tamperedProposalPath, JSON.stringify(proposal));
  const tq = runCli(['report', '--preview', previewPath, '--proposal', tamperedProposalPath, '--out', join(dir, 'review-tampered-proposal')]);
  assert.equal(tq.status, 1, tq.stderr + tq.stdout);
  assert.equal(tq.json.integrityOk, false);
  assert.equal(tq.json.allowed, false);
  assert.ok(tq.json.reasonCodes.includes('REPORT_INTEGRITY_FAILURE'));

  // thresholds-example CLI output + file; the template is NOT an a9-open-round-config/1 config.
  const thresholdsPath = join(dir, 'thresholds.json');
  const thr = runCli(['thresholds-example', '--out', thresholdsPath]);
  assert.equal(thr.status, 0, thr.stderr + thr.stdout);
  assert.equal(thr.json.schema, THRESHOLD_RECOMMENDATIONS_SCHEMA);
  assert.equal(thr.json.exampleOnly, true);
  assert.equal(thr.json.productionDefault, false);
  assert.equal(thr.json.status, 'PENDING_OWNER_APPROVAL');
  assert.ok(thr.json.recommendations.length >= 20);
  assert.deepEqual(JSON.parse(readFileSync(thresholdsPath, 'utf8')), thr.json);
  assert.ok(thr.json.recommendations.some((r) => r.configPath === 'policy.depth.minPoolGramNano'));
  assert.ok(thr.json.recommendations.some((r) => r.configPath === 'policy.sources.maxSourceGapBps'));
  assert.ok(thr.json.recommendations.some((r) => r.configPath === 'policy.validitySeconds'));
  const asConfig = runCli(['preview', '--config', thresholdsPath]);
  assert.equal(asConfig.status, 2, 'threshold template must not be accepted as a live config');
  assert.equal(asConfig.json.error.code, 'CONFIG_INVALID');
  assert.equal(runCli(['thresholds-example', '--example', 'first']).status, 2);
});

test('CLI report and thresholds-example make ZERO network calls (fetch spy)', (t) => {
  const dir = tempDir(t);
  const spyLog = join(dir, 'fetch-spy.log');
  const preload = join(dir, 'fetch-spy.mjs');
  writeFileSync(preload, [
    "import { appendFileSync } from 'node:fs';",
    'globalThis.fetch = async (...args) => {',
    "  appendFileSync(process.env.A9_FETCH_SPY_LOG, 'FETCH ' + String(args[0]) + '\\n');",
    "  throw new Error('network forbidden in this test');",
    '};',
  ].join('\n'));
  const env = { A9_FETCH_SPY_LOG: spyLog, NODE_OPTIONS: `--import=file://${preload}` };

  const outDir = join(dir, 'review');
  const report = runCli(['report', '--example', 'first', '--out', outDir], { env });
  assert.equal(report.status, 0, report.stderr + report.stdout);
  assert.equal(report.json.allowed, true);
  assert.equal(existsSync(spyLog), false, 'report --example must not call global fetch');
  assert.equal(existsSync(join(outDir, 'open-round-review.html')), true);

  const thr = runCli(['thresholds-example'], { env });
  assert.equal(thr.status, 0, thr.stderr + thr.stdout);
  assert.equal(thr.json.exampleOnly, true);
  assert.equal(existsSync(spyLog), false, 'thresholds-example must not call global fetch');

  // Reading an existing preview file is offline too.
  const previewPath = join(dir, 'preview.json');
  writeFileSync(previewPath, JSON.stringify(previewFromFixture(makeExampleFixture('first'))));
  const fromFile = runCli(['report', '--preview', previewPath, '--out', join(dir, 'review-file')], { env });
  assert.equal(fromFile.status, 0, fromFile.stderr + fromFile.stdout);
  assert.equal(existsSync(spyLog), false, 'report --preview must not call global fetch');

  // A blocked preview report is offline as well and still writes the review page.
  const activeOut = join(dir, 'review-active');
  const active = runCli(['report', '--example', 'active', '--out', activeOut], { env });
  assert.equal(active.status, 1, active.stderr + active.stdout);
  assert.equal(existsSync(spyLog), false, 'blocked report must not call global fetch');
  assert.equal(existsSync(join(activeOut, 'open-round-review.html')), true);
});
