import assert from 'node:assert/strict';
import { reviewedBaseline } from '../db/build-baseline.mjs';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { QuestCardEngine, GENESIS_BATCH_1_CAPS, supplyPoolKey } from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1V17RewardEngine } from '../src/v17-rewards.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { normalizeTonAddress, parseTonAddress, formatTonAddress } from '../src/ton-address.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { readTransparency, registerAnchor } from '../src/card-supply-transparency.mjs';
import { exportAnchor } from './helpers/ops/card-supply-anchor.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
import { createApiRouter } from '../src/api.mjs';
import { AuditLog } from '../src/audit-log.mjs';

test('cap revision proposal preserves the genesis digest and is network-specific', async () => {
  const original = await exportAnchor('genesis-commitment');
  const testnet = await exportAnchor('cap-revision-proposal', { network: 'testnet' });
  const mainnet = await exportAnchor('cap-revision-proposal', { network: 'mainnet' });
  const payload = JSON.parse(testnet.payloadJson);
  assert.equal(testnet.status, 'PROPOSAL_ONLY');
  assert.equal(payload.previousGenesisSha256, original.payloadSha256);
  assert.equal(payload.proposedTradableCardCap, 500000);
  assert.equal(payload.pools.T5_TRADABLE, 200);
  assert.notEqual(testnet.payloadSha256, mainnet.payloadSha256);
  assert.deepEqual(await exportAnchor('genesis-commitment'), original);
  await assert.rejects(exportAnchor('cap-revision-proposal', {}));
});
const wallet = '0:' + '11'.repeat(32);

test('memory batch caps isolate bound and tradable T1, and fusion burns 10 without mint debit', async () => {
  const engine = new QuestCardEngine({ teamWalletAddress: wallet });
  const newbie = await engine.claimNewbieCards({ userId: 'newbie', walletAddress: wallet }, 100);
  const direct = await engine.mintCard({ userId: 'trader', walletAddress: wallet, tier: 'T1', tradable: true, sourceKind: 'CHEST' }, 101);
  assert.equal(newbie.count, 20);
  assert.equal(engine.batchMinted.get('T1_NEWBIE_BOUND'), 20);
  assert.equal(engine.batchMinted.get('T1_TRADABLE'), 1);
  await engine.fuseCards({ userId: 'newbie', walletAddress: wallet, cardIds: newbie.cards.slice(0, 10).map(card => card.cardId) }, 102);
  assert.equal(engine.batchMinted.get('T2_TRADABLE') || 0, 0);
  assert.equal([...engine.cards.values()].filter(card => card.status === 'FUSED_BURNED').length, 10);
  assert.equal(direct.tradable, true);
  const view = await readTransparency(engine, 1);
  assert.equal(view.pools.find(pool => pool.poolKey === 'T1_NEWBIE_BOUND').mintedCount, 20);
  assert.equal(view.conservation.totalFusionMintedCards, 1);
  assert.equal(view.conservation.totalBurnedByFusionCards, 10);
  assert.ok(view.currentMerkleRoot);
  assert.equal(JSON.stringify(view).includes(wallet), false);
});

