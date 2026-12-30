import {BLIND_CHEST_CATALOG} from '../../backend/src/chest-engine.mjs'
import {openCandidate,payableOrder,skus} from './candidate-fixture.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
for(const [surface,width] of [['web',390],['mini',320],['web',900]])test(surface+' '+width+' compact vault, historic details & payment checks',async t=>{
 const {state,page,errors,login,expectNoOverflow,origin}=await openCandidate(t,surface,{deferNavigation:true,viewport:{width,height:width===320?568:820}})
 const [pulse]=Object.values(BLIND_CHEST_CATALOG)
 const sample=payableOrder(state,skus.find(s=>s.skuId==='chest_bronze'))
 const order=(n,status,more={})=>({...sample,status,orderId:String(n).repeat(32),memo:'buy:'+String(n).repeat(32),paymentAvailable:false,createdAt:1798651200-3600*n,...more})
 const delivered={cardDeliveryStatus:'DONE',inboundTxHash:'92'.repeat(32),payoutTxHash:'94'.repeat(32),issuedCards:[{tier:'T2'},{tier:'T2'},{tier:'T2'}]}
 state.orders=[order(1,'COMPLETED',delivered),order(2,'CANCELLED'),order(3,'EXPIRED'),order(4,'BOX_STORED',{skuId:pulse.skuId,quantity:2,deliveryFeeNano:pulse.deliveryFeeNano,payTonNano:String(2n*BigInt(pulse.priceNano)+BigInt(pulse.deliveryFeeNano)),sealedCount:1}),order(5,'EXPIRED',{checkoutQuoteVersion:3,directClosed:false}),order(6,'COMPLETED'),order(7,'PENDING_PAYMENT')]
 state.config.chestMall.legacySkus=skus
 state.config.chestMall.skus=Object.values(BLIND_CHEST_CATALOG)
 await page.goto(origin+'/?lang=en&theme=dark#/market')
 await login()
 await page.evaluate(()=>{location.hash='#/rewards?view=orders'})
 const rows=page.locator('#chest-orders .tx-item')
 try {
 await rows.nth(5).waitFor({state:'attached'})
 if(width!==320)await page.locator('[data-action=language]').first().click()
 await rows.first().waitFor()
 await page.evaluate(()=>document.fonts.ready)
 await page.waitForTimeout(180)
 await page.evaluate(()=>window.scrollTo(0,0))
 await page.waitForTimeout(160)
 if(process.env.A9_CAPTURE) await page.screenshot({path:process.env.A9_CAPTURE+'/vault-'+width+'.png'})
 await expectNoOverflow('vault')
 await page.locator('.vault-tabs').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}))
 if(process.env.A9_CAPTURE) await page.screenshot({path:process.env.A9_CAPTURE+'/orders-'+width+'.png'})
 assert.deepEqual(errors,[])
 assert.equal(await page.locator('.member-wallet picture,.member-wallet .mint').count(),0)
 for (let i=0;i<6;i++) assert.equal(await rows.nth(i).evaluate(el=>el.classList.contains('order-compact')),i<4,'row '+i)
 assert.ok((await rows.first().boundingBox()).height<96)
 assert.ok(await rows.nth(3).locator('a.btn').isVisible())
 assert.match(await rows.nth(3).innerText(),/脉冲秘境|Pulse Realm/)
 const refs=rows.first().locator('details.refs')
 assert.equal(await refs.getAttribute('open'),null)
 await refs.locator('summary').click()
 assert.match(await refs.innerText(),/1,500 A9/)
 assert.ok(await refs.locator('button.btn').first().isVisible())
 await refs.locator('summary').click()
 assert.ok(await rows.nth(4).locator('button.btn').isVisible())
 const controls=page.locator('#chest-orders .ledger-pages button')
 await controls.last().click()
 assert.equal(await rows.count(),1)
 assert.equal(await rows.locator('.order-status').count(),1)
 assert.ok(!await rows.first().evaluate(el=>el.classList.contains('order-compact')))
 await controls.first().click()
 assert.equal(await rows.count(),6)
 assert.equal(state.submissions.length,0)
 } catch(e){console.log(errors,(await page.locator('body').innerText()).slice(0,490));throw e}
})
