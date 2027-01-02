import {firstSnapshot} from './first-clock.js';
import {isBlind} from './blind-box.js';
import {POOL_SKUS,BLIND_CHEST_HISTORY,REALM_S53_SKUS,BLIND_CHEST_TIERS,BLIND_CHEST_VERSION} from '../../../backend/src/paid-chest-rewards.mjs';
// Public reads only. Amounts use A9 raw units, GRAM nano or USD E8. Dates use milliseconds.
const terminal = new Set(['SUCCEEDED', 'FAILED_PERMANENT', 'TECHNICAL_ABORTED']);
const minimumHits = 8;
const preparationUI = typeof __A9_TRANSACTION_UI__ === 'undefined' || __A9_TRANSACTION_UI__;
let latestRead = 0;

// Keep the shared v17 testnet preview. Mainnet must identify the reviewed C contracts.
function matchesProtocol(config) {
  const version = config.protocolVersion;
  if (config.stakeProtocolVersion !== version) return false;
  if (version === 'v17.5') {
    return config.serviceVersion === '17.5.0' && config.ticketStorageBits === 1018
      && config.ticketFieldCount === 10 && config.scheduledRounds === 2435
      && typeof config.contracts?.roundController === 'string' && config.contracts.roundController.trim().length > 0
      && config.contractCodeHashes?.roundController === '64df8bd5d023739db055679df7fbd951d7d8c68faa7c4d131daaf0abd24e129f'
      && config.contractCodeHashes.stakeTicket === '512ee065d7533827a579224f6612902c9959379bb81c9420858df94e1c7cb057';
  }
  if (config.network !== 'testnet') return false;
  if (version === 'v17') return true;
  return (version === 'v17.4-c' || version === 'v17.4') && config.serviceVersion === '17.4.0'
    && config.ticketStorageBits === 953 && config.ticketFieldCount === 10 && config.scheduledRounds === 2435
    && typeof config.contracts?.roundController === 'string' && config.contracts.roundController.trim().length > 0
    && config.contractCodeHashes?.roundController === '76ca722edee8cfbb4107d42853345de9330352b0deab6d672694c0ead5ccebae'
    && config.contractCodeHashes.stakeTicket === '1ee238d2a4285bd144587705e6fafffbdd42596b9b53c6c6b865700271ddf627';
}
// Only advertise the approved composition in the isolated read-only build.
export const fixedCards = Object.freeze({
  bronze: '3×T2', silver: '1×T3 + 6×T2', gold: '3×T3 + 5×T2',
  platinum: '7×T3 + 4×T2', diamond: '3×T4 + 9×T3', legendary: '20×T4 + 5×T3',
});
const tiers = new Set(Object.keys(fixedCards));

function requireField(valid, code) {
  if (!valid) throw Object.assign(new Error(code), { code });
}

function amount(value) {
  requireField(typeof value === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(value), 'INVALID_AMOUNT');
  return BigInt(value);
}

function price(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,35}$/.test(value) ? BigInt(value) : null;
}

function timestamp(seconds) {
  if (seconds == null || seconds === 0) return null;
  requireField(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 0xffffffff, 'INVALID_TIME');
  return seconds * 1000;
}

function fresh(at, receivedAt, checkedAt, ttl) {
  return Number.isSafeInteger(at) && at >= 1e12 && at <= receivedAt + 5000 && checkedAt - at <= ttl;
}

