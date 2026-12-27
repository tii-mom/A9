// Separate build graph. The public release never imports an SDK, a transaction
// builder or the private client. No command in this file publishes or deploys.
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {collectAssets,compactStyle,releaseWorker,versionAssets,writeTree} from './release.mjs';
import { writeReleaseManifest } from './release-manifest.mjs';
const root = fileURLToPath(new URL('.',import.meta.url));
const deps = resolve(root,'../../.github/ci-tools/node_modules');
const {build} = createRequire(import.meta.url)(deps+'/esbuild');

// @tonconnect/ui 6.2.1 can expand 'back' to the entire launch URL. Its SDK
// 5.1.2 also caches the raw Telegram fragment outside the connector's storage.
// Apply narrow, version-checked substitutions only in the wallet bundle.
function privateWalletLinks(b) {
  let ui = false, sdk = false;
  b.onLoad({filter:/\/@tonconnect\/ui\/lib\/index\.mjs$/},async ({path})=>{
    const source = await readFile(path,'utf8');
    const fallback = 'options.returnStrategy = location.href;';
    // The SDK injects data: fonts and an inline event attribute. Keep the
    // existing self-only policy and Safari tap feedback without either.
    const fonts = '  injectFontFaces();';
    const touch = 'document.body.setAttribute("ontouchstart", "");';
    if ([fonts,touch].some(snippet=>source.split(snippet).length !== 2)) throw Error('Review TonConnect CSP compatibility');
    const contents = source.replaceAll(fallback,"options.returnStrategy = 'none';")
      .replace(fonts,'')
      .replace(touch,'document.body.addEventListener("touchstart",()=>{},{passive:true});');
    if (source.split(fallback).length-1 !== 9 || contents.includes('location.href')) throw Error('Review TonConnect return URLs');
    ui = true;
    return {contents,loader:'js'};
  });
  b.onLoad({filter:/\/@tonconnect\/sdk\/lib\/esm\/index\.mjs$/},async ({path})=>{
    const source = await readFile(path,'utf8');
    // Keep live Telegram detection and its in-memory cache. Do not read or
    // persist the SDK's legacy session copy, or touch Telegram-owned keys.
    const read = 'sessionStorageGet(LAUNCH_PARAMS_STORAGE_KEY)';
    const write = '.setItem(LAUNCH_PARAMS_STORAGE_KEY, JSON.stringify(initParams))';
    if (source.split(read).length !== 2 || source.split(write).length !== 2 ||
        source.split('LAUNCH_PARAMS_STORAGE_KEY').length !== 4) throw Error('Review TonConnect launch storage');
    const contents = source.replace(read,'null').replace(write,'.removeItem(LAUNCH_PARAMS_STORAGE_KEY)');
    sdk = true;
    return {contents,loader:'js'};
  });
  b.onEnd(()=>{ if (!ui || !sdk) throw Error('Missing TonConnect privacy checks'); });
}
async function compile(surface,entry,direct=false) {
  const result = await build({absWorkingDir:root,entryPoints:[entry],nodePaths:[deps],write:false,bundle:true,
    format:'esm',platform:'browser',minify:true,metafile:true,charset:'utf8',target:'es2022',
    // TonConnect's debug logs can contain proof links and bridge events.
    // Remove console calls only in the opt-in Web wallet asset. Keep eval and
    // all SDK navigation semantics unchanged, including the Mini build.
    ...(surface==='web' && direct && entry==='transactions/wallet.js' ? {drop:['console']} : {}),
    define:{__A9_NETWORK__:'"mainnet"',__A9_SURFACE__:JSON.stringify(surface),__A9_DIRECT_CHECKOUT_V1__:String(surface==='web' && direct)},
    plugins:[{name:'candidate-only',setup(b){
      if (entry === 'transactions/wallet.js') privateWalletLinks(b);
      b.onResolve({filter:/^\.\/experience\.js$/},()=>({path:resolve(root,'transactions', surface === 'mini' || !direct ? 'experience-mini.js' : 'experience.js')}));
      b.onResolve({filter:/^\.\/wallet\.js$/},args=>[
        resolve(root,'transactions/experience.js'),resolve(root,'transactions/experience-mini.js')
      ].includes(args.importer) ? {path:'./wallet.js',external:true} : undefined);
      if (surface === 'mini' || !direct) {
        b.onResolve({filter:/^\.\/(client|notices)\.js$/},args=>({
          path:resolve(root,'transactions',args.path.slice(2).replace('.js','-mini.js'))
        }));
      }
    }}]});
  for(const [path,input] of Object.entries(result.metafile.inputs)) {
    if(/demo-|test-env|mock-|fixture/.test(path) || input.imports.some(i=>i.external && !['./wallet.js','<runtime>'].includes(i.path))) throw Error('Review candidate dependency '+path);
  }
  if(result.warnings.length || result.outputFiles.length!==1) throw Error('Review bundle');
  return result.outputFiles[0].text;
}
export async function transactions({surface,out,direct=false}) {
  const network='mainnet';
  const files=await collectAssets({network,surface,out});
  const compiled=await compile(surface,'js/live.js',direct);
  if (!compiled.includes('/api/wallet/signing-review') || !compiled.includes('/api/auth/ton-proof/verify')) throw Error('Missing client');
  files.set('live.js',compiled);
  files.set('wallet.js',await compile(surface,'transactions/wallet.js',direct));
  // Only local visual layers. No extra public paths, imports or CSP sources.
  const web = surface==='web';
  const styles = ['quest-mini.css','mini-pages.css',
    'transactions/style.css','transactions/dashboard.css','transactions/flagship.css','transactions/motion.css'];
  const css = await Promise.all(styles.map(async path=>{
    const text = await readFile(resolve(root,path),'utf8');
    // Web shares the phone controls, not Mini's short desktop header and grid rules.
    return web && path==='mini-pages.css' ? `@media(max-width:760px){${text}}` : text;
  }));
  files.set('live.css',files.get('live.css')+await compactStyle(css.join('\n')));
  if (web) {
    const manifest=JSON.parse(await readFile(resolve(root,'../protocol/tonconnect-manifest.json'),'utf8'));
    const url='https://a9.lat';
    files.set('tonconnect-manifest.json',JSON.stringify({...manifest,url,termsOfUseUrl:url+'/terms.html',privacyPolicyUrl:url+'/privacy.html'}));
  }
  const connect="connect-src 'self' https://api.a9.lat https://config.ton.org https://raw.githubusercontent.com https://bridge.tonapi.io https://bridge.ton.space https://bridge.tonkeeper.com";
  const policy = s=>s.replace("connect-src 'self'",connect).replace("img-src 'self' data:", "img-src 'self' data: https:");
  // Render the transaction shell before the first module, using the same geometry as the live view.
  const {questFrame}=await import('./transactions/dashboard.js');
  const recoveryFrame = web && direct ? '<p id="direct-recovery" class="direct-recovery" role="status">正在恢复购买进度 · Restoring purchase progress</p>' : '';
  files.set('index.html',policy(files.get('index.html')).replace('<head>', '<head><style>html{background:#03090c}</style>')
    .replace(/<main id="app"[^>]*>.*?<\/main>/,'<main id="app" tabindex="-1">'+questFrame(zh=>zh)+recoveryFrame+'</main>'));

  const versions = versionAssets(files);
  const worker=policy(releaseWorker(network,surface,versions))
    .replace('const PUBLIC = new Set([','const PUBLIC = new Set(["/wallet.js",'+(web?'"/tonconnect-manifest.json",':''))
    .replace("object-src 'none'", "object-src 'none'; frame-ancestors "+(web?"'none'":"https://web.telegram.org https://*.telegram.org"));
  if(!worker.includes('"/wallet.js"') || !worker.includes('frame-ancestors') || !worker.includes(connect)) throw Error('Review Pages policy');
  files.set('_worker.js',worker);
  const result = await writeTree(files,out,network,surface);
  // D-02: deterministic per-package version/hash manifest next to (not inside) the tree.
  const { manifest, manifestPath } = await writeReleaseManifest({ dir: resolve(out), kind: `transactions-${surface}`, network, surface });
  return { ...result, version: manifest.version, treeSha256: manifest.treeSha256, manifest: manifestPath };
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {values}=parseArgs({options:{surface:{type:'string'},out:{type:'string'},direct:{type:'boolean',default:false}}});
  console.log(await transactions(values));
}
