// Mount on the existing private T9 host. No listener or deployment in this module.
import {jointService} from '../product/joint-service.mjs'
import {continuity} from '../product/continuity.mjs'
import {profile} from './services.mjs'
export const origins=Object.freeze({A9:profile.a9,T9:profile.t9})
export function bindT9({actor,rewards,upstream,readSession,resolveA9}){
 if(!upstream?.fetch||!actor?.auth||!rewards?.dispatch||typeof readSession!=='function'||typeof resolveA9!=='function')throw Error('HOST_CONFIG')
 // A9 retains its own session. The approved pairing service returns an opaque reference and scoped transport only.
 return jointService({origin:origins.T9,upstream,continuity:continuity({read:readSession}),
  async resolvePair(headers){
   const local={cookie:headers.get('cookie')||''}
   const ticket=actor.auth.read(local)
   if(!ticket||!/^tg:[1-9][0-9]*$/.test(ticket.uid))return null
   const a9=await resolveA9(ticket.hash)
   if(!a9?.session||typeof a9.post!=='function')return null
   return {a9Session:a9.session,t9Session:ticket.hash,a9:(p,x)=>a9.post(p,x),
    t9:(path,body)=>rewards.dispatch(local,path,body)}
  }})
}
