import {deliveryObserver,expandDelivery,renderDelivery} from './delivery.js';
import {workbench,element as el,billRow} from './workbench.js';
import {panel,newbieReceipt,chestReceipt,showNewbie,showFreeChest,showFusion,showReceipt,nextFusion,shareableSku} from './milestones.js';
import {buySummary} from '../js/live-market.js';
import {openPoster} from './poster.js';
import {supplyPanel} from './supply.js';
import {privateClient, reviewAndSend, requireThat, mainnetKey, friendlyWallet, shortWallet} from './client.js';
import {reviewOrder, deliveryPath, ordersPath, orderState, deliveryStep, checkoutAvailable, checkoutPricing} from './checkout.js';
import {renderCards} from './cards.js';
import {renderRound} from './round.js';
import {failureNotice} from './notices.js';
import {manualSafariReturn} from './return-policy.js';
import {readTelegramInitData, readLaunch, buildInviteLinks, chestLink} from './launch.js';
import {raw,fullAmount,a9Display,a9Line,overview} from '../js/money.js';
import {bindSheet,icon} from '../js/primitives.js';
import {walletButton, connectionFeedback, showAmount} from './controls.js';
import {dashboard, priceStatus, guide, guidePool, pricePanel, questFrame, resources} from './dashboard.js';
import {about, reference, foldedReference, bindReferenceIcons} from './verification.js';
import {privateView, marketTools, decodeChests, mountCatalog, catalogSummary, walletArt, vaultInventory, inventoryTiles, rewardDial, rewardProgress, face, newbieOffer, referralDrops} from './panels.js';

const surface = __A9_SURFACE__;
const mini = surface === 'mini';
// Defined by both build graphs. Use the build constant inline so dead branches
// (including the entire direct purchase state machine) are removed from Mini.
const channel = mini ? 'mini' : 'web';
// D-09: initData from hash -> query -> Telegram-injected window.Telegram.WebApp
// (no external SDK, no CSP change, never logged or persisted; re-read on sign-in).
let initData = mini ? readTelegramInitData() : '';
// D-14: invite attribution captured once from the launch URL. Kept in memory
// only, submitted after the wallet signs in (or as referrerId on an order).
let {pendingReferral, target} = readLaunch(undefined, initData);
let pendingChest = target?.chestId;
let pendingSku = target?.skuId;
let visit = 0, returnSku = null;
function forgetSelection() {
  visit++;
  pendingSku = returnSku = null;
}
let referralAttemptedWallet = null, referralStatus = '', attributionBusy = false;
// A link opened in an existing tab may change only the fragment. Never replace
// an earlier referral or write an attribution merely on hash navigation.
window.addEventListener('hashchange',()=>{
  forgetSelection();
  const {target:next, pendingReferral:referral} = readLaunch({hash:location.hash});
  if (!next) return;
  target = next;
  pendingChest = next.chestId;
  pendingSku = next.skuId;
  if (!me && !pendingReferral) pendingReferral = referral;
});
let settings = null;
const t = (zh,en) => document.documentElement.lang === 'en' ? en : zh;
const safari = manualSafariReturn(surface,navigator.userAgent);
const safariHint = () => t('iPhone Safari 无法自动返回，请在钱包确认后手动切回本页。',
  'On iPhone Safari, switch back to this tab after confirming in your wallet.');
const returnNote = () => safari ? safariHint() :
  t('在钱包确认后，若未自动返回，请切回本页。','If your wallet doesn’t bring you back, switch to this tab.');
const paymentNote = () => t('请到金库查看订单，切勿重复付款。','Check your Vault orders. Do not pay twice.');
function urlButton() {
  const button = el('button','url-copy',t('复制当前网址','Copy page link'));
  button.type = 'button';
  button.onclick = async event=>{
    // TonConnect dismisses the picker on a click outside its sheet.
    event.stopPropagation();
    // Never share launch credentials, invite IDs or unknown URL parameters.
    const route = location.hash.match(/^#\/(?:round|team|market(?:\/history)?|rewards)(?=\?|$)/)?.[0] || '#/round';
    button.textContent = await copyText(location.origin+'/'+route) ? t('已复制','Copied') : t('复制失败','Copy failed');
  };
  return button;
}
let me, sdk, render, busy = false, dialog;
let suspended = document.hidden, resumeVersion = 0, checkingSession = false;
let orderVersion = 0, resumeTimer, resumeAfter=0, resumeFailures=0, resumeFlight=null, masked = false;
const client = privateClient({surface, origin:location.origin, expired:reset, telegramInitData:()=>initData});
const canPay = config => (mini || window.top === window) && checkoutAvailable(config, channel);
const btn = (label,fn,style='') => {
  const b = el('button','btn '+style,label);
  b.type = 'button';
  b.onclick = ()=>run(fn);
  return b;
};
const box = (title,host) => {
  const section = el('section','panel tx-block');
  section.append(el('h2','',title));
  host.append(section);
  return section;
};
const row = (host,name,text,exact) => host.append(billRow(name,text ?? '—',exact));
const message = el('div','tx-status');
message.setAttribute('role','status');
document.body.append(message);
let noticeTimer, noticeOrder;
function say(text='',order) {
  noticeOrder = order;
  clearTimeout(noticeTimer);
  delete message.dataset.signing;
  message.classList.toggle('safari-return',safari && text === safariHint());
  message.textContent = text;
  if (safari && text === safariHint()) message.append(urlButton());
  const trade = text && !message.classList.contains('safari-return') &&
    document.querySelector('#app > .m-live > .m-subtabs')?.parentNode;
  if (trade) trade.after(message);
  else if (message.parentNode !== document.body) document.body.append(message);
  if (text) noticeTimer = setTimeout(()=>say(),text.includes(returnNote()) ? 16000 : 8000);
}
function failure(e) {
  const shared = failureNotice(e, t);
  if (shared) return shared;
  return t('操作未完成，请稍后重试。','Could not finish. Try again shortly.');
}
async function run(fn) {
  if (busy) return;
  // A wallet bridge can outlive this view. A detached action must never
  // clear a later action's lock or overwrite its status when it returns.
  const action = {};
  busy = action;
  say();
  try {
    const result = await fn();
    if (busy === action) say(typeof result === 'string' ? result : '',action.uncertainOrder);
  } catch(e) { if (busy === action) say(failure(e)); }
  finally { if (busy === action) busy = false; }
}
let snapshot, resumeVault;
function reset() {
  snapshot=null;
  resumeVault=null;
  forgetSelection();
  celebrations.length=0;
  for (const popup of document.querySelectorAll('dialog.moment[open]')) popup.close();
  stopOrders();
  resumeVersion++;
  checkingSession = false;
  suspended = document.hidden;
  delivery.close();
  clearTimeout(resumeTimer);
  resumeAfter=resumeFailures=0;
  resumeFlight=null;
  masked = false;
  client.clear();
  me = null;
  referralAttemptedWallet = null;
  referralStatus = '';
  dialog?.close();
  document.querySelector('#modal')?.close();
  render?.();
}
async function attributePendingReferral() {
  if (!pendingReferral || !me || attributionBusy) return;
  if (referralAttemptedWallet === me.walletKey) return;
  referralAttemptedWallet = me.walletKey;
  const attemptWallet = me.walletKey;
  const myCode = String(me.referralCode || '').toUpperCase();
  // Never submit our own invite code; the server also rejects self-referral.
  if (pendingReferral.code && pendingReferral.code === myCode) {
    pendingReferral = null;
    referralStatus = 'self';
    return;
  }
  attributionBusy = true;
  try {
    // Existing route: `startapp` for invite_<code> shapes, `ref` for a bare
    // 6-char code (a bare code is not a valid startapp value server-side).
    const body = pendingReferral.startapp
      ? {startapp: pendingReferral.startapp}
      : {ref: pendingReferral.ref || pendingReferral.code};
    const result = await client.post('/api/referral/attribution', body, crypto.randomUUID());
    if (me?.walletKey !== attemptWallet) return;
    pendingReferral = null;
    referralStatus = result?.referrerId ? (result.bound ? 'bound' : 'existing') : 'notbound';
  } catch (error) {
    if (me?.walletKey !== attemptWallet) return;
    const code = String(error?.code || '');
    if (code === 'RATE_LIMITED') say(failureNotice(error,t));
    if (['BAD_REFERRAL','BAD_STARTAPP','SOCIAL_DISABLED'].includes(code)) {
      pendingReferral = null;
      referralStatus = 'invalid';
    } else {
      // Keep the code for one order-time referrerId attempt; no automatic
      // retry loop. Attribution failure never blocks sign-in or payment.
      referralStatus = 'failed';
    }
  } finally { attributionBusy = false; }
}
function pendingReferrer() {
  if (!pendingReferral || !me) return null;
  const code = String(pendingReferral.code || '').toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) return null;
  if (code === String(me.referralCode || '').toUpperCase()) return null;
  return code;
}
function referralMessage() {
  switch (referralStatus) {
    case 'bound': return t('已绑定邀请人，之后不能更改。','Your inviter is now linked and cannot be changed.');
    case 'existing': return t('已绑定邀请人，将保留原有绑定。','Your original inviter is already linked.');
    case 'self': return t('不能填写自己的邀请码。','You can’t use your own code.');
    case 'invalid': return t('邀请码不可用，请检查后再填。','Check the invite code and try again.');
    case 'notbound': return t('未绑定成功，请检查邀请码和已有绑定。','Could not link this code. Check your code and existing inviter.');
    case 'manual': return t('邀请码已提交，请查看绑定结果。','Code submitted. Check your inviter.');
    case 'failed': return t('暂未绑定，下单时会再试。也可手动填写邀请码。','Not linked yet. We’ll retry at checkout, or you can enter the code.');
    default: return '';
  }
}
async function copyText(value) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return true; }
  } catch {}
  try {
    const area = el('textarea','');
    area.value = value;
    area.setAttribute('readonly','');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    (document.querySelector('dialog[open]') || document.body).append(area);
    const focused=document.activeElement;
    try {
      area.select();
      return document.execCommand?.('copy') === true;
    } finally {
      const restore=document.activeElement===area;
      area.remove();
      if (restore) focused?.focus({preventScroll:true});
    }
  } catch { return false; }
}
document.addEventListener('click',async event=>{
  const button = event.target.closest('button[data-copy-ref]');
  if (!button || button.disabled || button.getAttribute('aria-disabled')==='true') return;
  const chip = button.parentElement.classList.contains('wallet-line');
  // Native disabled drops keyboard focus. Guard repeat clicks above, and
  // leave labeled wallet chips in layout while showing the result over them.
  button.setAttribute('aria-disabled','true');
  const ok = await copyText(button.dataset.copyRef);
  const original = chip ? null : button.innerHTML;
  const feedback = ok ? t('已复制','Copied') : t('复制失败','Copy failed');
  if (chip) button.dataset.feedback=ok?feedback:t('失败','Failed');
  else button.innerHTML = ok ? icon('check',17) : icon('help',17);
  button.classList.toggle('copy-failed',!ok);
  button.setAttribute('aria-label',feedback);
  setTimeout(()=>{
    button.removeAttribute('aria-disabled');
    button.classList.remove('copy-failed');
    if (chip) delete button.dataset.feedback;
    else button.innerHTML = original;
    button.setAttribute('aria-label',button.title);
  },1500);
});
async function shareInvite(link, message = t('我在 A9 发现了宝箱与冲关挑战，一起看看：','Join me on A9:')) {
  if (mini && typeof window.Telegram?.WebApp?.openTelegramLink === 'function') {
    try {
      window.Telegram.WebApp.openTelegramLink('https://t.me/share/url?url='+encodeURIComponent(link)+'&text='+encodeURIComponent(message));
      return t('已打开 Telegram 分享窗口。','Telegram share window opened.');
    } catch {}
  }
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({title:'A9', text:message, url:link});
      return t('已打开系统分享。','Share sheet opened.');
    } catch (error) {
      if (error?.name === 'AbortError') return '';
      // Web Share API failed (permission/unsupported target): fall back to copy.
      const copied = await copyText(link);
      return copied
        ? t('系统分享不可用，已复制邀请链接。','System sharing unavailable. Invite link copied.')
        : t('长按复制链接 ','Long-press to copy ')+link;
    }
  }
  if (mini && typeof window.open === 'function') {
    const shareUrl = 'https://t.me/share/url?url=' + encodeURIComponent(link) + '&text=' + encodeURIComponent(message);
    try {
      const opened = window.open(shareUrl, '_blank', 'noopener,noreferrer');
      if (opened) return t('已打开 Telegram 分享窗口。','Telegram share window opened.');
    } catch {}
  }
  const copied = await copyText(link);
  return copied
    ? t('已复制邀请链接，可粘贴给好友。','Invite link copied. Paste it to a friend.')
    : t('长按复制链接 ','Long-press to copy ')+link;
}
function shareButton(target, label, message) {
  const owner=me;
  const link = chestLink({surface,code:me?.referralCode,...target});
  const title = !me ? t('登录分享','Sign in to share') : link ? label : t('邀请码待核实','No invite code');
  const share=async button=>{
    if (!me) {
      button.closest('dialog')?.close();
      return signIn(target.skuId);
    }
    if (!link || me!==owner || suspended || document.hidden || !button.isConnected ||
        link !== chestLink({surface,code:me.referralCode,...target})) return;
    const result = await shareInvite(link,message);
    const feedback = button.closest('dialog')?.querySelector('.share-feedback');
    if (feedback) { feedback.textContent = result; return; }
    return result;
  };
  const button=el('button','btn share-action',title);
  button.type='button';
  button.onclick=function(){return run(()=>share(this));};
  button.insertAdjacentHTML('afterbegin',icon('share',16));
  button.title = title;
  button.disabled = !!me && !link;
  return button;
}

