import test from 'node:test';
import assert from 'node:assert/strict';
import {CHEST_MALL_CATALOG} from '../../../backend/src/chest-engine.mjs';
import {a9Display,a9Line,a9Markup,raw,usd} from '../js/money.js';
import {posterOffer} from './poster.js';

test('A9 display · truncate only the quantity, preserve each nano in details and leave quotes unchanged',()=>{
  for (const [value,text,full] of [
    [0n,'0','0.000000000'],[1n,'<0.01','0.000000001'],[9999999n,'<0.01','0.009999999'],
    [10000000n,'0.01','0.010000000'],[999999999n,'≈0.99','0.999999999'],
    [1000000000n,'1','1.000000000'],[1000000001n,'≈1','1.000000001'],
    [1100000000n,'1.1','1.100000000'],[1230000000n,'1.23','1.230000000'],
    ['9007199254740993','≈9,007,199.25','9,007,199.254740993'],
    [10000000000000000000n,'10,000,000,000','10,000,000,000.000000000'],
  ]) {
    assert.deepEqual(a9Display(value),{text,exact:full+' A9'});
    assert.deepEqual(a9Line(value),[text+' A9',full+' A9']);
    assert.equal(a9Markup(value),'<span title="'+full+' A9">'+text.replace('<','&lt;')+'</span>');
  }
  assert.equal(a9Markup(null),'—');
  assert.equal(raw('1050000001'),'1.050000001');
  assert.equal(usd('174000'),'$0.00174000');
  assert.throws(()=>a9Markup('<svg>'));
  assert.throws(()=>a9Display(-1n));
});

test('Invitation posters · six real catalog offers, both languages, raw and normalized amounts, no fallback on mismatched totals',()=>{
  const zh=(a,b)=>a,en=(a,b)=>b;
  const skus=Object.values(CHEST_MALL_CATALOG);
  assert.equal(skus.length,6);
  for (const [index,sku] of skus.entries()) {
    for(const t of [zh,en]){
      const offer=posterOffer(t,sku);
      assert.deepEqual(offer,{index,name:t(sku.zh,sku.en),cards:t(sku.guaranteedCardsZh,sku.guaranteedCardsEn),
        amount:a9Display(sku.baseA9Raw),price:raw(sku.priceNano),total:raw(sku.totalPayNano)});
      assert.deepEqual(posterOffer(t,{...sku,baseA9Raw:BigInt(sku.baseA9Raw),totalPayNano:BigInt(sku.totalPayNano)}),offer);
      for (const invalid of [{skuId:'other'},{deliveryFeeNano:null},{baseA9Raw:0n},{totalPayNano:1n},{tier:'other'}])
        assert.equal(posterOffer(t,{...sku,...invalid}),null);
    }
    const custom={...sku,guaranteedCardsZh:'中文',guaranteedCardsEn:'English'};
    assert.equal(posterOffer(zh,custom).cards,'中文');
    assert.equal(posterOffer(en,custom).cards,'English');
  }
});
