// D-09 / D-14: Telegram Mini App launch parameters.
//
// Reads initData / start parameters from the launch URL only (hash first, then
// query) and from the Telegram client-injected `window.Telegram.WebApp` object.
// No external SDK or script is loaded and no CSP rule is changed. Values stay
// in page memory for the current lifetime: nothing here logs, persists, or
// rewrites them into a new URL.

function text(value) {
  return typeof value === 'string' ? value : '';
}

function browserEnv() {
  try {
    const win = typeof window !== 'undefined' ? window : globalThis;
    return {
      hash: typeof location !== 'undefined' ? location.hash : '',
      search: typeof location !== 'undefined' ? location.search : '',
      webApp: win?.Telegram?.WebApp ?? null,
    };
  } catch { return {hash: '', search: '', webApp: null}; }
}

// Read each view once, in precedence order. The fragment can contain both
// Telegram launch parameters and an app route query. Never cache credentials.
function launchViews(source) {
  const views = [];
  function add(value) {
    if (!value) return null;
    const params = new URLSearchParams(value);
    views.push(params);
    return params;
  }
  const hash = text(source.hash), search = text(source.search);
  const fragment = hash.replace(/^#/, '');
  if (fragment.includes('=')) add(fragment);
  const q = fragment.indexOf('?');
  const route = q < 0 ? null : add(fragment.slice(q + 1));
  // Keep the raw query for SKU selection. Telegram also accepts a second '?'.
  const query = search ? new URLSearchParams(search) : null;
  if (query) views.push(search.startsWith('??') ? new URLSearchParams(search.slice(1)) : query);
  return {views, hash, route, query};
}

function hasInitDataShape(value) {
  return /(?:^|&)(?:hash|signature)=/.test(value) && /(?:^|&)auth_date=/.test(value);
}

// `URLSearchParams` already decodes the outer URL encoding. Only decode further
// when the whole value still looks percent-encoded and the first pass did not
// yield initData key/value pairs; never double-decode a raw initData string
// (its `user=` JSON is intentionally percent-encoded and covered by the HMAC).
export function normalizeTelegramInitData(raw) {
  let value = text(raw).trim();
  if (!value) return '';
  if (hasInitDataShape(value)) return value;
  if (/%[0-9a-f]{2}/i.test(value)) {
    for (let i = 0; i < 2 && !hasInitDataShape(value); i += 1) {
      let next;
      try { next = decodeURIComponent(value); } catch { break; }
      if (next === value) break;
      value = next;
    }
  }
  // Only structurally plausible initData is treated as present. Junk in the
  // launch URL must not be sent as a credential (which the server would
  // correctly reject, blocking an otherwise valid wallet sign-in).
  return hasInitDataShape(value) ? value : '';
}

// Priority: `location.hash` tgWebAppData, `location.search` tgWebAppData,
// then the Telegram client-injected WebApp.initData. Empty when unavailable.
export function readTelegramInitData(env) {
  const source = env || browserEnv();
  return initFromViews(source, launchViews(source).views);
}

function initFromViews(source, views) {
  for (const params of views) {
    const value = normalizeTelegramInitData(params.get('tgWebAppData'));
    if (value) return value;
  }
  try {
    const direct = normalizeTelegramInitData(source.webApp?.initData);
    if (direct) return direct;
  } catch {}
  return '';
}

// D-14: launch start parameter used for invite attribution. Only explicit
// start-parameter slots are read here (not arbitrary query keys).
export function readTelegramStartParam(env, initDataOverride) {
  const source = env || browserEnv();
  return startParam(source, launchViews(source).views, initDataOverride);
}

function startParam(source, views, initDataOverride) {
  for (const key of ['tgWebAppStartParam', 'startapp', 'start']) {
    for (const params of views) {
      const value = text(params.get(key)).trim();
      if (value) return value;
    }
  }
  try {
    const unsafe = text(source.webApp?.initDataUnsafe?.start_param).trim();
    if (unsafe) return unsafe;
  } catch {}
  const initData = initDataOverride === undefined ? initFromViews(source, views) : text(initDataOverride);
  if (!initData) return '';
  try { return text(new URLSearchParams(initData).get('start_param')).trim(); }
  catch { return ''; }
}

// Parse one invite-shaped value accepted by the existing backend attribution
// routes. `invite_<code>` / `invite_<teamId>_<code>` are forwarded verbatim as
// `startapp` (parseStartAppParam parses them). A bare 6-char code is *not*
// accepted as startapp by the server, so it is sent as `ref` instead.
export function parseInviteParam(raw) {
  const value = text(raw).trim();
  if (!value || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) return null;
  const plain = /^(?:ref_)?([A-Z0-9]{6})$/i.exec(value);
  if (plain) {
    const code = plain[1].toUpperCase();
    return {code, startapp: null, ref: code};
  }
  const invite = /^(?:invite|i)_(?:(?:G|T|TM|TEAM)-[A-Z0-9-]+_)?([A-Z0-9]{6})$/i.exec(value);
  if (!invite) return null;
  const code = invite[1].toUpperCase();
  return {code, startapp: value.replace(/^i_/i, 'invite_'), ref: code};
}

// Returns the pending referral captured from the launch URL:
//   {code, startapp, ref, raw, source}
// startapp (when non-null) is the exact value to POST to the existing
// `/api/referral/attribution`; otherwise `ref`/`code` is used. `code` is also
// the `referrerId` value accepted by `/api/presale/intent`.
// Only the listed menu destinations can change the opening page. Keep
// explicit invite_ and ref_ codes separate from six-letter menu words.
const destinations=Object.freeze({
  round:'#/round', status:'#/round', warmup:'#/warmup', market:'#/market?tab=chests',
  vault:'#/rewards', profile:'#/rewards', claim:'#/rewards', boxes:'#/rewards?view=boxes',
  orders:'#/rewards?view=orders', trade:'#/market?tab=trade&view=buy', sell:'#/market?tab=trade&view=sell',
  history:'#/market?tab=trade&view=orders', fusion:'#/market?tab=fusion', team:'#/team', rules:'#/rules'
});
export function botDestination(value) {
  const key=text(value).replace(/^a9_/,'');
  if (/^round_[0-9]{1,10}$/.test(key)) return destinations.round;
  return Object.hasOwn(destinations,key) ? destinations[key] : null;
}
function referral(start, target, {hash, route, views}) {
  if (start && target) return {code:target.ref,ref:target.ref,startapp:null,raw:start,source:'startparam'};
  // A malformed or ambiguous chest link must not bind an unrelated first inviter.
  if (/^(assist|shop)_/.test(start)) return null;
  if (!start && /^#\/(rewards|market)\?/.test(hash)) {
    if (route?.has('chestId') || route?.has('sku')) {
      const ref = target?.ref;
      return ref ? {code:ref,ref,startapp:null,raw:ref,source:'ref'} : null;
    }
  }
  const parsedStart = botDestination(start) ? null : parseInviteParam(start);
  if (parsedStart) return {...parsedStart, raw: start, source: 'startparam'};
  for (const key of ['ref', 'referrerId']) {
    for (const params of views) {
      const value = text(params.get(key)).trim();
      if (codePattern.test(value)) return {...parseInviteParam(value), raw: value, source: 'ref'};
    }
  }
  return null;
}

// Build shareable invite links from the server-provided invite code and the
// configured public bot handle. The Telegram link matches the existing
// `/start invite_<code>` / `startapp=invite_<code>` attribution grammar.
// Without a valid bot handle the web link is used (it prefills/auto-binds the
// same code through the existing `ref` attribution path).
export function buildInviteLinks({code, botHandle} = {}) {
  const value = text(code).trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(value)) return null;
  const handle = text(botHandle).trim().replace(/^@+/, '');
  const telegram = /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(handle)
    ? `https://t.me/${handle}?startapp=invite_${value}` : null;
  const web = `https://a9.lat/#/team?ref=${encodeURIComponent(value)}`;
  return {code: value, telegram, web, link: telegram || web};
}

