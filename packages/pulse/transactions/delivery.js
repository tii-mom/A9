// Read-only by construction. No wallet provider, create, retry-payment or signing capability.
import {deliveryPath, ordersPath, orderState} from './checkout.js';
import {mainnetKey, requireThat} from './client.js';
import {creditSku, shareableSku, stage} from './milestones.js';
import {element} from './workbench.js';
import {reference} from './verification.js';
import {a9Display} from '../js/money.js';
import {icon, reduce} from '../js/primitives.js';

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

function parseRetryDirective(e, now) {
  // 解析 429 / Retry-After 指令，兼容 retryAt、retryAfterSec、retryAfter 及响应头。
  const until = Number.isFinite(e?.retryAt) && e.retryAt > now ? e.retryAt : 0;
  let seconds = 0;
  const rawSec = e?.retryAfterSec;
  if (typeof rawSec === 'number' && Number.isFinite(rawSec) && rawSec > 0) {
    seconds = rawSec;
  } else if (typeof rawSec === 'string' && /^\d+(?:\.\d+)?$/.test(rawSec.trim())) {
    const parsed = Number(rawSec.trim());
    if (Number.isFinite(parsed) && parsed > 0) seconds = parsed;
  }
  if (!seconds) {
    const rawHeader = e?.retryAfter ?? e?.headers?.get?.('retry-after');
    if (typeof rawHeader === 'number' && Number.isFinite(rawHeader) && rawHeader > 0) {
      seconds = rawHeader;
    } else if (typeof rawHeader === 'string') {
      const trimmed = rawHeader.trim();
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) seconds = parsed;
      } else if (/ GMT$/.test(trimmed)) {
        const parsedAt = Date.parse(trimmed);
        if (Number.isFinite(parsedAt) && parsedAt > now) {
          seconds = Math.ceil((parsedAt - now) / 1000);
        }
      }
    }
  }
  const limited = e?.status === 429 || e?.code === 'RATE_LIMITED';
  return { limited, until, seconds };
}

function businessKey(wallet, orderId, match) {
  return [wallet || '', orderId || match || ''].join('|');
}

