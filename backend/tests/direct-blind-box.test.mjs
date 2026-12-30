import assert from 'node:assert/strict';
import test from 'node:test';
import { guardedCheckout } from './helpers/direct-checkout.mjs';
import { privateClient, friendlyWallet } from '../../packages/pulse/transactions/client.js';
import { buildV15PresaleTx } from '../src/vendor/v15-tx.js';
import { PresaleEngine } from '../src/presale-hotwallet.mjs';
import { BLIND_CHEST_VERSION, BLIND_CHEST_HISTORY, blindRewardForBonus } from '../src/paid-chest-rewards.mjs';
import { parseDecimalUnits } from '../src/money.mjs';
import { reconcile } from '../../operations/reconcile.mjs';
import { openReadOnly } from '../../operations/lib/db.mjs';

test('offline Direct migration binds all 25 active and 23 archived awards to price, base, bonus and cards', async t => {
  const { DB } = await guardedCheckout(t, false, false, true);
  const {results} = await DB.prepare('SELECT * FROM direct_blind_rewards').all();
  const expected = BLIND_CHEST_HISTORY.flatMap(spec => {
    const base = parseDecimalUnits(spec.baseA9);
    return spec.blindRewards.map(row => ({
      reward_id:row.rewardId ?? null, sku:spec.skuId, principal:String(parseDecimalUnits(spec.priceGram)), base:String(base),
      max_bonus:String(parseDecimalUnits(spec.maxA9)-base), bonus:String(BigInt(row.a9Raw)-base),
      cards:JSON.stringify(Object.fromEntries(row.cards.map(({tier,count})=>[tier,count]))),
    }));
  });
  assert.equal(expected.length, 48);
  assert.deepEqual(results, expected);
});

for (const [direct,sample,surface='web'] of [[false,0],[false,0.55],[true,0],[true,0.55],[false,0.55,'mini']]) {
  test('V3 '+surface+' signed quote, single receipt, reconciliation and next checkout direct='+direct+' sample='+sample, async t => {
    const api = await guardedCheckout(t,false,!direct,direct,{chestRewardVersion:BLIND_CHEST_VERSION});
    const { DB, env, wallet } = api;
    env.A9_ORDINARY_ORDER_GUARD = '1';
    if (surface==='mini') env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED='1';
    const origin=surface==='mini'?'https://app.a9.lat':'https://a9.lat';
    const client=privateClient({surface,origin,request:api.transport(origin)});
    t.after(()=>client.clear());
    await client.login(api.connect(origin));
    const body={walletAddress:wallet,skuId:'chest_v3_bronze',openMode:'INSTANT'};
    const post=key=>client.post('/api/presale/'+(direct?'direct-intent':'intent'),body,key);
    const order=await post('blind-box-first');
    assert.equal(order.chestRewardVersion,BLIND_CHEST_VERSION);
    assert.equal(order.payTonNano,'2050000000');
    assert.equal((await post('blind-box-first')).orderId,order.orderId);
    await assert.rejects(post('blind-box-again'),{code:'DIRECT_ORDER_UNRESOLVED'});
    await client.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:order.orderId,
      ...(direct?{startProof:order.startProof}:{}),transaction:buildV15PresaleTx({
        payTo:direct?friendlyWallet(order.payTo):order.payTo,tonNano:order.payTonNano,memo:order.memo,
        network:'mainnet',expiresAt:order.expiresAt})});
    const queue=PresaleEngine.prototype.queueConfirmedPayouts;
    let draws=0;
    t.mock.method(PresaleEngine.prototype,'queueConfirmedPayouts',function(...args) {
      this.randomFn=()=>{ draws++; return sample; };
      return queue.apply(this,args);
    });
    await api.settle(order);
    assert.equal(draws,1);
    const settled=await DB.prepare(`SELECT o.sku_id,o.bonus_rolled,o.bonus_a9_raw,p.amount
      FROM presale_orders o JOIN presale_payouts p ON p.order_id=o.order_id
      WHERE o.status='COMPLETED' AND p.status='CONFIRMED'`).first();
    assert.equal(settled.bonus_rolled,1);
    assert.equal(settled.bonus_a9_raw,sample?'500000000000':'0');
    assert.equal(blindRewardForBonus(settled.sku_id,settled.bonus_a9_raw).a9Raw,settled.amount);
    if (direct) assert.equal((await DB.prepare('SELECT amount FROM direct_receipts').first()).amount,settled.amount);
    await DB.prepare('UPDATE presale_orders SET bonus_rolled=0').run();
    const read=openReadOnly(api.file);
    try {
      assert.ok(reconcile(read).anomalies.some(x=>x.code==='BLIND_BOX_RESERVATION_MISMATCH'));
    } finally {read.close();}
    await assert.rejects(post('blind-box-again'),{code:'DIRECT_ORDER_UNRESOLVED'});
    await DB.prepare('UPDATE presale_orders SET bonus_rolled=1').run();
    await DB.prepare("UPDATE presale_order_reservations SET released_bonus_raw='1'").run();
    await assert.rejects(post('blind-box-again'),{code:'DIRECT_ORDER_UNRESOLVED'});
    await DB.prepare('UPDATE presale_order_reservations SET released_bonus_raw=CAST(reserved_bonus_raw-settled_bonus_raw AS TEXT)').run();
    assert.notEqual((await post('blind-box-again')).orderId,order.orderId);
  });
}

