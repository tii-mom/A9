import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const { buildSync } = createRequire(resolve(root, '.github/ci-tools/package.json'))('esbuild');

test('production Worker ships the mainnet guard and D1 validator outside the signing container', () => {
  const worker = 'runner/containers/worker.production.mjs';
  const guard = 'runner/containers/mainnet-guard.mjs';
  const db = 'backend/src/v175/database.mjs';
  const bundle = entry => buildSync({
    absWorkingDir: root, entryPoints: [entry], bundle: true, platform: 'node',
    format: 'esm', external: ['cloudflare:workers'], write: false, metafile: true,
  }).metafile;
  const { inputs, outputs } = bundle(worker);
  for (const [parent, dependency] of [[worker,guard], [guard,db]]) {
    assert.ok(inputs[parent].imports.some(i => !i.external && i.path === dependency));
    assert.ok(Object.values(outputs).some(o => o.inputs[dependency]?.bytesInOutput > 0));
  }
  const daemon = bundle('runner/containers/entrypoint.mjs');
  assert.equal(daemon.inputs[guard], undefined);
  assert.equal(daemon.inputs[db], undefined);
});
