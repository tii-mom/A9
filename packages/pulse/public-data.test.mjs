import assert from 'node:assert/strict';
import test from 'node:test';
import { loadPublicData, samePublicRows, takeRetryDeadline } from './js/public-data.js';
import { buildV15ConfigPayload, mapV15RoundDetail } from '../../backend/src/v15-indexer.mjs';
import { CHEST_MALL_CATALOG } from '../../backend/src/chest-engine.mjs';
import { createApiRouter } from '../../backend/src/api.mjs';

const now = 1797068337;
const ms = now * 1000;

function round(id, status, close = now - 1000) {
  return {
    ...mapV15RoundDetail(id, {
      status, stakeOpenAt: close - 120, stakeCloseAt: close, qualifiedCandles: status === 2 ? 8 : 3,
      twap24hUsdE8: '116000', targetPriceUsdE8: '174000', totalStakeRaw: '9007199254740993',
      settledAt: status >= 2 ? close + 65 : null,
    }, [], now, { observationSeconds: 60 }),
    chainReadAt: ms - 1000, chainReadStale: false,
  };
}

function mockPublic(t) {
  const config = buildV15ConfigPayload({ A9_NETWORK: 'testnet', A9_OBS_SECONDS: '60' }, {
    syncedAt: ms, currentRoundId: 2, poolRemainingRaw: '5103000000000000000',
  });
  config.chestMall = { skus: structuredClone(Object.values(CHEST_MALL_CATALOG)) };
  const rounds = [round(1, 2), round(2, 1, now + 60)];
  const calls = [];
  t.mock.method(Date, 'now', () => ms);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url, opts });
    const data = url === '/api/config' ? config : rounds;
    return Response.json({ ok: true, data, ts: ms });
  });
  return { calls, config, rounds, current: rounds.at(-1) };
}

test('mainnet only accepts C config and rounds from the same controller', async t => {
  const { config, rounds, current } = mockPublic(t);
  const mainnet = () => loadPublicData({ expectedNetwork: 'mainnet' });
  config.network = 'mainnet';
  await assert.rejects(mainnet(), { code: 'PROTOCOL_MISMATCH' });
  const controller = '0:' + 'a'.repeat(64);
  Object.assign(config, buildV15ConfigPayload({
    A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17.4-c', A9_ROUND_CONTROLLER_ADDRESS: controller,
  }, { syncedAt: ms, currentRoundId: 2 }));
  for (const item of rounds) Object.assign(item, { protocolVersion:'v17.4-c', network:'mainnet', controller });
  await assert.rejects(mainnet(), {code:'PROTOCOL_MISMATCH'});
  const protocolVersion = 'v17.5';
  Object.assign(config, buildV15ConfigPayload({
    A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: protocolVersion, A9_ROUND_CONTROLLER_ADDRESS: controller, A9_OBS_SECONDS: '60',
  }, { syncedAt: ms, currentRoundId: 2, poolRemainingRaw: '5103000000000000000' }));
  await assert.rejects(mainnet(), { code: 'PROTOCOL_MISMATCH' });
  for (const item of rounds) Object.assign(item, { protocolVersion, network: 'mainnet', controller });
  config.contractCodeHashes = structuredClone(config.contractCodeHashes);
  const result = await mainnet();
  assert.equal(result.protocolVersion, protocolVersion);
  assert.deepEqual(result.rounds.map(r=>r.roundId),[1,2]);
  assert.deepEqual(result.rawRounds,[current]);
  assert.equal(result.poolRemainingRaw, 5103000000000000000n);
  for (const [object, key, bad] of [
    [config, 'serviceVersion', '17.3.0'], [config, 'ticketStorageBits', 952], [config, 'ticketFieldCount', 12],
    [config, 'scheduledRounds', 0], [config, 'stakeProtocolVersion', 'v17'],
    [config.contractCodeHashes, 'roundController', '0'.repeat(64)],
    [config.contractCodeHashes, 'stakeTicket', undefined], [config.contracts, 'roundController', null],
    [current, 'controller', '0:' + 'b'.repeat(64)], [current, 'protocolVersion', 'v17'],
    [current, 'network', undefined],
  ]) {
    const original = object[key];
    object[key] = bad;
    await assert.rejects(mainnet(), { code: 'PROTOCOL_MISMATCH' }, key);
    object[key] = original;
  }
});

