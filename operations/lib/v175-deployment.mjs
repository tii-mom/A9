// A9 v17.5 unsigned mainnet deployment plan.
//
// This module is intentionally offline: it builds deterministic cells and a
// reviewable bundle, but never constructs wallet requests, signs or broadcasts.
import { createHash } from 'node:crypto';
import {
  Cell,
  cellFromBits,
  serializeBoc,
} from '../../backend/src/ton-cell.mjs';
import {
  formatTonAddress,
  normalizeTonAddress,
  parseTonAddress,
} from '../../backend/src/ton-address.mjs';
import {
  deriveJettonWalletAddress,
  resolveCodeCell,
} from '../../backend/src/v175/address.mjs';
import {
  PINNED_CODE_HASH,
  PINNED_VERSION,
  sha256Hex,
} from './contracts.mjs';
import {
  V175_MAINNET_EXECUTION,
  V175_TESTNET_EXECUTION_EVIDENCE,
  computeExecutionBudget,
} from './v175-economics.mjs';

export const V175_DEPLOYMENT_SCHEMA = 'a9-v175-deployment-plan/2';
export const V175_DEPLOYMENT_SCHEMA_V1 = 'a9-v175-deployment-plan/1';
export const V175_MAINNET_METADATA_URI = 'https://app.a9.lat/a9.json';

export const V175_FIXED_MAINNET = Object.freeze({
  totalSupplyRaw: '10000000000000000000',
  rewardPoolRaw: '7000000000000000000',
  teamPoolRaw: '1200000000000000000',
  totalPoolRaw: '8200000000000000000',
  p0UsdE8: '116000',
  minStakeRaw: '100000000000',
  stakeDurationSeconds: 86400,
  earlyWindowSeconds: 21600,
  observationSeconds: 43200,
  candleCount: 12,
  minQualifiedCandles: 8,
  abortTimeoutSeconds: 604800,
  vestingSeconds: 1209600,
  roleTimelockSeconds: 172800,
  mintQueryId: '4691282426299056129',
  dropQueryId: '4691282426299056130',
  topUpQueryId: '4691282426299056131',
  // Canonical mainnet execution parameters (same values executed on testnet):
  // see operations/lib/v175-economics.mjs. MintOnce is sent with 0.50 GRAM
  // attached and forwards 0.25 GRAM to treasury's JettonWallet; totalTonAmount
  // is only an assertion bound (0.50 GRAM).
  deployMasterAttachedNano: '500000000',
  deployControllerAttachedNano: '1500000000',
  mintTonAmountNano: '250000000',
  mintTotalTonAmountNano: '500000000',
  mintAttachedNano: '500000000',
  mintRecommendedAttachedNano: '500000000',
  dropAttachedNano: '50000000',
  topUpAttachedNano: '400000000',
  topUpForwardTonNano: '150000000',
});

const REQUIRED_ROLES = Object.freeze([
  'deployer', 'treasury', 'presaleHotWallet', 'teamWallet',
  'keeper', 'roundOpener', 'multisig',
]);
const DISTINCT_ROLES = Object.freeze([
  'deployer', 'treasury', 'presaleHotWallet', 'teamWallet', 'multisig',
]);
const GOVERNANCE_ROLES = Object.freeze(['keeper', 'roundOpener', 'multisig']);

export class V175DeploymentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'V175DeploymentError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new V175DeploymentError(code, message);
}

function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

function uintBigInt(value, label) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-f]+|0|[1-9]\d*)$/i.test(value)) {
    return BigInt(value);
  }
  fail('INVALID_UINT', `${label} must be an unsigned integer`);
}

function uintBits(value, bits, label) {
  const n = uintBigInt(value, label);
  const limit = 1n << BigInt(bits);
  if (n < 0n || n >= limit) fail('UINT_OUT_OF_RANGE', `${label} must fit uint${bits}`);
  return n.toString(2).padStart(bits, '0');
}

function bytesToBits(bytes) {
  let out = '';
  for (const byte of bytes) out += byte.toString(2).padStart(8, '0');
  return out;
}

function hexToBits(hex, bits = hex.length * 4) {
  if (!/^[0-9a-f]+$/i.test(hex)) fail('INVALID_HEX', 'expected hexadecimal bits');
  const raw = hex.split('').map((c) => parseInt(c, 16).toString(2).padStart(4, '0')).join('');
  if (raw.length !== bits) fail('INVALID_HEX', `expected ${bits} bits, got ${raw.length}`);
  return raw;
}

function encodeCoins(value, label) {
  const n = uintBigInt(value, label);
  if (n >= (1n << 120n)) fail('COINS_OUT_OF_RANGE', `${label} exceeds uint120`);
  if (n === 0n) return '0000';
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const bytes = hex.length / 2;
  if (bytes > 15) fail('COINS_OUT_OF_RANGE', `${label} exceeds VarUInteger 16`);
  return uintBits(bytes, 4, `${label}.length`) + hexToBits(hex);
}

function addressBits(input, label) {
  const parsed = parseTonAddress(input);
  if (!parsed || parsed.workchain !== 0 || parsed.testOnly === true) {
    fail('INVALID_ROLE_ADDRESS', `${label} must be a mainnet Basechain address`);
  }
  const normalized = normalizeTonAddress(input);
  const hash = normalized.slice(2);
  if (normalized.slice(2) === '0'.repeat(64) || normalized.slice(2) === 'f'.repeat(64)) {
    fail('PLACEHOLDER_ADDRESS', `${label} uses a placeholder address`);
  }
  return '10' + '0' + '00000000' + hash.split('')
    .map((c) => parseInt(c, 16).toString(2).padStart(4, '0')).join('');
}

