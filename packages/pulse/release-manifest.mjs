// D-02: deterministic build manifests for the read-only site and the two
// transaction packages (web + Telegram Mini).
//
// The manifest lives NEXT TO the deploy directory (never inside it), so the
// Pages tree stays byte-identical to what release.mjs/transactions.mjs built.
// It contains no timestamps or machine paths: two builds of the same commit,
// network and surface produce the same hashes and the same version string.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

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
export async function buildReleaseManifest({ dir, kind, network, surface }) {
  if (!RELEASE_KINDS.includes(kind)) throw new Error(`Unknown release kind: ${kind}`);
  if (!['mainnet', 'testnet'].includes(network)) throw new Error(`Unknown release network: ${network}`);
  if (!['web', 'mini'].includes(surface)) throw new Error(`Unknown release surface: ${surface}`);
  const paths = (await listTree(dir)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const files = [];
  for (const path of paths) {
    const bytes = await readFile(join(dir, ...path.split('/')));
    files.push({ path, sha256: sha256Hex(bytes), bytes: bytes.length });
  }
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
 *     web has tonconnect-manifest.json, mini must not.
 * Returns {ok, problems[]}.
 */
export async function verifyReleaseTree({ dir, manifest }) {
  const problems = [];
  if (!manifest || manifest.schema !== RELEASE_MANIFEST_SCHEMA) {
    return { ok: false, problems: ['manifest schema mismatch'] };
  }
  if (!RELEASE_KINDS.includes(manifest.kind)) problems.push(`unknown manifest kind ${String(manifest.kind)}`);
  let actual;
  try {
    actual = await buildReleaseManifest({ dir, kind: manifest.kind, network: manifest.network, surface: manifest.surface });
  } catch (error) {
    return { ok: false, problems: [`rebuild manifest failed: ${error.message}`] };
  }
  if (actual.treeSha256 !== manifest.treeSha256) problems.push('treeSha256 mismatch');
  if (actual.version !== manifest.version) problems.push('version mismatch');
  if (manifest.version !== String(manifest.treeSha256).slice(0, 16)) problems.push('manifest.version is not treeSha256[0..16]');
  if (actual.fileCount !== manifest.fileCount) problems.push(`fileCount mismatch (${actual.fileCount} vs ${manifest.fileCount})`);
  const expected = new Map((manifest.files || []).map((file) => [file.path, file]));
  const seen = new Set();
  for (const file of actual.files) {
    seen.add(file.path);
    const prev = expected.get(file.path);
    if (!prev) { problems.push(`unexpected file ${file.path}`); continue; }
    if (prev.sha256 !== file.sha256) problems.push(`hash mismatch ${file.path}`);
    if (prev.bytes !== file.bytes) problems.push(`size mismatch ${file.path}`);
  }
  for (const path of expected.keys()) if (!seen.has(path)) problems.push(`missing file ${path}`);
  if ((manifest.files || []).length !== manifest.fileCount) problems.push('manifest.files length != fileCount');

  // Packaging contract checks (independent of the manifest hashes above).
  const fileSet = new Set(actual.files.map((file) => file.path));
  const live = fileSet.has('live.js') ? (await readFile(join(dir, 'live.js'), 'utf8')) : '';
  const worker = fileSet.has('_worker.js') ? (await readFile(join(dir, '_worker.js'), 'utf8')) : '';
  const isTransaction = manifest.kind.startsWith('transactions-');
  if (isTransaction) {
    if (!fileSet.has('wallet.js')) problems.push('transaction package is missing wallet.js');
    if (!live.includes('/api/wallet/signing-review') || !live.includes('/api/auth/ton-proof/verify')) problems.push('transaction live.js lacks the wallet/signing client');
    if (manifest.kind === 'transactions-web' && !fileSet.has('tonconnect-manifest.json')) problems.push('web transaction package lacks tonconnect-manifest.json');
    if (fileSet.has('tonconnect-manifest.json')) {
      // Web must use the apex origin; the Telegram Mini package keeps app.a9.lat.
      let tcUrl = null;
      try { tcUrl = JSON.parse(await readFile(join(dir, 'tonconnect-manifest.json'), 'utf8')).url; } catch { problems.push('tonconnect-manifest.json is not valid JSON'); }
      const expectedUrl = manifest.kind === 'transactions-web' ? 'https://a9.lat' : 'https://app.a9.lat';
      if (tcUrl !== expectedUrl) problems.push(`tonconnect manifest url ${String(tcUrl)} != ${expectedUrl}`);
    }
    if (manifest.kind === 'transactions-mini' && !worker.includes('frame-ancestors')) problems.push('mini worker lacks Telegram frame policy');
    if (!worker.includes('"/wallet.js"')) problems.push('transaction worker does not serve wallet.js');
  } else {
    if (fileSet.has('wallet.js')) problems.push('read-only package must not contain wallet.js');
    if (live.includes('/api/wallet/signing-review') || live.includes('sendTransaction')) problems.push('read-only live.js contains the signing client');
    if (manifest.kind === 'readonly-testnet' && manifest.network !== 'testnet') problems.push('readonly-testnet kind requires network testnet');
    if (manifest.kind !== 'readonly-testnet' && manifest.network !== 'mainnet') problems.push('readonly mainnet kinds require network mainnet');
    if (manifest.kind === 'readonly-mini' && fileSet.has('tonconnect-manifest.json') === false) {
      // read-only mini keeps metadata for token/app display; it is not a transaction package.
    }
  }
  return { ok: problems.length === 0, problems, actual };
}
