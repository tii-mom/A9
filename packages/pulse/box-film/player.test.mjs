// Offline player tests. A synthetic clock samples the actual canvas in a CSP-restricted page.
import test from 'node:test';
import {plan,deal} from './deal.js';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {readFile,mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {BLIND_CHEST_TIERS,BLIND_CHEST_HISTORY,REALM_S53_TIERS} from '../../../backend/src/paid-chest-rewards.mjs';

const {chromium,webkit}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');
const rows=BLIND_CHEST_TIERS.flatMap(pack=>pack.blindRewards.map(row=>({skuId:pack.skuId,...row})));
const highest=rows.at(-1);
const hasT5=item=>item.cards.some(card=>card.tier==='T5');
const origin='https://a9.invalid';
const shell='<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>@font-face{font-family:Rubik;src:url(/fonts/rubik-ui.woff2);font-weight:300 900}</style><button id="outside">A9</button>';
const policy="default-src 'self'; script-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'none'";
const types={js:'text/javascript',svg:'image/svg+xml',webp:'image/webp',woff2:'font/woff2'};

const output=new URL('../../../output/v106/show/film/',import.meta.url);
async function snapshot(page,name) {
  if (process.env.A9_FILM_SHOTS!=='1') return;
  await mkdir(output,{recursive:true});
  await page.screenshot({path:fileURLToPath(new URL(name+'.png',output))});
}
async function player(t,{engine=chromium,disableGL=true,width=320,height=568,dropFoil=false,dropAtlas=false,
                         splitPrints=false,generated=false,missingPrint,invalidCase,app=false}={}) {
  const versions=new Map();
  if(splitPrints)for(const name of ['deal','rare']){
    const file='/foil/'+name+'.webp';
    const bytes=await readFile(new URL('..'+file,import.meta.url));
    versions.set(file,'?v='+createHash('sha256').update(bytes).digest('hex').slice(0,16));
  }
  const tags=splitPrints?'<script type="application/json" data-art="./foil/deal.webp'+versions.get('/foil/deal.webp')+
    '" data-rare="./foil/rare.webp'+versions.get('/foil/rare.webp')+'">{}</script>':'';
  const local=generated?policy.replace("img-src 'self' data:","img-src 'self' data: blob:"):policy;
  const csp=app?local.replace("connect-src 'none'","connect-src 'self'"):local;
  const meta=app?'<meta http-equiv="Content-Security-Policy" content="'+csp+'">':'';
  const browser=await engine.launch(engine===chromium?{args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND','--enable-unsafe-swiftshader']}:undefined);
  const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:true,isMobile:true});
  const errors=[],requests=[];
  t.after(async()=>{
    await browser.close();
    assert.deepEqual(errors,[]);
  });
  page.setDefaultTimeout(8000);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',msg=>{if (/Content Security Policy|refused to/i.test(msg.text())) errors.push(msg.text())});
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(generated && url.protocol==='blob:' && url.origin===origin)return route.continue();
    const path=url.pathname;
    requests.push(path);
    if (url.origin!==origin || route.request().method()!=='GET' ||
      !/^\/(?:box-film\/(?:(?:player|audio|crystal|emerald|eclipse|plate|scenes|deck-art|spectrum|deal|table|foley)\.js|fallback[0-3]\.webp)|foil\/(?:crystal|deal|rare)\.webp|chests\/(?:cases|realm-[0-3])\.webp|fonts\/rubik-ui\.woff2|mark\.svg)?$/.test(path)) {
      errors.push('Unexpected request: '+url.href);
      return route.abort();
    }
    if (path==='/') return route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':csp},body:shell.replace('<style>',meta+'<style>')+tags});
    if(path==='/foil/deal.webp'||path==='/foil/rare.webp'){
      if(!splitPrints || url.search!==versions.get(path)){
        errors.push('Unversioned or unexpected sheet: '+url.href);
        return route.abort();
      }
      if(path===missingPrint)return route.abort();
    }
    if(invalidCase && path.startsWith('/box-film/fallback'))return route.fulfill(invalidCase);
    if (dropAtlas && path.startsWith('/box-film/fallback')) return route.abort();
    if (dropFoil && path==='/foil/crystal.webp') return route.abort();
    return route.fulfill({contentType:types[path.split('.').at(-1)],body:await readFile(new URL('..'+path,import.meta.url))});
  });
  await page.goto(origin);
  await page.evaluate(async disabled=>{
    const context=HTMLCanvasElement.prototype.getContext;
    window.contexts={};
    HTMLCanvasElement.prototype.getContext=function(kind,...args) {
      if (kind==='webgl2' && disabled) return null;
      const result=context.call(this,kind,...args);
      if (result) contexts[kind]=(contexts[kind]||0)+1;
      return result;
    };
    window.decoded=0;
    if (window.AudioContext) {
      const decode=AudioContext.prototype.decodeAudioData;
      AudioContext.prototype.decodeAudioData=function(...args) {
        return decode.call(this,...args).then(value=>{decoded++;return value});
      };
    }
    window.drawn=[];
    const fill=CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText=function(str,...args) {
      if (this.canvas.isConnected) drawn.push(str);
      return fill.call(this,str,...args);
    };
    const frames=new Map();
    let ms=0,id=0;
    performance.now=()=>ms;
    window.requestAnimationFrame=fn=>{frames.set(++id,fn);return id};
    window.cancelAnimationFrame=token=>frames.delete(token);
    window.advance=elapsed=>{
      ms+=elapsed;
      const queued=[...frames.values()];
      frames.clear();
      drawn.length=0;
      for (const fn of queued) fn(ms);
      return drawn;
    };
    window.get=selector=>document.querySelector('[data-a9-film]')?.shadowRoot.querySelector(selector);
    window.film=await import('/box-film/player.js');
    window.start=(method,input)=>{
      window.result=null;
      window.cancel=new AbortController();
      window.flight=film[method]({...input,signal:cancel.signal}).then(value=>window.result=value);
    };
  },disableGL);
  const begin=async(method,input)=>{
    await page.evaluate(([method,input])=>start(method,input),[method,input]);
    await page.waitForFunction(()=>result || get('output')?.className==='off',null,{polling:15});
    assert.equal(await page.evaluate(()=>result),null);
  };
  const click=selector=>selector==='cancel-dialog'?page.keyboard.press('Escape'):page.evaluate(selector=>get(selector).click(),selector);
  const draw=elapsed=>page.evaluate(elapsed=>advance(elapsed),elapsed);
  const complete=async value=>{
    assert.equal(await page.evaluate(()=>flight),value);
    assert.equal(await page.locator('[data-a9-film]').count(),0);
  };
  return {page,requests,begin,draw,click,complete};
}

function countShown(frame,tier,n) {
  return frame.some((label,i)=>label===tier && frame[i+1]===n.toLocaleString('en-US'));
}
test('four tiers and all 25 V10 outcomes use exact settled rewards on the non-WebGL path',async t=>{
  const {page,requests,begin,draw,click,complete}=await player(t);
  for (const item of rows) {
    await begin('reveal',{items:[item],lang:'zh'});
    const tier=BLIND_CHEST_TIERS.find(pack=>pack.skuId===item.skuId);
    assert.equal(await page.evaluate(()=>get('output').textContent),tier.zh);
    if (item===rows[0]) {
      await page.waitForFunction(()=>decoded===2,null,{polling:25});
      if (await page.evaluate(()=>get('[data-sound]').getAttribute('aria-pressed')==='true')) await click('[data-sound]');
    }
    await draw(3000);
    if (item===rows[1]) {
      assert.ok(await page.evaluate(()=>get('[data-hint]').hidden && !get('[data-skip]')));
      await snapshot(page,'opening');
    }
    const expected=Math.min(5,item.cards.reduce((n,c)=>n+c.count,0));
    assert.equal(await page.locator('[data-slot]').count(),expected);
    await click('[data-all]');
    await draw(15000);
    if (item===rows[1]) await snapshot(page,'pulse');
    if (item===highest) await snapshot(page,'legendary-zh-small');
    const frame=await page.evaluate(()=>drawn);
    const quantity=item.cards.reduce((n,card)=>n+card.count,0);
    for (const card of item.cards) assert.ok(countShown(frame,card.tier,card.count),JSON.stringify(frame));
    assert.ok(frame.includes('+'+Number(BigInt(item.a9Raw)/1000000000n).toLocaleString('en-US')),JSON.stringify(frame));
    assert.ok(!frame.some(value=>/张冲关卡|GRAM|^A9$/.test(value)));
    assert.ok(await page.evaluate(()=>!get('[data-skip]') && get('[data-pause]').hidden && get('[data-speed]').hidden));
    assert.equal(await page.evaluate(()=>get('[data-cue]').textContent),'收下');
    await click('[data-cue]');
    const totals=await draw(2400);
    assert.ok(totals.includes('+'+quantity+' 张'));
    assert.ok(totals.includes('本次收获'));
    await draw(700);
    await complete('done');
  }
  assert.equal(requests.filter(path=>path.includes('fallback')).length,4);
});

test('ten can be stored in one order but cannot be opened, replayed or collected together',async t=>{
  const {page,begin,draw,click,complete,requests}=await player(t,{disableGL:false,width:393,height:852});
  await begin('store',{skuId:highest.skuId,quantity:10,lang:'en'});
  await draw(500);
  await draw(200);
  await snapshot(page,'ten-store');
  const storage=await draw(800);
  assert.ok(storage.includes('Stored in Vault'));
  assert.ok(storage.includes('Singularity Realm   ×   10'));
  assert.ok(!requests.includes('/box-film/audio.js'));
  assert.ok(!requests.includes('/foil/crystal.webp'));
  await draw(500);
  await complete('done');
  for (const n of [2,3,5,10,11,100,101]) {
    for(const [method,replay] of [['reveal',false],['reveal',true],['collect',false]]){
      const items=Array(n).fill(highest);
      assert.equal(await page.evaluate(([method,input])=>film[method](input),[method,{items,replay}]),'fallback');
      assert.equal(await page.locator('[data-a9-film]').count(),0);
    }
  }
  assert.ok(!requests.includes('/box-film/audio.js'));
});