test('Worker and Pulse bind C round list and detail to the configured controller', async t => {
  const controller = '0:' + '1'.repeat(64);
  const env = { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17.4-c', A9_ROUND_CONTROLLER_ADDRESS: controller };
  const item = {
    controller, protocolVersion: env.A9_PROTOCOL_VERSION, roundId: 1, candles: [], chainFetchedAt: now - 1,
    round: { status: 1, stakeOpenAt: now - 60, stakeCloseAt: now + 60, totalStakeRaw: '9007199254740993' },
  };
  const router = createApiRouter({ env, stateStore: {
    getTiming: () => ({}), getProtocolState: () => ({ currentRoundId: 1, syncedAt: ms, poolRemainingRaw: '5000000000' }),
    listRounds: () => [item], getRound: () => item,
  } });
  const get = pathname => router({ method: 'GET', pathname, nowSec: now });
  t.mock.method(Date, 'now', () => ms);
  t.mock.method(globalThis, 'fetch', async path => {
    const { body, status } = await get(path);
    return Response.json(body, { status });
  });
  assert.equal((await loadPublicData()).totalAcceptedStakeRaw, 9007199254740993n);
  assert.equal((await get('/api/rounds/1')).body.data.controller, controller);
  item.candles = [{ qualified: true, endAt: now - 1 }];
  for (const path of ['/api/rounds', '/api/rounds/1']) {
    const { body } = await get(path);
    const detail = Array.isArray(body.data) ? body.data[0] : body.data;
    assert.equal(detail.qualifiedCandles, null);
    assert.equal(detail.candlesSeen, 0);
  }
  for (const [key, bad] of [['controller', undefined], ['controller', '0:' + '2'.repeat(64)], ['protocolVersion', 'v17']]) {
    const original = item[key];
    item[key] = bad;
    for (const path of ['/api/rounds', '/api/rounds/1']) assert.equal((await get(path)).status, 503);
    item[key] = original;
  }
});

test('only two credential-free same-origin reads, exact ledger units, public SKU sums and opening TWAP', async t => {
  const { calls } = mockPublic(t);
  const data = await loadPublicData();
  assert.deepEqual(calls.map(c => c.url), ['/api/config', '/api/rounds']);
  for (const { opts } of calls) {
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.mode, 'same-origin');
    assert.equal(opts.cache, 'no-store');
    assert.equal(opts.credentials, 'omit');
    assert.deepEqual(opts.headers, { Accept: 'application/json' });
  }
  assert.equal(data.protocolVersion, 'v17');
  assert.equal(data.network, 'testnet');
  assert.equal(data.roundId, 2);
  assert.equal(data.state, 'STAKING_OPEN');
  assert.equal(data.totalAcceptedStakeRaw, 9007199254740993n);
  assert.equal(data.poolRemainingRaw, 5103000000000000000n);
  assert.equal(data.roundBasePriceUsdE8, 116000n);
  assert.equal(data.targetPriceUsdE8, 174000n);
  assert.equal(data.livePriceUsdE8, null);
  assert.equal(data.qualifiedCandles, null);
  assert.equal(data.rounds[0].qualifiedCandles, 8);
  assert.equal(data.stakeCloseAt, ms + 60000);
  assert.equal(data.observationEndAt, ms + 120000);
  assert.equal(data.secondsRemaining, 60);
  assert.equal(data.skus.length, 6);
  assert.equal(data.skus[0].totalPayNano, 1050000000n);
  for (const sku of data.skus) assert.equal(sku.priceNano + sku.deliveryFeeNano, sku.totalPayNano);
});

test('round response time drives countdown independent of config and chain cache ages', async t => {
  const { config } = mockPublic(t);
  config.syncedAt = ms - 15000;
  const data = await loadPublicData();
  assert.equal(data.serverTime, ms);
  assert.equal(data.rounds.at(-1).serverTime, data.serverTime);
  assert.equal(data.chainReadAt, ms - 1000);
  assert.equal(data.syncedAt, ms - 15000);
  assert.equal(data.stakeCloseAt - data.serverTime, 1000 * data.secondsRemaining);
});

