import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { createPayoutDaemon } from '../src/payout-daemon.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { createSqliteD1, FRESH_SCHEMA, TEST_APP_ORIGIN, makeV5R1Wallet, proveWalletSession } from './helpers/test-env.mjs';

const HOT = '0:' + '11'.repeat(32), MASTER = '0:' + '22'.repeat(32);
const NOW = 10000;
const healthy = (ts, overrides={}) => ({ role: 'payout_daemon', network: 'testnet', lastSeenAt: ts,
  meta: { status: 'ok', executeLive: true, inventory: { presale: {
    ok: true, fetchedAt: ts, network: 'testnet', walletAddress: HOT, jettonMaster: MASTER,
    a9Raw: '9000000000000000', a9AvailableRaw: '9000000000000000', gramAvailableNano: '2000000000', ...overrides,
  } } } });

function probe(db) {
  const d = createPayoutDaemon({ db, env: { A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://unit.invalid',
    A9_SQLITE_PATH: ':memory:', A9_CHECK_HOT_WALLET_INVENTORY: '1', A9_RUNNER_ID: 'fixture',
    A9_PRESALE_HOT_WALLET_ADDRESS: HOT, A9_JETTON_MASTER_ADDRESS: MASTER },
    tonCenter: { fetchAccountBalanceNano: async () => 9000000000000000n,
      fetchUserJettonWallet: async () => ({ balanceAvailable: true, a9BalanceRaw: '90000000000000000' }) },
    logger: { log() {}, error() {} } });
  // Isolate the monitor from payouts and wallet actions. This is not a chain test.
  d.presaleRunner.tick = async () => ({ errors: [] });
  return d;
}

