import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import worker from '../src/cf-worker.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore, D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1V17RewardEngine } from '../src/v17-rewards.mjs';
import { SESSION_TTL } from '../src/wallet-sessions.mjs';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS, makeV5R1Wallet, signTonProof } from './helpers/test-env.mjs';

const origin = 'https://app.a9.lat';
const now = 1800000000;
const env = { A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: origin, A9_PILOT_MODE: 'public' };
const cookie = (out) => out.cookies[0].split(';')[0];

function fixture(db = createSqliteD1(FRESH_SCHEMA)) {
  const cards = new D1QuestCardEngine({ db });
  const route = createApiRouter({ env, identityStore: new D1IdentityStore({ db }),
    socialStore: new D1SocialStore({ db }), questCardEngine: cards,
    chestEngine: new D1ChestEngine({ db, questCardEngine: cards }) });
  return { db, request: (method, pathname, { browser = null, body, at = now, requestOrigin = origin } = {}) =>
    route({ method, pathname, query: {}, body, nowSec: at, headers: { origin: requestOrigin, cookie: browser } }) };
}

async function begin(request, wallet) {
  const issued = await request('POST', '/api/auth/ton-proof/payload');
  assert.equal(issued.status, 200);
  const browser = cookie(issued);
  const proof = await signTonProof(wallet, { payload: issued.body.data.payload, domain: 'app.a9.lat', timestamp: now });
  return { browser, body: { address: wallet.address, network: '-3', publicKey: wallet.pubHex, proof } };
}

test('two browsers prove the same undeployed wallet and share the same assets and invite code', async () => {
  const wallet = await makeV5R1Wallet();
  const { request, db } = fixture();
  const left = await begin(request, wallet);
  const right = await begin(request, wallet);
  assert.match(left.browser, /^__Host-a9_attempt=/);
  assert.notEqual(left.browser, right.browser);
  const verify = '/api/auth/ton-proof/verify';
  assert.equal((await request('POST', verify, { ...left, browser: right.browser })).status, 400);
  assert.equal((await request('POST', verify, { ...left, requestOrigin: 'https://untrusted.invalid' })).status, 403);

  const wrongNetwork = await request('POST', verify, { ...left, body: { ...left.body, network: '-239' } });
  assert.equal(wrongNetwork.body.error.code, 'PROOF_WRONG_NETWORK');
  // 同一 challenge 并发核验：只允许一个成功，另一个必须以 4xx 拒绝。
  // 谁先落库取决于调度顺序，因此这里只断言「恰好一个成功」，不绑定哪一个是赢家。
  const [proofA, proofB] = await Promise.all([request('POST', verify, left), request('POST', verify, left)]);
  const winners = [proofA, proofB].filter((r) => r.status === 200);
  const losers = [proofA, proofB].filter((r) => r.status !== 200);
  assert.equal(winners.length, 1, JSON.stringify([proofA.body, proofB.body]));
  assert.equal(losers.length, 1);
  assert.ok(losers[0].status >= 400 && losers[0].status < 500);
  const a = winners[0];
  const b = await request('POST', verify, right);
  assert.equal(b.status, 200);
  assert.match(a.cookies[0], /Secure; HttpOnly; SameSite=Lax; Path=\//);
  assert.notEqual(cookie(a), cookie(b));
  assert.equal(a.body.data.referralCode, b.body.data.referralCode);
  const made = await request('POST', '/api/cards/claim-newbie', { browser: cookie(a) });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.data.count, 20);
  const second = await request('POST', '/api/cards/claim-newbie', { browser: cookie(b) });
  assert.equal(second.body.data.alreadyClaimed, true);
  const starter = await request('POST', '/api/chests/starter', { browser: cookie(b) });
  assert.equal(starter.status, 200);
  assert.equal(starter.body.data.created, true);
  assert.equal((await request('POST', '/api/chests/starter', { browser: cookie(a) })).body.data.created, false);
  const quota = await db.prepare("SELECT minted_count FROM quest_card_promo_quotas WHERE channel = 'NEWBIE_FREE'").first();
  assert.equal(quota.minted_count, 20);
  const cards = await request('GET', '/api/cards/mine', { browser: cookie(b) });
  assert.equal(cards.status, 200);
  assert.equal(cards.body.data.cards.length, 20);
  await request('POST', '/api/auth/logout', { browser: cookie(a) });
  assert.equal((await request('GET', '/api/me', { browser: cookie(a) })).status, 401);
  assert.equal((await request('GET', '/api/me', { browser: cookie(b), at: now + SESSION_TTL })).status, 401);
  assert.equal((await request('GET', '/api/me', { browser: cookie(b) })).body.data.walletKey, wallet.address);
});

