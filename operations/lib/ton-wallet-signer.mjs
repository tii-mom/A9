// Offline TON wallet derivation + signed external-in message builder/verifier for the A9 mainnet
// per-transfer signing path. This module never opens a network connection, never talks to a
// wallet, and never broadcasts anything: callers persist/broadcast the returned BOC themselves.
//
// Required dependencies (pinned exactly in .github/ci-tools/package.json):
//   @ton/ton@16.3.0   @ton/crypto@4.0.1
// Install command (from the repository root):
//   cd .github/ci-tools && pnpm install --ignore-scripts --frozen-lockfile
// In this environment pnpm may not be on PATH; use the absolute binary instead:
//   cd .github/ci-tools && /Users/yu1/.gemini/antigravity/bin/pnpm install --ignore-scripts --frozen-lockfile
// The module resolves its dependencies from the regular Node resolution chain first and then
// from .github/ci-tools/package.json, so it works from a bare repository root checkout without
// a root node_modules entry and without NODE_PATH.
//
// Signing formats handled here (verified against @ton/ton@16.3.0):
//   - v4r2 / v3r2: wallet transfer body = 64-byte signature || signing message  ("front" layout)
//   - v5r1:        wallet transfer body = signing message || 64-byte signature  ("tail" layout)
// For v5r1 the signing message is an external request (auth prefix "sign", 0x7369676e) whose
// wallet_id is derived from networkGlobalId -239 (mainnet) and the client context
// { walletVersion: 'v5r1', workchain, subwalletNumber: 0 }. The @ton/ton helper adds
// SendMode.IGNORE_ERRORS to v5r1 external actions on top of PAY_GAS_SEPARATELY (effective 3).
// v4r2 and v3r2 use the default walletId 698983191 + workchain and send mode PAY_GAS_SEPARATELY (1).
//
// Secret-handling rules: mnemonics and secret keys are never logged, never embedded in error
// messages, and never returned from the build/verify helpers. deriveWallet returns secretKey
// to its caller by design; callers must keep it in memory and must not print or persist it.

import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Wallet versions supported by this signer. */
export const SUPPORTED_WALLET_VERSIONS = Object.freeze(['v4r2', 'v5r1', 'v3r2']);

/** TON mainnet networkGlobalId used by v5r1 wallet ids. */
export const TON_MAINNET_GLOBAL_ID = -239;

/** Base wallet id used by the default v4r2 / v3r2 contract (698983191 + workchain). */
export const V4R2_DEFAULT_WALLET_ID_BASE = 698983191;

/** Default transfer timeout: one hour from now, in Unix seconds. */
export const DEFAULT_TRANSFER_TIMEOUT_SECONDS = 3600;

/** Auth prefix of a v5r1 external signed request ("sign"). */
const V5R1_AUTH_SIGNED_EXTERNAL = 0x7369676e;

const MNEMONIC_WORDS = 24;
const MAX_COINS = (1n << 120n) - 1n;
const MAX_UINT32 = 0xffffffff;

