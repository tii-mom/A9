import assert from 'node:assert/strict';
import test from 'node:test';
import { readMainnetReferrals, readTestnetReferrals } from '../src/mainnet-referrals.mjs';
import { createApiRouter } from '../src/api.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { RC_STATUS_SUCCEEDED } from '../src/v17-finality-verifier.mjs';
import { WalletSessions } from '../src/wallet-sessions.mjs';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';

const address = n => '0:' + n.repeat(64);
const controller = address('1'), owner = address('2'), inviter = address('3');
const first = 1700000010;
const raw = '10000000000000'; // 10,000 A9 per test receipt, summed before applying the card tiers.

async function fixture(t, timestamps = [first]) {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const db = await createMigratedSqliteD1();
  const socialStore = new D1SocialStore({ db });
  const questCardEngine = new D1QuestCardEngine({ db });
  const sessions = new WalletSessions(db);
  const code = await sessions.referralCode({ walletKey:inviter, walletAddress:inviter }, '-3', first - 5);
  assert.match(code, /^[A-Z2-9]{6}$/);
  const amount = (BigInt(raw) * BigInt(timestamps.length)).toString();
  const round = { status:RC_STATUS_SUCCEEDED, stakeOpenAt:first - 10, stakeCloseAt:first + 86400,
    settledAt:first + 130000, totalStakeRaw:amount, rewardBudgetRaw:amount,
    qualifiedCandles:9, candleHash:'0x' + 'ab'.repeat(32) };
  const deposits = timestamps.map((timestamp,i) => ({
    roundId:1, owner, initiator:owner, queryKey:String(i + 1).padStart(12,'0'),
    timestamp, amountRaw:raw, lt:String(100 + i), txHash:(i + 1).toString(16).padStart(64,'0'),
  }));
  for (const [index, d] of deposits.entries()) {
    await db.prepare(`INSERT INTO quest_card_stake_intents
      (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,
       total_face_raw,stake_tx_hash,card_verified,status,signing_prepared_at,created_at,updated_at)
      VALUES (?,1,?,?,?,?,1,'T3',?,?,1,'VERIFIED',?,?,?)`)
      .bind('qsi_' + d.queryKey,owner,owner,owner,JSON.stringify(['card-' + index]),raw,
        String(index + 4).repeat(64),first - 3,first - 4,first + 100).run();
  }
  const reader = {
    getRound:async()=>round,
    getRoundEvents:async()=>({ complete:true, depositEvents:deposits, earlyExitEvents:[],
      settlementEvent:{...round,roundId:1,lt:'200',timestamp:round.settledAt,txHash:'0x' + 'cd'.repeat(32)} }),
    getTicketState:async()=>({roundId:1,owner,amountRaw:amount,exited:false}),
  };
  const router = createApiRouter({
    env:{ A9_ENVIRONMENT:'candidate', A9_NETWORK:'testnet', A9_ADMIN_TOKEN:'offline',
      A9_ROUND_CONTROLLER_ADDRESS:controller },
    questCardEngine, identityStore:{db}, socialStore, rewardChainReader:reader,
  });
  const settle = (extra = {}) => router({ method:'POST',pathname:'/api/admin/v17/stake-referral/settle',
    body:{roundId:1,...extra},headers:{'x-a9-admin-token':'offline'},nowSec:round.settledAt + 100 });
  // A current wallet attribution stores the resolved wallet. Legacy rows
  // can still store the six-character code and need a network-checked lookup.
  const bind = async (boundAt, legacy = false) => socialStore.bindReferral(owner,
    legacy ? code : await sessions.resolveReferralCode(code,'-3'),boundAt);
  const cards = async()=> (await db.prepare("SELECT card_id,tier,owner_wallet_key FROM quest_cards WHERE source_kind='STAKE_REFERRAL' ORDER BY card_id").all()).results;
  return { db,settle,bind,cards };
}

