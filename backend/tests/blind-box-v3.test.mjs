import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildReadiness } from '../src/readiness.mjs';
import { QuestCardEngine } from '../src/quest-card-engine.mjs';
import { createApiRouter } from '../src/api.mjs';
import { REALM_S53_SKUS, BLIND_CHEST_VERSION, blindRewardAt, blindRewardForBonus } from '../src/paid-chest-rewards.mjs';
import { BLIND_CHEST_CATALOG, getChestCatalog } from '../src/chest-engine.mjs';
import { maximumChestCardRequirements } from '../src/chest-card-inventory.mjs';
import { MemoryPromoBudgetLedger } from '../src/promo-budget.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { readCheckoutQuote } from '../src/presale-checkout-quote.mjs';
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import { listVault, openVault } from '../src/blind-vault.mjs';
import { purchaseNotice } from '../src/notification-view.mjs';
import { buildReserveSuggestionTable } from '../src/refund-reserve.mjs';

const version = BLIND_CHEST_VERSION;
const packs = Object.values(BLIND_CHEST_CATALOG);
const hot = '0:' + '11'.repeat(32);
const buyer = '0:' + '22'.repeat(32);
const raw = n => String(BigInt(n) * 1000000000n);
const shop = options => new PresaleHotWalletEngine({
  open: true, hotWalletAddress: hot, chestRewardVersion: version, budgetLedger: new MemoryPromoBudgetLedger(), ...options,
});
const counts = entries => ['T1','T2','T3','T4','T5'].map(tier => entries.find(c => c.tier === tier)?.count ?? 0);
// Approved joint outcomes, expressed in whole A9 and percentage points.
const approved = [
  [199,[2,0,0,0,0],[[25,2000,[0,2,0,0,0]],[50,2500,[0,3,0,0,0]],[20,3000,[5,3,0,0,0]],[4,4000,[0,5,0,0,0]],[1,12500,[0,0,1,0,0]]]],
  [999,[0,2,0,0,0],[[25,11000,[0,1,1,0,0]],[50,12000,[0,3,1,0,0]],[20,20000,[0,1,2,0,0]],[4,30000,[0,10,2,0,0]],[0.9,60000,[0,10,4,0,0]],[0.1,60000,[0,10,4,0,1]]]],
  [4999,[0,0,1,0,0],[[30,70000,[0,10,4,0,0]],[20,75000,[0,20,5,0,0]],[40,100000,[0,0,0,1,0]],[7,110000,[0,0,1,1,0]],[2,150000,[0,0,5,1,0]],[0.5,500000,[0,0,10,1,0]],[0.5,500000,[0,0,10,1,1]]]],
  [9999,[0,0,2,0,0],[[25,150000,[0,10,2,1,0]],[25,155000,[0,10,4,1,0]],[15,165000,[0,10,7,1,0]],[30,205000,[0,10,9,1,0]],[2,350000,[0,10,5,2,0]],[2,350000,[0,10,5,2,1]],[1,1100000,[0,10,20,2,1]]]],
];

test('V3 config only sells four explicit SKUs and keeps six fixed receipts and all four retired realm SKUs', async () => {
  const env = { A9_CHEST_REWARD_VERSION: version };
  const vars = readFileSync(new URL('../wrangler.toml', import.meta.url),'utf8');
  assert.equal(vars.match(/^A9_CHEST_REWARD_VERSION = "blind-box-v3"$/gm)?.length, 3);
  const router = createApiRouter({ env, presaleEngine: shop(), stateStore: {
    getProtocolState: () => ({ currentRoundId: 1 }), listRounds: () => [], getRound: () => null, getTiming: () => ({}),
  } });
  const { body, status } = await router({ method:'GET', pathname:'/api/config', nowSec:1000 });
  assert.equal(status, 200);
  const { chestMall, presaleHotWallet, questCards } = body.data;
  assert.deepEqual(chestMall.skus, []);
  assert.deepEqual(chestMall.realmSkus.map(({zh,en}) => [zh,en]), [
    ['脉冲秘境','Pulse Realm'], ['共振秘境','Resonance Realm'],
    ['跃迁秘境','Shift Realm'], ['奇点秘境','Singularity Realm'],
  ]);
  assert.deepEqual(chestMall.realmSkus.map(c => c.totalPayGram), ['2.05','10.05','50.05','100.05']);
  assert.deepEqual(presaleHotWallet.allowedSkus, packs.map(p => p.skuId));
  assert.equal(presaleHotWallet.minOrderNano, '1990000000');
  assert.equal(presaleHotWallet.maxOrderNano, '999900000000');
  assert.equal(chestMall.maxQuantity,10);
  assert.equal(chestMall.feePerOrder,true);
  assert.equal(chestMall.storeInVault,true);
  assert.equal(chestMall.legacySkus.length,10);
  assert.ok(chestMall.legacySkus.every(s=>!REALM_S53_SKUS.includes(s.skuId)));
  assert.deepEqual(chestMall.s53Receipts.map(s=>s.skuId),REALM_S53_SKUS);
  assert.deepEqual(Object.keys(questCards.chestDrops), presaleHotWallet.allowedSkus);
  assert.deepEqual(Object.keys(questCards.chestReferralDrops), presaleHotWallet.allowedSkus);
  assert.equal(buildReserveSuggestionTable({ env }).tiers.length, 4);
  assert.throws(() => getChestCatalog('unknown'));
});

