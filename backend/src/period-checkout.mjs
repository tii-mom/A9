// No keys or external submissions. Real hosts must bind an independent, current
// authorization reader, the canonical referral resolver and a finalized receipt reader.
import {catalogDigest} from './v175/d1-catalog.mjs';
import {cardPeriod,cardOffers} from './card-period.mjs';
import {encodeTextCommentBoc} from './vendor/v15-tx.js';
import {addressKey} from './ton-address.mjs';

const check=(ok,reason='PERIOD_REVIEW')=>{if(!ok)throw Error(reason)};
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const exact=(body,names)=>body&&Object.keys(body).sort().join()===names.split(' ').sort().join();
const idOk=id=>typeof id==='string'&&/^pc_[0-9a-f]{40}$/.test(id);
const memo=id=>'A9_CARDS:'+id;
const envelope=(o,address)=>({action:'card_period',refId:o.id,transaction:{validUntil:o.expires,
 messages:[{address,amount:String(o.total),payload:encodeTextCommentBoc(memo(o.id))}]}});
export function periodCheckout(db,{authority,network,recipient,now}){
 check(network==='mainnet'&&/^0:[0-9a-f]{64}$/.test(recipient)&&typeof now==='function'&&
  ['check','inspect','attribution'].every(k=>typeof authority?.[k]==='function'),'PERIOD_CLOSED');
 const read=(q,...args)=>db.prepare(q).bind(...args).first();
 async function current(digest,at){
  const items=await cardOffers(db,at);
  const f=items.find(o=>o.digest===digest);
  check(f&&hash(digest),'PERIOD_CLOSED');
  const a=await authority.check({network,digest,recipient,at,batch:f.batch});
  check(a?.approved===true&&a.revoked===false&&a.independent===true&&a.digest===digest&&
    a.batch===f.batch&&a.network===network&&a.recipient===recipient&&a.at===at&&a.round===f.currentRound&&
    a.intakeReady===true&&a.reconciliationReady===true,'PERIOD_CLOSED');
  return items.filter(o=>o.digest===digest);
 }
 const service=cardPeriod(db,{network,recipient,now,identify:async identity=>identity,
  inspect:async args=>{
   const event=await authority.inspect({...args,memo:memo(args.order.id)});
   check(event?.memo===memo(args.order.id)&&event?.exclusive===true&&event?.digest===args.order.digest,'UNVERIFIED');
   return event;
  }});
 async function offers(){
  const at=now(),first=(await cardOffers(db,at))[0];
  if(!first)return [];
  return (await current(first.digest,at)).map(f=>({...f,checkout:true,recipient}));
 }
 async function reserve(actor,body,key){
  check(exact(body,'walletAddress batch sku digest qty')&&actor.wallet===addressKey(body.walletAddress)&&
   typeof key==='string'&&/^[A-Za-z0-9._:-]{8,128}$/.test(key)&&hash(body.digest),'ORDER_CONFLICT');
  const {batch,sku,digest,qty}=body,at=now();
  const f=(await current(digest,at)).find(x=>x.batch===batch&&x.sku===sku);
  check(f&&Number.isInteger(qty)&&qty>0&&qty<=10);
  const id='pc_'+(await catalogDigest([network,actor.owner,actor.wallet,key])).slice(0,40);
  const referral=await authority.attribution({...actor});
  check(referral===null||referral?.inviter&&referral?.inviteWallet,'ATTRIBUTION_REQUIRED');
  const user={owner:actor.owner,wallet:actor.wallet,inviter:referral?.inviter??null,inviteWallet:referral?.inviteWallet??null};
  const previous=await read('SELECT * FROM c17_orders WHERE id=?',id);
  check(!await read('SELECT 1 FROM g18_reviews WHERE id=?',id),'ALREADY_REVIEWED');
  const order=await service.reserve(user,{id,batch,sku,digest,qty,expires:previous?.expires??at+600});
  return {id,sku,qty,batch,digest,total:String(order.total),expires:order.expires,recipient,
   cards:f.cards,a9:0,wallet:order.wallet,kind:'CARDS_ONLY'};
 }
 async function review(actor,intent){
  const at=now();check(idOk(intent?.refId));
  const o=await read(`SELECT o.*,r.digest FROM c17_live o JOIN c17_period p USING(batch) JOIN inv_receipts r USING(seq)
   WHERE o.id=? AND o.owner=? AND o.wallet=? AND o.kind IS NULL`,intent.refId,actor.owner,actor.wallet);
  check(o&&o.expires>at&&o.at<=at&&JSON.stringify(intent)===JSON.stringify(envelope(o,recipient)));
  const offer=(await current(o.digest,at)).find(f=>f.sku===o.sku);
  check(offer&&offer.price*o.qty+offer.feeNano===o.total&&o.round===offer.currentRound);
  // Once the review leaves the server there is no second signature attempt.
  await db.batch([db.prepare(`INSERT INTO g18_reviews SELECT id,? FROM c17_live
   WHERE id=? AND kind IS NULL AND expires>? AND (SELECT accepting FROM p0_season WHERE id=1)=1`).bind(at,o.id,at),
   db.prepare('INSERT INTO p3_guard SELECT changes()=1')]);
  return {intentId:'a9cards:'+o.id,expiresAt:o.expires};
 }
 // Called only from an independent reconciler. Never expose an HTTP settle method.
 async function reconcile(id,reference){
  check(idOk(id)&&hash(reference));
  return service.settle(id,reference);
 }
 return {offers,reserve,review,reconcile};
}
