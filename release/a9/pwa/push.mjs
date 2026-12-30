// The host owns consent and the authenticated binding. This module never requests
// permission or creates a subscription at startup. No endpoint is persisted in JS.
export async function bindExisting({consent,permission,registration,bind,version,current}) {
 if(!consent||permission!=='granted'||!registration?.pushManager||typeof bind!=='function'||!version||version!==current())return 'OFF'
 const sub=await registration.pushManager.getSubscription()
 if(!sub||version!==current())return 'OFF'
 const ok=await bind(sub.toJSON(),version)
 return ok===true&&current()===version?'BOUND':'UNCONFIRMED'
}
export async function revoke({registration,unbind}){
 const sub=await registration?.pushManager?.getSubscription()
 if(!sub)return 'OFF'
 let removed=false
 try{removed=await unbind(sub.endpoint)}finally{await sub.unsubscribe()}
 return removed?'OFF':'UNCONFIRMED'
}
