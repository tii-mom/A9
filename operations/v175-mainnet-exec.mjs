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
import { readFile, writeFile, mkdir, rename, chmod, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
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
  SUPPORTED_WALLET_VERSIONS,
} from './lib/ton-wallet-signer.mjs';
import { parseGlobalIdParam19, MAINNET_GLOBAL_ID } from './mainnet-wallet-state.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PLAN = join(REPO, 'output/v175-mainnet-deployment-plan.json');
export const DEFAULT_STATE_DIR = join(REPO, 'output/v175-mainnet-exec');
export const DEFAULT_API_BASE = 'https://toncenter.com/api/v2';
export const REQUEST_SCHEMA = 'a9-v175-step-signing-request/1';
export const SIGNED_SCHEMA = 'a9-v175-signed-step/1';
export const AUTHORIZATION_SCHEMA = 'a9-v175-step-authorization/1';
export const JOURNAL_SCHEMA = 'a9-v175-step-journal/1';

export class ExecError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ExecError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new ExecError(code, message); };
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
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  await chmod(tmp, mode);
  await rename(tmp, path);
}

// ---------------------------------------------------------------------------
// Plan loading / verification
// ---------------------------------------------------------------------------

export async function loadVerifiedMainnetPlan(planPath = DEFAULT_PLAN) {
  const plan = await readJson(planPath, 'PLAN_UNREADABLE');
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

  const masterAccount = await acc('master');
  if (masterAccount.state === 'active') {
    const info = await getterOrNull(chain, addresses.master, 'get_jetton_data');
    const master = { state: 'active', codeCellHash: masterAccount.codeCellHash, balanceNano: masterAccount.balanceNano };
    if (Array.isArray(info) && info.length === 5) {
      try {
        const stateView = await chain.client.fetchJettonMasterState(addresses.master);
        Object.assign(master, stateView);
      } catch (error) { master.getterError = error.message; }
      const cellHash = async (item) => {
        try {
          const bytes = typeof item[1] === 'string' ? item[1] : item[1]?.bytes;
          return bytes ? await parseBoc(bytes)[0].hashHex() : null;
        } catch { return null; }
      };
      master.metadataCellHash = await cellHash(info[3]);
      master.jettonWalletCodeHash = await cellHash(info[4]);
    }
    facts.master = master;
  } else {
    facts.master = { state: masterAccount.state, codeCellHash: masterAccount.codeCellHash };
  }

  const controllerAccount = await acc('controller');
  if (controllerAccount.state === 'active') {
    const controller = { state: 'active', codeCellHash: controllerAccount.codeCellHash, balanceNano: controllerAccount.balanceNano };
    controller.governance = await getterOrNull(chain, addresses.controller, 'get_governance_config');
    controller.protocolState = await getterOrNull(chain, addresses.controller, 'get_protocol_state');
    controller.schedule = await getterOrNull(chain, addresses.controller, 'get_pool_schedule');
    controller.jettonWalletAddress = await getterOrNull(chain, addresses.controller, 'get_jetton_wallet_address');
    controller.pendingRoleUpdate = await getterOrNull(chain, addresses.controller, 'get_pending_role_update');
    facts.controller = controller;
  } else {
    facts.controller = { state: controllerAccount.state, codeCellHash: controllerAccount.codeCellHash };
  }

  for (const key of ['treasuryWallet', 'controllerWallet']) {
    const account = await acc(key);
    if (account.state === 'active') {
      const data = await getterOrNull(chain, addresses[key], 'get_wallet_data');
      let walletCodeHash = null;
      try { walletCodeHash = data?.jettonWalletCode ? await data.jettonWalletCode.hashHex() : null; } catch { walletCodeHash = null; }
      facts[key] = {
        state: 'active', codeCellHash: account.codeCellHash, balanceNano: account.balanceNano,
        balanceRaw: data ? String(data.jettonBalance) : null,
        ownerAddress: data?.ownerAddress ?? null,
        minterAddress: data?.minterAddress ?? null,
        jettonWalletCodeHash: walletCodeHash,
      };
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
    addCheck(checks, 'jettonMaster.notMinted', String(master.totalSupplyRaw) === '0' && master.mintable === true && normalizeTonAddress(master.adminAddress) === plan.roles.treasury, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress });
    addCheck(checks, 'treasuryWallet.before', tw.state === 'uninitialized', { state: tw.state });
    addCheck(checks, 'roundController.before', controller.state === 'uninitialized', { state: controller.state });
  } else if (step.step === 3) {
    addCheck(checks, 'jettonMaster.minted', String(master.totalSupplyRaw) === plan.parameters.economics.totalSupplyRaw && master.mintable === true && normalizeTonAddress(master.adminAddress) === plan.roles.treasury, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable });
    addCheck(checks, 'treasuryWallet.fullReceipt', tw.state === 'active' && tw.balanceRaw === plan.parameters.economics.totalSupplyRaw && normalizeTonAddress(tw.ownerAddress) === plan.roles.treasury && normalizeTonAddress(tw.minterAddress) === plan.addresses.jettonMaster.raw && eqIgnoreCase(tw.jettonWalletCodeHash, wallet), { state: tw.state, balanceRaw: tw.balanceRaw });
    addCheck(checks, 'roundController.before', controller.state === 'uninitialized', { state: controller.state });
  } else if (step.step === 4) {
    addCheck(checks, 'jettonMaster.renounced', String(master.totalSupplyRaw) === plan.parameters.economics.totalSupplyRaw && master.mintable === false && master.adminAddress === null, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress });
    addCheck(checks, 'treasuryWallet.fullReceipt', tw.state === 'active' && tw.balanceRaw === plan.parameters.economics.totalSupplyRaw, { balanceRaw: tw.balanceRaw });
    addCheck(checks, 'roundController.before', controller.state === 'uninitialized', { state: controller.state });
    addCheck(checks, 'controllerWallet.before', cw.state === 'uninitialized', { state: cw.state });
  } else if (step.step === 5) {
    addCheck(checks, 'jettonMaster.renounced', String(master.totalSupplyRaw) === plan.parameters.economics.totalSupplyRaw && master.mintable === false && master.adminAddress === null, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable });
    addCheck(checks, 'roundController.active', controller.state === 'active' && eqIgnoreCase(controller.codeCellHash, KNOWN_CODE.roundController(plan)), { state: controller.state });
    addCheck(checks, 'controller.pristine', controller.protocolState && String(controller.protocolState.poolRemainingRaw) === '0' && String(controller.protocolState.teamPoolRemainingRaw) === '0', controller.protocolState ? { poolRemainingRaw: controller.protocolState.poolRemainingRaw, teamPoolRemainingRaw: controller.protocolState.teamPoolRemainingRaw } : 'getter unavailable');
    addCheck(checks, 'treasuryWallet.fullReceipt', tw.state === 'active' && tw.balanceRaw === plan.parameters.economics.totalSupplyRaw, { balanceRaw: tw.balanceRaw });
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
    addCheck(checks, 'jettonMaster.adminTreasury', master.mintable === true && normalizeTonAddress(master.adminAddress) === plan.roles.treasury, { mintable: master.mintable, adminAddress: master.adminAddress });
    addCheck(checks, 'jettonMaster.metadata', eqIgnoreCase(master.metadataCellHash, step.expected.jettonMaster.metadataCellHash), { metadataCellHash: master.metadataCellHash, expected: step.expected.jettonMaster.metadataCellHash });
    addCheck(checks, 'jettonMaster.walletCode', eqIgnoreCase(master.jettonWalletCodeHash, walletCode), { jettonWalletCodeHash: master.jettonWalletCodeHash });
    addCheck(checks, 'roundController.stillUninitialized', controller.state === 'uninitialized', { state: controller.state });
  } else if (step.step === 2) {
    addCheck(checks, 'jettonMaster.minted', String(master.totalSupplyRaw) === ecc.totalSupplyRaw && master.mintable === true && normalizeTonAddress(master.adminAddress) === plan.roles.treasury, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress });
    addCheck(checks, 'treasuryWallet.receivedAll', tw.state === 'active' && tw.balanceRaw === ecc.totalSupplyRaw && normalizeTonAddress(tw.ownerAddress) === plan.roles.treasury && normalizeTonAddress(tw.minterAddress) === plan.addresses.jettonMaster.raw && eqIgnoreCase(tw.jettonWalletCodeHash, walletCode), { state: tw.state, balanceRaw: tw.balanceRaw, ownerAddress: tw.ownerAddress, minterAddress: tw.minterAddress });
    addCheck(checks, 'roundController.stillUninitialized', controller.state === 'uninitialized', { state: controller.state });
  } else if (step.step === 3) {
    addCheck(checks, 'jettonMaster.renounced', String(master.totalSupplyRaw) === ecc.totalSupplyRaw && master.mintable === false && master.adminAddress === null && master.adminRenounced === true, { totalSupplyRaw: master.totalSupplyRaw, mintable: master.mintable, adminAddress: master.adminAddress, adminRenounced: master.adminRenounced });
  } else if (step.step === 4) {
    const g = controller.governance || {};
    addCheck(checks, 'roundController.active', controller.state === 'active' && eqIgnoreCase(controller.codeCellHash, KNOWN_CODE.roundController(plan)), { state: controller.state, codeHash: controller.codeCellHash });
    addCheck(checks, 'roundController.governance', normalizeTonAddress(g.keeper) === plan.roles.keeper && normalizeTonAddress(g.roundOpener) === plan.roles.roundOpener && normalizeTonAddress(g.teamWallet) === plan.roles.teamWallet && normalizeTonAddress(g.treasury) === plan.roles.treasury, g);
    addCheck(checks, 'roundController.walletAddress', normalizeTonAddress(controller.jettonWalletAddress) === plan.addresses.controllerJettonWallet.raw, { jettonWalletAddress: controller.jettonWalletAddress });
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
// Journal (write-ahead per-step state; keeps duplicate broadcast impossible)
// ---------------------------------------------------------------------------

export function journalPath(stateDir, step) { return join(stateDir, `step-${step}.journal.json`); }

export async function readJournal(stateDir, step) {
  try { return JSON.parse(await readFile(journalPath(stateDir, step), 'utf8')); } catch { return null; }
}

async function writeJournal(stateDir, step, patch) {
  const prev = (await readJournal(stateDir, step)) || { schema: JOURNAL_SCHEMA, step, history: [] };
  const next = { ...prev, ...patch, schema: JOURNAL_SCHEMA, step, updatedAt: nowIso() };
  next.history = [...(prev.history || []), { at: nowIso(), status: next.status, note: patch.note || null }];
  await atomicWriteJson(journalPath(stateDir, step), next);
  return next;
}

// `expired-unconfirmed` is deliberately NOT in this set: after a provably
// expired message the owner may prepare a fresh request (which produces a new
// signed message with a new hash); the old signed BOC is still rejected by timeout.
const BROADCAST_ATTEMPT_STATUSES = new Set(['broadcast-starting', 'broadcast-accepted', 'broadcast-unknown', 'receipt-verified']);

// ---------------------------------------------------------------------------
// prepare / sign / authorize / submit / receipt
// ---------------------------------------------------------------------------

export async function prepareStep({ plan, stepNumber, chain, stateDir, now = Date.now(), readFactsImpl = readFacts }) {
  const step = plan.steps.find((s) => s.step === stepNumber);
  if (!step) fail('UNKNOWN_STEP', `step ${stepNumber} is not in the plan`);
  const journal = await readJournal(stateDir, stepNumber);
  if (journal && BROADCAST_ATTEMPT_STATUSES.has(journal.status)) {
    fail('STEP_ALREADY_ATTEMPTED', `step ${stepNumber} already has a broadcast attempt/record (${journal.status}); run receipt/recover instead of preparing again`);
  }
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
      step: step.step,
      id: step.id,
      title: step.title,
      action: step.action,
      fromRole: step.senderRole,
      from: step.from,
      to: step.to.raw,
      toFriendly: step.to.friendly,
      bounce: step.bounce,
      attachNano: step.attachNano,
      forwardNano: step.forwardNano,
      totalTonNano: step.totalTonNano,
      gateNano: step.gateNano,
      bodyBoc64: step.body.boc64,
      stateInitBoc64: step.stateInit ? step.stateInit.boc64 : null,
      bodyCellHash: step.body.cellHash,
    },
    sender: {
      address: sender.address,
      state: sender.state,
      deployed: sender.state === 'active',
      seqno: sender.seqno,
      balanceNano: sender.balanceNano,
    },
    preconditions: pre,
  };
  request.requestHash = sha256Hex(JSON.stringify(request));
  return request;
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

  return {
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
    timeout,
    externalMessageHashHex: built.externalMessageHashHex,
    transferHashHex: built.transferHashHex,
    bodyHashHex: built.bodyHashHex,
    bocBase64: built.bocBase64,
  };
}

