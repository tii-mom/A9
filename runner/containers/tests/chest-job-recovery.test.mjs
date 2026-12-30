import { BLIND_CHEST_ARCHIVE } from '../../../backend/src/chest-engine.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshSchema } from '../../../backend/db/build-fresh.mjs';
import { createRunnerD1Client, createSqliteFileD1 } from '../../../backend/src/d1-http-client.mjs';
import { D1PresaleStore } from '../../../backend/src/d1-growth-store.mjs';
import { D1PromoBudgetLedger } from '../../../backend/src/promo-budget.mjs';
import { D1QuestCardEngine } from '../../../backend/src/d1-quest-card-store.mjs';
import { BLIND_CHEST_VERSION } from '../../../backend/src/paid-chest-rewards.mjs';
import { retryPaidChestCardJobs } from '../../../backend/src/presale-hotwallet.mjs';
import { chestJobRecoveryStatements } from '../../../backend/src/chest-job-recovery-statements.mjs';
import { confirmedA9Fixture } from '../../../backend/tests/helpers/a9-receipt.mjs';
import { seedBronzeOrder } from '../../../backend/tests/helpers/chest-order.mjs';
import { bridge } from '../d1-bridge.mjs';

const seller = '0:' + '22'.repeat(32);
const buyer = '0:' + '33'.repeat(32);

async function blindOrder(db, network) {
  const sales = new D1PresaleStore({ db, hotWalletAddress:seller, open:true, network,
    chestRewardVersion:BLIND_CHEST_VERSION, budgetLedger:new D1PromoBudgetLedger({db}), randomFn:()=>0.50 });
  sales.catalog = BLIND_CHEST_ARCHIVE; // Historical orders predate vault checkout.
  const order = await sales.createOrderIntent(buyer, null, 100, {skuId:'chest_v3_gold', idempotencyKey:'bridge-gold'});
  await sales.ingestInbound({txHash:'ad'.repeat(32), finality:'finalized', from:buyer, to:seller,
    valueNano:order.payTonNano, memo:order.memo}, 101);
  await sales.queueConfirmedPayouts(102);
  const payout = await sales.repo.getPayout('a9:' + order.orderId);
  const proof = confirmedA9Fixture(payout, seller, {chainId:network === 'mainnet' ? '-239' : '-3'});
  assert.equal(await sales.repo.completeA9(payout.payoutId, order.orderId, proof.txHash, null, 103, {a9Receipt:proof.a9Receipt}), true);
}

for (const [version, network] of [['legacy','testnet'], ['fixed','mainnet'], ['blind','mainnet'], ['blind','testnet']]) {
  test('private bridge recovers exhausted ' + version + ' card jobs on ' + network + ' without drawing or issuing again', async t => {
    const db = createSqliteFileD1(':memory:');
    t.after(() => db.close());
    db.exec(freshSchema());
    if (version === 'blind') await blindOrder(db, network);
    else await seedBronzeOrder(db, 'historical', {wallet:buyer, status:'COMPLETED', legacy:version === 'legacy'});
    const client = createRunnerD1Client((url, init) => bridge(new Request(url, init), db, 'live', network), network);
    const engine = new D1QuestCardEngine({db:client});
    const job = () => db.prepare('SELECT status, attempts, last_error FROM quest_card_chest_jobs').first();
    const cards = async () => (await db.prepare('SELECT * FROM quest_cards ORDER BY card_id').all()).results;
    await retryPaidChestCardJobs({db:client, nowSec:200, questCardEngine:{
      mintChestCards:(args, now) => engine.mintChestCards({...args,randomFn:()=>0.99}, now),
    }});
    assert.equal((await job()).status, 'DONE');
    const before = await cards();
    assert.ok(before.length > 0);
    if (version === 'blind') assert.deepEqual(before.map(c => c.tier), ['T4']);
    const retry = async () => {
      await db.prepare("UPDATE quest_card_chest_jobs SET attempts=20,status='PENDING'").run();
      await retryPaidChestCardJobs({db:client, nowSec:300, questCardEngine:{
        mintChestCards:() => assert.fail('exhausted job must never mint'),
      }});
      assert.deepEqual(await cards(), before);
      return job();
    };
    assert.deepEqual(await retry(), {status:'DONE', attempts:20, last_error:null});
    await db.prepare("DELETE FROM quest_card_events WHERE event_type='MINT'").run();
    assert.deepEqual(await retry(), {status:'NEEDS_REVIEW', attempts:20, last_error:'CHEST_RECONCILIATION_REQUIRED'});
  });
}

test('bridge permits exactly the two live recovery queries with 26 bindings and no broader table access', async () => {
  assert.deepEqual(Object.keys(chestJobRecoveryStatements), ['historical','blind']);
  const values = Array(26).fill(null);
  let calls = 0;
  const db = {prepare(){calls++; throw Error('unexpected database access');}};
  for (const network of ['mainnet', 'testnet']) {
    const channel = mode => createRunnerD1Client((url, init) => bridge(new Request(url, init), db, mode, network), network);
    const live = channel('live');
    for (const sql of Object.values(chestJobRecoveryStatements)) {
      assert.equal(sql.split('?').length - 1, values.length);
      for (const params of [values.slice(1), [...values,null]]) {
        await assert.rejects(live.prepare(sql).bind(...params).run(), /STATEMENT_DENIED/);
      }
      for (const edited of [sql.trim(), sql.replace("AND attempts>=?", "OR attempts>=?"), sql + ' RETURNING *']) {
        await assert.rejects(live.prepare(edited).bind(...values).run(), /STATEMENT_DENIED/);
      }
      await assert.rejects(channel('probe').prepare(sql).bind(...values).run(), /STATEMENT_DENIED/);
      await assert.rejects(channel('off').prepare(sql).bind(...values).run(), /STATEMENT_DENIED/);
    }
    for (const sql of ['SELECT * FROM quest_card_paid_intents', 'SELECT * FROM quest_card_listings',
      'WITH input AS (SELECT 1) UPDATE quest_card_chest_jobs SET attempts=0']) {
      await assert.rejects(live.prepare(sql).all(), /STATEMENT_DENIED/);
    }
  }
  assert.equal(calls, 0);
});
