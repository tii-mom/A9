import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

// Render the demo templates in memory. No navigation, wallet or network access.
globalThis.window=new EventTarget();
const modal=Object.assign(new EventTarget(),{
  style:{removeProperty(){}},getAnimations:()=>[],showModal(){},querySelector:()=>({focus(){}})
});
globalThis.document=Object.assign(new EventTarget(),{
  getElementById:()=>null,documentElement:{dataset:{surface:'mini'}},querySelector:()=>modal,head:{append(){}},createElement:()=>({})
});
globalThis.location={search:'',hash:'#/round'};
let phone=false;
globalThis.matchMedia=query=>({matches:phone && query==='(max-width:760px)',addEventListener(){}});
const {dashboard,openRoundInfo}=await import('./js/views.js');
const {state,fixture,now}=await import('./js/ui.js');
const {DEMO_CHEST_SKUS}=await import('./js/demo-market.js');
const {blindLabel}=await import('./js/blind-box.js');
const {market,marketAction,pageMarket,marketView}=await import('./js/market.js');
// The app bundles account.css as text. Layout checks run separately in a browser.
const styleHook=registerHooks({load(url,context,next){
  if(url.endsWith('/js/account.css'))return {format:'module',source:"export default ''",shortCircuit:true};
  return next(url,context);
}});
const {vault,openVaultInfo,team}=await import('./js/account.js');
styleHook.deregister();
const initial=structuredClone(state);
const plain=markup=>markup.replace(/<[^>]+>/g,'').replace(/\s+/g,' ').trim();

test.beforeEach(()=>{
  phone=false;
  modal.innerHTML='';
  Object.assign(state,structuredClone(initial));
  document.documentElement.dataset.surface='mini';
});

