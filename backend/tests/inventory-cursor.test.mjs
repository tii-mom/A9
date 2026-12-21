import test from 'node:test';
import assert from 'node:assert/strict';
import { createPayoutDaemon, evaluateDaemonReadiness, getInventoryCursor, saveInventoryCursor, INVENTORY_SCAN_BATCH } from '../src/payout-daemon.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = '0:' + '1'.repeat(64);
const MASTER = '0:' + '2'.repeat(64);
const JETTON = '0:' + '3'.repeat(64);
const env = {
  A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://testnet.toncenter.invalid',
  A9_PRESALE_HOT_WALLET_ADDRESS: HOT, A9_JETTON_MASTER_ADDRESS: MASTER,
  A9_CHECK_HOT_WALLET_INVENTORY: '1', A9_REQUIRE_RUNNER_HEARTBEAT: '1',
  A9_SQLITE_PATH: '/tmp/a9-inventory-cursor-test.sqlite',
};

async function seedPayouts(db, count) {
  for (let i = 0; i < count; i += 1) {
    const id = String(i + 1).padStart(4, '0');
    await db.prepare(`INSERT INTO presale_payouts
      (payout_id,order_id,kind,recipient,amount,query_id,status,attempts,tx_hash,created_at,updated_at)
      VALUES(?,NULL,'A9',?,?,'1','CONFIRMED',0,?,?,?)`)
      .bind(`a9:ord${id}`, '0:' + '4'.repeat(64), '1000000000', `hash-${id}`, 1000 + i, 1000 + i).run();
  }
}

function mockTonCenter({ failAt = -1 } = {}) {
  let calls = 0;
  return {
    calls: () => calls,
    fetchInboundTransfers: async () => [],
    fetchAccountBalanceNano: async () => 1000000000000n,
    fetchHotWalletInventoryState: async () => ({ jettonWallet: JETTON, walletLt: '9000', a9BalanceRaw: '1000000000000000' }),
    fetchHotWalletPayoutDebitLt: async (_wallet, _owner, hash) => {
      calls += 1;
      if (calls === failAt) throw new Error('simulated RPC timeout');
      return String(7000 + Number(hash.split('-').at(-1)));
    },
  };
}

function daemon(db, tc, runnerId) {
  return createPayoutDaemon({
    db, env: { ...env, A9_RUNNER_ID: runnerId }, tonCenter: tc,
    presaleA9Broadcaster: () => { throw new Error('must not broadcast in dry run'); },
  });
}

test('持久化 keyset 游标：每轮 8 笔，201 笔最终全部扫描且不饥饿', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await seedPayouts(db, 201);
  const tc = mockTonCenter();
  const d = daemon(db, tc, 'daemon-1');
  const rounds = Math.ceil(201 / INVENTORY_SCAN_BATCH) + 2;
  for (let i = 0; i < rounds; i += 1) {
    const out = await d.runOnce(2000 + i);
    assert.equal(out.inventory.presale.ok, true, JSON.stringify(out.inventory.presale));
  }
  const rows = (await db.prepare('SELECT COUNT(*) AS n FROM hot_wallet_payout_debits').first()).n;
  assert.equal(Number(rows), 201, '所有 201 笔回执都必须最终被扫描到');
  const cursor = await getInventoryCursor(db, `testnet:${'0:' + '2'.repeat(64)}:${'0:' + '3'.repeat(64)}`);
  assert.deepEqual(cursor, { createdAt: 0, payoutId: '' }, '扫完一轮后游标重置，尾部记录不会永久饥饿');
});

