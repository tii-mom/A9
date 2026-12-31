// Deploy as two separately provisioned service-only Workers. No public route,
// transaction interface, wallet key, HTTP signing route or role chosen by caller.
import {WorkerEntrypoint} from 'cloudflare:workers'
import {awardSigning} from '../A9/backend/src/award-signing.mjs'
export class RewardSigner extends WorkerEntrypoint {
 async sign(raw){
  const {ROLE:role,T9_ROOM:roomId,REWARD_PKCS8:secret,VERIFY_KEY:pub}=this.env
  if(!['A9','T9'].includes(role)||!/^[1-9]\d{0,8}$/.test(roomId)||!/^[\w-]{43}$/.test(pub)||
    !secret||typeof raw!=='string'||raw.length>2200)throw Error('SIGNER_CONFIG')
  const d=JSON.parse(raw)
  if(JSON.stringify(d)!==raw)throw Error('SIGNER_FORMAT')
  const account=role==='A9'&&d.purpose==='A9_ACCOUNT', credit=role==='A9'&&d.purpose==='A9_CREDIT'
  const fields=['v','purpose','iss','aud','network','domain','room','wallet','at',...(account?
    ['user','starterEligible','starterTeam']:['ref','subject','club','round','kind','amount','card',
      ...(credit?['status','receipt','cardId','ledger']:['user','expires'])])]
  if(fields.length!==Object.keys(d).length||!fields.every(f=>Object.hasOwn(d,f))||!Number.isSafeInteger(d.at)||
   (!credit&&(!/^[1-9]\d{0,18}$/.test(d.user)||d.at>Date.now()+3000||d.at+60000<=Date.now()))||
   (account?(typeof d.starterEligible!=='boolean'||typeof d.starterTeam!=='string'||!d.starterTeam):
   (d.kind!=='starter'||d.amount!=='100000000000'||d.card!==null||!Number.isInteger(d.round)||d.round<1||d.round>53||
    typeof d.club!=='string'||!d.club||d.club.length>128||!/^[a-f0-9]{32}$/.test(d.ref)||!/^[a-f0-9]{64}$/.test(d.subject)||
    (credit?(d.ledger!=='reward-only'||d.status!=='CREDITED'||d.cardId!==null||!/^A9-[a-f0-9-]{36}$/.test(d.receipt)):
     d.expires!==d.at+60000))))throw Error('SIGNER_TERMS')
  const key=await crypto.subtle.importKey('pkcs8',Uint8Array.from(atob(secret),c=>c.charCodeAt(0)),'Ed25519',false,['sign'])
  const signer=awardSigning({privateKey:key,role,network:'mainnet',domain:'t9.lat',room:Number(roomId)})
  const sig=await signer.sign(raw)
  const verify=await crypto.subtle.importKey('jwk',{kty:'OKP',crv:'Ed25519',x:pub},'Ed25519',false,['verify'])
  const signature=Uint8Array.from(atob(sig.replaceAll('-','+').replaceAll('_','/')+'=='),c=>c.charCodeAt(0))
  if(!await crypto.subtle.verify('Ed25519',verify,signature,new TextEncoder().encode(raw)))throw Error('SIGNER_MISMATCH')
  return sig
 }
}
export default {fetch(){return new Response(null,{status:404})}}
