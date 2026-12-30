// The private book attests a NET balance inclusive of all entries at this revision.
// No chain balance is added to locally confirmed rewards. No client-supplied wallet snapshot.
const bytes=x=>Uint8Array.from(atob(x.replaceAll('-','+').replaceAll('_','/')),v=>v.charCodeAt(0))
export async function verifyStatement(raw,signature,key){
 if(typeof raw!=='string'||raw.length>4096||typeof signature!=='string'||typeof key!=='string'||
    !/^[\w-]{86}$/.test(signature)||!/^[\w-]{43}$/.test(key))return false
 const pub=await crypto.subtle.importKey('raw',bytes(key),'Ed25519',false,['verify'])
 return crypto.subtle.verify('Ed25519',pub,bytes(signature),new TextEncoder().encode(raw))
}
export async function syncAvailable(db,env,wallet,network,at){
 try{
  const read=()=>db.prepare(`SELECT b.available,c.revision,c.source_seq,c.as_of,c.source_amount FROM p0_balances b
   JOIN balance_checkpoint c ON c.wallet=b.wallet WHERE b.account=? AND b.wallet=?`).bind(wallet,wallet).first()
  if(!env.A9_LEDGER?.snapshot||!env.A9_BOOK_VERIFY_KEY)return false
  let prior=await read()
  // First visit after a confirmed box delivery. The existing D1 trigger posts
  // only verified deferred receipts. Fetch the inclusive net at the NEW revision.
  if(!prior&&await db.prepare('SELECT 1 FROM p1_deferred_credit WHERE account=? AND posted=0 LIMIT 1').bind(wallet).first()){
   await db.prepare(`INSERT INTO p0_balances(account,wallet,available) SELECT ?,?,'0'
    WHERE EXISTS(SELECT 1 FROM business_profile WHERE id=1 AND network=?)
     AND EXISTS(SELECT 1 FROM p1_verified_deferred WHERE account=? AND wallet=?)
     AND NOT EXISTS(SELECT 1 FROM p1_deferred_credit d WHERE d.account=? AND d.posted=0 AND
        NOT EXISTS(SELECT 1 FROM p1_verified_deferred v WHERE v.opening_id=d.opening_id AND v.wallet=d.wallet))
     AND NOT EXISTS(SELECT 1 FROM p0_box_credits WHERE account=?)
     AND NOT EXISTS(SELECT 1 FROM p0_receipts WHERE wallet=?)
     AND NOT EXISTS(SELECT 1 FROM p0_fills WHERE buyer=? OR seller=?)
     ON CONFLICT DO NOTHING`).bind(wallet,wallet,network,wallet,wallet,wallet,wallet,wallet,wallet,wallet).run()
   prior=await read()
   if(!prior)return false
  }
  const revision=prior?.revision??0,nonce=crypto.randomUUID()
  const {raw,signature}=await env.A9_LEDGER.snapshot({network,wallet,revision,nonce})
  if(!await verifyStatement(raw,signature,env.A9_BOOK_VERIFY_KEY))return false
  const s=JSON.parse(raw)
  if(s.purpose!=='A9_NET_AVAILABLE'||s.wallet!==wallet||s.network!==network||s.nonce!==nonce||s.revision!==revision||
    s.reconciled!==true||!Number.isSafeInteger(s.at)||s.at>at+3||s.at<at-30||s.at<(prior?.as_of??0)||
    !Number.isSafeInteger(s.seq)||s.seq<0||typeof s.available!=='string'||!/^(0|[1-9]\d{0,18})$/.test(s.available)||
    BigInt(s.available)>9223372036854775807n)return false
  if(prior&&s.seq<=prior.source_seq)return s.seq===prior.source_seq&&s.available===prior.available&&s.available===prior.source_amount&&
     (await read())?.revision===revision
  const actions=[]
  if(!prior)actions.push(db.prepare(`INSERT INTO p0_balances(account,wallet,available) SELECT ?,?,'0'
     WHERE NOT EXISTS (SELECT 1 FROM p1_deferred_credit WHERE account=? AND posted=0)
      AND NOT EXISTS(SELECT 1 FROM p0_box_credits WHERE account=?)
      AND NOT EXISTS(SELECT 1 FROM p0_receipts WHERE wallet=?)
      AND NOT EXISTS(SELECT 1 FROM p0_fills WHERE buyer=? OR seller=?)`).bind(wallet,wallet,wallet,wallet,wallet,wallet,wallet))
  actions.push(db.prepare(`UPDATE balance_checkpoint SET source_seq=?,as_of=?,source_amount=?,source_receipt=?
    WHERE wallet=? AND revision=? AND source_seq<? AND EXISTS(SELECT 1 FROM business_profile WHERE id=1 AND network=?)
    AND NOT EXISTS(SELECT 1 FROM p1_deferred_credit WHERE account=? AND posted=0)`)
    .bind(s.seq,s.at,s.available,JSON.stringify({raw,signature}),wallet,prior?revision:1,s.seq,network,wallet))
  const results=await db.batch(actions)
  if(!results.at(-1).meta.changes)return false
  const after=await read()
  return after?.source_seq===s.seq&&after.available===s.available
 }catch{return false}
}