for (const [direct,oldSku,newSku] of [
  [false,'chest_gold','chest_v3_resonance'], [true,'chest_diamond','chest_v3_prism'],
]) test('pending fixed '+oldSku+' survives V3 catalog switch and same-price checkout '+newSku, async t=>{
  const api=await guardedCheckout(t,false,!direct,direct);
  const {DB,env,wallet}=api;
  const origin='https://a9.lat';
  const client=privateClient({surface:'web',origin,request:api.transport(origin)});
  t.after(()=>client.clear());
  await client.login(api.connect(origin));
  const post=(skuId,key)=>client.post('/api/presale/'+(direct?'direct-intent':'intent'),
    {walletAddress:wallet,skuId,openMode:'INSTANT',...(skuId===newSku?{quantity:1}:{})},key);
  const order=await post(oldSku,'old-offer');
  env.A9_CHEST_REWARD_VERSION=BLIND_CHEST_VERSION;
  await client.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:order.orderId,
    ...(direct?{startProof:order.startProof}:{}),transaction:buildV15PresaleTx({
      payTo:direct?friendlyWallet(order.payTo):order.payTo,tonNano:order.payTonNano,memo:order.memo,
      network:'mainnet',expiresAt:order.expiresAt})});
  if(direct) {
    // Reconstruct a signed 0006 snapshot on this disposable fixture. There
    // are no vault rows on this pre-V3 payment.
    const { directScripts }=await import('../db/drafts/direct-scripts.mjs');
    const { checkStandaloneD1,DIRECT_BLIND_MIGRATION,VAULT_MIGRATION,DIRECT_VAULT_MIGRATION,SINGULARITY_MIGRATION,REALM_MIGRATION,DIRECT_REALM_MIGRATION }=await import('../src/v175/database.mjs');
    const { upgrade,switchDirect }=await import('../db/drafts/direct-upgrade.mjs');
    const priorGuard=directScripts().original.split('-- statement').find(s=>s.includes('CREATE TRIGGER direct_wallet_guard '));
    await DB.batch([DB.prepare('DROP TRIGGER direct_wallet_guard'), DB.prepare('DROP VIEW direct_order_rewards'),
      DB.prepare('DROP VIEW direct_blind_rewards'), DB.prepare(priorGuard),
      DB.prepare('DROP TRIGGER reject_legacy_box_queue'),DB.prepare('DROP TRIGGER reject_legacy_box_payout'),
      DB.prepare('DROP TRIGGER require_box_quantity'),DB.prepare('DROP TABLE presale_box_items'),DB.prepare('DROP TABLE presale_box_openings'),
      DB.prepare('DELETE FROM d1_migrations WHERE name IN (?,?,?,?,?,?)').bind(
        DIRECT_BLIND_MIGRATION,VAULT_MIGRATION,DIRECT_VAULT_MIGRATION,SINGULARITY_MIGRATION,REALM_MIGRATION,DIRECT_REALM_MIGRATION)]);
    assert.deepEqual(await checkStandaloneD1(DB),[]);
    await assert.rejects(upgrade(DB),/UNIQUE/);
    assert.equal(await switchDirect(DB,1,false),2);
    // Real receipt and payout paths stay usable on the old registered schema.
    await api.settle(order);
    const snapshot=async()=>Promise.all(['presale_orders','presale_payouts','direct_authorizations','direct_receipts',
      'direct_control','direct_order_epoch'].map(async table=>(await DB.prepare('SELECT * FROM '+table).all()).results));
    const before=await snapshot();
    assert.equal(before[0][0].status,'COMPLETED');
    assert.equal(before[3].length,1);
    const interrupted={prepare:DB.prepare.bind(DB),batch:s=>DB.batch([...s,DB.prepare("INSERT INTO d1_migrations(id,name) VALUES(1,'collision')")])};
    await assert.rejects(upgrade(interrupted),/UNIQUE/);
    assert.deepEqual(await checkStandaloneD1(DB),[]);
    assert.deepEqual(await snapshot(),before);
    assert.equal(await upgrade(DB),true);
    assert.equal(await upgrade(DB),false);
    assert.deepEqual(await checkStandaloneD1(DB),[]);
    assert.deepEqual(await snapshot(),before);
    assert.equal(await switchDirect(DB,2,true),3);
  } else {
    await api.settle(order);
  }
  const record=await DB.prepare('SELECT sku_id,a9_amount_raw,bonus_a9_raw FROM presale_orders').first();
  assert.deepEqual(record,{sku_id:oldSku,a9_amount_raw:direct?'195000000000000':'17500000000000',bonus_a9_raw:'0'});
  if (!direct) await (await import('../db/drafts/direct-upgrade.mjs')).upgradeVault(DB);
  const next=await post(newSku,'v3-offer');
  assert.equal(next.payTonNano,order.payTonNano);
  assert.notEqual(next.orderId,order.orderId);
  assert.equal(next.chestRewardVersion,BLIND_CHEST_VERSION);
});

