import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRunnerD1Client,createSqliteFileD1} from '../../../backend/src/d1-http-client.mjs';
import {validateDaemonConfig,recordRunnerHeartbeat} from '../../../backend/src/payout-daemon.mjs';
import {TON_CHAIN_IDENTITIES} from '../../../backend/src/v174-chain-reader.mjs';
import {STANDALONE_RELEASE_MIGRATIONS} from '../../../backend/src/v175/database.mjs';
import {normalizeTonAddress} from '../../../backend/src/ton-address.mjs';
import {D1PresaleRepo} from '../../../backend/src/d1-presale-repo.mjs';
import {bridge} from '../d1-bridge.mjs';
import {ensureRunner} from '../controller.mjs';
import {leadership} from '../runtime.mjs';
import {bootstrap,checkNetwork,verifyLedger,requireCursors,mainnetOutbound} from '../mainnet-guard.mjs';
import {PRODUCTION as profile,DATABASE_ID} from '../production.mjs';

const now=1700000010;
function ledger(t) {
  const db=createSqliteFileD1(':memory:');
  for (const name of STANDALONE_RELEASE_MIGRATIONS) db.exec(readFileSync(new URL('../../../backend/db/release/'+name,import.meta.url),'utf8'));
  db.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT)');
  for (const n of STANDALONE_RELEASE_MIGRATIONS) db.exec("INSERT INTO d1_migrations(name) VALUES ('"+n+"')");
  t.after(()=>db.close());
  return db;
}
function settings(db) {
  return {DB:db,LEDGER_ID:DATABASE_ID,RUNNER_MODE:'bootstrap',A9_NETWORK:'mainnet',BOOTSTRAP_CONFIRM:profile.A9_RUNNER_ID,
    A9_PRESALE_SCAN_START_UTIME:'1700000000',TONCENTER_API_KEY:'fixture',HOT_ANCHOR:'12:'+'ab'.repeat(32),
    SALE_ANCHOR:'35:'+'cd'.repeat(32)};
}
const mock=async(url,options)=>{
  assert.equal(options.redirect,'error');
  const u=new URL(url);
  assert.equal(u.origin,'https://toncenter.com');
  if(u.pathname==='/api/v2/getMasterchainInfo')return Response.json({ok:true,result:{init:{workchain:-1,root_hash:TON_CHAIN_IDENTITIES.mainnet.initRootHash}}});
  if (u.pathname === '/api/v3/masterchainInfo') return Response.json({last:{workchain:-1,global_id:-239,seqno:321}});
  assert.equal(u.pathname,'/api/v3/transactions');
  assert.equal(u.searchParams.get('end_utime'),'1699999999');
  const account=u.searchParams.get('account');
  const hot=account===normalizeTonAddress(profile.A9_PRESALE_HOT_WALLET_ADDRESS);
  return Response.json({transactions:[{account,lt:hot?'12':'35',hash:(hot?'ab':'cd').repeat(32),now:1699999998,mc_block_seqno:123}]});
};

test('production profile pins network, ledger, explicit mainnet confirmation and independent transport', t=>{
  const db=createRunnerD1Client(async()=>assert.fail(),'mainnet');
  const env={...profile,A9_PRESALE_SCAN_START_UTIME:'1700000000',OPS_EXECUTE:'1',OPS_CONFIRM:'YES',OPS_CONFIRM_MAINNET:'YES'};
  const run=(overrides,client=db)=>validateDaemonConfig({...env,...overrides},{executeFlag:true,db:client});
  assert.equal(run({}).executeLive,true);
  for(const o of [{A9_NETWORK:'testnet'},{A9_RUNNER_ID:'other'},{OPS_CONFIRM_MAINNET:'NO'},
    {A9_PRESALE_SCAN_START_UTIME:'0'},{A9_PRESALE_SCAN_START_UTIME:'1797727755'},
    {TONCENTER_API_BASE:'https://testnet.toncenter.com/api/v2'},{TONCENTER_TESTNET_API_KEY:'fixture'},
    {TONCENTER_V3_API_BASE:'https://other.invalid/api/v3'},{A9_SQLITE_PATH:':memory:'},
    {CLOUDFLARE_ACCOUNT_ID:'fixture'}, {A9_TEAM_WALLET_ADDRESS:profile.A9_PRESALE_HOT_WALLET_ADDRESS}])
    assert.throws(()=>run(o));
  assert.throws(()=>run({},createRunnerD1Client()));
  const config=readFileSync(new URL('../wrangler.production.toml',import.meta.url),'utf8');
  assert.deepEqual([...config.matchAll(/^database_id = "(.+)"/gm)].map(m=>m[1]),[DATABASE_ID]);
  for(const setting of ['workers_dev = false','preview_urls = false','fetch_redirect_error','max_instances = 1',
    'OPS_CONFIRM_MAINNET = "NO"','RUNNER_MODE = "off"','database_name = "a9-v175-prod-ledger"'])
    assert.ok(config.includes(setting));
  assert.doesNotMatch(config,/staging|testnet|1797727755/i);
});