test('phone keeps the goal and losses in view and opens all six secondary entries in one sheet',()=>{
  phone=true;
  const home=dashboard();
  assert.match(plain(home),/A9 目标价\$0\.00597400.*12 小时内，至少 8 小时均价达标.*选择冲关卡.*锁仓后不退卡.*未通关扣 5%.*提前解押扣 15%.*本轮详情/);
  assert.equal(home.match(/data-action="round-info"/g).length,1);
  assert.doesNotMatch(home,/quest-facts|history-item|30 秒试玩|#\/team/);
  openRoundInfo();
  const body=modal.innerHTML;
  for(const attr of ['data-action="practice"','href="#/team"','data-action="rules"','data-key="trophy"','data-key="layers"','data-action="history"']){
    assert.equal(body.split(attr).length,2,attr);
  }
  assert.equal(body.match(/data-hour="/g).length,24);
  assert.match(plain(body),/本轮预算 3,249,486\.652977412 A9 本轮锁仓 386,200,000 A9 往期战报/);
  state.settings.language='en-US';
  openRoundInfo();
  assert.match(plain(modal.innerHTML),/Try 30s Rules Squad.*Round budget.*Staked.*Past rounds/);
});

test('vault keeps review and privacy controls on the page, card tiers and masked passes in details',()=>{
  phone=true;
  const home=vault();
  for(const k of ['privacy','precision','records','vesting','claim','vault-info'])assert.ok(home.includes('data-action="'+k+'"'),k);
  assert.doesNotMatch(home,/class="collection"|vault-passes/);
  openVaultInfo();
  assert.equal(modal.innerHTML.match(/data-action="card"/g).length,5);
  assert.match(modal.innerHTML,/#\/market\?tab=fusion/);
  assert.match(plain(modal.innerHTML),/3,000 A9/);
  state.masked=true;
  openVaultInfo();
  assert.doesNotMatch(plain(modal.innerHTML),/3,000 A9/);
  assert.match(plain(modal.innerHTML),/•••••• A9/);
  document.documentElement.dataset.surface='web';
  assert.match(vault(),/class="collection".*?/);
});

test('all blind box prices, minimums and odds and the route to orders survive the compact layout',()=>{
  phone=true;
  const page=market();
  assert.match(page,/data-action="m-chest-info"/);
  assert.match(page,/href="#\/market\?tab=trade"/);
  assert.doesNotMatch(page,/view=orders/);
  assert.match(market({tab:'trade'}),/#\/market\?tab=trade&view=orders/);
  marketAction('m-chest-info',{dataset:{}});
  const products=Array.from(page.matchAll(/data-action="m-chest"[^>]*data-id="([^"]+)"\s+aria-label="([^"]+)"/g));
  assert.equal(products.length,4);
  for(const [,id,label] of products){
    const sku=DEMO_CHEST_SKUS.find(entry=>entry.skuId===id);
    const [name,unit,minimum,maximum,total]=label.split(' · ');
    assert.equal(name,sku.zh);
    assert.equal(unit,'单价 '+sku.priceGram+' GRAM');
    assert.equal(total,'买 1 个应付 '+sku.totalPayGram+' GRAM');
    const tile=plain(page.split('data-id="'+id+'"')[1].split('</button>')[0]);
    assert.ok(tile.includes(sku.priceGram+' GRAM'));
    const item=plain(modal.innerHTML.split('data-id="'+id+'"')[1].split('</button>')[0]);
    for(const part of [name,minimum,maximum,'单个应付 '+sku.totalPayGram+' GRAM',blindLabel(sku,zh=>zh)])
      assert.ok(item.includes(part),part+' missing in '+item);
  }
  assert.doesNotMatch(modal.innerHTML,/data-action="m-open"/);
  document.documentElement.dataset.surface='web';
  assert.doesNotMatch(market(),/m-phone|m-chest-info/);
});

test('extra listings can be paged both ways and a resort starts on the first page',()=>{
  const rows=Array.from({length:5},(_,i)=>({i}));
  const pager={dataset:{},querySelector:()=>({}),firstElementChild:{},lastElementChild:{}};
  const root={dataset:{},classList:{contains:()=>true},querySelector:s=>s==='.m-pager'?pager:null,querySelectorAll:s=>s.includes('.m-trade')?rows:[]};
  const saved=document.querySelector;
  try{
    document.querySelector=()=>root;
    const visible=()=>rows.filter(x=>!x.hidden).map(x=>x.i);
    pageMarket();assert.deepEqual(visible(),[0,1]);assert.ok(pager.firstElementChild.disabled);
    pageMarket(1);assert.deepEqual(visible(),[2,3]);
    pageMarket(1);assert.deepEqual(visible(),[4]);assert.ok(pager.lastElementChild.disabled);
    pageMarket(-1);assert.deepEqual(visible(),[2,3]);
    rows.reverse();pageMarket();assert.deepEqual(visible(),[4,3]);
  }finally{document.querySelector=saved}
});

test('translation and rotation keep the second page, the expanded receipt and summary focus',()=>{
  let focused=-1,phone=true;
  const receipts=[{open:false},{open:false},{open:true}];
  const rows=receipts.map((item,i)=>({
    contains:el=>el===item,
    querySelector:s=>s==='details[open]'?item.open&&item:{focus(){focused=i}}
  }));
  const pager={querySelector:()=>({}),firstElementChild:{},lastElementChild:{},remove(){}};
  const root={dataset:{},classList:{contains:()=>phone},querySelector:s=>s==='.m-pager'?pager:{},
    querySelectorAll:s=>s.includes('.m-trade')?rows:s==='.m-order details'?receipts:[]};
  const saved=document.querySelector;
  try {
    document.querySelector=()=>root;
    pageMarket();pageMarket(1);
    for(const compact of [true,false,true]){
      document.activeElement=Object.assign(receipts[2],{tagName:'SUMMARY'});
      const view=marketView(root);
      phone=compact;focused=-1;
      rows.forEach(r=>r.hidden=false);
      receipts.forEach(r=>r.open=false);
      pageMarket(0,view);
      assert.equal(receipts[2].open,true);
      assert.equal(rows[2].hidden,false);
      assert.equal(rows[0].hidden,compact);
      assert.equal(focused,2);
    }
    pageMarket();
    assert.equal(rows[2].hidden,true);
  }finally{document.querySelector=saved;delete document.activeElement}
});

test('mini shows the goal, picker and adjacent costs before shortcuts, figures and history',()=>{
  const page=dashboard();
  for(const attr of ['data-action="practice"','href="#/team"','data-action="expand"','data-action="timeline"',
    'data-action="history"','data-key="target"','id="timer"','data-rate']){
    assert.equal(page.split(attr).length,2,attr);
  }
  assert.equal(page.match(/data-hour="/g).length,24);
  assert.equal(page.match(/data-action="report"/g).length,2);
  const text=plain(page);
  assert.match(text,/第 03 轮 锁仓中 \d\d:\d\d:\d\d.*A9 目标价\$0\.00597400.*12 小时内，至少 8 小时均价达标/);
  assert.match(text,/可用 16 张卡 每轮 1 次 · 选 1–3 张 选择冲关卡 自备等额 A9 和 GRAM 网络费 · 锁仓后不退卡 未通关扣 5% 提前解押扣 15% .*30 秒试玩 规则 战队/);
  assert.match(page,/data-action="choose" aria-describedby="entry-terms"/);
  assert.match(page,/id="entry-terms">[\s\S]*?GRAM[\s\S]*?data-action="rules"[\s\S]*?data-rate>5%[\s\S]*?15%<\/b>/);
  assert.match(text,/本轮预算 3,249,486\.652977412 A9 本轮锁仓 386,200,000 A9 往期战报/);
  assert.match(page,/data-action="metrics" data-key="trophy"[\s\S]+?data-action="metrics" data-key="layers"/);
});

test('the English mini uses the current rate and retains the closed-round action',()=>{
  state.settings.language='en-US';
  state.round.earlyCloseAt=now()-1;
  const text=plain(dashboard());
  assert.match(text,/A9 target price\$0\.00597400.*8 of 12 hourly averages to pass/);
  assert.match(text,/16 cards available Once per round Choose cards Match A9 \+ GRAM fees · No card returns Failure loss 10% Early exit loss 15% .*Try 30s Rules Squad Round budget/);
  state.round.stakeCloseAt=now()-1;
  const page=dashboard();
  assert.doesNotMatch(page,/data-action="choose"/);
  assert.match(plain(page),/Closed 00:00:00.*Staking ended.*Staking closed\. Awaiting results\./);
  assert.match(page,/class="btn primary"[^>]*data-action="metrics"[^>]*>\s*Staking ended/);
});

test('private tickets stay masked, preserve the original rate, and only active stakes increase the total',()=>{
  const pass={round:fixture.detail.roundId,status:'observation',id:'TEST-PASS',amountRaw:'123456789001',isFirst6h:true};
  state.certificates.push(pass);
  state.round.earlyCloseAt=now()-1;
  state.masked=true;
  const page=dashboard();
  assert.match(page,/data-action="details"/);
  assert.doesNotMatch(page,/123\.456789001 A9|TEST-PASS|data-action="choose"/);
  assert.match(plain(page),/查看锁仓记录.*未通关扣 5%.*本轮锁仓 386,200,123\.456789001 A9/);
  pass.status='exited';
  assert.match(plain(dashboard()),/查看解押记录.*无法再次参与.*本轮锁仓 386,200,000 A9/);
});

test('standalone squad shows its sample captain and invites without joint-only counts',()=>{
  const page=team();
  assert.doesNotMatch(page,/undefined|NaN|首冲|本轮助力|T9/);
  assert.match(plain(page),/A9 冒险战队.*Lv\. 4 · 队长.*成员 \/ 上限412\/500.*直接邀请18/);
  state.settings.language='en-US';
  assert.match(plain(team()),/A9 Quest Squad.*Lv\. 4 · Captain.*Members \/ cap412\/500.*Invited18/);
});

test('standalone web demo retains its earlier structure and controls',()=>{
  document.documentElement.dataset.surface='web';
  const page=dashboard();
  assert.doesNotMatch(page,/mini-round|available-cards|entry-terms|target-caption|quest-stage|round-timing/);
  assert.match(plain(page),/可用 16 张卡.*选择冲关卡 往期战报.*本轮预算/);
});
