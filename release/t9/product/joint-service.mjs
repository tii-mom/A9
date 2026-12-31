// T9_V43 binding. Only the host may resolve a verified pair and its transports.
// The browser never carries A9 cookies or supplies an account, amount or proof.
import {linkedRewards} from '../T9/web/v43/reward-bridge.mjs'
const json=(value,status=200)=>Response.json(value,{status,headers:{'cache-control':'no-store'}})
const fail=(status=403)=>json({code:'RECHECK'},status)
const valid=x=>typeof x==='string'&&/^[0-9a-f]{32}$/.test(x)
export function jointService({origin,resolvePair,continuity,upstream}){
 return {async fetch(req){
  const u=new URL(req.url), path=u.pathname
  if(u.origin!==origin)return fail()
  if(!path.startsWith('/api/v43/rewards/')&&path!=='/api/v43/intent')return upstream.fetch(req)
  if(req.method!=='POST'||u.search||req.headers.get('origin')!==origin||
    !/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')||''))return fail()
  const starter=path==='/api/v43/rewards/starter',claim=path==='/api/v43/intent'
  if(!starter&&!claim&&path!=='/api/v43/rewards/status')return fail(404)
  try{
   const raw=await req.text()
   if(raw.length>160)return fail(400)
   const body=JSON.parse(raw)
   if(!body||Array.isArray(body)||typeof body!=='object')return fail(400)
   let ref=claim?body.id:body.ref
   if(starter?Object.keys(body).length!==0:(!valid(ref)||Object.keys(body).length!==1))return fail(400)
   const pair=await resolvePair(req.headers)
   if(!pair)return fail(401)
   // All requests re-check both sessions. Status is never permission to claim.
   const reply=await continuity.withPair(pair,async ports=>{
    const link=linkedRewards(ports)
    const walletStatus=async ref=>{
     const r=(await ports.a9('/api/t9/rewards/mine',{}))?.data?.registration
     return r?.ref===ref?r.delivery:'UNVERIFIED'
    }
    if(starter){
     const g=await link.starter()
     if(!valid(g.ref)||g.amount!=='100000000000')throw Error('GRANT')
     if(!g.eligible){
      // A prior credit can outlive the eligibility window. Reconcile it without a new claim.
      let previous
      try{previous=await link.status(g.ref)}catch(e){if((e.code||e.message)!=='ORDER')throw e}
      if(previous){
       const saved=previous.status==='CREDITED'?previous:await link.recover(g.ref)
       if(saved.ref!==g.ref)throw Error('ORDER')
       return {ref:g.ref,eligible:false,status:saved.status,...(saved.status==='CREDITED'?{delivery:await walletStatus(g.ref)}:{})}
      }
     }
     return {ref:g.ref,eligible:g.eligible===true}
    }
    let status
    if(claim)status=await link.collect(ref)
    else{
     try{status=await link.status(ref)}
     catch(e){if((e.code||e.message)==='ORDER')return {ref,status:'PENDING'};throw e}
     if(status.status==='PENDING')status=await link.recover(ref)
    }
    if(status.ref!==ref||!['PENDING','CREDITED'].includes(status.status))throw Error('ORDER')
    return {ref,status:status.status,...(!claim&&status.status==='CREDITED'?{delivery:await walletStatus(ref)}:{})}
   })
   return json(reply,claim?202:200)
  }catch(e){return fail(['SESSION_CHANGED','ACCOUNT_CONFLICT','ACCOUNT_REQUIRED'].includes(e.code)?403:503)}
 }}
}
