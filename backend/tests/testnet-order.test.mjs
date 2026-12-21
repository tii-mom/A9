import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { createPayoutDaemon } from '../src/payout-daemon.mjs';
import { STALE_BROADCAST_SEC } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { MIGRATIONS } from './helpers/test-env.mjs';

const addr = x => '0:' + x.repeat(32);
const hot = addr('11'), buyer = addr('22'), master = addr('33'), now = 1700000000;
const deposit = 'aa'.repeat(32), sent = 'bb'.repeat(32), received = 'cc'.repeat(32);
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'a9-single-'));
  const file = join(dir, 'mock.sqlite');
  const ledger = createSqliteFileD1(file);
  const open = [ledger];
  t.after(() => { open.forEach(db => db.close()); rmSync(dir, { recursive: true, force: true }); });
  for (const path of MIGRATIONS) ledger.exec(readFileSync(new URL(path, new URL('./helpers/test-env.mjs', import.meta.url)), 'utf8'));
  const store = new D1PresaleStore({ db: ledger, network: 'testnet', open: true, hotWalletAddress: hot, jettonMasterAddress: master });
  const order = await store.createOrderIntent(buyer, null, now, { skuId: 'chest_bronze', idempotencyKey: 'bronze-single' });
  const tx = { txHash: deposit, from: buyer, to: hot, utime: now + 1, valueNano: order.payTonNano,
    memo: order.memo, finality: 'finalized', mcBlockSeqno: 42 };
  const page = { transfers: [tx], reachedCursor: true, scanComplete: true };
  const env = { A9_TESTNET_ORDER_MODE: 'bronze', A9_TESTNET_ORDER_ID: order.orderId, A9_TESTNET_ORDER_TX_HASH: deposit,
    A9_TESTNET_ORDER_LEDGER: file, A9_SQLITE_PATH: file, A9_PRESALE_OPEN: '1', A9_PILOT_MODE: 'allowlist', A9_PILOT_ALLOWLIST_WALLETS: buyer,
    A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://testnet.toncenter.com/api/v2',
    A9_PRESALE_HOT_WALLET_ADDRESS: hot, A9_JETTON_MASTER_ADDRESS: master, A9_PRESALE_HOT_WALLET_NAME: 'fixture',
    OPS_EXECUTE: '1', OPS_CONFIRM: 'YES' };
  const tc = { fetchInboundTransfersSince: async () => page, fetchAccountBalanceNano: async () => 1000000000n,
    fetchHotWalletInventoryState: async () => ({ jettonWallet: addr('44'), walletLt: '123', a9BalanceRaw: '9000000000000' }) };
  const calls = [];
  const mocks = {
    send: async () => ({ txHash: sent }),
    verify: async (_, opts) => opts?.preflight ? { state: 'NOT_FOUND', scanComplete: true } : { state: 'PENDING' },
  };
  const daemon = (executeFlag = true) => {
    const d = createPayoutDaemon({ env, executeFlag, tonCenter: tc, logger: {},
      presaleA9Broadcaster: async ix => { calls.push(ix); return mocks.send(ix); },
      presaleRefundBroadcaster: () => assert.fail('unexpected refund'),
      payoutVerifier: (...args) => mocks.verify(...args) });
    open.push(d.ledger);
    return d;
  };
  const confirm = p => ({ state: 'CONFIRMED', scanComplete: true, matchedQueryId: p.queryId, txHash: received,
    a9Receipt: { queryId: p.queryId, chainId: '-3', master, senderOwner: hot, senderWallet: addr('44'),
      recipientOwner: buyer, recipientWallet: addr('55'), senderTxHash: 'dd'.repeat(32), recipientTxHash: received,
      messageHash: 'ee'.repeat(32), amountRaw: '1500000000000' } });
  const count = async name => (await ledger.prepare('SELECT COUNT(*) AS n FROM ' + name).first()).n;
  const enqueue = async () => {
    await store.ingestInbound(tx, now + 2, { requireIndexedTime: true });
    assert.equal(await store.queueConfirmedPayouts(now + 2), 1);
  };
  return { store, ledger, order, tx, page, env, tc, daemon, calls, mocks, confirm, count, enqueue };
}

test('isolated bronze preview cannot write a heartbeat, checkout, cursor or payout', async t => {
  const f = await fixture(t);
  const before = await f.store.getOrder(f.order.orderId);
  const result = await f.daemon(false).runOnce(now + 2);
  assert.equal(result.status, 'PREVIEW');
  assert.deepEqual(await f.store.getOrder(f.order.orderId), before);
  assert.equal(await f.store.repo.getScanCursor(hot), null);
  for (const table of ['presale_inbound_txs', 'presale_payouts', 'runner_heartbeats']) assert.equal(await f.count(table), 0);
  assert.equal(f.calls.length, 0);
});