function posterButton(sku,label=t('生成邀请海报','Create poster')) {
  const code=String(me?.referralCode || '').toUpperCase();
  const links=buildInviteLinks({code,botHandle:'A9_TonBot'});
  if (!links) return null;
  const wallet=me.walletKey;
  const link=sku ? chestLink({surface,code,skuId:sku.skuId}) : mini ? links.telegram : links.web;
  if (!link) return null;
  const button=el('button','btn make-poster',label);
  button.type='button';
  button.insertAdjacentHTML('afterbegin',icon('download',16));
  button.onclick=async function(){
    const button=this;
    const valid=()=>me?.walletKey===wallet && code===String(me.referralCode||'').toUpperCase() &&
      !suspended && !document.hidden && button.isConnected && !busy &&
      (!document.querySelector('dialog[open]') || button.closest('dialog[open]'));
    if (!valid() || button.disabled || busy) return;
    button.disabled=true;
    const label=button.innerHTML;
    button.textContent=t('正在绘制…','Creating…');
    try {
      await openPoster(t,code,link,valid,sku);
      button.innerHTML=label;
    } catch { button.textContent=t('海报生成失败，点此重试','Retry poster'); }
    finally { button.disabled=false; }
  };
  return button;
}

const deliveryPanel=el('aside','instant-panel');
let updateVaultOrder;
// A verified GET may supply the observer's first read in this call stack only.
let initialReceipt;
async function readDirectReceipt(path,wallet) {
  let attempt;
  try {
    const saved=readAttempt();
    if (saved?.orderId && saved.wallet===wallet && path===deliveryPath(saved.orderId)) attempt=saved;
  } catch {} // A storage fault must not prevent the authenticated observer from reading.
  // The digest that backs the observer marker might still be pending on reload.
  if (attempt?.retryAt>Date.now()) throw Object.assign(new Error('RATE_LIMITED'),
    {code:'RATE_LIMITED',retryAt:attempt.retryAt});
  try {
    const item=initialReceipt && path===deliveryPath(initialReceipt.orderId)
      ? initialReceipt : await client.get(path);
    verifySession(wallet);
    return item;
  } catch (error) {
    try { rememberLimit(attempt,error); } catch {} // Preserve the original retry deadline for the observer.
    throw error;
  }
}
const delivery=deliveryObserver({
  refreshCountdown:syncDeliveryCountdown,
  session:()=>me,
  owner:()=>me?.walletKey,
  active:()=>!suspended && !leaving && !document.hidden,
  read:async path=>{
    const wallet=me?.walletKey;
    verifySession(wallet);
    if (__A9_DIRECT_CHECKOUT_V1__) return readDirectReceipt(path,wallet);
    const item=await client.get(path);
    verifySession(wallet);
    return item;
  },
  invalid:reset,
  changed:(item,finished)=>{
    if (__A9_DIRECT_CHECKOUT_V1__) finishDirectAttempt(item,finished,delivery.current()?.state);
    updateVaultOrder?.(item,finished);
  },
  clear:()=>{
    deliveryPanel.remove();
    deliveryPanel.replaceChildren();
    deliveryPanel.signature=null;
    deliveryPanel.classList.remove('compact');
  },
  paint:(purchase,animate,offline)=>{
    renderDelivery(deliveryPanel,purchase,t,delivery.close,animate,offline);
    if (!deliveryPanel.isConnected) document.body.append(deliveryPanel);
    deliveryPanel.hidden=false;
  },
});
// Cookie sessions are shared between tabs. Send an invalidation only, never an identity.
const sessionBus=!mini && typeof BroadcastChannel==='function' ? new BroadcastChannel('a9-session') : null;
if (sessionBus) sessionBus.onmessage=()=>{
  if (me && !leaving) { signedOut=true; reset(); }
};

const celebrations=[];
const upgraded=new Set();
function showNext() {
  if (!me || suspended || document.hidden || document.querySelector('dialog[open]')) return;
  const item=celebrations.shift();
  if (!item || item.wallet!==me.walletKey) return;
  const {wallet,output,config}=item;
  if (output) {
    const recipe=config.questCards.fusionRecipes?.[output.tier];
    const left=recipe ? client.get('/api/cards/mine').then(result=>nextFusion(result.cards,output,wallet,recipe)).catch(()=>null)
      : Promise.resolve(null);
    showFusion(t,output,left);
    return;
  }
}
function receiptDetails(o,sku,config) {
  const counts=new Map();
  for (const {tier} of o.issuedCards) counts.set(tier,(counts.get(tier)||0)+1);
  const {text:amount,exact}=a9Display(o.totalA9Raw);
  const receipt={amount,exact,cards:[...counts]};
  const drops=referralDrops(config,sku.skuId);
  const actions=[];
  if (drops && me.referralCode) {
    actions.push(shareButton({skuId:sku.skuId},t('邀请好友购此箱 · 可得 ','Invite a buyer · Earn ')+drops,
      t('一起看看 A9 的','Explore A9 · ')+t(sku.zh,sku.en)));
    actions.push(el('small','moment-terms',rewardTerms()));
  }
  const poster=posterButton(sku);
  if (poster) actions.push(poster);
  showReceipt(t,receipt,sku,actions);
}
document.addEventListener('close',showNext,true);

function skuShare(sku) {
  const name = t(sku.zh,sku.en);
  const button = shareButton({skuId:sku.skuId},t('分享','Share'),t('一起看看 A9 的','Explore A9 · ')+name);
  button.setAttribute('aria-label',button.textContent+' · '+name);
  return button;
}

function referralStrip(sku,config,detail=false) {
  const reward = referralDrops(config,sku.skuId);
  if (!reward) return null;
  const line = el('div','referral-strip');
  const text = el('div','');
  text.append(el('span','',detail ? t('好友购箱 · 邀请奖励','Referral reward')
    : t('邀购奖励','Invite reward')),el('strong','',reward));
  line.append(text,skuShare(sku));
  if (detail) {
    const poster=posterButton(sku);
    if (poster) line.append(poster);
    line.append(el('small','',rewardTerms()),el('span','share-feedback'));
    line.lastChild.setAttribute('role','status');
  }
  return line;
}
function rewardTerms() {
  return t('仅限已绑定的直邀好友。订单完成后按可用额度发卡。','For direct referrals only. Cards are issued on completion, subject to quota.');
}
function teamRewards(app,data) {
  const panel = app.querySelector('.tx-squad .invite-drops');
  if (!panel) return;
  panel.replaceChildren();
  const grid = el('div','drop-grid');
  for (const sku of data?.skus || []) {
    const reward = referralDrops(data.config,sku.skuId);
    if (!reward) continue;
    const item = el('div','drop-row');
    const art = el('span','m-chest-art');
    art.dataset.metal = sku.tier;
    art.setAttribute('aria-hidden','true');
    const text = el('div','');
    text.append(el('span','',t(sku.zh,sku.en)),el('strong','',reward));
    item.append(art,text,skuShare(sku));
    grid.append(item);
  }
  if (grid.childElementCount) panel.append(el('h2','',t('邀好友购箱，得冲关卡','Earn cards from chest referrals')),grid,el('p','muted',rewardTerms()));
}

function catalogInvites(app,data,openChest) {
  const grid = app.querySelector('.m-live .m-grid');
  if (!grid) { forgetSelection(); return; }
  for (const card of [...grid.children]) {
    const sku = data.skus.find(s=>s.skuId===card.dataset.chest);
    const strip = sku && referralStrip(sku,data.config);
    if (!strip) continue;
    // Keep share and checkout as separate, keyboard-accessible buttons.
    const item = el('div','chest-offer');
    item.dataset.sku = sku.skuId;
    item.dataset.metal = sku.tier;
    card.replaceWith(item);
    item.append(card,strip);
  }
  if (document.hidden || suspended) return;
  const savedSku = __A9_DIRECT_CHECKOUT_V1__ && savedDirectSku();
  if (savedSku && checkingSession) return;
  const resume = returnSku;
  const id = resume?.id || pendingSku || savedSku;
  if (!id) return;
  const sku = data.skus.find(s=>s.skuId===id);
  forgetSelection();
  if (!sku || document.querySelector('dialog[open]')) return;
  if (resume && (!me || Date.now()>=resume.until || !available(sku,data.config))) return;
  openChest(id);
  if (__A9_DIRECT_CHECKOUT_V1__) document.querySelector('#direct-recovery')?.remove();
}

