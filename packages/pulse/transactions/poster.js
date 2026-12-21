import {a9Display,raw} from '../js/money.js';
import qr from '../js/vendor/qrcode.mjs';
import {panel} from './milestones.js';
import {icon} from '../js/primitives.js';

async function localImage(path) {
  const image=new Image();
  image.src=path;
  await image.decode();
  return image;
}

// Draw whole modules with a four-module white quiet zone. No logo over the code.
function scanCode(ctx,link) {
  const matrix=qr(0,'H');
  matrix.addData(link);
  matrix.make();
  const n=matrix.getModuleCount(), unit=Math.floor(333/(n+8));
  const left=777-Math.floor(n*unit/2),top=1182-Math.floor(n*unit/2);
  ctx.fillStyle='#fff';
  ctx.beginPath();
  ctx.roundRect(606,1011,342,342,26);
  ctx.fill();
  ctx.fillStyle='#04090C';
  for(let i=0;i<n;i++) for(let j=0;j<n;j++) {
    if(matrix.isDark(i,j))ctx.fillRect(left+j*unit,top+i*unit,unit,unit);
  }
}

const metals=['bronze','silver','gold','platinum','diamond','legendary'];
export function posterOffer(t,sku) {
  const index=metals.indexOf(sku?.tier);
  const name=t(sku?.zh,sku?.en),cards=t(sku?.guaranteedCardsZh,sku?.guaranteedCardsEn);
  if (index<0 || sku.skuId!=='chest_'+sku.tier || ![name,cards].every(x=>typeof x==='string' && x.trim()) ||
      ![sku.baseA9Raw,sku.priceNano,sku.deliveryFeeNano,sku.totalPayNano].every(n=>
        ['bigint','string'].includes(typeof n) && /^(0|[1-9]\d{0,35})$/.test(n)) ||
      BigInt(sku.baseA9Raw)===0n || BigInt(sku.priceNano)===0n ||
      BigInt(sku.priceNano)+BigInt(sku.deliveryFeeNano)!==BigInt(sku.totalPayNano)) return null;
  return {index,name,cards,amount:a9Display(sku.baseA9Raw),price:raw(sku.priceNano),total:raw(sku.totalPayNano)};
}

