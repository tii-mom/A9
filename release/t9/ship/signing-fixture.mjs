import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {generateKeyPairSync} from 'node:crypto'
import assert from 'node:assert/strict'
const {Miniflare}=createRequire(import.meta.url)('miniflare')
const parse=f=>JSON.parse(readFileSync(f,'utf8'))
export function signerWorkers(){
 const bind=parse('ship/bindings.json'),roles={},rpc={}
 const script=readFileSync('candidate/signers/worker.mjs','utf8')
 const base={compatibilityDate:'2026-07-01',modules:true,outboundService:()=>new Response(null,{status:503})}
 const workers=['A9','T9'].map(role=>{
  const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({format:'jwk'}).x
  const config=parse('candidate/signers/'+role+'.json')
  const {binding,service,entrypoint}=bind[role].services[0]
  assert.equal(config.name,service);assert.equal(config.vars.VERIFY_KEY,'')
  assert.equal(config.vars.ROLE,role);assert.equal(config.workers_dev,false)
  rpc[binding]={name:service,entrypoint}
  roles[role]={publicKey,role,room:Number(config.vars.T9_ROOM)}
  return {...base,name:config.name,script,bindings:{...config.vars,VERIFY_KEY:publicKey,
    REWARD_PKCS8:keys.privateKey.export({type:'pkcs8',format:'der'}).toString('base64')}}
 })
 return {workers,rpc,roles,base}
}
export async function signingFixture(t){
 const {workers,rpc,roles,base}=signerWorkers()
 const mf=new Miniflare({workers:[{...base,name:'consumer',script:'export default {fetch(){return new Response(null,{status:404})}}',
   serviceBindings:rpc},...workers]})
 t.after(()=>mf.dispose())
 const b=await mf.getBindings('consumer')
 for(const [name,role] of [['A9_RECEIPT_SIGNER','A9'],['T9_SIGNER','T9']]){
   roles[role].sign=async raw=>b[name].sign(raw)
   assert.equal((await (await mf.getWorker(rpc[name].name)).fetch('https://fixture.invalid')).status,404)
 }
 return roles
}
