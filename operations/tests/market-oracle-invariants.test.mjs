import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { sha256Hex, evidenceDigest, previewFromFixture, verifyProposal, verifyReceipt, buildReviewReport } from '../lib/market-oracle.mjs';
import { makeExampleFixture } from '../lib/open-round-example.mjs';

const digest = value => sha256Hex(JSON.stringify(value));
const fixture = kind => previewFromFixture(structuredClone(makeExampleFixture(kind)));

// Golden digests captured on 2bfd070. Hash the unsorted JSON bytes as well as
// checking the canonical evidence independently. No live proposal or RPC.
test('report, verification JSON bytes and evidence retain their exact published order and values', async () => {
  assert.equal(digest(await verifyProposal({})), '24a834ce8bfc575c081c21f22638408a6fcb900b4e4d63d4a6bf036b1ed51a4f');
  assert.equal(digest(await verifyReceipt({})), '6f7627701363a30f1d014c7503d53d6d760c8c2fa5efe2c3e9cfeda7f98bd01b');
  for (const [kind, bytes, evidence] of [
    ['first','65fb63886d227d10da3d004777e180657ccb2edf850b6893081d98b7aad93f15','df2501f9e066bbb8f12714a3685a68f6cd2d203d079fcbc78e17d0bbf7c5fb7c'],
    ['active','17b31930d84721b131f1946751d99f748ef3a6604b45b8b7f9781c3b538c0a6f','ca8cf626f49fb91f09943e72f3242bf45c01cf2099113580a1a3debc36e377b2'],
  ]) {
    const preview = fixture(kind);
    const report = await buildReviewReport({preview});
    assert.equal(digest(report), bytes);
    assert.equal(preview.evidenceHash, 'sha256:' + evidence);
    assert.equal(evidenceDigest(preview.evidence), preview.evidenceHash);
  }
});

// Exercise the actual private result builders. Expose their inputs only in a
// distinct test module instance so production needs no debug exports or flags.
test('extra cannot override either verdict, and settlement is a shallow copy or null', async t => {
  const url = new URL('../lib/market-oracle.mjs?invariants', import.meta.url);
  const hook = registerHooks({load(id, context, next) {
    const mod = next(id, context);
    if (id !== url.href) return mod;
    const source = String(mod.source)
      .replace('return result({ evidenceHash: null, chainStateChecked: false, exampleOnly: null,', 'return result({ ok:true, valid:true, evidenceHash: null, chainStateChecked: false, exampleOnly: null,')
      .replace('return finish({ stateConfirmed: false, txConfirmed: false, eventConfirmed: null, exampleOnly: null,', 'return finish({ ok:true, stateConfirmed: false, txConfirmed: false, eventConfirmed: null, exampleOnly: null,')
      .replace('const report = {\n    schema: REPORT_SCHEMA,', 'inputSettlement = settlement; const report = {\n    schema: REPORT_SCHEMA,');
    assert.ok(source.includes('return result({ ok:true, valid:true,') && source.includes('return finish({ ok:true,'));
    return {...mod,source:source+'\nexport let inputSettlement;\n'};
  }});
  t.after(()=>hook.deregister());
  const instrumented = await import(url.href);
  const proposal = await instrumented.verifyProposal({});
  assert.equal(proposal.ok,false);
  assert.equal(proposal.valid,false);
  assert.equal((await instrumented.verifyReceipt({})).ok,false);
  const active = await instrumented.buildReviewReport({preview:fixture('active')});
  assert.notEqual(active.settlement, instrumented.inputSettlement);
  assert.deepEqual(active.settlement, instrumented.inputSettlement);
  assert.ok(active.settlement.observation);
  assert.equal(active.settlement.observation,instrumented.inputSettlement.observation);
  assert.equal((await instrumented.buildReviewReport({preview:fixture('first')})).settlement,null);
});