function verifiedPool(item){
  const spec=BLIND_CHEST_HISTORY.find(p=>p.skuId===item.skuId);
  const p=item.pool;
  if(!p)return null;
  requireField((p.maxQuantity===undefined||Number.isInteger(p.maxQuantity)&&p.maxQuantity>=0&&p.maxQuantity<=Math.min(10,p.available))&&p.total===spec.lots&&Number.isInteger(p.remaining)&&p.remaining>=0&&p.revision===p.total-p.remaining&&
    Number.isInteger(p.pending)&&p.pending>=0&&p.pending<=p.remaining&&p.available===p.remaining-p.pending&&
    typeof p.active==='boolean'&&Array.isArray(p.counts)&&p.counts.length===spec.blindRewards.length&&
    p.counts.every((n,i)=>Number.isSafeInteger(n)&&n>=0&&n<=p.total*spec.blindRewards[i].weightBps/10000)&&
    p.counts.reduce((a,b)=>a+b,0)===p.remaining,'INVALID_POOL');
  return p;
}
function catalog(items) {
  if (items == null) return [];
  requireField(Array.isArray(items), 'INVALID_CATALOG');
  const seen = new Set();
  return items.map(item => {
    const blind = isBlind(item);
    requireField(tiers.has(item?.tier) && (blind || item.skuId === 'chest_' + item.tier) && !seen.has(item.skuId)
      && [item.zh, item.en].every(v => typeof v === 'string' && /^[\p{L} ]{1,64}$/u.test(v)), 'INVALID_CATALOG');
    const { skuId, tier, zh, en } = item;
    seen.add(skuId);
    const priceNano = amount(item.priceNano);
    const deliveryFeeNano = amount(item.deliveryFeeNano);
    const totalPayNano = amount(item.totalPayNano);
    const baseA9Raw = amount(item.baseA9Raw);
    const maxBoostA9Raw = amount(item.maxBoostA9Raw);
    requireField(priceNano > 0n && baseA9Raw > 0n && priceNano + deliveryFeeNano === totalPayNano, 'INVALID_CATALOG');
    if (blind) return {skuId,tier,zh,en,priceNano,deliveryFeeNano,totalPayNano,baseA9Raw,maxBoostA9Raw,
      ...(POOL_SKUS.includes(skuId)?{pool:verifiedPool(item)}:{}),
      maxA9Raw:amount(item.maxA9Raw),blindRewards:item.blindRewards,chestRewardVersion:item.chestRewardVersion,
      cardQuotaA9Raw:null,guaranteedCardsZh:null,guaranteedCardsEn:null};
    // Older or inconsistent configuration must not be advertised as a double offer.
    const cards = item.guaranteedCardsZh;
    const quota = price(item.cardQuotaA9Raw);
    const fixed = item.chestRewardVersion === 'fixed-2x-v1' && maxBoostA9Raw === 0n
      && item.rareDropZh == null && item.rareDropEn == null && quota === 2n * baseA9Raw
      && cards === fixedCards[tier] && cards === item.guaranteedCardsEn
      && cards.split(' + ').reduce((sum, group) => {
        const [count, tier] = group.split('×');
        return sum + BigInt(count) * { T2: 1000n, T3: 10000n, T4: 100000n }[tier] * 1000000000n;
      }, 0n) === quota;
    return { skuId, tier, zh, en, priceNano, deliveryFeeNano, totalPayNano, baseA9Raw, maxBoostA9Raw,
      chestRewardVersion: fixed ? item.chestRewardVersion : null, cardQuotaA9Raw: fixed ? quota : null,
      guaranteedCardsZh: fixed ? cards : null, guaranteedCardsEn: fixed ? cards : null };
  });
}

// A catalog error must not invalidate an independently verified round.
// Keep the normalized offer list and the raw checkout configuration in
// sync. A retired catalog is for recovery only and can never enable sales.
function readShop(config) {
  const mall = config.chestMall;
  if (mall == null) return {config, skus:[], legacySkus:[]};
  const retired = mall.legacySkus;
  let legacySkus = [];
  try { legacySkus = catalog(retired); } catch { /* no trusted receipt metadata */ }
  let legacy = legacySkus.length ? retired : [];
  const {realmSkus, s53Receipts, ...fields} = mall;
  // Reject malformed extensions independently of the original receipt list.
  if (legacy.length && Array.isArray(realmSkus) && Array.isArray(s53Receipts) && s53Receipts.length===REALM_S53_SKUS.length &&
      REALM_S53_SKUS.every((id,i)=>s53Receipts[i]?.skuId===id &&
        !legacy.some(s=>s.skuId===id) && !realmSkus.some(s=>s?.skuId===id))) {
    try {
      const extra = catalog(s53Receipts);
      legacySkus = [...legacySkus, ...extra];
      legacy = [...legacy, ...s53Receipts];
    } catch { /* keep original receipts */ }
  }
  try {
    const versioned = Object.hasOwn(mall,'realmSkus');
    const active = versioned ? realmSkus : mall.skus;
    const skus = catalog(active);
    if (versioned || mall.chestRewardVersion === BLIND_CHEST_VERSION || skus.some(isBlind)) {
      // A pre-release V3 server may still use the original skus field.
      requireField(skus.length === BLIND_CHEST_TIERS.length && skus.every(isBlind) &&
        [BLIND_CHEST_TIERS.map(p=>p.skuId),REALM_S53_SKUS,POOL_SKUS].some(ids=>ids.every(id=>skus.some(s=>s.skuId===id))), 'INVALID_CATALOG');
    }
    if (versioned) {
      requireField(Array.isArray(mall.skus) && mall.skus.length === 0 &&
        mall.chestRewardVersion === BLIND_CHEST_VERSION && mall.storeInVault === true &&
        mall.feePerOrder === true && mall.maxQuantity === 10, 'INVALID_CATALOG');
    }
    requireField(!skus.some(s=>legacySkus.some(l=>s.skuId===l.skuId)), 'INVALID_CATALOG');
    return {config:{...config,chestMall:{...fields, skus:active ?? [], legacySkus:legacy}}, skus, legacySkus};
  } catch {
    return {config:{...config,chestMall:{...fields, skus:[], legacySkus:legacy}},
      skus:[], legacySkus, catalogError:'INVALID_CATALOG'};
  }
}