test('memory compare-and-set at the final slot allows only one concurrent direct mint', async () => {
  const engine = new QuestCardEngine();
  engine.batchMinted.set('T1_TRADABLE', GENESIS_BATCH_1_CAPS.pools.T1_TRADABLE - 1);
  const results = await Promise.allSettled([
    engine.mintCard({ userId: 'one', tier: 'T1', tradable: true }, 100),
    engine.mintCard({ userId: 'two', tier: 'T1', tradable: true }, 100),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'BATCH_SUPPLY_CAP_REACHED');
});

test('D1 compare-and-set rejects an exhausted batch and old schemas fail closed', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  await db.prepare("UPDATE quest_card_batch_caps SET max_supply=1,minted_count=0 WHERE pool_key='T1_TRADABLE'").run();
  const results = await Promise.allSettled([
    engine.mintCard({ userId: 'one', tier: 'T1', tradable: true }, 100),
    engine.mintCard({ userId: 'two', tier: 'T1', tradable: true }, 100),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'BATCH_SUPPLY_CAP_REACHED');
  await db.prepare("UPDATE quest_card_batch_caps SET max_supply=300000 WHERE pool_key='T1_TRADABLE'").run();
  const liveView = await readTransparency(engine, 1);
  assert.equal(liveView.pools.find(pool => pool.poolKey === 'T1_TRADABLE').mintedCount, 1);
  assert.equal(liveView.currentMerkleRoot, '0'.repeat(64));
  assert.equal(liveView.conservation.unboundLegacyActiveCards, 1);
  assert.equal(liveView.conservation.unboundLegacyByPool.T1_TRADABLE, 1);
  const exportedWithUnbound = await exportAnchor('supply-snapshot', {
    batchId: 'batch_1',
    roundId: 1,
    snapshotSeq: 1,
    holdings: [],
    pools: liveView.pools,
    unboundLegacyActiveCards: liveView.conservation.unboundLegacyActiveCards,
    unboundLegacyByPool: liveView.conservation.unboundLegacyByPool,
  });
  assert.equal(JSON.parse(exportedWithUnbound.payloadJson).unboundLegacyActiveCards, 1);
  const oldEngine = new D1QuestCardEngine({ db: createSqliteD1(MIGRATIONS.slice(0, 30)) });
  assert.equal((await readTransparency(oldEngine, null)).migrationRequired, true);
  await assert.rejects(oldEngine.mintCard({ userId: 'old', tier: 'T1', tradable: true }), error => error.code === 'MIGRATION_0031_REQUIRED');
});

test('anchor registration verifies payload digest and enforces sequence and transaction uniqueness', async () => {
  const engine = new QuestCardEngine();
  const genesis = await exportAnchor('genesis-commitment');
  const base = {
    anchorKind: 'GENESIS_CAP_COMMITMENT', batchId: 'batch_1', snapshotSeq: 0,
    merkleRoot: '0'.repeat(64), payloadJson: genesis.payloadJson, payloadSha256: genesis.payloadSha256,
    chainTxHash: 'a'.repeat(64), anchorAddress: genesis.destination, anchoredAt: 100,
  };
  const audit = { path: '/api/admin/cards/supply-anchors', actorHint: 'ops-one', operatorId: 'ops-one', jti: 'test-jti', clientIp: null };
  await assert.rejects(registerAnchor(engine, base, audit, 101), { code: 'ONCHAIN_VERIFIER_UNAVAILABLE' });
  engine.supplyAnchorVerifier = async ({ chainTxHash }) => ({ verified: true, txHash: chainTxHash, anchoredUtime: 100 });
  const record = await registerAnchor(engine, base, audit, 101);
  assert.equal(record.chainTxHash, base.chainTxHash);
  await assert.rejects(registerAnchor(engine, base, audit, 101), error => error.code === 'ANCHOR_CONFLICT');
  await assert.rejects(registerAnchor(engine, { ...base, payloadSha256: 'b'.repeat(64), chainTxHash: 'c'.repeat(64) }, audit, 101), error => error.code === 'INVALID_SUPPLY_ANCHOR');

  const dbEngine = new D1QuestCardEngine({ db: createSqliteD1(MIGRATIONS) });
  dbEngine.supplyAnchorVerifier = engine.supplyAnchorVerifier;
  await registerAnchor(dbEngine, base, audit, 101);
  assert.deepEqual(await dbEngine.db.prepare("SELECT operator_id, jti FROM admin_audit_logs WHERE action='admin.cards.supply_anchor'").first(),
    { operator_id: 'ops-one', jti: 'test-jti' });
  const pools = Object.entries(GENESIS_BATCH_1_CAPS.pools).map(([poolKey, maxSupply]) => ({
    poolKey, maxSupply, mintedCount: 0, remainingCount: maxSupply, fusionMintedCount: 0,
    burnedByFusionCount: 0, consumedInRoundCount: 0, activeCirculatingCount: 0,
  }));
  const snapshot = await exportAnchor('supply-snapshot', { batchId: 'batch_1', roundId: 1, snapshotSeq: 1, holdings: [], pools });
  const snapshotBody = {
    anchorKind: 'SUPPLY_SNAPSHOT', batchId: 'batch_1', snapshotSeq: 1,
    merkleRoot: '0'.repeat(64), payloadJson: snapshot.payloadJson, payloadSha256: snapshot.payloadSha256,
    chainTxHash: base.chainTxHash, anchorAddress: snapshot.destination, anchoredAt: 100,
  };
  await assert.rejects(registerAnchor(dbEngine, snapshotBody, audit, 101), error => error.code === 'ANCHOR_CONFLICT');
});

test('public route returns aggregate-only data and admin route audits auth, digest validation, and registration', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  const auditLog = new AuditLog({ db });
  const route = createApiRouter({
    env: { A9_NETWORK: 'mainnet', A9_ADMIN_TOKEN: 'supply-test-token' },
    stateStore: { getProtocolState: () => ({ currentRoundId: 1 }) },
    questCardEngine: engine,
    supplyAnchorVerifier: async ({ chainTxHash }) => ({ verified: true, txHash: chainTxHash, anchoredUtime: 100 }),
    auditLog,
  });
  const publicResult = await route({ method: 'GET', pathname: '/api/cards/supply-transparency' });
  assert.equal(publicResult.status, 200);
  assert.equal(publicResult.body.data.pools.length, 6);
  assert.equal(JSON.stringify(publicResult.body.data).includes(wallet), false);
  assert.equal(publicResult.body.data.currentMerkleRoot, '0'.repeat(64));
  const unauthorized = await route({ method: 'POST', pathname: '/api/admin/cards/supply-anchors', body: {} });
  assert.equal(unauthorized.status, 401);
  const genesis = await exportAnchor('genesis-commitment');
  const body = {
    anchorKind: 'GENESIS_CAP_COMMITMENT', batchId: 'batch_1', snapshotSeq: 0,
    merkleRoot: '0'.repeat(64), payloadJson: genesis.payloadJson, payloadSha256: genesis.payloadSha256,
    chainTxHash: 'd'.repeat(64), anchorAddress: genesis.destination, anchoredAt: 100,
  };
  const headers = { 'x-a9-admin-token': 'supply-test-token' };
  const badDigest = await route({ method: 'POST', pathname: '/api/admin/cards/supply-anchors', headers, body: { ...body, payloadSha256: 'e'.repeat(64) } });
  assert.equal(badDigest.status, 400);
  const saved = await route({ method: 'POST', pathname: '/api/admin/cards/supply-anchors', headers, body });
  assert.equal(saved.status, 200);
  const duplicate = await route({ method: 'POST', pathname: '/api/admin/cards/supply-anchors', headers, body: { ...body, chainTxHash: 'd'.repeat(64) } });
  assert.equal(duplicate.status, 409);
  const rows = await auditLog.listRecent();
  assert.deepEqual(rows.map(row => row.statusCode), [409, 200, 400, 401]);
  assert.ok(!JSON.stringify(rows).includes('supply-test-token'));
  assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM quest_card_supply_anchors').first()).n), 1);
});

