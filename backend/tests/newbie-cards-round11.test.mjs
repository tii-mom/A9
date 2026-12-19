// A9 Protocol — D-12: 新人 20 张 T1 资格与冲关轮次解耦（第 1/10/11/12 轮及后续均可领取）。
// 真实 SQLite/D1 适配器（node:sqlite）验证 CAS/事务/回滚，另含 API 路由层与透明度/对账断言。
// 不变量：每人 20 张；全局 1,000,000 张（=50,000 人）；不重复发；并发不超发；历史领取记录不改写。
import test from 'node:test';
import assert from 'node:assert/strict';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import {
  QuestCardEngine,
  NEWBIE_FREE_CARD_COUNT,
  NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR,
  GENESIS_BATCH_1_CAPS,
} from '../src/quest-card-engine.mjs';
import { readTransparency } from '../src/card-supply-transparency.mjs';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import {
  createSqliteD1, MIGRATIONS, makeV5R1Wallet, proveWalletSession,
  TEST_APP_ORIGIN, TEST_BOT_TOKEN,
} from './helpers/test-env.mjs';

const NEWBIE_POOL_KEY = 'T1_NEWBIE_BOUND';
const NEWBIE_CAP = 1_000_000;
const POOL_KEYS = Object.keys(GENESIS_BATCH_1_CAPS.pools);
const WALLET = (n) => `0:${String(n).padStart(2, '0').repeat(32)}`;
const EMPTY_STATE_STORE = {
  getProtocolState: () => ({ currentRoundId: 11 }),
  listRounds: () => [],
  getRound: () => null,
  getTiming: () => ({}),
};

async function seedRounds(db, ...roundIds) {
  for (const r of roundIds) {
    await db.prepare(`INSERT OR IGNORE INTO rounds_cache
      (round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at, settled_at, updated_at)
      VALUES (?, 'STAKING_OPEN', '130000', '100000', ?, ?, 0, ?)`)
      .bind(r, 1000 + r * 10, 1600 + r * 10, 1900 + r * 10).run();
  }
}

async function setNewbieMinted(db, minted) {
  await db.prepare("UPDATE quest_card_batch_caps SET minted_count = ? WHERE batch_id = 'batch_1' AND pool_key = ?")
    .bind(minted, NEWBIE_POOL_KEY).run();
  await db.prepare("UPDATE quest_card_promo_quotas SET minted_count = ? WHERE channel = 'NEWBIE_FREE' AND tier = 'T1'")
    .bind(minted).run();
}

async function readCounts(db) {
  const batch = await db.prepare("SELECT max_supply, minted_count, start_round, end_round FROM quest_card_batch_caps WHERE batch_id = 'batch_1' AND pool_key = ?").bind(NEWBIE_POOL_KEY).first();
  const promo = await db.prepare("SELECT cap_count, reserved_count, minted_count FROM quest_card_promo_quotas WHERE channel = 'NEWBIE_FREE' AND tier = 'T1'").first();
  const cards = await db.prepare("SELECT COUNT(*) AS n FROM quest_cards WHERE source_kind = 'NEWBIE_FREE'").first();
  const claims = await db.prepare('SELECT COUNT(*) AS n FROM quest_card_newbie_claims').first();
  const events = await db.prepare("SELECT event_type, COUNT(*) AS n FROM quest_card_events WHERE event_type IN ('NEWBIE_CLAIM','PROMO_QUOTA_DEBIT') GROUP BY event_type ORDER BY event_type").all();
  return { batch, promo, cards: Number(cards.n), claims: Number(claims.n), events: events.results };
}

async function readRawNewbiePool(db) {
  return db.prepare(`SELECT max_supply, minted_count,
      COALESCE((SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
        WHERE r.batch_id = c.batch_id AND r.pool_key = c.pool_key AND r.status = 'RESERVED'), 0) AS reserved_count
    FROM quest_card_batch_caps c WHERE c.batch_id = 'batch_1' AND c.pool_key = ?`).bind(NEWBIE_POOL_KEY).first();
}

