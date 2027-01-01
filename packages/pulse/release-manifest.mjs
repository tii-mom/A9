// D-02: deterministic build manifests for the read-only site and the two
// transaction packages (web + Telegram Mini).
//
// The manifest lives NEXT TO the deploy directory (never inside it), so the
// Pages tree stays byte-identical to what release.mjs/transactions.mjs built.
// It contains no timestamps or machine paths: two builds of the same commit,
// network and surface produce the same hashes and the same version string.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const RELEASE_MANIFEST_SCHEMA = 'a9-pulse-release-manifest/1';
export const RELEASE_KINDS = Object.freeze(['readonly-web', 'readonly-mini', 'readonly-testnet', 'transactions-web', 'transactions-mini']);

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function manifestPathFor(dir) {
  return `${dir}.manifest.json`;
}

async function listTree(dir, current = '') {
  const entries = await readdir(current ? join(dir, current) : dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const rel = current ? `${current}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await listTree(dir, rel));
    else if (entry.isFile()) out.push(rel);
    else throw new Error(`Unexpected non-regular file in release tree: ${rel}`);
  }
  return out;
}

/** Build a manifest from an existing directory. Deterministic, sorted, no timestamps. */
export function buildReleaseManifest(options) {
  return scanRelease(options);
}

// Keep selected bytes from the same reads as the inventory. Callers must
// authenticate the returned manifest before using any snapshot contents.
export async function readReleaseSnapshot(options, include) {
  const contents = new Map();
  const manifest = await scanRelease(options, (path, bytes) => {
    if (include(path)) contents.set(path, bytes);
  });
  return {manifest, contents};
}

// Read a bounded number of files at once.
async function scanRelease({ dir, kind, network, surface }, onRead) {
  if (!RELEASE_KINDS.includes(kind)) throw new Error(`Unknown release kind: ${kind}`);
  if (!['mainnet', 'testnet'].includes(network)) throw new Error(`Unknown release network: ${network}`);
  if (!['web', 'mini'].includes(surface)) throw new Error(`Unknown release surface: ${surface}`);
  const paths = (await listTree(dir)).sort();
  const files = new Array(paths.length);
  let cursor = 0;
  async function scan() {
    while (cursor < paths.length) {
      const i = cursor++, path = paths[i];
      const bytes = await readFile(join(dir, path));
      files[i] = {path, sha256:sha256Hex(bytes), bytes:bytes.length};
      onRead?.(path, bytes);
    }
  }
  await Promise.all(Array.from({length:Math.min(4, paths.length)}, scan));
  const canonical = files.map((file) => `${file.sha256}  ${file.path}\n`).join('');
  const treeSha256 = sha256Hex(Buffer.from(canonical, 'utf8'));
  return {
    schema: RELEASE_MANIFEST_SCHEMA,
    kind,
    network,
    surface,
    version: treeSha256.slice(0, 16),
    treeSha256,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    files,
  };
}

// Only Mini splits these views. Use the same set for compilation, delivery
// and release verification, including the retry URL for each view.
export const actionModules=Object.freeze(['account-actions.js','stake-actions.js','vault-actions.js']);

export async function writeReleaseManifest({ dir, kind, network, surface, manifestPath = manifestPathFor(dir) }) {
  const manifest = await buildReleaseManifest({ dir, kind, network, surface });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, manifestPath };
}

/**
 * Verify a built directory against its manifest AND against the packaging
 * contract for its kind:
 *   - readonly-*: no wallet.js, live.js must not contain the signing client.
 *   - transactions-*: wallet.js present, live.js contains the signing client,
 *     the wallet manifest must point to the matching surface.
 * Returns {ok, problems[]}.
 */
export async function verifyReleaseTree({ dir, manifest }) {
  const problems = [];
  if (!manifest || manifest.schema !== RELEASE_MANIFEST_SCHEMA) {
    return { ok: false, problems: ['manifest schema mismatch'] };
  }
  if (!Array.isArray(manifest.files) || manifest.files.some(file=>typeof file?.path !== 'string'))
    return { ok:false, problems:['invalid manifest file list'] };
  const policy = new Map([['live.js',''],...actionModules.map(name=>[name,'']),['_worker.js',''],['tonconnect-manifest.json','']]);
  let actual;
  try {
    actual = await scanRelease({dir, kind:manifest.kind, network:manifest.network, surface:manifest.surface}, (path, bytes) => {
      if (policy.has(path)) policy.set(path, bytes.toString('utf8'));
    });
  } catch (error) {
    return { ok: false, problems: [`rebuild manifest failed: ${error.message}`] };
  }
  const expectedNetwork = manifest.kind === 'readonly-testnet' ? 'testnet' : 'mainnet';
  if (manifest.network !== expectedNetwork) problems.push('release network mismatch');
  if (manifest.kind !== 'readonly-testnet' && !manifest.kind.endsWith('-' + manifest.surface))
    problems.push('release surface mismatch');
  if (actual.totalBytes !== manifest.totalBytes) problems.push('totalBytes mismatch');
  if (actual.treeSha256 !== manifest.treeSha256) problems.push('treeSha256 mismatch');
  if (actual.version !== manifest.version) problems.push('version mismatch');
  if (manifest.version !== String(manifest.treeSha256).slice(0, 16)) problems.push('manifest.version is not treeSha256[0..16]');
  if (actual.fileCount !== manifest.fileCount) problems.push(`fileCount mismatch (${actual.fileCount} vs ${manifest.fileCount})`);
  const expected = new Map(manifest.files.map((file) => [file.path, file]));
  const seen = new Set();
  for (const file of actual.files) {
    seen.add(file.path);
    const prev = expected.get(file.path);
    if (!prev) { problems.push(`unexpected file ${file.path}`); continue; }
    if (prev.sha256 !== file.sha256) problems.push(`hash mismatch ${file.path}`);
    if (prev.bytes !== file.bytes) problems.push(`size mismatch ${file.path}`);
  }
  for (const path of expected.keys()) if (!seen.has(path)) problems.push(`missing file ${path}`);
  if (manifest.files.length !== manifest.fileCount) problems.push('manifest.files length != fileCount');

  // Packaging contract checks (independent of the manifest hashes above).
  const fileSet = new Set(actual.files.map((file) => file.path));
  for (const file of ['index.html','live.js','_worker.js']) {
    if (!fileSet.has(file)) problems.push('package missing ' + file);
  }
  const live = policy.get('live.js');
  const worker = policy.get('_worker.js');
  const isTransaction = manifest.kind.startsWith('transactions-');
  if (isTransaction) {
    if (!fileSet.has('wallet.js')) problems.push('transaction package is missing wallet.js');
    if (!live.includes('/api/wallet/signing-review') || !live.includes('/api/auth/ton-proof/verify')) problems.push('transaction live.js lacks the wallet/signing client');
    if (manifest.kind === 'transactions-web' && !fileSet.has('tonconnect-manifest.json')) problems.push('web transaction package lacks tonconnect-manifest.json');
    if (fileSet.has('tonconnect-manifest.json')) {
      // Web must use the apex origin; the Telegram Mini package keeps app.a9.lat.
      let tcUrl = null;
      try { tcUrl = JSON.parse(policy.get('tonconnect-manifest.json')).url; } catch { problems.push('tonconnect-manifest.json is not valid JSON'); }
      const expectedUrl = manifest.kind === 'transactions-web' ? 'https://a9.lat' : 'https://app.a9.lat';
      if (tcUrl !== expectedUrl) problems.push(`tonconnect manifest url ${String(tcUrl)} != ${expectedUrl}`);
    }
    if (manifest.kind === 'transactions-mini' && /a9\.direct\.v1|direct-intent|directCheck=/.test(live+actionModules.map(name=>policy.get(name)).join('')))
      problems.push('mini package contains Web checkout');
    // The builder emits these two JSON literals. Check the declarations
    // themselves. A comment mentioning a route or directive proves nothing.
    const paths = worker.match(/^const PUBLIC = new Set\((\[.*\])\);$/m);
    const csp = worker.match(/^const CSP = (".*");$/m);
    let servesWallet = false, frames = [];
    try {
      servesWallet = JSON.parse(paths?.[1]).includes('/wallet.js');
      frames = JSON.parse(csp?.[1]).split(';').map(part=>part.trim()).filter(part=>/^frame-ancestors\b/i.test(part));
    } catch { /* Reject missing or malformed declarations below. */ }
    const expected = manifest.kind === 'transactions-web'
      ? "frame-ancestors 'none'" : 'frame-ancestors https://web.telegram.org https://*.telegram.org';
    if (frames.length !== 1 || frames[0] !== expected) problems.push('incorrect frame-ancestors policy for ' + manifest.surface);
    // Earlier releases used inline views. Inspect actual asset declarations
    // rather than path literals in the handler's stale-version guard.
    const declared=worker.match(/^const VERSIONS = (.+);$/m)?.[1];
    for (const [art,feature] of [['poster-art.js','poster'],...actionModules.map(name=>[name,name.split('-')[0]])]) {
      if (!fileSet.has(art) && !live.includes(art) && !paths?.[1].includes('/'+art) && !declared?.includes('/'+art)) continue;
      if (feature!=='poster' && manifest.kind!=='transactions-mini') problems.push(feature+' module outside Mini');
      const version=actual.files.find(file=>file.path===art)?.sha256.slice(0,16);
      let bound=false;
      try {
        const versions=JSON.parse(declared);
        bound=version && versions['/'+art]===version && JSON.parse(paths?.[1]).includes('/'+art) &&
          live.split('"./'+art+'?v='+version+'"').length===3;
      } catch { /* Reject missing or malformed bindings. */ }
      if (!bound) problems.push('transaction '+feature+' module is missing or unbound');
    }
    if (!servesWallet) problems.push('transaction worker does not serve wallet.js');
  } else {
    if (fileSet.has('wallet.js')) problems.push('read-only package must not contain wallet.js');
    if (live.includes('/api/wallet/signing-review') || live.includes('sendTransaction')) problems.push('read-only live.js contains the signing client');
  }
  return { ok: problems.length === 0, problems, actual };
}