test('mainnet private probe rejects wrong scope, live committed shortages signal the private service only',async t=>{
  const db=ledger(t);
  let calls=0;
  const client=(mode,scope='mainnet')=>createRunnerD1Client((url,options)=>
    bridge(new Request(url,options),db,mode,'mainnet',()=>{calls++}),scope);
  const count='SELECT COUNT(*) AS n FROM runner_heartbeats WHERE network = ?';
  assert.equal((await client('probe').prepare(count).bind('mainnet').first()).n,0);
  await assert.rejects(client('probe').prepare(count).bind('testnet').first());
  await assert.rejects(client('live','testnet').prepare(count).bind('testnet').first());
  const beat=(time,ok)=>recordRunnerHeartbeat(client('live'),{runnerId:profile.A9_RUNNER_ID,network:'mainnet',nowSec:time,
    meta:{status:ok?'ok':'degraded',executeLive:true,inventory:{presale:{refundReserveOk:ok,reserve:{pendingRefundCount:1}}}}});
  await beat(now,true); await beat(now+1,false); await beat(now-1,false);
  assert.equal(calls,1);
});

test('production bootstrap anchors both accounts atomically, never overwrites, never guesses',async t=>{
  const db=ledger(t),env=settings(db);
  await assert.rejects(requireCursors(db));
  for(const bad of [{HOT_ANCHOR:''},{SALE_ANCHOR:env.HOT_ANCHOR},{LEDGER_ID:'other'},{A9_NETWORK:'testnet'},
    {RUNNER_MODE:'live'},{BOOTSTRAP_CONFIRM:''},{A9_ACTON_WALLET:'fixture'},{A9_PRESALE_SCAN_START_UTIME:'0'}])
    await assert.rejects(bootstrap({...env,...bad},mock,now));
  await assert.rejects(checkNetwork(env,async()=>Response.json({ok:true,result:{init:{workchain:-1,root_hash:TON_CHAIN_IDENTITIES.testnet.initRootHash}}})),/WRONG_CHAIN/);
  await assert.rejects(checkNetwork(env,(url,opts)=>url.endsWith('masterchainInfo')
    ? Response.json({last:{workchain:-1,global_id:-3,seqno:321}}) : mock(url,opts)),/WRONG_CHAIN/);
  const rows=()=>db.prepare('SELECT * FROM chain_scan_cursors ORDER BY wallet_address').all();
  assert.equal((await rows()).results.length,0);
  await bootstrap(env,mock,now);
  await requireCursors(db);
  const before=await rows();
  assert.deepEqual(before.results.map(x=>x.last_lt).sort(),['12','35']);
  await assert.rejects(bootstrap(env,mock,now+1),/EMPTY_LEDGER/);
  assert.deepEqual(await rows(),before);
});

test('production refuses a partial migration, a previously used ledger and overlapping leaders',async t=>{
  const db=ledger(t),env=settings(db);
  const a=leadership(db,{runnerId:profile.A9_RUNNER_ID}), b=leadership(db,{runnerId:profile.A9_RUNNER_ID});
  try {
    assert.equal(await a.acquire(),true); assert.equal(await b.acquire(),false);
    await assert.rejects(bootstrap(env,mock,now),/EMPTY_LEDGER/);
    await a.close();
    assert.equal(await b.acquire(),true);
    await assert.rejects(a.guard(async()=>assert.fail())({}),/FENCED/);
  } finally {await a.close(); await b.close()}
  await recordRunnerHeartbeat(db,{runnerId:'other',network:'testnet',nowSec:now});
  await assert.rejects(verifyLedger(env),/FOREIGN_RUNNER/);
  db.exec('DELETE FROM d1_migrations WHERE id=2');
  await assert.rejects(verifyLedger(env),/MIGRATIONS_REQUIRED/);
});