test('P1-2: 6-pool isolation keeps non-NEWBIE_FREE bound cards and OFFICIAL_CAP bound T4/T5 out of newbie and tradable caps', async () => {
  assert.equal(supplyPoolKey('T1', true, 'CHEST'), 'T1_TRADABLE');
  assert.equal(supplyPoolKey('T1', false, 'NEWBIE_FREE'), 'T1_NEWBIE_BOUND');
  assert.equal(supplyPoolKey('T1', false, 'FREE_CHEST'), null);
  assert.equal(supplyPoolKey('T2', false, 'FUSION'), null);
  assert.equal(supplyPoolKey('T4', false, 'OFFICIAL_CAP'), null);
  assert.equal(supplyPoolKey('T5', false, 'OFFICIAL_CAP'), null);

  // Verify 0031 SQL backfill also isolates non-NEWBIE_FREE bound cards
  const dbPre31 = createSqliteD1(MIGRATIONS.slice(0, 30));
  const preEngine = new D1QuestCardEngine({ db: dbPre31, teamWalletAddress: wallet });
  await dbPre31.prepare(`INSERT INTO quest_cards (card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw, tradable, fusable, status, source_kind, source_ref, created_at, updated_at)
    VALUES ('qc_pre_nb', NULL, 'u1', ?, 'T1', '100000000000', 0, 1, 'OWNED', 'NEWBIE_FREE', 'nb1', 100, 100),
           ('qc_pre_fc', NULL, 'u1', ?, 'T1', '100000000000', 0, 0, 'OWNED', 'FREE_CHEST', 'fc1', 100, 100),
           ('qc_pre_cap', 1, 'u1', ?, 'T4', '100000000000000', 0, 0, 'OWNED', 'OFFICIAL_CAP', 'cap1', 100, 100),
           ('qc_pre_tr', NULL, 'u1', ?, 'T2', '1000000000000', 1, 1, 'OWNED', 'CHEST', 'ch1', 100, 100)`)
    .bind('0:' + '11'.repeat(32), '0:' + '11'.repeat(32), '0:' + '11'.repeat(32), '0:' + '11'.repeat(32)).run();
  dbPre31.exec(readFileSync(new URL('../migrations/0031_quest_card_batch_supply_and_anchors.sql', import.meta.url), 'utf8'));
  await dbPre31.prepare("UPDATE quest_card_batch_caps SET minted_count=2 WHERE pool_key='T1_NEWBIE_BOUND'").run();
  dbPre31.exec(readFileSync(new URL('../migrations/0032_reconcile_genesis_card_counts.sql', import.meta.url), 'utf8'));
  dbPre31.exec(readFileSync(new URL('../migrations/0038_warmup_reward_ledger.sql', import.meta.url), 'utf8'));
  const postMigView = await readTransparency(preEngine, 1);
  assert.equal(postMigView.pools.find((p) => p.poolKey === 'T1_NEWBIE_BOUND').mintedCount, 1);
  assert.equal(postMigView.pools.find((p) => p.poolKey === 'T1_TRADABLE').mintedCount, 0);
  assert.equal(postMigView.pools.find((p) => p.poolKey === 'T4_TRADABLE').mintedCount, 0);
  assert.equal(postMigView.pools.find((p) => p.poolKey === 'T2_TRADABLE').mintedCount, 1);
  assert.equal(postMigView.otherBound.originalMintedCount, 2);
  assert.equal(postMigView.conservation.otherBoundActiveCirculatingCards, 2);

  // Runtime D1 & Memory engines: bound rewards + Bound T2 fusion + OFFICIAL_CAP T4/T5 do not touch 6 pools
  for (const make of [
    () => new QuestCardEngine({ teamWalletAddress: wallet }),
    () => new D1QuestCardEngine({ db: createSqliteD1(MIGRATIONS), teamWalletAddress: wallet }),
  ]) {
    const eng = make();
    const nb = await eng.claimNewbieCards({ userId: 'u_nb', walletAddress: wallet }, 200);
    await eng.issuePromoCards({
      channel: 'FREE_CHEST',
      sourceRef: 'fc_runtime_1',
      recipientUserId: 'u_nb',
      walletAddress: wallet,
      cards: [{ tier: 'T1', count: 3, tradable: false, fusable: false }],
      roundId: 1,
    }, 201);
    await eng.fuseCards({ userId: 'u_nb', walletAddress: wallet, cardIds: nb.cards.slice(0, 10).map((c) => c.cardId) }, 202);
    await eng.buyOfficialCapCard({
      userId: 'u_nb',
      walletAddress: wallet,
      tier: 'T4',
      paidA9Raw: String(115_000n * 1_000_000_000n),
      txHash: 'f'.repeat(64),
    }, 203);
    const v = await readTransparency(eng, 1);
    assert.equal(v.pools.find((p) => p.poolKey === 'T1_NEWBIE_BOUND').mintedCount, 20);
    assert.equal(v.pools.find((p) => p.poolKey === 'T1_NEWBIE_BOUND').activeCirculatingCount, 10);
    for (const k of ['T1_TRADABLE', 'T2_TRADABLE', 'T3_TRADABLE', 'T4_TRADABLE', 'T5_TRADABLE']) {
      const p = v.pools.find((x) => x.poolKey === k);
      assert.equal(p.mintedCount, 0, `${k} mintedCount must remain 0`);
      assert.equal(p.activeCirculatingCount, 0, `${k} activeCirculatingCount must remain 0`);
    }
    assert.equal(v.otherBound.originalMintedCount, 4); // 3 FREE_CHEST T1 + 1 OFFICIAL_CAP T4
    assert.equal(v.otherBound.fusionMintedCount, 1);   // 1 bound T2
    assert.equal(v.conservation.tradableOriginalMintedCards, 0);
    assert.equal(v.conservation.newbieBoundMintedCards, 20);
    assert.equal(v.conservation.otherBoundActiveCirculatingCards, 5);
    const c = v.conservation;
    assert.equal(c.totalOriginalMintedCards + c.totalFusionMintedCards,
      c.activeCirculatingCards + c.totalBurnedByFusionCards + c.totalConsumedInRoundCards);
  }
});

