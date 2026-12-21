#!/usr/bin/env node
// A9 v17.5 — one-step-at-a-time mainnet authorization, signing, broadcast and
// receipt verification for the canonical five-step deployment plan.
//
// Design constraints:
//   * DEFAULT IS READ-ONLY.  Nothing is sent without `submit --broadcast`,
//     a signed single-step message, a matching per-step authorization file,
//     a fresh chain precondition check and the exact plan hash.
//   * The offline generator (operations/deploy-v175.mjs) remains broadcast-free.
//   * Mnemonics are read only from A9_WALLET_MNEMONIC or --mnemonic-file and are
//     never written to disk, printed or included in request/signed/journal files.
//   * A broadcast attempt is persisted BEFORE the network call. Once attempted,
//     the same step can never be broadcast again by this tool: only `receipt`
//     may look up the chain, and `recover` may mark an expired attempt.
//   * Steps are strictly ordered; step N cannot be prepared until the chain
//     facts prove steps 1..N-1 completed, and cached expectations from the
//     previous step are validated with real getters.
//
// Usage (see docs/78-mainnet-deployment-runbook.md):
//   node operations/v175-mainnet-exec.mjs status
//   node operations/v175-mainnet-exec.mjs prepare --step 1 --out output/exec/step-1-request.json
//   node operations/v175-mainnet-exec.mjs sign --request output/exec/step-1-request.json \
//        --mnemonic-file ~/.config/a9/deployer.mnemonic --out output/exec/step-1-signed.json
//   node operations/v175-mainnet-exec.mjs authorize --signed output/exec/step-1-signed.json \
//        --approved-by <owner> --ttl-minutes 30 --out output/exec/step-1-authorization.json
//   node operations/v175-mainnet-exec.mjs submit --signed ... --authorization ... --broadcast
//   node operations/v175-mainnet-exec.mjs receipt --step 1 --wait 180
import { readFile, writeFile, mkdir, rename, chmod, stat, open, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TonCenterClient } from '../backend/src/toncenter.mjs';
import { decodeGetterResult } from '../backend/src/v175/read-model.mjs';
import { parseBoc } from '../backend/src/ton-cell.mjs';
import { normalizeTonAddress } from '../backend/src/ton-address.mjs';
import { verifyV175Deployment } from './verify-v175-deployment.mjs';
import {
  deriveWallet,
  buildSignedExternalTransfer,
  verifySignedExternalTransfer,
  rebuildWalletContract,
  expectedSigningMessageHashHex,
  expectedInternalMessageHashHex,
  walletInitHashHex,
  SUPPORTED_WALLET_VERSIONS,
} from './lib/ton-wallet-signer.mjs';
import { parseGlobalIdParam19, MAINNET_GLOBAL_ID } from './mainnet-wallet-state.mjs';
import {
  ExecError,
  EXIT_CODES,
  EXEC_RESULT_SCHEMA,
  JOURNAL_SCHEMA,
  JOURNAL_STATUSES,
  PRE_ATTEMPT_STATUSES,
  BROADCAST_ATTEMPT_STATUSES as SAFE_BROADCAST_ATTEMPT_STATUSES,
  EVIDENCE_STATUSES,
  PREPARE_ALLOWED_STATUSES,
  TERMINAL_EVIDENCE_STATUSES,
  EXIT_CODES as SAFE_EXIT_CODES,
  atomicWriteJson as atomicWriteJsonSafe,
  journalPath as safeJournalPath,
  readJournalStrict,
  validateJournalStructure,
  validateJournalForPlan,
  writeJournalFile,
  readGuard,
  writeGuardFile,
  journalCoversGuard,
  acquireStepLock as acquireSafeStepLock,
  resolveGuardDir,
  guardPath,
  assertSafeArtifactPath,
  assertSafeStepOutputPath,
  isHex64,
  isIsoTimestamp,
  exitCodeForEvidenceStatus,
  sha256Hex as safeSha256Hex,
} from './lib/v175-exec-safe.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PLAN = join(REPO, 'release-evidence/v175-20261221/v175-mainnet-deployment-plan.json');
export const DEFAULT_STATE_DIR = join(REPO, 'output/v175-mainnet-exec');
export const DEFAULT_API_BASE = 'https://toncenter.com/api/v2';
export const REQUEST_SCHEMA = 'a9-v175-step-signing-request/1';
export const SIGNED_SCHEMA = 'a9-v175-signed-step/1';
export const AUTHORIZATION_SCHEMA = 'a9-v175-step-authorization/1';

