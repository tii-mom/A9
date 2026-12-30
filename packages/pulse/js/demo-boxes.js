import {joint,preOpen,clean} from './joint.js';
import {boxShelf} from './box-shelf.js';
import {demoOpenBoxes,demoBoxes} from './demo-market.js';
import {state,t,render} from './ui.js';

const shelf=boxShelf({
  t,demo:true,current:()=>!document.hidden,
  open:async ([item])=>(await joint('open',{orderId:item.orderId,number:item.number})).boxes,
  refresh:()=>render({keepView:true}),
});

export const demoStored=shelf.stored;
export function paintBoxes(host,focus) {
  if (!host) return;
  shelf.paint(host,demoBoxes(state));
  if (focus) requestAnimationFrame(()=>{if(host.isConnected) host.scrollIntoView({block:'start'});});
}
