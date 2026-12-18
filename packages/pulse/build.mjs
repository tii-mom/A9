// Use the repository's pinned esbuild. Only this directory's browser code is bundled.
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
const {build} = createRequire(import.meta.url)('../../.github/ci-tools/node_modules/esbuild');
const root = fileURLToPath(new URL('.',import.meta.url));
export const buildDemo=(write=false)=>build({
  absWorkingDir:root, entryPoints:['js/boot.js','js/main.js','js/market.js'],
  loader:{'.css':'text'}, outdir:'bundle', chunkNames:'shared-[name]', bundle:true, splitting:true, write,
  format:'esm', target:'es2022', charset:'utf8', minify:true, logLevel:'warning'
});
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const verify=process.argv.includes('--check');
  const output=await buildDemo(!verify);
  if(verify) for(const file of output.outputFiles) {
    const saved=await readFile(file.path);
    if(!saved.equals(file.contents)) throw Error('Stale preview bundle. Run node build.mjs');
  }
}