export { ExecError };
export { EXIT_CODES, JOURNAL_SCHEMA };
export const fail = (code, message, exitCode = EXIT_CODES.EXEC_ERROR) => { throw new ExecError(code, message, exitCode); };
const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const nowIso = (ms = Date.now()) => new Date(ms).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgs(argv) {
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
  const start = argv[0] && !argv[0].startsWith('--') ? 1 : 0;
  const out = { command, flags: new Set(), values: {} };
  for (let i = start; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) fail('INVALID_ARGS', `unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    if (eq > 0) { out.values[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { out.values[key] = next; i += 1; } else out.flags.add(key);
  }
  return out;
}

async function readJson(path, code = 'FILE_READ_FAILED') {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { fail(code, `cannot read JSON ${path}: ${error.message}`); }
}

export async function atomicWriteJson(path, value, mode = 0o600) {
  return atomicWriteJsonSafe(path, value, mode);
}

// ---------------------------------------------------------------------------
// Plan loading / verification
// ---------------------------------------------------------------------------

export async function loadVerifiedMainnetPlan(planPath = DEFAULT_PLAN) {
  const plan = await readJson(planPath, 'PLAN_UNREADABLE');
  // The superseded 2026-12-19 bundle is internally valid. Keep it audit-only,
  // including when an operator supplies a copy via --plan.
  if (plan.planHash === 'a62241c69e5178179ce3d2e0e42681880e5afb7127aada2fd49950138b4edab3') {
    fail('PLAN_RETIRED', 'The 2026-12-19 mainnet plan is retired. Use the frozen 2026-12-21 plan.');
  }
  const report = await verifyV175Deployment({ bundle: plan });
  if (!report.ok) {
    fail('PLAN_VERIFICATION_FAILED', `plan failed offline verification: ${report.errors.map((e) => `${e.code}: ${e.message}`).join('; ')}`);
  }
  if (plan.schema !== 'a9-v175-deployment-plan/2' || plan.network !== 'mainnet') {
    fail('PLAN_NOT_MAINNET_V2', 'only the five-step mainnet v2 plan can be executed (legacy testnet/v1 evidence is rejected)');
  }
  if (Number(plan.parameters?.execution?.globalId) !== MAINNET_GLOBAL_ID) {
    fail('PLAN_WRONG_NETWORK', 'plan execution globalId must be mainnet -239');
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Chain access
// ---------------------------------------------------------------------------

async function fetchJson(url, { method = 'GET', body = null, apiKey = '', fetchImpl = globalThis.fetch, retries = 4, timeoutMs = 20000 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await sleep(1000 * attempt);
    try {
      const headers = { accept: 'application/json', 'content-type': 'application/json' };
      if (apiKey) headers['X-API-Key'] = apiKey;
      const res = await fetchImpl(url, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      if (!res.ok) {
        lastError = new ExecError('RPC_HTTP_ERROR', `TonCenter HTTP ${res.status} for ${url.split('?')[0]}: ${text.slice(0, 200)}`);
        if (res.status === 429 || res.status >= 500) continue;
        throw lastError;
      }
      if (!parsed) { lastError = new ExecError('RPC_BAD_JSON', 'TonCenter returned non-JSON'); continue; }
      if (parsed.ok === false) {
        lastError = new ExecError('RPC_ERROR', `TonCenter error: ${typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error)}`);
        continue;
      }
      return parsed;
    } catch (error) {
      lastError = error instanceof ExecError ? error : new ExecError('RPC_NETWORK_ERROR', error.message);
      if (!/HTTP 429|HTTP 5|HTTP 502|HTTP 503|HTTP 504|network|fetch|timeout|aborted/i.test(error.message)) throw lastError;
    }
  }
  throw lastError || new ExecError('RPC_ERROR', 'unknown TonCenter failure');
}

/** Build the RPC wrapper used by every command (injectable for tests). */
export function createExecutorChain({ apiBase = DEFAULT_API_BASE, apiKey = '', fetchImpl = globalThis.fetch, minIntervalMs } = {}) {
  const base = apiBase.replace(/\/+$/, '');
  const client = new TonCenterClient({
    apiBase: base,
    protocolVersion: 'v17.5',
    testnet: false,
    apiKey,
    fetchImpl,
    minIntervalMs: minIntervalMs ?? (apiKey ? 0 : 1100),
    maxRetries: 4,
    timeoutMs: 20000,
  });
  const keyQuery = apiKey ? `api-key=${encodeURIComponent(apiKey)}` : '';
  const url = (path) => `${base}${path}${keyQuery ? (path.includes('?') ? '&' : '?') + keyQuery : ''}`;
  // TonCenter v3 is used only for receipt evidence (message/transaction detail
  // fields such as compute exit_code, action success, out-message hash/body).
  const v3Base = base.replace(/\/api\/v2\/?$/, '/api/v3');
  const urlV3 = (path) => `${v3Base}${path}${keyQuery ? (path.includes('?') ? '&' : '?') + keyQuery : ''}`;
  return {
    apiBase: base,
    client,
    async globalId() {
      const body = await fetchJson(url('/getConfigParam?param=19'), { apiKey, fetchImpl });
      const bytes = body?.result?.config?.bytes;
      if (!bytes) fail('RPC_PARAM19_MISSING', 'getConfigParam 19 returned no cell bytes');
      return parseGlobalIdParam19(bytes);
    },
    async headSeqno() {
      const body = await fetchJson(url('/getMasterchainInfo'), { apiKey, fetchImpl });
      return Number(body?.result?.last?.seqno ?? -1);
    },
    async account(address) {
      const info = await client.fetchWalletAccountState(address);
      let codeCellHash = null;
      if (info.codeBoc) {
        try { codeCellHash = await parseBoc(info.codeBoc)[0].hashHex(); } catch { codeCellHash = null; }
      }
      return {
        state: info.state,
        balanceNano: info.balanceNano ?? '0',
        codeCellHash,
      };
    },
    /** Only for a deployed standard wallet; returns null when not available. */
    async walletSeqno(address) {
      try {
        const stack = await client.runGetMethod(address, 'seqno');
        const item = stack?.[0];
        if (!Array.isArray(item) || item[0] !== 'num') return null;
        return Number(BigInt(item[1]));
      } catch { return null; }
    },
    async runGet(address, method) {
      return client.runGetMethod(address, method);
    },
    /** Raw v2 getTransactions result (array), newest first. */
    async transactions(address, limit = 60) {
      const body = await fetchJson(url(`/getTransactions?address=${encodeURIComponent(address)}&limit=${limit}&archival=true`), { apiKey, fetchImpl });
      return Array.isArray(body?.result) ? body.result : [];
    },
    /**
     * TonCenter v3 transaction list for an account (newest first).  Returns
     * detailed entries: description.compute_ph / action, in_msg, out_msgs with
     * hash, destination, value, bounce, message_content.hash, init_state.hash.
     */
    async transactionsV3({ account, limit = 40, offset = 0 }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('INVALID_ARGS', 'transactionsV3 limit must be 1..100');
      const off = Number.isInteger(offset) && offset > 0 ? `&offset=${offset}` : '';
      const body = await fetchJson(urlV3(`/transactions?account=${encodeURIComponent(account)}&limit=${limit}${off}`), { apiKey, fetchImpl });
      const txs = Array.isArray(body?.transactions) ? body.transactions : [];
      txs.sort((a, b) => (BigInt(b.lt || 0) > BigInt(a.lt || 0) ? 1 : BigInt(b.lt || 0) < BigInt(a.lt || 0) ? -1 : 0));
      if (txs.length > limit) txs.length = limit;
      return txs;
    },
    /**
     * Current masterchain time + seqno from TonCenter v3.  Used for expiry
     * decisions (never the local wall clock alone).
     */
    async chainTime() {
      const body = await fetchJson(urlV3('/masterchainInfo'), { apiKey, fetchImpl });
      const last = body?.last;
      const nowSec = Number(last?.gen_utime);
      const seqno = Number(last?.seqno);
      const globalId = last?.global_id;
      if (!Number.isInteger(nowSec) || nowSec <= 0 || !Number.isInteger(seqno) || seqno < 0 || globalId === undefined) {
        fail('CHAIN_TIME_UNAVAILABLE', 'TonCenter masterchainInfo returned no usable gen_utime/seqno/global_id');
      }
      if (Number(globalId) !== MAINNET_GLOBAL_ID) fail('WRONG_NETWORK', `chainTime global_id ${globalId} is not mainnet`);
      return { nowSec, seqno };
    },
    /**
     * Broadcast exactly once. Never retried inside this function: if the HTTP
     * call throws or returns an ambiguous response the caller must treat the
     * result as UNKNOWN and check the chain (journal already written).
     */
    async sendBoc(bocBase64) {
      return fetchJson(url('/sendBoc'), { method: 'POST', body: { boc: bocBase64 }, apiKey, fetchImpl, retries: 0, timeoutMs: 20000 });
    },
  };
}

const KNOWN_CODE = Object.freeze({
  jettonMaster: (plan) => plan.code.JettonMaster.codeHash.toLowerCase(),
  roundController: (plan) => plan.code.RoundController.codeHash.toLowerCase(),
  jettonWallet: (plan) => plan.code.JettonWallet.codeHash.toLowerCase(),
  stakeTicket: (plan) => plan.code.StakeTicket.codeHash.toLowerCase(),
});

const getterOrNull = async (chain, address, method) => {
  try { return decodeGetterResult(method, await chain.runGet(address, method)); }
  catch { return null; }
};

/**
 * Read all chain facts needed to evaluate the five steps.  Only public getters
 * and account states are used (read-only).  Every `state === active` account is
 * checked with getters; uninitialized accounts are recorded as such.
 */
export async function readFacts(chain, plan) {
  const addresses = {
    master: plan.addresses.jettonMaster.raw,
    controller: plan.addresses.roundController.raw,
    treasuryWallet: plan.addresses.treasuryJettonWallet.raw,
    controllerWallet: plan.addresses.controllerJettonWallet.raw,
    deployer: plan.roles.deployer,
    treasury: plan.roles.treasury,
  };
  const facts = {
    globalId: await chain.globalId(),
    masterchainSeqno: await chain.headSeqno(),
    accounts: {},
    master: null,
    controller: null,
    treasuryWallet: null,
    controllerWallet: null,
    senders: {},
  };

  const acc = async (key) => {
    const address = addresses[key];
    const account = await chain.account(address);
    facts.accounts[key] = { address, ...account };
    return account;
  };
  const readGetter = async (address, method) => {
    const stack = await chain.runGet(address, method);
    return decodeGetterResult(method, stack);
  };

  // --- JettonMaster ------------------------------------------------------
  // One RPC call for get_jetton_data feeds all fields (no second fetch that
  // could observe a different state); get_total_supply cross-checks it.
  // `mintable` is the contract getter flag = (totalSupply == 0 && admin != null):
  //   before mint   -> true  / admin treasury
  //   after mint    -> FALSE / admin treasury   (still mintable only via admin? no: single mint)
  //   after renounce-> false / admin null
  // A read failure is recorded in `readError`; it must never be treated as a
  // safe state ("not minted" / "renounced").
  const masterAccount = await acc('master');
  if (masterAccount.state === 'active') {
    const master = { state: 'active', codeCellHash: masterAccount.codeCellHash, balanceNano: masterAccount.balanceNano };
    const readErrors = [];
    try {
      const data = await readGetter(addresses.master, 'get_jetton_data');
      master.totalSupplyRaw = data.totalSupplyRaw;
      master.mintable = data.mintable;
      master.adminAddress = data.adminAddress;
      master.adminRenounced = data.adminRenounced;
      master.metadataCellHash = await data.jettonContent.hashHex();
      master.jettonWalletCodeHash = await data.jettonWalletCode.hashHex();
    } catch (error) {
      readErrors.push(`get_jetton_data: ${error.message}`);
    }
    try {
      const total = await readGetter(addresses.master, 'get_total_supply');
      master.totalSupplyGetterRaw = total.toString();
      if (master.totalSupplyRaw !== undefined && master.totalSupplyGetterRaw !== master.totalSupplyRaw) {
        readErrors.push(`get_total_supply=${master.totalSupplyGetterRaw} differs from get_jetton_data.totalSupply=${master.totalSupplyRaw}`);
      }
    } catch (error) {
      readErrors.push(`get_total_supply: ${error.message}`);
    }
    if (readErrors.length) master.readError = readErrors.join('; ');
    facts.master = master;
  } else {
    facts.master = { state: masterAccount.state, codeCellHash: masterAccount.codeCellHash };
  }

  // --- RoundController ---------------------------------------------------
  const controllerAccount = await acc('controller');
  if (controllerAccount.state === 'active') {
    const controller = { state: 'active', codeCellHash: controllerAccount.codeCellHash, balanceNano: controllerAccount.balanceNano };
    const readErrors = [];
    const read = async (key, method) => {
      try { controller[key] = await readGetter(addresses.controller, method); }
      catch (error) { readErrors.push(`${method}: ${error.message}`); controller[key] = null; }
    };
    await read('governance', 'get_governance_config');
    await read('protocolState', 'get_protocol_state');
    await read('schedule', 'get_pool_schedule');
    await read('jettonWalletAddress', 'get_jetton_wallet_address');
    await read('pendingRoleUpdate', 'get_pending_role_update');
    if (readErrors.length) controller.readError = readErrors.join('; ');
    facts.controller = controller;
  } else {
    facts.controller = { state: controllerAccount.state, codeCellHash: controllerAccount.codeCellHash };
  }

  // --- Jetton wallets ----------------------------------------------------
  for (const key of ['treasuryWallet', 'controllerWallet']) {
    const account = await acc(key);
    if (account.state === 'active') {
      const walletFacts = { state: 'active', codeCellHash: account.codeCellHash, balanceNano: account.balanceNano };
      try {
        const data = await readGetter(addresses[key], 'get_wallet_data');
        walletFacts.balanceRaw = String(data.jettonBalance);
        walletFacts.ownerAddress = data.ownerAddress;
        walletFacts.minterAddress = data.minterAddress;
        walletFacts.jettonWalletCodeHash = await data.jettonWalletCode.hashHex();
      } catch (error) {
        walletFacts.readError = `get_wallet_data: ${error.message}`;
      }
      facts[key] = walletFacts;
    } else {
      facts[key] = { state: account.state, codeCellHash: account.codeCellHash };
    }
  }

  for (const role of ['deployer', 'treasury']) {
    const address = plan.roles[role];
    const account = await chain.account(address);
    let seqno = 0;
    if (account.state === 'active') seqno = await chain.walletSeqno(address);
    facts.senders[role] = { address, state: account.state, balanceNano: account.balanceNano, codeCellHash: account.codeCellHash, seqno };
  }
  return facts;
}

function addCheck(list, name, ok, detail = null) {
  list.push({ name, ok: Boolean(ok), ...(detail === null || detail === undefined ? {} : { detail }) });
}

const eqIgnoreCase = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/** Preconditions that must hold BEFORE signing/sending step N. */
export function evaluatePreconditions(plan, step, facts) {
  const checks = [];
  addCheck(checks, 'network.mainnet', facts.globalId === MAINNET_GLOBAL_ID, { globalId: facts.globalId });
  const wallet = plan.code.JettonWallet.codeHash.toLowerCase();
  const master = facts.master || {};
  const controller = facts.controller || {};
  const tw = facts.treasuryWallet || {};
  const cw = facts.controllerWallet || {};

  if (step.step === 1) {
    addCheck(checks, 'jettonMaster.before', master.state === 'uninitialized', { state: master.state });
    addCheck(checks, 'roundController.before', controller.state === 'uninitialized', { state: controller.state });
    addCheck(checks, 'treasuryWallet.before', tw.state === 'uninitialized', { state: tw.state });
    addCheck(checks, 'controllerWallet.before', cw.state === 'uninitialized', { state: cw.state });
  } else if (step.step === 2) {
    addCheck(checks, 'jettonMaster.active', master.state === 'active' && eqIgnoreCase(master.codeCellHash, KNOWN_CODE.jettonMaster(plan)), { state: master.state });
    addCheck(checks, 'jettonMaster.gettersReadable', !master.readError && master.totalSupplyRaw !== undefined && typeof master.mintable === 'boolean' && 'adminAddress' in master, { readError: master.readError || null });
    addCheck(checks, 'jettonMaster.notMinted', String(master.totalSupplyRaw) === '0' && master.mintable === true && normalizeTonAddress(master.adminAddress) === plan.roles.treasury, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress });
    addCheck(checks, 'treasuryWallet.before', tw.state === 'uninitialized', { state: tw.state });
    addCheck(checks, 'roundController.before', controller.state === 'uninitialized', { state: controller.state });
  } else if (step.step === 3) {
    // After the single mint: totalSupply=10B => getter `mintable` is false even though
    // adminAddress is still treasury. Permanent renouncement requires adminAddress=null.
    addCheck(checks, 'jettonMaster.gettersReadable', !master.readError && master.totalSupplyRaw !== undefined && typeof master.mintable === 'boolean' && 'adminAddress' in master, { readError: master.readError || null });
    addCheck(checks, 'jettonMaster.mintedNotRenounced', String(master.totalSupplyRaw) === plan.parameters.economics.totalSupplyRaw && master.mintable === false && master.adminRenounced === false && normalizeTonAddress(master.adminAddress) === plan.roles.treasury, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress, adminRenounced: master.adminRenounced });
    addCheck(checks, 'treasuryWallet.fullReceipt', tw.state === 'active' && !tw.readError && tw.balanceRaw === plan.parameters.economics.totalSupplyRaw && normalizeTonAddress(tw.ownerAddress) === plan.roles.treasury && normalizeTonAddress(tw.minterAddress) === plan.addresses.jettonMaster.raw && eqIgnoreCase(tw.jettonWalletCodeHash, wallet), { state: tw.state, balanceRaw: tw.balanceRaw, readError: tw.readError || null });
    addCheck(checks, 'roundController.before', controller.state === 'uninitialized', { state: controller.state });
  } else if (step.step === 4) {
    addCheck(checks, 'jettonMaster.gettersReadable', !master.readError && master.totalSupplyRaw !== undefined && typeof master.mintable === 'boolean' && 'adminAddress' in master, { readError: master.readError || null });
    addCheck(checks, 'jettonMaster.renounced', String(master.totalSupplyRaw) === plan.parameters.economics.totalSupplyRaw && master.mintable === false && master.adminAddress === null && master.adminRenounced === true, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress, adminRenounced: master.adminRenounced });
    addCheck(checks, 'treasuryWallet.fullReceipt', tw.state === 'active' && !tw.readError && tw.balanceRaw === plan.parameters.economics.totalSupplyRaw, { balanceRaw: tw.balanceRaw });
    addCheck(checks, 'roundController.before', controller.state === 'uninitialized', { state: controller.state });
    addCheck(checks, 'controllerWallet.before', cw.state === 'uninitialized', { state: cw.state });
  } else if (step.step === 5) {
    addCheck(checks, 'jettonMaster.gettersReadable', !master.readError && master.totalSupplyRaw !== undefined && typeof master.mintable === 'boolean' && 'adminAddress' in master, { readError: master.readError || null });
    addCheck(checks, 'jettonMaster.renounced', String(master.totalSupplyRaw) === plan.parameters.economics.totalSupplyRaw && master.mintable === false && master.adminAddress === null && master.adminRenounced === true, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress, adminRenounced: master.adminRenounced });
    addCheck(checks, 'roundController.active', controller.state === 'active' && eqIgnoreCase(controller.codeCellHash, KNOWN_CODE.roundController(plan)), { state: controller.state });
    addCheck(checks, 'roundController.gettersReadable', !controller.readError, { readError: controller.readError || null });
    addCheck(checks, 'controller.pristine', controller.protocolState && String(controller.protocolState.poolRemainingRaw) === '0' && String(controller.protocolState.teamPoolRemainingRaw) === '0', controller.protocolState ? { poolRemainingRaw: controller.protocolState.poolRemainingRaw, teamPoolRemainingRaw: controller.protocolState.teamPoolRemainingRaw } : 'getter unavailable');
    addCheck(checks, 'treasuryWallet.fullReceipt', tw.state === 'active' && !tw.readError && tw.balanceRaw === plan.parameters.economics.totalSupplyRaw, { balanceRaw: tw.balanceRaw });
    addCheck(checks, 'controllerWallet.before', cw.state === 'uninitialized', { state: cw.state });
  } else {
    addCheck(checks, 'step.known', false, { step: step.step });
  }

  const sender = facts.senders?.[step.senderRole];
  addCheck(checks, 'sender.balanceGate', sender && BigInt(sender.balanceNano) >= BigInt(step.gateNano), sender ? { role: step.senderRole, balanceNano: sender.balanceNano, gateNano: step.gateNano } : 'sender account unavailable');
  addCheck(checks, 'sender.accountReadable', sender && ['active', 'uninitialized'].includes(sender.state), sender ? { state: sender.state } : null);
  return checks;
}

/** Postconditions that prove step N completed on chain. */
export function evaluatePostconditions(plan, step, facts) {
  const checks = [];
  const ecc = plan.parameters.economics;
  const master = facts.master || {};
  const controller = facts.controller || {};
  const tw = facts.treasuryWallet || {};
  const cw = facts.controllerWallet || {};
  const walletCode = plan.code.JettonWallet.codeHash.toLowerCase();
  addCheck(checks, 'network.mainnet', facts.globalId === MAINNET_GLOBAL_ID, { globalId: facts.globalId });

  if (step.step === 1) {
    addCheck(checks, 'jettonMaster.active', master.state === 'active' && eqIgnoreCase(master.codeCellHash, KNOWN_CODE.jettonMaster(plan)), { state: master.state, codeHash: master.codeCellHash });
    addCheck(checks, 'jettonMaster.supplyZero', String(master.totalSupplyRaw) === '0', { totalSupplyRaw: master.totalSupplyRaw });
    addCheck(checks, 'jettonMaster.adminTreasury', master.mintable === true && master.adminRenounced === false && normalizeTonAddress(master.adminAddress) === plan.roles.treasury, { mintable: master.mintable, adminAddress: master.adminAddress, adminRenounced: master.adminRenounced });
    addCheck(checks, 'jettonMaster.metadata', eqIgnoreCase(master.metadataCellHash, step.expected.jettonMaster.metadataCellHash), { metadataCellHash: master.metadataCellHash, expected: step.expected.jettonMaster.metadataCellHash });
    addCheck(checks, 'jettonMaster.walletCode', eqIgnoreCase(master.jettonWalletCodeHash, walletCode), { jettonWalletCodeHash: master.jettonWalletCodeHash });
    addCheck(checks, 'roundController.stillUninitialized', controller.state === 'uninitialized', { state: controller.state });
  } else if (step.step === 2) {
    // Minted but NOT yet renounced: totalSupply=10B makes the getter flag `mintable` false
    // while adminAddress is still treasury. Never infer renouncement from mintable alone.
    addCheck(checks, 'jettonMaster.minted', String(master.totalSupplyRaw) === ecc.totalSupplyRaw && master.mintable === false && master.adminRenounced === false && normalizeTonAddress(master.adminAddress) === plan.roles.treasury, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress, adminRenounced: master.adminRenounced });
    addCheck(checks, 'treasuryWallet.receivedAll', tw.state === 'active' && !tw.readError && tw.balanceRaw === ecc.totalSupplyRaw && normalizeTonAddress(tw.ownerAddress) === plan.roles.treasury && normalizeTonAddress(tw.minterAddress) === plan.addresses.jettonMaster.raw && eqIgnoreCase(tw.jettonWalletCodeHash, walletCode), { state: tw.state, balanceRaw: tw.balanceRaw, ownerAddress: tw.ownerAddress, minterAddress: tw.minterAddress });
    addCheck(checks, 'roundController.stillUninitialized', controller.state === 'uninitialized', { state: controller.state });
  } else if (step.step === 3) {
    addCheck(checks, 'jettonMaster.renounced', String(master.totalSupplyRaw) === ecc.totalSupplyRaw && master.mintable === false && master.adminAddress === null && master.adminRenounced === true, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress, adminRenounced: master.adminRenounced });
  } else if (step.step === 4) {
    const g = controller.governance || {};
    addCheck(checks, 'roundController.active', controller.state === 'active' && eqIgnoreCase(controller.codeCellHash, KNOWN_CODE.roundController(plan)), { state: controller.state, codeHash: controller.codeCellHash });
    addCheck(checks, 'roundController.governance', normalizeTonAddress(g.keeper) === plan.roles.keeper && normalizeTonAddress(g.roundOpener) === plan.roles.roundOpener && normalizeTonAddress(g.teamWallet) === plan.roles.teamWallet && normalizeTonAddress(g.treasury) === plan.roles.treasury, g);
    addCheck(checks, 'roundController.walletAddress', normalizeTonAddress(controller.jettonWalletAddress) === plan.addresses.controllerJettonWallet.raw, { jettonWalletAddress: controller.jettonWalletAddress });
    addCheck(checks, 'roundController.gettersReadable', !controller.readError, { readError: controller.readError || null });
    addCheck(checks, 'roundController.poolsEmpty', controller.protocolState && String(controller.protocolState.poolRemainingRaw) === '0' && String(controller.protocolState.teamPoolRemainingRaw) === '0' && String(controller.protocolState.currentRoundId) === '0' && String(controller.protocolState.successCount) === '0', controller.protocolState && { poolRemainingRaw: controller.protocolState.poolRemainingRaw, teamPoolRemainingRaw: controller.protocolState.teamPoolRemainingRaw, currentRoundId: controller.protocolState.currentRoundId });
    addCheck(checks, 'roundController.schedule', controller.schedule && Number(controller.schedule.scheduledRounds) === 2435 && Number(controller.schedule.scheduledSettled) === 0 && controller.schedule.roundActive === false, controller.schedule);
    addCheck(checks, 'roundController.noPendingRoleUpdate', controller.pendingRoleUpdate === null, { pendingRoleUpdate: controller.pendingRoleUpdate === null ? null : 'PRESENT' });
  } else if (step.step === 5) {
    const ps = controller.protocolState || {};
    addCheck(checks, 'controllerJettonWallet.funded', cw.state === 'active' && cw.balanceRaw === ecc.totalPoolRaw && normalizeTonAddress(cw.ownerAddress) === plan.addresses.roundController.raw && normalizeTonAddress(cw.minterAddress) === plan.addresses.jettonMaster.raw && eqIgnoreCase(cw.jettonWalletCodeHash, walletCode), { state: cw.state, balanceRaw: cw.balanceRaw, ownerAddress: cw.ownerAddress });
    addCheck(checks, 'treasuryWallet.remainder', tw.state === 'active' && tw.balanceRaw === '1800000000000000000', { balanceRaw: tw.balanceRaw });
    addCheck(checks, 'roundController.rewardPool', String(ps.poolRemainingRaw) === ecc.rewardPoolRaw && String(ps.teamPoolRemainingRaw) === ecc.teamPoolRaw && String(ps.carryRaw) === '0' && String(ps.teamCarryRaw) === '0', { poolRemainingRaw: ps.poolRemainingRaw, teamPoolRemainingRaw: ps.teamPoolRemainingRaw });
    addCheck(checks, 'roundController.schedule', controller.schedule && Number(controller.schedule.scheduledRounds) === 2435 && Number(controller.schedule.scheduledSettled) === 0 && controller.schedule.roundActive === false, controller.schedule);
  } else {
    addCheck(checks, 'step.known', false, { step: step.step });
  }
  return checks;
}

const allOk = (checks) => checks.every((c) => c.ok);
const failed = (checks) => checks.filter((c) => !c.ok);

/**
 * Cumulative progress: a step is completed if the chain state satisfies its
 * own postconditions or any later step's postconditions (later states imply
 * earlier ones).  Returns an ordered list [1..N] of completed steps.
 */
export function completedSteps(plan, facts) {
  let highest = 0;
  for (let i = plan.steps.length - 1; i >= 0; i -= 1) {
    if (allOk(evaluatePostconditions(plan, plan.steps[i], facts))) { highest = i + 1; break; }
  }
  return plan.steps.slice(0, highest).map((step) => step.step);
}

// ---------------------------------------------------------------------------
// Journal, attempt guard, lock and prepare (round-3 P0-B)
// ---------------------------------------------------------------------------

export function journalPath(stateDir, step) { return safeJournalPath(stateDir, step); }
/**
 * Strict journal read: returns null ONLY when the file genuinely does not exist.
 * Empty/corrupt JSON, invalid schema/fields, permission errors and read failures
 * all throw ExecError (exit code 5 = manual review) — never silently "null".
 */
export async function readJournal(stateDir, step) { return readJournalStrict(stateDir, step); }

function journalHistoryAppend(history, status, note = null) {
  const base = Array.isArray(history) ? history : [];
  return [...base, { at: nowIso(), status, ...(note ? { note } : {}) }].slice(-500);
}

function newJournal(plan, step, patch = {}) {
  return {
    schema: JOURNAL_SCHEMA, planHash: plan.planHash, step: step.step, id: step.id, from: step.from,
    status: 'prepared', attemptId: 0, history: [], previousAttempts: [], createdAt: nowIso(), updatedAt: nowIso(),
    ...patch,
  };
}

function journalWithHistory(journal, status, note, patch = {}) {
  return {
    ...(journal || { history: [] }), ...patch, status,
    history: journalHistoryAppend(journal?.history, status, note),
    updatedAt: nowIso(),
  };
}

const ATTEMPT_FIELDS = [
  'externalMessageHashHex', 'signedPayloadHashHex', 'signedBocBase64', 'bocSha256', 'walletVersion',
  'publicKeyHex', 'seqno', 'deployed', 'transferHashHex', 'bodyHashHex', 'signedTimeout', 'signedAt',
  'approvedBy', 'authorizationExpiresAt', 'broadcastRequestedAt', 'broadcastChainTimeSec', 'broadcastChainSeqno',
  'receipt', 'evidence', 'pendingStage', 'pendingAt', 'unknownReason', 'manualReason', 'invalidReason',
  'proof', 'exitCode', 'classification',
];
function clearAttemptFields(journal) {
  const next = { ...journal };
  for (const key of ATTEMPT_FIELDS) delete next[key];
  return next;
}

function archiveCurrentAttempt(journal) {
  return {
    attemptId: journal.attemptId,
    externalMessageHashHex: journal.externalMessageHashHex,
    signedPayloadHashHex: journal.signedPayloadHashHex,
    signedBocBase64: journal.signedBocBase64,
    bocSha256: journal.bocSha256,
    walletVersion: journal.walletVersion,
    publicKeyHex: journal.publicKeyHex,
    seqno: journal.seqno,
    deployed: journal.deployed,
    transferHashHex: journal.transferHashHex,
    bodyHashHex: journal.bodyHashHex,
    signedTimeout: journal.signedTimeout,
    signedAt: journal.signedAt || null,
    approvedBy: journal.approvedBy || null,
    authorizationExpiresAt: journal.authorizationExpiresAt || null,
    broadcastRequestedAt: journal.broadcastRequestedAt || null,
    broadcastChainTimeSec: journal.broadcastChainTimeSec ?? null,
    broadcastChainSeqno: journal.broadcastChainSeqno ?? null,
    requestHash: journal.requestHash || null,
    status: journal.status,
    evidence: journal.evidence || null,
    archivedAt: nowIso(),
  };
}

async function saveJournal(stateDir, plan, step, journal) {
  validateJournalForPlan(journal, plan, step);
  const next = { ...journal, updatedAt: nowIso() };
  await writeJournalFile(stateDir, step.step, next);
  return next;
}

function guardRecordFor(plan, step, attempt) {
  return {
    ...attempt,
    stateDir: resolve(attempt.stateDir),
    startedAt: attempt.startedAt || attempt.broadcastRequestedAt || nowIso(),
    status: attempt.status || 'broadcast-starting',
  };
}

async function appendGuardAttempt({ guardDir, plan, step, stateDir, attempt }) {
  const gdir = resolveGuardDir(guardDir);
  const existing = await readGuard(gdir, plan.planHash, step.step);
  if (existing && existing.from !== step.from) {
    fail('GUARD_SENDER_MISMATCH', `attempt guard sender ${existing.from} != plan sender ${step.from}`, EXIT_CODES.MANUAL_REVIEW);
  }
  const guard = existing || { schema: 'a9-v175-step-guard/1', planHash: plan.planHash, step: step.step, from: step.from, createdAt: nowIso(), attempts: [] };
  if (guard.attempts.some((a) => a.attemptId === attempt.attemptId)) {
    fail('GUARD_ATTEMPT_EXISTS', `attempt guard already has attemptId ${attempt.attemptId} for step ${step.step}; refuse duplicate broadcast record`, EXIT_CODES.MANUAL_REVIEW);
  }
  guard.attempts.push(guardRecordFor(plan, step, { ...attempt, stateDir }));
  guard.updatedAt = nowIso();
  await writeGuardFile(gdir, plan.planHash, step.step, guard);
  return guard;
}

async function updateGuardAttempt({ guardDir, plan, step, attemptId, patch }) {
  const gdir = resolveGuardDir(guardDir);
  const guard = await readGuard(gdir, plan.planHash, step.step);
  if (!guard) return null;
  const attempt = guard.attempts.find((a) => a.attemptId === attemptId);
  if (!attempt) return null;
  Object.assign(attempt, patch, { updatedAt: nowIso() });
  guard.updatedAt = nowIso();
  await writeGuardFile(gdir, plan.planHash, step.step, guard);
  return guard;
}

async function requirePriorReceipts(plan, stepNumber, stateDir) {
  for (let s = 1; s < stepNumber; s += 1) {
    const prior = plan.steps.find((item) => item.step === s);
    const journal = await readJournal(stateDir, s);
    if (!journal) {
      fail('PRIOR_STEP_NOT_VERIFIED', `step ${s} (${prior?.id || 'unknown'}) has no verified receipt journal; run receipt/recover for step ${s} first`, EXIT_CODES.MANUAL_REVIEW);
    }
    validateJournalForPlan(journal, plan, prior);
    if (journal.status !== 'receipt-verified' || journal.receipt?.verified !== true
        || journal.receipt?.senderTx?.ok !== true || journal.receipt?.targetTx?.ok !== true
        || !Array.isArray(journal.receipt?.post) || journal.receipt.post.length === 0
        || journal.receipt.post.some((c) => c.ok !== true)) {
      fail('PRIOR_STEP_NOT_VERIFIED', `step ${s} (${prior?.id || 'unknown'}) has no receipt-verified evidence (sender tx + target tx + message chain + postconditions). Run: node operations/v175-mainnet-exec.mjs receipt --step ${s} --json`, EXIT_CODES.MANUAL_REVIEW);
    }
  }
}

/**
 * prepareStep: generates the unsigned request AND persists a `prepared` journal
 * under the global step lock.  It refuses to start if:
 *   - the journal is corrupt/unreadable or belongs to another plan/sender;
 *   - a prior step has no receipt-verified evidence;
 *   - any broadcast attempt is recorded for this step/plan (in the journal or the
 *     global attempt guard), including when the local journal is missing/deleted or
 *     when a different stateDir is used;
 *   - the only reprepare-permitted status is `expired-safe-to-reprepare` (written
 *     by recovery only after a complete no-effect proof).
 */
export async function prepareStep({ plan, stepNumber, chain, stateDir, now = Date.now(), readFactsImpl = readFacts, guardDir = null }) {
  const step = plan.steps.find((s) => s.step === stepNumber);
  if (!step) fail('UNKNOWN_STEP', `step ${stepNumber} is not in the plan`);
  const gdir = resolveGuardDir(guardDir);
  const lock = await acquireSafeStepLock({ guardDir: gdir, planHash: plan.planHash, step: stepNumber, command: 'prepare' });
  try {
    const journal = await readJournal(stateDir, stepNumber);
    if (journal) validateJournalForPlan(journal, plan, step);
    const guard = await readGuard(gdir, plan.planHash, stepNumber);
    if (guard && guard.from !== step.from) {
      fail('GUARD_SENDER_MISMATCH', `attempt guard sender ${guard.from} != plan sender ${step.from}`, EXIT_CODES.MANUAL_REVIEW);
    }
    if (guard && guard.attempts.length > 0) {
      if (!journal) {
        fail('EXTERNAL_ATTEMPT_RECORD_EXISTS', `a global broadcast-attempt record already exists for step ${stepNumber} (plan ${plan.planHash}), but local journal is missing. Refusing to treat this as a first run. Run: node operations/v175-mainnet-exec.mjs reconstruct --step ${stepNumber} --json`, EXIT_CODES.MANUAL_REVIEW);
      }
      const covers = journalCoversGuard(journal, guard);
      if (!covers.ok) {
        fail('GUARD_JOURNAL_DESYNC', `global attempt guard and local journal disagree (${covers.reason}); refusing to prepare`, EXIT_CODES.MANUAL_REVIEW);
      }
      const latest = guard.attempts.reduce((a, b) => (b.attemptId > a.attemptId ? b : a), guard.attempts[0]);
      if (latest.stateDir !== resolve(stateDir)) {
        fail('GUARD_STATEDIR_MISMATCH', `latest broadcast attempt was recorded from stateDir ${latest.stateDir}, not ${resolve(stateDir)}; stateDir switching is not accepted for reprepare/recovery`, EXIT_CODES.MANUAL_REVIEW);
      }
    }
    if (journal) {
      if (PRE_ATTEMPT_STATUSES.includes(journal.status)) {
        // Before any broadcast attempt, re-preparing (new request/signature) is allowed.
      } else if (journal.status === 'expired-safe-to-reprepare') {
        // Recovery proved the prior attempt cannot execute and left no in-flight risk.
      } else {
        fail('STEP_ALREADY_ATTEMPTED', `step ${stepNumber} journal status is ${journal.status}; prepare is blocked. Run receipt/recover; only a proven expired-safe-to-reprepare state may start a new attempt`, EXIT_CODES.MANUAL_REVIEW);
      }
    }
    await requirePriorReceipts(plan, stepNumber, stateDir);

    const facts = await readFactsImpl(chain, plan);
    if (facts.globalId !== MAINNET_GLOBAL_ID) fail('WRONG_NETWORK', `RPC global_id ${facts.globalId} is not mainnet`);
    const pre = evaluatePreconditions(plan, step, facts);
    if (!allOk(pre)) {
      fail('PRECONDITIONS_NOT_MET', `step ${stepNumber} preconditions not met: ${failed(pre).map((c) => c.name).join(', ')}`);
    }
    const sender = facts.senders[step.senderRole];
    const request = {
      schema: REQUEST_SCHEMA,
      createdAt: nowIso(now),
      network: 'mainnet',
      protocolVersion: plan.protocolVersion,
      planHash: plan.planHash,
      globalId: facts.globalId,
      chain: { masterchainSeqno: facts.masterchainSeqno },
      step: {
        step: step.step, id: step.id, title: step.title, action: step.action, fromRole: step.senderRole,
        from: step.from, to: step.to.raw, toFriendly: step.to.friendly, bounce: step.bounce,
        attachNano: step.attachNano, forwardNano: step.forwardNano, totalTonNano: step.totalTonNano,
        gateNano: step.gateNano, bodyBoc64: step.body.boc64,
        stateInitBoc64: step.stateInit ? step.stateInit.boc64 : null, bodyCellHash: step.body.cellHash,
      },
      sender: {
        address: sender.address, state: sender.state, deployed: sender.state === 'active',
        seqno: sender.seqno, balanceNano: sender.balanceNano,
      },
      preconditions: pre,
    };
    request.requestHash = sha256Hex(JSON.stringify(request));

    let next;
    if (journal) {
      if (journal.status === 'expired-safe-to-reprepare') {
        if (!journal.signedBocBase64 || !journal.externalMessageHashHex || journal.attemptId < 1) {
          fail('JOURNAL_ATTEMPT_INCOMPLETE', 'expired-safe journal is missing the archived attempt identity; refusing to prepare', EXIT_CODES.MANUAL_REVIEW);
        }
        const archived = archiveCurrentAttempt(journal);
        const base = clearAttemptFields(journal);
        next = journalWithHistory(journal, 'prepared', `new request after expired-safe attempt ${journal.attemptId}`, {
          ...base,
          previousAttempts: [...(journal.previousAttempts || []), archived],
          attemptId: journal.attemptId,
          requestHash: request.requestHash,
          requestCreatedAt: request.createdAt,
          preparedAt: nowIso(now),
          history: undefined,
        });
      } else {
        const base = clearAttemptFields(journal);
        next = journalWithHistory(journal, 'prepared', 'request regenerated before any broadcast attempt', {
          ...base,
          requestHash: request.requestHash,
          requestCreatedAt: request.createdAt,
          preparedAt: nowIso(now),
        });
      }
    } else {
      next = journalWithHistory(null, 'prepared', 'first request generated (no prior attempt)', {
        ...newJournal(plan, step),
        planHash: plan.planHash, step: step.step, id: step.id, from: step.from,
        attemptId: 0, previousAttempts: [],
        requestHash: request.requestHash, requestCreatedAt: request.createdAt, preparedAt: nowIso(now),
      });
    }
    // Preserve immutable identity fields even if a caller passed a stale journal object.
    next = { ...next, schema: JOURNAL_SCHEMA, planHash: plan.planHash, step: step.step, id: step.id, from: step.from };
    validateJournalStructure(next, { step: stepNumber });
    validateJournalForPlan(next, plan, step);
    await writeJournalFile(stateDir, stepNumber, next);
    return request;
  } finally {
    await lock.release();
  }
}

export function assertRequestMatchesPlan(request, plan) {
  if (request?.schema !== REQUEST_SCHEMA) fail('BAD_REQUEST', 'not a signing request');
  const copy = { ...request }; delete copy.requestHash;
  if (sha256Hex(JSON.stringify(copy)) !== request.requestHash) fail('REQUEST_HASH_MISMATCH', 'request content does not match requestHash');
  if (request.planHash !== plan.planHash) fail('REQUEST_PLAN_MISMATCH', 'request planHash does not match the current verified plan');
  const step = plan.steps.find((s) => s.step === request.step?.step);
  if (!step || step.id !== request.step.id) fail('REQUEST_STEP_MISMATCH', 'request step is not in the plan');
  const mustMatch = {
    from: step.from, to: step.to.raw, bounce: step.bounce, attachNano: step.attachNano,
    bodyBoc64: step.body.boc64, stateInitBoc64: step.stateInit ? step.stateInit.boc64 : null,
    gateNano: step.gateNano,
  };
  for (const [key, value] of Object.entries(mustMatch)) {
    if (request.step[key] !== value) fail('REQUEST_STEP_MISMATCH', `request.step.${key} does not match the verified plan`);
  }
  return step;
}

/** Try to derive the sender wallet from a mnemonic (addresses are the control check). */
export async function findWalletForMnemonic(mnemonic, expectedRaw, preferredVersion = 'auto') {
  if (preferredVersion && preferredVersion !== 'auto') {
    const wallet = await deriveWallet({ mnemonic, version: preferredVersion, workchain: 0 });
    if (wallet.raw !== expectedRaw) fail('MNEMONIC_NOT_FOR_THIS_STEP_SENDER', `mnemonic (${preferredVersion}) derives ${wallet.raw}, not the step sender ${expectedRaw}`);
    return wallet;
  }
  for (const version of SUPPORTED_WALLET_VERSIONS) {
    const wallet = await deriveWallet({ mnemonic, version, workchain: 0 });
    if (wallet.raw === expectedRaw) return wallet;
  }
  fail('MNEMONIC_NOT_FOR_THIS_STEP_SENDER', `no supported wallet version (${SUPPORTED_WALLET_VERSIONS.join(', ')}) derives the step sender address from this mnemonic`);
}

export async function signRequest({ request, plan, mnemonic, walletVersion = 'auto', timeoutSeconds = 3600, now = Date.now() }) {
  const step = assertRequestMatchesPlan(request, plan);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 60 || timeoutSeconds > 86400) fail('INVALID_TIMEOUT', 'timeoutSeconds must be in [60, 86400]');
  const wallet = await findWalletForMnemonic(mnemonic, step.from, walletVersion);
  const deployed = request.sender?.deployed === true;
  if (deployed !== (request.sender?.state === 'active')) fail('REQUEST_SENDER_STATE', 'request sender state/deployed mismatch');
  const seqno = Number(request.sender?.seqno);
  if (!Number.isInteger(seqno) || seqno < 0) fail('INVALID_REQUEST_SEQNO', 'request sender seqno missing');
  const timeout = Math.floor(now / 1000) + timeoutSeconds;
  const built = buildSignedExternalTransfer({
    wallet,
    secretKey: wallet.secretKey,
    seqno,
    deployed,
    to: step.to.raw,
    valueNano: step.attachNano,
    bodyBoc64: step.body.boc64,
    ...(step.stateInit ? { targetInitBoc64: step.stateInit.boc64 } : {}),
    bounce: step.bounce,
    timeout,
  });
  // Cross-check the builder's echoed fields against the verified plan step: a deploy
  // message MUST carry the destination StateInit, and value/body/destination must match.
  if (built.destinationRaw !== step.to.raw) fail('SIGNED_TARGET_MISMATCH', 'built transfer destination differs from the plan step');
  if (built.valueNano !== step.attachNano) fail('SIGNED_VALUE_MISMATCH', 'built transfer value differs from the plan step');
  if (built.bodyHashHex !== step.body.cellHash) fail('SIGNED_BODY_MISMATCH', 'built transfer body hash differs from the plan step');
  if (built.hasTargetInit !== Boolean(step.stateInit)) fail('SIGNED_TARGET_INIT_MISMATCH', `deploy step must carry the destination StateInit (hasTargetInit=${built.hasTargetInit})`);
  if (Number(built.seqno) !== seqno || built.deployed !== deployed) fail('SIGNED_SEQNO_MISMATCH', 'built transfer seqno/deployed differs from the request');
  const verification = verifySignedExternalTransfer({
    bocBase64: built.bocBase64,
    walletAddressRaw: step.from,
    publicKey: wallet.publicKey,
    walletVersion: wallet.version,
    signatureLayout: built.signatureLayout,
  });
  if (!verification.ok) fail('SIGNED_TRANSFER_SELF_CHECK_FAILED', `signed transfer failed self-check: ${(verification.errors || []).join('; ')}`);
  if (verification.destination !== step.from) fail('SIGNED_DESTINATION_MISMATCH', 'external message destination is not the sender wallet');
  if (verification.hasInit !== !deployed) fail('SIGNED_INIT_MISMATCH', 'external message StateInit presence does not match sender activation state');

  const signedRecord = {
    schema: SIGNED_SCHEMA,
    planHash: plan.planHash,
    requestHash: request.requestHash,
    signedAt: nowIso(now),
    step: step.step,
    id: step.id,
    from: step.from,
    to: step.to.raw,
    attachNano: step.attachNano,
    bounce: step.bounce,
    bodyBoc64: step.body.boc64,
    walletVersion: wallet.version,
    publicKeyHex: Buffer.from(wallet.publicKey).toString('hex'),
    seqno,
    deployed,
    hasTargetInit: built.hasTargetInit,
    timeout: built.timeout,
    externalMessageHashHex: built.externalMessageHashHex,
    transferHashHex: built.transferHashHex,
    bodyHashHex: built.bodyHashHex,
    bocBase64: built.bocBase64,
  };
  // Full independent re-verification of the produced BOC against the plan before handing it back.
  await assertSignedMatchesPlan(signedRecord, plan, { now, requireUnexpired: true });
  return signedRecord;
}

/**
 * Re-check a signed record against the plan AND against the actual signed BOC.
 * Every field that the wallet will act on is proven by reconstructing the exact
 * expected wallet signing message (seqno, walletId, valid_until, sendMode, action
 * count, destination, value, bounce, body, target StateInit) and comparing its
 * hash with the payload covered by the verified signature.  A record whose JSON
 * says the right thing but whose BOC contains another transfer is rejected.
 */
export async function assertSignedMatchesPlan(signed, plan, { now = null, requireUnexpired = false } = {}) {
  if (signed?.schema !== SIGNED_SCHEMA) fail('BAD_SIGNED_RECORD', 'not a signed step record');
  if (signed.planHash !== plan.planHash) fail('SIGNED_PLAN_MISMATCH', 'signed record planHash does not match the current plan');
  const step = plan.steps.find((s) => s.step === signed.step);
  if (!step || step.id !== signed.id) fail('SIGNED_STEP_MISMATCH', 'signed record step is not in the plan');
  if (signed.from !== step.from || signed.to !== step.to.raw || signed.attachNano !== step.attachNano
      || signed.bounce !== step.bounce || signed.bodyBoc64 !== step.body.boc64) {
    fail('SIGNED_PAYLOAD_MISMATCH', 'signed record payload differs from the verified plan step');
  }
  if (!SUPPORTED_WALLET_VERSIONS.includes(signed.walletVersion)) {
    fail('UNSUPPORTED_WALLET_VERSION', `signed wallet version ${String(signed.walletVersion)} is not supported for verification`);
  }
  let publicKey;
  try { publicKey = Buffer.from(String(signed.publicKeyHex || ''), 'hex'); } catch { publicKey = null; }
  if (!publicKey || publicKey.length !== 32) fail('SIGNED_PUBLIC_KEY_MISSING', 'signed record has no valid publicKeyHex');

  // 1) The public key + claimed version (and the derived default walletId) must give exactly
  //    the trusted sender address from the locked plan/role table.
  const rebuilt = rebuildWalletContract({ version: signed.walletVersion, publicKey, workchain: 0 });
  if (rebuilt.addressRaw !== step.from) {
    fail('SIGNED_WALLET_VERSION_MISMATCH', `publicKey/${signed.walletVersion} derives ${rebuilt.addressRaw}, not the plan sender ${step.from}`);
  }

  // 2) Authenticate the BOC structure + signature for the claimed version/layout.
  const expectedLayout = signed.walletVersion === 'v5r1' ? 'tail' : 'front';
  const verification = verifySignedExternalTransfer({
    bocBase64: signed.bocBase64,
    walletAddressRaw: step.from,
    publicKey,
    walletVersion: signed.walletVersion,
    signatureLayout: expectedLayout,
  });
  if (!verification.ok) fail('SIGNED_TRANSFER_INVALID', `signed transfer invalid: ${(verification.errors || []).join('; ')}`);
  if (verification.signatureValid !== true) fail('SIGNED_TRANSFER_INVALID', 'signature did not verify with the claimed public key');
  if (verification.signatureLayout !== expectedLayout) fail('SIGNED_LAYOUT_MISMATCH', `unexpected signature layout ${verification.signatureLayout} for ${signed.walletVersion}`);
  if (verification.destination !== step.from) fail('SIGNED_DESTINATION_MISMATCH', 'external message destination differs from the plan sender');
  if (Boolean(verification.hasInit) !== !signed.deployed) fail('SIGNED_INIT_MISMATCH', 'StateInit presence does not match the recorded deployment state');
  if (verification.hasInit) {
    const expectedInitHash = walletInitHashHex({ version: signed.walletVersion, publicKey, workchain: 0 });
    if (verification.initHashHex !== expectedInitHash) fail('SIGNED_WALLET_INIT_MISMATCH', 'embedded wallet StateInit is not the expected wallet code/data');
  }

  // 3) Fields actually encoded in the signed payload (not just JSON echoes).
  if (Number(verification.seqno) !== Number(signed.seqno)) fail('SIGNED_SEQNO_MISMATCH', `signed BOC seqno ${verification.seqno} != record ${signed.seqno}`);
  if (Number(verification.timeout) !== Number(signed.timeout)) fail('SIGNED_TIMEOUT_MISMATCH', `signed BOC valid_until ${verification.timeout} != record ${signed.timeout}`);
  if (signed.externalMessageHashHex !== verification.externalMessageHashHex) fail('SIGNED_HASH_MISMATCH', 'signed externalMessageHashHex does not match the BOC');
  if (signed.transferHashHex !== verification.transferHashHex) fail('SIGNED_TRANSFER_HASH_MISMATCH', 'signed transferHashHex does not match the BOC');
  if (signed.bodyHashHex !== step.body.cellHash) fail('SIGNED_BODY_HASH_MISMATCH', 'signed bodyHashHex does not match the plan step body');
  if (signed.hasTargetInit !== Boolean(step.stateInit)) fail('SIGNED_TARGET_INIT_MISMATCH', 'recorded hasTargetInit does not match the plan step');

  // 4) The decisive check: reconstruct the exact signing message the wallet must have signed
  //    for this plan step and compare it to the signed payload inside the BOC.
  const expectedPayloadHash = await expectedSigningMessageHashHex({
    walletVersion: signed.walletVersion,
    publicKey,
    workchain: 0,
    seqno: Number(signed.seqno),
    timeout: Number(signed.timeout),
    to: step.to.raw,
    valueNano: step.attachNano,
    bounce: step.bounce,
    bodyBoc64: step.body.boc64,
    ...(step.stateInit ? { targetInitBoc64: step.stateInit.boc64 } : {}),
  });
  if (verification.signedPayloadHashHex !== expectedPayloadHash) {
    fail('SIGNED_MESSAGE_CONTENT_MISMATCH', 'signed payload is not exactly the reviewed plan step (seqno/timeout/walletId/sendMode/actions/target/value/bounce/body/init differ)');
  }

  if (requireUnexpired && now !== null && Number(verification.timeout) * 1000 <= now) {
    fail('SIGNED_EXPIRED', `signed BOC valid_until ${verification.timeout} has passed`);
  }
  return { step, verification };
}

export async function authorizeSigned({ signed, plan, approvedBy, ttlMinutes = 30, now = Date.now() }) {
  const { step, verification } = await assertSignedMatchesPlan(signed, plan, { now, requireUnexpired: true });
  if (!approvedBy || !String(approvedBy).trim()) fail('APPROVED_BY_REQUIRED', '--approved-by is required for a single-step authorization');
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0 || ttlMinutes > 24 * 60) fail('INVALID_TTL', 'ttlMinutes must be within (0, 1440]');
  const expiresAt = Math.min(Number(verification.timeout) * 1000, now + Math.floor(ttlMinutes * 60 * 1000));
  if (expiresAt <= now) fail('SIGNED_ALREADY_EXPIRED', 'signed message already expired');
  return {
    schema: AUTHORIZATION_SCHEMA,
    planHash: plan.planHash,
    step: step.step,
    stepId: step.id,
    from: step.from,
    to: step.to.raw,
    attachNano: step.attachNano,
    externalMessageHashHex: signed.externalMessageHashHex,
    signedPayloadHashHex: verification.signedPayloadHashHex,
    signedValidUntil: Number(verification.timeout),
    approvedBy: String(approvedBy).trim(),
    approvedAt: nowIso(now),
    expiresAt: nowIso(expiresAt),
    scope: 'single-step-single-broadcast',
    note: '仅授权此步骤的此一条签名消息；不得改参数、不得用于其他步骤、不得自动重试广播。',
  };
}

function assertAuthorizationMatches({ authorization, signed, plan, now }) {
  if (authorization?.schema !== AUTHORIZATION_SCHEMA) fail('BAD_AUTHORIZATION', 'authorization file has wrong schema');
  if (!authorization.approvedBy || !authorization.approvedAt || !authorization.expiresAt) fail('BAD_AUTHORIZATION', 'authorization is missing approval fields');
  if (authorization.planHash !== plan.planHash) fail('AUTH_PLAN_MISMATCH', 'authorization planHash mismatch');
  if (authorization.step !== signed.step || authorization.stepId !== signed.id) fail('AUTH_STEP_MISMATCH', 'authorization is for a different step');
  if (authorization.from !== signed.from || authorization.to !== signed.to || authorization.attachNano !== signed.attachNano) fail('AUTH_PAYLOAD_MISMATCH', 'authorization payload mismatch');
  if (authorization.externalMessageHashHex !== signed.externalMessageHashHex) fail('AUTH_HASH_MISMATCH', 'authorization does not bind the signed message');
  const exp = Date.parse(authorization.expiresAt);
  if (!Number.isFinite(exp) || exp <= now) fail('AUTHORIZATION_EXPIRED', 'authorization has expired');
  if (exp > Number(signed.timeout) * 1000) fail('AUTHORIZATION_OUTLIVES_MESSAGE', 'authorization expires after the signed message timeout');
}

/**
 * Submit exactly once.  `broadcast: false` only performs checks and never writes
 * state or calls sendBoc.  A broadcast:
 *   1. locks the step across all stateDirs (global guard lock);
 *   2. requires a valid `prepared`/`signed`/`authorized` journal that matches the
 *      signed record (requestHash, planHash, step, sender, external hash);
 *   3. checks prior receipt-verified journals and fresh chain preconditions;
 *   4. persists the global attempt guard BEFORE the journal write-ahead and both
 *      durably BEFORE sendBoc (crash at any point can never allow a second send);
 *   5. records accepted/unknown and returns `verified:false` — only receipt can
 *      mark the step complete.
 */
export async function submitSigned({
  plan, signed, authorization, chain, stateDir, broadcast = false, now = Date.now(), readFactsImpl = readFacts, guardDir = null,
}) {
  const { step, verification } = await assertSignedMatchesPlan(signed, plan, { now, requireUnexpired: true });
  assertAuthorizationMatches({ authorization, signed, plan, now });
  if (authorization.signedPayloadHashHex !== undefined && authorization.signedPayloadHashHex !== verification.signedPayloadHashHex) {
    fail('AUTH_PAYLOAD_HASH_MISMATCH', 'authorization binds a different signed payload hash');
  }
  if (authorization.signedValidUntil !== undefined && Number(authorization.signedValidUntil) !== Number(verification.timeout)) {
    fail('AUTH_TIMEOUT_MISMATCH', 'authorization binds a different signed valid_until');
  }
  if (!broadcast) fail('BROADCAST_NOT_AUTHORIZED', 'read-only: pass --broadcast with a valid single-step authorization to send');

  const gdir = resolveGuardDir(guardDir);
  const lock = await acquireSafeStepLock({ guardDir: gdir, planHash: plan.planHash, step: step.step, command: 'submit' });
  try {
    const journal = await readJournal(stateDir, step.step);
    if (!journal) {
      fail('JOURNAL_MISSING_RUN_PREPARE', `step ${step.step} has no journal; run prepare first. First-run initialisation requires prepare's chain checks and the global attempt guard`, EXIT_CODES.MANUAL_REVIEW);
    }
    validateJournalForPlan(journal, plan, step);
    const guard = await readGuard(gdir, plan.planHash, step.step);
    const covers = journalCoversGuard(journal, guard);
    if (!covers.ok) fail('GUARD_JOURNAL_DESYNC', `global attempt guard and local journal disagree (${covers.reason}); refuse to broadcast`, EXIT_CODES.MANUAL_REVIEW);
    if (guard && guard.attempts.length > 0) {
      const latest = guard.attempts.reduce((a, b) => (b.attemptId > a.attemptId ? b : a), guard.attempts[0]);
      if (latest.stateDir !== resolve(stateDir)) {
        fail('GUARD_STATEDIR_MISMATCH', `latest attempt was recorded from stateDir ${latest.stateDir}; refuse to broadcast from ${resolve(stateDir)}`, EXIT_CODES.MANUAL_REVIEW);
      }
    }
    if (journal.status === 'expired-safe-to-reprepare') {
      fail('STEP_EXPIRED_SAFE_RUN_PREPARE_FIRST', 'journal is expired-safe-to-reprepare; run prepare/sign/authorize again before broadcasting a new message', EXIT_CODES.MANUAL_REVIEW);
    }
    if (!PRE_ATTEMPT_STATUSES.includes(journal.status)) {
      fail('DUPLICATE_BROADCAST_BLOCKED', `step ${step.step} already has journal status ${journal.status}; refusing to broadcast again (use receipt/recover)`, EXIT_CODES.MANUAL_REVIEW);
    }
    if (journal.requestHash !== signed.requestHash) {
      fail('SIGNED_REQUEST_MISMATCH', `signed requestHash ${signed.requestHash} does not match current prepared journal requestHash ${journal.requestHash}; re-sign the current request or re-prepare`, EXIT_CODES.MANUAL_REVIEW);
    }
    if (journal.status === 'signed' && journal.externalMessageHashHex && journal.externalMessageHashHex !== signed.externalMessageHashHex) {
      fail('SIGNED_REQUEST_MISMATCH', 'journal already records a different signed message for this request; authorize that exact message or re-prepare/sign', EXIT_CODES.MANUAL_REVIEW);
    }
    if (journal.status === 'authorized') {
      if (journal.externalMessageHashHex !== signed.externalMessageHashHex || journal.signedPayloadHashHex !== verification.signedPayloadHashHex) {
        fail('SIGNED_REQUEST_MISMATCH', 'journal authorization binds a different signed message; re-prepare/sign/authorize', EXIT_CODES.MANUAL_REVIEW);
      }
      if (journal.approvedBy !== authorization.approvedBy || journal.authorizationExpiresAt !== authorization.expiresAt) {
        fail('AUTH_JOURNAL_MISMATCH', 'authorization does not match the journaled single-step approval', EXIT_CODES.MANUAL_REVIEW);
      }
    }
    await requirePriorReceipts(plan, step.step, stateDir);

    const facts = await readFactsImpl(chain, plan);
    const pre = evaluatePreconditions(plan, step, facts);
    if (!allOk(pre)) fail('PRECONDITIONS_NOT_MET', `step ${step.step} preconditions not met at submit time: ${failed(pre).map((c) => c.name).join(', ')}`);
    const sender = facts.senders[step.senderRole];
    if (sender.state === 'active') {
      if (signed.deployed !== true) fail('SENDER_STATE_CHANGED', 'sender was recorded as undeployed but is active now; re-prepare');
      if (Number(sender.seqno) !== Number(signed.seqno)) fail('SEQNO_STALE', `sender seqno is ${sender.seqno}, signed message uses ${signed.seqno}; re-prepare`);
    } else if (sender.state === 'uninitialized') {
      if (signed.deployed !== false || Number(signed.seqno) !== 0) fail('SENDER_STATE_CHANGED', 'sender undeployed but signed record expects an active wallet; re-prepare');
    } else fail('SENDER_STATE_UNUSABLE', `sender account state is ${sender.state}`);
    if (BigInt(sender.balanceNano) < BigInt(step.gateNano)) fail('BALANCE_BELOW_GATE', `sender balance ${sender.balanceNano} is below gate ${step.gateNano}`);
    if (Number(verification.timeout) * 1000 <= now) fail('SIGNED_EXPIRED', 'signed message timeout has passed; re-prepare and sign again');

    // Chain-time anchor for later still-pending analysis.  If unavailable we still
    // allow the broadcast, but recovery will be unable to prove a no-effect expiry
    // (it will stay blocked/unknown rather than use local wall clock).
    let anchor = null;
    try { anchor = await getChainTime(chain); } catch { anchor = null; }

    const attemptId = Math.max(Number(journal.attemptId) || 0, ...(journal.previousAttempts || []).map((a) => Number(a.attemptId) || 0)) + 1;
    const attemptFields = {
      planHash: plan.planHash, step: step.step, id: step.id, from: step.from, requestHash: signed.requestHash,
      attemptId,
      externalMessageHashHex: signed.externalMessageHashHex,
      signedPayloadHashHex: verification.signedPayloadHashHex,
      signedBocBase64: signed.bocBase64,
      bocSha256: sha256Hex(Buffer.from(signed.bocBase64, 'base64')),
      walletVersion: signed.walletVersion,
      publicKeyHex: signed.publicKeyHex,
      seqno: Number(signed.seqno),
      deployed: Boolean(signed.deployed),
      transferHashHex: signed.transferHashHex,
      bodyHashHex: signed.bodyHashHex,
      signedTimeout: Number(verification.timeout),
      signedAt: signed.signedAt,
      approvedBy: authorization.approvedBy,
      authorizationExpiresAt: authorization.expiresAt,
      broadcastRequestedAt: nowIso(now),
      broadcastChainTimeSec: anchor ? anchor.nowSec : null,
      broadcastChainSeqno: anchor ? anchor.seqno : null,
    };

    // (1) Global attempt guard FIRST: survives journal deletion/stateDir switching.
    try {
      await appendGuardAttempt({ guardDir: gdir, plan, step, stateDir, attempt: { ...attemptFields, status: 'broadcast-starting', startedAt: nowIso(now) } });
    } catch (error) {
      if (error instanceof ExecError) throw error;
      fail('GUARD_WRITE_FAILED', `cannot persist global attempt guard before broadcast: ${error.code || error.message}; NOT broadcast`, EXIT_CODES.MANUAL_REVIEW);
    }
    // (2) Durable write-ahead journal.  If this fails after the guard attempt was
    // recorded, we do NOT send; the guard forces manual review (never a silent second send).
    const starting = journalWithHistory(journal, 'broadcast-starting', 'write-ahead before sendBoc (guard attempt persisted first)', { ...attemptFields, receipt: undefined, evidence: undefined });
    try {
      validateJournalForPlan(starting, plan, step);
      await writeJournalFile(stateDir, step.step, starting);
    } catch (error) {
      fail('JOURNAL_WRITE_FAILED', `cannot persist write-ahead journal before broadcast (${error.message}); NOT broadcast; guard attempt ${attemptId} exists and requires manual review`, EXIT_CODES.MANUAL_REVIEW);
    }

    // (3) Broadcast exactly once.  Never retried here.
    let response = null; let sendError = null;
    try { response = await chain.sendBoc(signed.bocBase64); } catch (error) { sendError = error; }
    const accepted = !sendError && response?.ok !== false;
    const resultStatus = accepted ? 'broadcast-accepted' : 'broadcast-unknown';
    const patch = {
      ...attemptFields, status: resultStatus,
      ...(sendError ? { sendError: sendError.message } : {}),
      ...(accepted ? { broadcastAcceptedAt: nowIso() } : { broadcastUnknownAt: nowIso(), ...(response?.ok === false ? { response } : {}) }),
    };
    const updated = journalWithHistory(journal, resultStatus, sendError ? 'sendBoc failed/ambiguous; result UNKNOWN — never resend' : accepted ? 'sendBoc accepted; receipt not yet verified' : 'sendBoc returned not-ok; result UNKNOWN — never resend', patch);
    try {
      validateJournalForPlan(updated, plan, step);
      await writeJournalFile(stateDir, step.step, updated);
    } catch (error) {
      // Journal remains broadcast-starting; guard carries the attempt.  Never claim success.
      fail('JOURNAL_WRITE_FAILED', `broadcast was attempted but journal post-write failed (${error.message}); guard attempt ${attemptId} exists; DO NOT resend; run receipt/recover/reconstruct`, EXIT_CODES.MANUAL_REVIEW);
    }
    try { await updateGuardAttempt({ guardDir: gdir, plan, step, attemptId, patch: { status: resultStatus, updatedAt: nowIso() } }); } catch { /* journal remains authoritative; guard attempt exists */ }

    if (accepted) {
      return {
        status: 'broadcast-accepted', ok: true, verified: false, reprepareAllowed: false,
        step: step.step, attemptId, externalMessageHashHex: signed.externalMessageHashHex,
        broadcastAccepted: true, exitCode: EXIT_CODES.OK,
        note: 'sendBoc accepted is ONLY broadcast acceptance, NOT on-chain verification. Run receipt --step N; do not treat this as complete.',
      };
    }
    return {
      status: 'broadcast-unknown', ok: false, verified: false, reprepareAllowed: false,
      step: step.step, attemptId, externalMessageHashHex: signed.externalMessageHashHex,
      error: sendError?.message || 'sendBoc returned not-ok', exitCode: EXIT_CODES.UNKNOWN,
      note: 'UNKNOWN RESULT: never resend. Run receipt/recover; this attempt always blocks prepare/sign/authorize until resolved.',
    };
  } finally {
    await lock.release();
  }
}

