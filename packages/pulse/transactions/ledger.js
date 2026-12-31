import {realmIndex} from '../js/realm-art.js';
import {BLIND_CHEST_HISTORY} from '../../../backend/src/paid-chest-rewards.mjs';
import {element as el,billRow} from './workbench.js';
import {icon} from '../js/primitives.js';
import {raw} from '../js/money.js';
import {reference} from './verification.js';

const blindChestSpec=id=>BLIND_CHEST_HISTORY.find(row=>row.skuId===id);
const validAmount=n=>typeof n==='string' && /^[1-9]\d{0,38}$/.test(n);
const validFlow=f=>validAmount(f?.raw) && ['in','out','lock','unlock'].includes(f.direction) &&
  ['A9','GRAM'].includes(f.asset);

// This is a receipt viewer, never a source of spendable balances. The
// server links legs of one purchase; do not add currencies or infer receipts.
export function ledger(host, t, client, wallet, current, masked) {
  const kinds={purchase:t('购买宝箱','Chest purchase'),open:t('开启宝箱','Chest opened'),
    buy:t('买卡','Card purchase'),sell:t('卖卡','Card sale'),fuse:t('合成','Fusion'),cap:t('补卡','Card top-up'),
    stake:t('冲关锁定','Quest stake'),reward:t('领取奖励','Reward'),claim:t('解锁与奖励','Unlock & reward'),exit:t('提前解锁','Early exit')};
  const statuses={BOX_STORED:t('已入库','In Vault'),COMPLETED:t('已完成','Completed'),VERIFIED:t('已锁定','Locked'),FILLED:t('已成交','Filled'),
    OPEN:t('挂牌中','Listed'),CANCELLED:t('已取消','Cancelled'),EXPIRED:t('付款已停止','Payment stopped'),
    LOCKED:t('已锁定','Locked'),PENDING:t('确认中','Pending'),FAILED:t('未完成','Failed'),
    PAYOUT_RETRY:t('重新核对发货','Rechecking delivery'),PENDING_FEE:t('等待费用确认','Fee unconfirmed'),
    FEE_CONFIRMED:t('费用已确认','Fee confirmed'),
    PAYMENT_CONFIRMED:t('已付款','Paid'),PAYOUT_PENDING:t('待发货','Awaiting delivery'),PAYOUT_SENT:t('已发货','Dispatched'),
    REFUNDED:t('退款已登记','Refund recorded'),REFUND_PENDING:t('待退款','Refund pending'),REFUND_SENT:t('退款待核实','Refund sent · Verifying'),
    REVIEW:t('待核对','Under review'),NEEDS_REVIEW:t('待核对','Under review'),
    SUBMITTED:t('已发起，到账待核实','Submitted · Receipt unverified'),PENDING_PAYMENT:t('待核对付款','Payment unconfirmed')};
  const unknown=t('待核实','Unconfirmed');
  const filter=el('select','ledger-filter');
  filter.setAttribute('aria-label',t('筛选交易','Filter transactions'));
  for (const [value,label] of Object.entries({all:t('全部类别','All types'),chest:t('购买与退款','Purchases & refunds'),
    cards:t('卡片','Cards'),round:t('冲关','Quests'),other:t('奖励','Rewards'),chain:t('链上记录','On-chain')})){
    const opt=el('option','',label);
    opt.value=value;
    filter.append(opt);
  }
  const body=el('div','ledger-list');
  const note=el('p','ledger-note');
  note.setAttribute('role','status');
  const pages=el('div','ledger-pages');
  const back=el('button','',t('上一页','Previous'));
  const more=el('button','',t('下一页','Next'));
  const page=el('span');
  const retry=el('button','',t('重试','Retry'));
  pages.append(back,page,more,retry);
  const heading=host.querySelector('h2');
  const title=heading.textContent;
  const fold=el('button','ledger-fold');
  fold.type='button';
  heading.append(filter);
  host.append(body,note,pages);
  // Remember only earlier page IDs. Back and retry must be able to show
  // the same rows again, without flattening the full history on every read.
  const trail=new Map(), earlier=new Set();
  let loading=false, generation=0, cursor='', next='', rows=[], expanded=false;
  const money=(n,symbol)=>masked()?'••••':typeof n==='string' && /^\d+$/.test(n)?raw(n)+' '+symbol:unknown;
  let dateFormat;
  const metadata=new Map();
  const validTime=time=>Number.isSafeInteger(time) && time>0 && time<=8640000000000;
  function timestamp(time) {
    if (!validTime(time)) return null;
    if (t(true,false)) {
      const date=new Date(time*1000);
      return (date.getMonth()+1)+'月'+date.getDate()+'日 '+date.toTimeString().slice(0,5);
    }
    dateFormat??=new Intl.DateTimeFormat('en-GB',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
    return dateFormat.format(time*1000);
  }
  function paint(){
    metadata.clear();
    // Keep the first transaction visible above the Vault tabs. The rest of
    // this page can be read without a second request or another account cache.
    const canFold=rows.length>2 && retry.hidden;
    const folded=canFold && !expanded;
    if (canFold) {
      fold.textContent=t('最近交易','Activity')+(folded?' +'+(rows.length-1):'');
      fold.setAttribute('aria-expanded',String(!folded));
      fold.setAttribute('aria-label',folded?t('展开本页 '+rows.length+' 笔交易','Show all '+rows.length+' transactions on this page'):
        t('收起最近交易','Collapse activity'));
      if (!fold.isConnected) heading.replaceChildren(fold,filter);
    } else if (fold.isConnected) heading.replaceChildren(title,filter);
    pages.hidden=loading || folded || (back.disabled && more.disabled && retry.hidden);
    if(!rows.length) return body.replaceChildren();
    const frag=document.createDocumentFragment();
    const arrow=el('i');
    arrow.innerHTML=icon('arrowRight',15);
    for(const item of folded?rows.slice(0,1):rows) {
      const {type,status,time,flows,detail:d={}}=item;
      const entry=el('details','ledger-entry');
      const header=el('summary');
      const when=el('span');
      const date=timestamp(time);
      const incomplete=type==='purchase' && status==='COMPLETED' &&
        (d.deliveryStatus!=='DONE' || !flows?.some(f=>f.direction==='in' && f.asset==='A9'));
      const state=incomplete?t('到账或赠卡待核实','Receipt or cards unverified'):statuses[status]||unknown;
      const pack=type==='purchase' && blindChestSpec(d.sku);
      const name=pack?t(pack.zh,pack.en)+(realmIndex(d.sku)<0?t(' · 旧版',' · Original'):''):kinds[type]||t('交易','Transaction');
      when.append(el('b','',name),el('small','',(date??t('时间未知','Time unknown'))+' · '+state));
      const amounts=el('span','ledger-flow');
      for(const f of flows){
        const prefix={in:'+',out:'−',lock:t('锁定 ','Lock '),unlock:t('解锁 ','Unlock ')}[f.direction];
        amounts.append(el('b',f.direction,masked()?'••••':prefix+money(f.raw,f.asset)));
      }
      if(!amounts.childElementCount) amounts.textContent=d.cardCount>0?d.cardCount+t(' 张',' cards'):t('查看详情','Details');
      header.append(when,amounts,arrow.cloneNode(true));
      entry.append(header);
      metadata.set(entry,item);
      frag.append(entry);
    }
    body.replaceChildren(frag);
  }
  fold.onclick=()=>{
    if (!current() || loading) return;
    expanded=!expanded;
    paint();
  };
  // Native disclosure stays keyboard accessible. Only the current paint's
  // original elements can resolve a row; never look up a DOM-provided ID.
  body.addEventListener('toggle',({target:entry})=>{
    if (!entry.open || entry.childElementCount>1 || !current() || !metadata.has(entry)) return;
    const {time,status,flows,detail:d={}}=metadata.get(entry);
    const lines=el('div','ledger-info');
    if(validTime(time))lines.append(billRow(t('时间','Time'),new Date(time*1000).toLocaleString(t('zh-CN','en-GB'))));
    for(const [key,name] of [['tier',t('卡片','Card')],['outputTier',t('合成后','New tier')],['cardCount',t('张数','Cards')],['roundId',t('轮次','Round')]]){
      if(d[key]!=null) lines.append(billRow(name,d[key]));
    }
    if(status==='SUBMITTED')lines.append(el('p','',t('以下为发起时的数量，到账请核对钱包。','Amounts requested. Check your wallet for receipts.')));
    for(const [key,name] of [['askRaw',t('标价','Price')],['feeRaw',t('手续费','Fee')],['principalRaw',t('本金','Principal')],
      ['rewardRaw',t('奖励','Reward')],['refundRaw',t('退回','Return')],['burnedRaw',t('销毁','Burned')],['cashoutRaw',t('提取','Withdrawal')]]){
      if(d[key]!=null)lines.append(billRow(name,money(d[key],'A9')));
    }
    if(d.orderId)lines.insertAdjacentHTML('beforeend',reference(t,t('订单号','Order ID'),'order',d.orderId));
    const receipts=Array.isArray(d.boxReceipts)?d.boxReceipts:[];
    const realm=blindChestSpec(d.sku);
    for(const receipt of receipts){
      if(!receipt?.txHash || typeof receipt.txHash!=='string' || !validAmount(receipt.raw))continue;
      lines.append(billRow(realm?t('本单秘境到账','Realm rewards received'):t('本单开盒到账','Received for this order'),money(receipt.raw,'A9')));
      lines.insertAdjacentHTML('beforeend',reference(t,realm?t('秘境开启回执','Realm receipt'):t('开盒回执','Opening receipt'),'tx',receipt.txHash));
    }
    if(d.txHash&&!receipts.some(r=>r?.txHash===d.txHash))lines.insertAdjacentHTML('beforeend',reference(t,t('链上记录','Transaction'),'tx',d.txHash));
    if(!flows?.length && status!=='SUBMITTED')lines.append(el('p','',t('没有可核实的收支金额。','No verified amount available.')));
    entry.append(lines);
  },true);
  async function load(){
    loading=true;
    const seq=++generation;
    const category=filter.value;
    const chain=category==='chain';
    const live=()=>current() && seq===generation;
    next='';
    rows=[];
    metadata.clear();
    body.replaceChildren();
    pages.hidden=true;
    note.textContent=t('正在查询…','Loading…');
    try{
      const result=await client.get('/api/cards/'+(chain?'chain-activity':'activity')+'?view=ledger&limit=6'+
        (chain?'':'&category='+category)+(cursor?'&cursor='+encodeURIComponent(cursor):''));
      if(!live())return;
      if(result?.walletKey!==wallet || !Array.isArray(result.items))throw Error();
      const ids=new Set();
      rows=result.items.filter(item=>{
        if(!item?.id || earlier.has(item.id) || ids.has(item.id))return false;
        ids.add(item.id);
        return true;
      }).map(item=>({...item,detail:item.detail??{},flows:Array.isArray(item.flows)?item.flows.filter(validFlow):[]}));
      next=result.nextCursor&&!trail.has(result.nextCursor)?result.nextCursor:'';
      note.textContent=result.status==='unavailable'||result.partial
        ?t('部分记录暂时查不到，请稍后再试。','Some records are unavailable. Try again later.')
        :rows.length?'':next?t('本页无记录，可继续查看','No matches on this page. Check the next page.'):t('暂无这类记录','No matching records yet');
      retry.hidden=!(result.status==='unavailable'||result.partial);
    } catch {
      if(!live())return;
      rows=[];
      metadata.clear();
      body.replaceChildren();
      note.textContent=t('暂时查不到记录，请重试。','Couldn’t load activity. Try again.');
      retry.hidden=false;
    }
    if(!live())return;
    loading=false;
    page.textContent=String(trail.size+1);
    back.disabled=!trail.size;
    more.disabled=!next;
    paint();
  }
  const reset=()=>{trail.clear();earlier.clear();cursor='';void load();};
  filter.onchange=()=>{expanded=true;reset();};
  back.onclick=()=>{
    const previous=trail.get(cursor);
    if(!previous)return;
    for(const id of previous.ids) earlier.delete(id);
    trail.delete(cursor);
    cursor=previous.cursor;
    expanded=true;
    void load();
  };
  more.onclick=()=>{
    if(!next)return;
    const ids=rows.map(row=>row.id);
    for(const id of ids) earlier.add(id);
    trail.set(next,{cursor,ids});
    cursor=next;
    expanded=true;
    void load();
  };
  retry.onclick=load;
  // A response received while hidden is discarded. Retry that page only.
  return {reset,paint,resume(){if(loading)void load();}};
}
