import {fileURLToPath} from "node:url";
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {walletReturn, manualSafariReturn} from './return-policy.js';
import {about,explorer,reference} from './verification.js';
import {catalogSummary} from './panels.js';
import {deliveryStep} from './checkout.js';
import {formatTonAddress} from '../../../backend/src/vendor/ton-address.js';

const zh = s=>s, en = (_,s)=>s;
const web = 'https://a9.lat', mini = 'https://app.a9.lat';
const bot = 'https://t.me/A9_TonBot';
const hash = 'a1'.repeat(32), raw = '0:'+hash;
const actions = (surface,origin,hash)=>walletReturn(surface,{origin,hash});

test('Web resumes the original tab without passing any route or launch parameters',()=>{
  for (const route of ['#/market','#/rewards','#/round','#/market/history','#/team',
    '#//other.invalid','#/market#x','#/market%3Fxxx','#tgWebAppData=x','#/round/../../','']) {
    assert.deepEqual(actions('web',web,route+'?ref=external'),{returnStrategy:'back'});
  }
});
test('Mini returns to Telegram, and mismatched origins or previews never emit a return URL',()=>{
  for (const platform of ['ios','android','macos','tdesktop','web','weba']) {
    assert.deepEqual(walletReturn('mini',{origin:mini,hash:'#/market?redirect=other'},platform),{returnStrategy:'back',twaReturnUrl:bot});
  }
  assert.deepEqual(walletReturn('mini',{origin:mini},'unknown'),{returnStrategy:'tg://resolve',twaReturnUrl:bot});
  for (const [surface,origin] of [['mini',web],['web',mini],['unknown',web],['web',web+'.invalid'],
    ['mini',mini+':8080'],['mini','http://app.a9.lat'],['web','http://127.0.0.1:14422'],['mini','http://127.0.0.1:14423']]) {
    assert.deepEqual(actions(surface,origin,'#/market'),{returnStrategy:'none'});
  }
});

test('only iPhone Safari on Web needs the manual return hint',()=>{
  const mobile = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 ';
  const safari = mobile+'Version/18.2 Mobile/15E148 Safari/604.1';
  assert.equal(manualSafariReturn('web',safari),true);
  assert.equal(manualSafariReturn('mini',safari),false);
  for (const ua of [mobile+'Mobile/15E148',safari.replaceAll('iPhone','Android'),
    ...['CriOS','FxiOS','EdgiOS','OPiOS','Telegram'].map(name=>safari.replace('Version/',name+'/1 Version/'))]) {
    assert.equal(manualSafariReturn('web',ua),false);
  }
});

for (const [surface,origin] of [['web',web],['mini',mini]]) test(surface+' · connect and send use back across route changes',async()=>{
  const {build} = createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/esbuild');
  const compiled = await build({entryPoints:[fileURLToPath(new URL('./wallet.js',import.meta.url))],format:'cjs',bundle:true,
    external:['@tonconnect/ui'],write:false});
  const location = {origin,hash:'#/round'};
  const calls = [];
  class TonConnectUI {
    constructor(opts) { assert.equal(opts.restoreConnection,false); calls.push(opts.actionsConfiguration); }
    setConnectRequestParameters() {}
    onStatusChange() {}
    connectWallet() { calls.push(this.uiOptions.actionsConfiguration); }
    sendTransaction(_,opts) { calls.push(opts); }
  }
  const module = {};
  runInNewContext(compiled.outputFiles[0].text,{module,location,require(name){
    assert.equal(name,'@tonconnect/ui');
    return {TonConnect:class {},TonConnectUI,getTmaPlatform:()=>'ios'};
  }});
  for (const args of [[surface], []]) {
    calls.length = 0;
    location.hash = '#/round';
    const provider = module.exports.walletProvider(()=>{},...args);
    location.hash = '#/rewards';
    await provider.connect('challenge');
    location.hash = '#/market';
    await provider.send({});
    assert.deepEqual(JSON.parse(JSON.stringify(calls)),['#/round','#/rewards','#/market'].map(route=>actions(surface,origin,route)));
  }
  calls.length = 0;
  module.exports.walletProvider(()=>{},surface === 'mini' ? 'web' : 'mini');
  location.origin += '.invalid';
  module.exports.walletProvider(()=>{});
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{returnStrategy:'none'},{returnStrategy:'none'}]);
});

