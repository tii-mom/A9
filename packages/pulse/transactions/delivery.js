// Read-only by construction. No wallet provider, create, retry-payment or signing capability.
import {deliveryPath, ordersPath, orderState} from './checkout.js';
import {mainnetKey, requireThat} from './client.js';
import {creditSku, shareableSku, stage} from './milestones.js';
import {reference} from './verification.js';
import {a9Display} from '../js/money.js';
import {icon} from '../js/primitives.js';

const pending = new Set(['checking','paid','sending','credit','review','refund']);
export function deliveryState(o, purchase) {
  const {wallet,order,config,sku}=purchase;
  requireThat(o?.orderId===order.orderId && o.network==='mainnet' && o.skuId===sku.skuId &&
    mainnetKey(o.walletAddress)===wallet,'SESSION_CHANGED');
  if (['CANCELLED','EXPIRED','REFUNDED'].includes(o.status)) return 'closed';
  if (['REFUND_PENDING','REFUND_SENT'].includes(o.status)) return 'refund';
  if (o.refundTonNano!=='0' || o.memo!=='buy:'+o.orderId || o.quoteState!=='LOCKED' ||
      ['payTo','payTonNano','totalA9Raw','expiresAt'].some(k=>order[k]!==o[k])) return 'review';
  if (o.status==='PENDING_PAYMENT' && !o.inboundTxHash) return 'checking';
  if (!/^(?:[a-f\d]{64}|[a-z\d+/_-]{43}=?)$/i.test(o.inboundTxHash||'')) return 'review';
  if (o.status==='PAYMENT_CONFIRMED') return 'paid';
  if (['PAYOUT_PENDING','PAYOUT_SENT'].includes(o.status)) return 'sending';
  const catalog={config,skus:[sku]};
  if (!creditSku(o,wallet,catalog)) return 'review';
  return shareableSku(o,wallet,catalog) ? 'done' : 'credit';
}

export function pollDelay(age, failures=0, random=Math.random) {
  const base=age<10000 ? 2000 : age<30000 ? 2650 : Math.min(30000,5000*2**Math.floor((age-30000)/30000));
  return Math.max(base,failures ? Math.min(60000,2000*2**(failures-1)) : 0)+Math.floor(random()*300);
}

// An opaque per-tab match only. Never store credentials, addresses, order IDs or receipts.
// On reload match once against authenticated history. A match cannot arm an animation.
const key='a9.pending.v1';
async function fingerprint(wallet,o) {
  const input=new TextEncoder().encode([wallet,o.orderId,o.skuId].join('/'));
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256',input))));
}
function marker(value) {
  try {
    if (value===null) sessionStorage.removeItem(key);
    else if (value) sessionStorage.setItem(key,value);
    else return sessionStorage.getItem(key);
  } catch {
    // A failed update must not leave a shorter deadline available on reload.
    if (value) marker(null);
  }
}