export class TonWalletSignerError extends Error {
  /**
   * @param {string} code stable machine-readable error code
   * @param {string} message human-readable message (must never contain mnemonic words or key bytes)
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = 'TonWalletSignerError';
    this.code = code;
  }
}

function fail(code, message, options) {
  return new TonWalletSignerError(code, message, options);
}

// ---------------------------------------------------------------------------
// Dependency loading (regular resolution, then the pinned ci-tools manifest)
// ---------------------------------------------------------------------------

function loadDependency(name) {
  const fromModule = createRequire(import.meta.url);
  try {
    return fromModule(name);
  } catch (firstError) {
    const fromCiTools = createRequire(join(REPO_ROOT, '.github/ci-tools/package.json'));
    try {
      return fromCiTools(name);
    } catch (secondError) {
      throw new Error(
        `${name} is not installed. Install the pinned TON dependencies with: ` +
        'cd .github/ci-tools && pnpm install --ignore-scripts --frozen-lockfile',
        { cause: secondError ?? firstError },
      );
    }
  }
}

let tonLib;
let cryptoLib;
try {
  tonLib = loadDependency('@ton/ton');
  cryptoLib = loadDependency('@ton/crypto');
} catch (error) {
  throw new Error(
    'TON wallet signer dependencies (@ton/ton, @ton/crypto) are unavailable. Install them with: ' +
    'cd .github/ci-tools && pnpm install --ignore-scripts --frozen-lockfile',
    { cause: error },
  );
}

// @ton/ton re-exports the @ton/core primitives used below (Address, Cell, internal, external,
// storeMessage/loadMessage, contractAddress, SendMode, ...), so no separate @ton/core dependency
// is required at the repository root.
const {
  Address,
  Cell,
  SendMode,
  beginCell,
  contractAddress,
  external,
  internal,
  loadMessage,
  loadStateInit,
  storeMessage,
  storeMessageRelaxed,
  storeStateInit,
} = tonLib;
const {
  keyPairFromSecretKey,
  mnemonicToPrivateKey,
  mnemonicValidate,
  signVerify,
} = cryptoLib;

// ---------------------------------------------------------------------------
// Small validation helpers
// ---------------------------------------------------------------------------

function normalizeVersion(version, { allowDefault = false, label = 'version' } = {}) {
  if ((version === undefined || version === null) && allowDefault) return 'v4r2';
  if (typeof version !== 'string' || !SUPPORTED_WALLET_VERSIONS.includes(version)) {
    const shown = typeof version === 'string' ? version : typeof version;
    throw fail(
      'UNSUPPORTED_WALLET_VERSION',
      `unsupported wallet ${label}: ${shown}; supported versions: ${SUPPORTED_WALLET_VERSIONS.join(', ')}`,
    );
  }
  return version;
}

function validateWorkchain(workchain, label = 'workchain') {
  if (workchain === undefined || workchain === null) return 0;
  if (workchain !== 0 && workchain !== -1) {
    throw fail('INVALID_WORKCHAIN', `${label} must be 0 (basechain) or -1 (masterchain)`);
  }
  return workchain;
}

function parseAddress(value, label) {
  if (typeof value !== 'string') {
    throw fail('INVALID_ADDRESS', `${label} must be a TON address string (raw or friendly)`);
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value) {
    throw fail('INVALID_ADDRESS', `${label} must be a TON address string without surrounding whitespace`);
  }
  try {
    return Address.parse(trimmed);
  } catch (error) {
    throw fail('INVALID_ADDRESS', `${label} is not a valid TON address`, { cause: error });
  }
}

/**
 * Convert a raw ("0:hex") or friendly ("EQ..."/"UQ...") TON address to its raw form.
 * Test-only friendly addresses are accepted and converted to their raw form; callers that must
 * reject testnet flags should check the original string.
 * @param {string} addressString raw or friendly address
 * @returns {string} canonical raw address ("<workchain>:<64 lowercase hex>")
 */
export function toRawAddress(addressString) {
  return parseAddress(addressString, 'address').toRawString();
}

/**
 * Compare two TON addresses regardless of raw/friendly/bounceable/test-only encoding.
 * Invalid or non-string inputs return false rather than throwing.
 * @param {string} friendlyOrRaw
 * @param {string} rawOrFriendly
 * @returns {boolean}
 */
export function addressEquals(friendlyOrRaw, rawOrFriendly) {
  if (typeof friendlyOrRaw !== 'string' || typeof rawOrFriendly !== 'string') return false;
  try {
    return Address.parse(friendlyOrRaw).equals(Address.parse(rawOrFriendly));
  } catch {
    return false;
  }
}

function friendlyAddress(address) {
  return address.toString({ urlSafe: true, bounceable: true, testOnly: false });
}

function cloneWalletId(walletId) {
  if (typeof walletId === 'number') return walletId;
  return {
    networkGlobalId: walletId.networkGlobalId,
    context: {
      walletVersion: walletId.context.walletVersion,
      workchain: walletId.context.workchain,
      subwalletNumber: walletId.context.subwalletNumber,
    },
  };
}

function defaultV5R1WalletId(workchain) {
  return {
    networkGlobalId: TON_MAINNET_GLOBAL_ID,
    context: { walletVersion: 'v5r1', workchain, subwalletNumber: 0 },
  };
}

function validateV5R1WalletId(walletId, workchain) {
  if (!walletId || typeof walletId !== 'object' || Array.isArray(walletId)) {
    throw fail('INVALID_WALLET', 'v5r1 walletId must be an object with networkGlobalId and context');
  }
  if (walletId.networkGlobalId !== TON_MAINNET_GLOBAL_ID) {
    throw fail(
      'UNSUPPORTED_NETWORK',
      `v5r1 walletId.networkGlobalId must be ${TON_MAINNET_GLOBAL_ID} (mainnet)`,
    );
  }
  const context = walletId.context;
  if (!context || typeof context !== 'object' || Array.isArray(context)
    || context.walletVersion !== 'v5r1'
    || context.workchain !== workchain
    || !Number.isInteger(context.subwalletNumber)
    || context.subwalletNumber < 0 || context.subwalletNumber > 0x7fff) {
    throw fail(
      'INVALID_WALLET',
      'v5r1 walletId.context must be { walletVersion: "v5r1", workchain, subwalletNumber: 0..32767 } matching the wallet workchain',
    );
  }
  return {
    networkGlobalId: walletId.networkGlobalId,
    context: {
      walletVersion: 'v5r1',
      workchain: context.workchain,
      subwalletNumber: context.subwalletNumber,
    },
  };
}

function normalizeKeyMaterial(value, label, byteLength) {
  let buffer;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    buffer = Buffer.from(value);
  } else if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
    // Node's JSON representation of a Buffer, for wallets that went through JSON round-trips.
    buffer = Buffer.from(value.data);
  } else if (typeof value === 'string') {
    const hex = value.trim();
    if (hex.length !== byteLength * 2 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw fail('INVALID_KEY', `${label} must be ${byteLength} bytes (${byteLength * 2} hex characters)`);
    }
    buffer = Buffer.from(hex, 'hex');
  } else {
    throw fail('INVALID_KEY', `${label} must be a ${byteLength}-byte Buffer, Uint8Array, or hex string`);
  }
  if (buffer.length !== byteLength) {
    throw fail('INVALID_KEY', `${label} must be exactly ${byteLength} bytes`);
  }
  return buffer;
}

function decodeBase64(value, label) {
  let buffer;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    buffer = Buffer.from(value);
  } else if (typeof value === 'string') {
    const cleaned = value.trim();
    if (cleaned === '' || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      throw fail('INVALID_BASE64', `${label} must be a non-empty standard base64 string`);
    }
    buffer = Buffer.from(cleaned, 'base64');
    if (buffer.length === 0 || buffer.toString('base64') !== cleaned) {
      throw fail('INVALID_BASE64', `${label} must be a non-empty standard base64 string`);
    }
  } else {
    throw fail('INVALID_BASE64', `${label} must be a non-empty standard base64 string`);
  }
  if (buffer.length === 0) {
    throw fail('INVALID_BASE64', `${label} must be a non-empty standard base64 string`);
  }
  return buffer;
}

function parseSingleCellBoc(value, label) {
  const buffer = decodeBase64(value, label);
  let cells;
  try {
    cells = Cell.fromBoc(buffer);
  } catch (error) {
    throw fail('INVALID_BOC', `${label} is not a valid TON cell BOC`, { cause: error });
  }
  if (cells.length !== 1) {
    throw fail('INVALID_BOC', `${label} must contain exactly one root cell (got ${cells.length})`);
  }
  return cells[0];
}

