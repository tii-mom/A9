import {catalogDigest} from '../../src/v175/d1-catalog.mjs';
import {poolPlans} from '../../src/finite-pool.mjs';
import {version as migration} from '../../src/v175/genesis-schema.mjs';
import {requireEvidence} from './continuity-proof.mjs';

// Candidate ceilings. The migration alone changes no budgets or quotas.
export const poolPolicy=async(rare='ORDER_ROUND',scopeEvidence=null)=>({
 rule:'GENESIS_V1',rare,scopeEvidence,odds:'COHORT_V1',
 pool:await catalogDigest(poolPlans),base:370000000,bonus:90000000,
 quotas:[43400,39750,2020].map((n,i)=>['CHEST_REFERRAL','T'+(i+1),n])
});
export async function preparePool(db,doc,att,now){
 if(!['ORDER_ROUND','LEGACY_ONLY'].includes(doc.rare))throw Error('RARE_SCOPE');
 requireEvidence(db,doc,att);
 const target=await poolPolicy(doc.rare,doc.scopeEvidence);
 if(!(att.synthetic&&db.localInventoryLab===true)&&(att.governanceScopeConfirmed!==true||att.synthetic))throw Error('GOVERNANCE_REQUIRED');
 for(const k of Object.keys(target))if(JSON.stringify(target[k])!==JSON.stringify(doc[k]))throw Error('POOL_DOCUMENT');
 if((await db.prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1').first()).name!==migration)
   throw Error('POOL_VERSION');
 const sql=s=>db.prepare(s);
 const direct=await sql("SELECT 1 FROM sqlite_master WHERE name='direct_control'").first();
 const stmts=[
  sql("INSERT INTO g18_approvals(seq,kind,evidence,approved_round) VALUES(?,?,?,0)").bind(doc.seq,doc.rare,att.evidence??'0'.repeat(64)),
  sql('INSERT INTO c17_scope VALUES(1,?,?,?)').bind(doc.seq,doc.rare,att.evidence??'0'.repeat(64)),
  ...(direct?[sql('INSERT INTO p3_guard SELECT NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled<>0)')]:[]),
  sql(`INSERT INTO p3_guard SELECT accepting=0 AND NOT EXISTS(SELECT 1 FROM f40_shelf)
   AND NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>=unixepoch())
   AND NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE lease_until>=unixepoch())
   AND (SELECT principal<=10000000 AND bonus<=17544120 FROM c17_usage)
   FROM p0_season WHERE id=1`),
  sql(`UPDATE promo_budget_ledger SET cap_raw='90000000000000000',updated_at=?
    WHERE bucket_key='presale_promo' AND cap_raw='48000000000000000' AND CAST(spent_raw AS INTEGER)<=17544120000000000`).bind(now),
  sql('INSERT INTO p3_guard SELECT changes()=1')
 ];
 for(const p of poolPlans){
  stmts.push(sql('INSERT INTO f40_shelf(sku) VALUES(?)').bind(p.sku),
    sql(`INSERT INTO f40_stock SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.amount'),
      json_extract(value,'$.cards'),json_extract(value,'$.n'),json_extract(value,'$.n') FROM json_each(?)`).bind(p.sku,JSON.stringify(p.rows)));
  for(let i=0;i<5;i++){
   const n=p.rows.reduce((s,r)=>s+r.n*r.cards[i],0);
   if(n)stmts.push(sql(`INSERT INTO quest_card_supply_reservations VALUES('batch_1',?,'CHEST',?,1,?,?,'RESERVED',?,?)`)
    .bind('T'+(i+1)+'_TRADABLE','f40:'+p.sku,n,n,now,now));
  }
 }
 stmts.push(sql('INSERT INTO p3_guard SELECT NOT EXISTS(SELECT 1 FROM f40_audit)'));
 return stmts;
}
