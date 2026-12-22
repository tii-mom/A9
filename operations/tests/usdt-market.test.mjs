import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatTonAddress, parseTonAddress } from '../../backend/src/ton-address.mjs';
import { makeExampleFixture } from '../lib/open-round-example.mjs';
import { previewFromFixture, reviewUsdtMarket, TON_USDT_MASTER, evidenceDigest, decideOpenRound } from '../lib/market-oracle.mjs';

const friendly = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const address = n => '0:'+n.repeat(64);
function input(kind='first') {
  const { config:base,chain,asOfSec } = makeExampleFixture(kind);
  const bindings = [{address:address('a'),fxMarket:'venue-a'}, {address:address('b'),fxMarket:'venue-b'}];
  const config = { mode:'dual-independent', network:'mainnet', ...base.contracts, poolAddress:bindings[0].address, expected:base.expected,
    policy:base.policy, bindings, usdtMaster:friendly, maxDepegBps:50, minPoolUsdtMicro:'1000000000' };
  const reserves = { reserveA9Raw:'1000000000000000', reserveUsdtMicro:kind==='first'?'1160000000':'1740000000',
    usdtUsdE8:'100000000' };
  const markets = bindings.map(binding=>({
    ...binding, network:'mainnet', deployed:true, jettonMaster:config.jettonMaster, usdtMaster:TON_USDT_MASTER,
    a9Decimals:9, usdtDecimals:6, observedAtSec:asOfSec, fxObservedAtSec:asOfSec, ...reserves,
    hours:Array.from({length:24},(_,i)=>({endSec:asOfSec-60-(23-i)*3600,...reserves})),
  }));
  return {config,chain,asOfSec,nowSec:asOfSec,markets};
}
test('9 vs 6: one million A9 / 1160 USDT, exact micro out and 24h TWAP',()=>{
  const params = input();
  params.markets[0].usdtMaster = friendly;
  params.markets[1].usdtMaster = TON_USDT_MASTER.toUpperCase();
  const {decision,evidence} = reviewUsdtMarket(params);
  assert.equal(decision.allowed,true);
  assert.equal(decision.productionReady,false);
  assert.equal(decision.evidenceHash,evidenceDigest(evidence));
  assert.equal(decideOpenRound(evidence).allowed,false);
  assert.equal(decision.calculation.twap.meanFloorUsdE8,'116000');
  assert.deepEqual(decision.calculation.depth[0], {
    reserveA9Raw:'1000000000000000', reserveUsdtMicro:'1160000000', usdtUsdE8:'100000000',
    poolImpliedA9UsdE8:'116000',a9SideUsdE8:'116000000000',usdtSideUsdE8:'116000000000',
    referenceSell:{sellA9Raw:'1000000000000',outUsdtMicro:'1155368',slippageBps:'40'},
  });
});
test('later TWAP uses each hourly FX, uint128 reserves above safe Number and floor only',()=>{
  const p = input('second');
  for (const m of p.markets) {
    for (const row of [m,...m.hours]) {
      row.reserveA9Raw='10000000000000000000000000';
      row.reserveUsdtMicro='17400000000000000001';
    }
    m.hours[0].usdtUsdE8='99500000';
  }
  const {decision} = reviewUsdtMarket(p);
  assert.equal(decision.plan.twap24hUsdE8,'173963');
  assert.equal(decision.plan.targetPriceUsdE8,'260945');
  assert.equal(decision.calculation.depth[1].usdtSideUsdE8,'1740000000000000000100');
});
test('active: completed observation, no open, 12 qualified hours',()=>{
  const {decision,settlement} = reviewUsdtMarket(input('active'));
  assert.equal(decision.allowed,false);
  assert.equal(settlement.canSubmitSettle,true);
  assert.equal(settlement.observation.qualifiedCandles,12);
});
for (const [name,mutate,code] of [
  ['not enabled',p=>delete p.config.mode,'USDT_DISABLED'],
  ['single pool',p=>p.markets.pop(),'DUAL_MARKET_REQUIRED'],
  ['duplicate via site alias',p=>{p.markets[1].origin='different';p.markets[1].address=formatTonAddress(0,parseTonAddress(p.markets[0].address).hash);},'DUPLICATE_MARKET'],
  ['same FX venue',p=>p.config.bindings[1].fxMarket='venue-a','DUPLICATE_MARKET'],
  ['spoof both config and observed master',p=>p.config.usdtMaster=p.markets[0].usdtMaster=address('c'),'USDT_MASTER_MISMATCH'],
  ['asset override inside hour',p=>p.markets[0].hours[3].usdtMaster=address('b'),'CONFIG_INVALID'],
  ['fake asset',p=>p.markets[1].usdtMaster=address('c'),'POOL_IDENTITY_MISMATCH'],
  ['wrong decimals',p=>p.markets[1].usdtDecimals=9,'POOL_IDENTITY_MISMATCH'],
  ['test-only friendly',p=>p.markets[0].usdtMaster=formatTonAddress(0,parseTonAddress(friendly).hash,{testOnly:true}),'MAINNET_ADDRESS_REQUIRED'],
  ['wrong A9',p=>p.markets[0].jettonMaster=address('c'),'POOL_IDENTITY_MISMATCH'],
  ['depeg up',p=>p.markets[1].usdtUsdE8='100500001','USDT_DEPEG'],
  ['historical depeg down',p=>p.markets[0].hours[3].usdtUsdE8='99499999','USDT_DEPEG'],
  ['zero depth',p=>p.markets[1].reserveUsdtMicro='0','INTEGER_OUT_OF_RANGE'],
  ['thin side',p=>p.markets[0].reserveUsdtMicro='999999999','POOL_DEPTH_TOO_LOW'],
  ['slippage',p=>p.config.policy.depth.referenceSellA9Raw='100000000000000','POOL_SLIPPAGE_TOO_HIGH'],
  ['stale',p=>p.markets[0].fxObservedAtSec-=121,'SOURCE_STALE'],
  ['expired',p=>p.nowSec+=300,'EVIDENCE_EXPIRED'],
  ['jump',p=>p.markets[0].hours[1].reserveUsdtMicro='5555000000','ABNORMAL_PRICE_JUMP'],
  ['wrong A9 decimals',p=>p.markets[1].a9Decimals=6,'POOL_IDENTITY_MISMATCH'],
  ['wrong pool',p=>p.markets[1].address=address('c'),'POOL_IDENTITY_MISMATCH'],
  ['cross-pool disagreement',p=>p.markets[1].reserveUsdtMicro=String(BigInt(p.markets[1].reserveUsdtMicro)*103n/100n),'SOURCE_DISAGREEMENT'],
  ['1000x spot',p=>p.markets[0].reserveUsdtMicro+='000','POOL_PRICE_DISAGREEMENT'],
  ['unsafe Number',p=>p.markets[0].reserveA9Raw=2**54,'INVALID_INTEGER'],
  ['missing hour',p=>p.markets[0].hours.shift(),'WINDOW_NOT_COVERED'],
]) test('open and settle block '+name,()=>{
  for (const kind of ['first','active']) {
    const p=input(kind);
    mutate(p);
    assert.throws(()=>reviewUsdtMarket(p),e=>e.code===code || e.details?.includes?.(code));
  }
});

test('GRAM later and absent pool evidence retain 2e4efb0 digests',()=>{
  for (const [kind,digest] of [
    ['second','e1530460032f23a2170e88bf8924b3129708a7b2ab0e842965593b68d14dec28'],
    ['no-pool','b2f9fc66bae8b454ae4e7916ce138920c9e012fcf26377d67c95bde0fe44e0d1'],
  ]) {
    assert.equal(previewFromFixture(makeExampleFixture(kind)).evidenceHash,'sha256:'+digest);
  }
});