for (const [i, pack] of packs.entries()) {
  const { skuId, blindRewards } = pack;
  const [cent, ref, rows] = approved[i];
  test(skuId + ' 10,000 tickets, exact probabilities, SKU, buyer and referral exposure', () => {
    assert.equal(BigInt(pack.priceNano), BigInt(cent) * 10000000n);
    assert.deepEqual(counts(pack.referralCards), ref);
    assert.deepEqual(blindRewards.map(r => [r.weightBps/100, Number(BigInt(r.a9Raw)/1000000000n), counts(r.cards)]), rows);
    const outcomes = new Map();
    for (let j = 0; j < 10000; j++) {
      const result = blindRewardAt(skuId, j);
      outcomes.set(result, (outcomes.get(result) || 0) + 1);
    }
    assert.equal(outcomes.size, rows.length);
    for (const [row, n] of outcomes) assert.equal(row.weightBps, n);
    assert.deepEqual(Object.values(maximumChestCardRequirements(skuId,version)),
      ref.map((_, col) => Math.max(...rows.map(row => row[2][col]))));
    for (const n of [-1, 0.5, 10000]) assert.throws(() => blindRewardAt(skuId, n));
    assert.equal(blindRewardForBonus(skuId, '1'), null);
  });
  for (let pos=0, ticket=0; pos<rows.length; ticket += rows[pos++][0]*100) {
    const sample = (ticket + 0.5)/10000;
    const [,amount, cards] = rows[pos];
    test(skuId + ' pays ' + amount + ' once and releases precisely the unused budget', async () => {
      let draws = 0;
      const engine = shop({ network:'testnet', randomFn: () => { draws++; return sample; } });
      const spent = async () => (await engine.budgetLedger.getBucket('presale_promo')).spentRaw;
      const o = await engine.createOrderIntent(buyer, null, 1000, { skuId, ...(i ? {quantity:1,tgUserId:"buyer"} : {}) });
      assert.match(o.orderId,/^[0-9a-f]{32}$/);
      if (!i) { assert.equal(o.blindReward, null); assert.equal(o.cardQuotaA9Raw, null); }
      assert.equal(await spent(), pack.maxBoostA9Raw);
      assert.equal(draws, 0);
      const tx = { txHash:'tx_paid', finality:'finalized', to:hot, from:buyer, valueNano:o.payTonNano, memo:o.memo };
      await engine.ingestInbound(tx, 1001);
      assert.equal(draws, 0);
      assert.equal(await engine.queueConfirmedPayouts(1002), 1);
      await engine.ingestInbound(tx, 1003);
      assert.equal(await engine.queueConfirmedPayouts(1004), 0);
      const after = await engine.getOrder(o.orderId);
      assert.equal(draws, 1);
      if (i) {
        const owner={walletKey:buyer,network:'testnet',accountId:'buyer'};
        const sealed=(await listVault(engine.repo,owner))[0];
        assert.equal(sealed.reward,null);
        assert.equal(after.bonusRolled,true);
        assert.equal(after.bonusA9Raw,'0');
        assert.equal(await spent(), raw(amount-rows[0][1]));
        const selected=[{orderId:o.orderId,number:1}];
        const {boxes,openingId}=await openVault(engine,owner,selected,'reveal-one',1005);
        assert.equal(boxes[0].reward.rewardId,blindRewardAt(skuId,Math.floor(sample*10000)).rewardId);
        assert.equal(boxes[0].reward.a9Raw,raw(amount));
        assert.deepEqual(counts(boxes[0].reward.cards),cards);
        assert.deepEqual((await openVault(engine,owner,selected,'reveal-one',1006)).boxes,boxes);
        assert.equal(String((await engine.repo.getPayout('a9:'+openingId)).amount),raw(amount));
        assert.equal(draws,1);
        return;
      }
      assert.equal(after.bonusRolled, true);
      assert.equal(after.totalA9Raw, raw(amount));
      assert.deepEqual(counts(after.blindReward.cards), cards);
      assert.equal(after.cardQuotaA9Raw, raw(cards.reduce((sum,n,k) => sum + n * 10**(k+2),0)));
      assert.equal(await spent(), raw(amount-rows[0][1]));
      assert.equal(String((await engine.repo.getPayout('a9:'+o.orderId)).amount), raw(amount));
      const notice=purchaseNotice(await engine.repo.getOrder(o.orderId));
      assert.ok(notice.includes('开出 '+amount.toLocaleString('en-US')+' A9\n冲关卡共 '+cards.reduce((a,b)=>a+b,0)+' 张'));
      for (const {tier,count} of after.blindReward.cards) assert.ok(notice.includes('\n  '+tier+'   '+count+' 张'));
    });
  }
}