test('isolated bronze restart follows only the buyer receipt and issues cards once', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.daemon().runOnce(now + 2), { status: 'RECONCILE_ONLY', paid: 1 });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].recipient, buyer);
  assert.equal(f.calls[0].jettonAmountRaw, '1500000000000');
  assert.equal(f.calls[0].attachedTonNano, '50000000');
  assert.equal(await f.count('quest_cards'), 0);
  await f.daemon().runOnce(now + 8);
  assert.equal(await f.count('quest_cards'), 0);
  f.mocks.verify = f.confirm;
  for (const delay of [20, 100]) {
    assert.equal((await f.daemon().runOnce(now + delay)).status, 'DELIVERED');
    assert.equal(f.calls.length, 1);
    assert.equal(await f.count('presale_payouts'), 1);
    assert.equal(await f.count('runner_heartbeats'), 0);
    const done = await f.store.getOrder(f.order.orderId);
    assert.equal(done.payoutTxHash, received);
    assert.deepEqual(done.issuedCards.map(c => c.tier), ['T2', 'T2', 'T2']);
    assert.equal(await f.count('quest_cards'), done.issuedCards.length);
  }
});

test('rejects partial configuration, mainnet, a shared ledger or non-unique allowlist', async t => {
  const f = await fixture(t);
  for (const [name,value] of Object.entries({
    A9_TESTNET_ORDER_MODE: '', A9_NETWORK: 'mainnet', A9_PILOT_MODE: 'open',
    A9_TESTNET_ORDER_LEDGER: 'another', A9_TESTNET_ORDER_ID: '', A9_TESTNET_ORDER_TX_HASH: '0x1',
    A9_PILOT_ALLOWLIST_WALLETS: [buyer, hot].join(','), TONCENTER_API_BASE: 'https://toncenter.com/api/v2',
    A9_BROADCAST_ENABLED: '1', A9_PRESALE_OPEN: '0',
  })) {
    const old = f.env[name];
    f.env[name] = value;
    assert.throws(() => f.daemon(), /INVALID_TESTNET_ORDER_SCOPE/);
    f.env[name] = old;
  }
  assert.equal(f.calls.length, 0);
});

test('incorrect or incomplete deposit evidence stops before ingest and cannot queue a refund', async t => {
  const f = await fixture(t);
  const valid = { ...f.page };
  for (const change of [{ transfers: [f.tx, { ...f.tx, txHash: 'ee'.repeat(32) }] },
    { scanComplete: false }, { truncated: true }, { hasUnfinalized: true }, { transfers: [] },
    ...[{ from: hot }, { to: buyer }, { valueNano: '990000000' }, { valueNano: '1050000001' },
      { memo: 'unmatched' }, { finality: 'pending' }, { utime: now - 1 }, { mcBlockSeqno: null },
      { txHash: 'ef'.repeat(32) }].map(edit => ({ transfers: [{ ...f.tx, ...edit }] }))]) {
    Object.assign(f.page, { truncated: false, hasUnfinalized: false }, valid, change);
    await assert.rejects(f.daemon().runOnce(now + 3), /TESTNET_ORDER_/);
    assert.equal(await f.count('presale_inbound_txs'), 0);
    assert.equal(await f.count('presale_payouts'), 0);
  }
  assert.equal(f.calls.length, 0);
});

test('another checkout or a shortage of gas blocks the whole turn', async t => {
  const f = await fixture(t);
  f.tc.fetchAccountBalanceNano = async () => 99999999n;
  await assert.rejects(f.daemon().runOnce(now + 3), /INVENTORY/);
  await f.store.createOrderIntent(addr('88'), null, now, { skuId: 'chest_bronze' });
  await assert.rejects(f.daemon().runOnce(now + 3), /NOT_ISOLATED/);
  assert.equal(await f.count('presale_inbound_txs'), 0);
  assert.equal(await f.count('presale_payouts'), 0);
  assert.equal(f.calls.length, 0);
});

test('two independent daemon connections can sign at most one instruction', async t => {
  const f = await fixture(t);
  await f.enqueue();
  const a = f.daemon(), b = f.daemon();
  const outcomes = await Promise.allSettled([a.runOnce(now + 3), b.runOnce(now + 3)]);
  assert.equal(f.calls.length, 1);
  assert.equal(outcomes.filter(r => r.value?.paid === 1).length, 1);
  await f.daemon().runOnce(now + 130);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.store.repo.getPayout('a9:' + f.order.orderId)).attempts, 1);
});