test('D-12 store：rounds_cache 第 1/10/11/12 轮只要新人配额剩余均可领 20 张；重复请求不发第 21 张', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  const order = [[1, 11], [10, 12], [11, 13], [12, 14]];
  let seq = 0;
  for (const [round, walletNo] of order) {
    await seedRounds(db, round);
    seq += 1;
    const uid = `u_round_${round}`;
    const res = await engine.claimNewbieCards({ userId: uid, walletAddress: WALLET(walletNo) }, 3000 + round);
    assert.equal(res.claimed, true, `round ${round} should be claimable`);
    assert.equal(res.alreadyClaimed, false);
    assert.equal(res.count, NEWBIE_FREE_CARD_COUNT);
    assert.equal(res.cards.length, NEWBIE_FREE_CARD_COUNT);
    assert.ok(res.cards.every((c) => c.tier === 'T1' && c.tradable === false && c.fusable === true
      && c.sourceKind === 'NEWBIE_FREE' && c.ownerUserId === uid && c.status === 'OWNED'));
    assert.equal(res.newbieQuota.mintedCount, seq * NEWBIE_FREE_CARD_COUNT);
    assert.equal(res.newbieQuota.remainingCount, NEWBIE_CAP - seq * NEWBIE_FREE_CARD_COUNT);
    assert.equal(res.newbieQuota.claimable, true);
  }

  // 已领取用户的重复请求（即使 rounds_cache 已推进到 12）：幂等返回原 20 张，不重复扣配额、不发第 21 张。
  const again = await engine.claimNewbieCards({ userId: 'u_round_11', walletAddress: WALLET(13) }, 9000);
  assert.equal(again.claimed, false);
  assert.equal(again.alreadyClaimed, true);
  assert.equal(again.count, NEWBIE_FREE_CARD_COUNT);
  assert.equal(again.cards.length, NEWBIE_FREE_CARD_COUNT);

  const counts = await readCounts(db);
  assert.equal(counts.batch.minted_count, 80);
  assert.equal(counts.promo.minted_count, 80);
  assert.equal(counts.promo.reserved_count, 0);
  assert.equal(counts.batch.max_supply, NEWBIE_CAP);
  assert.equal(counts.promo.cap_count, NEWBIE_CAP);
  assert.equal(counts.cards, 80);
  assert.equal(counts.claims, 4);
  // 每人恰好 20 张，没有用户拿到第 21 张。
  const perUser = await db.prepare("SELECT owner_user_id AS uid, COUNT(*) AS n FROM quest_cards WHERE source_kind = 'NEWBIE_FREE' GROUP BY owner_user_id").all();
  assert.equal(perUser.results.length, 4);
  assert.ok(perUser.results.every((row) => Number(row.n) === NEWBIE_FREE_CARD_COUNT));
  // 审计事件：4 笔领取 = 4 条 NEWBIE_CLAIM + 4 条 PROMO_QUOTA_DEBIT，detail 与 20 张一致。
  const byType = Object.fromEntries(counts.events.map((row) => [row.event_type, Number(row.n)]));
  assert.deepEqual(byType, { NEWBIE_CLAIM: 4, PROMO_QUOTA_DEBIT: 4 });
  const claimEvents = await db.prepare("SELECT detail_json FROM quest_card_events WHERE event_type = 'NEWBIE_CLAIM'").all();
  assert.ok(claimEvents.results.every((row) => JSON.parse(row.detail_json).count === 20));
});

