// A9 Protocol v15/v16 — Acton-backed promo and presale broadcasters.
// Runs Acton Tolk scripts asynchronously with strict safety gates and NO synthetic hash fallback.
import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { normalizeTonAddress } from './ton-address.mjs';
import { promisify } from 'node:util';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
// 新仓库协议工程根：优先 A9_PROTOCOL_ROOT，默认指向 contracts/v17.5。
// Both entry points resolve inside the independent v17.5 Acton project.
const DEFAULT_PROTOCOL_ROOT = process.env.A9_PROTOCOL_ROOT
  ? resolve(process.env.A9_PROTOCOL_ROOT)
  : resolve(__dirname, '../../contracts/v17.5');

const ACTON_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT',
  'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'ACTON_WALLETS_FILE', 'ACTON_USE_PROXY', 'ACTON_LOG_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'OPS_CONFIRM', 'OPS_CONFIRM_MAINNET',
];

function withActonNetworkKeyEnv(network, baseEnv = process.env) {
  const safeEnv = Object.fromEntries(ACTON_ENV_KEYS.filter((key) => baseEnv?.[key] !== undefined)
    .map((key) => [key, baseEnv[key]]));
  const fallback = String(baseEnv?.TONCENTER_API_KEY || '').trim();
  if (network === 'mainnet') {
    const k = String(baseEnv?.TONCENTER_MAINNET_API_KEY || fallback).trim();
    return { ...safeEnv, ...(k ? { TONCENTER_MAINNET_API_KEY: k } : {}) };
  }
  if (network === 'testnet') {
    const k = String(baseEnv?.TONCENTER_TESTNET_API_KEY || fallback).trim();
    return { ...safeEnv, ...(k ? { TONCENTER_TESTNET_API_KEY: k } : {}) };
  }
  return safeEnv;
}

function requirePayoutBinding(network, expected, queryId) {
  if (network !== 'mainnet') return;
  if (!expected || !/^[1-9]\d{0,19}$/.test(String(queryId)) || BigInt(queryId) >= (1n << 64n)) {
    throw Object.assign(new Error('Missing expected mainnet wallet or deterministic uint64 query id'), { notSent: true });
  }
}

function normalizeFullTxHashHex(rawHex) {
  const clean = String(rawHex || '').replace(/^0x/i, '').toLowerCase();
  return `0x${clean.padStart(64, '0')}`;
}

