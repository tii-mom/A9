import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {transactions} from '../transactions.mjs';
import {buildV15ConfigPayload, mapV15RoundDetail} from '../../../backend/src/v15-indexer.mjs';
import {CHEST_MALL_CATALOG} from '../../../backend/src/chest-engine.mjs';

const {chromium} = createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');
const types = {js:'text/javascript',css:'text/css',svg:'image/svg+xml',html:'text/html',avif:'image/avif',
  webp:'image/webp',woff2:'font/woff2',png:'image/png',webmanifest:'application/manifest+json'};

// Synthetic responses are intercepted in this test process only. Deny wallet
// loading, private endpoints, and any attempt to reach the public network.
function snapshot(active,ms) {
  const controller='0:'+'1'.repeat(64);
  const config=buildV15ConfigPayload({A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5',
    A9_ROUND_CONTROLLER_ADDRESS:controller,A9_OBS_SECONDS:'43200'},{
    syncedAt:ms,currentRoundId:active?1:0,poolRemainingRaw:'1234567890123456789'});
  config.chestMall={skus:Object.values(CHEST_MALL_CATALOG)};
  const now=Math.floor(ms/1000);
  const rounds=active?[{
    ...mapV15RoundDetail(1,{status:1,stakeOpenAt:now-3600,stakeCloseAt:now+82800,
      qualifiedCandles:0,twap24hUsdE8:'116000',targetPriceUsdE8:'174000',
      totalStakeRaw:'91000000000',settledAt:null},[],now,{observationSeconds:43200}),
    chainReadAt:now*1000-1000,chainReadStale:false,controller,network:'mainnet',protocolVersion:'v17.5'
  }]:[];
  return {'/api/config':config,'/api/rounds':rounds};
}

for (const surface of ['web','mini']) test(surface+' · transaction dashboard, practice isolation, catalog and verified stats',async t=>{
  const mini=surface==='mini';
  const dir=await mkdtemp(join(tmpdir(),'pulse-dashboard-'));
  const out=join(dir,surface);
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await transactions({surface,out});
  const browser=await chromium.launch({args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:mini?{width:390,height:844}:{width:1380,height:900},
    serviceWorkers:'block',reducedMotion:'reduce'});
  page.setDefaultTimeout(5000);
  const origin='https://pulse.invalid';
  const requests=[],errors=[];
  let data=snapshot(false,Date.now());
  page.on('pageerror',e=>errors.push(e.name));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    if(url.origin!==origin || req.method()!=='GET' || path==='/wallet.js' ||
        (path.startsWith('/api/')&&!Object.hasOwn(data,path))){
      errors.push('Unexpected '+req.method()+' '+path);
      return route.abort();
    }
    requests.push(path);
    if(Object.hasOwn(data,path)) return route.fulfill({json:{ok:true,data:data[path]}});
    const file=path==='/'?'index.html':path.slice(1);
    return route.fulfill({contentType:types[file.split('.').at(-1)]||'application/octet-stream',body:await readFile(join(out,file))});
  });
  const find=selector=>page.locator(selector);
  const fits=async()=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth && document.body.scrollWidth<=innerWidth),true);
  await page.goto(origin+'/#/round');
  await find('.price-wait').waitFor();
  assert.equal(await find('#timer,.history-item,.public-bars,.growth,canvas,[data-round]').count(),0);
  assert.equal(await find('.price-wait .ranges button:disabled').count(),5);
  assert.match(await find('.quest-facts').textContent(),/≈1,234,567,890\.12 A9/);
  assert.ok(await find('.quest-facts [title="1,234,567,890.123456789 A9"]').count());
  assert.match(await find('.price-state').textContent(),/待真实行情接入/);
  assert.equal(await find('main .verify-project').count(),0);
  assert.equal(await find('main .start-guide li').count(),6);
  await find('.links [data-action=about]').click();
  assert.equal(await find('dialog .verify-project a[target="_blank"][rel="noopener noreferrer"]').count(),4);
  await page.evaluate(()=>{
    let copied;
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async s=>{copied=s;},readText:async()=>copied}});
  });
  await find('dialog .verify-project [data-copy-ref]').first().click();
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT');
  await find('dialog .verify-project a[href="https://x.com/A9_Ton"]').waitFor();
  await page.keyboard.press('Escape');
  await fits();
  for (const [width,height] of [[1380,900],[820,900],[761,900],[760,900],[390,844],[375,812],[320,568]]) {
    await page.setViewportSize({width,height});
    await fits();
    const bounds = await page.evaluate(()=>{
      const rect = s=>document.querySelector(s).getBoundingClientRect();
      return {nav:rect('header nav'),entry:rect('.quest-entry'),fan:rect('.quest-stage .fan'),
        chart:rect('.price-wait'),links:rect('.quest-heading'),facts:rect('.quest-facts'),
        fixed:getComputedStyle(document.querySelector('header nav')).position};
    });
    if(width<=760) {
      assert.equal(bounds.fixed,'fixed');
      assert.ok(Math.abs(bounds.fan.x+bounds.fan.width/2-width/2)<2);
      assert.ok(bounds.links.bottom<=bounds.nav.top, surface+' '+width+' actions above navigation');
      assert.ok(bounds.links.y>=bounds.entry.bottom-1);
    } else {
      assert.ok(bounds.chart.right<=bounds.facts.left && bounds.entry.left>=bounds.chart.right);
      assert.equal(await find('.quest-facts .instrument:visible').count(),2);
    }
  }
  await page.setViewportSize({width:390,height:844});
  assert.ok(await find('.entry-limit').evaluate(node=>parseFloat(getComputedStyle(node,'::before').marginInlineEnd)>=8));
  await find('[data-action=round-info]').click();
  await find('dialog .round-info .quest-facts').waitFor();
  await page.keyboard.press('Escape');
  await find('.price-wait .chart-toggle').click();
  await find('.price-wait.expanded .ranges').waitFor();
  await find('.price-wait .chart-toggle').click();
  if(!mini) await page.setViewportSize({width:1380,height:900});
  await page.evaluate(()=>document.fonts.ready);
  assert.equal(await find('link[rel=modulepreload]').getAttribute('href'),await find('script[type=module]').getAttribute('src'));
  assert.equal(await find('link[rel=preload][as=image]').getAttribute('fetchpriority'),'high');
  for (const path of ['/live.js','/live.css','/fonts/rubik-ui.woff2','/foil/round.avif']) {
    assert.equal(requests.filter(p=>p===path).length,1,path);
  }
  const baseline=[...requests];
  await find('main .try-round').click();
  assert.equal(await find('.practice-hours i').count(),12);
  assert.equal(await find('.practice-hours .hit').count(),7);
  assert.match(await find('.practice').innerText(),/模拟练习 · 无需钱包 · 不消耗真实资产 · 不发奖/);
  for(const key of ['pass','miss','skip']){
    await find('[data-practice='+key+']').click();
    assert.equal(await find('.practice-hours .hit').count(),8);
    assert.match(await find('.practice-refunds').innerText(),/5%[\s\S]*95 A9[\s\S]*10%[\s\S]*90 A9[\s\S]*15%[\s\S]*85 A9/);
    assert.equal(await find('.practice-shop').getAttribute('href'),'#/market');
    await find('[data-practice=again]').click();
  }
  assert.deepEqual(requests,baseline);
  await page.keyboard.press('Escape');
  await find('.quest-entry a[href="#/market"]').click();
  await find('.m-sku').first().waitFor();
  assert.equal(await find('.m-sku').count(),6);
  assert.equal(await find('.m-caption .m-balance').getAttribute('href'),'#/rewards?view=orders');
  await find('.catalog-filter button').filter({hasText:'T4'}).click();
  assert.equal(await find('.m-sku:visible').count(),2);
  await find('.m-layout').click();
  await find('.m-compact').waitFor();
  await fits();
  if(mini){
    await find('[data-action=chest-info]').click();
    await find('dialog [data-chest=chest_bronze]').click();
    assert.match(await find('dialog .m-live-detail').innerText(),/1\.05 GRAM/);
    await page.keyboard.press('Escape');
  }
  await find('.m-balance').click();
  await find('.tx-vault [data-connect]').waitFor();
  assert.match(await find('.guide-unlock').innerText(),/20%[\s\S]*80%[\s\S]*14/);
  await find('main a[href="#/team"]').click();
  await find('.tx-squad [data-connect]').waitFor();
  await find('.links [data-action=about]').click();
  await find('dialog .verify-project a[href="https://t.me/a9lat"]').waitFor();
  await page.keyboard.press('Escape');
  await find('[data-action=theme]').click();
  await find('[data-action=language]').click();
  await find('html[data-theme=light][lang=en] .guide-invite').waitFor();
  await page.setViewportSize({width:320,height:680});
  await fits();
  data=snapshot(true,Date.now());
  await page.goto(origin+'/?lang=en#/round');
  await find('.tx-quest #timer').waitFor();
  assert.equal(await find('.price-wait,.growth,canvas').count(),0);
  await find('[data-chart=stake]').click();
  assert.equal(await find('.public-bars button').first().getAttribute('aria-label'),'Round 1 · 91 A9');
  assert.equal(await find('.public-bars button').first().getAttribute('title'),'91.000000000 A9');
  await find('[data-chart=qualified]').click();
  await fits();
  data['/api/config'].network='testnet';
  await page.reload();
  await find('.quest-notice').waitFor();
  assert.equal(await find('.tx-quest,#timer,.m-sku').count(),0);
  assert.deepEqual(errors,[]);
});