function optionalAddressBits(input, label) {
  return input === null || input === undefined ? '00' : addressBits(input, label);
}

function normalizeMainnetAddress(input, label) {
  const parsed = parseTonAddress(input);
  if (!parsed || parsed.workchain !== 0 || parsed.testOnly === true) {
    fail('INVALID_ROLE_ADDRESS', `${label} must be a mainnet Basechain address`);
  }
  return normalizeTonAddress(input);
}

function addressView(raw) {
  const parsed = parseTonAddress(raw);
  if (!parsed || parsed.workchain !== 0) fail('INVALID_DERIVED_ADDRESS', `invalid derived address ${raw}`);
  return {
    raw,
    friendly: formatTonAddress(0, parsed.hash, { bounceable: true, testOnly: false }),
    nonBounceable: formatTonAddress(0, parsed.hash, { bounceable: false, testOnly: false }),
  };
}

export function validateV175Roles(config, { network = 'mainnet' } = {}) {
  const errors = [];
  const add = (code, message) => errors.push({ code, message });
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    add('INVALID_CONFIG', 'roles configuration must be an object');
    return { ok: false, errors };
  }
  if (config.schema !== 'a9-mainnet-roles/1') add('INVALID_SCHEMA', 'schema must be a9-mainnet-roles/1');
  if (config.network !== network) add('WRONG_NETWORK', `network must be ${network}`);
  if (config.protocolVersion !== 'v17.5') add('WRONG_PROTOCOL', 'protocolVersion must be v17.5');
  if (config.metadataUri !== V175_MAINNET_METADATA_URI) {
    add('METADATA_URI_MISMATCH', `metadataUri must be fixed to ${V175_MAINNET_METADATA_URI}`);
  }
  if (!config.roles || typeof config.roles !== 'object') {
    add('ROLES_MISSING', 'roles object is required');
    return { ok: false, errors };
  }
  const normalized = {};
  for (const role of REQUIRED_ROLES) {
    const value = config.roles[role];
    const raw = normalizeTonAddress(value);
    if (!raw) {
      add('INVALID_ROLE_ADDRESS', `roles.${role} is not a valid TON address`);
      continue;
    }
    const parsed = parseTonAddress(value);
    const hash = raw.slice(2);
    if (!parsed || parsed.workchain !== 0 || parsed.testOnly === true
        || hash === '0'.repeat(64) || hash === 'f'.repeat(64)) {
      add('INVALID_ROLE_ADDRESS', `roles.${role} must be a non-placeholder mainnet Basechain address`);
      continue;
    }
    if (value !== value.trim() || /\s/.test(value)) {
      add('INVALID_ROLE_ADDRESS', `roles.${role} contains whitespace`);
      continue;
    }
    normalized[role] = raw;
  }
  const seen = new Map();
  for (const role of DISTINCT_ROLES) {
    const raw = normalized[role];
    if (!raw) continue;
    if (seen.has(raw)) add('DUPLICATE_ROLE', `roles.${role} duplicates roles.${seen.get(raw)}`);
    else seen.set(raw, role);
  }
  const multisigRaw = normalized.multisig;
  for (const role of GOVERNANCE_ROLES) {
    if (normalized[role] && multisigRaw && normalized[role] !== multisigRaw) {
      add('GOVERNANCE_MISMATCH', `roles.${role} must use the 2/3 multisig address`);
    }
  }
  const ms = config.multisig;
  if (!ms || typeof ms !== 'object') {
    add('MULTISIG_MISSING', 'multisig object is required');
  } else {
    if (ms.address !== config.roles.multisig) add('MULTISIG_ADDRESS_MISMATCH', 'multisig.address must equal roles.multisig');
    if (ms.scheme !== '2-of-3') add('MULTISIG_SCHEME', 'multisig.scheme must be 2-of-3');
    if (ms.threshold !== 2) add('MULTISIG_THRESHOLD', 'multisig.threshold must be 2');
    if (!Array.isArray(ms.signers) || ms.signers.length !== 3) {
      add('MULTISIG_SIGNERS', 'multisig.signers must contain exactly three addresses');
    } else {
      const signerKeys = new Set();
      for (const signer of ms.signers) {
        const parsed = parseTonAddress(signer);
        if (!parsed || parsed.workchain !== 0 || parsed.testOnly === true) {
          add('INVALID_SIGNER', 'every multisig signer must be a mainnet Basechain address');
          continue;
        }
        const raw = normalizeTonAddress(signer);
        if (signerKeys.has(raw)) add('DUPLICATE_SIGNER', 'multisig signers must be unique');
        if (raw === multisigRaw) add('SIGNER_IS_MULTISIG', 'multisig signer cannot be the multisig contract itself');
        signerKeys.add(raw);
      }
    }
  }
  return { ok: errors.length === 0, errors, normalizedRoles: normalized };
}

