import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
import { createApiRouter } from '../src/api.mjs';
import { issueAdminSession } from '../src/admin-session.mjs';
import { buildOperatorOverview, defaultOperatorSettings, formatOperatorOverview } from '../src/operator-overview.mjs';

const HOT = '0:' + '1'.repeat(64);
const USER = '0:' + '2'.repeat(64);

test('operator overview summarizes today, obligations, heartbeat, backup, exceptions and audit without inventing missing chain data', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = 1800000000;
  await db.prepare(`INSERT INTO presale_orders
    (order_id, wallet_address, wallet_key, ton_nano, a9_amount_raw, memo, status, inbound_tx_hash, created_at, updated_at)
    VALUES ('o1', ?, ?, '1000000000', '100000000000', 'buy:o1', 'PAYOUT_PENDING', 'in1', ?, ?)`)
    .bind(USER, USER, nowSec - 10, nowSec - 5).run();
  await db.prepare(`INSERT INTO presale_inbound_txs
    (tx_hash, order_id, sender, value_nano, memo, decision, created_at)
    VALUES ('in1', 'o1', ?, '1000000000', 'buy:o1', 'CONFIRM', ?)`)
    .bind(USER, nowSec - 9).run();
  await db.prepare(`INSERT INTO presale_payouts
    (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, created_at, updated_at)
    VALUES ('a9:o1', 'o1', 'in1', 'A9', ?, '100000000000', 'q1', 'PENDING', ?, ?)`)
    .bind(USER, nowSec - 8, nowSec - 8).run();
  await db.prepare(`INSERT INTO runner_heartbeats (runner_id, role, network, last_seen_at, meta_json)
    VALUES ('r1', 'payout_daemon', 'testnet', ?, '{"executeLive":true,"status":"ok"}')`)
    .bind(nowSec - 5).run();
  await db.prepare(`INSERT INTO quest_card_chest_jobs (order_id, completed_at, next_attempt_at, status, last_error)
    VALUES ('o1', ?, ?, 'DEAD_LETTER', 'CHEST_JOB_ERROR')`).bind(nowSec - 4, nowSec - 4).run();
  await db.prepare(`INSERT INTO admin_audit_logs (action, path, method, status_code, created_at)
    VALUES ('admin.test', '/api/admin/overview', 'GET', 200, ?)`).bind(nowSec - 2).run();
  const overview = await buildOperatorOverview({
    db, settings: defaultOperatorSettings({ A9_NETWORK: 'testnet' }), nowSec,
    chainState: null, backup: { lastBackupAtMs: (nowSec - 3600) * 1000 },
  });
  assert.equal(overview.today.ordersCreated, 1);
  assert.equal(overview.today.grossReceivedNano, '1000000000');
  assert.equal(overview.inventory.status, 'UNKNOWN');
  assert.equal(overview.obligations.pendingOrderA9Raw, '100000000000');
  assert.equal(overview.heartbeat.status, 'OK');
  assert.equal(overview.backup.status, 'OK');
  assert.equal(overview.exceptions.chestJobDeadLetters, 1);
  assert.ok(overview.exceptions.items.some(e => e.code === 'DEAD_LETTER'));
  assert.equal(overview.audit[0].action, 'admin.test');
  assert.equal(overview.risk.pauseNewRisk, true);
  assert.ok(overview.risk.pauseReasons.includes('INVENTORY_UNKNOWN'));
  assert.ok(overview.risk.pauseReasons.includes('CARD_JOB_DEAD_LETTER'));
  assert.match(formatOperatorOverview(overview), /\[库存\/待履约\]/);
  assert.equal(overview.wallets.hotWalletA9Raw, null);
});

test('protected admin overview route requires an admin session and returns the overview', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = 1800000000;
  const route = createApiRouter({
    env: { A9_NETWORK: 'testnet' },
    identityStore: { db },
    questCardEngine: { db },
    stateStore: { getProtocolState: () => ({ currentRoundId: 1, status: 1 }) },
  });
  const denied = await route({ method: 'GET', pathname: '/api/admin/overview', headers: {}, nowSec });
  assert.equal(denied.status, 401);
  const session = await issueAdminSession(db, { operatorId: 'ops-reader', scope: 'admin:read', nowSec: nowSec - 1 });
  const res = await route({
    method: 'GET', pathname: '/api/admin/overview',
    headers: { 'x-a9-admin-session': session.token }, nowSec,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.schema, 'a9-operator-overview/1');
  assert.equal(res.body.data.network, 'testnet');
  for (const key of ['today', 'inventory', 'obligations', 'wallets', 'chain', 'heartbeat', 'backup', 'exceptions', 'audit', 'risk']) {
    assert.ok(Object.hasOwn(res.body.data, key), `missing ${key}`);
  }
  const audit = await db.prepare("SELECT COUNT(*) n FROM admin_audit_logs WHERE path = '/api/admin/overview'").first();
  assert.ok(Number(audit.n) >= 1, 'admin overview reads are audited');
});