test('vault progress uses paid plus available rewards and treats missing data as unknown',async()=>{
  const {rewardProgress,inventoryTiles}=await import('./panels.js');
  const ticket={roundState:'SUCCEEDED',rewardClaimedRaw:'30',claimableRewardRaw:'11',lockedRemainingRaw:'59'};
  const result=(...tickets)=>rewardProgress({ticketsAvailable:true,tickets});
  assert.equal(rewardProgress({ticketsAvailable:false,tickets:[ticket]}),null);
  assert.equal(result(),null);
  assert.equal(result({...ticket,roundState:'STAKING_OPEN'}),null);
  assert.equal(result({...ticket,lockedRemainingRaw:undefined}),null);
  assert.equal(result({...ticket,claimableRewardRaw:'-1'}),null);
  assert.equal(result({...ticket,pending:true}),null);
  assert.equal(result(ticket),41);
  assert.equal(result(ticket,{...ticket,lockedRemainingRaw:'0'}),58);
  assert.equal(result({...ticket,lockedRemainingRaw:'0'}),100);
  assert.equal(result({...ticket,rewardClaimedRaw:'0',claimableRewardRaw:'0'}),0);
  const cards=inventoryTiles(zh=>zh,{T1:{owned:0},T2:{owned:2},T3:{owned:68},T4:{owned:'<svg onload=1>'}});
  assert.equal(cards.match(/data-tier=/g).length,5);
  assert.deepEqual([...cards.matchAll(/data-layers="(\d)"/g)].map(m=>m[1]),['0','1','3','0','0']);
  assert.match(cards,/未持有[\s\S]*持有 × 2[\s\S]*持有 × 68[\s\S]*待核实/);
  assert.doesNotMatch(cards,/onload=/);
});
