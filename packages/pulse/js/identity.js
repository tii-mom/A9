import {joint,clean} from './joint.js';
import { t, state, icon, modal, toast, closeModal, openModal, face, facePath, saveFace, balance, available, pad } from './ui.js';
import { overview } from './money.js';
import {installGuide} from './install.js';
import { policyLinks } from './primitives.js';
const names = [
 ['墨镜','Shades'], ['小葵','Sunny'], ['黑胶','Vinyl'], ['胡桃','Hazel'], ['胡子','Bear'],
 ['银杏','Ginkgo'], ['冷泡','Brew'], ['海盐','Sea Salt'], ['琥珀','Amber'], ['雨果','Hugo'],
 ['闪电','Volt'], ['月桂','Laurel'], ['薄荷','Mint'], ['星野','Nova'], ['并肩','Side by Side'],
 ['心动','Crush'], ['月食','Eclipse'], ['星猫','Astrocat'], ['花火','Bloom'], ['果冻','Jelly']
];
const label = id => t(...names[id-1]);
const btn=(key,svg,text,cls='')=>`<button class="btn ${cls}" data-action="${key}">${icon(svg,18)}${text}</button>`;

export function profile(){
  const dark=document.documentElement.dataset.theme==='dark';
  const id=state.settings.pulseAvatar;
  openModal(t('模拟账户','Demo account'),`
    <button class="identity" data-action="avatars">
      <span class="portrait-edit">${face(id,74)}${icon('edit',18)}</span>
      <span>${state.shared.standalone
        ? `<b>${label(id)}</b><small>${t('更换头像','Change avatar')} <span class="pocket">· ${pad(id)} / 20</span></small>`
        : `<b>${clean(state.shared.name)}</b><span class="pocket">${clean(state.shared.account)}</span><small>${t('更换头像','Change avatar')} · ${label(id)}</small>`}</span>${icon('chevronRight')}
    </button>
    <div class="account-links">
      ${state.shared.standalone?'':`<a href="/#me">${icon('team')}<span>T9 · ${t('奖励','Rewards')}<small>${t('起步奖、红包和新人卡','Starter grant, envelopes and cards')}</small></span>${icon('chevronRight',17)}</a>
      <a href="#/team">${icon('flag')}<span>${t('我的战队','My squad')}<small>${clean(state.shared.team?.name||t('尚未加入','No squad'))}</small></span>${icon('chevronRight',17)}</a>`}
      <a href="#/rewards">${icon('vault')}<span>${t('我的金库','My vault')}<small>${state.masked?'••••••':'<span class="pocket">'+overview(available()).text+' A9</span> · <span class="pocket">'+overview(balance()).text+' GRAM</span>'}</small></span>${icon('chevronRight',17)}</a>
      <button data-action="poster">${icon('share')}<span>${state.shared.team?t('我的战队邀请卡','My team invitation'):t('我的邀请卡','My invite card')}<small>${t('保存海报或复制链接','Save poster or copy link')}</small></span>${icon('chevronRight',17)}</button>
      ${installGuide(t)}
    </div>
    <div class="pair">${btn('lang','globe',t('English','中文'))}${btn('theme',dark?'sun':'moon',dark?t('浅色','Light'):t('深色','Dark'))}</div>
    <p class="hint">${t('本机模拟钱包','Demo wallet')} · ${state.masked?'••••••':state.user.shortAddress}<br>${state.shared.standalone?t('刷新后重置模拟进度。','Reloading resets the demo.'):t('A9 与 T9 共用此模拟身份，刷新会保留进度。','Shared with T9 on this browser. Progress is saved.')}</p>
    <nav class="legal-links" aria-label="${t('条款与隐私','Terms and privacy')}">${policyLinks(t)}</nav>`);
}
const current = id=>`${face(id,94)}<strong>${label(id)}</strong><small>${pad(id)} / 20</small>`;
export function chooseFace(){
  const back=modal.open;
  let id=state.settings.pulseAvatar;
  openModal(t('选择头像','Choose avatar'),`
    <div class="face-preview" aria-live="polite">${current(id)}</div>
    <div class="face-grid" aria-label="${t('头像','Avatars')}">
      ${names.map((n,i)=>`<button type="button" aria-pressed="${id===i+1}" aria-label="${t(...n)}" data-face="${i+1}">${face(i+1,60)}${icon('check',13)}</button>`).join('')}
    </div>
    <div class="pair">${btn('face-image','download',t('下载图片','Save PNG'))}${btn('face-confirm','check',t('设为我的头像','Use avatar'),'primary')}</div>`,back?'profile':'');
  const grid=modal.querySelector('.face-grid');
  const options=[...grid.children];
  function select(button){
    options[id-1].setAttribute('aria-pressed','false');
    id=Number(button.dataset.face);
    button.setAttribute('aria-pressed','true');
    modal.querySelector('.face-preview').innerHTML=current(id);
  }
  grid.onclick=e=>{const b=e.target.closest('button');if(b)select(b)};
  grid.onkeydown=e=>{
    const step={ArrowLeft:-1,ArrowRight:1,ArrowUp:-5,ArrowDown:5}[e.key];
    if (!step) return;
    e.preventDefault();
    const b=options[(Number(e.target.dataset.face)-1+step+20)%20];
    b.focus();select(b);
  };
  const ok=modal.querySelector('[data-action="face-confirm"]');
  ok.onclick=async()=>{
    try{await joint('avatar',{id})}catch(e){toast(e.message);return}
    const saved=saveFace(id);
    if(back)profile();else closeModal();
    toast(saved?t('头像已更新','Avatar updated'):t('仅本次浏览有效','Saved for this visit only'));
  };
  modal.querySelector('[data-action="face-image"]').onclick=async()=>{
    try{
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1024;
      canvas.getContext('2d').drawImage(await picture(facePath(id)),0,0,1024,1024);
      download(canvas,'A9-'+pad(id));
    }catch{toast(t('图片载入失败，请重试','Could not load image. Try again.'))}
  };
}
function download(canvas,name){
  const a=document.createElement('a');
  a.download=name+'.png';a.href=canvas.toDataURL('image/png');a.click();
}
async function picture(path){
  const img=new Image();img.src=path;await img.decode();return img;
}
function inviteURL(id){
  if(state.shared.standalone){
    const url=new URL(location.pathname,location.origin);
    url.searchParams.set('lang',t('zh','en'));
    url.searchParams.set('ref',state.user.referralCode);
    url.searchParams.set('from',id);
    url.hash='/team';
    return url.href;
  }
  const url=new URL('/',location.origin);
  url.searchParams.set('invite',state.shared.invite);
  if(state.shared.team)url.searchParams.set('view','team');
  return url.href;
}
export async function copyText(text){
  try {await navigator.clipboard.writeText(text);toast(t('已复制','Copied'))}
  catch {
    const fallback=document.createElement('textarea');
    fallback.value=text;fallback.readOnly=true;fallback.className='fallback';
    const sheet=modal.open?modal.querySelector('.sheet'):document.body;
    sheet.querySelector('.fallback')?.remove();sheet.append(fallback);fallback.focus();fallback.select();
    toast(t('请长按复制','Select and copy'));
  }
}

