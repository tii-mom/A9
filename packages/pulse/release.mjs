import {installImages, installHead, manifest} from './pwa.mjs';
import {reader, withReadingLinks, iconLinks} from './reader.mjs';
import {policyPage} from './policy.mjs';
import {addIllustratedPaper, illustratedAssets} from './illustrated/build.mjs';
import {mainnetDocument} from './c-docs.mjs';
import { writeReleaseManifest } from './release-manifest.mjs';
// Build a self-contained Cloudflare Pages directory. No deployment or runtime credentials.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
const { build, transform } = createRequire(import.meta.url)('../../.github/ci-tools/node_modules/esbuild');
const root = fileURLToPath(new URL('.', import.meta.url));
const upstreams = {
  testnet: 'https://a9-readonly-20261212-62e4e24.pages.dev',
  mainnet: 'https://api.a9.lat',
};
const modules = new Set(['experience', 'live', 'live-market', 'install', 'round-guide', 'public-data', 'route-metadata', 'money', 'icons', 'primitives'].map(name => 'js/' + name + '.js'));
const resources = [
  ...installImages,
  'style.css', 'market.css', 'live.css', 'live-market.css', 'mark.svg', 'favicon.ico', 'avatar.svg', 'foil/greenpaper.webp',
  'fonts/Rubik-OFL.txt', 'fonts/rubik-ui.woff2',
  ...['foil/levels', 'foil/round', 'foil/crest', 'foil/mint', 'chests/cases'].flatMap(base => [base + '.avif', base + '.webp']),
];
export const releaseAssets = Object.freeze([...resources, 'a9.webmanifest', 'account.css', 'live.js', 'index.html',
  'terms.html', 'privacy.html', 'greenpaper/index.html', '404.html', 'robots.txt']);