test('D-12 store：兼容修复前的历史领取记录——不重置已扣配额、不重复领；第 11 轮新用户仍可领', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  await seedRounds(db, 10, 11);

  // 修复前（仅 rounds 1–10 可领时）已存在的历史领取：claim 行 + 20 张卡 + 已扣 20 张配额。
  const legacyUid = 'legacy_claimed_before_fix';
  const legacyWallet = WALLET(50);
  await db.prepare('INSERT INTO quest_card_newbie_claims (user_id, wallet_key, card_count, claimed_at) VALUES (?, ?, ?, ?)')
    .bind(legacyUid, legacyWallet, NEWBIE_FREE_CARD_COUNT, 1000).run();
  for (let i = 0; i < NEWBIE_FREE_CARD_COUNT; i += 1) {
    await db.prepare(`INSERT INTO quest_cards (
        card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw,
        tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at
      ) VALUES (?, NULL, ?, ?, 'T1', '100000000000', 0, 1, 'NEWBIE_FREE', ?, 'OWNED', NULL, 900, 900)`)
      .bind(`qc_legacy_${i + 1}`, legacyUid, legacyWallet, `newbie:${legacyUid}:${i + 1}`).run();
  }
  await setNewbieMinted(db, 20);

  // 历史用户再次领取：幂等返回原卡，不再发卡、不重复扣配额。
  const repeat = await engine.claimNewbieCards({ userId: legacyUid, walletAddress: legacyWallet }, 5000);
  assert.equal(repeat.claimed, false);
  assert.equal(repeat.alreadyClaimed, true);
  assert.equal(repeat.count, 20);
  assert.equal(repeat.newbieQuota.mintedCount, 20);
  assert.equal(repeat.newbieQuota.remainingCount, NEWBIE_CAP - 20);

  // 第 11 轮新用户领取：从历史已扣 20 继续累加（不重置配额）。
  const fresh = await engine.claimNewbieCards({ userId: 'fresh_at_round11', walletAddress: WALLET(51) }, 5001);
  assert.equal(fresh.claimed, true);
  assert.equal(fresh.count, 20);
  assert.equal(fresh.newbieQuota.mintedCount, 40);
  assert.equal(fresh.newbieQuota.remainingCount, NEWBIE_CAP - 40);

  const counts = await readCounts(db);
  assert.equal(counts.batch.minted_count, 40);
  assert.equal(counts.promo.minted_count, 40);
  assert.equal(counts.cards, 40);
  assert.equal(counts.claims, 2);
  assert.equal((await db.prepare('SELECT card_count, claimed_at FROM quest_card_newbie_claims WHERE user_id = ?').bind(legacyUid).first()).claimed_at, 1000);
  // 历史用户仍是 20 张，新用户也是 20 张。
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM quest_cards WHERE owner_user_id = ? AND source_kind = 'NEWBIE_FREE'").bind(legacyUid).first()).n), 20);
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM quest_cards WHERE owner_user_id = 'fresh_at_round11' AND source_kind = 'NEWBIE_FREE'").first()).n), 20);
});

test('D-12 store：全局 1,000,000 张边界——999,980 时最后一笔 20 张成功，随后精确拒绝且零副作用', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  await seedRounds(db, 11);
  await setNewbieMinted(db, NEWBIE_CAP - NEWBIE_FREE_CARD_COUNT);

  const last = await engine.claimNewbieCards({ userId: 'last_valid_claim', walletAddress: WALLET(60) }, 5000);
  assert.equal(last.claimed, true);
  assert.equal(last.count, 20);
  assert.equal(last.newbieQuota.mintedCount, NEWBIE_CAP);
  assert.equal(last.newbieQuota.remainingCount, 0);
  assert.equal(last.newbieQuota.claimable, false);
  assert.equal(last.newbieQuota.exhausted, true);

  const before = await readCounts(db);
  assert.equal(before.batch.minted_count, NEWBIE_CAP);
  assert.equal(before.promo.minted_count, NEWBIE_CAP);
  assert.equal(before.cards, 20);
  assert.equal(before.claims, 1);

  await assert.rejects(
    engine.claimNewbieCards({ userId: 'claim_over_cap', walletAddress: WALLET(61) }, 5001),
    (err) => {
      assert.equal(err.code, NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR.code);
      assert.equal(err.code, 'NEWBIE_CARD_QUOTA_EXHAUSTED');
      assert.equal(err.status, 409);
      assert.match(err.message, /1,000,000/);
      return true;
    },
  );
  const after = await readCounts(db);
  assert.deepEqual(after, before, 'failed claim must roll back every counter, card, claim and event');
  assert.equal(await db.prepare("SELECT user_id FROM quest_card_newbie_claims WHERE user_id = 'claim_over_cap'").first(), null);
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM quest_cards WHERE owner_user_id = 'claim_over_cap'").first()).n), 0);
  assert.ok(after.batch.minted_count <= after.batch.max_supply);
  assert.ok(after.batch.minted_count <= NEWBIE_CAP);
});

