import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {openCandidate} from '../candidate-fixture.mjs';
const {chromium,webkit}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');

async function enter(t,engine,{top=false,observe=true,viewport={width:390,height:844}}={}) {
  const {page,state,login,errors}=await openCandidate(t,'mini',{engine,viewport,density:2});
  await login();
  if (!observe) await page.evaluate(()=>{window.IntersectionObserver=undefined});
  state.listings=Array.from({length:15},(_,i)=>{
    const id=String(700+i).padStart(12,'0'),tier='T'+(1+Math.floor(i/3));
    return {...state.listingTemplate,listingId:'qcl_'+id,cardId:'qc_'+id,tier,
      faceValueRaw:state.config.questCards.tiers[tier].faceValueRaw,
      askA9Raw:String(BigInt(top?16-i:i+1)*1000000000n)};
  });
  const transfers=[];
  const ready=page.waitForResponse(r=>new URL(r.url()).pathname==='/foil/rare.webp');
  // Keep a failed layout assertion from leaving an unhandled waiter on teardown.
  ready.catch(()=>{});
  page.on('response',r=>{
    if(/\/foil\/(rare|crystal)\.webp/.test(r.url()))transfers.push([r.url(),r.status()]);
  });
  await page.evaluate(()=>{location.hash='/market?tab=trade&view=buy'});
  const tiles=page.locator('.offer-grid .listing');
  await tiles.last().waitFor({state:'attached'});
  assert.equal(await tiles.count(),15);
  const rare=await page.locator('script[data-rare]').evaluate(el=>new URL(el.dataset.rare,document.baseURI).href);
  const check=async el=>{
    assert.equal(await (await ready).finished(),null);
    assert.ok(await el.evaluate((el,url)=>getComputedStyle(el).backgroundImage.includes(url),rare));
    assert.deepEqual(transfers,[[rare,200]]);
    assert.deepEqual(errors,[]);
    assert.equal(state.submissions.length+state.signingActions.length,0);
  };
  return {page,tiles,transfers,check};
}

for(const engine of [chromium,webkit]) {
  test(engine.name()+' · the distant rare print waits for its row without moving or replacing a listing',async t=>{
    const {page,tiles,transfers,check}=await enter(t,engine);
    const face=tiles.nth(9).locator('.pass-4 .emblem');
    const bounds=await face.boundingBox();
    const geometry=()=>face.evaluate(el=>[el.offsetWidth,el.offsetHeight]);
    const before=await geometry();
    assert(bounds.y>844+280);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.deepEqual(transfers,[]);
    const original=await face.elementHandle();
    await page.evaluate(y=>scrollBy(0,y-innerHeight-145),bounds.y);
    await check(face);
    assert.ok((await face.boundingBox()).y>844);
    await tiles.last().scrollIntoViewIfNeeded();
    await check(tiles.last().locator('.pass-5 .emblem'));
    assert.equal(await original.evaluate(e=>e.isConnected),true);
    assert.deepEqual(await geometry(),before);
  });
}
test('Mini · a compact market defers the rare sheet until the next row approaches',async t=>{
  const viewport={width:375,height:667};
  const {page,tiles,transfers,check}=await enter(t,webkit,{viewport});
  const face=tiles.nth(9).locator('.pass-4 .emblem');
  const {y}=await face.boundingBox();
  assert(y>viewport.height+192 && y<viewport.height+280,String(y));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.deepEqual(transfers,[]);
  await page.evaluate(y=>scrollBy(0,y-innerHeight-145),y);
  await check(face);
  assert.ok((await face.boundingBox()).y>viewport.height);
});

test('Mini · first-row T5 and browsers without intersection tracking keep the full print',async t=>{
  for(const observe of [true,false]){
    const {tiles,check}=await enter(t,chromium,{top:observe,observe});
    if(!observe)await tiles.last().scrollIntoViewIfNeeded();
    await check(tiles.nth(observe?0:14).locator('.pass-5 .emblem'));
  }
});
test('Mini · resorting an offscreen rare card into the first row immediately loads it',async t=>{
  const {page,tiles,check}=await enter(t,chromium);
  await page.getByLabel('Sort',{exact:true}).selectOption({index:1});
  await check(tiles.first().locator('.pass-5 .emblem'));
});