test('display groups preserve every copy, twin T4 and T5 remain distinct, direct reveal is idempotent',()=>{
  for(const item of rows){
    const receipt=item.cards.map(c=>[c.tier.slice(1),c.count]);
    const slots=deal(receipt,()=>.3);
    for(const [id,count] of receipt){
      const group=slots.filter(s=>s.level===Number(id));
      assert.equal(group.reduce((n,s)=>n+s.count,0),count);
      if(+id>=4)assert.ok(group.every(s=>s.count===1));
    }
    if(item.skuId===highest.skuId)assert.equal(slots.length,5);
    for(const prefix of [0,1,2,3,4,5]){
      const b=plan(receipt,1,false,()=>.997);
      assert.equal(b.choose(0,0),false);
      for(let i=0;i<Math.min(prefix,slots.length);i++){
        assert.ok(b.choose(b.edge,i));
        assert.ok(!b.choose(b.edge,i));
        if(b.hold)assert.ok(b.resume(b.edge+1));
      }
      if(b.remaining)assert.ok(b.all(b.edge));
      assert.ok(!b.all(b.edge));
      assert.equal(new Set(b.shots).size,slots.length);
      assert.ok(Number.isFinite(b.finish));
    }
  }
});

for(const engine of [chromium,webkit])test(engine.name()+' real touch, cancellation, T5 hold, partial then one-key without automatic collection',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{engine,width:390,height:844});
  await page.evaluate(()=>Math.random=()=>.999);
  await begin('reveal',{items:[highest],replay:true});
  await draw(2400);await draw(15000);
  const target=page.locator('[data-slot="0"]');
  const all=page.locator('[data-all]');
  assert.equal(await all.innerText(),'一键翻开本盒');
  assert.equal(await target.getAttribute('aria-label'),'翻开第 1 组卡片');
  await snapshot(page,engine.name()+'-table');
  await page.touchscreen.tap(200,395);
  const box=await target.boundingBox();
  const x=box.x+box.width/2,y=box.y+box.height/2;
  await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+35,y+40);await page.mouse.up();
  assert.equal(await page.locator('[data-slot]:disabled').count(),0);
  await target.tap();await draw(1250);
  assert.equal(await page.evaluate(()=>get('dialog').hasAttribute('data-lit')),true);
  assert.ok(!(await page.locator('output').textContent()).includes('T5'));
  await snapshot(page,engine.name()+'-back');
  await draw(1250);
  assert.match(await page.locator('output').textContent(),/T5/);
  await draw(11000);
  assert.ok(await page.locator('[data-next]').isVisible());
  assert.ok(!await page.locator('[data-cue]').isVisible());
  await snapshot(page,engine.name()+'-hold');
  await page.locator('[data-next]').tap();
  await draw(600);
  assert.equal(await page.locator('[data-slot]:disabled').count(),1);
  await page.locator('[data-slot="4"]').tap();
  await draw(700);
  assert.equal(await page.locator('[data-slot]:disabled').count(),2);
  assert.equal(await all.innerText(),'翻开本盒剩余卡');
  await all.tap();
  await draw(3700);
  assert.ok(!(await page.evaluate(()=>get('dialog').hasAttribute('data-lit'))));
  const end=await draw(6000);
  assert.ok(countShown(end,'T5',1)&&countShown(end,'T4',2)&&end.includes('+1,100,000'));
  assert.equal(await page.locator('[data-cue]').innerText(),'完成');
  await click('[data-cue]');await complete('done');
});

test('cancel, replacement, skip, reduced motion and invalid data never obstruct the receipt',async t=>{
  const {page,begin,click,complete}=await player(t);
  const input={items:[highest]};
  await begin('reveal',input);
  await page.evaluate(()=>cancel.abort());
  await complete('abort');
  await begin('reveal',input);
  await click('cancel-dialog');
  await complete('skip');
  await begin('reveal',input);
  assert.equal(await page.evaluate(options=>{
    const old=flight;
    start('collect',options);
    return old;
  },input),'abort');
  await page.keyboard.press('Escape');
  await complete('skip');
  const cases=[
    ['store',{skuId:highest.skuId,quantity:0}],['store',{skuId:highest.skuId,quantity:11}],
    ['reveal',{items:[{...highest,a9Raw:'99'}]}],['reveal',{items:[{...highest,cards:highest.cards.slice(1)}]}],
    ['reveal',{items:[{...highest,cards:[...highest.cards,highest.cards[0]]}]}],
    ['collect',{items:Array(101).fill(highest)}],['reveal',{items:[]}],
  ];
  for (const pair of cases) assert.equal(await page.evaluate(([method,options])=>film[method](options),pair),'fallback');
  await page.emulateMedia({reducedMotion:'reduce'});
  await begin('reveal',input);
  assert.ok(await page.locator('[data-all]').isVisible());
  const unpressed=()=>page.evaluate(()=>{
    const c=get('canvas');
    const data=c.getContext('2d').getImageData(c.width*.1,c.height*.29,32,40).data;
    return data.reduce((sum,v)=>sum+v,0);
  });
  const before=await unpressed();
  await page.locator('[data-slot="2"]').tap();
  assert.equal(await page.locator('[data-slot]:disabled').count(),1);
  assert.equal(await unpressed(),before,'the other cards must not stay dimmed after release');
  await click('[data-all]');
  await click('[data-cue]');await complete('done');
  assert.equal(await page.locator('[data-a9-film]').count(),0);
});

test('a delayed mobile audio unlock joins the current frame, muting cancels all cues',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  await page.evaluate(()=>{
    window.playing=[];
    window.AudioContext=class {
      state='suspended';
      currentTime=0;
      resume(){
        window.outputDevice=this;
        return new Promise(done=>{
          window.unlock=()=>{this.state='running';this.onstatechange?.();done()};
        });
      }
      createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){}},connect(){}}}
      createBufferSource(){
        return {connect(){},start(when,offset){playing.push(offset)},stop(when){if(when===undefined)playing.pop()},disconnect(){}};
      }
      async decodeAudioData(){decoded++;return {duration:9}}
      async close(){this.state='closed'}
    };
  });
  await begin('reveal',{items:[highest]});
  await page.waitForFunction(()=>decoded===3,null,{polling:25});
  await draw(350);
  assert.equal(await page.evaluate(()=>get('[data-sound]').getAttribute('aria-pressed')),'false');
  await click('[data-sound]');
  await draw(300);
  assert.equal(await page.evaluate(()=>playing.length),0);
  await page.evaluate(()=>unlock());
  // Only the shell mechanism and neutral deal can play before user input.
  await page.waitForFunction(()=>playing.length===2,null,{polling:25});
  assert.ok(await page.evaluate(()=>playing[0]>.65 && playing[0]<.70));
  await click('[data-pause]');
  await page.evaluate(()=>{
    outputDevice.state='interrupted';
    outputDevice.onstatechange();
    window.unlock=null;
  });
  await click('[data-pause]');
  assert.equal(await page.evaluate(()=>typeof unlock),'function');
  await draw(200);
  await page.evaluate(()=>unlock());
  await page.waitForFunction(()=>playing.length===2,null,{polling:25});
  assert.ok(await page.evaluate(()=>playing[0]>.85 && playing[0]<.9));
  await click('[data-sound]');
  assert.equal(await page.evaluate(()=>playing.length),0);
  await click('cancel-dialog');
  await complete('skip');
});

test('a turn selected before the staggered sound timers fire still starts every chosen gesture',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  await page.evaluate(()=>{
    const later=window.setTimeout;
    window.heldCues=window.syntheticCount=0;
    window.setTimeout=(fn,ms,...args)=>{
      if(ms>220 && ms<500 && (ms-220)%24===0){heldCues++;ms=60000}
      return later(fn,ms,...args);
    };
    window.AudioContext=class {
      state='running';
      currentTime=0;
      createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){}},connect(){}}}
      createBufferSource(){
        return {connect(){},disconnect(){},stop(){},start(){if(this.buffer instanceof AudioBuffer)syntheticCount++}};
      }
      async decodeAudioData(){return {duration:1}}
      async close(){this.state='closed'}
    };
  });
  await begin('reveal',{items:[highest],replay:true});
  await page.waitForFunction(()=>syntheticCount===1,null,{polling:20}); // neutral deal
  assert.ok(await page.evaluate(()=>heldCues>=5));
  await draw(2700);await click('[data-all]');
  await page.waitForFunction(()=>syntheticCount===6,null,{polling:20});
  const end=await draw(15000);
  assert.ok(countShown(end,'T5',1));
  await click('[data-cue]');await complete('done');
});