export function poster(back){
  const id=state.settings.pulseAvatar, url=inviteURL(id);
  const code=state.user.referralCode;
  openModal(t('战队邀请卡','Squad invite'),`
    <div class="print-wrap"><canvas class="print-card" width="1080" height="1260" role="img" aria-label="${label(id)} · A9 · ${code}"></canvas></div>
    <div class="print-themes">${[t('荧光','Lime'),t('夜幕','Night'),t('银箔','Silver')].map((txt,i)=>`<button data-design="${i}" aria-pressed="${i===0}" disabled><i></i>${txt}</button>`).join('')}</div>
    <button data-action="copy" class="copy-code">${t('演示邀请码','Demo code')}<b>${code}</b>${icon('copy',17)}</button>
    <div class="pair">${btn('export','download',t('保存海报','Save poster'))}${btn('spread','link',t('复制本机链接','Copy local link'),'primary')}</div>
    <p class="fine">${!state.shared.standalone&&(location.hostname==='127.0.0.1'||location.hostname==='localhost')?t('仅供本机体验。用无痕窗口打开链接，可模拟好友进入 T9。','Open the local invite in a fresh private window to try T9 as a friend.'):t('分享头像与演示邀请，不含资产或钱包地址。','Only your avatar and demo invitation are shared.')}</p>`,back);
  const canvas=modal.querySelector('canvas');
  const save=modal.querySelector('[data-action=export]');
  save.disabled=true;
  const options=[...modal.querySelectorAll('[data-design]')];
  prepareCard(id,url).then(assets=>{
    if(!canvas.isConnected)return;
    const draw=i=>{
      paintCard(canvas,id,code,i,assets);
      options.forEach((button,n)=>button.setAttribute('aria-pressed',n===i));
      if(!matchMedia('(prefers-reduced-motion: reduce)').matches)canvas.animate([{opacity:.81,scale:.976},{opacity:1,scale:1}],{duration:190,easing:'ease-out'});
    };
    draw(0);
    save.disabled=false;
    options.forEach((button,i)=>{button.disabled=false;button.onclick=()=>draw(i)});
  }).catch(()=>{
    if(canvas.isConnected) canvas.parentElement.textContent=t('海报载入失败，仍可分享链接。','Poster unavailable. You can still share a link.');
  });
  save.onclick=()=>download(canvas,'A9-invite-'+pad(id));
  modal.querySelector('[data-action=spread]').onclick=async()=>{
    copyText(url);
  };
}
async function prepareCard(id,url) {
  const [{default:qr},img,logo]=await Promise.all([import('./vendor/qrcode.mjs'),picture(facePath(id)),picture('mark.svg'),document.fonts.ready]);
  const matrix=qr(0,'M');matrix.addData(url);matrix.make();
  return {matrix,img,logo};
}
function paintCard(canvas,id,code,variant,{matrix,img,logo}){
  const ctx=canvas.getContext('2d'),black='#03090c',lime='#31f92e',white='#fafcfb';
  const night=variant===1,silver=variant===2;
  const ink=night?white:black;
  const paper=ctx.createLinearGradient(100,50,850,880);
  const stops=night?['#121d1b','#172128','#0b1715','#142e22']:
    silver?['#aab3cf','#f0fbfc','#adecdb','#b1bcee','#fff2ff','#aab1cd']:
    ['#ccffdb','#45ff48','#31f92e','#a7ffc2'];
  stops.forEach((color,i)=>paper.addColorStop(i/(stops.length-1),color));
  const box=(x,y,w,h,r,c)=>{ctx.fillStyle=c;ctx.beginPath();ctx.roundRect(x,y,w,h,r);ctx.fill()};
  const text=(str,x,y,size,weight,color,align='left')=>{
    ctx.fillStyle=color;ctx.textAlign=align;ctx.font=weight+' '+size+'px Rubik, "PingFang SC", sans-serif';
    ctx.fillText(str,x,y,915);
  };
  box(0,0,1080,1260,0,black);
  box(0,0,1080,854,0,paper);
  ctx.save();ctx.beginPath();ctx.rect(0,0,1080,854);ctx.clip();
  ctx.strokeStyle=night?'#52ef6340':'#10172832';ctx.lineWidth=2.3;
  for(let i=0;i<46;i++){
    ctx.beginPath();ctx.ellipse(540,402,279+13*i,260+i*6,(silver?1:-1)*(.36+i*.01),0,2*Math.PI);ctx.stroke();
  }
  ctx.fillStyle=night?lime:black;
  for(const [x,y,r] of [[204,490,24],[865,271,29],[903,613,13],[133,411,11]]){
    ctx.beginPath();ctx.ellipse(x,y,r,r*.74,-.64,0,Math.PI*2);
    ctx.fill();
  }
  ctx.restore();
  box(56,38,112,112,56,black);ctx.drawImage(logo,66,52,88,88);
  text('AVATAR   /   '+pad(id),1018,101,34,600,ink,'right');
  box(296,161,488,488,244,night?lime:white);
  box(302,167,476,476,238,black);
  ctx.save();ctx.beginPath();ctx.arc(540,405,226,0,Math.PI*2);ctx.clip();
  ctx.drawImage(img,314,179,452,452);ctx.restore();
  ctx.save();
  ctx.beginPath();ctx.rect(0,655,1080,200);ctx.clip();
  box(0,655,1080,200,0,paper);ctx.restore();
  text(label(id),540,783,94,700,ink,'center');
  for(let i=0;i<21;i++)box(30+i*50,851,24,5,2,night?'#607069':'#242b29');
  text(t('加入我的 A9 战队','Join my A9 squad'),58,966,62,620,white);
  text(t('演示邀请','DEMO INVITE'),60,1069,36,500,'#b7c3c1');
  text(code,54,1172,94,650,lime);
  const n=matrix.getModuleCount(),s=Math.floor(296/(n+8)),x=884-Math.floor(n*s/2),y=1057-Math.floor(n*s/2);
  box(736,909,296,296,22,white);
  ctx.fillStyle=black;
  for(let r=0;r<n;r++)for(let c=0;c<n;c++) if(matrix.isDark(r,c))ctx.fillRect(x+c*s,y+r*s,s,s);
}
