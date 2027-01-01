// Optional offline generator. No image codec enters the application bundle.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const [option, ...extra] = process.argv.slice(2);
const verify = option === '--verify';
if (!option || extra.length || (!verify && option.startsWith('-'))) {
  throw Error('Usage: node compact.mjs --verify | <new-output-directory>');
}

// Resolve sharp from its locked owner in the existing CI tools installation.
const ci = createRequire(new URL('../../../../.github/ci-tools/package.json', import.meta.url));
const sharp = createRequire(ci.resolve('miniflare'))('sharp');
const foil = fileURLToPath(new URL('../../foil/', import.meta.url));
const atlas = await readFile(join(foil, 'rare.webp'));
const digest = data => createHash('sha256').update(data).digest('hex');
assert.equal(digest(atlas), 'a8ea35d4831a4f3fc7dff8e90421e65d721d3ad7daa7d65643ed0b338f2051d6');
const source = await sharp(atlas).metadata();
assert.ok(source.icc?.length && source.width === 1122 && source.height === 1402 && !source.hasAlpha);

const sheets = [
  ['rare-2x.webp', 312, 390, 'a7ff463b0dd8b41c7db084c754ec94673483452b449ff66e19a9ac8a7d61d981'],
  ['rare-3x.webp', 468, 585, '64d23ba2f19876fd102067188eb6124526b8d0c254b0d5d0346acfa74429c08b'],
];
const outputs = new Map();
for (const [name, width, height, hash] of sheets) {
  // Resample directly from the full print. Do not make 2x from the 3x sheet.
  // Both axes cover the complete atlas, including the original corner margins.
  const scaled = sharp(atlas, {ignoreIcc:true}).resize(width, height, {
    fit:'fill', kernel:'lanczos3', fastShrinkOnLoad:false
  });
  const encoded = verify ? await readFile(join(foil, name)) :
    await scaled.clone().keepIccProfile().webp({lossless:true, effort:5}).toBuffer();
  assert.equal(digest(encoded), hash, name+' byte mismatch');
  const decoded = sharp(encoded, {ignoreIcc:true});
  const meta = await decoded.metadata();
  assert.deepEqual([meta.format, meta.width, meta.height, meta.channels, meta.pages ?? 1],
    ['webp', width, height, 3, 1]);
  assert.deepEqual(meta.icc, source.icc, name+' ICC profile');
  const reference = await scaled.raw().toBuffer();
  assert.ok((await decoded.raw().toBuffer()).equals(reference), name+' RGB samples');
  outputs.set(name, encoded);
  console.log(name, width+'x'+height, encoded.length, hash);
}
if (!verify) {
  const output = resolve(option);
  await mkdir(output);
  for (const [name, bytes] of outputs) await writeFile(join(output, name), bytes, {flag:'wx'});
}
