import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { holdingsMerkleRoot, holdingFields } from '../../../src/card-supply-proof.mjs';
import { genesisPayload, snapshotPayload, encodeAnchor, capRevisionProposal, revisedBatchCaps } from '../../../src/card-supply-anchor.mjs';
import { canonicalJson, sha256 } from '../../../src/card-supply-proof.mjs';

export async function exportAnchor(kind, input) {
  if (kind === 'genesis-commitment') return encodeAnchor(genesisPayload());
  if (kind === 'cap-revision-proposal') {
    const payload = await capRevisionProposal(input?.network);
    const payloadJson = canonicalJson(payload);
    const payloadSha256 = await sha256(payloadJson);
    return { status: 'PROPOSAL_ONLY', payloadJson, payloadSha256,
      comment: `A9_CAP_V2:${payload.batchId}:${payload.network}:${payloadSha256}` };
  }
  if (kind !== 'supply-snapshot' || !input) throw new Error('expected genesis-commitment or supply-snapshot --input <file>');
  const merkleRoot = await holdingsMerkleRoot(input.batchId, input.holdings);
  const unboundByPool = input.unboundLegacyByPool || null;
  const derivedUnboundTotal = unboundByPool && typeof unboundByPool === 'object'
    ? Object.values(unboundByPool).reduce((sum, n) => sum + Number(n || 0), 0)
    : 0;
  const unboundLegacyActiveCards = input.unboundLegacyActiveCards !== undefined
    ? input.unboundLegacyActiveCards
    : derivedUnboundTotal;
  if (input.capVersion !== undefined && !['genesis', 'revision-1'].includes(input.capVersion)) {
    throw new Error('unknown cap version');
  }
  const payload = snapshotPayload({
    ...input,
    merkleRoot,
    unboundLegacyActiveCards,
    unboundLegacyByPool: unboundByPool,
  }, input.capVersion === 'revision-1' ? revisedBatchCaps() : undefined);
  for (const [index, pool] of payload.pools.entries()) {
    const held = input.holdings.reduce((total, row) => total + row[holdingFields[index]], 0);
    const unbound = Number(payload.unboundLegacyByPool?.[pool.poolKey] || 0);
    if (held + unbound !== pool.activeCirculatingCount) throw new Error('holdings disagree with ' + pool.poolKey);
  }
  return encodeAnchor(payload);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { kind: { type: 'string', default: 'genesis-commitment' }, input: { type: 'string' }, 'dry-run': { type: 'boolean', default: true } } });
  const input = values.input ? JSON.parse(await readFile(values.input, 'utf8')) : null;
  console.log(JSON.stringify(await exportAnchor(values.kind, input), null, 2));
}