function roundView(item, config) {
  const { roundId, state, chainReadAt, secondsRemaining, qualifiedCandles } = item;
  requireField(terminal.has(state) || ['STAKING_OPEN', 'OBSERVING', 'UNOPENED'].includes(state), 'INVALID_STATE');
  requireField(Number.isSafeInteger(item.updatedAt) && chainReadAt <= item.updatedAt, 'INVALID_TIME');
  const stakeOpenAt = timestamp(item.stakeOpenAt);
  const stakeCloseAt = timestamp(item.stakeCloseAt);
  const observationStart = timestamp(item.observationStart);
  const observationEndAt = observationStart === null ? null : observationStart + config.observationSeconds * 1000;
  if (state !== 'UNOPENED') {
    requireField(stakeOpenAt !== null && stakeCloseAt > stakeOpenAt && observationStart === stakeCloseAt, 'INVALID_TIME');
    const expected = state === 'STAKING_OPEN' ? stakeCloseAt : state === 'OBSERVING' ? observationEndAt : 0;
    requireField(Number.isSafeInteger(secondsRemaining) && secondsRemaining === Math.max(0, (expected - item.updatedAt) / 1000)
      && (state !== 'STAKING_OPEN' || (item.updatedAt >= stakeOpenAt && item.updatedAt < stakeCloseAt))
      && (state !== 'OBSERVING' || item.updatedAt >= stakeCloseAt), 'INVALID_TIME');
  } else requireField(secondsRemaining === null, 'INVALID_TIME');
  // The standard model label also appears on accelerated testnet rounds.
  // Only publish the durations when the round and its config agree.
  const stakeSeconds = stakeOpenAt && (stakeCloseAt - stakeOpenAt) / 1000;
  const earlySeconds = item.earlyWindowSeconds;
  const vestingSeconds = item.unlock?.vestingSeconds;
  const timing = config.network === 'testnet' && state !== 'UNOPENED'
    && stakeSeconds === config.stakeDurationSeconds
    && Number.isSafeInteger(earlySeconds) && earlySeconds > 0 && earlySeconds <= stakeSeconds
    && earlySeconds === config.earlyWindowSeconds && item.unlock?.immediateBps === 2000
    && Number.isSafeInteger(vestingSeconds) && vestingSeconds > 0 && vestingSeconds <= 0xffffffff
    && vestingSeconds === config.vestingSeconds
    ? {stakeSeconds, earlySeconds, observationSeconds:config.observationSeconds, vestingSeconds} : null;
  const aborted = state === 'TECHNICAL_ABORTED';
  const settledAt = timestamp(item.settledAt);
  // The contract stores a placeholder zero for an abort, not a score.
  const count = !aborted && Number.isInteger(qualifiedCandles) && qualifiedCandles >= 0 && qualifiedCandles <= config.candleCount
    && (terminal.has(state) || (Number.isInteger(item.candlesSeen) && item.candlesSeen > 0
      && qualifiedCandles <= item.candlesSeen && item.candlesSeen <= config.candleCount)) ? qualifiedCandles : null;
  if (terminal.has(state) && !aborted) {
    requireField(count !== null && (count >= minimumHits) === (state === 'SUCCEEDED'), 'INVALID_RESULT');
    requireField(settledAt !== null && settledAt >= observationEndAt && settledAt <= chainReadAt, 'INVALID_TIME');
  }
  const targetPriceUsdE8 = item.targetLocked === true ? price(item.targetPriceUsdE8) : null;
  // A missing first-round TWAP can mean the contract used P0. Do not infer that price here.
  const roundBasePriceUsdE8 = item.priceValid === true ? price(item.priceUsdE8) : null;
  if (targetPriceUsdE8 !== null && roundBasePriceUsdE8 !== null) {
    requireField(targetPriceUsdE8 >= roundBasePriceUsdE8 * 13n / 10n
      && targetPriceUsdE8 <= roundBasePriceUsdE8 * 2n, 'INVALID_TARGET');
  }
  return {
    roundId, state, timing, serverTime: item.updatedAt, chainReadAt, stakeOpenAt, stakeCloseAt, observationStart, observationEndAt,
    settledAt: aborted && (settledAt < stakeOpenAt || settledAt > chainReadAt) ? null : settledAt,
    secondsRemaining, qualifiedCandles: count,
    totalAcceptedStakeRaw: amount(item.totalAcceptedStakeRaw),
    targetPriceUsdE8,
    // The Worker maps priceUsdE8 to opening TWAP. Neither endpoint supplies a live market price.
    roundBasePriceUsdE8,
    livePriceUsdE8: null,
  };
}