test('D-12 store：剩余额度不足 20 张（999,990）或预留占满时整笔拒绝，不部分发放；释放预留后可领', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  await seedRounds(db, 11);

  // 剩 10 张 < 20：整笔拒绝，不领 10 张、不突破上限。
  await setNewbieMinted(db, NEWBIE_CAP - 10);
  await assert.rejects(
    engine.claimNewbieCards({ userId: 'partial_should_fail', walletAddress: WALLET(70) }, 5000),
    (err) => err.code === 'NEWBIE_CARD_QUOTA_EXHAUSTED' && err.status === 409,
  );
  let counts = await readCounts(db);
  assert.equal(counts.batch.minted_count, NEWBIE_CAP - 10);
  assert.equal(counts.promo.minted_count, NEWBIE_CAP - 10);
  assert.equal(counts.cards, 0);
  assert.equal(counts.claims, 0);

  // 预留占用同样计入库存：minted 999,980 + RESERVED 20 = 1,000,000，可领 0 张。
  await setNewbieMinted(db, NEWBIE_CAP - 20);
  await db.prepare(`INSERT INTO quest_card_supply_reservations
      (batch_id, pool_key, owner_type, owner_ref, batch_round_id, initial_count, reserved_count, status, created_at, updated_at)
      VALUES ('batch_1', ?, 'WARMUP', 'd12:reservation', 11, 20, 20, 'RESERVED', 6000, 6000)`)
    .bind(NEWBIE_POOL_KEY).run();
  const reservation = await readRawNewbiePool(db);
  assert.equal(Number(reservation.reserved_count), 20);
  await assert.rejects(
    engine.claimNewbieCards({ userId: 'reserved_should_fail', walletAddress: WALLET(71) }, 5001),
    (err) => err.code === 'NEWBIE_CARD_QUOTA_EXHAUSTED' && err.status === 409,
  );
  assert.equal((await readCounts(db)).batch.minted_count, NEWBIE_CAP - 20);
  assert.equal((await engine.getNewbieQuota()).remainingCount, 0);

  // 释放预留后刚好剩 20 张：可正常领取，正好用尽 1,000,000 张上限。
  await db.prepare("UPDATE quest_card_supply_reservations SET reserved_count = 0, status = 'RELEASED', updated_at = 6001 WHERE owner_ref = 'd12:reservation'").run();
  assert.equal((await engine.getNewbieQuota()).remainingCount, 20);
  const ok = await engine.claimNewbieCards({ userId: 'after_release', walletAddress: WALLET(72) }, 5002);
  assert.equal(ok.claimed, true);
  assert.equal(ok.newbieQuota.remainingCount, 0);
  assert.equal(ok.newbieQuota.exhausted, true);
  counts = await readCounts(db);
  assert.equal(counts.batch.minted_count, NEWBIE_CAP);
  assert.equal(counts.promo.minted_count, NEWBIE_CAP);
  assert.equal(counts.cards, 20);
  assert.equal(counts.claims, 1);
});

