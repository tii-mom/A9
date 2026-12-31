// The approval lives only on A9. T9 sees an opaque, short-lived business
// reference. A9 rechecks the original session and binding for each operation.
import {delivery} from './starter-delivery.mjs'
import {pilotDecision} from './pilot-allowlist.mjs'
import {handleT9Reward} from './routes/t9-reward.mjs'
const uidOK=u=>typeof u==='string'&&/^[1-9]\d{0,18}$/.test(u)
const allowed=new Set(['account','receipt','claim','mine'].map(x=>'/api/t9/rewards/'+x))
const pilot=(env,key)=>pilotDecision(env,key).allowed
export function t9Entry(env){
 if(env.A9_T9_LINK!=='1'||!(env.A9_T9_ACCOUNT_ONLY==='1'&&env.A9_T9_INTAKE==='0'||
    env.A9_T9_ACCOUNT_ONLY==='0'&&['0','1'].includes(env.A9_T9_INTAKE))||
    env.A9_NETWORK!=='mainnet'||env.A9_T9_DOMAIN!=='t9.lat'||env.A9_TG_BOT_HANDLE!=='A9_TonBot'||
    !env.A9_T9_LINKS?.put||!env.A9_T9_LINKS?.get)return null
 return 'https://t.me/A9_TonBot?start=t9'
}
async function current(db,user,hash,now){
 return db.prepare(`SELECT s.expires_at,s.wallet_key,s.wallet_address FROM auth_wallet_sessions s
 JOIN wallet_bindings w ON w.wallet_key=s.wallet_key AND w.tg_user_id=s.tg_user_id
 WHERE s.network='-239' AND s.tg_user_id=? AND s.token_hash=? AND s.expires_at>?
 AND s.revoked_at IS NULL AND w.pending_wallet_key IS NULL AND w.pending_wallet_address IS NULL
 AND w.pending_effective_at IS NULL`).bind(user,hash,now).first()
}
export async function myStarter({env,method,auth,nowSec,ok,err},db){
 if(method!=='POST'||!t9Entry(env)||env.A9_T9_ACCOUNT_ONLY!=='0')return err('PAUSED','联动未开放',503)
 const a=await auth.wallet()
 if(!uidOK(a?.telegramUserId)||!a.sessionHash||a.network!=='-239'||!pilot(env,a.walletKey))
   return err('CURRENT_ACCOUNT','请登录钱包',403)
 const row=await db.prepare(`SELECT t.ref,t.receipt,t.round,t.created,t.wallet FROM t9_starters t
    JOIN p0_receipts r ON t.ref=r.ref AND t.receipt=r.receipt AND t.wallet=r.wallet
    WHERE t.wallet=? AND t.user_id=? AND t.room=? AND t.domain='t9.lat' AND r.kind='starter'
    AND r.amount='100000000000' AND NOT EXISTS(SELECT 1 FROM business_audit WHERE ref=t.ref)`)
    .bind(a.walletKey,a.telegramUserId,Number(env.A9_T9_ROOM)).first()
 const status=row?await delivery(env,row):null
 const active=await current(db,a.telegramUserId,a.sessionHash,Math.max(nowSec,Math.floor(Date.now()/1000)))
 if(active?.wallet_key!==a.walletKey)return err('CURRENT_ACCOUNT','请重新登录',403)
 return ok({registration:row?{ref:row.ref,receipt:row.receipt,round:row.round,created:row.created,
    amount:'100000000000',ledger:'reward-only',delivery:status}:null})
}
export async function approveT9({env,method,body,auth,nowSec,ok,err},db){
 const entry=t9Entry(env)
 if(!entry||env.A9_PUBLIC_READ_ONLY==='1')return err('PAUSED','联动未开放',503)
 if(method!=='POST'||body?.confirm!==true||Object.keys(body).length!==1)return err('CONSENT','需主动确认',400)
 const a=await auth.wallet()
 if(!uidOK(a?.telegramUserId)||a.network!=='-239'||!a.sessionHash||!pilot(env,a.walletKey))
   return err('CURRENT_ACCOUNT','请在 A9 小程序中登录并绑定钱包',403)
 const row=await current(db,a.telegramUserId,a.sessionHash,nowSec)
 if(!row||row.wallet_key!==a.walletKey||row.expires_at-nowSec<60)return err('CURRENT_ACCOUNT','请重新登录',403)
 const expires=Math.min(row.expires_at,nowSec+900)
 const record={ref:crypto.randomUUID(),hash:a.sessionHash,expires}
 await env.A9_T9_LINKS.put('starter:'+a.telegramUserId,JSON.stringify(record),{expirationTtl:expires-nowSec})
 return ok({entry,expires})
}
export function starterPort(env,clock=Date.now){
 async function get(user,ref){
  if(!t9Entry(env)||!uidOK(user))return null
  const record=await env.A9_T9_LINKS.get('starter:'+user,'json')
  const now=Math.floor(clock()/1000)
  if(!record||!Number.isSafeInteger(record.expires)||record.expires<=now||
     (ref!==undefined&&ref!==record.ref))return null
  const row=await current(env.DB,user,record.hash,now)
  if(!row||!pilot(env,row.wallet_key))return null
  return {record,row}
 }
 return {
  async paired(user,ref){
   const active=await get(user,ref)
   return active?{ref:active.record.ref,expires:active.record.expires*1000}:null
  },
  async reward(user,ref,pathname,body){
   if(env.A9_T9_ACCOUNT_ONLY!=='0'||env.A9_STARTER_BALANCE!=='wallet-v1'||!allowed.has(pathname)||typeof ref!=='string')throw Error('SCOPE')
   const active=await get(user,ref)
   if(!active)throw Error('SESSION_CHANGED')
   const {row,record}=active
   const route=pathname==='/api/t9/rewards/mine'?myStarter:handleT9Reward
   return route({method:'POST',pathname,body,env,nowSec:Math.floor(clock()/1000),pilotAllows:pilot,
    approvedUntil:record.expires,auth:{wallet:()=>({accountId:row.wallet_key,walletKey:row.wallet_key,
     walletAddress:row.wallet_address,telegramUserId:user,sessionHash:record.hash,network:'-239'})},
    ok:data=>({data}),err:code=>({code})},env.DB)
  }
 }
}