test('daemon 重启后从上次游标继续（500/1000 笔同样可扫描）', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await seedPayouts(db, 500);
  const first = daemon(db, mockTonCenter(), 'daemon-restart-1');
  await first.runOnce(3000);
  const scannedFirst = Number((await db.prepare('SELECT COUNT(*) AS n FROM hot_wallet_payout_debits').first()).n);
  assert.equal(scannedFirst, INVENTORY_SCAN_BATCH);
  const cursor = await getInventoryCursor(db, `testnet:${'0:' + '2'.repeat(64)}:${'0:' + '3'.repeat(64)}`);
  assert.ok(cursor.payoutId, '游标必须持久化');
  const second = daemon(db, mockTonCenter(), 'daemon-restart-2');
  await second.runOnce(3001);
  const scannedSecond = Number((await db.prepare('SELECT COUNT(*) AS n FROM hot_wallet_payout_debits').first()).n);
  assert.equal(scannedSecond, INVENTORY_SCAN_BATCH * 2, '重启后从上次游标继续，绝不从头重复扫描');
  await saveInventoryCursor(db, 'manual', { createdAt: 9999, payoutId: 'a9:ord9999' });
  assert.deepEqual(await getInventoryCursor(db, 'manual'), { createdAt: 9999, payoutId: 'a9:ord9999' });
});

test('未反映在链上余额的扣账全量计入准备金（精确 SUM，不受游标分批影响）', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  // 4 笔已确认 A9 出账，每笔 1e9。head=9000。
  // hash-0001: 已在 debit 表且 debit_lt=7001<=head → 已覆盖，不计准备金。
  // hash-0002: 已在 debit 表但 debit_lt=9500>head → 未覆盖（余额尚未反映）。
  // hash-0003/0004: 本轮游标回执查询返回 9503/9504>head → 仍未覆盖。
  await seedPayouts(db, 4);
  await db.prepare('INSERT INTO hot_wallet_payout_debits(network,jetton_master,jetton_wallet,tx_hash,debit_lt) VALUES(?,?,?,?,?)')
    .bind('testnet', MASTER, JETTON, 'hash-0001', '7001').run();
  await db.prepare('INSERT INTO hot_wallet_payout_debits(network,jetton_master,jetton_wallet,tx_hash,debit_lt) VALUES(?,?,?,?,?)')
    .bind('testnet', MASTER, JETTON, 'hash-0002', '9500').run();
  const tc = mockTonCenter();
  tc.fetchHotWalletPayoutDebitLt = async (_w, _o, hash) => String(9500 + Number(hash.split('-')[1]));
  const d = daemon(db, tc, 'daemon-uncovered');
  const out = await d.runOnce(5000);
  const inv = out.inventory.presale;
  assert.equal(inv.ok, true, JSON.stringify(inv));
  // 未覆盖 = hash-0002(9500) + hash-0003(9503) + hash-0004(9504) = 3 笔 × 1e9
  assert.equal(BigInt(inv.reservedA9Raw), 3000000000n,
    '三笔 debit_lt>head 的扣账必须全量计入准备金，精确 SUM 不受游标分批影响');
});

test('缺必需表（hot_wallet_inventory_cursors）时库存探测 fail-closed，拒绝新单', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await seedPayouts(db, 5);
  db.exec('DROP TABLE hot_wallet_inventory_cursors');
  const d = daemon(db, mockTonCenter(), 'daemon-missing-cursor-table');
  const out = await d.runOnce(6000);
  assert.equal(out.inventory.presale.ok, false);
  assert.match(out.inventory.presale.reason, /HOT_WALLET_INVENTORY_SCHEMA_MISSING/);
});

test('链上回执查询失败时库存探测 fail-closed，停止发放新资金订单', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await seedPayouts(db, 1000);
  const tc = mockTonCenter({ failAt: 3 });
  const d = daemon(db, tc, 'daemon-failclosed');
  const out = await d.runOnce(4000);
  assert.equal(out.inventory.presale.ok, false);
  assert.match(out.inventory.presale.reason, /HOT_WALLET_RECEIPT_QUERY_FAILED/);
  assert.equal(out.errors.some((e) => /HOT_WALLET_RECEIPT_QUERY_FAILED/.test(e)), true);
  const saved = Number((await db.prepare('SELECT COUNT(*) AS n FROM hot_wallet_payout_debits').first()).n);
  assert.equal(saved, 2, '失败点之前的回执保留，失败后不得继续推进游标');
  const heartbeat = await db.prepare('SELECT meta_json FROM runner_heartbeats WHERE runner_id = ?').bind('daemon-failclosed').first();
  assert.equal(JSON.parse(heartbeat.meta_json).status, 'degraded', '异常库存不得刷新健康心跳，下单门禁据此 fail-closed');
});