test('D-12 store：Promise.all 并发抢最后 100 张——恰 5 人成功，总领取=1,000,000 且计数/供应一致', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  await seedRounds(db, 11);
  const initialMinted = NEWBIE_CAP - 100;
  await setNewbieMinted(db, initialMinted);

  const racers = 20;
  const results = await Promise.all(Array.from({ length: racers }, (_, i) =>
    engine.claimNewbieCards({ userId: `racer_${i}`, walletAddress: WALLET(100 + i) }, 7000 + i).then(
      (res) => ({ ok: true, res }),
      (err) => ({ ok: false, code: err.code, status: err.status }),
    )));
  const winners = results.filter((x) => x.ok);
  const losers = results.filter((x) => !x.ok);
  assert.equal(winners.length, 5, 'only 100 cards / 20 per claim => exactly 5 winners');
  assert.equal(losers.length, 15);
  assert.ok(winners.every((x) => x.res.claimed === true && x.res.count === 20));
  assert.ok(losers.every((x) => x.code === 'NEWBIE_CARD_QUOTA_EXHAUSTED' && x.status === 409));

  const counts = await readCounts(db);
  assert.equal(counts.batch.minted_count, NEWBIE_CAP);
  assert.equal(counts.promo.minted_count, NEWBIE_CAP);
  assert.equal(counts.cards, 100);
  assert.equal(counts.claims, 5);
  assert.equal(initialMinted + counts.cards, NEWBIE_CAP, 'total claimed cards must equal the cap, never exceed it');
  assert.ok(counts.batch.minted_count <= counts.batch.max_supply);
  assert.ok(counts.batch.minted_count <= NEWBIE_CAP);
  assert.equal(counts.promo.minted_count, counts.batch.minted_count, 'promo quota and supply cap must stay reconciled');
  const byType = Object.fromEntries(counts.events.map((row) => [row.event_type, Number(row.n)]));
  assert.deepEqual(byType, { NEWBIE_CLAIM: 5, PROMO_QUOTA_DEBIT: 5 });
  // 失败者没有任何 claim 记录或卡片。
  for (const { code } of losers) assert.ok(code === 'NEWBIE_CARD_QUOTA_EXHAUSTED');
  assert.equal(Number((await db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM quest_card_newbie_claims').first()).n), 5);
  assert.equal(Number((await db.prepare('SELECT COUNT(DISTINCT owner_user_id) AS n FROM quest_cards').first()).n), 5);
  const quota = await engine.getNewbieQuota();
  assert.equal(quota.remainingCount, 0);
  assert.equal(quota.exhausted, true);
});

test('D-12 store：同一用户并发重复点领取——只发 1 笔 20 张，其余幂等返回 alreadyClaimed', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  await seedRounds(db, 11);
  const uid = 'concurrent_same_user';
  const wallet = WALLET(150);
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    engine.claimNewbieCards({ userId: uid, walletAddress: wallet }, 8000 + i).then(
      (res) => ({ ok: true, res }),
      (err) => ({ ok: false, code: err.code }),
    )));
  assert.ok(results.every((x) => x.ok), `duplicate clicks must not surface raw errors: ${JSON.stringify(results.filter((x) => !x.ok))}`);
  const newly = results.filter((x) => x.res.claimed === true);
  const idempotent = results.filter((x) => x.res.claimed === false && x.res.alreadyClaimed === true);
  assert.equal(newly.length, 1);
  assert.equal(idempotent.length, 5);
  assert.ok(results.every((x) => x.res.count === 20));
  const counts = await readCounts(db);
  assert.equal(counts.batch.minted_count, 20);
  assert.equal(counts.promo.minted_count, 20);
  assert.equal(counts.cards, 20);
  assert.equal(counts.claims, 1);
  assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM quest_cards WHERE owner_user_id = ?').bind(uid).first()).n), 20);
});