// ---------------------------------------------------------------------------
// Mnemonic + wallet derivation
// ---------------------------------------------------------------------------

/**
 * Normalize and shape-check a 24-word TON mnemonic. This checks only word count and that every
 * word is a non-empty string; the BIP-39-style TON wordlist/checksum validation is performed
 * asynchronously by deriveWallet (mnemonicValidate) and reported without echoing any word.
 * @param {string|string[]} input whitespace-separated 24 words or an array of 24 words
 * @returns {readonly string[]} frozen array of 24 lowercased, trimmed words
 */
export function parseMnemonic(input) {
  let words;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') {
      throw fail('INVALID_MNEMONIC', `mnemonic is required: expected ${MNEMONIC_WORDS} words`);
    }
    words = trimmed.split(/\s+/u).map((word) => word.toLowerCase());
  } else if (Array.isArray(input)) {
    if (input.length === 0) {
      throw fail('INVALID_MNEMONIC', `mnemonic is required: expected ${MNEMONIC_WORDS} words`);
    }
    words = input.map((word, index) => {
      if (typeof word !== 'string') {
        throw fail('INVALID_MNEMONIC', `mnemonic word at index ${index} must be a non-empty string`);
      }
      const normalized = word.trim().toLowerCase();
      if (normalized === '') {
        throw fail('INVALID_MNEMONIC', `mnemonic word at index ${index} must be a non-empty string`);
      }
      return normalized;
    });
  } else {
    throw fail(
      'INVALID_MNEMONIC',
      `mnemonic is required: expected ${MNEMONIC_WORDS} words as a string or an array`,
    );
  }
  if (words.length !== MNEMONIC_WORDS) {
    throw fail(
      'INVALID_MNEMONIC',
      `mnemonic must contain exactly ${MNEMONIC_WORDS} words (got ${words.length})`,
    );
  }
  return Object.freeze(words);
}

function buildContract({ version, publicKey, workchain, walletId }) {
  let contract;
  let resolvedWalletId;
  if (version === 'v4r2') {
    resolvedWalletId = walletId === undefined || walletId === null
      ? V4R2_DEFAULT_WALLET_ID_BASE + workchain
      : walletId;
    if (!Number.isInteger(resolvedWalletId) || resolvedWalletId < 0 || resolvedWalletId > MAX_UINT32) {
      throw fail('INVALID_WALLET', 'v4r2 walletId must be a uint32 number');
    }
    contract = tonLib.WalletContractV4.create({ publicKey, workchain, walletId: resolvedWalletId });
  } else if (version === 'v3r2') {
    resolvedWalletId = walletId === undefined || walletId === null
      ? V4R2_DEFAULT_WALLET_ID_BASE + workchain
      : walletId;
    if (!Number.isInteger(resolvedWalletId) || resolvedWalletId < 0 || resolvedWalletId > MAX_UINT32) {
      throw fail('INVALID_WALLET', 'v3r2 walletId must be a uint32 number');
    }
    contract = tonLib.WalletContractV3R2.create({ publicKey, workchain, walletId: resolvedWalletId });
  } else if (version === 'v5r1') {
    resolvedWalletId = walletId === undefined || walletId === null
      ? defaultV5R1WalletId(workchain)
      : validateV5R1WalletId(walletId, workchain);
    // Always pass an explicit mainnet client-context walletId: the @ton/ton default context
    // hardcodes workchain 0 even when a different workchain argument is supplied.
    contract = tonLib.WalletContractV5R1.create({
      publicKey,
      workchain,
      walletId: resolvedWalletId,
    });
  } else {
    throw fail('UNSUPPORTED_WALLET_VERSION', `unsupported wallet version: ${String(version)}`);
  }
  return { contract, walletId: resolvedWalletId };
}

function contractKind(version) {
  if (version === 'v4r2') return 'WalletContractV4';
  if (version === 'v5r1') return 'WalletContractV5R1';
  return 'WalletContractV3R2';
}

/**
 * Derive a TON wallet address, key pair and StateInit offline from a 24-word mnemonic.
 * Addresses are mainnet (testOnly: false); friendly addresses are bounceable URL-safe.
 *
 * @param {object} args
 * @param {string|string[]} args.mnemonic 24-word TON mnemonic (string or array)
 * @param {'v4r2'|'v5r1'|'v3r2'} [args.version='v4r2']
 * @param {0|-1} [args.workchain=0]
 * @returns {Promise<{
 *   version: string,
 *   workchain: number,
 *   address: string,
 *   raw: string,
 *   publicKey: Buffer,
 *   secretKey: Buffer,
 *   walletId: number | { networkGlobalId: number, context: { walletVersion: 'v5r1', workchain: number, subwalletNumber: number } },
 *   init: { codeBoc64: string, dataBoc64: string },
 *   contractRef: { kind: string, version: string, workchain: number, walletId: number|object, address: string, addressFriendly: string }
 * }>}
 */
