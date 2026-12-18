import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { Cell, parseBoc, serializeBoc } from '../src/ton-cell.mjs';
import { TonCenterClient, encodeAddressSliceBoc } from '../src/toncenter.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { PresaleHotWalletEngine, retryPaidChestCardJobs } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { legacyCheckout } from './helpers/chest-order.mjs';
import { createMiniflareD1, createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

const addr = x => '0:' + x.repeat(32);
const HOT = addr('11');
const BUYER = addr('22');
const MASTER = addr('3a');
const SEND_WALLET = addr('4a');
const RECEIVE_WALLET = addr('5a');
const BROADCAST = '66'.repeat(32);
const DEBIT = '77'.repeat(32);
const DELIVERY = '88'.repeat(32);
const MESSAGE = '99'.repeat(32);
const NOW = 1_700_000_000;
const TEST_ZERO = 'gj+B8wb/AmlPk1z1AhVI484rhrUpgSr2oSFIh56VoSg=';

const uint = (n, bits) => BigInt(n).toString(2).padStart(bits, '0');
async function internalTransferBody(amount, qid) {
  const length = Math.ceil(BigInt(amount).toString(2).length / 8);
  const stream = uint(0x178d4519, 32) + uint(qid, 64) + uint(length, 4) + uint(amount, length * 8)
    + '100' + uint(0, 8) + uint('0x' + HOT.slice(2), 256) + '0000000';
  const padded = stream.length % 8 === 0 ? stream : (stream + '1').padEnd(Math.ceil(stream.length / 8) * 8, '0');
  const data = Uint8Array.from(padded.match(/.{8}/g).map(s => parseInt(s, 2)));
  return serializeBoc(new Cell({ bits: stream.length, data }));
}

async function fixture(amount = '100', queryId = '42') {
  const bytes = await internalTransferBody(amount, queryId);
  const description = { aborted: false, compute_ph: { success: true }, action: { success: true } };
  const msg = { hash: MESSAGE, source: SEND_WALLET, destination: RECEIVE_WALLET, bounced: false, message_content: { body: bytes } };
  const rec = { hash: DELIVERY, now: NOW + 1, mc_block_seqno: 42, account: RECEIVE_WALLET, description, in_msg: msg };
  const debit = { hash: DEBIT, now: NOW, mc_block_seqno: 41, account: SEND_WALLET, description,
    in_msg: { source: HOT, destination: SEND_WALLET, bounced: false }, out_msgs: [msg] };
  const indexed = { transaction_hash: DEBIT, query_id: queryId, transaction_aborted: false, source: HOT, destination: BUYER,
    jetton_master: MASTER, amount };
  const responses = { transactions: [rec], index: [indexed], debit: [debit], network: -3, root: TEST_ZERO, msg };
  const tc = new TonCenterClient({
    apiBase: 'https://fixture.invalid/api/v2', minIntervalMs: 0, maxRetries: 0, testnet: true,
    fetchImpl: async (url, opts) => {
      const u = new URL(url);
      const out = {
        '/api/v2/getMasterchainInfo': () => ({ ok: true, result: { init: { workchain: -1, root_hash: responses.root }, last: responses.directHead } }),
        '/api/v3/masterchainInfo': () => ({ last: { workchain: -1, seqno: 50, global_id: responses.network } }),
        '/api/v3/jetton/transfers': () => {
          const offset = Number(u.searchParams.get('offset'));
          return { jetton_transfers: responses.index.slice(offset, offset + Number(u.searchParams.get('limit'))) };
        },
        '/api/v2/runGetMethod': () => {
          const request = JSON.parse(opts.body);
          assert.equal(request.address, MASTER);
          assert.equal(request.method, 'get_wallet_address');
          const wallet = request.stack[0][1] === encodeAddressSliceBoc(HOT) ? SEND_WALLET : RECEIVE_WALLET;
          return { ok: true, result: { exit_code: 0, stack: [['slice', { bytes: encodeAddressSliceBoc(wallet) }]] } };
        },
        '/api/v3/transactions': () => {
          assert.equal(u.searchParams.get('account'), SEND_WALLET);
          assert.equal(u.searchParams.get('hash'), DEBIT);
          return { transactions: responses.debit };
        },
        '/api/v3/transactionsByMessage': () => {
          assert.equal(u.searchParams.get('direction'), 'in');
          assert.equal(u.searchParams.get('msg_hash'), MESSAGE);
          return { transactions: responses.transactions };
        },
      }[u.pathname];
      assert.ok(out);
      return { ok: true, json: async () => out() };
    },
  });
  const verify = (payout = { kind: 'A9', recipient: BUYER, amount, queryId,
    txHash: BROADCAST, createdAt: NOW, updatedAt: NOW }, options = {}) =>
    tc.verifyOutboundPayout(HOT, payout, { jettonMasterAddress: MASTER, nowSec: NOW + 900, ...options });
  return { responses, verify };
}

test('A9 payout records the final buyer JettonWallet transaction, not the sender hash', async () => {
  const { verify } = await fixture();
  const result = await verify();
  assert.equal(result.state, 'CONFIRMED', JSON.stringify(result));
  assert.equal(result.txHash, DELIVERY);
  assert.deepEqual(result.a9Receipt, { chainId: '-3', master: MASTER, senderOwner: HOT, recipientOwner: BUYER,
    senderWallet: SEND_WALLET, recipientWallet: RECEIVE_WALLET, amountRaw: '100', queryId: '42',
    messageHash: MESSAGE, senderTxHash: DEBIT, recipientTxHash: DELIVERY });
});

test('A9 explicit finality, trace, message body and execution fields must agree on both wallets', async () => {
  async function enriched() {
    const f = await fixture();
    const { transactions:[credit], debit:[sent], index:[row], msg } = f.responses;
    f.responses.directHead = { workchain:-1, seqno:42 };
    for (const tx of [credit,sent]) {
      tx.finality = 'finalized';
      tx.emulated = false;
      tx.trace_id = BROADCAST;
      tx.description = { aborted:false, compute_ph:{ success:true, exit_code:0 }, action:{ success:true, result_code:0 } };
    }
    sent.lt = '101';
    credit.lt = '102';
    Object.assign(row, { source_wallet:SEND_WALLET, destination_wallet:RECEIVE_WALLET, trace_id:BROADCAST });
    msg.opcode = '0x178d4519';
    msg.message_content.hash = Buffer.from(await parseBoc(msg.message_content.body)[0].hashHex(), 'hex').toString('base64');
    credit.in_msg = structuredClone(msg);
    return f;
  }
  assert.equal((await (await enriched()).verify()).state, 'CONFIRMED');
  for (const change of [
    r => { r.directHead.seqno = 41; },
    r => { r.index[0].emulated = true; },
    r => { r.index[0].source_wallet = RECEIVE_WALLET; },
    r => { r.index[0].destination_wallet = SEND_WALLET; },
    r => { r.index[0].trace_id = DEBIT; },
    r => { r.debit[0].finality = 'pending'; },
    r => { r.transactions[0].finality = 'pending'; },
    r => { r.transactions[0].trace_id = MESSAGE; },
    r => { r.debit[0].description.compute_ph.exit_code = 37; },
    r => { r.transactions[0].description.action.result_code = 1; },
    r => { r.transactions[0].lt = '101'; },
    r => { r.transactions[0].in_msg.message_content.hash = DELIVERY; },
    r => { r.debit[0].out_msgs[0].message_content.hash = DEBIT; },
    r => { r.transactions[0].in_msg.opcode = '0x0f8a7ea5'; },
    r => { r.transactions[0].hash = MESSAGE; },
  ]) {
    const { responses, verify } = await enriched();
    change(responses);
    const receipt = await verify();
    assert.equal(receipt.state, 'PENDING', change.toString());
    assert.equal(receipt.scanComplete, false);
    assert.equal(receipt.a9Receipt, undefined);
  }
});

test('A9 scans through the final page before accepting one unique transfer', async () => {
  for (const { limit, maxPages, second, expected } of [
    { limit:1, maxPages:1, expected:'PENDING' },
    { limit:1, maxPages:2, expected:'CONFIRMED' },
    { limit:10, maxPages:1, second:{}, expected:'PENDING' },
    { limit:1, maxPages:3, second:{ transaction_hash:DELIVERY }, expected:'PENDING' },
    { limit:1, maxPages:3, second:{ transaction_aborted:true }, expected:'PENDING' },
    { limit:1, maxPages:3, second:{ amount:'101' }, expected:'PENDING' },
    { limit:1, maxPages:3, second:{ transaction_hash:DELIVERY, query_id:'43' }, expected:'CONFIRMED' },
  ]) {
    const { responses, verify } = await fixture();
    if (second) responses.index.push({ ...responses.index[0], ...second });
    const receipt = await verify(undefined, { limit, maxPages });
    assert.equal(receipt.state, expected);
    assert.equal(receipt.scanComplete, expected === 'CONFIRMED');
    if (expected !== 'CONFIRMED') assert.equal(receipt.a9Receipt, undefined);
  }
});

test('A9 payout stays pending with incomplete or inconsistent receipt data', async () => {
  const missing = [
    ({ transactions }) => transactions.splice(0),
    ({ transactions }) => { transactions[0].mc_block_seqno = 0; },
    ({ transactions }) => { transactions[0].account = SEND_WALLET; },
    ({ transactions }) => { transactions[0].description = { aborted: true }; },
    ({ transactions }) => { transactions[0].in_msg = { ...transactions[0].in_msg, bounced: true }; },
    async ({ transactions }) => { transactions[0].in_msg = { ...transactions[0].in_msg,
      message_content: { body: await internalTransferBody(99, '42') } }; },
    ({ index }) => { delete index[0].transaction_hash; index[0].trace_id = DEBIT; },
    ({ index }) => { index[0].transaction_aborted = true; },
    (resp) => { resp.network = -239; },
    (resp) => { resp.root = 'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk='; },
  ];
  for (const change of missing) {
    const { responses, verify } = await fixture();
    await change(responses);
    const result = await verify();
    assert.equal(result.state, 'PENDING', change.toString());
    assert.equal(result.txHash, undefined);
    assert.equal(result.scanIncomplete, true);
  }
});

for (const backend of ['memory', 'd1-sqlite']) {
  test(backend + ' missing proof stays unpaid-out, no cards or resend; final receipt completes exactly once', async () => {
    const options = { hotWalletAddress: HOT, jettonMasterAddress: MASTER, network: 'testnet', open: true };
    const db = backend === 'd1-sqlite' ? createSqliteD1(MIGRATIONS) : null;
    let cardJobs = 0;
    const engine = db ? new D1PresaleStore({ db, ...options }) : new PresaleHotWalletEngine({
      ...options, questCardEngine: { mintChestCards: async () => { cardJobs += 1; } },
    });
    const order = await engine.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
    await engine.ingestInbound({ txHash: 'aa'.repeat(32), utime: NOW + 1, finality: 'finalized',
      from: BUYER, to: HOT, valueNano: order.payTonNano, memo: order.memo }, NOW + 1);
    await engine.queueConfirmedPayouts(NOW + 1);
    let sends = 0;
    let evidence = false;
    const callbacks = {
      a9Broadcaster: async () => { sends += 1; return { txHash: BROADCAST }; },
      verifier: async (payout, options) => {
        if (options?.preflight) return { state: 'NOT_FOUND', scanComplete: true };
        if (!evidence) return { state: 'CONFIRMED', txHash: BROADCAST, scanComplete: true };
        return { state: 'CONFIRMED', txHash: DELIVERY, matchedQueryId: payout.queryId, scanComplete: true,
          a9Receipt: { chainId: '-3', master: MASTER, senderOwner: HOT, recipientOwner: BUYER, senderWallet: SEND_WALLET,
            recipientWallet: RECEIVE_WALLET, amountRaw: payout.amount, queryId: payout.queryId, messageHash: MESSAGE,
            senderTxHash: DEBIT, recipientTxHash: DELIVERY } };
      },
    };
    await engine.processPayouts(NOW + 2, callbacks);
    await engine.processPayouts(NOW + 3, callbacks);
    assert.equal((await engine.getOrder(order.orderId)).status, 'PAYOUT_SENT');
    assert.equal(sends, 1);
    const pending = (await engine.repo.listOpenPayouts())[0];
    assert.ok(pending);
    assert.equal(await engine.repo.completeA9(pending.payoutId, order.orderId, DELIVERY, null, NOW + 4), false);
    const jobs = async () => db ? (await db.prepare('SELECT COUNT(*) AS n FROM quest_card_chest_jobs WHERE order_id = ?')
      .bind(order.orderId).first()).n : cardJobs;
    assert.equal(await jobs(), 0);
    evidence = true;
    await engine.processPayouts(NOW + 5, callbacks);
    await engine.processPayouts(NOW + 6, callbacks);
    assert.equal((await engine.getOrder(order.orderId)).status, 'COMPLETED');
    assert.equal((await engine.getOrder(order.orderId)).payoutTxHash, DELIVERY);
    assert.equal((await engine.repo.getPayout(pending.payoutId)).txHash, DEBIT);
    assert.equal(await jobs(), 1);
    assert.equal(sends, 1);
  });
}

// Independent examples from docs/25. The transfer index and both wallet transactions are synthetic.
const paidChests = [
  ['chest_bronze',    '1050000000',   '1500000000000',    ['T2', 'T1', 'T1'],                   ['T2']],
  ['chest_silver',    '5050000000',   '8000000000000',    ['T2', 'T2', 'T2', 'T2', 'T2', 'T2'], ['T3']],
  ['chest_gold',      '10050000000',  '17500000000000',   ['T3', 'T2', 'T2', 'T2', 'T2'],       ['T3', 'T4']],
  ['chest_platinum',  '20050000000',  '37000000000000',   ['T3', 'T3', 'T3'],                   ['T4']],
  ['chest_diamond',   '100050000000', '195000000000000',  ['T4', 'T3', 'T3', 'T3', 'T3', 'T3'], ['T5']],
  ['chest_legendary', '500060000000', '1025000000000000', ['T4', 'T4', 'T4', 'T4', 'T4'],       ['T5']],
];

const fixed = {
  chest_bronze: { T2: 3 },
  chest_silver: { T3: 1, T2: 6 },
  chest_gold: { T3: 3, T2: 5 },
  chest_platinum: { T3: 7, T2: 4 },
  chest_diamond: { T4: 3, T3: 9 },
  chest_legendary: { T4: 20, T3: 5 },
};

async function checkDelivery(db, [skuId, payNano, amountRaw, guaranteed, bonus], withBonus = null) {
  const legacy = withBonus !== null;
  const store = new D1PresaleStore({ db, hotWalletAddress: HOT, jettonMasterAddress: MASTER, network: 'testnet', open: true });
  if (legacy) legacyCheckout(store);
  const vault = new D1QuestCardEngine({ db });
  const inventory = async () => (await vault.listUserCards(BUYER, {}, NOW + 100)).cards;
  const retry = nowSec => retryPaidChestCardJobs({ db, nowSec, ownerId: 'delivery-test',
    questCardEngine: { mintChestCards: (args, now) => vault.mintChestCards({ ...args, randomFn: () => legacy ? (withBonus ? 0 : 0.99) : assert.fail("fixed order drew a bonus") }, now) } });
  const create = () => store.createOrderIntent(BUYER, null, NOW, { skuId, idempotencyKey: 'checkout-test' });
  const order = await create();
  assert.equal((await create()).orderId, order.orderId);
  assert.equal(order.payTo, HOT);
  assert.equal(order.deliveryFeeNano, '60000000');
  assert.equal(order.payTonNano, payNano);
  assert.equal(BigInt(order.tonNano) + 60000000n, BigInt(payNano));
  assert.equal(order.totalA9Raw, amountRaw);
  const inbound = { txHash: 'aa'.repeat(32), utime: NOW + 1, finality: 'finalized',
    from: BUYER, to: HOT, valueNano: payNano, memo: order.memo };
  assert.equal((await store.ingestInbound(inbound, NOW + 1)).action, 'CONFIRM');
  await store.queueConfirmedPayouts(NOW + 1);
  const sends = [];
  let delivered = false;
  const callbacks = {
    a9Broadcaster: async instruction => {
      sends.push([instruction.recipient, String(instruction.jettonAmountRaw)]);
      return { txHash: BROADCAST };
    },
    verifier: async (payout, opts) => {
      if (opts?.preflight) return { state: 'NOT_FOUND', scanComplete: true };
      const { responses, verify } = await fixture(amountRaw, payout.queryId);
      if (!delivered) responses.transactions.length = 0;
      return verify(payout);
    },
  };
  await store.processPayouts(NOW + 2, callbacks);
  await store.processPayouts(NOW + 3, callbacks);
  await retry(NOW + 4);
  const readOrder = () => store.getOrder(order.orderId);
  assert.equal((await readOrder()).status, 'PAYOUT_SENT');
  assert.equal((await readOrder()).cardDeliveryStatus, null);
  assert.deepEqual(await inventory(), []);
  assert.deepEqual(sends, [[BUYER, amountRaw]]);

  delivered = true;
  await store.processPayouts(NOW + 5, callbacks);
  const paid = await readOrder();
  assert.equal(paid.payoutTxHash, DELIVERY);
  assert.equal(paid.status, 'COMPLETED');
  assert.equal(paid.cardDeliveryStatus, 'PENDING');
  assert.deepEqual(paid.issuedCards, []);
  await retry(NOW + 6);
  const fulfilled = await readOrder();
  assert.equal(fulfilled.cardDeliveryStatus, 'DONE');
  assert.equal(fulfilled.chestRewardVersion, legacy ? 'legacy-random-v1' : 'fixed-2x-v1');
  const expected = legacy ? [...guaranteed, ...(withBonus ? bonus : [])]
    : Object.entries(fixed[skuId]).flatMap(([tier, count]) => Array(count).fill(tier));
  const tiers = [...expected].sort();
  assert.deepEqual(fulfilled.issuedCards.map(c => c.tier).sort(), tiers);
  const cards = await inventory();
  if (!legacy) {
    const quota = cards.reduce((sum, card) => sum + BigInt(card.faceValueRaw), 0n);
    assert.equal(quota, 2n * BigInt(amountRaw));
    assert.equal(fulfilled.cardQuotaA9Raw, String(quota));
    assert.equal(cards.some(c => c.tier === 'T5'), false);
  } else assert.equal(fulfilled.cardQuotaA9Raw, null);
  assert.deepEqual(cards.map(c => c.tier).sort(), tiers);
  assert.equal(new Set(cards.map(c => c.cardId)).size, tiers.length);
  const readSlots = async () => (await db.prepare(
    `SELECT p.slot_index, p.card_id, p.status, p.tier, p.is_bonus,
            (SELECT COUNT(*) FROM quest_card_events e WHERE e.event_type='MINT' AND e.card_id=p.card_id) AS mints
       FROM quest_card_chest_drop_plans p WHERE p.order_id=? ORDER BY p.slot_index`,
  ).bind(order.orderId).all()).results;
  const slots = await readSlots();
  assert.equal(slots.length, expected.length);
  assert.deepEqual(slots.map(s => s.card_id).sort(), cards.map(c => c.cardId).sort());
  for (const [index, slot] of slots.entries()) {
    assert.equal(slot.slot_index, index);
    assert.equal(slot.status, 'MINTED');
    assert.equal(slot.mints, 1);
    assert.equal(slot.is_bonus, Number(legacy && index >= guaranteed.length));
    assert.equal(slot.tier, expected[index]);
    assert.equal(cards.find(c => c.cardId === slot.card_id).tier, slot.tier);
  }
  const serials = new Set();
  for (const card of cards) {
    assert.ok(card.cardId);
    assert.equal(card.ownerUserId, BUYER);
    assert.equal(card.ownerWalletKey, BUYER);
    assert.equal(card.sourceKind, 'CHEST');
    assert.equal(card.sourceRef, order.orderId);
    assert.equal(card.status, 'OWNED');
    if (['T4', 'T5'].includes(card.tier)) {
      assert.ok(Number.isInteger(card.serialNo) && card.serialNo > 0);
      const serial = card.tier + '-' + card.serialNo;
      assert.ok(!serials.has(serial));
      serials.add(serial);
    } else assert.equal(card.serialNo, null);
  }

  await store.ingestInbound(inbound, NOW + 7);
  await store.queueConfirmedPayouts(NOW + 8);
  await store.processPayouts(NOW + 9, callbacks);
  await retry(NOW + 100);
  assert.deepEqual(sends, [[BUYER, amountRaw]]);
  assert.deepEqual(await readSlots(), slots);
  assert.deepEqual(await inventory(), cards);
  assert.deepEqual(await readOrder(), fulfilled);
}

for (const sample of paidChests) for (const withBonus of [null, false, true]) {
  test(sample[0] + (withBonus === null ? ' fixed double' : withBonus ? ' legacy bonus' : ' legacy guaranteed') + ': receipt through D1 vault, then replay', async () => {
    await checkDelivery(createSqliteD1(MIGRATIONS), sample, withBonus);
  });
}

test('Miniflare D1: bronze checkout through buyer receipt, vault and replay', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('local Miniflare unavailable');
  t.after(() => local.dispose());
  await checkDelivery(local.db, paidChests[0]);
});

