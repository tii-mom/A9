// Optional offline generator. No image codec enters the application bundle.
import {windows} from '../../box-film/plate.js';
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

const expected={
  'rare-2x.webp':'1319293512865e5e6272819760dd268b26331404fa777f90a9a8a8a070bd07b1',
  'rare-2x.avif':'34571927ea23e5cdabdda565d35fd69a4869f12e998aaba7a0ad7722ec64539d',
  'rare-3x.webp':'8977761419b4e8e84d7ffe2dddf00eec23b7c098c4a4229ce2ebd85f103bf347',
  'rare-3x.avif':'58a1fb796a7d5d597c51096cb1c9705c4eab0c3b0706f26cfd143876f0b019de',
};
const outputs = new Map();
for (const dpr of [2,3]) {
  // Bake the exact print windows at the largest list size. T4 and T5
  // have different source widths. No extra fractional crop at display time.
  const width=72*dpr, height=100*dpr, raw={width:width*2,height,channels:3};
  const pixels=Buffer.alloc(raw.width*height*3);
  for (const [i,[left,top,w,h]] of windows.slice(4).entries()) {
    const card=await sharp(atlas,{ignoreIcc:true})
      .extract({left,top,width:w,height:h})
      .resize(width,height,{fit:'fill',kernel:'lanczos3',fastShrinkOnLoad:false})
      .raw().toBuffer();
    for(let y=0;y<height;y++)
      card.copy(pixels,3*width*(2*y+i),3*width*y,3*width*(y+1));
  }
  // Keep the ICC bytes of the input. Replace the entire image with the
  // resampled RGB pair before either encoding. Never transcode a preview.
  const sheet=sharp(atlas,{ignoreIcc:true}).resize(raw.width,height,{fit:'fill',kernel:'nearest'})
    .composite([{input:pixels,raw,blend:'source'}]).removeAlpha().keepIccProfile();
  for(const fmt of ['webp','avif']){
    const name='rare-'+dpr+'x.'+fmt;
    const encoded=verify ? await readFile(join(foil,name)) : await (fmt==='webp'
      ? sheet.clone().webp({lossless:true,effort:5})
      : sheet.clone().avif({quality:98,effort:7,chromaSubsampling:'4:4:4'})).toBuffer();
    assert.equal(digest(encoded),expected[name],name+' bytes');
    const decoded=sharp(encoded,{ignoreIcc:true});
    const meta=await decoded.metadata();
    assert.deepEqual([meta.format,meta.width,meta.height,meta.channels,meta.pages??1],
      [fmt==='webp'?'webp':'heif',raw.width,height,3,1]);
    assert.deepEqual(meta.icc,source.icc,name+' ICC');
    const rgb=await decoded.raw().toBuffer();
    if (fmt==='webp') assert.ok(rgb.equals(pixels),name+' RGB');
    else {
      assert.equal(meta.compression,'av1');
      const mse=rgb.reduce((sum,v,i)=>sum+(v-pixels[i])**2,0)/pixels.length;
      assert.ok(mse<2,name+' RGB error budget');
    }
    outputs.set(name,encoded);
    console.log(name,raw.width+'x'+height,encoded.length,digest(encoded));
  }
}
if (!verify) {
  const output = resolve(option);
  await mkdir(output);
  for (const [name, bytes] of outputs) await writeFile(join(output, name), bytes, {flag:'wx'});
}
