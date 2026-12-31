import {markRealm} from '../js/realm-art.js';
// Read-only by construction. No wallet provider, create, retry-payment or signing capability.
import {realmCards,realmReward} from '../js/realm-rewards.js';
import {isBlind,validQuantity,boxQuote,blindResult,orderSku} from '../js/blind-box.js';
import {deliveryPath, ordersPath, orderState} from './checkout.js';
import {mainnetKey, requireThat} from './client.js';
import {creditSku, cardsMatch, receiptCards, stage} from './milestones.js';
import {element} from './workbench.js';
import {reference} from './verification.js';
import {a9Display,raw} from '../js/money.js';
import {icon, reduce} from '../js/primitives.js';

const pending = new Set(['checking','paid','sending','credit','review','refund']);
export function deliveryState(o, purchase) {
  const {wallet,order,config,sku}=purchase;
  requireThat(o?.orderId===order.orderId && o.network==='mainnet' && o.skuId===sku.skuId &&
    mainnetKey(o.walletAddress)===wallet,'SESSION_CHANGED');
  if (['CANCELLED','EXPIRED','REFUNDED'].includes(o.status)) return 'closed';
  if (['REFUND_PENDING','REFUND_SENT'].includes(o.status)) return 'refund';
  if (o.refundTonNano!=='0' || o.memo!=='buy:'+o.orderId || o.quoteState!=='LOCKED' ||
      ['payTo','payTonNano','expiresAt'].some(k=>order[k]!==o[k])) return 'review';
  if (o.quantity!==order.quantity) return 'review';
  if (o.quantity!==undefined) {
    if (!isBlind(sku) || !validQuantity(o.quantity)) return 'review';
    const quote=boxQuote(sku,o.quantity);
    if (o.chestRewardVersion!==sku.chestRewardVersion || o.blindReward!=null ||
        o.baseA9Raw!==String(BigInt(sku.baseA9Raw)*BigInt(o.quantity)) ||
        o.tonNano!==String(quote.priceNano) || o.deliveryFeeNano!==String(sku.deliveryFeeNano) ||
        o.payTonNano!==String(quote.totalPayNano) ||
        o.openedCount!==o.quantity && (o.totalA9Raw!==o.baseA9Raw || o.bonusA9Raw!=='0')) return 'review';
  } else if (isBlind(sku)) {
    // A pending snapshot carries the floor. Only the verified draw may change
    // it, and a later response may never replace an already observed result.
    if (o.chestRewardVersion!==sku.chestRewardVersion || o.baseA9Raw!==String(sku.baseA9Raw) ||
        o.tonNano!==String(sku.priceNano) || o.deliveryFeeNano!==String(sku.deliveryFeeNano) ||
        o.payTonNano!==String(sku.totalPayNano) ||
        order.blindReward && (!blindResult(order,sku) || order.totalA9Raw!==o.totalA9Raw || !o.blindReward ||
          order.blindReward.rewardId!==o.blindReward.rewardId) ||
        (o.blindReward ? o.status==='PENDING_PAYMENT' || !blindResult(o,sku) :
          o.bonusRolled!==false || o.blindReward!==null || o.totalA9Raw!==o.baseA9Raw || o.bonusA9Raw!=='0' || o.cardQuotaA9Raw!==null)) return 'review';
  } else if (order.totalA9Raw!==o.totalA9Raw) return 'review';
  if (o.status==='PENDING_PAYMENT' && !o.inboundTxHash) return 'checking';
  if (!/^(?:[a-f\d]{64}|[a-z\d+/_-]{43}=?)$/i.test(o.inboundTxHash||'')) return 'review';
  if (o.quantity!==undefined) {
    // The batch receipt proves storage only. Actual amounts and delivery
    // confirmations come exclusively from the authenticated boxes endpoint.
    if (!['BOX_STORED','COMPLETED'].includes(o.status) || o.bonusRolled!==true ||
        o.paymentAvailable!==false || !Number.isInteger(o.openedCount) || o.openedCount<0 ||
        !Number.isInteger(o.sealedCount) || o.sealedCount<0 || o.sealedCount+o.openedCount!==o.quantity ||
        (o.status==='COMPLETED' && o.sealedCount)) return 'review';
    return 'stored';
  }
  if (o.status==='PAYMENT_CONFIRMED') return 'paid';
  if (['PAYOUT_PENDING','PAYOUT_SENT'].includes(o.status)) return 'sending';
  const credited=creditSku(o,wallet,{config,skus:[sku]});
  if (!credited) return 'review';
  return cardsMatch(o,credited) ? 'done' : 'credit';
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
  // The structured field also accepts fractional seconds. The header is
  // either an integer or a GMT date. Never accept an infinite delay.
  function positive(value,format) {
    if (typeof value==='string' && format.test(value.trim())) value=Number(value);
    return Number.isFinite(value) && value>0 ? value : 0;
  }
  let seconds=positive(e?.retryAfterSec,/^\d+(?:\.\d+)?$/);
  if (!seconds) {
    const header=e?.retryAfter ?? e?.headers?.get?.('retry-after');
    seconds=positive(header,/^\d+$/);
    if (typeof header==='string' && / GMT$/.test(header.trim())) {
      const date=Date.parse(header.trim());
      if (date>now) seconds=Math.ceil((date-now)/1000);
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
    const flight = { uiVersion: v, resume: null };
    b.inFlight = flight;
    try {
      if (p.match) {
        const history = await read(ordersPath(p.wallet));
        if (!renderValid(b, v)) return;
        // Bound concurrent digests and stop as soon as this tab's order
        // matches. Session and view checks still follow every async read.
        requireThat(Array.isArray(history));
        let order;
        for (let i=0;i<history.length && !order;i+=32) {
          const batch=history.slice(i,i+32);
          const matches=await Promise.all(batch.map(o=>fingerprint(p.wallet,o)));
          if (!renderValid(b,v)) return;
          order=batch[matches.indexOf(p.match)];
        }
        if (!order) return close();
        const sku = orderSku(p.config,order.skuId);
        if (!sku) return close();
        b.orderId = order.orderId;
        b.key = businessKey(b.wallet, order.orderId, null);
        Object.assign(p, { sku, order, match: null });
      }
      const item = await read(deliveryPath(b.orderId));
      if (!renderValid(b, v)) return;
      const state = deliveryState(item, p);
      if (['paid','sending','credit','done'].includes(state) && item.blindReward && !p.order.blindReward) p.order=item;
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

  function follow(b) {
    return () => {
      if (!ownsBusiness(b) || !active() || b.finished) return;
      paint(b.p, false, b.p.offline || Date.now() < b.retryAt);
      void wake();
    };
  }

  function arm(purchase) {
    const nextOrderId = purchase?.order?.orderId || null;
    const nextKey = businessKey(purchase?.wallet, nextOrderId, null);
    // 同一 session + wallet + order 未完成时复用现有业务状态，防止重入清零 retryAt 或并发重复请求。
    if (business && !business.cancelled && !business.finished &&
        business.session === session() && business.wallet === owner() &&
        business.key === nextKey && nextOrderId) {
      business.p.config = purchase.config;
      business.p.sku = purchase.sku;
      business.p.order = purchase.order;
      return follow(business);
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
    return follow(b);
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
  const stored=state==='stored', done=state==='done', credit=done||state==='credit';
  const refund=state==='refund'||state==='closed' && o?.status==='REFUNDED';
  const unopened=stored && o.sealedCount>0;
  const labels={
    stored:unopened?t('秘境已入库','Realms in Vault'):t('秘境已开启','Realms opened'),
    checking:t('正在确认付款','Verifying payment'),paid:t('付款已确认','Payment confirmed'),
    sending:t('A9 发放中','Sending A9'),credit:t('A9 已到账','A9 received'),
    done:t('冲关卡已入库','Cards in Vault'),review:t('等待确认','Under review'),
  };
  const label=labels[state]||orderState(o,t);
  const make=(tag,cls,text)=>element(tag,cls,text||null);
  const remainSec = p?.retryAt > Date.now() ? Math.ceil((p.retryAt - Date.now()) / 1000) : 0;
  const note=(offline || remainSec > 0)
    ? (remainSec > 0
        ? t('查询太频繁，约 '+remainSec+' 秒后自动查询原订单。请勿重复付款。','Too many requests. Rechecking this order in '+remainSec+'s. Do not pay again.')
        : t('正在重新连接，稍后自动查询原订单。请勿重复付款。','Reconnecting to this order. Do not pay again.')) :
    state==='credit' ? t('正在确认赠卡是否已放入金库。','Checking for your cards in the Vault.') :
    unopened ? t('可随时开启，不再收取发货费。','Open anytime at no extra charge.') :
    stored ? t('在「我的秘境」核对每个秘境的到账进度。','Check each receipt in My realms.') :
    done ? '' : t('请勿重复付款。','Do not pay again.');
  const signature=[state,!!(offline || remainSec > 0),remainSec > 0 ? 'wait:'+remainSec : '',t('zh','en'),
    o?.status,o?.openedCount,o?.refundTonNano,o?.inboundTxHash,o?.payoutTxHash].join('/');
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
    markRealm(art,sku.skuId);
    art.innerHTML='<i class="m-chest-art"></i>';
  }
  const info=make('div','');
  info.append(make('small','',sku?t(sku.zh,sku.en):t('购买订单','Purchase order')),title);
  header.append(art,info,dismiss);
  const focused=panel.contains(document.activeElement) ? document.activeElement : null;
  panel.replaceChildren(header);
  if (animate) {
    const faces=isBlind(sku) ? receiptCards(o).map(([tier])=>tier).sort() : o.issuedCards.slice(0,3).map(c=>c.tier);
    panel.append(stage(faces,sku.tier,sku.skuId));
  }
  const assets=make('dl','instant-assets');
  function asset(label,value,ok){
    assets.append(make('dt','',label),make('dd',ok?'received':'',value));
  }
  const waiting=t('待确认','Pending');
  const result=credit && blindResult(o,sku);
  if (refund) {
    // A recorded refund does not prove the customer's wallet was credited.
    const amount=o?.refundTonNano;
    asset(t('退款金额','Refund amount'),typeof amount==='string' && /^[1-9]\d{0,38}$/.test(amount)?raw(amount)+' GRAM':waiting,false);
  } else if (stored) {
    asset(t('本单未开 / 总数','Sealed / total'),o.sealedCount+' / '+o.quantity,true);
  } else if (done && result) {
    panel.insertAdjacentHTML('beforeend',realmReward(t,result.reward.a9Raw,result.reward.cards));
  } else if (state!=='closed') {
    asset(t('A9 实收','A9 received'),credit ? a9Display(o.totalA9Raw).text+' A9' : waiting,credit);
    if (done) {
      const summary=make('dd','received');
      summary.innerHTML=realmCards(receiptCards(o).map(([tier,count])=>({tier,count})));
      assets.append(make('dt','',t('冲关卡','Cards')),summary);
    } else asset(t('冲关卡','Cards'),waiting,false);
  }
  if (result) {
    asset(t('保底 + 加赠','Min + bonus'),a9Display(o.baseA9Raw).text+' + '+a9Display(o.bonusA9Raw).text+' A9');
    if (done) {
      asset(t('卡面合计','Card value'),a9Display(o.cardQuotaA9Raw).text+' A9');
      asset(t('本次奖励单轮可锁','Max stake from this realm'),a9Display(result.stakeRaw).text+' A9');
    }
  }
  if (assets.childElementCount) panel.append(assets);
  if (note) panel.append(make('p','instant-note',note));
  if (o?.inboundTxHash && ['stored','paid','sending','credit','done'].includes(state))
    panel.insertAdjacentHTML('beforeend',reference(t,t('付款记录','Payment'),'tx',o.inboundTxHash));
  if (credit) panel.insertAdjacentHTML('beforeend',reference(t,t('到账记录','A9 receipt'),'tx',o.payoutTxHash));
  if (refund && o?.payoutTxHash) panel.insertAdjacentHTML('beforeend',reference(t,t('退款记录','Refund record'),'tx',o.payoutTxHash));
  const vault=make('a','btn '+(done?'primary':''),stored?t('我的秘境','My realms'):t('查看金库','View Vault'));
  vault.href=stored?'#/rewards?view=boxes':'#/rewards?view=orders';
  panel.append(vault);
  const fold=make('button','instant-fold',t('收起或展开','Collapse or expand'));
  vault.onclick=()=>{if(done || stored)close();else setCompact(panel,true);};
  fold.onclick=()=>setCompact(panel,!panel.classList.contains('compact'));
  header.append(fold);
  if (done || stored) panel.classList.remove('compact');
  fold.setAttribute('aria-expanded',String(!panel.classList.contains('compact')));
  // Keep keyboard navigation stable when a delivery poll replaces the controls.
  if (focused?.matches('.instant-fold')) fold.focus({preventScroll:true});
  else if (focused?.matches('.moment-close')) dismiss.focus({preventScroll:true});
  else if (focused?.matches('a.btn')) vault.focus({preventScroll:true});
}
