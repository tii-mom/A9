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
  Object.assign(config,{p0UsdE8:'116000',targetMultiplierBps:15000,estimatedTargetPriceUsdE8:'174000'});
  config.firstRound={enabled:false}; // Explicit rollback must retain the former no-round market route.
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
    if(url.protocol==='blob:' && req.url().startsWith('blob:'+origin+'/'))return route.continue();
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
  await find('.price-wait').waitFor({state:'attached'});
  await page.waitForFunction(()=>performance.getEntriesByType('resource').some(e=>e.name.includes('/box-film/scenes.js')));
  assert.deepEqual(requests.filter(p=>p.startsWith('/foil/')),[]);
  if(mini) {
    assert.match(await find('.phone-goal').innerText(),/\$0.00174[\s\S]*\$0.00116/);
    assert.equal(await find('.target-scale').isVisible(),false);
  }
  assert.equal(await find('#timer,.history-item,.public-bars,.growth,canvas,[data-round]').count(),0);
  assert.equal(await find('.hour-track i').count(),12);
  assert.match(await find('.target-scale').innerText(),/\$0.00116[\s\S]*\$0.00174/);
  assert.equal(await find('main .start-guide, main .verify-project, main footer, [data-practice]').count(),0);
  await find('[data-action=round-info]').click();
  assert.match(await find('.quest-facts').textContent(),/尚未分配的奖池[\s\S]*≈1,234,567,890\.12 A9/);
  assert.ok(await find('.quest-facts [title="1,234,567,890.123456789 A9"]').count());
  await page.keyboard.press('Escape');
  await find('[data-action=guide]').click();
  assert.equal(await find('.start-guide li').count(),3);
  assert.match(await find('.start-guide article').innerText(),/好友绑定邀请并完成整单后，你按购买数量得卡，送完为止/);
  assert.equal(await find('.start-guide [aria-labelledby="guide-pool"]').count(),0);
  await find('[data-guide="1"]').focus();
  await page.keyboard.press('Enter');
  assert.equal(await find('[data-guide="1"][aria-pressed=true]:focus').count(),1);
  assert.equal(await find('.start-guide li').count(),6);
  const poolText = await find('.start-guide article:visible').innerText();
  assert.match(poolText,/12 小时里至少 8 小时达标[\s\S]*每小时均价[\s\S]*不用连续/);
  assert.match(poolText,/过关结算后可领 20% 奖金[\s\S]*80% 奖金分 14 天逐秒解锁/);
  const panel = await find('.start-guide [aria-labelledby="guide-pool"]').elementHandle();
  await find('[data-guide="0"]').click();
  assert.equal(await find('.start-guide article:visible').getAttribute('aria-labelledby'),'guide-cards');
  await find('[data-guide="1"]').click();
  assert.ok(await panel.evaluate(node=>node.isConnected && !node.hidden));
  assert.equal(await find('.start-guide li').count(),6);
  await find('.start-guide [data-action=about]').click();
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
      const risk = document.querySelector('.quest-caution button');
      const box = risk.getBoundingClientRect();
      return {risk:box,riskVisible:risk.contains(document.elementFromPoint(box.left+box.width/2,box.bottom-2)),
        nav:rect('header nav'),entry:rect('.quest-entry'),fan:rect('.quest-stage .fan'),
        chart:rect('.price-wait'),links:rect('.quest-tools'),stage:rect('.quest-stage'),
        fixed:getComputedStyle(document.querySelector('header nav')).position};
    });
    assert.ok(bounds.risk.height>=44 && bounds.riskVisible, surface+' '+width+' risk target');
    assert.ok(width<=760 ? bounds.risk.bottom<=bounds.links.top : bounds.links.bottom<=bounds.risk.top, surface+' '+width+' separate tap areas');
    if(width<=760)assert.ok(bounds.risk.top>=bounds.entry.bottom-1);
    if(width<=760) {
      assert.ok(bounds.risk.bottom<=bounds.nav.top);
      assert.equal(bounds.fixed,'fixed');
      assert.ok(Math.abs(bounds.fan.x+bounds.fan.width/2-width/2)<2);
      assert.ok(bounds.links.bottom<=bounds.nav.top, surface+' '+width+' actions above navigation');
      assert.ok(bounds.links.y>=bounds.entry.bottom-1);
    } else {
      assert.ok(bounds.chart.left>=bounds.stage.right && bounds.entry.top>=bounds.chart.bottom);
    }
  }
  await page.setViewportSize({width:390,height:844});
  await find('[data-action=expand-price]').click();
  await find('dialog .price-explain').waitFor();
  await page.keyboard.press('Escape');
  if(!mini) await page.setViewportSize({width:1380,height:900});
  await page.evaluate(()=>document.fonts.ready);
  assert.equal(await find('link[rel=modulepreload][href*="live.js"]').getAttribute('href'),await find('script[type=module]').getAttribute('src'));
  const preload=await find('link[rel=preload][as=style][href*="live.css"]').getAttribute('href');
  assert.equal(preload,await find('link[rel=stylesheet]:not([data-finish])').getAttribute('href'));
  assert.equal(await find('link[rel=modulepreload][href*="scenes.js"]').getAttribute('fetchpriority'),'high');
  for (const path of ['/live.js','/live.css','/fonts/rubik-ui.woff2','/box-film/scenes.js']) {
    assert.equal(requests.filter(p=>p===path).length,1,path);
  }
  // The decorative fan keeps its front stamp and all three emblems. It
  // never needs the hidden face-value labels of the read-only ticket.
  assert.equal(await find('.tx-quest .fan .pass .emblem').count(),3);
  assert.equal(await find('.tx-quest .fan .pass:last-child .stamp').count(),1);
  assert.equal(await find('.tx-quest .fan :is(.pass b,.pass:not(:last-child) .stamp)').count(),0);
  assert.equal(requests.filter(p=>p==='/finish.css').length,1,'finish.css');
  const wheel=find('.tx-quest .quest-stage .indexwheel');
  await wheel.waitFor({state:'attached'});
  const segments=await wheel.locator('path').evaluateAll(paths=>paths.map(p=>[
    p.getAttribute('stroke-opacity'),p.getAttribute('d').split('M').length-1,
  ]));
  assert.deepEqual(segments,[['0.4',120],['0.96',24]]);
  assert.equal(await find('.tx-quest .quest-stage .rig .mote').count(),70);
  const baseline=[...requests];
  await find('[data-action=guide]').click();
  assert.equal(await find('.start-guide article:visible').getAttribute('aria-labelledby'),'guide-cards');
  await find('[data-guide="1"]').click();
  assert.equal(await find('.start-guide article:visible').getAttribute('aria-labelledby'),'guide-pool');
  assert.equal(await find('.start-guide article:visible li').count(),3);
  assert.deepEqual(requests,baseline);
  await page.keyboard.press('Escape');
  await find('.quest-entry a[href="#/market"]').click();
  await find('.m-sku').first().waitFor();
  assert.equal(await find('.m-sku').count(),6);
  assert.equal(await find('.m-wallet .m-balance').getAttribute('href'),'#/rewards?view=orders');
  await find('.catalog-filter button').filter({hasText:'T4'}).click();
  assert.equal(await find('.m-sku:visible').count(),2);
  assert.equal(await find('.m-layout').count(),0);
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
  await find('header nav a[href="#/round"]').click();
  await find('[data-action=guide]').click();
  await find('.start-guide [data-action=about]').click();
  await find('dialog .verify-project a[href="https://t.me/a9lat"]').waitFor();
  await page.keyboard.press('Escape');
  await find('main a[href="#/team"]').click();
  await find('[data-action=theme]').click();
  await find('[data-action=language]').click();
  await find('html[data-theme=light][lang=en] .guide-invite').waitFor();
  await page.setViewportSize({width:320,height:680});
  await fits();
  data=snapshot(true,Date.now());
  await page.goto(origin+'/?lang=en#/round');
  await find('.tx-quest #timer').waitFor();
  assert.equal(await find('.tx-quest [role="timer"]').count(),1);
  assert.equal(await find('.quest-stage').evaluate(node=>node.getAnimations({subtree:true}).length),0);
  assert.equal(await find('.quest-caution button').getByText('15%',{exact:true}).count(),1);
  assert.equal(await find('.price-wait,.growth,canvas').count(),0);
  await find('[data-action=guide]').click();
  assert.match(await find('.start-guide article:visible').innerText(),/link your invite.*Earn cards per realm after the entire order completes, while supplies last/);
  await find('[data-guide="1"]').click();
  assert.match(await find('.start-guide article:visible').innerText(),/hourly average[\s\S]*Any 8[\s\S]*20% of the bonus at settlement[\s\S]*80%[\s\S]*every second over 14 days/);
  await fits();
  await page.keyboard.press('Escape');
  await find('[data-action=expand-price]').click();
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