export async function deriveWallet(args = {}) {
  const { mnemonic, version = 'v4r2', workchain = 0 } = args ?? {};
  if (mnemonic === undefined || mnemonic === null) {
    throw fail('INVALID_MNEMONIC', `mnemonic is required: expected ${MNEMONIC_WORDS} words`);
  }
  const normalizedVersion = normalizeVersion(version, { allowDefault: true });
  const normalizedWorkchain = validateWorkchain(workchain);
  const words = parseMnemonic(mnemonic);

  let valid = false;
  try {
    valid = await mnemonicValidate(words);
  } catch {
    valid = false;
  }
  if (valid !== true) {
    throw fail(
      'INVALID_MNEMONIC',
      `mnemonic failed TON wordlist/checksum validation; expected a valid ${MNEMONIC_WORDS}-word TON mnemonic`,
    );
  }

  let keyPair;
  try {
    keyPair = await mnemonicToPrivateKey(words);
  } catch (error) {
    throw fail('INVALID_MNEMONIC', 'mnemonic could not be converted to a TON key pair', { cause: error });
  }
  const publicKey = Buffer.from(keyPair.publicKey);
  const secretKey = Buffer.from(keyPair.secretKey);

  let built;
  try {
    built = buildContract({ version: normalizedVersion, publicKey, workchain: normalizedWorkchain });
  } catch (error) {
    if (error instanceof TonWalletSignerError) throw error;
    throw fail('WALLET_DERIVATION_FAILED', 'could not derive the wallet contract from the key pair', { cause: error });
  }
  const { contract, walletId } = built;
  const raw = contract.address.toRawString();
  const address = friendlyAddress(contract.address);
  const init = {
    codeBoc64: contract.init.code.toBoc().toString('base64'),
    dataBoc64: contract.init.data.toBoc().toString('base64'),
  };
  return {
    version: normalizedVersion,
    workchain: normalizedWorkchain,
    address,
    raw,
    publicKey,
    secretKey,
    walletId: cloneWalletId(walletId),
    init,
    // JSON-safe reference describing the contract. The actual @ton/ton contract instance is
    // rebuilt internally by buildSignedExternalTransfer from these parameters; no provider is
    // needed for offline signing.
    contractRef: {
      kind: contractKind(normalizedVersion),
      version: normalizedVersion,
      workchain: normalizedWorkchain,
      walletId: cloneWalletId(walletId),
      address: raw,
      addressFriendly: address,
    },
  };
}

// ---------------------------------------------------------------------------
// Signed external-in transfer builder
// ---------------------------------------------------------------------------

function valueToNano(valueNano) {
  let value;
  if (typeof valueNano === 'bigint') {
    value = valueNano;
  } else if (typeof valueNano === 'number') {
    if (!Number.isSafeInteger(valueNano)) {
      throw fail('INVALID_VALUE', 'valueNano must be an integer amount in nanoTON');
    }
    value = BigInt(valueNano);
  } else if (typeof valueNano === 'string') {
    const trimmed = valueNano.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw fail('INVALID_VALUE', 'valueNano string must contain only decimal digits (nanoTON)');
    }
    value = BigInt(trimmed);
  } else {
    throw fail('INVALID_VALUE', 'valueNano must be a bigint, safe integer, or decimal string of nanoTON');
  }
  if (value < 0n) {
    throw fail('INVALID_VALUE', 'valueNano must not be negative');
  }
  if (value > MAX_COINS) {
    throw fail('INVALID_VALUE', 'valueNano exceeds the maximum TON coin amount');
  }
  return value;
}

function validateSeqno(seqno) {
  if (!Number.isInteger(seqno) || seqno < 0 || seqno > MAX_UINT32) {
    throw fail('INVALID_SEQNO', 'seqno must be an integer in [0, 2^32 - 1]');
  }
  return seqno;
}

function resolveTimeout(timeout) {
  if (timeout === undefined || timeout === null) {
    return Math.floor(Date.now() / 1000) + DEFAULT_TRANSFER_TIMEOUT_SECONDS;
  }
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_UINT32) {
    throw fail('INVALID_TIMEOUT', 'timeout must be Unix seconds in [1, 2^32 - 1]');
  }
  return timeout;
}

/**
 * Build and sign an external-in message carrying one internal value transfer.
 *
 * @param {object} args
 * @param {object} args.wallet result of deriveWallet (or a JSON-compatible equivalent)
 * @param {Buffer|Uint8Array|string} args.secretKey 64-byte Ed25519 secret key (Buffer or hex)
 * @param {number} args.seqno wallet seqno to sign (caller reads it from the chain)
 * @param {boolean} args.deployed true when the wallet contract is already active on-chain
 *   (caller must confirm from chain state); false embeds the StateInit/init in the external message
 * @param {string} args.to recipient raw or friendly address
 * @param {bigint|number|string} args.valueNano transfer value in nanoTON
 * @param {string} args.bodyBoc64 base64 BOC of the single target internal-message body cell
 * @param {string|null} [args.targetInitBoc64=null] base64 BOC of the target contract's StateInit cell
 *   (contract deployments MUST pass it; the state-init hash is cross-checked against `to`)
 * @param {boolean} [args.bounce=false] bounce flag of the internal message
 * @param {number} [args.timeout] Unix seconds; defaults to now + 3600
 * @returns {{
 *   bocBase64: string,
 *   bodyBoc64: string,
 *   innerBodyBoc64: string,
 *   transferHashHex: string,
 *   externalMessageHashHex: string,
 *   walletAddressRaw: string,
 *   walletAddressFriendly: string,
 *   destinationRaw: string,
 *   destinationFriendly: string,
 *   valueNano: string,
 *   bodyHashHex: string (hash of the target internal-message body cell, i.e. bodyBoc64; equals innerBodyHashHex),
 *   innerBodyHashHex: string (alias of bodyHashHex),
 *   seqno: number,
 *   timeout: number,
 *   bounce: boolean,
 *   deployed: boolean,
 *   hasInit: boolean,
 *   sendMode: number,
 *   version: string,
 *   signatureLayout: 'front'|'tail'
 * }}
 */
