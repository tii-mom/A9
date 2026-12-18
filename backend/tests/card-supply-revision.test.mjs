import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
import { activateCapRevision } from '../src/card-supply-revision.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { readTransparency } from '../src/card-supply-transparency.mjs';
import { exportAnchor } from './helpers/ops/card-supply-anchor.mjs';

const signer = '0:' + '11'.repeat(32);
const hash = 'a'.repeat(64);
const params = db => ({ db, network: 'testnet', chainTxHash: hash, signerAddress: signer,
  verifier: async () => ({ verified: true, anchoredUtime: 99 }), nowSec: 100 });

test('revision activation verifies the chain proof and atomically updates the six pools', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  const before = await readTransparency(engine, 1);
  assert.equal(before.pools.find(p => p.poolKey === 'T1_TRADABLE').maxSupply, 300000);
  const proposal = await exportAnchor('cap-revision-proposal', { network: 'testnet' });
  const args = params(db);
  args.audit = { actorHint: 'ops-one', operatorId: 'ops-one', jti: 'test-jti' };
  args.verifier = async input => {
    assert.equal(input.expectedSender, signer);
    assert.equal(input.expectedComment, proposal.comment);
    return { verified: true, anchoredUtime: 99 };
  };
  const result = await activateCapRevision(args);
  assert.equal(result.payloadSha256, proposal.payloadSha256);
  assert.deepEqual(await db.prepare("SELECT operator_id, jti FROM admin_audit_logs WHERE action='admin.cards.cap_revision'").first(),
    { operator_id: 'ops-one', jti: 'test-jti' });
  const after = await readTransparency(engine, 1);
  assert.equal(after.batch.capRevision.chainTxHash, hash);
  assert.equal(after.pools.filter(p => p.tradable).reduce((n, p) => n + p.maxSupply, 0), 500000);
  assert.equal(after.pools.find(p => p.poolKey === 'T5_TRADABLE').maxSupply, 200);
  assert.equal(after.pools.find(p => p.poolKey === 'T1_NEWBIE_BOUND').maxSupply, 1000000);
  const snapshot = await exportAnchor('supply-snapshot', { batchId: 'batch_1', roundId: 1,
    snapshotSeq: 1, capVersion: 'revision-1', holdings: [], pools: after.pools });
  assert.equal(JSON.parse(snapshot.payloadJson).pools.find(p => p.poolKey === 'T5_TRADABLE').maxSupply, 200);
  await assert.rejects(exportAnchor('supply-snapshot', { batchId: 'batch_1', roundId: 1,
    snapshotSeq: 1, holdings: [], pools: after.pools }));
  await assert.rejects(activateCapRevision(args), e => e.code === 'CAP_REVISION_CONFLICT');
});

test('revision rejects unavailable, pending, invalid and future proofs without changing inventory', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const original = db.dump();
  const cases = [
    [{ network: 'other' }, 'INVALID_CAP_REVISION'],
    [{ signerAddress: null }, 'CAP_REVISION_SIGNER_UNAVAILABLE'],
    [{ verifier: null }, 'ONCHAIN_VERIFIER_UNAVAILABLE'],
    [{ verifier: async () => ({ rpcError: true }) }, 'ONCHAIN_VERIFIER_UNAVAILABLE'],
    [{ verifier: async () => ({ pending: true }) }, 'ANCHOR_TX_PENDING'],
    [{ verifier: async () => ({ verified: false }) }, 'INVALID_CAP_REVISION'],
    [{ verifier: async () => ({ verified: true, anchoredUtime: 101 }) }, 'INVALID_CAP_REVISION'],
  ];
  for (const [override, code] of cases) {
    await assert.rejects(activateCapRevision({ ...params(db), ...override }), e => e.code === code);
    assert.equal(db.dump(), original);
  }
});

test('revision and audit failures roll back all cap updates', async () => {
  for (const fault of ['cap', 'audit']) {
    const db = createSqliteD1(MIGRATIONS);
    if (fault === 'cap') await db.prepare("UPDATE quest_card_batch_caps SET max_supply=1 WHERE pool_key='T3_TRADABLE'").run();
    else db.exec("CREATE TRIGGER reject_revision_audit BEFORE INSERT ON admin_audit_logs BEGIN SELECT RAISE(ABORT, 'audit rejected'); END;");
    const original = db.dump();
    await assert.rejects(activateCapRevision(params(db)));
    assert.equal(db.dump(), original);
  }
});