const noRound = {
  roundId: 0, state: 'NO_ROUND', serverTime: null, chainReadAt: null, stakeOpenAt: null, stakeCloseAt: null,
  observationStart: null, observationEndAt: null, settledAt: null, secondsRemaining: null,
  qualifiedCandles: null, totalAcceptedStakeRaw: null, targetPriceUsdE8: null,
  roundBasePriceUsdE8: null, livePriceUsdE8: null,
};

async function read(path, signal) {
  const response = await fetch(path, {
    method: 'GET', mode: 'same-origin', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    cache: 'no-store', headers: { Accept: 'application/json' }, signal,
  });
  if (!response.redirected && (response.status===429 || response.status===503 && response.headers.has('retry-after'))) {
    // The other endpoint can still be pending when the page is hidden.
    if (typeof document!=='undefined') (document[Symbol.for('a9.pulse.retry')] ??= []).push([response.headers.get('retry-after'),Date.now()]);
  }
  if (!response.ok || response.redirected) return {failure:response};
  return { body: await response.json(), receivedAt: Date.now(), receivedMono:performance.now(), age:response.headers.get('age') };
}

function retryDelay(response) {
  return delayFrom(response.headers.get('retry-after'),Date.now());
}

function delayFrom(header,at) {
  const value = header?.trim();
  if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)*1000)) return Number(value)*1000;
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) return Math.max(0,date.getTime()-at);
  return 15000;
}

// An aborted pair cannot supply a snapshot. Its server-directed cooldown
// still applies to subsequent public reads in this document, including resume.
export function takeRetryDeadline() {
  const key=Symbol.for('a9.pulse.retry');
  const hints=document[key];
  if (!hints) return 0;
  const early=document[Symbol.for('a9.pulse.early')];
  if (early && performance.now()-early.started<8000) return 0; // Consume the active pair normally.
  delete document[key];
  let until=0;
  for (const [header,at] of hints) until=Math.max(until,at+delayFrom(header,at));
  return until;
}

function unpack({body, receivedAt, receivedMono, age}) {
  requireField(body?.ok === true && !body.error && body.data != null
    && body.isDemo !== true && body.mode !== 'demo', 'INVALID_RESPONSE');
  // Never promote a display-only fallback to an actionable model. The existing
  // retry banner may retain an earlier independently verified, unexpired view.
  if (body.degraded || body.stale || body.data.degraded || body.data.stale) {
    throw Object.assign(Error('Synchronizing'), {code:'SERVICE_NOT_READY',transient:true});
  }
  const cacheAge = age == null ? 0 : /^\d+$/.test(age) ? Number(age)*1000 : Infinity;
  return { data: body.data, receivedAt, receivedMono, cacheAge, ts:body.ts };
}

