import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { readVaultActivity } from '../src/vault-activity.mjs';
import { addressAliases } from '../src/ton-address.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

const wallet = `0:${'1'.repeat(64)}`;
const other = `0:${'2'.repeat(64)}`;
const hash = 'a'.repeat(64);

async function fixture() {
  const db = createSqliteD1(MIGRATIONS);
  const insert = (sql, ...args) => db.prepare(sql).bind(...args).run();
  await insert(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at,inbound_tx_hash)
    VALUES('order1',?,?, '990000000','1500000000000','memo','COMPLETED',100,100,?)`, wallet, wallet, hash);
  await insert(`INSERT INTO presale_inbound_txs(tx_hash,order_id,value_nano,decision,created_at) VALUES(?,'order1','1050000000','CONFIRM',100)`, hash);
  await insert(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES('legacy',?,NULL,'990000000','1500000000000','legacy','EXPIRED',99,99)`, addressAliases(wallet)[1]);
  await insert(`INSERT INTO user_chests(chest_id,owner_user_id,source,tier,status,opened_at,created_at,updated_at)
    VALUES('chest1',?,'FREE_TIER','bronze','OPENED',105,90,105)`, wallet);
  await insert(`INSERT INTO chest_assists(chest_id,owner_user_id,helper_user_id,helper_wallet_key,assist_day,created_at)
    VALUES('chest1',?,?,?,'day',106)`, other, wallet, wallet);
  await insert(`INSERT INTO quest_card_stake_intents(intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,total_face_raw,status,stake_tx_hash,created_at,updated_at)
    VALUES('stake1',1,?,?,?,'[]',1,'T1','100000000000','VERIFIED',?,107,107)`, wallet, wallet, wallet, hash);
  await insert(`INSERT INTO quest_card_listings(listing_id,card_id,seller_user_id,seller_wallet_key,seller_wallet_address,tier,face_value_raw,ask_a9_raw,status,created_at,updated_at)
    VALUES('listing1','card1',?,?,?,'T1','100000000000','1000000000','OPEN',108,108)`, wallet, wallet, wallet);
  await insert(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
    VALUES('event1',NULL,'REPRICE',?,'{"askA9Raw":"2000000000"}',109)`, wallet);
  await insert(`INSERT INTO quest_cards(card_id,owner_user_id,owner_wallet_key,tier,face_value_raw,status,tradable,fusable,source_kind,created_at,updated_at)
    VALUES('output1',?,?,'T2','1000000000000','OWNED',1,1,'FUSE',110,110)`, wallet, wallet);
  await insert(`INSERT INTO quest_card_paid_intents(intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,card_ids_json,output_card_id)
    VALUES('paid1',?,?,?,'FUSE','T1','payment','5000000000',?,110,120,'[]','output1')`, wallet, wallet, wallet, wallet);
  // 同一次合成在 quest_card_events 中也有 FUSE 事件，查询时不得重复展示两行
  await insert(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
    VALUES('event_fuse_dup','output1','FUSE',?,'{}',110)`, wallet);
  await insert(`INSERT INTO quest_card_used_tx_hashes(tx_hash,purpose,ref_id,created_at) VALUES(?,'FUSE','output1',110)`, hash);
  await insert(`INSERT INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at)
    VALUES('other','REPRICE',?,'{}',111)`, other);
  return db;
}