test('only matching, plain card descriptions reach the public view', async t => {
  const { config } = mockPublic(t);
  const fields = ['guaranteedCardsZh', 'guaranteedCardsEn', 'chestRewardVersion'];
  for (const sku of (await loadPublicData()).skus) {
    for (const key of fields) assert.equal(sku[key], CHEST_MALL_CATALOG[sku.skuId][key]);
    assert.equal(sku.cardQuotaA9Raw, 2n * sku.baseA9Raw);
  }
  const original = config.chestMall.skus[0];
  for (const change of [{guaranteedCardsZh:'1×T2 + 2×T2', guaranteedCardsEn:'1×T2 + 2×T2'}, {guaranteedCardsZh:'<svg>'}, {rareDropEn:'99% extra T2'},
    {chestRewardVersion:undefined}, {cardQuotaA9Raw:'1'}, {maxBoostA9Raw:'20'},
    {guaranteedCardsZh:'2×T2', guaranteedCardsEn:'2×T2'}]) {
    config.chestMall.skus[0] = { ...original, ...change };
    const [invalid] = (await loadPublicData()).skus;
    for (const key of [...fields, 'cardQuotaA9Raw']) assert.equal(invalid[key], null);
  }
});

test('reject stale, future, ambiguous and inconsistent data even after a successful load', async t => {
  const { config, current } = mockPublic(t);
  await loadPublicData();
  for (const [obj, key, value, code] of [
    [config, 'network', 'mainnet', 'NETWORK_MISMATCH'],
    [current, 'network', 'mainnet', 'NETWORK_MISMATCH'],
    [current, 'protocolVersion', 'v16', 'PROTOCOL_MISMATCH'],
    [config, 'mode', 'demo', 'INVALID_RESPONSE'],
    [current, 'isDemo', true, 'INVALID_RESPONSE'],
    [config, 'protocolVersion', 'v16', 'PROTOCOL_MISMATCH'],
    [config, 'stakeProtocolVersion', 'v16', 'PROTOCOL_MISMATCH'],
    [config.token, 'decimals', 8, 'PROTOCOL_MISMATCH'],
    [config.poolState, 'dataAvailable', false, 'STALE_CONFIG'],
    [config, 'syncedAt', ms - 60001, 'STALE_CONFIG'],
    [config, 'syncedAt', ms + 5001, 'STALE_CONFIG'],
    [config, 'syncedAt', null, 'STALE_CONFIG'],
    [config.poolState, 'currentRoundId', 1, 'ROUND_MISMATCH'],
    [config.poolState, 'currentRoundId', 3, 'ROUND_MISMATCH'],
    [current, 'chainReadAt', ms - 15001, 'STALE_ROUND'],
    [current, 'chainReadAt', null, 'STALE_ROUND'],
    [current, 'snapshotStale', true, 'STALE_ROUND'],
    [current, 'chainReadStale', true, 'STALE_ROUND'],
    [current, 'state', 'ACTIVE', 'INVALID_STATE'],
    [current, 'secondsRemaining', 1, 'INVALID_TIME'],
    [current, 'stakeOpenAt', current.stakeCloseAt + 1, 'INVALID_TIME'],
    [current, 'totalAcceptedStakeRaw', 9007199254740992, 'INVALID_AMOUNT'],
    [current, 'totalAcceptedStakeRaw', '1.5', 'INVALID_AMOUNT'],
    [current, 'totalAcceptedStakeRaw', null, 'INVALID_AMOUNT'],
  ]) {
    const prev = obj[key];
    obj[key] = value;
    await assert.rejects(loadPublicData(), { code }, key);
    obj[key] = prev;
  }
});

test('a bad fixed price blocks checkout without discarding a verified round', async t => {
  const {config}=mockPublic(t);
  config.chestMall.skus[0].totalPayNano='999';
  const result=await loadPublicData();
  assert.equal(result.roundId,2);
  assert.equal(result.catalogError,'INVALID_CATALOG');
  assert.deepEqual(result.skus,[]);
  assert.deepEqual(result.config.chestMall.skus,[]);
});