export function buildSignedExternalTransfer(args = {}) {
  const {
    wallet,
    secretKey,
    seqno,
    deployed,
    to,
    valueNano,
    bodyBoc64,
    targetInitBoc64 = null,
    bounce = false,
    timeout,
  } = args ?? {};

  if (!wallet || typeof wallet !== 'object' || Array.isArray(wallet)) {
    throw fail('INVALID_WALLET', 'wallet must be an object returned by deriveWallet');
  }
  const version = normalizeVersion(wallet.version, { label: 'version' });
  const publicKey = normalizeKeyMaterial(wallet.publicKey, 'wallet.publicKey', 32);

  // Reject a missing or mismatched signing key before touching any sensitive bytes.
  if (secretKey === undefined || secretKey === null) {
    throw fail('INVALID_KEY', 'secretKey is required');
  }
  const secret = normalizeKeyMaterial(secretKey, 'secretKey', 64);
  let derivedPublicKey;
  try {
    derivedPublicKey = keyPairFromSecretKey(secret).publicKey;
  } catch (error) {
    throw fail('INVALID_KEY', 'secretKey is not a valid Ed25519 secret key', { cause: error });
  }
  if (!Buffer.from(derivedPublicKey).equals(publicKey)) {
    throw fail('KEY_MISMATCH', 'secretKey does not match wallet.publicKey');
  }

  // Resolve and cross-check the wallet address metadata.
  let expectedAddress = null;
  if (wallet.raw !== undefined && wallet.raw !== null) {
    expectedAddress = parseAddress(wallet.raw, 'wallet.raw');
  }
  if (wallet.address !== undefined && wallet.address !== null) {
    const fromFriendly = parseAddress(wallet.address, 'wallet.address');
    if (expectedAddress && !fromFriendly.equals(expectedAddress)) {
      throw fail('INVALID_WALLET', 'wallet.address and wallet.raw refer to different addresses');
    }
    expectedAddress = fromFriendly;
  }
  if (!expectedAddress) {
    throw fail('INVALID_WALLET', 'wallet.raw (or wallet.address) is required');
  }
  const workchain = wallet.workchain === undefined || wallet.workchain === null
    ? expectedAddress.workChain
    : validateWorkchain(wallet.workchain, 'wallet.workchain');
  if (expectedAddress.workChain !== workchain) {
    throw fail('WALLET_MISMATCH', 'wallet address workchain does not match wallet.workchain');
  }

  const address = parseAddress(to, 'to');
  const value = valueToNano(valueNano);
  const checkedSeqno = validateSeqno(seqno);
  const checkedTimeout = resolveTimeout(timeout);
  if (typeof deployed !== 'boolean') {
    throw fail(
      'INVALID_DEPLOYED_FLAG',
      'deployed must be a boolean: true only if the wallet is already active on-chain, false to include its init',
    );
  }
  if (typeof bounce !== 'boolean') {
    throw fail('INVALID_BOUNCE', 'bounce must be a boolean');
  }
  const bodyCell = parseSingleCellBoc(bodyBoc64, 'bodyBoc64');
  // Optional StateInit for the destination contract (required to deploy a contract
  // via an internal message). It must hash to the destination address, otherwise
  // the message would deploy the wrong code or fail action-phase checks.
  let targetInit;
  let hasTargetInit = false;
  if (targetInitBoc64 !== null && targetInitBoc64 !== undefined) {
    const initCell = parseSingleCellBoc(targetInitBoc64, 'targetInitBoc64');
    try {
      targetInit = loadStateInit(initCell.beginParse());
    } catch (error) {
      throw fail('INVALID_TARGET_INIT', 'targetInitBoc64 is not a valid StateInit cell', { cause: error });
    }
    if (!targetInit.code) throw fail('INVALID_TARGET_INIT', 'targetInitBoc64 has no code cell');
    let derived;
    try { derived = contractAddress(address.workChain, targetInit); } catch (error) {
      throw fail('INVALID_TARGET_INIT', 'cannot derive a contract address from targetInitBoc64', { cause: error });
    }
    if (!derived.equals(address)) throw fail('TARGET_INIT_MISMATCH', 'targetInitBoc64 does not hash to the destination address');
    hasTargetInit = true;
  }

  let built;
  try {
    built = buildContract({ version, publicKey, workchain, walletId: wallet.walletId });
  } catch (error) {
    if (error instanceof TonWalletSignerError) throw error;
    throw fail('INVALID_WALLET', 'could not rebuild the wallet contract from wallet metadata', { cause: error });
  }
  const { contract } = built;
  const contractRaw = contract.address.toRawString();
  if (!contract.address.equals(expectedAddress)) {
    throw fail(
      'WALLET_MISMATCH',
      'wallet address does not match the contract derived from its publicKey, version, workchain and walletId',
    );
  }
  // If init metadata is supplied it must be the canonical StateInit for this wallet.
  if (wallet.init !== undefined && wallet.init !== null) {
    if (typeof wallet.init !== 'object' || Array.isArray(wallet.init)) {
      throw fail('INVALID_WALLET', 'wallet.init must be an object with codeBoc64 and dataBoc64');
    }
    const codeCell = parseSingleCellBoc(wallet.init.codeBoc64, 'wallet.init.codeBoc64');
    const dataCell = parseSingleCellBoc(wallet.init.dataBoc64, 'wallet.init.dataBoc64');
    if (!codeCell.equals(contract.init.code) || !dataCell.equals(contract.init.data)) {
      throw fail('WALLET_MISMATCH', 'wallet.init does not match the wallet contract derived from its parameters');
    }
  }

  const innerMessage = internal({
    to: address,
    value,
    bounce,
    body: bodyCell,
    ...(hasTargetInit ? { init: targetInit } : {}),
  });

  let transfer;
  try {
    if (version === 'v5r1') {
      // v5r1 requires authType: 'external' for an external-in signed request. The helper places
      // the signature at the tail and ORs SendMode.IGNORE_ERRORS into the external action mode.
      transfer = contract.createTransfer({
        seqno: checkedSeqno,
        secretKey: secret,
        authType: 'external',
        messages: [innerMessage],
        sendMode: SendMode.PAY_GAS_SEPARATELY,
        timeout: checkedTimeout,
      });
    } else {
      transfer = contract.createTransfer({
        seqno: checkedSeqno,
        secretKey: secret,
        messages: [innerMessage],
        sendMode: SendMode.PAY_GAS_SEPARATELY,
        timeout: checkedTimeout,
      });
    }
  } catch (error) {
    if (error instanceof TonWalletSignerError) throw error;
    throw fail('SIGNING_FAILED', 'could not build the signed wallet transfer', { cause: error });
  }
  if (!(transfer instanceof Cell)) {
    throw fail('SIGNING_FAILED', 'wallet createTransfer did not return a signed body cell');
  }

  // Only an undeployed wallet embeds its StateInit; deployed wallets must send a bare external-in.
  const init = deployed ? null : contract.init;
  const externalMessage = external({
    to: contract.address,
    init,
    body: transfer,
  });
  const externalCell = beginCell().store(storeMessage(externalMessage)).endCell();
  const bocBase64 = externalCell.toBoc().toString('base64');

  const signatureLayout = version === 'v5r1' ? 'tail' : 'front';
  const effectiveSendMode = version === 'v5r1'
    ? (SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS)
    : SendMode.PAY_GAS_SEPARATELY;

  return {
    bocBase64,
    // Signed wallet transfer body cell (the external message body).
    bodyBoc64: transfer.toBoc().toString('base64'),
    // Echo of the target internal message body cell.
    innerBodyBoc64: bodyCell.toBoc().toString('base64'),
    transferHashHex: transfer.hash().toString('hex'),
    externalMessageHashHex: externalCell.hash().toString('hex'),
    walletAddressRaw: contractRaw,
    walletAddressFriendly: friendlyAddress(contract.address),
    destinationRaw: address.toRawString(),
    destinationFriendly: friendlyAddress(address),
    valueNano: value.toString(),
    seqno: checkedSeqno,
    timeout: checkedTimeout,
    bounce,
    deployed,
    hasInit: !deployed,
    hasTargetInit,
    // Mode that ends up on the outgoing internal message action (v5r1 external auth adds +2).
    sendMode: effectiveSendMode,
    version,
    signatureLayout,
    // Hash of the target internal-message body cell (the bodyBoc64 input). Kept as bodyHashHex
    // for existing callers and mirrored as innerBodyHashHex to distinguish it from the signed
    // transfer body hash (transferHashHex).
    bodyHashHex: bodyCell.hash().toString('hex'),
    innerBodyHashHex: bodyCell.hash().toString('hex'),
  };
}