// ---------------------------------------------------------------------------
// Receipt evidence (TonCenter v3) — round-3 identity binding, message chains,
// strict recovery classification and read-only reconstruction.
// ---------------------------------------------------------------------------

const TX_HISTORY_LIMIT = 100;
const ANCHOR_SKEW_SEC = 300;
const EXPIRY_SAFETY_MARGIN_SEC = 180;

const b64FromHex = (hex) => Buffer.from(hex, 'hex').toString('base64');

/** The exact internal message cell hash that the reviewed plan step must produce (diagnostic hint only). */
export function expectedInternalHashForStep(step) {
  return expectedInternalMessageHashHex({
    to: step.to.raw,
    valueNano: step.attachNano,
    bounce: step.bounce,
    bodyBoc64: step.body.boc64,
    ...(step.stateInit ? { targetInitBoc64: step.stateInit.boc64 } : {}),
  });
}

async function getChainTime(chain) {
  if (typeof chain?.chainTime !== 'function') {
    fail('CHAIN_TIME_UNAVAILABLE', 'chain adapter does not provide chainTime(); refusing to decide expiry from local wall clock');
  }
  const t = await chain.chainTime();
  if (!t || !Number.isInteger(t.nowSec) || t.nowSec <= 0 || !Number.isInteger(t.seqno) || t.seqno < 0) {
    fail('CHAIN_TIME_UNAVAILABLE', 'chainTime() returned invalid time/seqno');
  }
  return { nowSec: t.nowSec, seqno: t.seqno };
}