test('P1-3: round 10 async referral/airdrop/chest/warmup jobs still issue after chain advances to round 11, while round 11 jobs fail closed', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const cards = new D1QuestCardEngine({ db, teamWalletAddress: wallet });
  const rewards = new D1V17RewardEngine({ db });
  const chests = new D1ChestEngine({ db, questCardEngine: cards, openEnabled: true });
  const hotWallet = '0:' + '99'.repeat(32);
  const buyer = '0:' + '22'.repeat(32);
  const referrer = '0:' + '33'.repeat(32);
  const mall = new D1PresaleStore({ db, hotWalletAddress: hotWallet, open: true, questCardEngine: cards });

  // Populate rounds_cache with Round 10 (opened at 1000) and Round 11 (opened at 2000 -> current max round = 11!)
  await db.prepare(`INSERT INTO rounds_cache (round_id, status, target_price_usd_e8, twap_24h_usd_e8, stake_open_at, stake_close_at, settled_at, updated_at)
    VALUES (10, 'SUCCEEDED', '130000', '100000', 1000, 1500, 1900, 1900),
           (11, 'STAKING_OPEN', '130000', '100000', 2000, 2500, 0, 2010)`).run();

  // 1) Chest order completed at t=1400 (during Round 10), processed asynchronously at t=2050 (after Round 11 opened)
  const ord10 = await mall.createOrderIntent(buyer, null, 1300, { skuId: 'chest_silver', tgUserId: buyer, referrerId: referrer });
  await db.prepare("UPDATE presale_orders SET status = 'COMPLETED', updated_at = 1400 WHERE order_id = ?").bind(ord10.orderId).run();
  assert.equal((await cards.processPendingPromoJobs({ nowSec: 2050 })).completed, 1);

  // 2) Round 10 stake referral & round 10 airdrop settled asynchronously after Round 11 opened
  const sr10 = await rewards.settleStakeReferral({
    roundId: 10,
    referrerWallet: referrer,
    refereeWallet: buyer,
    stakeRaw: String(20_000n * 1_000_000_000n),
    questCardEngine: cards,
  }, 2060);
  assert.equal(sr10.status, 'CREDITED');
  const ad10 = await rewards.drawRoundAirdrop({
    roundId: 10,
    participants: [referrer],
    seedHash: 'r10-seed',
    questCardEngine: cards,
  }, 2065);
  assert.equal(ad10.status, 'CREDITED');

  // 3) Round 10 warmup chest opened after Round 11 started
  const wc10 = await chests.ensureWarmupRoundChest({ userId: referrer, roundId: 10, walletAddress: referrer, validInvites: 3 }, 1200);
  const openedWc10 = await chests.openChest({ userId: referrer, chestId: wc10.chest.chestId, walletAddress: referrer, questCardEngine: cards }, 2070);
  assert.equal(openedWc10.chest.status, 'OPENED');

  // 4) Round 11 new stake referral / airdrop / direct mint MUST fail closed with BATCH_SUPPLY_CAP_REACHED
  await assert.rejects(
    rewards.settleStakeReferral({
      roundId: 11,
      referrerWallet: referrer,
      refereeWallet: buyer,
      stakeRaw: String(20_000n * 1_000_000_000n),
      questCardEngine: cards,
    }, 2080),
    (err) => err.code === 'BATCH_SUPPLY_CAP_REACHED',
  );
  await assert.rejects(
    rewards.drawRoundAirdrop({ roundId: 11, participants: [referrer], seedHash: 'r11-seed', questCardEngine: cards }, 2085),
    (err) => err.code === 'BATCH_SUPPLY_CAP_REACHED',
  );
  await assert.rejects(
    cards.mintCard({ userId: referrer, walletAddress: referrer, tier: 'T1', tradable: true, roundId: 11 }, 2090),
    (err) => err.code === 'BATCH_SUPPLY_CAP_REACHED',
  );
});