// ---------------------------------------------------------------------------
// Signed external-in verifier
// ---------------------------------------------------------------------------

/**
 * Split a signed wallet body into its signature and signed data cell.
 * front layout: signature is the first 512 bits (v4r2 / v3r2).
 * tail layout:  signature is the last 512 bits (v5r1); refs belong to the signed data.
 */
function extractSignedParts(body, layout) {
  const totalBits = body.bits.length;
  if (totalBits < 512) return null;
  if (layout === 'front') {
    const slice = body.beginParse();
    const signature = slice.loadBuffer(64);
    const dataCell = beginCell().storeSlice(slice).endCell();
    return { signature, dataCell };
  }
  if (layout === 'tail') {
    const slice = body.beginParse();
    const prefixBits = slice.loadBits(totalBits - 512);
    const signature = slice.loadBuffer(64);
    const builder = beginCell().storeBits(prefixBits);
    for (const ref of body.refs) builder.storeRef(ref);
    return { signature, dataCell: builder.endCell() };
  }
  return null;
}

function heuristicSignatureLayout(body) {
  try {
    if (body.bits.length >= 32 && body.beginParse().loadUint(32) === V5R1_AUTH_SIGNED_EXTERNAL) {
      return 'tail';
    }
    // v4r2 / v3r2 default wallet ids for workchains 0 and -1.
    if (body.bits.length >= 544) {
      const dataStart = body.beginParse();
      dataStart.skip(512);
      const firstWord = dataStart.loadUint(32);
      if (firstWord === 0x29a9a317 || firstWord === 0x29a9a316) return 'front';
    }
  } catch {
    // fall through to front
  }
  return 'front';
}

function resolveLayoutHint({ signatureLayout, walletVersion }) {
  if (signatureLayout !== undefined && signatureLayout !== null) {
    if (signatureLayout !== 'front' && signatureLayout !== 'tail') {
      throw fail('INVALID_LAYOUT', 'signatureLayout must be "front" or "tail"');
    }
    return signatureLayout;
  }
  if (walletVersion !== undefined && walletVersion !== null) {
    const version = normalizeVersion(walletVersion, { label: 'walletVersion' });
    return version === 'v5r1' ? 'tail' : 'front';
  }
  return null;
}

function parseSignedRequestFields(dataCell, layout) {
  const fields = { seqno: null, timeout: null, walletId: null };
  try {
    const slice = dataCell.beginParse();
    if (layout === 'tail') {
      const auth = slice.loadUint(32);
      if (auth !== V5R1_AUTH_SIGNED_EXTERNAL) return fields;
      fields.walletId = slice.loadInt(32);
      fields.timeout = slice.loadUint(32);
      fields.seqno = slice.loadUint(32);
    } else {
      fields.walletId = slice.loadUint(32);
      fields.timeout = slice.loadUint(32);
      fields.seqno = slice.loadUint(32);
    }
  } catch {
    return { seqno: null, timeout: null, walletId: null };
  }
  return fields;
}

