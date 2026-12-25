import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {isolatedCheckout} from './checkout-worker.mjs';
const sql=readFileSync(new URL('../../db/drafts/direct-wallet-v1.sql',import.meta.url),'utf8');
export async function guardedCheckout(t,workerd=false,baseline=false,registered=false,fixtureOptions={}){
  let mf;
  if(workerd){
    const {Miniflare}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/miniflare');
    mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response()}}',d1Databases:['DB']});
    t.after(()=>mf.dispose());
    await mf.ready;
  }
  const api=await isolatedCheckout(t,fixtureOptions);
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
  if(baseline)return api;
  if(registered){
    const {upgrade}=await import('../../db/drafts/direct-upgrade.mjs');
    await upgrade(api.DB);
  }else await api.DB.batch(sql.split('-- statement').map(s=>api.DB.prepare(s.trim())));
  if(registered)await api.DB.prepare('UPDATE direct_control SET enabled=1,epoch=1').run();
  else await api.DB.prepare('INSERT INTO direct_control VALUES(1,1,1)').run();
  await api.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.directV3',json('true'),'$.directSale',?,'$.directHot',?,'$.directMaster',?) WHERE runner_id='isolated'")
    .bind(api.env.A9_TEAM_WALLET_ADDRESS,api.env.A9_PRESALE_HOT_WALLET_ADDRESS,api.env.A9_JETTON_MASTER_ADDRESS).run();
  // The isolated daemon advances its own replay clock. Retire that fixture
  // before switching back to the Worker's independent heartbeat and clock.
  if (!mf) {
    const settle=api.settle;
    api.settle=async order=>{
      await settle(order);
      await api.DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1 WHERE runner_id<>'isolated'").run();
    };
  }
  api.env.A9_DIRECT_V1='1';
  return api;
}
