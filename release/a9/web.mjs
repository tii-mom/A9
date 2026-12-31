// Offline, A9-only production build. No credentials, checkout activation or deploy steps.
import {readFileSync as read,writeFileSync as write,readdirSync,mkdirSync,existsSync} from 'node:fs'
import {hash} from 'node:crypto'
import assert from 'node:assert/strict'
import {join,resolve} from 'node:path'
import {writeTree} from '../../packages/pulse/release.mjs'
import {collectProductionPair} from '../../packages/pulse/transactions.mjs'
const sha=b=>hash('sha256',b),id=b=>sha(b).slice(0,12),json=JSON.stringify
const asset=key=>read(join(import.meta.dirname,key))
const source=key=>asset(key).toString()
const digest=sha
function put(f,k,v){if(f.has(k))throw Error('duplicate '+k);f.set(k,v)}
export function sums(files){
 return Object.fromEntries(Array.from(files.keys()).sort().map(k=>[k,digest(files.get(k))]))
}
function addPwa(files){
 if(!files.has('_worker.js')||!files.get('live.js').includes('/api/presale/direct-intent')||
   !files.get('live.js').includes('directCheck='))throw Error('Review direct Web package')
 let page=String(files.get('index.html'))
 if(!page.includes("worker-src 'none'"))throw Error('Review A9 CSP')
 // The header always uses this same-origin mark. Prioritize it alongside
 // the Web shell, without competing with Mini's earlier first paint.
 assert(page.includes('<script data-art=') && page.includes('src="mark.svg"'))
 const logo='<link rel="preload" href="./mark.svg" as="image" fetchpriority="high">'
 files.set('index.html',page.replace("worker-src 'none'","worker-src 'self'")
   .replace('<script data-art=',logo+'\n<script data-art='))


 const app='A9', home='/',disabled=false
 const notes='钱包返回不代表到账。请到金库核对原订单，切勿重复付款。'
 const shell=source('pwa/offline.html').replaceAll('@APP@',app).replace('@HOME@',home).replace('@NOTE@',notes)
 put(files,'offline.html',shell)
 for(const n of ['retry.js','bootstrap.js','peer.js','push.mjs'])put(files,'pwa/'+n,asset('pwa/'+n))
 put(files,'pwa/shell.css',source('pwa/fit.css')+'\n'+source('pwa/shell.css'))

 const peer=!process.argv.includes('--a9-only')?'<meta name="pwa-peer" content="https://t9.lat/"><script defer src="/pwa/peer.js"></script>':''
 const allowedBanner=peer+'<meta name="pwa-app" content="A9"><link rel="stylesheet" href="/pwa/shell.css"><script defer src="/pwa/bootstrap.js"></script>'
 files.set('index.html',String(files.get('index.html')).replace('</head>',allowedBanner+'</head>').replace('</body>','<aside class="pwa-status" role="status"></aside></body>'))
   // Keep the existing public proxy, document aliases, media and canonical redirects.
   const original=String(files.get('_worker.js'))
   if(!original.includes('const PUBLIC = new Set([')||!original.includes("worker-src 'none'"))throw Error('Review A9 Worker')
   const extras=['sw.js','offline.html','pwa/shell.css','pwa/peer.js','pwa/bootstrap.js','pwa/retry.js','pwa/push.mjs']
   files.set('_worker.js',original.replace("worker-src 'none'","worker-src 'self'").replace('const PUBLIC = new Set([','const PUBLIC = new Set(['+extras.map(k=>JSON.stringify('/'+k)).join(',')+','))
 const versions=sums(files),assets={}
 // The offline page and push badge use the versioned icons added below.
 // Leave legacy icon URLs public without fetching duplicate aliases on install.
 for(const n of ['offline.html','pwa/shell.css','pwa/retry.js'])assets['/'+n]=versions[n]
 const worker=source('pwa/sw.js')
 const config={app,root:'/',prefix:'nine-pwa-'+app+'-',assets,home,disabled,ver:digest(JSON.stringify(versions)+worker)}
 put(files,'sw.js','const config='+JSON.stringify(config)+';\n'+worker)
 return files
}

