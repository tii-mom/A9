import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { candidateMigrationPlan, migrateLocalCandidate } from './helpers/ops/local-candidate-migrations.mjs';

// Exercise production SQL on synthetic rows. The transaction boundary and receipts
// here belong to the local candidate runner, not a live D1 deployment.
test('0043 → 0052 retains historical orders, listings and counters across an interrupted upgrade', async t => {
  const db = createSqliteFileD1(':memory:');
  t.after(() => db.close());
  const rows = async sql => (await db.prepare(sql).all()).results;
  const plan = await candidateMigrationPlan();
  db.exec('CREATE TABLE a9_local_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL)');
  for (const item of plan.slice(0, 43)) {
    db.exec(item.statements.join('\n'));
    await db.prepare('INSERT INTO a9_local_migrations VALUES (?,?)').bind(item.name, item.sha256).run();
  }
  db.exec(`
    INSERT INTO presale_orders
      (order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,inbound_tx_hash,payout_tx_hash,created_at,updated_at)
    VALUES
      ('pending','buyer','buyer','1000000000','100','buy:pending','PENDING_PAYMENT',NULL,NULL,10,10),
      ('paid','buyer','buyer','2000000000','200','buy:paid','COMPLETED','inbound','payout',10,15);
    INSERT INTO quest_card_listings
      (listing_id,card_id,seller_user_id,seller_wallet_key,seller_wallet_address,tier,face_value_raw,ask_a9_raw,
       status,buyer_user_id,order_memo,payment_submitted,locked_at,lock_until,created_at,updated_at)
    VALUES
      ('open','card-1','seller','seller','seller','T1','100','100','OPEN',NULL,NULL,0,NULL,NULL,10,10),
      ('locked','card-2','seller','seller','seller','T2','200','200','LOCKED','buyer','buy:locked',1,11,50,10,12);
    INSERT INTO rate_limit_counters (bucket_key,window_start,hit_count,updated_at) VALUES ('sample',10,7,12);
  `);
  const orders = () => rows('SELECT * FROM presale_orders ORDER BY order_id');
  const listings = () => rows('SELECT * FROM quest_card_listings ORDER BY listing_id');
  const counters = () => rows('SELECT * FROM rate_limit_counters');
  const oldOrders = await orders(), oldListings = await listings(), oldCounters = await counters();

  // Fail after both 0045 DDL statements run, just before the migration receipt is stored.
  db.exec(`CREATE TEMP TRIGGER interrupt_0045 BEFORE INSERT ON a9_local_migrations
    WHEN NEW.name = '0045_market_fee_wallet_snapshot.sql'
    BEGIN SELECT RAISE(ABORT, 'TEST_INTERRUPTED_0045'); END;`);
  await assert.rejects(migrateLocalCandidate(db), error =>
    /Local migration failed: 0045/.test(error.message) && error.cause?.message === 'TEST_INTERRUPTED_0045');
  db.exec('DROP TRIGGER interrupt_0045');
  assert.deepEqual(await rows('SELECT name FROM a9_local_migrations ORDER BY name'),
    plan.slice(0, 44).map(({ name }) => ({ name })));
  assert.deepEqual(await rows("SELECT name FROM sqlite_master WHERE name='trg_quest_card_market_fee_wallet_immutable'"), []);
  assert.deepEqual(await listings(), oldListings);
  const verifyQuote = async () => {
    assert.deepEqual(await orders(), oldOrders.map(row => ({ ...row, checkout_quote_json: null })));
    assert.throws(() => db.exec("UPDATE presale_orders SET checkout_quote_json='{}'"), /PRESALE_CHECKOUT_QUOTE_IMMUTABLE/);
  };
  await verifyQuote();
  assert.deepEqual(await counters(), oldCounters);

  const retry = await migrateLocalCandidate(db);
  assert.equal(retry.appliedNow, 8);
  assert.equal(retry.migrations.at(-5), '0048_auth_session_tg_user_id.sql');
  assert.equal(retry.migrations.at(-4), '0049_presale_gram_and_card_a9_reserves.sql');
  assert.equal(retry.migrations.at(-3), '0050_v175_round_oracle.sql');
  assert.equal(retry.migrations.at(-2), '0051_presale_box_vault.sql');
  assert.equal(retry.migrations.at(-1), '0052_presale_box_reward_id.sql');
  assert.equal(retry.schemaVerified, true);
  assert.equal((await migrateLocalCandidate(db)).appliedNow, 0);
  await verifyQuote();
  assert.deepEqual(await listings(), oldListings.map(row => ({ ...row, team_fee_wallet_address: null })));
  assert.throws(() => db.exec("UPDATE quest_card_listings SET team_fee_wallet_address='new' WHERE listing_id='locked'"),
    /MARKET_FEE_WALLET_SNAPSHOT_IMMUTABLE/);
  assert.deepEqual(await counters(), oldCounters);
  assert.deepEqual(await rows('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
  assert.deepEqual(await rows('PRAGMA foreign_key_check'), []);
});
