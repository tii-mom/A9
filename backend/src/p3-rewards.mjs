// Candidate service contract. Keys and authenticated request context are supplied by the host.
// There is deliberately no deployment binding and no blockchain client.
import {checkP3} from './v175/p3-readiness.mjs';
import {normalizeTonAddress} from './ton-address.mjs';
const requireThat=(v,msg)=>{if(!v)throw Error(msg)};
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$/.test(v);
const sql=`INSERT INTO p3_grants(ref,request_id,domain,room,subject,account,wallet,club,round,amount,card,card_id,receipt,at)
 SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? FROM auth_wallet_sessions s JOIN wallet_bindings w ON w.tg_user_id=s.tg_user_id AND w.wallet_key=s.wallet_key
 WHERE s.token_hash=? AND s.tg_user_id=? AND s.wallet_key=? AND s.revoked_at IS NULL AND s.expires_at>? AND s.network='-3'
 AND w.pending_wallet_key IS NULL AND w.pending_wallet_address IS NULL AND w.pending_effective_at IS NULL
 ON CONFLICT(ref) DO NOTHING`;
export class RewardService{
 constructor({db,readWallet,domain,room,verifyT9,issueA9,now=Date.now}){
  requireThat(db&&readWallet&&verifyT9&&issueA9&&domain&&room,'CONFIG');
  Object.assign(this,{db,domain,room,readWallet,verifyT9,issueA9,now});
 }
 async post(cookie,signed){
  const {db,domain,room}=this;
  requireThat(typeof signed?.raw==='string'&&signed.raw.length<=4096&&await this.verifyT9(signed),'T9_SIGNATURE');
  const intent=JSON.parse(signed.raw);
  const {ref,subject,wallet,user,round,club,amount,card,at,expires}=intent;
  requireThat(intent.v===3&&intent.purpose==='T9_GRANT'&&intent.iss==='T9'&&intent.aud==='A9'&&intent.network==='-3'
   &&intent.domain===domain&&intent.room===room&&hex(ref,32)&&hex(subject,64)&&intent.requestId==='claim_'+ref,'T9_SCOPE');
  requireThat(Number.isSafeInteger(round)&&round>=1&&round<=53&&typeof club==='string'&&club.length>0&&club.length<=128&&
   typeof amount==='string'&&['20000','1000000','11000000'].includes(amount)&&
   (card===null||(['T1','T2','T3'].includes(card)&&amount==='1000000')),'T9_TERMS');
  requireThat(!(await checkP3(db)).length,'P3_NOT_READY');
  const auth=await this.readWallet(cookie);
  requireThat(wallet&&auth.network==='-3'&&auth.accountId===wallet&&auth.walletKey===wallet&&normalizeTonAddress(auth.walletAddress)===wallet
    &&auth.telegramUserId&&String(auth.telegramUserId)===user&&auth.sessionHash,'CURRENT_ACCOUNT');
  const now=this.now(),sec=Math.floor(now/1000);
  requireThat(Number.isSafeInteger(at)&&Number.isSafeInteger(expires)&&at<=now+2000&&expires>now&&expires>at&&expires-at<=60000,'REQUEST_EXPIRED');
  const cardId=card?'t9_'+ref:null,receipt='A9-'+crypto.randomUUID();
  // All mutations and inventory limits run in the trigger of this one conditional INSERT.
  // A retried signed request must match the exact existing record, even across workers.
  const authArgs=[auth.sessionHash,user,wallet,sec];
  const batch=await db.batch([
   db.prepare(sql).bind(ref,intent.requestId,domain,room,subject,wallet,wallet,club,round,amount,card,cardId,receipt,sec,...authArgs),
   db.prepare(`SELECT g.* FROM p3_grants g JOIN auth_wallet_sessions s ON s.wallet_key=g.wallet
    JOIN wallet_bindings w ON w.wallet_key=g.wallet AND s.tg_user_id=w.tg_user_id
    WHERE g.ref=? AND s.token_hash=? AND s.tg_user_id=? AND s.wallet_key=? AND s.revoked_at IS NULL AND s.expires_at>? AND s.network='-3'
     AND w.pending_wallet_key IS NULL AND w.pending_wallet_address IS NULL AND w.pending_effective_at IS NULL
     AND NOT EXISTS(SELECT 1 FROM p3_audit)`).bind(ref,...authArgs)
  ]);
  const row=batch[1].results[0];
  requireThat(row,'UNBOUND_OR_UNRECONCILED');
  const expected={domain,room,subject,account:wallet,wallet,club,round,amount,card,card_id:cardId,request_id:intent.requestId};
  for(const [key,value] of Object.entries(expected))requireThat(row[key]===value,'INTENT_CONFLICT');
  const stamp=this.now();
  const data={v:3,iss:'A9',aud:'T9',domain,room,network:'-3',requestId:row.request_id,allocation:ref,
   wallet:row.wallet,subject:row.subject,amountNano:row.amount,round:row.round,club:row.club,card:row.card,cardId:row.card_id,
   status:'VERIFIED',receipt:row.receipt};
  const raw=JSON.stringify({id:crypto.randomUUID(),purpose:'T9_V43_TEST',at:stamp,expires:stamp+60000,type:'credit',data});
  return {raw,signature:await this.issueA9(raw)};
 }
}
