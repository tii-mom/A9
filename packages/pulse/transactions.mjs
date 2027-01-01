// Separate build graph. The public release never imports an SDK, a transaction
// builder or the private client. No command in this file publishes or deploys.
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,readFile,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {publicRewards,commonAssetsFor,collectAssets,compactStyle,workerParts,versionAssets,writeTree} from './release.mjs';
import {transactionPruner} from './transaction-pruning.mjs';
import { writeReleaseManifest, actionModules } from './release-manifest.mjs';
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
  // The poster always uses the highest correction level. Retain every H
  // capacity and reject any other level instead of encoding it incorrectly.
  const blockStart=source.indexOf('  const RS_BLOCK_TABLE =');
  const blockEnd=source.indexOf('  _this.getRSBlocks =',blockStart);
  const blocks=source.slice(blockStart,blockEnd).match(/\[\d+(?:, *\d+)+\]/g);
  if (blocks?.length!==160) throw Error('Review poster capacities');
  const high=blocks.filter((_,i)=>i%4===3);
  const helpers=source.slice(source.indexOf('  const qrRSBlock =',blockStart),source.indexOf('  const getRsBlockTable =',blockStart));
  source=source.slice(0,blockStart)+`
    const RS_BLOCK_TABLE = [${high}];
    ${helpers}function getRsBlockTable(type,level) {
      if (level === QRErrorCorrectionLevel.H) return RS_BLOCK_TABLE[type-1];
    }
  `+source.slice(blockEnd);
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

