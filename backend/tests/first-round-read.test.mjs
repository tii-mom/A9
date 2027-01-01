import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/cf-worker.mjs';
import { createApiRouter } from '../src/api.mjs';
import { QuestCardEngine, QUEST_CARD_TIERS } from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { WalletSessions, SESSION_COOKIE } from '../src/wallet-sessions.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const origin = 'https://site.invalid';
const alice = '0:' + 'a'.repeat(64), bob = '0:' + 'b'.repeat(64);
const env = { A9_NETWORK: 'testnet', A9_ENVIRONMENT: 'local', A9_PROTOCOL_VERSION: 'v17.5',
  A9_PUBLIC_ORIGIN: origin, A9_ALLOWED_ORIGINS: origin, A9_TON_PROOF_DOMAINS: 'site.invalid',
  A9_JETTON_MASTER_ADDRESS: '0:' + '2'.repeat(64), A9_PRESALE_HOT_WALLET_ADDRESS: '0:' + '3'.repeat(64),
  A9_ROUND_CONTROLLER_ADDRESS: '0:' + '1'.repeat(64) };
const now = Math.floor(Date.now() / 1000);

function fixture() {
  const ps = { dataAvailable: true, poolRemainingRaw: '1', currentRoundId: 0, codeVerified: true };
  const first = { roundId: 1, controller: env.A9_ROUND_CONTROLLER_ADDRESS,
    protocolVersion: env.A9_PROTOCOL_VERSION, round: { status: 0 } };
  const stateStore = { getProtocolState: () => ps, getRound: () => first };
  const schedule = { published: true, plannedOpenAt: now + 604800, revision: 1, roundId: 1, network: env.A9_NETWORK };
  const read = async (input, options = {}) => {
    const route = createApiRouter({
      env: { ...env, A9_FIRST_ROUND_PLAN: JSON.stringify(input), ...options },
      stateStore,
      socialStore: { getWarmupRoundConfig() { assert.fail('planning must not inspect warmup'); } },
    });
    const result = await route({ method: 'GET', pathname: '/api/config', nowSec: now,
      query: { ...schedule, plannedOpenAt: now + 7, open: true, targetUsers: 500 } });
    assert.equal(result.status, 200);
    assert.equal(result.body.data.firstRoundReminder, undefined);
    return result.body.data.firstRound;
  };
  return { ps, first, schedule, read };
}

test('A9-01/04/05/06: only explicit, valid UTC plans are projected, withdrawal removes the date', async () => {
  const { schedule, read } = fixture();
  const pending = { ...schedule, enabled: true, serverTime: now, revision: 0, published: false, plannedOpenAt: null };
  assert.deepEqual(await read(), pending);
  assert.deepEqual(await read(null, { A9_FIRST_ROUND_PLAN: '{' }), pending);
  for (const bad of [{ roundId: 2 }, { network: 'mainnet' }, { revision: 0 }, { revision: 2.5 },
    { published: 'true' }, ...[0, -1, now * 1000, null, 'invalid', now + 0.1].map(plannedOpenAt => ({ plannedOpenAt }))]) {
    assert.deepEqual(await read({ ...schedule, ...bad }), pending);
  }
  assert.deepEqual(await read({ ...schedule, private: 'canary', targetUsers: 1, open: true }),
    { ...schedule, serverTime: now, enabled: true });
  const postponed = { ...schedule, revision: 2, plannedOpenAt: now + 605000 };
  assert.deepEqual(await read(postponed), { ...postponed, serverTime: now, enabled: true });
  assert.deepEqual(await read({ ...postponed, published: false, revision: 3 }), { ...pending, revision: 3 });
  assert.deepEqual(await read(schedule, { A9_FIRST_ROUND_PREPARATION: '0' }), { ...pending, enabled: false });
});

test('A9-07/09/35: only a verified, unopened first round can carry a preparation plan', async () => {
  const { ps, first, schedule, read } = fixture();
  ps.currentRoundId = 1;
  assert.equal((await read(schedule)).plannedOpenAt, schedule.plannedOpenAt);
  for (const status of [1, 2, 3, 4]) {
    first.round.status = status;
    assert.equal(await read(schedule), undefined);
    assert.deepEqual(await read(schedule, { A9_FIRST_ROUND_PREPARATION: '0' }), { enabled: false });
  }
  first.round.status = 0;
  first.controller = bob;
  assert.equal(await read(schedule), undefined);
  for (const id of [undefined, null, -1, 2, 25]) {
    ps.currentRoundId = id;
    assert.equal(await read(schedule), undefined);
    assert.equal(await read(schedule, { A9_FIRST_ROUND_PREPARATION: '0' }), undefined);
  }
  ps.currentRoundId = 0;
  ps.codeVerified = false;
  assert.equal(await read(schedule), undefined);
  ps.codeVerified = true;
  ps.dataAvailable = false;
  assert.equal(await read(schedule), undefined);
  ps.dataAvailable = true;
  ps.endAt = now;
  assert.equal(await read(schedule), undefined);
});

async function login(sessions, owner, purpose = 'cookie', network = '-3', time = now) {
  const issued = await sessions.issue(null, 'site.invalid', network, time);
  const challenge = await sessions.challenge(issued.payload, issued.browserToken, 'site.invalid', network, time);
  const { sessionToken } = await sessions.login(challenge, owner, time, null, { purpose });
  return purpose === 'cookie' ? { cookie: SESSION_COOKIE + '=' + sessionToken } : { authorization: 'Bearer ' + sessionToken };
}

