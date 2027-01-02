// Never choose current artwork from the metal alone. Old and free items share those names.
import {POOL_SKUS,REALM_S53_SKUS} from '../../../backend/src/paid-chest-rewards.mjs';
const current=['chest_v3_bronze','chest_v3_resonance','chest_v3_shift','chest_v3_prism'];
export const realmIndex=id=>POOL_SKUS.includes(id)?POOL_SKUS.indexOf(id):REALM_S53_SKUS.includes(id)?REALM_S53_SKUS.indexOf(id):current.indexOf(id);
export function realmAttr(id) {
  const n=realmIndex(id);
  return n<0?'':' data-realm="'+n+'"';
}
export function markRealm(art,id) {
  const n=realmIndex(id);
  if(n>=0)art.dataset.realm=String(n);
  else delete art.dataset.realm;
}
