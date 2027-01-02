import {encodeTextCommentBoc} from '../../../backend/src/vendor/v15-tx.js';
import * as plans from './preselection.js';
import {accountReader} from './account-reader.js';
import * as accountUI from './account-ui.js';
import {markRealm} from '../js/realm-art.js';
import {createVaultViews} from './vault-views.js';
import {mountLedger} from './vault-feed.js';
import {realmReward,realmCards,realmAmount,realmInventory} from '../js/realm-rewards.js';
import {isBlind,validQuantity,blindResult,orderSku} from '../js/blind-box.js';
import {deliveryObserver,expandDelivery,renderDelivery} from './delivery.js';
import {workbench,element as el,billRow} from './workbench.js';
import {panel,newbieReceipt,chestReceipt,momentArt,stage,showFusion,showReceipt,nextFusion,shareableSku,receiptSku,receiptCards} from './milestones.js';
import {boxOffer,bindBoxQuote,outcomes,addInviteTab} from '../js/box-offer.js';
import {buySummary,boxRisk} from '../js/live-market.js';
import {openPoster} from './poster.js';
import {supplyPanel} from './supply.js';
import {privateClient, reviewAndSend, requireThat, mainnetKey, friendlyWallet, shortWallet} from './client.js';
import {reviewOrder, deliveryPath, ordersPath, shareOrderStrings, orderState, deliveryStep, checkoutAvailable, checkoutPricing, stockRejection} from './checkout.js';
import {failureNotice} from './notices.js';
import {manualSafariReturn} from './return-policy.js';
import {readTelegramInitData, readTelegramStartParam, botDestination, readLaunch, buildInviteLinks, chestLink, teamInvite} from './launch.js';
import {reports,reportLink,teamIssue} from './team.js';
import {raw,fullAmount,a9Display,a9Line,overview} from '../js/money.js';
import {bindSheet,cardFace,icon,illuminate} from '../js/primitives.js';
import {walletButton, connectionFeedback, showAmount} from './controls.js';
import {dashboard, priceStatus, guide, guidePool, pricePanel, questFrame, resources} from './dashboard.js';
import {about, reference, foldedReference, bindReferenceIcons} from './verification.js';
import {privateView, marketTools, decodeChests, mountCatalog, catalogSummary, walletArt, inventoryTiles, rewardDial, rewardProgress, face, referralDrops} from './panels.js';

import {starterRoute,endStarter,welcomeGuest,showStarterRules,eligibility,newStarterBatch} from './newcomer.js';
import {tradeInventory,detailTradeRows,tradeGroups,starterTerms} from './trade-inventory.js';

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
  t('钱包确认后若未返回，请切回本页。','After confirming, switch back if needed.');
