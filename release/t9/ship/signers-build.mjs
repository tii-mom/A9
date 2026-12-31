import {createRequire} from 'node:module'
import {mkdirSync,writeFileSync} from 'node:fs'
import {hash} from 'node:crypto'
const {build}=createRequire(import.meta.url)('esbuild')
const [file]=(await build({entryPoints:['ship/signer.mjs'],platform:'neutral',bundle:true,write:false,
 external:['cloudflare:workers'],target:'es2022',format:'esm'})).outputFiles
mkdirSync('candidate/signers',{recursive:true})
writeFileSync('candidate/signers/worker.mjs',file.contents)
for(const role of ['A9','T9']){
 const name=role.toLowerCase()+'-starter-signer'
 const settings={name,main:'worker.mjs',compatibility_date:'2026-07-01',workers_dev:false,preview_urls:false,
  routes:[],vars:{ROLE:role,T9_ROOM:'1',VERIFY_KEY:''}}
 writeFileSync('candidate/signers/'+role+'.json',JSON.stringify(settings,null,2)+'\n')
}
console.log('Signer',hash('sha256',file.contents))
