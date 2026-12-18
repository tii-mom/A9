import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { createD1HttpClient, isReadOnlySql } from '../src/d1-http-client.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = '0:' + '11'.repeat(32);
const WALLET = '0:' + 'ab'.repeat(32);
const NOW = 1_700_000_000;

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

for (const source of ['FREE_TIER', 'WARMUP_ROUND']) {
  for (const oldFails of [false, true]) {
    test(`P1-1: ${source} stale opener ${oldFails ? 'rollback' : 'completion'} cannot overwrite takeover generation`, async (t) => {
      const db = createSqliteD1(FRESH_SCHEMA);
      const qce = new D1QuestCardEngine({ db });
      const gates = [deferred(), deferred()];
      const entered = [deferred(), deferred()];
      t.after(() => gates.forEach((gate) => gate.resolve()));
      let calls = 0;
      const slowQce = { getPromoQuota: (...args) => qce.getPromoQuota(...args), async issuePromoCards(args, nowSec) {
        const index = calls++;
        entered[index].resolve();
        await gates[index].promise;
        if (index === 0 && oldFails) throw new Error('old request failed after takeover');
        return qce.issuePromoCards(args, nowSec);
      } };
      const chests = new D1ChestEngine({ db, questCardEngine: slowQce });
      let chestId;
      let nextId = null;
      if (source === 'FREE_TIER') {
        const starter = await chests.claimStarterBronzeChests({ userId: WALLET, walletAddress: WALLET }, 1000);
        chestId = starter.chests[0].chestId;
        nextId = starter.chests[1].chestId;
      } else {
        const warmup = await chests.ensureWarmupRoundChest({ userId: WALLET, walletAddress: WALLET,
          roundId: 1, validInvites: 3, config: { minInvites: 3 } }, 1000);
        chestId = warmup.chest.chestId;
      }
      const open = (nowSec) => chests.openChest({ chestId, userId: WALLET, walletAddress: WALLET,
        warmupConfig: { minInvites: 3 } }, nowSec).then(value => ({ value }), error => ({ error }));
      const oldRequest = open(1001);
      await entered[0].promise;
      const takeover = open(1062);
      await entered[1].promise;
      assert.equal((await chests.getChest(chestId)).updatedAt, 1062);

      gates[0].resolve();
      const stale = await oldRequest;
      assert.ok(stale.error, 'stale terminal UPDATE must report failure');
      if (oldFails) assert.match(stale.error.message, /old request failed/);
      else assert.equal(stale.error.code, 'CONCURRENT_OPEN');
      const stillOwned = await chests.getChest(chestId);
      assert.equal(stillOwned.status, 'OPENING');
      assert.equal(stillOwned.updatedAt, 1062, 'old catch must leave the new generation untouched');
      assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM chest_open_credits WHERE chest_id = ?').bind(chestId).first()).n, 0);
      if (nextId) assert.equal((await chests.getChest(nextId)).status, 'LOCKED', 'stale request must not unlock the next chest');

      gates[1].resolve();
      const winner = await takeover;
      assert.ifError(winner.error);
      assert.equal(winner.value.chest.status, 'OPENED');
      assert.equal(winner.value.chest.updatedAt, 1062);
      assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM chest_open_credits WHERE chest_id = ?').bind(chestId).first()).n, 1);
      const issued = await db.prepare('SELECT COUNT(*) AS n FROM quest_cards WHERE source_ref = ?').bind(chestId).first();
      assert.equal(issued.n, winner.value.issuedCards.length, 'promo idempotency must prevent duplicate cards');
      assert.ok(issued.n > 0);
      if (nextId) assert.notEqual((await chests.getChest(nextId)).status, 'LOCKED');
    });
  }
}

async function queuePayout(engine) {
  const order = await engine.createOrderIntent(WALLET, null, NOW, { skuId: 'chest_bronze' });
  await engine.ingestInbound({ txHash: 'stage0-inbound', finality: 'finalized', from: WALLET,
    to: HOT, valueNano: order.payTonNano, memo: order.memo }, NOW + 1);
  await engine.queueConfirmedPayouts(NOW + 2);
  return (await engine.repo.listOpenPayouts())[0];
}

test('P2-1: optional missing runner_leases skips renew and release while processing payouts', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const engine = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true, requireRunnerLease: false });
  const payout = await queuePayout(engine);
  db.exec('DROP TABLE runner_leases');
  let renewCalls = 0;
  let releaseCalls = 0;
  engine.repo.renewRunnerLease = async () => { renewCalls += 1; throw new Error('must not renew absent table'); };
  engine.repo.releaseRunnerLease = async () => { releaseCalls += 1; throw new Error('must not release absent table'); };
  const result = await engine.processPayouts(NOW + 3, { a9Broadcaster: async () => ({ txHash: 'stage0-paid' }) });
  assert.equal(result.broadcast, 1);
  assert.equal(result.skipped, false);
  assert.deepEqual(result.errors, []);
  assert.equal(renewCalls, 0);
  assert.equal(releaseCalls, 0);
  assert.equal((await engine.repo.getPayout(payout.payoutId)).status, 'SENT');
});