/** TEP-64/89 on-chain metadata: sha256("uri") -> 0x00-prefixed snake string. */
export function buildOnchainMetadataCell(metadataUri) {
  if (typeof metadataUri !== 'string' || !metadataUri || Buffer.byteLength(metadataUri) > 127) {
    fail('INVALID_METADATA_URI', 'metadataUri must be a non-empty URL up to 127 UTF-8 bytes');
  }
  const uriCell = cellFromBits(bytesToBits(Buffer.from(metadataUri, 'utf8')));
  const prefixedUri = cellFromBits('00000000', [uriCell]);
  const keyBits = hexToBits(digest('uri'), 256);
  // One-edge Hashmap: hml_long$10 + n:(#<=256) + 256-bit key, value stored as ref.
  const dictRoot = cellFromBits('10' + uintBits(256, 9, 'hashmapLabelLength') + keyBits, [prefixedUri]);
  // OnchainMetadataReply: 8-bit prefix 0x00 + HashmapE root bit 1 + ^root.
  return cellFromBits('00000000' + '1', [dictRoot]);
}

export function buildJettonMasterData({ admin, metadataUri = V175_MAINNET_METADATA_URI }) {
  const bits = encodeCoins(0, 'totalSupply')
    + addressBits(admin, 'adminAddress')
    + optionalAddressBits(null, 'nextAdminAddress');
  return cellFromBits(bits, [buildOnchainMetadataCell(metadataUri)]);
}

export function buildProtocolEconCell({ teamWallet, p0UsdE8, minStakeRaw }) {
  const bits = addressBits(teamWallet, 'teamWallet')
    + uintBits(p0UsdE8, 128, 'p0UsdE8')
    + uintBits(minStakeRaw, 128, 'minStakeRaw');
  return cellFromBits(bits);
}

export function buildProtocolTimingCell(params = V175_FIXED_MAINNET) {
  const bits = uintBits(params.stakeDurationSeconds, 32, 'stakeDurationSeconds')
    + uintBits(params.earlyWindowSeconds, 32, 'earlyWindowSeconds')
    + uintBits(params.observationSeconds, 32, 'observationSeconds')
    + uintBits(params.candleCount, 8, 'candleCount')
    + uintBits(params.minQualifiedCandles, 8, 'minQualifiedCandles')
    + uintBits(params.abortTimeoutSeconds, 32, 'abortTimeoutSeconds')
    + uintBits(params.vestingSeconds, 32, 'vestingSeconds')
    + uintBits(params.roleTimelockSeconds, 32, 'roleTimelockSeconds');
  return cellFromBits(bits);
}

export function buildProtocolCodesCell({ jettonWalletCode, ticketCode }) {
  return cellFromBits('', [
    resolveCodeCell(jettonWalletCode, 'jettonWalletCode'),
    resolveCodeCell(ticketCode, 'ticketCode'),
  ]);
}

export function buildProtocolConfigCell({
  keeper, roundOpener, jettonMaster, teamWallet, params = V175_FIXED_MAINNET,
  jettonWalletCode, ticketCode,
}) {
  const bits = addressBits(keeper, 'keeper')
    + addressBits(roundOpener, 'roundOpener')
    + addressBits(jettonMaster, 'jettonMaster');
  return cellFromBits(bits, [
    buildProtocolEconCell({
      teamWallet,
      p0UsdE8: params.p0UsdE8,
      minStakeRaw: params.minStakeRaw,
    }),
    buildProtocolTimingCell(params),
    buildProtocolCodesCell({ jettonWalletCode, ticketCode }),
  ]);
}

export function buildProtocolAuxCell({ treasury }) {
  const bits = uintBits(0, 128, 'rewardFundedRaw')
    + uintBits(0, 128, 'teamFundedRaw')
    + addressBits(treasury, 'treasury')
    + uintBits(0, 32, 'nextPayoutId')
    + '0' // pendingRoleUpdate: Maybe ^PendingRoleUpdate
    + '0' // inFlightPayouts: empty HashmapE
    + '0' // failedPayouts: empty HashmapE
    + '0'; // pendingTicketConfirms: empty HashmapE
  return cellFromBits(bits);
}

export function buildRoundControllerData({
  keeper, roundOpener, teamWallet, treasury, jettonMaster,
  params = V175_FIXED_MAINNET, jettonWalletCode, ticketCode,
}) {
  const config = buildProtocolConfigCell({
    keeper,
    roundOpener,
    jettonMaster,
    teamWallet,
    params,
    jettonWalletCode,
    ticketCode,
  });
  const aux = buildProtocolAuxCell({ treasury });
  const bits = '0' // rounds: empty HashmapE
    + uintBits(0, 32, 'currentRoundId')
    + uintBits(0, 32, 'successCount')
    + uintBits(0, 128, 'poolRemainingRaw')
    + uintBits(0, 128, 'carryRaw')
    + uintBits(0, 128, 'teamPoolRemainingRaw')
    + uintBits(0, 128, 'teamCarryRaw')
    + uintBits(0, 64, 'lastSuccessAt')
    + uintBits(0, 64, 'endAt')
    + uintBits(0, 128, 'pendingTeamReleaseRaw')
    + uintBits(0, 128, 'pendingBurnRaw')
    + '0' // pendingDepositRecords: empty HashmapE
    + uintBits(0, 16, 'scheduledSettled');
  return cellFromBits(bits, [config, aux]);
}

export function buildStateInit(code, data) {
  return cellFromBits('00110', [
    resolveCodeCell(code, 'code'),
    data instanceof Cell ? data : resolveCodeCell(data, 'data'),
  ]);
}

