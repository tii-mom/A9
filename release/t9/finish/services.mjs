// Composition only. These private services are bound at the host. No deployment or payment entrypoint.
import {createPublicKey} from 'node:crypto'
import {awardSigning} from '../A9/backend/src/award-signing.mjs'
import {ledgerService} from '../A9/backend/src/ledger-service.mjs'
import {rewardHost} from '../T9/server/v43/reward-host.mjs'
export const profile=Object.freeze({network:'mainnet',chain:'-239',a9:'https://a9.lat',t9:'https://t9.lat',domain:'t9.lat',bot:'A9_TonBot',channel:'https://t.me/a9lat',group:null})
// Run this per signer, in its own trust boundary. No private keys in the business service.
export function signerBinding(role,keyPair,room){
 if(!['A9','T9','BOOK'].includes(role))throw Error('SIGNER_ROLE')
 const publicKey=keyPair.publicKey
 if(publicKey?.type!=='public'||publicKey.asymmetricKeyType!=='ed25519')throw Error('PUBLIC_KEY')
 const {sign}=awardSigning({role,network:profile.network,domain:profile.domain,room,privateKey:keyPair.privateKey})
 return Object.freeze({role,room,publicKey:publicKey.export({format:'jwk'}).x,sign})
}
// The independent book must provide a single, already reconciled net per wallet.
// Never derive it by adding raw chain balances to local credits. No writes or schema changes.
export function readNetFrom(db){
 if(typeof db?.prepare!=='function')throw Error('NO_NET_SOURCE')
 return async function readNet({wallet,network,revision}){
  if(network!==profile.network||!/^0:[0-9a-f]{64}$/.test(wallet)||!Number.isSafeInteger(revision)||revision<0)throw Error('BOOK_SCOPE')
  const {results}=await db.prepare(`SELECT wallet,network,revision,available,seq,as_of AS at,reconciled
    FROM a9_reconciled_net WHERE wallet=? AND network=? LIMIT 2`).bind(wallet,network).all()
  if(results?.length!==1||results[0].revision!==revision||results[0].reconciled!==1)throw Error('UNRECONCILED')
  return {...results[0],reconciled:true}
 }
}
// Each process receives only the ports for its role. A9 and T9 never receive
// the book's signing capability or one another's signing capability.
function port(k,role,room){
 if(!Number.isSafeInteger(room)||room<1||k?.role!==role||k.room!==room||typeof k.sign!=='function'||
   !/^[\w-]{43}$/.test(k.publicKey))throw Error('ROLE_CONFIG')
 return k.publicKey
}
export function bookPort({book,signer,room,clock=Date.now}){
 const publicKey=port(signer,'BOOK',room)
 const rpc=ledgerService({network:profile.network,sign:s=>signer.sign(s),readNet:readNetFrom(book),now:()=>Math.floor(clock()/1000)})
 return Object.freeze({publicKey,room,snapshot:q=>rpc.snapshot(q)})
}
export function a9Bindings({room,ledger,receipt,t9PublicKey}){
 const key=port(receipt,'A9',room)
 if(typeof ledger?.snapshot!=='function'||ledger.room!==room||
  ![ledger.publicKey,t9PublicKey].every(v=>/^[\w-]{43}$/.test(v)))throw Error('ROLE_CONFIG')
 if(new Set([key,t9PublicKey,ledger.publicKey]).size!==3)throw Error('ROLES_MUST_DIFFER')
 return Object.freeze({A9_T9_DOMAIN:profile.domain,A9_T9_ROOM:String(room),A9_T9_INTAKE:'0',
  A9_RECEIPT_SIGNER:receipt,A9_LEDGER:ledger,A9_BOOK_VERIFY_KEY:ledger.publicKey,T9_VERIFY_KEY:t9PublicKey})
}
export function t9Bindings({actor,signer,a9PublicKey,clock=Date.now}){
 const room=actor.room
 if(port(signer,'T9',room)===a9PublicKey)throw Error('ROLES_MUST_DIFFER')
 const a9Key=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:a9PublicKey}})
 return rewardHost({store:actor.store,room,domain:profile.domain,network:profile.chain,a9Key,sign:s=>signer.sign(s),now:clock,
  session:headers=>{
   const uid=actor.auth.read(headers)?.uid
   if(!/^tg:[1-9][0-9]*$/.test(uid))throw Error('ACCOUNT_REQUIRED')
   return {user:uid.slice(3),key:actor.getActor(headers)}
  }})
}
// Existing offline callers keep their composition helper.
export function bindings({actor,book,roles,clock=Date.now}){
 const room=actor.room
 const ledger=bookPort({book,signer:roles.BOOK,room,clock})
 const a9=a9Bindings({room,ledger,receipt:roles.A9,t9PublicKey:roles.T9.publicKey})
 return {a9,rewards:t9Bindings({actor,signer:roles.T9,a9PublicKey:roles.A9.publicKey,clock})}
}
