import {genesisBasis,validClaims,claimsSQL} from '../../src/genesis-gates.mjs';
import {progress} from '../../src/continuity.mjs';
import {requireEvidence} from './continuity-proof.mjs';
import {POOL_TIERS} from '../../src/paid-chest-rewards.mjs';
const tiers=['T1','T2','T3','T4','T5'];
function check(ok,msg='PERIOD_DOCUMENT'){if(!ok)throw Error(msg)}
const positive=(n,max)=>Number.isSafeInteger(n)&&n>0&&n<=max;
const exact=(o,s)=>o&&Object.keys(o).sort().join()===s.split(' ').sort().join();
export function checkPeriod(doc){
 const {period:p,buyer,referral,counts,first}=doc;
 check(!doc.grants&&exact(p,'basis number offers')&&positive(p.number,53)&&p.number>=2&&
  p.basis===genesisBasis&&doc.rule==='GENESIS_V1'&&Array.isArray(p.offers)&&p.offers.length>0&&p.offers.length<=4&&first>=11);
 const totals=Object.fromEntries(tiers.map(t=>[t,0])),seen=new Set();
 for(const row of p.offers){
  check(exact(row,'sku price units cards')&&positive(row.price,900000000000000)&&positive(row.units,1000000000)&&
    !seen.has(row.sku)&&POOL_TIERS.some(x=>x.tier===row.sku));
  seen.add(row.sku);
  check(row.cards&&Object.keys(row.cards).length>0&&Object.keys(row.cards).every(t=>tiers.includes(t)&&positive(row.cards[t],33))&&
   Object.values(row.cards).reduce((n,c)=>n+c,0)<=33);
  for(const [t,n] of Object.entries(row.cards))totals[t]+=row.units*n;
 }
 check(tiers.every(t=>buyer[t]===totals[t]&&counts[t]===buyer[t]+referral[t])&&!referral.T4&&!referral.T5,'PERIOD_ALLOCATION');
}
export async function authorizePeriod(db,doc,att,now,stmts){
 requireEvidence(db,doc,att);
 checkPeriod(doc);
 const {period:p,first}=doc;
 const next=await db.prepare(`SELECT coalesce(max(p.number),1)+1 next,coalesce(max(i.last_round),10) end
 FROM c17_period p JOIN inv_issues i ON i.batch_id=p.batch`).first();
 check(next.next===p.number&&first>next.end,'PERIOD_OVERLAP');
 const scope=await db.prepare('SELECT s.* FROM c17_scope s JOIN g18_approvals g USING(seq) WHERE g.kind=s.rare AND g.evidence=s.proof').first();
 check(scope,'GOVERNANCE_REQUIRED');
 const current=await db.prepare('SELECT max(round_id) n FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=?').bind(now).first();
 const meter=progress((await db.prepare("SELECT * FROM inv_balance WHERE batch_id='batch_1'").all()).results);
 const before=p.number===2?11:first;
 check(current.n>=1&&current.n<before&&(p.number===2||current.n>=11),'PERIOD_WINDOW');
 check(att.round===current.n&&att.deadline>now,'INDEPENDENT_ROUND');
 check(meter.triple&&validClaims(await db.prepare(claimsSQL).first(),meter),'CONSUMPTION_REQUIRED');
 // Recheck inside the transaction. Credit only original mints from batch_1.
 stmts.push(db.prepare(`INSERT INTO p3_guard SELECT coalesce((
  (SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=?)=?
  AND count(*)=6 AND min(actual=minted_count AND free>=0)=1
  AND sum(minted_count*tradable)=? AND sum(minted_count*tradable*CASE tier WHEN 'T1' THEN 100 WHEN 'T2' THEN 1000
  WHEN 'T3' THEN 10000 WHEN 'T4' THEN 100000 WHEN 'T5' THEN 1000000 END)=?
  AND sum(minted_count)=? AND (SELECT cards=? AND claims=assigned AND wallets=assigned AND malformed=0 FROM (${claimsSQL}))),0)
  FROM inv_balance WHERE batch_id='batch_1'`).bind(now,current.n,meter.count,meter.face,meter.all,meter.all-meter.count));
 stmts.push(db.prepare('INSERT INTO g18_approvals VALUES(?,?,?,?,?,?,?)')
  .bind(doc.seq,genesisBasis,att.evidence,current.n,meter.count,meter.face,meter.all));
 stmts.push(db.prepare('INSERT INTO c17_period VALUES(?,?,?,?,?)').bind(doc.batch,p.number,doc.seq,p.basis,att.evidence??'0'.repeat(64)));
 for(const row of p.offers){
  const {tier,count}=POOL_TIERS.find(t=>t.tier===row.sku).referralCards[0];
  stmts.push(db.prepare('INSERT INTO c17_offers VALUES(?,?,?,?,?,?,?)').bind(doc.batch,row.sku,row.price,row.units,JSON.stringify(row.cards),tier,count));
 }
}
