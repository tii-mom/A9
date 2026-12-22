import {receiptTracker,showFusion,showReceipt,nextFusion,shareableSku} from './milestones.js';
import {buySummary} from '../js/live-market.js';
import {openPoster} from './poster.js';
import {supplyPanel} from './supply.js';
import {privateClient, reviewAndSend, requireThat, mainnetKey, friendlyWallet, shortWallet} from './client.js';
import {reviewOrder, ordersPath, orderState, deliveryStep, checkoutAvailable, checkoutPricing} from './checkout.js';
import {renderCards} from './cards.js';
import {renderRound} from './round.js';
import {failureNotice} from './notices.js';
import {manualSafariReturn} from './return-policy.js';
import {readTelegramInitData, readLaunchReferral, buildInviteLinks, readChestLaunch, chestLink} from './launch.js';
import {raw,a9Display,a9Line} from '../js/money.js';
import {icon} from '../js/primitives.js';
import {dashboard, priceStatus, guide} from './dashboard.js';
import {practice} from './practice.js';
import {about, reference} from './verification.js';
import {privateView, marketTools, mountCatalog, catalogSummary, walletArt, inventoryTiles, rewardDial, rewardProgress, face, newbieOffer, referralDrops} from './panels.js';

const surface = __A9_SURFACE__;
const mini = surface === 'mini';
const channel = mini ? 'mini' : 'web';
// D-09: initData from hash -> query -> Telegram-injected window.Telegram.WebApp
// (no external SDK, no CSP change, never logged or persisted; re-read on sign-in).
let initData = mini ? readTelegramInitData() : '';
// D-14: invite attribution captured once from the launch URL. Kept in memory
// only, submitted after the wallet signs in (or as referrerId on an order).
let pendingReferral = readLaunchReferral(undefined, mini ? initData : '');
let target = readChestLaunch(undefined, mini ? initData : '');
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
  const next = readChestLaunch({hash:location.hash});
  if (!next) return;
  target = next;
  pendingChest = next.chestId;
  pendingSku = next.skuId;
  if (!me && !pendingReferral) pendingReferral = readLaunchReferral({hash:location.hash});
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
let orderVersion = 0, orderTimer, submittedId, masked = false;
const client = privateClient({surface, origin:location.origin, expired:reset, telegramInitData:()=>initData});
const canPay = config => (mini || window.top === window) && checkoutAvailable(config, channel);
const el = (tag,name,text) => {
  const item = document.createElement(tag);
  item.className = name;
  if (text != null) item.textContent = text;
  return item;
};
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
const row = (host,name,text,exact) => {
  const r = el('div','bill-row');
  r.append(el('span','',name),el('strong','',text ?? '—'));
  if (exact) r.lastElementChild.title=exact;
  host.append(r);
};
const message = el('div','tx-status');
message.setAttribute('role','status');
document.body.append(message);
let noticeTimer;
function say(text='') {
  clearTimeout(noticeTimer);
  message.classList.toggle('safari-return',safari && text === safariHint());
  message.textContent = text;
  if (safari && text === safariHint()) message.append(urlButton());
  if (text) noticeTimer = setTimeout(()=>say(),text.includes(returnNote()) ? 16000 : 8000);
}
function failure(e) {
  const shared = failureNotice(e, t);
  if (shared) return shared;
  return t('操作未完成，请稍后重试。','Could not finish. Try again shortly.');
}
async function run(fn) {
  if (busy) return;
  busy = true;
  say();
  try { const result = await fn(); say(typeof result === 'string' ? result : ''); }
  catch(e) { say(failure(e)); }
  finally { busy = false; }
}
function reset() {
  forgetSelection();
  celebrations.length=0;
  for (const popup of document.querySelectorAll('dialog.moment[open]')) popup.close();
  stopOrders();
  resumeVersion++;
  checkingSession = false;
  suspended = document.hidden;
  submittedId = null;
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
    area.select();
    try { return document.execCommand?.('copy') === true; }
    finally { area.remove(); }
  } catch { return false; }
}
document.addEventListener('click',async event=>{
  const button = event.target.closest('button[data-copy-ref]');
  if (!button || button.disabled) return;
  const original = button.innerHTML;
  button.disabled = true;
  const ok = await copyText(button.dataset.copyRef);
  button.innerHTML = ok ? icon('check',17) : icon('help',17);
  button.setAttribute('aria-label',ok ? t('已复制','Copied') : t('复制失败','Copy failed'));
  setTimeout(()=>{
    button.disabled = false;
    button.innerHTML = original;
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
  const button = btn(title,async ()=>{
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
  },'share-action');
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
  const valid=()=>me?.walletKey===wallet && code===String(me.referralCode||'').toUpperCase() &&
    !suspended && !document.hidden && button.isConnected && !busy &&
    (!document.querySelector('dialog[open]') || button.closest('dialog[open]'));
  const button=el('button','btn make-poster',label);
  button.type='button';
  button.insertAdjacentHTML('afterbegin',icon('download',16));
  button.onclick=async ()=>{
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

const observeOrders=receiptTracker();
const celebrations=[];
const upgraded=new Set();
function showNext() {
  if (!me || suspended || document.hidden || document.querySelector('dialog[open]')) return;
  const item=celebrations.shift();
  if (!item || item.wallet!==me.walletKey) return;
  const {wallet,output,receipt,config}=item;
  if (output) {
    const recipe=config.questCards.fusionRecipes?.[output.tier];
    const left=recipe ? client.get('/api/cards/mine').then(result=>nextFusion(result.cards,output,wallet,recipe)).catch(()=>null)
      : Promise.resolve(null);
    showFusion(t,output,left);
    return;
  }
  const sku=config?.chestMall?.skus?.find(x=>x.skuId===receipt.skuId);
  if (!sku) return;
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
  const resume = returnSku;
  const id = resume?.id || pendingSku;
  if (!id) return;
  const sku = data.skus.find(s=>s.skuId===id);
  forgetSelection();
  if (!sku || document.querySelector('dialog[open]')) return;
  if (resume && (!me || Date.now()>=resume.until || !available(sku,data.config))) return;
  openChest(id);
}

function invitePanel(host, query, write) {
  const section = box(t('邀请好友','Invite friends'),host);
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
      btn(t('分享邀请','Share invite'),()=>shareInvite(links.link))
    );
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
if (official) {
  const warm = ()=>{
    if (!document.hidden) void preload().catch(()=>{ /* A click retries the module load. */ });
  };
  if (window.requestIdleCallback) window.requestIdleCallback(warm,{timeout:1800});
  else setTimeout(warm,250);
}
async function provider() {
  if (sdk) return sdk;
  const {walletProvider} = await preload();
  return sdk ??= walletProvider(account=>{
    if (!me || reconnecting || leaving) return;
    if (account?.chain === '-239' && account.address === me.walletKey) return;
    // A lost bridge must not silently change the server identity.
    if (!mini && !account) return;
    // On an unexpected identity change, revoke the previous session too.
    void logout().then(error=>say(error || t('钱包已切换，请重新登录。','Wallet changed. Sign in again.')),
      ()=>say(t('请检查钱包是否已断开。','Check that the wallet is disconnected.')));
  });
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
  try { return await login(skuId); }
  finally { signingIn = false; }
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
  signedOut = false;
  suspended = document.hidden;
  me = user;
  if (skuId && here===visit && Date.now()<until) returnSku={id:skuId,until};
  render();
  // Referral attribution never delays or blocks sign-in: submit once in the
  // background and repaint when the status is known.
  if (pendingReferral) void attributePendingReferral().then(()=>{
    if (me === user) render?.(true);
  });
}
async function logout() {
  if (leaving) return;
  leaving = signedOut = true;
  // Hide the outgoing account immediately. A failed revoke must stop switching.
  suspend();
  dialog?.close();
  document.querySelector('#modal')?.close();
  render?.();
  try {
    const [server,bridge] = await Promise.allSettled([client.logout(),sdk?.disconnect()]);
    if (server.status==='rejected' || bridge.status==='rejected') {
      return t('未能确认退出，请联网后重试。','Could not confirm sign-out. Reconnect and try again.');
    }
  } finally {
    reset();
    leaving = false;
  }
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
  const head = el('div','between');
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
  menu.onclose = ()=>menu.remove();
  menu.onclick = event=>{ if (event.target === menu) menu.close(); };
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
function present({title,rows,prepare,after,existing=false,config,purchase}) {
  const wallet = me?.walletKey;
  verifySession(wallet);
  requireThat((existing || canPay(config)) && !dialog?.open,'CHECKOUT_CHANNEL_CLOSED');
  const review = dialog = el('dialog','tx-dialog');
  review.setAttribute('aria-label',title);
  const body = el('div','sheet tx-block');
  body.append(el('h2','',title));
  if (purchase) {
    review.classList.add('buy-review');
    const {sku,total,received}=purchase;
    body.insertAdjacentHTML('beforeend',buySummary(sku,t,config,total,received));
    body.firstElementChild.tabIndex=-1;
  }
  const walletRow = (label,value)=>body.insertAdjacentHTML('beforeend',reference(t,label,'address',value));
  walletRow(t('付款钱包','Your wallet'),wallet);
  for (const [label,value,exact,kind] of rows) {
    if (kind === 'wallet') walletRow(label,value);
    else row(body,label,value,exact);
  }
  body.append(el('p','return-note',returnNote()));
  if (safari) body.append(urlButton());
  const close = btn(t('返回','Back'),()=>review.close());
  const submit = btn(t('复核并打开钱包','Verify and open wallet'),async ()=>{
    submit.disabled = true;
    review.close();
    await ensureSigner(wallet);
    await client.check(wallet);
    verifySession(wallet);
    requireThat(sdk.current()?.address === wallet,'SESSION_CHANGED');
    const intent = await prepare();
    let attempted = false, state;
    try {
      await reviewAndSend({client,wallet,current:sdk.current,intent,send:tx=>{
        attempted = true;
        say(returnNote());
        return sdk.send(tx);
      }});
      say(t('已提交，正在更新记录…','Submitted. Updating records…'));
      verifySession(wallet);
      if (intent.action === 'presale') submittedId = intent.refId;
      state = await after?.();
    } catch (error) {
      if (!attempted) throw error;
      return t('暂时无法确认交易结果。','Transaction status is unknown. ')+
        (intent.action === 'presale' ? paymentNote() : t('请先查看原记录，勿重复签名。','Check your records before signing again.'));
    }
    if (intent.action === 'presale' && !suspended && !document.hidden && me?.walletKey === wallet) {
      if (document.querySelector('#chest-orders')) render();
      else watchOrders(wallet);
    }
    return t('钱包已提交。','Submitted to your wallet. ')+(state || t('请查看链上回执。','Check chain receipts.'))+
      (intent.action === 'presale' ? ' '+paymentNote() : '');
  },'primary wide');
  body.append(submit,close);
  review.append(body);
  review.onclose = ()=>review.remove();
  document.body.append(review);
  review.showModal();
  if (purchase) {
    review.scrollTop=0;
    body.firstElementChild.focus({preventScroll:true});
  } else close.focus();
}
let offers, repaintShares, refreshWelcome;
function updateOffers(data) {
  offers=data;
  refreshWelcome?.(data?.config);
  repaintShares?.();
}
function stopOrders() {
  repaintShares=null;
  clearTimeout(orderTimer);
  orderVersion++;
}
async function readBalance(wallet) {
  const u = await client.get('/api/user/'+encodeURIComponent(wallet)+'?view=balance');
  requireThat(u.privateDataVisible && mainnetKey(u.walletAddress)===wallet && u.balanceAvailable === true);
  return u;
}
// One read-only observer. Old responses cannot revive a timer after a route,
// visibility or account change. Never resend an intent or a payment here.
function watchOrders(wallet,host,refreshHoldings) {
  stopOrders();
  const version = orderVersion;
  const active = () => version === orderVersion && !document.hidden && !suspended &&
    me?.walletKey === wallet && (!host || host.isConnected);
  const status = el('p','loading-sheen',t('正在读取…','Loading…'));
  host?.append(status);
  let watching = false;
  async function update() {
    if (!active()) return;
    try {
      verifySession(wallet);
      if (watching) await client.check(wallet);
      if (!active()) return;
      const list = await client.get(ordersPath(wallet));
      if (!active()) return;
      requireThat(Array.isArray(list) && list.every(o=>mainnetKey(o.walletAddress)===wallet));
      for (const receipt of observeOrders(wallet,list)) celebrations.push({wallet,receipt,config:settings});
      if (celebrations.length) queueMicrotask(showNext);
      const submitted = submittedId && list.find(o=>o.orderId === submittedId);
      const pending = list.some(o=>[1,2].includes(deliveryStep(o))) ||
        (submitted && submitted.status === 'PENDING_PAYMENT' && submitted.expiresAt*1000>Date.now());
      if (submitted && !pending) submittedId = null;
      if (host) {
        const contents = document.createDocumentFragment();
        if (!list.length) contents.append(el('p','',t('暂无订单','No orders yet')));
        const actions=list.map(o=>orderActions(contents,o,wallet)).filter(Boolean);
        host.replaceChildren(host.querySelector('h2'),contents);
        repaintShares=()=>{ if (active()) for (const paint of actions) paint(); };
        repaintShares();
        if (watching && !pending) refreshHoldings();
      } else if (watching && !pending) {
        if (active() && !busy) say(t('订单状态已更新，请到金库核对。','Order updated. Check your Vault.'));
      }
      if (!pending) return;
      watching = true;
    } catch (error) {
      if (!active()) return;
      status.classList.remove('loading-sheen');
      status.textContent = t('订单暂时无法加载，请稍后查看。','Orders are unavailable. Check again shortly.')+(submittedId ? ' '+paymentNote() : '');
      if (host) host.append(status);
      else if (!busy) say(status.textContent);
      if (!watching || !['TIMEOUT','API_UNAVAILABLE'].includes(error?.code)) return;
    }
    if (active()) orderTimer = setTimeout(update,9000);
  }
  void update();
}
function suspend() {
  if (!me && checkingSession) client.clear();
  suspended = true;
  checkingSession = false;
  resumeVersion++;
  stopOrders();
}
async function resume() {
  if (checkingSession || document.hidden || signingIn || leaving || !official) return;
  if (signedOut) { suspended = false; return; }
  const wallet = me?.walletKey;
  if (!wallet && mini) { suspended = false; return; }
  const version = ++resumeVersion;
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
    render(true);
    showNext();
    if (wallet && !document.querySelector('#chest-orders')) {
      watchOrders(wallet);
      // No balance is retained off the Vault page.
      void readBalance(wallet).catch(()=>{ /* Vault always makes its own fresh read. */ });
    }
  } catch (error) {
    if (version !== resumeVersion) return;
    if (!wallet) { suspended = false; return; }
    if (error?.code === 'SESSION_CHANGED') reset();
    else suspended = true;
    if (!busy) say(failure(error));
  } finally {
    if (version === resumeVersion) {
      checkingSession = false;
      if (suspended && !document.hidden) render();
    }
  }
}
document.addEventListener('visibilitychange',()=>document.hidden ? suspend() : resume());
window.addEventListener('pagehide',suspend);
window.addEventListener('online',()=>{ if (suspended || !me) void resume(); });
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

function orderActions(host,o,wallet) {
  const item = el('article','tx-item');
  const heading = el('h3','order-status',orderState(o,t));
  item.append(heading);
  const step = deliveryStep(o);
  if (step) {
    const bar = el('ol','delivery-steps');
    bar.setAttribute('aria-label',t('发货进度','Delivery progress'));
    [t('已收款','Paid'),t('发货中','Dispatch'),t('已入库发卡','Cards issued')].forEach((label,i)=>{
      const stage = el('li',i<step?'reached':'',label);
      if (step===i+1) stage.setAttribute('aria-current','step');
      bar.append(stage);
    });
    item.append(bar);
  }
  const ref = (label,kind,id) => item.insertAdjacentHTML('beforeend',reference(t,label,kind,id));
  ref(t('订单号','Order ID'),'order',o.orderId);
  // 收款地址以订单报价快照 payTo 为准（新订单=teamWallet，旧单可能=presaleHotWallet）。
  if (o.payTo) ref(t('收款地址','Recipient'),'address',o.payTo);
  row(item,t('应付','Amount due'),raw(o.payTonNano)+' GRAM');
  row(item,t('预期实收','Expected'),...a9Line(o.totalA9Raw));
  if (o.inboundTxHash) ref(t('付款回执','Payment receipt'),'tx',o.inboundTxHash);
  if (o.payoutTxHash) ref(t('发货回执','Payout receipt'),'tx',o.payoutTxHash);
  if (o.refundTonNano !== '0') row(item,t('退回金额','Refund amount'),raw(o.refundTonNano)+' GRAM');
  if (o.status === 'PENDING_PAYMENT' && !o.inboundTxHash) {
    item.append(btn(t('确认未付款并撤单','I have not paid · Cancel'),async ()=>{
      await client.check(wallet);
      await client.post('/api/presale/orders/'+encodeURIComponent(o.orderId)+'/cancel',{walletAddress:wallet});
      render();
    }));
  }
  host.append(item);
  if (step!==3) return;
  const slot=el('div','order-share');
  const tier=el('small','order-tier');
  item.querySelector('.delivery-steps').after(slot);
  return ()=>{
    tier.remove();
    slot.replaceChildren();
    const sku=shareableSku(o,wallet,offers);
    if (!sku) return;
    const name=t(sku.zh,sku.en);
    tier.textContent=name;
    heading.append(tier);
    const link=chestLink({surface,code:me?.referralCode,skuId:sku.skuId});
    const poster=link && posterButton(sku,t('生成海报','Make poster'));
    if (!poster) {
      const help=el('a','inline',t('邀请码待核实，去战队查看','Check your invite code in Squad'));
      help.href='#/team';
      slot.append(help);
      return;
    }
    const share=shareButton({skuId:sku.skuId},t('分享同款','Share chest'),t('一起看看 A9 的','Explore A9 · ')+name);
    for (const button of [share,poster]) button.setAttribute('aria-label',button.textContent+' · '+name);
    slot.append(share,poster);
  };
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
  catch { status.classList.remove('loading-sheen'); status.textContent=t('暂时无法加载，请稍后重试。','Could not load. Try again shortly.'); }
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

function welcome(slot,wallet,config) {
  let mine, freeChests;
  const current = ()=>slot?.isConnected && me?.walletKey === wallet && !suspended;
  async function claim(path,body) {
    try {
      await verifiedPost(wallet,path,body);
      if (current()) render();
      return t('已受理，请在金库核对领取结果。','Request accepted. Check your vault.');
    } catch (error) {
      if (current()) render();
      if (error.code==='PROMO_CARD_QUOTA_EXHAUSTED' && path.startsWith('/api/chests/'))
        return t('新手箱发卡额度已用完。','Starter chest quota exhausted.');
      throw error;
    }
  }
  function paint() {
    if (!current()) return;
    slot.replaceChildren();
    const count = newbieOffer(mine,config);
    if (count) {
      slot.append(giftBanner(t('新人礼：免费领 '+count+' 张 T1 冲关卡','Welcome gift · '+count+' free T1 cards'),
        t('每个账户限领一次','One claim per account'),t('免费领取','Claim free'),
        ()=>claim('/api/cards/claim-newbie',{}),'newbie'));
    } else if (mine && Array.isArray(freeChests) && config?.chestMall?.enabled && !freeChests.length) {
      slot.append(giftBanner(t('免费新手箱','Free starter chest'),
        t('限量，领完即止','While supplies last'),t('领取新手箱','Claim chest'),
        ()=>claim('/api/chests/starter',{}),'starter'));
    }
  }
  return {
    mine(value){mine=value;paint();},
    chests(value){freeChests=value;paint();},
    config(value){config=value;paint();},
  };
}

function freeChestStatus(status) {
  switch (status) {
    case 'ACTIVE': return t('进行中','In progress');
    case 'LOCKED': return t('待解锁','Locked');
    case 'READY': return t('可开启','Ready to open');
    case 'OPENED': return t('已开启','Opened');
    case 'EXPIRED': return t('已过期','Expired');
    default: return t('状态待核实','Status unavailable');
  }
}

function assistMessage(code) {
  switch (code) {
    case 'SELF_ASSIST_FORBIDDEN': return t('不能给自己的宝箱助力。','You cannot assist your own chest.');
    case 'ALREADY_ASSISTED': case 'OWNER_PAIR_LIMIT': return t('已为这位好友助力过，无需重复操作。','You have already helped this friend.');
    case 'WALLET_NOT_ACTIVE': return t('请先激活 TON 主网钱包，再回来助力。','Activate your TON mainnet wallet before helping.');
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
    return assistMessage(error.code);
  }
}

function personal(host,wallet,query,team,config) {
  const write = async (path,body,after) => {
    await verifiedPost(wallet,path,body);
    after?.();
    render();
    return t('已提交，请查看最新记录。','Submitted. Check your latest records.');
  };
  const header = box(t('账户信息','Account details'),host);
  header.classList.add('member-id');
  header.insertAdjacentHTML('beforeend',reference(t,t('主网钱包','Mainnet wallet'),'address',wallet));
  row(header,t('邀请码','Invite code'),me.referralCode);
  const actions = el('div','tx-actions');
  actions.append(btn(t('刷新记录','Refresh records'),()=>render()),btn(t('断开连接','Disconnect'),logout,'disconnect'));
  header.append(actions);
  const invite = invitePanel(host, query, write);
  if (team) {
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
  const balance = box(t('钱包余额','Wallet balance'),host);
  balance.classList.add('funds','member-wallet');
  balance.insertAdjacentHTML('afterbegin',walletArt(false));
  const address = el('div','wallet-line between');
  const copy = el('button','address',shortWallet(wallet));
  copy.dataset.copyRef = friendlyWallet(wallet);
  copy.title = t('复制钱包地址','Copy wallet address');
  copy.setAttribute('aria-label',copy.title);
  copy.insertAdjacentHTML('beforeend',icon('copy',15));
  address.append(el('span','',t('主网钱包','Mainnet wallet')),copy);
  balance.append(address);
  const locked = box(t('锁仓与领取','Stakes and claims'),host);
  locked.classList.add('member-locked','claim');
  const overview = el('div','stake-summary');
  const quest = el('a','inline',t('查看锁仓票据','View tickets'));
  quest.href = '#/round';
  quest.insertAdjacentHTML('beforeend',icon('upRight',17));
  locked.append(overview,quest);
  const assets = box(t('我的冲关卡','My cards'),host);
  assets.classList.add('member-assets');
  const fusion = el('a','btn',t('合成','Fusion'));
  fusion.href = '#/market?tab=fusion';
  fusion.insertAdjacentHTML('afterbegin',icon('layers',18));
  assets.querySelector('h2').append(fusion);
  header.before(balance,locked,assets);
  const slot = el('div','welcome-slot');
  const gifts = welcome(slot,wallet,config);
  // The cookie may return before the public catalog. Refresh only the banner.
  refreshWelcome = gifts.config;
  host.prepend(slot);
  const id = pendingChest;
  const help = id && target?.ref !== me.referralCode?.toUpperCase() ?
    giftBanner(t('点一下帮好友助力','Help a friend'),
      t('仅限已激活钱包，无需转账','Active wallet required · No transfer'),t('立即助力','Help now'),()=>assist(wallet,id),'assist') : null;
  if (help) host.prepend(help);
  let holdingsVersion = 0;
  const loadBalance = version => fill(balance, async ()=>{
    const u = await readBalance(wallet);
    if (version !== holdingsVersion || !balance.isConnected) return;
    balance.querySelector('.member-amount')?.remove();
    balance.querySelector('.privacy')?.remove();
    const amount = el('strong','member-amount');
    const eye = el('button','privacy circle');
    const progress = rewardProgress(u);
    const mask = hidden => {
      masked = hidden;
      eye.setAttribute('aria-label',hidden ? t('显示余额','Show balance') : t('隐藏余额','Hide balance'));
      eye.innerHTML = icon(hidden ? 'concealed' : 'eye',18);
      const {text,exact}=hidden ? {text:'••••••'} : a9Display(u.a9BalanceRaw);
      if (exact) {
        amount.title=exact;
        amount.tabIndex=0;
        amount.setAttribute('aria-label',exact);
      } else {
        for (const attr of ['title','tabindex','aria-label']) amount.removeAttribute(attr);
      }
      amount.textContent = text;
      amount.append(el('small','',' A9'));
      amount.classList.toggle('long',text.length>10);
      const values = el('div','stake-values');
      const total = n => !u.ticketsAvailable || n==null ? ['—'] : hidden ? ['•••••• A9'] : a9Line(n);
      row(values,t('可领取','Claimable'),...total(u.claimableRaw));
      row(values,t('锁仓','Staked'),...total(u.lockedRaw));
      overview.replaceChildren(values);
      overview.insertAdjacentHTML('beforeend',rewardDial(t,hidden ? null : progress));
      eye.onclick = ()=>mask(!hidden);
    };
    mask(masked);
    balance.querySelector('h2').append(eye);
    address.before(amount);
  });
  locked.append(el('p','',t('通关后本金和 20% 奖金可领，其余 80% 奖金在 14 天内逐秒解锁。','Claim principal and 20% of your reward on a pass. The other 80% unlocks every second over 14 days.')));
  const loadCards = version => fill(assets,async ()=>{
    const mine = await client.get('/api/cards/mine');
    if (version !== holdingsVersion || !assets.isConnected) return;
    requireThat(Array.isArray(mine.cards));
    gifts.mine(mine);
    assets.replaceChildren(assets.querySelector('h2'));
    const inventory = el('div','member-tiers');
    inventory.innerHTML = inventoryTiles(t,mine.summaryByTier);
    inventory.onclick = e=>{
      const tile = e.target.closest('.member-tier');
      if (tile) tile.setAttribute('aria-expanded',String(tile.getAttribute('aria-expanded')!=='true'));
    };
    assets.append(inventory);
    if (mine.newbieClaimed === true) {
      assets.append(el('p','muted',t('已领取新人冲关卡。','Starter cards claimed.')));
    } else if (mine.newbieQuota?.claimable === false) {
      assets.append(el('p','muted',t('新人冲关卡已领完。','Starter cards are all claimed.')));
    }
  });
  const refreshHoldings = () => {
    holdingsVersion++;
    loadBalance(holdingsVersion);
    loadCards(holdingsVersion);
  };
  refreshHoldings();
  const orders = box(t('宝箱订单','Chest orders'),host);
  orders.id = 'chest-orders';
  if (query.view === 'orders') {
    host.prepend(orders);
    orders.tabIndex = -1;
    requestAnimationFrame(()=>{ if (orders.isConnected) orders.focus(); });
  }
  watchOrders(wallet,orders,refreshHoldings);
  const free = box(t('免费宝箱与助力','Free chests and assists'),host);
  fill(free,async ()=>{
    const {freeChests} = await client.get('/api/chests/me');
    if (!free.isConnected || me?.walletKey!==wallet) return;
    requireThat(Array.isArray(freeChests));
    gifts.chests(freeChests);
    if (help && freeChests.some(c=>c.chestId===id)) help.remove();
    if (!freeChests.length) {
      const starter = btn(t('领取新手箱','Get starter chests'),()=>write('/api/chests/starter',{}));
      starter.classList.add('starter-inline');
      free.append(starter);
    }
    for (const c of freeChests) {
      const line = el('div','tx-item');
      row(line,t(c.labelZh,c.labelEn),freeChestStatus(c.status)+' · '+c.currentAssists+'/'+c.requiredAssists);
      if (c.status === 'READY') line.append(btn(t('开箱','Open'),()=>write('/api/chests/'+encodeURIComponent(c.chestId)+'/open',{walletAddress:wallet})));
      if (c.status === 'ACTIVE') {
        row(line,t('助力码','Assist ID'),c.chestId);
        line.append(shareButton({chestId:c.chestId},t('一键分享助力','Share for help'),
          t('请帮我的 A9 免费宝箱助力，无需转账。','Help unlock my free A9 chest. No transfer required.')));
      }
      free.append(line);
    }
  });
  form(free,t('帮好友助力','Assist a friend'),[['id',t('助力码','Assist ID'),'']],({id})=>assist(wallet,id.trim()));
  const prefs = box(t('结算通知','Settlement alerts'),host);
  const needsTelegram = mini && (!initData || me?.telegramBound === false);
  if (initData) prefs.append(btn(t('绑定 Telegram','Link Telegram'),()=>write('/api/me/telegram',{initData})));
  if (needsTelegram) prefs.append(el('p','',t('请在 Telegram 内重新打开 A9 以开启通知与支付，或改用网页版 a9.lat。',
    'Reopen A9 in Telegram to enable alerts and payments, or use a9.lat in your browser.')));
  fill(prefs,async ()=>{
    const p = await client.get('/api/me/notifications');
    if (p.tgUserId) prefs.append(btn(p.settlementPush ? t('关闭提醒','Mute alerts') : t('开启提醒','Enable alerts'),
      ()=>write('/api/me/notifications',{settlementPush:!p.settlementPush})));
    else if (!needsTelegram) prefs.append(el('p','',mini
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
      if (draft.selection && document.activeElement === document.body) {
        field.focus({preventScroll:true});
        field.setSelectionRange(...draft.selection);
        field.scrollIntoView({block:'center',behavior:'instant'});
      }
    }
  };
}
function mount({app,match,data,render:paint,restore,openChest}) {
  render = paint;
  refreshWelcome = null;
  if (data?.config) settings = data.config;
  for (const connect of app.querySelectorAll('[data-connect]')) connect.onclick = ()=>run(signIn);
  const wallet = suspended || document.hidden ? null : me?.walletKey;
  const {route:r,query} = match;
  const outlet = app.querySelector('.tx-list');
  if (outlet) {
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
  const host = el('div','tx-list');
  const market = r.tab === 'market';
  if (market) {
    mountCatalog(app,t,data.skus);
    catalogInvites(app,data,openChest);
    if (data.config.network==='mainnet') supplyPanel(app.querySelector('.m-live:has(.m-grid)'),t);
  }
  if (!market && !wallet) return;
  const tab = r.path === '/market/history' ? 'trade' : query.tab === 'fuse' ? 'fusion' : query.tab;
  if (market && !['fusion','trade'].includes(tab)) return;
  app.querySelector('.start-guide, .links').before(host);
  if (!market) host.tabIndex = -1;
  if (!wallet) {
    box(t('登录后查看个人记录','Sign in to see your records'),host).append(btn(t('连接钱包','Connect wallet'),signIn,'primary'));
    return;
  }
  const presentFor = config => options => present({...options,config});
  const ctx = {host,t,client,config:data.config,rounds:data.rawRounds,tab,wallet,present:presentFor(data.config),
    onFusion(output){
      if (me?.walletKey!==wallet || upgraded.has(output.cardId)) return;
      upgraded.add(output.cardId);
      celebrations.push({wallet,output,config:data.config});
      queueMicrotask(showNext);
    },
    view:r.path === '/market/history' ? 'orders' : query.view || 'buy',canPay:canPay(data.config)};
  if (!market) {
    const slot = app.querySelector('[data-welcome]');
    const gifts = welcome(slot,wallet,data.config);
    ctx.onMine = gifts.mine;
    if (slot && data.config.chestMall?.enabled) {
      client.get('/api/chests/me').then(result=>gifts.chests(result?.freeChests)).catch(()=>{});
    }
  }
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
function chest({sku,modal,data,render}) {
  forgetSelection();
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
    await client.check(wallet);
    requireThat(canPay(config),'QUOTE_CHANGED');
    // D-14: carry the launch invite as the existing `referrerId` field when the
    // post-login attribution has not consumed it yet. The server resolves it
    // (and keeps first-touch attribution); self-referral is never sent.
    const referrerId = pendingReferrer();
    const order = await client.post('/api/presale/intent',{walletAddress:wallet,skuId:sku.skuId,openMode:'INSTANT',
      ...(referrerId ? {referrerId} : {})},crypto.randomUUID());
    const observePending=item=>{
      if (me?.walletKey===wallet && item.skuId===sku.skuId && mainnetKey(item.walletAddress)===wallet)
        observeOrders(wallet,[item]);
    };
    present({...reviewOrder({order,sku,client,config,wallet,t,channel,observePending}),config});
  },'primary wide');
  target.replaceWith(button);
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
  teamRewards,supplyPanel,guide,
  account:()=>'<button data-wallet class="account" aria-haspopup="dialog">'+(me && !leaving ? shortWallet(me.walletKey) : t('连接钱包','Connect wallet'))+
    '<span class="account-icon">'+icon('wallet',18)+'</span></button>',
  vault:()=>privateView(t,false,!!me),team:()=>privateView(t,true,!!me),mount,chest,
  dashboard:(options,details)=>dashboard(options,!!me,details),practice,marketTools,catalogSummary,priceStatus,about,
};