test('D-12 store：第 11 轮领取后透明度/对账/审计字段一致（6 池、1,000,000 上限、无越界）', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  await seedRounds(db, 10, 11);
  const claim = await engine.claimNewbieCards({ userId: 'trans_u1', walletAddress: WALLET(200) }, 9000);
  assert.equal(claim.claimed, true);
  await engine.claimNewbieCards({ userId: 'trans_u2', walletAddress: WALLET(201) }, 9001);

  const view = await readTransparency(engine, 11);
  assert.equal(view.migrationRequired, false);
  assert.equal(view.pools.length, 6);
  assert.deepEqual(view.pools.map((p) => p.poolKey).sort(), [...POOL_KEYS].sort());
  const newbiePool = view.pools.find((p) => p.poolKey === NEWBIE_POOL_KEY);
  assert.equal(newbiePool.maxSupply, NEWBIE_CAP);
  assert.equal(newbiePool.mintedCount, 40);
  assert.equal(newbiePool.activeCirculatingCount, 40);
  assert.equal(newbiePool.remainingCount, NEWBIE_CAP - 40);
  assert.equal(newbiePool.reservedCount, 0);
  assert.equal(newbiePool.availableCount, NEWBIE_CAP - 40);
  assert.equal(newbiePool.fusionMintedCount, 0);
  assert.equal(newbiePool.burnedByFusionCount, 0);
  assert.equal(newbiePool.consumedInRoundCount, 0);
  // 其他 5 个池完全不受新人领取影响。
  for (const pool of view.pools.filter((p) => p.poolKey !== NEWBIE_POOL_KEY)) {
    assert.equal(pool.mintedCount, 0, `${pool.poolKey} mintedCount must stay 0`);
    assert.equal(pool.activeCirculatingCount, 0, `${pool.poolKey} activeCirculatingCount must stay 0`);
  }
  const c = view.conservation;
  assert.equal(c.newbieBoundMaxSupplyCards, NEWBIE_CAP);
  assert.equal(c.newbieBoundMintedCards, 40);
  assert.equal(c.newbieBoundRemainingCards, NEWBIE_CAP - 40);
  assert.equal(c.newbieBoundActiveCirculatingCards, 40);
  assert.equal(c.newbieBoundBurnedByFusionCards, 0);
  assert.equal(c.newbieBoundConsumedInRoundCards, 0);
  assert.equal(c.totalOriginalMintedCards, 40);
  assert.equal(c.totalFusionMintedCards, 0);
  assert.equal(c.activeCirculatingCards, 40);
  assert.equal(c.totalOriginalMintedCards + c.totalFusionMintedCards,
    c.activeCirculatingCards + c.totalBurnedByFusionCards + c.totalConsumedInRoundCards);
  assert.equal(c.tradableOriginalMintedCards, 0);
  assert.match(view.currentMerkleRoot, /^[0-9a-f]{64}$/);
  assert.match(view.liveSnapshotDigest, /^[0-9a-f]{64}$/);
  assert.equal(view.batch.endRound, GENESIS_BATCH_1_CAPS.endRound, 'anchored genesis batch metadata remains unchanged');

  // 缓存二次读取走同一份聚合结果（透明度可重复读且稳定）。
  const cached = await readTransparency(engine, 11);
  assert.equal(cached.pools.find((p) => p.poolKey === NEWBIE_POOL_KEY).mintedCount, 40);
  assert.equal(cached.liveSnapshotDigest, view.liveSnapshotDigest);
  const state = await db.prepare("SELECT ledger_seq, cached_seq FROM quest_card_transparency_state WHERE batch_id = 'batch_1'").first();
  assert.ok(Number(state.ledger_seq) > 0);
  assert.equal(Number(state.cached_seq), Number(state.ledger_seq));

  // 批次上限 / 渠道配额 / 卡片 / 领取记录 / 事件五方对账一致。
  const counts = await readCounts(db);
  assert.equal(counts.batch.minted_count, 40);
  assert.equal(counts.promo.minted_count, 40);
  assert.equal(counts.cards, 40);
  assert.equal(counts.claims, 2);
  const claimRows = await db.prepare('SELECT user_id, card_count FROM quest_card_newbie_claims ORDER BY user_id').all();
  assert.deepEqual(claimRows.results.map((r) => [r.user_id, r.card_count]), [['trans_u1', 20], ['trans_u2', 20]]);
  const events = await db.prepare("SELECT event_type, actor_user_id, detail_json FROM quest_card_events WHERE event_type IN ('NEWBIE_CLAIM','PROMO_QUOTA_DEBIT')").all();
  assert.equal(events.results.length, 4);
  const debits = events.results.filter((e) => e.event_type === 'PROMO_QUOTA_DEBIT');
  assert.ok(debits.every((e) => JSON.parse(e.detail_json).channel === 'NEWBIE_FREE' && JSON.parse(e.detail_json).count === 20));
  // 已领取用户 /api/cards/mine 读到的 newbieQuota 与透明度一致。
  const mine = await engine.listUserCards('trans_u1', {}, 9010);
  assert.equal(mine.newbieClaimed, true);
  assert.equal(mine.cards.length, 20);
  assert.equal(mine.newbieQuota.mintedCount, 40);
  assert.equal(mine.newbieQuota.remainingCount, NEWBIE_CAP - 40);
  assert.equal(mine.newbieQuota.claimable, true);
});

