// Shared route metadata for the demo (boot.js) and read-only site (live.js).
// Keep this file a classic-script-compatible side-effect module.
(function (global) {
  if (global.__A9_ROUTE_METADATA__) return;

  // Share immutable destinations across equivalent historical links.
  const {freeze,hasOwn} = Object;
  const round = freeze({target:'/round'});
  const rules = freeze({target:'/rules'});
  const team = freeze({target:'/team'});
  const vault = freeze({target:'/rewards'});
  const warmup = freeze({target:'/round',defaultQuery:freeze({stage:'warmup'})});
  const ROUTE_ALIASES = freeze({
    top:round, observatory:round, '/quest':round, '/challenge':round,
    unlock:rules, allocation:rules, ecosystem:rules, sandbox:rules, 'wallet-guide':rules, '/help':rules,
    '/vault':vault, '/claim':vault, '/squad':team, '/leaderboard':team, '/team/profile':team,
    '/renew':freeze({target:'/settings'}),
    '/ledger':freeze({target:'/records',defaultQuery:freeze({type:'ledger'})}),
    '/internal/records':freeze({target:'/records',defaultQuery:freeze({type:'market'})}),
    '/risk/matrix':freeze({target:'/rules',anchor:'matrix'}),
    '/risk/audit':freeze({target:'/rules',anchor:'audit'}),
    '/warmup':warmup, '/warmup/rank':warmup,
    '/observation/records':freeze({target:'/round',defaultQuery:freeze({stage:'charge'})}),
    '/gallery':freeze({target:'/profile'}),
    '/internal/market':freeze({target:'/market'}),
  });

  const routes = {};
  function register(path,tab='round',shell='stack') {
    routes[path] = freeze({path,shell,tab});
  }
  for (const tab of ['round','rewards','market']) register('/'+tab,tab,'tab');
  register('/market/history','market');
  for (const path of ['/team','/team/invite','/team/bind-tg']) register(path,'team');
  for (const path of ['/profile','/records','/rules','/settings','/challenge/confirm','/proof','/challenge/success']) register(path);
  const ROUTE_META = freeze(routes);
  const notFound = freeze({path:'/404',shell:'stack',tab:'round'});

  // Resolve the old path, defaults and fragment once for both consumers.
  // Telegram launch data must never enter a query or a redirect.
  function parseRoute(rawPath) {
    const incoming = String(rawPath || '').replace(/^#/, '');
    if (incoming.startsWith('tgWebApp') && new URLSearchParams(incoming).has('tgWebAppData'))
      return {clean:'/round',anchor:''};
    const [,path,query,fragment] = /^([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(incoming);
    const from = path || '/round';
    const key = from.startsWith('/gallery/') ? '/gallery' : from;
    const alias = hasOwn(ROUTE_ALIASES,key) ? ROUTE_ALIASES[key] : null;
    let params;
    if (alias?.defaultQuery || (alias && query)) {
      params = new URLSearchParams(alias.defaultQuery);
      if (query) for (const [k,v] of new URLSearchParams(query)) params.set(k,v);
    } else if (query) params = new URLSearchParams(query);
    return {from,alias,clean:alias?.target || from,params,anchor:fragment || alias?.anchor || ''};
  }

  function resolveRouteAlias(rawPath) {
    const {from,alias,clean,params,anchor} = parseRoute(rawPath);
    if (!alias) return null;
    const qs = params?.toString();
    const fullPath = clean + (qs ? '?'+qs : '') + (anchor ? '#'+anchor : '');
    return {from,target:clean,to:'#'+fullPath,fullPath,anchor};
  }

  function matchRouteMeta(rawPath) {
    const {clean,params,anchor} = parseRoute(rawPath);
    const query = params ? Object.fromEntries(params) : {};
    const exact = hasOwn(ROUTE_META, clean) ? ROUTE_META[clean] : null;
    if (exact) return { route: exact, param: null, query, anchor };
    const parts = clean.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const prefix = '/' + parts.slice(0, -1).join('/');
      const hit = hasOwn(ROUTE_META, prefix) ? ROUTE_META[prefix] : null;
      if (hit) return { route: hit, param: parts[parts.length - 1], query, anchor };
    }
    if (clean === '/') return { route: ROUTE_META['/round'], param: null, query, anchor };
    return { route: notFound, param: null, query, anchor };
  }

  global.__A9_ROUTE_METADATA__ = freeze({ ROUTE_ALIASES, ROUTE_META, matchRouteMeta, resolveRouteAlias });
})(globalThis);