function invitePanel(host, query, write) {
  const section = box(t('邀请好友','Invite friends'),host);
  section.classList.add('squad-invite');
  const code = String(me?.referralCode || '').toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) {
    section.append(el('p','',t('邀请码暂不可用，请稍后刷新记录。','Invite code unavailable. Refresh records shortly.')));
    return section;
  }
  const links = buildInviteLinks({code, botHandle: settings?.botHandle});
  row(section,t('邀请码','Invite code'),code);
  const copyCode = async () => {
    const ok = await copyText(code);
    return ok ? t('已复制邀请码。','Invite code copied.') : t('复制失败，请手动选择邀请码复制。','Copy failed. Select and copy the code manually.');
  };
  if (links) {
    const input = el('input','');
    input.readOnly = true;
    input.value = links.link;
    input.setAttribute('aria-label',t('邀请链接','Invite link'));
    input.addEventListener('focus',()=>input.select());
    section.append(input);
    const actions = el('div','tx-actions');
    actions.append(
      btn(t('复制邀请码','Copy code'),copyCode),
      btn(t('复制邀请链接','Copy invite link'),async()=>{
        const ok = await copyText(links.link);
        return ok ? t('已复制邀请链接。','Invite link copied.') : t('复制失败，请长按邀请链接手动复制。','Copy failed. Long-press the link to copy it.');
      }),
      btn(t('分享邀请','Share invite'),()=>shareInvite(links.link),'primary')
    );
    for (const [index,name] of ['copy','link','share'].entries()) {
      actions.children[index].insertAdjacentHTML('afterbegin',icon(name,16));
    }
    const poster=posterButton();
    if (poster) actions.append(poster);
    section.append(actions);
  } else {
    section.append(btn(t('复制邀请码','Copy code'),copyCode));
  }
  section.append(el('p','muted',t('好友通过链接首次登录后绑定你，绑定后不能更改。邀请码仅用于邀请。','Friends who sign in through your link keep you as their inviter. The code is only for invites.')));
  const status = referralMessage();
  if (status) section.append(el('p','muted',status));
  // Manual invite-code entry remains available (also prefilled from a web ref link).
  form(section,t('绑定邀请人','Link inviter'),[['ref',t('邀请码','Invite code'),query.ref || pendingReferral?.code || '']],
    body=>write('/api/referral/attribution',body,()=>{
      pendingReferral = null;
      referralAttemptedWallet = me?.walletKey || null;
      referralStatus = 'manual';
    }));
  return section;
}
let moduleRead, signingIn = false, reconnecting = false, signedOut = false, leaving = false;
function preload() {
  return moduleRead ??= import('./wallet.js').catch(error=>{
    moduleRead = null;
    throw error;
  });
}
const official = location.origin === (mini ? 'https://app.a9.lat' : 'https://a9.lat');
// Previewing a chest or opening an account menu needs no SDK. Only warm
// on a sign-in or payment control. Sign-in always calls preload() itself.
if (official && !navigator.connection?.saveData) {
  const events = new AbortController();
  const warm = event=>{
    if (document.hidden || navigator.connection?.saveData) return;
    if (event.type==='pointermove') {
      // Layout changes may put a button under a stationary cursor.
      if (!event.movementX && !event.movementY) return;
    }
    if (!event.target.closest?.('[data-wallet]:not([data-linked]),[data-connect],[data-direct]:enabled')) return;
    events.abort();
    // Fetch and parse on intent. Do not evaluate the SDK until provider()
    // needs it. The release builder stamps both URLs with the same revision.
    const link=document.createElement('link');
    if (!link.relList.supports?.('modulepreload')) {
      void preload().catch(()=>{ /* A click retries the import. */ });
      return;
    }
    link.rel='modulepreload';
    link.fetchPriority='high';
    link.href='./wallet.js';
    link.onload=link.onerror=()=>link.remove();
    document.head.append(link);
  };
  for (const type of ['pointermove','pointerdown','focusin'])
    document.addEventListener(type,warm,{passive:true,signal:events.signal});
}
async function provider() {
  if (sdk) return sdk;
  const {walletProvider} = await preload();
  return sdk ??= walletProvider(account=>{
    if (!me || reconnecting || leaving) return;
    if (__A9_DIRECT_CHECKOUT_V1__) document.querySelector('#modal[open] button[data-direct]')?.dispatchEvent(new Event('bridgechange'));
    if (account?.chain === '-239' && account.address === me.walletKey) return void delivery.wake();
    // A lost bridge must not silently change the server identity.
    if (!mini && !account) return;
    // On an unexpected identity change, revoke the previous session too.
    void logout().then(error=>say(error || t('钱包已切换，请重新登录。','Wallet changed. Sign in again.')),
      ()=>say(t('请检查钱包是否已断开。','Check that the wallet is disconnected.')));
  },surface);
}
async function connect(payload) {
  try { return await sdk.connect(payload); }
  catch (error) {
    if (error?.code && failureNotice(error,t)) throw error;
    if (/timeout/i.test(error?.name || '')) throw Object.assign(new Error('TIMEOUT'),{code:'TIMEOUT'});
    if (/cancel|reject|not connected|declin/i.test(error?.message || ''))
      throw Object.assign(new Error('WALLET_CANCELLED'),{code:'WALLET_CANCELLED'});
    throw error;
  }
}
async function signIn(skuId) {
  if (me || signingIn || leaving) return;
  signingIn = true;
  resumeVersion++;
  checkingSession = false;
  client.clear();
  try {
    connectionFeedback(t,true);
    return await login(skuId);
  } finally {
    signingIn = false;
    connectionFeedback(t,false);
  }
}
async function login(skuId) {
  const here = visit;
  const until = Date.now()+300000;
  await provider();
  // Keep the initData captured at page load: in-app hash navigation replaces
  // the Telegram launch fragment, so re-reading location.hash at sign-in would
  // lose it. Only fill an initially missing value from still-current sources
  // (e.g. a late-injected window.Telegram.WebApp.initData).
  if (mini && !initData) initData = readTelegramInitData();
  let user;
  try {
    sdk.begin?.();
    if (safari) say(safariHint());
    user = await client.login(connect);
  } catch (error) {
    sdk.cancel?.();
    if (sdk.current()) await sdk.disconnect();
    if (failureNotice(error,t)) throw error;
    return skuId ? t('钱包登录未完成，本次未下单。','Sign-in was not completed. No order was placed.') :
      t('未能连接钱包，请重试。','Could not connect your wallet. Please try again.');
  }
  const account = sdk.current();
  if (account?.chain !== '-239' || account.address !== user.walletKey) {
    await logout();
    requireThat(false,'SESSION_CHANGED');
  }
  sessionBus?.postMessage(null);
  signedOut = false;
  suspended = document.hidden;
  me = user;
  if (skuId && here===visit && Date.now()<until) returnSku={id:skuId,until};
  render();
  document.querySelector('#header [data-linked]')?.classList.add('wallet-arrived');
  // Referral attribution never delays or blocks sign-in: submit once in the
  // background and repaint when the status is known.
  if (pendingReferral) void attributePendingReferral().then(()=>{
    if (me === user) render?.(true);
  });
}
async function logout() {
  if (leaving) return;
  leaving = signedOut = true;
  delivery.close();
  sessionBus?.postMessage(null);
  // Hide the outgoing account immediately. A failed revoke must stop switching.
  suspend();
  dialog?.close();
  document.querySelector('#modal')?.close();
  render?.();
  try {
    const [server,bridge] = await Promise.allSettled([client.logout(),sdk?.disconnect()]);
    if (server.status==='rejected' || bridge.status==='rejected') {
      if (server.reason?.code==='RATE_LIMITED') return failureNotice(server.reason,t);
      return t('未能确认退出，请联网后重试。','Could not confirm sign-out. Reconnect and try again.');
    }
  } finally {
    reset();
    leaving = false;
  }
}
function releaseDialog(closed) {
  // The asynchronous close event may arrive after another review opens.
  if (dialog === closed) dialog = null;
  closed.remove();
}
function walletMenu() {
  if (!me || dialog?.open || busy || leaving) return;
  const full = friendlyWallet(me.walletKey);
  const menu = dialog = el('dialog','tx-dialog wallet-menu');
  const sheet = el('div','sheet');
  const title = t('我的钱包','My wallet');
  menu.setAttribute('aria-label',title);
  const close = el('button','circle');
  close.setAttribute('aria-label',t('关闭','Close'));
  close.innerHTML = icon('x',20);
  close.onclick = ()=>menu.close();
  const head = el('div','between sheet-head');
  head.append(el('h2','',title),close);
  const copy = el('button','wallet-copy');
  copy.dataset.copyRef = full;
  copy.title = t('复制钱包地址','Copy wallet address');
  copy.setAttribute('aria-label',copy.title);
  copy.innerHTML = icon('copy',18);
  const line = el('div','full-wallet');
  line.append(el('b','',full),copy);
  sheet.append(head,line);
  for (const [label,href,glyph] of [[t('前往金库','Go to Vault'),'#/rewards','wallet'],
    [t('我的订单','My orders'),'#/rewards?view=orders','receipt']]) {
    const link = el('a','wallet-option',label);
    link.href = href;
    link.onclick = ()=>{menu.close(); if (location.hash===href) window.scrollTo(0,0);};
    link.insertAdjacentHTML('afterbegin',icon(glyph,20));
    link.insertAdjacentHTML('beforeend',icon('chevronRight',16));
    sheet.append(link);
  }
  const change = btn(t('切换钱包','Switch wallet'),async ()=>{
    const error = await logout();
    return error || signIn();
  },'wide primary');
  const exit = btn(t('断开连接','Disconnect'),logout,'wide disconnect');
  sheet.append(change,exit);
  menu.append(sheet);
  const resetSheet=bindSheet(menu,()=>menu.close());
  menu.onclose = ()=>{resetSheet();releaseDialog(menu);};
  document.body.append(menu);
  menu.showModal();
  close.focus({preventScroll:true});
}
function verifySession(wallet) {
  const current = sdk?.current();
  requireThat(!leaving && wallet && me?.walletKey === wallet &&
    ((!mini && !current) || (current?.chain === '-239' && current.address === wallet)),'SESSION_CHANGED');
}
async function ensureSigner(wallet) {
  verifySession(wallet);
  if (!sdk?.current()) {
    await provider();
    verifySession(wallet);
    reconnecting = true;
    try {
      say(safari ? safariHint() : t('请连接原钱包继续。','Reconnect the same wallet to continue.'));
      const {account} = await connect();
      if (account?.chain !== '-239' || account.address !== wallet) {
        await sdk.disconnect();
        requireThat(false,'SESSION_CHANGED');
      }
    } finally { reconnecting = false; }
  }
  verifySession(wallet);
  requireThat(sdk.current()?.address === wallet,'SESSION_CHANGED');
}
function present({title,rows,prepare,after,existing=false,config,purchase,orderMemo}) {
  const wallet = me?.walletKey;
  verifySession(wallet);
  requireThat((existing || canPay(config)) && !dialog?.open,'CHECKOUT_CHANNEL_CLOSED');
  const review = dialog = el('dialog',purchase?'tx-dialog buy-review':'tx-dialog tx-review');
  review.setAttribute('aria-label',title);
  const body = el('div','sheet tx-block');
  const heading = el('h2','',title);
  // Start at the first verification row, even when the footer is offscreen.
  heading.tabIndex=-1;
  heading.autofocus=true;
  const closeReview = ()=>review.close();
  const head = el('div','between review-head');
  const dismiss = btn('',closeReview);
  dismiss.className='circle';
  dismiss.setAttribute('aria-label',t('关闭核对','Close review'));
  dismiss.innerHTML=icon('x',20);
  head.append(heading,dismiss);
  body.append(head);
  if (purchase) {
    const {sku,total,received}=purchase;
    body.insertAdjacentHTML('beforeend',buySummary(sku,t,config,total,received));
  }
  const walletRow = (label,value)=>body.insertAdjacentHTML('beforeend',reference(t,label,'address',value));
  walletRow(t('付款钱包','Your wallet'),wallet);
  for (const [label,value,exact,kind] of rows) {
    if (kind === 'wallet') walletRow(label,value);
    else row(body,label,value,exact);
  }
  body.append(el('p','return-note',returnNote()));
  if (safari) body.append(urlButton());
  const close = btn(t('返回','Back'),closeReview);
  const submit = btn(t('复核并打开钱包','Verify and open wallet'),async ()=>{
    const action = busy;
    submit.disabled = true;
    review.close();
    await ensureSigner(wallet);
    await client.check(wallet);
    verifySession(wallet);
    requireThat(sdk.current()?.address === wallet,'SESSION_CHANGED');
    const intent = await prepare();
    let attempted = false, state, returned;
    try {
      await reviewAndSend({client,wallet,current:sdk.current,intent,strictReview:__A9_DIRECT_CHECKOUT_V1__,send:tx=>{
        if (purchase) returned=delivery.arm({wallet,config,...purchase});
        attempted = true;
        if (orderMemo) action.market={wallet,orderMemo};
        say(returnNote());
        message.dataset.signing='';
        return sdk.send(tx);
      }});
      if (action.market?.confirmed) return;
      say(t('已提交，正在更新记录…','Submitted. Updating records…'));
      verifySession(wallet);
      if (returned) {
        returned();
        return;
      }
      state = await after?.();
    } catch (error) {
      if (!attempted) throw error;
      returned?.();
      if (orderMemo) {
        if (action.market?.confirmed) return;
        action.uncertainOrder = orderMemo;
        return t('交易结果待确认。请核对原订单，不要重复签名。','Status is unknown. Check the original order. Do not sign again.');
      }
      return t('暂时无法确认交易结果。','Transaction status is unknown. ')+
        (intent.action === 'presale' ? paymentNote() : t('请查看原交易记录，不要重复签名。','Check the original transaction. Do not sign again.'));
    }
    return t('已提交到钱包。','Submitted to wallet. ')+(state || t('请核对钱包交易记录，确认是否到账。','Check your wallet history to confirm receipt.'));
  },'primary wide');
  body.append(submit,close);
  review.append(body);
  review.onclose = ()=>releaseDialog(review);
  document.body.append(review);
  review.showModal();
  review.scrollTop=0;
  heading.focus({preventScroll:true});
}
let offers, repaintShares, refreshWelcome;
function updateOffers(data) {
  // The catalog can outlive an unchanged poll. Don't retain the old history.
  offers=data && {config:data.config,skus:data.skus};
  // The authenticated Vault stays mounted while the public feed warms up.
  // Keep its catalog current without restarting history or the delivery observer.
  if (data?.config) settings=data.config;
  refreshWelcome?.(data?.config);
  repaintShares?.();
}
function stopOrders() {
  repaintShares=null;
  updateVaultOrder=null;
  orderVersion++;
}
async function readBalance(wallet,fresh=true) {
  const u = await client.get('/api/user/'+encodeURIComponent(wallet)+'?view=balance'+(fresh?'&fresh=1':''));
  requireThat(u.privateDataVisible && mainnetKey(u.walletAddress)===wallet && (u.balanceAvailable!==true || typeof u.a9BalanceRaw==="string" && /^\d+$/.test(u.a9BalanceRaw)));
  return u;
}
// History is a one-shot view. While mounted, patch the selected row from the
// same private delivery read. History never arms or replays a purchase.
async function watchOrders(wallet,host,refreshHoldings,focus=false) {
  stopOrders();
  const version=orderVersion;
  const active=()=>version===orderVersion && !document.hidden && !suspended &&
    me?.walletKey===wallet && host.isConnected;
  const status=el('p','loading-sheen',t('正在读取…','Loading…'));
  if (host.childElementCount===1) host.append(status);
  try {
    verifySession(wallet);
    const list=await client.get(ordersPath(wallet));
    if (!active()) return;
    requireThat(Array.isArray(list) && list.every(o=>mainnetKey(o.walletAddress)===wallet));
    const contents=document.createDocumentFragment();
    if (!list.length) contents.append(el('p','',t('暂无订单','No orders yet')));
    const shared={details:new Map(),progress:[],shares:new Map()};
    const slots=[];
    for (const order of list) {
      const slot=orderActions(contents,order,wallet,shared);
      if (slot) paintOrderShare(slot,order,wallet,shared.shares);
      slots.push(slot);
    }
    host.replaceChildren(host.querySelector('h2'),contents);
    repaintShares=()=>{
      if (!active()) return;
      // An order may arrive before its catalog entry. Rebuild just that row
      // once the SKU is available, retaining the user's expanded details.
      for (const item of host.querySelectorAll(':scope > article[data-awaiting-sku]')) {
        const i=list.findIndex(o=>o.orderId===item.dataset.awaitingSku);
        if (i<0 || !settings?.chestMall?.skus?.some(s=>s.skuId===list[i].skuId)) continue;
        const fragment=document.createDocumentFragment();
        slots[i]=orderActions(fragment,list[i],wallet);
        if (item.querySelector('details[open]')) fragment.querySelector('details').open=true;
        item.replaceWith(fragment);
      }
      // One template per verified catalog entry, discarded on every repaint.
      const templates=new Map();
      slots.forEach((slot,i)=>{if (slot) paintOrderShare(slot,list[i],wallet,templates);});
    };
    updateVaultOrder=(item,finished)=>{
      if (!active()) return;
      const i=list.findIndex(o=>o.orderId===item.orderId);
      if (i<0 || list[i].status===item.status && list[i].cardDeliveryStatus===item.cardDeliveryStatus) return;
      list[i]=item;
      const fragment=document.createDocumentFragment();
      slots[i]=orderActions(fragment,item,wallet);
      host.querySelectorAll(':scope > article')[i]?.replaceWith(fragment);
      if (slots[i]) paintOrderShare(slots[i],item,wallet,new Map());
      if (finished) void refreshHoldings();
    };
    const observed=delivery.current();
    if (observed?.finished && observed.item) updateVaultOrder(observed.item,true);
    if (focus) requestAnimationFrame(()=>{ if (active())host.scrollIntoView({block:'start'}); });
  } catch (error) {
    if (!active()) return;
    status.classList.remove('loading-sheen');
    status.textContent=failureNotice(error,t)||t('订单暂时无法加载，请稍后查看。','Orders are unavailable. Check again shortly.');
    host.append(status);
  }
}
function suspend() {
  delivery.pause();
  deliveryPanel.hidden=true;
  clearTimeout(resumeTimer);
  // Keep the slots mounted but conceal private content through the session check.
  const vault=document.querySelector('.tx-vault.tx-member');
  if (vault) {
    vault.inert=true;
    vault.querySelector('dialog[open]')?.close();
  }
  if (!me && checkingSession) client.clear();
  suspended = true;
  checkingSession = false;
  resumeVersion++;
  stopOrders();
}
function scheduleResumeTimer(targetAt) {
  clearTimeout(resumeTimer);
  const wait = Math.max(0, Math.min(2147483647, targetAt - Date.now()));
  resumeTimer = setTimeout(() => {
    resumeTimer = undefined;
    void resume();
  }, wait);
}
function syncDeliveryCountdown() {
  const p = delivery.current();
  if (!p || p.finished) return;
  const cooling = Boolean(p.offline || (p.retryAt && Date.now() < p.retryAt));
  renderDelivery(deliveryPanel, p, t, delivery.close, false, cooling);
  if (!deliveryPanel.isConnected) document.body.append(deliveryPanel);
  deliveryPanel.hidden = false;
}
async function resume() {
  if (document.hidden || signingIn || leaving || !official) return;
  if (signedOut) { suspended = false; return; }
  const wallet = me?.walletKey;
  if (!wallet && mini) { suspended = false; return; }
  const targetKey = wallet || '__anon__';
  if (Date.now() < resumeAfter) {
    // 未到 retryAt：仅恢复状态与倒计时，禁止提前重发请求。
    syncDeliveryCountdown();
    scheduleResumeTimer(resumeAfter);
    return;
  }
  if (resumeFlight && resumeFlight.target === targetKey) {
    // 已有同类恢复请求在飞行中：不并发重发，等待其落定后再按最新业务状态续接。
    resumeFlight.pending = true;
    return;
  }
  if (checkingSession) return;
  const checkingPayment=suspended && delivery.current() && !delivery.current().finished;
  if (checkingPayment) say(t('正在核对原订单，请不要重复付款。','Verifying your order. Do not pay again.'));
  const version = ++resumeVersion;
  const flight = { target: targetKey, pending: false };
  resumeFlight = flight;
  checkingSession = true;
  try {
    if (!wallet) {
      const user = await client.restore();
      if (version !== resumeVersion || document.hidden || signingIn || me) return;
      suspended = false;
      if (!user) return;
      me = user;
    } else {
      verifySession(wallet);
      await client.check(wallet);
      if (version !== resumeVersion || document.hidden || me?.walletKey !== wallet) return;
      suspended = false;
    }
    resumeAfter=resumeFailures=0;
    if (checkingPayment) say();
    syncDeliveryCountdown();
    deliveryPanel.hidden=false;
    void delivery.wake();
    // Reuse a still-mounted vault only after checking the same wallet session.
    if (__A9_DIRECT_CHECKOUT_V1__) checkingSession=false;
    if (!wallet || !resumeVault?.()) render(true);
    showNext();
  } catch (error) {
    const sameTarget = !leaving && !signedOut && (wallet ? me?.walletKey === wallet : !me);
    const isRateLimited = error?.code === 'RATE_LIMITED' || error?.status === 429 ||
      Number.isFinite(error?.retryAt) || (Number.isFinite(error?.retryAfterSec) && error.retryAfterSec > 0);
    // 延迟到达的 429 即使对应旧 UI version，也必须由业务层接收并写入 resumeAfter。
    if (sameTarget && isRateLimited) {
      const now = Date.now();
      const until = Number.isFinite(error?.retryAt) && error.retryAt > now ? error.retryAt : 0;
      const sec = Number.isFinite(error?.retryAfterSec) && error.retryAfterSec > 0 ? error.retryAfterSec : (until ? 0 : 60);
      resumeAfter = Math.max(resumeAfter, until, now + sec * 1000, now + Math.min(60000, 2000 * 2 ** resumeFailures++));
    }
    if (version !== resumeVersion) return;
    if (error?.code === 'SESSION_CHANGED' || error?.code === 'AUTH_REQUIRED') reset();
    else {
      suspended=!!wallet;
      if (!isRateLimited) {
        resumeAfter=Math.max(resumeAfter, error.retryAt||0, Date.now()+Math.min(60000, 2000*2**resumeFailures++));
      }
      scheduleResumeTimer(resumeAfter);
    }
    if (!busy) say(failure(error));
  } finally {
    if (resumeFlight === flight) resumeFlight = null;
    if (version === resumeVersion) {
      checkingSession = false;
      if (suspended && !document.hidden) render();
    } else if (flight.pending && !document.hidden && !signingIn && !leaving) {
      checkingSession = false;
      void resume();
    }
  }
}
document.addEventListener('visibilitychange',()=>document.hidden ? suspend() : resume());
window.addEventListener('pagehide',suspend);
window.addEventListener('online',()=>{ if (suspended || !me) void resume(); else void delivery.wake(); });
window.addEventListener('focus',()=>{ if (suspended) void resume(); else void delivery.wake(); });
let firstShow = true;
window.addEventListener('pageshow',event=>{
  if (event.persisted || !firstShow || suspended) void resume();
  firstShow = false;
});
if (!mini && official) void resume();
window.addEventListener('hashchange',()=>{
  stopOrders();
  if (message.textContent.includes(returnNote())) say();
});