/**
 * Fetch newest transactions for an account.  Returns {txs, complete}.
 * `complete=true` only when the provider returned fewer than `limit` entries
 * (i.e. the entire account history was returned); a full page or an object
 * without an explicit complete flag is treated as incomplete.
 */
async function fetchAccountHistory(chain, address, limit = TX_HISTORY_LIMIT) {
  if (typeof chain?.transactionsV3 !== 'function') {
    fail('RPC_V3_UNAVAILABLE', 'chain adapter has no transactionsV3 (TonCenter v3) evidence source');
  }
  const raw = await chain.transactionsV3({ account: address, limit, offset: 0 });
  let txs; let complete;
  if (Array.isArray(raw)) {
    txs = raw;
    complete = raw.length < limit;
  } else if (raw && Array.isArray(raw.transactions)) {
    txs = raw.transactions;
    complete = typeof raw.complete === 'boolean' ? raw.complete : raw.transactions.length < limit;
  } else {
    fail('RPC_BAD_RESPONSE', 'transactionsV3 returned an unexpected shape');
  }
  return { txs, complete: Boolean(complete), fetched: txs.length, limit };
}

function isExternalInLike(tx) {
  const source = tx?.in_msg?.source;
  if (source === null || source === undefined || source === '') return true;
  const norm = normalizeTonAddress(source);
  if (norm === null) return true; // unknown representation; exact-hash path still applies
  return norm === '0:' + '0'.repeat(64);
}

function summarizeTransaction(tx) {
  const desc = tx?.description || {};
  const compute = desc.compute_ph || {};
  const action = desc.action || {};
  const inMsg = tx?.in_msg || {};
  return {
    txHashHex: tx?.hash ? Buffer.from(tx.hash, 'base64').toString('hex') : null,
    hashB64: tx?.hash ?? null,
    lt: tx?.lt !== undefined ? String(tx.lt) : null,
    now: tx?.now ?? null,
    account: tx?.account ? (normalizeTonAddress(tx.account) || tx.account) : null,
    origStatus: tx?.orig_status ?? null,
    endStatus: tx?.end_status ?? null,
    totalFeesNano: tx?.total_fees !== undefined ? String(tx.total_fees) : null,
    exitCode: compute.exit_code ?? null,
    computeSuccess: compute.success ?? null,
    aborted: desc.aborted ?? null,
    bounced: desc.bounced ?? inMsg.bounced ?? null,
    actionSuccess: action.success ?? null,
    actionValid: action.valid ?? null,
    resultCode: action.result_code ?? null,
    totActions: action.tot_actions ?? null,
    msgsCreated: action.msgs_created ?? null,
    inMsg: {
      hash: inMsg.hash ?? null,
      source: inMsg.source ? (normalizeTonAddress(inMsg.source) || inMsg.source) : inMsg.source ?? null,
      destination: inMsg.destination ? (normalizeTonAddress(inMsg.destination) || inMsg.destination) : inMsg.destination ?? null,
      value: inMsg.value ?? null,
      bounce: inMsg.bounce ?? null,
      bounced: inMsg.bounced ?? null,
      bodyHash: inMsg.message_content?.hash ?? null,
      initHash: inMsg.init_state?.hash ?? null,
      opcode: inMsg.opcode ?? null,
    },
    inMsgHashB64: inMsg.hash ?? null,
    outCount: Array.isArray(tx?.out_msgs) ? tx.out_msgs.length : null,
    outMsgs: Array.isArray(tx?.out_msgs)
      ? tx.out_msgs.map((m) => ({
        hash: m.hash ?? null,
        source: m.source ? (normalizeTonAddress(m.source) || m.source) : m.source ?? null,
        destination: m.destination ? (normalizeTonAddress(m.destination) || m.destination) : m.destination ?? null,
        value: m.value ?? null,
        bounce: m.bounce ?? null,
        ihrFee: m.ihr_fee ?? null,
        bodyHash: m.message_content?.hash ?? null,
        initHash: m.init_state?.hash ?? null,
        opcode: m.opcode ?? null,
      }))
      : [],
  };
}

/** Out-message fields (as delivered on chain) must match the reviewed plan step exactly. */
function outMessageMismatchReasons(msg, step) {
  const reasons = [];
  if (!msg) return ['missing out message'];
  if (normalizeTonAddress(msg.source) !== step.from) reasons.push('out message source is not the sender wallet');
  if (normalizeTonAddress(msg.destination) !== step.to.raw) reasons.push('out message destination mismatch');
  if (BigInt(msg.value ?? '-1') !== BigInt(step.attachNano)) reasons.push(`out message value ${String(msg.value)} != attach ${step.attachNano}`);
  if (Boolean(msg.bounce) !== Boolean(step.bounce)) reasons.push('out message bounce flag mismatch');
  if (msg.ihr_fee !== undefined && msg.ihr_fee !== null && BigInt(msg.ihr_fee) !== 0n) reasons.push('non-zero ihr_fee');
  if (msg.message_content?.hash !== b64FromHex(step.body.cellHash)) reasons.push('out message body hash mismatch');
  const expectedInit = step.stateInit ? b64FromHex(step.stateInit.cellHash) : null;
  const actualInit = msg.init_state?.hash || null;
  if (expectedInit !== actualInit) reasons.push(`out message init_state hash mismatch (expected ${expectedInit ? 'StateInit' : 'none'})`);
  return reasons;
}

function txMatchesFingerprint(tx, step) {
  const outs = Array.isArray(tx?.out_msgs) ? tx.out_msgs : [];
  return outs.length === 1 && outMessageMismatchReasons(outs[0], step).length === 0;
}

/**
 * Validate a sender-wallet transaction against the reviewed plan step.
 * The chain out-message hash differs from the pre-send cell hash (validators
 * fill source/fees/lt), so binding uses the exact external hash (or a unique
 * anchored field-match proof) plus every delivered out-message field.
 */
export function validateSenderTransaction(tx, step, expectedInternalHashHex = null) {
  const reasons = [];
  const desc = tx?.description || {};
  const compute = desc.compute_ph || {};
  const action = desc.action || {};
  if (tx?.account && normalizeTonAddress(tx.account) !== step.from) reasons.push('account is not the step sender wallet');
  if (normalizeTonAddress(tx?.in_msg?.destination) !== step.from) reasons.push('in_msg.destination is not the sender wallet');
  if (desc.type !== 'ord') reasons.push(`description.type=${String(desc.type)} is not ord`);
  if (desc.aborted === true) reasons.push('transaction aborted');
  if (desc.bounced === true || tx?.in_msg?.bounced === true) reasons.push('transaction bounced');
  if (compute.success !== true) reasons.push('compute phase not successful');
  if (compute.exit_code !== 0) reasons.push(`compute exit_code=${String(compute.exit_code)}`);
  if (action.success !== true) reasons.push('action phase not successful');
  if (action.valid !== true) reasons.push('action phase not valid');
  if (action.result_code !== undefined && action.result_code !== 0) reasons.push(`action result_code=${String(action.result_code)}`);
  if (action.tot_actions !== undefined && action.tot_actions !== 1) reasons.push(`unexpected action count ${String(action.tot_actions)}`);
  if (action.msgs_created !== undefined && action.msgs_created !== 1) reasons.push(`unexpected msgs_created ${String(action.msgs_created)}`);
  const outMsgs = Array.isArray(tx?.out_msgs) ? tx.out_msgs : [];
  if (outMsgs.length !== 1) reasons.push(`expected exactly one out message, got ${outMsgs.length}`);
  const msg = outMsgs[0] || null;
  if (msg) reasons.push(...outMessageMismatchReasons(msg, step));
  if (expectedInternalHashHex && msg && msg.hash === b64FromHex(expectedInternalHashHex)) {
    // pre-send hash match is only diagnostic; never the binding proof
  }
  return { ok: reasons.length === 0, reasons, outMessageHashB64: msg?.hash ?? null, ...summarizeTransaction(tx) };
}

/**
 * Target-account transaction validation: the message that consumed the sender's
 * on-chain out message must have source=sender wallet, destination=target,
 * exact value/body/StateInit, successful compute+action and (for deployments)
 * an active end state.
 */
export function validateTargetTransaction(tx, step) {
  const reasons = [];
  const desc = tx?.description || {};
  const compute = desc.compute_ph || {};
  const action = desc.action || {};
  const inMsg = tx?.in_msg || {};
  const targetRaw = step.to.raw;
  if (tx?.account && normalizeTonAddress(tx.account) !== targetRaw) reasons.push('target account mismatch');
  if (normalizeTonAddress(inMsg.source) !== step.from) reasons.push('target in_msg.source is not the sender wallet');
  if (normalizeTonAddress(inMsg.destination) !== targetRaw) reasons.push('target in_msg.destination mismatch');
  if (inMsg.value !== undefined && inMsg.value !== null && BigInt(inMsg.value) !== BigInt(step.attachNano)) {
    reasons.push(`target in_msg.value ${String(inMsg.value)} != attach ${step.attachNano}`);
  }
  if (inMsg.message_content?.hash && inMsg.message_content.hash !== b64FromHex(step.body.cellHash)) {
    reasons.push('target in_msg body hash mismatch');
  }
  const expectedInit = step.stateInit ? b64FromHex(step.stateInit.cellHash) : null;
  const actualInit = inMsg.init_state?.hash || null;
  if (expectedInit !== actualInit) reasons.push(`target in_msg init_state hash mismatch (expected ${expectedInit ? 'StateInit' : 'none'})`);
  if (desc.type !== 'ord') reasons.push(`description.type=${String(desc.type)} is not ord`);
  if (desc.aborted === true) reasons.push('target transaction aborted');
  if (desc.bounced === true || inMsg.bounced === true) reasons.push('target transaction bounced');
  if (compute.success !== true) reasons.push('target compute phase not successful');
  if (compute.exit_code !== 0) reasons.push(`target compute exit_code=${String(compute.exit_code)}`);
  if (action.valid === false) reasons.push('target action not valid');
  if (action.success !== true) reasons.push('target action not successful');
  if (action.result_code !== undefined && action.result_code !== 0) reasons.push(`target result_code=${String(action.result_code)}`);
  if (step.stateInit && tx?.end_status !== 'active') reasons.push(`target account end_status=${String(tx?.end_status)} != active`);
  return { ok: reasons.length === 0, reasons, ...summarizeTransaction(tx) };
}

/**
 * Locate a sender-wallet transaction for a step (exported helper; recovery uses
 * the stricter anchored path).  Exact external hash match always wins.  Field-only
 * matches are accepted only when an explicit attempt chain-time anchor is given,
 * exactly one field candidate exists and it is an external-in transaction.
 */
