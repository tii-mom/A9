import {printCrystal} from '../box-film/plate.js';
// This module has no wallet or session state. Generated only on explicit request.
import qr from '../js/vendor/qrcode.mjs';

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

export function drawPoster(t,code,link,offer,mark,foil,realm=false) {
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
  text('a9.lat',900,116,31,lime,650,132);
  ctx.textAlign='center';
  if (offer) {
    // Canvas text is literal (including any HTML metacharacters). Never parse SKU markup.
    const {name,cards,amount,price,total,index}=offer;
    canvas.title=name+' · '+amount.exact;
    canvas.setAttribute('aria-label',[name,amount.exact,cards,total+' GRAM'].join(' · '));
    text(name,540,274,104,white,750,900);
    text((offer.blind?t('单价 ','Price '):t('箱价 ','Price '))+price+' GRAM',540,352,52,lime,650);
    const w=foil.naturalWidth/3,h=foil.naturalHeight/2;
    ctx.save();
    ctx.shadowColor='#04090caa';
    ctx.shadowBlur=36;
    ctx.shadowOffsetY=24;
    ctx.imageSmoothingQuality='high';
    if(realm) ctx.drawImage(foil,295,352,490,408);
    else ctx.drawImage(foil,index%3*w,Math.floor(index/3)*h,w,h,295,352,490,408);
    ctx.restore();
    text((offer.blind?'':t('实收 ','Receive '))+amount.text+' A9',540,820,78,lime,740,925);
    text(offer.blind ? cards+t(' · 扫码查看概率',' · Scan for full odds') : t('固定赠卡  ','Included  ')+cards,540,898,48,white,600,934);
  } else {
    text(t('免费领 20 张','Claim 20 free'),540,300,132,lime,800);
    text(t('A9 冲关卡','A9 Quest Cards'),540,435,126);
    for(const turn of [-1,1,0]) {
      ctx.save();
      ctx.translate(540+turn*207,700+Math.abs(turn)*58);
      ctx.rotate(turn*.41-.07);
      ctx.shadowColor='#00141099';ctx.shadowBlur=42;ctx.shadowOffsetY=19;
      ctx.fillStyle=ink;ctx.beginPath();ctx.roundRect(-154,-212,308,424,16);ctx.fill();
      ctx.shadowColor='transparent';
      ctx.translate(-154,-212);ctx.scale(308/432,424/600);
      printCrystal(ctx,foil,1,'100');
      ctx.drawImage(mark,343,16,76,76);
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
  const foot=offer ? (offer.blind?t('单个含发货费 ','1 realm incl. delivery · '):t('含配送费共 ','Incl. delivery · '))+offer.total+' GRAM'
    : t('扫码领取 · 以剩余额度为准','Scan to claim · Subject to availability');
  text(foot,90,1320,29,white,500,486);
  scanCode(ctx,link);
  return canvas;
}
