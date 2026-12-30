import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate,payableOrder,skus} from '../candidate-fixture.mjs';

async function open(t,surface,options={},withHistory=false) {
  const ctx=await openCandidate(t,surface,{hasTouch:true,viewport:{width:320,height:568},
    channels:{mini:surface==='mini'}});
  const {page,state}=ctx;
  const order={...payableOrder(state,skus[0]),serverNow:Math.floor(Date.now()/1000),
    canCancel:true,actionReason:'READY',...options};
  state.orders=[order];
  if(withHistory) for(let i=1;i<=12;i++)state.orders.push({...order,orderId:i.toString(16).padStart(32,'0'),status:'EXPIRED'});
  await ctx.login();
  state.requests.length=0;
  await page.evaluate(()=>location.hash='/rewards?view=orders');
  const item=page.locator('#chest-orders article').first();
  await item.waitFor();
  return {...ctx,order,item,act:name=>item.getByRole('button',{name,exact:true})};
}
const writes=state=>state.requests.filter(r=>r.method==='POST'&&r.path.startsWith('/api/presale/')).map(r=>r.path);

for (const surface of ['web','mini']) {
  test(surface+' · original order only, fresh server check and exactly one wallet review', async t=>{
    const {page,state,act,order,errors,expectNoOverflow}=await open(t,surface);
    await act('Continue payment').waitFor();
    await expectNoOverflow('pending actions');
    await act('Continue payment').tap();
    const verify=page.getByRole('button',{name:'Verify and open wallet',exact:true});
    await verify.waitFor();
    assert.ok(state.requests.some(r=>r.method==='GET'&&r.path.endsWith(order.orderId)&&r.query==='?actions=1'));
    assert.deepEqual(writes(state),[]);
    assert.equal(state.submissions.length,0);
    await verify.evaluate(button=>{button.click();button.click();});
    await page.waitForFunction(()=>document.querySelector('#chest-orders .delivery-steps [aria-current]'));
    assert.deepEqual(state.signingActions,['presale']);
    assert.equal(state.submissions.length,1);
    assert.equal(state.requests.find(r=>r.path==='/api/wallet/signing-review').body.refId,order.orderId);
    assert.deepEqual(writes(state),[]);
    assert.equal(await act('Cancel order').count(),0);
    assert.deepEqual(errors,[]);
  });
  test(surface+' · deliberate cancellation, one POST on double tap, and direct never restarts',async t=>{
    const {page,state,act,order,errors,expectNoOverflow}=await open(t,surface,{
      paymentAvailable:false,checkoutQuoteVersion:3,actionReason:'DIRECT'});
    assert.equal(await act('Continue payment').count(),0);
    await act('Cancel order').tap();
    await expectNoOverflow('confirmation');
    await act('Keep order').press('Enter');
    assert.deepEqual(writes(state),[]);
    await act('Cancel order').press('Enter');
    await act('I have not paid · Cancel').evaluate(button=>{button.click();button.click();});
    const check=act('Check original order');
    await check.waitFor();
    const heading=page.locator('#chest-orders article h3').first();
    await check.tap();
    await page.waitForFunction(()=>!document.querySelector('#chest-orders article button').disabled);
    assert.match(await heading.innerText(),/Payment stopped/i);
    order.directClosed=true;
    await check.tap();
    const summary=page.locator('#chest-orders article').first().locator('summary');
    await summary.locator('.order-outcome b').filter({hasText:/^Closed$/}).waitFor();
    await summary.tap();
    await heading.filter({hasText:/^Closed$/}).waitFor();
    assert.deepEqual(writes(state),['/api/presale/orders/'+order.orderId+'/cancel']);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

test('server clock takes precedence and cannot release an order or trigger signing',async t=>{
  const {page,state,act,item,errors}=await open(t,'web',{serverNow:1850000000,expiresAt:1850000003});
  assert.equal(await act('Continue payment').count(),0);
  await act('Cancel order').waitFor();
  await item.getByText(/Deadline reached/).waitFor();
  assert.equal(await act('Cancel order').count(),0);
  assert.equal(await item.getByText('Closed',{exact:true}).count(),0);
  assert.deepEqual(writes(state),[]);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
  await page.evaluate(()=>location.hash='/round');
});

test('a new wallet intent before confirmation blocks a stale pay button and survives refresh',async t=>{
  const {page,state,act,order,errors}=await open(t,'web',{},true);
  await act('Continue payment').waitFor();
  Object.assign(order,{paymentAvailable:false,canCancel:false,actionReason:'CHECKING'});
  await act('Continue payment').tap();
  await act('Continue payment').waitFor({state:'detached'});
  const pages=page.locator('#chest-orders .ledger-pages');
  await pages.getByRole('button',{name:'Next'}).tap();
  await pages.getByRole('button',{name:'Previous'}).tap();
  assert.equal(await act('Cancel order').count(),0);
  assert.equal(await act('Continue payment').count(),0);
  await page.locator('.refresh-vault').click();
  await page.locator('#chest-orders').getByText(/Checking this order/).waitFor();
  assert.equal(await act('Cancel order').count(),0);
  assert.equal(await act('Continue payment').count(),0);
  assert.deepEqual(writes(state),[]);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});
