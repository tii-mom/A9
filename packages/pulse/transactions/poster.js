import {realmIndex} from '../js/realm-art.js';
import {isBlind,blindLabel} from '../js/blind-box.js';
import {a9Display,raw} from '../js/money.js';
import {panel} from './milestones.js';
import {icon} from '../js/primitives.js';

async function localImage(path) {
  const image=new Image();
  image.src=path;
  await image.decode();
  return image;
}

const metals=['bronze','silver','gold','platinum','diamond','legendary'];
// Literal paths let the release build reuse the catalog's exact image URLs.
const realmArt=['/chests/realm-0.webp','/chests/realm-1.webp','/chests/realm-2.webp','/chests/realm-3.webp'];
export function posterOffer(t,sku) {
  const index=metals.indexOf(sku?.tier);
  const blind=isBlind(sku);
  const name=t(sku?.zh,sku?.en),cards=blind?blindLabel(sku,t):t(sku?.guaranteedCardsZh,sku?.guaranteedCardsEn);
  if (index<0 || !blind && sku.skuId!=='chest_'+sku.tier || ![name,cards].every(x=>typeof x==='string' && x.trim()) ||
      ![sku.baseA9Raw,sku.priceNano,sku.deliveryFeeNano,sku.totalPayNano].every(n=>
        ['bigint','string'].includes(typeof n) && /^(0|[1-9]\d{0,35})$/.test(n)) ||
      BigInt(sku.baseA9Raw)===0n || BigInt(sku.priceNano)===0n ||
      BigInt(sku.priceNano)+BigInt(sku.deliveryFeeNano)!==BigInt(sku.totalPayNano)) return null;
  const range=blind ? raw(sku.baseA9Raw)+' – '+raw(sku.maxA9Raw) : '';
  return {index,name,cards,...(blind?{blind:true}:{}),amount:blind?{text:range,exact:range+' A9'}:a9Display(sku.baseA9Raw),price:raw(sku.priceNano),total:raw(sku.totalPayNano)};
}

export async function invitePoster(t,code,link,sku,valid) {
  const offer=sku && posterOffer(t,sku);
  if (sku && !offer) throw Error('Unavailable catalog entry');
  // Load together with the two existing image reads. Never prefetch on a
  // wallet or team visit. A retry needs a new module identity in WebViews
  // that retain failed imports. Fragments do not change the HTTP request.
  const realm=realmIndex(sku?.skuId);
  const [{drawPoster},mark,foil]=await Promise.all([
    artwork(),localImage('/mark.svg'),localImage(realm>=0?realmArt[realm]:offer?'/chests/cases.webp':'/foil/crystal.webp')
  ]);
  if (valid && !valid())return;
  return drawPoster(t,code,link,offer,mark,foil,realm>=0);
}

let art,attempt=0;
function artwork() {
  const path='./poster-art.js';
  return art??=(attempt ? import(path+'#'+attempt) : import('./poster-art.js')).catch(error=>{
    art=undefined;
    attempt++;
    throw error;
  });
}

export async function openPoster(t,code,link,valid,sku) {
  const canvas=await invitePoster(t,code,link,sku,valid);
  if (!canvas)return;
  let file;
  try {
    if(!valid())return;
    file=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
  } finally {
    canvas.width=canvas.height=0;
  }
  if(!valid())return;
  if(!file)throw Error('PNG');
  const name='A9-'+(sku?sku.tier+'-':'')+code+'.png';
  const mobile=/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints>0 && (navigator.platform==='MacIntel' || matchMedia('(pointer:coarse)').matches));
  const apple=/iPhone|iPad|iPod|Mac/i.test(navigator.userAgent);
  const image=new Image();
  image.alt=canvas.getAttribute('aria-label');
  // The release policy allows data images. A blob preview is blocked by some WebViews.
  let dialog,url;
  const dispose=()=>{image.removeAttribute('src'); if(url) URL.revokeObjectURL(url);};
  try {
    image.src=await new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result);
      reader.onerror=reject;
      reader.readAsDataURL(file);
    });
    await image.decode();
    if(!valid())return dispose();
    dialog=panel(t,t('邀请海报','Invitation poster'),'poster');
    dialog.addEventListener('close',dispose,{once:true});
    const buttons=document.createElement('div');
    const hint=document.createElement('p');
    hint.setAttribute('role','status');
    const saveTip=apple?t('在系统菜单中选「存储图像」','Choose “Save Image” in the share sheet'):
      t('在系统菜单中选择相册或保存图片','Choose your gallery or Save image');
    const hold=t('长按上方图片即可保存。若没有选项，请在系统浏览器打开。','Touch and hold the image to save. If unavailable, open in your browser.');
    let share;
    try {
      const data={files:[new File([file],name,{type:'image/png'})]};
      if(navigator.share && navigator.canShare?.(data))share=data;
    } catch {} // Some embedded browsers expose only part of the file sharing API.
    function action(save) {
      const button=document.createElement('button');
      button.className=save?'btn primary':'btn';
      button.innerHTML=icon(save?'download':'share',17)+(save?t('保存到相册','Save to Photos'):t('分享海报','Share poster'));
      button.onclick=async()=>{
        if(!dialog.open || !valid(dialog))return dialog.close();
        if(!share){
          hint.textContent=save?hold:t('长按图片分享，或保存后发送给朋友。','Hold the image to share, or save and send it.');
          return;
        }
        if(buttons.hasAttribute('aria-busy'))return;
        buttons.setAttribute('aria-busy','true');
        hint.textContent=save?saveTip:t('请选择分享方式。','Choose how to share.');
        try {
          await navigator.share(share);
          hint.textContent=save?t('请在相册中查看。','Check your photos.'):'';
        } catch(e){
          hint.textContent=e?.name==='AbortError'?t('已取消，可重新选择。','Canceled. Try again anytime.'):
            mobile?hold:t('请先下载图片再分享。','Download the image to share it.');
        } finally {buttons.removeAttribute('aria-busy');}
      };
      buttons.append(button);
    }
    if(mobile) {
      action(true);
      hint.textContent=share?saveTip:t('长按海报可保存高清原图。','Touch and hold the poster to save the full image.');
    } else {
      const download=document.createElement('a');
      download.href=url=URL.createObjectURL(file);
      download.download=name;
      download.className='btn primary';
      download.innerHTML=icon('download',17)+t('下载 PNG','Download PNG');
      download.onclick=e=>{if(!dialog.open || !valid(dialog)){e.preventDefault();dialog.close();}};
      buttons.append(download);
    }
    if(mobile || share)action(false);
    const title=document.createElement('h3');
    title.textContent=dialog.getAttribute('aria-label');
    const dimensions=document.createElement('small');
    dimensions.textContent='PNG · '+image.naturalWidth+' × '+image.naturalHeight;
    title.append(dimensions);
    dialog.append(title,image,buttons,hint);
    dialog.showModal();
  } catch(e){dialog?.remove();dispose();throw e;}
}