test('new and cached clients see only their catalog, invalid realms cannot mask rounds or sell retired chests',async t=>{
  const {config}=mockPublic(t);
  const router=createApiRouter({
    env:{A9_CHEST_REWARD_VERSION:'blind-box-v3'},
    stateStore:{getProtocolState:()=>({currentRoundId:2}),listRounds:()=>[],getRound:()=>null,getTiming:()=>({})},
  });
  const {body,status}=await router({method:'GET',pathname:'/api/config',nowSec:now});
  assert.equal(status,200);
  const mall=config.chestMall=body.data.chestMall;
  assert.deepEqual(mall.skus,[]);
  const valid=await loadPublicData();
  assert.equal(valid.roundId,2);
  assert.equal(valid.skus.length,4);
  assert.equal(mall.legacySkus.length,10);
  assert.equal(valid.legacySkus.length,14);
  assert.equal(valid.config.chestMall.legacySkus.length,14);
  config.chestMall=structuredClone(mall);
  config.chestMall.s53Receipts[0].priceNano='1';
  const cached=await loadPublicData();
  assert.equal(cached.legacySkus.length,10);
  assert.equal(cached.skus.length,4);
  config.chestMall=mall;
  assert.equal(valid.legacySkus.filter(s=>!s.skuId.endsWith('2')).length,10);
  assert.deepEqual(valid.config.chestMall.skus, mall.realmSkus);
  assert.deepEqual(valid.skus.map(s=>s.zh),['脉冲秘境','共振秘境','跃迁秘境','奇点秘境']);
  for (const change of [
    m=>m.realmSkus[0].zh='旧秘境', m=>m.realmSkus[1].priceNano='1',
    m=>m.realmSkus[0].blindRewards.pop(), m=>m.realmSkus.pop(),
    m=>m.realmSkus[2]=m.realmSkus[1], m=>m.skus.push(m.legacySkus[0]),
    m=>m.storeInVault=false, m=>m.feePerOrder=false, m=>m.maxQuantity=50,
    m=>m.chestRewardVersion='unsupported',
    m=>{m.realmSkus[1]=m.legacySkus.find(s=>s.skuId==='chest_v3_diamond'); m.legacySkus=[];},
    m=>{delete m.realmSkus; m.skus=m.legacySkus; delete m.legacySkus;},
  ]) {
    change(config.chestMall=structuredClone(mall));
    const read=await loadPublicData();
    assert.equal(read.catalogError,'INVALID_CATALOG');
    assert.equal(read.roundId,2);
    assert.deepEqual(read.skus,[]);
    assert.deepEqual(read.config.chestMall.skus,[]);
    assert.equal(read.legacySkus.length,config.chestMall.legacySkus?.length ? 14 : 0);
  }
  config.chestMall=structuredClone(mall);
  config.chestMall.legacySkus[0].skuId='unknown';
  const recovered=await loadPublicData();
  assert.equal(recovered.skus.length,4);
  assert.deepEqual(recovered.legacySkus,[]);
  assert.deepEqual(recovered.config.chestMall.legacySkus,[]);
});

test('a demo response envelope invalidates either half of the public read', async t => {
  const {config,rounds} = mockPublic(t);
  for (const path of ['/api/config','/api/rounds']) {
    globalThis.fetch.mock.mockImplementation(async url => Response.json({
      ok:true, mode:url === path ? 'demo' : 'live', data:url === '/api/config' ? config : rounds,
    }));
    await assert.rejects(loadPublicData(), {code:'INVALID_RESPONSE'}, path);
  }
});

