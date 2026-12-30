// Private A9 service binding. No public route or T9 copy of the existing bot secret.
import {verifyTelegramInitData} from './auth.mjs'
export function t9Identity(env,now=Date.now){
 if(env.A9_NETWORK!=='mainnet'||env.A9_TG_BOT_HANDLE!=='A9_TonBot'||!env.A9_BOT_TOKEN)throw Error('IDENTITY_CONFIG')
 return Object.freeze({async verify(raw){
  if(typeof raw!=='string'||!raw||raw.length>8192)throw Error('BAD_LAUNCH')
  const p=new URLSearchParams(raw)
  if(p.size>32||new Set(p.keys()).size!==p.size||[...p].some(([k,v])=>!/^[a-z][a-z0-9_]{0,63}$/.test(k)||/[\r\n\0]/.test(v)))throw Error('BAD_LAUNCH')
  const auth=await verifyTelegramInitData(raw,env.A9_BOT_TOKEN,{nowSec:Math.floor(now()/1000),maxAgeSec:300})
  const who=JSON.parse(p.get('user'))
  if(who?.is_bot||!Number.isSafeInteger(who?.id)||String(who.id)!==auth.telegramUserId)throw Error('BAD_LAUNCH')
  return {telegramUserId:auth.telegramUserId,user:{firstName:auth.user.firstName},authDate:auth.authDate,startParam:auth.startParam}
 }})
}
