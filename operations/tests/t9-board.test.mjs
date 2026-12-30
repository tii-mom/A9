import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBoardExporter, isConfirmed, mondayUTC } from '../t9-board.mjs';
import { sampleSource } from '../t9-board-sample.mjs';
import { addressAliases } from '../../backend/src/ton-address.mjs';

const {privateKey, publicKey} = generateKeyPairSync('ed25519');
const start = Date.parse('2026-12-28T00:00:00Z'), end = Date.parse('2027-01-04T00:00:00Z');
const a = {id: 'T-1005', name: '潮汐社', avatar: 16, verified: true, public: true};
const b = {...a, id: 'TM-Y', name: '云端'};
const event = {kind: 'challenge', account: 'local', teamId: a.id, joinedAt: start - 9,
  startedAt: start - 3, confirmedAt: start, valid: true, result: 'loss', verifiedAtStart: true};
const source = (changes = [{}], asOf = start + 20) => ({
  teams: [a, b], complete: true, asOf, events: changes.map(change => ({...event, ...change}))
});
const exportAt = now => createBoardExporter(privateKey, () => now);
const decode = envelope => JSON.parse(Buffer.from(JSON.parse(envelope).payload, 'base64'));
const counts = (changes, at) => {
  const data = source(changes, at);
  return decode(exportAt(data.asOf)(data).envelope).teams.map(team => team.count);
};

test('T9 sample: deterministic UTF-8 signature, 60k replays and switches, 20k accounts, 1k squads', () => {
  const data = sampleSource(start), publish = exportAt(start);
  const {envelope, report} = publish(data);
  assert.deepEqual(report, {records: 60_000, uniqueAccounts: 20_000, incompatibleTeams: 0,
    publicTeams: 1_000, publicAccounts: 20_000});
  assert.equal(publish({...data, teams: data.teams.reverse(), events: data.events.reverse()}).envelope, envelope);
  const wrapper = JSON.parse(envelope), board = decode(envelope);
  assert.deepEqual(Object.keys(wrapper), ['payload', 'signature']);
  assert.deepEqual(Object.keys(board), ['version', 'source', 'weekStart', 'weekEnd', 'asOf', 'teams']);
  assert.deepEqual(Object.keys(board.teams[0]), ['id', 'name', 'avatar', 'count']);
  assert.deepEqual(board.teams.find(t => t.id === a.id), {id: a.id, name: a.name, avatar: a.avatar, count: 11});
  assert.equal(Math.max(...board.teams.map(row => row.count)), 10_000);
  assert.equal(board.teams.filter(t => t.count === 11).length, 10);
  assert.equal(board.teams.filter(t => t.count === 10).length, 989);
  const bytes = Buffer.from(wrapper.payload, 'base64'), sig = Buffer.from(wrapper.signature, 'base64');
  assert.equal(sig.length, 64);
  assert.ok(verify(null, bytes, publicKey, sig));
  assert.ok(!verify(null, Buffer.from(wrapper.payload), publicKey, sig));
  assert.ok(!bytes.includes('sample-'));
});

test('UTC Monday cutoff, confirmed losses and wins, launch team and stable ties', () => {
  assert.equal(mondayUTC(end - 1), start);
  assert.equal(mondayUTC(end), end);
  const cross = [{confirmedAt: start - 1}, {}, {account: 'two', confirmedAt: end - 1, result: 'win'},
    {confirmedAt: end, teamId: b.id}];
  assert.deepEqual(counts(cross, start), [1, 0]);
  assert.deepEqual(counts(cross, end - 1), [2, 0]);
  assert.deepEqual(counts(cross, end), [0, 1]);
  assert.deepEqual(counts([{teamId: b.id, startedAt: start - 5, confirmedAt: start + 1}, {}, {}]), [1, 0]);
  assert.deepEqual(counts([{}, {teamId: b.id, startedAt: start - 5}]), [0, 1]);
  assert.deepEqual(counts([{teamId: b.id}, {}]), [1, 0]);
  const keys = addressAliases('0:'+'ab'.repeat(32));
  assert.ok(keys.length>1);
  assert.deepEqual(counts(keys.map((account,i)=>({account,teamId:i?b.id:a.id}))), [1, 0]);
  assert.deepEqual(counts([{teamId: null}, {joinedAt: start}, {verifiedAtStart: false}, {valid: false},
    ...['aborted', 'quit', 'early_exit', 'invalid', 'pending', 'unsettled'].map(result => ({result})),
    ...['join', 'card', 'invite', 'click'].map(kind => ({kind}))]), [0, 0]);
  assert.ok(isConfirmed({...event, teamId: null}));
  assert.ok(!isConfirmed({...event, account: ''}));
});

