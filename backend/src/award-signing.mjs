// Private RPC adapter. Bind to a non-exportable key held by the signing service.
// Three separate keys for independent roles. Does not sign transactions or arbitrary bytes.
const permitted={
 A9:['A9_ACCOUNT','A9_CREDIT'],
 T9:['T9_ALLOCATION'],
 BOOK:['A9_NET_AVAILABLE']
}
export function awardSigning({privateKey,role,network,domain,room}){
 if(!permitted[role]||privateKey?.type!=='private'||privateKey.extractable||privateKey.algorithm.name!=='Ed25519'||
   !privateKey.usages.includes('sign')||!['mainnet','testnet'].includes(network)||
   (role!=='BOOK'&&(!domain||!Number.isSafeInteger(room)||room<1)))throw Error('SIGNER_CONFIG')
 const chain=network==='mainnet'?'-239':'-3'
 return {async sign(raw){
  if(typeof raw!=='string'||raw.length>4096)throw Error('SIGNER_INPUT')
  const d=JSON.parse(raw)
  if(!permitted[role].includes(d.purpose)||!/^0:[0-9a-f]{64}$/.test(d.wallet)||
   (role==='BOOK'?d.network!==network||d.reconciled!==true:
   d.network!==chain||d.domain!==domain||d.room!==room||d.iss!==role||d.aud!==(role==='A9'?'T9':'A9')||d.v!==1))
   throw Error('SIGNER_SCOPE')
  const signature=await crypto.subtle.sign('Ed25519',privateKey,new TextEncoder().encode(raw))
  return btoa(String.fromCharCode(...new Uint8Array(signature))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
 }}
}