/**
 * Parse and verify a signed external-in message produced by buildSignedExternalTransfer (or any
 * compatible TON wallet transfer) entirely offline.
 *
 * `ok` is true only when the message is a valid external-in message, its destination equals
 * `walletAddressRaw`, its embedded init (when present) hashes to the destination, and — when
 * `publicKey` is supplied — the wallet signature over the transfer body verifies. Without
 * `publicKey`, `signatureValid` is null and `signatureChecked` is false; body tampering cannot be
 * detected in that mode, so pass `publicKey` (and optionally `walletVersion`) to authenticate.
 * External-in messages carry no value, so `value` is always null for them.
 *
 * @param {object} args
 * @param {string} args.bocBase64 base64 BOC of the external-in message
 * @param {string} args.walletAddressRaw expected wallet address (raw or friendly)
 * @param {Buffer|Uint8Array|string} [args.publicKey] Ed25519 public key to verify the signature
 * @param {'v4r2'|'v5r1'|'v3r2'} [args.walletVersion] optional layout hint (v5r1 => tail signature)
 * @param {'front'|'tail'} [args.signatureLayout] optional explicit layout hint (overrides version)
 * @returns {{
 *   ok: boolean,
 *   messageType: string,
 *   destination: string|null,
 *   destinationFriendly: string|null,
 *   hasInit: boolean,
 *   initMatchesAddress: boolean|null,
 *   value: string|null,
 *   bodyHash: string (hash of the signed transfer body cell; equals build.transferHashHex),
 *   transferHashHex: string (alias of bodyHash, for correlation with buildSignedExternalTransfer),
 *   externalMessageHashHex: string,
 *   signatureValid: boolean|null,
 *   signatureChecked: boolean,
 *   signatureLayout: 'front'|'tail'|null,
 *   walletId: number|null,
 *   seqno: number|null,
 *   timeout: number|null,
 *   errors: string[]
 * }}
 */
export function verifySignedExternalTransfer(args = {}) {
  const {
    bocBase64,
    walletAddressRaw,
    publicKey,
    walletVersion,
    signatureLayout,
  } = args ?? {};

  const rootBuffer = decodeBase64(bocBase64, 'bocBase64');
  let rootCell;
  try {
    const cells = Cell.fromBoc(rootBuffer);
    if (cells.length !== 1) {
      throw new Error(`expected exactly one root cell, got ${cells.length}`);
    }
    rootCell = cells[0];
  } catch (error) {
    throw fail('INVALID_BOC', 'bocBase64 is not a valid single-root TON BOC', { cause: error });
  }

  let message;
  try {
    message = loadMessage(rootCell.beginParse());
  } catch (error) {
    throw fail('INVALID_MESSAGE', 'bocBase64 does not contain a valid TON message', { cause: error });
  }

  const expectedWallet = parseAddress(walletAddressRaw, 'walletAddressRaw');
  const expectedRaw = expectedWallet.toRawString();
  const publicKeyBuffer = publicKey === undefined || publicKey === null
    ? null
    : normalizeKeyMaterial(publicKey, 'publicKey', 32);
  const layoutHint = resolveLayoutHint({ signatureLayout, walletVersion });

  const body = message.body;
  const bodyHash = body.hash().toString('hex');
  const externalMessageHashHex = rootCell.hash().toString('hex');
  const hasInit = message.init !== undefined && message.init !== null;
  const errors = [];

  const base = {
    ok: false,
    messageType: message.info.type,
    destination: null,
    destinationFriendly: null,
    hasInit,
    initMatchesAddress: null,
    value: null,
    bodyHash,
    transferHashHex: bodyHash,
    externalMessageHashHex,
    signatureValid: null,
    signatureChecked: publicKeyBuffer !== null,
    signatureLayout: null,
    walletId: null,
    seqno: null,
    timeout: null,
    signedPayloadHashHex: null,
    initHashHex: null,
    errors,
  };

  if (message.info.type !== 'external-in') {
    base.signatureChecked = false;
    if (message.info.type === 'internal') {
      base.destination = message.info.dest.toRawString();
      base.destinationFriendly = friendlyAddress(message.info.dest);
      base.value = message.info.value.coins.toString();
      if (hasInit) {
        try {
          base.initMatchesAddress = contractAddress(message.info.dest.workChain, message.init)
            .equals(message.info.dest);
        } catch {
          base.initMatchesAddress = false;
        }
      }
    } else if (message.info.type === 'external-out') {
      base.destination = message.info.src.toRawString();
    }
    errors.push('not_external_in');
    return base;
  }

  const destination = message.info.dest;
  base.destination = destination.toRawString();
  base.destinationFriendly = friendlyAddress(destination);

  if (base.destination !== expectedRaw) errors.push('destination_mismatch');

  if (hasInit) {
    try {
      base.initMatchesAddress = contractAddress(destination.workChain, message.init).equals(destination);
    } catch {
      base.initMatchesAddress = false;
    }
    if (base.initMatchesAddress !== true) errors.push('init_address_mismatch');
    try {
      base.initHashHex = beginCell().store(storeStateInit(message.init)).endCell().hash().toString('hex');
    } catch { base.initHashHex = null; }
  }

  // Candidate signature layouts. With a public key we try the hint first and then the other
  // layout, so a wrong hint cannot turn a valid message into a false negative.
  const otherLayout = layoutHint === 'tail' ? 'front' : 'tail';
  let candidates;
  if (layoutHint) {
    candidates = publicKeyBuffer ? [layoutHint, otherLayout] : [layoutHint];
  } else if (publicKeyBuffer) {
    candidates = ['tail', 'front'];
  } else {
    candidates = [heuristicSignatureLayout(body)];
  }

  let parts = null;
  let usedLayout = null;
  let signatureValid = null;

  if (publicKeyBuffer) {
    for (const layout of candidates) {
      const candidate = extractSignedParts(body, layout);
      if (candidate && signVerify(candidate.dataCell.hash(), candidate.signature, publicKeyBuffer)) {
        parts = candidate;
        usedLayout = layout;
        signatureValid = true;
        break;
      }
    }
    if (signatureValid !== true) {
      signatureValid = false;
      // Report the most plausible layout for diagnostics: the hint if given, otherwise the
      // structural heuristic, and finally any layout that can be split at all.
      const preferred = layoutHint ?? heuristicSignatureLayout(body);
      const reportLayouts = [preferred, ...candidates.filter(layout => layout !== preferred)];
      for (const layout of reportLayouts) {
        const candidate = extractSignedParts(body, layout);
        if (candidate) {
          parts = candidate;
          usedLayout = layout;
          break;
        }
      }
      errors.push('invalid_signature');
    }
  } else {
    const layout = candidates[0];
    const candidate = extractSignedParts(body, layout);
    if (candidate) {
      parts = candidate;
      usedLayout = layout;
    }
  }

  if (!parts) {
    if (!errors.includes('body_too_short')) errors.push('body_too_short');
  }

  base.signatureValid = signatureValid;
  base.signatureLayout = usedLayout;
  // Signed request fields are only meaningful when the signature verified (or when no public
  // key was supplied and the structure is intact); never surface parsed values from a body
  // whose signature failed.
  if (parts && signatureValid !== false) {
    const fields = parseSignedRequestFields(parts.dataCell, usedLayout);
    base.walletId = fields.walletId;
    base.seqno = fields.seqno;
    base.timeout = fields.timeout;
    base.signedPayloadHashHex = parts.dataCell.hash().toString('hex');
  }
  base.ok = errors.length === 0;
  return base;
}

