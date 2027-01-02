import {realmIndex} from '../js/realm-art.js';
import {isBlind,liveRange,blindLabel} from '../js/blind-box.js';
import {a9Display,raw} from '../js/money.js';
import {panel} from './milestones.js';
import {icon,fullPrint} from '../js/primitives.js';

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
  const name=t(sku?.zh,sku?.en),cards=sku?.pool?t('首期 · 余量和概率以商店为准','First edition · See live stock and odds'):blind?blindLabel(sku,t):t(sku?.guaranteedCardsZh,sku?.guaranteedCardsEn);
  if (index<0 || !blind && sku.skuId!=='chest_'+sku.tier || ![name,cards].every(x=>typeof x==='string' && x.trim()) ||
      ![sku.baseA9Raw,sku.priceNano,sku.deliveryFeeNano,sku.totalPayNano].every(n=>
        ['bigint','string'].includes(typeof n) && /^(0|[1-9]\d{0,35})$/.test(n)) ||
      BigInt(sku.baseA9Raw)===0n || BigInt(sku.priceNano)===0n ||
      BigInt(sku.priceNano)+BigInt(sku.deliveryFeeNano)!==BigInt(sku.totalPayNano)) return null;
  const range=blind ? raw(liveRange(sku)[0])+' – '+raw(liveRange(sku)[1]) : '';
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
    artwork(),localImage('/mark.svg'),offer
      ? localImage(realm>=0?realmArt[realm]:'/chests/cases.webp')
      : fullPrint(1).catch(()=>null).then(image=>image||localImage('/foil/deal.webp'))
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
  // invitePoster has already loaded this exact module.
  const {presentPoster}=await artwork();
  return presentPoster(t,code,sku,canvas,valid,panel,icon);
}
