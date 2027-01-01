import {markRealm} from './realm-art.js';
import { BLIND_CHEST_HISTORY } from '../../../backend/src/paid-chest-rewards.mjs';
import { realmReward,realmAmount,realmInventory } from './realm-rewards.js';
import { validQuantity, cardValue } from './blind-box.js';
import {matchAward} from './realm-clips.js';
import {shareClip} from './realm-share.js';
import {cardFace,illuminate} from './primitives.js';
import { raw } from './money.js';

const skuFor = item=>BLIND_CHEST_HISTORY.find(sku=>sku.skuId===item.skuId);
const key = item=>item.orderId+'/'+item.number;
const serial = (t,item)=>t('第 '+item.number+' 个','#'+item.number);
const sealed = item=>item.status==='SEALED';
const vault = '#/rewards?view=boxes';
const check = condition=>{if(!condition) throw new Error('INVALID_BOX_RECEIPT');};

// A history response can contain many orders, including earlier combined
// payouts. A new opening must match exactly one sealed serial.
export function checkedBoxes(result,selection) {
  const boxes=result?.boxes;
  check(Array.isArray(boxes));
  const seen=new Set(), orders=new Map();
  let requested;
  if (selection!==undefined) {
    check(Array.isArray(selection) && selection.length===1 && boxes.length===1 &&
      typeof result.openingId==='string' && /^box_[a-f0-9]{32}$/.test(result.openingId));
    requested=selection[0];
    check(requested && typeof requested.orderId==='string' && /^[a-f0-9]{32}$/.test(requested.orderId) &&
      validQuantity(requested.quantity) && validQuantity(requested.number) && requested.number<=requested.quantity &&
      (requested.status===undefined || sealed(requested)));
  }
  for (const item of boxes) {
    check(item && typeof item.orderId==='string' && /^[a-f0-9]{32}$/.test(item.orderId) && validQuantity(item.quantity) &&
      validQuantity(item.number) && item.number<=item.quantity && !seen.has(key(item)));
    seen.add(key(item));
    const sku=skuFor(item);
    check(sku && Number.isSafeInteger(item.createdAt) &&
      typeof item.a9Delivered==='boolean' && typeof item.cardsDelivered==='boolean');
    const order=orders.get(item.orderId) || {sku,quantity:item.quantity,count:0};
    check(order.sku===sku && order.quantity===item.quantity);
    order.count++;
    orders.set(item.orderId,order);
    if (requested) {
      check(key(requested)===key(item) && requested.skuId===item.skuId && requested.quantity===item.quantity &&
        !sealed(item) && item.openingId===result.openingId);
    }
    if (sealed(item)) {
      check(item.reward===null && !item.a9Delivered && !item.cardsDelivered && item.openingId===null && item.openedAt===null && !item.payoutTxHash);
      continue;
    }
    const reward=item.reward;
    check(['PENDING','REVIEW','DELIVERED'].includes(item.status) &&
      ((item.status==='DELIVERED') === (item.a9Delivered && item.cardsDelivered)) &&
      typeof item.openingId==='string' && /^box_[a-f0-9]{32}$/.test(item.openingId) && Number.isSafeInteger(item.openedAt) &&
      (!item.a9Delivered || typeof item.payoutTxHash==='string' && /^(?:[a-f\d]{64}|[a-z\d+/_-]{43}=?)$/i.test(item.payoutTxHash)) &&
      matchAward(sku,reward));
  }
  if (requested) return boxes;
  for (const order of orders.values()) check(order.quantity===order.count);
  return boxes;
}

export function boxTotals(boxes) {
  let amount=0n;
  const counts=new Map();
  for (const {reward} of boxes) {
    amount+=BigInt(reward.a9Raw);
    for (const {tier,count} of reward.cards) counts.set(tier,(counts.get(tier)||0)+count);
  }
  return {amount, cards:[...counts.keys()].sort().reverse().map(tier=>({tier,count:counts.get(tier)}))};
}

const node=(tag,cls,text)=>{
  const element=document.createElement(tag);
  if (cls) element.className=cls;
  if (text!=null) element.textContent=text;
  return element;
};
const button=(label,fn,cls='btn')=>{
  const el=node('button',cls,label);
  el.type='button';
  el.onclick=()=>{if(el.isConnected && !el.disabled) fn();};
  return el;
};
const link=(label,href)=>{
  const a=node('a','btn',label);
  a.href=href;
  return a;
};
const art=sku=>{
  const image=node('i','box-case');
  image.dataset.metal=sku.tier;
  markRealm(image,sku.skuId);
  image.setAttribute('aria-hidden','true');
  return image;
};
const title=(t,item)=>item.skuId==='chest_v3_legendary'
  ? t('奇点秘境（旧版）','Singularity Realm (original)') : t(skuFor(item).zh,skuFor(item).en);
