// Classic head script. Hand both reads to the application once, or discard them together.
(() => {
  const key = Symbol.for('a9.pulse.early');
  if (document.hidden || key in document) return;
  // Squad is static. The full router still decides which view to open.
  if (/^#\/(?:team|squad|leaderboard)(?:[/?#]|$)/.test(window.location?.hash)) return;
  if (document.head) {
    const art = document.createElement('link');
    Object.assign(art, {rel:'preload', as:'image', type:'image/avif', fetchPriority:'low', href:'./foil/round.avif'});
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
    if (!response.ok || response.redirected) {
      throw Object.assign(Error('read'), {
        code: !response.redirected && response.status === 503 ? 'SERVICE_NOT_READY' : 'API_UNAVAILABLE',
      });
    }
    return { body: await response.json(), receivedAt: Date.now() };
  }
  const result = Promise.all([read('/api/config'), read('/api/rounds')]);
  result.catch(() => {}); // The consumer may start after a rejected read.
  document[key] = { controller, started, result };
})();