test('Tonviewer accepts mainnet workchain 0 and exact tx hashes only, never order IDs',()=>{
  const friendly = formatTonAddress(raw);
  for (const a of [raw,friendly,formatTonAddress(raw,{bounceable:true})]) assert.equal(explorer('address',a),'https://tonviewer.com/'+a);
  for (const bad of [formatTonAddress(raw,{testnet:true}),friendly.slice(0,-1)+'?',friendly.slice(0,-2)+'XX',
    '-1:'+hash,'0:'+'0'.repeat(64),' '+raw,raw+'/more',null]) assert.equal(explorer('address',bad),'');
  assert.equal(explorer('tx',hash),'https://tonviewer.com/transaction/'+hash);
  for (const bad of [hash+'0',hash.slice(1),'g'.repeat(64),hash+'\n',raw,hash+'?x=123','<svg>']) assert.equal(explorer('tx',bad),'');
  assert.equal(explorer('order',hash),'');
  const row = reference(zh,'订单','order',hash);
  assert.match(row,/a1a1a1…a1a1a1/);
  assert.ok(row.includes('data-copy-ref="'+hash+'"'));
  assert.doesNotMatch(row,/href=/);
  assert.doesNotMatch(reference(zh,'订单','tx','"><img src=x>'),/<img|href=/);
});

test('public facts pin contracts and official channels, distinguish rules from balances and honor config timing',async()=>{
  const meta = JSON.parse(await readFile(new URL('../../protocol/a9.json',import.meta.url)));
  const html = about(zh);
  for (const url of ['https://t.me/a9lat','https://x.com/A9_Ton']) {
    assert.ok(JSON.stringify(meta).includes(url));
    assert.ok(html.includes('href="'+url+'"'));
  }
  for (const address of ['EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT','EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J']) {
    assert.ok(html.includes('href="https://tonviewer.com/'+address+'"'));
  }
  assert.equal(html.match(/target="_blank" rel="noopener noreferrer"/g).length,4);
  assert.match(html,/非实时余额[\s\S]+100 亿[\s\S]+70 亿[\s\S]+12 亿[\s\S]+锁仓 24 小时[\s\S]+冲价 12 小时[\s\S]+解锁 14 天[\s\S]+A9 已永久关闭增发/);
  assert.match(html,/A9 发行合约[\s\S]+冲关合约/);
  assert.match(about(en),/A9 token contract[\s\S]+Quest contract[\s\S]+No more A9 can be created/);
  assert.doesNotMatch(html+about(en),/主网|mainnet|JettonMaster|RoundController|v17\.\d/i);
  assert.match(about(en,{stakeDurationSeconds:3600,observationSeconds:7200,vestingSeconds:259200}),/Stake 1h.*Observation 2h.*Unlock 3d/);
  const mismatch = about(en,{contracts:{jettonMaster:'javascript:bad',adminRenounced:false}});
  assert.match(mismatch,/do not match.*before paying/);
  assert.doesNotMatch(mismatch,/javascript:|No more A9 can be created/);
});

test('catalog detail escapes both languages, names and attributes, with localized fallback',()=>{
  const sku = {skuId:'"><img>',tier:'"><svg>',zh:'<中文>',en:'<English>',baseA9Raw:1n,totalPayNano:2n,
    guaranteedCardsZh:'<中文赠卡>',guaranteedCardsEn:'<Cards & "gifts">'};
  for (const t of [zh,en]) assert.doesNotMatch(catalogSummary([sku],t),/<img>|<svg>|<中文|<English|<Cards/);
  assert.match(catalogSummary([sku],en),/&lt;English&gt;.*&lt;Cards &amp; &quot;gifts&quot;&gt;/);
  assert.match(catalogSummary([sku],zh),/&lt;中文赠卡&gt;/);
  assert.match(catalogSummary([{...sku,guaranteedCardsEn:null}],en),/Cards unverified/);
});

test('progress never claims receipt or card delivery before both receipts and DONE',()=>{
  for (const [status,step] of Object.entries({PENDING_PAYMENT:0,PAYMENT_CONFIRMED:1,PAYOUT_PENDING:2,PAYOUT_SENT:2,
    COMPLETED:0,REFUND_SENT:0,CANCELLED:0,PAYOUT_RETRY:0})) assert.equal(deliveryStep({status}),step);
  const done = {status:'COMPLETED',inboundTxHash:hash,payoutTxHash:'b2'.repeat(32),cardDeliveryStatus:'DONE'};
  assert.equal(deliveryStep(done),3);
  assert.equal(deliveryStep({...done,payoutTxHash:hash}),0);
  for (const key of Object.keys(done)) assert.equal(deliveryStep({...done,[key]:null}),0);
});