const countLabel=(t,n)=>t(n+' 个',n+(n===1?' realm':' realms'));
function deliveryText(t,items) {
  const a9=items.every(item=>item.a9Delivered);
  const cards=items.every(item=>item.cardsDelivered);
  return (items.some(item=>item.status==='REVIEW') ? t('核实中 · ','Under review · ') : '')+
    (a9?t('A9 已到账','A9 received'):t('A9 待到账','A9 pending'))+' · '+
    (cards?t('冲关卡已入库','Cards in Vault'):t('冲关卡待入库','Cards pending'));
}

let presentation;
export function closeBoxes() {
  presentation?.abort();
  presentation=null;
}
function begin() {
  closeBoxes();
  presentation=new AbortController();
  const signal=presentation.signal;
  window.addEventListener('hashchange',closeBoxes,{once:true,signal});
  window.addEventListener('pagehide',closeBoxes,{once:true,signal});
  window.addEventListener('popstate',closeBoxes,{once:true,signal});
  return signal;
}
// Load public animation code alongside the opening request. A stalled
// module must never hold a confirmed receipt or start a late presentation.
async function loadFilm(signal) {
  if(signal.aborted)return null;
  let timer,cancel;
  const deadline=new Promise(resolve=>{
    cancel=()=>resolve(null);
    timer=setTimeout(cancel,2400);
    signal.addEventListener('abort',cancel,{once:true});
  });
  try {
    return await Promise.race([import(new URL('./box-film/player.js',document.baseURI).href),deadline]);
  } catch {return null}
  finally {
    clearTimeout(timer);
    signal.removeEventListener('abort',cancel);
  }
}
async function play(method,opts,t,signal,current,loaded) {
  try {
    // The reduced-motion player still waits for a tap on a card or Reveal all.
    if (method!=='reveal' && window.matchMedia('(prefers-reduced-motion:reduce)').matches) return;
    const film=loaded===undefined ? await loadFilm(signal) : loaded;
    if (film && !signal.aborted && current()) return await film[method]({...opts,lang:t('zh','en'),signal});
  } catch { /* Receipts remain usable without motion or audio. */ }
}

function sheet(label,signal) {
  const modal=node('dialog','box-dialog');
  modal.setAttribute('aria-label',label);
  const body=node('div','sheet');
  const head=node('div','between');
  const done=button('×',()=>modal.close(),'circle');
  done.setAttribute('aria-label',label+' ×');
  head.append(node('h2','',label),done);
  body.append(head);
  modal.append(body);
  const detach=()=>{modal.close();modal.remove();};
  modal.addEventListener('close',()=>{
    signal.removeEventListener('abort',detach);
    modal.remove();
  },{once:true});
  signal.addEventListener('abort',detach,{once:true});
  document.body.append(modal);
  modal.showModal();
  return {body,modal};
}

function saveVideo(t,item,signal,demo) {
  const dialog=sheet(t('保存与分享','Save & share'),signal);
  shareClip({t,item,...dialog,demo,button,node,link});
}

const exceptional=item=>matchAward(skuFor(item),item.reward)?.weightBps<=700;
function resultRow(t,item,replay,save,{realmReward,raw}) {
  const row=node('div','box-record');
  const head=node('div','box-head');
  head.append(art(skuFor(item)),node('b','',title(t,item)+' · '+serial(t,item)));
  const watch=button(t('回看','Replay'),()=>replay(item),'box-replay');
  watch.title=t('重新翻卡，奖励不变','Flip again to see the same rewards');
  head.append(watch,button(t('分享','Share'),()=>save(item),'box-save'));
  row.append(head);
  row.insertAdjacentHTML('beforeend',realmReward(t,item.reward.a9Raw,item.reward.cards));
  if (!item.a9Delivered) {
    const amount=row.querySelector('.realm-amount');
    amount.firstChild.replaceWith(t('应收 ','Due ')+raw(item.reward.a9Raw));
    amount.classList.add('realm-due');
  }
  row.append(node('small','',deliveryText(t,[item])));
  return row;
}

