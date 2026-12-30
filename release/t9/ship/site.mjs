import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs'
import {resolve,dirname} from 'node:path'
import {createRequire} from 'node:module'
import {build,sums} from '../product/build.mjs'
import {origins} from '../finish/host.mjs'
import {transactions} from '../A9/packages/pulse/transactions.mjs'
import assert from 'node:assert/strict'
const root=resolve('candidate')
const output=(path,data)=>{
 const name=resolve(root,path)
 assert(name.startsWith(root+'/'))
 mkdirSync(dirname(name),{recursive:true})
 writeFileSync(name,data)
}
for(const app of ['T9']){
 const files=await build(app,origins)
 for(const [path,data] of files){
   if(/\.(html|js|webmanifest)$/.test(path))assert(!String(data).includes('/trial'),path)
   output(app+'/'+path,data)
 }
 output(app+'.json',JSON.stringify(sums(files),null,2))
 console.log(app,files.size)
}