export function deliveryObserver({read, owner, session, active, changed, invalid, paint, clear, refreshCountdown}) {
  // 业务状态与 UI version 严格分离：
  // 1) uiVersion 仅用于丢弃过期视图渲染结果，绝不决定 retryAt / failures / inFlight / marker 是否有效。
  // 2) business 保存独立业务重试状态与 wallet+order 归属，仅在显式取消、切单、登出或终态时清理。
  let business = null;
  let timer = undefined;
  let timerTarget = 0;
  let uiVersion = 0;
  let flightSeq = 0;

  function createBusiness(p, retryAt = 0, failures = 0, storedMarker = null) {
    const orderId = p.order?.orderId || null;
    const b = {
      key: businessKey(p.wallet, orderId, p.match),
      wallet: p.wallet,
      orderId,
      session: session(),
      retryAt: Number.isFinite(retryAt) && retryAt > 0 ? retryAt : 0,
      failures: Number.isFinite(failures) && failures > 0 ? failures : 0,
      inFlight: null,
      marker: storedMarker || p.fingerprint || null,
      lastAttemptAt: -Infinity,
      finished: false,
      cancelled: false,
      p,
    };
    p.retryAt = b.retryAt;
    p.failures = b.failures;
    business = b;
    return b;
  }

  // 仅校验业务归属（未取消、同会话、同钱包、同订单），不依赖 uiVersion 或前后台可见性。
  const ownsBusiness = b => Boolean(
    b && !b.cancelled && b === business && b.session && b.session === session() &&
    b.wallet === owner() && b.orderId === (b.p.order?.orderId || null)
  );
  // 仅用于控制视图渲染与结果提交，不控制业务层 Retry-After 记录。
  const renderValid = (b, v) => v === uiVersion && active() && ownsBusiness(b);

  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
    timerTarget = 0;
  }

  function persistBusiness(b) {
    if (!ownsBusiness(b) || b.finished || b.p.finished) return;
    const token = b.marker || b.p.fingerprint;
    if (!token) return;
    b.marker = token;
    marker([token, b.retryAt, b.failures].join('|'));
  }

  function clearBusinessState() {
    if (business) {
      business.cancelled = true;
      business.inFlight = null;
      business.marker = null;
      business.retryAt = 0;
      business.failures = 0;
      business = null;
    }
    marker(null);
  }

  function pause() {
    // 切后台仅递增 uiVersion 并取消前台定时器，绝不销毁 business 或清理 inFlight/retryAt。
    uiVersion++;
    clearTimer();
  }

  function close() {
    // 显式取消、退出或切换订单时，显式清理业务状态与持久 marker，不依赖 uiVersion 偶然清理。
    pause();
    clearBusinessState();
    clear();
  }

  function schedule(ms, targetAt = Date.now() + Math.max(0, ms)) {
    clearTimer();
    const wait = Math.max(0, Math.min(ms, 2147483647));
    const scheduledVersion = uiVersion;
    timerTarget = targetAt;
    timer = setTimeout(() => {
      if (scheduledVersion !== uiVersion) return;
      timer = undefined;
      timerTarget = 0;
      void wake();
    }, wait);
  }

  async function wake() {
    const v = uiVersion;
    const b = business;
    if (!renderValid(b, v) || b.finished || b.p.finished) return;
    const p = b.p;
    const now = Date.now();
    // 切回前台或再次唤醒时，先检查独立业务状态 retryAt；未到期则只恢复倒计时，绝不发请求。
    if (now < b.retryAt) {
      p.retryAt = b.retryAt;
      p.failures = b.failures;
      p.offline = true;
      if (timer === undefined || timerTarget < b.retryAt) {
        schedule(b.retryAt - now, b.retryAt);
      }
      return;
    }
    // 同一个 wallet + order 已有飞行中请求：严禁并发重复请求，只挂接最新前台版本续接。
    if (b.inFlight) {
      if (b.inFlight.uiVersion !== v) {
        b.inFlight.resume = () => {
          if (!renderValid(b, v)) return;
          // A rate limit can arrive after the new view has restored its panel.
          // Refresh the countdown without replaying the stale delivery result.
          if (Date.now() < b.retryAt) refreshCountdown?.();
          void wake();
        };
      }
      return;
    }
    if (now - b.lastAttemptAt < 450) {
      const wait = 450 - (now - b.lastAttemptAt);
      if (timer === undefined || timerTarget < now + wait) {
        schedule(wait, now + wait);
      }
      return;
    }
    clearTimer();
    b.lastAttemptAt = now;
    const flight = { token: ++flightSeq, uiVersion: v, resume: null };
    b.inFlight = flight;
    try {
      if (p.match) {
        const history = await read(ordersPath(p.wallet));
        if (!renderValid(b, v)) return;
        const matches = await Promise.all(history.map(o => fingerprint(p.wallet, o)));
        if (!renderValid(b, v)) return;
        const order = history[matches.indexOf(p.match)];
        if (!order) return close();
        const sku = p.config.chestMall.skus.find(s => s.skuId === order.skuId);
        if (!sku) return close();
        b.orderId = order.orderId;
        b.key = businessKey(b.wallet, order.orderId, null);
        Object.assign(p, { sku, order, match: null });
      }
      const item = await read(deliveryPath(b.orderId));
      if (!renderValid(b, v)) return;
      const state = deliveryState(item, p);
      const recovered = b.failures || b.retryAt;
      b.failures = 0;
      b.retryAt = 0;
      b.finished = !pending.has(state);
      p.retryAt = 0;
      p.failures = 0;
      p.finished = b.finished;
      p.state = state;
      p.item = item;
      if (b.finished) {
        b.marker = null;
        marker(null);
      } else if (recovered) {
        persistBusiness(b);
      }
      p.offline = false;
      paint(p, state === 'done' && p.live);
      changed(item, b.finished);
    } catch (e) {
      // 仅校验业务归属；即使 uiVersion 已过期（切过后台/前台），也绝不丢弃 429 Retry-After。
      if (!ownsBusiness(b)) return;
      if (['SESSION_CHANGED', 'AUTH_REQUIRED', 'FORBIDDEN', 'ORDER_NOT_FOUND'].includes(e?.code) ||
          [401, 403, 404].includes(e?.status)) {
        if (!renderValid(b, v)) return;
        close();
        invalid();
        return;
      }
      const at = Date.now();
      const { limited, until, seconds } = parseRetryDirective(e, at);
      if (!limited && !until && !seconds && !renderValid(b, v)) return;
      const delay = seconds || (limited && !until ? 60 : 0);
      b.failures += 1;
      b.retryAt = Math.max(
        b.retryAt,
        until,
        at + delay * 1000,
        at + pollDelay(at - p.start, b.failures)
      );
      p.retryAt = b.retryAt;
      p.failures = b.failures;
      p.offline = true;
      persistBusiness(b);
      // UI version 仅决定是否渲染当前视图；过期视图不触发渲染，但业务冷却已持久化生效。
      if (!renderValid(b, v)) return;
      paint(p, false, true);
    } finally {
      if (b.inFlight === flight) b.inFlight = null;
      if (!b.finished && !p.finished && renderValid(b, v)) {
        const time = Date.now();
        const delayMs = b.failures
          ? Math.max(0, b.retryAt - time)
          : Math.max(450, pollDelay(time - p.start) - (time - b.lastAttemptAt));
        schedule(delayMs, time + delayMs);
      } else if (ownsBusiness(b)) {
        flight.resume?.();
      }
    }
  }

  function arm(purchase) {
    const nextOrderId = purchase?.order?.orderId || null;
    const nextKey = businessKey(purchase?.wallet, nextOrderId, null);
    // 同一 session + wallet + order 未完成时复用现有业务状态，防止重入清零 retryAt 或并发重复请求。
    if (business && !business.cancelled && !business.finished &&
        business.session === session() && business.wallet === owner() &&
        business.key === nextKey && nextOrderId) {
      const existing = business;
      existing.p.config = purchase.config;
      existing.p.sku = purchase.sku;
      existing.p.order = purchase.order;
      return () => {
        if (!ownsBusiness(existing) || !active() || existing.finished) return;
        paint(existing.p, false, existing.p.offline || Date.now() < existing.retryAt);
        void wake();
      };
    }
    // 切换订单或开启新购买：显式清理旧业务状态与 marker。
    close();
    const p = { live: true, ...purchase, start: Date.now(), state: 'checking', retryAt: 0, failures: 0 };
    const b = createBusiness(p);
    void fingerprint(p.wallet, p.order).then(value => {
      if (!ownsBusiness(b) || b.finished) return;
      p.fingerprint = value;
      b.marker = value;
      persistBusiness(b);
    }).catch(() => {});
    return () => {
      if (!ownsBusiness(b) || !active() || b.finished) return;
      paint(p, false, p.offline || Date.now() < b.retryAt);
      void wake();
    };
  }

  function restore(config) {
    if (business || !owner() || !session() || !config?.chestMall?.skus) return;
    const [match, until, count] = (marker() || '').split('|');
    if (!match) return;
    const retryAt = Number(until) || 0;
    const failures = Number(count) || 0;
    const p = {
      live: false,
      wallet: owner(),
      start: Date.now(),
      match,
      fingerprint: match,
      config,
      state: 'checking',
      offline: Date.now() < retryAt,
      retryAt,
      failures,
    };
    const b = createBusiness(p, retryAt, failures, match);
    paint(p, false, Date.now() < b.retryAt);
    void wake();
  }

  function state() {
    if (!business) return null;
    return {
      wallet: business.wallet,
      orderId: business.orderId,
      retryAt: business.retryAt,
      failures: business.failures,
      inFlight: Boolean(business.inFlight),
      marker: business.marker,
      finished: business.finished,
      uiVersion,
    };
  }

  return { arm, restore, wake, pause, close, current: () => business?.p, state };
}