test('no team or unverified at launch is ineligible, a verified private team consumes the week', () => {
  const later = {confirmedAt: start + 1};
  for (const earlier of [{teamId: null, joinedAt: null}, {teamId: b.id, verifiedAtStart: false},
    {teamId: b.id, joinedAt: start}, {teamId: b.id, valid: false}]) {
    assert.deepEqual(counts([later, earlier, later, earlier]), [1, 0]);
  }
  const privateFirst = {teamId: b.id};
  const data = source([later, privateFirst, later, privateFirst]);
  data.teams = [a, {...b, public: false}];
  const {report, envelope} = exportAt(data.asOf)(data);
  assert.equal(report.uniqueAccounts, 1);
  assert.equal(report.publicAccounts, 0);
  assert.equal(decode(envelope).teams[0].count, 0);
});

test('global deduplication precedes publication permission, compatibility and privacy checks', () => {
  const data = source([{teamId: b.id}, {confirmedAt: start + 1},
    {account: 'two', teamId: 'legacy'}, {account: 'two', confirmedAt: start + 1},
    {account: 'three', teamId: 'G-2'}, {account: 'three', confirmedAt: start + 1},
    {account: 'four', telegramId: 8877665, amount: 123, referrerId: 'hidden'}]);
  data.teams = [{...a, wallet: 'hidden', members: ['local'], chatId: -10012345678},
    {...b, public: false}, {...a, id: 'legacy'}, {...a, id: 'G-2', verified: false}];
  const {envelope, report} = exportAt(data.asOf)(data);
  assert.deepEqual(report, {records: 7, uniqueAccounts: 4, incompatibleTeams: 1, publicTeams: 1, publicAccounts: 1});
  assert.deepEqual(decode(envelope).teams, [{id: a.id, name: a.name, avatar: a.avatar, count: 1}]);
});

test('no false zero when records are incomplete or precision cannot prove membership', () => {
  const publish = exportAt(start + 20);
  for (const patch of [{complete: false}, {complete: undefined}, {events: null}, {teams: []}])
    assert.throws(() => publish({...source(), ...patch}), /INCOMPLETE_SOURCE/);
  assert.throws(() => publish(source([{joinedAt: event.startedAt}, {joinedAt: null}, {confirmedAt: null},
    {account: ''}, {verifiedAtStart: undefined}, {startedAt: start / 1000}, {teamId: undefined},
    {valid: undefined}, {kind: undefined}])), /UNPROVEN_RECORDS:9/);
  for (const missing of [{valid: undefined}, {valid: 1}, {result: undefined}, {result: 'unknown'},
    {joinedAt: event.startedAt}, {verifiedAtStart: undefined}]) {
    const uncertain = {teamId: b.id, ...missing};
    assert.throws(() => publish(source([{confirmedAt: start + 1}, uncertain])), /UNPROVEN_RECORDS:1/);
  }
  assert.deepEqual(counts([]), [0, 0]); // Explicitly complete coverage and no events.
});