const dealPrint='/foil/deal.webp',rarePrint='/foil/rare.webp',fullPrint='/foil/crystal.webp';
const low=rows.find(row=>row.cards.some(c=>c.tier==='T1')&&row.cards.every(c=>c.tier<'T4'));
for(const [label,item,missingPrint,expected] of [
  ['T1 uses only the deal print',low,null,[dealPrint]],
  ['T5 uses the two prints without the combined sheet',highest,null,[dealPrint,rarePrint]],
  ['T1 falls back to the full sheet if deal is missing',low,dealPrint,[dealPrint,fullPrint]],
  ['T5 falls back to the full sheet if rare is missing',highest,rarePrint,[dealPrint,rarePrint,fullPrint]]
])test('versioned reveal · '+label,async t=>{
  const {page,requests,begin,draw,click,complete}=await player(t,{splitPrints:true,missingPrint});
  await page.evaluate(()=>{
    const proto=CanvasRenderingContext2D.prototype,paint=proto.drawImage;
    window.printed=new Set();
    proto.drawImage=function(img,...args){
      if(img.src?.includes('/foil/') && this.canvas.width===432 && this.canvas.height===600)
        printed.add(new URL(img.src).pathname);
      return paint.call(this,img,...args);
    };
  });
  await begin('reveal',{items:[item],replay:true});
  const used=await page.evaluate(()=>Array.from(printed).sort());
  assert.deepEqual(used,missingPrint?[fullPrint]:expected.toSorted());
  await draw(2700);await click('[data-all]');
  const end=await draw(15000);
  for(const card of item.cards)assert.ok(countShown(end,card.tier,card.count));
  assert.ok(end.includes('+'+Number(BigInt(item.a9Raw)/1000000000n).toLocaleString('en-US')));
  assert.deepEqual(requests.filter(x=>x.startsWith('/foil/')).sort(),expected.toSorted());
  await click('[data-cue]');await complete('done');
});

for(const app of [false,true])for(const damage of ['truncated WebP header','one-pixel placeholder'])test((app?'app':'offline')+' · a '+damage+' cannot replace the decoded case',async t=>{
  const invalidCase=damage.startsWith('truncated')
    ? {contentType:'image/webp',body:(await readFile(new URL('./fallback3.webp',import.meta.url))).subarray(0,36)}
    : {contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'};
  const {page,requests,begin,draw,click,complete}=await player(t,{invalidCase,app});
  await page.evaluate(()=>{
    window.paintedCases=[];
    const proto=CanvasRenderingContext2D.prototype,paint=proto.drawImage;
    proto.drawImage=function(img,...args){
      if(this.canvas.isConnected && img.src)paintedCases.push(new URL(img.src).pathname);
      return paint.call(this,img,...args);
    };
  });
  await begin('reveal',{items:[highest],replay:true});
  await draw(200);
  const shown=await page.evaluate(()=>paintedCases);
  assert.ok(requests.includes('/box-film/fallback3.webp'));
  assert.ok(shown.includes('/chests/realm-3.webp'));
  assert.ok(!shown.some(url=>url.includes('fallback')));
  await draw(2500);await click('[data-all]');
  assert.ok(countShown(await draw(15000),'T5',1));
  await click('[data-cue]');await complete('done');
});

test('missing card sheet returns to the server result without showing blank rewards',async t=>{
  const {page}=await player(t,{dropFoil:true});
  assert.equal(await page.evaluate(item=>film.reveal({items:[item]}),highest),'fallback');
  assert.equal(await page.locator('[data-a9-film]').count(),0);
});

test('V10.3 same sealed case, same opening and card backs at rest, no payout leaks',async t=>{
  for (const [engine,disableGL] of [[chromium,true],[webkit,false]]) {
    const {page,begin,draw,click,complete,requests}=await player(t,{engine,disableGL,width:390,height:844});
    const thumb=()=>page.evaluate(()=>{
      const target=document.createElement('canvas');
      target.width=120;target.height=92;
      const c=target.getContext('2d');
      const source=get('canvas');
      c.drawImage(source,0,source.height*.238,source.width,source.height*.432,0,0,120,92);
      const rgba=c.getImageData(0,0,120,92).data;
      let mark=0,edge=0,gold=0;
      for(let p=0;p<rgba.length;p+=4){
        if(rgba[p]>130 && rgba[p]>rgba[p+2]+64 && rgba[p+1]>80)gold++;
        if(rgba[p+1]>159 && rgba[p+1]-rgba[p]>89)mark++;
        if(rgba[p]+rgba[p+1]+rgba[p+2]>340)edge++;
      }
      return {mark,edge,gold,pixels:String.fromCharCode(...rgba)};
    });
    const silhouettes=new Set();
    for (const [i,pack] of BLIND_CHEST_TIERS.entries()) {
      const options=rows.filter(row=>row.skuId===pack.skuId);
      let sealed,ordinary,waiting;
      const best=options.filter(item=>!hasT5(item) && item.weightBps<=700).slice(-2);
      for(const item of [options[0],...best,...options.filter(hasT5)]){
        await begin('reveal',{items:[item],demo:true});
        const first=await thumb();
        assert.ok(first.mark>15,pack.zh+' has no visible enamel mark');
        silhouettes.add(first.pixels);
        const diff=(a,b)=>[...a].reduce((sum,c,i)=>sum+Math.abs(c.charCodeAt(0)-b.charCodeAt(i)),0)/a.length;
        if(sealed)assert.ok(diff(sealed,first.pixels)<.01,pack.zh+' changed while sealed');
        sealed=first.pixels;
        const letters=await draw(480);
        assert.ok(!letters.some(s=>s.startsWith('+')||s.includes('最高奖')));
        const {pixels:signal}=await thumb();
        if(item===options[0])ordinary=signal;
        else assert.ok(diff(signal,ordinary)<.02,pack.zh+' leaked a prize before input');
        await draw([1040,1180,1320,1460][i]+357-480);
        const opened=await thumb();
        assert.ok(opened.edge>8,pack.zh+' produced a blank transition');
        assert.ok(opened.pixels!==first.pixels,pack.zh+' did not open');
        await draw(2000);
        if(i===3){
          const same=(await thumb()).pixels;
          if(waiting)assert.ok(diff(same,waiting)<.02,'T5 card back leaked');
          waiting=same;
        }
        if(item===options[0])await snapshot(page,engine.name()+'-open-'+i);
        await click('cancel-dialog');
        await complete('skip');
      }
    }
    assert.equal(silhouettes.size,4);
    if(disableGL)assert.deepEqual(requests.filter(s=>s.includes('fallback')),Array.from({length:4},(_,i)=>'/box-film/fallback'+i+'.webp'));
    t.diagnostic(engine.name()+' WebGL contexts '+await page.evaluate(()=>contexts.webgl2||0));
  }
});

for(const engine of [chromium,webkit])test(engine.name()+' single reveal keeps the same reward across pause, speed, skip and replay',async t=>{
  const {begin,draw,click,complete,page}=await player(t,{engine,disableGL:false,width:390,height:844});
  await begin('reveal',{items:[highest],lang:'zh'});
  await draw(2600);await click('[data-all]');
  await draw(5500);
  assert.ok(await page.evaluate(()=>get('dialog').hasAttribute('data-lit')));
  await click('[data-pause]');
  assert.deepEqual(await draw(3000),[]);
  await click('[data-speed]');
  assert.equal(await page.evaluate(()=>get('[data-speed]').textContent),'1.5×');
  await click('[data-pause]');
  assert.ok(!(await draw(700)).includes('+1,100,000'));
  await click('[data-speed]');
  assert.equal(await page.evaluate(()=>get('[data-speed]').textContent),'2.0×');
  const coins=await draw(2300);
  assert.ok(coins.includes('+1,100,000') && countShown(coins,'T5',1));
  await click('[data-cue]');
  const settled=await draw(2260);
  assert.ok(settled.includes('+33 张') && settled.includes('+1,100,000'));
  await draw(700);await complete('done');
  await begin('reveal',{items:[highest]});
  await draw(2900);await click('[data-all]');await draw(15000);await click('[data-cue]');await draw(800);
  await click('cancel-dialog');await complete('done');
  await begin('reveal',{items:[highest],replay:true});
  await draw(10030);await click('cancel-dialog');await complete('skip');
});

test('ten individual sessions in a row release their surfaces and never carry over amounts',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{width:320,height:568});
  for (const item of [highest,rows[0],rows[20],rows[5],rows[10],highest,rows[16],rows[2],rows[9],highest]) {
    await begin('reveal',{items:[item],replay:true});
    const face=await draw(260);
    assert.ok(!face.some(s=>s.startsWith('+')));
    await draw(2400);await click('[data-all]');
    const frame=await draw(14900);
    assert.ok(frame.includes('+'+Number(BigInt(item.a9Raw)/1000000000n).toLocaleString('en-US')));
    for (const card of item.cards) assert.ok(countShown(frame,card.tier,card.count));
    assert.equal(frame.includes('T5'),hasT5(item));
    await click('[data-cue]');await complete('done');
    assert.equal(await page.locator('dialog').count(),0);
  }
});

test('no new canvas or pixel plate on the live T4 flip, card scatter or A9 shower',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{width:390,height:844});
  await begin('reveal',{items:[highest]});
  await page.evaluate(()=>{
    const create=document.createElement,plate=CanvasRenderingContext2D.prototype.createImageData;
    window.allocations=[];
    document.createElement=function(name,...args){
      const element=create.call(this,name,...args);
      if(name==='canvas')allocations.push(element);
      return element;
    };
    CanvasRenderingContext2D.prototype.createImageData=function(...args){
      const pixels=plate.apply(this,args);
      allocations.push(pixels);
      return pixels;
    };
  });
  // The opening prepares two facets, silk (including its pixels) and fringe
  // once. No additional surfaces may appear from here through the coin tail.
  await draw(50);
  assert.equal(await page.evaluate(()=>allocations.length),0);
  await draw(200);
  assert.deepEqual(await page.evaluate(()=>allocations.splice(0).map(v=>[v.width,v.height])),[
    [128,128],[384,384],[1024,1024],[1152,576],[112,56],[900,480]
  ]);
  await draw(100);
  assert.deepEqual(await page.evaluate(()=>allocations.splice(0).map(v=>[
    v instanceof ImageData?'pixels':'canvas',v.width,v.height
  ])),[
    ['canvas',344,344],['canvas',524,524],['canvas',448,336],
    ['pixels',448,336],['canvas',192,48]
  ]);
  await draw(2050);await click('[data-all]');
  let prior=0;
  for(const [at,name] of [[370,'plain'],[1010,'metal'],[1680,'twin-back'],[2780,'twin-turn'],[3170,'twin-front'],[4620,'glass-back'],[5400,'edge'],[5860,'fracture'],[6210,'prism'],[7100,'orbit'],[7600,'glint'],[8280,'fan'],[8560,'land'],[8770,'touch'],[9120,'struck'],[9270,'burst'],[9580,'rain'],[9980,'mint-transition'],[10220,'mint-tail'],[10900,'mint']]){
    await draw(at-prior);prior=at;
    await snapshot(page,name);
  }
  assert.equal(await page.evaluate(()=>allocations.length),0);
  await click('cancel-dialog');
  await complete('skip');
});

