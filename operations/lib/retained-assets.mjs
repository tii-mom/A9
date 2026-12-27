// Offline staging adapter. Construct a fresh registry before swapping the active
// shell. This never forwards a request, executes an input worker or parses cookies.
import { extname } from 'node:path';
import { readReleaseSnapshot, sha256Hex } from '../../packages/pulse/release-manifest.mjs';

const types = {
  '.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml',
  '.woff2':'font/woff2', '.avif':'image/avif', '.webp':'image/webp', '.ico':'image/x-icon',
};
const reject = status => new Response(null, {
  status, headers:{ 'cache-control':'no-store', 'x-content-type-options':'nosniff' }
});

// expectedTree must come from the reviewed release list, never from the
// requested path, a response header or a freshly generated sidecar alone.
export async function collectAssets({dir, surface, network, expectedTree}) {
  // Use only the bytes hashed in this scan. Reopening the tree after the
  // approval check would need a second read and verification for every asset.
  const {manifest:actual, contents} = await readReleaseSnapshot(
    {dir, surface, network, kind:'transactions-'+surface},
    path => path === 'index.html' || Object.hasOwn(types,extname(path))
  );
  if (actual.treeSha256 !== expectedTree) throw Error('unapproved release tree');
  const allowed = new Map(actual.files.map(file => ['/'+file.path, file.sha256]));
  function read(path) {
    const bytes = contents.get(path.slice(1));
    if (!bytes) throw Error('unlisted release file');
    return bytes;
  }
  const worker = read('/_worker.js').toString();
  const versions = JSON.parse(worker.match(/^const VERSIONS = (.+);$/m)?.[1] ?? 'null');
  if (!versions?.['/live.js'] || !versions['/wallet.js']) throw Error('incomplete asset list');
  for (const path of ['/mark.svg','/favicon.ico']) versions[path] = allowed.get(path).slice(0,12);

  const entries = [];
  for (const [path,version] of Object.entries(versions)) {
    const sha = allowed.get(path);
    const type = types[extname(path)];
    if (!type || !/^\/(?:[\w-]+\/)*[\w-]+\.[a-z0-9]+$/.test(path) ||
        /^\/(?:api|auth)\//.test(path) || !sha || typeof version !== 'string' ||
        ![12,16].includes(version.length) || !sha.startsWith(version)) throw Error('invalid asset '+path);
    entries.push({path, version, type, sha, bytes:read(path)});
  }
  const html = read('/index.html');
  const script = read('/live.js');
  if (!html.includes('live.js?v='+versions['/live.js']) ||
      !script.includes('wallet.js?v='+versions['/wallet.js'])) throw Error('unbound entrypoint');
  return {surface,network,tree:expectedTree,htmlSha:allowed.get('/index.html'),entries};
}

export function retainedRouter({origin,surface,network,releases}) {
  const base = new URL(origin);
  if (base.origin !== origin || !releases.length) throw Error('invalid registry');
  const rows = new Map();
  const bodies = new Map();
  const paths = new Set();
  const shells = new Set();
  for (const release of releases) {
    if (release.surface !== surface || release.network !== network) throw Error('mixed surfaces or networks');
    if (!release.entries.length) throw Error('empty release');
    if (release.htmlSha) shells.add(release.htmlSha);
    for (const {path,version,sha,type,bytes} of release.entries) {
      const target = path+'?v='+version;
      const previous = rows.get(target);
      if (previous && previous.sha !== sha) throw Error('ambiguous version');
      if (sha256Hex(bytes) !== sha || !sha.startsWith(version)) throw Error('asset integrity');
      paths.add(path);
      // Check each release independently above, then isolate a single copy
      // per full digest even if multiple versions or URLs refer to it.
      if (!bodies.has(sha)) bodies.set(sha,Buffer.from(bytes));
      rows.set(target, {sha,type,bytes:bodies.get(sha)});
    }
  }
  return {
    shell(html, sourceHeaders = {}) {
      // Unknown / retired document: no scripts or payment controls, even if
      // the browser still has a warm immutable copy of its entrypoint.
      const known = shells.has(sha256Hex(html));
      const body = known ? recoveryShell(html) :
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>A9</title><p role="alert">页面版本不可用，请勿重复付款。请刷新后核对原订单。<a href="/?lang=zh#/vault">重新打开金库</a></p></html>';
      const headers = new Headers({'content-type':'text/html; charset=utf-8',
        'cache-control':'no-store, no-transform','x-content-type-options':'nosniff'});
      const original = new Headers(sourceHeaders);
      for (const key of ['content-security-policy','permissions-policy','referrer-policy','strict-transport-security']) {
        if (original.has(key)) headers.set(key,original.get(key));
      }
      return new Response(body,{status:known ? 200 : 503,headers});
    },
    routes:[...rows].map(([target,{sha}]) => ({target,sha})),
    // Bind one instance to each listener. Pass the raw request target before
    // query decoding. A null result means delegate to the active business router.
    serve({host,method,target}) {
      if (host !== base.host) return reject(421);
      let url;
      try { url = new URL(target,origin); } catch { return reject(404); }
      if (url.origin !== origin || url.pathname+url.search !== target) return reject(404);
      const path = url.pathname;
      if (path.startsWith('/api/') || path.startsWith('/auth/')) return null;
      const row = rows.get(target);
      if (!row) {
        // Unversioned decorative images and the documentation reader belong
        // to the active site. Never fall back to its current payment scripts.
        if (((paths.has(path) || Object.hasOwn(types,extname(path))) && url.search) ||
            (/\.(js|css)$/i.test(path) && path !== '/greenpaper/reader.js')) return reject(404);
        return null;
      }
      if (method !== 'GET') return reject(405);
      return new Response(row.bytes,{headers:{
        'content-type':row.type,'x-content-type-options':'nosniff',
        'cache-control':'public, max-age=31536000, immutable, no-transform',
        'content-security-policy':"default-src 'none'; frame-ancestors 'none'",
        'referrer-policy':'no-referrer','cross-origin-resource-policy':'same-origin',
      }});
    },
  };
}

// Optional new shell only. An old already-issued HTML cannot acquire this hint.
// The app replaces #header on boot. The delayed, inert fallback survives even
// if no JS can run. Anchor retains the existing origin and goes to order history.
function recoveryShell(html) {
  const marker = '<header id="header">';
  if (html.split(marker).length !== 2) throw Error('unexpected shell');
  return html.replace(marker, marker +
    '<style>@keyframes a9wait{to{visibility:visible}}#a9wait{visibility:hidden;animation:a9wait 0s 4s forwards;position:fixed;inset:15% 6% auto;z-index:9999;padding:20px;background:#101615;color:white}#a9wait a{color:#78ee82}</style>'+
    '<section id="a9wait" role="alert">页面未完成加载，请勿重复付款。请刷新后核对原订单。<a href="/?lang=zh#/vault">重新打开金库</a></section>');
}
