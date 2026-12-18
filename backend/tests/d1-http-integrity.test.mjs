import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1HttpClient, createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';

const client = (fetchImpl) => createD1HttpClient({
  apiBase: 'https://db.invalid', apiToken: 'fixture', accountId: 'local', databaseId: 'synthetic', fetchImpl,
});
const response = (result, fields = {}) => ({
  ok: true, status: 200, async json() { return { success: true, result, ...fields }; },
});
const write = (changes = 1) => ({ success: true, results: [], meta: { changes } });
const sent = (db) => new D1PresaleRepo({ db }).markPayoutSent('p', 'A9', 'o', null, 'test-hash', 100);

test('出款与订单两条更新缺少一条回执时，不能向调用方报告成功', async () => {
  let calls = 0;
  const db = client(async (_, init) => {
    calls++;
    assert.equal(JSON.parse(init.body).batch.length, 2);
    return response([write()]);
  });
  await assert.rejects(sent(db), /result count/);
  assert.equal(calls, 1);
});

test('拒绝多余、空白、矛盾和失败的批量回执，保留明确的数据库错误', async () => {
  for (const reply of [
    response([]), response([write(), write(), write()]), response([write(), null]),
    response([write(), { ...write(), success: undefined }]), response([write(), { ...write(), success: 'false' }]),
    response([write(), { ...write(), error: 'failed' }]), response([write(), write()], { success: 'false' }),
    response([write(), { ...write(), errors: [{ message: 'failed' }] }]),
    response([write(), write()], { errors: [{ message: 'failed' }] }),
  ]) {
    await assert.rejects(sent(client(async () => reply)), /D1/);
  }
  await assert.rejects(sent(client(async () => response([write(), { success: false, error: 'constraint failed' }]))),
    /constraint failed/);
});

test('写入必须返回真实的变更行数，零行保留原来的业务判断', async () => {
  for (const changes of [undefined, null, true, '1', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const db = client(async () => response([{ ...write(), meta: { changes } }, write()]));
    await assert.rejects(sent(db), /changes/);
  }
  assert.equal(await sent(client(async () => response([write(0), write(0)]))), false);
  assert.equal(await sent(client(async () => response([write(), write()]))), true);
});

test('单条查询缺失结果不能被当作空库存或查无记录', async () => {
  for (const result of [[], [null], [{ success: true }], [{ success: true, results: {} }],
    [{ success: true, results: [null] }], [write(), write()]]) {
    const stmt = client(async () => response(result)).prepare('SELECT * FROM example');
    await assert.rejects(stmt.first(), /D1/);
    await assert.rejects(stmt.all(), /D1/);
  }
  const empty = client(async () => response([{ success: true, results: [] }]));
  assert.equal(await empty.prepare('SELECT 1 WHERE 0').first(), null);
});

test('模拟提交后断线、超时、响应截断和网关失败，混合写入只发送一次，显式回读可见已提交', async () => {
  for (const fault of ['connection', 'timeout', 'json', 'gateway']) {
    let total = 0;
    const db = client(async (_, init) => {
      if (!JSON.parse(init.body).batch) return response([{ success: true, results: [{ total }] }]);
      total += 1;
      if (fault === 'connection') throw Error('connection reset');
      if (fault === 'timeout') throw new DOMException('timeout', 'TimeoutError');
      if (fault === 'json') return { ok: true, status: 200, json: async () => { throw new SyntaxError('truncated'); } };
      return { ok: false, status: 503, json: async () => null };
    });
    await assert.rejects(db.batch([db.prepare('SELECT total FROM fixture'), db.prepare('UPDATE fixture SET total = total+1')]));
    assert.deepEqual(await db.prepare('SELECT total FROM fixture').first(), { total: 1 });
  }
});

test('写请求不允许底层 fetch 在重定向时自动再次提交', async () => {
  let redirect;
  const db = client(async (_, init) => {
    redirect = init.redirect;
    return response([write()]);
  });
  await db.prepare('UPDATE fixture SET total = total+1').run();
  assert.equal(redirect, 'error');
});

async function requireConfirmedReads(db) {
  const [jobs,cards] = await db.batch([
    db.prepare("SELECT 'completed' AS status"),
    db.prepare("SELECT 'T2' AS tier"),
  ]);
  assert.equal(jobs.success,true);
  assert.equal(cards.success,true);
  assert.deepEqual(jobs.results,[{status:'completed'}]);
  assert.deepEqual(cards.results,[{tier:'T2'}]);
}

test('verified HTTP readbacks retain the success flags required by card delivery reconciliation', async () => {
  const batch = [{success:true,results:[{status:'completed'}]},{success:true,results:[{tier:'T2'}]}];
  await requireConfirmedReads(client(async () => response(batch)));
  await assert.rejects(requireConfirmedReads(client(async () => response([batch[0],{results:batch[1].results}]))),
    /unconfirmed status/);
});

test('standalone SQLite exposes the same confirmed batch and single-statement results as D1', async () => {
  const db = createSqliteFileD1(':memory:');
  try {
    await requireConfirmedReads(db);
    db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY)');
    assert.equal((await db.prepare('INSERT INTO probe VALUES (1)').run()).success,true);
    await assert.rejects(db.batch([db.prepare('INSERT INTO probe VALUES (2)'),db.prepare('INSERT INTO probe VALUES (1)')]));
    assert.deepEqual(await db.prepare('SELECT * FROM probe').first(),{id:1});
    assert.deepEqual((await db.prepare('SELECT * FROM probe').all()).results,[{id:1}]);
  } finally { db.close(); }
});
