// Only immutable award data is allowed in the public video filename.
// Equivalent historical rows can reuse the cut when the odds and cards agree.
import {POOL_SKUS,REALM_S53_SKUS,BLIND_CHEST_HISTORY} from '../../../backend/src/paid-chest-rewards.mjs';

const names={bronze:'pulse',diamond:'resonance',gold:'shift',legendary:'singularity'};
export function matchAward(pack,reward) {
  if (!pack || !Array.isArray(reward?.cards)) return;
  return pack.blindRewards.find(row=>row.rewardId===reward.rewardId && row.a9Raw===reward.a9Raw &&
    row.cards.length===reward.cards.length &&
    row.cards.every(({tier,count},i)=>reward.cards[i]?.tier===tier && reward.cards[i].count===count));
}

export function cutFor(item) {
  const pack=BLIND_CHEST_HISTORY.find(p=>p.skuId===item?.skuId);
  const row=matchAward(pack,item?.reward);
  if (!row) return;
  const signature=row.cards.map(c=>c.tier.toLowerCase()+'x'+c.count).join('-');
  const amount=BigInt(row.a9Raw)/1000000000n;
  return 'realm-clips/'+(POOL_SKUS.includes(pack.skuId)?'f40-':REALM_S53_SKUS.includes(pack.skuId)?'v11-':'v10-')+names[pack.tier]+'-'+amount+'-'+row.weightBps+'-'+signature+'.mp4';
}
