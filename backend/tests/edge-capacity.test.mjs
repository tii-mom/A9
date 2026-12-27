import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEdgeRateLimit, edgeRateLimitBucketCount, edgeRateLimitOverflowCount, resetEdgeRateLimitBuckets } from '../src/cf-worker.mjs';

test('a full route still charges every overflow hit and reclaims exact buckets at the reset second', t => {
  resetEdgeRateLimitBuckets();
  t.after(resetEdgeRateLimitBuckets);
  const hit = (key, now = 1000) => checkEdgeRateLimit('GET', '/api/cards/activity', key, now);
  for (let i = 0; i < 2000; i++) {
    hit(i);
    hit(i);
  }
  for (let i = 0; i < 30; i++) assert.deepEqual(hit('extra'), { allowed:true, overflowShard:true });
  assert.deepEqual(hit('extra'), { allowed:false, retryAfter:60, reason:'LIMIT_REACHED', overflowShard:true });
  assert.equal(hit('extra',1059).retryAfter,1);
  assert.equal(edgeRateLimitBucketCount(),2000);
  assert.deepEqual(hit('extra',1060),{ allowed:true });
  assert.equal(edgeRateLimitBucketCount(),1);
  assert.equal(edgeRateLimitOverflowCount(),0);
});

test('other routes, reset and clock changes cannot reuse a stale full-table result', t => {
  resetEdgeRateLimitBuckets();
  t.after(resetEdgeRateLimitBuckets);
  const route = '/api/market/listings';
  const hit = (key, now = 2000) => checkEdgeRateLimit('GET', route, key, now);
  for (let i=0; i<2000; i++) {
    hit(i);
    hit(i);
  }
  assert.equal(hit('a').overflowShard,true);
  assert.deepEqual(checkEdgeRateLimit('GET','/api/cards/mine','a',2000),{allowed:true});
  assert.equal(hit('b').overflowShard,true);
  // One exact slot has just restarted and is now eligible for eviction.
  hit(0,2060);
  assert.deepEqual(hit('c',2000),{allowed:true});
  resetEdgeRateLimitBuckets();
  for (let i=0; i<2000; i++) hit(i);
  assert.deepEqual(hit('d'),{allowed:true});
});

test('exact rules retain precedence over shared path prefixes and methods', t => {
  resetEdgeRateLimitBuckets();
  t.after(resetEdgeRateLimitBuckets);
  const hit = (method, path) => checkEdgeRateLimit(method, path, 'fixture', 1000);
  for (const [method, path, limit] of [
    ['GET', '/api/cards/chain-activity', 10], ['GET', '/api/cards/activity', 30],
    ['GET', '/api/cards/activity/other', 60], ['POST', '/api/cards/activity', 30],
    ['POST', '/api/chests/open-all', 10], ['POST', '/api/chests/starter', 30],
    ['POST', '/api/chests/one', 30], ['POST', '/api/admin/test', 60],
  ]) {
    for (let i=0; i<limit; i++) assert.equal(hit(method, path).allowed, true);
    assert.equal(hit(method, path).allowed, false);
  }
  assert.equal(hit('GET', '/api/cards').allowed, true);
  assert.equal(hit('GET', '/api/cards/other').allowed, false);
  assert.equal(hit('GET', '/api/admin/test').allowed, true);
});

test('alternating full routes charge distinct shards and expire independently', t => {
  resetEdgeRateLimitBuckets();
  t.after(resetEdgeRateLimitBuckets);
  const hit = (route, id, time) => checkEdgeRateLimit('GET', route, id, time);
  const a = '/api/cards/activity', b = '/api/market/listings';
  for (const path of [a,b]) for (let i=0; i<2000; i++) {
    const when = path===a ? 1000 : 1001;
    hit(path,i,when);
    hit(path,i,when);
  }
  for (let i=0; i<62; i++) {
    for (const path of [a,b]) {
      const result = hit(path,'overflow',1002);
      assert.equal(result.allowed,i<(path===a ? 30 : 60));
      assert.equal(result.overflowShard,true);
    }
  }
  assert.deepEqual(hit(a,'new',1060),{allowed:true});
  assert.equal(hit(b,'overflow',1060).retryAfter,2);
  assert.deepEqual(hit(b,'new',1061),{allowed:true});
});
