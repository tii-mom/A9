import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  MemoryPresaleRepo,
  PresaleEngine,
  validateInventorySnapshot,
  DEFAULT_REFUND_RESERVE_BUFFER_NANO,
  DEFAULT_MIN_GRAM_FLOOR_NANO,
  JETTON_TRANSFER_GAS_NANO,
  DELIVERY_GAS_FEE_NANO,
} from '../src/presale-hotwallet.mjs';
import { WalletSessions } from '../src/wallet-sessions.mjs';
import { summarizeCardLiability } from '../src/card-liability.mjs';

const HOT_WALLET = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
const USER_WALLET = 'EQD__________________________________________0vo';
const NOW = 1_800_000_000;

test('F-02: validateInventorySnapshot parses optional gramAvailableNano and rejects invalid values', () => {
  const snap = validateInventorySnapshot(
    {
      presale: {
        fetchedAt: NOW,
        a9Raw: '1000000000000000',
        gramAvailableNano: '100000000',
      },
    },
    { nowSec: NOW, maxStaleSec: 120 },
  );
  assert.equal(snap.presale.gramAvailableNano, 100_000_000n);

  assert.throws(
    () =>
      validateInventorySnapshot(
        { presale: { fetchedAt: NOW, a9Raw: '1000000000', gramAvailableNano: '-5' } },
        { nowSec: NOW, maxStaleSec: 120 },
      ),
    /invalid gramAvailableNano/,
  );
});

