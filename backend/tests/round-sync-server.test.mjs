import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for local server');
}

test('local server bounds round reads and does not overlap slow sync intervals', async () => {
  let releaseReads;
  const gate = new Promise((resolve) => { releaseReads = resolve; });
  let protocolCalls = 0;
  let activeReads = 0;
  let maxActiveReads = 0;
  let roundCalls = 0;
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    let values;
    if (request.method === 'get_protocol_state') {
      protocolCalls += 1;
      values = [6, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    } else {
      roundCalls += 1;
      activeReads += 1;
      maxActiveReads = Math.max(maxActiveReads, activeReads);
      await gate;
      activeReads -= 1;
      values = [1, 130000, 100000, 100, 200, 0, 0, 0, 0, 0, 0, 2000, 1209600, 21600, 0, 0];
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { exit_code: 0, stack: values.map((n) => ['num', String(n)]) } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const serverPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, A9_HOST: '127.0.0.1', A9_PORT: String(serverPort), A9_NETWORK: 'testnet',
      A9_SYNC_INTERVAL_MS: '30', A9_ROUND_CONTROLLER_ADDRESS: '0:' + '12'.repeat(32),
      TONCENTER_API_BASE: `http://127.0.0.1:${upstream.address().port}/api/v2`, TONCENTER_API_KEY: 'fixture' },
    stdio: 'ignore',
  });
  const childExit = once(child, 'exit');
  try {
    await waitFor(() => roundCalls === 2);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(protocolCalls, 1, 'interval must not start another sync while round reads are pending');
    assert.equal(maxActiveReads, 2);
    releaseReads();
    let rounds;
    await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${serverPort}/api/rounds`);
        const payload = await response.json();
        rounds = payload.data;
        return Array.isArray(rounds) && rounds.length === 6;
      } catch { return false; }
    });
    assert.deepEqual(rounds.map((round) => round.roundId), [1, 2, 3, 4, 5, 6]);
    assert.ok(maxActiveReads <= 3, 'round reads must remain bounded');
    assert.ok(roundCalls >= 6, 'all recent rounds must be read');
  } finally {
    releaseReads();
    child.kill('SIGTERM');
    await childExit;
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('local server isolates historical round failure so current and previous rounds still sync', async () => {
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    if (request.method === 'get_protocol_state') {
      const values = [6, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { exit_code: 0, stack: values.map((n) => ['num', String(n)]) } }));
      return;
    }
    const roundId = Number(request.stack?.[0]?.[1] || 0);
    if (roundId === 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { exit_code: 11, stack: [] } }));
      return;
    }
    const status = roundId < 6 ? 2 : 1;
    const values = [status, 130000, 100000, 100, 200, roundId < 6 ? 250 : 0, 0, 0, 0, 8, 0, 2000, 1209600, 21600, 0, 0];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { exit_code: 0, stack: values.map((n) => ['num', String(n)]) } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const serverPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      PATH: process.env.PATH, A9_HOST: '127.0.0.1', A9_PORT: String(serverPort), A9_NETWORK: 'testnet',
      A9_SYNC_INTERVAL_MS: '100', A9_ROUND_CONTROLLER_ADDRESS: '0:' + '13'.repeat(32),
      TONCENTER_API_BASE: `http://127.0.0.1:${upstream.address().port}/api/v2`, TONCENTER_API_KEY: 'fixture',
    },
    stdio: 'ignore',
  });
  const childExit = once(child, 'exit');
  try {
    let rounds;
    await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${serverPort}/api/rounds`);
        const payload = await response.json();
        rounds = payload.data;
        return Array.isArray(rounds) && [2, 3, 4, 5, 6].every((id) => rounds.some((round) => round.roundId === id));
      } catch { return false; }
    });
    assert.deepEqual(rounds.map((round) => round.roundId), [2, 3, 4, 5, 6]);
  } finally {
    child.kill('SIGTERM');
    await childExit;
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('local server publishes critical rounds while an older read is blocked', async () => {
  let releaseHistory;
  const historyGate = new Promise((resolve) => { releaseHistory = resolve; });
  let historyStarted = false;
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    let values;
    if (request.method === 'get_protocol_state') {
      values = [6, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    } else {
      const id = Number(request.stack?.[0]?.[1] || 0);
      if (id === 1) { historyStarted = true; await historyGate; }
      values = [id < 6 ? 2 : 1, 130000, 100000, 100, 200, id < 6 ? 250 : 0, 0, 0, 0, 8, 0, 2000, 1209600, 21600, 0, 0];
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { exit_code: 0, stack: values.map((n) => ['num', String(n)]) } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const serverPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, A9_HOST: '127.0.0.1', A9_PORT: String(serverPort), A9_NETWORK: 'testnet',
      A9_SYNC_INTERVAL_MS: '10000', A9_ROUND_CONTROLLER_ADDRESS: '0:' + '14'.repeat(32),
      TONCENTER_API_BASE: `http://127.0.0.1:${upstream.address().port}/api/v2`, TONCENTER_API_KEY: 'fixture' },
    stdio: 'ignore',
  });
  const childExit = once(child, 'exit');
  try {
    await waitFor(() => historyStarted);
    let rounds;
    await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${serverPort}/api/rounds`);
        rounds = (await response.json()).data;
        return Array.isArray(rounds) && rounds.some((round) => round.roundId === 5) && rounds.some((round) => round.roundId === 6);
      } catch { return false; }
    });
    assert.ok(!rounds.some((round) => round.roundId === 1));
  } finally {
    releaseHistory();
    child.kill('SIGTERM');
    await childExit;
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
});
