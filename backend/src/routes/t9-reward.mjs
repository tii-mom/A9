import {ensureOpeningBalance} from '../business-balance.mjs';
// A9 owns the balance. A verified T9 allocation is never a payment instruction.
import {businessNetwork} from '../v175/business.mjs';
import {grantTerms} from '../grant-terms.mjs';
import {normalizeTonAddress} from '../ton-address.mjs';

import {deliveryReady} from '../starter-delivery.mjs';
import {starterGuard,starterSnapshot} from '../starter-balance.mjs';
import {TonCenterClient} from '../toncenter.mjs';
import {canTrade,starterCap} from '../season.mjs';
const teamSql=`coalesce((SELECT g.team_id FROM team_members m JOIN team_groups g ON g.team_id=m.team_id
 WHERE m.wallet_address=w.wallet_address AND g.bind_status='bound'), 'solo:'||w.tg_user_id)`;
const liveRound=`SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=unixepoch()
 AND status='ACTIVE' AND updated_at BETWEEN unixepoch()-90 AND unixepoch()+3
 AND round_id=(SELECT max(round_id) FROM rounds_cache)`;
async function snapshot(db,env,wallet){
 const tc=new TonCenterClient({protocolVersion:'v17.5',apiBase:env.TONCENTER_API_BASE,v3ApiBase:env.TONCENTER_V3_API_BASE||null,
   apiKey:env.TONCENTER_API_KEY||'',testnet:false,maxRetries:1,timeoutMs:5000});
 return starterSnapshot(db,env,tc,wallet);
}
const enc=new TextEncoder();
const bytes=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),x=>x.charCodeAt(0));
const hex=(s,n)=>typeof s==='string'&&s.length===n&&/^[a-f0-9]+$/.test(s);
async function verified(raw,signature,pub){
 if(!/^[\w-]{86}$/.test(signature)||!/^[\w-]{43}$/.test(pub))return false;
 const key=await crypto.subtle.importKey('raw',bytes(pub),'Ed25519',false,['verify']);
 return crypto.subtle.verify('Ed25519',key,bytes(signature),enc.encode(raw));
}
const identity=` FROM auth_wallet_sessions s JOIN wallet_bindings w
 ON s.wallet_key=w.wallet_key AND s.tg_user_id=w.tg_user_id
 JOIN business_profile b ON b.id=1 AND b.network=?
 JOIN p3_scope p ON p.id=1 AND p.domain=? AND p.room=?
 WHERE s.token_hash=? AND s.network=? AND s.tg_user_id=? AND s.wallet_key=?
 AND s.revoked_at IS NULL AND s.expires_at>? AND w.pending_wallet_key IS NULL
 AND w.pending_wallet_address IS NULL AND w.pending_effective_at IS NULL`;
const starter=`INSERT INTO t9_starters(ref,subject,user_id,wallet,club,round,room,domain,receipt,created)
 SELECT ?,?,?,?,?,?,?,?,?,?`;
const envelope=`INSERT INTO p3_grants(ref,request_id,domain,room,subject,account,wallet,club,round,amount,card,card_id,receipt,at)
 SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?`;
const select=`SELECT r.*,coalesce(t.subject,g.subject) subject,coalesce(t.domain,g.domain) domain,
 t.user_id, g.card_id FROM p0_receipts r LEFT JOIN t9_starters t USING(ref) LEFT JOIN p3_grants g USING(ref)
 WHERE r.ref=? AND r.wallet=? AND r.account=? AND NOT EXISTS(SELECT 1 FROM p3_audit)
 AND NOT EXISTS(SELECT 1 FROM business_audit) AND EXISTS(SELECT 1`+identity+')';