/** Re-check a signed record against the plan and its embedded signature (offline). */
export function assertSignedMatchesPlan(signed, plan) {
  if (signed?.schema !== SIGNED_SCHEMA) fail('BAD_SIGNED_RECORD', 'not a signed step record');
  if (signed.planHash !== plan.planHash) fail('SIGNED_PLAN_MISMATCH', 'signed record planHash does not match the current plan');
  const step = plan.steps.find((s) => s.step === signed.step);
  if (!step || step.id !== signed.id) fail('SIGNED_STEP_MISMATCH', 'signed record step is not in the plan');
  if (signed.from !== step.from || signed.to !== step.to.raw || signed.attachNano !== step.attachNano || signed.bounce !== step.bounce || signed.bodyBoc64 !== step.body.boc64) {
    fail('SIGNED_PAYLOAD_MISMATCH', 'signed record payload differs from the verified plan step');
  }
  let publicKey;
  try { publicKey = Buffer.from(String(signed.publicKeyHex || ''), 'hex'); } catch { publicKey = null; }
  if (!publicKey || publicKey.length !== 32) fail('SIGNED_PUBLIC_KEY_MISSING', 'signed record has no valid publicKeyHex');
  const verification = verifySignedExternalTransfer({
    bocBase64: signed.bocBase64,
    walletAddressRaw: step.from,
    publicKey,
    walletVersion: signed.walletVersion,
    signatureLayout: signed.walletVersion === 'v5r1' ? 'tail' : 'front',
  });
  if (!verification.ok) fail('SIGNED_TRANSFER_INVALID', `signed transfer invalid: ${(verification.errors || []).join('; ')}`);
  if (verification.destination !== step.from) fail('SIGNED_DESTINATION_MISMATCH', 'external message destination differs from the plan sender');
  if (verification.hasInit !== !signed.deployed) fail('SIGNED_INIT_MISMATCH', 'StateInit presence does not match the recorded deployment state');
  if (signed.externalMessageHashHex !== verification.externalMessageHashHex) fail('SIGNED_HASH_MISMATCH', 'signed externalMessageHashHex does not match the BOC');
  return { step, verification };
}

