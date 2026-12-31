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

// Keep gallery encoding and platform-specific save controls alongside the
// artwork. The caller retains session ownership and supplies its live guard.
export async function presentPoster(t,code,sku,canvas,valid,panel,icon) {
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
