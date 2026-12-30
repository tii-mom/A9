import {createRequire} from 'node:module'
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {dirname,resolve} from 'node:path'
import {hash} from 'node:crypto'
import assert from 'node:assert/strict'
const {build}=createRequire(import.meta.url)('esbuild')
const embedded=new Set()
const result=await build({entryPoints:['ship/site-worker.mjs'],bundle:true,platform:'neutral',target:'es2022',
 external:['cloudflare:workers','node:*'],treeShaking:true,format:'esm',write:false,
 plugins:[{name:'embedded-sql',setup(b){
  b.onLoad({filter:/\/T9\/server\/http\.mjs$/},()=>({contents:"export function localOnly(){throw Error('LOCAL_DISABLED')}"}))
  b.onLoad({filter:/\/T9\/server\/(?:identity|v4\/store|v43\/store)\.mjs$/},({path})=>{
   let contents=readFileSync(path,'utf8').replace("import {readFileSync} from 'node:fs';",'')
    .replace("import {DatabaseSync} from 'node:sqlite';","class DatabaseSync{constructor(){throw Error('STORAGE_REQUIRED')}}")
    .replace(/readFileSync\(new URL\('([^']+\.sql)',import.meta.url\),'utf8'\)/g,(_,name)=>{
      embedded.add(name)
      return JSON.stringify(readFileSync(resolve(dirname(path),name),'utf8'))
    })
   return {contents,loader:'js'}
  })
 }}]})
assert.equal(embedded.size,3)
const code=result.outputFiles[0].text
assert(!/from ["']node:(sqlite|fs)/.test(code))
mkdirSync('candidate/T9-api',{recursive:true})
writeFileSync('candidate/T9-api/worker.mjs',code)
console.log('T9 service',hash('sha256',code),code.length)
