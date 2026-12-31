// Local acceptance only. No external services, production credentials or DNS.
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const {Miniflare}=createRequire(import.meta.url)('miniflare')
export async function edgeFixture({authority,room,namespace,signer,a9PublicKey}){
 const worker=readFileSync('candidate/T9-api/worker.mjs','utf8')
 const binding=`import {WorkerEntrypoint} from 'cloudflare:workers'
 export default class Fixture extends WorkerEntrypoint {
   async call(op,args){const r=await this.env.LOCAL.fetch('https://fixture.invalid/',{method:'POST',body:JSON.stringify({op,args})});return (await r.json()).result}
   verify(...a){return this.call('verify',a)}
   member(...a){return this.call('member',a)}
   paired(...a){return this.call('paired',a)}
   reward(...a){return this.call('reward',a)}
   current(...a){return this.call('current',a)}
   sign(...a){return this.call('sign',a)}
 }`
 const scope=signer?{...authority,sign:signer.sign}:{...authority}
 const local=async req=>{
  const {op,args}=await req.json()
  assert(Object.hasOwn(scope,op))
  return Response.json({result:await scope[op](...args)})
 }
 const base={compatibilityDate:'2026-07-01',compatibilityFlags:['nodejs_compat'],modules:true,outboundService:()=>new Response(null,{status:503})}
 const options=()=>({workers:[
  {...base,name:'t9',script:worker,durableObjects:{CAMPAIGNS:{className:'Campaign',useSQLite:true}},
    serviceBindings:{A9_AUTHORITY:'test',...(signer?{T9_SIGNER:'test'}:{})},
    bindings:{T9_NAMESPACE:namespace,T9_ROOM:String(room),...(signer?
     {T9_ACCOUNT_ONLY:'0',T9_STARTER:'1',A9_VERIFY_KEY:a9PublicKey,T9_VERIFY_KEY:signer.publicKey}:
     {T9_ACCOUNT_ONLY:'1',T9_STARTER:'0'})}},
  {...base,name:'test',script:binding,serviceBindings:{LOCAL:local}}
 ]})
 const mf=new Miniflare(options())
 try{
  await mf.ready
  return {close:()=>mf.dispose(),restart:()=>mf.setOptions(options()),T9_V43:{async fetch(req){
   const res=await mf.dispatchFetch(req.url,{method:req.method,headers:Object.fromEntries(req.headers),body:req.method==='GET'?undefined:await req.text()})
   const reply=new Response(await res.arrayBuffer(),{status:res.status,headers:res.headers})
   if(res.status===500)throw Error((await reply.text()).slice(0,190))
   return reply
  }}}
 }catch(e){await mf.dispose();throw e}
}
