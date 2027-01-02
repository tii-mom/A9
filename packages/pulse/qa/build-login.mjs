// Local, login-only testnet surface. Never imported by release.mjs or transactions.mjs.
// Build the normal Web/Mini login path in a separate graph. No SDK or upstream.
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {collectAssets, compactStyle, writeTree} from '../release.mjs';
const root=fileURLToPath(new URL('..',import.meta.url));
const {build}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/esbuild');
const hosts={web:'https://web.qa.invalid',mini:'https://mini.qa.invalid'};

function swap(source,from,to,count=1) {
  if(source.split(from).length!==count+1) throw Error('Review login source change near '+from);
  return source.replaceAll(from,to);
}
function privateAuth(source,site){
  // The QA graph stubs signing in the entry point. Restrict the shared
  // session transport to authentication only, even with a different mock.
  let auth=swap(source,"'https://api.a9.lat'",JSON.stringify(site));
  auth=swap(auth,'const headers = {accept:',[
    'const allowed=["POST /api/auth/ton-proof/payload","POST /api/auth/ton-proof/verify",',
    '"GET /api/auth/session","GET /api/me","POST /api/auth/logout"];',
    'requireThat(allowed.includes(method+" "+path),"QA_LOGIN_ONLY");',
    'const headers = {accept:',
  ].join('\n'));
  auth=swap(auth,'parsed.workchain === 0 && !parsed.testOnly','parsed.workchain === 0 && parsed.testOnly !== false');
  auth=swap(auth,'formatTonAddress(mainnetKey(address))','formatTonAddress(mainnetKey(address),{testnet:true})');
  // The two signing checks are now in the session module. The login-only
  // client above the review boundary never calls them. Keep them out of QA.
  const cut='export function signerGuard(';
  if(auth.split(cut).length!==2) throw Error('Review session signing boundary');
  auth=auth.split(cut)[0]+'export function signerGuard(){throw Error("QA_LOGIN_ONLY")} export {signerGuard as sendReviewed};';
  return swap(auth,"'-239'","'-3'",6);
}
async function compile(surface,entry) {
  const site=hosts[surface];
  const bundle=await build({
    absWorkingDir:root,entryPoints:[entry],bundle:true,format:'esm',minify:true,write:false,
    target:'es2022',charset:'utf8',metafile:true,
    define:{__A9_TRANSACTION_UI__:'true',
      __A9_NETWORK__:'"testnet"',__A9_SURFACE__:JSON.stringify(surface),__A9_DIRECT_CHECKOUT_V1__:'false'},
    plugins:[{name:'qa-login-only',setup(b){
      b.onResolve({filter:/^\.\/experience\.js$/},()=>({path:resolve(root,'transactions/experience.js')}));
      b.onResolve({filter:/^\.\/(client|notices)\.js$/},({path})=>({
        path:resolve(root,'transactions',path.slice(2).replace('.js','-mini.js'))
      }));
      b.onResolve({filter:/^\.\/wallet\.js$/},()=>({path:'./wallet.js',external:true}));
      b.onResolve({filter:/^\.\/supply\.js$/},()=>({path:"supply",namespace:"qa-disabled"}));
      b.onLoad({filter:/.*/,namespace:"qa-disabled"},()=>({contents:"export function supplyPanel(){}"}));
      b.onResolve({filter:/^@tonconnect\/ui$/},()=>({path:resolve(root,'qa/offline-wallet.js')}));
      b.onLoad({filter:/\/transactions\/(client-mini|session|experience|return-policy|notices-mini|wallet)\.js$/},async ({path})=>{
        let contents=await readFile(path,'utf8');
        if(path.endsWith('/client-mini.js')){
          const cut='export async function reviewAndSend(';
          if(contents.split(cut).length!==2) throw Error('Review client boundary');
          return {contents:contents.split(cut)[0]+'export function reviewAndSend(){ throw Error("QA_LOGIN_ONLY"); }',loader:'js'};
        }
        if(path.endsWith('/session.js')) contents=privateAuth(contents,site);
        if(path.endsWith('/wallet.js')) contents=swap(contents,'send:transaction=>ui.sendTransaction(transaction,actions()),','');
        if(path.endsWith('/experience.js')) {
          contents=swap(contents,"'-239'","'-3'",6);
          contents=swap(contents,'const canPay = (config,at) => (mini || window.top === window) && checkoutAvailable(config,channel,at);','const canPay = () => false;');
        }
        if(path.endsWith('/notices-mini.js')) contents=swap(swap(contents,'TON 正式网络','TON 测试网'),'live TON network','TON testnet');
        if(path.endsWith('/return-policy.js')) contents=swap(contents,'https://t.me/A9_TonBot',hosts.mini);
        if(!/\/(notices-mini|wallet)\.js$/.test(path)){
          contents=swap(swap(contents,'https://app.a9.lat',hosts.mini),'https://a9.lat',hosts.web);
        }
        return {contents,loader:'js'};
      });
    }}],
  });
  const code=bundle.outputFiles[0].text;
  const graph=Object.keys(bundle.metafile.inputs);
  const required=entry==='js/live.js'?['transactions/experience.js','transactions/client-mini.js','transactions/session.js']:['qa/offline-wallet.js'];
  if(bundle.warnings.length || bundle.outputFiles.length!==1 || graph.some(name=>name.includes('node_modules/')) ||
     required.some(name=>!graph.includes(name)) || /api\.a9\.lat|sendTransaction|signing-review|direct-intent|__A9_TRANSACTION_UI__/.test(code))
    throw Error('Review QA login graph');
  return code;
}

export async function buildLogin(surface,out){
  if(!Object.hasOwn(hosts,surface)) throw Error('Expected web or mini');
  const site=hosts[surface], network='testnet';
  const files=await collectAssets({network,surface,out},()=>compile(surface,'js/live.js'));
  files.set('wallet.js',await compile(surface,'transactions/wallet.js'));
  files.set('index.html',files.get('index.html').replace('<body>','<body><strong class="qa-only">A9 · TESTNET · 仅模拟登录 · 资金关闭</strong>'));
  files.set('live.css',files.get('live.css')+await compactStyle(
    await readFile(resolve(root,'transactions/style.css'),'utf8')+
    '.qa-only{position:fixed;bottom:0;left:0;background:#613700;color:white;z-index:999;pointer-events:none;font:12px sans-serif;padding:4px}'));
  files.set('icon.png',await readFile(resolve(root,'pwa/512.png')));
  files.set('tonconnect-manifest.json',JSON.stringify({name:'A9 QA '+surface,url:site,iconUrl:site+'/icon.png'}));
  return writeTree(files,out,network,surface);
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  console.log(await buildLogin(process.argv[2],process.argv[3]));
}
