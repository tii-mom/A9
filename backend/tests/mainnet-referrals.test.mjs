import test from 'node:test';
import assert from 'node:assert/strict';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';
import { readMainnetReferrals } from '../src/mainnet-referrals.mjs';
import { addressAliases } from '../src/ton-address.mjs';

const owner = '0:' + 'fe'.repeat(32);
const inviter = '0:' + 'ef'.repeat(32);

test('legacy uppercase raw and both base64 spellings map to one wallet and conflicting aliases stop review', async () => {
  const db = await createMigratedSqliteD1();
  const read = () => readMainnetReferrals(db, [{walletKey:owner}]);
  const aliases = addressAliases(owner);
  const spellings = new Set([...aliases, owner.toUpperCase(),
    ...aliases.map(a => a.replaceAll('-', '+').replaceAll('_', '/'))]);
  assert.ok(spellings.size > aliases.length + 1);
  for (const alias of spellings) {
    db.exec('DELETE FROM referrals');
    await db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(alias,inviter,42).run();
    assert.deepEqual((await read()).referrals.get(owner),{wallet:inviter,boundAt:42});
  }
  await db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(owner,owner,41).run();
  await assert.rejects(read(),{code:'REFERRER_UNRESOLVED'});
});

test('one indexed lookup and atomic check per 64 wallets covers missing rows in the last group', async () => {
  const db = await createMigratedSqliteD1();
  const eligible = Array.from({length:129},(_,i) => ({walletKey:'0:' + i.toString(16).padStart(64,'0')}));
  const insert = ({walletKey}) => db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(walletKey,inviter,42);
  await db.batch(eligible.slice(0,-1).map(insert));
  const prepare = db.prepare.bind(db);
  let reads = 0;
  db.prepare = sql => { reads++; return prepare(sql); };
  const {referrals,guards} = await readMainnetReferrals(db, eligible);
  assert.equal(reads,3);
  assert.equal(referrals.size,128);
  assert.equal(guards.length,3);
  const check = async () => Promise.all(guards.map(async ({predicate,args}) =>
    (await prepare('SELECT '+predicate+' AS ok').bind(...args).first()).ok));
  assert.deepEqual(await check(),[1,1,1]);
  await insert(eligible.at(-1)).run();
  assert.deepEqual(await check(),[1,1,0]);
});
