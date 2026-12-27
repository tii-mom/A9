import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { TonCenterClient } from '../src/toncenter.mjs';

test('delayed timers cannot release queued TonCenter requests in a burst across clients', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const times = [];
  const make = (apiBase, minIntervalMs = 35) => new TonCenterClient({
    apiBase, minIntervalMs, maxRetries:0,
    fetchImpl:async () => {
      times.push(Date.now());
      return {ok:true,status:200,json:async () => ({ok:true,result:'ok'})};
    },
  });
  const base = 'https://timer.test/v2';
  const a = make(base), b = make(base+'/');
  const requests = [a,b,a,b].map(client => client._requestUrl(base,'timer'));
  assert.equal(a.minimumRequestDelayMs(1),140);
  // Hold the event loop longer than all four slot reservations.
  t.mock.timers.tick(200);
  await flush();
  assert.deepEqual(times,[1000,1200]);
  assert.equal(a.minimumRequestDelayMs(1),105);
  for (let i=0;i<2;i++) {
    t.mock.timers.tick(35);
    await flush();
  }
  await Promise.all(requests);
  assert.deepEqual(times,[1000,1200,1235,1270]);
  assert.equal(a.minimumRequestDelayMs(1),35);
  // An independent origin and an unthrottled client do not join this queue.
  await make('https://other.test')._requestUrl('https://other.test','other');
  await make(base,0)._requestUrl(base,'unlimited');
  assert.deepEqual(times.slice(-2),[1270,1270]);
});

test('the minimum gap starts after request preparation, before entering fetch', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const calls = [];
  t.mock.method(AbortSignal,'timeout',() => {
    if (!calls.length) t.mock.timers.tick(75);
    return new AbortController().signal;
  });
  const request = () => new TonCenterClient({
    apiBase:'https://prepare.test',minIntervalMs:35,maxRetries:0,
    fetchImpl:async () => {
      calls.push(Date.now());
      return {ok:true,json:async () => 'ok'};
    },
  })._request('/mock');
  const work = [request(),request()];
  t.mock.timers.tick(35);
  await Promise.all(work);
  assert.deepEqual(calls,[1075,1110]);
});
