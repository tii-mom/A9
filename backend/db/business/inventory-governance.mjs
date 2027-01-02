// Offline import only. No HTTP route or signing keys. The host must authenticate
// the canonical document AND its independent anchor against trusted governance.
import {preparePool} from './pool-policy.mjs';
import {directPromos} from '../../src/inventory-promo.mjs';
import {tiers,vector} from './inventory-upgrade.mjs';
import {catalogDigest} from '../../src/v175/d1-catalog.mjs';
import {checkBusiness} from '../../src/v175/business.mjs';
import {QUEST_CARD_TIERS,GENESIS_BATCH_1_CAPS} from '../../src/quest-card-engine.mjs';
const rule=GENESIS_BATCH_1_CAPS.nextBatchRule;
function guard(ok,reason='INVALID_INVENTORY_DOCUMENT'){if(!ok)throw Error(reason)}
const integer=(n,max=10000000000)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
const exact=(obj,keys)=>obj&&Object.keys(obj).sort().join(',')===[...keys].sort().join(',');
export function issueFace(counts){
 return vector(tiers.map(t=>String(BigInt(counts[t])*BigInt(QUEST_CARD_TIERS[t].faceValueA9))));
}
export async function importDecision(db,document,proof,{verify,now,network}={}){
 guard(typeof verify==='function'&&integer(now)&&typeof proof==='string'&&proof.length>0,'NOT_AUTHORIZED');
 const doc=JSON.parse(JSON.stringify(document));
 const {seq,kind,effective,issued,announced}=doc;
 const digest=await catalogDigest(doc);
 const att=await verify({network,digest,proof});
 guard(att?.digest===digest&&att?.network===network&&att.approved===true&&att.anchored===true&&att.published===true&&
  att.owners===rule.multisigOwners&&Array.isArray(att.verifiedOwners)&&att.verifiedOwners.every(x=>typeof x==='string'&&x.length>0&&x.trim()===x)&&
  new Set(att.verifiedOwners).size>=rule.multisigThreshold&&att.verifiedOwners.length<=rule.multisigOwners,'NOT_AUTHORIZED');
 guard(integer(issued)&&integer(effective)&&integer(announced)&&announced<=issued&&issued<=effective&&
  issued-announced>=rule.noticeHours*3600&&effective<=now&&integer(seq)&&seq>=2,'NOT_EFFECTIVE');
 guard(!(await checkBusiness(db,network,true)).length,'INVENTORY_REVIEW');
 const previous=await db.prepare('SELECT * FROM inv_receipts ORDER BY seq DESC LIMIT 1').first();
 if(seq<=previous.seq){
  guard(await db.prepare('SELECT 1 FROM inv_receipts WHERE seq=? AND digest=? AND proof=?').bind(seq,digest,proof).first(),'REPLAY_CONFLICT');
  return false;
 }
 guard(doc.previous===previous.digest&&seq===previous.seq+1&&now>=previous.recorded,'STALE');
 const stmts=[db.prepare('INSERT INTO p3_guard SELECT max(seq)=? AND NOT EXISTS(SELECT 1 FROM inv_audit) FROM inv_receipts').bind(seq-1),
  db.prepare('INSERT INTO inv_receipts VALUES(?,?,?,?,?,?)').bind(seq,kind,JSON.stringify(doc),digest,proof,now)];
 const common=['kind','seq','previous','issued','announced','effective'];
 if(kind==='issue'){
  const {batch,counts,buyer,referral,first,last,ends,face}=doc;
  guard(exact(doc,[...common,'batch','counts','buyer','referral','first','last','ends','face',...(doc.grants?['grants']:[])]));
  guard(/^batch_[a-zA-Z0-9_-]{1,48}$/.test(batch)&&batch!=='batch_1'&&
    integer(first,53)&&first>=1&&integer(last,53)&&last>=first&&(ends===null||integer(ends)&&ends>now));
  guard([counts,buyer,referral,face].every(v=>exact(v,tiers))&&tiers.some(t=>counts[t]>0)&&tiers.every(t=>
    integer(counts[t],1000000000)&&integer(buyer[t],counts[t])&&integer(referral[t],counts[t])));
  if(doc.grants)for(const [channel,limits] of Object.entries(doc.grants)){
   guard(directPromos.includes(channel)&&exact(limits,tiers)&&tiers.every(t=>integer(limits[t],counts[t])),'INVALID_CHANNEL');
   for(const tier of tiers)if(limits[tier])guard(await db.prepare('SELECT 1 FROM quest_card_promo_quotas WHERE channel=? AND tier=?')
    .bind(channel,tier).first(),'INVALID_CHANNEL');
  }
  guard(tiers.every(t=>face[t]===issueFace(counts)[t]),'FACE_MISMATCH');
  const {used,total,round}=await db.prepare(`SELECT sum(minted_count) used,sum(max_supply) total,
   coalesce((SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=?),1) round
   FROM quest_card_batch_caps WHERE batch_id='batch_1' AND tradable=1`).bind(now).first();
  // Until governance clarifies how the genesis commitment is superseded, early
  // replenishment can be exercised ONLY in an isolated brand-marked SQLite lab.
  if(!(db.localInventoryLab===true&&att.synthetic===true)){
   guard(!att.synthetic&&used*10000>total*rule.consumptionThresholdBpsExclusive&&round<rule.beforeRound&&
    att.governanceScopeConfirmed===true,'GOVERNANCE_REQUIRED');
   stmts.push(db.prepare(`INSERT INTO p3_guard SELECT coalesce(max(round_id),1)<? FROM rounds_cache
    WHERE stake_open_at>0 AND stake_open_at<=?`).bind(rule.beforeRound,now));
  }
  stmts.push(db.prepare('INSERT INTO inv_issues VALUES(?,?,?,?,?,?)').bind(batch,seq,effective,ends,first,last));
  for(const tier of tiers)if(counts[tier])stmts.push(
   db.prepare('INSERT INTO quest_card_batch_caps VALUES(?,?,?,1,?,0,?,?,?)').bind(batch,tier+'_TRADABLE',tier,counts[tier],first,last,now),
   db.prepare("INSERT INTO inv_moves(batch_id,pool_key,kind,ref,delta,at) VALUES(?,?,'ISSUE',?,?,?)").bind(batch,tier+'_TRADABLE',digest,counts[tier],now));
 }else if(kind==='policy'){
  const pool=Object.hasOwn(doc,'pool');
  guard(exact(doc,[...common,'base','bonus','firstBase','firstBonus','quotas',...(pool?['pool']:[])]));
  guard(!await db.prepare("SELECT 1 FROM inv_policy WHERE json_extract(body,'$.pool') IS NOT NULL").first(),'POOL_ALREADY_ACTIVE');
  if(pool)stmts.push(...await preparePool(db,doc,att,now));
  guard(integer(doc.base,pool?370000000:200000000)&&integer(doc.bonus,pool?90000000:48000000)&&integer(doc.firstBase,doc.base)&&
    integer(doc.firstBonus,doc.bonus)&&doc.firstBase>0&&doc.firstBonus>0&&Array.isArray(doc.quotas),'BUDGET');
  stmts.push(db.prepare('INSERT INTO p3_guard SELECT coalesce(sum(principal),0)<=? AND coalesce(sum(bonus),0)<=? FROM p0_usage').bind(doc.base,doc.bonus));
  const keys=new Set();
  for(const [channel,tier,cap] of doc.quotas){
   guard(typeof channel==='string'&&channel!=='NEWBIE_FREE'&&tiers.includes(tier)&&integer(cap)&&!keys.has(channel+tier));
   keys.add(channel+tier);
   stmts.push(db.prepare(`UPDATE quest_card_promo_quotas SET cap_count=?,updated_at=?
    WHERE channel=? AND tier=? AND minted_count+reserved_count<=?
    AND ?<=(SELECT coalesce(sum(CASE WHEN c.batch_id='batch_1' THEN c.max_supply
     WHEN ?='CHEST_REFERRAL' THEN json_extract(r.body,'$.referral.'||c.tier)
     ELSE coalesce(json_extract(r.body,'$.grants.'||?||'.'||c.tier),0) END),0)
     FROM quest_card_batch_caps c JOIN inv_issues i USING(batch_id) JOIN inv_receipts r USING(seq)
     WHERE c.tier=? AND c.tradable=1)`).bind(cap,now,channel,tier,cap,cap,channel,channel,tier),
    db.prepare('INSERT INTO p3_guard SELECT changes()=1'));
  }
 }else throw Error('UNKNOWN_DECISION');
 guard(!att.synthetic||db.localInventoryLab===true,'NOT_AUTHORIZED');
 stmts.push(db.prepare('UPDATE p0_season SET rev=rev+1 WHERE id=1'),
 db.prepare("UPDATE quest_card_transparency_state SET ledger_seq=ledger_seq+1 WHERE batch_id='batch_1'"),
 db.prepare('INSERT INTO p3_guard SELECT NOT EXISTS(SELECT 1 FROM inv_audit)'));
 await db.batch(stmts);
 return true;
}