export async function authorizeSigned({ signed, plan, approvedBy, ttlMinutes = 30, now = Date.now() }) {
  const { step } = assertSignedMatchesPlan(signed, plan);
  if (!approvedBy || !String(approvedBy).trim()) fail('APPROVED_BY_REQUIRED', '--approved-by is required for a single-step authorization');
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0 || ttlMinutes > 24 * 60) fail('INVALID_TTL', 'ttlMinutes must be within (0, 1440]');
  const expiresAt = Math.min(Number(signed.timeout) * 1000, now + Math.floor(ttlMinutes * 60 * 1000));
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
 * Submit exactly once. `broadcast: false` (default) only performs the checks
 * and returns without writing a broadcast journal or sending anything.
 */
export async function submitSigned({
  plan, signed, authorization, chain, stateDir, broadcast = false, now = Date.now(), readFactsImpl = readFacts,
}) {
  const { step } = assertSignedMatchesPlan(signed, plan);
  assertAuthorizationMatches({ authorization, signed, plan, now });
  if (!broadcast) fail('BROADCAST_NOT_AUTHORIZED', 'read-only: pass --broadcast with a valid single-step authorization to send');

  const journal = await readJournal(stateDir, step.step);
  if (journal && BROADCAST_ATTEMPT_STATUSES.has(journal.status)) {
    fail('DUPLICATE_BROADCAST_BLOCKED', `step ${step.step} already has journal status ${journal.status}; refusing to broadcast again (use receipt/recover)`);
  }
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
  if (Number(signed.timeout) * 1000 <= now) fail('SIGNED_EXPIRED', 'signed message timeout has passed; re-prepare and sign again');

  const base = {
    planHash: plan.planHash,
    step: step.step,
    id: step.id,
    externalMessageHashHex: signed.externalMessageHashHex,
    bocSha256: sha256Hex(Buffer.from(signed.bocBase64, 'base64')),
    approvedBy: authorization.approvedBy,
    authorizationExpiresAt: authorization.expiresAt,
    signedTimeout: signed.timeout,
  };
  // Write-ahead: the attempt is durable BEFORE any network call. After this
  // point the same step can never be sent again by this tool.
  await writeJournal(stateDir, step.step, {
    ...base, status: 'broadcast-starting', broadcastRequestedAt: nowIso(now), note: 'write-ahead before sendBoc',
  });

  let response;
  try {
    response = await chain.sendBoc(signed.bocBase64);
  } catch (error) {
    await writeJournal(stateDir, step.step, { ...base, status: 'broadcast-unknown', error: error.message, note: 'sendBoc failed/ambiguous; check chain with receipt, never resend blindly' });
    return { status: 'broadcast-unknown', error: error.message, step: step.step, externalMessageHashHex: signed.externalMessageHashHex };
  }
  const accepted = response?.ok !== false;
  if (!accepted) {
    await writeJournal(stateDir, step.step, { ...base, status: 'broadcast-unknown', error: JSON.stringify(response?.error || response), note: 'sendBoc returned not-ok; check chain before any recovery', response });
    return { status: 'broadcast-unknown', response, step: step.step, externalMessageHashHex: signed.externalMessageHashHex };
  }
  await writeJournal(stateDir, step.step, { ...base, status: 'broadcast-accepted', broadcastAcceptedAt: nowIso(), response, note: 'sendBoc accepted; waiting for receipt verification' });
  return { status: 'broadcast-accepted', response, step: step.step, externalMessageHashHex: signed.externalMessageHashHex };
}

