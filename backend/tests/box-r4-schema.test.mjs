import {readFileSync,rmSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {initLocal,reviewedScripts} from '../db/init-local.mjs';
import {upgradeVault,upgrade} from '../db/drafts/direct-upgrade.mjs';
import {createSqliteFileD1} from '../src/d1-http-client.mjs';
import {checkStandaloneD1} from '../src/v175/database.mjs';
import {verifyLedger} from '../../runner/containers/mainnet-guard.mjs';
import {DATABASE_ID} from '../../runner/containers/production.mjs';
const sql=readFileSync(new URL('../db/drafts/vault-order-indexes.sql',import.meta.url),'utf8');
for(const n of [4,5])for(const path of ['vault','direct','vault-first']){
 test('V9.2 × R4 · '+n+' '+path+' with reversible indexes and exact migration order',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'box-review-')),p=join(dir,'db');initLocal(p);const db=createSqliteFileD1(p);
  t.after(()=>{db.close();rmSync(dir,{recursive:true})});
  if(n===5){const script=reviewedScripts(5)[4];db.exec(script.sql);db.exec("INSERT INTO d1_migrations(name) VALUES ('"+script.name+"')")}
  db.exec(sql);
  if(path!=='direct')assert.equal(await upgradeVault(db),true);
  if(path!=='vault')assert.equal(await upgrade(db),true);
  assert.deepEqual(await checkStandaloneD1(db),[]);
  await verifyLedger({DB:db,A9_NETWORK:'mainnet',LEDGER_ID:DATABASE_ID});
  const run=valid=>{
   const c=spawnSync(process.execPath,[join(import.meta.dirname,'../db/check-schema.mjs'),'--db',p],{encoding:'utf8'});
   assert.equal(c.status,valid?0:1,c.stderr+c.stdout);
   assert.equal(JSON.parse(c.stdout).ok,valid);
  };
  run(true);
  db.exec('DROP INDEX idx_vault_inbound_order');
  assert.deepEqual(await checkStandaloneD1(db),['MIGRATION_SCHEMA_MISMATCH']);
  run(false);
  db.exec('CREATE INDEX idx_vault_inbound_order ON presale_inbound_txs(memo)');
  assert.deepEqual(await checkStandaloneD1(db),['MIGRATION_SCHEMA_MISMATCH']);
  db.exec('DROP INDEX idx_vault_inbound_order;DROP INDEX idx_vault_payout_order;DROP INDEX idx_vault_inbound_memo');
  assert.deepEqual(await checkStandaloneD1(db),[]);
  db.exec(sql);
  assert.deepEqual(await checkStandaloneD1(db),[]);
  db.exec("UPDATE d1_migrations SET name='0000_invalid.sql' WHERE id=(SELECT MAX(id) FROM d1_migrations)");
  assert.deepEqual(await checkStandaloneD1(db),['MIGRATION_LATEST_MISMATCH']);
 });
}