export async function invitePoster(t,code,link,sku) {
  const offer=sku && posterOffer(t,sku);
  if (sku && !offer) throw Error('Unavailable catalog entry');
  const [mark,foil]=await Promise.all([localImage('/mark.svg'),localImage(offer?'/chests/cases.webp':'/foil/levels.webp')]);
  const canvas=document.createElement('canvas');
  canvas.width=1080;
  canvas.height=1440;
  canvas.setAttribute('aria-label',t('A9 邀请海报','A9 invitation'));
  const ctx=canvas.getContext('2d');
  const lime='#31F92E', ink='#04090C',white='#f6fff9';
  const font='Rubik, "PingFang SC", system-ui, sans-serif';
  function text(value,x,y,size,color=white,weight=600,width=950) {
    ctx.fillStyle=color;
    ctx.font=weight+' '+size+'px '+font;
    ctx.fillText(value,x,y,width);
  }
  ctx.fillStyle=ink;
  ctx.fillRect(0,0,1080,1440);
  const haze=ctx.createRadialGradient(550,690,10,550,690,660);
  haze.addColorStop(0,'#21883e');
  haze.addColorStop(.54,'#063226');
  haze.addColorStop(1,ink);
  ctx.fillStyle=haze;
  ctx.fillRect(0,0,1080,1440);
  ctx.lineWidth=1.4;
  for(let i=0;i<34;i++) {
    ctx.strokeStyle='rgba(117,255,130,'+(.28-i*.007)+')';
    ctx.beginPath();
    ctx.ellipse(545,792,400+i*23,90+i*10,-.19,0,Math.PI*2);
    ctx.stroke();
  }
  ctx.drawImage(mark,64,54,102,102);
  text('A9',183,130,65);
  text('TON   /   MAINNET',695,116,31,lime,650,308);
  ctx.textAlign='center';
  if (offer) {
    // Canvas text is literal (including any HTML metacharacters). Never parse SKU markup.
    const {name,cards,amount,price,total,index}=offer;
    canvas.title=name+' · '+amount.exact;
    canvas.setAttribute('aria-label',[name,amount.exact,cards,total+' GRAM'].join(' · '));
    text(name,540,274,104,white,750,900);
    text(t('箱价 ','Price ')+price+' GRAM',540,352,52,lime,650);
    const w=foil.naturalWidth/3,h=foil.naturalHeight/2;
    ctx.save();
    ctx.shadowColor='#04090caa';
    ctx.shadowBlur=36;
    ctx.shadowOffsetY=24;
    ctx.imageSmoothingQuality='high';
    ctx.drawImage(foil,index%3*w,Math.floor(index/3)*h,w,h,295,352,490,408);
    ctx.restore();
    text(t('实收 ','Receive ')+amount.text+' A9',540,820,78,lime,740,925);
    text(t('固定赠卡  ','Included  ')+cards,540,898,48,white,600,934);
  } else {
    text(t('免费领 20 张','Claim 20 free'),540,300,132,lime,800);
    text(t('A9 冲关卡','A9 Quest Cards'),540,435,126);
    for(const turn of [-1,1,0]) {
      ctx.save();
      ctx.translate(540+turn*207,700+Math.abs(turn)*58);
      ctx.rotate(turn*.41-.07);
      const silver=ctx.createLinearGradient(-145,-200,145,200);
      ['#bbc8d2','#ffffff','#c1cdd4','#9eafb8','#e8f1f6'].forEach((c,i)=>silver.addColorStop(i/4,c));
      ctx.fillStyle=silver;
      ctx.shadowColor='#00141099';
      ctx.shadowBlur=54;
      ctx.shadowOffsetY=25;
      ctx.beginPath();
      ctx.roundRect(-154,-212,308,424,32);
      ctx.fill();
      ctx.shadowColor='transparent';
      ctx.clip();
      ctx.strokeStyle='#42545a42';
      for(let i=0;i<43;i++){
        ctx.beginPath();
        ctx.ellipse(95,20,60+i*11,44+i*8,-.58,0,Math.PI*2);
        ctx.stroke();
      }
      ctx.drawImage(mark,65,-184,58,58);
      ctx.drawImage(foil,0,0,160,160,-107,-96,214,214);
      text('T1',-85,-125,60,ink,800);
      text('100 A9',0,166,39,ink,750);
      ctx.restore();
    }
  }
  ctx.fillStyle=ink;
  ctx.beginPath();
  ctx.roundRect(46,969,988,423,48);
  ctx.fill();
  ctx.strokeStyle='#385146';
  ctx.stroke();
  ctx.textAlign='left';
  text(t('100 亿固定总量 · 永不增发','10B fixed supply · No more minting'),90,1065,34,white,600,493);
  text(t('专属邀请码','INVITE CODE'),90,1153,29,'#a1b8ae',550);
  text(code,86,1250,91,lime,750,487);
  const foot=offer ? t('含配送费共 ','Incl. delivery · ')+offer.total+' GRAM'
    : t('扫码领取 · 以剩余额度为准','Scan to claim · Subject to availability');
  text(foot,90,1320,29,white,500,486);
  scanCode(ctx,link);
  return canvas;
}

export async function openPoster(t,code,link,valid,sku) {
  const canvas=await invitePoster(t,code,link,sku);
  const file=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
  if (!file || !valid()) return;
  const name='A9-'+(sku?sku.tier+'-':'')+code+'.png';
  const dialog=panel(t,t('邀请海报','Invitation poster'),'poster');
  const url=URL.createObjectURL(file);
  dialog.addEventListener('close',()=>URL.revokeObjectURL(url),{once:true});
  const buttons=document.createElement('div');
  const download=document.createElement('a');
  download.href=url;
  download.download=name;
  download.className='btn primary';
  download.innerHTML=icon('download',17)+t('下载 PNG','Save PNG');
  buttons.append(download);
  const share={files:[new File([file],name,{type:'image/png'})]};
  if(navigator.share && navigator.canShare?.(share)) {
    const send=document.createElement('button');
    send.className='btn';
    send.innerHTML=icon('share',17)+t('分享海报','Share');
    send.onclick=async()=>{
      try {await navigator.share(share);}
      catch(e){if(e.name!=='AbortError')send.textContent=t('请下载后分享','Save first');}
    };
    buttons.append(send);
  }
  dialog.append(canvas,buttons);
  dialog.showModal();
}
