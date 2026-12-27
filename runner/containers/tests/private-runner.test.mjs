import { freshSchema } from '../../../backend/db/build-fresh.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunnerD1Client, createSqliteFileD1 } from '../../../backend/src/d1-http-client.mjs';
import { validateDaemonConfig } from '../../../backend/src/payout-daemon.mjs';
import { createMiniflareD1 } from '../../../backend/tests/helpers/test-env.mjs';
import { readFileSync } from 'node:fs';
import { leadership } from '../runtime.mjs';
import { bridge } from '../d1-bridge.mjs';
import { STAGING } from '../staging.mjs';
import { ensureRunner } from '../controller.mjs';

const query = 'SELECT COUNT(*) AS n FROM runner_heartbeats WHERE network = ?';
const insert = "INSERT INTO runner_heartbeats (runner_id,role,network,last_seen_at,meta_json) VALUES (?,'payout_daemon','testnet',1,'{}')";
function local(t) {
  const db = createSqliteFileD1(':memory:');
  db.exec(freshSchema());
  t.after(()=>db.close());
  return db;
}
function channel(db,mode='live') {
  return createRunnerD1Client((url,options)=>{
    assert.equal(url,'http://ledger.a9.internal/v1/query');
    assert.deepEqual(Object.keys(options.headers),['content-type']);
    assert.equal(options.redirect,'error');
    return bridge(new Request(url,options),db,mode);
  });
}

