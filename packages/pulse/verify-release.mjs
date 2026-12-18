#!/usr/bin/env node
// D-02: verify a built Pages artifact directory against its manifest AND its
// packaging contract (read-only vs transaction package). Read-only by default:
// this file never deploys, uploads or mutates Cloudflare/chain state.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { verifyReleaseTree, manifestPathFor } from './release-manifest.mjs';

const { values } = parseArgs({
  options: {
    dir: { type: 'string' },
    manifest: { type: 'string' },
    json: { type: 'boolean' },
  },
});
if (!values.dir) {
  console.error('Usage: node packages/pulse/verify-release.mjs --dir <built-dir> [--manifest <file>] [--json]');
  process.exit(2);
}
const dir = resolve(values.dir);
const manifestPath = values.manifest ? resolve(values.manifest) : manifestPathFor(dir);
let manifest;
try {
  manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
} catch (error) {
  console.error(`FAIL cannot read manifest ${manifestPath}: ${error.message}`);
  process.exit(2);
}
const result = await verifyReleaseTree({ dir, manifest });
if (values.json) {
  console.log(JSON.stringify({
    ok: result.ok,
    problems: result.problems,
    kind: manifest.kind,
    network: manifest.network,
    surface: manifest.surface,
    version: manifest.version,
    treeSha256: manifest.treeSha256,
    fileCount: manifest.fileCount,
    dir,
    manifest: manifestPath,
  }, null, 2));
} else {
  const line = `kind=${manifest.kind} network=${manifest.network} surface=${manifest.surface} version=${manifest.version} treeSha256=${manifest.treeSha256} files=${manifest.fileCount}`;
  if (result.ok) {
    console.log(`OK ${line}`);
  } else {
    console.error(`FAIL ${line}`);
    for (const problem of result.problems) console.error(` - ${problem}`);
  }
}
process.exitCode = result.ok ? 0 : 1;
