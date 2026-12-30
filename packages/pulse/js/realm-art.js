// Never choose current artwork from the metal alone. Old and free items share those names.
const current=['chest_v3_bronze','chest_v3_resonance','chest_v3_shift','chest_v3_prism'];
export const realmIndex=id=>current.indexOf(id);
export function realmAttr(id) {
  const n=realmIndex(id);
  return n<0?'':' data-realm="'+n+'"';
}
export function markRealm(art,id) {
  const n=realmIndex(id);
  if(n>=0)art.dataset.realm=String(n);
  else delete art.dataset.realm;
}
