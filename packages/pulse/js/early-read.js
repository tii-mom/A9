// Classic head script. Hand both reads to the application once, or discard them together.
(() => {
  const key = Symbol.for('a9.pulse.early');
  if (key in document) return;
  const {hash = '', search = ''} = window.location || {};
  const query = new URLSearchParams(search);
  const transactionArt = document.currentScript?.dataset.art;
  const mini = transactionArt && 'mini' in document.documentElement.dataset;
  // Match live.js before the first paint. Its theme controller takes over
  // after startup, but the dark accent sheet can arrive ahead of that module.
  if (query.get('lang') === 'en') document.documentElement.lang = 'en';
  if (query.get('theme') === 'light') {
    document.documentElement.dataset.theme = 'light';
    document.querySelector('meta[name=theme-color]').content = '#f4f7f4';
    // Keep the sheet attached. Changing disabled during a fetch can leave
    // the browser applying dark rules on a light page after the load.
    if (transactionArt) {
      const watch = new MutationObserver(() => {
        const accent = document.querySelector('link[data-finish]');
        if (!accent) return;
        watch.disconnect();
        accent.media = 'not all';
      });
      watch.observe(mini ? document.documentElement : document.head, {childList:true,subtree:!!mini});
    }
  }
  // A failed entry module cannot render its own error. Replace only the
  // initial placeholder, never an active view or a recovery notice.
  function failed({target}) {
    if (target.tagName !== 'SCRIPT' || target.type !== 'module' || new URL(target.src).pathname !== '/live.js') return;
    const pending = document.querySelector('#app > .tx-quest[data-pending], #app > .loading');
    if (!pending) return;
    const en = document.documentElement.lang === 'en';
    const panel = document.createElement('div');
    panel.className = 'empty';
    panel.setAttribute('role','alert');
    const retry = document.createElement('button');
    retry.className = 'btn primary';
    retry.textContent = en ? 'Reload A9' : '重新加载 A9';
    retry.addEventListener('click', () => window.location.reload());
    panel.append(en ? 'Page failed to load. ' : '页面加载失败。',retry);
    pending.replaceWith(panel);
  }
  document.addEventListener('error',failed,true);
  window.addEventListener('load',()=>document.removeEventListener('error',failed,true),{once:true});
  if (document.hidden || globalThis.navigator?.onLine === false) return;
  // Only the read-only Squad is static. Transaction pages need referral data.
  if (!transactionArt && /^#\/(?:team|squad|leaderboard)(?:[/?#]|$)/.test(hash)) return;
  // A bare launch with a SKU or Telegram parameter can lead directly to
  // the market or vault. Let the full router choose the art in that case.
  const launch = !hash && ['sku','start','startapp','tgWebAppStartParam','tgWebAppData'].some(k => query.has(k));
  if (document.head && !launch && /^(?:#\/?(?:round(?:[/?].*)?)?)?$/.test(hash)) {
    const art = document.createElement('link');
    // The split-sheet transaction build can draw all five tiers from one
    // module. Older hosts and the read-only shell still use native images.
    const lightweight = !!document.currentScript?.dataset.rare;
    Object.assign(art, lightweight ?
      {rel:'modulepreload',href:'./box-film/scenes.js'+(document.documentElement.dataset.worlds?'?v='+document.documentElement.dataset.worlds:''),fetchPriority:'high'} :
      {rel:'preload', as:'image', type:'image/webp', fetchPriority:'high',
      href:transactionArt || './foil/crystal.webp'});
    if(lightweight) art.onload=()=>{
      if(!document.hidden && window.location.hash===hash && !document.querySelector('.tx-quest .emblem'))
        import(art.href).then(s=>s.warmFan()).catch(()=>{});
    };
    function decode() {
      if (lightweight || !transactionArt || typeof Image!=='function') return;
      const sheet = new Image();
      sheet.src = art.href;
      sheet.decode?.().catch(() => {});
    }
    // Use the document request's observed wait, including connection setup.
    // On a cache hit or unknown timing keep the parallel fast path.
    const nav=mini && performance.getEntriesByType?.('navigation')[0];
    if (nav && nav.responseStart-nav.fetchStart>40) {
      // Give the shell and controls a head start. CSS is also a native
      // fallback if the preload is unsupported, cached, or interrupted.
      const styles=document.querySelector('link[as=style]');
      const preload=()=>{
        if (document.hidden || navigator.onLine===false || window.location.hash!==hash) return;
        if(!lightweight)art.onload=()=>{ if (!document.querySelector('.tx-quest .emblem')) decode(); };
        document.head.append(art);
      };
      if (styles) styles.onload=styles.onerror=preload;
      else preload();
    } else {
      document.head.append(art);
      decode();
    }
  }
  const controller = new AbortController();
  const { signal } = controller;
  const started = performance.now();
  const cancel = () => {
    document[key] = null;
    controller.abort();
  };
  const timer = setTimeout(cancel, 8000);
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  document.addEventListener('visibilitychange', cancel, { signal });
  window.addEventListener('pagehide', cancel, { signal });
  window.addEventListener('offline', cancel, { signal });
  window.addEventListener('hashchange', () => { if (document[key]) cancel(); }, { signal });
  async function read(path) {
    const response = await fetch(path, {
      method: 'GET', mode: 'same-origin', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      cache: 'no-store', headers: { Accept: 'application/json' }, signal,
    });
    if (!response.redirected && (response.status===429 || response.status===503 && response.headers.has('retry-after'))) {
      // Keep just the server's deadline hint if the pair is interrupted before the module takes it.
      (document[Symbol.for('a9.pulse.retry')] ??= []).push([response.headers.get('retry-after'),Date.now()]);
    }
    if (!response.ok || response.redirected) return {failure:response};
    return { body: await response.json(), receivedAt: Date.now(), receivedMono:performance.now(), age:response.headers?.get('age') };
  }
  // Keep both outcomes so a fast 503 cannot hide a concurrent Retry-After.
  const result = Promise.allSettled([read('/api/config'), read('/api/rounds')]);
  const pair = document[key] = { controller, started, result };
  // Only a rendering hint. All outcomes must still pass public-data checks.
  result.then(()=>{ pair.settled = true; });
})();