// The public official site adds only crawler and share metadata. The app tree itself is unchanged.
const tokenIcon = 'assets/token/a9-token-2048.png';
const metadataFiles = ['a9.json', 'tonconnect-manifest.json', tokenIcon];
const mainnetAssets = Object.freeze([...releaseAssets.filter(name => name !== 'greenpaper/index.html'), ...illustratedAssets]);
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
const early = readFileSync(new URL('./js/early-read.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
if (/<\/script/i.test(early)) throw Error('Review public read script');
const hash = createHash('sha256').update(early).digest('base64');
const policy = "default-src 'none'; script-src 'self' 'sha256-"+hash+"'; connect-src 'self'; manifest-src 'self'; worker-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

async function source(path) {
  const file = resolve(root, path);
  if (await realpath(file) !== file) throw new Error('Unexpected symlink in release inputs');
  return readFile(file);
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
  const result=await transform(css,{loader:'css',minify:true,charset:'utf8',target:'es2022'});
  if(result.warnings.length) throw Error(result.warnings[0].text);
  return result.code;
}

async function bundle(network, surface) {
  const result = await build({
    absWorkingDir: root, entryPoints: ['js/live.js'], bundle: true, minify: true, write: false,
    format: 'esm', target: 'es2022', charset: 'utf8', metafile: true,
    define: { __A9_NETWORK__: JSON.stringify(network), __A9_SURFACE__: JSON.stringify(surface) },
  });
  for (const [file, meta] of Object.entries(result.metafile.inputs)) {
    if (!modules.has(file) || meta.imports.some(i => i.external)) throw new Error('Unapproved live dependency: ' + file);
  }
  const code = result.outputFiles[0].text;
  if (result.outputFiles.length !== 1 || !code.includes('/api/config') || !code.includes('/api/rounds') ||
      /\bimport\s*\(|__A9_(?:NETWORK|SURFACE)__|demo-(?:data|history|market)|sendTransaction\b/.test(code)) {
    throw new Error('Unexpected live bundle');
  }
  return code;
}

const officialTitle = 'A9 · 涨价解锁协议 · Price-Unlock on TON';
const officialDescription = 'A9 是基于 TON 的涨价解锁挑战：锁仓 24 小时，冲价 12 小时，12 段中至少 8 段均价达到目标价即可通关。查看玩法规则、本金损失风险、70 亿 A9 奖励池的达标释放条件与 14 天逐秒解锁机制。';
const officialDescriptionEn = 'A9 is a price-unlock challenge on TON: stake for 24 hours, then a 12-hour price challenge where at least 8 of 12 intervals must reach the target price. Read the rules, principal-loss risks, and how the 7B A9 reward pool is released and unlocked over 14 days.';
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
<meta property="og:title" content="A9 · 涨价解锁协议">
<meta property="og:description" content="${officialDescription}">
<meta property="og:url" content="${officialUrl}">
<meta property="og:image" content="${officialUrl}share/a9-mainnet-1200x630.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="A9 · Price-Unlock on TON">
<meta property="og:locale" content="zh_CN">
<meta property="og:locale:alternate" content="en_US">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:site" content="@A9_Ton">
<meta name="twitter:title" content="A9 · 涨价解锁协议">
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
<title>${official ? officialTitle : 'A9 · Pulse'}</title>
${iconLinks}
${official ? officialHead() + '\n' : ''}${installHead(network)}
<link rel="preload" href="./fonts/rubik-ui.woff2" as="font" type="font/woff2" crossorigin>
${['style', 'market', 'account', 'live', 'live-market'].map(name => '<link rel="stylesheet" href="./' + name + '.css">').join('\n')}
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
  const asset = await env.ASSETS.fetch(new Request(url.origin + page));
  if (variant && !fixedPaper && asset.status === 200) {
    const html = readerView(await asset.text(),variant);
    return new Response(html,{headers:{...headers,'content-type':'text/html; charset=utf-8',
      'cache-control':'public, max-age=0, must-revalidate, no-transform'}});
  }
  const response = new Response(asset.body, asset);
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

// Called only after the transaction graph and its dependency checks complete.
// Fingerprint leaves first so CSS and JS hashes cover their final nested URLs.
export function versionAssets(files) {
  const versions = Object.create(null);
  const record = name => {
    versions['/'+name] = createHash('sha256').update(files.get(name)).digest('hex').slice(0,16);
  };
  for (const name of files.keys()) {
    if (/^(?:fonts\/[\w-]+\.woff2|(?:foil|chests)\/[\w-]+\.(?:avif|webp)|wallet\.js)$/.test(name)) record(name);
  }
  // Keep external metadata and URLs with their own query strings untouched.
  const stamp = text => text.replace(/(url\(["']?|(?:src|srcset|href|data-art)=["']|import\(["'])(\.\/|\/)?([\w./-]+)(?=["')])/g,
    (match, prefix, base, path) => versions['/'+path] ? match+'?v='+versions['/'+path] : match);
  for (const name of ['style.css','market.css','account.css','live.css','live-market.css','live.js']) {
    files.set(name,stamp(String(files.get(name))));
    record(name);
  }
  if (!files.get('live.js').includes('import("./wallet.js?v='+versions['/wallet.js']+'")'))
    throw Error('Review lazy wallet URL');
  for (const [name,bytes] of files) {
    if (!name.endsWith('.html')) continue;
    let html = String(bytes);
    if (name === 'index.html') {
      html = html.replace('<script>','<script data-art="./foil/round.avif">')
        .replace('<link rel="stylesheet"', '<link rel="preload" as="style" href="./live.css">\n'+
          '<link rel="modulepreload" href="./live.js">\n<link rel="stylesheet"');
    }
    files.set(name,stamp(html));
  }
  return versions;
}

export function releaseWorker(network, surface = 'web', versions = {}) {
  if (!Object.hasOwn(upstreams, network)) throw new Error('Unknown release network');
  if (!['mini', 'web'].includes(surface)) throw new Error('Unknown release surface');
  const assets = assetsFor(network, surface);
  const paths = ['/', '/greenpaper/', '/terms', '/privacy', ...assets.map(name => '/' + name.replace(/^(greenpaper\/[^/]+\/)index\.html$/, '$1'))];
  const canonical = assets === officialAssets ? 'https://a9.lat' : null;
  const handler = assets === mainnetMiniAssets
    ? 'const METADATA = new Set(' + JSON.stringify(metadataFiles.map(name => '/' + name)) + ');\n'
      + serve.toString() + '\nexport default { fetch: ' + serveMainnetMini.toString() + ' };\n'
    : 'export default { fetch: ' + serve.toString() + ' };\n';
  return 'const NOT_FOUND = ' + JSON.stringify(notFound) + ';\nconst CANONICAL = ' + JSON.stringify(canonical)
    + ';\nconst VERSIONS = ' + JSON.stringify(versions)
    + ';\nconst PUBLIC = new Set(' + JSON.stringify(paths) + ');\nconst CSP = ' + JSON.stringify(policy)
    + ';\nconst UPSTREAM = ' + JSON.stringify(upstreams[network]) + ';\n' + readerView.toString() + '\n'
    + assetCache.toString() + '\n' + handler;
}

export async function collectAssets({out, network, surface}) {
  if (!out?.trim() || !['testnet', 'mainnet'].includes(network) || !['mini', 'web'].includes(surface)) {
    throw new Error('Expected --out <new directory> --network testnet|mainnet --surface mini|web');
  }
  const files = new Map();
  for (const file of resources) files.set(file, await source(file));
  files.set('style.css', await shellStyles(files.get('style.css')));
  files.set('account.css', await source('js/account.css'));
  for (const [name,content] of files) {
    if(name.endsWith('.css'))files.set(name,await compactStyle(content));
  }
  files.set('live.js', await bundle(network, surface));
  files.set('index.html', page(String(await source('index.html')),network,surface));
  files.set('a9.webmanifest',manifest(network));
  for (const [name,html] of await policies(network)) files.set(name,html);
  if (network === 'mainnet') addIllustratedPaper(files);
  else files.set('greenpaper/index.html', withReadingLinks(await greenpaper(network)));
  files.set('404.html', notFound);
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
  files.set('_worker.js', releaseWorker(network, surface));
  return files;
}

export async function release({out, network, surface}) {
  return writeTree(await collectAssets({out, network, surface}),out,network,surface);
}

export async function writeTree(files,out,network,surface) {
  const dir = resolve(out);
  await mkdir(dir); // Existing output directories, including symlinks, must never be updated.
  try {
    for (const [name, bytes] of files) {
      const file = join(dir, name);
      await mkdir(dirname(file), {recursive: true});
      await writeFile(file, bytes, {flag: 'wx'});
    }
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
