// This entry point is only for the isolated testnet account host.
import {accountSection} from './vault-account.js';
import {icon} from './primitives.js';
import {formatTonAddress,parseTonAddress} from '../../../backend/src/ton-address.mjs';

const app = document.querySelector('#app');
// Replaced only by the independent account builder. The public app never imports this entry.
const cOrigin = __A9_C_ACCOUNT_ORIGIN__;
const header = document.querySelector('#header');
const root = document.documentElement;
const t = (zh,en) => root.lang === 'en' ? en : zh;
const onVault = () => !location.hash || ['#/vault','#/rewards','#/'].includes(location.hash.split('?')[0]);
const visible = () => onVault() && !document.hidden;
let model = {phase:'checking'};
let ui, loading, login, revision = 0, expiry, requireLogout = false;
const memory = new Map();
const session = '/api/auth/session';

function render() {
  header.innerHTML = `<div class="top container">
    <a href="#/rewards" class="brand"><img src="mark.svg" alt="A9" width="44" height="44"></a>
    <div class="tools" style="grid-column:3">
      <button class="locale" data-mode="language">${icon('globe',18)} ${t('EN','中文')}</button>
      <button class="circle" data-mode="theme" aria-label="${t('切换主题','Theme')}">${icon(root.dataset.theme === 'dark' ? 'sun':'moon',18)}</button>
      <span class="account">${t('测试网 · 仅登录','Testnet · Sign-in')}</span>
    </div></div>`;
  if (!onVault()) {
    app.innerHTML = `<section class="panel public-info"><h1>${t('金库说明','About the vault')}</h1>
      <p>${t('可领取的 A9 包含可退本金和已解锁、未领取的奖金。通关后先解锁 20% 奖金，其余按该轮合约逐秒解锁。测试网可能采用加速时间。这里只能查看，不能领取。','Claimable A9 includes refundable principal and unlocked, unclaimed rewards. After a pass, 20% of rewards unlock at settlement. The rest unlocks each second on the round’s schedule. Testnet rounds may run faster. Claims are disabled here.')}</p>
      <a class="btn" href="#/rewards">${t('返回金库','Back to vault')}</a></section>`;
    return;
  }
  const scope = cOrigin ? `<p class="panel public-info" role="status">v17.4 C · ${model.chainVerified
    ? t('测试网主控已核对。余额与最近最多 8 轮可领小计仅供查看，不代表全部历史轮次。领取不可用，钱包实收仍待核实。','Testnet controller checked. Balances and the latest-8-round claimable subtotal are view-only and do not cover all historical rounds. Claims are disabled and wallet receipts remain unverified.')
    : t('测试网主控待核验。这里只验证钱包归属，不能付款或领取。','Testnet controller unverified. Verify wallet ownership only. No payments or claims.')}</p>` : '';
  app.innerHTML = `<div class="page-head"><h1>${t('我的金库','My vault')}</h1>
    <a class="btn" href="#/rules">${icon('help',18)}${t('说明','Guide')}</a></div>` +
    scope + accountSection(cOrigin ? { ...model, splitReceipt: true } : model, t) + `<div class="panel public-info">
    <h2>${t('登录前请确认','Before you sign in')}</h2>
    ${cOrigin ? `<p>${t('请用 TON 测试网钱包，只确认本站登录证明。无需转账或支付网络费。独立测试库会记录钱包地址与登录状态。验证归属可能向测试网节点发送公开钱包地址。开启余额查询后，还会向测试网节点发送主控合约地址、主币合约地址和派生代币钱包地址；当主控存在已开轮次时，有条件按轮次向节点查询最近最多 8 轮的派生票据地址。','Use a TON testnet wallet. Approve only this site’s sign-in proof. No payment or fee is needed. The test database records your wallet address and login status. Verification may send your public wallet address to a testnet node. When balance checks are enabled, the service also sends the controller, token master, and derived token wallet addresses, and conditionally queries derived ticket addresses for up to the latest 8 rounds when rounds exist.')}</p>
    <p>${t('可领金额仅反映最近最多 8 轮已核验票据的小计，不等同于全部历史轮次总额；若存在更早轮次、节点查询失败或票据处于待处理状态，相关范围与未知项会明确标出。这里不支持领取，钱包实收另列并保持“待核实”。持卡数含寄售和锁定中的卡，不含已消耗或销毁的卡。请在使用后退出登录。','Claimable A9 reflects only a subtotal of verified tickets within up to the latest 8 rounds, not all historical rounds; older unscanned rounds, node failures, or pending tickets are disclosed rather than assumed complete. Claims are disabled here, and wallet receipt is listed separately as Unverified. Card totals include listed and locked cards and exclude consumed or burned cards. Sign out when done.')}</p>`
      : `<p>${t('请用 TON 测试网钱包，仅确认本站的登录证明。无需转账或支付网络费。独立测试库会记录测试钱包地址与登录状态。查询时会向测试网节点发送公开钱包地址和票据地址。','Use a TON testnet wallet. Approve only this site’s login proof. No payment or network fee is needed. The isolated database records the test address and login status. Checks send public wallet and ticket addresses to a testnet node.')}</p>
    <p>${t('持卡数含寄售和锁定中的卡，已消耗或销毁的卡不计入。票据未核实或领取处理中时，可领取金额显示“待核实”。请在使用后退出登录。','Card totals include listed and locked cards and exclude consumed or burned cards. Claimable A9 stays unverified while ticket data is incomplete or a claim is pending. Sign out when done.')}</p>`}
    ${model.phase === 'connecting' ? `<button class="btn" data-account="cancel">${t('取消连接','Cancel connection')}</button>`:''}
    ${requireLogout ? `<p role="alert">${t('尚未确认退出。请重试退出。','Sign-out is unconfirmed. Retry signing out.')}</p>`:''}
    ${model.error === 'wrong' ? `<p role="alert">${t('请切换到 TON 测试网。','Switch to TON testnet.')}</p>`:''}
    </div>`;
}

