// Add rows without changing the original manifest or rewriting any quote or sealed item.
import {previousUsage,sealedUsage} from './realm-usage.mjs';
import {directManifest as oldManifest} from '../direct-schema.mjs';
import {POOL_TIERS,POOL_SKUS,REALM_S53_TIERS, REALM_S53_SKUS, REALM_V10_SKUS} from '../paid-chest-rewards.mjs';
import {parseDecimalUnits} from '../money.mjs';

export const editionMigration='0014_realm_v11.sql';
const old=JSON.parse(oldManifest);
const ids = list => list.map(id=>"'"+id+"'").join(',');
function manifests(fixed){
const extend = sql => sql.replace(ids(REALM_V10_SKUS),ids([...REALM_V10_SKUS,...REALM_S53_SKUS,...(fixed?POOL_SKUS:[])]));
const awards=[], direct=[];
for(const pack of fixed?[...REALM_S53_TIERS,...POOL_TIERS]:REALM_S53_TIERS){
  const base=parseDecimalUnits(pack.baseA9);
  for(const row of pack.blindRewards){
    awards.push("('"+pack.skuId+"',"+row.rewardId+",'"+row.a9Raw+"')");
    const cards=JSON.stringify(Object.fromEntries(row.cards.map(c=>[c.tier,c.count])));
    direct.push("("+ids([pack.skuId,parseDecimalUnits(pack.priceGram),base,
      parseDecimalUnits(pack.maxA9)-base,BigInt(row.a9Raw)-base,cards])+","+row.rewardId+")");
  }
}
return Object.freeze({
  p0_usage:sealedUsage,
  require_box_quantity:extend(old.require_box_quantity),
  validate_box_reward:extend(old.validate_box_reward).replace('AS (VALUES','AS (VALUES\n  '+awards.join(',\n  ')+','),
  direct_blind_rewards:old.direct_blind_rewards+',\n  '+direct.join(',\n  '),
});
}
export const realmDDL=manifests(false);
export const oldItems=old.presale_box_items;
export const poolRealmDDL=Object.freeze({...manifests(true),
  presale_box_items:oldItems.replace('reward_id BETWEEN 1 AND 7','reward_id BETWEEN 1 AND 12')});
export const realmGuards=JSON.stringify({p0_usage:sealedUsage,require_box_quantity:realmDDL.require_box_quantity,
  validate_box_reward:realmDDL.validate_box_reward});
// Each Direct operation checks one complete manifest. Never allow a hybrid of the two.
export const directManifest=JSON.stringify([old,{...old,...realmDDL},{...old,...poolRealmDDL}]);
export const directSchemaCheck=`EXISTS (SELECT 1 FROM json_each(?) edition WHERE NOT EXISTS
 (SELECT 1 FROM json_each(edition.value) required WHERE NOT EXISTS
 (SELECT 1 FROM sqlite_master installed WHERE installed.name=required.key AND installed.sql=required.value)))`;

// Verify all new objects first. Project back to compare every other object and the
// entire migration prefix against the unchanged 0013 network-specific allowlist.
export function priorCatalog(rows,required){
  const versions=rows.filter(r=>r.part===0);
  const last=versions.at(-1);
  if(last?.name!==editionMigration)return required?null:rows;
  const prev=versions.at(-2);
  if(prev?.name!=='0013_business.sql'||last.id!==prev.id+1)return null;
  const names=Object.keys(realmDDL).filter(n=>n!=='direct_blind_rewards'||rows.some(r=>r.name==='direct_authorizations'));
  if(!names.every(n=>rows.some(r=>r.name===n && r.sql===realmDDL[n])))return null;
  return rows.filter(r=>r!==last).map(r=>names.includes(r.name)?{...r,sql:r.name==='p0_usage'?previousUsage:old[r.name]}:r);
}
