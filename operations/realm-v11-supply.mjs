// Offline accounting only. No environment variables, keys, wallets or network.
// node operations/realm-v11-supply.mjs > supply.csv
import assert from 'node:assert/strict';
import {REALM_S53_TIERS} from '../backend/src/paid-chest-rewards.mjs';
import {counts,quoteSeason,limits,mode} from '../backend/src/season.mjs';
import {ceiling,gate} from '../backend/src/season-pace.mjs';

const cap=[200000000,48000000,...counts.slice(1)];
assert.deepEqual(cap,[200000000,48000000,300000,49988,9999,800,80]);
assert.equal(mode,'fresh60');
const prev=cap.map(()=>0),sums=cap.map(()=>0);
const portfolio=[60,25,10,5];
const payouts=REALM_S53_TIERS.map(s=>s.blindRewards.reduce((n,r)=>n+Number(BigInt(r.a9Raw)/1000000000n)*r.weightBps,0)/10000);
assert.deepEqual(payouts,[600,3000,15000,30000]);
const used=[0,0,0,0,0,0,0];
console.log('轮次,保底本轮增加,加赠本轮增加,T1增加,T2增加,T3增加,T4增加,T5增加,保底累计上限,加赠累计进度,T1累计,T2累计,T3累计,T4累计,T5累计,首购保护进度,脉冲最多单次,共振最多单次,跃迁最多单次,奇点最多单次,示例累计保底,示例累计加赠均值,示例累计T5均值');
for(let r=1;r<=53;r++){
  // Independent rational calculation. No fractional token or card is reserved.
  const ratio=r<=27?[3*r,135]:[78+2*(r-27),130];
  const cumulative=cap.map(x=>Math.floor(x*ratio[0]/ratio[1]));
  const tranche=cumulative.map((n,j)=>n-prev[j]);
  assert.equal(ceiling(r,mode),cumulative[1]);
  const fresh=r<=27?800000:0;
  const room={base:cap[0]-prev[0],bonus:cap[1]-prev[1],cards:[0,...cap.slice(2).map((x,k)=>x-prev[k+2])]};
  if(r<=27){
    assert.equal(gate(mode,r,48000000-cumulative[1]+fresh,100,1),'paceFirst');
    assert.equal(gate(mode,r,48000000-cumulative[1]+fresh,100,0),'');
  }
  const batches=REALM_S53_TIERS.map((s,i)=>{
    const cards=limits.get(s.skuId),qmax=[];
    for(let q=1;q<=10;q++){
      const reason=quoteSeason(room,r,s,q,false);
      const ok=tranche[0]>=q*s.baseA9&&tranche.slice(2).every((n,k)=>n>=q*cards[k+1]);
      assert.equal(!reason,ok,'round '+r+' tier '+i+' units '+q);
      if(ok)qmax.push(q);
    }
    const impossible={...room,base:cap[0]-cumulative[0]+Number(s.baseA9)-1};
    assert.ok(quoteSeason(impossible,r,s,1,false));
    for(let k=1;k<=5;k++)if(cards[k]){
      const low={...room,cards:[...room.cards]};
      low.cards[k]=cap[k+1]-cumulative[k+1]+cards[k]-1;
      assert.ok(quoteSeason(low,r,s,1,false));
    }
    assert.ok(quoteSeason({...room,bonus:s.maxA9-s.baseA9-1},r,s,1,false));
    const supply=portfolio[i],base=Number(s.baseA9);
    used[0]+=base*supply;used[1]+=(payouts[i]-base)*supply;
    for(const reward of s.blindRewards)for(const c of reward.cards)
      used[1+(+c.tier[1])]+=c.count*supply*reward.weightBps/10000;
    return qmax.at(-1)||0;
  });
  for(let j=0;j<cap.length;j++){
    assert(used[j]<=cumulative[j]);
    sums[j]+=tranche[j];prev[j]=cumulative[j];
  }
  console.log([r,...tranche,...cumulative,fresh,...batches,used[0],used[1],used[6].toFixed(3)].join(','));
}
assert.deepEqual(sums,cap);
assert(REALM_S53_TIERS.every(s=>quoteSeason({base:cap[0],bonus:cap[1],cards:counts},54,s,1,false)==='ended'));
console.error(JSON.stringify({rounds:53,totals:sums,per100:[...portfolio],exampleFor5300:used.map(x=>Number(x.toFixed(3)))}));
