// Caller supplies a closed, validated business ledger. No URL, credentials or switches.
import {checkBusiness} from '../../src/v175/business.mjs';
import {editionMigration,realmDDL} from '../../src/v175/realm-revision.mjs';
export async function upgradeRealm(db,network){
  const check=async required=>{
    const issues=await checkBusiness(db,network,required);
    if(issues.length)throw Error(issues.join(','));
  };
  await check(false);
  const last=await db.prepare('SELECT id,name FROM d1_migrations ORDER BY id DESC LIMIT 1').first();
  if(last.name===editionMigration)return false;
  const direct=await db.prepare("SELECT 1 FROM sqlite_master WHERE name='direct_authorizations'").first();
  const closed=`EXISTS(SELECT 1 FROM p0_season WHERE id=1 AND accepting=0)
    AND NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>=unixepoch())
    AND NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE lease_until>=unixepoch())
    AND (SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1)='0013_business.sql'`+
    (direct?' AND NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled<>0)':'');
  if(!(await db.prepare('SELECT '+closed+' AS ok').first()).ok)throw Error('NOT_STOPPED');
  const statements=[];
  // p3_guard has CHECK(v=1), so a changed lease or a concurrent upgrade rolls back everything.
  statements.push(db.prepare('INSERT INTO p3_guard SELECT '+closed));
  for(const [name,sql] of Object.entries(realmDDL)){
    if(name==='direct_blind_rewards'&&!direct)continue;
    const view=sql.startsWith('CREATE VIEW ');
    statements.push(db.prepare('DROP '+(view?'VIEW ':'TRIGGER ')+name),db.prepare(sql));
  }
  statements.push(db.prepare('INSERT INTO d1_migrations(id,name) VALUES(?,?)').bind(last.id+1,editionMigration));
  await db.batch(statements);
  await check(true);
  return true;
}