// Bind only rendered controls. IDs and mutable DOM attributes never select
// an order or determine which account may use its receipt.
const historyActions=new WeakMap();
function orderActions(host,o,wallet,shared) {
  const item = el('article','tx-item');
  const verified=o.status!=='COMPLETED' || shareableSku(o,wallet,{config:settings,skus:settings?.chestMall?.skus});
  const heading = el('h3','order-status',verified ? orderState(o,t) : t('到账或发卡待确认','Receipt or cards pending'));
  item.append(heading);
  const step = verified ? deliveryStep(o) : 0;
  if (step && shared?.progress[step]) item.append(shared.progress[step].cloneNode(true));
  else if (step) {
    const bar = el('ol','delivery-steps');
    bar.setAttribute('aria-label',t('发货进度','Delivery progress'));
    [t('已收款','Paid'),t('发货中','Dispatch'),t('已入库发卡','Cards issued')].forEach((label,i)=>{
      const stage = el('li',i<step?'reached':'',label);
      if (step===i+1) stage.setAttribute('aria-current','step');
      bar.append(stage);
    });
    item.append(bar);
    if (shared) shared.progress[step]=bar;
  }
  // Reuse only a detached shell with identical displayed fields. IDs,
  // transaction links, receipts and actions are always built for this order.
  const shell=step===3 && shared?.details.get(verified);
  let refs;
  if (shell && shell.payTo===o.payTo && shell.pay===o.payTonNano && shell.total===o.totalA9Raw) {
    refs=shell.refs.cloneNode(true);
    item.append(refs);
  } else {
    refs=el('details','refs');
    refs.append(el('summary','',t('订单明细','Order details')));
    item.append(refs);
    if (o.payTo) refs.insertAdjacentHTML('beforeend',foldedReference(t,t('收款地址','Recipient'),'address',o.payTo));
    const amounts=step===3?refs:item;
    row(amounts,t('应付','Amount due'),raw(o.payTonNano)+' GRAM');
    row(amounts,t('预计收到','Expected'),...a9Line(o.totalA9Raw));
    if (step===3) shared?.details.set(verified,{payTo:o.payTo,pay:o.payTonNano,total:o.totalA9Raw,refs:refs.cloneNode(true)});
  }
  refs.firstElementChild.insertAdjacentHTML('afterend',foldedReference(t,t('订单号','Order ID'),'order',o.orderId));
  if (o.inboundTxHash || o.payoutTxHash) refs.insertAdjacentHTML('beforeend',
    (o.inboundTxHash ? foldedReference(t,t('付款记录','Payment receipt'),'tx',o.inboundTxHash) : '')+
    (o.payoutTxHash ? foldedReference(t,t('发货记录','Payout receipt'),'tx',o.payoutTxHash) : ''));
  if (o.refundTonNano !== '0') row(item,t('退回金额','Refund amount'),raw(o.refundTonNano)+' GRAM');
  if (o.status === 'PENDING_PAYMENT' && !o.inboundTxHash) {
    item.append(btn(t('确认未付款并撤单','I have not paid · Cancel'),async ()=>{
      await client.check(wallet);
      await client.post('/api/presale/orders/'+encodeURIComponent(o.orderId)+'/cancel',{walletAddress:wallet});
      if (me?.walletKey===wallet) document.querySelector('.refresh-vault')?.click();
    }));
  }
  host.append(item);
  if (step!==3) {
    if (['PAYMENT_CONFIRMED','PAYOUT_PENDING','PAYOUT_SENT','PENDING_PAYMENT','COMPLETED','REFUND_SENT','REFUND_PENDING'].includes(o.status)) {
      if (!settings?.chestMall?.skus?.some(s=>s.skuId===o.skuId)) {
        item.dataset.awaitingSku=o.orderId;
        const waiting=el('p','muted',t('正在等候商品信息，暂时无法查看交付。请勿重复付款。','Waiting for product details before tracking delivery. Do not pay again.'));
        waiting.setAttribute('role','status');
        item.append(waiting);
      } else item.append(btn(t('查看交付','Track delivery'),()=>{
        verifySession(wallet);
        const sku=settings?.chestMall?.skus?.find(s=>s.skuId===o.skuId);
        if (!sku) return failure();
        if (delivery.current()?.order?.orderId===o.orderId) {
          expandDelivery(deliveryPanel);
          void delivery.wake();
        } else delivery.arm({wallet,sku,order:o,config:settings,live:false})();
      }));
    }
    return;
  }
  const receipt=el('button','btn ',t('查看收据','View receipt'));
  receipt.type='button';
  historyActions.set(receipt,()=>run(()=>{
    verifySession(wallet);
    receiptDetails(o,verified,settings);
  }));
  refs.append(receipt);
  const slot=el('div','order-share');
  refs.before(slot);
  return slot;
}
function paintOrderShare(slot,o,wallet,templates) {
  const heading=slot.parentElement.firstElementChild;
  if (slot.hasChildNodes()) {
    heading.querySelector('.order-tier')?.remove();
    slot.replaceChildren();
  }
  const sku=shareableSku(o,wallet,offers);
  if (!sku) return;
  const name=t(sku.zh,sku.en);
  heading.append(el('small','order-tier',name));
  if (!templates.has(sku)) {
    const link=chestLink({surface,code:me?.referralCode,skuId:sku.skuId});
    const poster=link && posterButton(sku,t('生成海报','Make poster'));
    if (poster) {
      const share=shareButton({skuId:sku.skuId},t('分享同款','Share chest'),t('一起看看 A9 的','Explore A9 · ')+name);
      for (const button of [share,poster]) button.setAttribute('aria-label',button.textContent+' · '+name);
      templates.set(sku,[share,poster]);
    } else {
      const help=el('a','inline',t('邀请码待核实，去战队查看','Check your invite code in Squad'));
      help.href='#/team';
      templates.set(sku,[help]);
    }
  }
  for (const template of templates.get(sku)) {
    const copy=template.cloneNode(true);
    if (template.onclick) historyActions.set(copy,template.onclick);
    slot.append(copy);
  }
}
function form(host,label,fields,send) {
  const form = el('form','tx-actions');
  form.setAttribute('aria-label',label);
  for (const [key,title,value,hint] of fields) {
    const input = el('input','');
    input.dataset.draft = fields.map(([name])=>name).join('-')+':'+key;
    input.name=key; input.placeholder=title; input.required=true; input.maxLength=100;
    input.setAttribute('aria-label',title);
    input.value = value || '';
    if (key==='teamId') {
      // Clean pasted line breaks/spaces before length validation. Never silently cut an ID.
      input.removeAttribute('maxlength');
      input.pattern='.{1,100}';
      const clean=()=>{ input.value=input.value.replace(/\s+/g,''); };
      input.addEventListener('input',clean);
      clean();
    }
    form.append(input);
    if (hint) {
      const guide=el('small','tx-guide',hint);
      guide.id='guide-'+key;
      input.setAttribute('aria-describedby',guide.id);
      form.append(guide);
    }
  }
  form.append(el('button','btn',label));
  form.onsubmit = e=>{e.preventDefault(); run(()=>send(Object.fromEntries(new FormData(form))));};
  host.append(form);
  return form;
}
function groupLink(status) {
  switch (String(status).toLowerCase()) {
    case 'bound': return t('已绑定','Linked');
    case 'unbound': return t('未绑定','Not linked');
    case 'verifying': return t('待核实管理员','Admin check pending');
    case 'expired': return t('已过期，请重新绑定','Expired · Link again');
    default: return t('待核实','Pending confirmation');
  }
}
async function fill(host,fn) {
  const status = el('p','loading-sheen',t('正在读取…','Loading…'));
  host.append(status);
  try { await fn(); status.remove(); }
  catch (error) {
    status.classList.remove('loading-sheen');
    status.textContent=failureNotice(error,t) || t('暂时无法加载，请稍后重试。','Could not load. Try again shortly.');
  }
}
// Every action here is a deliberate click. No write runs just because a link was opened.
async function verifiedPost(wallet,path,body) {
  verifySession(wallet);
  await client.check(wallet);
  verifySession(wallet);
  requireThat(!suspended && !document.hidden,'SESSION_CHANGED');
  const result = await client.post(path,body,crypto.randomUUID());
  verifySession(wallet);
  return result;
}

