import {mount} from './host.mjs'
// Private host composition. No client may supply a wallet, grant or Telegram id.
export function pairing(authority){
 return {
  async read(key){
   const m=/^a9:(\d+):([0-9a-f-]{36})$/.exec(key)
   if(!m)return null
   const active=await authority.paired(m[1],m[2])
   if(!active||active.ref!==m[2])return null
   return {app:'A9',account:m[1],verified:true,expires:active.expires}
  },
  async resolve(ticket,user){
   if(!ticket||!/^[1-9]\d*$/.test(user))return null
   const grant=await authority.paired(user)
   if(!grant)return null
   return {session:'a9:'+user+':'+grant.ref,async post(path,body){
     const response=await authority.reward(user,grant.ref,path,body)
     if(response?.data||['PENDING','RECEIPT_PENDING'].includes(response?.code))return response
     throw Error(response?.code||'ACCOUNT_REQUIRED')
   }}
  }
 }
}
export function startT9({authority,...options}){
 const telegram={verify:s=>authority.verify(s)}
 const activity={current:()=>authority.current(),member:(uid,round)=>authority.member(uid,round)}
 return mount({...options,telegram,activity,pairing:pairing(authority)})
}
