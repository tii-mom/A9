import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, env, now, midnight } from './helpers/ops-fixture.mjs';
import { beijingDay, readOpsDashboard } from '../src/ops-dashboard.mjs';
import { issueAdminSession } from '../src/admin-session.mjs';
import worker from '../src/cf-worker.mjs';
import { CHEST_MALL_CATALOG, BLIND_CHEST_CATALOG } from '../src/chest-engine.mjs';
import { readFileSync } from 'node:fs';
import { makeCheckoutQuote } from '../src/presale-checkout-quote.mjs';
import { addressAliases } from '../src/ton-address.mjs';

const read = (f, opts) => readOpsDashboard({ db: f.db, env, nowSec: now, ...opts });

test('release 0001..0004 only, one six-statement read-only batch, zero launch data', async t => {
  const f = fixture(t);
  f.sql.exec('PRAGMA query_only=ON');
  const d = await read(f);
  assert.equal(f.calls.length, 6);
  assert.ok(f.calls.every(q => /^(WITH|SELECT)/.test(q)));
  assert.equal(d.day.sold, 0);
  assert.equal(d.cumulative.byTier.length, 6);
  assert.equal(d.day.firstPurchaseBps, null);
  assert.equal(d.day.externalUv, null);
  assert.equal(d.day.clickToBindingBps, null);
  assert.equal(d.funds.poolNano, null);
  assert.equal(d.health.hotA9Raw, null);
});

test('all tiers, repeated buyer, exact UTC+8 cut, immutable completion, conversion cohorts and no raw identifiers', async t => {
  const f = fixture(t);
  f.heartbeat();
  const who = 'private_wallet_canary';
  f.order('yesterday',{ buyer: who, at: midnight-1 });
  f.run('UPDATE presale_orders SET updated_at=?', now);
  Object.keys(CHEST_MALL_CATALOG).forEach((sku,i) =>
    f.order('sale'+i, { sku, buyer: i ? 'new' : who, at: midnight + i }));
  for (const [id, at] of [[who,midnight-50],['new',midnight],['no-sale',midnight+1]]) {
    f.run('INSERT INTO wallet_bindings(tg_user_id,wallet_address,wallet_key,bound_at,updated_at) VALUES(?,?,?,?,?)',
      id+'-tg',id,id,at,at);
  }
  f.run('INSERT INTO referrals VALUES (?,?,?)','new','referrer_canary',midnight);
  f.run('INSERT INTO team_members VALUES (?,?,?),(?,?,?)',who,'group',midnight,'new','group',midnight+2);
  const d = await read(f);
  assert.equal(d.period.date, '2026-12-22');
  assert.equal(d.day.sold, 6);
  assert.equal(d.day.grossNano, '636310000000');
  assert.ok(d.day.byTier.every(item => item.sold === 1));
  assert.equal(d.cumulative.sold, 7);
  assert.equal(d.cumulative.byTier[0].grossNano, '2100000000');
  assert.equal(d.day.buyers, 2);
  assert.equal(d.day.firstBuyers, 1);
  assert.equal(d.day.firstPurchaseBps, 5000);
  assert.equal(d.cumulative.firstPurchaseBps, 6666);
  assert.equal(d.day.referralBindings, 1);
  assert.equal(d.day.referralToWalletBps, 10000);
  assert.equal(d.day.invitedShareBps, 5000);
  assert.equal(d.day.activeTeamsByJoin, 1);
  assert.equal(d.health.runner, 'OK');
  assert.doesNotMatch(JSON.stringify(d), /canary|buy:|debit-|0:[a-f0-9]{64}/);
  const yesterday = await read(f, { previous:true });
  assert.equal(yesterday.day.sold, 1);
  assert.equal(yesterday.cumulative.sold, 1);
  assert.equal(yesterday.funds.completedGrossNano, d.cumulative.grossNano);
  assert.equal(beijingDay(midnight-1).date, '2026-12-21');
  assert.equal(beijingDay(midnight).date, '2026-12-22');
  assert.equal(beijingDay(Date.parse('2026-12-31T16:00:00Z')/1000).date, '2027-01-01');
});

