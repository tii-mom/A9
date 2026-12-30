// Offline planning only. Never used as a drawing source or a checkout guard.
// Order of resources also defines the first constraint reported on a tie.
import { pathToFileURL } from 'node:url';
import { BLIND_CHEST_CATALOG } from '../backend/src/chest-engine.mjs';
import { maximumChestCardRequirements } from '../backend/src/chest-card-inventory.mjs';
import { PROMO_BUDGET_BUCKETS, A9_RAW } from '../backend/src/promo-budget.mjs';
import { GENESIS_BATCH_1_CAPS, PROMO_CARD_DEFAULT_QUOTAS } from '../backend/src/quest-card-engine.mjs';

const labels = ['T4', 'bonus', 'T2', 'T3', 'base', 'T1', 'inviteT1', 'inviteT2', 'inviteT3', 'T5'];
const caps = GENESIS_BATCH_1_CAPS.pools;
const ref = PROMO_CARD_DEFAULT_QUOTAS.CHEST_REFERRAL;
const whole = v => Number(BigInt(v) / A9_RAW);
// Dec 28 public supply snapshot. Budget caps are assumptions, not live balances.
export const planningBalances = Object.freeze({
  T4:caps.T4_TRADABLE, T5:caps.T5_TRADABLE, bonus:whole(PROMO_BUDGET_BUCKETS.presale_promo),
  T2:caps.T2_TRADABLE-12, T3:caps.T3_TRADABLE-1, base:200_000_000, T1:caps.T1_TRADABLE,
  inviteT1:ref.T1, inviteT2:ref.T2, inviteT3:ref.T3,
});
const vector = (base, extra, cards, invite) => {
  const values = {base, bonus:extra, ...cards};
  if (invite) {
    values[invite.tier] = (values[invite.tier] ?? 0) + invite.count;
    values['invite'+invite.tier] = invite.count;
  }
  return labels.map(k=>values[k] ?? 0);
};
const offers = Object.values(BLIND_CHEST_CATALOG).map(sku => {
  const max = maximumChestCardRequirements(sku.skuId, sku.chestRewardVersion);
  const base = Number(sku.baseA9);
  const [invite] = sku.referralCards;
  let top = 0;
  const rows = sku.blindRewards.map(r => {
    const cards = Object.fromEntries(r.cards.map(c=>[c.tier,c.count]));
    return {top:top+=r.weightBps, draw:[null,invite].map(i=>vector(base,whole(r.a9Raw)-base,cards,i))};
  });
  return {rows, cents:Number(BigInt(sku.priceNano)/10000000n),
    hold:[null,invite].map(i=>vector(base,whole(sku.maxBoostA9Raw),max,i))};
});

// Keep the full published odds. A constrained tier is removed before the next
// sale. Remaining demand retains its relative weights, without forced substitution.
export function simulateBoxes({ mix=[60,25,10,5], trials=1000, referral=0.3, balances=planningBalances, seed=20261228 }={}) {
  if (!Array.isArray(mix) || mix.length!==offers.length || !mix.every(x=>Number.isInteger(x) && x>=0)
      || mix.reduce((a,b)=>a+b,0)!==100 || !Number.isSafeInteger(trials) || trials<1 || trials>100000
      || !Number.isFinite(referral) || referral<0 || referral>1 || !Number.isInteger(seed) || !(seed>>>0)
      || !labels.every(k=>Number.isSafeInteger(balances[k]) && balances[k]>=0 && balances[k]<=planningBalances[k]))
    throw new RangeError('Invalid simulation parameters');
  let state=seed;
  const random = () => {
    state ^= state<<13;
    state ^= state>>>17;
    state ^= state<<5;
    return (state>>>0)/4294967296;
  };
  const holds = offers.map(o=>o.hold[Number(referral>0)]);
  const firstNeeds = labels.map((_,k)=>Math.max(...holds.map(h=>h[k])));
  const constraints = Object.fromEntries(labels.map(k=>[k,0]));
  const init = () => ({ boxes:0, salesGram:0, baseA9:0, bonusA9:0, deliveredA9:0, directT4:0, directT5:0, samples:[] });
  const first=init(), end=init();
  const initial=labels.map(k=>balances[k]);
  function record(t,n,cents,left) {
    t.boxes+=n;
    t.salesGram+=cents;
    t.samples.push(cents);
    t.baseA9+=initial[4]-left[4];
    t.bonusA9+=initial[1]-left[1];
    t.directT4+=initial[0]-left[0];
    t.directT5+=initial[9]-left[9];
  }
  for(let run=0;run<trials;run++) {
    const left=initial.slice(), weights=mix.slice();
    let n=0, cents=0, limited=false, total=100;
    while(true) {
      if (!limited) {
        for (let j=0;j<left.length;j++) if (left[j]<firstNeeds[j]) {
          constraints[labels[j]]++;
          record(first,n,cents,left);
          limited=true;
          break;
        }
      }
      if (limited) {
        for(let i=0;i<weights.length;i++) if(weights[i]) {
          for(let j=0;j<left.length;j++) if(left[j]<holds[i][j]) {
            total-=weights[i];
            weights[i]=0;
            break;
          }
        }
        if (!total) break;
      }
      let i=0, chance=random()*total;
      while(chance>=weights[i]) chance-=weights[i++];
      const box=offers[i];
      const ticket=random()*10000;
      let pos=0;
      while(ticket>=box.rows[pos].top) pos++;
      const cost=box.rows[pos].draw[Number(random()<referral)];
      for(let j=0;j<left.length;j++) left[j]-=cost[j];
      n++;
      cents+=box.cents;
    }
    record(end,n,cents,left);
  }
  const metrics = ({samples, ...totals}) => {
    samples.sort((a,b)=>a-b);
    totals.deliveredA9 = totals.baseA9+totals.bonusA9;
    totals.salesGram /= 100;
    const means=Object.fromEntries(Object.entries(totals).map(([k,v])=>[k,Number((v/trials).toFixed(3))]));
    return {...means, salesP05:samples[Math.floor(trials*.05)]/100, salesP95:samples[Math.floor(trials*.95)]/100};
  };
  return {trials, mix, referral, seed, balances, constraints, allTiers:metrics(first), continued:metrics(end)};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [, , weights='60,25,10,5', n='1000', rate='0.3'] = process.argv;
  console.log(JSON.stringify(simulateBoxes({mix:weights.split(',').map(Number),trials:Number(n),referral:Number(rate)}),null,2));
}