test('a stored V3 Singularity and the V9.7 prize never share a T5 frame or accept swapped cards',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{disableGL:true,width:375,height:667});
  const previous={...highest,rewardId:undefined,skuId:'chest_v3_legendary',cards:highest.cards.slice(1)};
  for (const item of [{...previous,cards:highest.cards},{...highest,cards:previous.cards},
      {...rows[20],cards:[highest.cards[0],...rows[20].cards]}]){
    assert.equal(await page.evaluate(item=>film.reveal({items:[item]}),item),'fallback');
  }
  for(const item of [highest,previous,highest]){
    await begin('reveal',{items:[item],replay:true,lang:'en'});
    await draw(2700);await click('[data-all]');
    const frame=await draw(16000);
    assert.equal(countShown(frame,'T5',1),item===highest);
    assert.ok(countShown(frame,'T4',2) && frame.includes('+1,100,000'));
    await click('[data-cue]');await complete('done');
  }
});

for(const engine of [chromium,webkit])test(engine.name()+' keeps the T5 face in motion before the fan, without advancing A9 or delaying old orders',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{engine,width:390,height:844});
  const previous={...highest,rewardId:undefined,skuId:'chest_v3_legendary',cards:highest.cards.slice(1)};
  await begin('reveal',{items:[previous],lang:'zh'});
  await draw(2600);await click('[data-all]');
  const old=await draw(9000);
  assert.ok(old.includes('+1,100,000') && !old.some(s=>s.includes('T5')));
  await click('cancel-dialog');await complete('skip');
  await begin('reveal',{items:[highest],lang:'zh',replay:true});
  await draw(2500);await click('[data-all]');
  const poses=new Set();
  for (const ms of [5970,445,445,400]){
    const print=await draw(ms);
    assert.ok(!print.some(s=>s.startsWith('+')));
    assert.match(await page.locator('output').textContent(),/T5/);
    poses.add(await page.evaluate(()=>get('canvas').toDataURL('image/jpeg',.6).slice(-4096)));
  }
  assert.ok(poses.size>=3);
  const stack=await draw(1650);
  assert.ok(countShown(stack,'T5',1)&&countShown(stack,'T4',2)&&!stack.includes('+1,100,000'));
  assert.ok((await draw(700)).includes('+1,100,000'));
  await draw(1350);await click('[data-cue]');await complete('done');
});

test('V10 split rewards require a matching identifier, SKU, amount, exact cards and any supplied probability',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  const check=async item=>{
    for(const method of ['reveal','collect']){
      const value=await page.evaluate(([method,item])=>film[method]({items:[item]}),[method,item]);
      assert.equal(value,'fallback',JSON.stringify(item));
    }
  };
  await check({...rows[0],rewardId:1});
  const prisms=rows.filter(hasT5);
  assert.deepEqual(prisms.map(o=>[o.rewardId,o.weightBps]),[[6,10],[7,50],[6,200],[7,100]]);
  for(const item of prisms){
    for(const rewardId of [undefined,0,String(item.rewardId),item.rewardId-1,item.rewardId+1]){
      await check({...item,rewardId,weightBps:undefined});
    }
    await check({...item,weightBps:30});
    await check({...item,cards:item.cards.slice(1),weightBps:undefined});
    const plain=rows.find(o=>o.skuId===item.skuId && o.a9Raw===item.a9Raw && !hasT5(o));
    if(plain){
      await check({...plain,cards:item.cards,weightBps:undefined});
      await check({...plain,rewardId:item.rewardId,weightBps:undefined});
    }
  }
  // The exact same T5 existed in the archived V9.7–V9.9 singularity row.
  const old={...highest,skuId:'chest_v3_singularity',rewardId:undefined};
  await begin('reveal',{items:[old],replay:true});
  await draw(2500);await click('[data-all]');
  assert.ok(countShown(await draw(12200),'T5',1));
  await click('[data-cue]');await complete('done');
  await check({...old,rewardId:7});
});

for(const engine of [chromium,webkit])test(engine.name()+' full-height T5 flash, foil dwell, original card counts and manual replay dismissal',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{engine,width:390,height:920});
  const prisms=rows.filter(hasT5);
  const edge=()=>page.evaluate(()=>{
    const canvas=get('canvas'),context=canvas.getContext('2d');
    const pts=[[.1,.05],[.92,.06],[.05,.91],[.88,.93]];
    const rgb=pts.map(([x,y])=>{
      const c=context.getImageData(x*canvas.width,y*canvas.height,1,1).data;
      return c[0]+c[1]+c[2];
    });
    const dialog=get('dialog');
    return {
      rgb,active:dialog.hasAttribute('data-lit'),
      height:canvas.getBoundingClientRect().height,
      alpha:Number(getComputedStyle(dialog,'::before').opacity)
    };
  });
  for(const [i,item] of prisms.entries()){
    await begin('reveal',{items:[item],replay:true});
    await draw(2500);await click('[data-all]');
    const activation=[1050,3600,3550,3550][i];
    const before=await draw(activation);
    assert.ok(!before.some(s=>s.includes('幻彩 T5') || s.startsWith('+')));
    assert.equal((await edge()).active,false);
    for(const step of [1540,1510,620]){
      const current=await draw(step);
      assert.ok(!current.some(s=>s.startsWith('+')));
      const shot=await edge();
      assert.ok(shot.active && shot.alpha>.70,JSON.stringify(shot));
      assert.ok(Math.abs(shot.height-920)<1,JSON.stringify(shot));
      assert.ok(shot.rgb.every(n=>n>55),JSON.stringify(shot));
      if(step===1510)await snapshot(page,engine.name()+'-t5-'+i);
    }
    const end=await draw(11000);
    assert.equal((await edge()).active,false);
    for(const {tier,count} of item.cards)assert.ok(countShown(end,tier,count));
    assert.equal(end.includes('T4'),item.cards.some(c=>c.tier==='T4'));
    assert.equal(await page.evaluate(()=>get('[data-cue]').textContent),'完成');
    if(i===0)await page.waitForTimeout(1350);
    assert.equal(await page.evaluate(()=>result),null);
    await click('[data-cue]');await complete('done');
  }
});

test('Pulse opening shows the right cap on V11 and V10 replays, including on a switch back',async t=>{
  const {begin,draw,click,complete}=await player(t);
  for(const [pack,cap,wrong] of [[REALM_S53_TIERS[0],'5,000','12,500'],[BLIND_CHEST_TIERS[0],'12,500','5,000']]){
    await begin('reveal',{items:[{skuId:pack.skuId,...pack.blindRewards[0]}],lang:'zh',replay:true});
    const early=await draw(320);
    assert(early.includes('最高 '+cap+' A9') && !early.includes('最高 '+wrong+' A9'),JSON.stringify(early));
    await draw(2600);await click('[data-all]');await draw(14000);
    await click('[data-cue]');await complete('done');
  }
});

test('V11 additions and retired SKUs keep their original reward table and exact replay totals',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  const archived=BLIND_CHEST_HISTORY.filter(pack=>!BLIND_CHEST_TIERS.some(current=>current.skuId===pack.skuId));
  assert.equal(archived.length,8);
  for(const pack of archived){
    for(const row of pack.blindRewards){
      const item={skuId:pack.skuId,...row};
      await begin('reveal',{items:[item],replay:true});
      if(await page.evaluate(()=>get('[data-sound]').getAttribute('aria-pressed')==='true'))await click('[data-sound]');
      await draw(2600);await click('[data-all]');
      const frame=await draw(14000);
      assert.ok(frame.includes('+'+Number(BigInt(row.a9Raw)/1000000000n).toLocaleString('en-US')));
      for(const card of item.cards)assert.ok(countShown(frame,card.tier,card.count));
      assert.equal(frame.includes('T5'),hasT5(item));
      await click('[data-cue]');await complete('done');
    }
  }
});

test('each T5 schedules glass at the turn and the correct shower after all cards',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  await page.evaluate(async()=>{
    const clips=(await import('/box-film/audio.js')).default;
    const keys=new Map(Object.entries(clips).map(([key,raw])=>[atob(raw),key]));
    window.starts=[];
    window.AudioContext=class {
      state='running';
      currentTime=0;
      createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){}},connect(){}}}
      createBufferSource(){
        return {
          connect(){},disconnect(){},playbackRate:{value:1},
          start(when,offset){
            this.region={key:this.buffer.key,when,offset,rate:this.playbackRate.value};
            starts.push(this.region);
          },
          stop(end){if(end!=null)this.region.end=end}
        };
      }
      async decodeAudioData(raw){
        const bytes=new Uint8Array(raw);
        let text='';
        for(let p=0;p<bytes.length;p+=1024)text+=String.fromCharCode(...bytes.subarray(p,p+1024));
        return {key:keys.get(text),duration:12};
      }
      async close(){this.state='closed'}
    };
  });
  const expected=['c2','c4','c3','c5'];
  for(const [i,item] of rows.filter(hasT5).entries()){
    await page.evaluate(()=>starts.length=0);
    await begin('reveal',{items:[item]});
    await page.waitForFunction(()=>starts.length===2,null,{polling:20});
    assert.ok(await page.evaluate(()=>starts.every(s=>s.key!=='prism'&&!s.key?.startsWith('c'))));
    await draw(2600);
    await click('[data-all]');
    for(const rate of [1,1.5,2]){
      if(rate!==1)await click('[data-speed]');
      await page.waitForFunction(r=>starts.some(s=>s.key==='prism'&&s.rate===r),rate,{polling:20});
      const cues=await page.evaluate(r=>starts.filter(s=>s.rate===r),rate);
      const prism=cues.find(s=>s.key==='prism'),coin=cues.find(s=>s.key===expected[i]);
      assert.ok(Math.abs((coin.when-prism.when)*rate-(4.5+.76-1.57))<.001);
      assert.ok((prism.end-prism.when)*rate>2.8);
    }
    await click('cancel-dialog');await complete('skip');
  }
});