export function buildMintOnceBody({
  queryId = V175_FIXED_MAINNET.mintQueryId,
  recipient,
  tonAmount = V175_FIXED_MAINNET.mintTonAmountNano,
  jettonAmount = V175_FIXED_MAINNET.totalSupplyRaw,
  totalTonAmount = V175_FIXED_MAINNET.mintTotalTonAmountNano,
} = {}) {
  if (!recipient) fail('RECIPIENT_REQUIRED', 'MintOnce.recipient is required');
  const bits = uintBits(0x15, 32, 'MintOnce.opcode')
    + uintBits(queryId, 64, 'MintOnce.queryId')
    + addressBits(recipient, 'MintOnce.recipient')
    + encodeCoins(tonAmount, 'MintOnce.tonAmount')
    + encodeCoins(jettonAmount, 'MintOnce.jettonAmount')
    + encodeCoins(totalTonAmount, 'MintOnce.totalTonAmount')
    + '0'; // forwardPayload = PayloadInline / empty remainder
  return cellFromBits(bits);
}

export function buildDropMinterAdminBody({
  queryId = V175_FIXED_MAINNET.dropQueryId,
} = {}) {
  return cellFromBits(
    uintBits(0x7431f221, 32, 'DropMinterAdmin.opcode')
      + uintBits(queryId, 64, 'DropMinterAdmin.queryId'),
  );
}

export function buildTopUpPoolBody({
  rewardRaw = V175_FIXED_MAINNET.rewardPoolRaw,
  teamRaw = V175_FIXED_MAINNET.teamPoolRaw,
} = {}) {
  return cellFromBits(
    uintBits(0x52540011, 32, 'OP_TOP_UP_POOL')
      + uintBits(rewardRaw, 128, 'rewardRaw')
      + uintBits(teamRaw, 128, 'teamRaw'),
  );
}

export function buildTopUpPoolTransferBody({
  queryId = V175_FIXED_MAINNET.topUpQueryId,
  jettonAmount = V175_FIXED_MAINNET.totalPoolRaw,
  transferRecipient,
  sendExcessesTo,
  forwardTonAmount = V175_FIXED_MAINNET.topUpForwardTonNano,
  topUpBody,
} = {}) {
  if (!transferRecipient) fail('RECIPIENT_REQUIRED', 'top-up transferRecipient is required');
  if (!sendExcessesTo) fail('SENDER_REQUIRED', 'top-up sendExcessesTo is required');
  const inner = topUpBody || buildTopUpPoolBody();
  const bits = uintBits(0x0f8a7ea5, 32, 'AskToTransfer.opcode')
    + uintBits(queryId, 64, 'AskToTransfer.queryId')
    + encodeCoins(jettonAmount, 'AskToTransfer.jettonAmount')
    + addressBits(transferRecipient, 'AskToTransfer.transferRecipient')
    + addressBits(sendExcessesTo, 'AskToTransfer.sendExcessesTo')
    + '0' // customPayload: null
    + encodeCoins(forwardTonAmount, 'AskToTransfer.forwardTonAmount')
    + '1'; // forwardPayload wrapper from topUpPayload(): 1 bit + ref
  return cellFromBits(bits, [inner]);
}

async function cellSummary(cell) {
  const boc64 = await serializeBoc(cell);
  return {
    bits: cell.bits,
    refs: cell.refs.length,
    boc64,
    cellHash: await cell.hashHex(),
    bocSha256: digest(Buffer.from(boc64, 'base64')),
  };
}

async function bodyObject(name, opcode, fields, cell) {
  return {
    name,
    opcode: '0x' + opcode.toString(16).padStart(8, '0'),
    fields,
    ...(await cellSummary(cell)),
  };
}

function assertContractInstances(config, actual) {
  const configured = config.contractInstances;
  if (configured === undefined) return;
  if (!configured || typeof configured !== 'object') {
    fail('INVALID_CONTRACT_INSTANCES', 'contractInstances must be an object');
  }
  for (const [name, value] of Object.entries(configured)) {
    if (value === null) continue;
    if (!(name in actual)) fail('UNKNOWN_CONTRACT_INSTANCE', `unknown contractInstances.${name}`);
    const raw = normalizeMainnetAddress(value, `contractInstances.${name}`);
    if (raw !== actual[name].raw) {
      fail('OLD_OR_MISMATCHED_INSTANCE', `contractInstances.${name} does not match the v17.5 derived address`);
    }
  }
}

const TOP_UP_TONS_OPCODE = 0xd372158c;

async function topUpTonsSummary() {
  return bodyObject('TopUpTons', TOP_UP_TONS_OPCODE, {}, cellFromBits(uintBits(TOP_UP_TONS_OPCODE, 32, 'TopUpTons.opcode')));
}

/**
 * Build the ordered five-step mainnet execution records.  The same helper is
 * used by the plan generator and (with independently reconstructed cells) by
 * the verifier so every step carries exactly what gets signed: sender,
 * destination, attach, forwarded TON, body cell, StateInit (for deploys) and
 * the expected post-step chain state.
 */
