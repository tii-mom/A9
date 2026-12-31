// The shared file is a made-for-sharing replay of this public prize combination.
// No screen recording, launch data, order, wallet or user id leaves the app.
import {cutFor} from './realm-clips.js';

export function shareClip({t,item,modal,body,demo,button,node,link}) {
  const path=cutFor(item);
  if (!path) return;
  const url=new URL(path,document.baseURI);
  if (url.origin!==location.origin) return;
  const name='A9-'+path.split('/').pop();
  const native=!demo && url.protocol==='https:' && window.Telegram?.WebApp;
  const supports=(version,method)=>{
    try { return native?.isVersionAtLeast?.(version) && typeof native[method]==='function'; }
    catch { return false; }
  };
  modal.classList.add('realm-export');
  const canShareFile=!demo && navigator.share && navigator.canShare;
  const video=node('video');
  video.playsInline=video.controls=true;
  video.preload=canShareFile?'none':'metadata';
  video.src=url.href;
  video.setAttribute('aria-label',t('秘境奖励回放','Realm replay'));
  const note=node('p','',t('9∶16 竖屏 · 原声音效 · 不含个人信息','Portrait · Original sound · No account details'));
  const format=node('small','',t('标准回放保留原奖励，翻卡顺序可能不同。','Same rewards, preset order.'));
  const status=node('small','',demo?t('演示回放 · 保存后可从设备分享','Demo replay · Save to share from your device'):
    t('保存后可从设备分享','Save the replay to share from your device'));
  status.setAttribute('role','status');
  const actions=node('div','box-actions');
  const save=link(t('保存视频','Save MP4'),url.href);
  save.download=name;
  save.classList.add('primary','realm-save');
  save.referrerPolicy='no-referrer';
  if (supports('8.0','downloadFile')) {
    save.onclick=e=>{
      try {
        native.downloadFile({url:url.href+'?download=1',file_name:name},ok=>{
          if (modal.open) status.textContent=ok?t('已请求下载，请在设备中查看','Download requested. Check your device.'):t('已取消下载','Download canceled');
        });
        e.preventDefault();
      } catch { /* The same click can still use the standard download link. */ }
    };
  }
  actions.append(save);
  const controller=new AbortController();
  let file,timeout;
  const fallback=()=>{status.textContent=t('请先保存视频，再从设备分享。','Save the video and share it from your device.');};
  if (canShareFile) {
    const share=button(t('准备分享','Prepare to share'),async()=>{
      if (!modal.open) return;
      if (!file) return prepare();
      video.pause();
      share.disabled=true;
      try { await navigator.share({files:[file]}); }
      catch (e) { if(e?.name!=='AbortError') fallback(); }
      finally { share.disabled=false; }
    },'btn realm-share');
    actions.append(share);
    // The browser needs a fresh tap to share the file. On metered or
    // slow connections, don't download an entire movie just to show Save.
    async function prepare(){
      share.disabled=true;
      share.textContent=t('准备中…','Preparing…');
      timeout=setTimeout(()=>controller.abort(),15000);
      try {
        const r=await fetch(url,{signal:controller.signal,mode:'same-origin',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'});
        if (r.status!==200 || r.headers.get('content-type')?.split(';')[0]!=='video/mp4' ||
            Number(r.headers.get('content-length'))>12000000) throw Error();
        const blob=await r.blob();
        if (controller.signal.aborted || !modal.open || !blob.size || blob.size>12000000) throw Error();
        file=new File([blob],name,{type:'video/mp4'});
        if (!navigator.canShare({files:[file]})) throw Error();
        share.textContent=t('系统分享','Share');
        share.disabled=false;
      } catch {
        controller.abort();
        file=null;
        share.remove();
        if(modal.open)fallback();
      } finally {clearTimeout(timeout)}
    }
    const connection=navigator.connection;
    if(!connection?.saveData && !/2g$/.test(connection?.effectiveType))void prepare();
  }
  const other=link(t('打开原视频','Open video'),url.href);
  other.target='_blank';
  other.rel='noopener noreferrer';
  other.className='realm-external';
  video.onerror=()=>{status.textContent=t('预览暂不可用，可尝试打开原视频。','Preview unavailable. Try opening the video.');};
  body.append(video,note,format,actions);
  if (supports('7.8','shareToStory')) body.append(button(t('分享到 Telegram 动态','Share to Telegram Story'),()=>{
    video.pause();
    try { native.shareToStory(url.href); } catch { fallback(); }
  },'btn realm-story'));
  body.append(status,other);
  modal.addEventListener('close',()=>{
    clearTimeout(timeout);
    controller.abort();
    file=null;
    video.onerror=null;
    video.pause();
    video.removeAttribute('src');
    video.load();
  },{once:true});
}
