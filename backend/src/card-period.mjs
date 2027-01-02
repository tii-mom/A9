// Trusted application service. No user supplied payment flags, stock counts or approval overrides.
// The caller binds the existing identity/referral service and independent receipt reader.
import {QUEST_CARD_TIERS} from './quest-card-engine.mjs';
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const key=s=>typeof s==='string'&&/^[a-zA-Z0-9_:-]{1,128}$/.test(s);
const wallet=s=>typeof s==='string'&&/^0:[0-9a-f]{64}$/.test(s);
const time=n=>Number.isSafeInteger(n)&&n>0;
export async function cardOffers(db,now){
 check(time(now),'TIME');
 return (await db.prepare(`SELECT p.number,f.*,r.digest,(SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=?) currentRound,f.units-coalesce((
 SELECT sum(qty) FROM c17_live l WHERE l.batch=f.batch AND l.sku=f.sku),0) available
 FROM c17_period p JOIN g18_approvals g ON g.seq=p.seq AND g.kind=p.basis AND g.evidence=p.evidence JOIN c17_offers f USING(batch) JOIN inv_receipts r ON r.seq=p.seq JOIN inv_issues i ON i.batch_id=p.batch
 WHERE i.effective<=? AND (i.ends IS NULL OR i.ends>?) AND (SELECT max(round_id) FROM rounds_cache
 WHERE stake_open_at>0 AND stake_open_at<=?) BETWEEN i.first_round AND i.last_round
 AND (SELECT accepting FROM p0_season WHERE id=1)=1 ORDER BY f.sku`).bind(now,now,now,now).all()).results
 .map(f=>({...f,cards:JSON.parse(f.cards),a9:0,kind:'CARDS_ONLY',feeNano:60000000}));
}
export function cardPeriod(db,{identify,inspect,now,network,recipient}){
 check(['mainnet','testnet'].includes(network)&&typeof identify==='function','TARGET');
 const get=(sql,...args)=>db.prepare(sql).bind(...args).first();
 const order=id=>get('SELECT * FROM c17_orders WHERE id=?',id);
 const state=id=>get('SELECT * FROM c17_resolution WHERE id=?',id);
 const list=async auth=>{
  const user=await identify(auth);
  return (await db.prepare(`SELECT l.id,l.batch,p.number,l.sku,l.qty,l.cards,l.kind,l.total,l.expires,
   (SELECT json_group_array(box) FROM c17_opens z WHERE z.id=l.id) opened FROM c17_live l JOIN c17_period p USING(batch)
   WHERE l.owner=? AND l.wallet=? ORDER BY l.at DESC`).bind(user.owner,user.wallet).all()).results
   .map(o=>({...o,cards:JSON.parse(o.cards),opened:JSON.parse(o.opened),a9:0}));
 };
 async function reserve(auth,{id,batch,sku,digest,qty,expires}){
  check(wallet(recipient)&&typeof inspect==='function','TARGET');
  const user=await identify(auth),at=now();
  const {owner,wallet:address,inviter=null,inviteWallet=null}=user;
  check(time(at)&&time(expires)&&key(id)&&key(owner)&&wallet(address)&&Number.isInteger(qty)&&qty>=1&&qty<=10&&
   (inviter===null?inviteWallet===null:key(inviter)&&wallet(inviteWallet)&&owner!==inviter&&address!==inviteWallet),'IDENTITY');
  const replay=async()=>{
   const prev=await order(id);
   if(prev)check(prev.owner===owner&&prev.wallet===address&&prev.sku===sku&&prev.batch===batch&&prev.qty===qty&&
    prev.expires===expires&&prev.inviter===inviter&&prev.invite_wallet===inviteWallet,'ORDER_CONFLICT');
   return prev;
  };
  const previous=await replay();
  if(previous){
   check(previous.expires>at&&!(await state(id)),'ORDER_CLOSED');
   return previous;
  }
  const offer=(await cardOffers(db,at)).find(f=>f.batch===batch&&f.sku===sku&&f.digest===digest);
  check(offer&&offer.available>=qty&&expires>at,'PERIOD_CLOSED');
  const total=offer.price*qty+offer.feeNano;
  try{
   await db.prepare(`INSERT INTO c17_orders SELECT ?,?,?,?,?,?,?,?,
    (SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=?),?,?,?`)
    .bind(id,batch,sku,owner,address,inviter,inviteWallet,qty,at,at,expires,total).run();
  }catch(e){const r=await replay();if(r){check(r.expires>now()&&!(await state(id)),"ORDER_CLOSED");return r}throw e}
  return order(id);
 }
 async function settle(id,reference){
  check(wallet(recipient)&&typeof inspect==='function','TARGET');
  const o=await order(id),at=now();
  check(o&&time(at)&&at>=o.at,'ORDER');
  const existing=await state(id);
  if(existing){check(existing.receipt===reference,'RECEIPT_CONFLICT');return existing}
  const proof=await get('SELECT digest FROM c17_period JOIN inv_receipts USING(seq) WHERE batch=?',o.batch);
  const event=await inspect({order:{...o,digest:proof?.digest},network,reference,recipient});
  check(event?.verified===true&&event.final===true&&event.network===network&&event.id===id&&event.reference===reference&&
    typeof reference==='string'&&/^[a-f0-9]{64}$/.test(reference),'UNVERIFIED');
  if(event.kind==='PAID'){
   check(event.sender===o.wallet&&event.recipient===recipient&&event.amountNano===String(o.total)&&
    time(event.receivedAt)&&event.receivedAt>=o.at&&event.receivedAt<=o.expires&&event.receivedAt<=at,'REVIEW_PAYMENT');
  }else if(event.kind==='CLEARED'){
   check(event.noInbound===true&&time(event.scanThrough)&&event.scanThrough>o.expires+3600&&event.scanThrough<=at,'SCAN_REQUIRED');
  }else check(event.kind==='REFUNDED'&&event.returnedTo===o.wallet&&event.inboundMatched===true&&event.refundConfirmed===true,'REFUND_REQUIRED');
  await db.prepare(`INSERT INTO c17_resolution SELECT ?,?,?,? WHERE NOT EXISTS(
   SELECT 1 FROM presale_inbound_txs WHERE tx_hash=?) ON CONFLICT(id) DO NOTHING`)
   .bind(id,event.kind,reference,at,reference).run();
  const r=await state(id);check(r?.receipt===reference&&r.kind===event.kind,'RECEIPT_CONFLICT');return r;
 }
 async function open(auth,id,box){
  const user=await identify(auth),at=now();
  const o=await get("SELECT * FROM c17_live WHERE id=? AND owner=? AND wallet=? AND kind='PAID'",id,user.owner,user.wallet);
  check(time(at)&&o&&Number.isInteger(box)&&box>=1&&box<=o.qty,'NOT_ENTITLED');
  const receipt=async()=> (await db.prepare('SELECT card,tier,channel FROM c17_grants WHERE id=? AND box=? ORDER BY card').bind(id,box).all()).results;
  const expected=Object.values(JSON.parse(o.cards)).reduce((a,n)=>a+n,0)+(o.inviter?o.gift:0);
  const prior=await receipt();
  if(prior.length){check(prior.length===expected,'DELIVERY_REVIEW');return prior}
  const statements=[db.prepare('INSERT INTO c17_opens VALUES(?,?,?)').bind(id,box,at)];
  // Unique deterministic IDs make concurrent opens and retries observationally identical.
  let index=0;
  const grant=(tier,n,who,address,channel)=>{
   const spec=QUEST_CARD_TIERS[tier];
   for(let j=0;j<n;j++){
    const card='edition:'+id+':'+box+':'+index++;
    statements.push(db.prepare(`INSERT INTO quest_cards(card_id,serial_no,owner_user_id,owner_wallet_key,tier,face_value_raw,
     tradable,fusable,source_kind,source_ref,status,created_at,updated_at)
     VALUES(?,CASE WHEN ? IN ('T4','T5') THEN (SELECT coalesce(max(serial_no),0)+1 FROM quest_cards WHERE tier=?) END,
     ?,?,?,?,1,?,?,?,'OWNED',?,?)`).bind(card,tier,tier,who,address,tier,spec.faceValueRaw,+(tier!=='T5'),channel,id,at,at),
     db.prepare('INSERT INTO c17_grants VALUES(?,?,?,?,?)').bind(card,id,box,channel,tier));
   }
  };
  for(const [tier,n] of Object.entries(JSON.parse(o.cards)))grant(tier,n,o.owner,o.wallet,'PERIOD_BUYER');
  if(o.inviter)grant(o.tier,o.gift,o.inviter,o.invite_wallet,'PERIOD_INVITE');
  statements.push(db.prepare('INSERT INTO p3_guard SELECT NOT EXISTS(SELECT 1 FROM c17_period_audit)'));
  try{await db.batch(statements)}catch(e){const seen=await receipt();if(seen.length===index)return seen;throw e}
  return receipt();
 }
 async function invitations(auth){
  const user=await identify(auth);
  return (await db.prepare(`SELECT l.id,p.number,l.sku,l.tier,l.gift,l.qty,
    (SELECT count(*) FROM c17_grants g WHERE g.id=l.id AND g.channel='PERIOD_INVITE') delivered
   FROM c17_live l JOIN c17_period p USING(batch)
   WHERE l.inviter=? AND l.invite_wallet=? AND l.kind='PAID' ORDER BY l.at DESC`).bind(user.owner,user.wallet).all()).results;
 }
 return {reserve,settle,open,list,invitations};
}