export async function findInboundTransaction(chain, senderAddress, externalMessageHashHex, expectedInternalHashHex = null, step = null, options = {}) {
  const history = await fetchAccountHistory(chain, senderAddress, TX_HISTORY_LIMIT);
  const senderRaw = normalizeTonAddress(senderAddress);
  const extB64 = externalMessageHashHex ? b64FromHex(externalMessageHashHex) : null;
  const txs = history.txs.filter((tx) => !tx?.account || normalizeTonAddress(tx.account) === senderRaw);
  const extMatches = extB64 ? txs.filter((tx) => tx?.in_msg?.hash === extB64) : [];
  if (extMatches.length > 1) {
    return { ok: false, ambiguous: true, matchedByExternal: true, candidateCount: extMatches.length, reasons: ['multiple transactions match the signed external message hash'] };
  }
  if (extMatches.length === 1) {
    const tx = extMatches[0];
    if (!step) return { ok: true, matchedByExternal: true, ...summarizeTransaction(tx) };
    const evidence = validateSenderTransaction(tx, step, expectedInternalHashHex);
    return { ...evidence, matchedByExternal: true, matchedByOutMessageFields: false, externalMessageHashMatched: true };
  }
  if (!step) return null;
  const anchor = Number.isFinite(Number(options?.anchorSec)) ? Number(options.anchorSec) : null;
  if (anchor === null) return { ok: false, ambiguous: true, matchedByExternal: false, reasons: ['field-only match requires an attempt chain-time anchor; refusing to match historical same-content transactions by fields alone'] };
  const fieldMatches = txs.filter((tx) => tx?.in_msg?.hash !== extB64 && txMatchesFingerprint(tx, step)
    && Number.isInteger(Number(tx?.now)) && Number(tx.now) >= anchor - ANCHOR_SKEW_SEC && isExternalInLike(tx));
  if (fieldMatches.length > 1) {
    return { ok: false, ambiguous: true, matchedByExternal: false, candidateCount: fieldMatches.length, reasons: ['multiple transactions match plan out-message fields; cannot uniquely identify this attempt'] };
  }
  if (fieldMatches.length === 1) {
    const evidence = validateSenderTransaction(fieldMatches[0], step, expectedInternalHashHex);
    return { ...evidence, matchedByExternal: false, matchedByOutMessageFields: true, externalMessageHashMatched: false, uniquenessProof: { anchorSec: anchor } };
  }
  return null;
}

/** Validate the target-account transaction that consumed a specific on-chain out-message hash. */
export async function findTargetTransaction(chain, plan, step, match) {
  const expectedB64 = typeof match === 'string'
    ? (/^[0-9a-f]{64}$/i.test(match) ? b64FromHex(match) : match)
    : (match?.outMessageHashB64 || null);
  if (!expectedB64) return null;
  const history = await fetchAccountHistory(chain, step.to.raw, TX_HISTORY_LIMIT);
  const targetRaw = normalizeTonAddress(step.to.raw);
  const cands = history.txs.filter((tx) => normalizeTonAddress(tx?.account) === targetRaw && tx?.in_msg?.hash === expectedB64);
  if (cands.length === 0) return history.complete ? null : { ok: false, missing: true, historyIncomplete: true, reasons: ['target history incomplete; cannot conclude target tx is absent'] };
  if (cands.length > 1) return { ok: false, ambiguous: true, candidateCount: cands.length, reasons: ['multiple target transactions share the expected in_msg hash'] };
  const validation = validateTargetTransaction(cands[0], step);
  return { ...validation, inMsgHashB64: expectedB64 };
}

function signedFromJournal(journal, plan, step) {
  return {
    schema: SIGNED_SCHEMA,
    planHash: plan.planHash,
    requestHash: journal.requestHash,
    signedAt: journal.signedAt,
    step: step.step,
    id: step.id,
    from: step.from,
    to: step.to.raw,
    attachNano: step.attachNano,
    bounce: step.bounce,
    bodyBoc64: step.body.boc64,
    walletVersion: journal.walletVersion,
    publicKeyHex: journal.publicKeyHex,
    seqno: journal.seqno,
    deployed: journal.deployed,
    hasTargetInit: Boolean(step.stateInit),
    timeout: journal.signedTimeout,
    externalMessageHashHex: journal.externalMessageHashHex,
    transferHashHex: journal.transferHashHex,
    bodyHashHex: journal.bodyHashHex,
    bocBase64: journal.signedBocBase64,
  };
}