export async function buildV175StepRecords({
  roles,
  masterRaw,
  controllerRaw,
  treasuryWalletRaw,
  controllerWalletRaw,
  masterStateInit,
  controllerStateInit,
  mintBody,
  dropBody,
  topUpBody,
  topUpTransferBody,
  metadataCellHash,
  walletCodeHash,
  ticketCodeHash,
  params = V175_FIXED_MAINNET,
}) {
  const byId = Object.fromEntries(V175_MAINNET_EXECUTION.steps.map((item) => [item.id, item]));
  const topUpTons = await topUpTonsSummary();
  const mintSummary = await bodyObject('MintOnce', 0x15, {
    queryId: params.mintQueryId,
    recipient: roles.treasury,
    tonAmountNano: params.mintTonAmountNano,
    jettonAmountRaw: params.totalSupplyRaw,
    totalTonAmountNano: params.mintTotalTonAmountNano,
    forwardPayload: 'PayloadInline(empty)',
  }, mintBody);
  const dropSummary = await bodyObject('DropMinterAdmin', 0x7431f221, { queryId: params.dropQueryId }, dropBody);
  const topUpSummary = await bodyObject('OP_TOP_UP_POOL', 0x52540011, {
    rewardRaw: params.rewardPoolRaw,
    teamRaw: params.teamPoolRaw,
  }, topUpBody);
  const transferSummary = await bodyObject('AskToTransfer', 0x0f8a7ea5, {
    queryId: params.topUpQueryId,
    jettonAmountRaw: params.totalPoolRaw,
    transferRecipient: controllerRaw,
    sendExcessesTo: roles.treasury,
    customPayload: null,
    forwardTonAmountNano: params.topUpForwardTonNano,
    forwardPayload: 'PayloadInRef(OP_TOP_UP_POOL)',
  }, topUpTransferBody);

  const treasuryRemainderRaw = (BigInt(params.totalSupplyRaw) - BigInt(params.totalPoolRaw)).toString();

  return [
    {
      step: 1,
      id: 'deploy-jetton-master',
      title: '部署 JettonMaster（主币合约）',
      action: 'deploy-contract',
      contract: 'JettonMaster',
      senderRole: byId['deploy-jetton-master'].senderRole,
      from: roles.deployer,
      to: addressView(masterRaw),
      bounce: false,
      attachNano: byId['deploy-jetton-master'].attachNano,
      forwardNano: null,
      totalTonNano: null,
      gateNano: byId['deploy-jetton-master'].gateNano,
      dependsOn: [...byId['deploy-jetton-master'].dependsOn],
      stateInit: await cellSummary(masterStateInit),
      body: topUpTons,
      expected: {
        jettonMaster: {
          state: 'active',
          codeHash: PINNED_CODE_HASH.JettonMaster.toLowerCase(),
          totalSupplyRaw: '0',
          adminAddress: roles.treasury,
          mintable: true,
          adminRenounced: false,
          metadataCellHash,
          jettonWalletCodeHash: walletCodeHash,
        },
        roundController: { state: 'uninitialized' },
      },
    },
    {
      step: 2,
      id: 'mint-once',
      title: 'MintOnce 铸造 100 亿 A9 到 treasury JettonWallet',
      action: 'MintOnce',
      senderRole: byId['mint-once'].senderRole,
      from: roles.treasury,
      to: addressView(masterRaw),
      bounce: true,
      attachNano: byId['mint-once'].attachNano,
      forwardNano: byId['mint-once'].forwardNano,
      totalTonNano: byId['mint-once'].totalTonNano,
      gateNano: byId['mint-once'].gateNano,
      dependsOn: [...byId['mint-once'].dependsOn],
      stateInit: null,
      body: mintSummary,
      expected: {
        jettonMaster: {
          totalSupplyRaw: params.totalSupplyRaw,
          adminAddress: roles.treasury,
          // Contract getter: mintable = (totalSupply == 0 && adminAddress != null).
          // After the single mint totalSupply is 10B, so mintable is false while
          // adminAddress is still treasury (not yet permanently renounced).
          mintable: false,
          adminRenounced: false,
        },
        treasuryJettonWallet: {
          state: 'active',
          address: treasuryWalletRaw,
          owner: roles.treasury,
          minter: masterRaw,
          codeHash: walletCodeHash,
          balanceRaw: params.totalSupplyRaw,
        },
        roundController: { state: 'uninitialized' },
      },
    },
    {
      step: 3,
      id: 'drop-minter-admin',
      title: '确认 treasury JettonWallet 实收 100 亿 A9 后永久弃权',
      action: 'DropMinterAdmin',
      senderRole: byId['drop-minter-admin'].senderRole,
      from: roles.treasury,
      to: addressView(masterRaw),
      bounce: true,
      attachNano: byId['drop-minter-admin'].attachNano,
      forwardNano: null,
      totalTonNano: null,
      gateNano: byId['drop-minter-admin'].gateNano,
      dependsOn: [...byId['drop-minter-admin'].dependsOn],
      stateInit: null,
      body: dropSummary,
      expected: {
        jettonMaster: {
          totalSupplyRaw: params.totalSupplyRaw,
          adminAddress: null,
          mintable: false,
          adminRenounced: true,
        },
      },
    },
    {
      step: 4,
      id: 'deploy-round-controller',
      title: '确认永久弃权后部署 RoundController',
      action: 'deploy-contract',
      contract: 'RoundController',
      senderRole: byId['deploy-round-controller'].senderRole,
      from: roles.deployer,
      to: addressView(controllerRaw),
      bounce: false,
      attachNano: byId['deploy-round-controller'].attachNano,
      forwardNano: null,
      totalTonNano: null,
      gateNano: byId['deploy-round-controller'].gateNano,
      dependsOn: [...byId['deploy-round-controller'].dependsOn],
      stateInit: await cellSummary(controllerStateInit),
      body: topUpTons,
      expected: {
        roundController: {
          state: 'active',
          codeHash: PINNED_CODE_HASH.RoundController.toLowerCase(),
          keeper: roles.keeper,
          roundOpener: roles.roundOpener,
          teamWallet: roles.teamWallet,
          treasury: roles.treasury,
          jettonMaster: masterRaw,
          jettonWalletCodeHash: walletCodeHash,
          ticketCodeHash,
          poolRemainingRaw: '0',
          teamPoolRemainingRaw: '0',
          currentRoundId: '0',
          successCount: '0',
          roleTimelockSeconds: '172800',
          vestingSeconds: '1209600',
        },
        jettonMaster: {
          totalSupplyRaw: params.totalSupplyRaw,
          adminAddress: null,
          mintable: false,
          adminRenounced: true,
        },
      },
    },
    {
      step: 5,
      id: 'top-up-pool',
      title: '注资 82 亿 A9（70 亿奖励池 + 12 亿团队池）',
      action: 'OP_TOP_UP_POOL',
      senderRole: byId['top-up-pool'].senderRole,
      from: roles.treasury,
      to: addressView(treasuryWalletRaw),
      deliveryTarget: addressView(controllerRaw),
      sendFromJettonWallet: addressView(treasuryWalletRaw),
      bounce: true,
      attachNano: byId['top-up-pool'].attachNano,
      forwardNano: byId['top-up-pool'].forwardNano,
      totalTonNano: null,
      gateNano: byId['top-up-pool'].gateNano,
      dependsOn: [...byId['top-up-pool'].dependsOn],
      stateInit: null,
      body: transferSummary,
      jettonAmountRaw: params.totalPoolRaw,
      fields: {
        rewardRaw: params.rewardPoolRaw,
        teamRaw: params.teamPoolRaw,
        jettonAmountRaw: params.totalPoolRaw,
        forwardTonAmountNano: params.topUpForwardTonNano,
      },
      expected: {
        roundController: {
          poolRemainingRaw: params.rewardPoolRaw,
          teamPoolRemainingRaw: params.teamPoolRaw,
          carryRaw: '0',
          teamCarryRaw: '0',
        },
        controllerJettonWallet: {
          state: 'active',
          address: controllerWalletRaw,
          owner: controllerRaw,
          minter: masterRaw,
          codeHash: walletCodeHash,
          balanceRaw: params.totalPoolRaw,
        },
        treasuryJettonWallet: {
          state: 'active',
          address: treasuryWalletRaw,
          owner: roles.treasury,
          minter: masterRaw,
          codeHash: walletCodeHash,
          balanceRaw: treasuryRemainderRaw,
        },
        jettonMaster: {
          totalSupplyRaw: params.totalSupplyRaw,
          adminAddress: null,
          mintable: false,
          adminRenounced: true,
        },
      },
    },
  ];
}

