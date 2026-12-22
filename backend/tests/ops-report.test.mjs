import test from 'node:test';
import assert from 'node:assert/strict';
import { env, fixture, midnight } from './helpers/ops-fixture.mjs';
import { runDailyOpsReport } from '../src/ops-report.mjs';
import { createMiniflareD1 } from './helpers/test-env.mjs';
import { checkEdgeRateLimitAsync } from '../src/cf-worker.mjs';

function setup(t) {
  const f = fixture(t);
  const messages = [], logs = [];
  const args = {
    nowSec:midnight+300, log: (...args) => logs.push(args),
    env:{ ...env, A9_ENVIRONMENT:'production', DB:f.db, A9_DAILY_OPS_REPORT_ENABLED:'1', A9_ADMIN_ALERT_TG_ID:'1' },
    broadcaster:{ async sendAdminAlert({chatId,text}) {
      assert.equal(chatId,'1');
      messages.push(text);
      return {sent:true};
    } },
  };
  return { f, args, messages, logs };
}

test('off by default, strict production only, Beijing 00:05 through 00:14 catchup', async t => {
  const { args, f, messages } = setup(t);
  for (const patch of [{A9_DAILY_OPS_REPORT_ENABLED:undefined},{A9_DAILY_OPS_REPORT_ENABLED:'0'},
    {A9_DAILY_OPS_REPORT_ENABLED:true},{A9_NETWORK:'testnet'},{A9_ENVIRONMENT:'candidate'},{A9_PUBLIC_READ_ONLY:'1'}]) {
    assert.equal(await runDailyOpsReport({...args,env:{...args.env,...patch}}),'OFF');
  }
  for (const offset of [0,299,900,86399]) {
    assert.equal(await runDailyOpsReport({...args,nowSec:midnight+offset}),'OUTSIDE_WINDOW');
  }
  assert.equal(f.calls.length,0);
  assert.equal(messages.length,0);
});

test('no public channel, group, missing, padded or user-supplied destination', async t => {
  const { args, f, messages, logs } = setup(t);
  for (const id of [undefined,'@a9lat','-100','0','1 ','1\n','01','9007199254740992']) {
    assert.equal(await runDailyOpsReport({...args,env:{...args.env,A9_ADMIN_ALERT_TG_ID:id}}),'FAILED');
  }
  assert.equal(messages.length,0);
  assert.equal(f.calls.length,0);
  assert.ok(logs.every(entry => entry.join() === 'OPS_DAILY_REPORT_FAILED'));
});

test('race on daily claim sends once, retries cheap, prior calendar day only and no buyer details', async t => {
  const { args, f, messages } = setup(t);
  f.order('yesterday',{at:midnight-1,buyer:'private_canary'});
  f.order('today',{at:midnight});
  f.heartbeat({at:args.nowSec});
  const outcomes = await Promise.all([runDailyOpsReport(args), runDailyOpsReport(args)]);
  assert.deepEqual(outcomes.sort(),['DUPLICATE','SENT']);
  assert.equal(messages.length,1);
  assert.match(messages[0],/2026-12-21（北京）\n当日售出 1 箱 · 1.05 GRAM/);
  assert.match(messages[0],/累计实收 2.1/);
  assert.doesNotMatch(messages[0],/canary|buy:|debit-|0:[a-f0-9]{64}/);
  assert.ok(messages[0].length<1000);
  const before = f.calls.length;
  assert.equal(await runDailyOpsReport({...args,nowSec:midnight+899}),'DUPLICATE');
  assert.equal(f.calls.length-before,1);
  assert.equal(await runDailyOpsReport({...args,nowSec:args.nowSec+86400}),'SENT');
  assert.equal(messages.length,2);
  assert.ok(f.calls.every(q => !/admin_alert_state|tg_broadcast_events/.test(q)));
});

test('timeout or ambiguous receipt never retries, raw errors and configuration stay out of logs', async t => {
  for (const shouldThrow of [true,false]) {
    const { args, logs } = setup(t);
    let calls = 0;
    args.broadcaster.sendAdminAlert = async () => {
      calls++;
      if (shouldThrow) throw new Error('private_canary');
      return {sent:false,reason:'private_canary'};
    };
    assert.equal(await runDailyOpsReport(args),'FAILED');
    assert.equal(await runDailyOpsReport(args),'DUPLICATE');
    assert.equal(calls,1);
    assert.deepEqual(logs,[['OPS_DAILY_REPORT_FAILED']]);
  }
});

test('broken read or indeterminate claim never sends and does not reject cron', async t => {
  const { args, f, messages } = setup(t);
  const prepare = f.db.prepare;
  f.db.prepare = q => /^INSERT/.test(q) ? {bind(){return this;},run:async()=>({success:true})} : prepare(q);
  assert.equal(await runDailyOpsReport(args),'FAILED');
  f.db.batch = async () => { throw new Error('database unavailable'); };
  assert.equal(await runDailyOpsReport(args),'FAILED');
  assert.equal(messages.length,0);
});

test('local dashboard read budget does not loosen the shared admin rate limit', async () => {
  const read = pathname => checkEdgeRateLimitAsync('GET',pathname,'offline',midnight,{
    A9_RATE_LIMIT_ADAPTER:{check:async ({group}) => ({allowed:group==='admin'})},
  });
  for (let i=0;i<6;i++) assert.ok((await read('/api/admin/ops-dashboard')).allowed);
  assert.equal((await read('/api/admin/ops-dashboard')).allowed,false);
  assert.ok((await read('/api/admin/health')).allowed);
});

test('Miniflare D1 executes the release table definitions, dashboard batch and unique daily claim', async t => {
  const local = await createMiniflareD1([]);
  if (!local) return t.skip('local Miniflare unavailable');
  t.after(() => local.dispose());
  const { args, f, messages } = setup(t);
  // Read SQLite's parsed definitions to preserve multiline trigger bodies and ALTERs.
  const schema = f.sql.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL
    AND name NOT LIKE 'sqlite_%' ORDER BY rowid`).all();
  await local.db.batch(schema.map(({sql})=>local.db.prepare(sql)));
  // A populated table also exercises D1's pattern-length limit, unlike an empty aggregate.
  await local.db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,decision,reason,memo,created_at)
    VALUES ('top','300000000','OTHER_FLOW','authorized_internal_topup','A9:TOPUP:20261222:001',?),
     ('bad','900000000','OTHER_FLOW','authorized_internal_topup','A9:TOPUP:20261222:00x',?)`)
    .bind(midnight,midnight).run();
  args.env.DB = local.db;
  const results = await Promise.all([runDailyOpsReport(args),runDailyOpsReport(args)]);
  assert.deepEqual(results.sort(),['DUPLICATE','SENT']);
  assert.equal(messages.length,1);
  assert.match(messages[0], /内部补款 0\.3（不计收入）/);
});
