// Amounts in nano A9. Both the preview and D1 use these rules.
import {starterCap,tradingFloor,canTrade} from './season.mjs';
export function grantTerms({kind,amount,card,round},available,used) {
 if(!Number.isInteger(round)||round<1||round>53)return 'ROUND';
 if(kind==='starter'){
  if(amount!==String(tradingFloor)||card!==null||!/^\d+$/.test(available)||canTrade(available))return 'INELIGIBLE';
  if(!(used?.n<starterCap(round)&&used.team<50))return 'GRANT_LIMIT';
  return '';
 }
 return kind==='envelope'&&['20000','1000000','11000000'].includes(amount)&&
   (card===null||(['T1','T2','T3'].includes(card)&&amount==='1000000'))?'':'INVALID_REWARD';
}