export function deliveryObserver({read, owner, session, active, changed, invalid, paint, clear}) {
  // The authenticated session object is memory-only. A new login or order creates
  // a different track even if the wallet and order IDs happen to be identical.
  let track, timer, version=0;
  function begin(p,retryAt=0,failures=0) {
    track={p,session:session(),id:p.order?.orderId,retryAt,failures,last:-Infinity,flight:null};
    return track;
  }
  const owns=t=>t && t===track && t.session && t.session===session() &&
    t.p.wallet===owner() && t.id===t.p.order?.orderId;
  const valid=(t,v)=>v===version && active() && owns(t);
  function persist(t){
    if (owns(t) && !t.p.finished && t.p.fingerprint)
      marker([t.p.fingerprint,t.retryAt,t.failures].join('|'));
  }
  function pause(){
    version++;
    clearTimeout(timer);
    timer=undefined;
  }
  function close(){
    pause();
    track=null;
    marker(null);
    clear();
  }
  function schedule(ms){
    clearTimeout(timer);
    const v=version;
    timer=setTimeout(()=>{
      if (v!==version) return;
      timer=undefined;
      void wake();
    },Math.min(ms,2147483647));
  }
  async function wake(){
    const v=version, t=track;
    if (!valid(t,v) || t.p.finished) return;
    const p=t.p, now=Date.now();
    if (now<t.retryAt) {
      if (timer===undefined) schedule(t.retryAt-now);
      return;
    }
    if (t.flight) {
      // Only the most recent foreground view may resume after this read settles.
      if (t.flight.version!==v) t.flight.resume=()=>{if (valid(t,v)) void wake();};
      return;
    }
    if (now-t.last<450) {
      if (timer===undefined) schedule(450-(now-t.last));
      return;
    }
    clearTimeout(timer);
    timer=undefined;
    t.last=now;
    const flight=t.flight={version:v};
    try {
      if (p.match) {
        const history=await read(ordersPath(p.wallet));
        if (!valid(t,v)) return;
        const matches=await Promise.all(history.map(o=>fingerprint(p.wallet,o)));
        if (!valid(t,v)) return;
        const order=history[matches.indexOf(p.match)];
        if (!order) return close();
        const sku=p.config.chestMall.skus.find(s=>s.skuId===order.skuId);
        if (!sku) return close();
        t.id=order.orderId;
        Object.assign(p,{sku,order,match:null});
      }
      // Only a private snapshot can opt this order into bounded one-shot waits.
      // Always fall back to the ordinary read after a disconnect or version conflict.
      const after=t.after;
      t.after=0;
      const item=await read(deliveryPath(t.id)+(after?'?after='+after:''));
      if (!valid(t,v)) return;
      const state=deliveryState(item,p);
      const rank=item.deliveryVersion;
      if (rank!==undefined) {
        const expected=['checking','paid','sending','credit','done'].indexOf(state)+1;
        requireThat(!expected || (rank===expected && rank>=(t.latest||0)), 'STALE_DELIVERY');
        t.latest=rank;
        if (expected>0 && rank<5 && Date.now()-p.start<30000 &&
            (rank!==after || Date.now()-now>=2000))
          t.after=rank;
      }
      const recovered=t.failures || t.retryAt;
      t.failures=t.retryAt=0;
      p.finished=!pending.has(state);
      p.state=state;
      p.item=item;
      if (p.finished) marker(null);
      else if (recovered) persist(t);
      p.offline=false;
      paint(p,state==='done' && p.live);
      changed(item,p.finished);
    } catch (e) {
      if (!owns(t)) return;
      if (['SESSION_CHANGED','AUTH_REQUIRED','FORBIDDEN','ORDER_NOT_FOUND'].includes(e.code) ||
          [401,403,404].includes(e.status)) {
        if (!valid(t,v)) return;
        close();
        invalid();
        return;
      }
      // Retry-After belongs to the order, even if this view has been suspended.
      const at=Date.now();
      const until=Number.isFinite(e.retryAt) && e.retryAt>at ? e.retryAt : 0;
      const seconds=Number.isFinite(e.retryAfterSec) && e.retryAfterSec>0 ? e.retryAfterSec : 0;
      const limited=e.status===429 || e.code==='RATE_LIMITED';
      if (!limited && !until && !seconds && !valid(t,v)) return;
      const delay=seconds || (limited && !until ? 60 : 0);
      t.retryAt=Math.max(t.retryAt,until,at+delay*1000,at+pollDelay(at-p.start,++t.failures));
      persist(t);
      if (!valid(t,v)) return;
      p.offline=true;
      paint(p,false,true);
    } finally {
      t.flight=null;
      if (!p.finished && valid(t,v)) {
        const time=Date.now();
        schedule(t.failures ? Math.max(0,t.retryAt-time) :
          t.after ? Math.max(0,450-(time-t.last)) :
            Math.max(450,pollDelay(time-p.start)-(time-t.last)));
      } else flight.resume?.();
    }
  }
  function arm(purchase){
    close();
    const p={live:true,...purchase,start:Date.now(),state:'checking'};
    const t=begin(p);
    void fingerprint(p.wallet,p.order).then(value=>{
      p.fingerprint=value;
      persist(t);
    }).catch(()=>{});
    return ()=>{
      if (!owns(t) || !active() || p.finished) return;
      paint(p,false);
      void wake();
    };
  }
  function restore(config){
    if (track || !owner() || !session() || !config?.chestMall?.skus) return;
    const [match,until,count]=(marker()||'').split('|');
    if (!match) return;
    const p={live:false,wallet:owner(),start:Date.now(),match,fingerprint:match,config,state:'checking'};
    const t=begin(p,Number(until)||0,Number(count)||0);
    paint(p,false,Date.now()<t.retryAt);
    void wake();
  }
  return {arm,restore,wake,pause,close,current:()=>track?.p};
}

