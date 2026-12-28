// Separate build graph. The public release never imports an SDK, a transaction
// builder or the private client. No command in this file publishes or deploys.
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,readFile,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {commonAssetsFor,collectAssets,compactStyle,workerParts,versionAssets,writeTree} from './release.mjs';
import { writeReleaseManifest } from './release-manifest.mjs';
const root = fileURLToPath(new URL('.',import.meta.url));
const deps = resolve(root,'../../.github/ci-tools/node_modules');
const {build,transform} = createRequire(import.meta.url)(deps+'/esbuild');
const digest = code => createHash('sha256').update(code).digest('hex');

// Only the invite poster imports this library in transaction builds. It paints
// the matrix itself. Omit the unused HTML, SVG, GIF, ASCII and canvas exporters
// so esbuild can remove their private encoders. Keep the full MIT notice.
export function posterMatrix(source) {
  if (digest(source) !== '144e7024c3e2436baa64d2a14fd1c909b217d8dbbdddc6c6535c6875e3621eb2')
    throw Error('Review poster QR library');
  const start = source.indexOf('  _this.createTableTag =');
  // Keep the same synchronous poster API. Build the lookup tables once,
  // when the first poster needs them. The poster uses the default byte codec.
  return source.slice(0,start).replace('export const qrcode =', `
    let encoder;
    export default function qr(type,level) { return (encoder ??= init())(type,level); }
    function init() {
    const qrcode =`) +
    source.slice(source.indexOf('  return _this;',start),source.indexOf('// qrcode.createStringToBytes')) +
    source.slice(source.indexOf('const QRMode ='),source.indexOf('// GIF Support etc.')) +
    'return qrcode;\n}';
}


// The pinned UI draws its own SVG from the private QR matrix. Keep its
// encoder, byte codecs, every input mode and renderSquircleQr unchanged.
// Omit only the unused output adapters and their GIF stream helpers.
export function walletMatrix(source) {
  if (digest(source) !== 'dd626aa848e89ca9270bb213e52bb8cec69f47124d5539b59a1ca75b25731485')
    throw Error('Review TonConnect UI source');
  const start = source.indexOf('        _this.createTableTag =');
  const end = source.indexOf('        return _this;', start);
  const streams = source.indexOf('      var byteArrayOutputStream =');
  const decode = source.indexOf('      var base64DecodeInputStream =');
  const gif = source.indexOf('      var gifImage =');
  const result = source.indexOf('      return qrcode3;');
  return source.slice(0,start) + source.slice(end,streams) +
    source.slice(decode,gif) + source.slice(result);
}

// In the pinned UI a different currentTarget getter closes over each
// delegated event. V8 can retain its descriptor after the modal is gone.
// Preserve Solid's changing getter for as long as its event is reachable.
function weakWalletTargets(source) {
  const handler = 'function eventHandler(e2) {';
  const getter = `Object.defineProperty(e2, "currentTarget", {
    configurable: true,
    get() {
      return node || document;
    }
  });`;
  if ([handler,getter].some(snippet=>source.split(snippet).length !== 2)) throw Error('Review TonConnect event delegation');
  return source.replace(handler,`const currentTargets = new WeakMap();
    function currentTarget() { return currentTargets.get(this)(); }
    ${handler}`).replace(getter,`currentTargets.set(e2,()=>node || document);
    Object.defineProperty(e2, "currentTarget", {configurable:true,get:currentTarget});`);
}

// A9 owns the account button. Never mount a second account menu or ship
// its notification widgets and floating-position dependency. The pinned
// provider does not supply a buttonRootId. Fail closed if that changes.
function withoutAccountButton(source) {
  const styles = source.indexOf('const AccountButtonDropdownStyled = styled.div');
  const modal = source.indexOf('const StyledModal = styled(Modal)', styles);
  const app = source.indexOf('const App = (props) => {');
  const button = source.indexOf('createComponent(Show, {', app);
  const modals = source.indexOf('createComponent(Dynamic, {', button);
  const check = 'this.checkButtonRootExist(options.buttonRootId);';
  if (!(styles > 0 && modal > styles && app > modal && button > app && modals > button)
      || !source.slice(button,modals).includes('createComponent(AccountButton, {})') || !source.includes(check))
    throw Error('Review TonConnect account UI');
  return (source.slice(0,styles) + source.slice(modal,button) + source.slice(modals))
    .replace(check,'if (options.buttonRootId != null) throw Error("Unexpected TonConnect account UI");');
}