for (const [offset,expected] of [[-1,1],[0,1],[1,0],[130001,0]]) {
  test('candidate referral timing at deposit offset ' + offset + 's',async t=>{
    const f = await fixture(t);
    await f.bind(first + offset);
    const result = await f.settle();
    assert.equal(result.status,200,JSON.stringify(result.body.error));
    assert.equal(result.body.data.creditedCount,expected);
    const original = await f.cards();
    assert.equal(original.length,expected);
    if (expected) {
      assert.equal(original[0].tier,'T2');
      assert.equal(original[0].owner_wallet_key,inviter);
    }
    const replay = await f.settle();
    assert.equal(replay.status,200,JSON.stringify(replay.body.error));
    assert.equal(replay.body.data.creditedCount,0);
    assert.deepEqual(await f.cards(),original);
  });
}

test('only deposits made on or after the first binding count toward the candidate card reward',async t=>{
  const f = await fixture(t,[first,first + 10,first + 20]);
  await f.bind(first + 10);
  assert.equal((await f.settle({ boundAt:first - 1 })).status,400);
  const result = await f.settle();
  assert.equal(result.status,200,JSON.stringify(result.body.error));
  assert.equal(result.body.data.items[0].stakeRaw,'20000000000000');
  assert.equal((await f.cards()).length,2);
});

test('a wallet bound after a zero-credit settlement cannot collect on a replay',async t=>{
  const f = await fixture(t);
  const none = await f.settle();
  assert.equal(none.status,200);
  assert.equal(none.body.data.creditedCount,0);
  await f.bind(first + 130050);
  const retry = await f.settle();
  assert.equal(retry.status,200,JSON.stringify(retry.body.error));
  assert.equal(retry.body.data.creditedCount,0);
  assert.deepEqual(await f.cards(),[]);
});

test('an invalid binding time or a code from another network cannot issue candidate cards',async t=>{
  for (const mutation of ["UPDATE referrals SET bound_at=0","UPDATE referrals SET bound_at=1700000010000",
    "UPDATE referrals SET bound_at=1700000010.5","UPDATE referral_short_codes SET network='-239'"]) {
    const f = await fixture(t);
    await f.bind(first,true);
    f.db.exec(mutation);
    const result = await f.settle();
    assert.notEqual(result.status,200);
    assert.deepEqual(await f.cards(),[]);
  }
});

test('a valid historic testnet code resolves the inviter at the original binding time',async t=>{
  const f = await fixture(t);
  await f.bind(first,true);
  const result = await f.settle();
  assert.equal(result.status,200,JSON.stringify(result.body.error));
  assert.equal(result.body.data.creditedCount,1);
  assert.equal((await f.cards())[0].owner_wallet_key,inviter);
});

test('an unrelated unresolved code bound after the final deposit cannot block a zero-award replay', async t => {
  const f = await fixture(t);
  const initial = await f.settle();
  assert.equal(initial.status,200);
  assert.equal(initial.body.data.creditedCount,0);
  await f.bind(first + 1,true);
  f.db.exec('DELETE FROM referral_short_codes');
  const later = await f.settle();
  assert.equal(later.status,200);
  assert.equal(later.body.data.creditedCount,0);
  assert.deepEqual(await f.cards(),[]);
});

test('both networks apply a separate cutoff per wallet across 64-wallet batches', async () => {
  const db = await createMigratedSqliteD1();
  const eligible = Array.from({ length: 129 }, (_, i) => ({
    walletKey: '0:' + i.toString(16).padStart(64, '0'),
    through: first + 2 * i,
  }));
  await db.batch(eligible.map(({ walletKey, through }, i) =>
    db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(walletKey, inviter, through + (i % 3) - 1)));
  const prepare = db.prepare.bind(db);
  let reads = 0;
  db.prepare = sql => { reads++; return prepare(sql); };
  const candidate = await readTestnetReferrals(db, eligible);
  assert.equal(reads, 3);
  reads = 0;
  const mainnet = await readMainnetReferrals(db, eligible);
  assert.equal(reads, 3);
  assert.deepEqual(candidate, mainnet.referrals);
  assert.equal(candidate.size, 86);
  for (const [i, { walletKey, through }] of eligible.entries()) {
    assert.deepEqual(candidate.get(walletKey), i % 3 === 2 ? undefined :
      { wallet: inviter, boundAt: through + (i % 3) - 1 });
  }
});