test('short code binds the first wallet and concurrent referrals cannot create a cycle', async () => {
  const { request, db } = fixture();
  const a = await request('POST', '/api/auth/ton-proof/verify', await begin(request, await makeV5R1Wallet()));
  const b = await request('POST', '/api/auth/ton-proof/verify', await begin(request, await makeV5R1Wallet()));
  const endpoint = '/api/referral/attribution';
  const [r1, r2] = await Promise.all([
    request('POST', endpoint, { browser: cookie(a), body: { ref: b.body.data.referralCode } }),
    request('POST', endpoint, { browser: cookie(b), body: { ref: a.body.data.referralCode } }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(Number((await db.prepare('SELECT count(*) AS n FROM referrals').first()).n), 1);
  assert.equal([r1, r2].filter((response) => response.cookies.some((header) => /__Host-a9_referral=.*Max-Age=2592000/.test(header))).length, 1);
});

test('mall referral, stake referral and airdrop deliver cards to a wallet without Telegram', async () => {
  const { request, db } = fixture();
  const wallet = await makeV5R1Wallet();
  const buyer = await makeV5R1Wallet();
  const login = await request('POST', '/api/auth/ton-proof/verify', await begin(request, wallet));
  const cards = new D1QuestCardEngine({ db });
  const rewards = new D1V17RewardEngine({ db });
  const hot = '0:' + '4'.repeat(64);
  const mall = new D1PresaleStore({ db, hotWalletAddress: hot, open: true, questCardEngine: cards });
  const order = await mall.createOrderIntent(buyer.address, null, now, {
    skuId: 'chest_silver', tgUserId: buyer.address, referrerId: wallet.address,
  });
  await db.prepare("UPDATE presale_orders SET status = 'COMPLETED' WHERE order_id = ?").bind(order.orderId).run();
  const drained = await cards.processPendingPromoJobs({ nowSec: now + 1 });
  assert.equal(drained.completed, 1);
  const referral = await rewards.settleStakeReferral({
    roundId: 1, referrerWallet: wallet.address, refereeWallet: buyer.address, stakeRaw: '200000000000000',
    questCardEngine: cards,
  }, now + 2);
  assert.equal(referral.status, 'CREDITED');
  const airdrop = await rewards.drawRoundAirdrop({
    roundId: 1, participants: [wallet.address], seedHash: 'wallet-only-draw', questCardEngine: cards,
  }, now + 2);
  assert.equal(airdrop.status, 'CREDITED');
  const response = await request('GET', '/api/cards/mine', { browser: cookie(login), at: now + 3 });
  assert.equal(response.status, 200);
  assert.deepEqual([...new Set(response.body.data.cards.map((card) => card.sourceKind))].sort(),
    ['CHEST_REFERRAL', 'ROUND_AIRDROP', 'STAKE_REFERRAL']);
  assert.equal(await db.prepare('SELECT tg_user_id FROM wallet_bindings').first(), null);
});

test('D1 migration matches fresh schema and keeps pending rebind rows for review', async () => {
  const fresh = createSqliteD1(FRESH_SCHEMA);
  const upgraded = createSqliteD1(MIGRATIONS.slice(0, 25));
  const safe = '0:' + '1'.repeat(64);
  const pending = '0:' + '2'.repeat(64);
  await upgraded.prepare('INSERT INTO wallet_bindings(tg_user_id,wallet_address,wallet_key,bound_at,updated_at,pending_wallet_key) VALUES(?,?,?,?,?,?)').bind('123',safe,safe,1,1,null).run();
  await upgraded.prepare('INSERT INTO wallet_bindings(tg_user_id,wallet_address,wallet_key,bound_at,updated_at,pending_wallet_key) VALUES(?,?,?,?,?,?)').bind('456',pending,pending,1,1,safe).run();
  await upgraded.prepare("INSERT INTO user_progression(user_id,updated_at) VALUES('123',1),('456',1),('789',1)").run();
  const { readFileSync } = await import('node:fs');
  for (const migration of MIGRATIONS.slice(25)) {
    upgraded.exec(readFileSync(new URL(migration, new URL('./helpers/test-env.mjs', import.meta.url)), 'utf8'));
  }
  const schemaQuery = "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";
  const entries = (await fresh.prepare(schemaQuery).all()).results;
  assert.deepEqual((await upgraded.prepare(schemaQuery).all()).results, entries);
  for (const {type,name} of entries) {
    if (type === 'index') assert.deepEqual((await upgraded.prepare(`PRAGMA index_xinfo(${name})`).all()).results, (await fresh.prepare(`PRAGMA index_xinfo(${name})`).all()).results, name);
    if (type === 'table') assert.deepEqual((await upgraded.prepare(`PRAGMA table_info(${name})`).all()).results, (await fresh.prepare(`PRAGMA table_info(${name})`).all()).results, name);
  }
  const rows = (await upgraded.prepare("SELECT status FROM wallet_identity_migration_audit WHERE table_name='user_progression' ORDER BY legacy_user_id").all()).results;
  assert.deepEqual(rows.map((r) => r.status), ['MIGRATED','PENDING_REBIND','UNBOUND']);
  assert.ok(await upgraded.prepare('SELECT * FROM user_progression WHERE user_id=?').bind(safe).first());
});

test('newbie quota failure creates neither a claim nor cards', async () => {
  const { request, db } = fixture();
  const wallet = await makeV5R1Wallet();
  const login = await request('POST', '/api/auth/ton-proof/verify', await begin(request, wallet));
  await new D1QuestCardEngine({ db }).setPromoQuotaCap({ channel: 'NEWBIE_FREE', tier: 'T1', capCount: 19 }, now);
  const result = await request('POST', '/api/cards/claim-newbie', { browser: cookie(login) });
  assert.equal(result.body.error.code, 'PROMO_CARD_QUOTA_EXHAUSTED');
  assert.equal(await db.prepare('SELECT user_id FROM quest_card_newbie_claims').first(), null);
  assert.equal(await db.prepare('SELECT card_id FROM quest_cards').first(), null);
  await new D1QuestCardEngine({ db }).setPromoQuotaCap({ channel: 'FREE_CHEST', tier: 'T1', capCount: 0 }, now);
  const chest = await request('POST', '/api/chests/starter', { browser: cookie(login) });
  assert.equal(chest.body.error.code, 'PROMO_CARD_QUOTA_EXHAUSTED');
  assert.equal(await db.prepare('SELECT chest_id FROM user_chests').first(), null);
});

test('credentialed CORS applies to preflight and errors and scheduled cleanup needs no chain', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  for (const method of ['OPTIONS','POST']) {
    const response = await worker.fetch(new Request('https://api.a9.lat/api/auth/logout',{method,headers:{origin}}), {...env, DB:db});
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
    if (method === 'POST') assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  const bad = await worker.fetch(new Request('https://api.a9.lat/api/auth/logout',{method:'POST',headers:{origin:'https://untrusted.invalid'}}), {...env, DB:db});
  assert.equal(bad.status,403);
  assert.equal(bad.headers.get('access-control-allow-origin'),null);
  await db.prepare("INSERT INTO auth_wallet_sessions(token_hash,wallet_address,wallet_key,network,created_at,expires_at,revoked_at,purpose) VALUES('expired','a','a','-3',0,1,null,'cookie')").run();
  await worker.scheduled(null, {...env, DB:db});
  assert.equal(await db.prepare('SELECT * FROM auth_wallet_sessions').first(),null);
});