test('block duplicates, non-public names, invalid avatars and oversized sets without truncation', () => {
  const withTeams = teams => exportAt(start + 20)({...source(), teams});
  assert.throws(() => withTeams([a, a]), /DUPLICATE/);
  for (const name of ['@bot', 'TG ID', '123 456', '群号', 'ｗａｌｌｅｔ', 'abc\u200b', 'a'.repeat(33), '💳 0xDEadBEef'])
    assert.throws(() => withTeams([{...a, name}]), /UNSAFE/);
  for (const avatar of [1, 21, 2.5, '10']) assert.throws(() => withTeams([{...a, avatar}]), /UNSAFE/);
  const teams = Array.from({length: 10_001}, (_, i) => ({...a, id: 'TEAM-' + i}));
  assert.throws(() => withTeams(teams), /OVERSIZED/);
  assert.equal(withTeams(teams.slice(0, -1)).report.publicTeams, 10_000);
});

test('export clock: reject future, exact 60 minutes, week rollover, rollback and same-time changes', () => {
  const publish = exportAt(start + 20);
  assert.throws(() => createBoardExporter(publicKey), /ED25519/);
  assert.throws(() => publish(source([], start + 21)), /FUTURE/);
  assert.throws(() => exportAt(start + 3_600_000)(source([], start)), /STALE/);
  assert.throws(() => exportAt(end)(source([], end - 1)), /STALE/);
  publish(source());
  assert.throws(() => publish(source([], start + 19)), /ROLLBACK/);
  assert.throws(() => publish(source([])), /CONFLICT/);
});

// Opt in only. No T9 module is needed in normal A9 builds or CI.
if (process.env.T9_FEED_MODULE) test('T9 createFeed: concurrent reads, tamper, wrong key, expiry, rollover, rollback and recovery', async t => {
  const {createFeed} = await import(process.env.T9_FEED_MODULE);
  const base = fileURLToPath(new URL('../../output/t9-rc2/board/', import.meta.url));
  await mkdir(base, {recursive: true});
  const dir = await mkdtemp(join(base, '.reader-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'sample.json');
  let now = start + 30;
  const read = createFeed({file, now: () => now, publicKey: publicKey.export({type: 'spki', format: 'pem'})});
  async function replace(bytes) {
    await writeFile(file + '.next', bytes);
    await rename(file + '.next', file);
  }
  const unavailable = /签名周榜暂不可用/;
  await assert.rejects(read, unavailable);
  const data = sampleSource(start + 20);
  const {envelope} = exportAt(now)(data);
  await replace(envelope);
  const batch = await Promise.all(Array.from({length: 32}, read));
  assert.ok(batch.every(row => row === batch[0]));
  assert.deepEqual(batch[0], decode(envelope));
  const valid = JSON.parse(envelope);
  function signedText(text) {
    const bytes = Buffer.from(text);
    return JSON.stringify({payload: bytes.toString('base64'), signature: sign(null, bytes, privateKey).toString('base64')});
  }
  const next = exportAt(now)(source([{}], start + 21)).envelope;
  const board = decode(next);
  for (const bad of [
    JSON.stringify({...valid, payload: JSON.parse(next).payload}),
    createBoardExporter(generateKeyPairSync('ed25519').privateKey, () => now)(source([{}], start + 21)).envelope,
    exportAt(now)(source([], start + 19)).envelope, exportAt(now)(source([])).envelope,
    exportAt(now + 1)(source([], now + 1)).envelope,
    JSON.stringify({...JSON.parse(next), wallet: 'hidden'}),
    signedText(JSON.stringify({...board, unknown: true})),
    signedText(JSON.stringify({...board, teams: [{...board.teams[0], chatId: 7}]})),
    signedText('{"version":1,' + JSON.stringify(board).slice(1)),
    next.padEnd(4 * 1024 * 1024 + 1)
  ]) {
    await replace(bad);
    await assert.rejects(read, unavailable);
  }
  await replace(envelope);
  assert.deepEqual(await read(), batch[0]);
  await replace(next);
  assert.deepEqual(await read(), board);
  now = start + 21 + 3_600_001;
  await assert.rejects(read, unavailable);
  now = end - 1;
  await replace(exportAt(now)(source([], now)).envelope);
  await read();
  now = end;
  await assert.rejects(read, unavailable);
  await replace(exportAt(now)(source([{confirmedAt: now}], now)).envelope);
  assert.equal((await read()).weekStart, new Date(end).toISOString());
});