export async function buildV175DeploymentPlan({
  rolesConfig,
  rolesSha256,
  artifacts,
  network = 'mainnet',
}) {
  if (!['mainnet', 'testnet'].includes(network)) fail('INVALID_NETWORK', 'plan network must be mainnet or testnet');
  const validation = validateV175Roles(rolesConfig, { network });
  if (!validation.ok) {
    fail('INVALID_ROLES', validation.errors.map((e) => `${e.code}: ${e.message}`).join('; '));
  }
  if (!artifacts || typeof artifacts !== 'object') fail('ARTIFACTS_REQUIRED', 'verified artifacts are required');
  const names = ['JettonMaster', 'JettonWallet', 'RoundController', 'StakeTicket'];
  const codeCells = {};
  const codeInfo = {};
  for (const name of names) {
    const artifact = artifacts[name];
    if (!artifact) fail('ARTIFACT_MISSING', `${name} artifact is required`);
    const cell = resolveCodeCell(artifact, `${name}.code_boc64`);
    const encodedHash = await cell.hashHex();
    const expected = String(artifact.hash || '').toLowerCase();
    if (!expected || encodedHash !== expected) {
      fail('CODE_HASH_MISMATCH', `${name} BOC hash does not match its artifact hash`);
    }
    if (expected !== PINNED_CODE_HASH[name].toLowerCase()) {
      fail('UNPINNED_CODE_HASH', `${name} code hash differs from the audited v17.5 value`);
    }
    codeCells[name] = cell;
    codeInfo[name] = {
      version: PINNED_VERSION[name],
      codeHash: expected,
      codeBoc64: artifact.code_boc64,
    };
  }

  const roles = validation.normalizedRoles;
  const params = V175_FIXED_MAINNET;
  const masterData = buildJettonMasterData({
    admin: roles.treasury,
    metadataUri: rolesConfig.metadataUri,
  });
  const masterStateInit = buildStateInit(codeCells.JettonMaster, masterData);
  const masterRaw = '0:' + await masterStateInit.hashHex();

  const controllerData = buildRoundControllerData({
    keeper: roles.keeper,
    roundOpener: roles.roundOpener,
    teamWallet: roles.teamWallet,
    treasury: roles.treasury,
    jettonMaster: masterRaw,
    params,
    jettonWalletCode: codeCells.JettonWallet,
    ticketCode: codeCells.StakeTicket,
  });
  const controllerStateInit = buildStateInit(codeCells.RoundController, controllerData);
  const controllerRaw = '0:' + await controllerStateInit.hashHex();

  const derived = { jettonMaster: { raw: masterRaw }, roundController: { raw: controllerRaw } };
  assertContractInstances(rolesConfig, derived);

  const treasuryWalletRaw = await deriveJettonWalletAddress({
    owner: roles.treasury,
    jettonMaster: masterRaw,
    jettonWalletCode: codeCells.JettonWallet,
  });
  const controllerWalletRaw = await deriveJettonWalletAddress({
    owner: controllerRaw,
    jettonMaster: masterRaw,
    jettonWalletCode: codeCells.JettonWallet,
  });

  const mintBody = buildMintOnceBody({
    recipient: roles.treasury,
    tonAmount: params.mintTonAmountNano,
    jettonAmount: params.totalSupplyRaw,
    totalTonAmount: params.mintTotalTonAmountNano,
  });
  const dropBody = buildDropMinterAdminBody();
  const topUpBody = buildTopUpPoolBody();
  const topUpTransferBody = buildTopUpPoolTransferBody({
    transferRecipient: controllerRaw,
    sendExcessesTo: roles.treasury,
    topUpBody,
  });

  const masterDataSummary = await cellSummary(masterData);
  const masterStateInitSummary = await cellSummary(masterStateInit);
  const controllerDataSummary = await cellSummary(controllerData);
  const controllerStateInitSummary = await cellSummary(controllerStateInit);
  const topUpTons = await topUpTonsSummary();
  const metadataCellHash = await buildOnchainMetadataCell(rolesConfig.metadataUri).hashHex();
  const walletCodeHash = PINNED_CODE_HASH.JettonWallet.toLowerCase();
  const ticketCodeHash = PINNED_CODE_HASH.StakeTicket.toLowerCase();

  const mintSummary = await bodyObject('MintOnce', 0x15, {
    queryId: params.mintQueryId,
    recipient: roles.treasury,
    tonAmountNano: params.mintTonAmountNano,
    jettonAmountRaw: params.totalSupplyRaw,
    totalTonAmountNano: params.mintTotalTonAmountNano,
    forwardPayload: 'PayloadInline(empty)',
  }, mintBody);
  const dropSummary = await bodyObject('DropMinterAdmin', 0x7431f221, { queryId: params.dropQueryId }, dropBody);
  const topUpSummary = await bodyObject('OP_TOP_UP_POOL', 0x52540011, {
    rewardRaw: params.rewardPoolRaw,
    teamRaw: params.teamPoolRaw,
  }, topUpBody);
  const transferSummary = await bodyObject('AskToTransfer', 0x0f8a7ea5, {
    queryId: params.topUpQueryId,
    jettonAmountRaw: params.totalPoolRaw,
    transferRecipient: controllerRaw,
    sendExcessesTo: roles.treasury,
    customPayload: null,
    forwardTonAmountNano: params.topUpForwardTonNano,
    forwardPayload: 'PayloadInRef(OP_TOP_UP_POOL)',
  }, topUpTransferBody);

  const steps = await buildV175StepRecords({
    roles,
    masterRaw,
    controllerRaw,
    treasuryWalletRaw,
    controllerWalletRaw,
    masterStateInit,
    controllerStateInit,
    mintBody,
    dropBody,
    topUpBody,
    topUpTransferBody,
    metadataCellHash,
    walletCodeHash,
    ticketCodeHash,
    params,
  });

  const effectiveExecution = network === 'mainnet'
    ? V175_MAINNET_EXECUTION
    : { ...V175_MAINNET_EXECUTION, network, globalId: -3 };
  const executionParams = {
    schema: V175_MAINNET_EXECUTION.schema,
    network: effectiveExecution.network,
    globalId: effectiveExecution.globalId,
    perSendBalanceReserveNano: V175_MAINNET_EXECUTION.perSendBalanceReserveNano,
    steps: V175_MAINNET_EXECUTION.steps.map((item) => ({ ...item, dependsOn: [...item.dependsOn] })),
  };

  const bundle = {
    schema: V175_DEPLOYMENT_SCHEMA,
    mode: 'UNSIGNED_PLAN_ONLY',
    network,
    protocolVersion: 'v17.5',
    executionPolicy: {
      dryRun: true,
      signing: false,
      broadcast: false,
      networkAccess: false,
      walletRequired: false,
    },
    inputs: {
      rolesSha256: rolesSha256 || digest(JSON.stringify(rolesConfig)),
      metadataUri: rolesConfig.metadataUri,
      source: rolesConfig.source || null,
      codeBocSha256: Object.fromEntries(
        names.map((name) => [name, digest(Buffer.from(codeInfo[name].codeBoc64, 'base64'))]),
      ),
    },
    roles: { ...roles },
    multisig: {
      ...addressView(roles.multisig),
      scheme: rolesConfig.multisig.scheme,
      threshold: rolesConfig.multisig.threshold,
      signers: rolesConfig.multisig.signers.map((s) => normalizeTonAddress(s)),
    },
    code: codeInfo,
    contracts: {
      jettonMaster: {
        name: 'JettonMaster',
        version: PINNED_VERSION.JettonMaster,
        codeHash: PINNED_CODE_HASH.JettonMaster.toLowerCase(),
        codeBoc64: codeInfo.JettonMaster.codeBoc64,
        data: masterDataSummary,
        stateInit: masterStateInitSummary,
        address: addressView(masterRaw),
      },
      roundController: {
        name: 'RoundController',
        version: PINNED_VERSION.RoundController,
        codeHash: PINNED_CODE_HASH.RoundController.toLowerCase(),
        codeBoc64: codeInfo.RoundController.codeBoc64,
        data: controllerDataSummary,
        stateInit: controllerStateInitSummary,
        address: addressView(controllerRaw),
      },
    },
    addresses: {
      jettonMaster: addressView(masterRaw),
      roundController: addressView(controllerRaw),
      treasuryJettonWallet: addressView(treasuryWalletRaw),
      controllerJettonWallet: addressView(controllerWalletRaw),
    },
    parameters: {
      economics: {
        p0UsdE8: params.p0UsdE8,
        minStakeRaw: params.minStakeRaw,
        totalSupplyRaw: params.totalSupplyRaw,
        rewardPoolRaw: params.rewardPoolRaw,
        teamPoolRaw: params.teamPoolRaw,
        totalPoolRaw: params.totalPoolRaw,
        scheduledRounds: 2435,
        maxRewardMultiplier: 5,
        immediateBps: 2000,
      },
      timing: {
        stakeDurationSeconds: params.stakeDurationSeconds,
        earlyWindowSeconds: params.earlyWindowSeconds,
        observationSeconds: params.observationSeconds,
        candleCount: params.candleCount,
        minQualifiedCandles: params.minQualifiedCandles,
        abortTimeoutSeconds: params.abortTimeoutSeconds,
        vestingSeconds: params.vestingSeconds,
        roleTimelockSeconds: params.roleTimelockSeconds,
      },
      execution: executionParams,
    },
    // Authoritative ordered execution plan: exactly these five records, in
    // this order. `deploymentOrder` and `operations` below are kept as the
    // legacy v1 view (testnet tooling/old evidence) and must not be executed
    // out of order.
    steps,
    budget: computeExecutionBudget(effectiveExecution),
    deploymentOrder: [
      {
        order: 1,
        action: 'deploy-contract',
        from: roles.deployer,
        contract: 'JettonMaster',
        to: addressView(masterRaw),
        stateInit: masterStateInitSummary,
        initBody: topUpTons,
      },
      {
        order: 2,
        action: 'deploy-contract',
        from: roles.deployer,
        contract: 'RoundController',
        to: addressView(controllerRaw),
        stateInit: controllerStateInitSummary,
        initBody: topUpTons,
      },
    ],
    operations: {
      mintOnce: {
        action: 'MintOnce',
        from: roles.treasury,
        to: addressView(masterRaw),
        queryId: params.mintQueryId,
        fields: {
          recipient: roles.treasury,
          tonAmountNano: params.mintTonAmountNano,
          jettonAmountRaw: params.totalSupplyRaw,
          totalTonAmountNano: params.mintTotalTonAmountNano,
          forwardPayload: 'empty inline payload',
        },
        body: mintSummary,
        budget: {
          minimumAttachedNano: params.mintAttachedNano,
          recommendedAttachedNano: params.mintRecommendedAttachedNano,
          hardChecks: [
            'in.value >= msg.totalTonAmount',
            'in.value >= msg.tonAmount + 0.05 GRAM',
            'msg.tonAmount >= 0.1 GRAM',
          ],
          source: 'canonical mainnet parameters equal the executed testnet run: 0.50 GRAM attached, 0.25 GRAM forwarded, totalTonAmount 0.50',
        },
      },
      dropMinterAdmin: {
        action: 'DropMinterAdmin',
        from: roles.treasury,
        to: addressView(masterRaw),
        queryId: params.dropQueryId,
        body: dropSummary,
        budget: {
          minimumAttachedNano: params.dropAttachedNano,
          recommendedAttachedNano: params.dropAttachedNano,
          hardChecks: [],
          source: 'canonical mainnet parameters equal the executed testnet run: 0.05 GRAM attached',
        },
      },
      topUpPool: {
        action: 'OP_TOP_UP_POOL',
        from: roles.treasury,
        sendFromJettonWallet: addressView(treasuryWalletRaw),
        to: addressView(controllerRaw),
        queryId: params.topUpQueryId,
        fields: {
          rewardRaw: params.rewardPoolRaw,
          teamRaw: params.teamPoolRaw,
          jettonAmountRaw: params.totalPoolRaw,
          forwardTonAmountNano: params.topUpForwardTonNano,
        },
        body: topUpSummary,
        delivery: {
          message: 'AskToTransfer (TEP-74) to treasuryJettonWallet',
          body: transferSummary,
          budget: {
            minimumAttachedNano: params.topUpAttachedNano,
            forwardTonAmountNano: params.topUpForwardTonNano,
            source: 'canonical mainnet parameters equal the executed testnet run: 0.40 GRAM attached, 0.15 GRAM forwarded',
          },
        },
      },
    },
  };

  const planHash = digest(JSON.stringify(bundle));
  return { ...bundle, planHash };
}
