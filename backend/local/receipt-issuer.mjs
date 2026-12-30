// Local integration only. No transport, wallet adapter or production signing keys.
import {generateKeyPairSync,sign,randomUUID,createHash} from 'node:crypto';
import {normalizeTonAddress} from '../src/ton-address.mjs';
export function testIssuer(credit,domain,now=Date.now) {
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const pem=publicKey.export({format:'pem',type:'spki'});
 const kid=createHash('sha256').update(pem).digest('hex');
 return Object.freeze({kid,pem,issue({grant,subject,receipt}){
  if(!subject||!grant||!receipt||typeof grant.wallet!=='string'||!normalizeTonAddress(grant.wallet))throw Error('UNBOUND');
  // Read committed A9 data. A caller cannot turn an unsigned request into a payment.
  const proof=credit.confirm(grant,receipt);
  const row=credit.lookup(proof.ref),at=now();
  const raw=JSON.stringify({v:2,iss:'A9_LOCAL',aud:'T9_LOCAL',network:'-3',domain,kid,event:randomUUID(),at,expires:at+60000,
   subject,ref:row.ref,account:row.account,wallet:row.wallet,scope:row.scope,club:row.club,round:row.round,kind:row.kind,
   amountNano:row.amount,card:row.card,receipt:row.receipt,status:'VERIFIED'});
  return {raw,signature:sign(null,Buffer.from(raw),privateKey).toString('base64url')};
 }});
}
