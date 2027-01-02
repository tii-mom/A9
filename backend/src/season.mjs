import {BLIND_CHEST_TIERS,POOL_TIERS,REALM_S53_TIERS} from './paid-chest-rewards.mjs';
import {gate,protect,N} from './season-pace.mjs';
export const mode='fresh60';
export const counts=Object.freeze([0,300000,49988,9999,800,80]);
export function cardVector(reward){
 return counts.map((_,k)=>reward.cards.filter(c=>c.tier==='T'+k).reduce((a,c)=>a+c.count,0));
}
export const limits=new Map([...BLIND_CHEST_TIERS,...POOL_TIERS,...REALM_S53_TIERS].map(p=>[p.skuId,counts.map((_,k)=>Math.max(...p.blindRewards.map(g=>cardVector(g)[k])))]));
export function quoteSeason(t,r,s,q,repeat){
 if(!Number.isSafeInteger(r)||!limits.has(s?.skuId)||!Number.isInteger(q)||q<1||q>10)return 'invalid';

  if(r<1||r>N)return 'ended';
  const max=limits.get(s.skuId);
  if(t.base<s.baseA9*q)return 'base';
  const risk=(s.maxA9-s.baseA9)*q;
  const reason=gate(mode,r,t.bonus,risk,repeat?1:0)||protect(mode,r,t.base,t.bonus,t.cards,s,q,max);
  if(reason)return reason;
  const shortage=t.cards.findIndex((v,k)=>v<q*max[k]);
  return shortage===-1?'':'T'+shortage;
}
export const tradingFloor=100000000000n;
export const starterCard=c=>c?.tier==='T1'&&c.sourceKind==='NEWBIE_FREE';
export const canTrade=raw=>/^(0|[1-9][0-9]*)$/.test(String(raw))&&BigInt(raw)>=tradingFloor;
export function starterCap(round){
 if(!Number.isSafeInteger(round)||round<1)throw Error('ROUND');
 return 20+Math.floor(80*(Math.min(round,N)-1)/(N-1));
}