test('locked, unsettled, unpaid, expired, internal and anomalous payments are not sales', async t => {
  const f = fixture(t);
  f.heartbeat();
  f.order('waiting', { status:'PAYOUT_SENT' });
  f.order('unpaid', { status:'PENDING_PAYMENT' });
  f.order('old', { status:'PENDING_PAYMENT', at:now-901 });
  f.order('review', { status:'NEEDS_REVIEW' });
  f.run(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,decision,reason,memo,created_at)
    VALUES ('top','800000000','OTHER_FLOW','authorized_internal_topup','A9:TOPUP:20261222:001',?),
     ('odd','580000000','ANOMALY','sender_mismatch','A9:TOPUP:20261222:002',?)`, now, now);
  const d = await read(f);
  assert.equal(d.funds.internalTopupNano, '800000000');
  assert.equal(d.funds.unmatchedNano, '580000000');
  assert.equal(d.funds.unpaidQuoteNano, '1050000000');
  assert.equal(d.funds.lockedNano, '2100000000');
  assert.equal(d.current.orderExceptions, 1);
  assert.equal(d.day.unresolvedOrdersByCreation, 1);
  assert.equal(d.funds.poolNano, '0');
});

test('in-flight and paid returns exclude non-sale principal and only charge a completed partial return once', async t => {
  const f = fixture(t);
  f.order('settled', { refund:'100000000', paid:true });
  f.order('returned', { status:'REFUNDED', refund:'1020000000', paid:true });
  f.order('returning', { status:'REFUND_SENT', refund:'1020000000' });
  f.heartbeat({ pending:'1020000000' });
  const d = await read(f);
  assert.equal(d.day.sold, 1);
  assert.equal(d.funds.pendingRefundNano, '1020000000');
  assert.equal(d.funds.paidRefundNano, '1120000000');
  assert.equal(d.funds.saleRefundNano, '100000000');
  assert.equal(d.funds.netSalesNano, '890000000');
  assert.equal(d.funds.operatingReserveNano, '230000000');
  assert.equal(d.funds.poolNano, '462000000');
  f.heartbeat();
  assert.equal((await read(f)).funds.poolNano, null);
  f.run("DELETE FROM presale_payouts WHERE order_id='returning'");
  assert.ok((await read(f)).current.ledgerIssues > 0);
});

test('mismatched receipts quarantine the sale, missing D1 statement or success flag fails closed', async t => {
  const f = fixture(t);
  f.heartbeat();
  f.order('bad');
  f.run("UPDATE presale_inbound_txs SET value_nano='1050000000x'");
  const d = await read(f);
  assert.equal(d.day.sold, 0);
  assert.equal(d.current.ledgerIssues, 1);
  assert.equal(d.funds.poolNano, null);
  await assert.rejects(read({ db: { ...f.db, batch: async () => [] } }), /INCOMPLETE/);
  const batch = f.db.batch;
  f.db.batch = async s => (await batch(s)).map((r,i) => i ? r : { ...r, success:false });
  await assert.rejects(read(f), /INCOMPLETE/);
});

test('stale, wrong-source, unknown, low and duplicate LIVE never unlock a budget', async t => {
  const f = fixture(t);
  f.order('ok');
  for (const args of [{at:now-999}, {at:now+1}, {change:p => p.walletAddress='unknown'},
    {change:p => p.reserve.minGramFloorNano='broken'}, {hot:'0',change:p => p.reason='LOW_REFUND_RESERVE'}]) {
    f.heartbeat(args);
    const d = await read(f);
    assert.equal(d.funds.poolNano, null);
    if (args.hot) assert.equal(d.health.refundReserveStatus, 'SHORTFALL');
  }
  f.heartbeat();
  f.heartbeat({ id:'overlap' });
  const d = await read(f);
  assert.equal(d.health.runner, 'AMBIGUOUS');
  assert.equal(d.health.hotGramNano, null);
  assert.equal(d.funds.poolNano, null);
});

test('Worker rejects missing or expired admin sessions before aggregation, private preview never shared or sent', async t => {
  const f = fixture(t);
  const at = Math.floor(Date.now()/1000);
  const context = { ...env, DB:f.db, A9_NETWORK:'testnet', A9_DAILY_OPS_REPORT_ENABLED:'1' };
  const get = async (session, params='') => {
    const res = await worker.fetch(new Request('https://local.invalid/api/admin/ops-dashboard'+params,
      { headers: session ? { 'x-a9-admin-session':session.token } : {} }), context);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return { status:res.status, data:(await res.json()).data };
  };
  const session = atSec => issueAdminSession(f.db,{ scope:'admin:read', operatorId:'offline', nowSec:atSec });
  assert.equal((await get()).status,401);
  assert.equal((await get(await session(at-86400))).status,401);
  assert.ok(f.calls.every(q => !q.includes('WITH receipts')));
  const valid = await session(at);
  const preview = await get(valid,'?gramUsd=1.25&period=yesterday');
  assert.equal(preview.status,200);
  assert.equal(preview.data.dryRun,true);
  assert.match(preview.data.viewText,/传说宝箱/);
  assert.match(preview.data.reportText,/参考 1.25/);
  assert.equal((await get(valid,'?gramUsd=0')).status,400);
  assert.equal((await get(valid,'?send=1')).status,400);
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM api_idempotency_keys').get().n,0);
});

test('sale account must match quote, legacy hot payee supported, another wallet is quarantined', async t => {
  const f = fixture(t);
  f.heartbeat();
  f.order('legacy',{ payTo:env.A9_PRESALE_HOT_WALLET_ADDRESS });
  assert.equal((await read(f)).funds.poolNano, null);
  f.run('UPDATE presale_inbound_txs SET to_address=?',env.A9_PRESALE_HOT_WALLET_ADDRESS);
  const d = await read(f,{env:{...env,A9_OPS_POOL_BPS:'5000'},gramUsd:'1'});
  assert.equal(d.funds.poolNano,'395000000');
  assert.equal(d.funds.estimatedUsdMicros,'395000');
});

test('raw receipt and quote match the same configured payee across hex casing and friendly forms', async t => {
  for (const raw of [env.A9_TEAM_WALLET_ADDRESS, env.A9_PRESALE_HOT_WALLET_ADDRESS, '-1:' + 'a6'.repeat(32)]) {
    const [,bounceable,friendly] = addressAliases(raw);
    const mixed = raw.slice(0, 20).toUpperCase() + raw.slice(20);
    const options = { env: { ...env, A9_PRESALE_SALE_WALLET_ADDRESS:
      raw === env.A9_PRESALE_HOT_WALLET_ADDRESS ? env.A9_TEAM_WALLET_ADDRESS : friendly } };
    for (const [received,quoted] of [[raw.toUpperCase(),friendly],[raw,bounceable],[mixed,raw],
      [friendly,raw.toUpperCase()],[bounceable,mixed]]) {
      const f = fixture(t);
      f.heartbeat();
      f.order('case', { payTo:quoted });
      f.run('UPDATE presale_inbound_txs SET to_address=?',received);
      const d = await read(f,options);
      assert.equal(d.cumulative.sold,1);
      assert.equal(d.cumulative.grossNano,'1050000000');
      assert.equal(d.current.ledgerIssues,0);
      assert.equal(d.current.reconciled,true);
      assert.ok(BigInt(d.funds.poolNano) > 0n);
    }
  }
});

test('wrong wallet, network, lookalike friendly and malformed raw fail closed on either side', async t => {
  const [raw,,friendly,testBounceable,testFriendly] = addressAliases(env.A9_TEAM_WALLET_ADDRESS);
  for (const bad of [env.A9_PRESALE_HOT_WALLET_ADDRESS, '0:' + 'd'.repeat(64),
    testBounceable, testFriendly, friendly[0].toLowerCase()+friendly.slice(1),
    raw.slice(0,-1), raw+'C', raw.slice(0,-1)+'G', '00:'+raw.slice(2), '1:'+raw.slice(2),
    raw+' ', raw+'\u0000suffix']) {
    for (const [received,quoted] of [[bad,friendly],[friendly,bad]]) {
      const f = fixture(t);
      f.heartbeat();
      f.order('bad-payee', { payTo:quoted });
      f.run('UPDATE presale_inbound_txs SET to_address=?',received);
      const d = await read(f);
      assert.equal(d.cumulative.sold,0);
      assert.equal(d.current.ledgerIssues,1);
      assert.equal(d.current.reconciled,false);
      assert.equal(d.funds.poolNano,null);
    }
  }
});

test('referrals use attributed subjects as denominator and never turn missing clicks into UV', async t => {
  const f = fixture(t);
  f.run('INSERT INTO wallet_bindings(tg_user_id,wallet_address,wallet_key,bound_at,updated_at) VALUES(?,?,?,?,?)',
    'linked','member','member',now,now);
  f.run('INSERT INTO referrals VALUES (?,?,?),(?,?,?)','linked','source',now,'unlinked','source',now);
  const d = await read(f);
  assert.equal(d.day.referralsWithWallet,1);
  assert.equal(d.day.referralToWalletBps,5000);
  assert.equal(d.day.clickToBindingBps,null);
  assert.equal(d.day.firstPurchaseBps,0);
});

test('exact SQL integer beyond JS safe range and invalid checkout never become spendable', async t => {
  const f = fixture(t);
  f.heartbeat();
  f.run(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,decision,reason,memo,created_at)
    VALUES ('top','9007199254740993','OTHER_FLOW','authorized_internal_topup','A9:TOPUP:20261222:001',?)`,now);
  f.order('one');
  assert.equal((await read(f)).funds.internalTopupNano,'9007199254740993');
  f.order('missing',{ omitQuote:true });
  assert.equal((await read(f)).funds.poolNano,null);
});

