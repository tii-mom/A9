import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSimulatedFlow } from '../drill-flow.mjs';
import { runDailyReport, collectDailyReport } from '../daily-report.mjs';

test('offline full-flow drill covers order, payment, delivery, cards, reconcile, failure recovery, backup/restore and daily report', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-drill-test-'));
  const result = await runSimulatedFlow({ workDir: dir });
  assert.equal(result.ok, true);
  for (const stage of ['order_created', 'payment_confirmed', 'a9_payout_broadcast',
    'failure_injected', 'failure_detected_by_reconcile', 'recovered', 'cards_minted',
    'reconcile_clean', 'backup_verified', 'restore_verified', 'daily_report_generated']) {
    assert.ok(result.stages.includes(stage), `missing stage ${stage}`);
  }
  assert.equal(result.cards, 3);
  assert.equal(result.sends, 1, 'recovery must not rebroadcast the payout');
  assert.deepEqual(result.summary.failedAnomalies, ['CHEST_JOB_NOT_DONE']);
  assert.equal(result.summary.reconcile.ordersByStatus.COMPLETED, 1);
  assert.equal(result.summary.reconcile.payoutsByStatus.CONFIRMED, 1);
  assert.match(result.summary.report, /\[当日\]/);
});

test('daily report sends to a mock webhook and Telegram receiver without real network', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-report-test-'));
  const flow = await runSimulatedFlow({ workDir: dir });
  const configPath = join(dir, 'drill-config.json');
  const chainStatePath = join(dir, 'chain-state.json');
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: received.length } }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const webhook = await runDailyReport({
      configPath, dbPath: flow.dbFile, chainStatePath, backupPath: flow.backupDir,
      nowMs: Date.now(), send: true, webhookUrl: `${base}/hook`,
    });
    assert.equal(webhook.delivery.sent, true);
    assert.equal(webhook.delivery.channel, 'webhook');
    assert.match(received[0].body.text, /A9 单人运营日报/);
    assert.ok(received[0].body.overview);

    const telegram = await runDailyReport({
      configPath, dbPath: flow.dbFile, chainStatePath, backupPath: flow.backupDir,
      nowMs: Date.now(), send: true,
      telegram: { token: 'TEST_TOKEN', chatId: '12345', apiBase: base },
    });
    assert.equal(telegram.delivery.sent, true);
    assert.equal(telegram.delivery.channel, 'telegram');
    assert.equal(received[1].url, '/botTEST_TOKEN/sendMessage');
    assert.equal(received[1].body.chat_id, '12345');
    assert.match(received[1].body.text, /\[服务心跳\]/);

    // Dry-run never sends anything.
    const dry = await collectDailyReport({ configPath, dbPath: flow.dbFile, chainStatePath, backupPath: flow.backupDir, nowMs: Date.now() });
    assert.match(dry.text, /\[异常队列\]/);
    assert.equal(received.length, 2);
  } finally {
    await new Promise(r => server.close(r));
  }
});