/** Re-authenticate a journaled broadcast attempt against the locked plan and its BOC. */
async function attemptFromJournal(journal, plan, step) {
  if (!journal || journal.attemptId < 1) return null;
  const required = ['externalMessageHashHex', 'signedPayloadHashHex', 'signedBocBase64', 'bocSha256', 'walletVersion', 'publicKeyHex', 'transferHashHex', 'bodyHashHex'];
  const missing = required.filter((key) => !journal[key]);
  if (missing.length || journal.seqno === undefined || journal.deployed === undefined || !Number.isInteger(journal.signedTimeout)) {
    fail('JOURNAL_ATTEMPT_INCOMPLETE', `journal attempt ${journal.attemptId} is missing ${missing.join(', ') || 'seqno/deployed/timeout'}; automated recovery stopped (manual review)`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (sha256Hex(Buffer.from(journal.signedBocBase64, 'base64')) !== journal.bocSha256) {
    fail('JOURNAL_ATTEMPT_TAMPERED', 'journal signed BOC does not match its recorded bocSha256', EXIT_CODES.MANUAL_REVIEW);
  }
  let verified;
  try {
    verified = await assertSignedMatchesPlan(signedFromJournal(journal, plan, step), plan, { now: null, requireUnexpired: false });
  } catch (error) {
    fail('JOURNAL_ATTEMPT_INVALID', `journal attempt BOC/record failed signed-plan verification: ${error.code || ''} ${error.message}`, EXIT_CODES.MANUAL_REVIEW);
  }
  const v = verified.verification;
  if (v.externalMessageHashHex !== journal.externalMessageHashHex || v.signedPayloadHashHex !== journal.signedPayloadHashHex
      || Number(v.timeout) !== Number(journal.signedTimeout) || Number(v.seqno) !== Number(journal.seqno)
      || Boolean(v.hasInit) !== !Boolean(journal.deployed)
      || v.bodyHash !== journal.transferHashHex) {
    fail('JOURNAL_ATTEMPT_TAMPERED', 'journal attempt fields disagree with the signed BOC/plan; automated recovery stopped', EXIT_CODES.MANUAL_REVIEW);
  }
  return {
    journalBacked: true,
    attemptId: journal.attemptId,
    signed: signedFromJournal(journal, plan, step),
    verification: v,
    timeout: Number(v.timeout),
    externalMessageHashHex: journal.externalMessageHashHex,
    signedPayloadHashHex: journal.signedPayloadHashHex,
    bocSha256: journal.bocSha256,
    broadcastChainTimeSec: Number.isInteger(journal.broadcastChainTimeSec) ? journal.broadcastChainTimeSec : null,
    broadcastChainSeqno: Number.isInteger(journal.broadcastChainSeqno) ? journal.broadcastChainSeqno : null,
  };
}

async function attemptFromSigned(signed, plan, step, journal) {
  const verified = await assertSignedMatchesPlan(signed, plan, { now: null, requireUnexpired: false });
  if (journal && journal.requestHash && signed.requestHash !== journal.requestHash) {
    fail('SIGNED_REQUEST_MISMATCH', 'signed record requestHash does not match the local prepared journal; refusing to treat it as this attempt', EXIT_CODES.MANUAL_REVIEW);
  }
  return {
    journalBacked: false,
    attemptId: journal?.attemptId || 0,
    signed,
    verification: verified.verification,
    timeout: Number(verified.verification.timeout),
    externalMessageHashHex: verified.verification.externalMessageHashHex,
    signedPayloadHashHex: verified.verification.signedPayloadHashHex,
    bocSha256: sha256Hex(Buffer.from(signed.bocBase64, 'base64')),
    broadcastChainTimeSec: Number.isInteger(journal?.broadcastChainTimeSec) ? journal.broadcastChainTimeSec : null,
    broadcastChainSeqno: Number.isInteger(journal?.broadcastChainSeqno) ? journal.broadcastChainSeqno : null,
  };
}

function txTimeSec(tx) {
  const n = Number(tx?.now);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function findNextHop({ chain, hop, currentRawTx }) {
  const outs = Array.isArray(currentRawTx?.out_msgs) ? currentRawTx.out_msgs : [];
  const matching = outs.filter((m) => normalizeTonAddress(m.destination) === normalizeTonAddress(hop.to)
    && (!hop.source || normalizeTonAddress(m.source) === normalizeTonAddress(hop.source))
    && (hop.value === null || hop.value === undefined || (m.value !== null && m.value !== undefined && BigInt(m.value) === BigInt(hop.value))));
  if (matching.length === 0) {
    return { status: 'invalid', reasons: [`no out message matching hop ${hop.label} to ${hop.to}${hop.value ? ` value ${hop.value}` : ''}`] };
  }
  if (matching.length > 1) return { status: 'ambiguous', reasons: [`multiple out messages match hop ${hop.label}`] };
  const out = matching[0];
  const history = await fetchAccountHistory(chain, hop.to, TX_HISTORY_LIMIT);
  const targetRaw = normalizeTonAddress(hop.to);
  const cands = history.txs.filter((tx) => normalizeTonAddress(tx?.account) === targetRaw && tx?.in_msg?.hash === out.hash);
  if (cands.length === 0) {
    if (!history.complete) return { status: 'unknown', reasons: [`downstream history incomplete while looking for hop ${hop.label}`], pendingStage: `downstream:${hop.label}` };
    return { status: 'pending', reasons: [`downstream hop ${hop.label} tx not yet observed (out msg ${out.hash})`], pendingStage: `downstream:${hop.label}`, outMsgHash: out.hash };
  }
  if (cands.length > 1) return { status: 'ambiguous', reasons: [`multiple downstream transactions for hop ${hop.label}`] };
  const tx = cands[0];
  const reasons = [];
  const desc = tx.description || {};
  const compute = desc.compute_ph || {};
  const action = desc.action || {};
  const inMsg = tx.in_msg || {};
  if (normalizeTonAddress(inMsg.source) !== normalizeTonAddress(hop.source || currentRawTx.account)) reasons.push(`hop ${hop.label}: in_msg.source mismatch`);
  if (normalizeTonAddress(inMsg.destination) !== targetRaw) reasons.push(`hop ${hop.label}: in_msg.destination mismatch`);
  if (out.value !== undefined && out.value !== null && inMsg.value !== undefined && inMsg.value !== null && BigInt(inMsg.value) !== BigInt(out.value)) reasons.push(`hop ${hop.label}: in_msg.value mismatch`);
  if (out.message_content?.hash && inMsg.message_content?.hash && out.message_content.hash !== inMsg.message_content.hash) reasons.push(`hop ${hop.label}: in_msg.body hash mismatch`);
  if (desc.type !== 'ord') reasons.push(`hop ${hop.label}: description.type is not ord`);
  if (desc.aborted === true) reasons.push(`hop ${hop.label}: transaction aborted`);
  if (desc.bounced === true || inMsg.bounced === true) reasons.push(`hop ${hop.label}: transaction bounced`);
  if (compute.success !== true || compute.exit_code !== 0) reasons.push(`hop ${hop.label}: compute failed (exit ${String(compute.exit_code)})`);
  if (action.success !== true || action.valid === false) reasons.push(`hop ${hop.label}: action failed`);
  if (tx.end_status !== 'active') reasons.push(`hop ${hop.label}: end_status=${String(tx.end_status)} != active`);
  if (reasons.length) return { status: 'invalid', reasons, evidence: { ...summarizeTransaction(tx), hop: hop.label } };
  return {
    status: 'ok',
    tx,
    evidence: {
      hop: hop.label, from: normalizeTonAddress(hop.source || currentRawTx.account), to: targetRaw,
      outMsgHash: out.hash, outValue: out.value ?? null, outOpcode: out.opcode ?? null,
      ...summarizeTransaction(tx),
    },
  };
}

/**
 * Verify the downstream message chain required by steps 2 and 5:
 *   step 2: JettonMaster mint tx -> internal transfer to treasury JettonWallet tx (0.25 GRAM forward)
 *   step 5: treasury JettonWallet tx -> controller JettonWallet tx -> RoundController notification tx (0.15 GRAM forward)
 * Final balances alone are never accepted; every hop must exist, be uniquely
 * referenced by the previous on-chain out-message hash, and execute successfully.
 */
export async function followDownstreamChain({ chain, plan, step, targetRawTx, targetSummary }) {
  let hops;
  if (step.step === 2) {
    hops = [{ source: step.to.raw, to: plan.addresses.treasuryJettonWallet.raw, value: step.forwardNano, label: 'mint-to-treasury-jetton-wallet' }];
  } else if (step.step === 5) {
    hops = [
      { source: step.to.raw, to: plan.addresses.controllerJettonWallet.raw, value: null, label: 'topup-treasury-wallet-to-controller-wallet' },
      { source: plan.addresses.controllerJettonWallet.raw, to: plan.addresses.roundController.raw, value: step.forwardNano, label: 'topup-controller-wallet-notify-controller' },
    ];
  } else {
    return { required: false, status: 'ok', links: [] };
  }
  let currentRaw = targetRawTx;
  let currentSummary = targetSummary;
  const links = [];
  for (const hop of hops) {
    let result;
    try {
      result = await findNextHop({ chain, hop, currentRawTx: currentRaw });
    } catch (error) {
      return { required: true, status: 'unknown', links, reasons: [`downstream hop ${hop.label} RPC error: ${error.message}`], pendingStage: `downstream:${hop.label}` };
    }
    if (result.status !== 'ok') {
      return { required: true, status: result.status, links, reasons: result.reasons, pendingStage: result.pendingStage || (result.status === 'pending' || result.status === 'unknown' ? `downstream:${hop.label}` : undefined), currentSummary };
    }
    links.push(result.evidence);
    currentRaw = result.tx;
    currentSummary = result.evidence;
  }
  return { required: true, status: 'ok', links };
}

async function evaluateReceiptCore({ plan, step, stepNumber, chain, stateDir, signed = null, now = Date.now(), readFactsImpl = readFacts, guardDir = null }) {
  const gdir = resolveGuardDir(guardDir);
  const journal = await readJournal(stateDir, stepNumber);
  if (journal) validateJournalForPlan(journal, plan, step);

  const baseResult = (status, classification, extra = {}) => ({
    schema: 'a9-v175-exec-evidence/1',
    ok: status === 'receipt-verified',
    verified: status === 'receipt-verified',
    status, classification, step: stepNumber, id: step.id, planHash: plan.planHash,
    exitCode: exitCodeForEvidenceStatus(status),
    reprepareAllowed: status === 'expired-safe-to-reprepare',
    ...extra,
  });

  // Terminal verified receipts are never downgraded (idempotent even if RPC is down).
  if (journal && journal.status === 'receipt-verified') {
    const receipt = journal.receipt;
    if (!receipt || receipt.verified !== true || receipt.senderTx?.ok !== true || receipt.targetTx?.ok !== true
        || !Array.isArray(receipt.post) || receipt.post.length === 0 || receipt.post.some((c) => c.ok !== true)) {
      fail('JOURNAL_FIELD_INVALID', 'receipt-verified journal lacks complete verified evidence; manual review required', EXIT_CODES.MANUAL_REVIEW);
    }
    return baseResult('receipt-verified', 'cached-verified', {
      cached: true, tx: receipt.senderTx, senderTx: receipt.senderTx, targetTx: receipt.targetTx,
      downstream: receipt.downstream || [], post: receipt.post, receipt,
      attemptId: journal.attemptId, externalMessageHashHex: journal.externalMessageHashHex,
      reasons: [],
    });
  }
  // Terminal failure/manual statuses stay stopped; never auto-cleared to verified.
  if (journal && (journal.status === 'invalid' || journal.status === 'manual-review')) {
    return baseResult(journal.status, journal.classification || 'persisted-terminal', {
      cached: true, reasons: journal.evidence?.reasons || (journal.manualReason ? [journal.manualReason] : []),
      evidence: journal.evidence || null, tx: journal.evidence?.senderTx || null,
      senderTx: journal.evidence?.senderTx || null, targetTx: journal.evidence?.targetTx || null,
      attemptId: journal.attemptId, externalMessageHashHex: journal.externalMessageHashHex,
      post: journal.evidence?.post || null,
    });
  }

  let guard = null;
  try { guard = await readGuard(gdir, plan.planHash, stepNumber); } catch (error) { throw error; }

  const persistAndReturn = async (status, classification, extra = {}, { note = null, patch = {} } = {}) => {
    const result = baseResult(status, classification, extra);
    if (journal) {
      const current = journal.status;
      const canWrite = current !== 'receipt-verified' && current !== 'invalid' && current !== 'manual-review'
        && !(PRE_ATTEMPT_STATUSES.includes(current) && status !== 'receipt-verified');
      if (canWrite && current !== status) {
        const next = journalWithHistory(journal, status, note || `evidence: ${status}`, {
          ...patch, evidence: extra.evidence || null,
          ...(extra.classification ? { classification: extra.classification } : {}),
        });
        validateJournalForPlan(next, plan, step);
        await writeJournalFile(stateDir, step.step, next);
        result.journalUpdated = true;
      }
    }
    return result;
  };

  if (!journal && guard && guard.attempts.length > 0) {
    return baseResult('manual-review', 'journal-missing-guard-attempts', {
      reasons: [`local journal is missing but the global attempt guard records ${guard.attempts.length} broadcast attempt(s); refusing automatic recovery/first-run. Run reconstruct --step ${stepNumber} --json for read-only evidence`],
      journalMissing: true,
      guardAttempts: guard.attempts.map((a) => ({ attemptId: a.attemptId, externalMessageHashHex: a.externalMessageHashHex, stateDir: a.stateDir, status: a.status, startedAt: a.startedAt })),
    });
  }
  let attempt = null;
  // A pre-broadcast journal (prepared/signed/authorized) has no active broadcast
  // attempt even if an earlier expired-safe attempt is archived on it
  // (previousAttempts / attemptId counter).  Only an explicit signed record passed
  // by the caller may then be checked as evidence.
  const preAttempt = Boolean(journal && PRE_ATTEMPT_STATUSES.includes(journal.status));
  if (journal && journal.attemptId >= 1 && !preAttempt) {
    attempt = await attemptFromJournal(journal, plan, step);
  } else if (signed) {
    attempt = await attemptFromSigned(signed, plan, step, journal);
  }

  if (journal && guard && guard.attempts.length > 0) {
    const covers = journalCoversGuard(journal, guard);
    if (!covers.ok) {
      return persistAndReturn('manual-review', 'guard-journal-desync', { reasons: [covers.reason], guardCovers: false, evidence: { evidence: { reasons: [covers.reason] } } }, { note: 'guard/journal desync; manual review required' });
    }
    if (journal.attemptId >= 1) {
      const latest = guard.attempts.reduce((a, b) => (b.attemptId > a.attemptId ? b : a), guard.attempts[0]);
      if (latest.attemptId === journal.attemptId && latest.stateDir !== resolve(stateDir)) {
        return persistAndReturn('manual-review', 'guard-statedir-mismatch', { reasons: [`latest guard attempt stateDir ${latest.stateDir} != current stateDir ${resolve(stateDir)}; stateDir switching is not accepted`] }, { note: 'guard stateDir mismatch' });
      }
    }
  }

  // Read facts / chain time without turning RPC failures into false negatives.
  let facts = null; let factsError = null;
  try { facts = await readFactsImpl(chain, plan); } catch (error) { factsError = error.message; }
  let post = null; let pre = null;
  let postOk = false; let preOk = false;
  if (facts) {
    post = evaluatePostconditions(plan, step, facts);
    postOk = allOk(post);
    pre = evaluatePreconditions(plan, step, facts);
    preOk = allOk(pre);
  }

  // No broadcast attempt: never mutate state; distinguish state-only from not-attempted.
  if (!attempt) {
    if (!facts) {
      return baseResult('unknown', 'facts-rpc-unavailable', { reasons: [`cannot read chain facts: ${factsError}`], rpcError: true, cached: false });
    }
    if (postOk) {
      return baseResult('state-only', 'state-only-no-attempt', {
        post, reasons: ['all postconditions pass but no broadcast attempt/transaction evidence exists for this step; state alone never completes a step'],
      });
    }
    return baseResult('not-attempted', 'no-broadcast-attempt', { post, preOk, reasons: ['no broadcast attempt recorded for this step; nothing to recover'] });
  }

  const anchor = Number.isInteger(attempt.broadcastChainTimeSec) ? attempt.broadcastChainTimeSec : null;
  const expiryBoundary = attempt.timeout + EXPIRY_SAFETY_MARGIN_SEC;

  // Sender history is mandatory evidence for any attempt.
  let senderHist = null; let senderHistError = null;
  try { senderHist = await fetchAccountHistory(chain, step.from, TX_HISTORY_LIMIT); } catch (error) { senderHistError = error.message; }
  if (senderHistError) {
    return persistAndReturn('unknown', 'sender-history-rpc-unavailable', {
      reasons: [`cannot read sender transaction history: ${senderHistError}`], rpcError: true,
      post, failedPostconditions: post ? failed(post).map((c) => c.name) : null,
    }, { note: 'sender history RPC error; result unknown, retry receipt/recover' });
  }
  const senderRaw = normalizeTonAddress(step.from);
  const senderTxs = senderHist.txs.filter((tx) => !tx?.account || normalizeTonAddress(tx.account) === senderRaw);
  const extB64 = b64FromHex(attempt.externalMessageHashHex);
  const extMatches = senderTxs.filter((tx) => tx?.in_msg?.hash === extB64);
  const txAfterAnchor = anchor === null ? [] : senderTxs.filter((tx) => { const t = txTimeSec(tx); return t !== null && t >= anchor - ANCHOR_SKEW_SEC; });
  const bouncedAfterAnchor = txAfterAnchor.filter((tx) => tx?.in_msg?.bounced === true || tx?.description?.bounced === true);
  const fieldMatches = anchor === null ? [] : senderTxs.filter((tx) => tx?.in_msg?.hash !== extB64 && txMatchesFingerprint(tx, step)
    && txTimeSec(tx) !== null && txTimeSec(tx) >= anchor - ANCHOR_SKEW_SEC && txTimeSec(tx) <= attempt.timeout + 900 && isExternalInLike(tx));
  const senderIdentitySummary = (evidence) => ({
    ok: evidence.ok === true, reasons: evidence.reasons || [], matchedBy: evidence.matchedBy || null,
    matchedByExternal: evidence.matchedByExternal === true, matchedByOutMessageFields: evidence.matchedByOutMessageFields === true,
    externalMessageHashMatched: evidence.externalMessageHashMatched === true,
    outMessageHashB64: evidence.outMessageHashB64 || null,
    txHashHex: evidence.txHashHex || null, lt: evidence.lt || null, now: evidence.now ?? null,
    account: evidence.account || null, inMsg: evidence.inMsg || null, outMsgs: evidence.outMsgs || [],
    exitCode: evidence.exitCode ?? null, aborted: evidence.aborted ?? null, actionSuccess: evidence.actionSuccess ?? null,
    uniquenessProof: evidence.uniquenessProof || null,
  });

  let senderEvidence = null;
  if (extMatches.length > 1) {
    return persistAndReturn('manual-review', 'multiple-external-hash-transactions', {
      reasons: [`${extMatches.length} sender transactions match the signed external message hash; cannot uniquely identify this attempt`],
      candidates: extMatches.map((tx) => summarizeTransaction(tx)),
    }, { note: 'multiple exact external-hash transactions; manual review' });
  }
  if (extMatches.length === 1) {
    const validation = validateSenderTransaction(extMatches[0], step);
    const summary = { ...senderIdentitySummary(validation), matchedBy: 'external-hash', matchedByExternal: true, matchedByOutMessageFields: false, externalMessageHashMatched: true };
    if (!validation.ok) {
      return persistAndReturn('invalid', 'sender-tx-executed-invalid', {
        reasons: validation.reasons, senderTx: summary, tx: summary, matchedBy: 'external-hash',
        evidence: { reasons: validation.reasons, senderTx: summary, matchedBy: 'external-hash' },
      }, { note: 'signed external message executed but sender transaction/out-message invalid; manual review' });
    }
    senderEvidence = { ...validation, ...summary, raw: extMatches[0] };
  } else if (fieldMatches.length > 1) {
    return persistAndReturn('manual-review', 'ambiguous-field-candidates', {
      reasons: [`${fieldMatches.length} sender transactions after the attempt anchor match the plan out-message fields; cannot uniquely identify this attempt`],
      candidates: fieldMatches.map((tx) => summarizeTransaction(tx)),
    }, { note: 'multiple field-matching candidates; manual review' });
  } else if (fieldMatches.length === 1) {
    const tx = fieldMatches[0];
    const proofReasons = [];
    const unknowns = [];
    if (!senderHist.complete) unknowns.push('sender transaction history incomplete; cannot prove uniqueness');
    if (anchor === null) unknowns.push('no broadcast chain-time anchor recorded');
    if (txAfterAnchor.length !== 1) proofReasons.push(`sender has ${txAfterAnchor.length} transaction(s) after the attempt anchor; field-only match is not unique`);
    if (!facts) unknowns.push(`chain facts unavailable (${factsError || 'unknown'})`);
    if (proofReasons.length === 0 && unknowns.length === 0) {
      const sf = facts.senders?.[step.senderRole];
      if (attempt.signed.deployed === false) {
        if (!sf || sf.state !== 'active') proofReasons.push('sender wallet is not active although an activation tx candidate exists');
      } else if (!sf || sf.state !== 'active') {
        proofReasons.push('sender wallet is not active');
      } else if (!Number.isInteger(Number(sf.seqno)) || Number(sf.seqno) < Number(attempt.signed.seqno) + 1) {
        proofReasons.push(`sender seqno ${sf?.seqno} does not show a consumed signed seqno ${attempt.signed.seqno}`);
      }
    }
    if (unknowns.length > 0) {
      return persistAndReturn('unknown', 'field-fallback-unproven', { reasons: [...unknowns, ...proofReasons], candidates: [summarizeTransaction(tx)] }, { note: 'field-only candidate lacks complete uniqueness proof; result unknown (blocked)' });
    }
    if (proofReasons.length > 0) {
      return persistAndReturn('manual-review', 'field-fallback-not-unique', { reasons: proofReasons, candidates: [summarizeTransaction(tx)] }, { note: 'field-only candidate failed uniqueness/seqno proof; manual review' });
    }
    const validation = validateSenderTransaction(tx, step);
    const summary = {
      ...senderIdentitySummary(validation), matchedBy: 'out-message-fields', matchedByExternal: false, matchedByOutMessageFields: true,
      externalMessageHashMatched: false, uniquenessProof: { anchorSec: anchor, senderTxsAfterAnchor: txAfterAnchor.length, historyComplete: true },
    };
    if (!validation.ok) {
      return persistAndReturn('invalid', 'sender-tx-invalid', {
        reasons: validation.reasons, senderTx: summary, tx: summary, matchedBy: 'out-message-fields',
        evidence: { reasons: validation.reasons, senderTx: summary, matchedBy: 'out-message-fields' },
      }, { note: 'field-matched sender transaction failed execution/content validation' });
    }
    senderEvidence = { ...validation, ...summary, raw: tx };
  }

  // ----- No sender transaction found: classify pending / unknown / state-only / invalid / expired-safe -----
  if (!senderEvidence) {
    if (!senderHist.complete) {
      return persistAndReturn('unknown', 'sender-history-incomplete', {
        reasons: ['sender transaction history is incomplete (page limit reached); cannot prove absence of a matching tx or safely expire the attempt'],
        post, failedPostconditions: post ? failed(post).map((c) => c.name) : null,
      }, { note: 'incomplete sender history; result unknown (blocked)' });
    }
    if (bouncedAfterAnchor.length > 0) {
      return persistAndReturn('invalid', 'bounced-transaction', {
        reasons: ['sender received a bounced transaction after the attempt anchor; the original execution failed/returned'],
        bouncedTxs: bouncedAfterAnchor.map((tx) => summarizeTransaction(tx)),
        evidence: { reasons: ['bounced'], bouncedTxs: bouncedAfterAnchor.map((tx) => summarizeTransaction(tx)) },
      }, { note: 'bounced tx observed; manual review required (no reprepare)' });
    }
    if (txAfterAnchor.length > 0) {
      return persistAndReturn('manual-review', 'sender-activity-after-anchor', {
        reasons: [`sender has ${txAfterAnchor.length} transaction(s) after the attempt anchor, none matching this attempt (hash normalization/unknown content); manual review required`],
        candidates: txAfterAnchor.map((tx) => summarizeTransaction(tx)),
      }, { note: 'unmatched sender activity after anchor; manual review' });
    }
    if (!facts) {
      return persistAndReturn('unknown', 'facts-rpc-unavailable', { reasons: [`cannot read chain facts: ${factsError}`], rpcError: true }, { note: 'facts RPC unavailable; unknown' });
    }
    if (postOk) {
      return persistAndReturn('state-only', 'state-only', {
        post, reasons: ['all postconditions pass but no sender/target transaction evidence is available for this attempt; state alone never completes a step'],
      }, { note: 'state-only evidence; manual review/receipt required, never complete' });
    }
    let chainNow = null; let timeError = null;
    try { chainNow = await getChainTime(chain); } catch (error) { timeError = error.message; }
    if (!chainNow) {
      return persistAndReturn('unknown', 'chain-time-unavailable', {
        reasons: [`cannot read masterchain time: ${timeError}; refusing to use local wall clock for expiry`], post,
      }, { note: 'chain time unavailable; result unknown (blocked)' });
    }
    if (chainNow.nowSec <= expiryBoundary) {
      return persistAndReturn('pending', 'attempt-not-expired-no-sender-tx', {
        reasons: [`no sender transaction observed yet and signed valid_until ${attempt.timeout} (+${EXPIRY_SAFETY_MARGIN_SEC}s margin) is not exceeded by chain time ${chainNow.nowSec}`],
        chainTimeSec: chainNow.nowSec, chainSeqno: chainNow.seqno, signedValidUntil: attempt.timeout, anchorSec: anchor,
        post, failedPostconditions: post ? failed(post).map((c) => c.name) : null,
        evidence: { reasons: ['attempt not expired / sender tx not observed'], chainTimeSec: chainNow.nowSec, chainSeqno: chainNow.seqno, signedValidUntil: attempt.timeout, anchorSec: anchor },
      }, { note: 'attempt pending; not expired; reprepare blocked, retry receipt/recover' });
    }
    // Expired on chain time: only a complete, anchor-bound, no-effect proof may permit a new attempt.
    const proofFailures = [];
    if (anchor === null) proofFailures.push('no chain-time anchor was recorded at broadcast time');
    else if (anchor > attempt.timeout) proofFailures.push(`chain anchor ${anchor} is after signed valid_until ${attempt.timeout}`);
    if (!preOk) proofFailures.push(`preconditions no longer hold after expiry (${failed(pre || []).map((c) => c.name).join(', ')}); chain state is not provably pre-step`);
    const sf = facts.senders?.[step.senderRole];
    if (attempt.signed.deployed === false) {
      if (!sf || sf.state !== 'uninitialized') proofFailures.push(`sender is no longer uninitialized (state=${sf?.state}, seqno=${sf?.seqno}); a broadcast may have executed`);
    } else if (!sf || sf.state !== 'active' || Number(sf.seqno) !== Number(attempt.signed.seqno)) {
      proofFailures.push(`sender wallet state/seqno changed (state=${sf?.state}, seqno=${sf?.seqno}, signed=${attempt.signed.seqno}); a broadcast may have executed`);
    }
    if (attempt.broadcastChainSeqno === null || !Number.isInteger(attempt.broadcastChainSeqno)) proofFailures.push('broadcast masterchain seqno anchor missing');
    else if (chainNow.seqno <= attempt.broadcastChainSeqno) proofFailures.push(`masterchain head seqno ${chainNow.seqno} has not advanced past broadcast seqno ${attempt.broadcastChainSeqno}`);
    if (!guard || guard.attempts.length === 0) {
      proofFailures.push('global attempt guard is missing; cannot corroborate this attempt');
    } else {
      const latest = guard.attempts.reduce((a, b) => (b.attemptId > a.attemptId ? b : a), guard.attempts[0]);
      if (latest.attemptId !== attempt.attemptId) proofFailures.push(`guard latest attemptId ${latest.attemptId} != journal attemptId ${attempt.attemptId}`);
      else if (latest.externalMessageHashHex !== attempt.externalMessageHashHex || latest.signedPayloadHashHex !== attempt.signedPayloadHashHex || latest.bocSha256 !== attempt.bocSha256) {
        proofFailures.push('guard attempt hashes do not match the journaled signed BOC');
      } else if (latest.stateDir !== resolve(stateDir)) {
        proofFailures.push(`guard attempt stateDir ${latest.stateDir} != current stateDir ${resolve(stateDir)}`);
      } else if (latest.broadcastChainTimeSec !== undefined && latest.broadcastChainTimeSec !== anchor) {
        proofFailures.push('guard broadcast chain-time anchor differs from journal');
      }
    }
    if (proofFailures.length === 0) {
      const proof = {
        chainTimeSec: chainNow.nowSec, chainSeqno: chainNow.seqno, signedValidUntil: attempt.timeout,
        expiryMarginSec: EXPIRY_SAFETY_MARGIN_SEC, anchorSec: anchor, anchorSeqno: attempt.broadcastChainSeqno,
        senderHistoryComplete: true, senderTxsAfterAnchor: 0, senderState: sf?.state, senderSeqno: sf?.seqno,
        preconditionsStillHold: true, noPostconditionEffect: !postOk, guardAttemptId: attempt.attemptId,
      };
      return persistAndReturn('expired-safe-to-reprepare', 'expired-no-effect-proven', {
        reasons: ['chain time passed signed valid_until + safety margin; complete sender history shows no tx after the anchor; wallet state/seqno unchanged; preconditions still hold; global guard corroborates the attempt'],
        proof, chainTimeSec: chainNow.nowSec, signedValidUntil: attempt.timeout, anchorSec: anchor, post,
        evidence: { reasons: ['expired-no-effect-proven'], proof, post },
      }, { note: 'expired with complete no-effect proof; a fresh prepare/sign/authorize may be started', patch: { proof } });
    }
    return persistAndReturn('expired-unconfirmed', 'expired-but-not-proven', {
      reasons: ['signed message is past expiry on chain time, but safe no-effect proof is incomplete; reprepare BLOCKED', ...proofFailures],
      proofFailures, chainTimeSec: chainNow.nowSec, signedValidUntil: attempt.timeout, anchorSec: anchor, post,
      evidence: { reasons: proofFailures, chainTimeSec: chainNow.nowSec, signedValidUntil: attempt.timeout, anchorSec: anchor, post },
    }, { note: 'expired but cannot prove no-effect; manual review, no reprepare' });
  }

  // ----- Sender evidence is valid: require target tx + downstream chain + postconditions -----
  if (!facts) {
    return persistAndReturn('unknown', 'facts-rpc-unavailable', {
      reasons: [`sender tx confirmed but chain facts unavailable: ${factsError}`], senderTx: senderIdentitySummary(senderEvidence), rpcError: true,
    }, { note: 'facts RPC error after sender confirmation; result unknown (blocked)' });
  }
  let targetHist = null; let targetHistError = null;
  try { targetHist = await fetchAccountHistory(chain, step.to.raw, TX_HISTORY_LIMIT); } catch (error) { targetHistError = error.message; }
  if (targetHistError) {
    return persistAndReturn('unknown', 'target-history-rpc-unavailable', {
      reasons: [`sender tx confirmed but cannot read target history: ${targetHistError}`], senderTx: senderIdentitySummary(senderEvidence),
      pendingStage: 'target-history', rpcError: true,
    }, { note: 'target history RPC error after sender confirmation; pending/unknown, blocked' });
  }
  const targetRaw = normalizeTonAddress(step.to.raw);
  const targetCands = targetHist.txs.filter((tx) => normalizeTonAddress(tx?.account) === targetRaw && tx?.in_msg?.hash === senderEvidence.outMessageHashB64);
  if (targetCands.length === 0) {
    if (bouncedAfterAnchor.length > 0) {
      return persistAndReturn('invalid', 'bounced-before-target-index', {
        reasons: ['sender tx confirmed; sender history shows a bounced message after anchor and target tx is absent; execution failed/returned'],
        senderTx: senderIdentitySummary(senderEvidence), bouncedTxs: bouncedAfterAnchor.map((tx) => summarizeTransaction(tx)),
      }, { note: 'bounced; manual review (no reprepare)' });
    }
    if (!targetHist.complete) {
      return persistAndReturn('unknown', 'target-history-incomplete', {
        reasons: ['sender tx confirmed, target tx not found and target history is incomplete; cannot conclude target absence'],
        senderTx: senderIdentitySummary(senderEvidence), pendingStage: 'target-tx', post,
      }, { note: 'target history incomplete; unknown, blocked' });
    }
    return persistAndReturn('pending', 'sender-confirmed-target-pending', {
      reasons: ['sender transaction confirmed with matching external hash/out-message fields, but target-account transaction is not yet observed; waiting for target confirmation (never reprepare)'],
      senderTx: senderIdentitySummary(senderEvidence), pendingStage: 'target-tx',
      pendingSince: journal?.pendingAt || nowIso(now), post, failedPostconditions: post ? failed(post).map((c) => c.name) : null,
      evidence: { reasons: ['sender-confirmed-target-pending'], senderTx: senderIdentitySummary(senderEvidence), pendingStage: 'target-tx', post },
    }, { note: 'sender tx confirmed; target pending; NEVER expired-unconfirmed/reprepare' });
  }
  if (targetCands.length > 1) {
    return persistAndReturn('manual-review', 'multiple-target-transactions', {
      reasons: [`${targetCands.length} target transactions reference the sender out-message hash; cannot uniquely identify the target execution`],
      senderTx: senderIdentitySummary(senderEvidence), candidates: targetCands.map((tx) => summarizeTransaction(tx)),
    }, { note: 'multiple target candidates; manual review' });
  }
  const targetRawTx = targetCands[0];
  const targetValidation = validateTargetTransaction(targetRawTx, step);
  const targetSummary = { ...targetValidation, inMsgHashB64: senderEvidence.outMessageHashB64 };
  if (!targetValidation.ok) {
    return persistAndReturn('invalid', 'target-tx-executed-invalid', {
      reasons: targetValidation.reasons, senderTx: senderIdentitySummary(senderEvidence), targetTx: targetSummary, tx: targetSummary,
      evidence: { reasons: targetValidation.reasons, senderTx: senderIdentitySummary(senderEvidence), targetTx: targetSummary },
    }, { note: 'target tx found but execution/content invalid; manual review (no reprepare)' });
  }

  let downstream;
  try {
    downstream = await followDownstreamChain({ chain, plan, step, targetRawTx, targetSummary });
  } catch (error) {
    return persistAndReturn('unknown', 'downstream-rpc-unavailable', {
      reasons: [`downstream message-chain verification failed: ${error.message}`], senderTx: senderIdentitySummary(senderEvidence), targetTx: targetSummary,
    }, { note: 'downstream RPC error; unknown, blocked' });
  }
  if (downstream.status !== 'ok') {
    const common = {
      reasons: downstream.reasons || [`downstream chain status ${downstream.status}`],
      senderTx: senderIdentitySummary(senderEvidence), targetTx: targetSummary, downstream: { required: downstream.required !== false, links: downstream.links || [], status: downstream.status },
      pendingStage: downstream.pendingStage,
    };
    if (downstream.status === 'pending') {
      return persistAndReturn('pending', 'target-confirmed-downstream-pending', common, { note: 'target confirmed; downstream hop pending; waiting (never reprepare)' });
    }
    if (downstream.status === 'unknown') {
      return persistAndReturn('unknown', 'downstream-unknown', common, { note: 'downstream evidence unknown/incomplete; blocked' });
    }
    if (downstream.status === 'ambiguous') {
      return persistAndReturn('manual-review', 'downstream-ambiguous', common, { note: 'ambiguous downstream message chain; manual review' });
    }
    return persistAndReturn('invalid', 'downstream-invalid', common, { note: 'downstream message chain invalid; manual review (no reprepare)' });
  }

  if (!postOk) {
    return persistAndReturn('manual-review', 'postconditions-mismatch', {
      reasons: [`transaction evidence/message chain executed, but postconditions are not all satisfied: ${failed(post).map((c) => c.name).join(', ')}`],
      failedPostconditions: failed(post).map((c) => c.name), post,
      senderTx: senderIdentitySummary(senderEvidence), targetTx: targetSummary, downstream: { required: downstream.required !== false, links: downstream.links || [] },
      evidence: { reasons: ['postconditions-mismatch'], failedPostconditions: failed(post).map((c) => c.name), post, senderTx: senderIdentitySummary(senderEvidence), targetTx: targetSummary, downstream },
    }, { note: 'postconditions mismatch after executed tx; manual review (never verified, no reprepare)' });
  }

  const chainNow = await (async () => { try { return await getChainTime(chain); } catch { return null; } })();
  const receipt = {
    schema: 'a9-v175-step-receipt/1',
    verified: true, verifiedAt: nowIso(now), step: step.step, id: step.id, planHash: plan.planHash,
    attemptId: attempt.attemptId,
    senderTx: senderIdentitySummary(senderEvidence),
    targetTx: targetSummary,
    downstream: downstream.links || [],
    post,
    masterchainSeqno: facts.masterchainSeqno,
    chainTimeSec: chainNow?.nowSec ?? null,
    expectedInternalMessageHashHintHex: expectedInternalHashForStep(step),
    matchedBy: senderEvidence.matchedBy,
    note: 'sender tx + target tx + downstream message chain (steps 2/5) + all postconditions verified',
  };
  const attemptPatch = attempt.journalBacked ? {} : {
    attemptId: attempt.attemptId || 1,
    requestHash: attempt.signed.requestHash,
    externalMessageHashHex: attempt.externalMessageHashHex,
    signedPayloadHashHex: attempt.signedPayloadHashHex,
    signedBocBase64: attempt.signed.bocBase64,
    bocSha256: attempt.bocSha256,
    walletVersion: attempt.signed.walletVersion,
    publicKeyHex: attempt.signed.publicKeyHex,
    seqno: Number(attempt.signed.seqno),
    deployed: Boolean(attempt.signed.deployed),
    transferHashHex: attempt.signed.transferHashHex,
    bodyHashHex: attempt.signed.bodyHashHex,
    signedTimeout: Number(attempt.signed.timeout),
    signedAt: attempt.signed.signedAt,
    broadcastRequestedAt: null,
    broadcastChainTimeSec: null,
    broadcastChainSeqno: null,
  };
  const result = await persistAndReturn('receipt-verified', 'sender+target+downstream+postconditions-verified', {
    receipt, tx: senderIdentitySummary(senderEvidence), senderTx: senderIdentitySummary(senderEvidence), targetTx: targetSummary,
    downstream: downstream.links || [], post, attemptId: attempt.attemptId, externalMessageHashHex: attempt.externalMessageHashHex,
    reasons: [],
  }, {
    note: 'receipt verified: sender tx, target tx, downstream message chain and postconditions all OK',
    patch: { ...attemptPatch, receipt, broadcastChainTimeSec: attempt.broadcastChainTimeSec, broadcastChainSeqno: attempt.broadcastChainSeqno },
  });
  if (attempt.journalBacked) {
    try { await updateGuardAttempt({ guardDir: gdir, plan, step, attemptId: attempt.attemptId, patch: { status: 'receipt-verified', verifiedAt: nowIso(now) } }); } catch { /* journal is authoritative */ }
  }
  return result;
}

async function verifyReceiptLocked({ plan, stepNumber, chain, stateDir, signed = null, waitSeconds = 0, pollSeconds = 5, now = () => Date.now(), readFactsImpl = readFacts, guardDir = null, sleepImpl = sleep }) {
  const step = plan.steps.find((s) => s.step === stepNumber);
  if (!step) fail('UNKNOWN_STEP', `step ${stepNumber} is not in the plan`);
  const started = now();
  let last = null;
  for (;;) {
    last = await evaluateReceiptCore({ plan, step, stepNumber, chain, stateDir, signed, now: now(), readFactsImpl, guardDir });
    if (last.verified === true) return last;
    if (['invalid', 'manual-review', 'state-only', 'expired-unconfirmed', 'not-attempted'].includes(last.status)) break;
    if (now() - started >= waitSeconds * 1000) break;
    await sleepImpl(pollSeconds * 1000);
  }
  return last;
}

/**
 * Verify the receipt for step N.  Success requires a matching sender tx, a
 * successful target tx, the downstream message chain for steps 2/5 and every
 * postcondition.  State-only/pending/unknown/invalid/manual-review are never
 * "ok" and never unlock the next step.
 */
export async function verifyReceipt({
  plan, stepNumber, chain, stateDir, signed = null, waitSeconds = 0, pollSeconds = 5,
  now = () => Date.now(), readFactsImpl = readFacts, guardDir = null, sleepImpl = sleep,
}) {
  const gdir = resolveGuardDir(guardDir);
  const lock = await acquireSafeStepLock({ guardDir: gdir, planHash: plan.planHash, step: stepNumber, command: 'receipt' });
  try {
    return await verifyReceiptLocked({ plan, stepNumber, chain, stateDir, signed, waitSeconds, pollSeconds, now, readFactsImpl, guardDir: gdir, sleepImpl });
  } finally {
    await lock.release();
  }
}

/**
 * Recovery: one-shot evidence evaluation.  Never sends; only a proven
 * no-effect expiry (chain time + complete anchored history + unchanged
 * wallet/preconditions + global guard) returns reprepareAllowed:true with
 * status expired-safe-to-reprepare.  A confirmed sender tx with missing target
 * is `pending` forever and can never become `expired-unconfirmed`.
 */
export async function recoverStep({
  plan, stepNumber, chain, stateDir, now = Date.now(), readFactsImpl = readFacts, guardDir = null,
}) {
  const step = plan.steps.find((s) => s.step === stepNumber);
  if (!step) fail('UNKNOWN_STEP', `step ${stepNumber} is not in the plan`);
  const gdir = resolveGuardDir(guardDir);
  const lock = await acquireSafeStepLock({ guardDir: gdir, planHash: plan.planHash, step: stepNumber, command: 'recover' });
  try {
    const result = await evaluateReceiptCore({ plan, step, stepNumber, chain, stateDir, signed: null, now, readFactsImpl, guardDir: gdir });
    const nextAction = result.verified ? 'complete (receipt-verified)'
      : result.status === 'pending' ? 'wait and re-run receipt/recover later; never resend or reprepare'
      : result.status === 'unknown' ? 'retry read-only receipt/recover or inspect RPC; never resend or reprepare'
      : result.status === 'expired-safe-to-reprepare' ? 'prior attempt proven expired with no effect; run prepare -> sign -> authorize for a new attempt (fresh signature/authorization required)'
      : result.status === 'expired-unconfirmed' ? 'manual review required; reprepare is BLOCKED'
      : result.status === 'state-only' ? 'state matches but no tx evidence; manual review required, never complete'
      : result.status === 'not-attempted' ? 'no broadcast attempt recorded; nothing to recover'
      : result.status === 'invalid' ? 'invalid execution/evidence; manual review, never complete/reprepare'
      : result.status === 'manual-review' ? 'manual review required; never complete/reprepare'
      : 'inspect result';
    return { ...result, nextAction };
  } finally {
    await lock.release();
  }
}

/**
 * Read-only chain reconstruction for missing/corrupt journals: never writes a
 * journal, never locks, never sends.  Uses the signed BOC from --signed, the
 * global attempt guard and raw chain history to show what happened and what
 * manual review is required.
 */
export async function reconstructStep({
  plan, stepNumber, chain, stateDir, signed = null, now = Date.now(), readFactsImpl = readFacts, guardDir = null,
}) {
  const step = plan.steps.find((s) => s.step === stepNumber);
  if (!step) fail('UNKNOWN_STEP', `step ${stepNumber} is not in the plan`);
  const gdir = resolveGuardDir(guardDir);
  let journalInfo;
  let journal = null;
  try {
    journal = await readJournal(stateDir, stepNumber);
    if (journal) validateJournalForPlan(journal, plan, step);
    journalInfo = journal ? { exists: true, status: journal.status, attemptId: journal.attemptId, planHash: journal.planHash, updatedAt: journal.updatedAt || null } : { exists: false };
  } catch (error) {
    journalInfo = { exists: null, error: error.code || 'JOURNAL_ERROR', message: error.message };
    journal = null;
  }
  let guard = null;
  let guardInfo;
  try {
    guard = await readGuard(gdir, plan.planHash, stepNumber);
    guardInfo = guard ? { exists: true, attempts: guard.attempts.map((a) => ({ attemptId: a.attemptId, externalMessageHashHex: a.externalMessageHashHex, signedPayloadHashHex: a.signedPayloadHashHex, stateDir: a.stateDir, status: a.status, startedAt: a.startedAt })) } : { exists: false };
  } catch (error) {
    guardInfo = { exists: null, error: error.code || 'GUARD_ERROR', message: error.message };
  }
  let facts = null; let factsError = null;
  try { facts = await readFactsImpl(chain, plan); } catch (error) { factsError = error.message; }
  let chainNow = null; let timeError = null;
  try { chainNow = await getChainTime(chain); } catch (error) { timeError = error.message; }
  const extHashes = new Set();
  if (journal?.externalMessageHashHex) extHashes.add(journal.externalMessageHashHex);
  if (signed?.externalMessageHashHex) extHashes.add(signed.externalMessageHashHex);
  for (const a of guard?.attempts || []) extHashes.add(a.externalMessageHashHex);
  let senderHist = null; let senderHistError = null;
  try { senderHist = await fetchAccountHistory(chain, step.from, TX_HISTORY_LIMIT); } catch (error) { senderHistError = error.message; }
  let targetHist = null; let targetHistError = null;
  try { targetHist = await fetchAccountHistory(chain, step.to.raw, TX_HISTORY_LIMIT); } catch (error) { targetHistError = error.message; }
  const senderRaw = normalizeTonAddress(step.from);
  const targetRaw = normalizeTonAddress(step.to.raw);
  const senderTxs = senderHist ? senderHist.txs.filter((tx) => !tx?.account || normalizeTonAddress(tx.account) === senderRaw) : [];
  const targetTxs = targetHist ? targetHist.txs.filter((tx) => normalizeTonAddress(tx?.account) === targetRaw) : [];
  const senderExt = senderTxs.filter((tx) => extHashes.has(tx?.in_msg?.hash));
  const senderField = senderTxs.filter((tx) => txMatchesFingerprint(tx, step));
  const targetFromSender = targetTxs.filter((tx) => normalizeTonAddress(tx?.in_msg?.source) === senderRaw || senderTxs.some((s) => s?.out_msgs?.some((m) => m.hash === tx?.in_msg?.hash)));
  const post = facts ? evaluatePostconditions(plan, step, facts) : null;
  const pre = facts ? evaluatePreconditions(plan, step, facts) : null;
  const postOk = post ? allOk(post) : false;
  const senderTxOk = senderExt.length === 1 && validateSenderTransaction(senderExt[0], step).ok === true;
  const targetCand = senderExt.length === 1 && senderExt[0].out_msgs?.[0]?.hash
    ? targetTxs.find((tx) => tx?.in_msg?.hash === senderExt[0].out_msgs[0].hash) : null;
  const targetOk = targetCand ? validateTargetTransaction(targetCand, step).ok === true : false;
  let assessment;
  if (journalInfo.exists === null) {
    assessment = { status: 'manual-review', reason: 'journal corrupt/unreadable; do not auto-resume', reprepareAllowed: false };
  } else if (journalInfo.exists === false && guardInfo.exists === true && guardInfo.attempts?.length) {
    assessment = { status: 'manual-review', reason: 'journal missing but global attempt guard records broadcast attempt(s); do not treat as first run', reprepareAllowed: false };
  } else if (journalInfo.exists === false && guardInfo.exists === false) {
    assessment = { status: 'no-journal-no-attempt', reason: 'no journal and no global attempt guard record; if chain preconditions hold this could be a first run, but reconstruct is read-only — run prepare only after separate confirmation', reprepareAllowed: false };
  } else if (postOk && senderTxOk && targetOk) {
    assessment = { status: 'chain-evidence-looks-complete-but-journal-needs-repair', reason: 'sender tx + target tx + postconditions observed on chain; manual repair/verification required because this command never writes journals', reprepareAllowed: false };
  } else if (senderExt.length > 1 || senderField.length > 1) {
    assessment = { status: 'manual-review', reason: 'multiple candidate transactions; cannot uniquely identify the attempt', reprepareAllowed: false };
  } else if (senderExt.length === 1 || senderField.length === 1) {
    assessment = { status: 'manual-review', reason: 'candidate sender tx exists on chain but journal is missing/corrupt or target/postconditions incomplete; manual review required, never first-run/reprepare', reprepareAllowed: false };
  } else if (guardInfo.exists === true && guardInfo.attempts?.length) {
    assessment = { status: 'manual-review', reason: 'attempt guard exists but no matching sender tx found in fetched history; manual review (do not re-run)', reprepareAllowed: false };
  } else {
    assessment = { status: journal ? 'journal-present' : 'unknown', reason: 'see journal/guard/chain details', reprepareAllowed: false };
  }
  return {
    schema: 'a9-v175-reconstruct/1', readOnly: true, step: stepNumber, id: step.id, planHash: plan.planHash, at: nowIso(now),
    journal: journalInfo, guard: guardInfo,
    chain: {
      globalId: facts?.globalId ?? null, masterchainSeqno: facts?.masterchainSeqno ?? null, chainTime: chainNow, timeError,
      factsError, preconditions: pre, postconditions: post,
      senderHistory: senderHist ? { fetched: senderHist.fetched, complete: senderHist.complete, error: null } : { error: senderHistError },
      targetHistory: targetHist ? { fetched: targetHist.fetched, complete: targetHist.complete, error: null } : { error: targetHistError },
      senderExtHashMatches: senderExt.map((tx) => summarizeTransaction(tx)),
      senderFieldMatches: senderField.slice(0, 20).map((tx) => summarizeTransaction(tx)),
      targetRecentFromSender: targetFromSender.slice(0, 20).map((tx) => summarizeTransaction(tx)),
    },
    assessment,
    recommendedManualActions: [
      assessment.reason,
      'Do NOT delete or recreate the journal; do NOT switch stateDir to bypass the guard; do NOT broadcast the old signed BOC manually.',
      'Preserve guard/journal/signed files as evidence (0600); inspect the listed tx hashes on a trusted explorer/TonCenter; decide manually whether the step executed.',
      'If chain evidence is complete and verified, restore the journal from a secure backup or record a reviewed resolution; if not executed and no in-flight risk is proven, follow the documented manual re-init procedure.',
    ],
  };
}


// ---------------------------------------------------------------------------
// CLI: machine-readable JSON + unambiguous exit codes
//   0 verified / operation itself completed (prepare/sign/authorize/submit accepted)
//   3 pending / not-attempted (waiting; NOT complete)
//   4 result unknown (RPC/ambiguity; NOT complete)
//   5 manual review required / invalid / state-only / expired-unconfirmed (NOT complete)
//   6 expired-safe-to-reprepare (only state that allows a fresh prepare cycle)
//   2 usage / input / plan / execution error
// ---------------------------------------------------------------------------

function printChecks(checks, write = console.log) {
  for (const c of checks || []) {
    write(`   ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.ok ? '' : c.detail ? ` — ${typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail)}` : ''}`);
  }
}

function resolveStateDir(values, env) {
  const stateDir = resolve(REPO, values['state-dir'] || DEFAULT_STATE_DIR);
  if (isInsideRepoTree(REPO, stateDir)) {
    const rel = relative(REPO, stateDir).split('\\').join('/');
    if (!(rel === 'output' || rel.startsWith('output/'))) {
      fail('UNSAFE_STATE_DIR', `stateDir ${stateDir} is inside the git working tree but not under gitignored output/; journals/signed BOCs must never be written into tracked paths`, EXIT_CODES.EXEC_ERROR);
    }
  }
  return stateDir;
}

function isInsideRepoTree(repo, target) {
  const rel = relative(repo, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function resolveOutputPath(values, key, fallback) {
  return values[key] ? resolve(REPO, values[key]) : fallback;
}

async function assertGuardConsistentForPreAttempt({ plan, step, stateDir, journal, guardDir }) {
  const guard = await readGuard(guardDir, plan.planHash, step.step);
  if (guard && guard.attempts.length > 0) {
    const covers = journalCoversGuard(journal, guard);
    if (!covers.ok) fail('GUARD_JOURNAL_DESYNC', `global attempt guard and local journal disagree (${covers.reason}); refusing pre-broadcast operation`, EXIT_CODES.MANUAL_REVIEW);
    const latest = guard.attempts.reduce((a, b) => (b.attemptId > a.attemptId ? b : a), guard.attempts[0]);
    if (latest.stateDir !== resolve(stateDir)) {
      fail('GUARD_STATEDIR_MISMATCH', `latest attempt was recorded from stateDir ${latest.stateDir}; refusing operation from ${resolve(stateDir)}`, EXIT_CODES.MANUAL_REVIEW);
    }
  }
  return guard;
}

async function recordSignedJournal({ plan, step, request, signed, stateDir, guardDir }) {
  const { verification } = await assertSignedMatchesPlan(signed, plan, { now: null, requireUnexpired: false });
  const gdir = resolveGuardDir(guardDir);
  const lock = await acquireSafeStepLock({ guardDir: gdir, planHash: plan.planHash, step: step.step, command: 'sign' });
  try {
    const journal = await readJournal(stateDir, step.step);
    if (!journal) fail('JOURNAL_MISSING_RUN_PREPARE', `step ${step.step} has no prepared journal; run prepare first`, EXIT_CODES.MANUAL_REVIEW);
    validateJournalForPlan(journal, plan, step);
    if (journal.status === 'authorized') fail('STEP_ALREADY_AUTHORIZED', `step ${step.step} is already authorized; submit that exact signed message or re-prepare after an approved recovery`, EXIT_CODES.MANUAL_REVIEW);
    if (!PRE_ATTEMPT_STATUSES.includes(journal.status)) fail('STEP_ALREADY_ATTEMPTED', `step ${step.step} journal status is ${journal.status}; cannot sign/overwrite it`, EXIT_CODES.MANUAL_REVIEW);
    if (journal.requestHash !== request.requestHash || signed.requestHash !== request.requestHash) {
      fail('SIGNED_REQUEST_MISMATCH', 'signed requestHash does not match the current prepared journal requestHash', EXIT_CODES.MANUAL_REVIEW);
    }
    await assertGuardConsistentForPreAttempt({ plan, step, stateDir, journal, guardDir: gdir });
    const next = journalWithHistory(journal, 'signed', 'offline signature recorded (not broadcast)', {
      requestHash: signed.requestHash,
      externalMessageHashHex: signed.externalMessageHashHex,
      signedPayloadHashHex: verification.signedPayloadHashHex,
      signedBocBase64: signed.bocBase64,
      bocSha256: sha256Hex(Buffer.from(signed.bocBase64, 'base64')),
      walletVersion: signed.walletVersion,
      publicKeyHex: signed.publicKeyHex,
      seqno: Number(signed.seqno),
      deployed: Boolean(signed.deployed),
      transferHashHex: signed.transferHashHex,
      bodyHashHex: signed.bodyHashHex,
      signedTimeout: Number(verification.timeout),
      signedAt: signed.signedAt,
      approvedBy: null,
      authorizationExpiresAt: null,
      broadcastRequestedAt: null,
      broadcastChainTimeSec: null,
      broadcastChainSeqno: null,
    });
    validateJournalForPlan(next, plan, step);
    await writeJournalFile(stateDir, step.step, next);
    return next;
  } finally {
    await lock.release();
  }
}

async function recordAuthorizedJournal({ plan, step, signed, authorization, stateDir, guardDir }) {
  const { verification } = await assertSignedMatchesPlan(signed, plan, { now: null, requireUnexpired: false });
  assertAuthorizationMatches({ authorization, signed, plan, now: Date.now() });
  const gdir = resolveGuardDir(guardDir);
  const lock = await acquireSafeStepLock({ guardDir: gdir, planHash: plan.planHash, step: step.step, command: 'authorize' });
  try {
    const journal = await readJournal(stateDir, step.step);
    if (!journal) fail('JOURNAL_MISSING_RUN_PREPARE', `step ${step.step} has no journal; run prepare/sign first`, EXIT_CODES.MANUAL_REVIEW);
    validateJournalForPlan(journal, plan, step);
    if (journal.status === 'authorized') fail('STEP_ALREADY_AUTHORIZED', 'step is already authorized; submit the authorized message (or recover if uncertain)', EXIT_CODES.MANUAL_REVIEW);
    if (journal.status !== 'signed') fail('JOURNAL_NOT_SIGNED', `step ${step.step} journal status is ${journal.status}; authorize requires the recorded signed message`, EXIT_CODES.MANUAL_REVIEW);
    if (journal.requestHash !== signed.requestHash || journal.externalMessageHashHex !== signed.externalMessageHashHex
        || journal.signedPayloadHashHex !== verification.signedPayloadHashHex
        || journal.bocSha256 !== sha256Hex(Buffer.from(signed.bocBase64, 'base64'))) {
      fail('SIGNED_JOURNAL_MISMATCH', 'signed file does not match the exact signed message recorded in the journal; re-sign the current request', EXIT_CODES.MANUAL_REVIEW);
    }
    await assertGuardConsistentForPreAttempt({ plan, step, stateDir, journal, guardDir: gdir });
    const next = journalWithHistory(journal, 'authorized', `single-step authorization by ${authorization.approvedBy} (not broadcast)`, {
      approvedBy: authorization.approvedBy,
      authorizationExpiresAt: authorization.expiresAt,
      authorizationHash: authorization.authorizationHash || null,
    });
    validateJournalForPlan(next, plan, step);
    await writeJournalFile(stateDir, step.step, next);
    return next;
  } finally {
    await lock.release();
  }
}

/**
 * Programmatic CLI runner (also used by spawned-process tests).  Returns
 * {exitCode, result?, error?}; writes JSON to stdout in --json mode (and always
 * for submit/recover/reconstruct) with NO leading plan banner.
 */
export async function runCli(argv = process.argv.slice(2), {
  stdout = (line = '') => process.stdout.write(`${line}\n`),
  stderr = (line = '') => process.stderr.write(`${line}\n`),
  env = process.env,
  deps = {},
} = {}) {
  const chainFactory = deps.createChain || createExecutorChain;
  const readFactsImpl = deps.readFactsImpl || readFacts;
  const firstNonFlag = argv.find((a) => !a.startsWith('--'));
  let command = firstNonFlag || 'status';
  const rawJson = argv.includes('--json');
  const autoJson = ['submit', 'recover', 'reconstruct'].includes(command);
  const jsonMode = rawJson || autoJson;
  const emit = (line = '') => stdout(String(line));
  try {
    const { flags, values } = parseArgs(argv);
    if (flags.has('help') || command === 'help') {
      emit('commands: status | prepare | sign | authorize | submit | receipt | recover | reconstruct');
      emit('exit codes: 0 verified/own-operation-complete (submit-accepted is NOT verified); 3 pending; 4 unknown; 5 manual-review/invalid/state-only/expired-unconfirmed; 6 expired-safe-to-reprepare; 2 error');
      emit('always use --json for machine-readable results; receipt/recover exit 0 ONLY when status=receipt-verified');
      return { exitCode: 0, result: { status: 'help' } };
    }
    if (!['status', 'prepare', 'sign', 'authorize', 'submit', 'receipt', 'recover', 'reconstruct'].includes(command)) {
      fail('UNKNOWN_COMMAND', `unknown command: ${command}`);
    }
    const planPath = resolve(REPO, values.plan || DEFAULT_PLAN);
    const stateDir = resolveStateDir(values, env);
    const guardDir = resolve(REPO, values['guard-dir'] || env.A9_EXEC_GUARD_DIR || join(homedir(), '.config', 'a9', 'v175-mainnet-exec-guard'));
    const apiBase = values['api-base'] || DEFAULT_API_BASE;
    const apiKey = env.TONCENTER_MAINNET_API_KEY || '';
    const chain = chainFactory({ apiBase, apiKey });
    const plan = await loadVerifiedMainnetPlan(planPath);
    const banner = () => emit(`plan ${plan.schema} ${plan.planHash} (${plan.steps.length} steps)`);

    if (command === 'status') {
      const facts = await readFactsImpl(chain, plan);
      const done = new Set(completedSteps(plan, facts));
      const steps = [];
      let hadError = false;
      for (const step of plan.steps) {
        const pre = evaluatePreconditions(plan, step, facts);
        const post = evaluatePostconditions(plan, step, facts);
        let journal = null; let journalError = null;
        try { journal = await readJournal(stateDir, step.step); } catch (error) { journalError = { code: error.code || 'JOURNAL_ERROR', message: error.message }; hadError = true; }
        let guardAttempts = 0; let guardError = null;
        try { const guard = await readGuard(guardDir, plan.planHash, step.step); guardAttempts = guard?.attempts?.length || 0; } catch (error) { guardError = { code: error.code || 'GUARD_ERROR', message: error.message }; hadError = true; }
        const state = done.has(step.step) ? 'DONE-state' : allOk(pre) ? 'READY-for-prepare' : 'blocked';
        steps.push({ step: step.step, id: step.id, state, journalStatus: journal?.status || 'none', journalError, guardAttempts, guardError, postOk: allOk(post) });
        if (!jsonMode) {
          emit(`\nstep ${step.step} ${step.id} [${state}] journal=${journalError ? `ERROR(${journalError.code})` : (journal?.status || 'none')} guardAttempts=${guardAttempts}`);
          if (state === 'DONE-state' && !allOk(post)) emit('   (completed: implied by a later verified state)');
          if (state === 'blocked') printChecks(pre.filter((c) => !c.ok), emit);
        }
      }
      const output = {
        schema: EXEC_RESULT_SCHEMA, command: 'status', ok: true, verified: false,
        planHash: plan.planHash, chain: { globalId: facts.globalId, masterchainSeqno: facts.masterchainSeqno },
        steps, completedSteps: [...done],
        note: 'status is read-only; DONE-state means postconditions imply completion, NOT a verified transaction receipt. Only journalStatus=receipt-verified is verified.',
        exitCode: hadError ? EXIT_CODES.MANUAL_REVIEW : EXIT_CODES.OK,
      };
      if (jsonMode) emit(JSON.stringify(output, null, 2));
      else {
        banner();
        emit(`chain global_id=${facts.globalId} masterchainSeqno=${facts.masterchainSeqno}`);
        emit(`\ncompleted steps (state-implied): ${[...done].join(',') || 'none'}`);
        emit(`\nsender deployer: ${facts.senders.deployer.state} balance=${facts.senders.deployer.balanceNano} seqno=${facts.senders.deployer.seqno}`);
        emit(`sender treasury: ${facts.senders.treasury.state} balance=${facts.senders.treasury.balanceNano} seqno=${facts.senders.treasury.seqno}`);
      }
      return { exitCode: output.exitCode, result: output };
    }

    if (command === 'prepare') {
      const stepNumber = Number(values.step);
      if (!Number.isInteger(stepNumber) || stepNumber < 1 || stepNumber > 5) fail('INVALID_ARGS', '--step 1..5 is required');
      const out = resolveOutputPath(values, 'out', join(stateDir, `step-${stepNumber}-request.json`));
      await assertSafeStepOutputPath(REPO, out, { stateDir, guardDir, step: stepNumber, kind: 'request', forbidPaths: [planPath] });
      const request = await prepareStep({ plan, stepNumber, chain, stateDir, readFactsImpl, guardDir });
      await atomicWriteJson(out, request, 0o600);
      const result = {
        schema: EXEC_RESULT_SCHEMA, command: 'prepare', ok: true, status: 'prepared', verified: false, reprepareAllowed: false,
        step: stepNumber, id: request.step.id, requestHash: request.requestHash, requestFile: out,
        exitCode: EXIT_CODES.OK, request,
        nextAction: 'sign offline with the sender mnemonic; prepared is not broadcast and not verified',
      };
      if (jsonMode) emit(JSON.stringify(result, null, 2));
      else {
        banner();
        emit(`request written: ${out}`);
        emit(`step ${stepNumber} ${request.step.id}: from ${request.step.from} -> ${request.step.to} attach ${request.step.attachNano} nanoGRAM, sender ${request.sender.state} seqno=${request.sender.seqno} balance=${request.sender.balanceNano}`);
        emit('next: sign OFFLINE with the sender wallet mnemonic (node operations/v175-mainnet-exec.mjs sign ...)');
      }
      return { exitCode: EXIT_CODES.OK, result };
    }

    if (command === 'sign') {
      if (!values.request) fail('INVALID_ARGS', '--request <file> is required');
      const requestPath = resolve(REPO, values.request);
      const request = await readJson(requestPath, 'REQUEST_UNREADABLE');
      const step = assertRequestMatchesPlan(request, plan);
      const out = resolveOutputPath(values, 'out', join(stateDir, `step-${step.step}-signed.json`));
      await assertSafeStepOutputPath(REPO, out, { stateDir, guardDir, step: step.step, kind: 'signed', forbidPaths: [planPath, requestPath] });
      const signRequestImpl = deps.signRequestImpl || signRequest;
      const gdir = resolveGuardDir(guardDir);
      const lock = await acquireSafeStepLock({ guardDir: gdir, planHash: plan.planHash, step: step.step, command: 'sign' });
      let signed;
      try {
        const journal = await readJournal(stateDir, step.step);
        if (!journal) fail('JOURNAL_MISSING_RUN_PREPARE', `step ${step.step} has no prepared journal; run prepare first`, EXIT_CODES.MANUAL_REVIEW);
        validateJournalForPlan(journal, plan, step);
        if (journal.status === 'authorized') fail('STEP_ALREADY_AUTHORIZED', `step ${step.step} is already authorized; submit that exact signed message or re-prepare after an approved recovery`, EXIT_CODES.MANUAL_REVIEW);
        if (!PRE_ATTEMPT_STATUSES.includes(journal.status)) fail('STEP_ALREADY_ATTEMPTED', `step ${step.step} journal status is ${journal.status}; cannot sign/overwrite it`, EXIT_CODES.MANUAL_REVIEW);
        if (journal.requestHash !== request.requestHash) {
          fail('SIGNED_REQUEST_MISMATCH', 'requestHash does not match the current prepared journal requestHash', EXIT_CODES.MANUAL_REVIEW);
        }
        await assertGuardConsistentForPreAttempt({ plan, step, stateDir, journal, guardDir: gdir });

        let mnemonic = env.A9_WALLET_MNEMONIC || '';
        if (values['mnemonic-file']) mnemonic = (await readFile(resolve(REPO, values['mnemonic-file']), 'utf8')).trim();
        if (!mnemonic) fail('MNEMONIC_REQUIRED', 'provide --mnemonic-file <path> or A9_WALLET_MNEMONIC (never stored or printed)');
        signed = await signRequestImpl({
          request, plan, mnemonic,
          walletVersion: values['wallet-version'] || 'auto',
          timeoutSeconds: values['timeout-seconds'] ? Number(values['timeout-seconds']) : 3600,
        });
        const { verification } = await assertSignedMatchesPlan(signed, plan, { now: null, requireUnexpired: false });
        if (signed.requestHash !== request.requestHash) {
          fail('SIGNED_REQUEST_MISMATCH', 'signed requestHash does not match the current prepared journal requestHash', EXIT_CODES.MANUAL_REVIEW);
        }
        const next = journalWithHistory(journal, 'signed', 'offline signature recorded (not broadcast)', {
          requestHash: signed.requestHash,
          externalMessageHashHex: signed.externalMessageHashHex,
          signedPayloadHashHex: verification.signedPayloadHashHex,
          signedBocBase64: signed.bocBase64,
          bocSha256: sha256Hex(Buffer.from(signed.bocBase64, 'base64')),
          walletVersion: signed.walletVersion,
          publicKeyHex: signed.publicKeyHex,
          seqno: Number(signed.seqno),
          deployed: Boolean(signed.deployed),
          transferHashHex: signed.transferHashHex,
          bodyHashHex: signed.bodyHashHex,
          signedTimeout: Number(verification.timeout),
          signedAt: signed.signedAt,
          approvedBy: null,
          authorizationExpiresAt: null,
          broadcastRequestedAt: null,
          broadcastChainTimeSec: null,
          broadcastChainSeqno: null,
        });
        validateJournalForPlan(next, plan, step);
        const prevJournal = journal;
        await writeJournalFile(stateDir, step.step, next);
        try {
          await atomicWriteJson(out, signed, 0o600);
        } catch (writeErr) {
          try { await writeJournalFile(stateDir, step.step, prevJournal); } catch { /* best-effort rollback */ }
          throw writeErr;
        }
      } finally {
        await lock.release();
      }
      const result = {
        schema: EXEC_RESULT_SCHEMA, command: 'sign', ok: true, status: 'signed', verified: false, reprepareAllowed: false,
        step: signed.step, id: signed.id, walletVersion: signed.walletVersion, seqno: signed.seqno, deployed: signed.deployed,
        timeout: signed.timeout, externalMessageHashHex: signed.externalMessageHashHex, signedFile: out,
        exitCode: EXIT_CODES.OK,
        nextAction: 'NOT broadcast. Authorize this exact message hash, then submit --broadcast.',
      };
      if (jsonMode) emit(JSON.stringify(result, null, 2));
      else {
        banner();
        emit(`signed: ${out}`);
        emit(`step ${signed.step} ${signed.id} wallet=${signed.walletVersion} seqno=${signed.seqno} deployed=${signed.deployed} timeout=${signed.timeout}`);
        emit(`externalMessageHash=${signed.externalMessageHashHex}`);
        emit('NOT broadcast. Next: authorize this exact message hash, then submit --broadcast.');
      }
      return { exitCode: EXIT_CODES.OK, result };
    }

    if (command === 'authorize') {
      if (!values.signed) fail('INVALID_ARGS', '--signed <file> is required');
      const signedPath = resolve(REPO, values.signed);
      const signed = await readJson(signedPath, 'SIGNED_UNREADABLE');
      const step = plan.steps.find((s) => s.step === signed.step);
      if (!step) fail('UNKNOWN_STEP', 'signed file step is not in the plan');
      const out = resolveOutputPath(values, 'out', join(stateDir, `step-${step.step}-authorization.json`));
      await assertSafeStepOutputPath(REPO, out, { stateDir, guardDir, step: step.step, kind: 'authorization', forbidPaths: [planPath, signedPath] });
      const authorizeSignedImpl = deps.authorizeSignedImpl || authorizeSigned;
      const gdir = resolveGuardDir(guardDir);
      const lock = await acquireSafeStepLock({ guardDir: gdir, planHash: plan.planHash, step: step.step, command: 'authorize' });
      let auth;
      try {
        const journal = await readJournal(stateDir, step.step);
        if (!journal) fail('JOURNAL_MISSING_RUN_PREPARE', `step ${step.step} has no journal; run prepare/sign first`, EXIT_CODES.MANUAL_REVIEW);
        validateJournalForPlan(journal, plan, step);
        if (journal.status === 'authorized') fail('STEP_ALREADY_AUTHORIZED', 'step is already authorized; submit the authorized message (or recover if uncertain)', EXIT_CODES.MANUAL_REVIEW);
        if (journal.status !== 'signed') fail('JOURNAL_NOT_SIGNED', `step ${step.step} journal status is ${journal.status}; authorize requires the recorded signed message`, EXIT_CODES.MANUAL_REVIEW);
        const { verification } = await assertSignedMatchesPlan(signed, plan, { now: null, requireUnexpired: false });
        if (journal.requestHash !== signed.requestHash || journal.externalMessageHashHex !== signed.externalMessageHashHex
            || journal.signedPayloadHashHex !== verification.signedPayloadHashHex
            || journal.bocSha256 !== sha256Hex(Buffer.from(signed.bocBase64, 'base64'))) {
          fail('SIGNED_JOURNAL_MISMATCH', 'signed file does not match the exact signed message recorded in the journal; re-sign the current request', EXIT_CODES.MANUAL_REVIEW);
        }
        await assertGuardConsistentForPreAttempt({ plan, step, stateDir, journal, guardDir: gdir });

        auth = await authorizeSignedImpl({
          signed, plan,
          approvedBy: values['approved-by'] || '',
          ttlMinutes: values['ttl-minutes'] ? Number(values['ttl-minutes']) : 30,
        });
        assertAuthorizationMatches({ authorization: auth, signed, plan, now: Date.now() });
        const next = journalWithHistory(journal, 'authorized', `single-step authorization by ${auth.approvedBy} (not broadcast)`, {
          approvedBy: auth.approvedBy,
          authorizationExpiresAt: auth.expiresAt,
          authorizationHash: auth.authorizationHash || null,
        });
        validateJournalForPlan(next, plan, step);
        const prevJournal = journal;
        await writeJournalFile(stateDir, step.step, next);
        try {
          await atomicWriteJson(out, auth, 0o600);
        } catch (writeErr) {
          try { await writeJournalFile(stateDir, step.step, prevJournal); } catch { /* best-effort rollback */ }
          throw writeErr;
        }
      } finally {
        await lock.release();
      }
      const result = {
        schema: EXEC_RESULT_SCHEMA, command: 'authorize', ok: true, status: 'authorized', verified: false, reprepareAllowed: false,
        step: auth.step, id: auth.stepId, externalMessageHashHex: auth.externalMessageHashHex,
        expiresAt: auth.expiresAt, approvedBy: auth.approvedBy, authorizationFile: out,
        exitCode: EXIT_CODES.OK,
        nextAction: 'submit --broadcast on the network; authorized is not broadcast and not verified',
      };
      if (jsonMode) emit(JSON.stringify(result, null, 2));
      else {
        banner();
        emit(`authorization written: ${out}`);
        emit(`step ${auth.step} ${auth.stepId} externalMessageHash=${auth.externalMessageHashHex} expires=${auth.expiresAt} approvedBy=${auth.approvedBy}`);
      }
      return { exitCode: EXIT_CODES.OK, result };
    }

    if (command === 'submit') {
      if (!values.signed) fail('INVALID_ARGS', '--signed <file> is required');
      if (!values.authorization) fail('INVALID_ARGS', '--authorization <file> is required');
      if (!flags.has('broadcast') && !values.broadcast) fail('INVALID_ARGS', 'pass --broadcast to actually send; default is read-only');
      const signed = await readJson(resolve(REPO, values.signed), 'SIGNED_UNREADABLE');
      const authorization = await readJson(resolve(REPO, values.authorization), 'AUTHORIZATION_UNREADABLE');
      const result = await submitSigned({ plan, signed, authorization, chain, stateDir, broadcast: true, guardDir, readFactsImpl });
      const exitCode = result.exitCode ?? (result.status === 'broadcast-accepted' ? EXIT_CODES.OK : EXIT_CODES.UNKNOWN);
      const output = { ...result, command: 'submit', exitCode, verified: false };
      emit(JSON.stringify(output, null, 2));
      if (!autoJson) emit('note: submit JSON is stdout; broadcast-accepted is NOT on-chain verification — run receipt --step N --json');
      return { exitCode, result: output };
    }

    if (command === 'receipt') {
      const stepNumber = Number(values.step);
      if (!Number.isInteger(stepNumber) || stepNumber < 1 || stepNumber > 5) fail('INVALID_ARGS', '--step 1..5 is required');
      const signed = values.signed ? await readJson(resolve(REPO, values.signed), 'SIGNED_UNREADABLE') : null;
      const waitSeconds = values.wait !== undefined ? Number(values.wait) : 0;
      const pollSeconds = values.interval !== undefined ? Number(values.interval) : 5;
      if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || !Number.isFinite(pollSeconds) || pollSeconds <= 0) fail('INVALID_ARGS', 'invalid --wait/--interval');
      const result = await verifyReceipt({ plan, stepNumber, chain, stateDir, signed, waitSeconds, pollSeconds, guardDir, readFactsImpl });
      const exitCode = result.exitCode ?? exitCodeForEvidenceStatus(result.status);
      const output = { ...result, command: 'receipt', exitCode };
      if (jsonMode) emit(JSON.stringify(output, null, 2));
      else if (result.verified === true) {
        emit(`STEP ${stepNumber} RECEIPT VERIFIED: matching sender tx + target tx + downstream message chain + all postconditions`);
        if (result.senderTx) emit(` senderTx=0x${result.senderTx.txHashHex} lt=${result.senderTx.lt} now=${result.senderTx.now} exitCode=${result.senderTx.exitCode} matchedBy=${result.matchedBy || result.senderTx.matchedBy}`);
        if (result.targetTx) emit(` targetTx=0x${result.targetTx.txHashHex} lt=${result.targetTx.lt} exitCode=${result.targetTx.exitCode} endStatus=${result.targetTx.endStatus}`);
        if (result.downstream?.length) emit(` downstream links verified: ${result.downstream.length}`);
        printChecks(result.post, emit);
      } else {
        stderr(`STEP ${stepNumber} RECEIPT NOT VERIFIED [${result.status}/${result.classification}]: ${(result.reasons || []).join('; ')}`);
        if (result.externalMessageHashHex) stderr(` externalMessageHash=${result.externalMessageHashHex} senderTxFound=${Boolean(result.senderTx)} targetTxFound=${Boolean(result.targetTx)}`);
        if (result.failedPostconditions?.length) stderr(` failed postconditions: ${result.failedPostconditions.join(', ')}`);
        printChecks(result.post, emit);
        stderr(`exitCode=${exitCode}; state alone never completes a step: do NOT prepare the next step until receipt-verified.`);
      }
      return { exitCode, result: output };
    }

    if (command === 'recover') {
      const stepNumber = Number(values.step);
      if (!Number.isInteger(stepNumber) || stepNumber < 1 || stepNumber > 5) fail('INVALID_ARGS', '--step 1..5 is required');
      const result = await recoverStep({ plan, stepNumber, chain, stateDir, guardDir, readFactsImpl });
      const exitCode = result.exitCode ?? exitCodeForEvidenceStatus(result.status);
      const output = { ...result, command: 'recover', exitCode };
      emit(JSON.stringify(output, null, 2));
      return { exitCode, result: output };
    }

    if (command === 'reconstruct') {
      const stepNumber = Number(values.step);
      if (!Number.isInteger(stepNumber) || stepNumber < 1 || stepNumber > 5) fail('INVALID_ARGS', '--step 1..5 is required');
      const signed = values.signed ? await readJson(resolve(REPO, values.signed), 'SIGNED_UNREADABLE') : null;
      const result = await reconstructStep({ plan, stepNumber, chain, stateDir, signed, guardDir, readFactsImpl });
      emit(JSON.stringify(result, null, 2));
      return { exitCode: EXIT_CODES.OK, result };
    }

    fail('UNKNOWN_COMMAND', `unknown command: ${command}`);
  } catch (error) {
    const exitCode = error instanceof ExecError ? (error.exitCode || EXIT_CODES.EXEC_ERROR) : EXIT_CODES.EXEC_ERROR;
    const payload = {
      schema: EXEC_RESULT_SCHEMA, command, ok: false, verified: false, reprepareAllowed: false, status: 'error',
      error: { code: error.code || 'ERROR', message: error.message }, exitCode,
    };
    if (jsonMode) emit(JSON.stringify(payload, null, 2));
    else stderr(`ERROR${error.code ? ` [${error.code}]` : ''}: ${error.message}`);
    return { exitCode, error: payload.error };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then(({ exitCode }) => {
    process.exitCode = exitCode;
  }).catch((error) => {
    process.stderr.write(`FATAL: ${error?.stack || error}\n`);
    process.exitCode = 2;
  });
}
