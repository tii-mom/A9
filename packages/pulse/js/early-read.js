// Classic head script. Hand both reads to the application once, or discard them together.
(() => {
  const key = Symbol.for('a9.pulse.early');
  if (document.hidden || key in document) return;
  // Squad is static. The full router still decides which view to open.
  if (/^#\/(?:team|squad|leaderboard)(?:[/?#]|$)/.test(window.location?.hash)) return;
  // Prioritize the fan atlas only on Quest. Other tabs use different art.
  if (document.head && /^(?:#\/?(?:round(?:[/?].*)?)?)?$/.test(window.location?.hash || '')) {
    const art = document.createElement('link');
    Object.assign(art, {rel:'preload', as:'image', type:'image/webp', fetchPriority:'high',
      href:document.currentScript?.dataset.art || './foil/crystal.webp'});
    document.head.append(art);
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
    if (!response.ok || response.redirected) return {failure:response};
    return { body: await response.json(), receivedAt: Date.now() };
  }
  // Keep both outcomes so a fast 503 cannot hide a concurrent Retry-After.
  const result = Promise.allSettled([read('/api/config'), read('/api/rounds')]);
  const pair = document[key] = { controller, started, result };
  // Only a rendering hint. All outcomes must still pass public-data checks.
  result.then(()=>{ pair.settled = true; });
})();