// Start above the selected serial and wrap around within this purchase only.
// A stale choice is never silently replaced by another on the server.
export function remainingInOrder(order,item) {
  const ready=order.filter(o=>sealed(o) && o.orderId===item.orderId &&
    o.skuId===item.skuId && o.quantity===item.quantity && o.number!==item.number);
  const distance=o=>(o.number-item.number+item.quantity)%item.quantity;
  return ready.sort((a,b)=>distance(a)-distance(b));
}

function trophy(cards,cardFace) {
  const fan=node('div','realm-fan');
  fan.setAttribute('aria-hidden','true');
  for (const {tier} of cards) fan.insertAdjacentHTML('beforeend',cardFace(tier,null,true));
  return fan;
}

// Inspect the card in the receipt itself. This view only reads the tier,
// quantity and face value. It has no reference to an opening action.
function inspectCard(t,{tier,count},signal,{cardFace,illuminate,raw},delivered) {
  const {modal,body}=sheet(t(tier+' 冲关卡',tier+' quest card'),signal);
  modal.classList.add('realm-inspect');
  const art=node('div','realm-specimen');
  const value=cardValue([{tier,count:1}]);
  art.innerHTML=cardFace(tier,value);
  const label=t('每张锁仓额度 · 需自备本金','Principal you need per card');
  const owned=delivered ? t('本次获得 '+count+' 张 '+tier+' 卡',count+(count===1?' card in this realm':' cards in this realm'))
    : t(tier+' × '+count+' · 待入库',tier+' × '+count+' · Vault deposit pending');
  body.append(art,node('p','',label+' · '+raw(value)+' A9'),node('strong','',owned));
  illuminate(art,tier);
}

// A read may advance delivery, never change the sealed reward or the owner.
// Both arguments have already passed checkedBoxes for this wallet session.
export function sameOpening(first,updated) {
  return !!updated && key(first)===key(updated) && first.skuId===updated.skuId &&
    first.quantity===updated.quantity && first.openingId===updated.openingId &&
    first.openedAt===updated.openedAt && first.reward?.a9Raw===updated.reward?.a9Raw &&
    first.reward?.rewardId===updated.reward?.rewardId && !!matchAward(skuFor(first),updated.reward) &&
    (!first.a9Delivered || updated.a9Delivered && first.payoutTxHash===updated.payoutTxHash) &&
    (!first.cardsDelivered || updated.cardsDelivered);
}