function giftBanner(title,subtitle,label,fn,kind) {
  const bar = el('section','gift-banner '+kind);
  const art = el('span','gift-art');
  art.setAttribute('aria-hidden','true');
  if (kind === 'starter') {
    art.classList.add('m-chest-art');
    art.dataset.metal = 'bronze';
  } else art.innerHTML = kind==='assist' ? icon('team',26) : face('T1');
  const text = el('div','gift-text');
  text.append(el('strong','',title),el('small','',subtitle));
  bar.append(art,text,btn(label,fn,'primary'));
  return bar;
}

function freeChestStatus(status) {
  switch (status) {
    case 'ACTIVE': return t('进行中','In progress');
    case 'LOCKED': return t('待解锁','Locked');
    case 'READY': return t('可开启','Ready to open');
    case 'OPENED': return t('已开启','Opened');
    case 'EXPIRED': return t('已关闭','Closed');
    default: return t('状态待核实','Status unavailable');
  }
}

function assistMessage(code) {
  switch (code) {
    case 'SELF_ASSIST_FORBIDDEN': return t('不能给自己的宝箱助力。','You cannot assist your own chest.');
    case 'ALREADY_ASSISTED': case 'OWNER_PAIR_LIMIT': return t('已为这位好友助力过，无需重复操作。','You have already helped this friend.');
    case 'WALLET_NOT_ACTIVE': return t('请先激活 TON 钱包，再回来助力。','Activate your TON wallet before helping.');
    case 'DAILY_ASSIST_LIMIT': return t('今日助力已达上限。','Daily assist limit reached.');
    case 'ASSIST_FULL': case 'CHEST_CLOSED': return t('好友的宝箱已结束助力。','This chest no longer needs help.');
    case 'CHEST_LOCKED': case 'CHEST_NOT_FOUND': case 'ASSIST_NOT_ALLOWED':
      return t('该宝箱暂不可助力，请核对链接。','This chest is unavailable. Check the link.');
    default: return t('未能确认助力结果，请稍后核对。','Assist not confirmed. Check again later.');
  }
}
async function assist(wallet,id) {
  if (!/^ch_[a-f0-9]{12}$/.test(id)) return t('请核对助力码。','Check the assist ID.');
  try {
    const result = await verifiedPost(wallet,'/api/chests/'+id+'/assist',{walletAddress:wallet});
    requireThat(result?.chest?.chestId===id);
    if (id===pendingChest) pendingChest = null;
    render();
    return t('助力成功，好友的宝箱进度已更新。','You helped! Your friend’s chest progress has been updated.');
  } catch(error) {
    if (me?.walletKey===wallet && id===pendingChest && ['SELF_ASSIST_FORBIDDEN','ALREADY_ASSISTED','OWNER_PAIR_LIMIT','ASSIST_FULL','CHEST_CLOSED','CHEST_NOT_FOUND','ASSIST_NOT_ALLOWED'].includes(error.code)) {
      pendingChest = null;
      render();
    }
    return failureNotice(error,t) || assistMessage(error.code);
  }
}