test('unresolved send, missing ledger response and a lost commit acknowledgement never send twice', async t => {
  for (const point of ['insideSigner','beforeCommit','afterCommit']) {
    const f = await fixture(t);
    const d = f.daemon();
    const repo = d.presaleEngine.repo;
    const persist = repo.markPayoutSent.bind(repo);
    const lost = () => { throw Error('simulated lost response'); };
    if (point === 'insideSigner') f.mocks.send = lost;
    else repo.markPayoutSent = async (...args) => {
      if (point === 'afterCommit') await persist(...args);
      lost();
    };
    await assert.rejects(d.runOnce(now + 2), /TESTNET_ORDER_RECONCILE_ONLY/);
    const p = await repo.getPayout('a9:' + f.order.orderId);
    assert.equal(p.status, point === 'afterCommit' ? 'SENT' : 'BROADCASTING');
    if (point === 'afterCommit') assert.equal(p.txHash, sent);
    assert.equal(f.calls.length, 1);
    f.mocks.verify = async () => ({ state: 'NOT_FOUND', scanComplete: true });
    await f.daemon().runOnce(now + 150);
    assert.equal(await f.count('quest_cards'), 0);
    f.mocks.verify = f.confirm;
    const recheckAt = now + 2 + STALE_BROADCAST_SEC;
    if (point !== 'afterCommit') {
      assert.equal((await f.daemon().runOnce(recheckAt - 1)).status, 'RECONCILE_ONLY');
      assert.equal(await f.count('quest_cards'), 0);
    }
    assert.equal((await f.daemon().runOnce(recheckAt)).status, 'DELIVERED');
    assert.equal(f.calls.length, 1);
  }
});

test('the scoped daemon checks the checkout, inbound and payout again after the chain lookup', async t => {
  for (const mutation of [
    "UPDATE presale_payouts SET amount='1500000000001'",
    "UPDATE presale_payouts SET recipient='other'",
    "UPDATE presale_payouts SET query_id='0'",
    "UPDATE presale_orders SET status='NEEDS_REVIEW'",
    "UPDATE presale_inbound_txs SET sender='other'",
  ]) {
    const f = await fixture(t);
    f.mocks.verify = async () => {
      await f.ledger.prepare(mutation).run();
      return { state: 'NOT_FOUND', scanComplete: true };
    };
    await assert.rejects(f.daemon().runOnce(now + 3), /TESTNET_ORDER_/);
    assert.equal(f.calls.length, 0);
    assert.equal(await f.count('quest_cards'), 0);
  }
});

test('a preflight match after ledger restoration reconciles instead of resending', async t => {
  const f = await fixture(t);
  await f.enqueue();
  f.mocks.verify = f.confirm;
  assert.equal((await f.daemon().runOnce(now + 5)).status, 'DELIVERED');
  assert.equal(f.calls.length, 0);
  assert.equal(await f.count('presale_payouts'), 1);
});

test('a completed order alone is insufficient proof for a later acceptance check', async t => {
  const f = await fixture(t);
  f.mocks.verify = f.confirm;
  assert.equal((await f.daemon().runOnce(now + 3)).status, 'DELIVERED');
  f.mocks.verify = async () => ({ state: 'PENDING', scanComplete: false });
  await assert.rejects(f.daemon().runOnce(now + 11), /TESTNET_ORDER_RECEIPT_MISMATCH/);
  assert.equal(f.calls.length, 0);
});

test('a changed checkout during an outbound lookup cannot mark the order complete', async t => {
  const f = await fixture(t);
  f.mocks.verify = async p => {
    await f.ledger.prepare("UPDATE presale_inbound_txs SET sender='other'").run();
    return f.confirm(p);
  };
  await assert.rejects(f.daemon().runOnce(now + 5), /TESTNET_ORDER_RECONCILE_ONLY/);
  assert.equal(f.calls.length, 0);
  assert.equal(await f.count('quest_cards'), 0);
  assert.equal((await f.store.getOrder(f.order.orderId)).status, 'PAYOUT_PENDING');
});

test('one bronze reservation is deducted once before enforcing the independent inventory floor', async t => {
  const floor = 200_000_000n; // 0.10 GRAM gas floor + 0.10 GRAM refund safety buffer
  for (const [a9,gram,expected] of [
    [3999999999999n,floor,false],
    [4000000000000n,100000000n,false],
    [4000000000000n,floor - 1n,false],
    [4000000000000n,floor,true],
    [4000000000001n,floor + 1n,true],
  ]) {
    const f = await fixture(t);
    f.tc.fetchAccountBalanceNano = async () => gram;
    f.tc.fetchHotWalletInventoryState = async () => ({
      jettonWallet:addr('44'), walletLt:'123', a9BalanceRaw:String(a9),
    });
    const d = f.daemon();
    if (expected) {
      assert.equal((await d.runOnce(now+2)).paid,1);
      assert.equal(f.calls[0].jettonAmountRaw,'1500000000000');
      assert.equal(f.calls.length,1);
    } else {
      await assert.rejects(d.runOnce(now+2), /TESTNET_ORDER_INVENTORY_UNAVAILABLE/);
      assert.equal(f.calls.length,0);
      assert.equal(await f.count('presale_inbound_txs'),0);
      assert.equal(await f.count('presale_payouts'),0);
    }
  }
});
