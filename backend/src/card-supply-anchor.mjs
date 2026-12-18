import { GENESIS_BATCH_1_CAPS as caps } from './quest-card-engine.mjs';
import { canonicalJson, sha256 } from './card-supply-proof.mjs';
import { PROPOSED_BATCH_1_TRADABLE_CAPS } from './warmup-reward-pool.mjs';

export const multisigAddress = 'EQDtbJ7mPyIeIJ1KxNiaMxRbm5ytYtGg6THOi_zgVcKX3vK5';
export const emptyRoot = '0'.repeat(64);
export const countFields = Object.freeze(['mintedCount', 'remainingCount', 'fusionMintedCount', 'burnedByFusionCount', 'consumedInRoundCount', 'activeCirculatingCount']);

export function genesisPayload() {
  return { anchorKind: 'GENESIS_CAP_COMMITMENT', batchId: caps.batchId, snapshotSeq: 0, roundId: null, caps, merkleRoot: emptyRoot };
}

// A separate revision preserves the original genesis commitment byte-for-byte.
// This creates a proposal only; it does not verify a transaction or change caps.
export async function capRevisionProposal(network) {
  if (!['mainnet', 'testnet'].includes(network)) throw new Error('explicit mainnet or testnet required');
  const pools = { T1_NEWBIE_BOUND: caps.pools.T1_NEWBIE_BOUND };
  for (const [tier, count] of Object.entries(PROPOSED_BATCH_1_TRADABLE_CAPS)) pools[`${tier}_TRADABLE`] = count;
  const proposedCap = Object.values(PROPOSED_BATCH_1_TRADABLE_CAPS).reduce((sum, count) => sum + count, 0);
  if (proposedCap !== 500000) throw new Error('invalid proposed issuance cap');
  return {
    kind: 'CAP_REVISION_PROPOSAL', version: 1, network, batchId: caps.batchId,
    previousGenesisSha256: await sha256(canonicalJson(genesisPayload())),
    startRound: caps.startRound, endRound: caps.endRound,
    proposedTradableCardCap: proposedCap, pools,
  };
}

export function revisedBatchCaps() {
  return { ...caps, tradableOriginalNominalCapA9: '680000000', pools: {
    T1_NEWBIE_BOUND: caps.pools.T1_NEWBIE_BOUND,
    ...Object.fromEntries(Object.entries(PROPOSED_BATCH_1_TRADABLE_CAPS).map(([tier, count]) => [`${tier}_TRADABLE`, count])),
  } };
}

export function snapshotPayload({
  batchId,
  roundId,
  snapshotSeq,
  pools,
  merkleRoot,
  unboundLegacyActiveCards = 0,
  unboundLegacyByPool = null,
}, activeCaps = caps) {
  if (batchId !== activeCaps.batchId || !Number.isSafeInteger(roundId) || roundId < 1 || roundId > activeCaps.endRound ||
      !Number.isSafeInteger(snapshotSeq) || snapshotSeq < 1 || !/^[a-f0-9]{64}$/.test(merkleRoot) ||
      !Number.isSafeInteger(unboundLegacyActiveCards) || unboundLegacyActiveCards < 0 ||
      !Array.isArray(pools) || pools.length !== Object.keys(activeCaps.pools).length) throw new Error('invalid snapshot header');
  const ordered = Object.entries(activeCaps.pools).map(([poolKey, maxSupply]) => {
    const pool = pools.find(item => item.poolKey === poolKey);
    if (pool?.maxSupply !== maxSupply || !countFields.every(key => Number.isSafeInteger(pool[key]) && pool[key] >= 0) ||
        pool.remainingCount + pool.mintedCount !== maxSupply ||
        pool.activeCirculatingCount + pool.burnedByFusionCount + pool.consumedInRoundCount !== pool.mintedCount + pool.fusionMintedCount) {
      throw new Error('invalid pool counts: ' + poolKey);
    }
    return { poolKey, maxSupply, ...Object.fromEntries(countFields.map(key => [key, pool[key]])) };
  });
  let normalizedUnboundByPool = null;
  if (unboundLegacyActiveCards > 0 || (unboundLegacyByPool && typeof unboundLegacyByPool === 'object')) {
    if (!unboundLegacyByPool || typeof unboundLegacyByPool !== 'object' || Array.isArray(unboundLegacyByPool)) {
      throw new Error('unboundLegacyByPool required when unboundLegacyActiveCards > 0');
    }
    normalizedUnboundByPool = {};
    let unboundSum = 0;
    for (const pool of ordered) {
      const n = Number(unboundLegacyByPool[pool.poolKey] ?? 0);
      if (!Number.isSafeInteger(n) || n < 0 || n > pool.activeCirculatingCount) {
        throw new Error('invalid unboundLegacyByPool count: ' + pool.poolKey);
      }
      normalizedUnboundByPool[pool.poolKey] = n;
      unboundSum += n;
    }
    if (unboundSum !== unboundLegacyActiveCards) {
      throw new Error('unboundLegacyByPool sum disagrees with unboundLegacyActiveCards');
    }
  }
  return {
    anchorKind: 'SUPPLY_SNAPSHOT',
    batchId,
    roundId,
    snapshotSeq,
    pools: ordered,
    merkleRoot,
    unboundLegacyActiveCards,
    ...(unboundLegacyActiveCards > 0 && normalizedUnboundByPool ? { unboundLegacyByPool: normalizedUnboundByPool } : {}),
  };
}

export async function encodeAnchor(payload) {
  const payloadJson = canonicalJson(payload);
  const payloadSha256 = await sha256(payloadJson);
  const comment = ['A9_CARD_V1', payload.batchId, payload.anchorKind, payload.snapshotSeq, payloadSha256].join(':');
  return { payloadJson, payloadSha256, destination: multisigAddress, amountNano: '10000000', comment };
}