test('V3 prohibits amount-only purchase, former SKUs, BOOST, prototype keys and damaged snapshots', async () => {
  const engine = shop();
  const issue = (skuId, openMode, amount) => engine.createOrderIntent(buyer, amount, 1000, {skuId, openMode, quantity:1});
  for (const sku of ['chest_gold','chest_diamond','chest_v3_legendary','chest_v3_diamond','chest_v3_gold','chest_v3_singularity','constructor','toString','__proto__']) {
    await assert.rejects(issue(sku), {code:'UNKNOWN_SKU'});
  }
  await assert.rejects(issue(null, 'INSTANT', '9.99'), {code:'SKU_REQUIRED'});
  await assert.rejects(issue(packs[1].skuId, 'BOOST'), {code:'OPEN_MODE_NOT_OPEN'});
  const o = await issue(packs[1].skuId);
  const order = await engine.repo.getOrder(o.orderId);
  const quote = readCheckoutQuote(order);
  assert.equal(quote.chestRewardVersion, version);
  for (const patch of [{chestRewardVersion:'fixed-2x-v1'}, {maxBoostA9Raw:'0'}, {entry:'direct-v1'},
    {skuId:'chest_gold'}, {baseA9Raw:'1000'}, {openMode:'BOOST'}, {version:1}]) {
    assert.equal(readCheckoutQuote({...order, checkoutQuoteJson:JSON.stringify({...quote,...patch})}),null);
  }
});

test('400k bonus left suspends only two high tiers, with no odds change or silent downgrade', async () => {
  const engine = shop({budgetLedger: new MemoryPromoBudgetLedger({caps:{presale_promo:raw(400000)}})});
  for (const {skuId} of packs.slice(2))
    await assert.rejects(engine.createOrderIntent(buyer,null,1000,{skuId,quantity:1}), {code:'PROMO_BUDGET_EXHAUSTED'});
  for (const {skuId} of packs.slice(0,2)) assert.ok((await engine.createOrderIntent(buyer,null,1000,{skuId,quantity:1})).orderId);
});

