import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ready,network,policy} from './inventory-fixture.mjs';
import {signed} from './helpers/continuity.mjs';
import {poolPolicy} from '../db/business/pool-policy.mjs';
import {upgradeProtectedPool,upgradeThrough17} from '../db/business/continuity-upgrade.mjs';
import {adminRealms,adminRealmsText,poolAuthorityReady} from '../src/realm-admin.mjs';

test('prior schema or unapproved pool never opens F40, admin sees only aggregates after approval',async t=>{
 const db=await ready(t,1);
 db.exec('UPDATE p0_season SET accepting=0');
 await upgradeThrough17(db,network);
 assert.equal(await poolAuthorityReady(db),false);
 await upgradeProtectedPool(db,network);
 assert.deepEqual(await adminRealms(db,200000),{state:'UNAPPROVED'});
 await (await signed(db,{...policy,...await poolPolicy()})).apply();
 assert.equal(await poolAuthorityReady(db),true);
 const snapshot=await adminRealms(db,200001);
 assert.equal(snapshot.metrics.length,3);
 assert.equal(snapshot.state,'BELOW');
 assert.equal(snapshot.boxes.reduce((a,b)=>a+b.remaining,0),40000);
 assert.deepEqual([snapshot.limits.t4,snapshot.limits.t5],[80,8]);
 assert.equal(snapshot.plan.cents,0);
 assert.doesNotMatch(JSON.stringify(snapshot),/wallet|order_id|proof|receipt|signature|inviter|digest|address/i);
 assert.doesNotMatch(adminRealmsText(snapshot),/undefined|NaN/);
});
