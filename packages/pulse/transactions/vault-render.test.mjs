import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate, payableOrder, skus, team} from '../candidate-fixture.mjs';
import {shareOrderStrings} from './checkout.js';
import {friendlyWallet} from './session.js';

test('vault string sharing preserves every field, order identity and independent receipts',()=>{
  const seed={skuId:'bronze',orderId:'1',memo:'buy:1',status:'EXPIRED',payTo:'one',payTonNano:'11',canCancel:false,receipt:{cards:['card']}};
  const source=[seed,{...seed,orderId:'2',memo:'buy:2',payTo:'two',payTonNano:'011',status:'PENDING_PAYMENT',canCancel:true},
    {...seed,orderId:'3',payTonNano:11,skuId:'__proto__'}, {...seed,orderId:'4',skuId:'__proto__',receipt:null},
    {status:'EXPIRED',orderId:'5'}, {orderId:'6',status:'EXPIRED',payTo:null}];
  const raw=JSON.stringify(source);
  const rows=JSON.parse(raw),original=[...rows];
  shareOrderStrings(rows);
  assert.equal(JSON.stringify(rows),raw);
  rows.forEach((r,i)=>assert.equal(r,original[i]));
  rows[0].receipt.cards.pop();
  rows[0].status='PENDING_PAYMENT';
  assert.deepEqual(rows.slice(1),source.slice(1));
  const other=JSON.parse(raw);
  shareOrderStrings(other);
  assert.equal(JSON.stringify(other),raw);
});

for (const surface of ['web','mini']) {
  test(surface+' · vault dates, recipients and keyboard disclosure stay attached to their own row',async t=>{
    const {page,state,login,errors}=await openCandidate(t,surface);
    await login();
    const order=payableOrder(state,skus[0]);
    const times=await page.evaluate(()=>[new Date(2026,0,3,0,4,5),new Date(2026,10,23,23,59,58)].map(date=>date.getTime()/1000));
    state.orders=[order.payTo,order.payTo,team].map((payTo,i)=>({
      ...order,orderId:String(i+1).repeat(32),payTo,serverNow:times[0]-100,expiresAt:times[0],
      canCancel:false,paymentAvailable:false,actionReason:'CHECKING'
    }));
    state.ledger=times.map((time,i)=>({time,id:'event'+i,type:'reward',status:'COMPLETED',
      flows:[{asset:'A9',direction:'in',raw:String(i+5)+'000000000'}],
      detail:{rewardRaw:String(i+5)+'000000000',orderId:state.orders[i].orderId}}));
    state.requests.length=0;
    await page.evaluate(()=>location.hash='/rewards');
    const articles=page.locator('#chest-orders article');
    const entries=page.locator('.ledger-entry');
    for(const english of [true,false]){
      const lang=english?'en':'zh';
      const expected=await page.evaluate(({times,english})=>{
        const format=new Intl.DateTimeFormat(english?'en-GB':'zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
        return {dates:times.map(s=>format.format(s*1000)),deadline:new Date(times[0]*1000).toLocaleString(english?'en':'zh-CN',
          {dateStyle:'short',timeStyle:'medium',hourCycle:'h23'})};
      },{times,english});
      await page.locator('html[lang^='+lang+'] .ledger-entry').first().waitFor();
      await articles.nth(2).waitFor();
      for(const [i,order] of state.orders.entries()){
        const article=articles.nth(i);
        assert.ok((await article.textContent()).includes(expected.deadline));
        assert.deepEqual(await article.locator('[data-copy-ref]').evaluateAll(nodes=>nodes.map(el=>el.dataset.copyRef)),
          [order.orderId,friendlyWallet(order.payTo)]);
      }
      for(const i of [1,0]){
        const entry=entries.nth(i);
        assert.ok((await entry.locator('small').textContent()).includes(expected.dates[i]));
        await entry.locator('summary').press('Enter');
        const info=entry.locator('.ledger-info');
        await info.waitFor();
        assert.equal(await info.locator('[data-copy-ref]').getAttribute('data-copy-ref'),state.orders[i].orderId);
        assert.ok((await info.innerText()).includes((i+5)+' A9'));
      }
      if(english)await page.locator('[data-action=language]').first().click();
    }
    await page.locator('.member-wallet .privacy').press('Enter');
    await entries.nth(0).locator('summary').press('Enter');
    await entries.nth(0).locator('.ledger-info').waitFor();
    assert.doesNotMatch(await entries.nth(0).innerText(),/5 A9/);
    assert.deepEqual(state.submissions,[]);
    assert.ok(state.requests.every(r=>r.method==='GET'));
    assert.deepEqual(errors,[]);
  });
}

test('vault lock amounts leave unit space and long values can wrap without clipping',async t=>{
  const {page,state,login,errors}=await openCandidate(t,'web',{viewport:{width:393,height:710}});
  await login();
  state.ledger=['lock','unlock'].map((direction,i)=>({
    id:'lock'+i,type:i?'claim':'stake',status:'VERIFIED',time:1700000000+i,
    flows:[{asset:'A9',direction,raw:'1000000000000'}],detail:{roundId:2}
  }));
  await page.evaluate(()=>location.hash='/rewards');
  const values=page.locator('.ledger-flow .lock,.ledger-flow .unlock');
  await values.nth(1).waitFor();
  // A wider font can make the text just fill the column on Linux.
  for(const [width,expand] of [[393],[320],[430],[393],[393,true],[320]]){
    if (expand)
      await page.addStyleTag({content:'.ledger-flow b{letter-spacing:0.5px}'});
    await page.setViewportSize({width,height:710});
    const rows=await values.evaluateAll(async nodes=>{
      await document.fonts.ready;
      return nodes.map(el=>{
        const range=document.createRange();
        range.selectNodeContents(el);
        const lines=new Set(Array.from(range.getClientRects(),r=>Math.round(r.top)));
        return {lines:lines.size,space:el.clientWidth-range.getBoundingClientRect().width};
      });
    });
    assert.equal(rows.length,2);
    assert.ok(rows.every(r=>r.lines===1 && r.space>=1),JSON.stringify({width,rows}));
  }
  await page.setViewportSize({width:320,height:568});
  assert.ok(await values.first().evaluate(el=>{
    el.style.fontSize='28px';
    el.textContent='888,888,888,888,888.88 A9';
    return el.scrollWidth<=el.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth;
  }));
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors,[]);
});