export async function handleT9Reward(ctx,db){
 const {method,pathname,env,body,nowSec,auth,ok,err,pilotAllows}=ctx;
 const post=pathname==='/api/t9/rewards/claim',lookup=pathname==='/api/t9/rewards/receipt';
 const account=pathname==='/api/t9/rewards/account';
 if(!post&&!lookup&&!account)return null;
 if(method!=='POST')return err('METHOD','请使用应用内入口',405);
 const net=businessNetwork(env),chain=net==='mainnet'?'-239':'-3';
 const live=env.A9_STARTER_BALANCE==='wallet-v1';
 if(live&&(!Number.isSafeInteger(ctx.approvedUntil)||ctx.approvedUntil<=nowSec||
    env.A9_T9_DOMAIN!=='t9.lat'||net!=='mainnet'))return err('CONSENT','请在 A9 确认关联',403);
 const service=env.A9_RECEIPT_SIGNER;
 if(!net||!db||!service?.sign||!env.T9_VERIFY_KEY||!env.A9_T9_DOMAIN||!env.A9_T9_ROOM)
   return err('LINK_OFFLINE','奖励通道未开启',503);
 const a=await auth.wallet();
 if(!a?.telegramUserId||!a.sessionHash||a.network!==chain||a.accountId!==a.walletKey||
    normalizeTonAddress(a.walletAddress)!==a.walletKey||!pilotAllows(env,a.walletKey))
   return err('CURRENT_ACCOUNT','请用已绑定的账户重新登录',403);
 const reject=(code='ALLOCATION')=>err(code,'请核对领取记录',409);
 if(post&&(live&&!deliveryReady(env)||env.A9_T9_INTAKE!=='1'||env.A9_PUBLIC_READ_ONLY==='1'))return err('PAUSED','暂缓领取，可查原单',503);
 if(account){
  const user=String(a.telegramUserId),room=Number(env.A9_T9_ROOM),domain=env.A9_T9_DOMAIN,wallet=a.walletKey;
  if(!Number.isSafeInteger(room)||room<=0)return reject('SCOPE');
  const detail=live?`, ${teamSql} club,(${liveRound}) activeRound,p.enabled,b.starter_limit,
    (SELECT count(*) FROM t9_starters) total`:'';
  const current=await db.prepare('SELECT NOT EXISTS(SELECT 1 FROM t9_starters WHERE user_id=? OR wallet=?) AS eligible'+detail+identity)
   .bind(user,wallet,net,domain,room,a.sessionHash,chain,user,wallet,nowSec).first();
  if(!current)return reject('CURRENT_ACCOUNT');
  let eligible=current.eligible===1;
  if(live&&eligible){
   const team=await db.prepare('SELECT count(*) n FROM t9_starters WHERE club=?').bind(current.club).first();
   eligible=deliveryReady(env)&&env.A9_T9_INTAKE==='1'&&env.A9_PUBLIC_READ_ONLY!=='1'&&current.enabled===1&&current.starter_limit===100&&
     current.activeRound>=1&&current.activeRound<=53&&current.total<starterCap(current.activeRound)&&team.n<50;
   if(eligible)try{eligible=!canTrade((await snapshot(db,env,wallet)).amount)}
   catch{return reject('BALANCE_PENDING')}
  }
  const statement=JSON.stringify({v:1,iss:'A9',aud:'T9',purpose:'A9_ACCOUNT',network:chain,domain,room,
     user,wallet,at:nowSec*1000,starterEligible:eligible,...(live?{starterTeam:current.club}:{})});
  try{
   const sig=await service.sign(statement);
   if(typeof sig!=='string'||!/^[\w-]{86}$/.test(sig))throw Error();
   return ok({raw:statement,signature:sig});
  }catch{return err('LINK_OFFLINE','暂时无法确认身份',503)}
 }
 const {raw,signature}=body||{};
 let i;
 try{
  if(typeof raw!=='string'||raw.length>3500||!await verified(raw,signature,env.T9_VERIFY_KEY))return reject('SIGNATURE');
  i=JSON.parse(raw);
 }catch{return reject('SIGNATURE')}
 const now=nowSec*1000;
 if(!i||i.v!==1||i.purpose!=='T9_ALLOCATION'||i.iss!=='T9'||i.aud!=='A9'||i.network!==chain||
   i.domain!==env.A9_T9_DOMAIN||!Number.isSafeInteger(i.room)||i.room<=0||String(i.room)!==String(env.A9_T9_ROOM)||
   i.user!==String(a.telegramUserId)||i.wallet!==a.walletKey||!hex(i.subject,64)||!hex(i.ref,32)||
   typeof i.club!=='string'||!i.club.length||i.club.length>128||!['starter','envelope'].includes(i.kind)||
   !Number.isSafeInteger(i.at)||!Number.isSafeInteger(i.expires)||i.at>now+2000||i.expires<=now||
   i.expires<=i.at||i.expires-i.at>60000)return reject('SCOPE');
 const {domain,room,ref,round,wallet,user,subject,amount,card,club,kind}=i;
 const authArgs=[net,domain,room,a.sessionHash,chain,user,wallet,nowSec];
 const read=()=>db.prepare(select).bind(ref,wallet,wallet,...authArgs);
 let row=await read().first();
 if(!row&&lookup)return err('PENDING','尚未确认到账',404);
 if(!row){
  let point;
  if(live){
   if(kind!=='starter')return reject('SCOPE');
   try{point=await snapshot(db,env,wallet)}catch{return reject('BALANCE_PENDING')}
  }else if(!await ensureOpeningBalance(db,env,wallet,net,nowSec))return reject('BALANCE_PENDING');
  const available=await db.prepare(`SELECT available,
   (SELECT count(*) FROM t9_starters) n,(SELECT count(*) FROM t9_starters WHERE club=?) team
   FROM p0_balances WHERE wallet=? AND account=?`).bind(club,wallet,wallet).first();
  if(!available)return reject('BALANCE_PENDING');
  const issue=grantTerms(i,available.available,available);
  if(issue)return reject(issue);
  const receipt='A9-'+crypto.randomUUID();
  const args=kind==='starter'?[ref,subject,user,wallet,club,round,room,domain,receipt,nowSec]:
   [ref,'claim_'+ref,domain,room,subject,wallet,wallet,club,round,amount,card,card?'t9_'+ref:null,receipt,nowSec];
  const guard=live?` AND b.starter_limit=100 AND s.expires_at>unixepoch() AND ?>unixepoch()
    AND ?=(${liveRound}) AND ?=${teamSql} AND ${starterGuard()}`:'';
  const extra=live?[ctx.approvedUntil,round,club,wallet,point.receipt]:[];
  const sql=(kind==='starter'?starter:envelope)+identity+guard+` AND p.enabled=1
    AND NOT EXISTS(SELECT 1 FROM p0_receipts WHERE ref=?)
    AND NOT EXISTS(SELECT 1 FROM business_audit) AND NOT EXISTS(SELECT 1 FROM p3_audit)
    ON CONFLICT(ref) DO NOTHING`;
  try{
   const batch=[db.prepare(sql).bind(...args,...authArgs,...extra,ref)];
   // The legacy trigger posts a book credit. In wallet mode the grant remains
   // on the reward ledger, but untransferred funds must NEVER become spendable.
   // Restore the exact pinned wallet snapshot inside the same atomic D1 batch.
   if(live)batch.push(db.prepare(`UPDATE p0_balances SET available=? WHERE wallet=? AND account=wallet
      AND EXISTS(SELECT 1 FROM t9_starters WHERE ref=? AND wallet=? AND receipt=?)`)
      .bind(point.amount,wallet,ref,wallet,receipt));
   const out=await db.batch([...batch,read()]);
   row=out.at(-1).results[0];
  }catch{
   // Another worker may have committed first. Never manufacture a receipt.
   row=await read().first();
  }
 }
 if(!row)return reject('NOT_CREDITED');
 for(const [key,value] of Object.entries({kind,subject,domain,scope:room,club,round,amount,card}))
  if(row[key]!==value)return reject('INTENT_CONFLICT');
 if(kind==='starter'&&row.user_id!==user)return reject('INTENT_CONFLICT');
 const proof=JSON.stringify({v:1,purpose:'A9_CREDIT',iss:'A9',aud:'T9',network:chain,domain,room,
   ref,subject,wallet,club,round,kind,amount,card,cardId:row.card_id,receipt:row.receipt,status:'CREDITED',...(live?{ledger:'reward-only'}:{}),at:row.created});
 try{
  const sig=await service.sign(proof);
  if(typeof sig!=='string'||!/^[\w-]{86}$/.test(sig))throw Error();
  return ok({raw:proof,signature:sig});
 }catch{return err('RECEIPT_PENDING','请查询原领取记录',503)}
}