test('mainnet egress requires HTTPS, exact host, v2/v3, live, no redirects or ambient Internet',async()=>{
  let starts=0;
  const calls=[],entry={};
  const ctx={exports:{Mainnet:entry,Ledger:()=>({})},storage:{put(){}},container:{running:false,
    interceptOutboundHttp:h=>calls.push(h),interceptOutboundHttps:(h,e)=>{assert.equal(e,entry);calls.push(h)},
    start(opts){starts++;assert.equal(opts.enableInternet,false);assert.equal(opts.env.A9_NETWORK,'mainnet');
      assert.equal(opts.env.SSL_CERT_FILE,opts.env.NODE_EXTRA_CA_CERTS);assert.equal(opts.env.OPS_CONFIRM_MAINNET,'YES')},
    setInactivityTimeout(){}}};
  const env={...settings(null),RUNNER_CONFIRM:profile.A9_RUNNER_ID,RUNNER_MODE:'live',A9_ACTON_WALLET:'fixture'};
  await assert.rejects(ensureRunner(ctx,env,profile),/DISABLED/);
  await ensureRunner(ctx,{...env,OPS_CONFIRM_MAINNET:'YES'},profile);
  assert.equal(starts,1);
  assert.deepEqual(calls,['ledger.a9.internal','toncenter.com']);
  let sent=0;
  const send=(_req,opts)=>{assert.equal(opts.redirect,'error');sent++;return new Response('ok')};
  for (const path of ['http://toncenter.com/api/v2/a','https://testnet.toncenter.com/api/v3/a','https://toncenter.com:8443/api/v2/a',
    'https://toncenter.com/api/v2/../admin','https://toncenter.com/api/v2/a%2fb','https://toncenter.com/api/v20/a'])
    assert.equal(mainnetOutbound(new Request(path),'live',send).status,403);
  for (const v of ['v2','v3']) {
    const req=new Request('https://toncenter.com/api/'+v+'/accounts');
    assert.equal(mainnetOutbound(req,'probe',send).status,403);
    assert.equal(mainnetOutbound(req,'live',send).status,200);
  }
  assert.equal(sent,2);
});

test('private mainnet daemon resumes two real-format anchors on 1 GRAM without a broadcast or duplicate heartbeat',async t=>{
  const db=ledger(t),s=settings(db);
  await bootstrap(s,mock,now);
  const client=createRunnerD1Client((url,options)=>bridge(new Request(url,options),db,'live','mainnet'),'mainnet');
  const scans=[];
  const {createPayoutDaemon}=await import('../../../backend/src/payout-daemon.mjs');
  const daemon=createPayoutDaemon({db:client,executeFlag:true,env:{...profile,OPS_EXECUTE:'1',OPS_CONFIRM:'YES',
    OPS_CONFIRM_MAINNET:'YES',A9_PRESALE_SCAN_START_UTIME:s.A9_PRESALE_SCAN_START_UTIME},logger:{error(){}},
    signerCheck:async()=>({signerReady:true,walletMatched:true,actonVersion:'1.1.0'}),
    tonCenter:{
      async fetchInboundTransfersSince(address,options) {
        scans.push(options.cursorLt);
        assert.equal(options.startUtime,1700000000);
        assert.equal(options.cursorHash,options.cursorLt==='12'?'ab'.repeat(32):'cd'.repeat(32));
        return {transfers:[],reachedCursor:true,scanComplete:true,canAdvanceCursor:true};
      },
      fetchAccountBalanceNano:async()=>1000000000n,
      fetchHotWalletInventoryState:async()=>({jettonWallet:'0:'+'5'.repeat(64),walletLt:'99',a9BalanceRaw:'10000000000000000'}),
      fetchHotWalletPayoutDebitLt:async()=>'98',
    },
    presaleA9Broadcaster:async()=>assert.fail(),presaleRefundBroadcaster:async()=>assert.fail(),
    payoutVerifier:async()=>assert.fail()});
  for(const at of [now+1,now+12]){
    const out=await daemon.runOnce(at);
    assert.equal(out.errors.length,0);
    assert.equal(out.presale.errors.length,0);
  }
  assert.deepEqual(scans,['12','35','12','35']);
  const {results}=await db.prepare('SELECT * FROM runner_heartbeats').all();
  assert.equal(results.length,1);
  const m=JSON.parse(results[0].meta_json);
  assert.equal(m.status,'ok');
  assert.equal(m.broadcastEnabled,true);
  assert.equal(m.inventory.presale.refundReserveStatus,'OK');
});

