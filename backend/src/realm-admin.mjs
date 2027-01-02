// Only used from the authenticated admin dashboard. Keep order rows, wallet
// identifiers, governance documents and receipt proofs outside this projection.
import {operations} from './continuity.mjs';
import {claimsSQL,progress,firstPlan} from './genesis-gates.mjs';
import {poolSummary,poolPlans} from './finite-pool.mjs';
import {catalogDigest} from './v175/d1-catalog.mjs';

export async function poolAuthorityReady(db){
 const migration=await db.prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1').first();
 if(migration?.name!=='0018_genesis_gate.sql')return false;
 return !!await db.prepare(`SELECT 1 FROM inv_policy p JOIN c17_scope s USING(seq)
   JOIN g18_approvals g USING(seq) WHERE s.rare=g.kind AND s.proof=g.evidence
   AND json_extract(p.body,'$.pool')=? AND json_extract(p.body,'$.base')=370000000
   AND json_extract(p.body,'$.bonus')=90000000
   AND EXISTS(SELECT 1 FROM promo_budget_ledger WHERE bucket_key='presale_promo' AND cap_raw='90000000000000000')`)
   .bind(await catalogDigest(poolPlans)).first();
}
export async function adminRealms(db,now){
 if(!await poolAuthorityReady(db))return {state:'UNAPPROVED'};
 const result=await db.batch([
  db.prepare("SELECT * FROM inv_balance WHERE batch_id='batch_1'"),
  db.prepare(claimsSQL),
  db.prepare(`SELECT coalesce(max(round_id),0) n FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=?`).bind(now),
  db.prepare("SELECT 1 FROM c17_period p JOIN g18_approvals a USING(seq) WHERE p.number=2 AND a.kind='SIX_AND_DUAL' AND a.evidence=p.evidence"),
  db.prepare('SELECT round,t4,t5 FROM c17_limits')
 ]);
 if(result.some(x=>!x.success||!Array.isArray(x.results)))throw Error('OPS_INCOMPLETE_RESULT');
 const [pools,[claims],[round],approved,limits]=result.map(x=>x.results);
 const meter=progress(pools);
 const {usage,scope,channels,unopenedA9,tiers}=await operations(db);
 const plan=firstPlan(meter,claims,tiers,round.n,approved.length===1);
 const inventory=await poolSummary(db);
 const boxes=Object.entries(inventory).map(([sku,x])=>({sku,remaining:x.remaining,pending:x.pending,available:x.available,active:x.active}));
 return {state:plan.state,round:round.n,plan,metrics:meter.metrics,usage,unopenedA9,tiers,boxes,
   rareScope:scope.rare,limits:limits.find(l=>l.round===round.n)??null,
   channels:channels.map(({tier,available,state})=>({tier,available,state}))};
}
export function adminRealmsText(x){
 if(!x.plan)return '首期固定奖池尚未核准，暂不开放新单。';
 const {plan:p}=x;
 return ['首期实发核对 · 仅供复核，不自动发行',
  '新人领取 '+p.members+' 人 · 已结算 '+p.paid+' 盒 · 商品货款 '+(p.cents/100).toFixed(2)+' GRAM',
  ...x.metrics.map(m=>({count:'可交易原卡',face:'原始卡面',all:'六池原卡'})[m.id]+' '+m.value+' / '+m.cap+' · 距安全线 '+m.gap),
  '未开盒待兑现 '+x.unopenedA9+' A9 · 已占基础 '+x.usage.principal+' · 已占加赠 '+x.usage.bonus,
  '邀请可用 '+x.channels.map(q=>q.tier+' '+q.available).join(' · '),
  ...(x.rareScope==='ORDER_ROUND'&&x.limits?['本轮稀有卡剩余 T4 '+x.limits.t4+' · T5 '+x.limits.t5]:[]),
  '实际核准另查 · '+x.state].join('\n');
}