function personal(host,wallet,query,team,config) {
  const write = async (path,body,after) => {
    await verifiedPost(wallet,path,body);
    after?.();
    render();
    return t('已提交，请查看最新记录。','Submitted. Check your latest records.');
  };
  if (team) {
  const header = box(t('账户信息','Account details'),host);
  header.classList.add('member-id');
  header.insertAdjacentHTML('beforeend',reference(t,t('钱包地址','Wallet address'),'address',wallet));
  row(header,t('邀请码','Invite code'),me.referralCode);
  const actions = el('div','tx-actions');
  actions.append(btn(t('刷新记录','Refresh records'),()=>render()),btn(t('断开连接','Disconnect'),logout,'disconnect'));
  header.append(actions);
  const invite = invitePanel(host, query, write);
    const group = box(t('战队与邀请','Squad and invitations'),host);
    const profile = box(t('战队概览','Squad overview'),host);
    profile.classList.add('squad-funds','member-squad');
    profile.insertAdjacentHTML('afterbegin',walletArt(true));
    header.before(profile,invite);
    form(group,t('加入战队','Join squad'),[
      ['teamId',t('战队 ID','Squad ID'),query.teamId,t('请队友从「战队概览」复制战队 ID 发给你，粘贴时会自动去空格。','Ask a member to copy the ID from Squad overview. Spaces are removed on paste.')]
    ],body=>write('/api/team/join',body));
    const captain=form(group,t('队长申请绑定','Request captain verification'),[
      ['teamId',t('本队 ID','Your squad ID')],['name',t('战队名','Squad name')],['tgGroupHandle','@group'],
      ['tgChatId',t('群数字 ID','Numeric group ID'),null,t('把 @A9_TonBot 设为群管理员，再粘贴群数字 ID（通常以 -100 开头），不要填群链接。','Make @A9_TonBot a group admin and paste the numeric group ID (usually starts with -100), not the group link.')]
    ],body=>write('/api/team/bind-tg',body));
    fill(profile,async ()=>{
      const team = await client.get('/api/team/'+encodeURIComponent(wallet));
      if (team === null) {
        const empty=el('div','bill-row squad-empty');
        empty.append(el('strong','',t('尚未加入战队','No squad yet')),
          el('span','',t('在「战队与邀请」中填写「战队 ID」即可加入。','Enter a Squad ID under “Squad and invitations” to join.')));
        profile.append(empty);
        return;
      }
      row(profile,t('战队','Squad'),team?.name);
      if (team) {
        row(profile,t('成员','Members'),team.memberCount);
        row(profile,t('群绑定','Group link'),groupLink(team.bindStatus));
        profile.insertAdjacentHTML('beforeend',reference(t,t('战队 ID','Squad ID'),'id',team.teamId));
        if (team.teamId && team.captainWallet && mainnetKey(team.captainWallet) === wallet) {
          const id=captain.elements.namedItem('teamId');
          if (!id.value) id.value=team.teamId;
          group.append(btn(t('核实群管理员','Verify admins'),()=>write('/api/team/verify-tg',{teamId:team.teamId})));
        }
      }
    });
    return;
  }
  const owner=me;
  const current=()=>host.isConnected && me===owner && !suspended && !document.hidden;
  if (snapshot?.owner!==owner) snapshot={owner};
  const saved=snapshot;
  const link=(text,href,style='inline')=>{
    const a=el('a',style,text);
    a.href=href;
    return a;
  };
  const balance=box(t('钱包余额','Wallet balance'),host);
  balance.classList.add('member-wallet');
  balance.insertAdjacentHTML('afterbegin',walletArt(false));
  const eye=el('button','privacy circle');
  const sync=el('span','sync',t('同步中','Syncing'));
  const refresh=el('button','refresh-vault');
  refresh.title=t('刷新记录','Refresh records');
  refresh.setAttribute('aria-label',refresh.title);
  refresh.innerHTML=icon('refresh',17);
  balance.querySelector('h2').append(eye,sync,refresh);
  const amount=el('button','v-placeholder loading-sheen');
  amount.disabled=true;
  const address=el('div','wallet-line');
  const gram=el('button','gram');
  gram.disabled=true;
  address.append(gram);
  for(const [label,value,name] of [[t('地址','Address'),friendlyWallet(wallet),'address'],
      [t('邀请码','Invite'),me.referralCode,'invite-code']]){
    if (!value) continue;
    const chip=el('button',name,label);
    chip.title=t('复制','Copy ')+label;
    chip.setAttribute('aria-label',chip.title);
    chip.dataset.copyRef=value;
    chip.insertAdjacentHTML('beforeend',icon('copy',13));
    address.append(chip);
  }
  balance.append(amount,address);
  const locked=el('section','panel member-locked');
  const values=el('div','stake-values');
  const claimable=billRow(t('可领取 A9','Claimable A9'),'—');
  const held=billRow(t('锁仓中 A9','Locked A9'),'—');
  values.append(claimable,held);
  const help=el('button','unlock-help');
  help.setAttribute('aria-label',t('奖金解锁规则','Reward schedule'));
  help.setAttribute('aria-haspopup','dialog');
  help.innerHTML=icon('help',16);
  claimable.firstElementChild.append(help);
  help.onclick=()=>{
    const sheet=workbench(host,t,help.getAttribute('aria-label'));
    sheet.append(el('p','',t('通关后本金和 20% 奖金可领，其余 80% 奖金在 14 天内逐秒解锁。','Claim principal and 20% of rewards on a pass. The other 80% unlocks continuously over 14 days.')),
      link(t('查看锁仓记录','View stakes'),'#/round?view=stakes','btn primary'));
  };
  locked.append(values);
  locked.insertAdjacentHTML('beforeend',rewardDial(t,null));
  const dial=locked.querySelector('.member-dial');
  host.append(locked);
  const assets=box(t('我的冲关卡','My cards'),host);
  assets.classList.add('member-assets');
  assets.querySelector('h2').append(link(t('去合成','Fuse'),'#/market?tab=fusion'),
    link(t('买卡','Buy'),'#/market?tab=trade&view=buy'));
  const inventory=el('div','member-tiers');
  assets.append(inventory);
  const tabs=el('nav','segments vault-tabs');
  tabs.setAttribute('aria-label',t('我的金库','My vault'));
  host.append(tabs);
  const orders=box(t('宝箱订单','Chest orders'),host);
  orders.setAttribute('aria-label',t('宝箱订单','Chest orders'));
  orders.id='chest-orders';
  bindReferenceIcons(orders);
  orders.addEventListener('click',event=>{
    const button=event.target.closest?.('button');
    if (button && orders.contains(button) && !button.disabled) historyActions.get(button)?.call(button);
  });
  const benefits=el('div','benefits');
  const prefs=box(t('设置与通知','Alerts & settings'),host);
  host.insertBefore(benefits,prefs);
  const views={orders,benefits,settings:prefs};
  const select=key=>{
    saved.tab=key;
    for(const [id,pane] of Object.entries(views)) pane.hidden=key!==id;
    for(const b of tabs.children) b.setAttribute('aria-pressed',String(b.dataset.view===key));
  };
  for(const [key,label] of [['orders',t('订单','Orders')],['benefits',t('福利与助力','Gifts & assists')],['settings',t('设置与通知','Settings')]]){
    const tab=el('button','',label);
    tab.dataset.view=key;
    tab.onclick=()=>{
      if (saved.tab===key) return;
      select(key);
      views[key].classList.add('tab-arrived');
    };
    tabs.append(tab);
  }
  select(Object.hasOwn(views,query.view)?query.view:pendingChest?'benefits':saved.tab||'orders');
  const slot=el('div','welcome-slot');
  benefits.append(slot);
  const free=box(t('免费宝箱与助力','Free chests & assists'),benefits);
  const chain=el('div','free-chain');
  free.append(chain);
  form(free,t('帮好友助力','Assist a friend'),[['id',t('助力码','Assist ID'),'']],({id})=>assist(wallet,id.trim()));
  eye.onclick=()=>{
    masked=!masked;
    display();
    eye.querySelector('svg').classList.add('blink');
  };
  function display() {
    const u=saved.user;
    const hidden=masked;
    if (eye.getAttribute('aria-pressed')!==String(hidden)) {
      eye.title=hidden?t('显示余额','Show balance'):t('隐藏余额','Hide balance');
      eye.setAttribute('aria-label',eye.title);
      eye.innerHTML=icon(hidden?'concealed':'eye',18);
      eye.setAttribute('aria-pressed',String(hidden));
    }
    if (u!==undefined) {
      const {text,exact}=hidden?{text:'••••••'}:a9Display(u?.balanceAvailable===true?u.a9BalanceRaw:null);
      amount.className='member-amount'+(text.length>10?' long':'');
      showAmount(host,t,amount,text,exact);
      amount.append(el('small','',' A9'));
      const nano=u?.gramBalanceAvailable===true && typeof u.gramNano==='string' && /^(0|[1-9]\d*)$/.test(u.gramNano)?u.gramNano:null;
      showAmount(host,t,gram,hidden?'•••• GRAM':nano===null?t('GRAM 待确认','GRAM pending'):overview(nano).text+' GRAM',
        hidden||nano===null?'':fullAmount(nano)+' GRAM');
      gram.insertAdjacentHTML('afterbegin','<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M2 4h16L10 18Z M10 4v14"/></svg>');
    }
    // Keep the help button mounted even if a delayed refresh lands while
    // its sheet is open. Clear the previous exact values when masking.
    const total=(node,n)=>{
      const [value,exact]=!u?.ticketsAvailable || n==null?['—']:hidden?['•••••• A9']:a9Line(n);
      const number=node.lastElementChild;
      number.textContent=value;
      if (exact) number.title=exact;
      else number.removeAttribute('title');
    };
    total(claimable,u?.claimableRaw);
    total(held,u?.lockedRaw);
    locked.classList.toggle('pending',u===undefined);
    const progress=hidden?null:rewardProgress(u);
    dial.querySelector('b').textContent=progress==null?'—':progress+'%';
    dial.querySelector('circle:last-of-type').setAttribute('stroke-dasharray',(progress??0)+' 100');
  }
  function tiles() {
    const markup=inventoryTiles(t,saved.mine?.summaryByTier,inventory.children);
    if (markup) inventory.innerHTML=markup;
    inventory.classList.toggle('pending',saved.mine===undefined);
    for(const tile of inventory.children){
      tile.disabled=!saved.mine;
      if (tile.onclick) continue;
      tile.onclick=()=>{
        const tier=tile.dataset.tier;
        const counts=saved.mine.breakdown.get(tier);
        const sheet=workbench(host,t,tier+t(' 冲关卡',' pass card'));
        const art=el('div','detail-face');
        art.innerHTML=face(tier);
        sheet.append(art);
        row(sheet,t('可交易','Tradable'),counts.tradable);
        row(sheet,t('绑定','Bound'),counts.bound);
        row(sheet,t('单卡额度','Per card'),...a9Line(10n**BigInt(Number(tier[1])+10)));
        sheet.append(link(t('去卖卡','Sell'),'#/market?tab=trade&view=sell&tier='+tier,'btn'),
          link(t('去合成','Fuse'),'#/market?tab=fusion','btn'),
          link(t('去冲关','Quest'),'#/round','btn primary'));
      };
    }
  }
  const validChest=c=>/^ch_[a-f0-9]{12}$/.test(c?.chestId) && (!c.ownerWalletKey || c.ownerWalletKey===wallet);
  async function openGift(c) {
    if(!current() || !validChest(c) || c.status!=='READY' || config?.chestMall?.openEnabled!==true) return;
    const animation=panel(t,t('正在开箱','Opening chest'),'gift-result opening');
    const art=el('div','moment-art');
    const chest=el('div','moment-case');
    chest.dataset.metal=c.tier;
    chest.innerHTML='<i class="m-chest-art"></i>';
    art.append(chest);
    animation.append(art,el('strong','',t('正在确认奖励','Verifying rewards')));
    animation.showModal();
    try {
      const result=await verifiedPost(wallet,'/api/chests/'+c.chestId+'/open',{walletAddress:wallet});
      const receipt=chestReceipt(result,c.chestId,wallet);
      requireThat(receipt);
      if (!current()) return;
      const silver=result.nextUnlocked;
      let share;
      if (validChest(silver) && silver.tier==='silver' && silver.status==='ACTIVE' &&
          Number.isSafeInteger(silver.requiredAssists) && Number.isSafeInteger(silver.currentAssists) &&
          silver.currentAssists>=0 && silver.currentAssists<silver.requiredAssists) {
        const left=silver.requiredAssists-silver.currentAssists;
        share=shareButton({chestId:silver.chestId},t('分享解锁白银箱 · 还差 '+left+' 人','Share for silver · '+left+' more'));
      }
      saved.chests=saved.chests.map(item=>item.chestId===c.chestId?result.chest:
        item.chestId===silver?.chestId?silver:item);
      gifts();
      if (animation.open) showFreeChest(t,receipt,c,share);
    } catch(error) {
      if(current()) return failureNotice(error,t) || t('还不能确认开箱结果，请先查看金库再重试。','Opening not yet confirmed. Check the Vault before retrying.');
    } finally {
      animation.close();
      if(current()) void refreshHoldings(true);
    }
  }
  async function claim(kind) {
    const cards=kind==='newbie';
    let opening=false;
    try {
      const result=await verifiedPost(wallet,cards?'/api/cards/claim-newbie':'/api/chests/starter',{});
      if(!current()) return;
      if(cards) {
        if(result?.alreadyClaimed===true) return t('已领取，请在金库查看冲关卡。','Already claimed. Check your Vault cards.');
        const receipt=newbieReceipt(result,wallet);
        if(!receipt) return t('还不能确认发了几张卡，请查看金库。','Card count pending. Check your Vault.');
        showNewbie(t,receipt);
      } else {
        requireThat(Array.isArray(result?.chests) && result.chests.every(validChest));
        saved.chests=result.chests;
        gifts();
        const bronze=result.chests.find(c=>c.tier==='bronze' && c.slotIndex===1 && c.status==='READY' && c.requiredAssists===0);
        if(result.created===true && bronze && config?.chestMall?.openEnabled===true) {
          opening=true;
          return openGift(bronze);
        }
        return t('请在金库查看宝箱进度。','Check chest progress in your Vault.');
      }
    } catch(error) {
      if(error.code==='PROMO_CARD_QUOTA_EXHAUSTED') return t('赠卡额度已用完。','Gift quota exhausted.');
      throw error;
    } finally {
      if(current() && !opening) void refreshHoldings(true);
    }
  }
  function gifts() {
    slot.replaceChildren();
    chain.replaceChildren();
    const id=pendingChest;
    if(id && target?.ref!==me.referralCode?.toUpperCase() && !saved.chests?.some(c=>c.chestId===id))
      slot.append(giftBanner(t('点一下帮好友助力','Help a friend'),t('仅限已激活钱包，无需转账','Active wallet · No transfer'),t('立即助力','Help now'),()=>assist(wallet,id),'assist'));
    const count=newbieOffer(saved.mine,config);
    tabs.children[1].classList.toggle('has-gift',!!count || saved.chests?.length===0 && config?.chestMall?.enabled===true);
    if(count) slot.append(giftBanner(t('新人礼 · '+count+' 张 T1','Welcome · '+count+' T1 cards'),
      t('每个账户限领一次','Once per account'),t('免费领取','Claim free'),()=>claim('newbie'),'newbie'));
    else if(saved.mine?.newbieClaimed) slot.append(el('small','muted',t('新人冲关卡已领取','Starter cards claimed')));
    else if(saved.mine?.newbieQuota?.claimable===false) slot.append(el('small','muted',t('新人冲关卡已领完','Starter cards unavailable')));
    if (!saved.chests) {
      if(saved.chests===null) chain.append(el('p','',t('宝箱待确认','Chests unavailable')));
      return;
    }
    if (!saved.chests.length && config?.chestMall?.enabled) slot.append(giftBanner(t('免费新手箱','Free starter chest'),
      t('限量，领完即止','While supplies last'),t('领取新手箱','Claim chest'),()=>claim('starter'),'starter'));
    for(const c of saved.chests) {
      const line=el('div','tx-item');
      row(line,t(c.labelZh,c.labelEn),freeChestStatus(c.status)+(c.requiredAssists?' · '+c.currentAssists+'/'+c.requiredAssists:''));
      if(c.status==='READY' && validChest(c)){
        const canOpen=config?.chestMall?.openEnabled===true;
        const open=btn(canOpen?t('箱子已入库 · 点击开启','In Vault · Open chest'):t('箱子已入库 · 暂未开放','In Vault · Opening paused'),()=>openGift(c),'primary');
        open.disabled=!canOpen;
        line.append(open);
      }
      if(c.status==='ACTIVE' && validChest(c)){
        row(line,t('助力码','Assist ID'),c.chestId);
        line.append(shareButton({chestId:c.chestId},t('一键分享助力','Share for help'),
          t('请帮我的 A9 免费宝箱助力，无需转账。','Help unlock my free A9 chest. No transfer required.')));
      }
      chain.append(line);
    }
  }
  refreshWelcome=value=>{if(current()){config=value;gifts();}};
  let version=0;
  async function refreshHoldings(fresh=true) {
    const seq=++version;
    const valid=()=>current() && seq===version;
    balance.classList.add('syncing');
    refresh.setAttribute('aria-busy','true');
    const read=async(key,request,paint)=>{
      try {
        const value=await request;
        if(!valid())return;
        saved[key]=value;
      } catch (error) {
        if(!valid())return;
        if(!saved[key])saved[key]=null;
        say(failureNotice(error,t) || t('更新失败，请刷新后再查看。','Sync failed. Refresh to verify.'));
      }
      paint();
    };
    await Promise.all([
      read('user',readBalance(wallet,fresh),display),
      read('mine',client.get('/api/cards/mine').then(m=>{
        requireThat(Array.isArray(m?.cards) && m.cards.every(c=>!c.ownerWalletKey || c.ownerWalletKey===wallet));
        return vaultInventory(m);
      }),()=>{tiles();gifts();}),
      read('chests',client.get('/api/chests/me').then(r=>{
        requireThat(Array.isArray(r?.freeChests) && r.freeChests.every(validChest));
        return r.freeChests;
      }),gifts)
    ]);
    if(valid()){
      balance.classList.remove('syncing');
      refresh.removeAttribute('aria-busy');
    }
  }
  display();
  tiles();
  gifts();
  void refreshHoldings(false);
  watchOrders(wallet,orders,refreshHoldings,query.view==='orders');
  refresh.onclick=resumeVault=()=>{
    if (!current()) return false;
    host.inert=false;
    void refreshHoldings(true);
    watchOrders(wallet,orders,refreshHoldings);
    return true;
  };
  prefs.append(btn(t('刷新记录','Refresh records'),()=>refresh.click()));
  row(prefs,t('邀请码','Invite code'),me.referralCode);
  const squad=link('','#/team','bill-row squad-link');
  const action=el('strong','',t('去查看','View'));
  action.insertAdjacentHTML('beforeend',icon('arrowRight',16));
  squad.append(el('span','',t('战队','Squad')),action);
  prefs.append(squad,el('h3','',t('Telegram 结算提醒','Telegram settlement alerts')));
  const needsTelegram = mini && (!initData || me?.telegramBound === false);
  if (initData) prefs.append(btn(t('绑定 Telegram','Link Telegram'),()=>write('/api/me/telegram',{initData})));
  if (needsTelegram) prefs.append(el('p','',t('请在 Telegram 内重新打开 A9 以开启通知与支付，或改用网页版 a9.lat。',
    'Reopen A9 in Telegram to enable alerts and payments, or use a9.lat in your browser.')));
  const alerts=el('div','notification-settings');
  prefs.append(alerts);
  prefs.insertAdjacentHTML('beforeend',resources(t));
  fill(alerts,async ()=>{
    const p = await client.get('/api/me/notifications');
    if (p.tgUserId) {
      const toggle=btn(t('结算提醒','Settlement alerts'),
        ()=>write('/api/me/notifications',{settlementPush:!p.settlementPush}));
      toggle.setAttribute('role','switch');
      toggle.setAttribute('aria-checked',String(!!p.settlementPush));
      alerts.append(toggle);
    }
    else if (!needsTelegram) alerts.append(el('p','',mini
      ? t('尚未绑定通知接收人。','No alert recipient is linked yet.')
      : t('在 Telegram 小程序内绑定通知接收人。','Link your recipient inside the Telegram Mini App.')));
  });
}
// Carry editable text through a single repaint. Never retain a preview, a
// confirmation, or a value from another route, session or mutation.
function captureDraft(app) {
  if (!me || suspended || busy || document.hidden) return;
  const owner = me, revision = client.revision(), route = location.hash;
  const values = new Map();
  for (const field of app.querySelectorAll('input[data-draft]:enabled')) {
    const selection = field === document.activeElement ? [field.selectionStart,field.selectionEnd] : null;
    if (field.value || selection) values.set(field.dataset.draft,{value:field.value,selection});
  }
  if (!values.size) return;
  return host=>{
    if (me !== owner || revision !== client.revision() || suspended || busy || document.hidden ||
        location.hash !== route || !host.isConnected) return;
    for (const field of host.querySelectorAll('input[data-draft]:enabled')) {
      const draft = values.get(field.dataset.draft);
      if (!draft || field === document.activeElement) continue;
      field.value = draft.value;
      field.dispatchEvent(new Event('input'));
      if (draft.selection && document.activeElement === document.body) {
        field.focus({preventScroll:true});
        field.setSelectionRange(...draft.selection);
        field.scrollIntoView({block:'center',behavior:'instant'});
      }
    }
  };
}
// Only an anonymous trade panel is reusable. Do not hold a detached panel,
// its action, or any authenticated content across renders.
const tradePrompts = new WeakMap();
const connectButton = () => btn(t('连接钱包','Connect wallet'),signIn,'primary');
function mount({app,match,data,render:paint,restore,openChest,reuseTrade}) {
  // Move a pending notice back out before the next view replaces its list.
  if (message.parentNode !== document.body) document.body.append(message);
  if (__A9_DIRECT_CHECKOUT_V1__) {
    const recovery = document.getElementById('direct-recovery');
    // A visitor with no verified purchase must never see a recovery notice.
    if (recovery && savedDirectSku()) {
      recovery.textContent=t('正在恢复购买进度','Restoring purchase progress');
      recovery.hidden=false;
    } else recovery?.remove();
  }
  render = paint;
  refreshWelcome = null;
  resumeVault = null;
  if (data?.config) settings = data.config;
  for (const connect of app.querySelectorAll('[data-connect]')) connect.onclick = ()=>run(signIn);
  if (signingIn && !me) connectionFeedback(t,true);
  const wallet = suspended || document.hidden ? null : me?.walletKey;
  if (wallet) {
    delivery.restore(settings);
    const p=delivery.current();
    if (p && deliveryPanel.isConnected) renderDelivery(deliveryPanel,p,t,delivery.close,false,p.offline);
  }
  const {route:r,query} = match;
  if (!app.querySelector('.tx-vault.tx-member')) snapshot=null;
  const outlet = app.querySelector('.tx-list');
  if (reuseTrade) {
    const previous = !wallet && tradePrompts.get(outlet);
    if (previous) {
      const button = connectButton();
      previous.replaceWith(button);
      tradePrompts.set(outlet,button);
      return;
    }
    outlet?.remove();
  } else if (outlet) {
    if (wallet) {
      personal(outlet,wallet,query,r.tab==='team',data?.config);
      restore?.(outlet);
    }
    else if (me && !document.hidden) {
      const retry = box(t('恢复登录','Resume sign-in'),outlet);
      if (checkingSession) retry.append(el('p','',t('正在恢复…','Resuming…')));
      else retry.append(btn(t('重试','Retry'),resume));
    }
    if (r.tab==='team') {
      const drops = el('section','panel tx-block invite-drops');
      const account = outlet.querySelector('.member-id');
      if (account) account.before(drops);
      else outlet.append(drops);
      teamRewards(app,data);
    }
    return;
  }
  if (!data || !['/market','/market/history','/round'].includes(r.path)) return;
  const market = r.tab === 'market';
  if (market && !reuseTrade) {
    mountCatalog(app,t,data.skus);
    catalogInvites(app,data,openChest);
    if (data.config.network==='mainnet') supplyPanel(app.querySelector('.m-live:has(.m-grid)'),t);
  }
  if (!market) {
    if (!wallet || query.view!=='stakes') return;
    const back=el('a','inline',t('返回冲关','Back to Quest'));
    back.href='#/round';
    app.querySelector('.tx-quest')?.replaceWith(back);
    if(!data.roundId) app.append(el('p','muted',t('等待开轮','Waiting for a round')));
  }
  const tab = r.path === '/market/history' ? 'trade' : query.tab === 'fuse' ? 'fusion' : query.tab;
  if (market && !['fusion','trade'].includes(tab)) return;
  const host = el('div','tx-list');
  // On narrow phones a floating warning can obscure the order it asks
  // users to check. Keep that same live region above the order list.
  if (tab==='trade' && message.textContent && !message.classList.contains('safari-return')) app.append(message);
  app.append(host);
  if (!market) host.tabIndex = -1;
  if (!wallet) {
    const button = connectButton();
    box(t('登录后查看个人记录','Sign in to see your records'),host).append(button);
    if (market && tab==='trade') tradePrompts.set(host,button);
    return;
  }
  const presentFor = config => options => present({...options,config});
  const ctx = {host,t,client,config:data.config,rounds:data.rawRounds,tab,wallet,present:presentFor(data.config),
    tier:query.tier,
    onChange(confirmedOrder) {
      if (confirmedOrder && me?.walletKey===wallet) {
        // Checking the original order can finish before the wallet returns.
        // A delayed wallet reply must not override the verified receipt.
        const pending=busy?.market;
        if (pending?.wallet===wallet && pending.orderMemo===confirmedOrder) {
          pending.confirmed=true;
          say();
        } else if (confirmedOrder===noticeOrder) say();
      }
      if(me?.walletKey===wallet && !suspended) void readBalance(wallet).catch(()=>{});
    },
    onFusion(output){
      if (me?.walletKey!==wallet || upgraded.has(output.cardId)) return;
      upgraded.add(output.cardId);
      celebrations.push({wallet,output,config:data.config});
      queueMicrotask(showNext);
    },
    view:r.path === '/market/history' ? 'orders' : query.view || 'buy',canPay:canPay(data.config)};
  fill(host,async()=>{
    if (!market) return renderRound(ctx);
    await renderCards(ctx);
    restore?.(host);
  });
}
function available(sku,config) {
  const hot=config.presaleHotWallet;
  if (!canPay(config) || hot?.enabled!==true || hot.open!==true || !Array.isArray(hot.allowedSkus) ||
      !hot.allowedSkus.includes(sku.skuId) || sku.chestRewardVersion!=='fixed-2x-v1') return false;
  try { return checkoutPricing(config,sku).totalPayNano===sku.totalPayNano; }
  catch { return false; } // An incomplete or inconsistent fee schedule is view-only.
}