// Move only the live panel. Avoid snapshots of receipts and never delay
// status updates or navigation for an animation.
function stopFold(panel) {
  panel.getAnimations?.().find(a=>a.id==='a9-receipt')?.cancel();
}

function setCompact(panel,small) {
  const motion=panel.animate && !reduce?.matches && !document.hidden;
  const before=motion && panel.getBoundingClientRect();
  stopFold(panel);
  panel.classList.toggle('compact',small);
  panel.querySelector('.instant-fold')?.setAttribute('aria-expanded',String(!small));
  if (!before?.width) return;
  const after=panel.getBoundingClientRect();
  if (!after.width) return;
  const x=before.right-after.right, y=before.top-after.top;
  const crop=Math.max(0,after.height-before.height);
  const move=panel.animate([
    {transform:`translate(${x}px,${y}px) scaleX(${before.width/after.width})`,
     clipPath:`inset(0 0 ${crop}px round 32px)`},
    {transform:'none',clipPath:'inset(0 round 25px)'}
  ],{id:'a9-receipt',duration:320,easing:'cubic-bezier(.2,.78,.2,1)'});
  // CSS cannot stop a running Web Animation. Listen only during this fold.
  const stop=event=>{if(event.matches) move.cancel();};
  reduce?.addEventListener?.('change',stop);
  move.oncancel=move.onfinish=()=>reduce?.removeEventListener?.('change',stop);
}

