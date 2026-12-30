import test from 'node:test';
import assert from 'node:assert/strict';
import { planningBalances, simulateBoxes } from '../blind-box-model.mjs';
import { runAllSkuFlows } from '../drill-flow.mjs';
import { BLIND_CHEST_CATALOG } from '../../backend/src/chest-engine.mjs';

test('offline simulation consumes a whole outcome, releases excess and never spends unavailable stock', () => {
  const balances = {...planningBalances, T4:1};
  const legendary = simulateBoxes({mix:[0,0,0,100],trials:10,balances});
  assert.equal(legendary.constraints.T4,10);
  assert.equal(legendary.continued.boxes,0);
  const gold = simulateBoxes({mix:[0,0,100,0],trials:100,balances});
  assert.equal(gold.allTiers.boxes,0);
  assert.equal(gold.continued.directT4,1);
  assert.ok(gold.continued.boxes>=1);
  assert.deepEqual(gold,simulateBoxes({mix:[0,0,100,0],trials:100,balances}));
  const emptyT5={...planningBalances,T5:0};
  const unavailable=simulateBoxes({mix:[0,0,0,100],trials:10,balances:emptyT5});
  assert.equal(unavailable.constraints.T5,10);
  assert.equal(unavailable.continued.boxes,0);
  const unaffected=simulateBoxes({mix:[100,0,0,0],trials:10,balances:emptyT5});
  assert.ok(unaffected.continued.boxes>0);
  assert.equal(unaffected.continued.directT5,0);
  const stopped = simulateBoxes({mix:[0,0,0,100],trials:5,balances:{...planningBalances,bonus:949999}});
  assert.equal(stopped.constraints.bonus,5);
  assert.equal(stopped.continued.salesGram,0);
  assert.throws(()=>simulateBoxes({mix:[1,1,1,1]}), RangeError);
});

test('offline V3 sales follow user demand and account for referrals separately from T4', () => {
  const balances = {...planningBalances,inviteT3:0};
  const opts = {mix:[0,0,0,100],trials:10,balances};
  assert.equal(simulateBoxes({...opts,referral:1}).continued.boxes,0);
  const {continued:s} = simulateBoxes({...opts,referral:0});
  assert.ok(s.boxes>0 && s.directT4<=800 && s.salesGram===Number((s.boxes*99.99).toFixed(3)));
  assert.ok(s.directT5>0 && s.directT5<=planningBalances.T5);
  assert.equal(s.deliveredA9,s.baseA9+s.bonusA9);
});

test('four offline V3 order flows recover interrupted delivery, reconcile and restore without duplicate broadcasts', async () => {
  const {results} = await runAllSkuFlows(BLIND_CHEST_CATALOG);
  assert.deepEqual(results.map(r=>[r.skuId,r.payTonNano,r.deliveredA9Raw,r.cards]),[
    ['chest_v3_bronze','2050000000','12500000000000',1],
    ['chest_v3_resonance','10050000000','60000000000000',15],
    ['chest_v3_shift','50050000000','500000000000000',12],
    ['chest_v3_prism','100050000000','1100000000000000',33],
  ]);
  for(const row of results) {
    assert.equal(row.sends,1);
    assert.ok(row.stages.includes('restore_verified') && row.stages.includes('reconcile_clean'));
  }
});
