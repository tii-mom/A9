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

function addParams(views, raw) {
  let value = text(raw).replace(/^#/, '');
  if (!value) return;
  try { views.push(new URLSearchParams(value)); } catch {}
  const q = value.indexOf('?');
  if (q >= 0) {
    try { views.push(new URLSearchParams(value.slice(q + 1))); } catch {}
  }
}

// Hash may be a plain Telegram launch fragment (`#tgWebAppData=...&...`) or an
// app route with a query (`#/team?ref=CODE`). Both shapes are inspected.
function hashViews(hash) {
  const views = [];
  addParams(views, hash);
  return views;
}

function searchViews(search) {
  const views = [];
  const value = text(search).replace(/^\?/, '');
  if (!value) return views;
  try { views.push(new URLSearchParams(value)); } catch {}
  return views;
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
  for (const params of hashViews(source.hash)) {
    const value = normalizeTelegramInitData(params.get('tgWebAppData'));
    if (value) return value;
  }
  for (const params of searchViews(source.search)) {
    const value = normalizeTelegramInitData(params.get('tgWebAppData'));
    if (value) return value;
  }
  try {
    const direct = normalizeTelegramInitData(source.webApp?.initData);
    if (direct) return direct;
  } catch {}
  return '';
}

function initDataParam(initData, key) {
  const value = text(initData);
  if (!value) return '';
  try {
    const params = new URLSearchParams(value);
    return text(params.get(key)).trim();
  } catch { return ''; }
}

// D-14: launch start parameter used for invite attribution. Only explicit
// start-parameter slots are read here (not arbitrary query keys).
export function readTelegramStartParam(env, initDataOverride) {
  const source = env || browserEnv();
  for (const key of ['tgWebAppStartParam', 'startapp', 'start']) {
    for (const params of hashViews(source.hash)) {
      const value = text(params.get(key)).trim();
      if (value) return value;
    }
    for (const params of searchViews(source.search)) {
      const value = text(params.get(key)).trim();
      if (value) return value;
    }
  }
  try {
    const unsafe = text(source.webApp?.initDataUnsafe?.start_param).trim();
    if (unsafe) return unsafe;
  } catch {}
  const initData = initDataOverride === undefined ? readTelegramInitData(source) : initDataOverride;
  return initDataParam(initData, 'start_param');
}

// Parse one invite-shaped value accepted by the existing backend attribution
// routes. `invite_<code>` / `invite_<teamId>_<code>` are forwarded verbatim as
// `startapp` (parseStartAppParam parses them). A bare 6-char code is *not*
// accepted as startapp by the server, so it is sent as `ref` instead.
export function parseInviteParam(raw) {
  const value = text(raw).trim();
  if (!value || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) return null;
  if (/^[A-Z0-9]{6}$/i.test(value)) {
    const code = value.toUpperCase();
    return {code, startapp: null, ref: code};
  }
  const invite = value.match(/^(?:invite|i)_(.+)$/i);
  if (invite) {
    const rest = invite[1];
    const team = rest.match(/^((?:G|T|TM|TEAM)-[A-Za-z0-9-]+)_([A-Z0-9]{6})$/i);
    const code = team ? team[2].toUpperCase() : (/^[A-Z0-9]{6}$/i.test(rest) ? rest.toUpperCase() : null);
    if (!code) return null;
    return {code, startapp: value.replace(/^i_/i, 'invite_'), ref: code};
  }
  const prefixed = value.match(/^ref_([A-Z0-9]{6})$/i);
  if (prefixed) {
    const code = prefixed[1].toUpperCase();
    return {code, startapp: null, ref: code};
  }
  return null;
}

// Returns the pending referral captured from the launch URL:
//   {code, startapp, ref, raw, source}
// startapp (when non-null) is the exact value to POST to the existing
// `/api/referral/attribution`; otherwise `ref`/`code` is used. `code` is also
// the `referrerId` value accepted by `/api/presale/intent`.
export function readLaunchReferral(env, initDataOverride) {
  const source = env || browserEnv();
  const start = readTelegramStartParam(source, initDataOverride);
  const target = chestTarget(start);
  if (target) return {code:target.ref,ref:target.ref,startapp:null,raw:start,source:'startparam'};
  // A malformed or ambiguous chest link must not bind an unrelated first inviter.
  if (/^(assist|shop)_/.test(start)) return null;
  if (!start && /^#\/(rewards|market)\?/.test(text(source.hash))) {
    const query = new URLSearchParams(source.hash.slice(source.hash.indexOf('?')+1));
    if (query.has('chestId') || query.has('sku')) {
      const ref = readChestLaunch(source,initDataOverride)?.ref;
      return ref ? {code:ref,ref,startapp:null,raw:ref,source:'ref'} : null;
    }
  }
  const parsedStart = parseInviteParam(start);
  if (parsedStart) return {...parsedStart, raw: start, source: 'startparam'};
  for (const key of ['ref', 'referrerId']) {
    for (const params of hashViews(source.hash)) {
      const value = text(params.get(key)).trim();
      const parsed = parseInviteParam(value);
      if (parsed && /^[A-Z0-9]{6}$/i.test(value)) return {...parsed, raw: value, source: 'ref'};
    }
    for (const params of searchViews(source.search)) {
      const value = text(params.get(key)).trim();
      const parsed = parseInviteParam(value);
      if (parsed && /^[A-Z0-9]{6}$/i.test(value)) return {...parsed, raw: value, source: 'ref'};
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
const skuPattern = /^chest_(bronze|silver|gold|platinum|diamond|legendary)$/;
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

export function readChestLaunch(env, initDataOverride) {
  const source = env || browserEnv();
  const start = readTelegramStartParam(source,initDataOverride);
  if (start) return chestTarget(start);
  const hash = text(source.hash);
  const match = /^#\/(rewards|market)\?([^#]+)$/.exec(hash);
  if (!match && (!hash.startsWith('#/') || hash==='#/market')) {
    const ids = new URLSearchParams(text(source.search)).getAll('sku');
    if (ids.length===1 && skuPattern.test(ids[0])) return {skuId:ids[0],ref:null};
  }
  if (!match) return null;
  const params = new URLSearchParams(match[2]);
  const key = match[1] === 'rewards' ? 'chestId' : 'sku';
  const ids = params.getAll(key), codes = params.getAll('ref');
  if (ids.length !== 1 || codes.length > 1 || (codes.length && !codePattern.test(codes[0]))) return null;
  const ref = codes[0]?.toUpperCase() || null;
  if (key === 'chestId' && chestPattern.test(ids[0])) return {chestId:ids[0],ref};
  if (key === 'sku' && skuPattern.test(ids[0])) return {skuId:ids[0],ref};
  return null;
}