test('P1-4: registerAnchor enforces live ledger consistency, on-chain multisig tx verification, atomic audit rollback, and independent seq=0 backfill', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  const audit = { path: '/api/admin/cards/supply-anchors', actorHint: 'ops-multisig', clientIp: '127.0.0.1' };

  // Mint 1 wallet-bound tradable T1 and 1 unbound legacy tradable T1
  await engine.mintCard({ userId: 'u_bound', walletAddress: wallet, tier: 'T1', tradable: true, roundId: 1 }, 100);
  await engine.mintCard({ userId: 'u_legacy_no_wallet', walletAddress: null, tier: 'T1', tradable: true, roundId: 1 }, 101);

  const live = await readTransparency(engine, 1);
  assert.ok(/^[a-f0-9]{64}$/.test(live.currentMerkleRoot));
  assert.notEqual(live.currentMerkleRoot, '0'.repeat(64));
  assert.equal(live.conservation.unboundLegacyActiveCards, 1);

  const holdings = [{ walletKey: '0:' + '11'.repeat(32), t1Bound: 0, t1: 1, t2: 0, t3: 0, t4: 0, t5: 0 }];
  const snap1 = await exportAnchor('supply-snapshot', {
    batchId: 'batch_1',
    roundId: 1,
    snapshotSeq: 1,
    holdings,
    pools: live.pools,
    unboundLegacyActiveCards: live.conservation.unboundLegacyActiveCards,
    unboundLegacyByPool: live.conservation.unboundLegacyByPool,
  });

  // 1) Ledger mismatch check: mint another card AFTER exporting snapshot -> registerAnchor rejects 409 ANCHOR_LEDGER_MISMATCH
  const extraDb = createSqliteD1(MIGRATIONS);
  const extraEngine = new D1QuestCardEngine({ db: extraDb });
  await extraEngine.mintCard({ userId: 'u_bound', walletAddress: wallet, tier: 'T1', tradable: true, roundId: 1 }, 100);
  await assert.rejects(
    registerAnchor(extraEngine, {
      anchorKind: 'SUPPLY_SNAPSHOT',
      batchId: 'batch_1',
      snapshotSeq: 1,
      merkleRoot: JSON.parse(snap1.payloadJson).merkleRoot,
      payloadJson: snap1.payloadJson,
      payloadSha256: snap1.payloadSha256,
      chainTxHash: '1'.repeat(64),
      anchorAddress: snap1.destination,
      anchoredAt: 105,
    }, audit, 110),
    (err) => err.code === 'ANCHOR_LEDGER_MISMATCH' && err.status === 409,
  );

  // 2) TonCenterClient.verifySupplyAnchorTx verifies sender, finality, non-aborted status, and exact comment
  const txHashSnap1 = '2'.repeat(64);
  let mockTxRow = null;
  const tc = new TonCenterClient({
    apiBase: 'https://toncenter.com/api/v2',
    v3ApiBase: 'https://toncenter.com/api/v3',
    minIntervalMs: 0,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ transactions: mockTxRow ? [mockTxRow] : [] }),
    }),
  });
  tc._verifiedPaymentHead = async () => 45;
  const verifier = (args) => tc.verifySupplyAnchorTx(args);
  const snapBody = {
    anchorKind: 'SUPPLY_SNAPSHOT',
    batchId: 'batch_1',
    snapshotSeq: 1,
    merkleRoot: JSON.parse(snap1.payloadJson).merkleRoot,
    payloadJson: snap1.payloadJson,
    payloadSha256: snap1.payloadSha256,
    chainTxHash: txHashSnap1,
    anchorAddress: snap1.destination,
    anchoredAt: 105,
  };

  // Not found -> 400 INVALID_SUPPLY_ANCHOR
  await assert.rejects(
    registerAnchor(engine, snapBody, audit, 110, { anchorVerifier: verifier, requireOnchainVerification: true }),
    (err) => err.code === 'INVALID_SUPPLY_ANCHOR',
  );

  // Unfinalized (mc_block_seqno = 0) -> 409 ANCHOR_TX_PENDING
  mockTxRow = {
    hash: txHashSnap1, now: 105,
    account: snap1.destination,
    mc_block_seqno: 0,
    description: { aborted: false, compute_ph: { success: true }, action: { success: true } },
    out_msgs: [{ bounced: false, source: snap1.destination, destination: snap1.destination, value: '10000000', message_content: { decoded: { comment: snap1.comment } } }],
  };
  await assert.rejects(
    registerAnchor(engine, snapBody, audit, 110, { anchorVerifier: verifier, requireOnchainVerification: true }),
    (err) => err.code === 'ANCHOR_TX_PENDING' && err.status === 409,
  );

  // Wrong comment -> 400 INVALID_SUPPLY_ANCHOR
  mockTxRow = { ...mockTxRow, mc_block_seqno: 42, out_msgs: [{ bounced: false, source: snap1.destination, destination: snap1.destination, value: '10000000', message_content: { decoded: { comment: 'A9_CARD_V1:wrong' } } }] };
  await assert.rejects(
    registerAnchor(engine, snapBody, audit, 110, { anchorVerifier: verifier, requireOnchainVerification: true }),
    (err) => err.code === 'INVALID_SUPPLY_ANCHOR' && err.status === 400,
  );

  // Valid finalized multisig tx -> succeeds at snapshotSeq = 1 and atomically inserts admin_audit_logs
  mockTxRow = { ...mockTxRow, mc_block_seqno: 42, out_msgs: [{ bounced: false, source: snap1.destination, destination: snap1.destination, value: '10000000', message_content: { decoded: { comment: snap1.comment } } }] };
  const savedSnap1 = await registerAnchor(engine, snapBody, audit, 110, { anchorVerifier: verifier, requireOnchainVerification: true });
  assert.equal(savedSnap1.snapshotSeq, 1);

  // 3) Backfilling genesis commitment (snapshotSeq = 0) AFTER snapshotSeq = 1 succeeds without sequence deadlock!
  const genesis = await exportAnchor('genesis-commitment');
  const txHashGen = '3'.repeat(64);
  mockTxRow = {
    hash: txHashGen, now: 95,
    account: genesis.destination,
    mc_block_seqno: 40,
    description: { aborted: false, compute_ph: { success: true }, action: { success: true } },
    out_msgs: [{ bounced: false, source: genesis.destination, destination: genesis.destination, value: 10000000, message_content: { decoded: { comment: genesis.comment } } }],
  };
  const genesisBody = {
    anchorKind: 'GENESIS_CAP_COMMITMENT',
    batchId: 'batch_1',
    snapshotSeq: 0,
    merkleRoot: '0'.repeat(64),
    payloadJson: genesis.payloadJson,
    payloadSha256: genesis.payloadSha256,
    chainTxHash: txHashGen,
    anchorAddress: genesis.destination,
    anchoredAt: 95,
  };
  const execution = mockTxRow;
  const [message] = execution.out_msgs;
  const raw = normalizeTonAddress(genesis.destination);
  const testOnly = formatTonAddress(0, parseTonAddress(raw).hash, {testOnly:true});
  const textBody = text => serializeBoc(cellFromBits('0'.repeat(32) +
    [...new TextEncoder().encode(text)].map(n=>n.toString(2).padStart(8,'0')).join('')));
  const invalid = [
    { hash: '8'.repeat(64) }, { account: wallet }, { now: 94 }, { now: 96 }, { now: null },
    { out_msgs: [], in_msg: { ...message, bounced: false } }, // receipt or proposal
    { out_msgs: [], in_msg: { ...message, source: wallet } },
    { out_msgs: [message, message] },
    { description: { ...execution.description, compute_ph: { success: false } } },
    ...[{ skipped_actions: 1 }, { result_code: 1 }, { valid: false }, { no_funds: true }].map(action =>
      ({ description: { ...execution.description, action: { success: true, ...action } } })),
    { description: { aborted: true, action: { success: true } } },
    { description: { aborted: false, action: { success: false } } },
    ...[{ source: wallet }, { source: undefined }, { destination: wallet }, { destination: null },
      { value: '9999999' }, { value: 10000001 }, { value: null }, { value: '1e7' }, { bounced: true }, { bounced: null },
      { destination:testOnly }, { source:testOnly }, { destination:' '+raw }, { source:raw.slice(0,-1) },
      { body:await textBody(genesis.comment+' ') }, { body:await textBody('x'+genesis.comment) },
      { msg_type: 'ext_out_msg' }, { destination: genesis.destination.toLowerCase() },
      { comment: 'conflict' }, { body: 'invalid' }, { opcode: 1 },
      ...[' ' + genesis.comment, genesis.comment + '\n', 'A9_CARD_V1:wrong'].map(comment => ({
        message_content: { decoded: { comment } },
      }))].map(patch => ({ out_msgs: [{ ...message, ...patch }] })),
  ];
  for (const patch of invalid) {
    mockTxRow = { ...execution, ...patch };
    await assert.rejects(registerAnchor(engine, genesisBody, audit, 112, { anchorVerifier: verifier }),
      { code: 'INVALID_SUPPLY_ANCHOR' });
  }
  for (const patch of [{ mc_block_seqno: 0 }, { mc_block_seqno: 46 }, { finality: 'pending' }, { emulated: true }]) {
    mockTxRow = { ...execution, ...patch };
    await assert.rejects(registerAnchor(engine, genesisBody, audit, 112, { anchorVerifier: verifier }),
      { code: 'ANCHOR_TX_PENDING' });
  }
  assert.equal((await readTransparency(engine, null)).anchors.length, 1);
  mockTxRow = execution;
  for (const patch of [{ batchId:'batch_2' }, { roundId:1 }, { anchorAddress:wallet }, { snapshotSeq:1 }]) {
    await assert.rejects(registerAnchor(engine, { ...genesisBody, ...patch }, audit, 112, { anchorVerifier: verifier }),
      { code: 'INVALID_SUPPLY_ANCHOR' });
  }
  tc.testnet = true;
  await assert.rejects(registerAnchor(engine, genesisBody, audit, 112, { anchorVerifier: verifier }),
    { code: 'INVALID_SUPPLY_ANCHOR' });
  tc.testnet = false;
  mockTxRow = { ...execution, account:raw, out_msgs:[{...message, source:raw.toUpperCase(),
    destination:raw, message_content:{body:await textBody(genesis.comment)} }] };
  const savedGen = await registerAnchor(engine, genesisBody, audit, 112, { anchorVerifier: verifier });
  assert.equal(savedGen.snapshotSeq, 0);

  // Second genesis commitment (snapshotSeq = 0) still conflicts 409
  const txHashGen2 = '4'.repeat(64);
  mockTxRow = { ...mockTxRow, hash: txHashGen2, now: 96 };
  await assert.rejects(
    registerAnchor(engine, {
      anchorKind: 'GENESIS_CAP_COMMITMENT',
      batchId: 'batch_1',
      snapshotSeq: 0,
      merkleRoot: '0'.repeat(64),
      payloadJson: genesis.payloadJson,
      payloadSha256: genesis.payloadSha256,
      chainTxHash: txHashGen2,
      anchorAddress: genesis.destination,
      anchoredAt: 96,
    }, audit, 113, { anchorVerifier: verifier, requireOnchainVerification: true }),
    (err) => err.code === 'ANCHOR_CONFLICT' && err.status === 409,
  );

  const auditRows = await db.prepare("SELECT action, detail_json FROM admin_audit_logs WHERE action = 'admin.cards.supply_anchor' ORDER BY id ASC").all();
  assert.equal(auditRows.results.length, 2);

  // 4) Missing admin_audit_logs table rolls back the anchor insert atomically (503 AUDIT_UNAVAILABLE)
  mockTxRow = { ...mockTxRow, hash: txHashGen, now: 95 };
  const dbNoAudit = createSqliteD1(MIGRATIONS);
  dbNoAudit.exec('DROP TABLE admin_audit_logs');
  const noAuditEngine = new D1QuestCardEngine({ db: dbNoAudit });
  await assert.rejects(
    registerAnchor(noAuditEngine, {
      anchorKind: 'GENESIS_CAP_COMMITMENT',
      batchId: 'batch_1',
      snapshotSeq: 0,
      merkleRoot: '0'.repeat(64),
      payloadJson: genesis.payloadJson,
      payloadSha256: genesis.payloadSha256,
      chainTxHash: txHashGen,
      anchorAddress: genesis.destination,
      anchoredAt: 95,
    }, audit, 115, { anchorVerifier: verifier, requireOnchainVerification: true }),
    (err) => err.code === 'AUDIT_UNAVAILABLE' && err.status === 503,
  );
  assert.equal(Number((await dbNoAudit.prepare('SELECT COUNT(*) AS n FROM quest_card_supply_anchors').first()).n), 0);
});

test('concurrent genesis registration commits exactly one row and one successful audit on the production baseline', async () => {
  const db = createSqliteD1();
  db.exec(reviewedBaseline());
  const engine = new D1QuestCardEngine({ db });
  const g = await exportAnchor('genesis-commitment');
  const body = { ...JSON.parse(g.payloadJson), payloadJson:g.payloadJson, payloadSha256:g.payloadSha256,
    chainTxHash:'c'.repeat(64), anchorAddress:g.destination, anchoredAt:100 };
  const audit = { operatorId:'test', jti:'test', actorHint:'test' };
  const gate = Promise.withResolvers();
  let count = 0;
  const anchorVerifier = async ({ chainTxHash }) => {
    if (++count === 2) gate.resolve();
    await gate.promise;
    return { verified:true, txHash:chainTxHash, anchoredUtime:100 };
  };
  const results = await Promise.allSettled([1,2].map(() => registerAnchor(engine, body, audit, 101, { anchorVerifier })));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'ANCHOR_CONFLICT');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_card_supply_anchors').first()).n,1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM admin_audit_logs WHERE action='admin.cards.supply_anchor' AND status_code=200").first()).n,1);
});