for(const engine of [chromium,webkit])test(engine.name()+' all manual, T5 last, returns safely from background, never auto-collects',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{engine,width:390,height:844});
  await page.evaluate(()=>Math.random=()=>.999);
  await begin('reveal',{items:[highest]});
  await draw(2600);
  const select=i=>page.locator('[data-slot="'+i+'"]').tap();
  for(const i of [4,3,2,1,0]){
    await select(i);
    await draw(5200);
    assert.equal(await page.locator('[data-slot]:disabled').count(),5-i);
    assert.equal(await page.locator('[data-cue]').isVisible(),false);
    if(i>0)assert.equal(await page.locator('[data-all]').isVisible(),true);
  }
  assert.ok(await page.locator('[data-next]').isVisible());
  assert.equal(await page.locator('[data-all]').isVisible(),false);
  const visibility=state=>page.evaluate(value=>{
    Object.defineProperty(document,'hidden',{configurable:true,value});
    document.dispatchEvent(new Event('visibilitychange'));
  },state);
  await visibility(true);await draw(20000);await visibility(false);
  await click('[data-pause]');await draw(20000);
  assert.match(await page.locator('output').textContent(),/T5/);
  await click('[data-next]');
  const result=await draw(5200);
  assert.ok(countShown(result,'T5',1)&&result.includes('+1,100,000')&&!result.includes('共 33 张冲关卡'));
  await draw(35000);
  assert.equal(await page.locator('[data-cue]').innerText(),'收下');
  await click('[data-cue]');await draw(2950);
  await complete('done');
});

for(const engine of [chromium,webkit])test(engine.name()+' pressure previews only the held card, stays indefinitely and releases on pointer-up',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{engine,width:390,height:844});
  await page.evaluate(()=>Math.random=()=>.999);
  await begin('reveal',{items:[highest],replay:true});
  await draw(2900);
  const slot=page.locator('[data-slot="0"]');
  const point=await slot.boundingBox();
  const center=[point.x+point.width/2,point.y+point.height/2];
  const flags=()=>page.evaluate(()=>({
    text:get('output').textContent,
    lit:get('dialog').hasAttribute('data-lit'),
    busy:get('[data-all]').disabled,
    open:get('[data-stage]').querySelectorAll(':disabled').length
  }));
  const light=()=>page.evaluate(()=>{
    const c=get('canvas'),ctx=c.getContext('2d');
    const x=c.width/540;
    const p=ctx.getImageData(20*x,c.height/2-243*x,163*x,237*x).data;
    let n=0;
    for(let i=0;i<p.length;i+=4)if(p[i]+p[i+1]+p[i+2]>405)n++;
    return n;
  });
  const dark=await light();
  await page.mouse.move(...center);await page.mouse.down();
  const first=await flags();
  assert.ok(first.busy&&!first.lit && first.open===0);
  assert.ok(await light()>dark+100,'no immediate backlight');
  await draw(700);
  await snapshot(page,engine.name()+'-tension');
  await draw(60500);
  assert.ok(await light()>dark+100);
  assert.deepEqual(await flags(),first);
  await page.mouse.move(center[0]+7,center[1]+4);await page.mouse.up();
  await draw(1600);
  assert.equal((await flags()).lit,true);
  assert.doesNotMatch((await flags()).text,/T5/);
  await draw(800);
  assert.match((await flags()).text,/T5/);
  await draw(8100);await click('[data-next]');await draw(580);
  assert.equal((await flags()).open,1);
  for(const index of [1,3,4]){
    const button=page.locator('[data-slot="'+index+'"]');
    const box=await button.boundingBox();
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();
    await draw(830);
    await snapshot(page,engine.name()+'-pressure-'+index);
    await page.mouse.move(box.x+box.width/2+35,box.y+box.height/2);
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.up();
    assert.equal((await flags()).busy,false);
    assert.equal((await flags()).open,1);
  }
  await click('cancel-dialog');await complete('skip');
});

for(const engine of [chromium,webkit])test(engine.name()+' charge cancels on lost focus or pointer cancellation and Space waits for release',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{engine,width:390,height:844});
  await begin('reveal',{items:[rows[0]]});
  await draw(3500);
  const slot=page.locator('[data-slot="0"]'),all=page.locator('[data-all]');
  const box=await slot.boundingBox();
  for(const type of ['pointercancel','lostpointercapture','blur']){
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
    await page.mouse.down();
    await draw(300);
    assert.equal(await all.isDisabled(),true);
    await page.evaluate(type=>{
      if(type==='blur')window.dispatchEvent(new Event('blur'));
      else get('[data-slot="0"]').dispatchEvent(new PointerEvent(type,{pointerId:1}));
    },type);
    await page.mouse.up();
    assert.equal(await slot.isEnabled(),true,type);
    assert.equal(await all.isEnabled(),true,type);
  }
  await slot.focus();
  await page.keyboard.down('Space');await draw(7500);
  assert.equal(await all.isDisabled(),true);
  assert.equal(await slot.isEnabled(),true);
  await page.keyboard.up('Space');
  assert.equal(await slot.isEnabled(),false);
  await draw(500);
  assert.doesNotMatch(await page.locator('output').textContent(),/T2/);
  await draw(245);
  assert.match(await page.locator('output').textContent(),/T2/);
  await click('[data-all]');await draw(5000);
  await click('[data-cue]');await draw(3000);await complete('done');
});

test('hand speed changes the turn and leaves the remaining quick cut intact',()=>{
  for(const id of ['1','2','3','4']){
    const b=plan([[id,2]],1,false,()=>.997);
    assert.ok(b.choose(20,0));
    assert.ok(b.all(20.1));
    assert.ok(b.shots[0].beat[1]>b.shots[1].beat[1]+.18);
    assert.ok(b.shots[0].end<=b.shots[1].at);
  }
});

for (const engine of [chromium,webkit]) test(engine.name()+' · crystal optics stay within the illustration and react to time and angle',async t=>{
  const {page}=await player(t,{engine});
  const grades=await page.evaluate(async()=>{
    const {drawCrystal}=await import('/box-film/crystal.js');
    const {windows}=await import('/box-film/plate.js');
    const atlas=new Image();
    atlas.src='/foil/crystal.webp';
    await atlas.decode();
    const lens=document.createElement('canvas');
    lens.width=432;lens.height=600;
    const c=lens.getContext('2d',{willReadFrequently:true});
    const layer=(level,age,tilt,power=1)=>{
      c.clearRect(0,0,432,600);
      drawCrystal(c,level,age,tilt,power);
      if(!c.getTransform().isIdentity||c.globalAlpha!==1||c.globalCompositeOperation!=='source-over')
        throw Error('Leaked drawing state');
      return c.getImageData(0,0,432,600).data;
    };
    const changed=(a,b)=>{
      let n=0;
      for(let i=3;i<a.length;i+=4)if(Math.abs(a[i]-b[i])>8)n++;
      return n;
    };
    return windows.slice(1).map(([x,y,w,h],i)=>{
      if(x<0||y<0||x+w>atlas.naturalWidth||y+h>atlas.naturalHeight)throw Error('Outside atlas');
      const at=layer(i+1,.2,0);
      let overprint=0;
      for(let px=0;px<432*600;px++){
        const u=px%432,v=Math.floor(px/432);
        if((v>519||v<88&&(u<145||u>343))&&at[4*px+3]>12)overprint++;
      }
      return {time:changed(at,layer(i+1,.88,0)),angle:changed(at,layer(i+1,.2,-.84)),
        replay:changed(at,layer(i+1,.2,0)),off:layer(i+1,.2,.9,0).some(Boolean),overprint};
    });
  });
  assert.equal(grades.length,5);
  for(const [i,grade] of grades.entries()){
    assert.equal(grade.replay,0);assert.equal(grade.off,false);
    assert.equal(grade.overprint,0,JSON.stringify([i+1,grade]));
    assert.ok(grade.time>300 && grade.angle>300,JSON.stringify([i+1,grade]));
  }
});