async function seedPayoutAmounts(db, amounts) {
  for (let i = 0; i < amounts.length; i += 1) {
    await db.prepare(`INSERT INTO presale_payouts
      (payout_id,order_id,kind,recipient,amount,query_id,status,attempts,tx_hash,created_at,updated_at)
      VALUES(?,NULL,'A9',?,?,'1','CONFIRMED',0,?,?,?)`)
      .bind(`a9:big${i}`, '0:' + '4'.repeat(64), amounts[i], `big-hash-${i}`, 1000 + i, 1000 + i).run();
  }
}

// 模拟驱动把聚合结果以 Number / 不可解析值返回，验证 fail-closed。
function wrapAggregate(db, value) {
  const original = db.prepare;
  db.prepare = (sql) => {
    const stmt = original(sql);
    if (!/uncovered_raw/.test(sql)) return stmt;
    return {
      bind(...args) { stmt.bind(...args); return this; },
      async first() { return { uncovered_raw: value }; },
      async all() { return stmt.all(); },
      async run() { return stmt.run(); },
    };
  };
}

function legacyTonCenter() {
  return {
    fetchInboundTransfers: async () => [],
    fetchAccountBalanceNano: async () => 1000000000000n,
    fetchUserJettonWallet: async () => ({ balanceAvailable: true, a9BalanceRaw: '1000000000000000' }),
  };
}

test('现行接口准备金按最小单位精确累加：超安全整数奇数金额与多笔累加逐位相同', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const amounts = ['9007199254740993', '9007199254740995', '1']; // 2^53+1 / 2^53+3 / 1
  const expected = amounts.reduce((sum, v) => sum + BigInt(v), 0n);
  await seedPayoutAmounts(db, amounts);
  const tc = mockTonCenter();
  tc.fetchHotWalletPayoutDebitLt = async () => '99999'; // 全部未覆盖，纳入准备金
  const out = await daemon(db, tc, 'daemon-bigint-current').runOnce(8000);
  assert.equal(out.inventory.presale.reservedA9Raw, expected.toString(),
    '准备金必须与整数账本逐位相同，不得因 JS Number 丢失末位');
});

test('旧版余额接口准备金同样精确：超安全整数奇数金额逐位相同', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const amounts = ['9007199254740993', '9007199254740997'];
  const expected = amounts.reduce((sum, v) => sum + BigInt(v), 0n);
  await seedPayoutAmounts(db, amounts);
  const out = await daemon(db, legacyTonCenter(), 'daemon-bigint-legacy').runOnce(8001);
  assert.equal(out.inventory.presale.reservedA9Raw, expected.toString(),
    '旧接口同样不得丢失大额末位');
});

test('聚合结果不可精确解析（Number/异常字符串）时两条接口都 fail-closed，暂停新单', async () => {
  for (const [label, bad] of [['number', 9007199254740992], ['garbage', 'not-a-number']]) {
    const db = createSqliteD1(FRESH_SCHEMA);
    await seedPayoutAmounts(db, ['1']);
    wrapAggregate(db, bad);
    const runnerId = `daemon-bad-agg-${label}`;
    const out = await daemon(db, mockTonCenter(), runnerId).runOnce(8002);
    assert.equal(out.inventory.presale.ok, false, `${label} 聚合结果必须 fail-closed`);
    assert.match(out.inventory.presale.reason, /HOT_WALLET_INVENTORY_UNPRECISE_AGGREGATE/);
    const heartbeat = await db.prepare('SELECT meta_json FROM runner_heartbeats WHERE runner_id = ?').bind(runnerId).first();
    assert.equal(JSON.parse(heartbeat.meta_json).status, 'degraded', '不可用聚合结果不得刷新健康心跳');
  }
  const db = createSqliteD1(FRESH_SCHEMA);
  await seedPayoutAmounts(db, ['1']);
  wrapAggregate(db, 9007199254740992);
  const out = await daemon(db, legacyTonCenter(), 'daemon-bad-agg-legacy').runOnce(8003);
  assert.equal(out.inventory.presale.ok, false);
  assert.match(out.inventory.presale.reason, /HOT_WALLET_INVENTORY_UNPRECISE_AGGREGATE/);
});