test('A9-15/16/18/21: Web and Mini authenticated previews select only owned, unlocked cards, SQLite dump unchanged', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('external request'));
  const db = createSqliteD1(FRESH_SCHEMA);
  const sessions = new WalletSessions(db);
  const web = await login(sessions, alice);
  const mini = await login(sessions, bob, 'bearer');
  const wrongNetwork = await login(sessions, alice, 'cookie', '-239');
  const expired = await login(sessions, bob, 'bearer', '-3', now - 1000);
  const insert = db.prepare(`INSERT INTO quest_cards
    (card_id, owner_user_id, owner_wallet_key, tier, face_value_raw, source_kind, source_ref, status, locked_round_id, created_at, updated_at)
    VALUES(?,?,?,?,?,?,'private-order',?,?,?,?)`);
  const card = async (id, { owner = alice, key = owner, source = 'CHEST', status = 'OWNED', tier = 'T1',
    face = QUEST_CARD_TIERS[tier].faceValueRaw, locked = null } = {}) =>
    insert.bind('qc_' + String(id).padStart(12, '0'), owner, key, tier, face, source, status, locked, now, now).run();
  await card(1);
  await card(2);
  await card(3, { source: 'NEWBIE_FREE' });
  await card(4, { owner: bob, tier: 'T5' });
  await card(5, { key: bob });
  await card(6, { key: null });
  await card(7, { locked: 1 });
  await card(8, { source: '' });
  await card(9, { face: '100' });
  for (const [i, status] of ['LISTED', 'LOCKED_IN_ROUND', 'FROZEN', 'CONSUMED', 'FUSED_BURNED'].entries()) {
    await card(10 + i, { status });
  }
  await card(15, { source: 'NEWBIE_FREE', tier: 'T2' });
  await card(16, { source: 'SAMPLE' });
  const before = db.dump(), queries = [];
  const DB = { prepare(sql) { queries.push(sql); return db.prepare(sql); }, batch: db.batch };
  const claim = t.mock.method(D1QuestCardEngine.prototype, 'claimPendingWalletPromoJobs', async () => assert.fail('unexpected claim'));
  const release = t.mock.method(D1QuestCardEngine.prototype, '_releaseExpiredInventory', async () => assert.fail('unexpected release'));
  const read = async (headers, status = 200) => {
    const url = 'https://api.invalid/api/cards/preview?status=LISTED&userId=' + bob;
    const response = await worker.fetch(new Request(url, { headers: { origin, ...headers } }), { ...env, DB });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    const result = await response.json();
    assert.equal(response.status, status, result.error?.code);
    return result.data;
  };
  for (const headers of [{}, expired, wrongNetwork, { authorization: 'Bearer ' + web.cookie.split('=')[1] }]) await read(headers, 401);
  for (const headers of [web, mini]) {
    const res = await worker.fetch(new Request('https://api.invalid/api/auth/session', { headers: { origin, ...headers } }), { ...env, DB });
    assert.equal((await res.json()).data.authenticated, true);
  }
  const [a, b, again] = await Promise.all([read(web), read(mini), read(web)]);
  assert.deepEqual(a, again);
  assert.deepEqual(Object.keys(a), ['cards']);
  assert.deepEqual(a.cards.map(c => c.sourceKind).sort(), ['CHEST', 'CHEST', 'NEWBIE_FREE']);
  assert.equal(new Set(a.cards.map(c => c.cardId)).size, 3);
  assert.equal(b.cards.length, 1);
  assert.equal(b.cards[0].tier, 'T5');
  for (const [owner, result] of [[alice, a], [bob, b]]) {
    for (const c of result.cards) {
      assert.equal(c.ownerWalletKey, owner);
      assert.equal(c.ownerUserId, owner);
      assert.equal(c.status, 'OWNED');
      assert.equal(c.lockedRoundId, null);
      assert.equal(c.faceValueRaw, QUEST_CARD_TIERS[c.tier].faceValueRaw);
    }
    assert.doesNotMatch(JSON.stringify(result), /private-order|sourceRef|promo|voucher|intent|session/i);
  }
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(release.mock.callCount(), 0);
  assert.ok(queries.length > 0 && queries.every(sql => /^\s*SELECT\b/i.test(sql)));
  assert.equal(db.dump(), before);
  t.diagnostic('SQLite fixture: ' + JSON.parse(before).length + ' tables, ' + queries.length + ' reads, zero writes');
});

test('A9-18: preview leaves expired intents alone while the normal inventory read still reconciles them', async () => {
  const engine = new QuestCardEngine();
  const sessions = new WalletSessions();
  const headers = await login(sessions, alice);
  const principal = { userId: alice, walletAddress: alice };
  const pass = await engine.mintCard({ ...principal, tier: 'T2' }, now - 2000);
  const intent = await engine.createStakeIntent({ ...principal, cardIds: [pass.cardId], roundId: 1 }, now - 1900);
  const route = createApiRouter({ env, walletSessions: sessions, questCardEngine: engine });
  const result = await route({ method: 'GET', pathname: '/api/cards/preview', headers, nowSec: now });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.data.cards, []);
  assert.equal(engine.stakeIntents.get(intent.intentId).status, 'PENDING');
  assert.equal(engine.cards.get(pass.cardId).status, 'LOCKED_IN_ROUND');
  await engine.listUserCards(alice, {}, now);
  assert.equal(engine.stakeIntents.get(intent.intentId).status, 'EXPIRED');
  assert.equal(engine.cards.get(pass.cardId).status, 'OWNED');
});