// No --balance and no signing. Never include wallet list output or process diagnostics in a heartbeat.
export async function checkActonSigner({ projectRoot, baseEnv, hotWalletName, expectedHotWalletAddress }) {
  const env = Object.fromEntries(ACTON_ENV_KEYS.filter(k => baseEnv[k] !== undefined).map(k => [k, baseEnv[k]]));
  const options = { cwd: projectRoot, env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' };
  let actonVersion = null;
  const fail = lastPreflightError => ({ signerReady: false, actonVersion, walletMatched: false, lastPreflightError });
  try {
    const { stdout } = await execFileAsync('acton', ['--version'], options);
    actonVersion = /^acton (\d+\.\d+\.\d+)(?:\s|$)/.exec(stdout)?.[1] ?? null;
    if (actonVersion !== '1.1.0') return fail('ACTON_VERSION_MISMATCH');
  } catch { return fail('ACTON_UNAVAILABLE'); }
  try {
    for (const file of ['presale-transfer.tolk', 'presale-refund.tolk']) {
      await access(resolve(projectRoot, 'scripts', file), constants.R_OK);
    }
  } catch { return fail('ACTON_SCRIPT_UNAVAILABLE'); }
  try {
    if (env.ACTON_WALLETS_FILE) await access(resolve(projectRoot, env.ACTON_WALLETS_FILE), constants.R_OK);
    const { stdout } = await execFileAsync('acton', ['wallet', 'list', '--json'], options);
    const matches = JSON.parse(stdout).wallets.filter(w => w.name === hotWalletName);
    const expected = normalizeTonAddress(expectedHotWalletAddress);
    if (!expected || matches.length !== 1 || normalizeTonAddress(matches[0].address) !== expected) {
      return fail('ACTON_WALLET_MISMATCH');
    }
  } catch { return fail('ACTON_WALLET_UNAVAILABLE'); }
  return { signerReady: true, actonVersion, walletMatched: true, lastPreflightError: null };
}

async function runActonScript({ network, scriptRelPath, cwd, env, spawnImpl }) {
  const args = ['script', '--net', network, scriptRelPath];
  const options = { cwd, env, encoding: 'utf8', timeout: 180000 };
  let started = false;
  try {
    if (typeof spawnImpl === 'function') {
      const res = spawnImpl('acton', args, options);
      started = res.pid > 0 || res.status != null || Boolean(res.signal);
      if (res.error || res.status !== 0 || res.signal) throw res.error || new Error('ACTON_EXIT');
      return String(res.stdout || '');
    }
    const pending = execFileAsync('acton', args, options);
    pending.child.once('spawn', () => { started = true; });
    return String((await pending).stdout || '');
  } catch (err) {
    // Only the OS can attest to a failed spawn. stderr can contain earlier successes or secrets.
    const notSent = !started && !err?.signal && !err?.killed && /^spawn /.test(err?.syscall)
      && ['ENOENT', 'EACCES', 'ENOEXEC', 'ENOTDIR', 'EAGAIN'].includes(err?.code);
    const code = notSent ? 'ACTON_NOT_STARTED' : 'ACTON_BROADCAST_UNKNOWN';
    throw Object.assign(new Error(code), { code, notSent });
  }
}

export function createActonPromoBroadcaster({
  network = process.env.A9_NETWORK || 'testnet',
  hotWalletName = process.env.A9_PROMO_HOT_WALLET_NAME || 'promoHotWallet',
  expectedHotWalletAddress = process.env.A9_PROMO_HOT_WALLET_ADDRESS || null,
  jettonMasterAddress = process.env.A9_JETTON_MASTER_ADDRESS,
  transferGasNano = process.env.A9_PROMO_TRANSFER_GAS_NANO || '50000000',
  projectRoot = DEFAULT_PROTOCOL_ROOT,
  scriptPath = 'scripts/presale-transfer.tolk',
  baseEnv = process.env,
  spawnImpl = null,
} = {}) {
  if (!jettonMasterAddress) throw new Error('A9_JETTON_MASTER_ADDRESS is required for live promo broadcaster');
  if (network !== 'testnet' && network !== 'mainnet') throw new Error(`invalid network: ${network}`);

  return async function broadcastPromoPayout(payoutInstruction) {
    requirePayoutBinding(network, expectedHotWalletAddress, payoutInstruction.queryId);
    const queryId = payoutInstruction.queryId ? String(payoutInstruction.queryId) : String(Date.now());
    const env = {
      ...withActonNetworkKeyEnv(network, baseEnv),
      OPS_EXECUTE: 'true',
      A9_NETWORK: network,
      A9_PRESALE_HOT_WALLET_NAME: hotWalletName,
      ...(expectedHotWalletAddress ? { A9_EXPECTED_HOT_WALLET_ADDRESS: expectedHotWalletAddress } : {}),
      A9_JETTON_MASTER_ADDRESS: jettonMasterAddress,
      A9_PAYOUT_RECIPIENT: payoutInstruction.recipient,
      A9_PAYOUT_AMOUNT_RAW: String(payoutInstruction.jettonAmountRaw),
      A9_PROMO_TRANSFER_GAS_NANO: String(payoutInstruction.attachedTonNano || transferGasNano),
      A9_QUERY_ID: queryId,
    };

    const stdout = await runActonScript({ network, scriptRelPath: scriptPath, cwd: projectRoot, env, spawnImpl });
    const match = stdout.match(/PROMO_PAYOUT_TX=(0x[0-9a-fA-F]+)/);
    if (!match) {
      throw new Error('acton promo payout completed without emitting PROMO_PAYOUT_TX hash');
    }
    return { txHash: normalizeFullTxHashHex(match[1]) };
  };
}

/**
 * GRAM native refund broadcaster backed by scripts/presale-refund.tolk.
 * Strictly requires an explicit presale hot wallet name distinct from promoHotWallet.
 */
export function createActonGramRefundBroadcaster({
  network = process.env.A9_NETWORK || 'testnet',
  hotWalletName = process.env.A9_PRESALE_HOT_WALLET_NAME || '',
  expectedHotWalletAddress = process.env.A9_PRESALE_HOT_WALLET_ADDRESS || null,
  projectRoot = DEFAULT_PROTOCOL_ROOT,
  scriptPath = 'scripts/presale-refund.tolk',
  baseEnv = process.env,
  spawnImpl = null,
} = {}) {
  if (!hotWalletName) throw new Error('A9_PRESALE_HOT_WALLET_NAME is required for live GRAM refund broadcaster');
  if (network !== 'testnet' && network !== 'mainnet') throw new Error(`invalid network: ${network}`);

  return async function broadcastGramRefund(instruction) {
    requirePayoutBinding(network, expectedHotWalletAddress, instruction.queryId);
    const tonNano = BigInt(instruction?.tonNano || 0);
    if (tonNano <= 0n || !instruction?.recipient) {
      throw new Error('invalid GRAM refund instruction (recipient and positive tonNano required)');
    }
    const memo = instruction.memo || (instruction.queryId ? `refund:${instruction.queryId}` : '');
    const env = {
      ...withActonNetworkKeyEnv(network, baseEnv),
      OPS_EXECUTE: 'true',
      A9_NETWORK: network,
      A9_PRESALE_HOT_WALLET_NAME: hotWalletName,
      ...(expectedHotWalletAddress ? { A9_EXPECTED_HOT_WALLET_ADDRESS: expectedHotWalletAddress } : {}),
      A9_REFUND_RECIPIENT: instruction.recipient,
      A9_REFUND_TON_NANO: tonNano.toString(),
      A9_REFUND_MEMO: memo,
    };

    const stdout = await runActonScript({ network, scriptRelPath: scriptPath, cwd: projectRoot, env, spawnImpl });
    const match = stdout.match(/GRAM_REFUND_TX=(0x[0-9a-fA-F]+)/);
    if (!match) {
      throw new Error('acton GRAM refund completed without emitting GRAM_REFUND_TX hash');
    }
    return { txHash: normalizeFullTxHashHex(match[1]) };
  };
}