const dest=process.argv[2]
assert(dest && !existsSync(dest), 'Supply a new output directory')
mkdirSync(dest,{recursive:true})
process.chdir(resolve(dest))
mkdirSync('evidence')
mkdirSync('publish')
// writeTree checks file independence and contents after copy-on-write cloning.
async function publish() {
 const {web,mini}=await collectProductionPair()
 const dir=resolve('publish/A9-first')
 await writeTree(addPwa(web),dir,'mainnet','web')
 await writeTree(mini,resolve('publish/Mini'),'mainnet','mini',{dir,files:web})
}
await publish()

// Snapshot original entry points before adapting icons. Large media is never copied twice.
const expected={},summary={}
const approved=read('publish/Mini/assets/token/a9-token-2048.png')
assert.equal(sha(approved),'88e69848d0fd001bfd0575b127ce8a16f833de5c6e246ad262ab66b66e6f0eb4')
for(const [k,folder] of [['web','A9-first'],['mini','Mini']]){

 const d='publish/'+folder+'/'
 const list=readdirSync(d,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>join(e.parentPath,e.name).slice(d.length)).sort()
 const hashes=new Map(list.map(f=>[f,sha(read(d+f))]))
 const initial=new Map(list.filter(f=>f.endsWith('.html')||['a9.webmanifest','_worker.js','sw.js'].includes(f)).map(f=>[f,read(d+f)]))
 const before=f=>initial.get(f)??read(d+f)
 const extra=[],save=(f,b)=>{assert(!list.includes(f));write(d+f,b);extra.push('/'+f);return '/'+f}
 const hashed=(name,b)=>save('a9-'+name+'-'+id(b)+'.png',b)
 const ico=before('favicon.ico')
 const sizes={}
 for(let i=0;i<ico.readUInt16LE(4);i++){
  const off=6+i*16,w=ico[off],pos=ico.readUInt32LE(off+12),len=ico.readUInt32LE(off+8)
  assert.equal(w,ico[off+1])
  const png=ico.subarray(pos,pos+len)
  assert.equal(png.readUInt32BE(16),w)
  sizes[w]=png
 }
 const fallback=save('a9-'+id(ico)+'.ico',ico)
 const vector=save('favicon.svg',before('mark.svg'))
 for(const w of [16,32,48,64])save('favicon-'+w+'x'+w+'.png',sizes[w])
 const small=hashed('32',sizes[32]),touch=hashed('touch',before('pwa/apple-touch-icon.png'))
 const large=hashed('192',before('pwa/192.png')),install=hashed('512',before('pwa/512.png')),mask=hashed('mask',before('pwa/maskable.png'))
 for(const f of ['apple-touch-icon.png','apple-touch-icon-precomposed.png','apple-touch-icon-180x180.png'])save(f,before('pwa/apple-touch-icon.png'))
 save('favicon.png',before('pwa/192.png'))
 const icons=[`<link rel="icon" type="image/x-icon" sizes="16x16 32x32 48x48 64x64" href="${fallback}">`,
 `<link rel="icon" type="image/svg+xml" sizes="any" href="${vector}">`,
 `<link rel="icon" type="image/png" sizes="32x32" href="${small}">`,
 `<link rel="icon" type="image/png" sizes="192x192" href="${large}">`,
 `<link rel="apple-touch-icon" sizes="180x180" href="${touch}">`].join('\n')
 const manifest=JSON.parse(before('a9.webmanifest'))
 const updated={'pwa/192.png':large,'pwa/512.png':install,'pwa/maskable.png':mask}
 for(const x of manifest.icons){assert(updated[x.src]);x.src=updated[x.src].slice(1)}
 write(d+'a9.webmanifest',json(manifest)+'\n')
 const previousShare='share/a9-mainnet-1200x630.png'
 const share=k==='web'?save('share/a9-'+id(before(previousShare))+'-1200x630.png',before(previousShare)):null
 if(k==="web") save("share/a9-31ca3fde28f5-1200x630.png",before(previousShare))
 for(const file of list.filter(f=>f.endsWith('.html'))){
  let html=before(file).toString()
  const rx=/<link rel="icon" [^>]*>\s*<link rel="icon" [^>]*>/
  if(file==='offline.html')html=html.replace('</title>','</title>\n'+icons+'\n').replace('/pwa/192.png',large)
  else{
   assert(rx.test(html))
   html=html.replace(/<link rel="apple-touch-icon" [^>]*>/g,'').replace(rx,icons)
  }
  if(k==='web'&&file==='index.html'){
   assert.equal(html.split(previousShare).length,3)
   html=html.replaceAll('/'+previousShare,share).replace('<meta property="og:image:width"',`<meta property="og:image:secure_url" content="https://a9.lat${share}">\n<meta property="og:image:type" content="image/png">\n<meta property="og:image:width"`)
  }
  assert.equal((html.match(/rel="apple-touch-icon"/g)||[]).length,1)
  assert.equal((html.match(/rel="icon"/g)||[]).length,4)
  if(k==='mini' && file==='index.html'){
   const tags=read('publish/A9-first/index.html','utf8').split('\n')
    .filter(line=>/^<meta (property="og:|name="twitter:)/.test(line) && !line.includes('og:url'))
   assert(tags.filter(t=>t.includes('https://a9.lat'+summary.web.share)).length===3)
   html=html.replace('</title>\n','</title>\n'+tags.join('\n')+'\n')
  }
  write(d+file,html)
 }
 let worker=before('_worker.js').toString()
 const line=worker.split('\n')[0]
 assert.equal(JSON.parse(line.slice('const NOT_FOUND = '.length,-1)),before('404.html').toString())
 worker=worker.replace(line,'const NOT_FOUND = '+json(read(d+'404.html','utf8'))+';')
 const pub=worker.match(/const PUBLIC = new Set\((\[[^\n]*?\])\);/)
 assert(pub)
 worker=worker.replace(pub[0],'const PUBLIC = new Set('+json([...JSON.parse(pub[1]),...extra])+');')
 write(d+'_worker.js',worker)
 if(k==='web'){
  const old=before('sw.js').toString()
  const config=JSON.parse(old.split('\n')[0].slice('const config='.length,-1))
  const body=old.slice(old.indexOf('\n')+1).replaceAll("'/pwa/192.png'","'"+large+"'")
  for(const f of ['/offline.html',small,large,touch,vector,fallback])config.assets[f]=sha(read(d+f.slice(1)))
  config.ver=sha(json(config.assets)+icons+body)
  write(d+'sw.js','const config='+json(config)+';\n'+body)
 }
 const changed=list.filter(f=>sha(read(d+f))!==hashes.get(f))
 assert(changed.every(f=>f.endsWith('.html')||['a9.webmanifest','_worker.js','sw.js'].includes(f)))
 assert(read(d+'live.js').equals(before('live.js')))
 expected[k]=extra
 summary[k]={html:list.filter(f=>f.endsWith('.html')),changed,newFiles:extra,unchanged:list.length-changed.length,small,large,mask,install,touch,share,source:sha(approved)}
 console.log(k,changed.length,'files plus',extra.length,'brand aliases')
}
write('evidence/expected.json',json(expected,null,2))
write('evidence/patch.json',json(summary,null,2))

const sumsOut = readdirSync('publish',{recursive:true,withFileTypes:true})
 .filter(e=>e.isFile() && e.parentPath!=='publish')
 .map(e=>join(e.parentPath,e.name)).sort().map(f=>sha(read(f))+'  '+f+'\n').join('')
write('site.sha256',sumsOut)
if(process.argv.includes('--check')){
 const expected=source('web.sha256')
 if(sumsOut!==expected){
  const rows=new Set(expected.trim().split('\n'))
  console.error('Changed or extra files',sumsOut.trim().split('\n').filter(x=>!rows.has(x)).map(x=>x.slice(66)))
  throw new Error('Release file set or digest mismatch')
 }
 console.log('Verified '+sumsOut.trim().split('\n').length+' production files.')
}