test('normal terminal scores and settlement times agree with the round and verified read', async t => {
  const {config,rounds} = mockPublic(t);
  const past = rounds[0];
  for (const [key,value,code] of [
    ['state','FAILED_PERMANENT','INVALID_RESULT'],
    ['qualifiedCandles',7,'INVALID_RESULT'],
    ['qualifiedCandles',13,'INVALID_RESULT'],
    ['qualifiedCandles',null,'INVALID_RESULT'],
    ['settledAt',past.stakeCloseAt + config.observationSeconds - 1,'INVALID_TIME'],
    ['settledAt',past.chainReadAt / 1000 + 1,'INVALID_TIME'],
    ['settledAt',0,'INVALID_TIME'],
  ]) {
    const prev = past[key];
    past[key] = value;
    await assert.rejects(loadPublicData(), {code}, key);
    past[key] = prev;
  }
  past.settledAt = past.stakeCloseAt + config.observationSeconds;
  assert.equal((await loadPublicData()).rounds[0].qualifiedCandles,8);
  Object.assign(past,{state:'FAILED_PERMANENT', qualifiedCandles:7, settledAt:past.chainReadAt / 1000});
  assert.equal((await loadPublicData()).rounds[0].qualifiedCandles,7);
  config.minQualifiedCandles = 7;
  await assert.rejects(loadPublicData(), {code:'PROTOCOL_MISMATCH'});
});

test('locked targets respect integer contract bounds only with a known opening price', async t => {
  const {rounds,current} = mockPublic(t);
  current.priceUsdE8 = '116001';
  for (const target of ['150801','232002']) {
    current.targetPriceUsdE8 = target;
    assert.equal((await loadPublicData()).targetPriceUsdE8,BigInt(target));
  }
  for (const target of ['150800','232003']) {
    current.targetPriceUsdE8 = target;
    await assert.rejects(loadPublicData(), {code:'INVALID_TARGET'});
  }
  current.targetLocked = false;
  Object.assign(rounds[0], {priceValid:false,priceUsdE8:'0'});
  const data = await loadPublicData();
  assert.equal(data.targetPriceUsdE8,null);
  assert.equal(data.rounds[0].roundBasePriceUsdE8,null);
  assert.equal(data.rounds[0].targetPriceUsdE8,174000n);
});

test('history cannot replace a missing current round or contribute stale totals', async t => {
  const { config, rounds } = mockPublic(t);
  rounds[0].snapshotStale = true;
  rounds[0].totalAcceptedStakeRaw = null;
  assert.deepEqual((await loadPublicData()).rounds.map(r => r.roundId), [2]);
  rounds.push(rounds.at(-1));
  await assert.rejects(loadPublicData(), { code: 'ROUND_MISMATCH' });
  rounds.length = 0;
  await assert.rejects(loadPublicData(), { code: 'ROUND_MISMATCH' });
  config.poolState.currentRoundId = 0;
  const empty = await loadPublicData();
  assert.equal(empty.state, 'NO_ROUND');
  assert.equal(empty.serverTime, null);
  assert.equal(empty.totalAcceptedStakeRaw, null);
  assert.equal(empty.targetPriceUsdE8, null);
  assert.deepEqual(empty.rounds, []);
  assert.deepEqual(empty.rawRounds, []);
});

test('unavailable prices stay unknown, and zero stake remains a real zero', async t => {
  const { rounds } = mockPublic(t);
  rounds[1] = { ...round(2, 1, now - 20), targetLocked: false, priceValid: false, totalAcceptedStakeRaw: '0' };
  const data = await loadPublicData();
  assert.equal(data.state, 'OBSERVING');
  assert.equal(data.secondsRemaining, 40);
  assert.equal(data.targetPriceUsdE8, null);
  assert.equal(data.roundBasePriceUsdE8, null);
  assert.equal(data.totalAcceptedStakeRaw, 0n);
});