test('D-12 路由层：第 11 轮 POST /api/cards/claim-newbie 成功，GET /api/cards/mine 返回 newbieQuota；耗尽返回精确错误码', async () => {
  const db = createSqliteD1(MIGRATIONS);
  await seedRounds(db, 10, 11);
  const engine = new D1QuestCardEngine({ db });
  const identityStore = new D1IdentityStore({ db });
  const router = createApiRouter({
    env: {
      A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_BOT_TOKEN: TEST_BOT_TOKEN,
      A9_PILOT_MODE: 'public',
    },
    stateStore: EMPTY_STATE_STORE,
    questCardEngine: engine,
    identityStore,
  });

  const wallet = await makeV5R1Wallet();
  const headers = await proveWalletSession(router, wallet, { nowSec: 5000 });
  const claimed = await router({ method: 'POST', pathname: '/api/cards/claim-newbie', headers, body: {}, nowSec: 5010 });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal(claimed.body.ok, true);
  assert.equal(claimed.body.data.claimed, true);
  assert.equal(claimed.body.data.alreadyClaimed, false);
  assert.equal(claimed.body.data.count, 20);
  assert.equal(claimed.body.data.newbieQuota.perUserCount, 20);
  assert.equal(claimed.body.data.newbieQuota.mintedCount, 20);
  assert.equal(claimed.body.data.newbieQuota.remainingCount, NEWBIE_CAP - 20);

  const mine = await router({ method: 'GET', pathname: '/api/cards/mine', headers, nowSec: 5011 });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.data.newbieClaimed, true);
  assert.equal(mine.body.data.cards.length, 20);
  assert.equal(mine.body.data.newbieQuota.capCount, NEWBIE_CAP);
  assert.equal(mine.body.data.newbieQuota.remainingCount, NEWBIE_CAP - 20);
  assert.equal(mine.body.data.newbieQuota.claimable, true);
  assert.equal(mine.body.data.newbieQuota.exhausted, false);

  // 重复请求：200 + alreadyClaimed=true，不新增卡片/额度。
  const repeat = await router({ method: 'POST', pathname: '/api/cards/claim-newbie', headers, body: {}, nowSec: 5012 });
  assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
  assert.equal(repeat.body.data.claimed, false);
  assert.equal(repeat.body.data.alreadyClaimed, true);
  assert.equal(repeat.body.data.count, 20);

  // 公开透明度路由在第 11 轮也读到同一份新人池计数（不因轮次窗口回退）。
  const transparency = await router({ method: 'GET', pathname: '/api/cards/supply-transparency', nowSec: 5013 });
  assert.equal(transparency.status, 200, JSON.stringify(transparency.body));
  assert.equal(transparency.body.data.conservation.newbieBoundMintedCards, 20);
  assert.equal(transparency.body.data.pools.find((p) => p.poolKey === NEWBIE_POOL_KEY).mintedCount, 20);

  // 全局名额耗尽：新用户 POST 返回 409 NEWBIE_CARD_QUOTA_EXHAUSTED（准确错误码 + 可展示 message）。
  await setNewbieMinted(db, NEWBIE_CAP);
  const wallet2 = await makeV5R1Wallet();
  const headers2 = await proveWalletSession(router, wallet2, { nowSec: 5014 });
  const exhausted = await router({ method: 'POST', pathname: '/api/cards/claim-newbie', headers: headers2, body: {}, nowSec: 5015 });
  assert.equal(exhausted.status, 409, JSON.stringify(exhausted.body));
  assert.equal(exhausted.body.ok, false);
  assert.equal(exhausted.body.error.code, 'NEWBIE_CARD_QUOTA_EXHAUSTED');
  assert.match(exhausted.body.error.message, /1,000,000/);
  assert.equal(await db.prepare('SELECT user_id FROM quest_card_newbie_claims WHERE user_id = ?').bind(wallet2.address).first(), null);
  assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM quest_cards WHERE owner_user_id = ?').bind(wallet2.address).first()).n), 0);
  const mine2 = await router({ method: 'GET', pathname: '/api/cards/mine', headers: headers2, nowSec: 5016 });
  assert.equal(mine2.status, 200, JSON.stringify(mine2.body));
  assert.equal(mine2.body.data.cards.length, 0);
  assert.equal(mine2.body.data.newbieClaimed, false);
  assert.equal(mine2.body.data.newbieQuota.exhausted, true);
  assert.equal(mine2.body.data.newbieQuota.claimable, false);
  assert.equal(mine2.body.data.newbieQuota.remainingCount, 0);
});