test('ambiguous confirmation or absent receipt keeps refund outstanding and blocks the simulation', async t => {
  const f = fixture(t);
  f.heartbeat();
  f.order('sold');
  f.order('refund',{status:'REFUNDED',refund:'1020000000',paid:true});
  assert.equal((await read(f)).funds.paidRefundNano,'1020000000');
  for (const patch of ['ambiguous=1','ambiguous=0,tx_hash=NULL']) {
    f.run("UPDATE presale_payouts SET "+patch+" WHERE kind='REFUND'");
    const d = await read(f);
    assert.equal(d.funds.paidRefundNano,'0');
    assert.equal(d.funds.pendingRefundNano,'1020000000');
    assert.equal(d.funds.poolNano,null);
  }
});

test('invalid aggregate type cannot silently round a large D1 integer', async t => {
  const f = fixture(t);
  f.order('sold');
  const batch = f.db.batch;
  f.db.batch = async statements => {
    const results = await batch(statements);
    results[0].results.find(row => row.kind === 'tier').gross = Number.MAX_SAFE_INTEGER+1;
    return results;
  };
  await assert.rejects(read(f),/INVALID_AGGREGATE/);
});

test('V3 shows batch and promo balances, keeps yesterday’s old SKU separate from today’s realm', async t => {
  const f = fixture(t);
  const { formatOpsView } = await import('../src/ops-report.mjs');
  f.order('old',{sku:'chest_gold',at:midnight-10});
  f.order('new',{sku:'chest_v3_diamond',at:midnight+1});
  const view = await read(f, {env:{...env,A9_CHEST_REWARD_VERSION:'blind-box-v3'}});
  assert.equal(view.day.sold,1);
  assert.equal(view.cumulative.sold,2);
  assert.equal(view.cumulative.byTier.length,6);
  assert.deepEqual(view.day.byTier.map(x=>x.sku),view.cumulative.byTier.map(x=>x.sku));
  assert.equal(view.blindBoxes.cards.T4,800);
  assert.equal(view.blindBoxes.cards.T5,80);
  assert.equal(view.blindBoxes.remainingPerT4Raw, '60000000000000');
  assert.equal(view.blindBoxes.settledDayPerT4Raw,null);
  const text = formatOpsView(view);
  assert.match(text,/共振秘境（旧版） +[|] +1/);
  assert.match(text,/共振秘境 +[|] +0/);
  assert.match(text,/黄金宝箱 +[|] +0/);
  assert.match(text,/累计标价销售额 19.98 GRAM/);
});