test('HTTP, response and abort failures never surface a previous snapshot', async t => {
  const { calls } = mockPublic(t);
  await loadPublicData();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(loadPublicData({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls.length, 2);
  globalThis.fetch.mock.mockImplementation(async () => new Response('unavailable', { status: 503 }));
  await assert.rejects(loadPublicData(), { code: 'SERVICE_NOT_READY', transient:true });
  globalThis.fetch.mock.mockImplementation(async () => { throw new TypeError('offline'); });
  await assert.rejects(loadPublicData(), { code:'API_UNAVAILABLE', transient:true });
  globalThis.fetch.mock.mockImplementation(async () => Response.json({ ok: false, data: {} }));
  await assert.rejects(loadPublicData(), { code: 'INVALID_RESPONSE' });
  globalThis.fetch.mock.mockImplementation(async () => new Response('<html>not JSON</html>'));
  await assert.rejects(loadPublicData(), { code: 'API_UNAVAILABLE' });
});

async function pageFixture(t) {
  const fixture = mockPublic(t);
  const page = new EventTarget();
  const tab = new EventTarget();
  page.hidden = false;
  const oldDocument = globalThis.document;
  const oldWindow = globalThis.window;
  globalThis.document = page;
  globalThis.window = tab;
  t.after(() => {
    tab.dispatchEvent(new Event('pagehide'));
    if (oldDocument) globalThis.document = oldDocument;
    else delete globalThis.document;
    if (oldWindow) globalThis.window = oldWindow;
    else delete globalThis.window;
  });
  const { readFile } = await import('node:fs/promises');
  const { Script } = await import('node:vm');
  const classic = new Script(await readFile(new URL('./js/early-read.js', import.meta.url), 'utf8'));
  return { ...fixture, page, tab, start: () => classic.runInThisContext() };
}

test('head initiates both reads before application startup and only the first load consumes them', async t => {
  const { start, calls } = await pageFixture(t);
  start();
  start();
  assert.deepEqual(calls.map(c => c.url), ['/api/config', '/api/rounds']);
  for (const { opts } of calls) {
    assert.equal(opts.method, 'GET');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.mode, 'same-origin');
    assert.equal(opts.cache, 'no-store');
  }
  await new Promise(resolve => setImmediate(resolve));
  Date.now.mock.mockImplementation(() => ms + 500);
  const onPending = t.mock.fn();
  const result = await loadPublicData({onPending});
  assert.equal(onPending.mock.callCount(), 0);
  assert.equal(result.roundAgeMs, 500);
  assert.equal(result.roundId, 2);
  assert.equal(calls.length, 2);
  const next = loadPublicData({onPending});
  assert.equal(onPending.mock.callCount(), 1);
  await next;
  assert.equal(calls.length, 4);
});

test('head arriving after regular startup does not duplicate requests', async t => {
  const { start, calls } = await pageFixture(t);
  const data = loadPublicData();
  start();
  await data;
  assert.equal(calls.length, 2);
});

test('hidden page, offline and pagehide discard unclaimed reads before a fresh foreground load', async t => {
  for (const event of ['visibilitychange', 'offline', 'pagehide']) {
    await t.test(event, async t => {
      const { start, calls, page, tab, current } = await pageFixture(t);
      start();
      if (event === 'visibilitychange') page.hidden = true;
      (page.hidden ? page : tab).dispatchEvent(new Event(event));
      assert.ok(calls.every(c => c.opts.signal.aborted));
      if (page.hidden) await assert.rejects(loadPublicData(), { code:'PAGE_HIDDEN' });
      assert.equal(calls.length, 2);
      page.hidden = false;
      current.totalAcceptedStakeRaw = '123';
      assert.equal((await loadPublicData()).totalAcceptedStakeRaw, 123n);
      assert.equal(calls.length, 4);
    });
  }
});

test('a late response after cancellation cannot return a snapshot, even when fetch ignores abort', async t => {
  const { start, calls, current } = await pageFixture(t);
  const controller = new AbortController();
  start();
  const late = loadPublicData({signal: controller.signal});
  controller.abort();
  current.totalAcceptedStakeRaw = '789';
  const fresh = loadPublicData();
  await assert.rejects(late, {name:'AbortError'});
  assert.equal((await fresh).totalAcceptedStakeRaw, 789n);
  assert.equal(calls.length, 4);
});

test('startup must revalidate the pair at consumption time, including network and phase boundary', async t => {
  for (const code of ['NETWORK_MISMATCH','ROUND_MISMATCH','STALE_CONFIG','STALE_ROUND','API_UNAVAILABLE','SERVICE_NOT_READY']) {
    await t.test(code, async t => {
      const { start, config, current } = await pageFixture(t);
      if (code === 'NETWORK_MISMATCH') config.network = 'mainnet';
      if (code === 'ROUND_MISMATCH') config.poolState.currentRoundId = 3;
      if (code === 'STALE_CONFIG') config.syncedAt -= 59999;
      if (code === 'STALE_ROUND') Object.assign(current, round(2, 1, now + 1));
      if (code === 'API_UNAVAILABLE') globalThis.fetch.mock.mockImplementation(async () => new Response(null,{status:502}));
      if (code === 'SERVICE_NOT_READY') globalThis.fetch.mock.mockImplementation(async () => new Response(null,{status:503}));
      start();
      await new Promise(resolve => setImmediate(resolve));
      Date.now.mock.mockImplementation(() => ms + 1000);
      await assert.rejects(loadPublicData(), {code});
      assert.equal(globalThis.fetch.mock.callCount(), 2);
    });
  }
});

test('interrupted early reads retain the longest deadline but no previous snapshot',async t=>{
  const {start,page}=await pageFixture(t);
  globalThis.fetch.mock.mockImplementation(async path=>path==='/api/config'
    ? new Response(null,{status:429,headers:{'retry-after':'27'}})
    : new Response(null,{status:503,headers:{'retry-after':new Date(ms+45000).toUTCString()}}));
  start();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(takeRetryDeadline(),0,'an intact early pair still goes through normal validation');
  page.hidden=true;
  page.dispatchEvent(new Event('visibilitychange'));
  Date.now.mock.mockImplementation(()=>ms+18000);
  page.hidden=false;
  assert.equal(takeRetryDeadline(),ms+45000);
  assert.equal(takeRetryDeadline(),0,'the handoff cannot extend the cooldown');
});

test('startup and regular reads respect the longest Retry-After, including HTTP dates and mixed failures',async t=>{
  const {start}=await pageFixture(t);
  let other=503;
  globalThis.fetch.mock.mockImplementation(async path=>path==='/api/config'
    ? new Response(null,{status:other,headers:{'retry-after':'45'}})
    : new Response(null,{status:429,headers:{'retry-after':new Date(ms+27000).toUTCString()}}));
  start();
  // Both the 503 and 429 now supply a valid floor. Honor the longer one.
  await assert.rejects(loadPublicData(),{code:'RATE_LIMITED',retryAfterMs:45000});
  other=429;
  await assert.rejects(loadPublicData(),{code:'RATE_LIMITED',retryAfterMs:45000});
  globalThis.fetch.mock.mockImplementation(async()=>new Response(null,{status:429,headers:{'retry-after':'unexpected'}}));
  await assert.rejects(loadPublicData(),{code:'RATE_LIMITED',retryAfterMs:15000});
});

test('display-only fallback never becomes transaction data, including an empty rounds list',async t=>{
  const {config,rounds}=mockPublic(t);
  for (const path of ['/api/config','/api/rounds']) {
    globalThis.fetch.mock.mockImplementation(async url=>Response.json({
      ok:true,data:url==='/api/config'?config:rounds,...(url===path?{degraded:true,stale:true}:{}),
    }));
    await assert.rejects(loadPublicData(),{code:'SERVICE_NOT_READY',transient:true});
  }
  globalThis.fetch.mock.mockImplementation(async url=>new Response('',{
    status:503,headers:{'retry-after':url==='/api/config'?'2':'4'},
  }));
  await assert.rejects(loadPublicData(),{code:'SERVICE_NOT_READY',transient:true,retryAfterMs:4000});
});

test('normalized view comparison ignores only clock updates and checks all round and SKU fields', async t => {
  mockPublic(t);
  const {rounds,skus}=await loadPublicData();
  for (const rows of [rounds,skus]) {
    assert.equal(samePublicRows(rows,structuredClone(rows)),true);
    assert.equal(samePublicRows(rows,rows.slice(1)),false);
    assert.equal(samePublicRows(rows,rows.toReversed()),false);
    for (const [key,value] of Object.entries(rows.at(-1))) {
      const next=structuredClone(rows);
      next.at(-1)[key] = typeof value === 'bigint' ? value+1n : value === null ? 1 : null;
      assert.equal(samePublicRows(rows,next),['serverTime','chainReadAt','secondsRemaining'].includes(key),key);
    }
  }
  rounds[0].timing={earlySeconds:60};
  assert.equal(samePublicRows(rounds,structuredClone(rounds)),true);
  const next=structuredClone(rounds);
  next[0].timing.earlySeconds++;
  assert.equal(samePublicRows(rounds,next),false);
});