test('local rehearsal holds the last T4 for just one buyer and restores it after expiry', async () => {
  const cards = new QuestCardEngine();
  cards.batchMinted.set('T4_TRADABLE',799);
  const engine = shop({questCardEngine:cards});
  const issue = (index, now = 1000) => engine.createOrderIntent(buyer,null,now,{skuId:packs[index].skuId,quantity:1});
  await assert.rejects(issue(3),{code:'CARD_SUPPLY_EXHAUSTED'});
  const both = await Promise.allSettled([issue(2),issue(2)]);
  assert.equal(both.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(both.find(r=>r.status==='rejected').reason.code,'CARD_SUPPLY_EXHAUSTED');
  const next = both.find(r=>r.status==='fulfilled').value.expiresAt+1;
  await engine.releaseExpiredOrRefundedReservations(next);
  assert.ok((await issue(2,next)).orderId);
});

test('mixed old and new senders block public V3 sales and a disabled sale still permits old receipt lookup', async () => {
  const env = {A9_PROTOCOL_VERSION:'v17.5', A9_NETWORK:'mainnet', A9_CHEST_REWARD_VERSION:version, A9_PRESALE_OPEN:'1'};
  const check = values => buildReadiness({ env, nowSec:1000, ps:{}, heartbeats:values.map(v=>({
    role:'payout_daemon',network:'mainnet',lastSeenAt:990,meta:{status:'ok',executeLive:true,blindBoxV3:v},
  })) }).publicBlockers.includes('BLIND_BOX_RUNNER_UNAVAILABLE');
  assert.equal(check([true]),false);
  assert.equal(check([true,undefined]),true);
  assert.equal(check(['true']),true);
  const router = createApiRouter({
    env:{A9_CHEST_REWARD_VERSION:'fixed-2x-v1',A9_PRESALE_OPEN:'0'},
    stateStore:{getProtocolState:()=>({currentRoundId:0}),listRounds:()=>[],getTiming:()=>({})},
  });
  const {body} = await router({method:'GET',pathname:'/api/config',nowSec:1000});
  assert.equal(body.data.chestMall.legacySkus.filter(s=>!REALM_S53_SKUS.includes(s.skuId)).length,8);
  assert.deepEqual(body.data.chestMall.legacySkus.slice(8).map(s=>s.skuId),REALM_S53_SKUS);
  assert.ok(body.data.chestMall.legacySkus.every(s=>s.chestRewardVersion===version));
  assert.equal(body.data.presaleHotWallet.allowedSkus.some(id=>id.startsWith('chest_v3_')),false);
});

test('V9.1 memory rehearsal recovers cards, hides aggregate bonuses and runs order effects once', async ()=>{
  const cards=new QuestCardEngine(), notices=[], assists=[];
  const owner={walletKey:buyer,network:'testnet',accountId:'buyer'};
  const engine=shop({network:'testnet',jettonMasterAddress:'0:'+'a2'.repeat(32),randomFn:()=>0.55,
    questCardEngine:cards, broadcaster:{broadcastWhaleExchange:async ({order})=>notices.push(purchaseNotice(order))},
    chestEngine:{creditPaidReferralAssist:async params=>assists.push(params)}});
  const o=await engine.createOrderIntent(buyer,null,100,{skuId:packs[0].skuId,quantity:2,
    referrerId:'0:'+'56'.repeat(32),tgUserId:'buyer'});
  await engine.ingestInbound({txHash:'43'.repeat(32),finality:'finalized',to:hot,from:buyer,valueNano:o.payTonNano,memo:o.memo},101);
  await engine.queueConfirmedPayouts(102);
  const notice=purchaseNotice(await engine.repo.getOrder(o.orderId));
  assert.match(notice,/脉冲秘境 2 个.*3\.98 GRAM\n发货费 0\.06 GRAM（每单一次），合计 4\.04 GRAM/);
  assert.match(notice,/我的秘境/);
  assert.doesNotMatch(notice,/开出|冲关卡|A9|T[1-5]/);
  await assert.rejects(openVault(engine,owner,[1,2].map(number=>({orderId:o.orderId,number})),'open-both',103),
    {code:'INVALID_BOX_SELECTION',status:400});
  assert.ok((await listVault(engine.repo,owner)).every(b=>b.status==='SEALED' && b.reward===null));
  assert.equal(engine.repo.payouts.size,0);
  const deliver=async (number,now)=>{
    const opened=await openVault(engine,owner,[{orderId:o.orderId,number}],'open-one-'+number,now);
    const p=await engine.repo.getPayout('a9:'+opened.openingId);
    const receipt=confirmedA9Fixture(p,hot);
    await engine._markConfirmed(p,receipt.txHash,now+1,null,null,receipt.a9Receipt);
  };
  const mint=cards.mintChestCards.bind(cards);
  cards.mintChestCards=async()=>{throw Error('offline');};
  await deliver(2,103);
  assert.equal((await listVault(engine.repo,owner))[1].cardsDelivered,false);
  assert.equal(notices.length+assists.length+cards.promoJobs.size,0);
  cards.mintChestCards=mint;
  await engine.queueConfirmedPayouts(105);
  assert.equal((await listVault(engine.repo,owner))[1].cardsDelivered,true);
  await deliver(1,106);
  await engine.queueConfirmedPayouts(108);
  assert.equal(cards.cards.size,6);
  assert.equal(cards.promoJobs.size,1);
  assert.equal(JSON.parse([...cards.promoJobs.values()][0].cardsJson)[0].count,4);
  assert.equal(notices.length,1);
  assert.match(notices[0],/A9 已确认到账/);
  assert.equal(assists.length,1);
});
