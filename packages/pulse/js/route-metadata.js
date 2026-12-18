// Shared route metadata for the demo (boot.js) and read-only site (live.js).
// Keep this file a classic-script-compatible side-effect module.
(function (global) {
  if (global.__A9_ROUTE_METADATA__) return;

const ROUTE_ALIASES = Object.freeze({
  'top':                 Object.freeze({ target: '/round' }),
  'observatory':         Object.freeze({ target: '/round' }),
  'unlock':              Object.freeze({ target: '/rules' }),
  'allocation':          Object.freeze({ target: '/rules' }),
  'ecosystem':           Object.freeze({ target: '/rules' }),
  'sandbox':             Object.freeze({ target: '/rules' }),
  'wallet-guide':        Object.freeze({ target: '/rules' }),
  '/quest':               Object.freeze({ target: '/round' }),
  '/vault':               Object.freeze({ target: '/rewards' }),
  '/squad':               Object.freeze({ target: '/team' }),
  '/help':                Object.freeze({ target: '/rules' }),
  '/challenge':           Object.freeze({ target: '/round' }),
  '/claim':               Object.freeze({ target: '/rewards' }),
  '/renew':               Object.freeze({ target: '/settings' }),
  '/ledger':              Object.freeze({ target: '/records', defaultQuery: Object.freeze({ type: 'ledger' }) }),
  '/internal/records':    Object.freeze({ target: '/records', defaultQuery: Object.freeze({ type: 'market' }) }),
  '/risk/matrix':         Object.freeze({ target: '/rules', anchor: 'matrix' }),
  '/risk/audit':          Object.freeze({ target: '/rules', anchor: 'audit' }),
  '/warmup':              Object.freeze({ target: '/round', defaultQuery: Object.freeze({ stage: 'warmup' }) }),
  '/warmup/rank':         Object.freeze({ target: '/round', defaultQuery: Object.freeze({ stage: 'warmup' }) }),
  '/observation/records': Object.freeze({ target: '/round', defaultQuery: Object.freeze({ stage: 'charge' }) }),
  '/leaderboard':         Object.freeze({ target: '/team' }),
  '/gallery':             Object.freeze({ target: '/profile' }),
  '/internal/market':     Object.freeze({ target: '/market' }),
  '/team/profile':        Object.freeze({ target: '/team' }),
});

  const ROUTE_META = Object.freeze({
    '/round': Object.freeze({ path: '/round', shell: 'tab', tab: 'round' }),
    '/rewards': Object.freeze({ path: '/rewards', shell: 'tab', tab: 'rewards' }),
    '/market': Object.freeze({ path: '/market', shell: 'tab', tab: 'market' }),
    '/market/history': Object.freeze({ path: '/market/history', shell: 'stack', tab: 'market' }),
    '/team': Object.freeze({ path: '/team', shell: 'stack', tab: 'team' }),
    '/profile': Object.freeze({ path: '/profile', shell: 'stack', tab: 'round' }),
    '/records': Object.freeze({ path: '/records', shell: 'stack', tab: 'round' }),
    '/rules': Object.freeze({ path: '/rules', shell: 'stack', tab: 'round' }),
    '/settings': Object.freeze({ path: '/settings', shell: 'stack', tab: 'round' }),
    '/team/invite': Object.freeze({ path: '/team/invite', shell: 'stack', tab: 'team' }),
    '/team/bind-tg': Object.freeze({ path: '/team/bind-tg', shell: 'stack', tab: 'team' }),
    '/challenge/confirm': Object.freeze({ path: '/challenge/confirm', shell: 'stack', tab: 'round' }),
    '/proof': Object.freeze({ path: '/proof', shell: 'stack', tab: 'round' }),
    '/challenge/success': Object.freeze({ path: '/challenge/success', shell: 'stack', tab: 'round' }),
  });
  const notFound = Object.freeze({ path: '/404', shell: 'stack', tab: 'round' });

function splitHashParts(rawPath) {
  const incoming = String(rawPath || '/round').replace(/^#/, '') || '/round';
  const telegramLaunch = incoming.startsWith('tgWebApp')
    && new URLSearchParams(incoming).has('tgWebAppData');
  if (telegramLaunch) {
    return { telegramLaunch: true, clean: '/round', queryStr: '', query: {}, anchor: '' };
  }
  const anchorIdx = incoming.indexOf('#');
  const beforeAnchor = anchorIdx >= 0 ? incoming.slice(0, anchorIdx) : incoming;
  const anchor = anchorIdx >= 0 ? incoming.slice(anchorIdx + 1) : '';
  const qIdx = beforeAnchor.indexOf('?');
  const clean = qIdx >= 0 ? (beforeAnchor.slice(0, qIdx) || '/round') : (beforeAnchor || '/round');
  const queryStr = qIdx >= 0 ? beforeAnchor.slice(qIdx + 1) : '';
  const query = queryStr ? Object.fromEntries(new URLSearchParams(queryStr).entries()) : {};
  return { telegramLaunch: false, clean, queryStr, query, anchor };
}

function findAliasSpec(cleanPath) {
  if (Object.prototype.hasOwnProperty.call(ROUTE_ALIASES, cleanPath)) {
    return ROUTE_ALIASES[cleanPath];
  }
  // 兼容带参数的旧图鉴深链：/gallery/:id → /profile
  if (cleanPath.startsWith('/gallery/')) {
    return ROUTE_ALIASES['/gallery'];
  }
  return null;
}

/**
 * 解析旧路由别名：仅命中 ROUTE_ALIASES 时返回规范重定向目标（保留 query 与锚点）；
 * 规范路径和 Telegram 启动片段返回 null，保证绝无重定向自循环。
 */
function resolveRouteAlias(rawPath) {
  const { telegramLaunch, clean, queryStr, anchor } = splitHashParts(rawPath);
  if (telegramLaunch) return null;
  const spec = findAliasSpec(clean);
  if (!spec) return null;

  const mergedParams = new URLSearchParams();
  if (spec.defaultQuery) {
    for (const [k, v] of Object.entries(spec.defaultQuery)) {
      mergedParams.set(k, String(v));
    }
  }
  if (queryStr) {
    for (const [k, v] of new URLSearchParams(queryStr).entries()) {
      mergedParams.set(k, v);
    }
  }
  const finalAnchor = anchor || spec.anchor || '';
  const qs = mergedParams.toString();
  const targetPath = `${spec.target}${qs ? `?${qs}` : ''}${finalAnchor ? `#${finalAnchor}` : ''}`;
  return {
    from: clean,
    target: spec.target,
    to: `#${targetPath}`,
    fullPath: targetPath,
    anchor: finalAnchor,
  };
}


  function matchRouteMeta(rawPath) {
    const parts0 = splitHashParts(rawPath);
    let clean = parts0.clean;
    let query = { ...parts0.query };
    let anchor = parts0.anchor;
    const aliasSpec = parts0.telegramLaunch ? null : findAliasSpec(clean);
    if (aliasSpec) {
      clean = aliasSpec.target;
      if (aliasSpec.defaultQuery) query = { ...aliasSpec.defaultQuery, ...query };
      if (!anchor && aliasSpec.anchor) anchor = aliasSpec.anchor;
    }
    const exact = Object.prototype.hasOwnProperty.call(ROUTE_META, clean) ? ROUTE_META[clean] : null;
    if (exact) return { route: exact, param: null, query, anchor };
    const parts = clean.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const prefix = '/' + parts.slice(0, -1).join('/');
      const hit = Object.prototype.hasOwnProperty.call(ROUTE_META, prefix) ? ROUTE_META[prefix] : null;
      if (hit) return { route: hit, param: parts[parts.length - 1], query, anchor };
    }
    if (clean === '/') return { route: ROUTE_META['/round'], param: null, query, anchor };
    return { route: notFound, param: null, query, anchor };
  }

  global.__A9_ROUTE_METADATA__ = Object.freeze({ ROUTE_ALIASES, ROUTE_META, matchRouteMeta, resolveRouteAlias });
})(globalThis);