test('workerd D1 commits exactly two mainnet anchors once, even on overlapping bootstrap requests',async t=>{
  const {createMiniflareD1}=await import('../../../backend/tests/helpers/test-env.mjs');
  const fixture=await createMiniflareD1(STANDALONE_RELEASE_MIGRATIONS.map(name=>'../../db/release/'+name));
  assert.ok(fixture,'local Miniflare required for the release rehearsal');
  t.after(()=>fixture.dispose());
  const {db}=fixture;
  await db.prepare('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT)').run();
  await db.batch(STANDALONE_RELEASE_MIGRATIONS.map(n=>db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind(n)));
  const env=settings(db);
  const results=await Promise.allSettled([bootstrap(env,mock,now),bootstrap(env,mock,now+1)]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.match(results.find(x=>x.status==='rejected').reason.message,/EMPTY_LEDGER/);
  await requireCursors(db);
  const rows=await db.prepare('SELECT last_lt, updated_at FROM chain_scan_cursors ORDER BY last_lt').all();
  assert.deepEqual(rows.results.map(row=>row.last_lt),['12','35']);
  assert.equal(rows.results[0].updated_at,rows.results[1].updated_at);
});

test('private ledger preserves V2 gaps across startup and consumes only the matching proof', async t=>{
  const db=ledger(t), env=settings(db);
  await bootstrap(env,mock,now);
  const client=createRunnerD1Client((url,options)=>bridge(new Request(url,options),db,'live','mainnet'),'mainnet');
  const repo=new D1PresaleRepo({db:client}), wallet=profile.A9_PRESALE_HOT_WALLET_ADDRESS;
  const gap={lt:'24',hash:'ac'.repeat(32)}, wrong={...gap,hash:'bc'.repeat(32)};
  await repo.rememberInboundGap(wallet,gap,now);
  await requireCursors(db);
  await assert.rejects(repo.rememberInboundGap(wallet,wrong,now),/not persisted/);
  await assert.rejects(repo.saveScanCursor(wallet,wrong,now,wrong),/gap changed/);
  assert.equal((await repo.getScanCursor(wallet)).lt,'12');
  assert.deepEqual(await repo.getInboundGap(wallet),gap);
  await assert.rejects(client.prepare('DELETE FROM chain_scan_cursors WHERE wallet_address = ?').bind(wallet).run());
  await repo.saveScanCursor(wallet,gap,now,gap);
  assert.equal((await repo.getScanCursor(wallet)).lt,'24');
  assert.equal(await repo.getInboundGap(wallet),null);
  await requireCursors(db);
  await repo.rememberInboundGap('foreign',gap,now);
  await assert.rejects(requireCursors(db),/FOREIGN_CURSOR/);
});

test('private bridge permits pending V2 intent only on a monitored gap, with exact nonce CAS',async t=>{
  const db=ledger(t);
  await bootstrap(settings(db),mock,now);
  const client=createRunnerD1Client((url,options)=>bridge(new Request(url,options),db,'live','mainnet'),'mainnet');
  const repo=new D1PresaleRepo({db:client}), wallet=profile.A9_PRESALE_HOT_WALLET_ADDRESS;
  const nonce='ac'.repeat(32),wrong='bc'.repeat(32),gap={lt:'24',hash:'cd'.repeat(32)};
  await repo.beginInboundScan(wallet,nonce,now);
  await requireCursors(db);
  await assert.rejects(repo.beginInboundScan(wallet,wrong,now));
  await assert.rejects(repo.rememberInboundGap(wallet,gap,now,wrong));
  await assert.rejects(repo.finishEmptyScan(wallet,wrong));
  assert.deepEqual(await repo.getInboundGap(wallet),{lt:'0',hash:nonce});
  await repo.rememberInboundGap(wallet,gap,now,nonce);
  await assert.rejects(repo.finishEmptyScan(wallet,nonce));
  await repo.saveScanCursor(wallet,gap,now,gap);
  await repo.beginInboundScan(wallet,wrong,now);
  await repo.finishEmptyScan(wallet,wrong);
  assert.equal(await repo.getInboundGap(wallet),null);
  await repo.saveScanCursor(wallet,{lt:'0',hash:nonce},now);
  await assert.rejects(requireCursors(db),/FOREIGN_CURSOR/);
});
