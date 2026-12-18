import {privateClient, reviewAndSend, requireThat, mainnetKey} from './client.js';
import {reviewOrder, ordersPath, orderState, checkoutAvailable} from './checkout.js';
import {renderCards} from './cards.js';
import {renderRound} from './round.js';
import {raw} from '../js/money.js';

const surface = __A9_SURFACE__;
const mini = surface === 'mini';
const channel = mini ? 'mini' : 'web';
const launch = new URLSearchParams(location.hash.slice(1));
const initData = mini ? launch.get('tgWebAppData') : null;
const t = (zh,en) => document.documentElement.lang === 'en' ? en : zh;
let me, sdk, render, busy = false, dialog;
const client = privateClient({surface, origin:location.origin, expired:reset});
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
  dialog?.close();
  document.querySelector('#modal')?.close();
  render?.();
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
  const user = await client.login(sdk.connect);
  const account = sdk.current();
  requireThat(account?.chain === '-239' && account.address === user.walletKey,'SESSION_CHANGED');
  me = user;
  render();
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
  const write = async (path,body) => {
    verifyConnected(wallet);
    await client.check(wallet);
    await client.post(path,body,crypto.randomUUID());
    render();
    return t('服务已受理，请核对最新记录。','Accepted. Check the latest records.');
  };
  const header = box(team ? t('我的战队','My squad') : t('我的金库','My vault'),host);
  row(header,t('主网钱包','Mainnet wallet'),wallet);
  row(header,t('邀请码','Invite code'),me.referralCode);
  const actions = el('div','tx-actions');
  actions.append(btn(t('刷新记录','Refresh records'),()=>render()),btn(t('断开连接','Disconnect'),logout));
  header.append(actions);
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
    form(group,t('绑定邀请人','Link inviter'),[['ref',t('邀请码','Invite code'),query.ref]],body=>write('/api/referral/attribution',body));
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
  });
  assets.append(btn(t('领取新人 20 张 T1','Claim 20 starter T1 cards'),()=>write('/api/cards/claim-newbie',{})));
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
  fill(prefs,async ()=>{
    const p = await client.get('/api/me/notifications');
    if (p.tgUserId) prefs.append(btn(p.settlementPush ? t('关闭提醒','Mute alerts') : t('开启提醒','Enable alerts'),
      ()=>write('/api/me/notifications',{settlementPush:!p.settlementPush})));
    else prefs.append(el('p','',t('在 Telegram 小程序内绑定通知接收人。','Link your recipient inside the Telegram Mini App.')));
  });
}
function mount({app,match,data,render:paint}) {
  render = paint;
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
  if (!canPay(config) || !config.presaleHotWallet?.open || !config.presaleHotWallet.allowedSkus?.includes(sku.skuId) ||
      sku.chestRewardVersion !== 'fixed-2x-v1') return;
  const wallet = me?.walletKey;
  const button = btn(wallet ? t('创建订单','Create order') : t('连接钱包','Connect wallet'),async ()=>{
    modal.close();
    if (!wallet) return signIn();
    verifyConnected(wallet);
    await client.check(wallet);
    requireThat(canPay(config),'QUOTE_CHANGED');
    const order = await client.post('/api/presale/intent',{walletAddress:wallet,skuId:sku.skuId,openMode:'INSTANT'},crypto.randomUUID());
    present({...reviewOrder({order,sku,client,config,wallet,t,channel}),config});
  },'primary wide');
  target.replaceWith(button);
}
const privateView = ()=>'<div class="tx-list tx-private"></div>';
export const experience = {
  account:()=>'<button data-wallet class="account">'+(me ? me.walletKey.slice(0,5)+'…'+me.walletKey.slice(-4) : t('连接钱包','Connect'))+'</button>',
  vault:privateView,team:privateView,mount,chest,
};
