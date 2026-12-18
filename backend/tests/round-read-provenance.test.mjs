import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';

test('round list and detail expose the original indexer read, independently of request and price time', async () => {
  const read = 1700001000;
  const item = { roundId: 1, round: { status: 2, stakeOpenAt: read - 100, stakeCloseAt: read - 60,
    priceSampledAt: read - 15, twap24hUsdE8: '1234' }, candles: [], chainFetchedAt: read + 0.001 };
  let degraded = false;
  const router = createApiRouter({ stateStore: {
    getProtocolState: () => ({ dataAvailable: true }), getTiming: () => ({}),
    listRounds: () => [item], getRound: () => item, isRoundReadDegraded: () => degraded,
  } });
  const readRoute = async (path, nowSec) => {
    const out = await router({ method: 'GET', pathname: path, nowSec });
    assert.equal(out.status, 200);
    return Array.isArray(out.body.data) ? out.body.data[0] : out.body.data;
  };
  for (const route of ['/api/rounds', '/api/rounds/1']) {
    item.chainFetchedAt = read + 0.001;
    for (const second of [read + 2, read + 20]) {
      degraded = second === read + 20;
      const data = await readRoute(route, second);
      assert.equal(data.chainReadAt, read * 1000);
      assert.equal(data.updatedAt, second * 1000);
      assert.equal(data.priceSampledAt, (read - 15) * 1000);
      assert.equal(data.chainReadStale, degraded);
    }
    for (const bad of [undefined, null, 0, NaN, -1, read + 100, (read + 1) * 1000]) {
      item.chainFetchedAt = bad;
      assert.equal((await readRoute(route, read + 2)).chainReadAt, null);
    }
  }
});

test('public reads preserve unknown stake and final scores without losing a real zero', async () => {
  const nowSec = 1700001000;
  const item = {roundId:1, chainFetchedAt:nowSec, candles:[], round:{status:3,
    stakeOpenAt:nowSec-200, stakeCloseAt:nowSec-80, settledAt:nowSec-5}};
  const router = createApiRouter({stateStore:{
    getProtocolState:()=>({dataAvailable:true}), getTiming:()=>({observationSeconds:60}),
    listRounds:()=>[item], getRound:()=>item,
  }});
  for (const pathname of ['/api/rounds','/api/rounds/1']) {
    const read = async fields => {
      Object.assign(item.round,fields);
      const res = await router({method:'GET',pathname,nowSec});
      assert.equal(res.status,200);
      return Array.isArray(res.body.data) ? res.body.data[0] : res.body.data;
    };
    for (const bad of [undefined,null,'',false,Number.MAX_SAFE_INTEGER+1]) {
      const missing = await read({status:3,totalStakeRaw:bad,qualifiedCandles:bad});
      assert.equal(missing.totalAcceptedStakeRaw,null);
      assert.equal(missing.totalWeightRaw,null);
      assert.equal(missing.qualifiedCandles,null);
    }
    const empty = await read({totalStakeRaw:'0',qualifiedCandles:0});
    assert.equal(empty.totalAcceptedStakeRaw,'0');
    assert.equal(empty.qualifiedCandles,0);
    const passed = await read({status:2,totalStakeRaw:'9007199254740993',qualifiedCandles:8});
    assert.equal(passed.totalAcceptedStakeRaw,'9007199254740993');
    assert.equal(passed.qualifiedCandles,8);
    item.candles = [{qualified:true}];
    assert.equal((await read({status:1,qualifiedCandles:null})).qualifiedCandles,1);
  }
});
