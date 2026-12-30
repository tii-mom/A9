// Private read-only A9 projection. D1 returns only confirmed facts and public round data.
// Never accept a round, a team or a wallet asserted by the T9 browser.
export const roundSql=`SELECT r.round_id,r.status,r.target_price_usd_e8,r.twap_24h_usd_e8,
 r.stake_open_at,r.stake_close_at,r.updated_at,r.qualified_candles,r.settled_at,
 f.status_code AS final_code,f.settled_at AS final_at,
 (SELECT json_group_array(qualified) FROM (
   SELECT qualified FROM round_candles WHERE round_id=r.round_id ORDER BY candle_index
 )) AS hours,
 (SELECT status FROM warmup_rounds WHERE round_id=r.round_id) AS warmup
 FROM rounds_cache r LEFT JOIN v17_round_finality_snapshots f
 ON f.round_id=r.round_id AND f.network='mainnet' AND f.candle_hash=r.candle_hash
 ORDER BY r.round_id DESC LIMIT 1`
const memberSql=`SELECT t.team_id,t.name,t.bind_status,
 CASE WHEN g.joined_at<=v.first_at THEN g.team_id END AS joined_team,
 v.first_at,v.first_round,NOT EXISTS(SELECT 1 FROM quest_card_stake_intents prior
 WHERE prior.wallet_key=w.wallet_key AND prior.round_id<v.first_round AND prior.status='VERIFIED'
 AND prior.card_verified=1 AND length(prior.stake_tx_hash)>0) AS first_ever FROM wallet_bindings w
 LEFT JOIN team_members g ON g.wallet_address=w.wallet_address
 LEFT JOIN team_groups t ON t.team_id=g.team_id
 LEFT JOIN (SELECT wallet_key,min(updated_at) first_at,min(round_id) first_round
  FROM quest_card_stake_intents WHERE status='VERIFIED' AND card_verified=1
  AND stake_tx_hash IS NOT NULL AND length(stake_tx_hash)>0 AND round_id=?
  GROUP BY wallet_key) v ON v.wallet_key=w.wallet_key
 WHERE w.tg_user_id=? AND w.pending_wallet_key IS NULL AND w.pending_wallet_address IS NULL AND w.pending_effective_at IS NULL LIMIT 2`
const positive=n=>Number.isSafeInteger(n)&&n>0
function price(raw){
 if(typeof raw!=='string'||!/^[1-9][0-9]{0,15}$/.test(raw))throw Error('A9_PRICE')
 const v=raw.padStart(9,'0')
 return (v.slice(0,-8)+'.'+v.slice(-8)).replace(/0+$/,'').replace(/\.$/,'')
}
export function mapRound(config,r,now){
 if(config?.network!=='mainnet'||config.protocolVersion!=='v17.5')throw Error('A9_SOURCE')
 const id=config.poolState?.currentRoundId
 if(id===0&&!r)return null
 if(!positive(id)||id!==r?.round_id||!Number.isFinite(r.updated_at)||r.updated_at*1000>now+3000||
    r.updated_at*1000<now-90000)throw Error('A9_STALE')
 const hours=JSON.parse(r.hours)
 if(!Array.isArray(hours)||hours.length>12||hours.some(x=>x!==0&&x!==1))throw Error('A9_CANDLES')
 const d={round:id,seq:Math.round(r.updated_at*1000),price:{current:price(r.twap_24h_usd_e8),target:price(r.target_price_usd_e8),hours}}
 let expires=Math.min(now+30000,d.seq+90000)
 if(r.status==='UNOPENED'&&r.warmup==='OPEN')d.phase='warmup'
 else if(r.status==='ACTIVE'&&positive(r.stake_open_at)&&r.stake_close_at>r.stake_open_at&&now>=r.stake_open_at*1000){
   d.phase=now<r.stake_close_at*1000?'lock':'price'
   if(d.phase==='lock'){d.until=r.stake_close_at*1000;expires=Math.min(expires,d.until)}
 }else if(['SUCCEEDED','FAILED'].includes(r.status)&&positive(r.settled_at)&&r.settled_at===r.final_at&&
          r.final_code===(r.status==='SUCCEEDED'?2:3)&&hours.length===12&&hours.reduce((a,b)=>a+b,0)===r.qualified_candles&&
          (r.qualified_candles>=8)===(r.status==='SUCCEEDED')){
   d.phase='settle';d.result=r.final_code===2?'passed':'failed'
 }else throw Error('A9_UNCONFIRMED')
 return {d,expires}
}
export function activitySource({db,configuration,now=Date.now}){
 if(!db?.prepare||typeof configuration!=='function')throw Error('A9_SOURCE')
 return Object.freeze({
  async current(){
   const [cfg,r]=await Promise.all([configuration(),db.prepare(roundSql).first()])
   return mapRound(cfg,r,now())
  },
  async member(uid,round){
   if(!/^[1-9][0-9]*$/.test(uid)||!positive(round))throw Error('SCOPE')
   const {results}=await db.prepare(memberSql).bind(round,uid).all()
   if(!Array.isArray(results)||results.length>1)throw Error('AMBIGUOUS')
   const p=results[0]
   const team=p?.bind_status==='bound'&&/^[A-Za-z0-9_-]{2,32}$/.test(p.team_id)?p.team_id:null
   return {team,first:p?.first_ever===1,name:team?p.name:null,stake:p?.first_round===round&&positive(p.first_at),stakeTeam:team&&p.joined_team===team?team:null}
  }
 })
}