function set(phase,extra={}) {
  clearTimeout(expiry);
  model = {phase,...extra};
  render();
  if (phase === 'signed-in') expiry = setTimeout(()=>void check(),60000);
}
async function api(path,body) {
  if (cOrigin && (location.origin !== cOrigin || window.top !== window)) throw Error('Wrong account host');
  const response = await fetch(path,{
    method:body ? 'POST':'GET',body:body && JSON.stringify(body),
    headers:body ? {'Content-Type':'application/json'}:{},credentials:'same-origin',mode:'same-origin',
    cache:'no-store',redirect:'error',signal:AbortSignal.timeout(16000)
  });
  if (cOrigin && response.headers.get('x-a9-mode') !== 'testnet-v174-account') throw Error('Wrong account service');
  const result = await response.json();
  if (!response.ok || result?.ok !== true || !result.data) throw Error('Account unavailable');
  return result.data;
}
const raw = x => typeof x === 'string' && /^(0|[1-9]\d{0,35})$/.test(x) ? BigInt(x) : null;
const same = (a,key) => a.network === '-3' && a.walletKey === key && /^0:[0-9a-f]{64}$/.test(key);
async function check(expected) {
  if (!visible() || login || model.phase === 'signing-out') return;
  if (requireLogout) return signOut();
  const ticket = ++revision;
  set('checking');
  const current = () => revision === ticket && visible();
  try {
    const probe = await api(session);
    if (!current()) return;
    if (!expected && probe.authenticated === false) return set('signed-out');
    const key = probe.walletKey;
    if (probe.transport !== 'cookie' || probe.authenticated !== true || !same(probe,expected || key)) throw Error();
    const me = await api('/api/me');
    if (!current()) return;
    if (!same(me,key)) throw Error();
    const vault = await api('/api/vault').catch(()=>null);
    if (!current()) return;
    const fresh = await api(session);
    if (!current()) return;
    if (fresh.authenticated !== true || fresh.transport !== 'cookie' || !same(fresh,key) || (vault && !same(vault,key))) throw Error();
    const chainVerified = cOrigin && vault?.version === '17.4' && vault.chainVerified === true;
    const source = !cOrigin || chainVerified ? vault : null;
    const balanceRaw = raw(source?.balanceRaw);
    const gramNano = raw(source?.gramNano);
    const cardCount = Number.isSafeInteger(source?.cardCount) && source.cardCount >= 0 ? source.cardCount : null;
    const claimableRaw = cOrigin
      ? (chainVerified && source?.ticketsAvailable === true ? raw(source?.claimableRaw) : null)
      : raw(vault?.claimableRaw);
    const receivedRaw = cOrigin ? raw(source?.receivedRaw) : null;
    const ticketScan = chainVerified && source?.ticketScan && typeof source.ticketScan === 'object' ? source.ticketScan : null;
    // Keep the verified raw key for all comparisons. Only the view gets the testnet wallet spelling.
    const {workchain,hash} = parseTonAddress(key);
    const wallet = formatTonAddress(workchain,hash,{testOnly:true,bounceable:false});
    set('signed-in',{wallet,balanceRaw,gramNano,cardCount,chainVerified,claimableRaw,receivedRaw,ticketScan,
      error:[balanceRaw,gramNano,cardCount, ...(cOrigin ? [claimableRaw] : [])].includes(null) ? 'partial' : null});
  } catch {
    if (current()) set('error');
  }
}