test('P2-1: required missing runner_leases fails closed before listing or broadcasting payouts', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const engine = new D1PresaleStore({ db, hotWalletAddress: HOT, requireRunnerLease: true });
  db.exec('DROP TABLE runner_leases');
  engine.repo.listOpenPayouts = async () => { throw new Error('must not list without required lease'); };
  await assert.rejects(engine.processPayouts(NOW), { code: 'MIGRATION_0028_REQUIRED' });
});

for (const backend of ['memory', 'd1']) {
  test(`P2-1: ${backend} same-instance processPayouts reentry uses distinct lease owners`, async (t) => {
    const engine = backend === 'memory' ? new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true })
      : new D1PresaleStore({ db: createSqliteD1(FRESH_SCHEMA), hotWalletAddress: HOT, open: true });
    await queuePayout(engine);
    const entered = deferred();
    const finish = deferred();
    t.after(() => finish.resolve());
    const owners = [];
    const acquire = engine.repo.acquireRunnerLease.bind(engine.repo);
    engine.repo.acquireRunnerLease = async (...args) => { owners.push(args[1]); return acquire(...args); };
    const first = engine.processPayouts(NOW + 3, { a9Broadcaster: async () => {
      entered.resolve();
      await finish.promise;
      return { txHash: 'stage0-paid' };
    } });
    await entered.promise;
    const second = await engine.processPayouts(NOW + 3, {
      a9Broadcaster: async () => { throw new Error('reentrant invocation must not broadcast'); },
    });
    assert.equal(second.skipped, true);
    assert.equal(second.broadcast, 0);
    assert.equal(owners.length, 2);
    assert.notEqual(owners[0], owners[1]);
    assert.ok(owners.every(owner => owner.startsWith(engine.instanceId + '_')));
    finish.resolve();
    assert.equal((await first).broadcast, 1);
    const third = await engine.processPayouts(NOW + 4, { verifier: async (p) => confirmedA9Fixture(p, HOT) });
    assert.equal(third.skipped, false, 'lease must be released under the acquired invocation owner');
    assert.equal(third.confirmed, 1);
  });
}

test('P2-3: PRAGMA statements, including assignments and write pragmas without equals, never auto-retry', async () => {
  const pragmas = ['PRAGMA user_version = 2', 'PRAGMA user_version(2)', 'PRAGMA journal_mode(WAL)',
    'PRAGMA optimize', 'PRAGMA wal_checkpoint(TRUNCATE)', 'PRAGMA incremental_vacuum',
    '/* prefix */ PRAGMA foreign_keys = ON', 'PRAGMA table_info(user_chests)', 'PRAGMA integrity_check'];
  for (const sql of pragmas) {
    assert.equal(isReadOnlySql(sql), false, sql);
    for (const failure of ['http', 'network']) {
      let attempts = 0;
      const client = createD1HttpClient({ accountId: 'acc', databaseId: 'db', apiToken: 'fixture',
        fetchImpl: async () => {
          attempts += 1;
          if (failure === 'network') throw new Error('connection reset after possible commit');
          return { ok: false, status: 502, async json() { return null; } };
        } });
      await assert.rejects(client.prepare(sql).run(), /502|connection reset/);
      assert.equal(attempts, 1, `${failure}: ${sql}`);
    }
  }
});

test('P2-3: mixed SELECT and PRAGMA batch never replays; ordinary SELECT still retries', async () => {
  let attempts = 0;
  const client = createD1HttpClient({ accountId: 'acc', databaseId: 'db', apiToken: 'fixture',
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 502, async json() { return null; } };
      return { ok: true, status: 200, async json() {
        return { success: true, result: [{ success: true, results: [{ ok: 1 }] }] };
      } };
    } });
  await assert.rejects(client.batch([client.prepare('SELECT 1'), client.prepare('PRAGMA optimize')]), /502/);
  assert.equal(attempts, 1);
  attempts = 0;
  assert.deepEqual(await client.prepare('-- read\nSELECT 1 AS ok;').first(), { ok: 1 });
  assert.equal(attempts, 2);
  assert.equal(isReadOnlySql('EXPLAIN QUERY PLAN SELECT 1'), true);
  assert.equal(isReadOnlySql('SELECT 1; PRAGMA optimize'), false);
});
