import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {isolatedCheckout} from './checkout-worker.mjs';
const sql=readFileSync(new URL('../../db/drafts/direct-wallet-v1.sql',import.meta.url),'utf8');
export async function guardedCheckout(t,workerd=false){
  let mf;
  if(workerd){
    const {Miniflare}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/miniflare');
    mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response()}}',d1Databases:['DB']});
    t.after(()=>mf.dispose());
    await mf.ready;
  }
  const api=await isolatedCheckout(t);
  if(mf){
    const db=await mf.getD1Database('DB');
    const {results}=await api.DB.prepare("SELECT name,sql,type FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type='table' DESC").all();
    await db.batch(results.map(row=>db.prepare(row.sql)));
    const seed=[];
    for(const {name,type} of results){
      if(type!=='table')continue;
      const rows=await api.DB.prepare('SELECT * FROM '+name).all();
      for(const item of rows.results){
        seed.push(db.prepare('INSERT INTO '+name+' VALUES ('+Object.keys(item).map(()=>'?').join(',')+')').bind(...Object.values(item)));
      }
    }
    if(seed.length)await db.batch(seed);
    api.env.DB=api.DB=db;
  }
  await api.DB.batch(sql.split('-- statement').map(s=>api.DB.prepare(s.trim())));
  api.env.A9_DIRECT_V1='1';
  return api;
}