function takeEarlyRead() {
  if (typeof document === 'undefined') return null;
  const key = Symbol.for('a9.pulse.early');
  const early = document[key];
  document[key] = null; // A later script must not start a second pair, even when no prefetch ran.
  if (early && (document.hidden || performance.now() - early.started >= 8000)) {
    early.controller.abort();
    return null;
  }
  return early;
}

export async function loadPublicData({ expectedNetwork = 'testnet', signal, onPending, forceFresh = false } = {}) {
  requireField(['testnet', 'mainnet'].includes(expectedNetwork), 'NETWORK_MISMATCH');
  signal?.throwIfAborted();
  forceFresh = preparationUI && forceFresh;
  const request = ++latestRead;
  const startup = takeEarlyRead();
  if (forceFresh) startup?.controller.abort();
  const early = forceFresh ? null : startup;
  requireField(!globalThis.document?.hidden, 'PAGE_HIDDEN');
  const controller = early?.controller ?? new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = early ? null : setTimeout(abort, 8000);
  try {
    const suffix = forceFresh ? '?fresh=1' : '';
    const pending = early?.result ?? Promise.allSettled([read('/api/config'+suffix, controller.signal), read('/api/rounds'+suffix, controller.signal)]);
    if (!early?.settled) onPending?.();
    const results = await pending;
    const failures = results.map(r=>r.value?.failure).filter(r=>r && !r.redirected);
    const limited = failures.filter(r=>r.status === 429);
    const busy = failures.filter(r=>r.status === 503 && r.headers.has('retry-after'));
    if (limited.length) throw Object.assign(Error('Rate limited'), {
      code:'RATE_LIMITED', retryAfterMs:Math.max(...limited.concat(busy).map(retryDelay)),
    });
    if (busy.length) throw Object.assign(Error('Service busy'), {
      code:'SERVICE_NOT_READY', transient:true, retryAfterMs:Math.max(...busy.map(retryDelay)),
    });
    controller.signal.throwIfAborted();
    requireField(!globalThis.document?.hidden, 'PAGE_HIDDEN');
    const [settings, list] = results.map(result=>{
      if (result.status === 'rejected') {
        // A failed fetch is transient. Invalid JSON and failed protocol checks stay closed.
        if (result.reason?.name === 'TypeError') throw Object.assign(Error('Read failed'), {
          code:'API_UNAVAILABLE', transient:true,
        });
        throw result.reason;
      }
      const {failure} = result.value;
      if (failure) {
        const code = !failure.redirected && failure.status === 503 ? 'SERVICE_NOT_READY' : 'API_UNAVAILABLE';
        throw Object.assign(Error(code), {code, transient:!failure.redirected && failure.status >= 500});
      }
      return unpack(result.value);
    });
    const config = settings.data;
    const { network, protocolVersion, syncedAt, poolState, candleCount, observationSeconds } = config;
    requireField(config.isDemo !== true && config.mode !== 'demo', 'INVALID_RESPONSE');
    requireField(network === expectedNetwork, 'NETWORK_MISMATCH');
    requireField(matchesProtocol(config)
      && config.token?.symbol === 'A9' && config.token.decimals === 9 && candleCount === 12
      && (config.minQualifiedCandles === undefined || config.minQualifiedCandles === minimumHits)
      && Number.isSafeInteger(observationSeconds) && observationSeconds > 0 && observationSeconds <= 0xffffffff,
    'PROTOCOL_MISMATCH');
    const id = poolState?.currentRoundId;
    // For the first round compare the indexer against the two server clocks.
    // Never let a change to device time extend an authoritative validity window.
    // Older servers without response timestamps retain the original freshness checks.
    const mono = performance.now();
    const timed = preparationUI && (id === 0 || id === 1) &&
      [settings,list].every(r=>Number.isSafeInteger(r.ts) && r.ts >= 1e12 && r.ts <= 0xffffffff*1000);
    let now = Date.now();
    let roundAgeMs = Math.max(0, now - list.receivedAt);
    if (timed) {
      for (const r of [settings,list]) {
        requireField(r.cacheAge <= 10000 && (!forceFresh || !r.cacheAge), 'STALE_CONFIG');
        r.receivedAt = r.ts + r.cacheAge;
        r.receivedMono = (r.receivedMono ?? mono) - r.cacheAge;
      }
      const current = r => r.ts + Math.max(0,mono - r.receivedMono);
      requireField(Math.abs(current(settings)-current(list)) <= 8000, 'STALE_CONFIG');
      now = Math.max(current(settings),current(list));
      roundAgeMs = now - list.ts;
    }
    requireField(poolState?.dataAvailable === true && fresh(syncedAt, settings.receivedAt, now, 60000), 'STALE_CONFIG');
    requireField(Array.isArray(list.data) && Number.isSafeInteger(id) && id >= 0 && id <= 0xffffffff
      && (id === 0 ? list.data.length === 0 : list.data.at(-1)?.roundId === id), 'ROUND_MISMATCH');
    const rounds = [];
    let previous = 0;
    for (const item of list.data) {
      requireField(Number.isInteger(item?.roundId) && item.roundId > previous && item.roundId <= id, 'ROUND_MISMATCH');
      requireField(item.isDemo !== true && item.mode !== 'demo', 'INVALID_RESPONSE');
      requireField(item.network === undefined || item.network === network, 'NETWORK_MISMATCH');
      if (protocolVersion !== 'v17') {
        requireField(item.network === network && item.protocolVersion === protocolVersion
          && item.controller === config.contracts.roundController, 'PROTOCOL_MISMATCH');
      }
      requireField(item.protocolVersion === undefined || item.protocolVersion === protocolVersion, 'PROTOCOL_MISMATCH');
      previous = item.roundId;
      const ttl = terminal.has(item.state) ? 60000 : 15000;
      const valid = item.chainReadStale === false && !item.snapshotStale
        && fresh(item.chainReadAt, list.receivedAt, now, ttl) && fresh(item.updatedAt, list.receivedAt, now, ttl);
      // The Worker intentionally redacts stale historical rows. Never promote one to the current round.
      if (!valid && item.roundId !== id) continue;
      requireField(valid, 'STALE_ROUND');
      if (item.roundId === id && item.secondsRemaining > 0) {
        requireField(roundAgeMs < item.secondsRemaining * 1000, 'STALE_ROUND');
      }
      rounds.push(roundView(item, config));
    }
    requireField(request === latestRead, 'STALE_CONFIG');
    let deadline = syncedAt + 60000;
    for (const row of rounds) deadline = Math.min(deadline,row.chainReadAt + (terminal.has(row.state) ? 60000 : 15000));
    const data = {
      network, protocolVersion, syncedAt, roundAgeMs, roundReceived:mono-roundAgeMs, validForMs:deadline-now,
      poolRemainingRaw: amount(poolState.poolRemainingRaw),
      // History renders from verified rows. Staking only reads the unmodified
      // current round, or the verified empty list before the first round.
      ...readShop(config), rawRounds: list.data.slice(-1), rounds, ...(rounds.at(-1) ?? noRound),
    };
    // Keep the explicit build flag here so the read-only bundle cannot
    // retain the local anti-rollback marker through an indirect constant.
    if (typeof __A9_TRANSACTION_UI__ === 'undefined' || __A9_TRANSACTION_UI__) data.first = firstSnapshot(data,settings);
    return data;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (typeof error?.code === 'string') throw error;
    requireField(false, controller.signal.aborted ? 'TIMEOUT' : 'API_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}

// Compare normalized rows, not raw responses. All values are scalars except
// testnet timing and the validated reward rows. Read timestamps update the clock and expiry independently.
export function samePublicRows(before,after) {
  if (before.length !== after.length) return false;
  for (let i=0; i<before.length; i++) {
    const a=before[i], b=after[i];
    const keys=Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) {
      if (a[key] === b[key] || key === 'serverTime' || key === 'chainReadAt' || key === 'secondsRemaining') continue;
      if ((key !== 'timing' && key!=='blindRewards' && key!=='pool') || JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false;
    }
  }
  return true;
}