test('F-02: MemoryPresaleRepo rejects concurrent 500.06 GRAM legendary chest orders when GRAM reserve is insufficient (0.1 GRAM repro)', async () => {
  const repo = new MemoryPresaleRepo();
  const baseOrder = (id, memo) => ({
    orderId: id,
    walletAddress: USER_WALLET,
    walletKey: '0:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    tgUserId: null,
    referrerId: null,
    skuId: 'chest_legendary',
    openMode: 'INSTANT',
    tonNano: 500_000_000_000n,
    a9AmountRaw: 1_000_000_000_000n,
    memo,
    status: 'PENDING_PAYMENT',
    expiresAt: NOW + 1800,
    createdAt: NOW,
    updatedAt: NOW,
    checkoutQuoteJson: JSON.stringify({
      version: 1,
      skuId: 'chest_legendary',
      payTo: HOT_WALLET,
      payTonNano: '500060000000',
    }),
  });
  const baseResv = (id) => ({
    orderId: id,
    skuId: 'chest_legendary',
    reservedBonusRaw: 0n,
    bonusStatus: 'NONE',
    referralStatus: 'NONE',
  });

  // 0.1 GRAM available -> first order MUST be rejected
  const lowRes = await repo.createOrderAtomic(baseOrder('ord_low', 'memo_low'), baseResv('ord_low'), {
    capA9Raw: 100_000_000_000_000n,
    userQuotaNano: null,
    nowSec: NOW,
    inventorySnapshot: {
      presale: { a9Raw: 100_000_000_000_000n, gramAvailableNano: 100_000_000n },
    },
  });
  assert.equal(lowRes.ok, false);
  assert.equal(lowRes.code, 'HOT_WALLET_LOW_INVENTORY');

  // Exactly enough for 1 legendary chest + gas + refund buffer + floor, NOT 2 concurrent orders
  const oneNeed =
    500_060_000_000n +
    BigInt(JETTON_TRANSFER_GAS_NANO) +
    DEFAULT_REFUND_RESERVE_BUFFER_NANO +
    DEFAULT_MIN_GRAM_FLOOR_NANO;
  const snapOne = {
    presale: { a9Raw: 100_000_000_000_000n, gramAvailableNano: oneNeed },
  };
  const r1 = await repo.createOrderAtomic(baseOrder('ord_1', 'memo_1'), baseResv('ord_1'), {
    capA9Raw: 100_000_000_000_000n,
    userQuotaNano: null,
    nowSec: NOW,
    inventorySnapshot: snapOne,
  });
  assert.equal(r1.ok, true);

  const r2 = await repo.createOrderAtomic(baseOrder('ord_2', 'memo_2'), baseResv('ord_2'), {
    capA9Raw: 100_000_000_000_000n,
    userQuotaNano: null,
    nowSec: NOW,
    inventorySnapshot: snapOne,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'HOT_WALLET_LOW_INVENTORY');
  assert.ok(DELIVERY_GAS_FEE_NANO > 0n);
});

test('F-03: card liability summary stays explicitly excluded from unified GRAM refund reserve', () => {
  const report = summarizeCardLiability({
    network: 'mainnet',
    observedAt: NOW,
    listings: [],
    paidIntents: [],
    stakeIntents: [],
    chestJobs: [],
    promoJobs: [],
    reservations: [],
  });
  assert.equal(report.reserveIncluded, false);
  assert.equal(report.reservePolicy, 'NOT_IN_UNIFIED_GRAM_RESERVE');
});

test('F-04: PresaleEngine.ingestInbound preserves tx.to as toAddress and migration 0047 adds column', async () => {
  const repo = new MemoryPresaleRepo();
  const engine = new PresaleEngine({
    repo,
    hotWalletAddress: HOT_WALLET,
    capA9Raw: 100_000_000_000_000n,
    open: true,
  });
  const res = await engine.ingestInbound(
    {
      txHash: 'ab'.repeat(32),
      from: USER_WALLET,
      to: HOT_WALLET,
      valueNano: '1050000000',
      memo: 'no-such-order',
      utime: NOW,
      finality: 'finalized',
    },
    NOW,
  );
  assert.equal(res.applied, true);
  const stored = await repo.getInbound('ab'.repeat(32));
  assert.equal(stored.toAddress, HOT_WALLET);

  // Verify SQLite migration 0047 applies cleanly on table without to_address
  const sql = readFileSync(new URL('../migrations/0047_presale_inbound_to_address.sql', import.meta.url), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE presale_inbound_txs (tx_hash TEXT PRIMARY KEY, value_nano TEXT NOT NULL, decision TEXT NOT NULL, created_at INTEGER NOT NULL);`);
  db.exec(sql);
  const cols = db.prepare('PRAGMA table_info(presale_inbound_txs)').all().map((c) => c.name);
  assert.ok(cols.includes('to_address'));
});

test('F-09: WalletSessions binds tg_user_id per session token and migration 0048 adds column', async () => {
  const sessions = new WalletSessions(null);
  const c1 = await sessions.issue('a'.repeat(64), 'app.a9.lat', '-239', NOW);
  const ch1 = await sessions.challenge(c1.payload, 'a'.repeat(64), 'app.a9.lat', '-239', NOW);
  const l1 = await sessions.login(ch1, USER_WALLET, NOW, null, { purpose: 'bearer', tgUserId: '123456789' });
  assert.equal(l1.telegramBound, true);
  assert.equal(l1.telegramUserId, '123456789');

  // Same wallet, separate bearer session WITHOUT Telegram initData -> must NOT inherit telegramBound
  const c2 = await sessions.issue('b'.repeat(64), 'app.a9.lat', '-239', NOW);
  const ch2 = await sessions.challenge(c2.payload, 'b'.repeat(64), 'app.a9.lat', '-239', NOW);
  const l2 = await sessions.login(ch2, USER_WALLET, NOW, null, { purpose: 'bearer', tgUserId: null });
  assert.equal(l2.telegramBound, false);
  assert.equal(l2.telegramUserId, null);

  const g1 = await sessions.get(l1.sessionToken, '-239', NOW, { purpose: 'bearer' });
  const g2 = await sessions.get(l2.sessionToken, '-239', NOW, { purpose: 'bearer' });
  assert.equal(g1.telegramUserId, '123456789');
  assert.equal(g2.telegramUserId, null);

  // Verify SQLite migration 0048 applies cleanly
  const sql = readFileSync(new URL('../migrations/0048_auth_session_tg_user_id.sql', import.meta.url), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE auth_wallet_sessions (token_hash TEXT PRIMARY KEY NOT NULL, wallet_address TEXT NOT NULL, wallet_key TEXT NOT NULL, network TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, purpose TEXT NOT NULL DEFAULT 'cookie');`);
  db.exec(sql);
  const cols = db.prepare('PRAGMA table_info(auth_wallet_sessions)').all().map((c) => c.name);
  assert.ok(cols.includes('tg_user_id'));
});
