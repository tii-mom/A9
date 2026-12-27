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