/** Locate the wallet transaction whose inbound external message has our hash. */
export async function findInboundTransaction(chain, senderAddress, externalMessageHashHex) {
  const wanted = Buffer.from(externalMessageHashHex, 'hex').toString('base64');
  const txs = await chain.transactions(senderAddress, 80);
  for (const tx of txs) {
    if (tx?.in_msg?.hash === wanted) {
      return {
        txHashHex: Buffer.from(tx.transaction_id.hash, 'base64').toString('hex'),
        lt: String(tx.transaction_id.lt),
        utime: tx.utime ?? null,
        feeNano: tx.fee !== undefined ? String(tx.fee) : null,
        inValueNano: tx.in_msg?.value !== undefined ? String(tx.in_msg.value) : null,
        outValueNano: (tx.out_msgs || []).reduce((acc, m) => acc + BigInt(m.value || '0'), 0n).toString(),
        outCount: (tx.out_msgs || []).length,
      };
    }
  }
  return null;
}

/**
 * Verify the receipt for step N: find the actual transaction by external
 * message hash, then require every expected postcondition from chain getters.
 */
export async function verifyReceipt({
  plan, stepNumber, chain, stateDir, signed = null, waitSeconds = 0, pollSeconds = 5,
  now = () => Date.now(), readFactsImpl = readFacts, findTxImpl = findInboundTransaction, sleepImpl = sleep,
}) {
  const step = plan.steps.find((s) => s.step === stepNumber);
  if (!step) fail('UNKNOWN_STEP', `step ${stepNumber} is not in the plan`);
  const journal = await readJournal(stateDir, stepNumber);
  const externalHash = signed?.externalMessageHashHex || journal?.externalMessageHashHex || null;
  const started = now();
  let last = null;
  for (;;) {
    const facts = await readFactsImpl(chain, plan);
    const post = evaluatePostconditions(plan, step, facts);
    let tx = null;
    let txLookupError = null;
    if (externalHash) {
      try { tx = await findTxImpl(chain, step.from, externalHash); } catch (error) { txLookupError = error.message; }
    }
    last = { post, tx, txLookupError, facts: { globalId: facts.globalId, masterchainSeqno: facts.masterchainSeqno } };
    if (allOk(post)) {
      if (!externalHash) {
        // State is correct but there is no signed record to bind the tx to.
        if (journal?.status !== 'receipt-verified') {
          await writeJournal(stateDir, stepNumber, { status: 'receipt-verified-state-only', note: 'postconditions verified, no message hash available', receipt: { verifiedAt: nowIso(now()), post, tx: null } });
        }
        return { ok: true, stateOnly: true, post, tx: null, step: stepNumber };
      }
      if (tx) {
        await writeJournal(stateDir, stepNumber, {
          status: 'receipt-verified', externalMessageHashHex: externalHash,
          receipt: { verifiedAt: nowIso(now()), tx, post, masterchainSeqno: facts.masterchainSeqno },
          note: 'transaction located by external message hash and all postconditions verified',
        });
        return { ok: true, stateOnly: false, post, tx, step: stepNumber };
      }
    }
    if (now() - started >= waitSeconds * 1000) break;
    await sleepImpl(pollSeconds * 1000);
  }
  return {
    ok: false, step: stepNumber, externalMessageHashHex: externalHash,
    failedPostconditions: failed(last.post).map((c) => c.name),
    post: last.post, tx: last.tx, txLookupError: last.txLookupError,
  };
}