test('已确认出账的错误金额不能抵消正常准备金，修正后下一轮恢复', async () => {
  for (const tc of [mockTonCenter(), legacyTonCenter()]) {
    const db = createSqliteD1(FRESH_SCHEMA);
    await seedPayoutAmounts(db, ['100', '12']);
    tc.fetchHotWalletPayoutDebitLt = async () => null;
    const d = daemon(db, tc, 'daemon-invalid-amount');
    d.presaleRunner.tick = async () => ({ errors: [] });
    assert.equal((await d.runOnce(8100)).inventory.presale.reservedA9Raw, '112');
    for (const bad of ['-1', '', '12x', '1.5', '9223372036854775808']) {
      await db.prepare("UPDATE presale_payouts SET amount = ? WHERE payout_id = 'a9:big1'").bind(bad).run();
      const out = await d.runOnce(8101);
      assert.equal(out.inventory.presale.ok, false, JSON.stringify(out.inventory.presale));
      assert.equal(out.inventory.presale.reason, 'HOT_WALLET_INVENTORY_INVALID_LEDGER_AMOUNT');
      assert.equal(out.inventory.presale.a9AvailableRaw, undefined);
      assert.ok(out.errors.includes('presale_inventory: HOT_WALLET_INVENTORY_INVALID_LEDGER_AMOUNT'));
      const health = evaluateDaemonReadiness(d.state, d.config, 8101);
      assert.equal(health.ready, false);
      assert.ok(health.reasons.includes('INVENTORY_PROBE_FAILED'));
      const heartbeat = await db.prepare('SELECT meta_json FROM runner_heartbeats WHERE runner_id = ?')
        .bind(d.config.runnerId).first();
      assert.equal(JSON.parse(heartbeat.meta_json).status, 'degraded');
    }
    await db.prepare("UPDATE presale_payouts SET amount = '12' WHERE payout_id = 'a9:big1'").run();
    assert.equal((await d.runOnce(8102)).inventory.presale.reservedA9Raw, '112');
    assert.equal(evaluateDaemonReadiness(d.state, d.config, 8102).ready, true);
  }
});

test('余额快照和回执按完整 uint64 比较，晚一笔的扣账必须继续预留', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await seedPayoutAmounts(db, ['10', '20', '30']);
  const tc = mockTonCenter();
  const head = '9223372036854775808';
  tc.fetchHotWalletInventoryState = async () => ({ jettonWallet: JETTON, walletLt: head, a9BalanceRaw: '1000000000000000' });
  tc.fetchHotWalletPayoutDebitLt = async (_w, _o, hash) =>
    [head, '9223372036854775809', '18446744073709551615'][Number(hash.at(-1))];
  const d = daemon(db, tc, 'daemon-uint64');
  d.presaleRunner.tick = async () => ({ errors: [] });
  const inv = (await d.runOnce(8200)).inventory.presale;
  assert.equal(inv.reservedA9Raw, '50');
  assert.equal(inv.a9AvailableRaw, '999999999999950');
});

test('错误回执不得缓存，已缓存的错误回执不得被视为已扣账', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await seedPayoutAmounts(db, ['100']);
  const tc = mockTonCenter();
  const d = daemon(db, tc, 'daemon-bad-lt');
  d.presaleRunner.tick = async () => ({ errors: [] });
  tc.fetchHotWalletPayoutDebitLt = async () => '18446744073709551616';
  assert.equal((await d.runOnce(8300)).inventory.presale.reason, 'HOT_WALLET_INVENTORY_INVALID_DEBIT_LT');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM hot_wallet_payout_debits').first()).n, 0);
  await db.prepare('INSERT INTO hot_wallet_payout_debits(network,jetton_master,jetton_wallet,tx_hash,debit_lt) VALUES(?,?,?,?,?)')
    .bind('testnet', MASTER, JETTON, 'big-hash-0', '12x').run();
  assert.equal((await d.runOnce(8301)).inventory.presale.reason, 'HOT_WALLET_INVENTORY_INVALID_DEBIT_LT');
  tc.fetchHotWalletInventoryState = async () => ({
    jettonWallet: JETTON, walletLt: '18446744073709551616', a9BalanceRaw: '1000000000000000',
  });
  assert.equal((await d.runOnce(8302)).inventory.presale.reason, 'HOT_WALLET_INVENTORY_INVALID_WALLET_LT');
});

