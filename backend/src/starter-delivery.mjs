// Read-only reconciliation. A registration never authorizes a wallet transfer.
// Only the finalized recipient trace for the immutable grant memo can match.
import {TonCenterClient} from './toncenter.mjs'
import {normalizeTonAddress} from './ton-address.mjs'
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
const raw=x=>typeof x==='string'&&/^0:[a-f0-9]{64}$/.test(x)
const amount='100000000000'
export function deliveryReady(env){
 const sender=env.A9_T9_REWARD_SENDER,master=normalizeTonAddress(env.A9_JETTON_MASTER_ADDRESS)
 return env.A9_STARTER_BALANCE==='wallet-v1'&&env.A9_PROTOCOL_VERSION==='v17.5'&&
  env.A9_NETWORK==='mainnet'&&env.A9_T9_DOMAIN==='t9.lat'&&raw(sender)&&raw(master)&&sender!==master&&
  !!env.TONCENTER_API_BASE&&!!env.A9_T9_LINKS?.get&&!!env.A9_T9_LINKS?.put
}
export async function delivery(env,row){
 if(!deliveryReady(env)||!raw(row.wallet)||!/^[a-f0-9]{32}$/.test(row.ref)||
    !Number.isSafeInteger(row.created)||!(row.created>0))return 'UNVERIFIED'
 const sender=env.A9_T9_REWARD_SENDER,master=normalizeTonAddress(env.A9_JETTON_MASTER_ADDRESS)
 const memo='T9:'+row.ref, key='starter-final:'+row.receipt
 const valid=r=>r?.chainId==='-239'&&r.master===master&&r.senderOwner===sender&&r.recipientOwner===row.wallet&&
   r.amountRaw===amount&&[r.senderTxHash,r.messageHash,r.recipientTxHash].every(hash)&&
   new Set([r.senderTxHash,r.messageHash,r.recipientTxHash]).size===3
 try{
  const prior=await env.A9_T9_LINKS.get(key,'json')
  if(prior)return prior.memo===memo&&valid(prior.receipt)?'DELIVERED':'UNVERIFIED'
  const tc=new TonCenterClient({apiBase:env.TONCENTER_API_BASE,v3ApiBase:env.TONCENTER_V3_API_BASE||null,
   apiKey:env.TONCENTER_API_KEY||'',protocolVersion:'v17.5',testnet:false,maxRetries:0,timeoutMs:3500})
  const expected={destination:row.wallet,minAmountRaw:amount,exactAmountRaw:amount,memo}
  const result=await tc.verifyA9JettonTransfers({senderAddress:sender,jettonMasterAddress:master,
    expectedTransfers:[expected],minUtime:row.created})
  if(result.rpcError||result.scanIncomplete||result.candidateTxHashes?.length)return 'UNVERIFIED'
  if(!result.verified)return 'PENDING'
  const leg=result.matchedTransfers?.[0],r=leg?.receipt
  if(result.matchedCount!==1||!valid(r)||leg.txHash!==r.senderTxHash||!Number.isSafeInteger(leg.utime)||leg.utime<row.created)return 'UNVERIFIED'
  // Durable positive evidence only. Never mutate balances or infer payment from the sender.
  await env.A9_T9_LINKS.put(key,JSON.stringify({memo,receipt:r}))
  return 'DELIVERED'
 }catch{return 'UNVERIFIED'}
}
