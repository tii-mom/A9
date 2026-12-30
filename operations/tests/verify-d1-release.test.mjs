import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {backupAndVerify} from '../verify-d1-release.mjs';
import {reviewedScripts} from '../../backend/db/init-local.mjs';
import {preparePublic} from '../prepare-public.mjs';
import {validateConfig,REQUIRED_GATE_OFF} from '../lib/config.mjs';
import {validateDeployEnv} from '../../backend/src/cf-worker.mjs';
import {DATABASE_ID,PRODUCTION} from '../../runner/containers/production.mjs';

function dump(t,n,tail='') {
  const root=mkdtempSync(join(tmpdir(),'a9-restore-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const sql=reviewedScripts(5).slice(0,n).map(m=>m.sql
    + "\nINSERT INTO d1_migrations(name) VALUES ('"+m.name+"');").join('\n');
  const src=join(root,'dump.sql');
  writeFileSync(src,'CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE,applied_at TEXT DEFAULT CURRENT_TIMESTAMP);\n'+sql+tail,{mode:0o600});
  return [src,join(root,'private'),String(n).padStart(4,'0')];
}

for (const n of [1,2,3,4,5]) test('private backup restores original release '+n+' then rehearses only outstanding increments',async t=>{
  const args=dump(t,n);
  const before=readFileSync(args[0]);
  const result=await backupAndVerify(...args);
  assert.equal(result.ok,true);
  assert.equal(result.businessTables,82);
  assert.deepEqual(result.planned,reviewedScripts(5).slice(n).map(m=>m.name));
  assert.equal(result.foreignKeyViolations,0);
  assert.equal(statSync(args[1]).mode & 0o777,0o700);
  for (const f of ['export.sql','verification.json','restored.sqlite'])
    assert.equal(statSync(join(args[1],f)).mode & 0o777,0o600);
  const db=new DatabaseSync(join(args[1],'restored.sqlite'),{readOnly:true});
  try {assert.equal(db.prepare('SELECT count(*) AS n FROM d1_migrations').get().n,n)} finally {db.close()}
  assert.deepEqual(readFileSync(args[0]),before);
  await assert.rejects(backupAndVerify(...args),/EEXIST/);
});

test('restore rejects wrong digest, drift, missing migrations, bad seeds and file access',async t=>{
  await assert.rejects(backupAndVerify(...dump(t,1),'bad'),/DIGEST/);
  await assert.rejects(backupAndVerify(...dump(t,1,'DROP TABLE runner_heartbeats;')),/SCHEMA/);
  await assert.rejects(backupAndVerify(...dump(t,3,'DELETE FROM d1_migrations WHERE id=2;')),/SEQUENCE/);
  await assert.rejects(backupAndVerify(...dump(t,3,'DELETE FROM quest_card_promo_quotas;')),/SEEDS/);
  await assert.rejects(backupAndVerify(...dump(t,4,"ATTACH DATABASE ':memory:' AS other;")),/authorized/);
});

test('production public template pins mainnet timing, end-to-end gates and gas-only limits without actual release approval',()=>{
  const {vars,toml,cfg}=preparePublic();
  assert.equal(Object.keys(vars).length,57);
  assert.equal(vars.A9_CHEST_REWARD_VERSION,'blind-box-v3');
  const sections = [...toml.matchAll(/^\[env\.production\.observability(\.logs|\.traces)?\]\n([^[]*)/gm)];
  assert.equal(sections.length,3);
  const diagnostics = Object.fromEntries(sections.map(([,name,block])=>[name || 'root',
    Object.fromEntries(block.trim().split('\n').map(line=>{
      const [key,value]=line.split(' = ');
      return [key,JSON.parse(value)];
    }))]));
  assert.deepEqual(diagnostics,{
    root:{enabled:true,head_sampling_rate:1,redact_query_string:true},
    '.logs':{enabled:true,head_sampling_rate:1,persist:true,invocation_logs:false},
    '.traces':{enabled:false},
  });
  assert.equal(vars.A9_LAUNCH_STAGE,'public');
  assert.equal(vars.A9_LIVE_FUNDS_ENABLED,'1');
  assert.equal(vars.A9_BRONZE_LAUNCH_ONLY,'0');
  assert.equal(vars.A9_PILOT_ALLOWLIST_WALLETS,'');
  for(const key of REQUIRED_GATE_OFF) assert.equal(vars[key],'1');
  assert.equal(vars.A9_GRAM_RESERVE_MODE,'gas-only');
  assert.equal(vars.A9_ROUND_ORACLE_ENABLED,'0');
  assert.equal(vars.A9_HOT_WALLET_ALERT_GRAM_NANO,'300000000');
  assert.equal(vars.A9_PRESALE_ALERT_A9_RAW,'3000000000000000');
  assert.equal(PRODUCTION.A9_INTERNAL_TOPUP_SENDERS,vars.A9_TEAM_WALLET_ADDRESS);
  assert.ok(toml.includes(DATABASE_ID));
  assert.deepEqual(['STAKE','EARLY_WINDOW','OBS','ABORT_TIMEOUT','VESTING'].map(k=>Number(vars['A9_'+k+'_SECONDS'])),[86400,21600,43200,604800,1209600]);
  assert.equal(validateDeployEnv({...vars,DB:{}}).ok,true);
  assert.equal(validateDeployEnv({...vars,DB:{},A9_GRAM_RESERVE_MODE:'unchecked'}).ok,false);
  assert.equal(validateConfig(cfg).ok,false);
  assert.equal(validateConfig({...cfg,launch:{...cfg.launch,approvalRef:'local-unit-fixture'}}).ok,true);
});