// ---------------------------------------------------------------------------
// Expected-message reconstruction for independent verification of signed BOCs
// ---------------------------------------------------------------------------

/**
 * Rebuild the standard wallet contract (code + data) for a public key/version without any
 * signing key. Used to bind a signed BOC to the expected wallet address and init.
 */
export function rebuildWalletContract({ version, publicKey, workchain = 0 }) {
  const v = normalizeVersion(version, { label: 'walletVersion' });
  const pub = normalizeKeyMaterial(publicKey, 'publicKey', 32);
  const wc = validateWorkchain(workchain, 'workchain');
  const { contract, walletId } = buildContract({ version: v, publicKey: pub, workchain: wc });
  return { contract, walletId, addressRaw: contract.address.toRawString() };
}

function buildInternalMessageForVerification({ to, valueNano, bounce = false, bodyBoc64, targetInitBoc64 = null }) {
  const address = parseAddress(to, 'to');
  const value = valueToNano(valueNano);
  if (typeof bounce !== 'boolean') throw fail('INVALID_BOUNCE', 'bounce must be a boolean');
  const bodyCell = parseSingleCellBoc(bodyBoc64, 'bodyBoc64');
  let targetInit;
  if (targetInitBoc64 !== null && targetInitBoc64 !== undefined) {
    const initCell = parseSingleCellBoc(targetInitBoc64, 'targetInitBoc64');
    targetInit = loadStateInit(initCell.beginParse());
    if (!targetInit.code) throw fail('INVALID_TARGET_INIT', 'targetInitBoc64 has no code cell');
    if (!contractAddress(address.workChain, targetInit).equals(address)) {
      throw fail('TARGET_INIT_MISMATCH', 'targetInitBoc64 does not hash to the destination address');
    }
  }
  return internal({ to: address, value, bounce, body: bodyCell, ...(targetInit ? { init: targetInit } : {}) });
}

/**
 * Build (with a fake all-zero signer) the exact wallet signing-message cell that a correct
 * transfer for these parameters must contain.  The returned hash is compared against the
 * signed payload extracted from an actual signed BOC: equality proves seqno, wallet id,
 * valid_until, send mode, action count, destination, value, bounce, body and target StateInit.
 */
export async function expectedSigningMessageHashHex(args = {}) {
  const { walletVersion, publicKey, workchain = 0, seqno, timeout, ...msgArgs } = args ?? {};
  const version = normalizeVersion(walletVersion, { label: 'walletVersion' });
  const { contract } = rebuildWalletContract({ version, publicKey, workchain });
  const checkedSeqno = validateSeqno(seqno);
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_UINT32) {
    throw fail('INVALID_TIMEOUT', 'expected signing message needs an explicit uint32 timeout');
  }
  const innerMessage = buildInternalMessageForVerification(msgArgs);
  let captured = null;
  await contract.createTransfer({
    seqno: checkedSeqno,
    timeout,
    signer: async (cell) => { captured = cell; return Buffer.alloc(64); },
    sendMode: SendMode.PAY_GAS_SEPARATELY,
    messages: [innerMessage],
    ...(version === 'v5r1' ? { authType: 'external' } : {}),
  });
  if (!captured) throw fail('SIGNING_FAILED', 'could not reconstruct the expected signing message');
  return captured.hash().toString('hex');
}

/** Hash of the internal message cell a plan step must produce (for tx/receipt correlation). */
export function expectedInternalMessageHashHex(args = {}) {
  const innerMessage = buildInternalMessageForVerification(args);
  return beginCell().store(storeMessageRelaxed(innerMessage)).endCell().hash().toString('hex');
}

/** Hash of the StateInit cell of the standard wallet for this version/public key. */
export function walletInitHashHex({ version, publicKey, workchain = 0 }) {
  const { contract } = rebuildWalletContract({ version, publicKey, workchain });
  return beginCell().store(storeStateInit(contract.init)).endCell().hash().toString('hex');
}