// Use a single Telegram-safe start parameter. Only the six-character referral
// is sent to attribution. Chest targets never enter the sign-in or payment payload.
const chestPattern = /^ch_[0-9a-f]{12}$/;
const skuPattern = /^chest_(?:v3_(?:bronze|diamond|gold|legendary|singularity|resonance|shift|prism|pulse[23]|resonance[23]|shift[23]|prism[23])|bronze|silver|gold|platinum|diamond|legendary)$/;
const codePattern = /^[A-Za-z0-9]{6}$/;
export function chestLink({surface,code,chestId,skuId} = {}) {
  if (!['web','mini'].includes(surface) || !codePattern.test(text(code)) ||
      (chestId != null) === (skuId != null)) return null;
  const ref = code.toUpperCase();
  const assist = chestId != null;
  if (assist ? !chestPattern.test(text(chestId)) : !skuPattern.test(text(skuId))) return null;
  const param = assist ? 'assist_'+chestId : 'shop_'+skuId;
  const path = assist ? 'rewards?chestId='+chestId : 'market?sku='+skuId;
  return surface === 'mini' ? 'https://t.me/A9_TonBot?startapp='+param+'_'+ref
    : 'https://a9.lat/#/'+path+'&ref='+ref;
}

function chestTarget(start) {
  const match = /^(assist|shop)_([a-z0-9_]+)_([A-Za-z0-9]{6})$/.exec(start);
  if (!match) return null;
  const [,kind,id,code] = match;
  if (kind === 'assist' && chestPattern.test(id)) return {chestId:id,ref:code.toUpperCase()};
  if (kind === 'shop' && skuPattern.test(id)) return {skuId:id,ref:code.toUpperCase()};
  return null;
}

