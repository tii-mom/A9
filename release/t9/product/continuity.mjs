// Server side. Only handles already verified opaque session references. No cookies,
// identity from the URL, wallet material or login grants are accepted by the browser.
import {randomUUID,hash} from 'node:crypto'
import {rewardBridge} from '../T9/web/v43/reward-bridge.mjs'
const routes={A9:['round','team','rewards','market'],T9:['home','team','me']}
function need(ok,code='RECHECK'){if(!ok)throw Object.assign(Error(code),{code})}
const digest=x=>hash('sha256',x)
const valid=(s,app,now)=>s?.app===app&&s.verified===true&&!!s.account&&s.expires>now&&!s.revoked
// Store must use atomic take-once across all hosts. An in-memory store is restricted to tests.
export function continuity({read,store,now=Date.now}){
 async function session(id,app){
   const s=await read(id)
   need(valid(s,app,now()),'SESSION_CHANGED')
   return s
 }
 async function pair(src,dst,source,target){
   need(src!==dst,'SESSION_CONFLICT')
   const [a,b]=await Promise.all([session(src,source),session(dst,target)])
   need(a.account===b.account,'ACCOUNT_CONFLICT')
   return a.account
 }
 async function withPair({a9Session,t9Session,a9,t9},run){
    const check=()=>pair(a9Session,t9Session,'A9','T9')
    const account=await check()
    const scoped=send=>async(path,body)=>{
     need(await check()===account,'SESSION_CHANGED')
     const response=await send(path,body)
     need(await check()===account,'SESSION_CHANGED')
     return response
    }
    const result=await run({t9:scoped(t9),a9:scoped(a9)})
    need(await check()===account,'SESSION_CHANGED')
    return result
 }
 return {
  withPair,
  async approve({from,to,source,target,requestId,route,consent}){
    need(consent===true&&Object.hasOwn(routes,from)&&Object.hasOwn(routes,to)&&from!==to&&routes[to].includes(route),'ROUTE')
    need(typeof requestId==='string'&&/^[a-f0-9-]{32,36}$/.test(requestId),'BAD_REQUEST')
    const account=await pair(source,target,from,to)
    const ticket=randomUUID()
    await store.put(digest(ticket),{purpose:'resume',requestId,source,target,from,to,route,account,expires:now()+60000})
    return ticket
  },
  async redeem({to,target,requestId,ticket}){
    need(typeof ticket==='string'&&ticket.length===36)
    const t=await store.take(digest(ticket))
    need(t?.purpose==='resume'&&t.expires>now()&&t.requestId===requestId&&t.to===to&&t.target===target,'EXPIRED')
    need(await pair(t.source,target,t.from,to)===t.account&&now()<t.expires)
    return {route:t.route}
  },
  async receipt(ref,{a9Session,t9Session,a9,t9},explicitClaim=false){
    need(/^[0-9a-f]{32}$/.test(ref),'ORDER')
    const result=await withPair({a9Session,t9Session,a9,t9},ports=>rewardBridge(ref,ports,explicitClaim===true))
    need(result.ref===ref&&['PENDING','CREDITED'].includes(result.status),'RECEIPT')
    return result
  }
 }
}