test('订单预留与下单端一致：旧状态、到期边界、已结算与已预留奖励', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const d = daemon(db, mockTonCenter(), 'daemon-order-reserves');
  d.presaleRunner.tick = async () => ({ errors: [] });
  const now = 8400;
  const cases = [
    ['PENDING_TON', now, 100], ['PENDING_TON', now - 1, 0], ['PENDING_TON', 0, 100],
    ['PENDING_PAYMENT', now, 100], ['PENDING_PAYMENT', now - 1, 0],
    ['PAID_A9', now - 1, 107, 'ROLLED'], ['NEEDS_REVIEW', now - 1, 109, 'RESERVED'],
    ['PAYMENT_CONFIRMED', now - 1, 103, 'SETTLED'], ['COMPLETED', 0, 0], ['CANCELLED', 0, 0],
  ];
  let expected = 0n;
  for (const [i, [status, expiry, delta, bonus]] of cases.entries()) {
    const id = 'order-' + i;
    await db.prepare(`INSERT INTO presale_orders
      (order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at,expires_at,bonus_rolled,bonus_a9_raw)
      VALUES(?,?,'100','100',?,?,1,1,?,?,'7')`).bind(id, HOT, id, status, expiry, bonus ? 1 : 0).run();
    if (bonus === 'RESERVED' || bonus === 'SETTLED') {
      await db.prepare(`INSERT INTO presale_order_reservations
        (order_id,base_a9_raw,reserved_bonus_raw,settled_bonus_raw,bonus_status,created_at,updated_at)
        VALUES(?,'100','9','3',?,1,1)`).bind(id, bonus).run();
    }
    expected += BigInt(delta);
    const inv = (await d.runOnce(now)).inventory.presale;
    assert.equal(await d.presaleEngine.repo._presaleOutstandingA9(now, inv), expected);
    assert.equal(inv.reservedA9Raw, expected.toString(), id + ' ' + status);
  }
});

test('同单仅按 A9 出款预留一次，退款不抵扣订单，已在快照中的出款释放预留', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const tc = mockTonCenter();
  const d = daemon(db, tc, 'daemon-order-payout');
  d.presaleRunner.tick = async () => ({ errors: [] });
  await db.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at,bonus_rolled)
    VALUES('o',?,'100','100','m','PAYMENT_CONFIRMED',1,1,1)`).bind(HOT).run();
  const add = (kind, amount) => db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,kind,recipient,amount,query_id,status,created_at,updated_at)
    VALUES(?,'o',?,?,?,'1','NEEDS_REVIEW',1,1)`).bind(kind, kind, HOT, amount).run();
  // D-03 round 3: total GRAM reserve = refund principal 5 + refund gas
  // 30,000,000 + pending delivery gas 50,000,000 (the order row stays
  // PAYMENT_CONFIRMED in this fixture, so the obligation ledger conservatively
  // keeps one pending delivery) + safety buffer 100,000,000.
  const check = async (expected, expectedGram) => {
    const inv = (await d.runOnce(8500)).inventory.presale;
    assert.equal(await d.presaleEngine.repo._presaleOutstandingA9(8500, inv), expected);
    assert.equal(inv.reservedA9Raw, expected.toString());
    assert.equal(inv.reservedGramNano, expectedGram);
    assert.equal(inv.gramNano, '1000000000000');
    assert.equal(inv.refundReserveOk, true);
  };
  await add('REFUND', '5');
  await check(100n, '180000005');
  await add('A9', '108');
  await check(108n, '180000005');
  await db.prepare("UPDATE presale_payouts SET status='CONFIRMED', tx_hash='hash-1' WHERE kind='A9'").run();
  tc.fetchHotWalletPayoutDebitLt = async () => null;
  await check(108n, '180000005');
  tc.fetchHotWalletPayoutDebitLt = async () => '9000';
  await check(108n, '180000005'); // 游标到达末尾，回到起点前仍无回执，继续预留。
  await check(0n, '180000005');
  assert.equal((await db.prepare('SELECT status FROM presale_orders').first()).status, 'PAYMENT_CONFIRMED');
});
