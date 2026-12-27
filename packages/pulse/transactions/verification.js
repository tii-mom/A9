import {html} from '../js/live-market.js';
import {icon} from '../js/primitives.js';
import {mainnetKey, friendlyWallet, shortWallet} from './client.js';

// Verified deployment identities. Config may confirm them but never supplies a URL.
const master = 'EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT';
const controller = 'EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J';
const external = 'target="_blank" rel="noopener noreferrer"';

export function explorer(kind,value) {
  if (typeof value !== 'string' || value.trim() !== value) return '';
  if (kind === 'tx' && /^[0-9a-f]{64}$/i.test(value)) return 'https://tonviewer.com/transaction/'+value;
  if (kind !== 'address' || !/^(?:0:[a-fA-F0-9]{64}|[EU]Q[\w-]{46})$/.test(value)) return '';
  try {
    if (!/^0:0{64}$/.test(mainnetKey(value))) return 'https://tonviewer.com/'+value;
  } catch { /* Invalid checksum, workchain or network. */ }
  return '';
}

// Folded histories retain their searchable text, copy targets and links.
// Only decorative SVGs wait for the first disclosure.
export function bindReferenceIcons(host,onOpen) {
  const reveal=refs=>{
    if (!refs?.matches('details.refs')) return;
    for (const control of refs.querySelectorAll('.verify-tools > :is(button,a):empty'))
      control.innerHTML=icon(control.tagName==='BUTTON'?'copy':'upRight',16);
  };
  host.addEventListener('click',e=>{if(e.target.tagName==='SUMMARY')reveal(e.target.parentElement);});
  host.addEventListener('toggle',({target})=>{
    if (!target.open || !target.matches('details.refs')) return;
    reveal(target);
    onOpen?.(target);
  },true);
}

export const foldedReference=(t,label,kind,value)=>reference(t,label,kind,value,false,true);

export function reference(t,label,kind,value,contract=false,folded=false) {
  const wallet = kind === 'address' && !contract;
  let id = String(value ?? '');
  if (wallet) {
    try { id = friendlyWallet(id); }
    catch { id = ''; } // Never offer an unverified address for copying.
  }
  const url = explorer(kind,id);
  const short = wallet && id ? shortWallet(id) : id.length > (kind==='intent'?12:16) ? id.slice(0,6)+'…'+id.slice(-6) : id;
  const copy = html(t('复制','Copy ')+label);
  const button=id ? `<button type="button" data-copy-ref="${html(id)}" aria-label="${copy}" title="${copy}">${folded?'':icon('copy',16)}</button>` : '';
  const link=url ? `<a href="${url}" ${external} aria-label="Tonviewer · ${html(label)}">${contract?'Tonviewer':''}${folded?'':icon('upRight',16)}</a>` : '';
  // The flex gap separates controls without extra text nodes in every receipt.
  return `<div class="verify-row"><span>${html(label)}</span><div class="verify-tools">`+
    `<b dir="ltr" title="${html(id)}">${html(short)||'—'}</b>${button}${link}</div></div>`;
}

function duration(t,seconds,fallback) {
  const n = Number.isSafeInteger(seconds) && seconds>0 ? seconds : fallback;
  if (n%86400===0 && n>86400) return (n/86400)+t(' 天','d');
  if (n%3600===0) return (n/3600)+t(' 小时','h');
  if (n%60===0) return (n/60)+t(' 分钟','m');
  return n+t(' 秒','s');
}
function agrees(value,frozen) {
  if (value == null) return true;
  return !!explorer('address',value) && mainnetKey(value) === mainnetKey(frozen);
}
export function about(t,config={},sheet=false) {
  const {contracts,stakeDurationSeconds,observationSeconds,vestingSeconds} = config ?? {};
  const conflict = contracts?.adminRenounced === false || !agrees(contracts?.jettonMaster,master) ||
    !agrees(contracts?.roundController,controller);
  const periods = [[t('锁仓','Stake'),stakeDurationSeconds,86400],
    [t('冲价','Observation'),observationSeconds,43200],[t('解锁','Unlock'),vestingSeconds,1209600]];
  const facts = [[t('总量','Supply'),t('100 亿','10B')],[t('初始奖励池','Initial rewards'),t('70 亿','7B')],
    [t('团队份额','Team share'),t('12 亿','1.2B')]];
  return `<section class="verify-project${sheet?'':' panel'}">
    <div class="verify-caption">
      ${sheet?'':`<h2>${t('核对 A9 信息','Check A9 details')}</h2>`}
      <span>${t('初始分配 · 非实时余额','Initial amounts · Not live balances')}</span></div>
    <div class="verify-body"><div>
      <div class="verify-stats">${facts.map(([label,n])=>`<div>${label}<strong>${n} <small>A9</small></strong></div>`).join('')}</div>
      <div class="verify-periods">${periods.map(([label,n,f])=>`<span>${label} ${duration(t,conflict?null:n,f)}</span>`).join('')}</div>
    </div><div>
      ${reference(t,t('A9 发行合约','A9 token contract'),'address',master,true)}
      ${reference(t,t('冲关合约','Quest contract'),'address',controller,true)}
    </div></div>
    <div class="verify-bottom">
      ${conflict ? `<span class="verify-warning">${t('页面信息与合约记录不一致。请先核对合约，不要付款。','These details do not match the contract records. Check the contracts before paying.')}</span>` :
        `<span>${icon('check',15)}${t('A9 已永久关闭增发','No more A9 can be created')}</span>`}
      <a ${external} href="https://t.me/a9lat">Telegram ${icon('upRight',14)}</a>
      <a ${external} href="https://x.com/A9_Ton">X ${icon('upRight',14)}</a>
    </div>
  </section>`;
}