const paymentNote = () => t('请到金库查看订单，切勿重复付款。','Check your Vault orders. Do not pay twice.');
function urlButton() {
  const button = el('button','url-copy',t('复制当前网址','Copy page link'));
  button.type = 'button';
  button.onclick = async event=>{
    // TonConnect dismisses the picker on a click outside its sheet.
    event.stopPropagation();
    // Preserve only an unambiguous squad target, never launch credentials or personal invites.
    const route = location.hash.match(/^#\/(?:round|team|market(?:\/history)?|rewards)(?=\?|$)/)?.[0] || '#/round';
    const id = teamInvite();
    button.textContent = await copyText(location.origin+'/'+route+(id?'?teamId='+id:'')) ? t('已复制','Copied') : t('复制失败','Copy failed');
  };
  return button;
}
let me, sdk, render, busy = false, dialog;
let suspended = document.hidden, resumeVersion = 0, checkingSession = false;
let orderVersion = 0, resumeTimer, resumeAfter=0, resumeFailures=0, resumeFlight=null, masked = false;
const client = privateClient({surface, origin:location.origin, expired:reset, telegramInitData:()=>initData});
const canPay = (config,at) => (mini || window.top === window) && checkoutAvailable(config,channel,at);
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
  if(e?.code==='STAKE_NOT_ELIGIBLE') return t('当前账户暂不符合本轮参与条件。','This account is not eligible for this round.');
  if(e?.code==='INSUFFICIENT_GRAM') return t('GRAM 不足，需补足转账金额和网络费。','Add GRAM for the transfer and network fees.');
  if(e?.code==='INSUFFICIENT_A9') return t('A9 余额不足，请先补足 A9。','Not enough A9. Top up first.');
  const shared = failureNotice(e, t) || teamIssue(e?.code,t);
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
function closeMoments() {
  for (const popup of document.querySelectorAll('dialog.moment[open]')) popup.close();
}
function reset() {
  // A revoked account cannot finish a wallet prompt in the next account.
  // Only detach the UI lock. The client still guards the outstanding intent.
  if (busy?.signing) {
    busy=false;
    say();
  }
  cancelVaultCopy?.();
  vaultViews?.closeBoxes();
  if(me)endStarter();
  snapshot=null;
  resumeVault=null;
  forgetSelection();
  celebrations.length=0;
  closeMoments();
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
    case 'notbound': return t('绑定失败，请核对邀请码和原邀请人。','Link failed. Check the code and current inviter.');
    case 'manual': return t('邀请码已提交，请查看绑定结果。','Code submitted. Check your inviter.');
    case 'failed': return t('下单时重试绑定，也可手填邀请码。','We’ll retry at checkout. You can also enter the code.');
    default: return '';
  }
}
// Clipboard permission can remain pending after a WebView loses focus. Only
// the most recent, still visible account may publish feedback or reveal a value.
let cancelVaultCopy;
function copyWalletField(button, value, current, notice, fieldLabel) {
  if (!button.isConnected || !current() || button.hasAttribute('aria-disabled')) return;
  cancelVaultCopy?.();
  const restore=()=>{
    button.removeAttribute('aria-disabled');
    button.removeAttribute('aria-busy');
    button.classList.remove('copy-failed');
    delete button.dataset.feedback;
    button.setAttribute('aria-label',button.title);
  };
  let timer;
  const clear=cancelVaultCopy=()=>{
    clearTimeout(timer);
    restore();
    notice.replaceChildren();
    cancelVaultCopy=null;
  };
  const label=fieldLabel || (button.classList.contains('address')?t('钱包地址','Wallet address'):t('邀请码','Invite code'));
  const waiting=t('正在复制','Copying');
  button.setAttribute('aria-disabled','true');
  button.setAttribute('aria-busy','true');
  button.dataset.feedback=waiting;
  notice.textContent=waiting+'…';
  let done=false;
  function finish(ok) {
    if (done || cancelVaultCopy!==clear) return;
    done=true;
    clearTimeout(timer);
    if (!current() || !button.isConnected) return clear();
    const feedback=ok?t('已复制','Copied'):t('复制失败','Copy failed');
    button.removeAttribute('aria-busy');
    button.dataset.feedback=ok?feedback:t('手动复制','Select');
    button.setAttribute('aria-label',feedback);
    if (ok) {
      notice.textContent=label+t('已复制',' copied');
      timer=setTimeout(clear,1500);
    } else {
      button.classList.add('copy-failed');
      const field=el('textarea');
      field.rows=value.length>16?3:1;
      field.readOnly=true;
      field.spellcheck=false;
      field.value=value;
      field.setAttribute('aria-label',label);
      field.onclick=()=>field.select();
      const close=el('button','circle');
      close.setAttribute('aria-label',t('关闭','Close'));
      close.innerHTML=icon('x',16);
      close.onclick=()=>{clear();button.focus({preventScroll:true});};
      notice.replaceChildren(el('span','',t('请长按复制','Press and hold to copy')+' · '+label),close,field);
      timer=setTimeout(restore,650);
    }
  }
  timer=setTimeout(()=>finish(false),1800);
  // Call directly within the click. Do not retry an old clipboard write on
  // a later gesture, after a timeout, or after a wallet change.
  try {
    const write=navigator.clipboard.writeText(value);
    if (typeof write?.then!=='function') return finish(false);
    write.then(()=>finish(true),()=>finish(false));
  } catch { finish(false); }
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
  if (button.closest('.wallet-line')) return;
  // Native disabled drops keyboard focus. Guard repeat clicks above, and
  // preserve the original icon for non-wallet references.
  button.setAttribute('aria-disabled','true');
  const ok = await copyText(button.dataset.copyRef);
  const original = button.innerHTML;
  const feedback = ok ? t('已复制','Copied') : t('复制失败','Copy failed');
  button.innerHTML = ok ? icon('check',17) : icon('help',17);
  button.classList.toggle('copy-failed',!ok);
  button.setAttribute('aria-label',feedback);
  setTimeout(()=>{
    button.removeAttribute('aria-disabled');
    button.classList.remove('copy-failed');
    button.innerHTML = original;
    button.setAttribute('aria-label',button.title);
  },1500);
});
async function shareInvite(link, message = t('一起来 A9 看秘境和冲关挑战','Join me on A9')) {
  if (mini && typeof window.Telegram?.WebApp?.openTelegramLink === 'function') {
    try {
      window.Telegram.WebApp.openTelegramLink('https://t.me/share/url?url='+encodeURIComponent(link)+'&text='+encodeURIComponent(message));
      return t('已打开 Telegram 分享。','Telegram sharing opened.');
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
      if (opened) return t('已打开 Telegram 分享。','Telegram sharing opened.');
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
    const valid=poster=>!leaving && me?.walletKey===wallet && code===String(me.referralCode||'').toUpperCase() &&
      !suspended && !document.hidden && !busy &&
      (poster ? poster.open : button.isConnected && (!document.querySelector('dialog[open]') || button.closest('dialog[open]')));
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
  paint:paintDelivery,
});
// Cookie sessions are shared between tabs. Send an invalidation only, never an identity.
const sessionBus=!mini && typeof BroadcastChannel==='function' ? new BroadcastChannel('a9-session') : null;
if (sessionBus) sessionBus.onmessage=()=>{
  if (leaving || !(me || checkingSession || signingIn)) return;
  // Another tab changed the shared cookie. Retire both automatic and
  // explicit logins, without revoking the other tab's session.
  signedOut=true;
  if (signingIn || reconnecting) sdk?.cancel?.();
  reset();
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
  const {text:amount,exact}=a9Display(o.totalA9Raw);
  const receipt={amount,exact,cards:receiptCards(o)};
  const result=blindResult(o,sku);
  if (result) receipt.details=[
    t('保底 ','Min ')+raw(o.baseA9Raw)+t(' + 加赠 ',' + bonus ')+raw(o.bonusA9Raw)+' A9',
    t('卡面合计 ','Card value ')+raw(o.cardQuotaA9Raw)+' A9',
    t('仅用本次奖励，单轮最多可锁 ','Max stake from this realm ')+raw(result.stakeRaw)+' A9',
  ];
  if (!config.chestMall.skus.some(s=>s.skuId===sku.skuId) || !config.presaleHotWallet.allowedSkus.includes(sku.skuId))
    return showReceipt(t,receipt,sku,[]);
  const drops=referralDrops(config,sku.skuId);
  const actions=[];
  if (drops && me.referralCode) {
    const invite=shareButton({skuId:sku.skuId},isBlind(sku)?t('邀好友购同款','Invite a buyer'):t('邀请好友购此箱 · 可得 ','Invite a buyer · Earn ')+drops,
      t('一起看看 A9 的','Explore A9 · ')+t(sku.zh,sku.en));
    if (isBlind(sku) && !invite.disabled) {
      const reward=el('div','realm-invite',t('每个秘境的邀请奖励','Your reward per realm'));
      reward.append(inviteReward(sku,config,drops));
      actions.push(reward);
    }
    actions.push(invite);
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

// referralDrops validates each tier and count before any markup is built.
function inviteReward(sku,config,reward) {
  const label=el('strong','',reward);
  if (isBlind(sku)) label.innerHTML=realmCards(config.questCards.chestReferralDrops[sku.skuId]);
  return label;
}
function referralStrip(sku,config,detail=false) {
  const reward = referralDrops(config,sku.skuId);
  if (!reward) return null;
  const line = el('div','referral-strip');
  const text = el('div','');
  text.append(el('span','',detail ? isBlind(sku)?t('邀请奖励 · 每个秘境','Referral reward per realm'):t('好友购箱 · 邀请奖励','Referral reward')
    : t('邀购奖励','Invite reward')),inviteReward(sku,config,reward));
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
  return t('仅限已绑定的直邀好友。整单完成后按件发卡，送完即止。','Linked direct invites only. Earn cards per realm after the full order completes, while available.');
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
    markRealm(art,sku.skuId);
    art.setAttribute('aria-hidden','true');
    const text = el('div','');
    text.append(el('span','',t(sku.zh,sku.en)),inviteReward(sku,data.config,reward));
    item.append(art,text,skuShare(sku));
    grid.append(item);
  }
  if (grid.childElementCount) panel.append(el('h2','',data.skus.some(isBlind)?t('邀好友买秘境，得冲关卡','Earn cards from realm referrals'):t('邀好友购箱，得冲关卡','Earn cards from chest referrals')),grid,el('p','muted',rewardTerms()));
}

// A single optional stylesheet for the catalog. A slow or failed load never
// gates the art, hit targets or checkout. Do not retain cards across routes.
let realmMotion, realmView, realmPreference;
function watchRealms(grid) {
  if (!realmMotion) {
    realmPreference ??= matchMedia('(prefers-reduced-motion:reduce)');
    if (realmPreference.matches) {
      realmPreference.onchange=()=>watchRealms(grid);
      return;
    }
    realmPreference.onchange=null;
    realmMotion=el('link',null);
    realmMotion.rel='stylesheet';
    realmMotion.href='./chests/motion.css';
    realmMotion.onerror=()=>{ realmMotion.remove(); realmMotion=null; };
    document.head.append(realmMotion);
  }
  if (globalThis.IntersectionObserver) {
    realmView ??= new IntersectionObserver(entries=>{
      for (const e of entries) e.target.toggleAttribute('data-away',!e.isIntersecting);
    });
    for (const card of grid.children) realmView.observe(card);
  }
}

// Independent card-only checkout. No first-edition prize, presale memo, or payout path is reused.
function mountPeriod(grid,config){
  for(const slot of grid.querySelectorAll('[data-card-sale]')){
    const f=config.chestMall.cardEditions.find(x=>x.sku===slot.dataset.cardSale);
    if(!f?.checkout||f.a9!==0||slot.childElementCount)continue;
    const pick=el('select','btn');
    pick.setAttribute('aria-label',t('购买数量','Quantity'));
    for(let n=1;n<=Math.min(10,f.available);n++)pick.append(new Option('× '+n,String(n)));
    const label=t('购买纯卡秘境','Buy cards only');
    const buy=btn(me?label:t('连接钱包','Connect wallet'),async()=>{
      if(!me)return signIn();
      const wallet=me.walletKey,qty=Number(pick.value),total=String(f.price*qty+f.feeNano);
      const cards=Object.entries(f.cards).map(([k,n])=>k+' × '+n).join(' · ');
      requireThat(qty>0&&qty<=10&&Number.isSafeInteger(+total)&&f.available>=qty&&slot.isConnected);
      present({title:t('第 '+f.number+' 期 · 纯卡秘境','Edition '+f.number+' · Cards only'),config,
        rows:[[t('每盒冲关卡','Cards per box'),cards],[t('A9 奖励','A9 reward'),t('不含 A9','No A9')],
         [t('单价 × 数量','Price × units'),String(f.price/1e9)+' GRAM × '+qty],
         [t('每盒有效邀请','Per eligible referral'),f.tier+' × '+f.gift],
         [t('发货费','Delivery'),String(f.feeNano/1e9)+' GRAM'],
         [t('实付（网络费另计）','Total excluding network fee'),String(+total/1e9)+' GRAM'],
         [t('收款地址','Recipient'),f.recipient,null,'wallet']],
        prepare:async()=>{
          const o=await verifiedPost(wallet,'/api/presale/period',{walletAddress:wallet,sku:f.sku,
            batch:f.batch,digest:f.digest,qty});
          requireThat(o?.wallet===wallet&&o.recipient===f.recipient&&o.sku===f.sku&&o.qty===qty&&o.batch===f.batch&&
            o.digest===f.digest&&o.kind==='CARDS_ONLY'&&o.a9===0&&o.total===total&&/^pc_[a-f0-9]{40}$/.test(o.id)&&
            Number.isSafeInteger(o.expires)&&JSON.stringify(o.cards)===JSON.stringify(f.cards),'SIGNING_ORDER_RECHECK_REQUIRED');
          return {action:'card_period',refId:o.id,transaction:{validUntil:o.expires,messages:[{address:o.recipient,
            amount:total,payload:encodeTextCommentBoc('A9_CARDS:'+o.id)}]}};
        },beforeSend:()=>verifySession(wallet),after:async()=>{
          location.hash='#/rewards?view=boxes';
          return t('到账以金库核验为准，请勿重复付款。','Check receipt in Vault. Do not pay again.');
        }});
    },'primary');
    if(!canPay(config))buy.disabled=true;
    slot.append(pick,buy);
  }
}
function mountOffers(app,data,openChest) {
  const grid = app.querySelector('.m-live .m-grid');
  if (!grid) { forgetSelection(); return; }
  if (grid.classList.contains('blind-grid')) watchRealms(grid);
  if(data.config?.chestMall?.cardEditions)mountPeriod(grid,data.config);
  // Direct login and a delayed cookie restore keep the original sheet mounted.
  const pending=me && document.querySelector('#modal[open] .realm-share[data-await-share]');
  if (pending) {
    const sku=data.skus.find(item=>item.skuId===pending.dataset.awaitShare);
    if (sku && available(sku,data.config)) signedRealmActions(pending,sku);
  }
  for (const card of grid.querySelectorAll(':scope:not(.blind-grid) > [data-chest]')) {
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
  const recover = !!savedSku && savedSku===id;
  const sku = data.skus.find(s=>s.skuId===id) || (recover && data.legacySkus?.find(s=>s.skuId===id));
  forgetSelection();
  if (!sku || document.querySelector('dialog[open]')) return;
  if (resume && (!me || Date.now()>=resume.until || !available(sku,data.config))) return;
  openChest(id,recover,resume?.quantity);
  if (resume?.invite && !recover) document.querySelector('#modal[open] #bo-tab-invite')?.click();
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
  section.append(el('p','muted',t('好友首次通过链接登录后永久绑定。邀请码与战队 ID 不同。','Friends who sign in through your link are linked to you permanently. Invite codes differ from squad IDs.')));
  const status = referralMessage();
  if (status) section.append(el('p','muted',status));
  // Manual invite-code entry remains available (also prefilled from a web ref link).
  form(section,t('绑定邀请人','Link inviter'),[['ref',t('邀请码','Invite code'),teamInvite()===null ? query.ref || pendingReferral?.code || '' : '']],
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
async function signIn(skuId,quantity,invite=false) {
  if (me || signingIn || leaving) return;
  signingIn = true;
  resumeVersion++;
  checkingSession = false;
  client.clear();
  try {
    connectionFeedback(t,true);
    return await login(skuId,quantity,invite);
  } finally {
    signingIn = false;
    connectionFeedback(t,false);
  }
}
async function login(skuId,quantity,invite) {
  const here = visit;
  const until = Date.now()+300000;
  const generation=client.generation();
  await provider();
  requireThat(generation===client.generation(), 'SESSION_CHANGED');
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
  if (skuId && here===visit && Date.now()<until) returnSku={id:skuId,until,quantity,invite};
  render();
  document.querySelector('#header [data-linked]')?.classList.add('wallet-arrived');
  // Referral attribution never delays or blocks sign-in: submit once in the
  // background and repaint when the status is known.
  if (pendingReferral && teamInvite()===null) void attributePendingReferral().then(()=>{
    if (me === user) render?.(true);
  });
}
async function logout() {
  if (leaving) return;
  leaving = signedOut = true;
  closeMoments();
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
      if (server.reason?.code==='RATE_LIMITED') {
        return t('未能确认退出。','Sign-out not confirmed. ') + failureNotice(server.reason,t);
      }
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
  for (const [label,href,glyph] of [[t('查看当前钱包的金库','Go to Vault'),'#/rewards','wallet'],
    [t('我的订单','My orders'),'#/rewards?view=orders','receipt']]) {
    const link = el('a','wallet-option',label);
    link.href = href;
    link.onclick = ()=>{menu.close(); if (location.hash===href) window.scrollTo(0,0);};
    link.insertAdjacentHTML('afterbegin',icon(glyph,20));
    link.insertAdjacentHTML('beforeend',icon('chevronRight',16));
    sheet.append(link);
  }
  if(settings?.t9Entry==='https://t.me/A9_TonBot?start=t9'){
    const wallet=me.walletKey;
    if(me.telegramBound===false){
      const open=el('a','wallet-option',t('在 A9 小程序关联 T9','Link T9 in the A9 Mini App'));
      open.href='https://t.me/A9_TonBot?startapp=a9_vault';
      sheet.append(open);
    }else{
      const info=el('p','',t('仅同一 Telegram 账号可用，最长 15 分钟。断开钱包即失效。','Same Telegram account only. Expires in 15 minutes or on disconnect.'));
      const approve=btn(t('同意关联 T9','Link T9'),async ()=>{
        const result=await verifiedPost(wallet,'/api/t9/rewards/link',{confirm:true});
        requireThat(result.entry===settings.t9Entry,'SESSION_CHANGED');
        const open=el('a','wallet-option',t('前往机器人打开 T9','Open T9 in Telegram'));
        open.href=result.entry;
        approve.replaceWith(open);
        info.textContent=t('已关联 T9','T9 linked');
      },'wallet-option');
      sheet.append(info,approve);
      if(settings.t9Starter===true){
        const check=btn(t('核对起步奖励','Check starter reward'),async ()=>{
          const {registration:r}=await verifiedPost(wallet,'/api/t9/rewards/mine',{});
          check.textContent=!r?t('暂无领取记录','No claim yet'):
            r.delivery==='DELIVERED'?t('100 A9 已到账','100 A9 received'):
            r.delivery==='PENDING'?t('100 A9 待到账','100 A9 pending'):t('已登记，稍后核对','Registered, check again');
        },'wallet-option');
        sheet.append(check);
      }
    }
  }
  const change = btn(t('换一个钱包','Switch wallet'),async ()=>{
    const error = await logout();
    return error || signIn();
  },'wide primary');
  const exit = btn(t('断开当前连接','Disconnect'),logout,'wide disconnect');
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
function present({title,rows,prepare,checkoutAt,beforeSend,after,existing=false,config,purchase,orderMemo}) {
  const wallet = me?.walletKey;
  verifySession(wallet);
  const at=checkoutAt?.();
  requireThat((existing || ((!checkoutAt || Number.isFinite(at)) && canPay(config,at))) && !dialog?.open,'CHECKOUT_CHANNEL_CLOSED');
  const owner = me;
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
    if (isBlind(sku)) {
      // Vault recovery can skip the market sheet. Keep the same per-box odds accessible here.
      const odds = el('details','review-odds');
      odds.append(el('summary','',t('查看秘境奖励概率','View realm odds')));
      odds.insertAdjacentHTML('beforeend',outcomes(sku,t,config?.chestMall?.legacySkus));
      body.append(odds);
    }
  }
  const walletRow = (label,value)=>body.insertAdjacentHTML('beforeend',reference(t,label,'address',value));
  walletRow(t('付款钱包','Your wallet'),wallet);
  for (const [label,value,exact,kind,ids] of rows) {
    if (kind === 'wallet') walletRow(label,value);
    else if (kind === 'card-list') {
      const cards=el('details','refs review-cards');
      const summary=el('summary','');
      summary.append(el('span','',label),el('strong','',value));
      const list=el('ol','');
      for (const id of ids) list.append(el('li','',id));
      cards.append(summary,list);
      body.append(cards);
    } else if(kind==='hint') body.append(el('p','fusion-note',label));
    else row(body,label,value,exact);
  }
  if (purchase) body.insertAdjacentHTML('beforeend',paymentGuide(higherRefund(purchase.order)));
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
      await reviewAndSend({client,wallet,current:sdk.current,intent,
        nowSec:checkoutAt && (()=>Math.floor(checkoutAt()/1000)),strictReview:__A9_DIRECT_CHECKOUT_V1__,send:tx=>{
        if (beforeSend) {
          verifySession(wallet);
          requireThat(me===owner && !suspended && !document.hidden,'SESSION_CHANGED');
          beforeSend();
        }
        if (purchase) returned=delivery.arm({wallet,config,...purchase});
        attempted = action.signing = true;
        if (orderMemo) action.market={wallet,orderMemo};
        say(returnNote());
        message.dataset.signing='';
        return sdk.send(tx);
      }});
      if (busy!==action || leaving || me!==owner || action.market?.confirmed) return;
      action.walletReturned=true;
      say(t('已提交，正在更新记录…','Submitted. Updating records…'));
      verifySession(wallet);
      if (returned) {
        returned();
        return;
      }
      state = await after?.();
    } catch (error) {
      if (busy!==action || leaving || me!==owner) return;
      if (!attempted) throw error;
      returned?.();
      if (orderMemo) {
        if (action.market?.confirmed) return;
        action.uncertainOrder = orderMemo;
        return t('交易待确认。核对原单，请勿重复签名。','Transaction pending. Check the order. Do not sign again.');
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
let offers, repaintShares, refreshWelcome, cancelPacking;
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
  cancelPacking?.();
  cancelPacking=null;
  stopOrderClock();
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
async function watchOrders(wallet,host,refreshHoldings,focus=false,onList) {
  stopOrders();
  const version=orderVersion;
  const active=()=>version===orderVersion && !document.hidden && !suspended &&
    me?.walletKey===wallet && host.isConnected;
  const status=el('p','loading-sheen',t('正在读取…','Loading…'));
  if (host.childElementCount===1) host.append(status);
  try {
    verifySession(wallet);
    const orderStarted=performance.now();
    const list=await client.get(ordersPath(wallet));
    if (!active()) return;
    requireThat(Array.isArray(list) && list.every(o=>o.walletAddress===wallet || mainnetKey(o.walletAddress)===wallet));
    const size=6;
    let start=-1;
    const slots=[];
    function showPage(index) {
      if (!active()) return;
      const offset=Math.floor(index/size)*size;
      const row=i=>host.children[i-start+1];
      if (offset===start) return row(index);
      stopOrderClock();
      start=offset;
      slots.length=0;
      const contents=document.createDocumentFragment();
      if (!list.length) contents.append(el('p','',t('暂无订单','No orders yet')));
      const shared={orderStarted,details:new Map(),progress:[],shares:new Map()};
      for (const order of list.slice(start,start+size)) {
        const slot=orderActions(contents,order,wallet,shared);
        if (slot) paintOrderShare(slot,order,wallet,shared.shares);
        slots.push(slot);
      }
      if(list.length>size){
        const pages=el('div','ledger-pages');
        for (const delta of [-size,size]){
          const button=el('button','',delta<0?t('上一页','Previous'):t('下一页','Next'));
          button.disabled=start+delta<0 || start+delta>=list.length;
          button.onclick=()=>{
            if (!active()) return;
            showPage(start+delta);
            host.querySelector('h2').tabIndex=-1;
            host.querySelector('h2').focus();
          };
          pages.append(button);
          if(delta<0) pages.append(el('span','',1+start/size+' / '+Math.ceil(list.length/size)));
        }
        contents.append(pages);
      }
      host.replaceChildren(host.querySelector('h2'),contents);
      return list.length ? row(index) : null;
    }
    showPage(0);
    // Sharing equal strings is optional. Paint the first page immediately,
    // then bound each idle slice. Never hold an old account in a queued job.
    if (list.length>size) {
      const idle=window.requestIdleCallback && window.cancelIdleCallback;
      let offset=0;
      function schedule() {
        const pack=()=>{
          if (cancelPacking!==cancel) return;
          cancelPacking=null;
          if (!active()) return;
          const end=offset+256;
          shareOrderStrings(list.slice(offset,end));
          offset=end;
          if (offset<list.length) schedule();
        };
        const task=idle ? window.requestIdleCallback(pack) : setTimeout(pack,0);
        const cancel=()=>idle ? window.cancelIdleCallback(task) : clearTimeout(task);
        cancelPacking=cancel;
      }
      schedule();
    }
    onList?.(list,showPage);
    repaintShares=()=>{
      if (!active()) return;
      // An order may arrive before its catalog entry. Rebuild just that row
      // once the SKU is available, retaining the user's expanded details.
      for (const item of host.querySelectorAll(':scope > article[data-awaiting-sku]')) {
        const i=list.findIndex(o=>o.orderId===item.dataset.awaitingSku);
        if (i<0 || !orderSku(settings,list[i].skuId)) continue;
        const fragment=document.createDocumentFragment();
        slots[i-start]=orderActions(fragment,list[i],wallet,{orderStarted,details:new Map(),progress:[]});
        if (item.querySelector('details[open]')) fragment.querySelector('details').open=true;
        item.replaceWith(fragment);
      }
      // One template per verified catalog entry, discarded on every repaint.
      const templates=new Map();
      slots.forEach((slot,i)=>{if (slot) paintOrderShare(slot,list[start+i],wallet,templates);});
    };
    updateVaultOrder=(item,finished)=>{
      if (!active()) return;
      const i=list.findIndex(o=>o.orderId===item.orderId);
      if (i<0 || list[i].status===item.status && list[i].cardDeliveryStatus===item.cardDeliveryStatus && list[i].directClosed===item.directClosed) return;
      list[i]=item;
      onList?.(list,showPage);
      const at=i-start;
      if(at>=0 && at<slots.length) {
        const fragment=document.createDocumentFragment();
        slots[at]=orderActions(fragment,item,wallet);
        const previous=host.querySelectorAll(':scope > article')[at];
        if (previous?.querySelector('details[open]')) fragment.querySelector('details').open=true;
        previous?.replaceWith(fragment);
        if (slots[at]) paintOrderShare(slots[at],item,wallet,new Map());
      }
      if (finished) void refreshHoldings();
    };
    const observed=delivery.current();
    if (observed?.finished && observed.item) updateVaultOrder(observed.item,true);
    if (focus) requestAnimationFrame(()=>{ if (active())host.scrollIntoView({block:'start'}); });
  } catch (error) {
    if (!active()) return;
    onList?.(null);
    status.classList.remove('loading-sheen');
    status.textContent=failureNotice(error,t)||t('订单暂时无法加载，请稍后查看。','Orders are unavailable. Check again shortly.');
    host.append(status);
  }
}
function suspend() {
  cancelVaultCopy?.();
  vaultViews?.closeBoxes();
  delivery.pause();
  deliveryPanel.hidden=true;
  clearTimeout(resumeTimer);
  // Keep the slots mounted but conceal private content through the session check.
  const member=document.querySelector('.tx-private.tx-member');
  if (member) {
    member.inert=true;
    member.querySelector('dialog[open]')?.close();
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
function liveBoxes({boxShelf,checkedBoxes},wallet,current,refresh,afterOpen=refresh) {
  return boxShelf({t,current,refresh,afterOpen,async read(){
    verifySession(wallet);
    const result=await client.get('/api/presale/boxes?walletAddress='+encodeURIComponent(wallet));
    verifySession(wallet);
    return checkedBoxes(result);
  },async open(selection){
    if (selection.length!==1) throw new Error('INVALID_BOX_SELECTION');
    const {orderId,number}=selection[0],items=[{orderId,number}];
    const result=await verifiedPost(wallet,'/api/presale/boxes/open',{walletAddress:wallet,items});
    return checkedBoxes(result,selection);
  }});
}
function paintDelivery(p,animate,offline) {
  renderDelivery(deliveryPanel,p,t,delivery.close,animate,offline);
  if (p.state==='stored' && p.item.sealedCount===p.item.quantity && !deliveryPanel.querySelector('.box-actions')) {
    const user=me, item=p.item, link=deliveryPanel.querySelector('a.btn');
    const current=()=>me===user && me?.walletKey===p.wallet && !leaving && !suspended && !document.hidden;
    // A new purchase can arrive before the first Vault visit. Keep the real
    // Vault link until this exact receipt has its own working controls.
    const attach=views=>{
      if (!current() || delivery.current()!==p || p.item!==item || !link || !deliveryPanel.contains(link)) return;
      liveBoxes(views,p.wallet,current,()=>resumeVault?.()).stored(deliveryPanel,item,delivery.close);
      if (document.activeElement===link) deliveryPanel.querySelector('.box-actions button')?.focus({preventScroll:true});
      link.remove();
    };
    if (vaultViews) attach(vaultViews);
    else void fetchVaultViews().then(attach,()=>{});
  }
  if (!deliveryPanel.isConnected) document.body.append(deliveryPanel);
  deliveryPanel.hidden = false;
}
function syncDeliveryCountdown() {
  const p = delivery.current();
  if (p && !p.finished) paintDelivery(p,false,Boolean(p.offline || p.retryAt>Date.now()));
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
window.addEventListener('offline',()=>refreshWelcome?.(settings));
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
const orderClocks=new Set();
let orderTimer;
function stopOrderClock() {
  clearInterval(orderTimer);
  orderTimer=null;
  for(const paint of orderClocks) paint(true);
  orderClocks.clear();
}
// One timer for all unpaid rows. The anchor predates the authenticated
// response, so transport delays cannot extend the payment window.
function unpaidOrder(item,heading,o,wallet,started) {
  const version=orderVersion, owner=me;
  const current=()=>version===orderVersion && me===owner && !leaving && !suspended && !document.hidden && item.isConnected;
  const left=()=>Number.isSafeInteger(o.serverNow) && Number.isSafeInteger(o.expiresAt) && Number.isFinite(started)
    ? Math.max(0,o.expiresAt-o.serverNow-Math.floor((performance.now()-started)/1000)) : null;
  const clock=el('strong','');
  const note=el('p','muted');
  note.setAttribute('role','status');
  const actions=el('div','tx-actions');
  const check=t('正在核对原订单，请勿重复付款。','Checking this order. Do not pay again.');
  const ended=t('已到截止时间，正在核对到账。请勿重复付款。','Deadline reached. Checking receipts. Do not pay again.');
  const cutoff=t('临近截止，已停止付款。','Too close to the deadline to pay.');
  const safe=/^[a-f0-9]{32}$/.test(o.orderId) && o.canCancel===true && !o.inboundTxHash && !o.payoutTxHash && o.refundTonNano==='0' &&
    ['READY','DIRECT','CUTOFF','REVIEW'].includes(o.actionReason);
  if (Number.isSafeInteger(o.expiresAt) && o.expiresAt>0 && o.expiresAt<=8640000000000) {
    // Keep local wall time and seconds. The countdown still uses server time.
    const date=new Date(o.expiresAt*1000);
    const cutoffTime=t(true,false)
      ? date.getFullYear()+'/'+(date.getMonth()+1)+'/'+date.getDate()+' '+date.toTimeString().slice(0,8)
      : date.toLocaleString('en',{dateStyle:'short',timeStyle:'medium',hourCycle:'h23'});
    row(item,t('付款截止','Deadline'),cutoffTime);
  }
  item.append(clock,note,actions);
  let pay, reviewSheet, confirming=false, locked=false;
  function lock(text,hold=true) {
    // A page turn may rebuild the row from the same in-memory list.
    if (hold) o.canCancel=o.paymentAvailable=false;
    locked=true;
    actions.replaceChildren();
    clock.remove();
    heading.textContent=t('核对原订单','Check original order');
    note.textContent=text;
    orderClocks.delete(paint);
  }
  const paint=(stop,initial=false)=>{
    const sec=left();
    if (stop || sec<=30 || !initial && !current()) reviewSheet?.close();
    if (stop || !initial && !current() || sec===null || sec<=0) return lock(sec===0 ? ended : check,false);
    clock.textContent=t('剩余 ','Time left ')+Math.floor(sec/60)+':'+String(sec%60).padStart(2,'0');
    if (pay && sec<=30) {
      pay.remove();
      if (!confirming) note.textContent=cutoff;
    }
  };
  const assertOpen=(reserve=0)=>{
    verifySession(wallet);
    requireThat(!locked && (!reserve || !confirming) && current() && left()>reserve,'QUOTE_CHANGED');
  };
  if (safe && left()>0) {
    const sku=settings?.chestMall?.skus?.find(s=>s.skuId===o.skuId);
    const reason=o.actionReason==='DIRECT'
      ? t('此单不能再次发起付款。已签名请只查看交付。','This order cannot restart payment. If signed, track delivery only.')
      : left()<=30 ? cutoff : t('请先核对钱包，已签名或不确定时请勿撤单或再次付款。','Check your wallet. If signed or unsure, do not cancel or pay again.');
    const open=()=>{
      confirming=false;
      note.textContent=reason;
      actions.replaceChildren();
      if (o.actionReason==='READY' && o.paymentAvailable===true && o.checkoutQuoteVersion===2 && sku &&
          canPay(settings) && left()>30) {
        pay=btn(t('继续原单付款','Continue payment'),async()=>{
          assertOpen(30);
          if (delivery.current() && !delivery.current().finished) return paymentNote();
          const config=settings;
          await client.check(wallet);
          assertOpen(30);
          const fresh=await client.get(deliveryPath(o.orderId)+'?actions=1').catch(()=>null);
          assertOpen(30);
          if (fresh?.paymentAvailable!==true || fresh.orderId!==o.orderId || fresh.checkoutQuoteVersion!==2 ||
              fresh.quantity!==o.quantity || fresh.payTo!==o.payTo || fresh.expiresAt!==o.expiresAt || fresh.payTonNano!==o.payTonNano) return lock(check);
          const review=reviewOrder({order:fresh,sku,client,config,wallet,t,channel,quantity:o.quantity});
          present({...review,config,prepare:async()=>{
            assertOpen(30);
            lock(check);
            return review.prepare();
          }});
          reviewSheet=dialog;
        },'primary');
        actions.append(pay);
      }
      actions.append(btn(t('撤单','Cancel order'),()=>{
        assertOpen();
        confirming=true;
        note.textContent=t('仅在未签名、未付款时撤单。已付款或不确定，请保留订单并核对钱包。','Cancel only if you have not signed or paid. If unsure, keep this order and check your wallet.');
        const keep=btn(t('保留订单','Keep order'),open);
        const confirm=btn(t('确认未付款并撤单','I have not paid · Cancel'),async()=>{
          assertOpen();
          confirm.disabled=keep.disabled=true;
          o.canCancel=o.paymentAvailable=false;
          note.textContent=t('正在核对撤单，请稍候…','Checking cancellation…');
          try {
            await client.check(wallet);
            assertOpen();
            const result=await client.post('/api/presale/orders/'+encodeURIComponent(o.orderId)+'/cancel',{walletAddress:wallet});
            if (!current()) return;
            requireThat(result?.orderId===o.orderId && mainnetKey(result.walletAddress)===wallet &&
              ['EXPIRED','CANCELLED'].includes(result.status) && !result.inboundTxHash);
            lock(t('已撤单','Cancelled'));
            document.querySelector('.refresh-vault')?.click();
            return t('已撤单，请勿再付款。','Order cancelled. Do not pay.');
          } catch {
            if (current()) lock(t('未能确认撤单结果。请刷新并核对原订单，切勿重复付款。','Cancellation unconfirmed. Refresh and check the original order. Do not pay again.'));
          }
        });
        actions.replaceChildren(keep,confirm);
        keep.focus({preventScroll:true});
      }));
    };
    open();
  } else note.textContent=check;
  paint(false,true);
  if (!locked) {
    orderClocks.add(paint);
    orderTimer??=setInterval(()=>{
      for (const draw of orderClocks) draw(false);
      if (!orderClocks.size) stopOrderClock();
    },1000);
  }
}
function orderActions(host,o,wallet,shared) {
  const item = el('article','tx-item');
  const pack=orderSku(settings,o.skuId);
  const batch=validQuantity(o.quantity);
  const result=o.status==='COMPLETED' && !batch && blindResult(o,pack);
  const verified=o.status!=='COMPLETED' || receiptSku(o,wallet,{config:settings,skus:settings?.chestMall?.skus});
  const heading = el('h3','order-status',batch && o.status==='COMPLETED' ? t('已开启 · 查看到账进度','Opened · Check delivery') : verified ? orderState(o,t) : t('到账或发卡待确认','Receipt or cards pending'));
  if (pack && (isBlind(pack) || settings?.chestMall?.legacySkus?.includes(pack)))
    heading.append(el('small','order-tier',t(pack.zh,pack.en)+
      (isBlind(pack) && settings.chestMall.legacySkus?.includes(pack)?t(' · 旧版',' · Original'):'')));
  item.append(heading);
  const step = verified ? deliveryStep(o) : 0;
  const closed=['CANCELLED','EXPIRED'].includes(o.status) &&
    (o.checkoutQuoteVersion!==3 || o.directClosed===true) && !o.inboundTxHash && !o.payoutTxHash;
  const stored=batch && ['BOX_STORED','COMPLETED'].includes(o.status);
  const refund=['REFUND_PENDING','REFUND_SENT','REFUNDED'].includes(o.status);
  const compact=closed || stored || step===3;
  if (!compact) item.classList.add('order-active');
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
  // Equal totals may belong to different T5 outcomes of the same product.
  const rewardId=result?.reward?.rewardId;
  let refs;
  if (shell && shell.rewardId===rewardId && shell.payTo===o.payTo && shell.pay===o.payTonNano && shell.total===o.totalA9Raw) {
    refs=shell.refs.cloneNode(true);
    item.append(refs);
  } else {
    refs=el('details','refs');
    refs.append(el('summary','',t('订单明细','Order details')));
    item.append(refs);
    if (o.payTo) {
      // Reuse the validated recipient markup only within this page. Never
      // share an order ID, a mutable control or an authorization decision.
      const address=shared?.recipient===o.payTo ? shared.address :
        foldedReference(t,t('收款地址','Recipient'),'address',o.payTo);
      if (shared) {shared.recipient=o.payTo;shared.address=address;}
      refs.insertAdjacentHTML('beforeend',address);
    }
    const amounts=compact?refs:item;
    row(amounts,o.status==='PENDING_PAYMENT' && o.paymentAvailable===true
      ? t('应付','Amount due') : t('订单金额','Order total'),raw(o.payTonNano)+' GRAM');
    if (isBlind(pack)) {
      if (batch) {
        row(amounts,t('本单数量','Quantity'),t(o.quantity+' 个',String(o.quantity)));
        row(amounts,t('发货费 · 每单一次','Delivery · once per order'),raw(o.deliveryFeeNano)+' GRAM');
      }
      // Use the original order's floor, including retired versions and batch quantities.
      const minimum=o.baseA9Raw ?? o.a9AmountRaw ?? (o.chestRewardVersion &&
        o.chestRewardVersion===pack.chestRewardVersion ? String(BigInt(pack.baseA9Raw)*BigInt(batch?o.quantity:1)) : null);
      row(refs,t('保底','Minimum'),...a9Line(typeof minimum==='string' && /^[1-9]\d{0,38}$/.test(minimum)?minimum:null));
      if (step===3 && result) {
        row(amounts,t('加赠','Bonus'),...a9Line(o.bonusA9Raw));
        amounts.insertAdjacentHTML('beforeend',realmReward(t,result.reward.a9Raw,result.reward.cards));
        row(amounts,t('卡面合计','Total card value'),...a9Line(o.cardQuotaA9Raw));
        row(amounts,t('本次奖励单轮可锁','Max stake from this realm'),...a9Line(result.stakeRaw));
      }
    } else row(refs,step===3?t('已到账','Received'):
      t('原单预计 · 以到账为准','Original estimate · Check receipt'),...a9Line(o.totalA9Raw));
    if (step===3) shared?.details.set(verified,{rewardId,payTo:o.payTo,pay:o.payTonNano,total:o.totalA9Raw,refs:refs.cloneNode(true)});
  }
  refs.firstElementChild.insertAdjacentHTML('afterend',foldedReference(t,t('订单号 · 可复制','Order ID · Copy'),'order',o.orderId));
  if (o.inboundTxHash || o.payoutTxHash) refs.insertAdjacentHTML('beforeend',
    (o.inboundTxHash ? foldedReference(t,t('付款记录','Payment receipt'),'tx',o.inboundTxHash) : '')+
    (o.payoutTxHash ? foldedReference(t,refund?t('退款记录','Refund record'):t('发货记录','Payout receipt'),'tx',o.payoutTxHash) : ''));
  if (o.refundTonNano && o.refundTonNano !== '0') row(item,t('退款金额','Refund amount'),raw(o.refundTonNano)+' GRAM');
  if (o.status==='PENDING_PAYMENT') unpaidOrder(item,heading,o,wallet,shared?.orderStarted);
  if (o.checkoutQuoteVersion===3 && o.status==='EXPIRED' && o.directClosed!==true) {
    heading.textContent=t('付款已停止，等待核对','Payment stopped · Checking');
    item.append(btn(t('核对原单','Check original order'),async()=>{
      verifySession(wallet);
      const current=await client.get(deliveryPath(o.orderId));
      verifySession(wallet);
      if (!item.isConnected || current?.orderId!==o.orderId || mainnetKey(current.walletAddress)!==wallet) return;
      if (current.directClosed===true && current.status==='EXPIRED' && current.checkoutQuoteVersion===3 &&
          current.network==='mainnet' && !current.inboundTxHash && !current.payoutTxHash && current.refundTonNano==='0') {
        heading.textContent=orderState(current,t);
        updateVaultOrder?.(current,false);
      } else return t('请刷新查看原订单，勿重复付款。','Refresh and check this order. Do not pay again.');
    }));
  }
  if (compact) {
    // Summarise only closed, stored or verified orders. Keep payment and refund actions visible.
    item.classList.add('order-compact');
    const summary=refs.firstElementChild;
    const facts=el('span','order-facts');
    const outcome=el('span','order-outcome');
    const time=Number(o.createdAt);
    const date=new Date(time<1e11?time*1000:time);
    const stamp=time>0 && Number.isFinite(+date) ?
      date.getFullYear()+'/'+[date.getMonth()+1,date.getDate()].map(n=>String(n).padStart(2,'0')).join('/')+
      ' '+[date.getHours(),date.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':') :
      '#'+String(o.orderId).slice(-8);
    const label=pack?t(pack.zh,pack.en):t('订单','Order');
    facts.append(el('strong','',label+(batch?' × '+o.quantity:'')),el('small','',stamp));
    const status=stored ? o.sealedCount>0 ? t('待开 '+o.sealedCount,o.sealedCount+' sealed') :
      o.status==='BOX_STORED'?t('待发放','Pending'):t('已开启','Opened') :
      closed?orderState(o,t):t('已到账','Received');
    outcome.append(el('b',closed?'closed':stored?'stored':'',status),el('small','',raw(o.payTonNano)+' GRAM'));
    summary.replaceChildren(facts,outcome);
    summary.title=t('订单明细','Order details');
    const progress=item.querySelector('.delivery-steps');
    summary.after(heading);
    if (progress) heading.after(progress);
  }
  host.append(item);
  if (stored) {
    const link=el('a','btn',t('我的秘境','My realms'));
    link.href='#/rewards?view=boxes';
    link.onclick=event=>{
      if (location.hash!==link.hash || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const tab=document.querySelector('.vault-tabs [data-view=boxes]');
      if (tab) {event.preventDefault();tab.click();tab.focus({preventScroll:true});tab.scrollIntoView({block:'center'});}
    };
    (o.status==='BOX_STORED'?item:refs).append(link);
    return;
  }
  if (step!==3) {
    if (['PAYMENT_CONFIRMED','PAYOUT_PENDING','PAYOUT_SENT','PENDING_PAYMENT','COMPLETED','REFUND_SENT','REFUND_PENDING'].includes(o.status)) {
      if (!pack) {
        item.dataset.awaitingSku=o.orderId;
        const waiting=el('p','muted',t('正在等候商品信息，暂时无法查看交付。请勿重复付款。','Waiting for product details before tracking delivery. Do not pay again.'));
        waiting.setAttribute('role','status');
        item.append(waiting);
      } else item.append(btn(refund?t('查看退款进度','Track refund'):t('查看原单交付进度','Track delivery'),()=>{
        verifySession(wallet);
        const sku=orderSku(settings,o.skuId);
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
  refs.append(slot);
  return slot;
}
function paintOrderShare(slot,o,wallet,templates) {
  const heading=slot.parentElement.querySelector('.order-status');
  if (slot.hasChildNodes()) {
    heading.querySelector('.order-tier')?.remove();
    slot.replaceChildren();
  }
  const sku=shareableSku(o,wallet,offers);
  if (!sku) return;
  const name=t(sku.zh,sku.en);
  if (!heading.querySelector('.order-tier')) heading.append(el('small','order-tier',name));
  if (!templates.has(sku)) {
    const link=chestLink({surface,code:me?.referralCode,skuId:sku.skuId});
    const poster=link && posterButton(sku,t('生成海报','Make poster'));
    if (poster) {
      const share=shareButton({skuId:sku.skuId},isBlind(sku)?t('分享同款','Share realm'):t('分享同款','Share chest'),t('一起看看 A9 的','Explore A9 · ')+name);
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
      input.autocomplete='off';
      input.spellcheck=false;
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
// Only signed-in routes call these loaders. Retry and in-flight state
// stay independent so a broken market download cannot block staking.
const marketActions = __A9_SURFACE__==='mini'
  ? accountReader('./account-actions.js',()=>import('./account-actions.js'))
  : ()=>import('./account-actions.js');
const stakeActions = __A9_SURFACE__==='mini'
  ? accountReader('./stake-actions.js',()=>import('./stake-actions.js'))
  : ()=>import('./stake-actions.js');

// Web keeps its synchronous static views. Only the signed-in Mini Vault
// asks for a module, never a wallet, a team visit or a public route.
const vaultUI={t,element:el,billRow,icon,raw,reference,face,btn,row,panel,stage,momentArt,cardFace,illuminate,realmReward,realmAmount,realmInventory};
let vaultViews=__A9_SURFACE__==='mini' ? undefined : createVaultViews(vaultUI);
const readVault=__A9_SURFACE__==='mini'
  ? accountReader('./vault-actions.js',()=>import('./vault-actions.js'))
  : null;
async function fetchVaultViews() {
  const views=await readVault();
  return vaultViews??=views.createVaultViews(vaultUI);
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
async function verifiedPost(wallet,path,body,active) {
  verifySession(wallet);
  await client.check(wallet);
  verifySession(wallet);
  requireThat(!suspended && !document.hidden && (!active || active()),'SESSION_CHANGED');
  const result = await client.post(path,body,crypto.randomUUID());
  verifySession(wallet);
  return result;
}

function assistMessage(code) {
  switch (code) {
    case 'SELF_ASSIST_FORBIDDEN': return t('不能给自己的宝箱助力。','You cannot assist your own chest.');
    case 'ALREADY_ASSISTED': case 'OWNER_PAIR_LIMIT': return t('已为这位好友助力过，无需重复操作。','You have already helped this friend.');
    case 'WALLET_NOT_ACTIVE': return t('激活 TON 钱包后再助力。','Activate your TON wallet to help.');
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

const readSquad = wallet => client.get('/api/team/'+encodeURIComponent(wallet));
const invalidInvite = () => t('队号无效或冲突，请向队长核对后手填。','Invalid or conflicting ID. Check with the captain and enter it manually.');

async function teamReturn(host,team) {
  const owner = me;
  if (!reports.t9Origin || !owner || suspended || document.hidden) return;
  // A report is navigation only. Never take its squad or result from a URL.
  if (!team) {
    try { team = await readSquad(owner.walletKey); }
    catch { return; }
  }
  if (!host.isConnected || owner!==me || suspended || document.hidden) return;
  const reason = status => status==='unavailable' ? teamIssue('TELEGRAM_CHECK_UNAVAILABLE',t)
    : status==='invalid' ? teamIssue('GROUP_CHANGED',t) : '';
  const href = reportLink(team);
  if (!href) {
    const text = reason(team?.t9Access);
    if (text && reports.publicTeamIds.includes(team.teamId)) host.append(el('p','',text));
    return;
  }
  const link = el('a','btn team-return',t('回 T9 看本队','My squad on T9'));
  link.href = href;
  link.rel = 'noreferrer noopener';
  // A visible page can outlive a group revocation or a change of account.
  // A normal activation must still match the current owner's fresh team.
  const current = ()=>me===owner && !suspended && !leaving && !document.hidden && link.isConnected;
  link.onauxclick = event=>event.preventDefault();
  link.onclick = async event=>{
    event.preventDefault();
    if (!current() || link.hasAttribute('aria-busy')) return;
    link.setAttribute('aria-busy','true');
    let latest;
    try { latest = await readSquad(owner.walletKey); } catch {}
    if (!current() || reportLink(latest)!==href) {
      link.remove();
      if (me===owner && host.isConnected) say(reason(latest?.t9Access) || t('战队信息待核实，请刷新。','Refresh to verify squad details.'));
      return;
    }
    const next = document.createElement('a');
    next.href = href;
    next.rel = 'noreferrer noopener';
    next.click();
    link.removeAttribute('aria-busy');
  };
  host.append(link);
}

function renderSquad(host,wallet,query,write) {
  const id = teamInvite();
  const owner = me;
  const current = ()=>host.isConnected && me===owner && !leaving && !suspended && !document.hidden;
  const panel = id ? box(t('确认入队','Confirm squad'),host) : null;
  const profile = box(t('战队概览','Squad overview'),host);
  profile.classList.add('squad-funds','member-squad');
  profile.insertAdjacentHTML('afterbegin',walletArt(true));
  const invite = invitePanel(host,query,write);
  if (id) invite.querySelector('h2').textContent=t('个人邀请','Personal invites');
  const header = box(t('账户信息','Account details'),host);
  header.classList.add('member-id');
  header.insertAdjacentHTML('beforeend',reference(t,t('钱包地址','Wallet address'),'address',wallet));
  row(header,t('邀请码','Invite code'),me.referralCode);
  const actions = el('div','tx-actions');
  actions.append(btn(t('刷新账户记录','Refresh records'),()=>render()),btn(t('断开当前连接','Disconnect'),logout,'disconnect'));
  header.append(actions);
  const group = box(id?t('队长绑定群','Link a group'):t('加入战队','Join with squad ID'),host);
  const rechecking = busy?.checkingJoin?.owner===owner && busy.checkingJoin.teamId;
  const checking = rechecking ? t('入队结果待确认，正在重新查询本队。','Join unconfirmed. Checking your squad again.') :
    t('正在核对你的战队…','Checking your squad…');
  let membership;
  const join = form(panel || group,t('加入战队','Join squad'),[
    ['teamId',t('战队 ID','Squad ID'),id,checking]
  ],async ({teamId})=>{
    if (!current() || membership===undefined || submit.disabled || membership?.teamId===teamId) return;
    const request = busy, route = location.hash;
    let rejection;
    request.joinOwner = owner;
    submit.disabled = input.readOnly = true;
    hint.textContent = t('正在提交，请勿重复操作。','Submitting. Please wait.');
    try {
      await verifiedPost(wallet,'/api/team/join',{teamId});
    } catch (error) {
      if ((error.status && error.status<500) || teamIssue(error.code,t)) {
        if (current()) {
          submit.disabled = input.readOnly = false;
          hint.textContent = failure(error);
          return;
        }
        rejection = error;
      } else if (location.hash===route) {
        // The write may have landed. Re-read before enabling any retry.
        request.checkingJoin = {owner,teamId};
      }
    } finally {
      delete request.joinOwner;
    }
    if (owner!==me || suspended || document.hidden || !document.querySelector('.tx-squad.tx-member')) return;
    // A manual correction can be a legacy A9 ID. Do not advertise it as
    // a public invite, or immediately prompt a switch back to the old ID.
    if (!rejection && route===location.hash && id && teamId!==id) history.replaceState(history.state,'','#/team');
    render();
    if (rejection && route===location.hash) return failure(rejection);
  });
  const input = join.elements.namedItem('teamId');
  const submit = join.querySelector('button');
  const hint = join.querySelector('small');
  hint.setAttribute('role','status');
  submit.disabled = true;
  function updateJoin() {
    if (membership===undefined || input.readOnly || busy?.joinOwner===owner) return;
    const same = membership?.teamId===input.value;
    submit.disabled = same;
    hint.textContent = same ? t('已加入本队。','Already a member.') :
      membership ? t('当前战队 ','Current squad ')+membership.teamId+t('。满 7 天可换队，确认后离开原队。','. After 7 days, switching leaves your current squad.') :
      id ? t('向队长核对队号。入队满 7 天可换队。','Verify the ID with the captain. Switch after 7 days.') :
        t('向队长索取战队 ID。群资料由队长填写。','Ask your captain for the squad ID. Only captains enter group details.');
  }
  input.addEventListener('input',updateJoin);
  if (panel) {
    input.pattern='(?:G|T|TM|TEAM)-[A-Z0-9\\-]{1,32}';
    panel.classList.add('squad-target');
    panel.querySelector('h2').append(urlButton());
    if (id.length>12) join.before(el('p','',t('邀请队号 ','Invited squad ')+id));
    submit.classList.add('primary');
  }
  const captain=form(group,t('仅队长 · 申请绑定群','Request captain verification'),[
    ['teamId',t('本队 ID','Your squad ID')],['name',t('战队名','Squad name')],['tgGroupHandle','@group'],
    ['tgChatId',t('群数字 ID','Numeric group ID'),null,t('队长须绑定 Telegram 且为群主或管理员。将 @A9_TonBot 加入群，允许发言和查询管理员。公开群填 @群名，私密群填数字 ID（通常以 -100 开头）。','Link Telegram as group owner or admin. Add @A9_TonBot with posting and admin lookup access. Use a public @handle or private numeric ID (usually starts with -100).')]
  ],body=>write('/api/team/bind-tg',body));
  const {tgGroupHandle:handle,tgChatId:chat} = captain.elements;
  handle.required = false;
  handle.pattern = '@[A-Za-z0-9_]+';
  chat.pattern = '-[1-9][0-9]*';
  handle.oninput = ()=>{ chat.required = !handle.value; };
  fill(profile,async ()=>{
    try {
      membership = await readSquad(wallet);
      requireThat(membership===null || typeof membership?.teamId==='string' && membership.teamId);
    } catch (error) {
      membership = undefined;
      if (!current()) return;
      hint.textContent = t('尚未确认本队，请重新查询后再操作。','Check your membership again before joining.');
      join.append(btn(t('重新查询','Check again'),()=>render()));
      throw error;
    }
    if (!current()) return;
    updateJoin();
    if (rechecking && membership?.teamId!==rechecking) hint.textContent=t('未查到本次入队，请刷新后重试。','Join not found. Refresh before retrying.');
    const team = membership;
    if (!team) {
      if (panel) { profile.remove(); return; }
      const empty=el('div','bill-row squad-empty');
      const jump=el('button','squad-jump',t('填写战队 ID','Enter squad ID'));
      jump.type='button';
      jump.insertAdjacentHTML('beforeend',icon('arrowRight',16));
      jump.onclick=()=>{
        if (!current()) return;
        input.focus({preventScroll:true});
        join.scrollIntoView({block:'center'});
      };
      empty.append(el('strong','',t('尚未加入战队','No squad yet')),jump);
      profile.append(empty);
      return;
    }
    row(profile,t('战队','Squad'),team.name);
    const details = ()=>{
      row(profile,t('成员','Members'),team.memberCount);
      row(profile,t('群绑定','Group link'),groupLink(team.bindStatus));
      profile.insertAdjacentHTML('beforeend',reference(t,t('战队 ID','Squad ID'),'id',team.teamId));
    };
    const invitedMember = id===team.teamId;
    if (!invitedMember) details();
    if (!id || id===team.teamId) {
      panel?.remove();
      if (invitedMember) {
        profile.classList.add('squad-ready');
        profile.querySelector('h2').textContent=t('已在本队','Already in this squad')+' · '+id;
      }
      const next = el('div','tx-actions');
      const rules = el('button','btn',t('查看冲关规则','Quest rules'));
      rules.dataset.action='rules';
      rules.setAttribute('aria-haspopup','dialog');
      const play = el('a','btn primary',t('参与冲关','Go to Quest'));
      play.href='#/round';
      next.append(rules,play);
      profile.append(el('p','',t('冲关需用卡、锁仓 A9 并付网络费。未通关或提前解押会损失部分本金。','Quests use cards, stake A9 and incur network fees. Failure or early exit costs part of your stake.')),next);
    }
    if (id===null || invitedMember) void teamReturn(profile,team);
    if (invitedMember) details();
    if (team.captainWallet && mainnetKey(team.captainWallet)===wallet) {
      const field=captain.elements.namedItem('teamId');
      if (!field.value) field.value=team.teamId;
      group.append(btn(t('核实群管理员','Verify admins'),()=>write('/api/team/verify-tg',{teamId:team.teamId})));
    }
  });
}

// One claim attempt per verified session, independent of tab and redraw.
const starterChecks=new WeakMap();
function personal(host,wallet,query,team,config,hasDraft) {
  const write = async (path,body,after) => {
    await verifiedPost(wallet,path,body);
    after?.();
    render();
    return t('已提交，请查看最新记录。','Submitted. Check your latest records.');
  };
  if (team) return renderSquad(host,wallet,query,write);
  const owner=me;
  const current=()=>host.isConnected && me===owner && !leaving && !suspended && !document.hidden;
  if (snapshot?.owner!==owner) snapshot={owner};
  const saved=snapshot;
  const link=(text,href,style='inline')=>{
    const a=el('a',style,text);
    a.href=href;
    return a;
  };
  // Assemble in display order off-document. No partial layouts or deferred reads.
  const layout=document.createDocumentFragment();
  const balance=box(t('钱包可用','Available in wallet'),layout);
  balance.classList.add('member-wallet');
  const eye=el('button','privacy circle');
  const sync=el('span','sync',t('同步中','Syncing'));
  const refresh=el('button','refresh-vault');
  // Start private reads together on entry. No prefetch before sign-in or
  // cross-route cache. All panels are attached before responses are painted.
  let version=0, starterRead='reading';
  const fromPlan=query.from==='plan' && config?.firstRound?.enabled!==false && starterRoute(location.hash);
  let top=starterRoute(location.hash) ? el('div','starter-top') : null;
  if(top)layout.append(top);
  void refreshHoldings(false);
  const pending=el('button','vault-next');
  const pendingInfo=el('strong','',t('正在核对待处理订单…','Checking pending orders…'));
  const jump=el('span');
  pending.append(pendingInfo,jump);
  pending.disabled=true;
  const orderTitle=config?.chestMall?.skus?.some(isBlind)?t('秘境订单','Realm orders'):t('宝箱订单','Chest orders');
  const orders=box(orderTitle,layout);
  watchOrders(wallet,orders,refreshHoldings,query.view==='orders',showPending);
  const recent=box(t('最近交易','Recent activity'),layout);
  recent.classList.add('vault-ledger');
  const feed=mountLedger(recent,t,client,wallet,current,()=>masked,vaultViews,fetchVaultViews,()=>gifts());
  feed.reset();
  refresh.title=t('刷新记录','Refresh records');
  refresh.setAttribute('aria-label',refresh.title);
  refresh.innerHTML=icon('refresh',17);
  balance.querySelector('h2').append(eye,sync,refresh);
  const amount=el('button','v-placeholder loading-sheen');
  amount.disabled=true;
  const copyNotice=el('div','vault-copy');
  copyNotice.setAttribute('role','status');
  balance.after(copyNotice);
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
    chip.type='button';
    chip.onclick=event=>{
      event.stopPropagation();
      copyWalletField(chip,value,current,copyNotice);
    };
    chip.insertAdjacentHTML('beforeend',icon('copy',13));
    address.append(chip);
  }
  balance.append(amount,address);
  const stale=el('p','sync-error',t('部分资产未更新，显示上次结果或 —。请刷新核对。','Some assets may be stale or unavailable. Refresh to check.'));
  stale.hidden=true;
  layout.append(stale);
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
  locked.insertAdjacentHTML('beforeend',rewardDial(t,null).replace(/>\s*\n\s*</g,'><'));
  const dial=locked.querySelector('.member-dial');
  layout.append(locked);
  layout.append(pending);
  const goStake=link(t('锁仓中 A9','Locked A9'),'#/round?view=stakes','stake-jump');
  goStake.insertAdjacentHTML('beforeend',icon('upRight',13));
  held.firstElementChild.replaceChildren(goStake);
  function showPending(list,showPage) {
    // Unopened realms are safe to leave in the Vault. Surface payment,
    // refund and delivery checks first without reordering the history.
    let ready=-1;
    const index=list?.findIndex((o,i)=>{
      if (o.status==='REFUNDED') return false;
      if (o.status==='EXPIRED' || o.status==='CANCELLED')
        return o.checkoutQuoteVersion===3 && o.directClosed!==true;
      if (validQuantity(o.quantity)) {
        if (o.status==='BOX_STORED' && o.sealedCount>0) {
          if (ready<0) ready=i;
          return false;
        }
        return o.status!=='COMPLETED' || o.sealedCount!==0 || o.openedCount!==o.quantity;
      }
      return deliveryStep(o)!==3 || !Array.isArray(o.issuedCards) || !o.issuedCards.length;
    });
    const found=index>=0, open=!found && ready>=0;
    const order=found?list[index]:open?list[ready]:null;
    pending.classList.toggle('active',!!order);
    pending.classList.toggle('ready',open);
    pending.disabled=false;
    pendingInfo.textContent=!list?t('订单加载失败','Orders unavailable'):
      !order?t('暂无待处理的订单','No pending orders'):
      order.status==='COMPLETED'?t('到账或发卡待确认','Receipt or cards pending'):orderState(order,t);
    jump.textContent=!list?t('重试','Retry'):open?t('我的秘境','My realms'):found?t('查看原单','View order'):t('查看订单','Orders');
    jump.insertAdjacentHTML('beforeend',icon('arrowRight',15));
    pending.onclick=()=>{
      if (!current()) return;
      if (!list) return refresh.click();
      if (open) {
        const tab=tabs.querySelector('[data-view=boxes]');
        tab.click();
        tab.focus({preventScroll:true});
        if (!boxes.querySelector('.loading-sheen')) tabs.scrollIntoView({block:'start'});
        return;
      }
      select('orders');
      const target=found?showPage(index):orders;
      if(target){target.tabIndex=-1;target.focus({preventScroll:true});target.scrollIntoView({block:'center'});}
    };
  }
  const assets=box(t('我的冲关卡','My cards'),layout);
  assets.classList.add('member-assets');
  assets.querySelector('h2').append(link(t('去合成','Fuse'),'#/market?tab=fusion'),
    link(t('买卡','Buy'),'#/market?tab=trade&view=buy'));
  const inventory=el('div','member-tiers');
  assets.append(inventory);
  layout.append(recent);
  const tabs=el('nav','segments vault-tabs');
  tabs.setAttribute('aria-label',t('我的金库','My vault'));
  layout.append(tabs);
  layout.append(orders);
  orders.setAttribute('aria-label',orderTitle);
  orders.id='chest-orders';
  bindReferenceIcons(orders);
  orders.addEventListener('click',event=>{
    const button=event.target.closest?.('button');
    if (button && orders.contains(button) && !button.disabled) historyActions.get(button)?.call(button);
  });
  const benefits=el('div','benefits');
  const prefs=box(t('设置与通知','Alerts & settings'),layout);
  layout.insertBefore(benefits,prefs);
  let loadSettings;
  const boxes=el('section','panel box-shelf');
  boxes.setAttribute('aria-label',t('我的秘境','My realms'));
  tabs.after(boxes);
  // Only a verified single-serial receipt can update a checked snapshot.
  // A new reveal aborts the previous dialog. Read the full private feeds
  // once on returning to the Vault, not between manual Next actions.
  let holdingsTimer, shelfVersion=0, shelfSnapshot;
  let cardHistory;
  function paintPeriods(){
    if(!cardHistory)return;
    const {cardOrders,cardInvites,periodReview}=cardHistory;
    if(periodReview)boxes.append(el('p','',t('纯卡记录待核对','Card-only records pending review')));
    for(const item of (Array.isArray(cardOrders)?cardOrders:[])){
      if(item?.kind===null&&item.a9===0&&Number.isInteger(item.number)){
        boxes.append(el('p','',t('第 '+item.number+' 期纯卡秘境 · 等待核款，请勿重复支付','Cards only · Awaiting verification. Do not pay again.')));
        continue;
      }
      if(!item||item.a9!==0||item.kind!=='PAID'||!Number.isInteger(item.number)||item.number<2||
        !Number.isInteger(item.qty)||item.qty<1||item.qty>10||!Array.isArray(item.opened))continue;
      const label=t('第 '+item.number+' 期 · 仅含冲关卡，不含 A9','Edition '+item.number+' · Cards only, no A9');
      const row=el('div','box-actions');
      row.append(el('p','',label+' · '+item.opened.length+' / '+item.qty));
      const number=Array.from({length:item.qty},(_,i)=>i+1).find(n=>!item.opened.includes(n));
      if(number){
        const button=el('button','btn',t('开启第 '+number+' 个','Open #'+number));
        button.type='button';
        button.onclick=async()=>{
          if(!current()||button.disabled)return;
          button.disabled=true;
          try{
            const receipt=await verifiedPost(wallet,'/api/presale/boxes/open',
              {walletAddress:wallet,periodOrder:item.id,number},current);
            if(!current()||!row.isConnected)return;
            if(receipt?.kind!=='CARDS_ONLY'||receipt.id!==item.id||receipt.number!==number||
              !Array.isArray(receipt.cards)||!receipt.cards.length||!receipt.cards.every(x=>/^T[1-5]$/.test(x)))throw Error('REVIEW');
            row.append(el('p','',t('已发放 ','Delivered ')+receipt.cards.join(' · ')));
            reloadVault(false);
          }catch{if(current())button.textContent=t('请刷新金库核对','Refresh Vault to verify')}
        };
        row.append(button);
      }
      boxes.append(row);
    }
    for(const gift of (Array.isArray(cardInvites)?cardInvites:[])){
      if(/^T[123]$/.test(gift.tier)&&Number.isInteger(gift.delivered)&&Number.isInteger(gift.gift)&&Number.isInteger(gift.qty))
        boxes.append(el('p','',t('纯卡秘境邀请 · 已发 ','Card-only referral · Issued ')+gift.delivered+' / '+gift.gift*gift.qty+' '+gift.tier));
    }
  }
  let shelf;
  const mountShelf=views=>liveBoxes(views,wallet,current,()=>{if(current())refresh.click();},(opened,receipt,signal)=>{
    if (!current()) return;
    clearTimeout(holdingsTimer);
    const reconcile=()=>{
      if (!current()) return;
      clearTimeout(holdingsTimer);
      holdingsTimer=setTimeout(()=>{if(current())reloadVault(false);},400);
    };
    const item=opened && !boxes.hidden && shelfSnapshot?.find(x=>x.orderId===opened.orderId &&
      x.number===opened.number && x.status==='SEALED' && x.skuId===opened.skuId && x.quantity===opened.quantity);
    if (item && receipt?.open && !signal.aborted) {
      shelfSnapshot=shelfSnapshot.map(x=>x===item?opened:x);
      shelf.paint(boxes,shelfSnapshot);paintPeriods();
      receipt.addEventListener('close',reconcile,{once:true,signal});
    } else {
      // Never infer success on an interrupted or ambiguous opening.
      reloadVault(false);
    }
  });
  async function loadBoxes(focus=false) {
    shelfSnapshot=undefined;
    const version=++shelfVersion;
    const valid=()=>current() && !boxes.hidden && version===shelfVersion;
    boxes.replaceChildren(el('p','loading-sheen',t('正在核对秘境…','Checking your realms…')));
    // The loading placeholder can be shorter than the viewport. Realign
    // after the batches arrive unless the user has already scrolled away.
    let aligned;
    const align=()=>{
      if (!valid() || aligned!=null && Math.abs(scrollY-aligned)>2) return;
      tabs.scrollIntoView({block:'start',behavior:'instant'});
      aligned=scrollY;
    };
    if (focus) requestAnimationFrame(align);
    try {
      verifySession(wallet);
      const request=client.get('/api/presale/boxes?walletAddress='+encodeURIComponent(wallet));
      const [list,views]=await Promise.all([request,feed.views()]);
      if (!valid()) return;
      verifySession(wallet);
      shelfSnapshot=views.checkedBoxes(list);cardHistory=list;
      shelf??=mountShelf(views);
      shelf.paint(boxes,shelfSnapshot);paintPeriods();
      if (focus) requestAnimationFrame(align);
    } catch (error) {
      if (!valid()) return;
      boxes.replaceChildren(el('p','',failureNotice(error,t) ||
        t('秘境记录尚未核对完成。请勿重复付款。','Realms unavailable. Refresh your records. Do not pay again.')),
        btn(t('重新核对秘境记录','Recheck realms'),()=>loadBoxes()));
    }
  }
  const views={boxes,orders,benefits,settings:prefs};
  const select=(key,focus=false)=>{
    saved.tab=key;
    if(key==='settings') loadSettings?.();
    if(key==='benefits' && !slot) {
      openBenefits();
      gifts();
    }
    for(const [id,pane] of Object.entries(views)) pane.hidden=key!==id;
    for(const b of tabs.children) b.setAttribute('aria-pressed',String(b.dataset.view===key));
    if (key==='boxes') void loadBoxes(focus);
  };
  for(const [key,label] of [['boxes',t('秘境','Realms')],['orders',t('订单','Orders')],['benefits',t('福利','Gifts')],['settings',t('设置','Settings')]]){
    const tab=el('button','',label);
    tab.dataset.view=key;
    tab.onclick=()=>{
      if (saved.tab===key) return;
      if(top) {
        endStarter();
        top.remove();
        top=null;
        host.closest('main')?.querySelector('.starter-return')?.remove();
        gifts();
      }
      select(key,true);
      views[key].classList.add('tab-arrived');
      if (key!=='boxes' && tabs.getBoundingClientRect().bottom>innerHeight*.48) tabs.scrollIntoView({block:'start'});
    };
    tabs.append(tab);
  }
  const initialTab=Object.hasOwn(views,query.view)?query.view:pendingChest?'benefits':saved.tab||'orders';
  // Keep unopened panels out of the DOM. Once opened, keep the form and
  // its draft alive across balance updates and tab changes in this session.
  let slot,chain;
  function openBenefits() {
    slot=el('div','welcome-slot');
    benefits.append(slot);
    const free=box(t('输入助力码帮好友','Free chests & assists'),benefits);
    chain=el('div','free-chain');
    free.append(chain);
    form(free,t('帮好友助力','Assist a friend'),[['id',t('助力码','Assist ID'),'']],({id})=>assist(wallet,id.trim()));
  }
  eye.onclick=()=>{
    cancelVaultCopy?.();
    masked=!masked;
    display();
    feed.paint();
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
        const art=el('div','detail-face realm-specimen');
        art.innerHTML=face(tier);
        sheet.append(art);
        illuminate(art,tier);
        detailTradeRows({sheet,t,counts,tier,row,link,el,a9Line});
        sheet.append(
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
      if (animation.open) vaultViews.showFreeChest(t,receipt,c,share);
    } catch(error) {
      if(current()) return failureNotice(error,t) || t('还不能确认开箱结果，请先查看金库再重试。','Opening not yet confirmed. Check the Vault before retrying.');
    } finally {
      animation.close();
      if(current()) void refreshHoldings(true);
    }
  }
  function giftStatus() {
    return starterChecks.get(owner) || (!navigator.onLine ? 'unknown' : starterRead || eligibility(saved.mine,config));
  }
  function retryStarter() {
    if(!current() || starterChecks.get(owner)==='sending')return;
    starterChecks.delete(owner);
    void refreshHoldings(true);
  }
  async function claimStarter() {
    const count=giftStatus(), visitHash=location.hash;
    const active=()=>current() && visitHash===location.hash;
    if(!active() || typeof count!=='number')return;
    starterChecks.set(owner,'sending');
    gifts();
    const checking=t('正在核对领取结果，请先查看金库。','Checking your claim. Please check the Vault first.');
    const already=t('已领取，请在金库查看冲关卡。','Already claimed. Check your Vault cards.');
    let confirmedInventory;
    const submit=async lock=>{
      if(!active())return;
      if(!lock)return checking;
      // A fresh, authenticated read inside the cross-tab lock precedes any
      // write. Neither a stale banner nor a page restore can claim by itself.
      const prior=await client.get('/api/cards/mine');
      if(!active())return;
      const ready=eligibility(prior,config);
      if(ready!==count || !navigator.onLine) {
        if(typeof ready==='string' && ready!=='unknown')starterChecks.set(owner,ready);
        return ready==='claimed'?already:ready==='empty'?t('本批已领完','This batch has run out'):checking;
      }
      tradeInventory(prior,wallet,config.questCards);
      const result=await verifiedPost(wallet,'/api/cards/claim-newbie',{},
        ()=>active() && navigator.onLine && eligibility(prior,config)===count);
      if(!active())return;
      if(result?.alreadyClaimed===true){
        starterChecks.set(owner,'claimed');
        return already;
      }
      const batch=newStarterBatch(result,prior.cards);
      const receipt=newbieReceipt(batch,wallet,count);
      if(!receipt)return checking;
      const mine=await client.get('/api/cards/mine');
      if(!active())return;
      if(mine?.newbieClaimed!==true)return checking;
      const inventory=tradeInventory(mine,wallet,config.questCards);
      const ids=new Set(batch.cards.map(c=>c.cardId));
      const cards=mine.cards.filter(c=>ids.has(c?.cardId));
      if(!newbieReceipt({...batch,cards},wallet,count))return checking;
      confirmedInventory=inventory;
      starterChecks.set(owner,'claimed');
      const back=fromPlan && top && config?.firstRound?.enabled!==false ? link(t('返回我的预选','Back to my plan'),'#/round?plan=saved','starter-return') : null;
      if(top) {
        endStarter();
        top.remove();
        top=null;
      }
      vaultViews.showNewbie(t,receipt,dialog=>showStarterRules(dialog,t,config),back);
    };
    try {
      return await (navigator.locks ? navigator.locks.request('a9-starter',{ifAvailable:true},submit) : submit(true));
    } catch(error) {
      if(!active())return;
      if(['NEWBIE_CARD_QUOTA_EXHAUSTED','PROMO_CARD_QUOTA_EXHAUSTED'].includes(error.code)){
        starterChecks.set(owner,'empty');
        return t('本批已领完','This batch has run out');
      }
      if(error.code==='QUEST_CARDS_DISABLED')starterChecks.set(owner,'disabled');
      return failureNotice(error,t) || checking;
    } finally {
      if(starterChecks.get(owner)==='sending')starterChecks.set(owner,'checking');
      // A newer mount of the same account must also reconcile this write.
      if(current())void refreshHoldings(true,confirmedInventory);
      else if(me===owner)resumeVault?.();
    }
  }
  async function claim(kind) {
    if(kind==='newbie')return claimStarter();
    let opening=false;
    try {
      const result=await verifiedPost(wallet,'/api/chests/starter',{});
      if(!current()) return;
      requireThat(Array.isArray(result?.chests) && result.chests.every(validChest));
      saved.chests=result.chests;
      gifts();
      const bronze=result.chests.find(c=>c.tier==='bronze' && c.slotIndex===1 && c.status==='READY' && c.requiredAssists===0);
      if(result.created===true && bronze && config?.chestMall?.openEnabled===true) {
        opening=true;
        return openGift(bronze);
      }
      return t('请在金库查看宝箱进度。','Check chest progress in your Vault.');
    } catch(error) {
      if(error.code==='PROMO_CARD_QUOTA_EXHAUSTED') return t('赠卡额度已用完。','Gift quota exhausted.');
      throw error;
    } finally {
      if(current() && !opening) void refreshHoldings(true);
    }
  }
  function gifts() {
    const status=giftStatus();
    tabs.querySelector('[data-view=benefits]').classList.toggle('has-gift',typeof status==='number' || saved.chests?.length===0 && config?.chestMall?.enabled===true);
    if(slot) feed.gifts({slot,chain,id:pendingChest,eligible:target?.ref!==me.referralCode?.toUpperCase(),
      status,top,retry:retryStarter,chests:saved.chests,assist:id=>assist(wallet,id),claim,chestMall:config?.chestMall,
      validChest,openGift,shareButton});
  }
  refreshWelcome=value=>{
    if(!current())return;
    const recover=!config && value && starterRead==='unknown';
    config=value;
    if(recover)void refreshHoldings(true);
    else gifts();
  };
  async function refreshHoldings(fresh=true,confirmedInventory) {
    starterRead='reading';
    if(fresh){
      gifts();
      feed.reset();
    }
    const seq=++version;
    const valid=()=>current() && seq===version;
    let failed=false;
    balance.classList.add('syncing');
    refresh.setAttribute('aria-busy','true');
    const read=async(key,request,paint)=>{
      try {
        const value=await request;
        if(!valid())return;
        saved[key]=value;
        if(key==='mine') {
          starterRead=null;
          if(value.newbieClaimed===true && starterChecks.get(owner)!=='sending')starterChecks.set(owner,'claimed');
        }
      } catch (error) {
        if(!valid())return;
        failed=true;
        if(key==='mine')starterRead=error.code==='QUEST_CARDS_DISABLED'?'disabled':'unknown';
        if(!saved[key])saved[key]=null;
        say(failureNotice(error,t) || t('更新失败，请刷新后再查看。','Sync failed. Refresh to verify.'));
      }
      paint();
    };
    await Promise.all([
      read('user',readBalance(wallet,fresh),display),
      read('mine',confirmedInventory || client.get('/api/cards/mine').then(m=>{
        requireThat(!m?.stale && !m?.degraded && !m?.snapshotStale && Array.isArray(m?.cards) && m.cards.every(c=>!c.ownerWalletKey || c.ownerWalletKey===wallet));
        return tradeInventory(m,wallet,config?.questCards);
      }),()=>{tiles();gifts();}),
      read('chests',client.get('/api/chests/me').then(r=>{
        requireThat(Array.isArray(r?.freeChests) && r.freeChests.every(validChest));
        return r.freeChests;
      }),gifts)
    ]);
    if(valid()){
      balance.classList.remove('syncing');
      stale.hidden=!failed;
      refresh.removeAttribute('aria-busy');
    }
  }
  display();
  tiles();
  gifts();
  function reloadVault(resuming) {
    if (!current()) return false;
    clearTimeout(holdingsTimer);
    host.inert=false;
    if (!boxes.hidden) void loadBoxes();
    // The account was rechecked on resume. During an order's Retry-After,
    // keep its wallet's existing snapshot instead of competing for the same
    // request budget. Always revalidate order actions and allow manual sync.
    const pendingRead=delivery.current();
    const cooling=resuming && pendingRead?.wallet===wallet && !pendingRead.finished &&
      pendingRead.retryAt>Date.now();
    if (!cooling || refresh.hasAttribute('aria-busy') || !saved.user || !saved.mine || !saved.chests)
      void refreshHoldings(true);
    else feed.resume();
    watchOrders(wallet,orders,refreshHoldings,false,showPending);
    return true;
  }
  refresh.onclick=()=>reloadVault(false);
  resumeVault=()=>reloadVault(true);
  loadSettings=()=>{
    loadSettings=null;
    prefs.append(btn(t('刷新记录','Refresh records'),()=>refresh.click()));
    row(prefs,t('邀请码','Invite code'),me.referralCode);
    const squad=link('','#/team','bill-row squad-link');
    const action=el('strong','',t('去查看','View'));
    action.insertAdjacentHTML('beforeend',icon('arrowRight',16));
    squad.append(el('span','',t('战队','Squad')),action);
    prefs.append(squad,el('h3','',t('结算提醒 · 在 Telegram 绑定','Telegram settlement alerts')));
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
        : t('请在 Telegram 小程序绑定提醒接收人。','Link the alert recipient in the Telegram Mini App.')));
    });
  };
  // Recreate hidden draft fields on same-route repaint. Only captureDraft
  // can restore the value, after checking session, route and revision.
  if(hasDraft) {
    openBenefits();
    gifts();
  }
  select(initialTab,query.view==='boxes');
  if (query.view==='orders') requestAnimationFrame(()=>{
    if (current() && saved.tab==='orders') tabs.scrollIntoView({block:'start'});
  });
  host.append(layout);
}
// Carry a card selection and editable text through a single repaint. Never retain a preview, a
// confirmation, or a value from another route, session or mutation.
function captureDraft(app) {
  if (!me || suspended || busy || document.hidden) return;
  const owner = me, revision = client.revision(), route = location.hash;
  const values = new Map();
  const editable=':is(input,select)[data-draft]:enabled';
  for (const field of app.querySelectorAll(editable)) {
    const selection = field === document.activeElement && field.tagName==='INPUT' ? [field.selectionStart,field.selectionEnd] : null;
    if (field.value || selection) values.set(field.dataset.draft,{value:field.value,selection});
  }
  if (!values.size) return;
  return host=>{
    if (me !== owner || revision !== client.revision() || suspended || busy || document.hidden ||
        location.hash !== route || !host.isConnected) return;
    // The selector changes the key of the associated quote. Restore it
    // before looking up prices, and never move a price to a different card.
    for (const field of host.querySelectorAll('select[data-draft]:enabled')) {
      const draft=values.get(field.dataset.draft);
      if (!draft || field===document.activeElement || field.value===draft.value ||
          !Array.from(field.options).some(option=>option.value===draft.value && !option.disabled)) continue;
      field.value=draft.value;
      field.dispatchEvent(new Event('change'));
    }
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
  realmView?.disconnect();
  if (realmPreference) realmPreference.onchange=null;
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
  cancelVaultCopy?.();
  if (data?.config) settings = data.config;
  if(starterRoute(location.hash)) {
    if(!me)welcomeGuest(app,t,()=>settings);
    if(match.query.from==='plan' && data?.config?.firstRound?.enabled!==false){
      const back=el('a','starter-return',t('返回预选','Back to plan'));
      back.href='#/round?plan=saved';
      back.insertAdjacentHTML('afterbegin',icon('arrowLeft',14));
      app.querySelector('.page-head .title')?.after(back);
    }
  }
  for (const connect of app.querySelectorAll('[data-connect]')) connect.onclick = ()=>run(signIn);
  if (signingIn && !me) connectionFeedback(t,true);
  const wallet = suspended || document.hidden ? null : me?.walletKey;
  if (wallet) {
    delivery.restore(settings);
    const p=delivery.current();
    if (p && deliveryPanel.isConnected) paintDelivery(p,false,p.offline);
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
      personal(outlet,wallet,query,r.tab==='team',data?.config,!!restore);
      restore?.(outlet);
    }
    else if (me && !document.hidden) {
      const retry = box(t('恢复登录','Resume sign-in'),outlet);
      if (checkingSession) retry.append(el('p','',t('正在恢复…','Resuming…')));
      else retry.append(btn(t('重试','Retry'),resume));
    }
    if (r.tab==='team') {
      const id=teamInvite();
      const guest=outlet.querySelector('.guest-card');
      if (id && guest) {
        guest.querySelector('strong').textContent=t('受邀加入 ','Squad invite ')+id;
        guest.querySelector('p').textContent=t('连接钱包核对战队。确认后才入队，不绑定个人邀请人。','Connect to check the squad. Confirm to join. No inviter is linked.');
        guest.append(urlButton());
        outlet.querySelector('.guide-invite h2').textContent=t('个人邀请规则，入队无需绑定','Personal invite rules · No inviter required to join');
      }
      if (id==='') outlet.prepend(el('p','muted',invalidInvite()));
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
    mountOffers(app,data,openChest);
    if (data.config.network==='mainnet') supplyPanel(app.querySelector('.m-live:has(.m-grid)'),t);
  }
  if (!market) {
    if (!wallet || query.view!=='stakes') return;
    const back=el('a','inline',t('返回冲关','Back to Quest'));
    back.href='#/round';
    app.querySelector('.tx-quest')?.replaceWith(back);
    if (reports.t9Origin) {
      const links=el('div','between');
      back.replaceWith(links);
      links.append(back);
      void teamReturn(links);
    }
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
    tier:query.tier,group:query.group,roundReceived:data.roundReceived,fromPlan:query.from==='plan' && data.config.firstRound?.enabled!==false,
    surface,current:()=>current(),reloadRound:()=>{ if(current() && !market)paint(); },
    canPayAt:ms=>Number.isFinite(ms) && canPay(data.config,ms),
    onChange(confirmedOrder) {
      if (confirmedOrder && me?.walletKey===wallet) {
        // Checking the original order can finish before the wallet returns.
        // A delayed wallet reply must not override the verified receipt.
        const pending=busy?.market;
        if (pending?.wallet===wallet && pending.orderMemo===confirmedOrder) {
          pending.confirmed=true;
          // A verified, matching fill can outlive a lost wallet callback.
          // The signed intent stays locked. Only release this action's UI.
          if (!busy.walletReturned) busy=false;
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
  const owner=me, route=location.hash;
  const current=()=>host.isConnected && owner===me && me?.walletKey===wallet && route===location.hash && !leaving && !suspended;
  function load() {
    fill(host,async()=>{
      let views;
      try { views=await (market ? marketActions() : stakeActions()); }
      catch {
        if (!current()) return;
        const retry=el('button','btn',t('加载失败，点击重试','Could not load. Retry'));
        retry.type='button';
        retry.onclick=()=>{
          if (!current() || document.hidden || !retry.isConnected) return;
          retry.remove();
          load();
        };
        host.append(retry);
        return;
      }
      if (!current()) return;
      if (!market) return views.renderRoundView(ctx,accountUI);
      await views.renderCardsView(ctx,accountUI,{tradeInventory,tradeGroups,starterTerms,checkoutAvailable});
      if (current()) restore?.(host);
    });
  }
  load();
}
function available(sku,config) {
  if(sku.pool!==undefined&&(!sku.pool?.active||!sku.pool.available||sku.pool.maxQuantity===0))return false;
  const hot=config.presaleHotWallet;
  if (!canPay(config) || hot?.enabled!==true || hot.open!==true || !Array.isArray(hot.allowedSkus) ||
      !hot.allowedSkus.includes(sku.skuId) || !isBlind(sku) && sku.chestRewardVersion!=='fixed-2x-v1') return false;
  try { return checkoutPricing(config,sku).totalPayNano===sku.totalPayNano; }
  catch { return false; } // An incomplete or inconsistent fee schedule is view-only.
}

// Per-tab recovery hint only. Identity and order state always come from the
// authenticated API. Never persist the START proof or wallet submission.
const DIRECT_ATTEMPT_KEY = 'a9.direct.v1';
const directQuoteKey = (sku, config, quantity) => [
  ...(quantity===undefined?[]:[quantity]),
  ...(sku.pool?[sku.pool.revision]:[]),
  sku.skuId, sku.priceNano, sku.totalPayNano, sku.baseA9Raw, sku.maxBoostA9Raw, sku.cardQuotaA9Raw, sku.chestRewardVersion,
  ...(isBlind(sku)?[JSON.stringify(sku.blindRewards)]:[]),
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
      (item.quantity===undefined || validQuantity(item.quantity)) && typeof item.quote==='string' && typeof item.wallet==='string' && item.openMode==='INSTANT' &&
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
function startAttempt(sku,wallet,config,quantity) {
  return updateAttempt(null,{key:'a9-direct-'+directNonce(),wallet,quantity,quote:directQuoteKey(sku,config,quantity),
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
  if (!__A9_DIRECT_CHECKOUT_V1__ || !finished || !(state==='done' || state==='stored' || (state==='closed' && item?.directClosed===true))) return;
  try {
    const saved=readAttempt();
    if (saved && saved.orderId===item.orderId && saved.skuId===item.skuId && saved.quantity===item.quantity &&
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
    order.network==='mainnet' && order.openMode==='INSTANT' && order.skuId===saved.skuId && order.quantity===saved.quantity &&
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
          openMode:'INSTANT',quantity:saved.quantity,recoverOnly:true,...(/^[A-Z0-9]{6}$/.test(referrerId)?{referrerId}:{})},saved.key);
        current();
        checkDirectOrder(order,saved);
        requireThat(order.paymentAction==='RECOVER' && order.paymentAvailable===false && !order.startProof,'ATTEMPT_CONFLICT');
        saved=updateAttempt(saved,{...saved,phase:'order',orderId:order.orderId});
      }
      if (order.directClosed===true && ['EXPIRED','CANCELLED','REFUNDED'].includes(order.status)) {
        updateAttempt(saved,null);
        modal.close();
        return t('原订单已关闭，重新购买需再次确认。','Order closed. Confirm a new purchase separately.');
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
const higherRefund=pricing=>pricing.userFaultFeeNano!=null && BigInt(pricing.userFaultFeeNano)>BigInt(pricing.refundFeeNano);
function paymentGuide(higher,blind=false){
  return `    <div class="pay-guide">
      <p>${blind?t('确认收款后入库，请到金库开启秘境。','After payment is verified, open your realm in the Vault.'):''}${t('核对金额和收款方。已付或不确定时请勿再付。','Check total and recipient. If paid or unsure, do not pay again.')}</p>
      <details><summary>${t('退款规则','Refund rules')}</summary>
        ${higher?t('默认扣退款费。因本人操作退款时只扣较高一项，不叠加。','Standard fee unless you caused the refund. In that case, only the higher fee applies.'):t('退款时只扣上方的退款费。','Only the refund fee shown above applies.')}
        ${t('付款前复核订单。结果不明，请到金库查原单。','We recheck before payment. If unsure, check the order in Vault.')}
      </details>
    </div>
`;
}
function directDetail(sku, config, pricing, t) {
  const recipient = config?.presaleSaleWallet?.address || config?.presaleHotWallet?.address;
  let recipientText = t('订单锁定后再次核对','Verified again after order lock');
  if (recipient) { try { recipientText = shortWallet(recipient); } catch {} }
  const higher=higherRefund(pricing);
  const detailRow = (label,value) => `<div class="buy-line"><span>${label}</span><strong>${value}</strong></div>`;
  if (isBlind(sku)) {
    const refund=raw(pricing.refundFeeNano)+' GRAM';
    const payer=me?.walletKey ? shortWallet(me.walletKey) : t('连接后由本人确认','Confirm after connecting');
    const fault=pricing.userFaultFeeNano;
    return boxOffer({...sku,...pricing},t,config.questCards?.tiers,{
      legacySkus:config.chestMall?.legacySkus,
      recipient:detailRow(t('收款方','Recipient'),recipientText),
      notice:boxRisk(config,t),
      action:'<p class="m-final" role="status"></p>',
      billing:`<div class="bo-copy">
        <div class="pay-group">
        ${detailRow(t('付款钱包','Your wallet'),payer)}
        ${detailRow(t('收款方','Recipient'),recipientText)}
        </div><div class="pay-group">
        ${detailRow(t('退款扣费','Refund fee'),refund)}
        ${fault==null?'':detailRow(t('用户原因扣费','User error fee'),raw(fault)+' GRAM')}
        <p>${t('退款只扣一项。仅因本人操作退款时，按较高一项扣费。','One fee applies. Only refunds caused by your action use the higher fee.')}</p></div>
        <p>${t('付款前请核对双方钱包、网络、金额、备注和有效期。','We recheck wallet, network, amount, recipient, memo and expiry.')}</p>
        <p class="pay-hold">${t('待确认时保留原单，不自动撤单或解锁。请勿重复付款。','While pending, no automatic cancellation, unlock or repeat payment.')}</p>
      </div>`,
    });
  }
  return `<div class="m-live-detail direct-detail">
    ${buySummary(sku,t,config,String(pricing.totalPayNano),sku.baseA9Raw)}
    <div class="buy-breakdown">
      ${detailRow(t('箱价','Chest'),raw(pricing.priceNano)+' GRAM')}
      ${detailRow(t('配送费','Delivery'),raw(pricing.deliveryFeeNano)+' GRAM')}
      ${detailRow(t('付款钱包','Payment wallet'),me?.walletKey ? shortWallet(me.walletKey) : t('连接后由本人确认','Confirmed by you after connection'))}
      ${detailRow(t('收款方','Recipient'),recipientText)}
      ${detailRow(t('冲关所需 A9','A9 needed for entry'),a9Display(sku.cardQuotaA9Raw).text+' A9')}
      ${detailRow(t('退款扣费','Refund fee'),raw(pricing.refundFeeNano)+' GRAM')}
      ${higher ? detailRow(t('因个人操作退款，改扣','Buyer error instead'),raw(pricing.userFaultFeeNano)+' GRAM') : ''}
    </div>
    ${paymentGuide(higher,isBlind(sku))}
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
  const owner = me;
  if (!sdk) await provider();
  verifySession(wallet);
  requireThat(owner===me, 'SESSION_CHANGED');
  reconnecting = true;
  try {
    sdk.begin?.();
    const user = await client.login(connect);
    requireThat(owner===me && !leaving, 'SESSION_CHANGED');
    if (user?.walletKey!==wallet || !directConnected(wallet)) {
      await logout();
      requireThat(false, 'SESSION_CHANGED');
    }
    // Reauthentication replaces the shared cookie, even for the same wallet.
    sessionBus?.postMessage(null);
    me = user;
  } catch (error) {
    sdk.cancel?.();
    if (me===owner && !leaving) {
      signedOut=true;
      reset();
    }
    throw error;
  } finally { reconnecting=false; }
}
function showChest({sku,modal,data:{config},render,quantity}) {
  forgetSelection();
  const listed=config?.chestMall?.skus?.some(s=>s.skuId===sku.skuId);
  const reward=listed && !isBlind(sku) && referralStrip(sku,config,true);
  if (config) settings=config;
  const selection=__A9_DIRECT_CHECKOUT_V1__ ? directChest(sku,modal,config,render,reward,quantity)
    : legacyChest(sku,modal,config,render,reward,quantity);
  if (listed && isBlind(sku) && selection) realmReferral(modal,sku,config,selection);
  // Ignore a late decode after a different sheet has opened.
  const thumb=modal.querySelector('.buy-total .m-chest-art');
  if (thumb && !thumb.hasAttribute("data-realm")) void decodeChests().then(image=>{
    if (thumb.isConnected && image) thumb.style.setProperty('--atlas','url("'+image.src+'")');
  });
}
// Bind checkout to a private numeric value. Displayed totals and mutable
// attributes are never read back to determine what gets paid.
function quantityControl(modal,sku,pricing,onChange=()=>{},initial=1) {
  if (!isBlind(sku)) return {};
  return bindBoxQuote(modal,t,{...pricing,available:sku.pool?.maxQuantity??sku.pool?.available},initial,onChange);
}
// The invitation contains only the selected SKU and the signed-in user's public code.
// Opening either link previews the offer. A purchase still needs its own confirmation.
function realmReferral(modal,sku,config,selection) {
  const panel=addInviteTab(modal,t,sku);
  if (!panel) return;
  const reward=referralDrops(config,sku.skuId);
  if (reward) {
    const banner=el('div','realm-earn');
    const info=el('div','');
    info.append(el('span','',t('好友每购 1 个，你可得','Your reward per realm purchased')),inviteReward(sku,config,reward));
    const art=el('div','realm-gift');
    art.setAttribute('aria-hidden','true');
    // Use the verified referral cards only. The buyer's odds and card values are unrelated.
    for (const {tier,count} of config.questCards.chestReferralDrops[sku.skuId]) {
      const sample=cardFace(tier,0n,true);
      art.insertAdjacentHTML('beforeend',sample.repeat(Math.min(count,2)));
      if (art.childElementCount>=2) break;
    }
    banner.append(info,art);
    panel.append(banner,el('p','realm-terms',rewardTerms()));
  } else panel.append(el('p','realm-terms',t('分享同款秘境','Share this realm')));
  const row=el('div','realm-share');
  panel.append(row);
  if (!me) {
    const login=el('button','btn primary',t('登录分享','Sign in to share'));
    login.insertAdjacentHTML('afterbegin',icon('share',18));
    login.type='button';
    login.onclick=()=>run(()=>{
      if (me || !modal.open || !login.isConnected) return;
      modal.close();
      return signIn(sku.skuId,selection.quantity,true);
    });
    row.dataset.awaitShare=sku.skuId;
    row.append(login);
    return;
  }
  signedRealmActions(row,sku);
}
function signedRealmActions(row,sku) {
  const modal=row.closest('dialog');
  if (row.hasAttribute('data-await-share')) {
    delete row.dataset.awaitShare;
    row.querySelector('button').remove();
  }
  const {walletKey,referralCode}=me;
  const link=surface=>chestLink({surface,code:referralCode,skuId:sku.skuId});
  const web=link('web'), telegram=link('mini');
  if (!web || !telegram) {
    row.append(el('span','',t('邀请码待核实','No invite code')));
    return;
  }
  const current=()=>me?.walletKey===walletKey && me.referralCode===referralCode &&
    !leaving && !suspended && !document.hidden && modal.open && row.isConnected;
  const send=el('a','btn primary realm-send',t('分享到 Telegram','Share on Telegram'));
  send.insertAdjacentHTML('afterbegin',icon('send',18));
  send.setAttribute('aria-label',t('分享到 Telegram','Share on Telegram'));
  send.href='https://t.me/share/url?url='+encodeURIComponent(telegram)+'&text='+encodeURIComponent('A9 · '+t(sku.zh,sku.en));
  send.target='_blank';
  send.rel='noopener noreferrer';
  send.onclick=event=>{
    if (!current() || busy) return event.preventDefault();
    if (mini && typeof window.Telegram?.WebApp?.openTelegramLink==='function') {
      try {
        window.Telegram.WebApp.openTelegramLink(send.href);
        event.preventDefault();
      } catch {} // Keep the ordinary Telegram link available in older WebViews.
    }
  };
  const notice=el('div','realm-copy-note');
  notice.setAttribute('role','status');
  const copy=el('button','btn realm-link',t('复制链接','Copy link'));
  copy.type='button';
  copy.insertAdjacentHTML('afterbegin',icon('link',17));
  copy.title=t('复制邀请链接','Copy invite link');
  copy.setAttribute('aria-label',copy.title);
  copy.onclick=()=>copyWalletField(copy,web,current,notice,t('邀请链接','Invite link'));
  row.append(send,copy);
  const poster=posterButton(sku,t('邀请海报','Poster'));
  if (poster) row.append(poster);
  row.append(notice);
}
function legacyChest(sku,modal,config,render,reward,initial=1) {
  const target=modal.querySelector('.m-final');
  if (reward) target.after(reward);
  if (!available(sku,config)) return;
  const wallet = me?.walletKey;
  const label=wallet ? t('创建订单','Create order') : t('连接钱包','Connect wallet');
  const button = btn(label,async ()=>{
    const quantity=selection.quantity;
    modal.close();
    if (!wallet) {
      if (me) { returnSku={id:sku.skuId,until:Date.now()+300000,quantity}; return render(); }
      return signIn(sku.skuId,quantity);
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
    const order = await client.post('/api/presale/intent',{walletAddress:wallet,skuId:sku.skuId,openMode:'INSTANT',quantity,...(sku.pool?{poolRevision:sku.pool.revision}:{}),
      ...(referrerId ? {referrerId} : {})},crypto.randomUUID()).catch(error=>{
      const code=stockRejection(error,sku);
      if (code) throw Object.assign(new Error(code),{code});
      throw error;
    });
    present({...reviewOrder({order,sku,client,config,wallet,t,channel,quantity}),config});
  },'primary wide');
  if (!wallet) button.dataset.connect='';
  const selection=quantityControl(modal,sku,checkoutPricing(config,sku),quote=>{
    button.textContent=label+' · '+raw(quote.totalPayNano)+' GRAM';
  },initial);
  target.replaceWith(button);
  return selection;
}
function directChest(sku,modal,config,render,reward,initial=1) {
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
  if (!modal.querySelector('.direct-detail')) return;
  if (reward) modal.querySelector('.direct-detail').after(reward);
  let locked = false;
  const currentWallet = () => me?.walletKey;
  let amountLabel = raw(pricing.totalPayNano)+' GRAM';
  const status=modal.querySelector('.direct-detail .m-final');
  const hold=(phase='unknown')=>{
    selection.lock?.(true);
    locked=true;
    button.disabled=true;
    button.setAttribute('aria-busy','false');
    button.textContent=phase==='submitted' ? t('正在核对原订单','Verifying original order') : t('已暂停付款','Payment paused');
    const own=savedDirectSku()===sku.skuId;
    status.textContent=own ? directLabel(phase) : failure({code:'ATTEMPT_CONFLICT'});
    if (own && !modal.querySelector('[data-direct-progress]')) progressButton(modal,sku,config,status);
  };
  function unlock() {
    selection.lock?.(false);
    locked=false;
    button.disabled=false;
    button.setAttribute('aria-busy','false');
  }
  function showConnection() {
    if (locked) return;
    const wallet=currentWallet(), connected=directConnected(wallet);
    button.textContent=connected ? t('立即购买 · '+amountLabel,'Buy now · '+amountLabel)
      : t('连接钱包，继续购买 · '+amountLabel,'Connect wallet · '+amountLabel);
    status.textContent=connected ? t('付款需本人在钱包确认','Payment requires wallet confirmation')
      : wallet ? t('已登录。连接钱包后仍须本人确认付款。','Signed in. Connect your wallet and confirm payment.')
      : t('连接后仍需在钱包中确认付款','Confirm payment separately in your wallet');
  }
  const button = btn('',async ()=>{
    if (locked) return;
    const quantity=selection.quantity;
    selection.lock?.(true);
    const set = phase => { status.textContent=directLabel(phase); button.setAttribute('aria-busy',String(!['ready','retry'].includes(phase))); };
    const wallet = currentWallet();
    if (!wallet) {
      locked = true;
      button.disabled = true;
      set('preparing');
      returnSku={id:sku.skuId,until:Date.now()+300000,quantity};
      if (me) { unlock(); return render(); }
      let result;
      try { result=await signIn(sku.skuId,quantity); }
      catch (error) {
        // No payment attempt starts during login. Allow a new connection
        // gesture only while this same, signed-out sheet is still active.
        if (button.isConnected && modal.open && !me) {
          returnSku=null;
          unlock();
          status.textContent=failure(error);
        }
        throw error;
      }
      if (button.isConnected && modal.open) {
        if (me?.walletKey && savedDirectSku()) return hold();
        unlock();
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
      attempt=startAttempt(sku,wallet,config,quantity);
      set('creating');
      const referrerId=pendingReferrer();
      let order;
      try {
        order=await client.post('/api/presale/direct-intent',{walletAddress:wallet,skuId:sku.skuId,
          openMode:'INSTANT',quantity,...(sku.pool?{poolRevision:sku.pool.revision}:{}),...(referrerId ? {referrerId} : {})},attempt.key);
      } catch (error) {
        // The risk gate can also reject a replay with an existing order. Only
        // this brand-new request can release its own unchanged creating record.
        const code=stockRejection(error,sku);
        if (code) {
          current();
          await client.check(wallet,continuity);
          current();
          const latestConfig=offers?.config || settings;
          const latest=latestConfig?.chestMall?.skus?.find(item=>item.skuId===sku.skuId);
          requireThat(attempt.phase==='creating' && !attempt.orderId && latest &&
            directQuoteKey(latest,latestConfig,quantity)===attempt.quote && directQuoteKey(sku,config,quantity)===attempt.quote,'ATTEMPT_CONFLICT');
          attempt=updateAttempt(attempt,null);
          throw Object.assign(new Error(code),{code});
        }
        throw error;
      }
      current();
      checkDirectOrder(order,attempt);
      requireThat(!higherRefund(order) || pricing.userFaultFeeNano===order.userFaultFeeNano,'QUOTE_CHANGED');
      attempt=updateAttempt(attempt,{...attempt,phase:'order',orderId:order.orderId});
      requireThat(order.paymentAction==='START','ATTEMPT_REVIEW_UNKNOWN');
      set('checking');
      let review;
      const prepareDirect = async checkedReader => {
        review = reviewOrder({order,sku,client:checkedReader,config,wallet,t,channel,quantity});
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
      unlock();
      throw error;
    }
  },'primary wide');
  const selection=quantityControl(modal,sku,pricing,quote=>{
    amountLabel=raw(quote.totalPayNano)+' GRAM';
    showConnection();
  },savedSku===sku.skuId ? (readAttempt()?.quantity??1) : initial);
  button.dataset.direct='1';
  button.addEventListener('bridgechange',showConnection);
  showConnection();
  status.before(button);
  if (currentWallet() && savedSku) hold();
  return selection;
}
// Theme changes rebuild the header without remounting the current page.
document.querySelector('#header').addEventListener('click',event=>{
  if (!event.target.closest('[data-wallet]')) return;
  if (me) walletMenu();
  else void run(signIn);
});
// No SDK, attribution or bonus reconciliation when trying a draft. Keep
// the verified key transient. Reject late responses across sign-in changes.
const planOwner = () => !leaving && !suspended && !document.hidden ? me?.walletKey ?? null : null;
async function checkPlanOwner() {
  const owner=me, wallet=planOwner();
  requireThat(wallet,'AUTH_REQUIRED');
  await client.check(wallet);
  requireThat(me===owner && wallet===planOwner(),'SESSION_CHANGED');
  return wallet;
}
async function readPlanCards() {
  const owner=me, wallet=await checkPlanOwner();
  requireThat(me===owner && wallet===planOwner(),'SESSION_CHANGED');
  const result=await client.get('/api/cards/preview');
  requireThat(me===owner && wallet===planOwner() && Array.isArray(result?.cards) &&
    result.cards.every(card=>card?.ownerWalletKey===wallet),'SESSION_CHANGED');
  return result;
}
export const experience = {
  plans,owner:planOwner,checkPlanOwner,readCards:readPlanCards,
  suspended:()=>document.hidden || leaving || (!!me && suspended),
  captureDraft,updateOffers,
  // Build the final sheet once. Read-only and retired offers keep the public layout.
  detail(sku,config) {
    if (__A9_DIRECT_CHECKOUT_V1__ && available(sku,config))
      return directDetail(sku,config,checkoutPricing(config,sku),t);
  },
  // Keep Telegram's original launch fragment in memory for wallet login.
  launchHash: target?.skuId ? '#/market' : mini && target?.chestId ? '#/rewards' : mini ? botDestination(readTelegramStartParam(undefined,initData)) : null,
  teamRewards,teamReturn,supplyPanel,guide,guidePool,
  account:()=>walletButton(t,me && !leaving && shortWallet(me.walletKey),signingIn),
  vault:()=>privateView(t,false,!!me),team:()=>privateView(t,true,!!me),mount,chest:showChest,
  dashboard:(options,details)=>dashboard(options,!!me,details),pricePanel,questFrame,marketTools,catalogSummary,priceStatus,about,
};
