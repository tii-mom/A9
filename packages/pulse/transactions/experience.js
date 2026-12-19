import {privateClient, reviewAndSend, requireThat, mainnetKey} from './client.js';
import {reviewOrder, ordersPath, orderState, checkoutAvailable} from './checkout.js';
import {renderCards} from './cards.js';
import {renderRound} from './round.js';
import {failureNotice} from './notices.js';
import {readTelegramInitData, readLaunchReferral, buildInviteLinks} from './launch.js';
import {raw} from '../js/money.js';

const surface = __A9_SURFACE__;
const mini = surface === 'mini';
const channel = mini ? 'mini' : 'web';
// D-09: initData from hash -> query -> Telegram-injected window.Telegram.WebApp
// (no external SDK, no CSP change, never logged or persisted; re-read on sign-in).
let initData = mini ? readTelegramInitData() : '';
// D-14: invite attribution captured once from the launch URL. Kept in memory
// only, submitted after the wallet signs in (or as referrerId on an order).
let pendingReferral = readLaunchReferral(undefined, mini ? initData : '');
let referralAttemptedWallet = null, referralStatus = '', attributionBusy = false;
let settings = null;
const t = (zh,en) => document.documentElement.lang === 'en' ? en : zh;
let me, sdk, render, busy = false, dialog;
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
const row = (host,name,text) => {
  const r = el('div','bill-row');
  r.append(el('span','',name),el('strong','',text ?? '—'));
  host.append(r);
};
const message = el('div','tx-status');
message.setAttribute('role','status');
document.body.append(message);
function say(text='') { message.textContent = text; }
function failure(e) {
  const code = String(e?.code||'');
  const shared = failureNotice(e, t);
  if (shared) return shared;
  const detail = /^[A-Z_0-9]{2,60}$/.test(code) ? ' · '+code : '';
  return t('未能核实，请到金库查单。切勿重复付款。','Unverified. Check Vault orders before trying again. Do not pay twice.')+detail;
}
async function run(fn) {
  if (busy) return;
  busy = true;
  say(t('核对中…','Checking…'));
  try { const result = await fn(); say(typeof result === 'string' ? result : ''); }
  catch(e) { say(failure(e)); }
  finally { busy = false; }
}
function reset() {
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
    case 'bound': return t('邀请人已绑定，首次归因由服务端锁定，不可更改。','Inviter linked. First attribution is fixed by the server.');
    case 'existing': return t('该钱包已有首次归因记录，服务端保留原邀请人。','This wallet already has a first attribution; the server keeps the original inviter.');
    case 'self': return t('不能使用自己的邀请码，未提交归因。','You cannot use your own invite code; nothing was submitted.');
    case 'invalid': return t('邀请码无效或暂不可用，未提交归因；可核对后重新填写。','Invite code invalid or unavailable; nothing was submitted. Check it and try again.');
    case 'notbound': return t('未能绑定邀请人（可能为自邀、环路或已有归因）。','Inviter not linked (self/cycle or an existing attribution).');
    case 'manual': return t('邀请码已提交，首次归因以服务端记录为准。','Invite code submitted. First attribution follows the server record.');
    case 'failed': return t('邀请归因暂未提交成功；下单时会再携带推荐人，或可手动填写邀请码重试。','Invite attribution was not submitted. The order will carry the referrer again, or enter the code manually.');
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
    document.body.append(area);
    area.select();
    const ok = document.execCommand?.('copy') === true;
    area.remove();
    return ok;
  } catch { return false; }
}
async function shareInvite(link) {
  const message = t('我在 A9 发现了宝箱与冲关挑战，一起看看：','Join me on A9:');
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
        : t('分享与复制均不可用，请长按邀请链接手动复制。','Sharing and copying unavailable. Long-press the link to copy it.');
    }
  }
  if (typeof window.open === 'function') {
    const shareUrl = 'https://t.me/share/url?url=' + encodeURIComponent(link) + '&text=' + encodeURIComponent(message);
    try {
      const opened = window.open(shareUrl, '_blank', 'noopener,noreferrer');
      if (opened) return t('已打开 Telegram 分享窗口。','Telegram share window opened.');
    } catch {}
  }
  const copied = await copyText(link);
  return copied
    ? t('已复制邀请链接，可粘贴给好友。','Invite link copied. Paste it to a friend.')
    : t('复制不可用，请长按邀请链接手动复制。','Copying unavailable. Long-press the link to copy it.');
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
    section.append(actions);
  } else {
    section.append(btn(t('复制邀请码','Copy code'),copyCode));
  }
  section.append(el('p','muted',t('好友通过邀请链接进入并登录后自动归因；首次归因不可更改。邀请码不是登录凭据。','Friends are attributed after signing in via the invite link. First attribution is final. An invite code is not a login credential.')));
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
async function signIn() {
  if (!sdk) {
    const {walletProvider} = await import('./wallet.js');
    sdk = walletProvider(account=>{
      if (me && (account?.chain !== '-239' || account.address !== me.walletKey)) {
        client.logout().catch(()=>{});
        reset();
        say(t('钱包已切换，请重新登录。','Wallet changed. Sign in again.'));
      }
    });
  }
  // Keep the initData captured at page load: in-app hash navigation replaces
  // the Telegram launch fragment, so re-reading location.hash at sign-in would
  // lose it. Only fill an initially missing value from still-current sources
  // (e.g. a late-injected window.Telegram.WebApp.initData).
  if (mini && !initData) initData = readTelegramInitData();
  const user = await client.login(sdk.connect);
  const account = sdk.current();
  requireThat(account?.chain === '-239' && account.address === user.walletKey,'SESSION_CHANGED');
  me = user;
  render();
  // Referral attribution never delays or blocks sign-in: submit once in the
  // background and repaint when the status is known.
  const walletKey = user.walletKey;
  void attributePendingReferral().then(()=>{ if (me?.walletKey === walletKey) render?.(); }).catch(()=>{});
}
async function logout() {
  const revoke = client.logout();
  reset();
  const [server,provider] = await Promise.allSettled([revoke,sdk.disconnect()]);
  if ([server,provider].some(r=>r.status === 'rejected')) return t('已清除本地状态，服务端或钱包断开待核实。','Local state cleared. Check wallet and server logout.');
}
function verifyConnected(wallet) {
  const current = sdk?.current();
  requireThat(wallet && me?.walletKey === wallet && current?.chain === '-239' && current.address === wallet,'SESSION_CHANGED');
}
function present({title,rows,prepare,after,existing=false,config}) {
  const wallet = me?.walletKey;
  verifyConnected(wallet);
  requireThat((existing || canPay(config)) && !dialog?.open,'CHECKOUT_CHANNEL_CLOSED');
  const review = dialog = el('dialog','tx-dialog');
  review.setAttribute('aria-label',title);
  const body = el('div','sheet tx-block');
  body.append(el('h2','',title));
  row(body,t('付款钱包','Your wallet'),wallet);
  for (const [name,text] of rows) row(body,name,text);
  const close = btn(t('返回','Back'),()=>review.close());
  const submit = btn(t('复核并打开钱包','Verify and open wallet'),async ()=>{
    submit.disabled = true;
    review.close();
    verifyConnected(wallet);
    await client.check(wallet);
    const intent = await prepare();
    await reviewAndSend({client,wallet,current:sdk.current,send:sdk.send,intent});
    say(t('钱包已提交，正在查单…','Submitted. Checking records…'));
    verifyConnected(wallet);
    const state = await after?.();
    return t('钱包已提交。','Wallet submitted. ')+(state || t('请核对链上回执。','Check chain receipts.'));
  },'primary wide');
  body.append(submit,close);
  review.append(body);
  review.onclose = ()=>review.remove();
  document.body.append(review);
  review.showModal();
  close.focus();
}
function orderActions(host,o,wallet) {
  const item = el('article','tx-item');
  item.append(el('h3','',orderState(o,t)));
  row(item,t('订单','Order'),o.orderId);
  // 收款地址以订单报价快照 payTo 为准（新订单=teamWallet，旧单可能=presaleHotWallet）。
  if (o.status === 'PENDING_PAYMENT' && !o.inboundTxHash && o.payTo) row(item,t('收款地址','Recipient'),o.payTo);
  row(item,t('应付','Amount due'),raw(o.payTonNano)+' GRAM');
  row(item,t('预期实收','Expected'),raw(o.totalA9Raw)+' A9');
  if (o.inboundTxHash) row(item,t('付款回执','Payment receipt'),o.inboundTxHash);
  if (o.payoutTxHash) row(item,t('发货回执','Payout receipt'),o.payoutTxHash);
  if (o.refundTonNano !== '0') row(item,t('退回金额','Refund amount'),raw(o.refundTonNano)+' GRAM');
  if (o.status === 'PENDING_PAYMENT' && !o.inboundTxHash) {
    item.append(btn(t('确认未付款并撤单','I have not paid · Cancel'),async ()=>{
      await client.check(wallet);
      await client.post('/api/presale/orders/'+encodeURIComponent(o.orderId)+'/cancel',{walletAddress:wallet});
      render();
    }));
  }
  host.append(item);
}
function form(host,label,fields,send) {
  const form = el('form','tx-actions');
  for (const [key,title,value] of fields) {
    const input = el('input','');
    input.name=key; input.placeholder=title; input.required=true; input.maxLength=100;
    input.setAttribute('aria-label',title);
    input.value = value || '';
    form.append(input);
  }
  form.append(el('button','btn',label));
  form.onsubmit = e=>{e.preventDefault(); run(()=>send(Object.fromEntries(new FormData(form))));};
  host.append(form);
}
async function fill(host,fn) {
  const status = el('p','',t('正在读取…','Loading…'));
  host.append(status);
  try { await fn(); status.remove(); }
  catch { status.textContent=t('数据待核实。请刷新重试。','Unavailable. Refresh to retry.'); }
}
function personal(host,wallet,query,team) {
  const write = async (path,body,after) => {
    verifyConnected(wallet);
    await client.check(wallet);
    await client.post(path,body,crypto.randomUUID());
    after?.();
    render();
    return t('服务已受理，请核对最新记录。','Accepted. Check the latest records.');
  };
  const header = box(team ? t('我的战队','My squad') : t('我的金库','My vault'),host);
  row(header,t('主网钱包','Mainnet wallet'),wallet);
  row(header,t('邀请码','Invite code'),me.referralCode);
  const actions = el('div','tx-actions');
  actions.append(btn(t('刷新记录','Refresh records'),()=>render()),btn(t('断开连接','Disconnect'),logout));
  header.append(actions);
  invitePanel(host, query, write);
  if (team) {
    const group = box(t('战队与邀请','Squad and invitations'),host);
    fill(group,async ()=>{
      const team = await client.get('/api/team/'+encodeURIComponent(wallet));
      row(group,t('战队','Squad'),team?.name);
      if (team) {
        row(group,'ID',team.teamId);
        row(group,t('成员','Members'),team.memberCount);
        row(group,t('群绑定','Group link'),team.bindStatus);
        if (mainnetKey(team.captainWallet) === wallet)
          group.append(btn(t('核实群管理员','Verify admins'),()=>write('/api/team/verify-tg',{teamId:team.teamId})));
      }
    });
    form(group,t('加入战队','Join squad'),[['teamId',t('战队 ID','Squad ID'),query.teamId]],body=>write('/api/team/join',body));
    form(group,t('队长申请绑定','Request captain verification'),[['name',t('战队名','Squad name')],['tgGroupHandle','@group'],['tgChatId',t('群 ID','Group ID')]],body=>write('/api/team/bind-tg',body));
    return;
  }
  const assets = box(t('余额与卡片','Balance and cards'),host);
  fill(assets, async ()=>{
    const u = await client.get('/api/user/'+encodeURIComponent(wallet));
    requireThat(u.privateDataVisible && mainnetKey(u.walletAddress)===wallet && u.balanceAvailable === true);
    row(assets,t('钱包余额','Wallet balance'),raw(u.a9BalanceRaw)+' A9');
    row(assets,t('锁仓','Locked'),u.ticketsAvailable ? raw(u.lockedRaw)+' A9' : '—');
    row(assets,t('可领取','Claimable'),u.ticketsAvailable ? raw(u.claimableRaw)+' A9' : '—');
  });
  fill(assets,async ()=>{
    const mine = await client.get('/api/cards/mine');
    requireThat(Array.isArray(mine.cards));
    for (const [tier,summary] of Object.entries(mine.summaryByTier)) row(assets,tier,summary.owned);
    // D-12 (d12-newbie contract): reflect starter-card quota when the server
    // sends it; older payloads keep the existing claim button unchanged.
    const quota = mine.newbieQuota;
    if (mine.newbieClaimed === true) {
      assets.append(el('p','muted',t('已领取新人 20 张 T1。','Starter 20 T1 cards claimed.')));
    } else if (quota && quota.claimable === false) {
      assets.append(el('p','muted',t('新人 20 张 T1 已领完（限量 50,000 份 / 1,000,000 张）。','Starter T1 cards are all claimed (limited to 50,000 claims / 1,000,000 cards).')));
    } else {
      assets.append(btn(t('领取新人 20 张 T1','Claim 20 starter T1 cards'),async ()=>{
        try { return await write('/api/cards/claim-newbie',{}); }
        catch (error) {
          // Quota exhausted: refresh cards/quota so the button reflects the
          // server state, then let the shared failure copy explain it.
          render();
          throw error;
        }
      }));
    }
  });
  const orders = box(t('宝箱订单','Chest orders'),host);
  fill(orders,async ()=>{
    const list = await client.get(ordersPath(wallet));
    requireThat(Array.isArray(list) && list.every(o=>mainnetKey(o.walletAddress)===wallet));
    if (!list.length) orders.append(el('p','',t('暂无订单','No orders yet')));
    for (const o of list) orderActions(orders,o,wallet);
  });
  const free = box(t('免费宝箱与助力','Free chests and assists'),host);
  free.append(btn(t('领取新手箱','Get starter chests'),()=>write('/api/chests/starter',{})));
  fill(free,async ()=>{
    const {freeChests} = await client.get('/api/chests/me');
    for (const c of freeChests) {
      const line = el('div','tx-item');
      row(line,t(c.labelZh,c.labelEn),c.status+' · '+c.currentAssists+'/'+c.requiredAssists);
      if (c.status === 'READY') line.append(btn(t('开箱','Open'),()=>write('/api/chests/'+encodeURIComponent(c.chestId)+'/open',{walletAddress:wallet})));
      if (c.status === 'ACTIVE') row(line,t('助力码','Assist ID'),c.chestId);
      free.append(line);
    }
  });
  form(free,t('帮好友助力','Assist a friend'),[['id',t('助力码','Assist ID'),query.chestId]],({id})=>write('/api/chests/'+encodeURIComponent(id)+'/assist',{walletAddress:wallet}));
  const prefs = box(t('结算通知','Settlement alerts'),host);
  if (initData) prefs.append(btn(t('绑定 Telegram','Link Telegram'),()=>write('/api/me/telegram',{initData})));
  else if (mini) prefs.append(el('p','',t('未读取到 Telegram 启动身份：通知绑定与管理员会话暂不可用；ton_proof 钱包登录仍可用。Mini 内新支付需在 Telegram 内重新打开并登录，或改用网页渠道。','No Telegram launch identity was found: alert linking and admin sessions are unavailable; ton_proof wallet sign-in still works. New Mini payments require reopening and signing in inside Telegram, or the web channel.')));
  fill(prefs,async ()=>{
    const p = await client.get('/api/me/notifications');
    if (p.tgUserId) prefs.append(btn(p.settlementPush ? t('关闭提醒','Mute alerts') : t('开启提醒','Enable alerts'),
      ()=>write('/api/me/notifications',{settlementPush:!p.settlementPush})));
    else prefs.append(el('p','',mini
      ? t('尚未绑定通知接收人。','No alert recipient is linked yet.')
      : t('在 Telegram 小程序内绑定通知接收人。','Link your recipient inside the Telegram Mini App.')));
  });
  if (mini && me?.telegramBound === false) prefs.append(el('p','',t('本次登录未携带经服务端验证的 Telegram 身份；Mini 内新支付前请关闭后从 Telegram 重新打开并登录，或改用网页渠道。','This sign-in has no server-verified Telegram identity. Before new Mini payments, reopen from Telegram and sign in again, or use the web channel.')));
}
function mount({app,match,data,render:paint}) {
  render = paint;
  if (data?.config) settings = data.config;
  document.querySelector('[data-wallet]').onclick = ()=>run(me ? logout : signIn);
  const wallet = me?.walletKey;
  const {route:r,query} = match;
  const outlet = app.querySelector('.tx-list');
  if (outlet) {
    if (wallet) personal(outlet,wallet,query,r.tab==='team');
    else box(t('登录后查看个人记录','Sign in to see your records'),outlet).append(btn(t('连接钱包','Connect wallet'),signIn,'primary'));
    return;
  }
  if (!data || !['/market','/market/history','/round'].includes(r.path)) return;
  const host = el('div','tx-list');
  const market = r.tab === 'market';
  const tab = r.path === '/market/history' ? 'trade' : query.tab === 'fuse' ? 'fusion' : query.tab;
  if (market && !['fusion','trade'].includes(tab)) return;
  app.querySelector('.links').before(host);
  if (!wallet) {
    box(t('登录后查看个人记录','Sign in to see your records'),host).append(btn(t('连接钱包','Connect wallet'),signIn,'primary'));
    return;
  }
  const presentFor = config => options => present({...options,config});
  const ctx = {host,t,client,config:data.config,rounds:data.rawRounds,tab,wallet,present:presentFor(data.config),
    view:r.path === '/market/history' ? 'orders' : query.view || 'buy',canPay:canPay(data.config)};
  fill(host,()=>market ? renderCards(ctx) : renderRound(ctx));
}
function chest({sku,modal,data}) {
  const target = modal.querySelector('.m-final');
  const config = data.config;
  if (data?.config) settings = data.config;
  if (!canPay(config) || !config.presaleHotWallet?.open || !config.presaleHotWallet.allowedSkus?.includes(sku.skuId) ||
      sku.chestRewardVersion !== 'fixed-2x-v1') return;
  const wallet = me?.walletKey;
  const button = btn(wallet ? t('创建订单','Create order') : t('连接钱包','Connect wallet'),async ()=>{
    modal.close();
    if (!wallet) return signIn();
    verifyConnected(wallet);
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
  target.replaceWith(button);
}
const privateView = ()=>'<div class="tx-list tx-private"></div>';
export const experience = {
  account:()=>'<button data-wallet class="account">'+(me ? me.walletKey.slice(0,5)+'…'+me.walletKey.slice(-4) : t('连接钱包','Connect'))+'</button>',
  vault:privateView,team:privateView,mount,chest,
};