async function reveal({t,item,signal,current,replay=false,demo,order=[],advance,film,read,refresh},ui) {
  const {cardFace,realmAmount,realmInventory,raw}=ui;
  const {reward,skuId}=item;
  const items=[{skuId,a9Raw:reward.a9Raw,cards:reward.cards,rewardId:reward.rewardId}];
  await play('reveal',{items,replay,demo},t,signal,current,film);
  if (signal.aborted || !current()) return;
  const remaining=remainingInOrder(order,item);
  const name=title(t,item)+' · '+serial(t,item);
  const heading=replay?t('奖励回放','Replay'):t('本次收获','Your rewards');
  const {modal,body}=sheet(heading+' · '+name,signal);
  modal.classList.add('realm-receipt');
  const head=body.querySelector('h2');
  head.textContent=heading;
  const amount=BigInt(reward.a9Raw),cards=reward.cards;
  const summary=node('section','box-winnings');
  const base=BigInt(skuFor(item).blindRewards[0].a9Raw);
  const single=cards.length===1;
  const cash=node('div','realm-cash');
  const note=node('small','realm-check');
  note.setAttribute('role','status');
  summary.append(trophy(cards,cardFace),cash);
  if (replay) summary.append(node('small','realm-past',t('历史记录 · 回看不会再次发放','History · Replays do not issue rewards again')));
  summary.append(note);
  summary.insertAdjacentHTML('beforeend',realmInventory(t,cards));
  const tally=summary.querySelector('.realm-tally');
  const cardStatus=node('span','realm-delivery');
  tally.querySelector('h3').replaceWith(cardStatus);
  let receipt=item;
  const principal=node('small','realm-principal');
  summary.append(principal);
  summary.querySelectorAll('.realm-grade').forEach((grade,i)=>{
    const card=cards[i];
    const value=raw(cardValue([{tier:card.tier,count:1}]))+' A9';
    if (single) {
      grade.classList.add('realm-one');
      grade.querySelector('div').before(cardStatus);
      grade.querySelector('b').before(t(' 冲关卡 × ',' quest card × '));
      principal.append(t('卡面 ',''),node('b','',value),
        t(' 是每张 '+card.tier+' 冲关时需自备的本金',' of your own funds required per '+card.tier+' card'));
    } else {
      if (!i) principal.append(t('每张需自备本金','Your principal per card'));
      principal.append(node('span','',card.tier+' · '+value));
    }
    const view=button('',()=>{
      if(!signal.aborted && current() && modal.open)inspectCard(t,card,signal,ui,receipt.cardsDelivered);
    },'realm-enlarge');
    view.setAttribute('aria-label',t('放大查看 '+card.tier+' 冲关卡','Inspect '+card.tier+' quest card'));
    view.setAttribute('aria-haspopup','dialog');
    grade.append(view);
  });
  const details=node('details','realm-breakdown');
  details.append(node('summary','box-progress',t('查看奖励明细','Reward details')),
    node('small','',name+' · '+t('批次 ','Batch ')+item.orderId.slice(-8)),
    node('small','',t('保底 ','Min ')+raw(base)+t(' + 加赠 ',' + bonus ')+raw(amount-base)+' A9'),
    node('small','',t('卡面是冲关自备本金，不计入钱包到账金额。','Card values are required principal, not wallet credits.')));
  if (single) details.append(tally);
  else details.append(node('small','',t('全部用卡所需本金','Principal for all cards')+' · '+raw(cardValue(cards))+' A9'));
  summary.append(details);
  if (demo) summary.append(node('small','demo-disclaimer',t('本地演示，不扣款、不发放奖励','Local demo · No charge or real rewards')));
  body.append(summary);
  const tools=node('div','realm-tools');
  const save=()=>{if (current() && !signal.aborted && modal.open) saveVideo(t,item,signal,demo);};
  const watch=button(t('翻卡回放','Replay'),async()=>{
    watch.disabled=true;
    const result=await play('reveal',{items,demo,replay:true},t,signal,()=>modal.open && current());
    if (!signal.aborted && modal.open && current() && (!result || result==='fallback')) {
      watch.title=t('暂时无法回放，请重试','Replay unavailable. Try again.');
      if (!summary.querySelector('.replay-status')) {
        const message=node('small','replay-status',watch.title);
        message.setAttribute('role','status');
        summary.append(message);
      }
    } else {
      summary.querySelector('.replay-status')?.remove();
      watch.title=watch.getAttribute('aria-label');
    }
    watch.disabled=false;
    if(!signal.aborted && modal.open && current())watch.focus({preventScroll:true});
  },'btn realm-watch');
  tools.append(watch,button(t('保存与分享','Save & share'),save,'btn realm-video'));
  for (const control of tools.children) {
    control.title=control.textContent;
    control.setAttribute('aria-label',control.title);
    control.textContent='';
  }
  head.after(tools);
  const footer=node('div','realm-footer');
  const actions=node('div','box-actions');
  const next=remaining[0];
  if (next) {
    const go=button(t('开启第 '+next.number+' 个','Open #'+next.number),()=>{
      if (!current() || signal.aborted || !modal.open) return;
      go.disabled=true;
      advance(next,order);
    },'realm-next');
    go.setAttribute('aria-label',go.textContent+' · '+serial(t,next));
    const left=node('div','realm-left');
    left.append(t('还剩 ',''),node('b','',String(remaining.length)),t(' 个',' left'),go);
    summary.append(left);
  }
  const view=link(t('查看我的秘境','My realms'),vault);
  view.onclick=()=>modal.close();
  const done=button('',()=>modal.close(),'btn realm-done primary');
  let refreshOnClose=false;
  const record=button(t('查看原记录','Check record'),async()=>{
    if (!current() || signal.aborted || !modal.open) return;
    record.disabled=true;
    details.open=true;
    note.textContent=t('正在核对原记录…','Checking the original record…');
    try {
      const list=await read();
      const found=list.find(row=>key(row)===key(item));
      if (!current() || signal.aborted || !modal.open) return;
      check(sameOpening(receipt,found));
      if (next && !list.some(o=>sealed(o) && key(o)===key(next))) summary.querySelector('.realm-left')?.remove();
      if (replay && !refreshOnClose && (receipt.status!==found.status || receipt.cardsDelivered!==found.cardsDelivered || receipt.a9Delivered!==found.a9Delivered)) {
        refreshOnClose=true;
        modal.addEventListener('close',()=>{if (current()) refresh?.();},{once:true,signal});
      }
      receipt=found;
      paintDelivery();
    } catch {
      if (!signal.aborted && current() && modal.open)
        note.textContent=t('原记录暂未核实，请稍后重试，无需重付或重开。','Record unavailable. Retry later. Do not pay or open again.');
    } finally { record.disabled=false; }
  });
  function paintDelivery(){
    const paid=receipt.a9Delivered, stored=receipt.cardsDelivered, complete=paid && stored;
    head.textContent=replay || complete ? heading : t('奖励核对中','Verifying rewards');
    modal.setAttribute('aria-label',head.textContent+' · '+name);
    const state=node('span','realm-delivery',paid
      ? replay?t('当时钱包已到账','Previously credited to wallet'):t('钱包已到账','Credited to wallet')
      : t('钱包到账核对中','Wallet credit pending'));
    state.classList.toggle('realm-due',!paid);
    cash.replaceChildren(state);
    cash.insertAdjacentHTML('beforeend',realmAmount(amount,paid));
    if (!paid) cash.lastElementChild.prepend(t('应收 ','Due '));
    cardStatus.textContent=stored?t('金库已入库','In your Vault'):t('金库待入库','Vault deposit pending');
    cardStatus.classList.toggle('realm-due',!stored);
    note.textContent=complete?'':(receipt.status==='REVIEW'?t('待复核 · ','Under review · '):'')+
      t('稍后查看原记录，无需重复操作。','Check this record later. No need to repeat the action.');
    done.textContent=replay || !complete ? t('关闭','Close') : t('收下','Done');
    actions.replaceChildren(complete || !read ? view : record,done);
  }
  paintDelivery();
  footer.append(actions);
  body.append(footer);
  return modal;
}