// Keep all 34 wallets from the pinned SDK. The ordinary remote-list path
// shouldn't construct a second directory, bridge objects and feature arrays.
// Fold recurring JSON fields at build time. Expand only on the first failure.
function lazyWalletDirectory(source) {
  const block = source.match(/^const FALLBACK_WALLETS_LIST = (\[[^;]+\]);$/m);
  const read = 'walletsList = FALLBACK_WALLETS_LIST;';
  if (!block || source.split(read).length !== 2 || source.split('FALLBACK_WALLETS_LIST').length !== 3)
    throw Error('Review TonConnect fallback directory');
  const list = JSON.parse(block[1].replaceAll("'",'"').replace(/([\s{])(\w+): /g,'$1"$2": '));
  const data = JSON.stringify(list);
  const fields = /"features":\[.+?\}\]|"platforms":\[.+?\]|"type":"\w+","\w+":|"\w+":(?:"https:\/\/)?/g;
  const keys = [...new Set(data.match(fields))].filter(key=>data.split(key).length>3);
  const packed = data.replace(fields,key=>keys.includes(key)?'|'+String.fromCharCode(65+keys.indexOf(key)):key);
  if (list.length !== 34 || keys.length > 26 || packed.replace(/\|[A-Z]/g,key=>keys[key.charCodeAt(1)-65]) !== data)
    throw Error('Review TonConnect fallback fields');
  return source.replace(block[0],'let FALLBACK_WALLETS_LIST;').replace(read,()=>`
    const keys=${JSON.stringify(keys)};
    walletsList = FALLBACK_WALLETS_LIST ??= JSON.parse(${JSON.stringify(packed)}
      .replace(/\\|[A-Z]/g,key=>keys[key.charCodeAt(1)-65]));`);
}

// Console removal already makes all six pinned loggers no-ops. Empty
// declarations let esbuild drop their rest arrays and literal messages
// while retaining any argument evaluations with side effects.
function omitWalletLogs(source) {
  const loggers = /^function (log(?:Debug|Error|Warning))\(\.\.\.args\) \{[\s\S]*?^\}/gm;
  if (source.match(loggers)?.length !== 3) throw Error('Review TonConnect logging');
  return source.replace(loggers,'function $1(){}');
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
    // getResult() also matches CPU and rendering engine, neither of which
    // the picker consumes. Retain the full device, browser and OS rules.
    const agent = 'const results = new UAParser().getResult();';
    // The pinned style parser removes the same comments once per CSS
    // declaration. Strip them once per input while retaining parser order.
    const scan = 'for (; t4 = l.exec(e3.replace(a, "")); )';
    if ([fonts,touch,icons,lookup,agent,scan].some(snippet=>source.split(snippet).length !== 2)) throw Error('Review TonConnect UI resources');
    const contents = source.replaceAll(fallback,"options.returnStrategy = 'none';")
      .replace(fonts,'').replace(icons,'')
      .replace(scan,'for (e3=e3.replace(a,""); t4=l.exec(e3); )')
      .replace(agent,'const ua=new UAParser(),results={browser:ua.getBrowser(),os:ua.getOS(),device:ua.getDevice()};')
      .replace(lookup,lookup+' if (options?.signal?.aborted) throw new Error("Wallet connection cancelled");')
      .replace(touch,'document.body.addEventListener("touchstart",()=>{},{passive:true});');
    if (source.split(fallback).length-1 !== 9 || contents.includes('location.href')) throw Error('Review TonConnect return URLs');
    ui = true;
    return {contents:omitWalletLogs(contents),loader:'js'};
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
    const contents = withoutAnalytics(lazyWalletDirectory(source)).replace(read,'null').replace(write,'.removeItem(LAUNCH_PARAMS_STORAGE_KEY)');
    sdk = true;
    return {contents:omitWalletLogs(contents),loader:'js'};
  });
  b.onEnd(()=>{ if (!ui || !sdk) throw Error('Missing TonConnect privacy checks'); });
}
// After shader compaction, the 1,206 lines indented by four or more
// spaces in the pinned UI are inside CSS templates. Match their complete
// text before removing spaces. Preserve all newlines and license notices.
function compactWalletStyles(code) {
  const lines = code.match(/^ {4,}.*$/gm);
  if (digest(JSON.stringify(lines)) !== '4d6a10bf505441bf5218ccec3790a266fd11506e526d0b953d8893e504320cd6')
    throw Error('Review TonConnect CSS indentation');
  return code.replace(/^ {4,}/gm,'');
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

// Some contract libraries also export unrelated dispatch tables. Their
// top-level Object.freeze / Map calls would otherwise keep all that data
// in both clients. Only annotate the reviewed, immutable initializers. If
// a source changes, leave it intact until its new top-level effects are checked.
const tableSources = new Set([
  'd45238d778d1d89cfadd31344f4d6c6feb9b2b21c2f218b3c7479b6ac6f67fb4', // ton-cell.mjs
  '9db5b4c63fa09e30fe40c11e30bb577b52bb6bc751ada80b85a6b9dfac5bbde1', // v175/codec.mjs
  '33bee847ac47f4a4fa6acd46ae93c03a78bd8e659a7a99a3f1f6cc8c31cbc4a9', // v175/constants.mjs
  'ebcc63a47119c33c467316b42e6f4a75db87286d22f1e6c7ff0f3508f7c61ec7', // vendor/v15-constants.js
]);
const actionEntries=new Set(actionModules.map(name=>'transactions/'+name));
function shareAccountUI(b, entry) {
  if (actionEntries.has(entry)) {
    // Only the standalone renderers use this re-export module. The lazy
    // entry receives the host's helpers explicitly, with no global state.
    b.onResolve({filter:/^\.\/account-ui\.js$/},()=>({
      path:resolve(root,'transactions/account-ui.js'),sideEffects:false
    }));
  }
  b.onLoad({filter:/\/backend\/src\/(?:ton-cell\.mjs|v175\/(?:codec|constants)\.mjs|vendor\/v15-constants\.js)$/},async ({path})=>{
    const source=await readFile(path,'utf8');
    if (!tableSources.has(digest(source))) return;
    const contents=source
      .replace(/^((?:export )?const \w+ = )(Object\.freeze\(\{[^]*?^\}\));$/gm,'$1/* @__PURE__ */ (()=>$2)();')
      .replace(/^(const SPECS_BY_OPCODE = )(.+);$/m,'$1/* @__PURE__ */ (()=>$2)();');
    return {contents,loader:'js'};
  });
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
    plugins:[publicRewards,{name:'candidate-only',setup(b){
      if (entry === 'transactions/wallet.js') privateWalletLinks(b);
      if (entry==='js/live.js' || actionEntries.has(entry)) shareAccountUI(b,entry);
      if (surface==='mini' && entry==='js/live.js') b.onResolve({filter:/^\.\/(?:account|stake|vault)-actions\.js$/},args=>{
        if (args.importer!==resolve(root,'transactions/experience.js') || args.kind!=='dynamic-import')
          throw Error('Unexpected account import');
        return {path:args.path,external:true};
      });
      if (entry === 'js/live.js') b.onResolve({filter:/^\.\/poster-art\.js$/},args=>{
        if (args.importer !== resolve(root,'transactions/poster.js') || args.kind !== 'dynamic-import')
          throw Error('Unexpected poster import');
        return {path:'./poster-art.js',external:true};
      });
      if (entry === 'transactions/poster-art.js') b.onLoad({filter:/\/js\/vendor\/qrcode\.mjs$/},async ({path})=>({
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
    if (path !== 'transactions/poster-art.js' && input.imports.some(i=>i.path==='js/vendor/qrcode.mjs'))
      throw Error('Review additional QR consumer: '+path);
    if(/demo-|test-env|mock-|fixture/.test(path) || input.imports.some(i=>i.external && !['./wallet.js','./poster-art.js',...actionModules.map(name=>'./'+name),'<runtime>'].includes(i.path))) throw Error('Review candidate dependency '+path);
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
  return entry === 'transactions/wallet.js' ? compactWalletStyles(compactWalletShaders(code)) : code;
}
export async function transactions({surface,out,direct=false,standalone=false}) {
  if (typeof standalone !== 'boolean') throw Error('Expected boolean standalone flag');
  if (typeof direct !== 'boolean') throw Error('Expected boolean direct flag');
  if (surface!=='both') return buildSurface(surface,out,direct,undefined,standalone);
  if (!out?.trim()) throw Error('Expected a new directory');
  const dir=resolve(out);
  await mkdir(dir);
  try {
    // Share static inputs only. Client compilation and the unused-selector
    // check still run separately for each surface.
    const shared=await sharedInputs(direct);
    const web=await buildSurface('web',resolve(dir,'web'),direct,shared,standalone);
    const mini=await buildSurface('mini',resolve(dir,'mini'),false,shared,standalone);
    return {web,mini};
  } catch(error) {
    await rm(dir,{recursive:true,force:true});
    throw error;
  }
}

async function sharedInputs(direct) {
    const [assets,wallet,art,css,webClient,miniClient]=await Promise.all([
      commonAssetsFor('mainnet'),compile('web','transactions/wallet.js'),compile('web','transactions/poster-art.js'),transactionStyles(),
      compile('web','js/live.js',direct),compile('mini','js/live.js'),
    ]);
    return {assets,wallet,art,css,styles:{},web:webClient,mini:miniClient};
}

// Compile two isolated clients, sharing only common static buffers. Production
// Web keeps four complete documents, Mini serves light variants on demand.
export async function collectProductionPair() {
  const shared=await sharedInputs(true);
  const web=await buildSurface('web','pwa-memory',true,shared,true,true);
  shared.previous={files:web};
  const mini=await buildSurface('mini','mini-memory',false,shared,false,true);
  return {web,mini};
}

async function transactionStyles() {
  const [quest,details,pages,wide,...common] = await Promise.all([
    'quest-mini.css','mini-details.css','mini-pages.css','mini-wide.css',
    'transactions/style.css','transactions/dashboard.css','transactions/flagship.css','transactions/motion.css',
    'transactions/visual/base.css','transactions/visual/phone.css',
    'transactions/newcomer.css','transactions/trade-detail.css','transactions/preselection.css','transactions/preparation.css',
  ].map(path=>readFile(resolve(root,path),'utf8')));
  // Both releases share a sheet. At fractional widths above 760px only Mini
  // keeps the sheet controls. :where preserves the original selector weights.
  const phone = `@media(max-width:760px){${details}${pages}}`;
  const desktop = `:where([data-mini]){@media not all and (max-width:760px){${details}}${wide}}`;
  return compactStyle([quest,phone,desktop,...common].join('\n'));
}

import {boxFilmAssets} from './box-film-assets.mjs';
// The transaction Worker already serves the four public document routes.
// Keep one stamped copy per language. Only the two light requests use this
// pure transform. The generated HTML must equal the original in every byte.
function lightPaper(html,en) {
  const page=html.replace('class=""','class="light"').replaceAll('theme=dark','theme=light');
  return en ? page
    .replace('href="/greenpaper/">中文','href="/greenpaper/light/">中文')
    .replace('href="/greenpaper/en-light/">Light','href="/greenpaper/en/">Dark')
    .replace('href="/terms/en/"','href="/terms/en-light/"')
    .replace('href="/privacy/en/"','href="/privacy/en-light/"')
    : page
    .replace('href="/greenpaper/en/">English','href="/greenpaper/en-light/">English')
    .replace('href="/greenpaper/light/">浅色','href="/greenpaper/">深色')
    .replace('href="/terms.html"','href="/terms/light/"')
    .replace('href="/privacy.html"','href="/privacy/light/"');
}

// An independent PWA host serves these assets. Keep the normal Web and Mini builders unchanged.
export function collectPwaWeb() {
  return buildSurface('web','pwa-memory',true,undefined,true,true);
}
// Mini can draw the existing mark while the two sheets are arriving.
// Keep their cascade order and block the content below the header. Scope
// the temporary geometry to the placeholder, never to the live toolbar.
function miniHeader(html) {
  const sheets=html.match(/<link rel="stylesheet"[^>]*>/g);
  if (sheets?.length!==2 || !sheets[0].includes('live.css?') || !sheets[1].includes('data-finish') ||
      !html.includes('</header>') || !html.includes('<script data-art=')) throw Error('Review Mini header');
  const style='body{margin:0}header{padding-top:env(safe-area-inset-top)}'+
    '.top[aria-hidden]{display:flex;align-items:center;height:60px;margin:auto;width:min(550px,100% - 36px)}'+
    '.top[aria-hidden] .brand{display:grid;margin-left:-5px}.top[aria-hidden] img{border-radius:12px}'+
    '[data-theme=dark] .top[aria-hidden] img{mix-blend-mode:lighten}'+
    '@media(max-width:383px){.top[aria-hidden]{width:calc(100% - 26px)}}'+
    '@media(min-width:761px){.top[aria-hidden]{width:min(1160px,92%);height:72px}.top[aria-hidden] img{width:46px;height:46px}}'+
    '@media(min-width:761px) and (max-height:700px){.top[aria-hidden]{height:58px}}';
  return html.replace('</style>',style+'</style>')
    .replace('<script data-art','<link rel="preload" as="image" href="./mark.svg" fetchpriority="high">\n<script data-art')
    .replace(sheets[0],'').replace(sheets[1],sheets[1].replace('rel="stylesheet" data-finish','rel="preload" as="style"'))
    .replace('</header>','</header>\n'+sheets.join('\n'));
}

async function buildSurface(surface,out,direct,shared,standalone,collectOnly=false) {
  const network='mainnet';
  const [files,wallet,art,css]=await Promise.all([
    collectAssets({network,surface,out},()=>shared?.[surface] ?? compile(surface,'js/live.js',direct),shared?.assets),
    shared?.wallet ?? compile(surface,'transactions/wallet.js',direct),
    shared?.art ?? compile(surface,'transactions/poster-art.js'),
    shared?.css ?? transactionStyles(),
  ]);
  const compiled=files.get('live.js');
  if (!compiled.includes('/api/wallet/signing-review') || !compiled.includes('/api/auth/ton-proof/verify')) throw Error('Missing client');
  files.set('wallet.js',wallet);
  files.set('poster-art.js',art);
  if (surface==='mini') {
    for (const name of actionModules) files.set(name,await compile(surface,'transactions/'+name));
  }
  // No film assets on read-only pages. Keep the payment and initial page bundles independent.
  for (const name of boxFilmAssets) files.set(name,shared?.previous?.files.get(name) ?? await readFile(resolve(root,name)));
  const cardPrints=['foil/deal.webp','foil/rare.webp','foil/rare-2x.webp','foil/rare-3x.webp',
    'foil/rare-2x.avif','foil/rare-3x.avif','foil/rare-t4.webp','foil/rare-t5.webp'];
  for (const name of cardPrints) files.set(name,shared?.previous?.files.get(name) ?? await readFile(resolve(root,name)));
  const filmPaths=[...boxFilmAssets,...cardPrints].map(name=>JSON.stringify('/'+name)).join(',')+',';
  const web = surface==='web';
  files.set('live.css',files.get('live.css')+css);
  if (web) {
    const manifest=JSON.parse(await readFile(resolve(root,'../protocol/tonconnect-manifest.json'),'utf8'));
    const url='https://a9.lat';
    files.set('tonconnect-manifest.json',JSON.stringify({...manifest,url,termsOfUseUrl:url+'/terms.html',privacyPolicyUrl:url+'/privacy.html'}));
  }
  const connect="connect-src 'self' https://api.a9.lat https://config.ton.org https://raw.githubusercontent.com https://bridge.tonapi.io https://bridge.ton.space https://bridge.tonkeeper.com";
  const policy = s=>s.replace("connect-src 'self'",connect+"; media-src 'self'").replace("img-src 'self' data:", "img-src 'self' data: blob: https:");
  // Render the transaction shell before the first module, using the same geometry as the live view.
  const {questFrame}=await import('./transactions/dashboard.js');
  const recoveryFrame = web && direct ? '<p id="direct-recovery" class="direct-recovery" role="status" hidden></p>' : '';
  files.set('index.html',policy(files.get('index.html')).replace('<html ',web?'<html ':'<html data-mini ').replace('<head>', '<head><style>html{background:#03090c}html[data-theme=light]{background:#f4f7f4}</style>')
    .replace(/<main id="app"[^>]*>.*?<\/main>/,'<main id="app" tabindex="-1">'+questFrame(zh=>zh)+recoveryFrame+'</main>'));

  // The theme toggle disables the accent sheet in light mode. Keep the shared
  // grid, focus treatment and reader typography active in both themes.
  const styles=shared?.styles ?? {};
  styles.readability ??= await compactStyle(await readFile(resolve(root,'transactions/visual/reader.css'),'utf8'));
  // Prune after flattening but before fingerprinting. Check each actual
  // client independently, even when the two surfaces share parsed sheets.
  const prune=transactionPruner([compiled,...actionModules.map(name=>files.get(name))].join('\n'),files.get('index.html'));
  const finish=prune(await compactStyle(await readFile(resolve(root,'transactions/visual/finish.css'),'utf8')));
  const fingerprint=createHash('sha256').update(finish).digest('hex').slice(0,16);
  files.set('chests/motion.css',await compactStyle(await readFile(resolve(root,'chests/motion.css'),'utf8')));
  const versions = await versionAssets(files,styles,prune);
  versions['/finish.css']=fingerprint;
  files.set('finish.css',finish);
  files.set('index.html',files.get('index.html').replace('</head>',
    '<link rel="stylesheet" data-finish href="./finish.css?v='+fingerprint+'">\n</head>'));
  if (!web) files.set('index.html',miniHeader(files.get('index.html')));
  for (const en of [false,true]) {
    const src=en?'greenpaper/en/index.html':'greenpaper/index.html';
    const target=en?'greenpaper/en-light/index.html':'greenpaper/light/index.html';
    if (lightPaper(files.get(src),en)!==files.get(target)) throw Error('Review paper variant: '+target);
    if (!standalone) files.delete(target);
  }
  const [settings,handler]=workerParts(network,surface,versions,standalone?null:lightPaper);
  const worker=policy(settings)
    .replace('const PUBLIC = new Set([','const PUBLIC = new Set(["/finish.css","/chests/motion.css","/wallet.js","/poster-art.js",'+filmPaths+(web?'"/tonconnect-manifest.json",':actionModules.map(name=>JSON.stringify('/'+name)+',').join('')))
    .replace("object-src 'none'", "object-src 'none'; frame-ancestors "+(web?"'none'":"https://web.telegram.org https://*.telegram.org"));
  if(!worker.includes('"/wallet.js"') || !worker.includes('frame-ancestors') || !worker.includes(connect)) throw Error('Review Pages policy');
  const resultCode = await transform(handler,{format:'esm',minify:true,charset:'utf8',target:'es2022',
    define:web ? {} : {CANONICAL:'null'}});
  if (resultCode.warnings.length) throw Error('Review Pages handler');
  files.set('_worker.js',worker + resultCode.code);
  if (collectOnly) return files;
  const result = await writeTree(files,out,network,surface,shared?.previous);
  if (shared && web) shared.previous={dir:out,files};
  // D-02: deterministic per-package version/hash manifest next to (not inside) the tree.
  const { manifest, manifestPath } = await writeReleaseManifest({ dir: resolve(out), kind: `transactions-${surface}`, network, surface });
  return { ...result, version: manifest.version, treeSha256: manifest.treeSha256, manifest: manifestPath };
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {values}=parseArgs({options:{surface:{type:'string'},out:{type:'string'},direct:{type:'boolean',default:false},standalone:{type:'boolean',default:false}}});
  console.log(await transactions(values));
}