function vaultFixture(t) {
  const f=fixture(t);
  f.sql.exec(readFileSync(new URL('../migrations/0051_presale_box_vault.sql',import.meta.url),'utf8'));
  f.sql.exec(readFileSync(new URL('../migrations/0052_presale_box_reward_id.sql',import.meta.url),'utf8'));
  f.heartbeat();
  const wallet='0:'+'d'.repeat(64);
  const account='test-vault-owner';
  const buy=(id,skuId,quantity)=>{
    const product=BLIND_CHEST_CATALOG[skuId],reward=product.blindRewards.at(-1);
    const scale=value=>String(BigInt(value)*BigInt(quantity));
    const principal=scale(product.priceNano), base=scale(product.baseA9Raw);
    const memo='buy:'+id;
    const quote=makeCheckoutQuote({orderId:id,walletKey:wallet,skuId,openMode:'INSTANT',quantity,
      a9AmountRaw:base,memo,createdAt:midnight-900,expiresAt:midnight-100,tonNano:principal},
      {network:env.A9_NETWORK,jettonMasterAddress:env.A9_JETTON_MASTER_ADDRESS,
        saleWalletAddress:env.A9_TEAM_WALLET_ADDRESS, deliveryFeeNano:60000000n, refundFeeNano:30000000n,userFaultFeeNano:null});
    f.run("INSERT INTO presale_orders(order_id,wallet_address,wallet_key,tg_user_id,sku_id,status,memo,ton_nano,"+
      "a9_amount_raw,bonus_a9_raw,bonus_rolled,inbound_tx_hash,created_at,updated_at,expires_at,checkout_quote_json) "+
      "VALUES(?,?,?,?,?,'BOX_STORED',?,?,?,?,1,?,?,?,?,?)",
      id,wallet,wallet,account,skuId,memo,principal,base,String(BigInt(scale(reward.a9Raw))-BigInt(base)),
      'in-'+id,midnight-900,midnight-120,midnight-100,quote);
    f.run("INSERT INTO presale_inbound_txs(tx_hash,order_id,sender,to_address,memo,value_nano,decision,created_at) "+
      "VALUES(?,?,?,?,?,?,'CONFIRM',?)",'in-'+id,id,wallet,env.A9_TEAM_WALLET_ADDRESS,memo,JSON.parse(quote).payTonNano,midnight-200);
    return Array.from({length:quantity},(_,index)=>{
      f.run('INSERT INTO presale_box_items(order_id,box_no,a9_raw,reward_id) VALUES(?,?,?,?)',id,index+1,reward.a9Raw,reward.rewardId ?? null);
      return {orderId:id,number:index+1};
    });
  };
  let ordinal=0;
  const deliver=(items,time)=>{
    const id='box_'+String(++ordinal).padStart(32,'0');
    const credit=id.padStart(64,'a'), debit=id.padStart(64,'b');
    f.run('INSERT INTO presale_box_openings(opening_id,wallet_key,account_id,network,items_json,created_at,recipient_tx_hash,delivered_at) '+
      'VALUES (?,?,?,?,?,?,?,?)',id,wallet,account,env.A9_NETWORK,JSON.stringify(items),time-2,credit,time);
    for (const {orderId,number} of items) {
      f.run('UPDATE presale_box_items SET opening_id=?, cards_delivered_at=? WHERE order_id=? AND box_no=?',id,time,orderId,number);
      const sku=f.sql.prepare('SELECT sku_id FROM presale_orders WHERE order_id=?').get(orderId).sku_id;
      const tiers=BLIND_CHEST_CATALOG[sku].blindRewards.at(-1).cards
        .flatMap(c=>Array(c.count).fill(c.tier));
      for (const [i,tier] of tiers.entries()) f.run("INSERT INTO quest_card_chest_drop_plans(order_id,slot_index,user_id,wallet_key,"+
        "sku_id,tier,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'MINTED',?,?)",orderId,(number-1)*(sku==='chest_v3_prism'?33:32)+i,account,wallet,sku,tier,time,time);
      f.run("UPDATE presale_orders SET status='COMPLETED',payout_tx_hash=? WHERE order_id=? AND NOT EXISTS "+
        "(SELECT 1 FROM presale_box_items WHERE order_id=? AND opening_id IS NULL)",credit,orderId,orderId);
    }
    f.run("INSERT INTO presale_payouts(payout_id,order_id,kind,recipient,amount,status,tx_hash,created_at,updated_at,query_id) "+
      "SELECT ?,?,'A9',?,CAST(SUM(CAST(a9_raw AS INTEGER)) AS TEXT),'CONFIRMED',?,?,?,? FROM presale_box_items WHERE opening_id=?",
      'a9:'+id,id,wallet,debit,time-1,time,ordinal,id);
    return id;
  };
  const dashboard=opts=>read(f,{env:{...env,A9_CHEST_REWARD_VERSION:'blind-box-v3'},...opts});
  return {...f,buy,deliver,dashboard};
}

