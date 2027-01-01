import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {card,openCandidate} from '../candidate-fixture.mjs';
const {chromium,webkit}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');

async function enter(t,engine,{top=false,observe=true,density=2,viewport={width:390,height:844}}={}) {
  const {page,state,login,errors}=await openCandidate(t,'mini',{engine,viewport,density,channels:{mini:true}});
  await login();
  if (!observe) await page.evaluate(()=>{window.IntersectionObserver=undefined});
  state.listings=Array.from({length:15},(_,i)=>{
    const id=String(700+i).padStart(12,'0'),tier='T'+(1+Math.floor(i/3));
    return {...state.listingTemplate,listingId:'qcl_'+id,cardId:'qc_'+id,tier,
      faceValueRaw:state.config.questCards.tiers[tier].faceValueRaw,
      askA9Raw:String(BigInt(top?16-i:i+1)*1000000000n)};
  });
  const transfers=[];
  page.on('response',r=>{
    if(/\/foil\/(rare(?:-(?:[23]x|t[45]))?|crystal)\.(?:avif|webp)/.test(r.url()))transfers.push([r.url(),r.status()]);
  });
  await page.evaluate(()=>{location.hash='/market?tab=trade&view=buy'});
  const tiles=page.locator('.offer-grid .listing');
  await tiles.last().waitFor({state:'attached'});
  assert.equal(await tiles.count(),15);
  const check=async (el,{afterNavigation=false}={})=>{
    await page.waitForFunction(node=>node.hasAttribute('data-print'),await el.elementHandle());
    const image=await el.evaluate(node=>{
      const width=node.offsetWidth*Math.max(2,devicePixelRatio);
      return {size:+node.dataset.print,expected:width<=144?144:width<=288?288:432,
        src:node.style.getPropertyValue('--card-print'),canvas:node.querySelector('canvas')!==null};
    });
    assert.equal(image.size,image.expected);
    assert.match(image.src,/^url\("blob:/);
    assert.equal(image.canvas,false);
    // Sorting must not generate a separate image for each listing.
    if (!afterNavigation){
      const copies=await page.locator('.listing .emblem[data-print]').evaluateAll(elements=>{
        const seen=new Map();
        for (const node of elements){
          const key=node.dataset.level+':'+node.dataset.print;
          const url=node.style.getPropertyValue('--card-print');
          if(seen.has(key)&&seen.get(key)!==url)return false;
          seen.set(key,url);
        }
        return true;
      });
      assert.equal(copies,true);
    }
    assert.deepEqual(transfers,[]);
    assert.deepEqual(errors,[]);
    assert.equal(state.submissions.length+state.signingActions.length,0);
  };
  return {page,tiles,transfers,check,state};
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
    assert.equal(await face.getAttribute('data-print'),null);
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

test('Mini · first-row T5 and browsers without intersection tracking resolve the appropriate print',async t=>{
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

for(const [engine,density] of [[webkit,3],[chromium,4]]) {
  test(engine.name()+' · high-density first row shares one print per rank and size at '+density+'x',async t=>{
    const {tiles,check,state,page}=await enter(t,engine,{density,top:true,viewport:{width:430,height:900}});
    await check(tiles.first().locator('.pass-5 .emblem'));
    await check(tiles.nth(3).locator('.pass-4 .emblem'));
    // The largest list artwork appears on the output side of a fusion review.
    const n=state.config.questCards.fusionRecipes.T4.requiredCount;
    state.cards=Array.from({length:n},(_,i)=>card('qc_'+String(i+1).padStart(12,'0'),'T4'));
    await page.evaluate(()=>location.hash='/market?tab=fusion');
    await page.locator('.forge-row.ready:has(.pass-4) button.primary').click();
    const result=page.locator('.forge-preview .pass-5 .emblem');
    await result.waitFor();
    await check(result,{afterNavigation:true});
    assert.equal(await result.evaluate(e=>e.offsetWidth),72);
  });
}
