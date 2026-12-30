import './route-metadata.js';

function route(hash=location.hash){
  const {route:{path,tab},query,param}=globalThis.__A9_ROUTE_METADATA__.matchRouteMeta(hash);
  const view=tab==='team'||['/proof','/records','/challenge/success'].includes(path)?'rewards':tab;
  return {view,query,param,path,tab:tab==='team'?'round':view};
}

const loaders={
  rewards:()=>Promise.all([import('./account.js'),load('market')]).then(([account,market])=>({...account,paintBoxes:market.paintBoxes})),
  market(){
    const css=document.createElement('link');
    css.rel='stylesheet';
    css.href='./market.css?v='+(document.documentElement.dataset.assets||'9');
    const ready=new Promise((resolve,reject)=>{
      css.onload=resolve;
      css.onerror=reject;
      document.head.append(css);
    });
    return Promise.all([import('./market.js'),ready]).then(([module])=>module).catch(error=>{
      css.remove();
      throw error;
    });
  }
};
const pending={};
function load(view){
  return pending[view]??=loaders[view]().catch(error=>{delete pending[view]; throw error});
}

const app = document.querySelector('#app');
const params = new URLSearchParams(location.search);
const english = params.get('lang')==='en';
const blocked = params.getAll('mode').some(mode => mode !== 'demo') ||
  window.__A9_CONFIG__?.lockMode === true || window.__A9_CONFIG__?.mode === 'live';
if (blocked) {
  app.innerHTML = english ? '<div class="empty"><h2>Demo only</h2><p>Live mode is unavailable. No wallet or funds were loaded.</p></div>' : '<div class="empty"><h2>此预览仅提供演示</h2><p>实盘模式不可用，未加载钱包或余额。</p></div>';
} else {
  try {
    const {view,tab,path,query}=route();
    const chests=view==='market' && path!=='/market/history' && (!query.tab || query.tab==='chests');
    const hero=chests?'chests/realm-0':view==='round'?'foil/crystal':view==='rewards' &&
      (tab==='round'?'foil/crest':'foil/mint');
    if (view==='rewards') load(view).catch(()=>{});
    if (hero) {
      const art=document.createElement('link');
      const ext=chests||view==='round'?'webp':'avif';
      Object.assign(art,{rel:'preload',as:'image',type:'image/'+ext,fetchPriority:chests?'high':'auto',href:'./'+hero+'.'+ext});
      document.head.append(art);
    }
    if (view==='market') load(view).catch(()=>{});
    const { start } = await import('./main.js');
    start(route,load);
  } catch (error) {
    console.error(error);
    app.innerHTML = english ? '<div class="empty">Unable to load the preview. <button class="btn">Try again</button></div>' : '<div class="empty">预览加载失败 <button class="btn">重新加载</button></div>';
    app.querySelector('button').onclick = () => location.reload();
  }
}
