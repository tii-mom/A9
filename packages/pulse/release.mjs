import {installImages, installHead, manifest} from './pwa.mjs';
import {reader, withReadingLinks, iconLinks} from './reader.mjs';
import {policyPage} from './policy.mjs';
import {addIllustratedPaper, illustratedAssets, illustratedStyle} from './illustrated/build.mjs';
import {mainnetDocument} from './c-docs.mjs';
import { writeReleaseManifest, actionModules } from './release-manifest.mjs';
// Build a self-contained Cloudflare Pages directory. No deployment or runtime credentials.
import { createHash } from 'node:crypto';
import { readFileSync, linkSync, lstatSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
const { build, transform } = createRequire(import.meta.url)('../../.github/ci-tools/node_modules/esbuild');
const root = fileURLToPath(new URL('.', import.meta.url));
const upstreams = {
  testnet: 'https://a9-readonly-20261212-62e4e24.pages.dev',
  mainnet: 'https://api.a9.lat',
};
const modules = new Set(['first-clock','first-controls','preparation-ui','realm-art','blind-box','box-offer','realm-rewards','entry-cost','experience', 'live', 'live-market', 'install', 'round-guide', 'public-data', 'route-metadata', 'money', 'icons', 'primitives'].map(name => 'js/' + name + '.js'));
// One cascade order for the read-only links and the transaction bundle.
const shellSheets = ['style.css', 'market.css', 'account.css', 'live.css', 'live-market.css'];
const stylesheet = path => '<link rel="stylesheet" href="' + path + '">';
const shellLinks = shellSheets.map(name => stylesheet('./' + name)).join('\n');
const readerSheet = 'greenpaper/reader.css';
const policySheet = 'legal.css';
const resources = [
  ...installImages,
  'style.css', 'market.css', 'live.css', 'live-market.css', 'mark.svg', 'favicon.ico', 'avatar.svg',
  'fonts/Rubik-OFL.txt', 'fonts/rubik-ui.woff2',
  ...[0,1,2,3].map(i=>'chests/realm-'+i+'.webp'),
  'foil/crystal.webp', ...['foil/round', 'foil/crest', 'foil/mint', 'chests/cases', 'chests/orbits'].flatMap(base => [base + '.avif', base + '.webp']),
];
const commonAssets = [...resources, 'a9.webmanifest', 'account.css', 'live.js', 'index.html',
  'terms.html', 'privacy.html', '404.html', 'robots.txt'];
const readerCover = 'foil/greenpaper.webp';
export const releaseAssets = Object.freeze([...commonAssets, 'greenpaper/index.html', readerCover]);
// The public official site adds only crawler and share metadata. The app tree itself is unchanged.
const tokenIcon = 'assets/token/a9-token-2048.png';
const metadataFiles = ['a9.json', 'tonconnect-manifest.json', tokenIcon];
const mainnetAssets = Object.freeze([...commonAssets, ...illustratedAssets]);
const officialAssets = Object.freeze([...mainnetAssets, 'sitemap.xml', 'share/a9-mainnet-1200x630.png']);
const mainnetMiniAssets = Object.freeze([...mainnetAssets, ...metadataFiles]);
export function assetsFor(network, surface) {
  if (network !== 'mainnet') return releaseAssets;
  return surface === 'mini' ? mainnetMiniAssets : officialAssets;
}
const notFound = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>A9 · 404</title>
${iconLinks}
<style>
body{margin:0;display:grid;min-height:100svh;place-items:center;background:#03090c;color:#fbfbfc;font:16px/1.5 system-ui;text-align:center}
main{padding:32px 16px}
h1{font-size:clamp(76px,20vw,116px);line-height:1;margin:0;letter-spacing:-.045em}
h1 span{color:#31f92e}
img{width:52px;height:52px;margin-bottom:16px;box-shadow:0 0 46px #31f92e24;border-radius:12px}
p{color:#afb7bd;margin:18px 0 28px;text-wrap:balance}
a{display:inline-block;background:#31f92e;color:#04090c;padding:13px 25px;border-radius:28px;text-decoration:none;font-weight:650}
a:focus-visible{outline:2px solid currentColor;outline-offset:-5px}
@media(prefers-reduced-motion:no-preference){
 img{animation:arrive .48s cubic-bezier(.22,.86,.28,1.28)}
 @keyframes arrive{from{transform:scale(.68) rotate(-18deg)}}
 a{transition:transform .22s ease-out}a:active{transform:scale(.97)}
}
</style></head><body><main><img src="/mark.svg" alt="A9"><h1>4<span>0</span>4</h1>
<p>页面不存在 · <span lang="en">Page not found</span></p><a href="/">A9 首页 · <span lang="en">Home</span></a></main></body></html>\n`;
// Hash the exact classic script shipped in the document. The inline
// policy and the response header must always describe the same bytes.
const {code:early,warnings:earlyWarnings} = await transform(
  readFileSync(new URL('./js/early-read.js',import.meta.url),'utf8'),
  {minify:true,charset:'utf8',target:'es2022'},
);
if (!early || earlyWarnings.length || /<\/script/i.test(early)) throw Error('Review public read script');
const hash = createHash('sha256').update(early).digest('base64');
const policy = "default-src 'none'; script-src 'self' 'sha256-"+hash+"'; connect-src 'self'; manifest-src 'self'; worker-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

// Only the original, untransformed buffers can reuse a source extent.
const origins = new WeakMap();
async function source(path) {
  const file = resolve(root, path);
  if (await realpath(file) !== file) throw new Error('Unexpected symlink in release inputs');
  const bytes = await readFile(file);
  origins.set(bytes, file);
  return bytes;
}

// The mainnet Jetton address depends on this metadata URI. Keep the public
// files on app.a9.lat without importing any wallet code from the old site.
async function addMainnetMetadata(files) {
  for (const name of metadataFiles) files.set(name, await source('../protocol/' + name));
  const token = JSON.parse(files.get('a9.json'));
  const manifest = JSON.parse(files.get('tonconnect-manifest.json'));
  const origin = 'https://app.a9.lat';
  const iconUrl = origin + '/' + tokenIcon;
  const iconHash = createHash('sha256').update(files.get(tokenIcon)).digest('hex');
  // Jetton image proxies cache by URL. Keep the separate TonConnect manifest stable.
  if (token.name !== 'A9' || token.symbol !== 'A9' || token.decimals !== '9' || token.image !== iconUrl + '?v=' + iconHash.slice(0,16) ||
      manifest.name !== 'A9' || manifest.url !== origin || manifest.iconUrl !== iconUrl ||
      manifest.termsOfUseUrl !== origin + '/terms.html' || manifest.privacyPolicyUrl !== origin + '/privacy.html' ||
      iconHash !== '88e69848d0fd001bfd0575b127ce8a16f833de5c6e246ad262ab66b66e6f0eb4') {
    throw Error('Review mainnet token metadata, icon and wallet manifest');
  }
}

// Ship one versioned stylesheet on every surface. No runtime CSS imports.
export async function shellStyles(base) {
  const layers = ['pwa.css','motion.css','quest-motion.css','cards-motion.css'];
  return Buffer.concat([base,...await Promise.all(layers.map(source))]);
}

export async function compactStyle(css) {
  const result=await transform(css,{loader:'css',supported:{nesting:false},minify:true,charset:'utf8',target:'es2022'});
  if(result.warnings.length) throw Error(result.warnings[0].text);
  return result.code;
}

// Export only public outcome data to the live bundles. Client code must
// never contain the demo price list, draw routine or order defaults.
export const publicRewards = {name:'public-blind-rewards',setup(b){
  b.onLoad({filter:/\/backend\/src\/paid-chest-rewards\.mjs$/},async()=>{
    const {BLIND_CHEST_VERSION,BLIND_CHEST_HISTORY,BLIND_CHEST_TIERS,POOL_SKUS,REALM_S53_SKUS}=await import('../../backend/src/paid-chest-rewards.mjs');
    const specs=BLIND_CHEST_HISTORY.map(({skuId,tier,zh,en,blindRewards,lots})=>({skuId,tier,zh,en,blindRewards,lots}));
    return {contents:'export const BLIND_CHEST_VERSION='+JSON.stringify(BLIND_CHEST_VERSION)+
      ',POOL_SKUS='+JSON.stringify(POOL_SKUS)+',REALM_S53_SKUS='+JSON.stringify(REALM_S53_SKUS)+
      ',BLIND_CHEST_HISTORY='+JSON.stringify(specs)+
      ',BLIND_CHEST_TIERS='+JSON.stringify(BLIND_CHEST_TIERS.map(({skuId})=>({skuId})))+';',loader:'js'};
  });
}};
modules.add('box-film/plate.js');
modules.add('transactions/visual/finish.js');
modules.add('../../backend/src/paid-chest-rewards.mjs');

async function bundle(network, surface) {
  const result = await build({
    absWorkingDir: root, plugins:[publicRewards], entryPoints: ['js/live.js'], bundle: true, minify: true, write: false,
    format: 'esm', target: 'es2022', charset: 'utf8', metafile: true,
    define: { __A9_NETWORK__: JSON.stringify(network), __A9_TRANSACTION_UI__: 'false', __A9_SURFACE__: JSON.stringify(surface) },
  });
  for (const [file, meta] of Object.entries(result.metafile.inputs)) {
    if (!modules.has(file) || meta.imports.some(i => i.external)) throw new Error('Unapproved live dependency: ' + file);
  }
  const code = result.outputFiles[0].text;
  if (result.outputFiles.length !== 1 || !code.includes('/api/config') || !code.includes('/api/rounds') ||
      /\bimport\s*\(|__A9_(?:NETWORK|SURFACE|TRANSACTION_UI)__|demo-(?:data|history|market)|sendTransaction\b/.test(code)) {
    throw new Error('Unexpected live bundle');
  }
  return code;
}

const officialTitle = '价格解锁\u00a0\u00a0冲关A9';
const officialDescription = '前 24 小时可以锁入 A9。接下来 12 小时，每小时看一次均价。至少 8 个小时的均价达到目标才算通关。未通关或提前退出会损失部分本金。';
const officialDescriptionEn = 'You have 24 hours to lock A9. We then check the average price each hour for 12 hours. Reach the target in at least 8 hours to pass. If you miss or leave early, you lose part of your A9.';
const officialUrl = 'https://a9.lat/';
// Crawler, canonical and share metadata for the official site only. The testnet
// and mini trees stay byte-identical to the read-only packages.
function officialHead() {
  return `<meta name="robots" content="index,follow">
<meta name="description" content="${officialDescription}">
<link rel="canonical" href="${officialUrl}">
<link rel="alternate" hreflang="zh-CN" href="${officialUrl}">
<link rel="alternate" hreflang="en" href="${officialUrl}?lang=en">
<link rel="alternate" hreflang="x-default" href="${officialUrl}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="A9">
<meta property="og:title" content="${officialTitle}">
<meta property="og:description" content="${officialDescription}">
<meta property="og:url" content="${officialUrl}">
<meta property="og:image" content="${officialUrl}share/a9-mainnet-1200x630.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${officialTitle}">
<meta property="og:locale" content="zh_CN">
<meta property="og:locale:alternate" content="en_US">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:site" content="@A9_Ton">
<meta name="twitter:title" content="${officialTitle}">
<meta name="twitter:description" content="${officialDescriptionEn}">
<meta name="twitter:image" content="${officialUrl}share/a9-mainnet-1200x630.png">
<script type="application/ld+json">${JSON.stringify({
    '@context':'https://schema.org', '@type':'WebSite', name:'A9', url:officialUrl,
    description:officialDescription, inLanguage:['zh-CN','en'],
  })}</script>`;
}

function sitemap() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${officialUrl}</loc><changefreq>daily</changefreq><priority>1.0</priority></url>
  <url><loc>${officialUrl}greenpaper/</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>
  <url><loc>${officialUrl}terms.html</loc><changefreq>monthly</changefreq><priority>0.4</priority></url>
  <url><loc>${officialUrl}privacy.html</loc><changefreq>monthly</changefreq><priority>0.3</priority></url>
</urlset>
`;
}

function page(html,network,surface='mini') {
  const body = html.match(/<body>([\s\S]+?)<script type="module" src="\.\/bundle\/boot\.js"><\/script>\s*<\/body>/)?.[1];
  if (!body || /<script|\bon\w+\s*=|(?:href|src)=(?!"mark\.svg")/i.test(body)) throw new Error('Review shell before exporting');
  const official = network === 'mainnet' && surface === 'web';
  return `<!doctype html>
<html lang="zh-CN" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#03090c"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<script>${early}</script>
<title>${network === 'mainnet' ? officialTitle : 'A9 · Testnet'}</title>
${iconLinks}
${official ? officialHead() + '\n' : ''}${installHead(network)}
<link rel="preload" href="./fonts/rubik-ui.woff2" as="font" type="font/woff2" crossorigin>
${shellLinks}
</head><body>${body}<script type="module" src="./live.js"></script></body></html>\n`;
}

// Only the active language and theme link is visible. The reader needs no script or storage.
function homeLinks(header) {
  const logo = header ? '<img src="/mark.svg" width="36" height="36" alt="A9">' : '';
  const names = header ? ['返回首页','Home'] : ['A9 首页','A9 Home'];
  return [['zh night','/'],['en night','/?lang=en&amp;theme=dark'],['zh day','/?theme=light'],['en day','/?lang=en&amp;theme=light']]
    .map(([classes,path]) => {
      const en = classes.startsWith('en');
      return `<a class="${header?'home ':''}${classes}" href="${path}" lang="${en?'en':'zh-CN'}">${logo}${names[+en]}</a>`;
    }).join('');
}

// Use the official bilingual text and fixed example, without the old app, input controls or a second JS bundle.
function paper(html, css) {
  const main = html.match(/<main\b[\s\S]*?<\/main>/)?.[0];
  if (!main?.includes('id="paper-principal"') || !main.includes('value="1000"')) throw new Error('Review redpaper example');
  const reading = main
    .replaceAll('红皮书','绿皮书').replaceAll('Redpaper','Greenpaper')
    .replace('Read principal risks','Risk to principal')
    .replace('Price push','Challenge').replace('12H Push','12H Challenge').replace('12H push','12H challenge')
    .replace('Lock / Push cycle','Staking / Challenge').replace('>Test</span>', '>Example</span>')
    .replace('前 6 小时锁仓损失本金的 5%', '开轮后不足 6 小时入账损失本金的 5%')
    .replace('之后锁仓损失 10%', '开轮满 6 小时起入账损失本金的 10%')
    .replaceAll('未通关 · 前 6 小时锁仓','未通关 · 开轮后不足 6 小时入账')
    .replaceAll('未通关 · 6 小时后锁仓','未通关 · 开轮满 6 小时起入账')
    .replace('locks in the first 6 hours lose','stakes credited in the first 6 hours lose')
    .replace('Later locks lose','Stakes credited at or after 6 hours lose')
    .replace('Locked after 6 hours','Credited at or after hour 6')
    .replace('Locked in the first 6 hours','Credited in the first 6 hours')
    .replace(/<div class="paper-scenario-input">[\s\S]*?(?=<div class="paper-example">)/,
      '<p><strong><span lang="zh-CN">示例本金</span><span lang="en">Illustrative principal</span></strong> 1,000 A9</p>\n')
    .replace(/<img\b[^>]*>/g, '')
    .replace(/<a class="paper-proof-source"[\s\S]*?<\/a>/, '')
    .replace('<section class="paper-chapter" id="token-data"', '<span id="model"></span><section class="paper-chapter" id="token-data"')
    .replace(/(<[^>]+ id="principal-risk")/, '<span id="bp-principal-risk"></span>$1')
    .replaceAll('class="paper-short-label" aria-hidden="true"','class="paper-short-label"')
    .replace(' aria-current="location"', '');
  if (/<(?:button|form|input|script|iframe|style|object|embed|link)\b|\bon\w+\s*=|\bsrc=|href="(?!#|\.\.\/(?:terms\.html|privacy\.html)?")/i.test(reading)) {
    throw new Error('Review redpaper dependencies');
  }
  const content = reading.replace(/<a href="\.\.\/">.*?<\/a>/,homeLinks(false)).replaceAll('href="../','href="/');
  return reader(content,css,homeLinks);
}

async function readerStyle(name){
  return compactStyle(Buffer.concat([await source('reader.css'),await source(name+'.css')]));
}

export async function greenpaper(network = 'testnet') {
  const html = paper(String(await source('../protocol/greenpaper-source.html')), await readerStyle('greenpaper'));
  return network === 'mainnet' ? mainnetDocument('greenpaper', html) : html;
}

export async function policies(network = 'testnet'){
  const css=await readerStyle('policy');
  const pages=new Map();
  for(const key of ['terms','privacy']){
    const name=key+'.html';
    const text=String(await source('../protocol/'+name));
    if (/<script\b|\bon\w+\s*=/i.test(text)) throw Error('Unexpected policy script');
    const html=policyPage(key,text,css,homeLinks);
    pages.set(name, network === 'mainnet' ? mainnetDocument(name, html) : html);
  }
  return pages;
}

// Fixed variants share the same document and retain their chapter fragments.
export function readerView(html, variant) {
  if (variant.startsWith('en')) html = html.replace('<html lang="zh-CN">','<html lang="en">')
    .replace('<details class="language">','<details class="language" open>');
  if (variant.endsWith('light')) html = html.replace('<details class="light">','<details class="light" open>')
    .replace('content="#03090c"','content="#f4f7f4"');
  return html;
}

// Serialized into the Pages advanced-mode module. Only new, uncredentialed requests reach the upstream.
function assetCache(path, type, search, status) {
  // Never pin an error, HTML fallback, arbitrary query or a different release.
  // Aliases such as /privacy have no extension, so the response type decides.
  // no-transform keeps the edge from injecting its analytics beacon into HTML;
  // the strict CSP would block that injected script and log a console error.
  if (/text\/html/.test(type)) return 'public, max-age=0, must-revalidate, no-transform';
  if (status !== 200) return 'no-store';
  if (Object.hasOwn(VERSIONS,path) && search === '?v='+VERSIONS[path])
    return 'public, max-age=31536000, immutable';
  if (/javascript|text\/css|application\/manifest\+json/.test(type)) {
    return 'public, max-age=0, must-revalidate';
  }
  if (path.startsWith('/fonts/')) return 'public, max-age=86400';
  return 'public, max-age=300';
}

async function serve(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const headers = {
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': CSP, 'content-type': 'application/json; charset=utf-8',
  };
  const fail = status => new Response('{"ok":false}', { status, headers });
  // The official host keeps one canonical origin: a9.lat over HTTPS. Paths,
  // queries and anchors are preserved. Other hosts and local previews pass through.
  if (CANONICAL && (url.hostname === 'a9.lat' || url.hostname === 'www.a9.lat')
      && (url.protocol !== 'https:' || url.hostname === 'www.a9.lat')) {
    return new Response(null, {status: 301, headers: {
      location: CANONICAL + url.pathname + url.search, 'cache-control': 'public, max-age=3600',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    }});
  }
  // Legacy path links from the previous site keep working as hash routes.
  if (CANONICAL) {
    const legacy = {
      '/leaderboard':'/#/leaderboard', '/me':'/#/rewards', '/quest':'/#/round', '/vault':'/#/vault',
      '/market':'/#/market', '/team':'/#/team', '/squad':'/#/squad',
    }[path.replace(/\/$/, '') || path];
    if (legacy) {
      // Language and theme belong in the top-level search for the app; other
      // route parameters stay after the hash. This keeps old links working.
      const params = new URLSearchParams(url.search);
      const top = new URLSearchParams();
      for (const key of ['lang', 'theme']) {
        if (params.has(key)) { top.set(key, params.get(key)); params.delete(key); }
      }
      const hashQuery = params.toString();
      const location = '/' + (top.toString() ? '?' + top.toString() : '') +
        legacy.slice(legacy.indexOf('#')) + (hashQuery ? '?' + hashQuery : '');
      return new Response(null, {status: 301, headers: {
        location, 'cache-control': 'public, max-age=3600',
        'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      }});
    }
  }
  if (request.method !== 'GET') return fail(405);
  if (path === '/api/config' || path === '/api/rounds') {
    const fresh = url.href === url.origin + path + '?fresh=1';
    if (!fresh && url.href !== url.origin + path) return fail(400);
    const privateHeaders = ['cookie','authorization','proxy-authorization','x-a9-session','x-telegram-init-data',
      'x-a9-admin-token','x-a9-admin-session','x-api-key','x-telegram-bot-api-secret-token'];
    const bypass = fresh || privateHeaders.some(name=>request.headers.has(name));
    try {
      const remote = await fetch(UPSTREAM + path + (bypass ? '?fresh=1' : ''), {
        method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      if (remote.status === 429 || remote.status === 503) {
        const wait = remote.headers.get('retry-after')?.trim();
        const date = new Date(wait);
        if (wait && (/^[0-9]+$/.test(wait) && Number.isSafeInteger(Number(wait)*1000) ||
            Number.isFinite(date.getTime()) && date.toUTCString() === wait)) headers['retry-after'] = wait;
      }
      if (!remote.ok || remote.status !== 200 || remote.redirected ||
          !/^application\/json(?:\s*;|$)/i.test(remote.headers.get('content-type') || '')) {
        return fail(remote.status >= 400 && remote.status <= 599 ? remote.status : 502);
      }
      // Only accept the bounded public policy issued by this API. No Set-Cookie,
      // auth headers or arbitrary upstream cache directives can cross the proxy.
      const policy = remote.headers.get('cache-control');
      if (!bypass && !remote.headers.has('set-cookie') &&
          policy === 'public, max-age=5, s-maxage=10, must-revalidate') {
        headers['cache-control'] = policy;
        headers.vary = privateHeaders.join(', ');
        const age = remote.headers.get('age');
        if (age && /^\d+$/.test(age)) headers.age = age;
      }
      return new Response(remote.body, { status: 200, headers });
    } catch {
      return fail(502);
    }
  }
  const [,doc,variant] = path.match(/^\/(greenpaper|terms|privacy)\/(en|light|en-light)\/$/) || [];
  // The previous site exposed /terms/ and /privacy/ (trailing slash). Keep both
  // forms working alongside the plain aliases.
  const docAlias = doc || path.match(/^\/(greenpaper|terms|privacy)\/$/)?.[1];
  const fixedPaper = doc === 'greenpaper' && PUBLIC.has(path);
  const page = fixedPaper ? path : docAlias ? (docAlias === 'greenpaper' ? '/greenpaper/' : '/'+docAlias)
    : ['/rules','/rules/','/redpaper','/redpaper/','/redpaper/index.html','/greenpaper','/greenpaper/index.html'].includes(path) ? '/greenpaper/' : path;
  if (!PUBLIC.has(page)) {
    if (path.startsWith('/api/') || !request.headers.get('accept')?.includes('text/html')) return fail(404);
    return new Response(NOT_FOUND, {status: 404, headers: {...headers, 'content-type':'text/html; charset=utf-8', 'cache-control':'no-store, no-transform'}});
  }
  // Never mix a still-open Mini client with another release's private views.
  if ((page==='/account-actions.js' || page==='/stake-actions.js' || page==='/vault-actions.js') && url.search!=='?v='+VERSIONS[page]) return fail(404);
  // Only the illustrated transaction bundle shares light and dark sources.
  // Keep the public URL and CSP, fetch a fixed path without client headers,
  // and never copy the dark asset's length, encoding or validators.
  const light = fixedPaper && LIGHT_PAPER && variant.endsWith('light');
  const en = variant === 'en-light';
  const source = light ? (en ? '/greenpaper/en/' : '/greenpaper/') : page;
  // Only allowlisted, public MP4s support seeking. No cookies, tokens,
  // arbitrary headers or query parameters are forwarded to asset storage.
  const clip = page.startsWith('/realm-clips/') && page.endsWith('.mp4');
  const range = clip && request.headers.get('range');
  const seek = range && /^bytes=(?:[0-9]{1,10}-[0-9]{0,10}|-[0-9]{1,10})$/.test(range);
  const asset = await env.ASSETS.fetch(new Request(url.origin + source,seek ? {headers:{range}} : {}));
  if (light) {
    if (asset.status !== 200 || asset.headers.get('content-type')?.split(';')[0] !== 'text/html') return fail(502);
    const html = await asset.text();
    if (!html.startsWith('<!doctype html><html lang="' + (en ? 'en' : 'zh-CN') + '" class="">')) return fail(502);
    return new Response(LIGHT_PAPER(html,en), {headers: {...headers,
      'content-type':'text/html; charset=utf-8', 'cache-control':assetCache(path,'text/html',url.search,200),
      'strict-transport-security':'max-age=31536000',
      'permissions-policy':'camera=(), microphone=(), geolocation=(), payment=()'}});
  }
  if (variant && !fixedPaper && asset.status === 200) {
    const html = readerView(await asset.text(),variant);
    return new Response(html,{headers:{...headers,'content-type':'text/html; charset=utf-8',
      'cache-control':'public, max-age=0, must-revalidate, no-transform'}});
  }
  const response = new Response(asset.body, asset);
  if (clip && (asset.status===200 || asset.status===206)) {
    response.headers.set('content-type','video/mp4');
    if (url.search==='?download=1') {
      response.headers.set('content-disposition','attachment; filename="A9-'+page.split('/').pop()+'"');
      response.headers.set('access-control-allow-origin','https://web.telegram.org');
    }
  }
  for (const key of ['content-security-policy', 'referrer-policy', 'x-content-type-options']) {
    response.headers.set(key, headers[key]);
  }
  response.headers.set('cache-control', assetCache(path, response.headers.get('content-type') || '', url.search, response.status));
  response.headers.set('strict-transport-security', 'max-age=31536000');
  response.headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  return response;
}

// Only the mainnet mini handler exposes these static files across origins.
async function serveMainnetMini(request, env) {
  const response = await serve(request, env);
  const path = new URL(request.url).pathname;
  if (!METADATA.has(path) || response.status !== 200) return response;
  const type = path.endsWith('.json') ? 'application/json' : 'image/png';
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== type) {
    return new Response(null, {status:502, headers:{'cache-control':'no-store'}});
  }
  response.headers.set('access-control-allow-origin', '*');
  response.headers.set('content-type', type === 'application/json' ? type + '; charset=utf-8' : type);
  return response;
}

// These classes belong to the demo market (js/market.js). Retain a rule if
// any selector might apply in the shipping shell, including shared lists.
// Work only on the flat, esbuild-minified declarations, never on source CSS.
const demoMarket = new Set((
  'card recipe input toolbar price pricing money tail precise wide order sort floor layout filters trades shelf trade ' +
  'fusion orders info label stage compact stock result network entry risk serial order-group order-title ticket gap ' +
  'remainder reveal opened upgrade merge award qty finish green lengthy'
).split(' ').map(name => 'm-' + name));

// Reviewed roots from the demo account, chart, and entry panels. Never infer
// removal from absence alone. The demo and read-only builders keep all rules.
const demoShell = new Set((
  'chart-toggle chart-head bounds growth plot section-head display-card stub-owner target-guide chart-source ' +
  'ticket-info ticket-phase ticket-stub entry-info entry-limit quest-target chart-label funds-top inspect-amount balance-number ' +
  'funds-figure valuation vesting-top claim-caption reward-number agenda payline figures stacked ' +
  'vault-passes vault-message empty-passes dim-label vault-sample guest-round guest-tag guest-copy ' +
  'guest-next ranking rank-count leader-bar pass-hour pass-goal'
).split(' '));

// Match only reviewed, literal class names. Consume the rest of each token
// as well so a shorter prefix (m-order) cannot hide m-order-group.
const demoPhone = [...demoMarket,...demoShell,...(
  'm-pager chart-type chart-guide mini-source entry-detail credit-tag pool-guide account-links ' +
  'big-card target-caption round-timing vault-info fusion-view replot stub ' +
  // The simulation board, its order book and linked demo account panels.
  // As above, keep any class used by the client, including dynamic prefixes.
  'world-desk world-panel world-links world-nav world-meta world-metrics world-offer world-line ' +
  'world-owner world-meter world-back world-book starter-info flow-bar flow-live flow-data ' +
  'flow-switch flow-figures flow-news flow-own flow-recent flow-trend joint-limits joint-link ' +
  'joint-strip joint-exact joint-squad vault-identity vault-tools squad-invitation ' +
  // Offline practice, progress chart, simulated T9 grants and market limits.
  // The live catalog, orders and limits use their own controls.
  'try-round get-pass quest-route progress-overview compact-price pool-fact time-progress ' +
  't9-switch starter-vault a9-receipts squad-self starter-turn catalog-terms box-choice box-stored ' +
  'm-demo m-limit m-limit-note m-availability joint-quote over-limit'
).split(' ')];
// Only js/live.js's public quest, squad and vault or testnet timing
// templates create these classes. Keep each one if a client uses it again.
const previewClasses = new Set(['vault-preview','unlock-split','public-squad','public-grid',
  'price-pair','round-summary','test-periods','standard-label']);
const demoNames = [...demoPhone,...previewClasses];
const demoTokens = new RegExp('(?:'+demoNames.join('|')+')[\\w-]*','g');
function demoUsage(...clients) {
  const seen = clients.flatMap(client => client.match(demoTokens) || []).join(' ');
  const dynamic = clients.flatMap(client => client.match(/\b[a-z][\w-]*-(?=\$\{|["'`]\s*\+)/g) || []);
  // Preserve the original market opt-out even inside a longer template token.
  if (clients.some(client => /m-(?:\$\{|["'`]\s*\+)/.test(client))) dynamic.push('m-');
  return name => seen.includes(name) || dynamic.some(prefix => name.startsWith(prefix));
}

export function transactionMarketStyles(css, client) {
  return stripDemoRules(css, demoUsage(client), demoMarket);
}

export function transactionShellStyles(css, client, phone = false) {
  return stripDemoRules(css, demoUsage(client), phone ? demoPhone : demoShell, phone);
}

function stripDemoRules(css, used, candidates, phone = false) {
  // Unknown syntax or a dynamically constructed prefix keeps the rule.
  if (css.includes('\\') || css.includes('/*')) return css;
  for (const [text] of css.matchAll(/"[^"]*"|'[^']*'/g)) if (/[{}]/.test(text)) return css;
  const unused = new Set([...candidates].filter(name => !used(name)));
  function demoOnly(selector) {
    if (!phone) return unused.has(/^\.([\w-]+)(?=[ >~+.:\[]|$)/.exec(selector)?.[1]);
    // Require a positive class, at the root or under a known parent.
    // Complex, negative and mixed selectors retain the original cascade.
    const preview = /^(?:\.(?:public-ticket|public-copy|claim-guide) )?\.([\w-]+)[\w. >+~:-]*$/.exec(selector)?.[1];
    if (previewClasses.has(preview)) return !used(preview);
    // Only recognized contexts. Ignore everything inside modifiers, including
    // negative conditions. Unrecognized modifiers and nested syntax fail closed.
    const chain = selector.replace(/^:where\(\[data-mini\]\) /,'')
      .replace(/^(?:#app (?=\.m-page\b)|#modal |#header \.top |main (?=\.quest-heading\b))/,'')
      .replace(/:(?:not|has|lang|nth-child)\([.:\w+-]+\)|:has\(#timer\)| #timer$|\[(?:data-level|aria-current|hidden|data-max="0")\]|\[(?:data-size|aria-pressed)=[\w-]+\]/g,' ');
    if (/^[\w. >+~:-]+$/.test(chain) && unused.has(/^a?\.([\w-]+)/.exec(chain)?.[1])) return true;
    if (!/^(?:\.(?:mini-round|public-ticket|m-page|m-phone|vault-info|m-pager|quest-grid|quest-heading|ranges|chart|expanded|quest-entry|sheet|claim|funds|squad|vault|offer|box-offer|bill-row|m-compact|m-live|record|collectible|loss-guide|trace)(?![\w-])|main +\.vault(?![\w-]))[\w. >+~:-]*$/.test(chain)) return false;
    return chain.match(/\.[\w-]+/g).some(token => unused.has(token.slice(1)));
  }
  // Commas inside a simple selector function do not separate rules. Ignore
  // the whole condition and only accept a required class outside it.
  return css.replace(/([^{}]+)\{[^{}]*\}/g, (rule, selectors) =>
    selectors.replace(/:(?:has|is|not)\([.:\w-]+(?:,[.:\w-]+)+\)/g,'').split(',').every(demoOnly) ? '' : rule);
}

// A pair has independent checkout builds. Reuse the expensive final cascade
// only for identical source sheets and exactly the same pruning decisions.
async function transactionSheets(files, cache) {
  const used = demoUsage(files.get('index.html'), files.get('live.js'), files.get('wallet.js'), ...actionModules.map(name=>files.get(name)||''));
  const key = [...shellSheets.map(name => files.get(name)), ...demoNames.map(used)];
  if (cache.key?.every((part, i) => key[i] === part)) return cache.output;
  files.set('market.css', stripDemoRules(files.get('market.css'), used, demoMarket));
  for (const name of ['style.css','account.css']) {
    files.set(name, stripDemoRules(files.get(name), used, demoShell));
  }
  const layers = shellSheets.map(name => {
    const css = files.get(name);
    if (!css || /@(import|namespace|charset)\b/i.test(css)) throw Error('Review stylesheet: ' + name);
    return css;
  });
  // Pruning can leave empty media blocks. Remove them with the CSS parser.
  cache.output = await Promise.all([
    compactStyle(stripDemoRules(layers.join(''), used, demoPhone, true)),compactStyle(illustratedStyle),
  ]);
  cache.key = key;
  return cache.output;
}

// Called only after the transaction graph and its dependency checks complete.
// Fingerprint leaves first so CSS and JS hashes cover their final nested URLs.
export async function versionAssets(files, cache = {}, prune = css => css) {
  const versions = Object.create(null);
  const record = name => {
    versions['/'+name] = createHash('sha256').update(files.get(name)).digest('hex').slice(0,16);
  };
  for (const name of files.keys()) {
    if (/^(?:fonts\/[\w-]+\.woff2|(?:foil|chests)\/[\w-]+\.(?:avif|webp)|chests\/motion\.css|wallet\.js|poster-art\.js|(?:account|stake|vault)-actions\.js|greenpaper\/reader\.js)$/.test(name)) record(name);
  }
  // Production only. Fingerprint the shared geometry first, then the scene
  // module. Its preload, first custom element and replay must all use one URL.
  if (files.has('box-film/scenes.js')) {
    const url=name=>'./'+name+'.js?v='+versions['/box-film/'+name+'.js'];
    const attach=(source,dependency)=>{
      const file='box-film/'+source+'.js', code=String(files.get(file));
      const token="'./"+dependency+".js'";
      // The second surface may already be sharing a stamped module.
      const updated=code.replace(token,"'"+url(dependency)+"'");
      if (!updated.includes("'"+url(dependency)+"'")) throw Error('Review card dependency in '+file);
      files.set(file,updated);
    };
    record('box-film/plate.js');
    for(const file of ['scenes','crystal','player']) attach(file,'plate');
    record('box-film/scenes.js');
    attach('player','scenes');
    files.set('index.html',files.get('index.html').replace(/<html\b[^>]*>/,tag=>
      tag.slice(0,-1)+' data-worlds="'+versions['/box-film/scenes.js']+'">'));
  }
  // Keep external metadata and URLs with their own query strings untouched.
  const stamp = text => text.replace(/(url\(["']?|(?:src|srcset|href|data-art|data-rare)=["']|import\(["'])(\.\/|\/)?([\w./-]+)(?=["')])/g,
    (match, prefix, base, path) => versions['/'+path] ? match+'?v='+versions['/'+path] : match);
  // These sheets share a base URL. Preserve their exact order and all media
  // rules. The four reader variants share their own sheet with root URLs.
  const [shell,reader] = await transactionSheets(files,cache);
  // The same local mark is also a CSS background. Match its request mode so
  // the browser can reuse the header's image without a second transfer.
  for (const name of ['index.html','live.js']) {
    const markup = files.get(name);
    files.set(name, markup.replace(/<img crossorigin (?=(?:alt="" )?src="mark\.svg")/g, '<img '));
  }
  for (const name of shellSheets) if (name !== 'live.css') files.delete(name);
  files.set('live.css',prune(shell));
  files.set(readerSheet,reader + (cache.readability || ''));
  // Terms and privacy use one root-relative cascade, including their translated
  // and light variants. Keep standalone documents inline on read-only builds.
  const legal = files.get('terms.html').match(/<style>([^]*?)<\/style>/);
  if (!legal?.[1] || !files.get('privacy.html').includes(legal[0])) throw Error('Review policy stylesheet');
  files.set(policySheet,legal[1] + (cache.readability || ''));
  // Bind the literal import and its retry path to the same reviewed bytes.
  for (const name of actionModules) {
    if (!files.has(name)) continue;
    const version=versions['/'+name];
    const parts=files.get('live.js').split('"./'+name+'"');
    if (!version || parts.length!==3) throw Error('Review lazy module URLs for '+name);
    files.set('live.js',parts.join('"./'+name+'?v='+version+'"'));
  }
  if (files.has('poster-art.js')) {
    const url='./poster-art.js?v='+versions['/poster-art.js'];
    const parts=files.get('live.js').split('"./poster-art.js"');
    if (parts.length!==3 || !versions['/poster-art.js']) throw Error('Review poster module URLs');
    // Match the image cache keys used by live.css and the quest preload.
    // Only literal local artwork is eligible. Preserve URLs with queries.
    const code=parts.join('"'+url+'"').replace(/"(\/(?:foil\/(?:crystal|deal)|chests\/(?:cases|realm-\d+))\.webp)"/g,(_,path)=>{
      if (!versions[path]) throw Error('Missing poster image: '+path);
      return '"'+path+'?v='+versions[path]+'"';
    });
    files.set('live.js',code);
  }
  for (const name of ['live.css',readerSheet,policySheet,'live.js']) {
    files.set(name,stamp(String(files.get(name))));
    record(name);
  }
  const wallet = '"./wallet.js?v=' + versions['/wallet.js'] + '"';
  if (!files.get('live.js').includes('import('+wallet+')') || !files.get('live.js').includes('.href='+wallet))
    throw Error('Review wallet import and preload URLs');
  for (const [name,bytes] of files) {
    if (!name.endsWith('.html')) continue;
    let html = String(bytes);
    if (name === 'index.html') {
      if (!html.includes(shellLinks)) throw Error('Review shell stylesheets');
      // Let the early public requests start before the larger JS transfer.
      // The async controller sits below all the nodes it needs.
      const print=files.has('foil/deal.webp')
        ? 'data-art="./foil/deal.webp" data-rare="./foil/rare.webp"'
        : 'data-art="./foil/crystal.webp"';
      html = html.replace('<script>', '<link rel="preload" href="./live.css" as="style">\n<script '+print+'>')
        .replace(shellLinks, '')
        .replace('</script>', '</script>\n'+stylesheet('./live.css')+'\n<link rel="modulepreload" href="./live.js">')
        .replace('<script type="module" src="./live.js"', '<script async type="module" src="./live.js"');
    } else if (name === 'terms.html' || name === 'privacy.html') {
      html = html.replace(legal[0], stylesheet('/' + policySheet));
    } else if (name.startsWith('greenpaper/')) {
      const inline = '<style>' + illustratedStyle + '</style>';
      if (!html.includes(inline)) throw Error('Review reader stylesheet');
      html = html.replace(inline, stylesheet('/' + readerSheet));
    }
    files.set(name,stamp(html));
  }
  return versions;
}

export function releaseWorker(network, surface = 'web', versions = {}) {
  return workerParts(network, surface, versions).join('');
}

// Keep the policy and URL declarations as auditable JSON on their own lines.
export function workerParts(network, surface, versions, lightPaper = null) {
  if (!Object.hasOwn(upstreams, network)) throw new Error('Unknown release network');
  if (!['mini', 'web'].includes(surface)) throw new Error('Unknown release surface');
  const assets = assetsFor(network, surface);
  const published = Object.hasOwn(versions, '/' + readerSheet)
    ? [...assets.filter(name => !shellSheets.includes(name) || name === 'live.css'), readerSheet, policySheet]
    : assets;
  const paths = ['/', '/greenpaper/', '/terms', '/privacy', ...published.map(name => '/' + name.replace(/^(greenpaper\/[^/]+\/)index\.html$/, '$1'))];
  const canonical = assets === officialAssets ? 'https://a9.lat' : null;
  const handler = assets === mainnetMiniAssets
    ? 'const METADATA = new Set(' + JSON.stringify(metadataFiles.map(name => '/' + name)) + ');\n'
      + serve.toString() + '\nexport default { fetch: ' + serveMainnetMini.toString() + ' };\n'
    : 'export default { fetch: ' + serve.toString() + ' };\n';
  const settings = 'const NOT_FOUND = ' + JSON.stringify(notFound) + ';\nconst CANONICAL = ' + JSON.stringify(canonical)
    + ';\nconst VERSIONS = ' + JSON.stringify(versions)
    + ';\nconst PUBLIC = new Set(' + JSON.stringify(paths) + ');\nconst CSP = ' + JSON.stringify(policy)
    + ';\nconst UPSTREAM = ' + JSON.stringify(upstreams[network]) + ';\n';
  const paper = 'const LIGHT_PAPER = ' + (lightPaper ? lightPaper.toString() : 'null') + ';\n';
  return [settings, paper + readerView.toString() + '\n' + assetCache.toString() + '\n' + handler];
}

// Bound file operations and preserve input order. Finish every in-flight
// write before reporting an error so cleanup cannot race a late write.
async function mapFiles(files, run) {
  const results = [];
  const limit = 8;
  for (let i = 0; i < files.length; i += limit) {
    const batch = files.slice(i, i + limit).map(run);
    for (const item of await Promise.allSettled(batch)) {
      if (item.status === 'rejected') throw item.reason;
      results.push(item.value);
    }
  }
  return results;
}

// No channel-specific HTML, permissions or API endpoints in this map.
// Build once per pair. A new invocation always rereads the source tree.
export async function commonAssetsFor(network) {
  const [assetsByName, legal] = await Promise.all([
    mapFiles([...resources, 'account.css'], async name => {
      let bytes = await source(name === 'account.css' ? 'js/account.css' : name);
      if (name === 'style.css') bytes = await shellStyles(bytes);
      return [name, name.endsWith('.css') ? await compactStyle(bytes) : bytes];
    }),
    policies(network),
  ]);
  const files = new Map(assetsByName);
  files.set('a9.webmanifest',manifest(network));
  for (const [name,html] of legal) files.set(name,html);
  if (network === 'mainnet') await addIllustratedPaper(files, transform);
  else {
    files.set(readerCover, await source(readerCover));
    files.set('greenpaper/index.html', withReadingLinks(await greenpaper(network)));
  }
  files.set('404.html', notFound);
  return files;
}

export async function collectAssets({out, network, surface}, buildClient, shared) {
  if (!out?.trim() || !['testnet', 'mainnet'].includes(network) || !['mini', 'web'].includes(surface)) {
    throw new Error('Expected --out <new directory> --network testnet|mainnet --surface mini|web');
  }
  // Build only the selected client graph. Transaction and QA supply their own
  // checked entries and never use the read-only worker.
  const [base, live, index] = await Promise.all([
    shared ?? commonAssetsFor(network),
    buildClient ? buildClient() : bundle(network, surface),
    source('index.html'),
  ]);
  const files = new Map(base);
  files.set('live.js', live);
  files.set('index.html', page(String(index),network,surface));
  const assets = assetsFor(network, surface);
  const closed = network === 'testnet' || surface === 'mini';
  const official = assets === officialAssets;
  files.set('robots.txt', official
    ? 'User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ' + officialUrl + 'sitemap.xml\n'
    : 'User-agent: *\nDisallow: ' + (closed ? '/' : '/api/') + '\n');
  if (official) {
    files.set('sitemap.xml', sitemap());
    files.set('share/a9-mainnet-1200x630.png', await source('share/a9-mainnet-1200x630.png'));
  }
  if (assets === mainnetMiniAssets) await addMainnetMetadata(files);
  if (files.size !== assets.length || !assets.every(name => files.has(name))) throw new Error('Unexpected release assets');
  if (!buildClient) {
    // The read-only network button has text only. Avatar-only compact rules would hide it.
    files.set('live.css', files.get('live.css') +
      '#header .top .locale{min-width:44px}@media(max-width:380px){#header .top .account{font-size:11px;padding-inline:6px;min-width:44px}}\n');
    files.set('_worker.js', releaseWorker(network, surface));
  }
  return files;
}

export async function release({out, network, surface}) {
  return writeTree(await collectAssets({out, network, surface}),out,network,surface);
}

export async function writeTree(files,out,network,surface,previous) {
  const dir = resolve(out);
  await mkdir(dir); // Existing output directories, including symlinks, must never be updated.
  try {
    const inputs = new Set();
    const pending = [...files].map(([name, bytes]) => {
      const shared = previous?.files.get(name) === bytes;
      let input = shared ? previous.dir : origins.get(bytes);
      // Exporting one buffer under two names must not create a hard link.
      if (!shared && inputs.has(input)) input = undefined;
      if (input) inputs.add(input);
      return {file:join(dir,name), bytes, name, input, shared};
    });
    const folders = new Set(pending.map(({file}) => dirname(file)));
    folders.delete(dir);
    for (const path of folders) await mkdir(path, {recursive: true});
    // Node may silently copy on APFS even with COPYFILE_FICLONE. Clone the
    // sibling directory and raw assets in one batch, with distinct inodes.
    // Colliding input basenames and non-siblings use ordinary file copies.
    let staged;
    if (process.platform === 'darwin' && inputs.size && (!previous || dirname(previous.dir) === dirname(dir)) &&
        new Set([...inputs].map(path=>basename(path).toLowerCase())).size === inputs.size) {
      const {execFile} = await import('node:child_process');
      const {promisify} = await import('node:util');
      staged = await realpath(await mkdtemp(join(dir, '.assets-')));
      await promisify(execFile)('/bin/cp', ['-cR', ...inputs, staged]);
    }
    await mapFiles(pending, async ({file, bytes, name, input, shared}) => {
      if (!input) return writeFile(file, bytes, {flag:'wx'});
      // Reject an unexpected symlink before either linking or cloning.
      const copy = staged ? join(staged, basename(input), shared ? name : '')
        : shared ? join(realpathSync.native(input),name) : input;
      if (realpathSync.native(copy) !== copy || !lstatSync(copy).isFile()) throw Error('Invalid shared asset: ' + name);
      if (staged) linkSync(copy, file);
      else await copyFile(copy, file, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if (!(await readFile(file)).equals(typeof bytes === 'string' ? Buffer.from(bytes) : bytes))
        throw Error('Shared release asset changed: ' + name);
    });
    if (staged) await rm(staged, {recursive: true});
  } catch (error) {
    await rm(dir, {recursive: true, force: true});
    throw error;
  }
  return { network, surface, files: files.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = Object.fromEntries(['out', 'network', 'surface'].map(k => [k, {type:'string', multiple:true}]));
  const {values} = parseArgs({options});
  if (Object.keys(options).some(k => values[k]?.length !== 1)) throw new Error('Supply --out, --network and --surface exactly once');
  const args = Object.fromEntries(Object.entries(values).map(([k,v]) => [k,v[0]]));
  const result = await release(args);
  const kind = args.network === 'testnet' ? 'readonly-testnet' : (args.surface === 'mini' ? 'readonly-mini' : 'readonly-web');
  const { manifest, manifestPath } = await writeReleaseManifest({ dir: resolve(args.out), kind, network: args.network, surface: args.surface });
  console.log(JSON.stringify({ ...result, version: manifest.version, treeSha256: manifest.treeSha256, manifest: manifestPath }));
}
