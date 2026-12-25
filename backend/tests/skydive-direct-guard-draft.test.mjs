import assert from 'node:assert/strict';
import test from 'node:test';
import {guardedCheckout as isolatedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';

test('candidate guard: distinct keys race must leave one unresolved order',async t=>{
    const api=await isolatedCheckout(t);
    const {wallet,env,DB}=api;
    const origin='https://a9.lat';
    env.A9_WEB_CHECKOUT_APPROVED='1';
    const a=privateClient({surface:'web',origin,request:api.transport(origin)});
    const b=privateClient({surface:'web',origin,request:api.transport(origin)});
    t.after(()=>{a.clear();b.clear();});
    await a.login(api.connect(origin));
    await b.login(api.connect(origin));
    const input={walletAddress:wallet,skuId:'chest_bronze',openMode:'INSTANT'};
    const keys=['a9-direct-'+'a'.repeat(32),'a9-direct-'+'b'.repeat(32)];
    const results=await Promise.allSettled([a.post('/api/presale/direct-intent',input,keys[0]),b.post('/api/presale/direct-intent',input,keys[1])]);
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(results.filter(x=>x.status==='rejected').length,1);
    assert.equal(results.find(x=>x.status==='rejected').reason.code,'DIRECT_ORDER_UNRESOLVED');
    const count=await DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first();
    assert.equal(Number(count.n),1);
});
test('candidate guard: same key replay keeps one intent', async t => {
    const api = await isolatedCheckout(t);
    const { wallet, env, DB } = api;
    const origin = 'https://a9.lat';
    env.A9_WEB_CHECKOUT_APPROVED = '1';
    const a = privateClient({ surface: 'web', origin, request: api.transport(origin) });
    const b = privateClient({ surface: 'web', origin, request: api.transport(origin) });
    t.after(() => { a.clear(); b.clear(); });
    await a.login(api.connect(origin));
    await b.login(api.connect(origin));
    const input = { walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
    const key = 'a9-direct-' + 'c'.repeat(32);
    const first = await a.post('/api/presale/intent', input, key);
    const replay = await b.post('/api/presale/intent', input, key);
    assert.ok(first.orderId);
    assert.equal(replay.orderId, first.orderId);
    const count = await DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first();
    assert.equal(Number(count.n), 1);
});

// Isolated SQLite sketch only; not wired to the checkout and not proof of D1 or chain safety.
test('SQL sketch: one guard and atomic rollback', async t => {
    const { DB } = await isolatedCheckout(t);
    await DB.prepare('CREATE TABLE sk_guard (wallet TEXT PRIMARY KEY, order_id TEXT NOT NULL)').run();
    await DB.prepare('CREATE TABLE sk_order (order_id TEXT PRIMARY KEY, wallet TEXT NOT NULL)').run();
    const create = (wallet, id) => DB.batch([
        DB.prepare('INSERT INTO sk_guard (wallet, order_id) VALUES (?, ?)').bind(wallet, id),
        DB.prepare('INSERT INTO sk_order (order_id, wallet) VALUES (?, ?)').bind(id, wallet),
    ]);
    const results = await Promise.allSettled([create('wallet', 'a'), create('wallet', 'b')]);
    assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
    const rejected = results.find(x => x.status === 'rejected');
    assert.match(String(rejected.reason), /UNIQUE constraint failed: sk_guard.wallet/);
    const guard = await DB.prepare('SELECT order_id FROM sk_guard WHERE wallet = ?').bind('wallet').first();
    const count = await DB.prepare('SELECT COUNT(*) AS n FROM sk_order').first();
    assert.equal(Number(count.n), 1);
    await assert.rejects(create('other', guard.order_id));
    const rollback = await DB.prepare('SELECT COUNT(*) AS n FROM sk_guard WHERE wallet = ?').bind('other').first();
    assert.equal(Number(rollback.n), 0);
});

// Proposed route contract; endpoint is not implemented yet.
test('candidate route: direct and legacy race cannot create two intents', async t => {
    const api = await isolatedCheckout(t);
    const { wallet, env, DB } = api;
    const origin = 'https://a9.lat';
    env.A9_WEB_CHECKOUT_APPROVED = '1';
    const a = privateClient({ surface: 'web', origin, request: api.transport(origin) });
    const b = privateClient({ surface: 'web', origin, request: api.transport(origin) });
    t.after(() => { a.clear(); b.clear(); });
    await a.login(api.connect(origin));
    await b.login(api.connect(origin));
    const input = { walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
    const results = await Promise.allSettled([a.post('/api/presale/direct-intent', input, 'a9-direct-' + 'd'.repeat(32)), b.post('/api/presale/intent', input, 'legacy-' + 'e'.repeat(32))]);
    assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal(results.filter(x => x.status === 'rejected').length, 1);
    assert.equal(results.find(x => x.status === 'rejected').reason.code, 'DIRECT_ORDER_UNRESOLVED');
    const count = await DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first();
    assert.equal(Number(count.n), 1);
});

// Isolated trigger sketch: fail closed, no release; not checkout or D1 validation.
test('SQL sketch: direct and legacy exclusion', async t => {
    const { DB } = await isolatedCheckout(t);
    await DB.prepare('CREATE TABLE sk2_orders (order_id TEXT PRIMARY KEY, wallet TEXT NOT NULL, status TEXT NOT NULL)').run();
    await DB.prepare('CREATE TABLE sk2_direct (wallet TEXT PRIMARY KEY, order_id TEXT NOT NULL)').run();
    await DB.prepare("CREATE TRIGGER sk2_direct_legacy BEFORE INSERT ON sk2_direct WHEN EXISTS (SELECT 1 FROM sk2_orders WHERE wallet = NEW.wallet) BEGIN SELECT RAISE(ABORT, 'DIRECT_ORDER_UNRESOLVED'); END").run();
    await DB.prepare("CREATE TRIGGER sk2_order_guard BEFORE INSERT ON sk2_orders WHEN EXISTS (SELECT 1 FROM sk2_direct WHERE wallet = NEW.wallet AND order_id <> NEW.order_id) BEGIN SELECT RAISE(ABORT, 'DIRECT_ORDER_UNRESOLVED'); END").run();
    const legacy = (wallet, id) => DB.batch([DB.prepare("INSERT INTO sk2_orders VALUES (?, ?, 'PENDING')").bind(id, wallet)]);
    const direct = (wallet, id) => DB.batch([DB.prepare('INSERT INTO sk2_direct VALUES (?, ?)').bind(wallet, id), DB.prepare("INSERT INTO sk2_orders VALUES (?, ?, 'PENDING')").bind(id, wallet)]);
    await legacy('old', 'l1');
    await assert.rejects(direct('old', 'd1'), /DIRECT_ORDER_UNRESOLVED/);
    await direct('fresh', 'd2');
    await assert.rejects(legacy('fresh', 'l2'), /DIRECT_ORDER_UNRESOLVED/);
    await DB.prepare("UPDATE sk2_orders SET status = 'CANCELLED' WHERE order_id = 'd2'").run();
    await assert.rejects(legacy('fresh', 'l3'), /DIRECT_ORDER_UNRESOLVED/);
    const race = await Promise.allSettled([direct('race', 'd3'), legacy('race', 'l4')]);
    assert.equal(race.filter(x => x.status === 'fulfilled').length, 1);
    const count = await DB.prepare("SELECT COUNT(*) AS n FROM sk2_orders WHERE wallet = 'race'").first();
    assert.equal(Number(count.n), 1);
    await legacy('other', 'l5');
    await legacy('other', 'l6');
    await assert.rejects(direct('rollback', 'l1'));
    const guard = await DB.prepare("SELECT COUNT(*) AS n FROM sk2_direct WHERE wallet = 'rollback'").first();
    assert.equal(Number(guard.n), 0);

})

// Future contract; the direct route is not implemented.
test('candidate route: legacy null wallet key blocks direct', async t => {
    const api = await isolatedCheckout(t);
    const { wallet, env, DB } = api;
    const origin = 'https://a9.lat';
    env.A9_WEB_CHECKOUT_APPROVED = '1';
    const a = privateClient({ surface: 'web', origin, request: api.transport(origin) });
    t.after(() => a.clear());
    await a.login(api.connect(origin));
    const input = { walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
    const old = await a.post('/api/presale/intent', input, 'legacy-' + 'f'.repeat(32));
    await DB.prepare('UPDATE presale_orders SET wallet_key = NULL WHERE order_id = ?').bind(old.orderId).run();
    await assert.rejects(a.post('/api/presale/direct-intent', input, 'a9-direct-' + '1'.repeat(32)), e => e.code === 'DIRECT_ORDER_UNRESOLVED');
    const count = await DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first();
    assert.equal(Number(count.n), 1);

})

// Future contract: replay is recovery-only; route not implemented.
test('candidate route: same key has one start', async t => {
    const api = await isolatedCheckout(t);
    const { wallet, env, DB } = api;
    const origin = 'https://a9.lat';
    env.A9_WEB_CHECKOUT_APPROVED = '1';
    const a = privateClient({ surface: 'web', origin, request: api.transport(origin) });
    const b = privateClient({ surface: 'web', origin, request: api.transport(origin) });
    t.after(() => { a.clear(); b.clear(); });
    await a.login(api.connect(origin));
    await b.login(api.connect(origin));
    const input = { walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
    const key = 'a9-direct-' + 'j'.repeat(32);
    const result = await Promise.all([a.post('/api/presale/direct-intent', input, key), b.post('/api/presale/direct-intent', input, key)]);
    assert.equal(result[0].orderId, result[1].orderId);
    assert.deepEqual(result.map(x => x.paymentAction).sort(), ['RECOVER', 'START']);
    const retry = await a.post('/api/presale/direct-intent', input, key);
    assert.equal(retry.orderId, result[0].orderId);
    assert.equal(retry.paymentAction, 'RECOVER');
    const count = await DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first();
    assert.equal(Number(count.n), 1);
})

// Future contract: cross-entry same-key replay must not trigger a second wallet flow.
for (const first of ['legacy', 'direct']) {
    test('candidate route: cross-entry replay after ' + first, async t => {
        const api = await isolatedCheckout(t);
        const { wallet, env, DB } = api;
        const origin = 'https://a9.lat';
        env.A9_WEB_CHECKOUT_APPROVED = '1';
        const a = privateClient({ surface: 'web', origin, request: api.transport(origin) });
        t.after(() => a.clear());
        await a.login(api.connect(origin));
        const input = { walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT' };
        const key = 'cross-' + 'k'.repeat(32);
        const firstPath = first === 'legacy' ? '/api/presale/intent' : '/api/presale/direct-intent';
        const otherPath = first === 'legacy' ? '/api/presale/direct-intent' : '/api/presale/intent';
        const result = await a.post(firstPath, input, key);
        if (first === 'direct') assert.equal(result.paymentAction, 'START');
        await assert.rejects(a.post(otherPath, input, key), e => e.code === 'DIRECT_ORDER_UNRESOLVED');
        const count = await DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first();
        assert.equal(Number(count.n), 1);
    })
}