export function renderDelivery(panel,p,t,close,animate,offline) {
  const {sku,state,item:o}=p;
  const labels={
    checking:t('付款核验中','Verifying payment'),paid:t('付款已确认','Payment confirmed'),
    sending:t('A9 发放中','Sending A9'),credit:t('A9 已实收','A9 received'),
    done:t('冲关卡已入库','Cards in Vault'),review:t('等待核验','Under review'),
  };
  const label=labels[state]||orderState(o,t);
  const done=state==='done', credit=done||state==='credit';
  const make=(tag,cls,text)=>{
    const el=document.createElement(tag);
    el.className=cls;
    if (text) el.textContent=text;
    return el;
  };
  const note=offline ? t('连接暂缓，将自动重查原单。','Reconnecting to this order.') :
    state==='credit' ? t('正在核对赠卡入库记录。','Verifying your card deposit.') :
    done ? '' : t('请勿重复付款。','Do not pay again.');
  const signature=[state,!!offline,t('zh','en'),o?.status,o?.inboundTxHash,o?.payoutTxHash].join('/');
  if (panel.dataset.state===state && panel.signature===signature) return;
  panel.signature=signature;
  panel.dataset.state=state;
  const dismiss=make('button','moment-close');
  dismiss.setAttribute('aria-label',t('关闭跟踪','Close tracking'));
  dismiss.innerHTML=icon('x',18);
  dismiss.onclick=close;
  const title=make('h2','',label);
  title.setAttribute('role','status');
  const header=make('div','instant-heading');
  const art=make('div','instant-sku');
  if (sku) {
    art.dataset.metal=sku.tier;
    art.innerHTML='<i class="m-chest-art"></i>';
  }
  const info=make('div','');
  info.append(make('small','',sku?t(sku.zh,sku.en):t('宝箱订单','Chest order')),title);
  header.append(art,info,dismiss);
  panel.replaceChildren(header);
  if (animate) panel.append(stage(o.issuedCards.slice(0,3).map(c=>c.tier),sku.tier));
  const assets=make('dl','instant-assets');
  function asset(label,value,ok){
    assets.append(make('dt','',label),make('dd',ok?'received':'',value));
  }
  const waiting=t('待核验','Pending');
  asset(t('A9 实收','A9 received'),credit ? a9Display(o.totalA9Raw).text+' A9' : waiting,credit);
  const counts=new Map();
  if(done) for(const {tier} of o.issuedCards) counts.set(tier,(counts.get(tier)||0)+1);
  asset(t('冲关卡','Cards'),done?[...counts].map(([tier,n])=>tier+' × '+n).join(' · '):waiting,done);
  panel.append(assets);
  if (note) panel.append(make('p','instant-note',note));
  if (o?.inboundTxHash && ['paid','sending','credit','done'].includes(state))
    panel.insertAdjacentHTML('beforeend',reference(t,t('付款回执','Payment'),'tx',o.inboundTxHash));
  if (credit) panel.insertAdjacentHTML('beforeend',reference(t,t('实收回执','A9 receipt'),'tx',o.payoutTxHash));
  const vault=make('a','btn '+(done?'primary':''),t('查看金库','View Vault'));
  vault.href='#/rewards?view=orders';
  vault.onclick=()=>{if(done)close();else panel.classList.add('compact');};
  panel.append(vault);
  const fold=make('button','instant-fold',t('收起或展开','Collapse or expand'));
  fold.onclick=()=>{
    const small=panel.classList.toggle('compact');
    fold.setAttribute('aria-expanded',String(!small));
  };
  header.append(fold);
  if (done) panel.classList.remove('compact');
  fold.setAttribute('aria-expanded',String(!panel.classList.contains('compact')));
}