// Compare the interiors at preview size. A moving rim alone should not pass
// this check, and the atlas and the preprinted film must both refract.
for(const engine of [chromium,webkit])test(engine.name()+' · gold city, skyline and viaduct move inside fixed cuts at phone size',async t=>{
  const {page}=await player(t,{engine});
  const observations=await page.evaluate(async()=>{
    const {drawCrystal}=await import('/box-film/crystal.js');
    const {windows}=await import('/box-film/plate.js');
    const atlas=new Image();
    atlas.src='/foil/crystal.webp';await atlas.decode();
    const sheet=document.createElement('canvas');
    sheet.width=432;sheet.height=600;
    const surface=document.createElement('canvas');
    surface.width=180;surface.height=250;
    const c=surface.getContext('2d',{willReadFrequently:true});
    c.scale(180/432,250/600);
    const records=[];
    for(const level of [4,5]){
      const [x,y,w,h]=windows[level];
      const regions=level===4?[[246,237,345,334],[198,341,396,406]]:
        [[808,175,962,218],[836,350,957,414]];
      sheet.getContext('2d').drawImage(atlas,x,y,w,h,0,0,432,600);
      for(const plate of [atlas,sheet]){
        const paint=(time,tilt)=>{
          c.clearRect(0,0,432,600);
          c.drawImage(sheet,0,0);
          drawCrystal(c,level,time,tilt,1,plate);
          return c.getImageData(0,0,180,250).data;
        };
        const a=paint(.24,0),b=paint(.88,0),d=paint(.24,-.91),copy=paint(.24,0);
        if(!copy.every((v,i)=>v===a[i]))throw Error('Seeking changed a frame');
        const delta=(p,q,i)=>Math.abs(p[i]-q[i])+Math.abs(p[i+1]-q[i+1])+Math.abs(p[i+2]-q[i+2]);
        for(const [l,top,r,bottom] of regions){
          let clock=0,angle=0,pixels=0;
          for(let v=Math.ceil((top-y)*250/h);v<(bottom-y)*250/h;v++){
            for(let u=Math.ceil((l-x)*180/w);u<(r-x)*180/w;u++){
              const i=(180*v+u)*4;
              if(delta(a,b,i)>45)clock++;
              if(delta(a,d,i)>45)angle++;
              pixels++;
            }
          }
          records.push({level,source:plate===atlas?'album':'film',clock:clock/pixels,angle:angle/pixels});
        }
      }
    }
    return records;
  });
  assert.equal(observations.length,8);
  for(const region of observations){
    assert.ok(region.clock>.12&&region.angle>.09,JSON.stringify(region));
  }
});

test('coin flight uses the warm sheet, preserves close passes and reuses it on the next reveal',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  await page.evaluate(()=>{
    const proto=CanvasRenderingContext2D.prototype;
    const draw=proto.drawImage;
    window.coins={flight:0,close:0,atlases:new Set()};
    proto.drawImage=function(image,...args){
      if(this.canvas.isConnected&&image instanceof HTMLCanvasElement){
        if(image.width===1152&&image.height===576){coins.flight++;coins.atlases.add(image)}
        if(image.width===1024&&image.height===1024)coins.close++;
      }
      return draw.call(this,image,...args);
    };
  });
  for(const lang of ['zh','en']){
    await begin('reveal',{items:[highest],replay:true,lang});
    await draw(2700);await click('[data-all]');
    await page.evaluate(()=>{coins.flight=coins.close=0});
    await draw(8990);await draw(127);await draw(210);
    const stats=await page.evaluate(()=>[coins.flight,coins.close,coins.atlases.size]);
    assert.ok(stats[0]>20 && stats[1]>0 && stats[2]===1,JSON.stringify(stats));
    const finished=await draw(2300);
    assert.ok(finished.includes('+1,100,000')&&countShown(finished,'T5',1)&&countShown(finished,'T4',2));
    await click('[data-cue]');await complete('done');
  }
});

test('coin shower and receipt still complete if the extra flight surface is unavailable',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  await page.evaluate(()=>{
    const context=HTMLCanvasElement.prototype.getContext;
    window.unavailable=0;
    HTMLCanvasElement.prototype.getContext=function(...args){
      if(this.width===1152&&this.height===576){unavailable++;return null}
      return context.apply(this,args);
    };
  });
  await begin('reveal',{items:[highest]});
  await draw(2700);await click('[data-all]');
  await draw(9117);await draw(279);
  assert.equal(await page.evaluate(()=>unavailable),1);
  const end=await draw(2000);
  assert.ok(end.includes('+1,100,000')&&countShown(end,'T5',1));
  await click('[data-cue]');await draw(3000);await complete('done');
});

for(const engine of [chromium,webkit])test(engine.name()+' · twin T4 lights share one layer, both city lenses stay live and sharp',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{engine,width:390,height:844});
  await page.evaluate(()=>{
    const proto=CanvasRenderingContext2D.prototype,paint=proto.drawImage;
    window.pools=new Set();
    window.observe=()=>window.tick={passes:0,prints:0,glass:0,unfiltered:0};
    observe();
    proto.drawImage=function(sheet,...args){
      if(this.canvas.isConnected){
        if(sheet.width===224&&sheet.height===312){
          pools.add(sheet);tick.passes++;
        }
        if(sheet.width===432&&sheet.height===600){
          if(args.length===8)tick.glass++;
          else tick.prints++;
          if(!this.imageSmoothingEnabled)tick.unfiltered++;
        }
      }
      return paint.call(this,sheet,...args);
    };
  });
  await begin('reveal',{items:[highest],replay:true});
  await draw(2700);await click('[data-all]');
  let time=0;
  // Both faces are fully projected, then continue moving toward the table.
  for(const at of [3120,3170,3220]){
    await page.evaluate(()=>observe());
    await draw(at-time);time=at;
    const frame=await page.evaluate(()=>({...tick,count:pools.size}));
    assert.equal(frame.count,1);
    assert.equal(frame.passes,2);
    assert.ok(frame.prints>=2 && frame.glass>=6,JSON.stringify(frame));
    assert.equal(frame.unfiltered,0);
  }
  await click('cancel-dialog');await complete('skip');
  assert.equal(await page.evaluate(()=>[...pools].every(s=>s.width<=1&&s.height<=1)),true);
});

test('twin T4 can still reveal and collect when the soft light surface is unavailable',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{width:390,height:844});
  await page.evaluate(()=>{
    const context=HTMLCanvasElement.prototype.getContext;
    window.denied=0;
    HTMLCanvasElement.prototype.getContext=function(...args){
      if(this.width===224&&this.height===312){denied++;return null}
      return context.apply(this,args);
    };
  });
  await begin('reveal',{items:[highest]});
  await draw(2700);await click('[data-all]');
  await draw(3170);
  assert.equal(await page.evaluate(()=>denied),1);
  const receipt=await draw(8000);
  assert.ok(receipt.includes('+1,100,000')&&countShown(receipt,'T4',2)&&countShown(receipt,'T5',1));
  await click('[data-cue]');await draw(3000);await complete('done');
});

test('realm art after both WebGL and the animation atlas fail',async t=>{
  const {page,requests,begin,draw}=await player(t,{dropAtlas:true});
  await page.evaluate(()=>{
    window.framesUsed=[];
    const orig=CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage=function(image,...rest){
      if(image?.src?.includes('/chests/')) framesUsed.push([new URL(image.src).pathname,rest.length]);
      return orig.call(this,image,...rest);
    };
  });
  for (const [n,sku] of BLIND_CHEST_TIERS.entries()){
    const item=rows.find(r=>r.skuId===sku.skuId);
    await begin('reveal',{items:[item]});
    await draw(200);
    const path='/chests/realm-'+n+'.webp';
    assert.ok(requests.includes(path));
    assert.ok(await page.evaluate(path=>framesUsed.some(([file,args])=>file===path && args===4),path));
    await page.evaluate(()=>{cancel.abort();return flight});
  }
  assert.ok(!requests.includes('/chests/cases.webp'));
});

test('reduced motion omits opening and coin-flight assets, then normal replay can still animate',async t=>{
  const {page,requests,begin,draw,click,complete}=await player(t);
  await page.evaluate(()=>{
    const context=HTMLCanvasElement.prototype.getContext;
    window.flightPlates=[];
    HTMLCanvasElement.prototype.getContext=function(...args){
      if(this.width===1152&&this.height===576 || this.width===1024&&this.height===1024)
        flightPlates.push(this);
      return context.apply(this,args);
    };
  });
  await page.emulateMedia({reducedMotion:'reduce'});
  for(const sku of BLIND_CHEST_TIERS){
    const item=rows.filter(r=>r.skuId===sku.skuId).at(-1);
    await begin('reveal',{items:[item],replay:true});
    await click('[data-all]');
    const frame=await page.evaluate(()=>drawn);
    for(const card of item.cards)assert.ok(countShown(frame,card.tier,card.count));
    assert.ok(frame.includes('+'+Number(BigInt(item.a9Raw)/1000000000n).toLocaleString('en-US')));
    await click('[data-cue]');await complete('done');
  }
  assert.deepEqual(requests.filter(path=>path.endsWith('.webp')),['/foil/crystal.webp']);
  assert.equal(await page.evaluate(()=>flightPlates.length),0);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await begin('reveal',{items:[highest],replay:true});
  assert.ok(requests.includes('/box-film/fallback3.webp'));
  assert.equal(await page.evaluate(()=>flightPlates.length),0);
  await draw(2700);
  assert.equal(await page.evaluate(()=>flightPlates.length),2);
  await click('[data-all]');
  const frame=await draw(15000);
  assert.ok(frame.includes('+1,100,000')&&countShown(frame,'T4',2)&&countShown(frame,'T5',1));
  await click('[data-cue]');await complete('done');
});

for(const app of [false,true])test((app?'app':'offline')+' · stalled atlas uses the matching still at the original opening deadline, cancellation leaves no late request',async t=>{
  const {page,requests,begin,draw,click,complete}=await player(t,{app});
  let resume;
  const pending=new Promise(resolve=>{resume=resolve});
  await page.route('**/box-film/fallback*.webp',async route=>{await pending;await route.abort()});
  try{
    await page.evaluate(()=>{
      window.stills=[];
      const paint=CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage=function(source,...args){
        if(source.src?.includes('/chests/'))stills.push(new URL(source.src).pathname);
        return paint.call(this,source,...args);
      };
    });
    await page.evaluate(item=>{start('reveal',{items:[item]});cancel.abort()},rows[0]);
    await complete('abort');
    await begin('reveal',{items:[highest],replay:true});
    await draw(200);
    assert.deepEqual(requests.filter(s=>s.startsWith('/chests/')),['/chests/realm-3.webp']);
    assert.ok(await page.evaluate(()=>stills.includes('/chests/realm-3.webp')));
    await click('cancel-dialog');await complete('skip');
  }finally{resume()}
});

