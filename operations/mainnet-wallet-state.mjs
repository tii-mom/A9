#!/usr/bin/env node
// A9 v17.5 — read-only snapshot of the configured mainnet role wallets.
//
// Verifies that the RPC endpoint really is mainnet (global_id -239 from config
// param 19), then reads account state / balance / code hash for every unique
// role address and records whether the wallet contract is active.  It never
// signs, sends, or asks for a mnemonic.
//
// Usage:
//   node operations/mainnet-wallet-state.mjs \
//     --config operations/config/mainnet.json \
//     --out output/mainnet-wallet-state-<date>.json
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTonAddress } from '../backend/src/ton-address.mjs';
import { parseBoc } from '../backend/src/ton-cell.mjs';
import { createHash } from 'node:crypto';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const MAINNET_GLOBAL_ID = -239;
const DEFAULT_MAINNET_API = 'https://toncenter.com/api/v2';

/** Code-cell hashes of common TON wallets (computed from @ton/ton 16.3.0). */
export const KNOWN_WALLET_CODE_HASHES = Object.freeze({
  'feb5ff6820e2ff0d9483e7e0d62c817d846789fb4ae580c878866d959dabd5c0': 'v4r2',
  '84dafa449f98a6987789ba232358072bc0f76dc4524002a5d0918b9a75d2d599': 'v3r2',
  '20834b7b72b112147e1b2fb457b84e74d1a30f04f737d4f62a668e9552d2b72f': 'v5r1',
});

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function getJson(apiBase, path, apiKey) {
  const url = new URL(apiBase.replace(/\/$/, '') + path);
  if (apiKey) url.searchParams.set('api-key', apiKey);
  // Public TonCenter allows only a few requests per second: throttle and
  // retry 429/5xx with backoff instead of failing the whole snapshot.
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt > 0) await sleep(1500 * attempt);
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) {
        lastError = new Error(`TonCenter ${path.split('?')[0]} HTTP ${res.status}`);
        if (res.status === 429 || res.status >= 500) continue;
        throw lastError;
      }
      const body = await res.json();
      if (!body.ok) {
        lastError = new Error(`TonCenter ${path.split('?')[0]} error: ${body.error || body.result || 'unknown'}`);
        continue;
      }
      await sleep(1200);
      return body.result;
    } catch (error) {
      lastError = error;
      if (!/HTTP 429|HTTP 5|fetch failed|error:/i.test(error.message)) throw error;
    }
  }
  throw lastError || new Error(`TonCenter ${path} failed`);
}

/** Parse `global_id` (int32) out of config param 19. */
export function parseGlobalIdParam19(bytesB64) {
  const root = parseBoc(bytesB64)[0];
  if (root.bits < 32) throw new Error('config param 19 has fewer than 32 bits');
  const unsigned = root.readBits(0, 32);
  return unsigned >= 0x80000000n ? Number(unsigned - 0x100000000n) : Number(unsigned);
}

export async function fetchChainIdentity({ apiBase = DEFAULT_MAINNET_API, apiKey = '' } = {}) {
  const p19 = await getJson(apiBase, '/getConfigParam?param=19', apiKey);
  if (!p19?.config?.bytes) throw new Error('config param 19 response has no cell bytes');
  return { globalId: parseGlobalIdParam19(p19.config.bytes) };
}

/** Read every unique role address. Returns a plain metadata-only snapshot. */
export async function readMainnetWalletState({ config, apiBase = DEFAULT_MAINNET_API, apiKey = '', now = new Date() }) {
  const identity = await fetchChainIdentity({ apiBase, apiKey });
  if (identity.globalId !== MAINNET_GLOBAL_ID) {
    throw new Error(`RPC is not mainnet: config param 19 global_id=${identity.globalId}, expected ${MAINNET_GLOBAL_ID}`);
  }
  const head = await getJson(apiBase, '/getMasterchainInfo', apiKey);

  const byAddress = new Map();
  const add = (address, role) => {
    const raw = normalizeTonAddress(address);
    if (!raw) throw new Error(`invalid role address for ${role}`);
    if (!byAddress.has(raw)) byAddress.set(raw, { address: raw, friendly: address, roles: [] });
    byAddress.get(raw).roles.push(role);
  };
  for (const [role, info] of Object.entries(config.roles || {})) add(info.address, role);
  for (const [i, signer] of (config.roles?.multisig?.signers || config.multisig?.signers || []).entries()) {
    add(signer, `multisig-signer-${i + 1}`);
  }

  const wallets = [];
  for (const entry of byAddress.values()) {
    const info = await getJson(apiBase, `/getAddressInformation?address=${encodeURIComponent(entry.address)}`, apiKey);
    let codeCellHash = null;
    let codeBocSha256 = null;
    if (info.code) {
      const bytes = Buffer.from(info.code, 'base64');
      codeBocSha256 = createHash('sha256').update(bytes).digest('hex');
      try {
        codeCellHash = await parseBoc(info.code)[0].hashHex();
      } catch { /* leave null: unparseable code is itself informative */ }
    }
    let seqno = null;
    if (info.state === 'active') {
      try {
        const wi = await getJson(apiBase, `/getWalletInformation?address=${encodeURIComponent(entry.address)}`, apiKey);
        if (wi.wallet === true && wi.seqno !== undefined) seqno = Number(wi.seqno);
      } catch { /* non-standard contracts (e.g. multisig) have no wallet seqno */ }
    } else {
      seqno = 0; // undeployed wallet: first external message must carry StateInit and use seqno 0
    }
    wallets.push({
      ...entry,
      state: info.state,
      balanceNano: String(info.balance ?? '0'),
      balanceGram: Number(info.balance ?? '0') / 1e9,
      codeCellHash,
      codeBocSha256,
      walletVersion: info.state !== 'active'
        ? 'uninitialized'
        : (codeCellHash && KNOWN_WALLET_CODE_HASHES[codeCellHash]) || 'unknown/non-standard',
      seqno,
      lastTransactionLt: info.last_transaction_id?.lt ?? null,
    });
  }
  return {
    schema: 'a9-mainnet-wallet-state/1',
    generatedAt: now.toISOString(),
    apiBase,
    network: 'mainnet',
    globalId: identity.globalId,
    masterchainSeqno: Number(head.last?.seqno ?? -1),
    wallets,
  };
}

export function formatWalletState(snapshot) {
  const lines = [`A9 mainnet wallet state @ ${snapshot.generatedAt} (global_id ${snapshot.globalId}, masterchain seqno ${snapshot.masterchainSeqno})`];
  for (const w of snapshot.wallets) {
    lines.push(`  ${w.address}  roles=${w.roles.join('|')}  state=${w.state}  balance=${w.balanceGram} GRAM  version=${w.walletVersion}  seqno=${w.seqno ?? 'n/a'}${w.codeCellHash ? `  code=${w.codeCellHash.slice(0, 16)}…` : ''}`);
  }
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const configPath = resolve(REPO_ROOT, arg('--config', 'operations/config/mainnet.json'));
    const outPath = arg('--out');
    const apiBase = arg('--api-base', DEFAULT_MAINNET_API);
    const keyEnv = arg('--api-key-env', 'TONCENTER_MAINNET_API_KEY');
    const apiKey = process.env[keyEnv] || '';
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    const snapshot = await readMainnetWalletState({ config, apiBase, apiKey });
    if (outPath) {
      const dest = resolve(REPO_ROOT, outPath);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, JSON.stringify(snapshot, null, 2) + '\n');
    }
    if (process.argv.includes('--json')) console.log(JSON.stringify(snapshot, null, 2));
    else console.log(formatWalletState(snapshot));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