export function expandDelivery(panel) {
  if (panel.classList.contains('compact')) setCompact(panel,false);
}

export function renderDelivery(panel,p,t,close,animate,offline) {
  const {sku,state,item:o}=p;
  const labels={
    checking:t('正在确认付款','Verifying payment'),paid:t('付款已确认','Payment confirmed'),
    sending:t('A9 发放中','Sending A9'),credit:t('A9 已到账','A9 received'),
    done:t('冲关卡已入库','Cards in Vault'),review:t('等待确认','Under review'),
  };
  const label=labels[state]||orderState(o,t);
  const done=state==='done', credit=done||state==='credit';
  const make=(tag,cls,text)=>element(tag,cls,text||null);
  const remainSec = p?.retryAt > Date.now() ? Math.ceil((p.retryAt - Date.now()) / 1000) : 0;
  const note=(offline || remainSec > 0)
    ? (remainSec > 0
        ? t('查询太频繁，约 '+remainSec+' 秒后自动查询原订单。请勿重复付款。','Too many requests. Rechecking this order in '+remainSec+'s. Do not pay again.')
        : t('正在重新连接，稍后自动查询原订单。请勿重复付款。','Reconnecting to this order. Do not pay again.')) :
    state==='credit' ? t('正在确认赠卡是否已放入金库。','Checking for your cards in the Vault.') :
    done ? '' : t('请勿重复付款。','Do not pay again.');
  const signature=[state,!!(offline || remainSec > 0),remainSec > 0 ? 'wait:'+remainSec : '',t('zh','en'),o?.status,o?.inboundTxHash,o?.payoutTxHash].join('/');
  if (panel.dataset.state===state && panel.signature===signature) return;
  stopFold(panel);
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
  const focused=panel.contains(document.activeElement) ? document.activeElement : null;
  panel.replaceChildren(header);
  if (animate) panel.append(stage(o.issuedCards.slice(0,3).map(c=>c.tier),sku.tier));
  const assets=make('dl','instant-assets');
  function asset(label,value,ok){
    assets.append(make('dt','',label),make('dd',ok?'received':'',value));
  }
  const waiting=t('待确认','Pending');
  asset(t('A9 实收','A9 received'),credit ? a9Display(o.totalA9Raw).text+' A9' : waiting,credit);
  const counts=new Map();
  if(done) for(const {tier} of o.issuedCards) counts.set(tier,(counts.get(tier)||0)+1);
  asset(t('冲关卡','Cards'),done?[...counts].map(([tier,n])=>tier+' × '+n).join(' · '):waiting,done);
  panel.append(assets);
  if (note) panel.append(make('p','instant-note',note));
  if (o?.inboundTxHash && ['paid','sending','credit','done'].includes(state))
    panel.insertAdjacentHTML('beforeend',reference(t,t('付款记录','Payment'),'tx',o.inboundTxHash));
  if (credit) panel.insertAdjacentHTML('beforeend',reference(t,t('到账记录','A9 receipt'),'tx',o.payoutTxHash));
  const vault=make('a','btn '+(done?'primary':''),t('查看金库','View Vault'));
  vault.href='#/rewards?view=orders';
  panel.append(vault);
  const fold=make('button','instant-fold',t('收起或展开','Collapse or expand'));
  vault.onclick=()=>{if(done)close();else setCompact(panel,true);};
  fold.onclick=()=>setCompact(panel,!panel.classList.contains('compact'));
  header.append(fold);
  if (done) panel.classList.remove('compact');
  fold.setAttribute('aria-expanded',String(!panel.classList.contains('compact')));
  // Keep keyboard navigation stable when a delivery poll replaces the controls.
  if (focused?.matches('.instant-fold')) fold.focus({preventScroll:true});
  else if (focused?.matches('.moment-close')) dismiss.focus({preventScroll:true});
  else if (focused?.matches('a.btn')) vault.focus({preventScroll:true});
}
