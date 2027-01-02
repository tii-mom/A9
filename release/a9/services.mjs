// Offline build. Run from a checkout with the pinned .github/ci-tools dependencies.
// node release/a9/services.mjs output/services [--runner-context] [--check-baseline]
// --runner-context requires a fresh runner/containers/build.mjs --production --prepare
// output, built with the verified Acton 1.1.0 library and a local ACTON_ARCHIVE.
// This never starts a container, contacts a service, or reads a deployment config.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const baseline = {
  api: '654f9593ec39787394461adc1e6ecbf09ed6dcf8f7323942980d72c29445bb4b',
  runner: '233c17341f72b4fa4e44f5a7bba0b2573756b39f529fa34ddc4d87509d0f19a0',
  context: 'ddc38d079020f02af3029c6ab445e8582dda7a02393a5c454a94e67efe2b6b3b',
};
const entries = [
  ['api', 'backend/src/production-entry.mjs', ['FundingAlert', 'T9Authority', 'default']],
  ['runner', 'runner/containers/worker.production.mjs', ['Ledger', 'Mainnet', 'Runner', 'default']],
];
const sha256 = bytes => hash('sha256', bytes);

export async function serviceFiles(root, {runnerContext = false, checkBaseline = false} = {}) {
  const {build, version} = createRequire(join(root, '.github/ci-tools/package.json'))('esbuild');
  assert.equal(version, '0.28.2', 'Install the frozen CI tools first');
  const files = new Map();
  const digests = {};
  for (const [name, entry, exports] of entries) {
    const {outputFiles, metafile} = await build({
      absWorkingDir: root, entryPoints: [entry], platform: 'neutral', format: 'esm',
      target: 'es2022', bundle: true, external: ['cloudflare:workers', 'node:*'],
      write: false, metafile: true, ...(name === 'api' ? {mainFields: ['module','main']} : {}),
    });
    assert.equal(outputFiles.length, 1);
    const output = Object.values(metafile.outputs)[0];
    for (const key of exports) assert(output.exports.includes(key), 'Missing export ' + key);
    // The release build ran one level above A9. Reproduce only esbuild's file
    // labels so checkout directory names cannot affect the emitted bytes.
    const inputs = new Set(Object.keys(metafile.inputs));
    const contents = outputFiles[0].text.replace(/^\/\/ (.+)$/gm,
      (line, source) => inputs.has(source) ? '// A9/' + source : line);
    assert(contents.includes('S53-v1'), 'Missing business version');
    files.set('A9-' + name + '/worker.mjs', Buffer.from(contents));
    digests[name] = sha256(contents);
  }

  if (runnerContext) {
    // Validate the complete unmodified context against the source allowlist first.
    execFileSync('python3', ['-I', '-B', 'runner/containers/tests/image-safety.py', '--production', '--context-only'],
      {cwd: root, env: {PATH: process.env.PATH}});
    const src = join(root, 'runner/containers/.context-production');
    const profile = 'app/runner/containers/production.mjs';
    const names = readdirSync(src, {recursive: true}).sort();
    assert(names.includes(profile));
    let manifest = '';
    for (const name of names) {
      const path = join(src, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) continue;
      assert(stat.isFile() && realpathSync(path) === path);
      let bytes = readFileSync(path);
      if (name === profile) {
        // Apply only to the packaged image, never to the Runner Worker itself.
        const token = "A9_PROTOCOL_VERSION: 'v17.5'";
        const text = bytes.toString('utf8');
        assert.equal(text.split(token).length, 2);
        assert(!/A9_CHEST_REWARD_VERSION|A9_BUSINESS_VERSION/.test(text));
        bytes = Buffer.from(text.replace(token, token +
          ", A9_CHEST_REWARD_VERSION: 'blind-box-v3', A9_BUSINESS_VERSION: 'S53-v1'"));
      }
      files.set('A9-runner/.context-production/' + name, bytes);
      manifest += sha256(bytes) + '  ' + name + '\n';
    }
    digests.context = sha256(manifest);
  }
  if (checkBaseline) {
    for (const [key, value] of Object.entries(digests)) assert.equal(value, baseline[key], key + ' differs from baseline');
  }
  return {files, digests};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, '../..');
  const [out, ...flags] = process.argv.slice(2);
  assert(/^output\/[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(out) &&
    flags.every(flag => ['--runner-context', '--check-baseline'].includes(flag)),
    'Usage: node release/a9/services.mjs output/services [--runner-context] [--check-baseline]');
  const {files, digests} = await serviceFiles(root, {
    runnerContext: flags.includes('--runner-context'), checkBaseline: flags.includes('--check-baseline'),
  });
  const target = join(root, out);
  let dir = root;
  for (const part of out.split('/')) {
    dir = join(dir, part);
    if (dir === target || !existsSync(dir)) mkdirSync(dir);
    assert(lstatSync(dir).isDirectory() && realpathSync(dir) === dir);
  }
  for (const [name, bytes] of files) {
    const path = join(target, name);
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, bytes, {flag: 'wx'});
  }
  console.log(JSON.stringify({out, files: files.size, sha256: digests}, null, 2));
}