async function signOut() {
  if (model.phase === 'signing-out') return;
  ++revision;
  requireLogout = true;
  set('signing-out');
  try {
    const result = await api('/api/auth/logout',{});
    if (result.revoked !== true || result.transport !== 'cookie' || (await api(session)).authenticated !== false) throw Error();
    requireLogout = false;
    set('signed-out');
  } catch { set('error'); }
}

async function disconnect() {
  try {
    ui?.setConnectRequestParameters(null);
    ui?.closeModal();
    if (ui?.connected || ui?.wallet) await Promise.race([
      ui.disconnect(),new Promise((_,reject)=>setTimeout(reject,5000))
    ]);
  } finally {
    memory.clear();
    try { localStorage.removeItem('ton-connect-ui_last-selected-wallet-info'); } catch {}
  }
}
async function complete(attempt,error,key) {
  if (login !== attempt || attempt.closed) return;
  attempt.closed = true;
  clearTimeout(attempt.timer);
  attempt.payload = '';
  try { await disconnect(); } catch { error = 'disconnect'; }
  login = null;
  if (error && attempt.submitted) return signOut();
  if (error) return set('error',{error});
  if (visible()) return check(key);
  set('checking');
}
async function verify(attempt,wallet) {
  if (attempt.closed || attempt.submitted || !attempt.payload) return;
  const {address,chain,publicKey,walletStateInit} = wallet.account || {};
  const proof = wallet.connectItems?.tonProof?.proof;
  if (String(chain) !== '-3' || (cOrigin && proof?.domain?.value !== location.hostname)) return complete(attempt,'wrong');
  if (!address || proof?.payload !== attempt.payload || Date.now() >= attempt.expiry) return complete(attempt,'expired');
  attempt.submitted = true;
  clearTimeout(attempt.timer);
  set('checking');
  try {
    const result = await api('/api/auth/ton-proof/verify',{address,network:'-3',publicKey,walletStateInit,proof});
    // The Cookie response omits transport. Require a fresh authenticated Cookie probe in check().
    if (!same(result,address.toLowerCase()) || (cOrigin && ('bearerToken' in result ||
        ('transport' in result && result.transport !== 'cookie')))) throw Error();
    return complete(attempt,null,result.walletKey);
  } catch { return complete(attempt,'unverified'); }
}
async function prepare() {
  if (!window.TON_CONNECT_UI) {
    loading ||= new Promise((resolve,reject)=>{
      const script = document.createElement('script');
      script.src = '/tonconnect-ui.min.js';
      script.integrity = 'sha384-R+vXDPi2tr7SdOSNV13qdmzaLPTce/SdEdus0VNYaXjm5qey10JkcS6kjoaE229q';
      script.onload = resolve;
      script.onerror = ()=>{ loading = null; script.remove(); reject(Error()); };
      document.head.appendChild(script);
    });
    await loading;
  }
  if (ui || !login) return;
  const {TonConnect,TonConnectUI} = window.TON_CONNECT_UI;
  const connector = new TonConnect({
    manifestUrl:location.origin+'/tonconnect-manifest.json',walletsListSource:location.origin+'/wallets.json',
    storage:{
      getItem:async k=>memory.get(k)??null,
      setItem:async(k,v)=>{ if (login && !login.closed) memory.set(k,v); },
      removeItem:async k=>{ memory.delete(k); }
    }
  });
  ui = new TonConnectUI({connector,restoreConnection:false,actionsConfiguration:{returnStrategy:'none'}});
  ui.onStatusChange(wallet=>{
    if (wallet && login) void verify(login,wallet);
    else if (wallet) void disconnect().catch(()=>{});
  },()=>{ if (login && !login.submitted) void complete(login,'cancelled'); });
  ui.onModalStateChange(m=>{
    if (m.status === 'closed' && m.closeReason === 'action-cancelled' && login && !login.submitted) void complete(login,'cancelled');
  });
}
async function connect() {
  if (login || model.phase !== 'signed-out' || !visible()) return;
  const attempt = login = {};
  ++revision;
  set('connecting');
  attempt.timer = setTimeout(()=>complete(attempt,'timeout'),30000);
  try {
    await prepare();
    if (attempt.closed) return;
    const {payload,expiresAt} = await api('/api/auth/ton-proof/payload',{});
    if (attempt.closed) return;
    if (!payload || !Number.isSafeInteger(expiresAt) || expiresAt*1000 <= Date.now()) throw Error();
    attempt.payload = payload;
    attempt.expiry = expiresAt*1000;
    clearTimeout(attempt.timer);
    attempt.timer = setTimeout(()=>complete(attempt,'expired'),attempt.expiry-Date.now());
    ui.setConnectRequestParameters({state:'ready',value:{tonProof:payload}});
    await ui.openModal();
  } catch { if (!attempt.submitted) void complete(attempt,'unavailable'); }
}

document.addEventListener('click',event=>{
  const target = event.target.closest('button');
  if (!target) return;
  if (target.dataset.mode === 'language') { root.lang=t('en','zh-CN'); render(); }
  if (target.dataset.mode === 'theme') { root.dataset.theme=root.dataset.theme==='dark'?'light':'dark'; render(); }
  const cmd = target.dataset.account;
  if (cmd === 'login') void connect();
  if (cmd === 'logout') void signOut();
  if (cmd === 'retry') void check();
  if (cmd === 'cancel' && login && !login.submitted) void complete(login,'cancelled');
});
function navigate() {
  ++revision;
  if (!visible()) {
    if (!login && model.phase !== 'signing-out') set('checking');
    else render();
  } else if (!login && model.phase !== 'signing-out') void check();
  else render();
}
window.addEventListener('hashchange',navigate);
document.addEventListener('visibilitychange',navigate);
window.addEventListener('pagehide',()=>{ ++revision; if (!login && model.phase !== 'signing-out') set('checking'); });
window.addEventListener('pageshow',e=>{ if (e.persisted) navigate(); });
window.addEventListener('offline',()=>{ ++revision; if (!login && model.phase !== 'signing-out') set('error'); });
window.addEventListener('online',navigate);
navigate();
