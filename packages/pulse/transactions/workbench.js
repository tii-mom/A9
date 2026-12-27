import {bindSheet,icon} from '../js/primitives.js';

export function workbench(host,t,title) {
  const dialog=document.createElement('dialog');
  dialog.className='workbench';
  dialog.setAttribute('aria-label',title);
  const sheet=document.createElement('div');
  sheet.className='sheet';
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