test('activity lists only wallet-owned persisted records with stable paging and actual payment evidence', async () => {
  const db = await fixture();
  const args = { accountId: wallet, walletKey: wallet, limit: 2 };
  const before = db.dump();
  const rows = [];
  let cursor = null;
  do {
    const page = await readVaultActivity(db, { ...args, cursor });
    rows.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(rows.map(row => row.type), ['card_payment', 'REPRICE', 'market', 'stake', 'assist', 'open', 'purchase', 'purchase']);
  assert.equal(rows.find(row => row.id === 'order:order1').detail.paidNano, '1050000000');
  assert.equal(rows.find(row => row.id === 'payment:paid1').detail.txHash, hash);
  assert.equal(rows.find(row => row.id === 'payment:paid1').detail.outputTier, 'T2');
  assert.equal(rows.some(row => row.id === 'event:other'), false);
  assert.equal(db.dump(), before);
  // 防止回归为超过 Cloudflare D1 compound SELECT 限制的 UNION ALL 查询
  const executedSql = [];
  const spyDb = {
    prepare(sql) {
      executedSql.push(sql);
      return db.prepare(sql);
    },
  };
  await readVaultActivity(spyDb, { accountId: wallet, walletKey: wallet, category: 'all', limit: 20 });
  assert.ok(executedSql.length >= 7);
  assert.equal(executedSql.some((s) => /\bUNION\b/i.test(s)), false, 'must not use compound UNION queries on D1');
  const filtered = await readVaultActivity(db, { ...args, category: 'round' });
  assert.deepEqual(filtered.items.map(row => row.type), ['stake']);
  await assert.rejects(readVaultActivity(db, { ...args, cursor: 'bad' }), TypeError);
});

test('activity route requires a wallet session and binds queries to that wallet', async () => {
  const db = await fixture();
  const token = 'b'.repeat(64);
  const walletSessions = { get: async (value) => value === token ? { accountId: wallet, walletKey: wallet, walletAddress: wallet, network: '-3' } : null };
  const route = createApiRouter({ env: { A9_NETWORK: 'testnet' }, identityStore: { db }, walletSessions });
  const request = (cookie) => route({ method: 'GET', pathname: '/api/cards/activity', query: {}, headers: { cookie }, nowSec: 200 });
  assert.equal((await request('')).status, 401);
  const response = await request(`__Host-a9_session=${token}`);
  assert.equal(response.status, 200);
  assert.equal(response.body.data.items.some(row => row.id === 'event:other'), false);
});

test('other activity keeps warm-up reservations, valid invites, assists, and reward status separate from funds', async () => {
  const db = await fixture();
  await db.prepare(`INSERT INTO warmup_reservations(round_id,tg_user_id,wallet_key,wallet_active,raw_invites,valid_invites,status,created_at,updated_at)
    VALUES(2,?, ?,1,2,1,'ACTIVE',120,120)`).bind(wallet, wallet).run();
  await db.prepare(`INSERT INTO warmup_reservations(round_id,tg_user_id,wallet_key,wallet_active,referrer_tg_id,status,created_at,updated_at)
    VALUES(2,?, ?,1,?,'ACTIVE',121,121)`).bind(other, other, wallet).run();
  await db.prepare("INSERT INTO warmup_reward_campaigns(campaign_id,network,status,capacity) VALUES ('test','testnet','OPEN',10)").run();
  await db.prepare(`INSERT INTO warmup_reward_eligibilities(eligibility_id,campaign_id,network,round_id,inviter_key,invitee_key,status,prize_tier,reservation_version,created_at,confirm_after,updated_at)
    VALUES('wrh_test','test','testnet',2,? ,? ,'CONFIRMED','T2',0,122,123,123)`).bind(wallet, other).run();
  const rows = await readVaultActivity(db, { accountId: wallet, walletKey: wallet, category: 'other', limit: 20 });
  assert.deepEqual(rows.items.map(row => row.type).sort(), ['assist', 'warmup_invite', 'warmup_reservation', 'warmup_reward'].sort());
  assert.equal(rows.items.find(row => row.type === 'warmup_reward').detail.tier, 'T2');
});

test('a D1 activity page batches independent branches, preserves tied roles and rejects partial snapshots', async () => {
  const db = await fixture();
  for (const [id, seller] of [['listing2', other], ['listing3', wallet]]) {
    await db.prepare(`INSERT INTO quest_card_listings
      (listing_id,card_id,seller_user_id,buyer_user_id,seller_wallet_key,seller_wallet_address,
       tier,face_value_raw,ask_a9_raw,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'T1','100','500','FILLED',108,108)`).bind(id,id,seller,wallet,seller,seller).run();
  }
  const before = db.dump();
  const batch = db.batch;
  let calls = 0;
  db.batch = async stmts => {
    calls++;
    const results = await batch(stmts);
    assert.ok(results.every(r => r.results.length <= 2));
    return results;
  };
  const args = { accountId: wallet, walletKey: wallet, limit: 1, cursor: '109:event:event1' };
  const rows = [];
  for (let i = 0; i < 3; i++) {
    const page = await readVaultActivity(db, args);
    assert.deepEqual(page, await readVaultActivity({ prepare: db.prepare }, args));
    rows.push([page.items[0].id, page.items[0].detail.role]);
    args.cursor = page.nextCursor;
  }
  assert.equal(calls, 3);
  assert.deepEqual(rows, [['market:listing3','seller'], ['market:listing2','buyer'], ['market:listing1','seller']]);
  for (const bad of [null, { success: false, results: [] }, { results: null }]) {
    db.batch = async stmts => [bad, ...(await batch(stmts)).slice(1)];
    await assert.rejects(readVaultActivity(db, args), /Incomplete activity records/);
  }
  db.batch = async () => [];
  await assert.rejects(readVaultActivity(db, args), /Incomplete activity records/);
  assert.equal(db.dump(), before);
});

test('order pages keep all eleven receipt fields, ignore unrelated refunds and reject truncated data', async () => {
  const db = await fixture();
  const args = { accountId: wallet, walletKey: wallet, category: 'chest', limit: 1 };
  await db.prepare(`UPDATE presale_orders SET sku_id='chest_bronze', payout_tx_hash='delivery',
    bonus_a9_raw='9007199254740993', refund_ton_nano='500' WHERE order_id='order1'`).run();
  await db.prepare(`INSERT INTO quest_card_chest_drop_plans
    (order_id,slot_index,user_id,sku_id,tier,status,created_at,updated_at)
    VALUES ('order1',1,?,'chest_bronze','T1','MINTED',1,1),
           ('order1',2,?,'chest_bronze','T2','PLANNED',1,1)`).bind(wallet,wallet).run();
  await db.prepare("INSERT INTO quest_card_chest_jobs(order_id,completed_at,next_attempt_at,status) VALUES ('order1',1,1,'PENDING')").run();
  for (const [i, [order, kind, status]] of [
    ['order1','REFUND','CONFIRMED'], ['order1','REFUND','CONFIRMED'], ['order1','REFUND','SENT'],
    ['order1','A9','CONFIRMED'], ['legacy','REFUND','CONFIRMED'], ['unrelated','REFUND','CONFIRMED'],
  ].entries()) {
    await db.prepare(`INSERT INTO presale_payouts(payout_id,order_id,kind,recipient,amount,query_id,status,tx_hash,created_at,updated_at)
      VALUES (?,?,?,'recipient','500','query',?,?,1,?)`).bind('p'+i,order,kind,status,'tx'+i,i).run();
  }
  const before = db.dump();
  const first = await readVaultActivity(db,args);
  assert.equal(first.items[0].id, 'chest:chest1');
  const second = await readVaultActivity(db,{...args,cursor:first.nextCursor});
  assert.deepEqual(second.items, [{
    id:'order:order1', time:100, category:'chest', type:'purchase',
    detail:{status:'COMPLETED',sku:'chest_bronze',inboundHash:hash,payoutHash:'delivery',
      paidNano:'1050000000',baseRaw:'1500000000000',bonusRaw:'9007199254740993',
      refundNano:'500',refundHash:'tx1',deliveredCards:1,deliveryStatus:'PENDING'},
  }]);
  const last = await readVaultActivity(db,{...args,cursor:second.nextCursor});
  assert.equal(last.items[0].id, 'order:legacy');
  assert.equal(last.items[0].detail.refundHash, 'tx4');
  assert.equal(last.items[0].detail.paidNano, null);
  assert.equal(last.nextCursor, null);
  const batch = db.batch;
  db.batch = async statements => {
    const values = await batch(statements);
    values[0].results[0].purchase = '["COMPLETED"]';
    return values;
  };
  await assert.rejects(readVaultActivity(db,{...args,cursor:first.nextCursor}), /Incomplete order activity/);
  assert.equal(db.dump(), before);
});