// No write on mount, navigation, storage, refresh, animation or replay.
// Opening requests use immutable selections captured by the rendered buttons.
export function boxShelf(options) {
  return boxShelfView(options,{cardFace,illuminate,realmReward,realmAmount,realmInventory,raw});
}
export function boxShelfView({t,current,open,read,refresh,afterOpen=refresh,demo=false},ui) {
  let busy=false;
  const replay=item=>{if (!busy && current()) void reveal({t,item,signal:begin(),current,replay:true,demo,read,refresh},ui);};
  const save=item=>{if (!busy && current()) saveVideo(t,item,begin(),demo);};
  async function submit(item,order,dismiss) {
    if (busy || !current()) return;
    busy=true;
    const signal=begin();
    dismiss?.();
    const {modal,body}=sheet(t('核对开启记录','Checking results'),signal);
    body.append(node('p','',t('无需付款，关闭后可在金库查看。','No payment required. You can return to the Vault later.')));
    let receipt,confirmed;
    try {
      const loading=loadFilm(signal);
      const result=await open([item]);
      check(result.length===1 && key(result[0])===key(item) && result[0].skuId===item.skuId &&
        result[0].quantity===item.quantity && matchAward(skuFor(item),result[0].reward));
      if (signal.aborted || !modal.open || !current()) return;
      body.querySelector('h2').textContent=t('正在开启秘境','Opening realm');
      const film=await loading;
      if (signal.aborted || !modal.open || !current()) return;
      modal.close();
      modal.remove();
      const opened=result[0];
      const updated=order.map(o=>key(o)===key(item)?opened:o);
      receipt=await reveal({t,item:opened,signal,current,demo,order:updated,advance:submit,film,read},ui);
      confirmed=opened;
    } catch {
      if (signal.aborted || !modal.open || !current()) return;
      body.querySelector('h2').textContent=t('结果待核实','Result unconfirmed');
      body.querySelector('p').textContent=t('请刷新金库核对开启记录，无需再次付款。','Refresh your Vault to verify. Do not pay again.');
      const view=link(t('查看金库','Check Vault'),vault);
      view.onclick=()=>modal.close();
      body.append(view);
    } finally {
      busy=false;
      if (current()) afterOpen(confirmed,receipt,signal);
    }
  }
  function stored(host,{orderId,skuId,quantity},dismiss) {
    const order=Array.from({length:quantity},(_,i)=>({orderId,skuId,quantity,number:i+1,status:'SEALED'}));
    const actions=node('div','box-actions');
    actions.append(button(t('查看金库','View Vault'),async()=>{
      if (!current() || busy) return;
      const signal=begin();
      dismiss();
      await play('store',{skuId,quantity,demo},t,signal,current);
      if (!signal.aborted && current()) location.hash=vault;
    }),button(t('开启第 1 个','Open first'),()=>submit(order[0],order,dismiss),'btn primary'));
    host.append(actions);
  }
  function paint(host,boxes) {
    const ready=boxes.filter(sealed);
    const batches=new Map();
    for (const box of ready) {
      if (!batches.has(box.orderId)) batches.set(box.orderId,[]);
      batches.get(box.orderId).push(box);
    }
    const header=node('div','box-head');
    header.append(node('h2','',t('我的秘境','My realms')),node('b','',t('待开启 '+ready.length+' 个',ready.length+' sealed')));
    host.replaceChildren(header,node('p','box-hint',t(
      '每次免费开 1 个。A9 到付款钱包，卡片入金库。',
      'Open one at a time for free. A9 goes to your paying wallet, cards to your Vault.')));
    if (!demo && boxes.some(item=>item.status==='PENDING' || item.status==='REVIEW'))
      host.append(button(t('刷新到账进度','Refresh delivery status'),refresh,'btn wide'));
    if (!ready.length) host.append(link(t('浏览秘境','Browse realms'),'#/market?tab=chests'));
    for (const [id,batch] of batches) {
      batch.sort((a,b)=>a.number-b.number);
      const first=batch[0];
      const section=node('article','box-batch');
      const sku=skuFor(first);
      section.dataset.metal=sku.tier;
      const head=node('div','box-head');
      const caption=node('div');
      caption.append(node('b','',title(t,first)),node('small','',t('批次 ','Batch ')+id.slice(-8)));
      head.append(art(sku),caption,node('b','',t('剩 '+batch.length+' / 共 '+first.quantity+' 个',batch.length+' / '+first.quantity+' left')));
      const pick=node('div','box-slots');
      const actions=node('div','box-actions');
      pick.setAttribute('role','group');
      pick.setAttribute('aria-label',t('选择一个秘境','Select one realm'));
      let chosen=first;
      const openOne=button('',()=>submit(chosen,batch),'btn primary');
      const options=batch.map(item=>{
        const slot=button(String(item.number),()=>select(item),'box-slot');
        slot.setAttribute('aria-label',serial(t,item));
        return slot;
      });
      function select(item) {
        chosen=item;
        options.forEach((option,i)=>option.setAttribute('aria-pressed',String(batch[i]===item)));
        openOne.textContent=t('开启','Open ')+serial(t,item);
      }
      select(chosen);
      pick.append(...options);
      actions.append(openOne);
      section.append(head,pick,actions);
      host.append(section);
    }
    const opened=boxes.filter(box=>!sealed(box)).sort((a,b)=>b.openedAt-a.openedAt);
    if (opened.length) {
      const history=node('details','box-history');
      history.open=!ready.length;
      const summary=node('summary','',t('已开 '+opened.length+' 个 · 查看记录','Opening history · '+countLabel(t,opened.length)));
      history.append(summary);
      const featured=opened.filter(exceptional);
      // Derive highlights from the full checked history, even when the
      // user has only requested the first page of rendered rows.
      let list=opened,shown=0;
      const more=button('',appendPage,'btn wide realm-more');
      function appendPage(){
        const end=Math.min(shown+20,list.length);
        const fragment=document.createDocumentFragment();
        for(;shown<end;shown++){
          const item=list[shown],row=resultRow(t,item,replay,save,ui);
          row.prepend(node('small','',t('批次 ','Batch ')+item.orderId.slice(-8)));
          fragment.append(row);
        }
        history.insertBefore(fragment,more.parentNode?more:null);
        if(shown===list.length)more.remove();
        else {
          more.textContent=t('查看更多','Show more')+' · '+shown+' / '+list.length;
          if(!more.parentNode)history.append(more);
        }
      }
      function selectList(next){
        if(next===list)return;
        list=next;
        shown=0;
        history.replaceChildren(summary);
        appendPage();
      }
      if (featured.length) {
        const filter=button(t('精彩时刻','Highlights')+' · '+featured.length,()=>{
          const active=filter.getAttribute('aria-pressed')!=='true';
          filter.setAttribute('aria-pressed',String(active));
          history.open=true;
          selectList(active?featured:opened);
        },'realm-highlights');
        filter.setAttribute('aria-pressed','false');
        host.append(filter);
        history.ontoggle=()=>{if(!history.open && filter.getAttribute('aria-pressed')==='true'){
          filter.setAttribute('aria-pressed','false');
          selectList(opened);
        }};
      }
      appendPage();
      host.append(history);
    }
  }
  return {paint,stored};
}
