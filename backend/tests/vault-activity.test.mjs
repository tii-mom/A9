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
