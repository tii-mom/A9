import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';
import {upgrade,switchDirect} from '../db/drafts/direct-upgrade.mjs';
import {normalizeHistory} from '../db/drafts/direct-history.mjs';

async function seed(t,n,localD1){
  const a=await guardedCheckout(t,localD1,true),origin='https://a9.lat',db=a.DB;
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear());await c.login(a.connect(origin));
  const o=await c.post('/api/presale/intent',{walletAddress:a.wallet,skuId:'chest_silver',openMode:'INSTANT'},'bulk-start');
  await db.prepare(`WITH RECURSIVE bulk(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM bulk WHERE i<?)
    INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,
      created_at,updated_at,expires_at,sku_id,open_mode,checkout_quote_json)
    SELECT printf('%032x',i),wallet_address,CASE WHEN i%10<>0 THEN wallet_key END,ton_nano,a9_amount_raw,
      'buy:'||printf('%032x',i),'EXPIRED',created_at,updated_at,expires_at,sku_id,open_mode,
      json_set(checkout_quote_json,'$.orderId',printf('%032x',i),'$.memo','buy:'||printf('%032x',i))
    FROM bulk,presale_orders WHERE order_id=?`).bind(n-1,o.orderId).run();
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,n);
  return db;
}
function observe(db,m,hook={}){
  return {prepare(sql){
    const wrap=s=>({
      bind:(...args)=>wrap(s.bind(...args)),first:()=>s.first(),run:()=>s.run(),stmt:s,
      async all(){
        const r=await s.all();
        if(sql.includes('FROM presale_orders o')&&sql.includes('json_object')){
          m.pages++;m.rows=Math.max(m.rows,r.results.length);
          m.bytes=Math.max(m.bytes,Buffer.byteLength(JSON.stringify(r.results)));
          if(m.rows>128)throw Error('READ_BUDGET:'+m.rows);
          await hook.page?.(m.pages);
        }
        return r;
      }
    });
    return wrap(db.prepare(sql));
  },async batch(stmts){
    m.batches++;m.batch=Math.max(m.batch,stmts.length);
    if(stmts.length>64)throw Error('BATCH_BUDGET:'+stmts.length);
    const r=await db.batch(stmts.map(s=>s.stmt));
    await hook.committed?.(m.batches);
    return r;
  }};
}
const metrics=()=>({pages:0,rows:0,bytes:0,batches:0,batch:0});
for(const [n,d1] of [[10000,true],[50000,false]])test('scale bounded migration and restart '+n+' D1='+d1,async t=>{
  const db=await seed(t,n,d1),m=metrics(),wrapped=observe(db,m);
  const timed=async(label,fn)=>{
    const at=performance.now();
    try{return await fn();}finally{t.diagnostic(JSON.stringify({n,label,ms:Math.round(performance.now()-at),...m}));}
  };
  const size=async label=>{
    if(!d1){
      const page=(await db.prepare('PRAGMA page_size').first()).page_size;
      const count=(await db.prepare('PRAGMA page_count').first()).page_count;
      assert.ok(Number.isSafeInteger(page*count)&&page*count>0);
      t.diagnostic(JSON.stringify({n,label,allocatedBytes:page*count,source:'sqlite'}));
    } else {
      const rows=(await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n;
      assert.equal(rows,n);
      t.diagnostic(JSON.stringify({n,label,logicalRows:rows,source:'miniflare-d1'}));
    }
  };
  await size('initial');
  await timed('schema',()=>upgrade(wrapped));
  await size('migrated');
  const nulls=async()=> (await db.prepare('SELECT COUNT(*) n FROM presale_orders WHERE wallet_key IS NULL').first()).n;
  const off=async()=>assert.deepEqual(await db.prepare('SELECT enabled,epoch FROM direct_control').first(),{enabled:0,epoch:0});
  const total=await nulls();
  await assert.rejects(normalizeHistory(observe(db,metrics(),{committed:i=>{if(i===2)throw Error('LOST_ACK');}})),/LOST_ACK/);
  await off();
  const left=await nulls();
  assert.ok(left>0&&left<total);t.diagnostic(JSON.stringify({total,left}));
  assert.equal(await timed('resume',()=>normalizeHistory(wrapped)),left);
  assert.equal(await nulls(),0);
  await assert.rejects(switchDirect(observe(db,metrics(),{page:i=>{if(i===3)throw Error('INTERRUPTED');}}),0,true),/INTERRUPTED/);
  await off();
  await timed('enable',()=>switchDirect(wrapped,0,true));
  await size('verified');
  assert.equal(await upgrade(wrapped),false);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,n);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM presale_payouts').first()).n,0);
  assert.equal(await switchDirect(db,1,false),2);
  assert.ok(m.pages>n/128);
});
test('scale dense backfill and first-page mutation during activation',async t=>{
  const db=await seed(t,513,true),m=metrics();
  await db.prepare('UPDATE presale_orders SET wallet_key=NULL').run();
  await upgrade(db);
  assert.equal(await normalizeHistory(observe(db,m)),513);
  assert.equal(m.batch,61);
  await assert.rejects(switchDirect(observe(db,metrics(),{page:async i=>{
    if(i===3)await db.prepare("UPDATE presale_orders SET status='CANCELLED' WHERE order_id=printf('%032x',1)").run();
  }}),0,true),/CHECK constraint/);
  assert.equal((await db.prepare('SELECT enabled FROM direct_control').first()).enabled,0);
  await switchDirect(db,0,true);
  t.diagnostic(JSON.stringify(m));
});
test('scale schema and activation acknowledgement loss never duplicate ledger or epoch',async t=>{
  const db=await seed(t,1024,true);
  const lost=()=>observe(db,metrics(),{committed:()=>{throw Error('LOST_ACK');}});
  await assert.rejects(upgrade(lost()),/LOST_ACK/);
  assert.equal(await upgrade(db),false);
  assert.equal((await db.prepare("SELECT count(*) n FROM d1_migrations WHERE name='0006_direct_v3.sql'").first()).n,1);
  await normalizeHistory(db);
  await assert.rejects(switchDirect(lost(),0,true),/LOST_ACK/);
  await assert.rejects(switchDirect(db,0,true),/STALE_SWITCH/);
  assert.deepEqual(await db.prepare('SELECT enabled,epoch FROM direct_control').first(),{enabled:1,epoch:1});
  assert.equal(await switchDirect(db,1,false),2);
});

test('scale 50000 Miniflare D1 and exact batch boundary',async t=>{
  const db=await seed(t,50000,true),m=metrics(),wrapped=observe(db,m);
  const started=performance.now();
  await upgrade(wrapped);
  await normalizeHistory(wrapped);
  const elapsed=Math.round(performance.now()-started);
  t.diagnostic(JSON.stringify({n:50000,elapsedMs:elapsed,...m}));
  assert.ok(m.rows<=128);
  assert.ok(m.batch<=64);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,50000);
});
