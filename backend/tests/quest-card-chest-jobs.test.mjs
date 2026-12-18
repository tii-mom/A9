import { seedBronzeOrder } from './helpers/chest-order.mjs';
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { D1PresaleRepo } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { PresaleEngine, retryPaidChestCardJobs } from '../src/presale-hotwallet.mjs';
import { createMiniflareD1, createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
import { buildChestDropPlanSlots } from '../src/quest-card-engine.mjs';

test('Paid chest work is committed with the order and survives interrupted delivery', async () => {
  const db = createSqliteD1(MIGRATIONS);
  await seedBronzeOrder(db, 'new', { legacy: true, createdAt: 9, wallet: '0:' + '22'.repeat(32) });
  await db.batch([
    db.prepare("INSERT INTO rounds_cache(round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at, updated_at) VALUES(1, 'ACTIVE', '1', '1', 1000, 87000, 1000)"),
    db.prepare("INSERT INTO rounds_cache(round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at, updated_at) VALUES(2, 'ACTIVE', '1', '1', 90000, 176000, 90000)"),
    db.prepare(`INSERT INTO presale_orders(order_id, wallet_address, tg_user_id, ton_nano, a9_amount_raw, memo, status, sku_id, created_at, updated_at)
                VALUES('legacy', 'wallet', 'buyer', '990000000', '1', 'legacy', 'COMPLETED', 'chest_bronze', 9, 9)`),
    db.prepare("INSERT INTO presale_payouts(payout_id, order_id, kind, recipient, amount, query_id, status, created_at, updated_at) VALUES('payout', 'new', 'A9', '0:2222222222222222222222222222222222222222222222222222222222222222', '1500000000000', '1', 'SENT', 9, 9)"),
  ]);
  const presale = new D1PresaleRepo({ db });
  const chainProof = confirmedA9Fixture(await presale.getPayout('payout'), '0:' + '11'.repeat(32));
  assert.equal(await presale.completeA9('payout', 'new', chainProof.txHash, null, 2000, { a9Receipt: chainProof.a9Receipt }), true);
  assert.equal(await presale.completeA9('payout', 'new', chainProof.txHash, null, 2001, { a9Receipt: chainProof.a9Receipt }), false);
  const engineReceipt = new PresaleEngine({ repo: presale, hotWalletAddress: 'wallet' });
  assert.equal((await engineReceipt.getOrder('legacy')).cardDeliveryStatus, null);
  assert.equal((await engineReceipt.getOrder('new')).cardDeliveryStatus, 'PENDING');
  const jobs = await db.prepare('SELECT order_id FROM quest_card_chest_jobs').all();
  assert.deepEqual(jobs.results, [{ order_id: 'new' }]);

  const engine = new D1QuestCardEngine({ db });
  let interruption = true;
  const mintChestCards = async (args, nowSec) => {
    assert.equal(args.chestRewardVersion, 'legacy-random-v1');
    assert.equal(args.roundId, 1);
    assert.equal(args.inFirst6h, true);
    await engine.mintChestCards({ ...args, randomFn: () => 0.99 }, nowSec);
    if (interruption) {
      interruption = false;
      throw new Error('process interrupted before marking the job complete');
    }
  };
  await retryPaidChestCardJobs({ db, questCardEngine: { mintChestCards }, nowSec: 100000 });
  assert.equal((await db.prepare('SELECT status FROM quest_card_chest_jobs').first()).status, 'PENDING');
  const count = await db.prepare("SELECT COUNT(*) AS count FROM quest_cards WHERE source_ref = 'new'").first();
  assert.equal(count.count, 3);
  const receipt = await engineReceipt.getOrder('new');
  assert.equal(receipt.issuedCards.length, count.count);
  assert.ok(receipt.issuedCards.every(card => /^T[1-5]$/.test(card.tier)));
  await retryPaidChestCardJobs({ db, questCardEngine: { mintChestCards }, nowSec: 100060 });
  assert.equal((await db.prepare('SELECT status FROM quest_card_chest_jobs').first()).status, 'DONE');
  assert.equal((await engineReceipt.listOrders('0:' + '22'.repeat(32))).find((order) => order.orderId === 'new').cardDeliveryStatus, 'DONE');
  assert.deepEqual(await db.prepare("SELECT COUNT(*) AS count FROM quest_cards WHERE source_ref = 'new'").first(), count);
});

test('Orders remain readable before the card delivery migration', async () => {
  const db = createSqliteD1(MIGRATIONS.slice(0, 22));
  await db.prepare(`INSERT INTO presale_orders(order_id, wallet_address, ton_nano, a9_amount_raw, memo, status, sku_id, created_at, updated_at)
    VALUES('older', 'wallet', '990000000', '1', 'older', 'COMPLETED', 'chest_bronze', 9, 9)`).run();
  const engine = new PresaleEngine({ repo: new D1PresaleRepo({ db }), hotWalletAddress: 'wallet' });
  assert.equal((await engine.getOrder('older')).cardDeliveryStatus, null);
  assert.equal((await engine.listOrders('wallet'))[0].cardDeliveryStatus, null);
  assert.deepEqual(await engine.listOrders('other-wallet'), []);
});

test('concurrent chest fulfillment persists exactly one complete random plan', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const prepare = db.prepare.bind(db);
  let winningPlan;
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.includes('INSERT INTO quest_card_chest_drop_plans')) return statement;
    const bind = statement.bind.bind(statement);
    const run = statement.run.bind(statement);
    let args;
    statement.bind = (...values) => { args = values; bind(...values); return statement; };
    statement.run = async () => {
      const result = await run();
      if (result.meta.changes > 0) winningPlan = JSON.parse(args[6]);
      return result;
    };
    return statement;
  };
  const engine = new D1QuestCardEngine({ db });
  const args = { userId: 'buyer', skuId: 'chest_gold', chestRewardVersion: 'legacy-random-v1', orderId: 'concurrent-random', roundId: 1 };
  let rolls = 0;
  await Promise.all([
    engine.mintChestCards({ ...args, randomFn: () => { rolls++; return 0.99; } }, 1000),
    engine.mintChestCards({ ...args, randomFn: () => { rolls++; return 0; } }, 1000),
  ]);
  assert.equal(rolls, 4, 'both contenders constructed different plans');
  assert.ok(winningPlan);
  const persisted = (await db.prepare('SELECT slot_index, tier, is_bonus FROM quest_card_chest_drop_plans WHERE order_id = ? ORDER BY slot_index').bind(args.orderId).all()).results;
  assert.deepEqual(persisted, winningPlan.map(slot => ({ slot_index: slot.slotIndex, tier: slot.tier, is_bonus: Number(slot.isBonus) })));
  const retried = await engine.mintChestCards({ ...args, randomFn: () => { throw new Error('must not re-roll'); } }, 1001);
  assert.equal(retried.cards.length, winningPlan.length);
  assert.equal(retried.newlyMintedCount, 0);
});