for (const mode of ['ordinary','guarded','direct']) {
  test('blind-box capability loss during '+mode+' order, review and dispatch', async t => {
    const direct=mode==='direct';
    const api=await guardedCheckout(t,mode==='guarded',!direct,direct,{chestRewardVersion:BLIND_CHEST_VERSION});
    const { DB, env, wallet }=api;
    env.A9_ORDINARY_ORDER_GUARD=mode==='guarded'?'1':'0';
    env.A9_DIRECT_V1=direct?'1':'0';
    const origin='https://a9.lat';
    const client=privateClient({surface:'web',origin,request:api.transport(origin)});
    t.after(()=>client.clear());
    await client.login(api.connect(origin));
    const post=(key,skuId='chest_v3_bronze')=>client.post('/api/presale/'+(direct?'direct-intent':'intent'),
      {walletAddress:wallet,skuId,openMode:'INSTANT'},key);
    const sign=o=>client.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,
      ...(direct?{startProof:o.startProof}:{}),transaction:buildV15PresaleTx({
        payTo:direct?friendlyWallet(o.payTo):o.payTo,tonNano:o.payTonNano,memo:o.memo,
        network:'mainnet',expiresAt:o.expiresAt})});
    const flag=value=>DB.prepare(`UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.blindBoxV3',json(?))
       WHERE runner_id='isolated'`).bind(JSON.stringify(value)).run();
    const disable=()=>DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.blindBoxV3') WHERE runner_id='isolated'").run();
    const count=async table=>(await DB.prepare('SELECT COUNT(*) n FROM '+table).first()).n;
    await disable();
    await assert.rejects(post('unavailable-missing'),{code:'PAYOUT_RUNNER_OFFLINE'});
    for(const invalid of [false,1,'true']) {
      await flag(invalid);
      await assert.rejects(post('unavailable-'+invalid),{code:'PAYOUT_RUNNER_OFFLINE'});
    }
    await flag(true);
    await DB.prepare(`INSERT INTO runner_heartbeats(runner_id,role,network,last_seen_at,meta_json)
      SELECT 'retiring', role, network, unixepoch()-5, json_remove(meta_json,'$.blindBoxV3') FROM runner_heartbeats
      WHERE runner_id='isolated'`).run();
    await assert.rejects(post('unavailable-mixed'),{code:'PAYOUT_RUNNER_OFFLINE'});
    await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1 WHERE runner_id='retiring'").run();
    let armed=false,fired=0;
    // Replace the one healthy heartbeat in the interval after admission and
    // before the real D1 write. Direct reviews use RETURNING, ordinary use run.
    env.DB={
      prepare(sql) {
        const stmt=DB.prepare(sql);
        if(sql.includes('INSERT INTO presale_orders'))armed=true;
        if(sql.includes('INSERT INTO wallet_payment_intents'))return {
          bind(...args){
            const write=stmt.bind(...args), op=direct?'all':'run';
            return {[op]:async()=>{fired++;await disable();return write[op]();}};
          },
        };
        return stmt;
      },
      async batch(list) {
        if(armed){armed=false;fired++;await disable();}
        return DB.batch(list);
      },
    };
    await assert.rejects(post('unavailable-race'),{code:'PAYOUT_RUNNER_OFFLINE'});
    assert.equal(fired,1);
    assert.equal(await count('presale_orders'),0);
    assert.equal(await count('presale_order_reservations'),0);
    assert.equal(await count('quest_card_supply_reservations'),0);
    assert.equal((await DB.prepare("SELECT spent_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo'").first()).spent_raw,'0');
    const intercepted=env.DB;
    env.DB=DB;
    await flag(true);
    const order=await post('ready-after-recovery');
    env.DB=intercepted;
    await assert.rejects(sign(order),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
    assert.equal(fired,2);
    assert.equal(await count('wallet_payment_intents'),0);
    if(direct)assert.equal(await count('direct_authorizations'),0);
    env.DB=DB;
    await flag(true);
    await sign(order);
    assert.equal(await count('wallet_payment_intents'),1);
    if (direct) {
      const check=()=>client.get('/api/presale/delivery/'+order.orderId+'?review=1');
      assert.equal((await check()).reviewBound,true);
      await disable();
      assert.equal((await check()).reviewBound,false);
      assert.equal(await count('direct_authorizations'),1);
    }
  });
}
