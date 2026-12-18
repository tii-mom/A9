#!/usr/bin/env node
// Local-only workerd/D1 candidate. No credentials, wallet access or outbound network.
import { createServer } from 'node:http';
import { readFile, mkdir, open, unlink } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateLocalCandidate } from './lib/local-candidate-migrations.mjs';
import { createHash } from 'node:crypto';
import { verifyV15Artifacts, V17_ROOT } from './lib/v15-core.mjs';
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const appRoot = resolve(root, 'a9-mini-app');
const mainFile = fileURLToPath(import.meta.url);

export function localRuntimeConfig(port) {
  // 候选 runtime-config 必须显式注入测试 Bot 句柄与空动作白名单，钱包回跳才不会回落到正式 Bot。
  return { mode: 'live', lockMode: true, network: 'testnet', apiBase: `http://127.0.0.1:${port}`, liveFundsEnabled: false, allowedLiveActions: [], botHandle: 'A9_TestnetBot' };
}
export function resolveLocalDataDir(path) {
  const out = resolve(path);
  if (out === root || out.startsWith(root + sep) || !out.includes('a9-v17-candidate')) throw new Error('Use a dedicated a9-v17-candidate directory outside the repository');
  return out;
}
function runtimePackageInfo(name, override) {
  if (override) return { mod: require(override), path: require.resolve(override) };
  try { return { mod: require(name), path: require.resolve(name) }; } catch {}
  const cache = resolve(homedir(), '.npm/_npx');
  const found = [];
  if (existsSync(cache)) for (const folder of require('node:fs').readdirSync(cache)) {
    const path = resolve(cache, folder, 'node_modules', name, 'package.json');
    if (!existsSync(path)) continue;
    const info = JSON.parse(readFileSync(path, 'utf8'));
    if (!info.version.includes('-')) found.push({ version: info.version, path: dirname(path) });
  }
  found.sort((a,b)=>b.version.localeCompare(a.version, undefined, { numeric: true }));
  if (!found.length) throw new Error(`Install ${name} or supply its module path; no automatic installation is performed`);
  return { mod: require(found[0].path), path: require.resolve(found[0].path) };
}
function resolveCompatibilityDate(miniflarePath, targetDate = '2026-11-01') {
  try {
    const mfRequire = createRequire(miniflarePath);
    const maxSupported = mfRequire('workerd')?.compatibilityDate;
    if (typeof maxSupported === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(maxSupported) && maxSupported < targetDate) {
      return maxSupported;
    }
  } catch {}
  return targetDate;
}
const MIME = { '.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon','.woff2':'font/woff2' };
export async function startLocalCandidate({ port = 8097, dataDir = resolve(homedir(), '.local/share/a9-v17-candidate'), miniflareModule, esbuildModule } = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local port');
  dataDir = resolveLocalDataDir(dataDir);
  verifyV15Artifacts(V17_ROOT);
  await mkdir(dataDir, { recursive:true, mode:0o700 });
  const lockPath = resolve(dataDir, 'local-candidate.lock');
  const lock = await open(lockPath,'wx',0o600).catch(()=>{throw new Error('Candidate already running or stale local lock; inspect before removing it');});
  let mf, server;
  const stop = async()=>{try{if(server?.listening)await new Promise(r=>server.close(r));if(mf)await mf.dispose();}finally{await lock.close().catch(()=>{});await unlink(lockPath).catch(()=>{});}};
  try {
    const { mod: mfRuntime, path: mfPath } = runtimePackageInfo('miniflare', miniflareModule);
    const { Miniflare } = mfRuntime;
    const { build } = runtimePackageInfo('esbuild', esbuildModule).mod;
    const buildResult = await build({
      stdin: { contents: 'export { default } from "./worker/src/cf-worker.mjs";', resolveDir: root, sourcefile: 'local-candidate-entry.mjs' },
      bundle:true,format:'esm',platform:'browser',target:'es2022',external:['node:*'],write:false,logLevel:'silent',
    });
    const origin = `http://127.0.0.1:${port}`;
    const mfOptions = { modules:true,script:buildResult.outputFiles[0].text,compatibilityDate:resolveCompatibilityDate(mfPath),compatibilityFlags:['nodejs_compat'],
      d1Databases:{DB:'a9-v17-local-only'},d1Persist:resolve(dataDir,'d1'),
      outboundService:{network:{deny:['0.0.0.0/0','::/0']}},
      bindings:{ A9_ENVIRONMENT:'candidate',A9_NETWORK:'testnet',A9_PROTOCOL_VERSION:'v17',
        A9_PUBLIC_ORIGIN:origin,A9_API_ORIGIN:origin,A9_ALLOWED_ORIGINS:origin,A9_TON_PROOF_DOMAINS:'127.0.0.1',
        A9_STAKE_SECONDS:'120',A9_OBS_SECONDS:'60',A9_VESTING_SECONDS:'600',A9_EARLY_WINDOW_SECONDS:'30',A9_ABORT_TIMEOUT_SECONDS:'120',
        A9_TG_BOT_HANDLE:'A9_TestnetBot',A9_BOT_TOKEN:'',A9_ADMIN_TOKEN:'',A9_TG_WEBHOOK_SECRET:'',
        A9_PRESALE_OPEN:'0',A9_CHEST_OPEN_ENABLED:'0',A9_BROADCAST_ENABLED:'0',A9_REQUIRE_RUNNER_HEARTBEAT:'1',
        A9_JETTON_MASTER_ADDRESS:'',A9_ROUND_CONTROLLER_ADDRESS:'',A9_PROMO_HOT_WALLET_ADDRESS:'',A9_PRESALE_HOT_WALLET_ADDRESS:'' },
    };
    mf = new Miniflare(mfRuntime.convertV4MiniflareOptions ? mfRuntime.convertV4MiniflareOptions(mfOptions) : mfOptions);
    const db = await mf.getD1Database('DB');
    const migrationStatus = await migrateLocalCandidate(db);
    const status={environment:'local-v17-candidate',network:'testnet',runtime:'workerd/D1 local',...migrationStatus,dbIntegrity:'not-run: D1 does not authorize PRAGMA integrity_check',dbReadable:true,
      chainConnected:false,outboundNetwork:'denied',secretsConfigured:false,botConnected:false,walletsConfigured:false,
      liveFundsEnabled:false,A9_PRESALE_OPEN:'0',A9_CHEST_OPEN_ENABLED:'0',A9_BROADCAST_ENABLED:'0',
      workerBundleSha256:createHash('sha256').update(buildResult.outputFiles[0].text).digest('hex')};
    server=createServer(async(req,res)=>{
      const send=(code,body,type='application/json; charset=utf-8',extra={})=>{res.writeHead(code,{'content-type':type,'cache-control':'no-store','x-a9-environment':'local-v17-candidate','x-content-type-options':'nosniff',...extra});res.end(body);};
      try{
        const path=new URL(req.url,origin).pathname;
        if(!['GET','HEAD'].includes(req.method))return send(403,JSON.stringify({ok:false,error:{code:'LOCAL_CANDIDATE_READ_ONLY'}}));
        if(path==='/__candidate/status')return send(200,JSON.stringify(status));
        if(path.startsWith('/api/')||path.startsWith('/c/')){
          const forwardHeaders={origin};
          if(typeof req.headers.cookie==='string'&&req.headers.cookie)forwardHeaders.cookie=req.headers.cookie;
          const response=await mf.dispatchFetch(origin+req.url,{method:req.method,headers:forwardHeaders});
          const setCookies=typeof response.headers.getSetCookie==='function'?response.headers.getSetCookie():(response.headers.get('set-cookie')?[response.headers.get('set-cookie')]:[]);
          const extra=setCookies.length?{'set-cookie':setCookies}:{};
          return send(response.status,Buffer.from(await response.arrayBuffer()),response.headers.get('content-type')||'application/json',extra);
        }
        if(path==='/js/runtime-config.js')return send(200,'window.__A9_CONFIG__ = '+JSON.stringify(localRuntimeConfig(port))+';','text/javascript; charset=utf-8');
        const file=resolve(appRoot,'.'+decodeURIComponent(path==='/'?'/index.html':path));
        if(!file.startsWith(appRoot+sep))return send(403,'Forbidden','text/plain');
        let content;
        try{content=await readFile(file);}catch{return send(404,'Not found','text/plain');}
        if(extname(file)==='.html')content=Buffer.from(content.toString().replace('<title>','<title>[本地隔离候选] ').replace(/<link rel="(?:preconnect|dns-prefetch)"[^>]+>/g,''));
        send(200,content,MIME[extname(file)]||'application/octet-stream');
      }catch{send(500,JSON.stringify({ok:false,error:{code:'LOCAL_CANDIDATE_REQUEST_FAILED'}}));}
    });
    await new Promise((ok,bad)=>{server.once('error',bad);server.listen(port,'127.0.0.1',ok);});
    return {origin,status,stop};
  }catch(e){await stop();throw e;}
}
if(process.argv[1] && resolve(process.argv[1])===mainFile){
  let instance;
  try{
    const args=process.argv.slice(2);if(args.some(a=>!['--smoke','--port'].includes(a)&&!/^\d+$/.test(a)))throw new Error('Only --smoke and --port are supported; no remote/execute mode exists');
    const i=args.indexOf('--port');
    instance=await startLocalCandidate({port:i>=0?Number(args[i+1]):8097,dataDir:process.env.A9_LOCAL_CANDIDATE_DIR,miniflareModule:process.env.MINIFLARE_MODULE,esbuildModule:process.env.ESBUILD_MODULE});
    console.log('Local candidate: '+instance.origin+'/?mode=live#/round');
    console.log('Readiness: '+instance.origin+'/__candidate/status');
    console.log('Local D1 migrations verified: '+instance.status.migrations.length+' (applied now: '+instance.status.appliedNow+'). Outbound disabled.');
    if(args.includes('--smoke')){
      const health=await fetch(instance.origin+'/api/health');const body=await health.json();
      if(health.status!==503||body.error?.code!=='CANDIDATE_CONFIG_INCOMPLETE')throw new Error('Expected fail-closed candidate without chain addresses');
      const writes=await fetch(instance.origin+'/api/presale/intent',{method:'POST'});if(writes.status!==403)throw new Error('Write gate failed');
      const asset=await fetch(instance.origin+'/js/demo-loader.js');if(!asset.ok||!asset.headers.get('content-type').includes('javascript'))throw new Error('JavaScript asset delivery failed');
      const missing=await fetch(instance.origin+'/js/nonexistent.js');if(missing.status!==404)throw new Error('Missing asset must not return HTML');
      console.log('LOCAL_CANDIDATE_SMOKE_PASS (not a blockchain test)');await instance.stop();
    }else{for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>instance.stop().then(()=>process.exit(0)));}
  }catch(e){if(instance)await instance.stop();console.error('Local candidate failed: '+e.message);process.exitCode=1;}
}