/** Recovery: verify chain state; allow a fresh prepare only after a provably expired attempt. */
export async function recoverStep({ plan, stepNumber, chain, stateDir, now = Date.now(), readFactsImpl = readFacts, findTxImpl = findInboundTransaction }) {
  const step = plan.steps.find((s) => s.step === stepNumber);
  if (!step) fail('UNKNOWN_STEP', `step ${stepNumber} is not in the plan`);
  const journal = await readJournal(stateDir, stepNumber);
  const facts = await readFactsImpl(chain, plan);
  const post = evaluatePostconditions(plan, step, facts);
  if (allOk(post)) {
    const externalHash = journal?.externalMessageHashHex || null;
    let tx = null;
    if (externalHash) { try { tx = await findTxImpl(chain, step.from, externalHash); } catch { /* keep null */ } }
    await writeJournal(stateDir, stepNumber, { ...(journal || {}), status: 'receipt-verified', receipt: { verifiedAt: nowIso(now), tx, post, masterchainSeqno: facts.masterchainSeqno, recovered: true }, note: 'recovered by chain-state verification' });
    return { status: 'receipt-verified', post, tx };
  }
  if (journal && ['broadcast-starting', 'broadcast-unknown', 'broadcast-accepted'].includes(journal.status)) {
    const timeoutMs = Number(journal.signedTimeout || 0) * 1000;
    if (timeoutMs > 0 && timeoutMs <= now) {
      await writeJournal(stateDir, stepNumber, { ...journal, status: 'expired-unconfirmed', note: 'signed message expired without chain effect; a fresh prepare is allowed' });
      return { status: 'expired-unconfirmed', post };
    }
    return { status: 'pending-or-unknown', post, failedPostconditions: failed(post).map((c) => c.name) };
  }
  return { status: journal?.status || 'not-started', post, failedPostconditions: failed(post).map((c) => c.name) };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printChecks(checks) {
  for (const c of checks) console.log(`   ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.ok ? '' : c.detail ? ` — ${typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail)}` : ''}`);
}

