import {bindSheet,icon} from '../js/primitives.js';

export function element(tag,css,text) {
  const node=document.createElement(tag);
  // A null class omits the attribute. An empty string preserves class="".
  if (css!=null) node.className=css;
  if (text!=null) node.textContent=text;
  return node;
}

export function billRow(label,value,exact,childClass='') {
  const row=element('div','bill-row');
  row.append(element('span',childClass,label),element('strong',childClass,value));
  if (exact) row.lastElementChild.title=exact;
  return row;
}

export const note = text => element('p','muted',text);

// Both flows ignore detached controls and repeated clicks. Stakes have a
// persistent notice, while each market action reports errors beside its row.
export function transactionList(host,css,failure,notice) {
  const root=element('div',css);
  host.replaceChildren(root);
  const active=()=>root.isConnected && host.contains(root);
  function button(label,action,primary=false) {
    const el=element('button',primary?'btn primary wide':'btn',label);
    el.type='button';
    let status;
    el.addEventListener('click',async ()=>{
      if (el.disabled || !active() || !root.contains(el)) return;
      el.disabled=true;
      if (notice) notice.textContent='';
      else if (primary) el.setAttribute('aria-busy','true');
      status?.remove();
      try { await action(el); }
      catch (error) {
        if (notice) notice.textContent=failure(error);
        else {
          status=note(failure(error));
          status.setAttribute('role','status');
          el.after(status);
        }
      } finally {
        if (!notice && primary) el.removeAttribute('aria-busy');
        el.disabled=false;
      }
    });
    return el;
  }
  return {root,active,button};
}

export function workbench(host,t,title) {
  const dialog=element('dialog','workbench');
  dialog.setAttribute('aria-label',title);
  const sheet=element('div','sheet');
  sheet.innerHTML='<div class="sheet-head"><h2></h2><button type="button" class="circle">'+icon('x')+'</button></div>';
  sheet.querySelector('h2').textContent=title;
  const close=sheet.querySelector('button');
  close.setAttribute('aria-label',t('关闭','Close'));
  close.onclick=()=>dialog.close();
  dialog.onclick=e=>{
    if(e.target.closest('a[href^="#"]')) dialog.close();
  };
  const reset=bindSheet(dialog,()=>dialog.close());
  dialog.onclose=()=>{reset();dialog.remove();};
  dialog.append(sheet);
  host.append(dialog);
  dialog.showModal();
  return sheet;
}