// This is the cross-app grammar only. Manual A9 squad IDs keep their existing rules.
export const reportId = /^(?:G|T|TM|TEAM)-[A-Z0-9-]{1,32}$/;
// null = regular visit, '' = ambiguous/invalid invitation. Inspect the raw
// fragment before the router flattens repeated keys into a single value.
export function teamInvite(source = browserEnv(), {hash,route,views} = launchViews(source)) {
  if (!views.some(params=>params.has('teamId'))) return null;
  if (!route || hash!=='#/team?teamId='+route.get('teamId') || route.size!==1 ||
      startParam(source,views) || !reportId.test(route.get('teamId')) || views.some(params=>params!==route && params.has('teamId')) ||
      views.some(params=>['ref','referrerId','sku','chestId','start','startapp','tgWebAppStartParam'].some(key=>params.has(key)))) return '';
  return route.get('teamId');
}

export function readLaunch(env, initDataOverride) {
  const source = env || browserEnv();
  const launch = launchViews(source);
  if (teamInvite(source,launch) !== null) return {target:null,pendingReferral:null};
  const start = startParam(source, launch.views, initDataOverride);
  const target = start ? chestTarget(start) : routeTarget(launch);
  return {target, pendingReferral:referral(start, target, launch)};
}

export const readChestLaunch = (env, initDataOverride) => readLaunch(env, initDataOverride).target;
export const readLaunchReferral = (env, initDataOverride) => readLaunch(env, initDataOverride).pendingReferral;

function routeTarget({hash, route, query}) {
  const match = /^#\/(rewards|market)\?([^#]+)$/.exec(hash);
  if (!match && (!hash.startsWith('#/') || hash==='#/market')) {
    const ids = query?.getAll('sku') || [];
    if (ids.length===1 && skuPattern.test(ids[0])) return {skuId:ids[0],ref:null};
  }
  if (!match) return null;
  const key = match[1] === 'rewards' ? 'chestId' : 'sku';
  const ids = route.getAll(key), codes = route.getAll('ref');
  if (ids.length !== 1 || codes.length > 1 || (codes.length && !codePattern.test(codes[0]))) return null;
  const ref = codes[0]?.toUpperCase() || null;
  if (key === 'chestId' && chestPattern.test(ids[0])) return {chestId:ids[0],ref};
  if (key === 'sku' && skuPattern.test(ids[0])) return {skuId:ids[0],ref};
  return null;
}