test('quick replay reuses the atlas, idle release frees coin canvases and a later replay rebuilds them',async t=>{
  const {page,requests,begin,draw,click,complete}=await player(t);
  await page.evaluate(()=>{
    const timeout=window.setTimeout,context=HTMLCanvasElement.prototype.getContext;
    window.setTimeout=(fn,ms,...args)=>{
      if(ms===10000)window.expire=fn;
      return timeout(fn,ms,...args);
    };
    // The browser can reuse encoded data after the player releases its Image.
    const paint=CanvasRenderingContext2D.prototype.drawImage;
    window.atlases=new Set();
    window.probeFrames=0;
    CanvasRenderingContext2D.prototype.drawImage=function(img,...args){
      if(img.src?.endsWith('/box-film/fallback3.webp')){
        atlases.add(img);
        if(this.canvas.width===49 && this.canvas.height===1)probeFrames++;
      }
      return paint.call(this,img,...args);
    };
    window.sheets=[];
    HTMLCanvasElement.prototype.getContext=function(...args){
      if(this.width===1152&&this.height===576)sheets.push(this);
      return context.apply(this,args);
    };
  });
  for(const round of [1,2,3]){
    await begin('reveal',{items:[highest],replay:true});
    if(round===2)await page.evaluate(()=>expire()); // late cleanup cannot interrupt an active replay
    await draw(250);
    assert.equal(await page.evaluate(()=>sheets.at(-1).width),1152);
    assert.equal(await page.evaluate(()=>sheets.length),round===3?2:1);
    assert.equal(await page.evaluate(()=>atlases.size),round===3?2:1);
    assert.equal(await page.evaluate(()=>probeFrames),round===3?98:49);
    if(round<=2)assert.equal(requests.filter(p=>p==='/box-film/fallback3.webp').length,1);
    await draw(2450);await click('[data-all]');await draw(9117);
    const end=await draw(4000);
    assert.ok(end.includes('+1,100,000')&&countShown(end,'T5',1)&&countShown(end,'T4',2));
    await click('[data-cue]');await complete('done');
    if(round===2)assert.equal(await page.evaluate(()=>{expire();return sheets[0].width}),1);
  }
});

for(const engine of [chromium,webkit])test(engine.name()+' resumes a backgrounded coin shower without auto-collection',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{engine,width:390,height:844});
  await begin('reveal',{items:[highest]});
  await draw(2700);await click('[data-all]');
  assert.ok((await draw(9750)).includes('+1,100,000'));
  const visibility=value=>page.evaluate(hidden=>{
    Object.defineProperty(document,'hidden',{value:hidden,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
  },value);
  await visibility(true);
  assert.deepEqual(await draw(10000),[]);
  await visibility(false);
  assert.equal(await page.locator('[data-pause]:visible').innerText(),'继续');
  assert.ok(!await page.locator('[data-cue]').isVisible());
  await page.locator('[data-pause]').tap();
  const end=await draw(3000);
  assert.ok(end.includes('+1,100,000') && countShown(end,'T5',1) && countShown(end,'T4',2));
  assert.equal(await page.locator('[data-cue]:visible').innerText(),'收下');
  await click('[data-cue]');await draw(3000);await complete('done');
});

test('slow fonts do not block a reveal and an incomplete case never replaces its decoded backup',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  await page.evaluate(()=>{
    document.fonts.load=()=>new Promise(()=>{});
    const proto=CanvasRenderingContext2D.prototype,paint=proto.drawImage,read=proto.getImageData;
    window.sources=[];
    window.checked=false;
    proto.getImageData=function(...args){
      const sample=read.apply(this,args);
      // Pretend the last decoded pose is blank even though dimensions are valid.
      if(this.canvas.width===49&&this.canvas.height===1){
        checked=true;
        sample.data[47*4+3]=0;
      }
      return sample;
    };
    proto.drawImage=function(img,...args){
      if(img.src && this.canvas.isConnected)sources.push(new URL(img.src).pathname);
      return paint.call(this,img,...args);
    };
  });
  await begin('reveal',{items:[highest],replay:true});
  await draw(250);
  const sources=await page.evaluate(()=>window.sources);
  assert.ok(await page.evaluate(()=>checked));
  assert.ok(sources.includes('/chests/realm-3.webp'));
  assert.ok(!sources.some(p=>p.includes('/box-film/fallback')));
  await draw(2400);await click('[data-all]');
  assert.ok((await draw(15000)).includes('+1,100,000'));
  await click('[data-cue]');await complete('done');
});

test('replay rebuilds the released tray exactly, shares immutable art and releases all plates on idle',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  await page.evaluate(async()=>{
    await document.fonts.load('610 40px Rubik');
    Object.defineProperty(navigator,'hardwareConcurrency',{value:4});
    Object.defineProperty(navigator,'deviceMemory',{value:4});
    const context=HTMLCanvasElement.prototype.getContext,timer=window.setTimeout;
    window.plates=[];
    window.setTimeout=(fn,ms,...rest)=>{
      if(ms===10000)window.expire=fn;
      return timer(fn,ms,...rest);
    };
    HTMLCanvasElement.prototype.getContext=function(...args){
      const size=this.width+'x'+this.height;
      if(['640x896','540x1408','448x336'].includes(size))plates.push({size,canvas:this});
      return context.apply(this,args);
    };
  });
  let original;
  for(const item of [highest,highest,rows[0]]){
    await begin('reveal',{items:[item],replay:true});
    await draw(300);
    if(item===highest){
      const signature=await page.evaluate(()=>{
        const c=get('canvas');
        const data=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
        return data.reduce((hash,v)=>Math.imul(hash^v,16777619),0);
      });
      if(original!==undefined)assert.equal(signature,original);
      original=signature;
    }
    await draw(2500);await click('[data-all]');
    assert.ok(await page.evaluate(()=>plates.filter(p=>p.size==='540x1408').every(p=>p.canvas.width===1)));
    const end=await draw(15000);
    assert.equal(end.includes('T5'),hasT5(item));
    await click('[data-cue]');await complete('done');
  }
  const stats=await page.evaluate(()=>{
    const sizes=plates.map(p=>p.size).sort();
    const trayWidths=plates.filter(p=>p.size==='540x1408').map(p=>p.canvas.width);
    expire();
    return {sizes,trayWidths,released:plates.every(p=>p.canvas.width===1 && p.canvas.height===1)};
  });
  assert.deepEqual(stats,{sizes:['448x336','540x1408','540x1408','640x896'],trayWidths:[1,1],released:true});
});

test('tray and collection use one disposable native backing, with a live fallback on loss',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{width:390,height:844});
  await page.evaluate(async()=>{
    await document.fonts.load('610 40px Rubik');
    Math.random=()=>.39;
    Object.defineProperty(navigator,'hardwareConcurrency',{value:4});
    Object.defineProperty(navigator,'deviceMemory',{get:()=>window.low?2:4});
    const context=HTMLCanvasElement.prototype.getContext,paint=CanvasRenderingContext2D.prototype.drawImage;
    window.sheets=[];
    HTMLCanvasElement.prototype.getContext=function(kind,opts){
      if(kind==='2d' && opts?.alpha===false && this.width===300 && this.height===150){
        sheets.push(this);
        if(window.deny)return null;
      }
      return context.apply(this,arguments);
    };
    CanvasRenderingContext2D.prototype.drawImage=function(sheet,...args){
      if(this.canvas.isConnected){
        if(sheets.includes(sheet))window.hits++;
        if(sheet.width===432&&sheet.height===600)window.tickets++;
        if(sheet.width===384&&sheet.height===384)window.coins++;
      }
      return paint.call(this,sheet,...args);
    };
    window.sample=()=>{
      const c=get('canvas');
      const rgba=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
      let hash=0;
      for(let i=0;i<rgba.length;i++)hash=Math.imul(hash^rgba[i],16777619);
      return hash;
    };
  });
  let reference;
  for(const route of ['normal','loss','denied','low']){
    await page.evaluate(mode=>{
      window.hits=window.tickets=window.coins=0;sheets.length=0;
      window.deny=mode==='denied';window.low=mode==='low';
    },route);
    await begin('reveal',{items:[highest]});
    await draw(2700);
    assert.equal(await page.evaluate(()=>sheets.length),route==='low'?0:1);
    if(route==='loss')await page.evaluate(()=>{
      sheets[0].dispatchEvent(new Event('contextlost'));
      sheets[0].dispatchEvent(new Event('contextrestored'));
      window.hits=0;
    });
    await click('[data-all]');
    const hashes=[];
    for(const elapsed of [3200,3800,6800]){
      await draw(elapsed);
      hashes.push(await page.evaluate(()=>sample()));
    }
    await click('[data-cue]');
    // At 300ms the large, unopened stack and the right-hand coins are
    // still on the print. Later samples cross each transition to live art.
    let prior=0;
    for(const at of [260,300,490,520,560,600,630,840,1050,2260,2560]){
      if(at===300)await page.evaluate(()=>{window.tickets=window.coins=0});
      await draw(at-prior);prior=at;
      hashes.push(await page.evaluate(()=>sample()));
      if(at===300){
        const calls=await page.evaluate(()=>[window.tickets,window.coins]);
        assert.deepEqual(calls,route==='normal'?[13,8]:[33,15],route);
      }
    }
    if(route==='normal')reference=hashes;
    if(route!=='low')assert.deepEqual(hashes,reference);
    assert.equal(await page.evaluate(()=>hits>0),route==='normal');
    await draw(700);
    await complete('done');
    if(route==='normal'||route==='loss')assert.ok(await page.evaluate(()=>sheets[0].width===1 && sheets[0].height===1));
  }
});

