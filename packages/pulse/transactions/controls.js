import {icon} from '../js/primitives.js';
import {workbench} from './workbench.js';

const walletIcon='<span class="account-icon">'+icon('wallet',18)+'</span>';

export function walletButton(t,address,connecting) {
  const pending=!address && connecting;
  const label=address || (pending ? t('连接中','Connecting') : t('连接钱包','Connect wallet'));
  return '<button data-wallet class="account" aria-haspopup="dialog"'+
    (pending?' aria-busy="true"':'')+(address?' data-linked':'')+'>'+label+walletIcon+'</button>';
}

// Only signed-out entry points carry this state. Never relabel an order,
// a quote or an already verified address while the provider is open.
export function connectionFeedback(t,pending) {
  for (const button of document.querySelectorAll('#header [data-wallet]:not([data-linked]),#app [data-connect]')) {
    if (pending) button.setAttribute('aria-busy','true');
    else button.removeAttribute('aria-busy');
    const label=Array.from(button.childNodes).find(node=>node.nodeType===Node.TEXT_NODE && node.textContent.trim());
    if (label) label.textContent=pending?t('连接中','Connecting'):t('连接钱包','Connect wallet');
  }
}

// Native buttons give the exact amount the same activation semantics as
// the other controls. Drop all private values immediately when masking.
export function showAmount(host,t,node,value,exact) {
  node.textContent=value;
  node.disabled=!exact;
  if (!exact) {
    for (const name of ['title','aria-label','aria-haspopup']) node.removeAttribute(name);
    node.onclick=null;
    return;
  }
  node.title=exact;
  node.setAttribute('aria-label',exact);
  node.setAttribute('aria-haspopup','dialog');
  node.onclick=()=>{
    const full=document.createElement('strong');
    full.textContent=exact;
    workbench(host,t,t('完整数值','Full amount')).append(full);
  };
}