test('open payout and active-order reserves must be exact nonnegative integer strings', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const d = probe(db);
  await db.prepare(`INSERT INTO presale_payouts(payout_id,kind,recipient,amount,query_id,status,attempts,created_at,updated_at)
    VALUES('fixture','REFUND',?,'100','1','NEEDS_REVIEW',0,1,1)`).bind(HOT).run();
  await db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at,expires_at)
    VALUES('order',?,'100','9007199254740993','fixture','PENDING_PAYMENT',1,1,?)`).bind(HOT,NOW+100).run();
  await db.prepare(`INSERT INTO presale_order_reservations(order_id,base_a9_raw,reserved_bonus_raw,bonus_status,created_at,updated_at)
    VALUES('order','9007199254740993','0','RESERVED',1,1)`).run();
  const checkBad = async () => {
    const out = await d.runOnce(NOW);
    assert.equal(out.inventory.presale.ok, false);
    assert.equal(out.inventory.presale.reason, 'HOT_WALLET_INVENTORY_INVALID_LEDGER_AMOUNT');
    assert.equal(out.inventory.presale.a9AvailableRaw, undefined);
    assert.equal(JSON.parse((await db.prepare('SELECT meta_json FROM runner_heartbeats').first()).meta_json).status, 'degraded');
  };
  for (const [kind, value] of [['REFUND','12x'], ['A9','1.1'], ['A9','-2']]) {
    await db.prepare("UPDATE presale_payouts SET kind=?, amount=?").bind(kind, value).run();
    await checkBad();
  }
  await db.prepare("UPDATE presale_payouts SET kind='REFUND',amount='100'").run();
  await db.prepare("UPDATE presale_orders SET a9_amount_raw=''").run();
  await checkBad();
  await db.prepare("UPDATE presale_orders SET a9_amount_raw='9007199254740993'").run();
  for (const [status, field] of [['SETTLED','settled_bonus_raw'], ['RESERVED','reserved_bonus_raw']]) {
    await db.prepare('UPDATE presale_order_reservations SET bonus_status=?, '+field+"='-1'").bind(status).run();
    await checkBad();
    await db.prepare('UPDATE presale_order_reservations SET '+field+"='0'").run();
  }
  const recovered = (await d.runOnce(NOW+1)).inventory.presale;
  assert.equal(recovered.ok, true);
  assert.equal(recovered.reservedA9Raw, '9007199254740993');
  // D-03 round 3: reservedGramNano is now the TOTAL required GRAM reserve:
  // pending refund principal 100 + refund gas 30,000,000 + safety buffer
  // 100,000,000 (no pending delivery in this fixture).
  assert.equal(recovered.reservedGramNano, '130000100');
  assert.equal(recovered.reserve.refundPrincipalNano, '100');
  assert.equal(recovered.reserve.refundGasReserveNano, '30000000');
  assert.equal(recovered.reserve.safetyBufferNano, '100000000');
  assert.equal(recovered.reserve.fulfillmentGasReserveNano, '0');
  assert.equal(recovered.refundReserveOk, true);
  assert.equal((await db.prepare('SELECT status FROM presale_payouts').first()).status,'NEEDS_REVIEW');
  assert.equal((await db.prepare('SELECT status FROM presale_orders').first()).status,'PENDING_PAYMENT');
});

test('new order admission stops on unknown inventory; existing intent replays and later fresh stock reopens it', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('external network disabled in fixture'); });
  const db = createSqliteD1(FRESH_SCHEMA);
  let rows = [healthy(NOW-5)];
  const router = createApiRouter({ env: { A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet',
    A9_PILOT_MODE: 'public', A9_PRESALE_OPEN: '1', A9_REQUIRE_RUNNER_HEARTBEAT: '1' },
    stateStore: { getRound: () => null, getTiming: () => ({}), getProtocolState: () => ({ currentRoundId: 1 }) },
    identityStore: new D1IdentityStore({ db }), runnerHeartbeatReader: async () => rows,
    presaleEngine: new D1PresaleStore({ db, hotWalletAddress: HOT, open: true, requireInventorySnapshot: true }) });
  const session = await proveWalletSession(router, await makeV5R1Wallet(), { nowSec: NOW });
  const order = k => router({ method: 'POST', pathname: '/api/presale/intent',
    headers: { ...session, 'x-idempotency-key': k }, body: { skuId: 'chest_bronze' }, nowSec: NOW+5 });
  const first = await order('existing-intent');
  assert.equal(first.status, 200);
  const bad = healthy(NOW, { ok: false, reason: 'HOT_WALLET_INVENTORY_INVALID_LEDGER_AMOUNT' });
  bad.meta.status = 'degraded';
  const absent = healthy(NOW); delete absent.meta.inventory;
  const malformed = healthy(NOW, { a9AvailableRaw: 'unknown' });
  const grossOnly = healthy(NOW);
  delete grossOnly.meta.inventory.presale.gramAvailableNano;
  for (const evidence of [[bad,healthy(NOW-1)], [healthy(NOW),bad], [bad,healthy(NOW)],
    [absent], [malformed], [grossOnly], [healthy(NOW, { ok: undefined })]]) {
    rows = evidence;
    const response = await order('new-intent-key');
    assert.equal(response.status, 503);
    assert.equal(response.body.error.code, 'INVENTORY_SNAPSHOT_UNAVAILABLE');
    assert.doesNotMatch(response.body.error.message, /LEDGER_AMOUNT/);
  }
  rows = [bad];
  const replay = await order('existing-intent');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.orderId, first.body.data.orderId);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM presale_orders').first()).n, 1);
  rows = [bad, healthy(NOW + 1)];
  // Fresh evidence alone cannot cover two 1.10 GRAM holds and the 0.20 buffer/floor.
  const low = await order('new-intent-key');
  assert.equal(low.status, 503);
  assert.equal(low.body.error.code, 'HOT_WALLET_LOW_INVENTORY');
  rows = [bad, healthy(NOW + 2, { gramAvailableNano: '2400000000' })];
  const later = await order('new-intent-key');
  assert.equal(later.status, 200);
  assert.notEqual(later.body.data.orderId, first.body.data.orderId);
});