// Per-tab recovery hint only. Identity and order state always come from the
// authenticated API. Never persist the START proof or wallet submission.
const DIRECT_ATTEMPT_KEY = 'a9.direct.v1';
const directQuoteKey = (sku, config) => [
  sku.skuId, sku.priceNano, sku.totalPayNano, sku.baseA9Raw, sku.maxBoostA9Raw, sku.cardQuotaA9Raw, sku.chestRewardVersion,
  config?.network, config?.protocolVersion,
  config?.presaleHotWallet?.deliveryFeeNano, config?.presaleHotWallet?.refundFeeNano,
  config?.presaleHotWallet?.userFaultFeeNano ?? '', config?.presaleHotWallet?.address || '',
  config?.presaleSaleWallet?.address || '', config?.presaleHotWallet?.open, config?.presaleHotWallet?.enabled,
  JSON.stringify(config?.presaleHotWallet?.allowedSkus || []), pendingReferrer() || '', 'INSTANT'
].join('|');
function readAttempt() {
  try {
    const text=sessionStorage.getItem(DIRECT_ATTEMPT_KEY);
    if (text===null) return null;
    const item=JSON.parse(text);
    requireThat(/^a9-direct-[a-f0-9]{32}$/.test(item?.key) && typeof item.skuId==='string' &&
      typeof item.quote==='string' && typeof item.wallet==='string' && item.openMode==='INSTANT' &&
      (!Object.hasOwn(item,'orderId') || /^[a-f0-9]{32}$/.test(item.orderId)), 'STORAGE_UNAVAILABLE');
    return item;
  } catch { throw Object.assign(new Error('STORAGE_UNAVAILABLE'),{code:'STORAGE_UNAVAILABLE'}); }
}
function sameAttempt(item) {
  return JSON.stringify(readAttempt())===JSON.stringify(item);
}
// An async completion cannot overwrite a different attempt, even for the same SKU.
function updateAttempt(previous,next) {
  requireThat(sameAttempt(previous),'ATTEMPT_CONFLICT');
  try {
    if (next) sessionStorage.setItem(DIRECT_ATTEMPT_KEY,JSON.stringify(next));
    else sessionStorage.removeItem(DIRECT_ATTEMPT_KEY);
    requireThat(sameAttempt(next),'STORAGE_UNAVAILABLE');
  } catch { throw Object.assign(new Error('STORAGE_UNAVAILABLE'),{code:'STORAGE_UNAVAILABLE'}); }
  return next;
}
function directNonce() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map(v=>v.toString(16).padStart(2,'0')).join('');
}
function startAttempt(sku,wallet,config) {
  return updateAttempt(null,{key:'a9-direct-'+directNonce(),wallet,quote:directQuoteKey(sku,config),
    skuId:sku.skuId,openMode:'INSTANT',createdAt:Date.now(),phase:'creating'});
}
function savedDirectSku() {
  // A per-tab attempt can only match an authenticated wallet.
  if (!me) return null;
  try {
    const saved=readAttempt();
    return saved && saved.wallet===me.walletKey ? saved.skuId : null;
  } catch { return null; }
}
function finishDirectAttempt(item,finished,state) {
  if (!__A9_DIRECT_CHECKOUT_V1__ || !finished || !(state==='done' || (state==='closed' && item?.directClosed===true))) return;
  try {
    const saved=readAttempt();
    if (saved && saved.orderId===item.orderId && saved.skuId===item.skuId &&
        saved.wallet===mainnetKey(item.walletAddress)) {
      updateAttempt(saved,null);
      // A fast receipt may arrive while the wallet-return toast still covers
      // the vault action. Leave any unrelated notification intact.
      if (message.textContent.includes(returnNote())) say();
      // A modal dialog makes the verified receipt behind it inert. Dismiss
      // only the matching purchase sheet, never another dialog or a new buy.
      const progress=document.querySelector('#modal[open] [data-direct-progress]');
      if (progress && progressAttempt.get(progress)===saved.key) progress.closest('dialog').close();
    }
  } catch {} // A failed storage operation must never restart checkout.
}
function rememberLimit(saved,error) {
  if (!saved || !(error?.retryAt>Date.now())) return;
  if (sameAttempt(saved)) updateAttempt(saved,{...saved,retryAt:Math.max(saved.retryAt||0,error.retryAt)});
}
function checkProgressLimit(saved) {
  const until=Math.max(saved.retryAt||0,delivery.state()?.retryAt||0);
  if (until>Date.now()) throw Object.assign(new Error('RATE_LIMITED'),
    {code:'RATE_LIMITED',retryAfterSec:Math.ceil((until-Date.now())/1000)});
}
function checkDirectOrder(order,saved) {
  requireThat(/^[a-f0-9]{32}$/.test(order?.orderId) && (!saved.orderId || order.orderId===saved.orderId) &&
    order.network==='mainnet' && order.openMode==='INSTANT' && order.skuId===saved.skuId &&
    order.checkoutQuoteVersion===3 && mainnetKey(order.walletAddress)===saved.wallet,'SESSION_CHANGED');
}
// Separate from the purchase handler. No provider/login, review, cancel or send.
// An unknown id can only be looked up by the original key, never by latest SKU.
const progressAttempt=new WeakMap();
function progressButton(modal,sku,config,status) {
  const button=btn(t('查看原订单进度','View original order progress'),async()=>{
    let saved;
    try {
      saved=readAttempt();
      requireThat(saved && saved.key===progressAttempt.get(button) && saved.skuId===sku.skuId,'ATTEMPT_CONFLICT');
      const wallet=saved.wallet, generation=client.generation(), here=visit, user=me;
      const current=()=>{
        verifySession(wallet);
        requireThat(me===user && client.generation()===generation && here===visit &&
          button.isConnected && modal.open && sameAttempt(saved),'SESSION_CHANGED');
        checkProgressLimit(saved);
      };
      current();
      await client.check(wallet);
      current();
      const running=delivery.state();
      if (running && !running.finished) {
        requireThat(running.wallet===wallet && (running.orderId===saved.orderId || !running.orderId),'ATTEMPT_CONFLICT');
        expandDelivery(deliveryPanel);
        modal.close();
        await delivery.wake();
        return paymentNote();
      }
      let order;
      const byId=!!saved.orderId;
      if (byId) {
        order=await client.get(deliveryPath(saved.orderId));
        current();
        checkDirectOrder(order,saved);
      } else {
        const referrerId=saved.quote.split('|').at(-2);
        order=await client.post('/api/presale/direct-intent',{walletAddress:wallet,skuId:sku.skuId,
          openMode:'INSTANT',recoverOnly:true,...(/^[A-Z0-9]{6}$/.test(referrerId)?{referrerId}:{})},saved.key);
        current();
        checkDirectOrder(order,saved);
        requireThat(order.paymentAction==='RECOVER' && order.paymentAvailable===false && !order.startProof,'ATTEMPT_CONFLICT');
        saved=updateAttempt(saved,{...saved,phase:'order',orderId:order.orderId});
      }
      if (order.directClosed===true && ['EXPIRED','CANCELLED','REFUNDED'].includes(order.status)) {
        updateAttempt(saved,null);
        modal.close();
        return t('已确认原订单关闭。如需购买，请重新确认。','Order closed. Confirm again to make a new purchase.');
      }
      modal.close();
      const wake=delivery.arm({wallet,config,order,sku,live:false});
      try {
        if (byId) initialReceipt=order;
        wake();
      } finally { initialReceipt=undefined; }
      return t('已找到原订单，请查看交付进度。','Original order found. Check delivery progress.');
    } catch (error) {
      rememberLimit(saved,error);
      status.textContent=error?.status===404 ? paymentNote() : failure(error);
      throw error;
    }
  },'wide');
  const active=readAttempt();
  if (!active || active.wallet!==me?.walletKey || active.skuId!==sku.skuId) return;
  progressAttempt.set(button,active.key);
  button.dataset.directProgress='1';
  status.before(button);
}
function directLabel(phase) {
  return ({
    preparing:t('正在准备购买','Preparing purchase'), creating:t('正在创建或恢复订单','Creating or restoring order'),
    checking:t('正在核对订单和价格','Verifying order and price'), wallet:t('请在钱包确认付款','Confirm payment in your wallet'),
    submitted:t('付款已提交，正在确认','Payment submitted · Verifying'),
    unknown:t('付款结果还未确认，请勿重复付款','Payment result is unknown · Do not pay again'),
    retry:t('订单是否创建成功还未确认。请只查询原订单，勿重复付款','Order result unknown · Retry lookup only. Do not pay again.'),
    ready:t('付款前请核对金额和收款方','Check amount and recipient before payment'),
  })[phase] || phase;
}
function directDetail(sku, config, pricing, t) {
  const recipient = config?.presaleSaleWallet?.address || config?.presaleHotWallet?.address;
  let recipientText = t('订单锁定后再次核对','Verified again after order lock');
  if (recipient) { try { recipientText = shortWallet(recipient); } catch {} }
  const detailRow = (label,value) => `<div class="buy-line"><span>${label}</span><strong>${value}</strong></div>`;
  return `<div class="m-live-detail direct-detail">
    ${buySummary(sku,t,config,String(pricing.totalPayNano),sku.baseA9Raw)}
    <div class="buy-breakdown">
      ${detailRow(t('箱价','Chest'),raw(pricing.priceNano)+' GRAM')}
      ${detailRow(t('配送费','Delivery'),raw(pricing.deliveryFeeNano)+' GRAM')}
      ${detailRow(t('付款钱包','Payment wallet'),me?.walletKey ? shortWallet(me.walletKey) : t('连接后由本人确认','Confirmed by you after connection'))}
      ${detailRow(t('收款方','Recipient'),recipientText)}
      ${detailRow(t('冲关所需 A9','A9 needed for entry'),a9Display(sku.cardQuotaA9Raw).text+' A9')}
      ${detailRow(t('退款扣费','Refund fee'),raw(pricing.refundFeeNano)+' GRAM')}
      ${pricing.userFaultFeeNano === null || pricing.userFaultFeeNano === undefined ? '' : detailRow(t('用户原因扣费','User error fee'),raw(pricing.userFaultFeeNano)+' GRAM')}
    </div>
    <p class="m-note">${t('付款前会再次核对钱包、网络、金额、收款方、备注和有效期。退款只扣一项，通常扣退款费。只有因你的操作退款，且上面列出的用户原因扣费更高时，才扣较高的那一项。结果未确认时保留原订单，不会自动取消、解除锁定或再次付款。','We recheck the wallet, network, amount, recipient, memo and expiry before payment. Only one refund fee applies. You pay the standard fee unless a buyer mistake caused the refund and the listed user error fee is higher. Until confirmed, your order stays locked. No automatic cancellation or repeat payment.')}</p>
    <p class="m-final" role="status"></p>
  </div>`;
}
function directConnected(wallet) {
  const account=sdk?.current();
  if (!wallet || account?.chain !== '-239') return false;
  try { return mainnetKey(account.address) === wallet; }
  catch { return false; }
}
async function reconnectDirectWallet(wallet) {
  if (directConnected(wallet)) return;
  if (!sdk) await provider();
  sdk.begin?.();
  const user = await client.login(connect);
  // Reauthentication replaces the shared cookie even for the same wallet.
  // Invalidate peer views without sharing an account or any proof.
  sessionBus?.postMessage(null);
  requireThat(user?.walletKey === wallet && mainnetKey(sdk.current()?.address) === wallet, 'SESSION_CHANGED');
  me = user;
}
function legacyChest({sku,modal,data,render}) {
  forgetSelection();
  const thumb=modal.querySelector('.buy-total .m-chest-art');
  if (thumb) void decodeChests().then(image=>{
    if (thumb.isConnected && image) thumb.style.setProperty('--atlas','url("'+image.src+'")');
  });
  const target = modal.querySelector('.m-final');
  const config = data.config;
  const reward = referralStrip(sku,config,true);
  if (reward) target.after(reward);
  if (data?.config) settings = data.config;
  if (!available(sku,config)) return;
  const wallet = me?.walletKey;
  const button = btn(wallet ? t('创建订单','Create order') : t('连接钱包','Connect wallet'),async ()=>{
    modal.close();
    if (!wallet) {
      if (me) { returnSku={id:sku.skuId,until:Date.now()+300000}; return render(); }
      return signIn(sku.skuId);
    }
    verifySession(wallet);
    if (delivery.current() && !delivery.current().finished) {
      expandDelivery(deliveryPanel);
      return paymentNote();
    }
    delivery.close();
    await client.check(wallet);
    requireThat(canPay(config),'QUOTE_CHANGED');
    // D-14: carry the launch invite as the existing `referrerId` field when the
    // post-login attribution has not consumed it yet. The server resolves it
    // (and keeps first-touch attribution); self-referral is never sent.
    const referrerId = pendingReferrer();
    const order = await client.post('/api/presale/intent',{walletAddress:wallet,skuId:sku.skuId,openMode:'INSTANT',
      ...(referrerId ? {referrerId} : {})},crypto.randomUUID());
    present({...reviewOrder({order,sku,client,config,wallet,t,channel}),config});
  },'primary wide');
  if (!wallet) button.dataset.connect='';
  target.replaceWith(button);
}
function directChest({sku,modal,data,render}) {
  forgetSelection();
  const thumb=modal.querySelector('.buy-total .m-chest-art');
  if (thumb) void decodeChests().then(image=>{
    if (thumb.isConnected && image) thumb.style.setProperty('--atlas','url("'+image.src+'")');
  });
  const config = data.config;
  const reward = referralStrip(sku,config,true);
  if (data?.config) settings = data.config;
  const savedSku=savedDirectSku();
  if (!available(sku,config)) {
    if (savedSku===sku.skuId && me?.walletKey) {
      const status=el('p','m-final',directLabel('unknown'));
      modal.append(status);
      progressButton(modal,sku,config,status);
    }
    return;
  }
  const pricing = checkoutPricing(config,sku);
  const detail = modal.querySelector('.m-live-detail');
  if (!detail) return;
  detail.outerHTML = directDetail(sku,config,pricing,t);
  if (reward) modal.querySelector('.direct-detail')?.after(reward);
  let locked = false;
  const currentWallet = () => me?.walletKey;
  const amountLabel = raw(pricing.totalPayNano)+' GRAM';
  const status=modal.querySelector('.direct-detail .m-final');
  const hold=(phase='unknown')=>{
    locked=true;
    button.disabled=true;
    button.setAttribute('aria-busy','false');
    button.textContent=phase==='submitted' ? t('正在核对原订单','Verifying original order') : t('已暂停付款','Payment paused');
    const own=savedDirectSku()===sku.skuId;
    status.textContent=own ? directLabel(phase) : failure({code:'ATTEMPT_CONFLICT'});
    if (own && !modal.querySelector('[data-direct-progress]')) progressButton(modal,sku,config,status);
  };
  function showConnection() {
    if (locked) return;
    const wallet=currentWallet(), connected=directConnected(wallet);
    button.textContent=connected ? t('立即购买 · '+amountLabel,'Buy now · '+amountLabel)
      : t('连接钱包，继续购买 · '+amountLabel,'Connect wallet to continue · '+amountLabel);
    status.textContent=connected ? t('钱包已连接，付款需在钱包内确认。','Wallet connected. Confirm payment in your wallet.')
      : wallet ? t('网站已登录，钱包未连接。连接后仍需本人确认付款。','Signed in. Reconnect your wallet, then confirm payment there.')
      : t('先连接钱包登录。付款仍需本人确认。','Connect your wallet to sign in. Payment requires separate confirmation.');
  }
  const button = btn('',async ()=>{
    if (locked) return;
    const set = phase => { status.textContent=directLabel(phase); button.setAttribute('aria-busy',String(!['ready','retry'].includes(phase))); };
    const wallet = currentWallet();
    if (!wallet) {
      locked = true;
      button.disabled = true;
      set('preparing');
      if (me) { returnSku={id:sku.skuId,until:Date.now()+300000}; locked=false; button.disabled=false; return render(); }
      returnSku={id:sku.skuId,until:Date.now()+300000};
      let result;
      try { result=await signIn(sku.skuId); }
      catch (error) {
        // No payment attempt starts during login. Allow a new connection
        // gesture only while this same, signed-out sheet is still active.
        if (button.isConnected && modal.open && !me) {
          returnSku=null;
          locked=false;
          button.disabled=false;
          button.setAttribute('aria-busy','false');
          status.textContent=failure(error);
        }
        throw error;
      }
      if (button.isConnected && modal.open) {
        if (!me?.walletKey) {
          locked=false;
          button.disabled=false;
          button.setAttribute('aria-busy','false');
          showConnection();
          return result;
        }
        if (savedDirectSku()) return hold();
        locked=false;
        button.disabled=false;
        button.setAttribute('aria-busy','false');
        showConnection();
      }
      return result;
    }
    locked = true;
    button.disabled = true;
    let attempt,wake;
    const here=visit;
    try {
      if (readAttempt()) return hold();
      if (delivery.current() && !delivery.current().finished) {
        expandDelivery(deliveryPanel);
        modal.close();
        return paymentNote();
      }
      set('preparing');
      await reconnectDirectWallet(wallet);
      // Never store this comparison alongside the order or idempotency key.
      const continuity={nonce:directNonce()};
      const generation=client.generation(), user=me;
      const current=()=>{
        verifySession(wallet);
        requireThat(me===user && client.generation()===generation && here===visit && modal.open &&
          button.isConnected && sdk.current()?.chain==='-239' &&
          mainnetKey(sdk.current().address)===wallet,'SESSION_CHANGED');
      };
      current();
      await client.check(wallet,continuity);
      current();
      requireThat(canPay(config),'QUOTE_CHANGED');
      attempt=startAttempt(sku,wallet,config);
      set('creating');
      const referrerId=pendingReferrer();
      let order;
      try {
        order=await client.post('/api/presale/direct-intent',{walletAddress:wallet,skuId:sku.skuId,
          openMode:'INSTANT',...(referrerId ? {referrerId} : {})},attempt.key);
      } catch (error) {
        // The risk gate can also reject a replay with an existing order. Only
        // this brand-new request can release its own unchanged creating record.
        const cardShortage=(error.status===503 && error.code==='CARD_SUPPLY_EXHAUSTED') ||
          (error.status===400 && error.code==='PROMO_CARD_QUOTA_EXHAUSTED');
        if (cardShortage || (error.status===503 && ['HOT_WALLET_LOW_INVENTORY','HOT_WALLET_BELOW_HARD_STOP'].includes(error.code))) {
          current();
          await client.check(wallet,continuity);
          current();
          const latestConfig=offers?.config || settings;
          const latest=latestConfig?.chestMall?.skus?.find(item=>item.skuId===sku.skuId);
          requireThat(attempt.phase==='creating' && !attempt.orderId && latest &&
            directQuoteKey(latest,latestConfig)===attempt.quote && directQuoteKey(sku,config)===attempt.quote,'ATTEMPT_CONFLICT');
          attempt=updateAttempt(attempt,null);
          // This quota is for chest rewards, not the new-user card grant.
          if (cardShortage) throw Object.assign(new Error('CHEST_CARD_SHORTAGE'),{code:'CHEST_CARD_SHORTAGE'});
        }
        throw error;
      }
      current();
      checkDirectOrder(order,attempt);
      attempt=updateAttempt(attempt,{...attempt,phase:'order',orderId:order.orderId});
      requireThat(order.paymentAction==='START','ATTEMPT_REVIEW_UNKNOWN');
      set('checking');
      let review;
      const prepareDirect = async checkedReader => {
        review = reviewOrder({order,sku,client:checkedReader,config,wallet,t,channel});
        const intent = await review.prepare();
        requireThat(/^[a-f0-9]{64}$/.test(order.startProof || ''),'ATTEMPT_REVIEW_UNKNOWN');
        intent.startProof=order.startProof;
        current();
        attempt=updateAttempt(attempt,{...attempt,phase:'reviewing'});
        set('wallet');
        return intent;
      };
      await reviewAndSend({client,wallet,current:sdk.current,prepareDirect,strictReview:true,continuity,send:tx=>{
        current();
        attempt=updateAttempt(attempt,{...attempt,phase:'sending'});
        wake = delivery.arm({wallet,config,...review.purchase});
        // Lock the attempt, not the whole application. Even a never-settling
        // wallet promise must leave the original order readable and logout usable.
        hold('wallet');
        say(returnNote());
        const response=sdk.send(tx);
        busy=false;
        return response;
      }});
      wake?.();
      if (here===visit && modal.open && button.isConnected && me===user &&
          client.generation()===generation && sameAttempt(attempt)) hold('submitted');
      return t('付款已提交，请勿重复付款。','Payment submitted. Do not pay again.');
    } catch (error) {
      wake?.();
      if (attempt || error?.code==='STORAGE_UNAVAILABLE' || savedDirectSku()) {
        if (here===visit && modal.open && button.isConnected && (!wake || sameAttempt(attempt))) {
          hold(attempt && !attempt.orderId ? 'retry':'unknown');
          if (error?.code==='DIRECT_ORDER_UNRESOLVED') status.textContent=paymentNote();
          else if (error?.code==='QUOTE_CHANGED' || error?.retryAt || error?.code==='STORAGE_UNAVAILABLE')
            status.textContent=failure(error);
        }
        rememberLimit(attempt,error);
        return error?.retryAt || failureNotice(error,t) ? failure(error) : paymentNote();
      }
      status.textContent=failure(error);
      button.setAttribute('aria-busy','false');
      button.disabled=false;
      locked=false;
      throw error;
    }
  },'primary wide');
  button.dataset.direct='1';
  button.addEventListener('bridgechange',showConnection);
  showConnection();
  status.before(button);
  if (currentWallet() && savedSku) hold();
}
// Theme changes rebuild the header without remounting the current page.
document.querySelector('#header').addEventListener('click',event=>{
  if (!event.target.closest('[data-wallet]')) return;
  if (me) walletMenu();
  else void run(signIn);
});
export const experience = {
  captureDraft,updateOffers,
  // Keep Telegram's original launch fragment in memory for wallet login.
  launchHash: target?.skuId ? '#/market' : mini && target?.chestId ? '#/rewards' : null,
  teamRewards,supplyPanel,guide,guidePool,
  account:()=>walletButton(t,me && !leaving && shortWallet(me.walletKey),signingIn),
  vault:()=>privateView(t,false,!!me),team:()=>privateView(t,true,!!me),mount,chest:__A9_DIRECT_CHECKOUT_V1__ ? directChest : legacyChest,
  dashboard:(options,details)=>dashboard(options,!!me,details),pricePanel,questFrame,marketTools,catalogSummary,priceStatus,about,
};
