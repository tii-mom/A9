import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {transactions} from './transactions.mjs';
const {chromium}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const mime={mp4:'video/mp4',js:'text/javascript',css:'text/css',png:'image/png',svg:'image/svg+xml',avif:'image/avif',webp:'image/webp',
  html:'text/html',json:'application/json',woff2:'font/woff2',webmanifest:'application/manifest+json'};

export function registerCheckoutSuite({checkout, directSuite,blind=false}) {
  const evidence=resolve('output/playwright', blind ? (directSuite?'blind-direct':'blind-worker') : directSuite ? 'direct' : '.');
  test((blind?'Realms V10.2 '+(directSuite?'direct':'standard')+' · ':'')+'separate candidate · browser sessions, single wallet review, delayed credit shared across surfaces',async t=>{
    const dir=await mkdtemp(join(tmpdir(),'a9-ui-'));
    const browser=await chromium.launch();
    t.after(async()=>{await browser.close();await rm(dir,{recursive:true,force:true});});
    await mkdir(evidence,{recursive:true});
    const manifest={commit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
      version:browser.version(),transport:'Playwright intercepted HTTPS → local Worker + isolated SQLite, synthetic wallet and node',files:{}};
    const errors=[];
    const quantity=directSuite?10:1;
    let submissions=0,order;
    const clients=join(dir,'clients');
    await transactions({out:clients,surface:'both',direct:directSuite});
    // Start the short-lived RPC observation only once both browser clients exist.
    const api=await checkout(t);
    for(const surface of ['web','mini']){
      const web=surface==='web';
      const out=join(clients,surface);
      const origin=web?'https://a9.lat':'https://app.a9.lat';
      const page=await browser.newPage({viewport:web?{width:1380,height:900}:{width:390,height:844},hasTouch:!web,
        reducedMotion:'reduce',serviceWorkers:'block'});
      page.setDefaultTimeout(6000);
      async function verifyLogout(){
        const transport=web?'cookie':'bearer';
        const row=await api.DB.prepare('SELECT rowid AS id FROM auth_wallet_sessions WHERE purpose=? AND revoked_at IS NULL ORDER BY rowid DESC LIMIT 1').bind(transport).first();
        assert.ok(row, 'expected an active local session before disconnect');
        await page.locator('[data-wallet]').click();
        const [response]=await Promise.all([
          page.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname==='/api/auth/logout'),
          page.getByRole('button',{name:web?'断开当前连接':'Disconnect'}).click(),
        ]);
        assert.equal(response.status(),200,surface+' sign-out must not consume the general read budget');
        const receipt=await response.json();
        assert.equal(receipt.ok,true);
        assert.deepEqual(receipt.data,{revoked:true,transport});
        const stored=await api.DB.prepare('SELECT revoked_at FROM auth_wallet_sessions WHERE rowid=?').bind(row.id).first();
        assert.ok(stored?.revoked_at>0,surface+' logout must revoke the same session in the ledger');
        await page.locator('.tx-private').getByText(web?'连接钱包':'Connect wallet').waitFor();
        t.diagnostic(surface+' logout confirmed by HTTP response and database');
      }
      let shelfReads=0, openRequests=0;
      let phase,publicAge=0,reads=0,singles=0,balances=0,sessions=0,proofs=0,reconnects=0;
      const captured=new Map();
      let firstMarker;
      async function assertNoPrivateStorage(){
        // The public anti-regression marker is scoped to the observed chain and controller.
        assert.ok(firstMarker);
        const stored=await page.evaluate(key=>({
          local:localStorage.length, session:sessionStorage.length, phase:localStorage.getItem(key)
        }),firstMarker);
        if(stored.phase!==null) assert.match(stored.phase,/^[1-4]$/);
        assert.deepEqual([stored.local,stored.session],[stored.phase===null?0:1,0]);
      }
      const startup=[];
      await page.clock.install();
      const built=async file=>readFile(join(out,file));
      for(const file of ['live.js','wallet.js','_worker.js','index.html']) manifest.files[surface+'/'+file]=hash(await built(file));
      const worker=String(await built('_worker.js'));
      assert.match(worker,/frame-ancestors/);
      assert.ok(worker.includes('"/wallet.js"'));
      if (blind) {
        assert.ok(worker.includes("media-src 'self'"));
        const {default:handler}=await import('data:text/javascript;base64,'+Buffer.from(worker).toString('base64'));
        const path='/realm-clips/v10-pulse-2000-2500-t2x2.mp4';
        let forwarded;
        const env={ASSETS:{fetch(req){
          forwarded=req;
          return new Response(new Uint8Array(16),{status:206,headers:{'content-range':'bytes 0-15/800'}});
        }}};
        const request=new Request(origin+path+'?download=1',{headers:{range:'bytes=0-15',cookie:'synthetic',authorization:'synthetic'}});
        const r=await handler.fetch(request,env);
        assert.equal(r.status,206);
        assert.equal(r.headers.get('content-type'),'video/mp4');
        assert.match(r.headers.get('content-disposition'),/^attachment; filename="A9-v10-pulse-/);
        assert.equal(r.headers.get('access-control-allow-origin'),'https://web.telegram.org');
        assert.equal(forwarded.url,origin+path);
        assert.deepEqual([...forwarded.headers],[['range','bytes=0-15']]);
        assert.equal((await handler.fetch(new Request(origin+'/realm-clips/unknown.mp4'),env)).status,404);
      }
      assert.equal(JSON.parse(await built('tonconnect-manifest.json')).url,origin);
      assert.match(String(await built('wallet.js')),/sendTransaction/);
      assert.doesNotMatch(String(await built('live.js')),/test-env|isolatedCheckout|demo-data|__fakeWallet/);
      const snap=async name=>{
        await page.evaluate(()=>document.fonts.ready);
        assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true,name);
        const file=surface+'-'+name+'.png';
        manifest.files[file]=hash(await page.screenshot({path:join(evidence,file),fullPage:true}));
      };
      page.on('pageerror',err=>errors.push(err.message));
      page.on('console',msg=>{if(msg.type()==='error') t.diagnostic(msg.text().slice(0,240));});
      const issue=api.connect(origin);
      await page.exposeFunction('issueProof',payload=>{
        if (payload===null) {
          reconnects++;
          return {account:{address:api.wallet,chain:'-239'}};
        }
        proofs++;
        return issue(payload);
      });
      await page.exposeFunction('submitTest',tx=>{
        assert.equal(web,true);assert.equal(tx.from,api.wallet);assert.equal(tx.network,'-239');
        assert.equal(tx.messages[0].amount,blind?(directSuite?'19960000000':'2050000000'):'1050000000');assert.equal(++submissions,1);
        return {boc:'no broadcast'};
      });
      await page.route('**/*',async route=>{
        const req=route.request(),url=new URL(req.url()),path=url.pathname;
        if (![origin,'https://api.a9.lat'].includes(url.origin)) {
          errors.push('Unexpected host '+url.origin);
          return route.abort();
        }
        if(path.startsWith('/api/')){
          const headers=await req.allHeaders();
          const pub=url.origin===origin;
          if(pub) assert.ok(req.method()==='GET' && ['/api/rounds','/api/config'].includes(path));
          if(pub && startup.length<4) {
            startup.push(req.method()+' '+path);
            if(path==='/api/rounds' && startup.length<=2) return route.fulfill({status:503,json:{ok:false}});
          }
          if(!web && headers.cookie) errors.push('Unexpected cookie');
          if(web && headers.authorization) errors.push('Unexpected token');
          // During virtual time only, replay this page's isolated read responses.
          // Advancing a minute in milliseconds must not hit the worker's real-time rate limits.
          const read=req.method()==='GET', urlKey=url.href;
          // Two separate devices share the buyer and ledger, not a single
          // public-read rate bucket during compressed browser-clock replay.
          headers['cf-connecting-ip']=web?'192.0.2.21':'192.0.2.22';
          const res=phase!==undefined && read && captured.has(urlKey) ? captured.get(urlKey).clone() :
            await api.http('https://api.a9.lat'+path+url.search,{method:req.method(),headers,body:req.postData()??undefined});
          if(phase===undefined && read && res.ok) captured.set(urlKey,res.clone());
          let body=await res.text();
          // Advance the server timestamp on a replay too. The first-round
          // UI deliberately ignores changes to the device's wall clock.
          if(pub&&publicAge&&res.ok){
            const response=JSON.parse(body);
            if(Number.isSafeInteger(response.ts))response.ts+=publicAge;
            body=JSON.stringify(response);
          }
          if(pub && path==='/api/config' && res.ok){
            const {network,contracts}=JSON.parse(body).data;
            firstMarker='a9.first.seen.'+network+'.'+contracts.roundController;
          }
          if(path==='/api/presale/boxes' && read) shelfReads++;
          if(path==='/api/presale/boxes/open' && !read) openRequests++;
          if(path==='/api/auth/session') sessions++;
          if(path.startsWith('/api/user/')) balances++;
          const single=path.startsWith('/api/presale/delivery/');
          if(req.method()==='GET' && (single || path.startsWith('/api/presale/orders/'))){
            if(single) singles++; else reads++;
            // Simulate delayed delivery only at the intercepted browser boundary.
            if(phase && res.ok){
              const result=JSON.parse(body);
              for(const item of single?[result.data]:result.data){
                item.status=phase;
                item.inboundTxHash='1a'.repeat(32);
                item.payoutTxHash=phase==='PAYOUT_SENT'?'2b'.repeat(32):null;
                item.cardDeliveryStatus='PENDING';
              }
              body=JSON.stringify(result);
            }
          }
          if(!res.ok) t.diagnostic(path+' '+res.status);
          if((path==='/api/presale/intent' || (directSuite && path==='/api/presale/direct-intent')) && req.method()==='POST' && (!directSuite || res.ok)) order=JSON.parse(body).data;
          return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body});
        }
        const file=path==='/'?'index.html':path.slice(1);
        if (file==='wallet.js') return route.fulfill({contentType:'text/javascript',body:
          'export function walletProvider(){let account;return {connect:async p=>{const r=await window.issueProof(p??null);account=r.account;return r},current:()=>account,send:window.submitTest,disconnect:async()=>{account=null}}}'});
        try {await route.fulfill({contentType:mime[file.split('.').at(-1)]||'application/octet-stream',body:await built(file)});}
        catch {await route.abort().catch(()=>{});}
      });
      await page.goto(origin+'/?pay=1'+(web?'':'&theme=light&lang=en')+'#/market');
      const chest=page.locator(blind?'[data-chest="chest_v3_bronze"]':'[data-chest="chest_bronze"]');
      const account=page.locator('[data-wallet]');
      try {
        await page.locator('#app [data-action=refresh]').waitFor();
        // Keep the browser and isolated Worker's signature clocks aligned during checkout.
        await chest.waitFor();
        assert.deepEqual(startup.sort(),['GET /api/config','GET /api/config','GET /api/rounds','GET /api/rounds']);
        assert.equal(await page.locator('[data-chest]').count(),blind?4:6);
        await account.press('Enter');
        await account.filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
        if (web) {
          const cookie = (await page.context().cookies('https://api.a9.lat')).find(c=>c.name==='__Host-a9_session');
          assert.ok(cookie?.secure && cookie.httpOnly && cookie.sameSite==='Lax' && cookie.path==='/' &&
            cookie.domain==='api.a9.lat' && Math.abs(cookie.expires-Date.now()/1000-7*86400)<60);
          assert.equal(await page.evaluate(()=>document.cookie.includes('__Host-a9_session')),false);
          await page.reload();
          await account.filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();
          await chest.waitFor();
          assert.equal(proofs,1);
          assert.equal(reconnects,0);
          assert.equal(submissions,0);
        }
        await snap('catalog');
        await chest.click();
        if (blind) {
          assert.equal(await page.locator('#modal .blind-odds tbody tr').count(),5);
          if (web) {
            await page.locator('.box-pick').getByRole('button',{name:String(quantity),exact:true}).click();
            assert.equal(await page.locator('.box-pick output').innerText(),String(quantity));
          }
          const modal=page.locator('#modal');
          await modal.locator('#bo-tab-odds').click();
          await snap('odds');
          await modal.locator('.bo-back').click();
          if (web) assert.equal(await modal.locator('.box-pick output').innerText(),String(quantity));
          else assert.equal(await modal.locator('.box-pick').count(),0,'Read-only Mini has no order controls');
        }
        if(web && directSuite){
          const reconnect = page.getByRole('button',{name:'连接钱包，继续购买 · '+(blind?'19.96':'1.05')+' GRAM',exact:true});
          assert.equal(await reconnect.count(),1);
          assert.equal(await page.getByRole('button',{name:/立即购买/}).count(),0);
          assert.match(await page.locator('.direct-detail .m-final').innerText(),/已登录。连接钱包后仍须本人确认付款/);
          assert.equal(proofs,1);
          assert.equal(submissions,0);
          await reconnect.click();
          await page.locator('.instant-panel[data-state=checking]').waitFor();
          assert.match(await page.locator('.instant-panel').innerText(),/请勿重复付款/);
          await page.getByRole('button',{name:'正在核对原订单'}).waitFor();
          const attempt=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('a9.direct.v1') || 'null'));
          assert.equal(attempt?.phase,'sending','wallet return must not discard an unconfirmed attempt');
          assert.match(attempt?.key || '',/^a9-direct-[a-f0-9]{32}$/);
          await page.keyboard.press('Escape');
          assert.equal(submissions,1);
          assert.equal(reconnects,0,'direct path reauthenticates after a disconnected bridge');
          assert.equal(proofs,2,'direct reconnect uses a fresh proof');
          await page.reload();
          await page.locator('.instant-panel[data-state="checking"]').waitFor({timeout:10000});
          assert.equal((await page.evaluate(()=>JSON.parse(sessionStorage.getItem('a9.direct.v1') || 'null')))?.phase,'sending');
          assert.equal(submissions,1,'reload must not resubmit');
          const retryPosts=[]; page.on('request',req=>{if(req.method()==='POST' && new URL(req.url()).pathname.startsWith('/api/')) retryPosts.push(new URL(req.url()).pathname);});
          await page.locator('dialog[open] [data-direct-progress]:enabled').waitFor();
          assert.equal(await page.locator('dialog[open] [data-direct="1"]').isDisabled(),true);
          await page.locator('dialog[open] [data-direct-progress]').click();
          await page.locator('dialog[open]').waitFor({state:'detached'});
          await page.locator('.instant-panel[data-state="checking"]').waitFor();
          assert.deepEqual(retryPosts,[],'retry must not create or review an order');
          assert.equal(submissions,1,'retry after reload must not resubmit');
          assert.equal(JSON.parse(await page.evaluate(()=>sessionStorage.getItem('a9.direct.v1'))).key,attempt.key,'retry must keep the original intent');
          await page.keyboard.press('Escape');
          await api.settle(order);
          await page.locator(blind?'.instant-panel[data-state="stored"]':'.instant-panel[data-state="done"]').waitFor({timeout:15000});
          assert.equal(await page.evaluate(()=>sessionStorage.getItem('a9.direct.v1')),null,'settled attempt should clear only after delivery');
          if (blind) {
            await snap('stored');
            await page.locator('.instant-panel .box-actions .btn:not(.primary)').click();
            await page.locator('.box-shelf .box-batch').waitFor();
            assert.equal(new URL(page.url()).hash,'#/rewards?view=boxes');
          } else await page.locator('.instant-panel .moment-close').click();
          captured.clear();
        } else if(web){
          await page.getByRole('button',{name:'创建订单'}).click();
          const review=page.locator('.tx-dialog');
          await review.waitFor();
          assert.ok((await review.innerText()).includes(blind?'2.05 GRAM':'1.05 GRAM'));
          const summary=await review.innerText();
          assert.match(summary,/核对金额和收款方。已付或不确定时请勿再付/);
          if (blind) {
            assert.doesNotMatch(summary,/冲关所需 A9/);
            assert.equal(summary.split('收款确认后存入金库').length,2);
            assert.match(summary,/发货费只收一次/);
            assert.doesNotMatch(summary,/自动开盒|每笔一盒/);
          } else assert.match(summary,/冲关所需 A9/);
          assert.doesNotMatch(await review.innerText(),/重复付|重复支付/);
          await snap('review');
          await review.getByRole('button',{name:'复核并打开钱包'}).click();
          await page.locator('.instant-panel[data-state=checking]').waitFor();
          assert.match(await page.locator('.instant-panel').innerText(),/请勿重复付款/);
          await page.locator('.instant-panel .moment-close').click();
          assert.equal(submissions,1);
          assert.equal(reconnects,1);
          assert.equal(proofs,1);
          await api.settle(order);
          captured.clear();
        } else {
          await page.getByText('Ordering unavailable. Do not send funds.').waitFor();
          await page.keyboard.press('Escape');
        }
        if (!blind || !web || !directSuite) await page.locator('header a[href="#/rewards"]').click();
        if (blind) {
          assert.equal(order.quantity,quantity);
          assert.equal(order.deliveryFeeNano,'60000000');
          await page.locator('.vault-tabs [data-view=boxes]').click();
          const finishReveal=async()=>{
            await page.locator('[data-a9-film] [data-all]').click();
            await page.locator('[data-a9-film] [data-cue]').click();
          };
          const shelf=page.locator('.box-shelf');
          const rows=shelf.locator('.box-record');
          if (web) {
            await shelf.locator('.box-batch').waitFor();
            assert.equal(await shelf.locator('.box-slot').count(),quantity);
            assert.equal(await rows.count(),0);
            await snap('sealed');
            const beforeOpen=shelfReads;
            await shelf.locator('.box-slot').last().click();
            await shelf.locator('.box-actions .primary').click();
            await finishReveal();
            await page.locator('.box-dialog .box-winnings').waitFor();
            assert.match(await page.locator('.box-dialog').innerText(),/钱包到账核对中/);
            assert.match(await page.locator('.realm-receipt .realm-amount').innerText(),/^应收 /);
            await api.deliverBoxes();
            for(let remaining=quantity-1;remaining>0;remaining--){
              await page.waitForFunction(n=>document.querySelectorAll('.box-shelf .box-slot').length===n,remaining);
              assert.equal(await shelf.locator('.box-batch .box-actions button').count(),1);
              assert.equal(await page.locator('.realm-left b').innerText(),String(remaining));
              await page.locator('.realm-next').click();
              await finishReveal();
              await page.locator('.box-dialog .box-winnings').waitFor();
              assert.equal(await page.locator('.realm-receipt h2').innerText(),'奖励核对中');
              assert.ok((await page.locator('.realm-receipt').getAttribute('aria-label')).endsWith('第 '+(quantity-remaining)+' 个'));
              await api.deliverBoxes();
            }
            assert.equal(await page.locator('.realm-next').count(),0);
            assert.equal(openRequests,quantity);
            assert.equal(shelfReads,beforeOpen,'no full shelf reads between consecutive verified serials');
            await page.locator('.realm-done').click();
            await page.locator('.refresh-vault').click();
          }
          await rows.first().waitFor();
          await rows.last().getByText(web?'A9 已到账 · 冲关卡已入库':'A9 received · Cards in Vault').waitFor();
          assert.equal(await rows.count(),quantity);
          assert.equal(await shelf.locator('.box-slot').count(),0);
          await rows.first().locator('.box-replay').click();
          await finishReveal();
          await page.locator('.box-dialog .box-winnings').waitFor();
          assert.equal(await page.locator('.realm-next').count(),0);
          await page.evaluate(()=>{
            window.exportEvents=[];
            Object.defineProperties(navigator,{
              canShare:{value:({files})=>files.length===1 && files[0].type==='video/mp4'},
              share:{value:async({files})=>exportEvents.push(['file',files[0].name,files[0].size])},
            });
            window.Telegram={WebApp:{
              isVersionAtLeast:()=>true,
              downloadFile:(params,done)=>{exportEvents.push(['save',params.url]);done(false);},
              shareToStory:url=>exportEvents.push(['story',url])
            }};
          });
          await page.locator('.realm-video').click();
          const cut=await page.locator('.realm-export video').evaluate(v=>v.src);
          assert.ok(cut.startsWith(origin+'/realm-clips/v10-pulse-') && cut.endsWith('.mp4'));
          assert.ok(!cut.includes(order.orderId) && !cut.includes('?'));
          assert.deepEqual(await page.evaluate(()=>exportEvents),[]);
          await page.locator('.realm-share:enabled').click();
          await page.locator('.realm-save').click();
          await page.locator('.realm-story').click();
          const [file,download,story]=await page.evaluate(()=>exportEvents);
          assert.deepEqual(file,['file','A9-'+cut.split('/').pop(),(await built(new URL(cut).pathname.slice(1))).length]);
          assert.deepEqual(download,['save',cut+'?download=1']);
          assert.deepEqual(story,['story',cut]);
          await page.locator('.realm-export .circle').click();
          await page.locator('.realm-receipt .primary').click();
          assert.equal(submissions,1);
          await snap('received');
          await assertNoPrivateStorage();
          await verifyLogout();
          assert.equal(await rows.count(),0);
          await page.close();
          continue;
        }
        const compact=page.locator('#chest-orders .order-compact details.refs');
        const summary=compact.locator('summary');
        await summary.locator('.order-outcome b').filter({hasText:web?'已到账':'Received'}).waitFor();
        await summary.click();
        await page.getByText(web?'已收到 A9 和冲关卡':'Received · Cards issued').waitFor();
        await page.locator('[title="1,000.000000001 A9"]').filter({hasText:'≈1,000 A9'}).first().waitFor();
        await snap('vault');
        const visible=hidden=>page.evaluate(value=>{
          Object.defineProperty(document,'hidden',{configurable:true,value});
          document.dispatchEvent(new Event('visibilitychange'));
        },hidden);
        const orders=page.locator('#chest-orders');
        const stage=n=>orders.locator('li:nth-child('+n+')[aria-current=step]').waitFor();
        await stage(3);
        // A historical receipt from the isolated Worker must remain shareable
        // even though its one-time delivery celebration is no longer visible.
        await orders.locator('.order-share .share-action').waitFor();
        await orders.locator('.order-share .make-poster').waitFor();
        // Replay both snapshots at a time the browser accepted them together.
        // The config can precede the round snapshot by more than the allowed clock skew.
        // Seed one authenticated completed snapshot before simulating a minute
        // of reads. Replay only that private response for this wallet.
        const orderUrl='https://api.a9.lat/api/presale/delivery/'+order.orderId;
        const historyUrl=[...captured.keys()].find(key=>key.includes('/presale/orders/'));
        const history=captured.get(historyUrl);
        const snapshot=await history.clone().json();
        captured.set(orderUrl,new Response(JSON.stringify({...snapshot,data:snapshot.data[0]}),{headers:history.headers}));
        const verifiedAt=await page.evaluate(()=>Date.now());
        phase='PAYMENT_CONFIRMED';
        await visible(true);
        const before=[reads,balances,sessions];
        await page.clock.fastForward(10000);
        assert.deepEqual([reads,balances,sessions],before);
        await visible(false);
        await stage(1);
        assert.equal(await orders.locator('.order-share').count(),0);
        // The previous balance stays visible during a fresh read. Wait for that
        // request to complete before comparing the intercepted read counts.
        await page.locator('.member-wallet:not(.syncing) .member-amount').waitFor();
        assert.ok(reads>before[0] && balances>before[1] && sessions>before[2]);
        const initial=reads;
        phase='PAYOUT_PENDING';
        const priorSingles=singles;
        await orders.getByRole('button',{name:web?'查看原单交付进度':'Track delivery',exact:true}).click();
        await stage(2);
        await page.locator('.instant-panel .instant-fold').click();
        assert.equal(singles,priorSingles+1);
        assert.equal(reads,initial);
        phase='PAYOUT_SENT';
        await page.clock.fastForward(9100);
        const payment=orders.locator('a[href$="'+('1a'.repeat(32))+'"]');
        await payment.waitFor({state:'attached'});
        const refs=orders.locator('details').filter({has:page.locator('a[href$="'+('2b'.repeat(32))+'"]')});
        await refs.evaluate(el=>el.scrollIntoView({block:'center'}));
        await refs.locator('summary').click();
        await orders.locator('a[href$="'+('2b'.repeat(32))+'"]').waitFor();
        assert.equal(await payment.getAttribute('rel'),'noopener noreferrer');
        await page.evaluate(()=>{
          let copied;
          Object.defineProperty(navigator,'clipboard',{value:{
            writeText:async value=>{copied=value;},readText:async()=>copied,
          }});
        });
        await orders.locator('[data-copy-ref="'+('1a'.repeat(32))+'"]').click();
        assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'1a'.repeat(32));
        await page.clock.fastForward(1600);
        await orders.evaluate(el=>el.scrollIntoView({block:'center'}));
        await page.screenshot({path:join(evidence,surface+'-delivery.png'),animations:'disabled',
          style:'#chest-orders h2:after{content:"隔离模拟订单";font-size:12px;color:var(--muted);margin-left:auto}'});
        await visible(true);
        const paused=reads;
        await page.clock.fastForward(10000);
        publicAge=61000;
        assert.equal(reads,paused);
        await visible(false);
        // Both snapshots show step 2. Wait for the previously expanded receipt
        // to be replaced before advancing the simulated delivery clock.
        await orders.locator('details[open]').waitFor({state:'detached'});
        await stage(2);
        assert.equal(reads,paused+1);
        phase=null;
        await page.clock.fastForward(9100);
        await summary.waitFor();
        const delivery=page.locator('.instant-panel[data-state=done]');
        await delivery.waitFor();
        assert.match(await delivery.innerText(),/1,500/);
        assert.deepEqual(await delivery.locator('.realm-card .realm-tier').allTextContents(),['T2']);
        assert.deepEqual(await delivery.locator('.realm-card .realm-count').allTextContents(),['× 3']);
        assert.equal(await delivery.locator('.moment-art').count(),0);
        await delivery.locator('.moment-close').click();
        if (!await compact.evaluate(el=>el.open)) await summary.click();
        await stage(3);
        const completed=reads;
        // The config and round snapshots have both passed their expiry.
        // No catalog sharing until public data passes verification again.
        assert.equal(await orders.locator('.order-share button').count(),0);
        publicAge=0;
        await page.clock.setFixedTime(new Date(verifiedAt));
        await page.evaluate(()=>dispatchEvent(new Event('online')));
        await orders.locator('.order-share .make-poster').waitFor();
        await page.clock.fastForward(10000);
        assert.equal(reads,completed);
        phase=undefined;
        captured.clear();
        await assertNoPrivateStorage();
        await verifyLogout();
        const loggedOut=[reads,balances,sessions];
        await visible(true);
        await visible(false);
        await page.clock.fastForward(10000);
        assert.deepEqual([reads,balances,sessions],loggedOut);
      }catch(e){
        t.diagnostic(String(errors));
        t.diagnostic((await page.locator('body').innerText()).slice(-800));throw e;
      }
      await page.close();
    }
    assert.equal(submissions,1);
    assert.deepEqual(errors,[]);
    await writeFile(join(evidence,'transactions.json'),JSON.stringify(manifest,null,2)+'\n');
  });

  if (blind) return; // Shared provider checks run once for each existing checkout suite.

  // Exercise the real bundled wallet picker. Intercept every request and wallet
  // link locally. Do not log a link, complete a connection or submit a transaction.
  test('Tonkeeper · original app return, Safari guidance and Telegram launch privacy',async t=>{
    const parent=await mkdtemp(join(tmpdir(),'a9-return-'));
    const temp=join(parent,'clients');
    const browser=await chromium.launch({args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    t.after(async()=>{await browser.close();await rm(parent,{recursive:true,force:true});});
    await transactions({surface:'both',out:temp});
    if (directSuite) await transactions({surface:'web',direct:true,out:join(temp,'direct')});
    const iphone='Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 ';
    const safari=iphone+'Version/18.2 Mobile/15E148 Safari/604.1';
    const chrome='Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36';
    for(const [surface,userAgent,platform,expected,direct=false] of [
      ['web',safari,'','none',true],['web',iphone+'CriOS/131.0 Mobile/15E148 Safari/604.1','','googlechrome://',true],
      ['web',safari,'','none'],['web',iphone+'CriOS/131.0 Mobile/15E148 Safari/604.1','','googlechrome://'],
      ['web',chrome,'','googlechrome://'],['mini',iphone+'Mobile/15E148','ios','tg://resolve'],
      ['mini',chrome,'android','tg://resolve'],['mini',chrome,'','tg://resolve'],
      ['mini',safari,'weba','none'],['mini',safari,'web','none'],
    ]){
      const origin=surface==='web'?'https://a9.lat':'https://app.a9.lat';
      if (direct && !directSuite) continue;
      const build=direct?'direct':surface;
      const page=await browser.newPage({offline:directSuite,userAgent,isMobile:true,hasTouch:true,viewport:{width:390,height:844},serviceWorkers:'block'});
      page.setDefaultTimeout(6000);
      const csp=JSON.parse((await readFile(join(temp,build,'_worker.js'),'utf8')).match(/^const CSP = (".*");$/m)[1]);
      assert.ok(csp.includes("font-src 'self';") && !csp.includes("script-src 'self' 'unsafe-inline'"));
      await page.addInitScript(()=>{
        window.violations=0;
        addEventListener('securitypolicyviolation',()=>window.violations++);
      });
      let release;
      const stalled=new Promise(resolve=>{release=resolve;});
      await page.route('**/*',async route=>{
        const req=route.request(),{origin:site,pathname:path}=new URL(req.url());
        if(site==='https://tonkeeper.com' && path==='/icon.png')
          return route.fulfill({contentType:'image/png',body:await readFile(new URL('./pwa/512.png',import.meta.url))});
        if(path.endsWith('/wallets-v2.json')) return route.fulfill({headers:{'access-control-allow-origin':'*'},json:[{
          app_name:'tonkeeper',name:'Keeper',image:'https://tonkeeper.com/icon.png',about_url:'https://tonkeeper.com',
          universal_url:'https://app.tonkeeper.com/ton-connect',bridge:[{type:'sse',url:'https://bridge.tonapi.io/bridge'}],
          platforms:['android','ios','chrome','macos'],features:[{name:'SendTransaction',maxMessages:4}],
        }]});
        if(site==='https://api.a9.lat' && path==='/api/auth/session') return route.fulfill({
          headers:{'access-control-allow-origin':origin,'access-control-allow-credentials':'true'},
          json:{ok:true,data:{authenticated:false}}});
        if(site==='https://api.a9.lat' && path==='/api/auth/ton-proof/payload'){
          const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true',
            'access-control-allow-methods':'POST,OPTIONS','access-control-allow-headers':'content-type'};
          if(req.method()==='OPTIONS') return route.fulfill({status:204,headers});
          await stalled;
          return route.fulfill({headers,json:{ok:true,data:{payload:'offline_challenge_sentinel',attemptToken:req.postDataJSON().attempt,
            expiresAt:Math.floor(Date.now()/1000)+60}}});
        }
        if(site!==origin || req.method()!=='GET') return route.abort();
        const file=path==='/'?'index.html':path.slice(1);
        try {await route.fulfill({contentType:mime[file.split('.').at(-1)],body:await readFile(join(temp,build,file)),
          headers:path==='/'?{'content-security-policy':csp}:{}});}
        catch {await route.abort();}
      });
      await page.addInitScript(expected=>{
        const legacy='ton-connect-session_storage_launchParams';
        sessionStorage.setItem(legacy,JSON.stringify({tgWebAppPlatform:'ios',tgWebAppData:'canaryOld'}));
        sessionStorage.setItem('unrelated','keep');
        const unsafe=value=>/canary|tgWebApp(Data|StartParam)|startapp=/i.test(value);
        const set=Storage.prototype.setItem;
        window.leaked=false;
        Storage.prototype.setItem=function(key,value){
          if(unsafe(key)||unsafe(value)||String(value).includes('offline_challenge_sentinel')) window.leaked=true;
          return set.call(this,key,value);
        };
        // Collect booleans only. Never forward an SDK log, wallet URL or proof to the test process.
        window.sensitiveLog=false;
        for (const name of ['debug','log','warn','info','error']) {
          console[name]=(...args)=>{
            for (const arg of args) {
              try {
                if (/offline_challenge_sentinel|canary(Query|Old|Start|Hash)/.test(JSON.stringify(arg))) window.sensitiveLog=true;
              } catch { /* unrelated cyclic SDK objects */ }
            }
          };
        }
        window.open=url=>{
          const u=new URL(url);
          window.safeLink=!unsafe(url) && u.hostname==='app.tonkeeper.com' && !u.hash &&
            u.searchParams.getAll('ret').length===1 && u.searchParams.get('ret')===expected &&
            u.searchParams.get('r')?.includes('ton_proof') && u.searchParams.get('r')?.includes('offline_challenge_sentinel') &&
            !sessionStorage.getItem(legacy) &&
            sessionStorage.getItem('unrelated')==='keep';
          return null;
        };
      },expected);
      await page.goto(origin+'/?startapp=canaryQuery#/rewards'+(platform?
        '?tgWebAppPlatform='+platform+'&tgWebAppVersion=8.0&tgWebAppData=canaryHash&tgWebAppStartParam=canaryStart':''));
      await page.locator('[data-wallet]').click();
      // No proof response yet. The real picker must already be interactive.
      try {
        await page.locator('[data-tc-modal]').first().waitFor();
        assert.doesNotMatch(await page.locator('.tx-status').innerText(),/核对中|重复付款|Checking|pay twice/i);
      } finally { release(); }
      const keeper=page.getByText('Keeper',{exact:true}).first();
      await keeper.waitFor();
      assert.equal(await page.locator('.tx-status').filter({hasText:'iPhone Safari'}).isVisible(),surface==='web'&&userAgent===safari);
      if (surface==='web' && userAgent===safari) {
        await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}}));
        await page.locator('.safari-return .url-copy').click();
        assert.equal(await page.evaluate(()=>window.copied),origin+'/#/rewards');
      }
      await keeper.click();
      await page.waitForFunction(()=>window.safeLink!==undefined);
      assert.equal(await page.evaluate(()=>window.violations),0);
      assert.ok(await page.evaluate(()=>window.safeLink&&!window.leaked),surface+' '+(platform||'browser')+' '+expected);
      if (direct) assert.equal(await page.evaluate(()=>window.sensitiveLog),false,'direct Web must not log proof challenges or launch data');
      await page.close();
    }
  });

  test('Web and Mini serve Greenpaper, independent legal documents and all TonConnect targets with HTTP 200',async t=>{
    const dir=await mkdtemp(join(tmpdir(),'a9-links-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const hosts=new Map();
    const check=async url=>{
      const {origin,pathname}=new URL(url);
      const {worker,root}=hosts.get(origin);
      const response=await worker.fetch(new Request(url),{ASSETS:{fetch:async request=>{
        const path=new URL(request.url).pathname;
        const file=path.endsWith('/')?path+'index.html':path;
        const data=await readFile(join(root,file));
        assert.ok(data.byteLength>0);
        return new Response(data,{headers:{'content-type':mime[file.split('.').pop()]}});
      }}});
      assert.equal(response.status,200,origin+pathname);
      assert.equal(response.headers.get('content-type').split(';')[0],pathname.endsWith('.png')?'image/png':
        pathname.endsWith('.json')?'application/json':'text/html');
      return response;
    };
    for(const surface of ['web','mini']){
      const root=join(dir,surface);
      await transactions({out:root,surface});
      const code=await readFile(join(root,'_worker.js'));
      const {default:worker}=await import('data:text/javascript;base64,'+code.toString('base64'));
      hosts.set(surface==='web'?'https://a9.lat':'https://app.a9.lat',{worker,root});
    }
    for(const origin of hosts.keys()){
      const manifest=await (await check(origin+'/tonconnect-manifest.json')).json();
      assert.equal(manifest.url,origin);
      assert.equal(manifest.termsOfUseUrl,origin+'/terms.html');
      assert.equal(manifest.privacyPolicyUrl,origin+'/privacy.html');
      for(const url of [origin+'/greenpaper/',manifest.url,manifest.termsOfUseUrl,manifest.privacyPolicyUrl,manifest.iconUrl])
        await check(url);
    }
  });
}
