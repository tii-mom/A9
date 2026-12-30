import {readFileSync,readdirSync,mkdirSync,writeFileSync,existsSync} from 'node:fs'
import {resolve,dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {hash} from 'node:crypto'
import {signedEntry} from './t9.mjs'
const here=import.meta.dirname, root=resolve(here,'..')
const read=k=>readFileSync(resolve(root,k)), source=k=>read(k).toString()
export const digest=v=>hash('sha256',v)
export const local={A9:'http://a9-w2-56171.localhost:56171',T9:'http://t9-w2-56172.localhost:56172'}
export function profile(origins){
  for(const app of ['A9','T9']){
    const uri=new URL(origins[app])
    if(uri.origin!==origins[app]||!(uri.protocol==='https:'||/^http:\/\/[at]9-w2-\d+\.localhost:\d+$/.test(uri.origin)))throw Error('Invalid app origin')
  }
  if(origins.A9===origins.T9)throw Error('Separate origins required')
  if(origins.A9.startsWith('https:')&&(origins.A9!=='https://a9.lat'||!origins.T9.startsWith('https:')))throw Error('Review origin with the A9 session owner')
  return origins
}
function put(f,k,v){if(f.has(k))throw Error('duplicate '+k);f.set(k,v)}
function copyDir(f,path,prefix=''){
 for(const item of readdirSync(join(root,path),{withFileTypes:true})){
   const k=prefix+item.name
   if(item.isDirectory())copyDir(f,path+'/'+item.name,k+'/')
   else if(item.isFile())put(f,k,read(path+'/'+item.name))
   else throw Error('Unexpected link '+k)
 }
}
async function a9(){
 const {collectPwaWeb}=await import('../A9/packages/pulse/transactions.mjs')
 const files=await collectPwaWeb()
 if(!files.has('_worker.js')||!files.get('live.js').includes('/api/presale/direct-intent')||
   !files.get('live.js').includes('directCheck='))throw Error('Review direct Web package')
 let page=String(files.get('index.html'))
 if(!page.includes("worker-src 'none'"))throw Error('Review A9 CSP')
 files.set('index.html',page.replace("worker-src 'none'","worker-src 'self'"))
 return files
}
function t9(peer,formal){
 const files=new Map()
 for(const k of ['index.html','style.css','levels.webp','packet.svg','reward-bridge.mjs']){
   put(files,k,read('T9/web/v43/'+k))
 }
 put(files,'app.js',signedEntry(source('T9/web/v43/app.js'),peer,formal))
 put(files,'t9.svg',read('T9/web/t9.svg'))
 for(const n of ['icons.js','mark.svg','launch.js','pulse.css'])put(files,'a9/'+n,read('T9/web/a9/'+n))
 for(const d of ['fonts','avatars','foil'])copyDir(files,'T9/web/a9/'+d,'a9/'+d+'/')
 put(files,'a9/avatar.svg',read('A9/packages/pulse/avatar.svg'))
 put(files,'web/foil/crystal.webp',read('A9/packages/pulse/foil/crystal.webp'))
 copyDir(files,'T9/web/v43/visual','visual/')
 const launch=JSON.parse(source('product/icons/T9/startup.json'))
 const icons=[192,512].map(n=>({src:'/pwa/'+n+'.png',sizes:n+'x'+n,type:'image/png',purpose:'any'}))
 icons.push({...icons[1],purpose:'maskable'})
 const manifest={name:'T9 · 双人红包',short_name:'T9',id:'/t9-v43',start_url:formal?'/':'/trial',scope:'/',theme_color:'#03090c',background_color:'#03090c',display:'standalone',icons}
 put(files,'t9.webmanifest',JSON.stringify(manifest))
 for(const n of [180,192,512])put(files,'pwa/'+n+'.png',read('product/icons/T9/'+n+'.png'))
 const images=launch.map(([w,h,d,wide,name])=>{
   put(files,'pwa/'+name,read('product/icons/T9/'+name))
   return `<link rel="apple-touch-startup-image" media="(device-width: ${w}px) and (device-height: ${h}px) and (-webkit-device-pixel-ratio: ${d}) and (orientation: ${wide?'landscape':'portrait'})" href="/pwa/${name}">`
 })
 files.set('index.html',String(files.get('index.html')).replace('</head>',`<link rel="manifest" href="/t9.webmanifest">
 <link rel="apple-touch-icon" href="/pwa/180.png"><meta name="apple-mobile-web-app-title" content="T9">
 <meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes">
 <meta name="apple-mobile-web-app-status-bar-style" content="default">${images.join('\n')}</head>`))
 return files
}
export function sums(files){
 return Object.fromEntries(Array.from(files.keys()).sort().map(k=>[k,digest(files.get(k))]))
}
export async function build(app,origins=local,{disabled=false,holdT9=false}={}){
 profile(origins)
 if(!['A9','T9'].includes(app))throw Error('Unknown app')
 const formal=origins.T9==='https://t9.lat'
 if(formal&&origins.A9!=='https://a9.lat')throw Error('Unpaired origin')
 const a=app==='A9', entry=formal?'/':'/trial',home=a?'/':entry,peer=a?origins.T9+entry:origins.A9+'/'
 const files=a?await a9():t9(origins.A9,formal)
 const notes=a?'钱包返回不代表到账。请到金库核对原订单，切勿重复付款。':'红包提交后需要 A9 确认。请回到我的奖励核对原记录。'
 const shell=source('product/offline.html').replaceAll('@APP@',app).replace('@HOME@',home).replace('@NOTE@',notes)
 put(files,'offline.html',shell)
 for(const n of ['retry.js','bootstrap.js','peer.js','push.mjs'])put(files,'pwa/'+n,read('product/'+n))
 put(files,'pwa/shell.css',source('product/fit.css')+'\n'+source('product/shell.css'))
 const banner=`<meta name="pwa-app" content="${app}"><meta name="pwa-peer" content="${peer}"><link rel="stylesheet" href="/pwa/shell.css"><script defer src="/pwa/bootstrap.js"></script><script defer src="/pwa/peer.js"></script>`
 const allowedBanner=holdT9&&a?banner.replace('<meta name="pwa-peer" content="'+peer+'">','').replace('<script defer src="/pwa/peer.js"></script>',''):banner
 files.set('index.html',String(files.get('index.html')).replace('</head>',allowedBanner+'</head>').replace('</body>','<aside class="pwa-status" role="status"></aside></body>'))
 if(a){
   // Keep the existing public proxy, document aliases, media and canonical redirects.
   const original=String(files.get('_worker.js'))
   if(!original.includes('const PUBLIC = new Set([')||!original.includes("worker-src 'none'"))throw Error('Review A9 Worker')
   const extras=['sw.js','offline.html','pwa/shell.css','pwa/peer.js','pwa/bootstrap.js','pwa/retry.js','pwa/push.mjs']
   files.set('_worker.js',original.replace("worker-src 'none'","worker-src 'self'").replace('const PUBLIC = new Set([','const PUBLIC = new Set(['+extras.map(k=>JSON.stringify('/'+k)).join(',')+','))
 }else{
   put(files,'_worker.js','const ORIGIN='+JSON.stringify(origins.T9)+',ENTRY='+JSON.stringify(entry)+',PUBLIC=new Set('+JSON.stringify([...files.keys(),'sw.js'])+');\n'+source('product/t9-host.js'))
 }
 const versions=sums(files),assets={}
 for(const n of ['offline.html','pwa/shell.css','pwa/retry.js','pwa/192.png','pwa/512.png'])assets['/'+n]=versions[n]
 const worker=source('product/sw.js')
 const config={app,root:'/',prefix:'nine-pwa-'+app+'-',assets,home,disabled,ver:digest(JSON.stringify(versions)+worker)}
 put(files,'sw.js','const config='+JSON.stringify(config)+';\n'+worker)
 return files
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [app,dest]=process.argv.slice(2)
 if(!['A9','T9'].includes(app)||!/^dist-[A-Za-z0-9-]+$/.test(dest))throw Error('node product/build.mjs A9|T9 dist-new')
 const out=join(root,dest)
 if(existsSync(out)||existsSync(out+'.json'))throw Error('Use a new destination')
 const files=await build(app)
 mkdirSync(out)
 for(const [k,v] of files){const file=join(out,k);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,v,{flag:'wx'})}
 writeFileSync(out+'.json',JSON.stringify(sums(files),null,2),{flag:'wx'})
 console.log(app,files.size,digest(files.get('sw.js')))
}