test('bronze: separate order and runner connections restart on one ledger without repeating a payout', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'a9-bronze-'));
  const file = join(dir, 'synthetic.sqlite');
  const api = createSqliteFileD1(file);
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const migration of MIGRATIONS) api.exec(readFileSync(new URL(migration, new URL('./helpers/test-env.mjs', import.meta.url)), 'utf8'));
  const options = { hotWalletAddress: HOT, jettonMasterAddress: MASTER, network: 'testnet', open: true };
  const store = new D1PresaleStore({ ...options, db: api });
  const order = await store.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze', idempotencyKey: 'bronze-restart' });
  assert.equal(order.payTonNano, '1050000000');
  const tx = { txHash: 'aa'.repeat(32), finality: 'finalized', utime: NOW + 1, valueNano: order.payTonNano,
    from: BUYER, to: HOT, memo: order.memo };
  const broadcasts = [];
  async function tick(offset, received) {
    const db = createSqliteFileD1(file);
    try {
      const cards = new D1QuestCardEngine({ db });
      const engine = new D1PresaleStore({ ...options, db, questCardEngine: {
        mintChestCards: (args, now) => cards.mintChestCards({ ...args, randomFn: () => 0.99 }, now),
      } });
      // Always replay the same transfer on a fresh connection. No network or signer is installed.
      const runner = new PresalePayoutRunner({ engine, execute: true, clockMs: () => (NOW + offset) * 1000,
        tonCenter: { fetchInboundTransfers: async () => [tx] },
        a9Broadcaster: async instruction => {
          broadcasts.push([instruction.orderId, instruction.recipient, String(instruction.jettonAmountRaw)]);
          return { txHash: BROADCAST };
        },
        payoutVerifier: async (payout, opts) => {
          if (opts?.preflight) return { state: 'NOT_FOUND', scanComplete: true };
          const { responses, verify } = await fixture('1500000000000', payout.queryId);
          if (!received) responses.transactions.length = 0;
          return verify(payout);
        },
      });
      const result = await runner.tick(NOW + offset);
      assert.deepEqual(result.errors, []);
      assert.equal(result.skipped, false);
    } finally { db.close(); }
  }
  const read = () => store.getOrder(order.orderId);
  for (const offset of [2, 5]) {
    await tick(offset, false);
    const waiting = await read();
    assert.equal(waiting.status, 'PAYOUT_SENT');
    assert.deepEqual(waiting.issuedCards, []);
    assert.equal(broadcasts.length, 1);
  }
  await tick(10, true);
  const done = await read();
  assert.equal(done.payoutTxHash, DELIVERY);
  assert.equal(done.status, 'COMPLETED');
  assert.equal(done.cardDeliveryStatus, 'DONE');
  assert.deepEqual(done.issuedCards.map(c => c.tier).sort(), ['T2', 'T2', 'T2']);
  await tick(150, true);
  assert.deepEqual(await read(), done);
  assert.deepEqual(broadcasts, [[order.orderId, BUYER, '1500000000000']]);
  assert.equal((await api.prepare('SELECT COUNT(*) AS n FROM presale_payouts').first()).n, 1);
  assert.equal((await api.prepare('SELECT COUNT(*) AS n FROM quest_cards').first()).n, 3);
});