// Both TonConnect constructors use analytics.mode = off. Omit only the
// unreachable telemetry client. Keep the SDK's browser events intact.
function withoutAnalytics(source) {
  const manager = source.indexOf('class AnalyticsManager {');
  const dispatcher = source.indexOf('class BrowserEventDispatcher {',manager);
  const start = source.indexOf('const analytics = new AnalyticsManager({',dispatcher);
  const end = source.indexOf('    }\n    createProvider(wallet) {',start);
  if (!(manager > 0 && dispatcher > manager && start > dispatcher && end > start)
      || !source.slice(dispatcher,start).includes("if (mode === 'off')"))
    throw Error('Review TonConnect analytics');
  return source.slice(0,manager) + source.slice(dispatcher,start) +
    'throw Error("Unexpected TonConnect analytics mode");\n' + source.slice(end);
}

// @tonconnect/ui 6.2.1 can expand 'back' to the entire launch URL. Its SDK
// 5.1.2 also caches the raw Telegram fragment outside the connector's storage.
// Apply narrow, version-checked substitutions only in the wallet bundle.
function privateWalletLinks(b) {
  let ui = false, sdk = false;
  b.onLoad({filter:/\/@tonconnect\/ui\/lib\/index\.mjs$/},async ({path})=>{
    const source = withoutAccountButton(weakWalletTargets(walletMatrix(await readFile(path,'utf8'))));
    const fallback = 'options.returnStrategy = location.href;';
    // The SDK injects data: fonts and an inline event attribute. Keep the
    // existing self-only policy and Safari tap feedback without either.
    const fonts = '  injectFontFaces();';
    const touch = 'document.body.setAttribute("ontouchstart", "");';
    // The picker loads each visible icon itself. Avoid creating a second
    // Image for every entry, including wallets the user never sees.
    const icons = 'this.walletsList.then((list) => preloadImages(uniq(list.map((item) => item.imageUrl))));';
    // In the pinned connectWallet(), closeModal() cannot stop a pending
    // directory fetch from opening a new modal. Check this attempt once,
    // before it can start either the embedded or external flow.
    const lookup = 'const walletsList = yield this.getWallets();';
    if ([fonts,touch,icons,lookup].some(snippet=>source.split(snippet).length !== 2)) throw Error('Review TonConnect UI resources');
    const contents = source.replaceAll(fallback,"options.returnStrategy = 'none';")
      .replace(fonts,'').replace(icons,'')
      .replace(lookup,lookup+' if (options?.signal?.aborted) throw new Error("Wallet connection cancelled");')
      .replace(touch,'document.body.addEventListener("touchstart",()=>{},{passive:true});');
    if (source.split(fallback).length-1 !== 9 || contents.includes('location.href')) throw Error('Review TonConnect return URLs');
    ui = true;
    return {contents,loader:'js'};
  });
  b.onLoad({filter:/\/@tonconnect\/sdk\/lib\/esm\/index\.mjs$/},async ({path})=>{
    const source = await readFile(path,'utf8');
    if (digest(source) !== '604a28c72929b87363911a82add33268cbd2a22ba12ea83eed23c798fa6d961d')
      throw Error('Review TonConnect SDK source');
    // Keep live Telegram detection and its in-memory cache. Do not read or
    // persist the SDK's legacy session copy, or touch Telegram-owned keys.
    const read = 'sessionStorageGet(LAUNCH_PARAMS_STORAGE_KEY)';
    const write = '.setItem(LAUNCH_PARAMS_STORAGE_KEY, JSON.stringify(initParams))';
    if (source.split(read).length !== 2 || source.split(write).length !== 2 ||
        source.split('LAUNCH_PARAMS_STORAGE_KEY').length !== 4) throw Error('Review TonConnect launch storage');
    const contents = withoutAnalytics(source).replace(read,'null').replace(write,'.removeItem(LAUNCH_PARAMS_STORAGE_KEY)');
    sdk = true;
    return {contents,loader:'js'};
  });
  b.onEnd(()=>{ if (!ui || !sdk) throw Error('Missing TonConnect privacy checks'); });
}
// The four plain GLSL literals in TonConnect UI 6.2.1 contain indentation
// and ordinary line comments. Keep every line, directive, JS byte outside
// these literals and all licenses. Review new SDK or compiler output first.
function compactWalletShaders(code) {
  const glsl = /`(#version 300 es\n[^`]+)`/g;
  const sources = [...code.matchAll(glsl)].map(match=>match[1]);
  if (digest(JSON.stringify(sources)) !== '831fa5d4a65a958c4db34f5d643db3ee07e8297e9839f6e3e823a268b451b852')
    throw Error('Review TonConnect shader literals');
  return code.replace(glsl, literal=>literal.replace(/^ +/gm,'').replace(/ *\/\/.*$/gm,''));
}

async function compile(surface,entry,direct=false) {
  const result = await build({absWorkingDir:root,entryPoints:[entry],nodePaths:[deps],write:false,bundle:true,
    format:'esm',platform:'browser',minify:true,metafile:true,charset:'utf8',target:'es2022',
    // TonConnect's debug logs can contain proof links and bridge events.
    // Each live client supplies its fixed surface. Share one SDK payload
    // across builds while keeping the origin and platform checks at use time.
    ...(entry==='transactions/wallet.js' ? {drop:['console']} : {}),
    define:{__A9_TRANSACTION_UI__:'true',
      __A9_NETWORK__:'"mainnet"',__A9_SURFACE__:JSON.stringify(surface),__A9_DIRECT_CHECKOUT_V1__:String(surface==='web' && direct)},
    plugins:[{name:'candidate-only',setup(b){
      if (entry === 'transactions/wallet.js') privateWalletLinks(b);
      if (entry === 'js/live.js') b.onLoad({filter:/\/js\/vendor\/qrcode\.mjs$/},async ({path})=>({
        contents:posterMatrix(await readFile(path,'utf8')),loader:'js'
      }));
      b.onResolve({filter:/^\.\/experience\.js$/},()=>({path:resolve(root,'transactions/experience.js')}));
      b.onResolve({filter:/^\.\/wallet\.js$/},args=>
        args.importer===resolve(root,'transactions/experience.js') ? {path:'./wallet.js',external:true} : undefined);
      if (surface === 'mini' || !direct) {
        b.onResolve({filter:/^\.\/(client|notices)\.js$/},args=>({
          path:resolve(root,'transactions',args.path.slice(2).replace('.js','-mini.js'))
        }));
      }
    }}]});
  for(const [path,input] of Object.entries(result.metafile.inputs)) {
    if (path !== 'transactions/poster.js' && input.imports.some(i=>i.path==='js/vendor/qrcode.mjs'))
      throw Error('Review additional QR consumer: '+path);
    if(/demo-|test-env|mock-|fixture/.test(path) || input.imports.some(i=>i.external && !['./wallet.js','<runtime>'].includes(i.path))) throw Error('Review candidate dependency '+path);
  }
  if(result.warnings.length || result.outputFiles.length!==1) throw Error('Review bundle');
  const code = result.outputFiles[0].text;
  if (entry === 'js/live.js') {
    // A shared view must never ship Web checkout or recovery to Mini or legacy Web.
    const enabled = surface === 'web' && direct;
    const markers = ['/api/presale/direct-intent','a9.direct.v1','directCheck=','#direct-recovery'];
    if (!result.metafile.inputs['transactions/experience.js'] || code.includes('__A9_TRANSACTION_UI__') ||
        markers.some(marker=>code.includes(marker)!==enabled) ||
        !result.metafile.inputs[enabled?'transactions/client.js':'transactions/client-mini.js'] ||
        result.metafile.inputs[enabled?'transactions/client-mini.js':'transactions/client.js'])
      throw Error('Unexpected checkout surface');
  }
  return entry === 'transactions/wallet.js' ? compactWalletShaders(code) : code;
}
export async function transactions({surface,out,direct=false}) {
  if (typeof direct !== 'boolean') throw Error('Expected boolean direct flag');
  if (surface!=='both') return buildSurface(surface,out,direct);
  if (!out?.trim()) throw Error('Expected a new directory');
  const dir=resolve(out);
  await mkdir(dir);
  try {
    // Share static inputs only. Client compilation and the unused-selector
    // check still run separately for each surface.
    const [assets,wallet,css,webClient,miniClient]=await Promise.all([
      commonAssetsFor('mainnet'),compile('web','transactions/wallet.js'),transactionStyles(),
      compile('web','js/live.js',direct),compile('mini','js/live.js'),
    ]);
    const shared={assets,wallet,css,styles:{},web:webClient,mini:miniClient};
    const web=await buildSurface('web',resolve(dir,'web'),direct,shared);
    const mini=await buildSurface('mini',resolve(dir,'mini'),false,shared);
    return {web,mini};
  } catch(error) {
    await rm(dir,{recursive:true,force:true});
    throw error;
  }
}

async function transactionStyles() {
  const [quest,details,pages,wide,...common] = await Promise.all([
    'quest-mini.css','mini-details.css','mini-pages.css','mini-wide.css',
    'transactions/style.css','transactions/dashboard.css','transactions/flagship.css','transactions/motion.css',
  ].map(path=>readFile(resolve(root,path),'utf8')));
  // Both releases share a sheet. At fractional widths above 760px only Mini
  // keeps the sheet controls. :where preserves the original selector weights.
  const phone = `@media(max-width:760px){${details}${pages}}`;
  const desktop = `:where([data-mini]){@media not all and (max-width:760px){${details}}${wide}}`;
  return compactStyle([quest,phone,desktop,...common].join('\n'));
}

async function buildSurface(surface,out,direct,shared) {
  const network='mainnet';
  const [files,wallet,css]=await Promise.all([
    collectAssets({network,surface,out},()=>shared?.[surface] ?? compile(surface,'js/live.js',direct),shared?.assets),
    shared?.wallet ?? compile(surface,'transactions/wallet.js',direct),
    shared?.css ?? transactionStyles(),
  ]);
  const compiled=files.get('live.js');
  if (!compiled.includes('/api/wallet/signing-review') || !compiled.includes('/api/auth/ton-proof/verify')) throw Error('Missing client');
  files.set('wallet.js',wallet);
  // Only local visual layers. No extra public paths, imports or CSP sources.
  const web = surface==='web';
  files.set('live.css',files.get('live.css')+css);
  if (web) {
    const manifest=JSON.parse(await readFile(resolve(root,'../protocol/tonconnect-manifest.json'),'utf8'));
    const url='https://a9.lat';
    files.set('tonconnect-manifest.json',JSON.stringify({...manifest,url,termsOfUseUrl:url+'/terms.html',privacyPolicyUrl:url+'/privacy.html'}));
  }
  const connect="connect-src 'self' https://api.a9.lat https://config.ton.org https://raw.githubusercontent.com https://bridge.tonapi.io https://bridge.ton.space https://bridge.tonkeeper.com";
  const policy = s=>s.replace("connect-src 'self'",connect).replace("img-src 'self' data:", "img-src 'self' data: https:");
  // Render the transaction shell before the first module, using the same geometry as the live view.
  const {questFrame}=await import('./transactions/dashboard.js');
  const recoveryFrame = web && direct ? '<p id="direct-recovery" class="direct-recovery" role="status" hidden></p>' : '';
  files.set('index.html',policy(files.get('index.html')).replace('<html ',web?'<html ':'<html data-mini ').replace('<head>', '<head><style>html{background:#03090c}</style>')
    .replace(/<main id="app"[^>]*>.*?<\/main>/,'<main id="app" tabindex="-1">'+questFrame(zh=>zh)+recoveryFrame+'</main>'));

  const versions = await versionAssets(files,shared?.styles);
  const [settings,handler]=workerParts(network,surface,versions);
  const worker=policy(settings)
    .replace('const PUBLIC = new Set([','const PUBLIC = new Set(["/wallet.js",'+(web?'"/tonconnect-manifest.json",':''))
    .replace("object-src 'none'", "object-src 'none'; frame-ancestors "+(web?"'none'":"https://web.telegram.org https://*.telegram.org"));
  if(!worker.includes('"/wallet.js"') || !worker.includes('frame-ancestors') || !worker.includes(connect)) throw Error('Review Pages policy');
  const resultCode = await transform(handler,{format:'esm',minify:true,charset:'utf8',target:'es2022',
    define:web ? {} : {CANONICAL:'null'}});
  if (resultCode.warnings.length) throw Error('Review Pages handler');
  files.set('_worker.js',worker + resultCode.code);
  const result = await writeTree(files,out,network,surface,shared?.previous);
  if (shared && web) shared.previous={dir:out,files};
  // D-02: deterministic per-package version/hash manifest next to (not inside) the tree.
  const { manifest, manifestPath } = await writeReleaseManifest({ dir: resolve(out), kind: `transactions-${surface}`, network, surface });
  return { ...result, version: manifest.version, treeSha256: manifest.treeSha256, manifest: manifestPath };
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {values}=parseArgs({options:{surface:{type:'string'},out:{type:'string'},direct:{type:'boolean',default:false}}});
  console.log(await transactions(values));
}