async function main() {
  const { command, flags, values } = parseArgs(process.argv.slice(2));
  if (flags.has('help') || command === 'help') {
    console.log('commands: status | prepare | sign | authorize | submit | receipt | recover');
    return;
  }
  const planPath = resolve(REPO, values.plan || DEFAULT_PLAN);
  const stateDir = resolve(REPO, values['state-dir'] || DEFAULT_STATE_DIR);
  const apiBase = values['api-base'] || DEFAULT_API_BASE;
  const apiKey = process.env.TONCENTER_MAINNET_API_KEY || '';
  const chain = createExecutorChain({ apiBase, apiKey });
  const plan = await loadVerifiedMainnetPlan(planPath);
  console.log(`plan ${plan.schema} ${plan.planHash} (${plan.steps.length} steps)`);

  if (command === 'status') {
    const facts = await readFacts(chain, plan);
    console.log(`chain global_id=${facts.globalId} masterchainSeqno=${facts.masterchainSeqno}`);
    const done = new Set(completedSteps(plan, facts));
    for (const step of plan.steps) {
      const pre = evaluatePreconditions(plan, step, facts);
      const post = evaluatePostconditions(plan, step, facts);
      const journal = await readJournal(stateDir, step.step);
      const state = done.has(step.step) ? 'DONE' : allOk(pre) ? 'READY-for-prepare' : 'blocked';
      console.log(`\nstep ${step.step} ${step.id} [${state}] journal=${journal?.status || 'none'}`);
      if (state === 'DONE' && !allOk(post)) console.log('   (completed: implied by a later verified state)');
      if (state === 'blocked') printChecks(pre.filter((c) => !c.ok));
    }
    console.log(`\ncompleted steps: ${[...done].join(',') || 'none'}`);
    console.log(`\nsender deployer: ${facts.senders.deployer.state} balance=${facts.senders.deployer.balanceNano} seqno=${facts.senders.deployer.seqno}`);
    console.log(`sender treasury: ${facts.senders.treasury.state} balance=${facts.senders.treasury.balanceNano} seqno=${facts.senders.treasury.seqno}`);
    return;
  }

  if (command === 'prepare') {
    const stepNumber = Number(values.step);
    if (!Number.isInteger(stepNumber) || stepNumber < 1 || stepNumber > 5) fail('INVALID_ARGS', '--step 1..5 is required');
    const request = await prepareStep({ plan, stepNumber, chain, stateDir });
    const out = values.out ? resolve(REPO, values.out) : join(stateDir, `step-${stepNumber}-request.json`);
    await atomicWriteJson(out, request);
    await writeJournal(stateDir, stepNumber, { status: 'prepared', requestHash: request.requestHash, preparedAt: request.createdAt, note: `request written to ${out}` });
    console.log(`request written: ${out}`);
    console.log(`step ${stepNumber} ${request.step.id}: from ${request.step.from} -> ${request.step.to} attach ${request.step.attachNano} nanoGRAM, sender ${request.sender.state} seqno=${request.sender.seqno} balance=${request.sender.balanceNano}`);
    console.log('next: sign OFFLINE with the sender wallet mnemonic (node operations/v175-mainnet-exec.mjs sign ...)');
    return;
  }

  if (command === 'sign') {
    if (!values.request) fail('INVALID_ARGS', '--request <file> is required');
    const request = await readJson(resolve(REPO, values.request), 'REQUEST_UNREADABLE');
    let mnemonic = process.env.A9_WALLET_MNEMONIC || '';
    if (values['mnemonic-file']) mnemonic = (await readFile(resolve(REPO, values['mnemonic-file']), 'utf8')).trim();
    if (!mnemonic) fail('MNEMONIC_REQUIRED', 'provide --mnemonic-file <path> or A9_WALLET_MNEMONIC (never stored or printed)');
    const signed = await signRequest({
      request, plan, mnemonic,
      walletVersion: values['wallet-version'] || 'auto',
      timeoutSeconds: values['timeout-seconds'] ? Number(values['timeout-seconds']) : 3600,
    });
    const out = values.out ? resolve(REPO, values.out) : join(stateDir, `step-${signed.step}-signed.json`);
    await atomicWriteJson(out, signed);
    await writeJournal(stateDir, signed.step, { status: 'signed', externalMessageHashHex: signed.externalMessageHashHex, signedAt: signed.signedAt, signedTimeout: signed.timeout, walletVersion: signed.walletVersion, note: `signed record written to ${out}` });
    console.log(`signed: ${out}`);
    console.log(`step ${signed.step} ${signed.id} wallet=${signed.walletVersion} seqno=${signed.seqno} deployed=${signed.deployed} timeout=${signed.timeout}`);
    console.log(`externalMessageHash=${signed.externalMessageHashHex}`);
    console.log('NOT broadcast. Next: authorize this exact message hash, then submit --broadcast.');
    return;
  }

  if (command === 'authorize') {
    if (!values.signed) fail('INVALID_ARGS', '--signed <file> is required');
    const signed = await readJson(resolve(REPO, values.signed), 'SIGNED_UNREADABLE');
    const auth = await authorizeSigned({
      signed, plan,
      approvedBy: values['approved-by'] || '',
      ttlMinutes: values['ttl-minutes'] ? Number(values['ttl-minutes']) : 30,
    });
    const out = values.out ? resolve(REPO, values.out) : join(stateDir, `step-${auth.step}-authorization.json`);
    await atomicWriteJson(out, auth);
    console.log(`authorization written: ${out}`);
    console.log(`step ${auth.step} ${auth.stepId} externalMessageHash=${auth.externalMessageHashHex} expires=${auth.expiresAt} approvedBy=${auth.approvedBy}`);
    return;
  }

  if (command === 'submit') {
    if (!values.signed) fail('INVALID_ARGS', '--signed <file> is required');
    if (!values.authorization) fail('INVALID_ARGS', '--authorization <file> is required');
    if (!flags.has('broadcast') && !values.broadcast) fail('INVALID_ARGS', 'pass --broadcast to actually send; default is read-only');
    const signed = await readJson(resolve(REPO, values.signed), 'SIGNED_UNREADABLE');
    const authorization = await readJson(resolve(REPO, values.authorization), 'AUTHORIZATION_UNREADABLE');
    const result = await submitSigned({ plan, signed, authorization, chain, stateDir, broadcast: true });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'broadcast-unknown') {
      console.error('UNKNOWN RESULT: do NOT resend. Run: node operations/v175-mainnet-exec.mjs receipt --step <N> --wait 300');
      process.exitCode = 2;
    }
    return;
  }

  if (command === 'receipt') {
    const stepNumber = Number(values.step);
    if (!Number.isInteger(stepNumber) || stepNumber < 1 || stepNumber > 5) fail('INVALID_ARGS', '--step 1..5 is required');
    const signed = values.signed ? await readJson(resolve(REPO, values.signed), 'SIGNED_UNREADABLE') : null;
    const result = await verifyReceipt({ plan, stepNumber, chain, stateDir, signed, waitSeconds: Number(values.wait || 0), pollSeconds: Number(values.interval || 5) });
    if (result.ok) {
      console.log(`STEP ${stepNumber} RECEIPT VERIFIED${result.stateOnly ? ' (state only; no message hash)' : ''}`);
      if (result.tx) console.log(` txHash=0x${result.tx.txHashHex} lt=${result.tx.lt} feeNano=${result.tx.feeNano} inValueNano=${result.tx.inValueNano} outValueNano=${result.tx.outValueNano} outCount=${result.tx.outCount}`);
      printChecks(result.post);
    } else {
      console.error(`STEP ${stepNumber} RECEIPT NOT VERIFIED: ${result.failedPostconditions.join(', ')}`);
      if (result.externalMessageHashHex) console.error(` externalMessageHash=${result.externalMessageHashHex} txFound=${Boolean(result.tx)}`);
      printChecks(result.post);
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'recover') {
    const stepNumber = Number(values.step);
    if (!Number.isInteger(stepNumber) || stepNumber < 1 || stepNumber > 5) fail('INVALID_ARGS', '--step 1..5 is required');
    const result = await recoverStep({ plan, stepNumber, chain, stateDir });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'pending-or-unknown') process.exitCode = 1;
    return;
  }

  fail('UNKNOWN_COMMAND', `unknown command: ${command}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`ERROR${error.code ? ` [${error.code}]` : ''}: ${error.message}\n`);
    process.exitCode = error instanceof ExecError ? 1 : 2;
  });
}