test('a stale empty plan read rechecks the plan before classifying existing cards as legacy', async () => {
  const realDb = createSqliteD1(MIGRATIONS);
  const args = { userId: 'buyer', skuId: 'chest_gold', orderId: 'stale-plan-read', roundId: 1 };
  const interrupted = new D1QuestCardEngine({ db: realDb });
  const mintCard = interrupted.mintCard.bind(interrupted);
  let calls = 0;
  interrupted.mintCard = async (...values) => {
    if (++calls === 2) throw new Error('interrupted');
    return mintCard(...values);
  };
  await assert.rejects(interrupted.mintChestCards({ ...args, randomFn: () => 0.99 }, 1000), /interrupted/);
  const planned = await realDb.prepare("SELECT COUNT(*) AS n FROM quest_card_chest_drop_plans WHERE order_id = ? AND status = 'PLANNED'").bind(args.orderId).first();
  assert.ok(planned.n > 0);
  let stale = true;
  const db = {
    batch: realDb.batch.bind(realDb),
    prepare(sql) {
      const statement = realDb.prepare(sql);
      if (!sql.startsWith('SELECT * FROM quest_card_chest_drop_plans WHERE order_id = ?')) return statement;
      return { bind(...values) {
        const bound = statement.bind(...values);
        return { async all() {
          if (stale) { stale = false; return { results: [] }; }
          return bound.all();
        } };
      } };
    },
  };
  const retried = await new D1QuestCardEngine({ db }).mintChestCards({ ...args, randomFn: () => { throw new Error('must not re-roll'); } }, 1001);
  assert.equal(retried.cards.length, planned.n + 1);
  assert.equal(retried.newlyMintedCount, planned.n);
});

test('real D1 persists one complete chest plan when two workers race', async (t) => {
  const fixture = await createMiniflareD1(MIGRATIONS);
  if (!fixture) return t.skip('Miniflare is not installed');
  try {
    const realDb = fixture.db;
    let waiting = 0;
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const db = {
      batch: realDb.batch.bind(realDb),
      prepare(sql) {
        const statement = realDb.prepare(sql);
        if (!sql.startsWith('SELECT * FROM quest_card_chest_drop_plans WHERE order_id = ?')) return statement;
        return {
          bind(...args) {
            const bound = statement.bind(...args);
            return {
              async all() {
                const result = await bound.all();
                if (waiting < 2) {
                  waiting++;
                  if (waiting === 2) release();
                  await barrier;
                }
                return result;
              },
            };
          },
        };
      },
    };
    const engine = new D1QuestCardEngine({ db });
    const args = { userId: 'buyer', skuId: 'chest_gold', chestRewardVersion: 'legacy-random-v1', orderId: 'real-d1-race', roundId: 1 };
    const plans = [0, 0.99].map(roll => buildChestDropPlanSlots({ ...args, randomFn: () => roll })
      .map(slot => ({ slot_index: slot.slotIndex, tier: slot.tier, is_bonus: Number(slot.isBonus) })));
    await Promise.all([0, 0.99].map(roll => engine.mintChestCards({ ...args, randomFn: () => roll }, 1000)));
    const persisted = (await realDb.prepare('SELECT slot_index, tier, is_bonus FROM quest_card_chest_drop_plans WHERE order_id = ? ORDER BY slot_index').bind(args.orderId).all()).results;
    assert.ok(plans.some(plan => JSON.stringify(plan) === JSON.stringify(persisted)), 'persisted plan must match one complete candidate');
    const retried = await engine.mintChestCards({ ...args, randomFn: () => { throw new Error('must not re-roll'); } }, 1001);
    assert.equal(retried.cards.length, persisted.length);
    assert.equal(retried.newlyMintedCount, 0);
    const count = await realDb.prepare('SELECT COUNT(*) AS n FROM quest_cards WHERE source_ref = ?').bind(args.orderId).first();
    assert.equal(count.n, persisted.length);
  } finally {
    await fixture.dispose();
  }
});