test('admin overview validates runner source and never subtracts its reserved inventory twice', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = 1800000000;
  const env = { A9_NETWORK: 'testnet', A9_PRESALE_HOT_WALLET_ADDRESS: HOT, A9_JETTON_MASTER_ADDRESS: USER };
  const route = createApiRouter({ env, identityStore: { db }, questCardEngine: { db },
    stateStore: { getProtocolState: () => ({ currentRoundId: 1, syncedAt: nowSec * 1000 }) } });
  const session = await issueAdminSession(db, { operatorId: 'ops-reader', scope: 'admin:read', nowSec: nowSec - 1 });
  await db.prepare(`INSERT INTO presale_orders
    (order_id, wallet_address, wallet_key, ton_nano, a9_amount_raw, memo, status, inbound_tx_hash, created_at, updated_at)
    VALUES ('o1', ?, ?, '1000000000', '1000000000000000', 'buy:o1', 'PAYOUT_PENDING', 'in1', ?, ?)`)
    .bind(USER, USER, nowSec - 10, nowSec - 5).run();
  async function getOverview(patch = {}) {
    const presale = {
      ok: true, network: 'testnet', walletAddress: HOT, jettonMaster: USER, fetchedAt: nowSec,
      a9Raw: '5000000000000000', reservedA9Raw: '2000000000000000', a9AvailableRaw: '3000000000000000',
      gramNano: '1234567890', reservedGramNano: '0', gramAvailableNano: '1234567890', ...patch,
    };
    const meta = { executeLive: true, status: 'ok', inventory: { presale } };
    await db.prepare(`INSERT OR REPLACE INTO runner_heartbeats(runner_id, role, network, last_seen_at, meta_json)
      VALUES ('r1','payout_daemon','testnet',?,?)`).bind(nowSec, JSON.stringify(meta)).run();
    const res = await route({ method: 'GET', pathname: '/api/admin/overview', headers: { 'x-a9-admin-session': session.token }, nowSec });
    assert.equal(res.status, 200);
    return res.body.data;
  }
  const good = await getOverview();
  assert.equal(good.inventory.availableA9Raw, '3000000000000000');
  assert.equal(good.wallets.runnerReservedA9Raw, '2000000000000000');
  assert.equal(good.wallets.roleBalancesGram.presaleHotWallet, '1.23456789');
  assert.equal(good.chain.protocolState.currentRoundId, 1);
  for (const patch of [{ ok: false }, { network: 'mainnet' }, { walletAddress: USER }, { jettonMaster: HOT },
    { fetchedAt: nowSec - 121 }, { fetchedAt: nowSec + 1 }, { a9AvailableRaw: '4000000000000000' }]) {
    const blocked = await getOverview(patch);
    assert.equal(blocked.inventory.status, 'UNKNOWN');
    assert.equal(blocked.wallets.roleBalancesGram, null);
    assert.equal(blocked.risk.pauseNewRisk, true);
  }
});

test('daily order counts and completed revenue use independent cutoffs and exact integer amounts',async()=>{
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = 1800000000, since = nowSec - 86400;
  const insert = db.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES (?, ?, ?, '9007199254740993','1', ?, ?, ?, ?)`);
  for (const [id,status,start,end] of [
    ['a','COMPLETED',since-99,since], ['b','COMPLETED',since,nowSec],
    ['old','COMPLETED',since-8,since-1], ['recent','CANCELLED',since,since],
    ['past','EXPIRED',since-5,nowSec], ['named','__proto__',since,since],
  ]) await insert.bind(id,USER,USER,'memo:'+id,status,start,end).run();
  const report=await buildOperatorOverview({db,nowSec});
  assert.equal(report.today.ordersCreated,3);
  assert.deepEqual(report.today.ordersByStatus,{CANCELLED:1,COMPLETED:1,['__proto__']:1});
  assert.equal(report.today.completedOrders,2);
  assert.equal(report.today.completedRevenueNano,'18014398509481986');
  assert.equal(report.today.unquotedCompletedOrders,2);
  assert.equal(report.obligations.ordersByStatus.COMPLETED,3);
  await db.prepare("UPDATE presale_orders SET created_at='bad' WHERE order_id='past'").run();
  const invalid=await buildOperatorOverview({db,nowSec});
  assert.equal(invalid.today.ordersCreated,null);
  assert.equal(invalid.risk.pauseNewRisk,true);
  assert.ok(invalid.errors.includes('INVALID_ORDER_FIELDS'));
  assert.deepEqual(invalid.today.ordersByStatus,{});
  assert.equal(invalid.today.unquotedCompletedOrders,null);
  assert.deepEqual(invalid.obligations.ordersByStatus,report.obligations.ordersByStatus);
  await db.prepare("UPDATE presale_orders SET created_at=? WHERE order_id='past'").bind(since-5).run();
  await db.prepare('ALTER TABLE presale_orders RENAME COLUMN bonus_rolled TO legacy_bonus').run();
  const legacy=await buildOperatorOverview({db,nowSec,reconcileReport:{summary:{obligations:report.obligations}}});
  assert.deepEqual(legacy.today,report.today);
});

test('an unavailable order rollup cannot silently publish zero unquoted completions', async () => {
  const db = createSqliteD1(MIGRATIONS);
  for (const failure of [null, new Error('database busy'), new Error('no such column: amount')]) {
    const unavailable={prepare(sql){
      if (sql.includes('WITH totals')) throw failure;
      return db.prepare(sql);
    }};
    const report=await buildOperatorOverview({db:unavailable});
    assert.equal(report.today.ordersCreated,null);
    assert.equal(report.today.unquotedCompletedOrders,null);
    assert.ok(report.errors.includes('QUERY_FAILED: presale_orders'));
    assert.ok(report.risk.pauseNewRisk);
  }
});