test('cold T5 prints the flight atlas once, seeks straight to the shower and reuses it on replay',async t=>{
  const {page,begin,draw,click,complete}=await player(t,{width:390,height:844});
  await page.evaluate(async()=>{
    await document.fonts.load('610 40px Rubik');
    Math.random=()=>.39;
    const proto=CanvasRenderingContext2D.prototype,paint=proto.drawImage;
    window.baseFaces=0;window.flightAngles=0;window.opticalSheets=0;
    const context=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(...args){
      if(this.width===448 && this.height===336)opticalSheets++;
      return context.apply(this,args);
    };
    proto.drawImage=function(sheet,...args){
      if(this.canvas.width===1024 && this.canvas.height===1024 && sheet.width===384)baseFaces++;
      if(this.canvas.width===1152 && this.canvas.height===576 && sheet.width===1024)flightAngles++;
      return paint.call(this,sheet,...args);
    };
  });
  let reference;
  for(const partial of [true,false]){
    await begin('reveal',{items:[highest],replay:true});
    if(partial){
      assert.deepEqual(await page.evaluate(()=>[baseFaces,flightAngles]),[0,0]);
      assert.equal(await page.evaluate(()=>opticalSheets),0);
      await draw(200);
      await draw(25);
      await draw(2475);
    }else await draw(2700);
    // One of the 64 base angles is edge-on and needs no face.
    assert.equal(await page.evaluate(()=>baseFaces),63);
    assert.equal(await page.evaluate(()=>flightAngles),128);
    assert.equal(await page.evaluate(()=>opticalSheets),1);
    await click('[data-all]');await draw(9117);
    assert.equal(await page.evaluate(()=>flightAngles),128);
    const frame=await page.evaluate(()=>get('canvas').toDataURL());
    if(partial)reference=frame;
    else assert.ok(frame===reference);
    await draw(3000);await click('[data-cue]');await complete('done');
  }
});

for(const engine of [chromium,webkit])test(engine.name()+' app releases the decoded opening, replays from compressed bytes and retires flight art on collect',async t=>{
  const {page,requests,begin,draw,click,complete}=await player(t,{engine,app:true,splitPrints:true});
  await page.evaluate(()=>{
    const context=HTMLCanvasElement.prototype.getContext,bitmap=window.createImageBitmap;
    window.coins=[];window.cases=[];window.sheets=[];window.prints=new Set();window.poses=[];window.visibleCases=0;
    const paint=CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage=function(source,...args){
      if(source.src?.includes('/foil/')&&this.canvas.width===432&&this.canvas.height===600)
        prints.add(new URL(source.src).pathname);
      if(!this.canvas.isConnected || !cases.includes(source))return paint.call(this,source,...args);
      const [x,y,w,h]=args;
      poses.push([x,y,w,h]);
      // Non-finite source coordinates silently skip a draw. Check both the
      // sampled pose and a real change in the centre of the sealed chest.
      if(x!==0 || y!==0)return paint.call(this,source,...args);
      const centre=()=>this.getImageData(this.canvas.width/2-20,this.canvas.height/2-80,40,40).data;
      const before=centre();
      paint.call(this,source,...args);
      if(centre().some((v,i)=>v!==before[i]))visibleCases++;
    };
    window.createImageBitmap=async(...args)=>{
      const image=await bitmap(...args);
      if(image.width===1122 && image.height===1402)sheets.push(image);
      else cases.push(image);
      return image;
    };
    HTMLCanvasElement.prototype.getContext=function(...args){
      if(this.width===1152&&this.height===576)coins.push(this);
      return context.apply(this,args);
    };
  });
  for(const round of [1,2]){
    await begin('reveal',{items:[highest]});
    assert.deepEqual(await page.evaluate(()=>[cases.length,cases.at(-1)?.width,cases.at(-1)?.height]),[round,2880,2160],JSON.stringify(requests));
    const imageCache=engine===webkit;
    assert.deepEqual(await page.evaluate(()=>Array.from(prints).sort()),imageCache?[dealPrint,rarePrint]:[]);
    assert.deepEqual(await page.evaluate(()=>sheets.map(s=>[s.width,s.height])),imageCache?[]:[[0,0],[0,0]]);
    await draw(730);await draw(730);await draw(318);await draw(342);
    assert.deepEqual(await page.evaluate(()=>poses.splice(0)),[0,10,20,33,47].map(n=>[n%8*360,Math.floor(n/8)*360,360,360]));
    assert.equal(await page.evaluate(()=>visibleCases),round);
    await draw(580);
    assert.deepEqual(await page.evaluate(()=>[cases.at(-1).width,coins.at(-1).width]),[0,1152]);
    await click('[data-all]');await draw(15000);
    await click('[data-cue]');
    assert.equal(await page.evaluate(()=>coins.at(-1).width),1);
    await draw(3000);await complete('done');
  }
  assert.equal(requests.filter(s=>s==='/box-film/fallback3.webp').length,1);
  assert.deepEqual(requests.filter(s=>s.startsWith('/foil/')).sort(),[dealPrint,rarePrint]);
  assert.ok(!requests.some(s=>s.startsWith('/chests/')));
});

for(const fault of ['missing API','fetch rejected','decode rejected','missing rare'])test('app card recovery · '+fault,async t=>{
  const {page,requests,begin,draw,click,complete}=await player(t,{
    app:true,splitPrints:true,missingPrint:fault==='missing rare'?rarePrint:undefined
  });
  await page.evaluate(fault=>{
    const load=window.fetch,bitmap=window.createImageBitmap,paint=CanvasRenderingContext2D.prototype.drawImage;
    window.printed=new Set();
    if(fault==='missing API')window.createImageBitmap=undefined;
    if(fault==='fetch rejected')window.fetch=(url,...args)=>{
      if(String(url).includes('/foil/'))throw Error('Unavailable');
      return load(url,...args);
    };
    if(fault==='decode rejected'){
      const sheets=new WeakSet();
      window.fetch=async(url,...args)=>{
        const response=await load(url,...args);
        if(!String(url).includes('/foil/'))return response;
        const blob=response.blob.bind(response);
        response.blob=async()=>{const data=await blob();sheets.add(data);return data};
        return response;
      };
      window.createImageBitmap=async(source,...args)=>{
        if(sheets.has(source))throw Error('Unsupported codec');
        return bitmap(source,...args);
      };
    }
    CanvasRenderingContext2D.prototype.drawImage=function(img,...args){
      if(img.src?.includes('/foil/') && this.canvas.width===432 && this.canvas.height===600)
        printed.add(new URL(img.src).pathname);
      return paint.call(this,img,...args);
    };
  },fault);
  await begin('reveal',{items:[highest],replay:true});
  assert.deepEqual(await page.evaluate(()=>Array.from(printed).sort()),fault==='missing rare'?[fullPrint]:[dealPrint,rarePrint]);
  assert.equal(requests.includes(fullPrint),fault==='missing rare');
  await draw(2700);await click('[data-all]');
  assert.ok(countShown(await draw(15000),'T5',1));
  await click('[data-cue]');await complete('done');
});

test('sealed Pulse replay switches the caption, layout and payout each time without inheriting a later edition',async t=>{
  const {page,begin,draw,click,complete}=await player(t);
  const latest={skuId:'chest_v3_pulse2',rewardId:5,a9Raw:'5000000000000',
    weightBps:100,cards:[{tier:'T3',count:1},{tier:'T1',count:1}]};
  const old=rows[4];
  for(const lang of ['zh','en']){
    for(const item of [old,latest,old]) {
      const isNew=item===latest;
      await begin('reveal',{items:[item],lang,replay:true});
      const captions=await draw(320);
      const label=value=>(lang==='zh'?'最高 ':'Up to ')+value+' A9';
      assert.ok(captions.includes(label(isNew?'5,000':'12,500')));
      assert.ok(!captions.includes(label(isNew?'12,500':'5,000')));
      await draw(2600);
      assert.equal(await page.locator('[data-slot]').count(),isNew?2:1);
      await click('[data-all]');
      const settled=await draw(15000);
      assert.equal(countShown(settled,'T1',1),isNew);
      assert.ok(countShown(settled,'T3',1));
      assert.ok(settled.includes(isNew?'+5,000':'+12,500'));
      await click('[data-cue]');await complete('done');
    }
  }
  for(const change of [{skuId:old.skuId},{a9Raw:old.a9Raw},{cards:old.cards},{weightBps:1},{rewardId:1},{rewardId:undefined}]) {
    assert.equal(await page.evaluate(item=>film.reveal({items:[item],replay:true}),{...latest,...change}),'fallback');
  }
});

for(const engine of [chromium,webkit])test(engine.name()+' · generated T5 and double T4 reuse their existing gallery images on reveal and replay',async t=>{
  const {page,requests,begin,draw,click,complete}=await player(t,{engine,app:true,splitPrints:true,generated:true});
  await page.evaluate(async()=>{
    customElements.define('a9-crystal',class extends HTMLElement{});
    window.createdPrints=0;
    const make=URL.createObjectURL;
    URL.createObjectURL=file=>{
      if(file.type==='image/bmp')createdPrints++;
      return make.call(URL,file);
    };
    const {fullPrint}=await import('/box-film/scenes.js');
    await Promise.all([fullPrint(4),fullPrint(4),fullPrint(5)]);
  });
  assert.equal(await page.evaluate(()=>createdPrints),2);
  for(const replay of [false,true]){
    await begin('reveal',{items:[highest],replay});
    await draw(2700);await click('[data-all]');
    const end=await draw(15000);
    assert.ok(countShown(end,'T5',1)&&countShown(end,'T4',2));
    await click('[data-cue]');
    if(!replay){await draw(2400);await draw(700)}
    await complete('done');
    assert.equal(await page.evaluate(()=>createdPrints),highest.cards.length);
    assert.ok(!requests.some(path=>path.startsWith('/foil/')));
  }
});
