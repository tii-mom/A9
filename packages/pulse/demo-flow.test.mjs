// Run the shipped demo in a browser with all requests fulfilled from local assets.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { checkSafeHeader, checkTicketCue } from './mobile-layout-check.mjs';
import { buildDemo } from './build.mjs';
import { boxFilmAssets } from './box-film-assets.mjs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.A9_PLAYWRIGHT_MODULE || '../../.github/ci-tools/node_modules/playwright');

const cwd = fileURLToPath(new URL('.', import.meta.url));
const origin = 'http://127.0.0.1:41959';

test('interactive demo', async t => {
  const browser = await chromium.launch({ executablePath:process.env.A9_CHROMIUM_EXECUTABLE });
  t.after(()=>browser.close());
  const {outputFiles} = await buildDemo();
  const files = new Map(outputFiles.map(f=>[f.path.slice(cwd.length-1),f.contents]));
  async function setup(t,path,failChart=false) {
    const errors=[];
    const page=await browser.newPage({viewport:{width:320,height:568},hasTouch:true,isMobile:true,reducedMotion:'reduce'});
    page.setDefaultTimeout(4000);
    t.after(async()=>{await page.close();assert.deepEqual(errors,[])});
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      const file=url.pathname;
      if(url.origin===origin && route.request().method()==='GET'){
        if(failChart && file.endsWith('/shared-chart-detail.js') && !url.search)return route.abort();
        if(files.has(file))return route.fulfill({body:Buffer.from(files.get(file)),contentType:'text/javascript'});
        if(file==='/')return route.fulfill({path:cwd+'index.html'});
        if(file.startsWith('/box-film/') && boxFilmAssets.includes(file.slice(1)))return route.fulfill({path:cwd+file});
        if(/^\/(?:style\.css|market\.css|mark\.svg|avatar\.svg|(?:fonts|chests|foil|avatars|realm-clips)\/[\w.-]+)$/.test(file))
          return route.fulfill({path:cwd+file});
      }
      errors.push(file);
      return route.abort();
    });
    await page.clock.setFixedTime(new Date('2026-12-12T04:15:00Z'));
    await page.goto(origin+'/'+path);
    const find=selector=>page.locator(selector);
    return {page,find,click:selector=>find(selector).click(),back:()=>page.keyboard.press('Escape')};
  }

  for (const reducedMotion of ['no-preference','reduce']) await t.test('rapid card edits and privacy · '+reducedMotion,async t=>{
    const {page,find,click,back}=await setup(t,'?lang=en#/round');
    await page.emulateMedia({reducedMotion});
    await click('[data-action=choose]');
    await find('#picked').waitFor();
    await page.evaluate(()=>document.fonts.ready);
    await find('dialog').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    const changes=await page.evaluate(()=>{
      const get=selector=>document.querySelector(selector);
      const box=selector=>get(selector).getBoundingClientRect();
      const positions=()=>['.slot','.loss-preview','.step'].map(selector=>box(selector).top);
      const before=positions();
      for(const tier of ['T1','T2','T3']) get('[data-action=plus][data-tier='+tier+']').click();
      const after=positions();
      const last=box('[data-action=plus][data-tier=T3]');
      const slot=get('.slot.filled:nth-child(2)');
      const r=slot.getBoundingClientRect();
      const hit=slot.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      const dealing=get('.slot.filled:nth-child(3) .pass').getAnimations().some(a=>a.animationName==='deal-in');
      const total=get('.slot-total b').textContent;
      slot.click();
      return {before,after,hit,dealing,total,clear:last.bottom<=box('.selection-footer').top,
        updated:get('.slot-total b').textContent,leaving:!!get('.departing')};
    });
    assert.deepEqual(changes.after,changes.before);
    assert.ok(changes.clear && changes.hit);
    assert.equal(changes.total,'11,100 A9');
    assert.equal(changes.updated,'10,100 A9');
    assert.equal(changes.dealing,reducedMotion==='no-preference');
    assert.equal(changes.leaving,changes.dealing);
    await find('.departing').waitFor({state:'detached'});
    await back();
    await click('.top nav a[href="#/rewards"]');
    const hidden=await find('.privacy').evaluate(button=>{
      button.click();
      return ['.balance-number','.reward-number'].map(s=>document.querySelector(s).textContent);
    });
    assert.deepEqual(hidden,['••••••','••••••']);
  });

  await t.test('guest invitation, local practice and report links never carry the visitor’s account',async t=>{
    const {page,find,click,back}=await setup(t,'?lang=en&ref=A9DEMO&from=1&scene=empty-vault#/team');
    await find('.guest-round').waitFor();
    assert.equal(await find('.captain,.linked,.ranking').count(),0);
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copied=value}}}));
    await find('[data-action=practice]').press('Enter');
    await find('[data-practice=miss]').waitFor();
    assert.equal(await find('.practice-hours .hit').count(),7);
    assert.equal(await find('.practice-hours .unknown').count(),1);
    await click('[data-practice=miss]');
    assert.deepEqual(await find('.practice-refunds dd').allTextContents(),['100 A9','95 A9','90 A9','85 A9','100 A9']);
    await click('[data-practice=again]');
    await click('[data-practice=skip]');
    await click('[data-practice=copy]');
    const link=await page.evaluate(()=>window.copied);
    assert.equal(link,origin+'/?lang=en#/round?panel=practice');
    await back();
    await click('.guest-next a');
    await find('.quest-entry').waitFor();
    assert.equal(new URL(page.url()).searchParams.has('ref'),false);
    await click('a[href="#/team"]');
    await find('.captain').waitFor();
    await page.goBack();
    await page.goBack();
    await find('.guest-round').waitFor();
    await click('nav a[href="#/rewards"]');
    await find('.vault-message').waitFor();
    assert.equal(await find('.balance-number').textContent(),'0.00');
    await page.goto(link);
    await click('[data-practice=pass]');
    assert.equal(await find('.practice-hours .hit').count(),8);
    await back();
    await click('.history-item[data-id="1"]');
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copied=value}}}));
    await click('[data-action=copy-report]');
    const report=await page.evaluate(()=>window.copied);
    assert.equal(report,origin+'/?lang=en#/round?panel=report&roundId=1');
    await page.goto(report);
    await find('dialog .replay').waitFor();
    assert.match(await find('#modal-title').textContent(),/Round 01/);
    await page.goto(report.replace('roundId=1','roundId=999'));
    await find('#notice.show').waitFor();
    assert.equal(await find('dialog[open]').count(),0);
  });

  await t.test('the player can keep a paid card and choose a chest card from the same tier',async t=>{
    const {find,click}=await setup(t,'#/market?tab=trade&view=buy');
    await click('[data-action=m-buy][data-id=qcl_demo_1]');
    await click('[data-action=m-buy-now]');
    await click('[data-action=m-done]');
    await click('nav a[href="#/round"]');
    await click('[data-action=choose]');
    await click('[data-action=plus][data-tier=T2]');
    assert.deepEqual(await find('.card-source option').allTextContents(),['买入 · 45 A9','随箱']);
    assert.ok((await find('.card-source select').boundingBox()).height>=44);
    await find('select[data-slot="0"]').selectOption({label:'随箱'});
    await click('[data-action=review]');
    assert.match(await find('.summary small').textContent(),/T2 随箱/);
    await find('.cost-missing').waitFor();
    await click('.btn[data-action=edit]');
    assert.equal(await find('.card-source option:checked').textContent(),'随箱');
    await click('[data-action=review]');
    await click('[data-action=stake]');
    await click('dialog [data-action=details]');
    assert.match(await find('dialog').textContent(),/买卡实付.*待确认/s);
  });

  await t.test('approximate percentages never round a still-locked reward to 100%',async t=>{
    const {page,find,click}=await setup(t,'?scene=cost-t2-start#/rewards');
    assert.equal(await find('.dial b').textContent(),'≈20%');
    await click('.claim [data-action=claim]');
    assert.equal(await find('.claim-progress .between b').first().textContent(),'≈20%');
    assert.equal(await find('.figure').textContent(),'1,001.682795566 A9');
    await page.goto(origin+'/?scene=cost-t2#/rewards');
    assert.equal(await find('.dial b').textContent(),'≈60%');
    await page.goto(origin+'/#/rewards');
    await find('.dial').waitFor();
    await page.clock.setFixedTime(new Date('2026-12-26T04:14:59Z'));
    await find('.dial b').filter({hasText:'>99.99%'}).waitFor();
    await page.clock.setFixedTime(new Date('2026-12-26T04:15:00Z'));
    await find('.dial b').filter({hasText:'100%'}).waitFor();
  });

  await t.test('a purchase follows the selected card to stake and exit, without counting its fee twice',async t=>{
    const {find,click,back}=await setup(t,'#/market?tab=trade&view=buy');
    const dialog=find('dialog');
    await click('[data-action=m-buy][data-id=qcl_demo_3]');
    assert.match(await dialog.textContent(),/46,220.*本金还差 53,780 A9/s);
    await back();
    await click('[data-action=m-buy][data-id=qcl_demo_1]');
    assert.match(await dialog.textContent(),/4%.*1\.8.*43\.2.*45.*48,155.*8\.413977832.*−36\.586022168/s);
    await click('[data-action=m-buy-now]');
    await click('[data-action=m-done]');
    await click('nav a[href="#/round"]');
    await click('[data-action=choose]');
    await click('[data-action=plus][data-tier=T2]');
    await click('[data-action=review]');
    await click('.stake-net summary');
    assert.deepEqual(await find('.stake-net strong').allTextContents(),
      ['45 A9','−36.586022168 A9','−43.317204434 A9','−95 A9','−145 A9','−195 A9']);
    await click('.btn[data-action=edit]');
    await click('[data-action=plus][data-tier=T2]');
    await click('[data-action=review]');
    await find('.cost-missing').waitFor();
    assert.equal(await find('.stake-net').count(),0);
    await click('.btn[data-action=edit]');
    await click('[data-action=minus][data-tier=T2]');
    await click('[data-action=review]');
    await click('[data-action=stake]');
    await click('dialog [data-action=details]');
    await click('dialog [data-action=exit]');
    assert.match(await dialog.textContent(),/850 A9.*45 A9.*−195 A9/s);
    await click('[data-action=exit-now]');
    await click('nav a[href="#/rewards"]');
    assert.equal(await find('.balance-number').textContent(),'48,005.00');
    await click('.vault-passes [data-id="3"]');
    assert.match(await dialog.textContent(),/850 A9.*−195 A9/s);
  });

  await t.test('a second pass can be claimed independently and never pays the highlighted pass',async t=>{
    const {find,click,back}=await setup(t,'?scene=multi-vault#/rewards');
    assert.equal(await find('.reward-number').textContent(),'3,200.00');
    await click('.vault-passes [data-id="1"]');
    await click('dialog [data-action=claim]');
    assert.equal(await find('.figure').textContent(),'110 A9');
    await click('[data-action=claim-now]');
    await find('[data-mode=receipt]').waitFor();
    assert.equal(await find('.figure').textContent(),'+110 A9');
    assert.match(await find('dialog').textContent(),/A9-DEMO-R01-000001.*本次本金100 A9.*本次奖金10 A9.*当前模拟余额48,310 A9.*待解锁奖金40 A9.*真实钱包未转账.*仅更新本机模拟余额，未向真实钱包转账。/s);
    await back();
    assert.equal(await find('.balance-number').textContent(),'48,310.00');
    assert.equal(await find('.reward-number').textContent(),'3,200.00');
    await click('.vault-passes [data-id="1"]');
    assert.equal(await find('dialog [data-action=claim]').isDisabled(),true);
    assert.match(await find('dialog').textContent(),/已领本金.*100 A9.*已领奖金.*10 A9/s);
  });

  await t.test('pending, empty and unsuccessful passes never show a phantom prize',async t=>{
    const {page,find,click,back}=await setup(t,'?scene=pending#/rewards');
    await find('.vault-message').waitFor();
    await click('.vault-passes [data-id="1"]');
    assert.match(await find('dialog[open]').textContent(),/领取处理中.*110 A9.*钱包实收.*待确认/s);
    assert.equal(await find('[data-action=claim],[data-action=claim-now]').count(),0);
    for(const [scene,refund,net] of [['failed-early','950','−95'],['failed-late','900','−145'],['aborted','1,000','待确认'],['zero-reward','100','待确认']]){
      await page.goto(origin+'/?scene='+scene+'#/rewards');
      await click('.vault-passes [data-id="1"]');
      const content=await find('dialog[open]').textContent();
      assert.ok(content.includes(refund+' A9') && content.includes(net),content);
      assert.match(content,/奖金总额\s*0 A9/);
      assert.equal(await find('[data-action=vesting]').count(),0);
      await click('dialog [data-action=claim]');
      assert.equal(await find('.figure').textContent(),refund+' A9');
      assert.equal(await find('.claim-progress').count(),0);
    }
    await page.goto(origin+'/?scene=empty-vault#/rewards');
    await find('.vault-message').waitFor();
    assert.equal(await find('.reward-number,[data-action=claim]').count(),0);
    for(const key of ['inbox','records']){
      await click('[data-action='+key+']');
      await find('dialog[open]').waitFor();
      assert.doesNotMatch(await find('dialog').textContent(),/undefined|NaN|可领 A9/);
      await back();
    }
  });

  await t.test('market rechecks a stale 6 h or 24 h estimate before committing a demo purchase',async t=>{
    const {page,find,click,back}=await setup(t,'#/market?tab=trade&view=buy');
    await click('[data-action=m-buy][data-id=qcl_demo_1]');
    assert.match(await find('dialog .m-entry').textContent(),/未过损失 95 A9/);
    await page.clock.setFixedTime(new Date('2026-12-12T08:15:00Z'));
    await click('[data-action=m-buy-now]');
    await find('dialog [role=alert]').waitFor();
    assert.match(await find('dialog .m-entry').textContent(),/未过损失 145 A9/);
    assert.match(await find('.m-balance').textContent(),/48,200/);
    await back();
    await click('.m-tabs a[href*="chests"]');
    await click('[data-action=m-chest][data-id=chest_v3_bronze]');
    assert.match(await find('dialog .m-entry').textContent(),/2,000.*使用冲关卡.*T2 × 2.*0 A9.*0 张卡/s);
    await page.clock.setFixedTime(new Date('2026-12-13T02:15:00Z'));
    await click('[data-action=m-open]');
    await find('dialog [role=alert]').waitFor();
    assert.match(await find('dialog .m-entry').textContent(),/锁仓已结束/);
    assert.match(await find('.m-balance').textContent(),/1,250\.50/);
  });

  // With reduced motion the player waits for the same explicit actions.
  // This also checks that an asset failure cannot masquerade as a successful reveal.
  async function revealAll(page,action='收下') {
    const scene=page.locator('[data-a9-film=reveal]');
    await scene.locator('[data-all]').click();
    const finish=scene.locator('[data-cue]');
    await finish.waitFor();
    assert.equal(await finish.innerText(),action);
    await finish.click();
    await scene.waitFor({state:'detached'});
  }

  await t.test('V10.2 · English single-card then reveal all, replay and export keep the original rewards',async t=>{
    const {find,click,page}=await setup(t,'?lang=en#/market?tab=chests');
    await page.evaluate(()=>crypto.getRandomValues=a=>a.fill(9999));
    await click('[data-id=chest_v3_prism]');
    await click('#bo-tab-rules');
    assert.match(await find('#bo-rules').innerText(),/Reveal cards individually or all at once/);
    await click('.bo-back');
    await click('[data-action=m-open]');
    await click('.box-choice .primary');
    const cards=find('[data-a9-film=reveal] [data-slot]');
    await cards.first().waitFor();
    assert.equal(await cards.count(),5);
    await cards.nth(2).tap();
    assert.equal(await find('[data-a9-film=reveal] [data-slot]:disabled').count(),1);
    assert.equal(await find('[data-a9-film=reveal] [data-all]').innerText(),'Reveal remaining');
    assert.equal(await find('.realm-receipt').count(),0);
    await revealAll(page,'Collect');
    assert.equal(await find('.realm-receipt .realm-amount').textContent(),'+1,100,000 A9');
    await click('.realm-watch');
    await revealAll(page,'Done');
    assert.equal(await find('.realm-receipt .realm-amount').textContent(),'+1,100,000 A9');
    await click('.realm-video');
    assert.match(await find('.realm-export').innerText(),/preset order/);
    await click('.realm-export .circle');
    await click('.realm-done');
    await page.evaluate(()=>location.hash='#/rewards?view=boxes');
    await find('.box-record').waitFor();
    assert.equal(await find('.box-record').count(),1);
    assert.equal(await find('.box-slot').count(),0);
  });

  await t.test('realm details, simulated delivery and receipt separate A9 and capacity',async t=>{
    const {find,click,page}=await setup(t,'#/market?tab=chests');
    await page.evaluate(()=>crypto.getRandomValues=a=>a.fill(9999));
    await click('[data-action=m-chest][data-id=chest_v3_prism]');
    const sheet=find('dialog');
    assert.match(await sheet.textContent(),/150,000 – 1,100,000 A9.*概率/s);
    assert.deepEqual(await sheet.locator('.blind-odds tbody tr').last().locator('td').allTextContents(),['1%','1,100,000','1','2','20','10']);
    assert.equal(await sheet.locator('.blind-odds tbody tr').count(),7);
    assert.doesNotMatch(await sheet.textContent(),/固定赠卡|累计冲关额度 · 2 倍/);
    await click('[data-action=m-open]');
    await find('dialog .box-choice').waitFor();
    assert.doesNotMatch(await sheet.textContent(),/1,100,000|T4/);
    assert.equal(await sheet.locator('.realm-amount,.realm-grade,.realm-card').count(),0);
    await click('dialog .box-choice .primary');
    await revealAll(page);
    await find('.box-dialog .box-winnings').waitFor();
    assert.match(await find('.box-dialog').textContent(),/1,100,000 A9.*保底 150,000 \+ 加赠 950,000 A9.*1,410,000 A9/s);
    assert.equal(await find('.box-dialog .realm-tally b').textContent(),'33');
    assert.deepEqual(await find('.box-dialog .realm-grade>div>span').allTextContents(),['T5','T4','T3','T2']);
    assert.deepEqual(await find('.box-dialog .realm-grade b').allTextContents(),['1张','2张','20张','10张']);
    await click('.box-dialog .primary');
    // The realm catalog no longer has a footer. Use the visible order tab.
    await click('.m-tabs a[href$="tab=trade"]');
    await click('.m-subtabs a[href$="view=orders"]');
    await find('.m-orders summary').first().click();
    assert.match(await find('.m-orders').textContent(),/模拟已入账.*卡已入库/s);
    assert.match(await find('.m-orders').textContent(),/1,100,000 A9.*1,410,000 A9/s);
    assert.deepEqual(await find('.m-orders .realm-card').allTextContents(),['T5 × 1','T4 × 2','T3 × 20','T2 × 10']);
  });

  await t.test('realms · one serial per action with distinct rewards on the same order',async t=>{
    const {find,click,page}=await setup(t,'#/market');
    await page.evaluate(()=>{
      const draws=[9999,0];
      crypto.getRandomValues=a=>a.fill(a.length===1?draws.shift()??0:0);
    });
    await click('[data-id=chest_v3_prism]');
    await click('.box-pick output+button');
    await click('[data-action=m-open]');
    assert.equal(await find('.box-choice>.btn').count(),0);
    await click('.box-choice .primary');
    await revealAll(page);
    const receipt=find('.realm-receipt');
    await receipt.waitFor();
    assert.deepEqual(await receipt.locator('.box-actions .btn').allTextContents(),['查看我的秘境','收下']);
    assert.deepEqual(await receipt.locator('.between .realm-tools button').allTextContents(),['','']);
    assert.equal(await receipt.getByRole('button',{name:'翻卡回放'}).count(),1);
    assert.equal(await receipt.getByRole('button',{name:'保存与分享'}).count(),1);
    if (process.env.A9_CAPTURE) await page.screenshot({path:process.env.A9_CAPTURE+'/receipt.png'});
    assert.equal(await receipt.locator('.realm-amount').textContent(),'+1,100,000 A9');
    assert.equal(await receipt.locator('.realm-tally b').textContent(),'33');
    assert.deepEqual(await receipt.locator('.realm-grade>div>span').allTextContents(),['T5','T4','T3','T2']);
    assert.deepEqual(await receipt.locator('.realm-grade b').allTextContents(),['1张','2张','20张','10张']);
    assert.equal(await receipt.locator('.realm-thumb .pass .emblem').count(),4);
    await receipt.getByRole('button',{name:'放大查看 T5 冲关卡'}).click();
    assert.equal(await find('.realm-inspect p').textContent(),'每张锁仓额度 · 需自备本金 · 1,000,000 A9');
    await click('.realm-inspect .circle');
    await receipt.getByRole('button',{name:'放大查看 T3 冲关卡'}).click();
    assert.equal(await find('.realm-inspect strong').textContent(),'本次获得 20 张 T3 卡');
    await page.keyboard.press('Escape');
    await find('.realm-inspect').waitFor({state:'detached'});
    assert.equal(await receipt.locator('.realm-tally b').textContent(),'33');
    assert.equal(await receipt.locator('.realm-left b').textContent(),'1');
    assert.match(await receipt.textContent(),/1,410,000 A9/);
    assert.ok(await receipt.evaluate(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight+1));
    await click('.box-dialog .realm-done');
    await page.evaluate(()=>location.hash='#/rewards?view=boxes');
    await find('.box-batch').waitFor();
    assert.equal(await find('.box-slot').count(),1);
    await click('.box-batch .primary');
    await revealAll(page);
    await receipt.waitFor();
    assert.equal(await receipt.locator('.realm-amount').textContent(),'+150,000 A9');
    assert.equal(await receipt.locator('.realm-tally b').textContent(),'13');
    assert.match(await receipt.textContent(),/第 2 个/);
    assert.doesNotMatch(await receipt.textContent(),/T5/);
    await click('.box-dialog .primary');
    assert.equal(await find('.box-shelf .box-record').count(),2);
  });

  await t.test('ten in one purchase · store, select one serial, keep other orders sealed and replay for free',async t=>{
    const {page,click,find}=await setup(t,'#/market');
    const boxes=page.locator('.box-shelf');
    const buy=async(sku,quantity,total)=>{
      await click('[data-action=m-chest][data-id=chest_v3_'+sku+']');
      await find('.box-pick').getByRole('button',{name:String(quantity),exact:true}).click();
      assert.ok((await find('.box-cost').textContent()).includes(total+' GRAM'));
      assert.equal(await find('.box-pick output').textContent(),String(quantity));
      await click('#bo-tab-odds');
      assert.equal(await find('[data-action=m-open]').isVisible(),false);
      await click('#bo-tab-rules');
      assert.match(await find('#bo-rules').innerText(),/可逐张或一键翻卡/);
      await click('.bo-back');
      assert.equal(await find('.box-pick output').textContent(),String(quantity));
      assert.ok((await find('[data-action=m-open]').innerText()).includes(total+' GRAM'));
      await click('[data-action=m-open]');
      await click('#modal .box-actions .btn:not(.primary)');
      await boxes.locator('.box-batch').first().waitFor();
    };
    await buy('bronze',10,'19.96');
    assert.equal(await boxes.locator('.box-slot').count(),10);
    await boxes.getByRole('button',{name:'第 8 个',exact:true}).click();
    await boxes.getByText('开启第 8 个',{exact:true}).click();
    await revealAll(page);
    await click('.box-dialog .realm-done');
    assert.equal(await boxes.locator('.box-slot').count(),9);
    assert.equal(await boxes.locator('.box-record').count(),1);
    await click('header a[href="#/market"]');
    await buy('resonance',5,'50.01');
    assert.equal(await boxes.locator('.box-slot').count(),14);
    assert.doesNotMatch(await boxes.innerText(),/跨批开启|批量开启|全部开启/);
    assert.equal(await boxes.locator('.box-batch .box-actions button').count(),2);
    for(let i=14;i>0;i--){
      await boxes.locator('.box-batch .primary').first().click();
      await revealAll(page);
      await find('.box-dialog .box-winnings').waitFor();
      await click('.box-dialog[open] .realm-done');
      assert.equal(await boxes.locator('.box-record').count(),16-i);
      assert.equal(await boxes.locator('.box-slot').count(),i-1);
    }
    const funds=await find('.funds').innerText();
    assert.match(funds,/1,180\.53/);
    await boxes.locator('.box-replay').first().click();
    await revealAll(page,'完成');
    await click('.box-dialog[open] .realm-done');
    assert.equal(await find('.funds').innerText(),funds);
    assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true);
  });

  await t.test('V10 · ten sealed, next only on tap, highlights and read-only export stay on the right reward',async t=>{
    const {page,click,find}=await setup(t,'#/market');
    const media=[];
    page.on('request',req=>{if(req.url().includes('realm-clips/'))media.push(req.url());});
    await page.evaluate(()=>{
      const draws=[9800,9600,0,0,0,0,0,0,0,0];
      crypto.getRandomValues=a=>a.fill(a.length===1?draws.shift()??0:0);
    });
    await click('[data-id=chest_v3_prism]');
    await find('.box-pick').getByRole('button',{name:'10',exact:true}).click();
    await click('[data-action=m-open]');
    await click('.box-choice .primary');
    for(let i=1;i<=10;i++){
      await revealAll(page);
      await find('.realm-receipt[open]').waitFor();
      assert.ok((await find('.realm-receipt .realm-breakdown').textContent()).includes('第 '+i+' 个'));
      if(i<=2){
        assert.equal(await find('.realm-receipt .realm-amount').textContent(),'+350,000 A9');
        assert.equal(await find('.realm-fan .pass-5').count(),i===1?1:0);
        if(i===1)assert.deepEqual(media,[]);
        await click('.realm-video');
        const url=await find('.realm-save').getAttribute('href');
        assert.equal(url.includes('t5x'),i===1);
        assert.equal(url,await find('.realm-export video').getAttribute('src'));
        assert.ok(url.startsWith(origin+'/realm-clips/') && !url.includes('CM-'));
        await click('.realm-export .circle');
      }
      if(i===10)break;
      assert.equal(await find('.realm-left b').innerText(),String(10-i));
      await find('.realm-next').evaluate(el=>{el.click();el.click();});
    }
    assert.equal(await find('.realm-next').count(),0);
    await click('.realm-done');
    await page.evaluate(()=>location.hash='#/rewards?view=boxes');
    await click('.realm-highlights');
    assert.equal(await find('.box-record:visible').count(),2);
    assert.equal(await find('.box-slot').count(),0);
    await find('.box-record:visible .box-save').first().click();
    await click('.realm-export .circle');
    await find('.box-record:visible .box-replay').first().click();
    await revealAll(page,'完成');
    assert.equal(await find('.realm-next').count(),0);
    await click('.realm-done');
    await click('.realm-highlights');
    assert.equal(await find('.box-record:visible').count(),10);
  });

  await t.test('masked passes and claims require an explicit review, and never unmask the vault',async t=>{
    const {find,click,back}=await setup(t,'#/rewards');
    await click('[data-action=privacy]');
    assert.doesNotMatch(await find('.funds').innerHTML(),/234\.20|48,200|1,250|489f|USDT/);
    for(const kind of ['details','claim']){
      if(kind==='details'){
        await click('main [data-action=records]');
        await click('dialog .record:first-of-type');
      } else await click('main [data-action=claim]');
      await find('dialog [data-review]').waitFor();
      assert.equal(await find('dialog .stub,dialog .figure,dialog [data-action=claim-now]').count(),0);
      assert.doesNotMatch(await find('dialog').innerText(),/[0-9]/);
      await click('dialog [data-review]');
      await find(kind==='details'?'dialog .stub':'dialog [data-action=claim-now]').waitFor();
      if(kind==='details'){
        await back();
        await find('dialog .ledger').waitFor();
        assert.match(await find('dialog .record').first().innerText(),/••••••/);
      }
      await back();
      assert.equal(await find('dialog[open]').count(),0);
      assert.equal(await find('.reward-number').innerText(),'••••••');
    }
    await click('[data-action=privacy]');
    assert.equal(await find('.reward-number').textContent(),'6,000.00');
    assert.equal(await find('.valuation [data-private]').textContent(),'≈ 234.20 USDT');
  });

  await t.test('million balance, full claim, USDT estimate and market summary stay in sync',async t=>{
    const {page,find,click,back}=await setup(t,'?lang=en&scene=million#/rewards');
    await find('.valuation').waitFor();
    const value=selector=>find(selector).textContent();
    assert.equal(await value('.balance-number'),'≈8,400,000.12');
    assert.equal(await value('.reward-number'),'≈6,573,096.59');
    assert.equal(await value('.valuation [data-private]'),'≈ 40,815.60 USDT');
    await click('.valuation');
    await find('dialog .valuation-note').waitFor();
    assert.match(await value('.valuation-note'),/1 A9 = \$0\.00485900.*1 USDT = 1 USD/);
    assert.equal(await value('.figure'),'8,400,000.123456789 A9');
    await back();
    await click('[data-action=claim]');
    assert.equal(await value('.figure'),'6,573,096.595308642 A9');
    assert.match(await value('dialog .gas'),/Minimum attached.*0\.22 GRAM.*Storage debt.*refunds/s);
    await click('[data-action=claim-now]');
    await find('[data-mode=receipt]').waitFor();
    assert.equal(await value('.figure'),'+6,573,096.595308642 A9');
    await back();
    assert.equal(await value('.reward-number'),'0.00');
    assert.equal(await value('.balance-number'),'≈14,973,096.71');
    assert.equal(await value('.valuation [data-private]'),'≈ 72,754.28 USDT');
    await page.goto(origin+'/?lang=en&scene=million#/market?tab=trade');
    await find('.m-balance').waitFor();
    assert.match(await value('.m-balance'),/≈14,973,096\.71 A9/);
    assert.match(await find('.m-balance').getAttribute('aria-label'),/14,973,096\.718765431 A9/);
  });

  await t.test('a missing sample rate does not erase the balance or invent a quote',async t=>{
    const {find,click}=await setup(t,'?scene=unpriced#/rewards');
    assert.equal(await find('.valuation [data-private]').innerText(),'暂无报价');
    assert.equal(await find('.balance-number').textContent(),'48,200.00');
    await click('.valuation');
    await find('dialog .figure').waitFor();
    assert.doesNotMatch(await find('dialog').innerText(),/USDT/);
    assert.match(await find('dialog').innerText(),/暂无报价/);
  });

  await t.test('nested sheets restore the day, the originating button and the underlying amount',async t=>{
    const {find,click,back}=await setup(t,'?lang=en#/rewards');
    await click('.reward-amount');
    await click('dialog [data-action=vesting]');
    await find('.release input').press('End');
    const day=await find('.release input').inputValue();
    assert.equal(day,'14');
    await click('dialog [data-action=claim]');
    await find('dialog [data-action=claim-now]').waitFor();
    await back();
    assert.equal(await find('.release input').inputValue(),day);
    assert.equal(await find('dialog [data-action=claim]:focus').count(),1);
    await back();
    await find('dialog .figure').waitFor();
    assert.equal(await find('dialog [data-action=vesting]:focus').count(),1);
    await back();
    assert.equal(await find('dialog[open]').count(),0);
  });

  await t.test('retry on a failed chart import, inspect a price, reset, compare and collapse',async t=>{
    const {page,find,click}=await setup(t,'?lang=en#/round',true);
    await click('[data-action=expand]');
    await click('.plot button');
    const chart=find('.plot[role=slider]');
    await chart.waitFor();
    const price=find('.quote strong');
    const latest=await price.innerText();
    await chart.press('Home');
    assert.notEqual(await price.innerText(),latest);
    assert.equal(await find('.pass-goal span').innerText(),'Replay');
    assert.ok((await chart.getAttribute('aria-valuetext')).includes(await price.innerText()));
    await chart.press('ArrowRight');
    assert.equal(await chart.getAttribute('aria-valuenow'),'1');
    await chart.press('Escape');
    assert.equal(await price.innerText(),latest);
    await click('[data-action=guide]');
    await click('.bounds button:first-child');
    assert.match(await find('.growth').innerText(),/Gap \$/);
    const inspected=await price.innerText();
    assert.equal(await find('.bounds button:first-child').getAttribute('aria-current'),'true');
    await click('[data-action=chart-type]');
    assert.equal(await price.innerText(),inspected);
    await click('.chart-source button');
    assert.equal(await price.innerText(),latest);
    assert.equal(await find('.chart-source button').isHidden(),true);
    await click('[data-min="30"]');
    await chart.press('End');
    assert.equal(await price.innerText(),latest);
    await click('[data-action=expand]');
    assert.equal(await chart.count(),0);
    assert.equal(await find('.pass-goal span').innerText(),'Demo');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
  });

  for(const lang of ['zh','en'])await t.test('v17.4 demo budget, rules and carryover in '+lang,async t=>{
    const {find,click,back}=await setup(t,'?lang='+lang+'#/round');
    const tile=find('.tile[data-key=trophy]');
    assert.equal(await tile.locator('strong').innerText(),'3,249,486.652977412');
    await tile.click();
    assert.equal(await find('dialog .focus-value strong').innerText(),'3,249,486.652977412 A9');
    assert.deepEqual(await find('.metric-detail .keyline b').allTextContents(),
      ['2,874,743.326488706 A9','374,743.326488706 A9','2 / 2,435','2,433','386,200,000 A9']);
    assert.ok(await find('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await click('dialog [data-action=rules]');
    assert.deepEqual(await find('.loss-guide strong').allTextContents(),['5%','10%','15%']);
    assert.equal(await find('.round-steps li').count(),3);
    const done=await find('dialog .pool-guide+.pair button').boundingBox();
    assert.ok(done.height>=44 && done.y>=0 && done.y+done.height<=568);
    assert.match(await find('.round-steps li:last-child').innerText(),lang==='zh'
      ? /全部本金.*个人奖金的 20%.*14 天.*钱包/s
      : /all your principal plus 20%.*14 days.*wallet/s);
    await click('dialog .pool-guide summary');
    const rules=await find('dialog .rule .report-list').innerText();
    assert.doesNotMatch(rules,/v17\.\d/);
    assert.match(rules,lang==='zh'
      ?/本地演示.*2,435.*通关与否.*空轮和中止不占名额.*还没分配的 A9 除以剩余名额，舍去零头.*加上轮留下的 A9.*5 倍.*向上取整销毁.*只分以前留下的 A9.*用户奖励全部用完.*结束后仍能按原规则领取往期奖励和本金.*未上线/s
      :/Local demo.*2,435.*pass or fail.*Empty and aborted.*no slot.*remaining funds by the slots left and round down.*5×.*rounded up.*only funds saved from earlier rounds.*user pool runs out.*remain claimable.*offline/s);
    await back();
    assert.equal(await find('dialog .switcher [aria-pressed=true]').getAttribute('data-key'),'trophy');
    assert.equal(await find('dialog [data-action=rules]:focus').count(),1);
    await back();
    await click('.history-item[data-id="2"]');
    await find('dialog details summary').last().click();
    assert.deepEqual(await find('dialog details[open] .bill-row strong').allTextContents(),
      ['2,874,743.326488706 A9','500,000 A9','2,500,000 A9','374,743.326488706 A9']);
    assert.ok(await find('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth));
  });

  await t.test('ticket keeps the price, risk and entry visible above navigation in both languages',async t=>{
    const {page,find,click}=await setup(t,'#/round');
    for(const lang of ['zh','en']){
      if(lang==='en')await click('header [data-action=language]');
      for(const [width,height] of [[320,568],[360,640],[375,812],[390,844],[1280,720],[1366,768]]){
        await page.setViewportSize({width,height});
        await page.evaluate(()=>document.fonts.ready);
        const phone=width<=760;
        const limit=phone?(await find('header nav').boundingBox()).y:height;
        const risk=await find('.entry-risk small').boundingBox();
        const action=await find('.quest-entry .primary').boundingBox();
        assert.ok(risk.y+risk.height<=action.y && action.y+action.height<=limit,lang+' '+width);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
        const budget=find('.quest-facts strong').first();
        assert.ok(await budget.evaluate(n=>n.getClientRects().length===1 && n.getBoundingClientRect().right<=innerWidth));
        if(phone) {
          await checkTicketCue(page);
          const target=find('.quest-target b');
          assert.equal(await target.innerText(),'$0.00597400');
          assert.ok((await target.boundingBox()).y<risk.y);
          const priceButton=await find('.quest-target').boundingBox();
          const chartButton=await find('.chart-toggle').boundingBox();
          assert.ok(priceButton.height>=44 && chartButton.height>=44);
          assert.ok(priceButton.x+priceButton.width<=chartButton.x,lang+' '+width+' price and chart');
          assert.ok(await find('.quote').isHidden());
          assert.ok(await find('.entry-detail').isVisible());
          assert.ok((await budget.boundingBox()).y>(await find('.past').boundingBox()).y);
        }
      }
    }
  });

  await t.test('the timer opens progress and returning from rules restores the button after a stage change',async t=>{
    const {page,find,click,back}=await setup(t,'?lang=en&theme=light#/round');
    // Reproduce a touch browser which does not focus the button on pointer activation.
    await find('.ticket-info').evaluate(node=>node.addEventListener('mousedown',e=>e.preventDefault(),{once:true}));
    await click('.ticket-phase svg');
    assert.equal(await find('.phase[aria-current] strong').innerText(),'0–6 h');
    const rules=find('dialog [data-action=rules]');
    await rules.focus();
    await rules.press('Enter');
    await find('.loss-guide').waitFor();
    await page.clock.setFixedTime(new Date('2026-12-12T08:15:00Z'));
    await find('.loss-guide [aria-current] strong').filter({hasText:'10%'}).waitFor();
    await back();
    assert.equal(await find('.phase[aria-current] strong').innerText(),'6–24 h');
    assert.equal(await find('dialog [data-action=rules]:focus').count(),1);
    const rect=await rules.boundingBox();
    assert.ok(rect.y>0 && rect.y+rect.height<=page.viewportSize().height,'return to visible rules control');
    await back();
    await find('.ticket-info:focus').waitFor();
  });

  await t.test('mobile header stays clear of cutouts and tap targets remain reachable',async t=>{
    const {page,click,find}=await setup(t,'?lang=en#/round');
    await find('#timer').waitFor();
    await checkSafeHeader(page);
    await click('header [data-action=language]');
    await checkSafeHeader(page);
  });

  await t.test('a rule sheet left open crosses the exact receipt boundary without resetting the reader',async t=>{
    const {page,click,find}=await setup(t,'?lang=zh#/round');
    const cutoff=Date.parse('2026-12-12T08:15:00Z');
    await page.clock.setFixedTime(new Date(cutoff-1000));
    await click('.entry-risk');
    const marker='.loss-guide .bill-row[aria-current]';
    await find('.loss-guide').waitFor();
    assert.deepEqual(await find(marker+' strong').allTextContents(),['5%']);
    await click('.pool-guide summary');
    const open=find('.pool-guide details[open]');
    await open.waitFor();
    await page.clock.setFixedTime(new Date(cutoff));
    await find(marker+' strong').filter({hasText:'10%'}).waitFor();
    assert.equal(await find(marker).count(),1);
    assert.equal(await find('.entry-risk [data-rate]').innerText(),'10%');
    assert.ok(await open.isVisible());
    assert.equal(await find('.pool-guide summary:focus').count(),1);
    await click('dialog .sheet-head [data-action=close]');
    await page.clock.setFixedTime(new Date('2026-12-13T02:15:00Z'));
    await find('.quest-entry [data-action=choose]').waitFor({state:'detached'});
    await click('.quest-heading [data-action=rules]');
    await find('.loss-guide').waitFor();
    assert.equal(await find(marker).count(),0);
  });

  await t.test('an early receipt keeps its own rate after hour six and exit clears the applicable marker',async t=>{
    const {page,click,find,back}=await setup(t,'?lang=en&theme=light#/round');
    await click('[data-action=choose]');
    for(const tier of ['T1','T2'])await click('[data-action=plus][data-tier='+tier+']');
    assert.equal(await find('.slot-total b').innerText(),'1,100 A9');
    await click('[data-action=review]');
    assert.deepEqual(await find('[data-rate-bps] :is(b,strong)').allTextContents(),['55 A9','110 A9','165 A9']);
    await click('[data-action=stake]');
    await find('.ticket-stub').waitFor();
    await back();
    await page.clock.setFixedTime(new Date('2026-12-12T08:16:00Z'));
    await click('.entry-risk');
    await find('.loss-guide').waitFor();
    const marked=find('.loss-guide .bill-row[aria-current] strong');
    assert.deepEqual(await marked.allTextContents(),['5%']);
    assert.equal(await find('.entry-risk [data-rate]').innerText(),'5%');
    await back();
    await click('.quest-entry [data-action=details]');
    await click('dialog [data-action=exit]');
    await click('dialog [data-action=exit-now]');
    await find('dialog').waitFor({state:'hidden'});
    await click('.entry-risk');
    await find('.loss-guide').waitFor();
    assert.equal(await marked.count(),0);
    assert.equal(await find('.quest-entry [data-action=choose]').count(),0);
  });

  await t.test('review keeps three outcomes distinct and requires a new review after the six-hour change',async t=>{
    const {page,find,click,back}=await setup(t,'#/round');
    await click('[data-action=choose]');
    await click('[data-tier=T2][data-action=plus]');
    await click('[data-action=review]');
    assert.deepEqual(await find('[data-rate-bps] :is(b,strong)').allTextContents(),['50 A9','100 A9','150 A9']);
    assert.equal(await find('[data-rate-bps][aria-current]').getAttribute('data-rate-bps'),'500');
    assert.ok(await find('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.equal(await find('.stake-fee strong').innerText(),'0.30 GRAM');
    assert.equal(await find('.estimate summary strong').innerText(),'8.413977832 A9');
    await page.clock.setFixedTime(new Date('2026-12-12T08:15:00Z'));
    await find('dialog [data-recheck]').waitFor();
    assert.equal(await find('[data-rate-bps][aria-current]').getAttribute('data-rate-bps'),'1000');
    await click('[data-recheck]');
    assert.equal(await find('dialog [data-recheck],.ticket-stub').count(),0);
    await click('[data-action=stake]');
    await find('.ticket-stub').waitFor();
    await back();
    // The native close event restores focus on the next task.
    await find('.quest-entry [data-action=details]:focus').waitFor();
    assert.equal(await find('[data-action=choose]').count(),0);
    assert.equal(await find('.quest-entry [data-action=details]:focus').count(),1);
  });

  await t.test('a stake crossing the threshold inside the click must keep its reviewed rate and cannot consume cards',async t=>{
    const {page,find,click}=await setup(t,'#/round');
    await click('[data-action=choose]');
    await click('[data-action=plus][data-tier=T2]');
    await click('[data-action=review]');
    assert.equal(await find('[aria-current][data-rate-bps]').getAttribute('data-rate-bps'),'500');
    const result=await page.evaluate(()=>{
      const boundary=Date.parse('2026-12-12T08:15:00Z');
      const original=Date.now;
      let reads=0;
      // The last check starts one millisecond before the actual credit.
      Date.now=()=>reads++<2 ? boundary-1 : boundary;
      try {
        document.querySelector('dialog [data-action=stake]').click();
        return {receipt:!!document.querySelector('dialog .stub'), recheck:!!document.querySelector('dialog [data-recheck]'),
          rate:document.querySelector('dialog [aria-current][data-rate-bps]')?.dataset.rateBps};
      } finally { Date.now=original; }
    });
    assert.deepEqual(result,{receipt:false,recheck:true,rate:'1000'});
    await page.clock.setFixedTime(new Date('2026-12-12T08:15:00Z'));
    await click('dialog .pair [data-action=edit]');
    assert.equal(await find('.slot-total b').innerText(),'1,000 A9');
    assert.equal(await find('.selection-footer strong').innerText(),'48,200.00 A9');
  });

  await t.test('early and late losses follow the actual card slots through edits and the six-hour boundary',async t=>{
    const {find,click,page}=await setup(t,'?lang=zh#/round');
    await click('.entry-risk small');
    await find('dialog .rule').first().waitFor();
    await click('dialog .sheet-head [data-action=close]');
    await click('[data-action=choose]');
    assert.equal(await find('.selection-footer strong').innerText(),'48,200.00 A9');
    const add=tier=>click('[data-action=plus][data-tier='+tier+']');
    const losses=selector=>find(selector+' strong').allTextContents();
    assert.deepEqual(await losses('.loss-preview'),['—','—']);
    await add('T1');
    await add('T1');
    assert.deepEqual(await losses('.loss-preview'),['10 A9','30 A9']);
    await click('[data-action=minus][data-tier=T1]');
    await add('T2');
    await add('T3');
    assert.equal(await find('[data-action=plus]:enabled').count(),0);
    assert.equal(await find('.slot-total b').innerText(),'11,100 A9');
    const preview=await losses('.loss-preview');
    assert.deepEqual(preview,['555 A9','1,665 A9']);
    await click('[data-action=review]');
    assert.deepEqual(await losses('.loss-lines'),preview);
    await click('.estimate summary');
    assert.deepEqual(await losses('.estimate'),['93.392711519 A9','18.678542303 A9','74.714169216 A9']);
    await click('dialog .pair [data-action=edit]');
    await find('.slot.filled').nth(1).click();
    assert.equal(await find('.slot-total b').innerText(),'10,100 A9');
    await page.clock.setFixedTime(new Date('2026-12-12T08:15:00Z'));
    await find('[data-rate]').filter({hasText:'10%'}).waitFor();
    assert.deepEqual(await losses('.loss-preview'),['1,010 A9','1,515 A9']);
    await click('[data-action=review]');
    assert.deepEqual(await losses('.loss-lines'),['1,010 A9','1,515 A9']);
  });

  await t.test('hourly report opens on the selected hour, scrubs, replays and returns to history',async t=>{
    const {find,click,back}=await setup(t,'?lang=en#/round');
    await click('.history-item[data-id="2"] [data-hour="3"]');
    const selected=()=>find('.beats [aria-pressed=true]');
    assert.equal(await selected().innerText(),'04');
    assert.equal(await find('.replay strong').innerText(),'$0.00224100');
    assert.match(await find('.replay-gap').innerText(),/−\$0\.00007900/);
    await selected().press('ArrowRight');
    assert.equal(await selected().innerText(),'05');
    await selected().press('End');
    assert.equal(await selected().innerText(),'12');
    await click('.replay .btn');
    await find('.beats button:first-child[aria-pressed=true]').waitFor();
    await click('.score [data-hour="8"]');
    assert.equal(await selected().innerText(),'09');
    assert.equal(await find('.score .current').getAttribute('data-hour'),'8');
    await back();
    await click('[data-action=history]');
    await click('.report-tile[data-id="1"] [data-hour="6"]');
    assert.equal(await selected().innerText(),'07');
    assert.equal(await find('.replay strong').innerText(),'$0.00184200');
    await back();
    await find('dialog .report-tile').first().waitFor();
  });

  await t.test('review returns to the same cards and nested rules return to notifications',async t=>{
    const {find,click,back}=await setup(t,'?lang=en#/round');
    await click('[data-action=choose]');
    await find('[data-action=plus]').first().click();
    await click('[data-action=review]');
    await back();
    assert.match(await find('#modal-title').innerText(),/Choose cards · 1\/3/);
    await back();
    await click('[data-action=inbox]');
    await click('dialog [data-action=timeline]');
    await click('dialog [data-action=rules]');
    await back();
    await find('dialog .time-progress').waitFor();
    assert.equal(await find('dialog [data-action=rules]:focus').count(),1);
    await back();
    await find('dialog[open] .bulletin').first().waitFor();
    assert.equal(await find('dialog .bulletin[data-action=timeline]:focus').count(),1);
  });

  await t.test('theme change overrides an incoming reader preference on reload',async t=>{
    const {page,find,click}=await setup(t,'?lang=en&theme=light#/round');
    await click('[data-action=profile]');
    await find('dialog .legal-links').waitFor();
    const documents=()=>find('dialog .legal-links a').evaluateAll(links=>links.map(a=>a.pathname));
    assert.deepEqual(await documents(),['/terms/en-light/','/privacy/en-light/']);
    const links=await find('dialog .legal-links').boundingBox();
    assert.ok(links.y+links.height<=page.viewportSize().height);
    await click('[data-action=theme]');
    assert.deepEqual(await documents(),['/terms/en/','/privacy/en/']);
    await click('[data-action=lang]');
    assert.deepEqual(await documents(),['/terms.html','/privacy.html']);
    await page.reload();
    await find('.brand-row').waitFor();
    assert.equal(await find('html').getAttribute('data-theme'),'dark');
  });

  await t.test('changing language keeps the open receipt and dismisses the old notification',async t=>{
    const {find,click}=await setup(t,'?lang=en#/market?tab=trade&view=sell');
    await find('[data-action=m-sell]').first().tap();
    await find('#m-price').fill('123.123456789');
    await click('[data-action=m-list]');
    await find('.m-order summary').first().tap();
    await click('header [data-action=language]');
    assert.equal(await find('.m-order details[open]').count(),1);
    assert.match(await find('.m-order details[open] .m-ticket').innerText(),/演示订单/);
    assert.equal(await find('#notice.show').count(),0);
  });
});
