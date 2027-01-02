import {genesisPrefix} from './genesis-schema.mjs';
import {continuityPrefix} from './continuity-schema.mjs';
import {poolPrefix,auditPool} from './pool-schema.mjs';
import {inventoryPrefix} from './inventory-schema.mjs';
import {realmDDL,priorCatalog} from './realm-revision.mjs';
import {profiles} from './business-profiles.mjs';
import {catalogQuery,normalizeCatalog,catalogDigest,checkStandaloneSeeds} from './d1-catalog.mjs';
export const businessVersion='0013_business.sql';
export const businessNetwork=env=>env.A9_BUSINESS_VERSION==='S53-v1' && ['mainnet','testnet'].includes(env.A9_NETWORK) ? env.A9_NETWORK : null;
export async function checkBusiness(db,network,requireV11=false){
 try{
  const {results}=await db.prepare(catalogQuery).all();
  // Only the exact Wrangler metadata definitions read from the operating D1.
  // Other same-named tables remain visible to the pinned schema comparison.
  const ddl=r=>r.sql?.replace(/\s+/g,' ').trim();
  const catalog=normalizeCatalog(results.filter(r=>!(r.type==='table'&&r.name==='_cf_KV'&&
    ddl(r)==='CREATE TABLE _cf_KV ( key TEXT PRIMARY KEY, value BLOB ) WITHOUT ROWID')).map(r=>
    r.type==='table'&&r.name==='d1_migrations'&&ddl(r)==='CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)'
     ?{...r,sql:'CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)'}:r),{jointCandidate:true});
  const g=genesisPrefix(catalog);
  const protectedSchema=g&&continuityPrefix(g);
  const pool=protectedSchema&&poolPrefix(protectedSchema);
  const prefix=pool&&inventoryPrefix(pool);
  const prior=prefix&&priorCatalog(prefix,requireV11);
  if(!prior || await catalogDigest(realmDDL)!=='775c226ec24ab197fdbc3901f5d5081da52172dbabbb6befb2489232fdcaec01' ||
     !profiles[network]?.catalogs.includes(await catalogDigest(prior)))return ['BUSINESS_SCHEMA'];
  const issues=await checkStandaloneSeeds(db);
  if(protectedSchema!==catalog&&await db.prepare('SELECT issue FROM c17_audit UNION ALL SELECT issue FROM c17_period_audit LIMIT 1').first())issues.push('CONTINUITY_LEDGER');
  if(pool!==protectedSchema&&!await auditPool(db))issues.push('POOL_LEDGER');
  if(prefix!==catalog){
    if(await db.prepare('SELECT issue FROM inv_audit LIMIT 1').first())issues.push('INVENTORY_LEDGER');
    const {results:records}=await db.prepare('SELECT digest,body FROM inv_receipts ORDER BY seq').all();
    if(!records.length||!(await Promise.all(records.map(async r=>r.digest===await catalogDigest(JSON.parse(r.body))))).every(Boolean))
      issues.push('INVENTORY_DIGEST');
  }
  const row=await db.prepare(`SELECT network,
     EXISTS(SELECT 1 FROM p3_order_audit) AS orders,
     EXISTS(SELECT 1 FROM business_audit) OR EXISTS(SELECT 1 FROM p3_audit) AS rewards,
     EXISTS(SELECT 1 FROM presale_orders WHERE json_extract(checkout_quote_json,'$.network')<>business_profile.network)
       OR EXISTS(SELECT 1 FROM runner_heartbeats WHERE network<>business_profile.network) AS mixed
     FROM business_profile WHERE id=1 AND EXISTS(SELECT 1 FROM p0_market WHERE id=1)
       AND EXISTS(SELECT 1 FROM p0_season WHERE id=1) AND EXISTS(SELECT 1 FROM p3_scope WHERE id=1)`).first();
  if(row?.network!==network||row.mixed)issues.push('BUSINESS_NETWORK');
  if(row?.orders||row?.rewards)issues.push('BUSINESS_LEDGER');
  return issues;
 }catch{return ['BUSINESS_UNAVAILABLE']}
}
