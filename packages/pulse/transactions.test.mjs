import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {isolatedCheckout} from '../../backend/tests/helpers/checkout-worker.mjs';
import {transactions} from './transactions.mjs';
const {chromium}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const evidence=resolve('output/playwright');
const mime={js:'text/javascript',css:'text/css',png:'image/png',svg:'image/svg+xml',avif:'image/avif',webp:'image/webp',
  html:'text/html',json:'application/json',woff2:'font/woff2',webmanifest:'application/manifest+json'};

test('separate candidate · browser sessions, single wallet review, delayed credit shared across surfaces',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'a9-ui-'));
  const browser=await chromium.launch();
  t.after(async()=>{await browser.close();await rm(dir,{recursive:true,force:true});});
  const api=await isolatedCheckout(t);
  await mkdir(evidence,{recursive:true});
  const manifest={commit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    version:browser.version(),transport:'Playwright intercepted HTTPS → local Worker + isolated SQLite, synthetic wallet and node',files:{}};
  const errors=[];
  let submissions=0,order;
  for(const surface of ['web','mini']){
    const web=surface==='web';
    const out=join(dir,surface);
    await transactions({out,surface});
    const origin=web?'https://a9.lat':'https://app.a9.lat';
    const page=await browser.newPage({viewport:web?{width:1360,height:960}:{width:390,height:844},hasTouch:!web,
      reducedMotion:'reduce',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const built=async file=>readFile(join(out,file));
    for(const file of ['live.js','wallet.js','_worker.js','index.html']) manifest.files[surface+'/'+file]=hash(await built(file));
    const worker=String(await built('_worker.js'));
    assert.match(worker,/frame-ancestors/);
    assert.ok(worker.includes('"/wallet.js"'));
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
    await page.exposeFunction('issueProof',api.connect(origin));
    await page.exposeFunction('submitTest',tx=>{
      assert.equal(web,true);assert.equal(tx.from,api.wallet);assert.equal(tx.network,'-239');
      assert.equal(tx.messages[0].amount,'1050000000');assert.equal(++submissions,1);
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
        if(pub) assert.ok(['/api/rounds','/api/config'].includes(path));
        if(!web && headers.cookie) errors.push('Unexpected cookie');
        if(web && headers.authorization) errors.push('Unexpected token');
        const res=await api.http('https://api.a9.lat'+path+url.search,{method:req.method(),headers,body:req.postData()??undefined});
        const body=await res.text();
        if(!res.ok) t.diagnostic(path+' '+res.status+' '+body.slice(0,160));
        if(path==='/api/presale/intent' && req.method()==='POST') order=JSON.parse(body).data;
        return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body});
      }
      const file=path==='/'?'index.html':path.slice(1);
      if (file==='wallet.js') return route.fulfill({contentType:'text/javascript',body:
        'export function walletProvider(){let account;return {connect:async p=>{const r=await window.issueProof(p);account=r.account;return r},current:()=>account,send:window.submitTest,disconnect:async()=>{account=null}}}'});
      try {await route.fulfill({contentType:mime[file.split('.').at(-1)]||'application/octet-stream',body:await built(file)});}
      catch {await route.abort().catch(()=>{});}
    });
    await page.goto(origin+'/?pay=1'+(web?'':'&theme=light&lang=en')+'#/market');
    const chest=page.locator('[data-chest="chest_bronze"]');
    const account=page.locator('[data-wallet]');
    try {
      await chest.waitFor();
      assert.equal(await page.locator('[data-chest]').count(),6);
      await account.press('Enter');
      await account.filter({hasText:'0:'}).waitFor();
      await snap('catalog');
      await chest.click();
      if(web){
        await page.getByRole('button',{name:'创建订单'}).click();
        const review=page.locator('.tx-dialog');
        await review.waitFor();
        assert.ok((await review.innerText()).includes('1.05 GRAM'));
        await snap('review');
        await review.getByRole('button',{name:'复核并打开钱包'}).click();
        await page.locator('.tx-status').filter({hasText:'请勿重复支付'}).waitFor();
        assert.equal(submissions,1);
        await api.settle(order);
      } else {
        await page.getByText('Ordering unavailable. Do not send funds.').waitFor();
        await page.keyboard.press('Escape');
      }
      await page.locator('header a[href="#/rewards"]').click();
      await page.getByText(web?'已实收并发卡':'Received · Cards issued').waitFor();
      await page.getByText('1,000.000000001 A9').waitFor();
      await snap('vault');
      assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
      await page.getByRole('button',{name:web?'断开连接':'Disconnect'}).click();
      await page.locator('.tx-private').getByText(web?'连接钱包':'Connect wallet').waitFor();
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
