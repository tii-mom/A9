// Local browser preview of an exported Pages tree. Never forward client credentials.
import { once } from 'node:events';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assetsFor, releaseWorker } from './release.mjs';

const host = '127.0.0.1';
const types = {
  '.csv':'text/csv; charset=utf-8',
  '.xml':'application/xml; charset=utf-8',
  '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.txt':'text/plain; charset=utf-8', '.svg':'image/svg+xml', '.ico':'image/x-icon', '.avif':'image/avif', '.webp':'image/webp', '.woff2':'font/woff2',
  '.webmanifest':'application/manifest+json; charset=utf-8',
  '.json':'application/json; charset=utf-8', '.png':'image/png',
};
const aliases = new Map([
  ...['en','light','en-light'].map(v => ['/greenpaper/'+v+'/', '/greenpaper/'+v+'/index.html']),
  ['/', '/index.html'], ['/terms', '/terms.html'], ['/privacy', '/privacy.html'],
  ['/greenpaper/', '/greenpaper/index.html'],
]);

async function loadRelease(dir) {
  if (!dir || !(await lstat(dir)).isDirectory()) throw Error('Invalid release directory');
  const root = await realpath(dir);
  const load = async name => {
    const path = join(root, name);
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw Error('Invalid release file');
    return readFile(path);
  };
  const exported = await load('_worker.js');
  const target = [['testnet','mini'], ['testnet','web'], ['mainnet','mini'], ['mainnet','web']]
    .find(args => exported.equals(Buffer.from(releaseWorker(...args))));
  if (!target) throw Error('Unexpected release worker');
  const source = releaseWorker(...target);
  // Execute the locally generated Pages handler, never a script from the supplied directory.
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
  const assets = new Map();
  for (const name of assetsFor(...target)) {
    const type = types[extname(name)];
    if (!type) throw Error('Unsupported asset');
    assets.set('/' + name, { type, bytes: await load(name) });
  }
  const env = { ASSETS: { fetch(request) {
    const path = new URL(request.url).pathname;
    const file = assets.get(aliases.get(path) ?? path);
    if (!file) return new Response(null, { status: 404 });
    return new Response(file.bytes, { headers: { 'content-type': file.type } });
  } } };
  return request => worker.fetch(request, env);
}

export async function startPreview({ dir, port }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid port');
  const handle = await loadRelease(dir);
  const server = createServer(async (req, res) => {
    const fail = status => {
      res.writeHead(status, { 'content-type':'application/json', 'cache-control':'no-store', 'x-content-type-options':'nosniff' });
      res.end('{"ok":false}');
    };
    try {
      const authority = host + ':' + req.socket.localPort;
      const origin = 'http://' + authority;
      if (req.headersDistinct.host?.length !== 1 || req.headers.host !== authority) return fail(403);
      if (req.method !== 'GET') return fail(405);
      const path = req.url.split('?', 1)[0];
      if (!/^\/[a-zA-Z0-9_./-]*$/.test(path) || path.includes('//') || path.split('/').some(s => s === '.' || s === '..')
          || req.url.includes('#') || req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
        return fail(400);
      }
      if (path.startsWith('/api/') && ((req.headers.origin && req.headers.origin !== origin)
        || req.headers['sec-fetch-site'] === 'cross-site')) return fail(403);
      const response = await handle(new Request(origin + req.url, {
        headers: { accept: req.headers.accept || '*/*' },
      }));
      // The exported site answers with same-origin 301 canonical redirects; never
      // relay an upstream redirect or an external location through the preview.
      const redirect = response.status === 301 || response.status === 308;
      if ((response.status >= 300 && response.status < 400 && !redirect)
          || (redirect && !String(response.headers.get('location') || '').startsWith('/'))) return fail(502);
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(body);
    } catch {
      fail(502);
    }
  });
  server.listen(port, host);
  await once(server, 'listening');
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      dir: { type:'string', multiple:true }, port: { type:'string', multiple:true },
    } });
    if (values.dir?.length !== 1 || values.port?.length !== 1 || !/^[1-9]\d{0,4}$/.test(values.port[0])) throw Error();
    const server = await startPreview({ dir: values.dir[0], port: Number(values.port[0]) });
    console.log('http://' + host + ':' + server.address().port + '/');
  } catch {
    console.error('Preview unavailable. Check the release, port and arguments: --dir <release> --port <port>');
    process.exitCode = 1;
  }
}