test('D-12 内存引擎对齐：newbieQuota / listUserCards 字段与错误码与 D1 实现一致', async () => {
  const engine = new QuestCardEngine();
  const first = await engine.claimNewbieCards({ userId: 'mem_1', walletAddress: WALLET(240) }, 1000);
  assert.equal(first.claimed, true);
  assert.equal(first.count, 20);
  assert.equal(first.newbieQuota.mintedCount, 20);
  assert.equal(first.newbieQuota.remainingCount, NEWBIE_CAP - 20);
  assert.equal(first.newbieQuota.claimable, true);
  const mine = await engine.listUserCards('mem_1', {}, 1001);
  assert.equal(mine.newbieClaimed, true);
  assert.equal(mine.newbieQuota.perUserCount, 20);
  assert.equal(mine.newbieQuota.remainingCount, NEWBIE_CAP - 20);

  // 渠道配额不足：沿用 PROMO_CARD_QUOTA_EXHAUSTED（与 D1 钱包会话既有测试一致）。
  await engine.setPromoQuotaCap({ channel: 'NEWBIE_FREE', tier: 'T1', capCount: 19 }, 1002);
  await assert.rejects(engine.claimNewbieCards({ userId: 'mem_2', walletAddress: WALLET(241) }, 1003),
    (err) => err.code === 'PROMO_CARD_QUOTA_EXHAUSTED');
  // 供应池上限耗尽：NEWBIE_CARD_QUOTA_EXHAUSTED。
  engine.batchMinted.set('T1_NEWBIE_BOUND', NEWBIE_CAP);
  await engine.setPromoQuotaCap({ channel: 'NEWBIE_FREE', tier: 'T1', capCount: NEWBIE_CAP }, 1004);
  await assert.rejects(engine.claimNewbieCards({ userId: 'mem_3', walletAddress: WALLET(242) }, 1005),
    (err) => err.code === 'NEWBIE_CARD_QUOTA_EXHAUSTED' && err.status === 409);
  assert.equal(Number(engine.cards.size), 20, 'no card may be issued after quota exhaustion');
  assert.equal(engine.newbieClaims.size, 1);
});