test('V9.1 storage is a liability, split and pooled openings settle one fee per original order',async t=>{
  const f=vaultFixture(t);
  const cases=f.buy('case-10','chest_v3_prism',10);
  const single=f.buy('case-1','chest_v3_bronze',1);
  const stored=await f.dashboard();
  assert.equal(stored.current.storedOrders,2);
  assert.equal(stored.current.lockedOrders,2);
  assert.equal(stored.current.sealedBoxes,11);
  const {formatOpsReport}=await import('../src/ops-report.mjs');
  assert.match(formatOpsReport(stored),/金库未结清 2 单 · 未开 11 个 · 已开待发 0 个/);
  assert.equal(stored.current.ledgerIssues,0);
  assert.equal(stored.funds.lockedNano,'1002010000000');
  assert.equal(stored.day.sold,0);
  const opening=f.deliver(cases.slice(0,2),midnight-1);
  const partial=await f.dashboard({previous:true});
  assert.equal(partial.day.sold,0);
  assert.equal(partial.current.sealedBoxes,9);
  assert.equal(partial.blindBoxes.settledDayT5,2);
  assert.equal(partial.blindBoxes.settledDayPerT4Raw,'475000000000000');
  assert.equal(partial.current.reconciled,true);
  f.run('UPDATE presale_payouts SET ambiguous=1 WHERE order_id=?',opening);
  const review=await f.dashboard();
  assert.equal(review.current.orderExceptions,1);
  assert.equal(review.funds.poolNano,null);
  f.run('UPDATE presale_payouts SET ambiguous=0 WHERE order_id=?',opening);
  f.deliver([...cases.slice(2),...single],midnight+10);
  const completed=await f.dashboard();
  assert.equal(completed.day.sold,11);
  assert.equal(completed.day.buyers,1);
  assert.equal(completed.current.pendingBoxes,0);
  assert.equal(completed.day.byTier.find(item=>item.sku==='chest_v3_prism').sold,10);
  assert.equal(completed.day.grossNano,'1002010000000');
  assert.equal(completed.funds.deliveryFeesNano,'120000000');
  assert.equal(completed.funds.netSalesNano,'1001890000000');
  assert.equal(completed.blindBoxes.settledDayT5,8);
  assert.equal(completed.blindBoxes.settledDayPerT4Raw,'475656250000000');
  assert.equal(completed.current.ledgerIssues,0);
  assert.equal(completed.current.reconciled,true);
  assert.equal((await f.dashboard({previous:true})).cumulative.sold,0);
  assert.equal((await read(f)).cumulative.sold,11);
  assert.doesNotMatch(JSON.stringify(completed),/test-vault-owner|box_0|case-10/);
});

test('V9.1 wrong amount, sender ambiguity, receiver mismatch or a missing shared opening quarantines every parent',async t=>{
  const f=vaultFixture(t);
  const opening=f.deliver([...f.buy('a','chest_v3_resonance',1),...f.buy('b','chest_v3_shift',3)],now-1);
  f.order('legacy');
  assert.equal((await f.dashboard()).day.sold,5);
  for (const sql of ["UPDATE presale_payouts SET amount='1'","UPDATE presale_payouts SET ambiguous=1",
      "UPDATE presale_payouts SET recipient='other'","DELETE FROM presale_payouts"]) {
    f.sql.exec('SAVEPOINT attempt');
    f.run(sql+' WHERE order_id=?',opening);
    const result=await f.dashboard();
    assert.equal(result.day.sold,1);
    assert.equal(result.current.ledgerIssues,2);
    assert.equal(result.funds.poolNano,null);
    f.sql.exec('ROLLBACK TO attempt; RELEASE attempt');
  }
});