test('staging only, no credential fallback, no mainnet or mixed ledger',t=>{
  const db=channel(local(t));
  assert.equal(validateDaemonConfig(STAGING,{db}).scanStartUtime,1797727755);
  assert.throws(()=>validateDaemonConfig(STAGING,{db:{}}));
  for (const env of [{A9_NETWORK:'mainnet'},{A9_PROTOCOL_VERSION:'v17'},{A9_SQLITE_PATH:':memory:'}])
    assert.throws(()=>validateDaemonConfig({...STAGING,...env},{db}),/isolated/);
  assert.equal(validateDaemonConfig(STAGING,{db}).executeLive,false);
  assert.equal(Object.keys(STAGING).some(k=>/SECRET|TOKEN|KEY|PASSWORD/.test(k)),false);
  const config=readFileSync(new URL('../wrangler.staging.toml',import.meta.url),'utf8');
  assert.match(config,/workers_dev = false/);
  assert.match(config,/preview_urls = false/);
  assert.match(config,/max_instances = 1/);
  assert.match(config,/RUNNER_MODE = "off"/);
  assert.deepEqual([...config.matchAll(/database_id = "([^"]+)"/g)].map(m=>m[1]),['f3f4a51d-0418-4ff8-b490-f75092ca151a']);
});

test('probe allows only testnet count, fixed schema and zero-row write check',async t=>{
  const localDb=local(t);
  const db=channel(localDb,'probe');
  assert.equal((await db.prepare(query).bind('testnet').first()).n,0);
  const noop = 'UPDATE runner_leases SET lease_until = lease_until WHERE 0';
  const [info,write] = await db.batch([db.prepare('PRAGMA table_info(presale_orders)'),db.prepare(noop)]);
  assert.ok(info.results.some(col=>col.name==='status'));
  assert.equal(write.meta.changes,0);
  await assert.rejects(db.prepare(noop.replace('WHERE 0','WHERE 1')).run(),/DENIED/);
  await assert.rejects(db.prepare('PRAGMA table_info(auth_sessions)').all(),/DENIED/);
  await assert.rejects(db.prepare(query).bind('mainnet').first(),/DENIED/);
  await assert.rejects(db.prepare(insert).bind('x').run(),/DENIED/);
  await assert.rejects(db.prepare('SELECT * FROM runner_heartbeats').all(),/DENIED/);
  assert.equal((await bridge(new Request('https://example.invalid/v1/query'),localDb,'live')).status,403);
  for (const sql of ['PRAGMA database_list','DROP TABLE runner_leases','SELECT * FROM auth_sessions',
    'SELECT * FROM runner_leases x, auth_sessions','DELETE FROM quest_card_events',
    'SELECT * FROM admin_audit_logs','SELECT * FROM runner_leases; SELECT 1','UPDATE wallet_bindings SET wallet_address = ?']) {
    await assert.rejects(channel(localDb).prepare(sql).run(),/DENIED/);
  }
});

async function atomic(db) {
  const first=db.prepare(insert).bind('client');
  const count=db.prepare(query).bind('testnet');
  await assert.rejects(db.batch([first,first]));
  assert.equal((await count.first()).n,0);
  const [write,read]=await db.batch([first,count]);
  assert.equal(write.meta.changes,1);
  assert.equal(read.results[0].n,1);
  assert.equal((await db.prepare("UPDATE runner_heartbeats SET last_seen_at=2 WHERE runner_id=?").bind('missing').run()).meta.changes,0);
}
test('private bridge preserves atomic rollback, order and conditional changes',async t=>atomic(channel(local(t))));
test('workerd D1 binding preserves atomic rollback and conditional changes',async t=>{
  const fixture=await createMiniflareD1();
  if (!fixture) return t.skip('Miniflare unavailable');
  t.after(()=>fixture.dispose());
  await atomic(channel(fixture.db));
});

test('lost acknowledgement never repeats a write, malformed batch receipts are rejected',async t=>{
  const db=local(t);
  let called=0;
  const client=createRunnerD1Client(async(url,init)=>{
    called++;
    await bridge(new Request(url,init),db,'live');
    throw Error('lost acknowledgement');
  });
  await assert.rejects(client.prepare(insert).bind('x').run(),/lost acknowledgement/);
  assert.equal(called,1);
  assert.equal((await channel(db).prepare(query).bind('testnet').first()).n,1);
  const malformed=createRunnerD1Client(async()=>Response.json({success:true,result:[]}));
  await assert.rejects(malformed.batch([malformed.prepare(insert),malformed.prepare(query)]));
});

test('old owner cannot broadcast or release a successor lease after expiry',async t=>{
  let a,b;
  t.after(async()=>{await a?.close();await b?.close();});
  const db=channel(local(t));
  let time=1000, sent=0;
  a=leadership(db,{clock:()=>time,ttl:10});
  b=leadership(db,{clock:()=>time,ttl:10});
  const sign=()=>{sent++;};
  assert.equal(await a.acquire(),true);
  assert.equal(await b.acquire(),false);
  time+=11;
  assert.equal(await b.acquire(),true);
  await assert.rejects(a.guard(sign)(),/FENCED/);
  await a.close();
  await b.guard(sign)();
  b.drain();
  await assert.rejects(b.guard(sign)(),/FENCED/);
  assert.equal(sent,1);
});

test('managed lifecycle is off by default, restores after process loss, and drains on mode change',async()=>{
  const starts=[],hosts=[],stop=[],ttl=[];
  const state=new Map();
  const ctx={exports:{Ledger:()=>({}),Testnet:{}},storage:{get:k=>state.get(k),put:(k,v)=>state.set(k,v)},
    container:{running:false,images:{base:'base'},
      interceptOutboundHttp:h=>hosts.push(h),interceptOutboundHttps:h=>hosts.push(h),
      start(opts){starts.push(opts);this.running=true;},signal:n=>stop.push(n),
      setInactivityTimeout:n=>ttl.push(n)}};
  assert.equal(await ensureRunner(ctx,{}),'disabled');
  await assert.rejects(ensureRunner(ctx,{RUNNER_MODE:'live'}),/DISABLED/);
  const opts={RUNNER_MODE:'probe'};
  assert.equal(await ensureRunner(ctx,opts),'starting');
  assert.equal(await ensureRunner(ctx,opts),'running');
  assert.equal(starts.length,1);
  assert.deepEqual(starts[0],{enableInternet:false,env:opts});
  ctx.container.running=false;
  await ensureRunner(ctx,opts);
  assert.equal(starts.length,2);
  assert.deepEqual(hosts,['ledger.a9.internal','ledger.a9.internal']);
  assert.ok(ttl.every(x=>x>60000));
  await ensureRunner(ctx,{RUNNER_MODE:'off'});
  assert.deepEqual(stop,[15]);
});

test('live runner keeps default-deny egress and trusts only the configured intercept path',async()=>{
  const calls=[];
  const exports={Ledger:()=>({}),Testnet:{}};
  let opts;
  const ctx={exports,storage:{put(){}},container:{
    running:false,
    interceptOutboundHttp(host){calls.push(['http',host]);},
    interceptOutboundHttps(host,entry){assert.equal(entry,exports.Testnet);calls.push(['https',host]);},
    start(value){opts=value;},
    setInactivityTimeout(){},
  }};
  await ensureRunner(ctx,{RUNNER_MODE:'live',RUNNER_CONFIRM:STAGING.A9_RUNNER_ID,
    A9_ACTON_WALLET:'fixture',TONCENTER_API_KEY:'fixture'});
  assert.equal(opts.enableInternet,false);
  assert.deepEqual(calls,[['http','ledger.a9.internal'],['https','testnet.toncenter.com']]);
  assert.equal(opts.env.NODE_EXTRA_CA_CERTS,'/etc/cloudflare/certs/cloudflare-containers-ca.crt');
  assert.equal(opts.env.SSL_CERT_FILE,opts.env.NODE_EXTRA_CA_CERTS);
});

test('delivery events require explicit live opt-in and drain the previous generation on disable',async()=>{
  let stored,opts,drains=0;
  const ctx={exports:{Ledger:()=>({}),Testnet:{}},storage:{put(k,v){stored=v;},get(){return stored;}},
    container:{running:false,interceptOutboundHttp(){},interceptOutboundHttps(){},
      start(value){opts=value;},signal(){drains++;},setInactivityTimeout(){}}};
  const env={RUNNER_MODE:'live',RUNNER_CONFIRM:STAGING.A9_RUNNER_ID,
    A9_ACTON_WALLET:'fixture',TONCENTER_API_KEY:'fixture',A9_DELIVERY_EVENTS_V2:'1'};
  assert.equal(await ensureRunner(ctx,env),'starting');
  assert.equal(opts.env.A9_DELIVERY_EVENTS_V2,'1');
  assert.equal(opts.enableInternet,false);
  ctx.container.running=true;
  assert.equal(await ensureRunner(ctx,env),'running');
  delete env.A9_DELIVERY_EVENTS_V2;
  assert.equal(await ensureRunner(ctx,env),'draining');
  assert.equal(drains,1);
  ctx.container.running=false;
  assert.equal(await ensureRunner(ctx,env),'starting');
  assert.equal(opts.env.A9_DELIVERY_EVENTS_V2,undefined);
});
