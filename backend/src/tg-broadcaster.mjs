// A9 Protocol v17 — 极简 Telegram 战队群实时战报播报器
// 轮次、商城和冲关卡通知。延迟投递时重新计算锁仓阶段。
//
// 安全边界：
//   - 默认关闭（需显式 A9_BROADCAST_ENABLED=1）。
//   - 生产由 D1 tg_broadcast_events(event_key PRIMARY KEY) 保证多实例绝不重复推群。
//   - 每次推送异常静默记录日志，绝不阻塞链上同步或预售发币主链路。
//   - 群主专属归因按钮采用短 ID（invite_<teamId>_<captainTgUserId>），严格控制在 Telegram 64 字节上限内。

import { exactAmount, openingNotice, purchaseNotice, riskNotice, settlementView, targetPrice } from './notification-view.mjs';
import { ALL_CHEST_CATALOG, CHEST_MALL_NANO_TO_SKU } from './chest-engine.mjs';
import { acquireDeliveryLease, releaseDeliveryLease } from './delivery-lease.mjs';

const TON_NANO = 1_000_000_000n;
const DEFAULT_WHALE_MIN_GRAM = 50n;
const PERSISTENT_DELIVERY_EXPIRY = 253_402_300_799;

const deliveryRetryDelay = (error) => [400,403].includes(Number(error?.status)) ? 1800
  : Math.min(600, Math.max(30, Number(error?.retryAfterSec) || 30));

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maskWallet(addr) {
  const s = String(addr || '').trim();
  if (s.length <= 10) return s || 'A9-MEMBER';
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

/** 构造严格符合 Telegram startapp 64 字节上限的归因深链。 */
export function buildTeamDeepLink({ botHandle = 'A9_TonBot', teamId = null, captainTgUserId = null, fallbackParam = 'market' }) {
  const handle = String(botHandle || 'A9_TonBot').replace(/^@/, '').trim() || 'A9_TonBot';
  const cleanTeam = /^(?:G|T|TM|TEAM)-[A-Za-z0-9-]{1,32}$/i.test(teamId || '') ? String(teamId) : '';
  const cleanCaptain = /^[A-Za-z0-9_-]{1,57}$/.test(captainTgUserId || '') ? String(captainTgUserId) : '';

  let param = String(fallbackParam || 'market').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  if (cleanTeam && cleanCaptain) {
    const candidate = `invite_${cleanTeam}_${cleanCaptain}`;
    const compact = `i_${cleanTeam}_${cleanCaptain}`;
    if (candidate.length <= 64) param = candidate;
    else if (compact.length <= 64) param = compact;
  } else if (cleanCaptain) {
    const candidate = `invite_${cleanCaptain}`;
    if (candidate.length <= 64) param = candidate;
  } else if (cleanTeam) {
    const candidate = `invite_${cleanTeam}`;
    if (candidate.length <= 64) param = candidate;
  }
  return `https://t.me/${handle}?startapp=${encodeURIComponent(param)}`;
}

/** 内存去重日志（供本地单机 server.mjs 与单元测试使用）。 */
export class MemoryBroadcastLog {
  constructor() {
    this.events = new Map();
    this.pendingDeliveries = new Map();
  }

  async has(eventKey) {
    return this.events.has(String(eventKey));
  }

  async tryClaim(eventKey, eventType, nowSec = Math.floor(Date.now() / 1000)) {
    const k = String(eventKey);
    if (this.events.has(k)) return false;
    this.events.set(k, { eventKey: k, eventType: String(eventType), sentCount: 0, createdAt: nowSec });
    return true;
  }

  async markSent(eventKey, sentCount) {
    const rec = this.events.get(String(eventKey));
    if (rec) rec.sentCount = Number(sentCount || 0);
  }

  async release(eventKey) {
    return this.events.delete(String(eventKey));
  }

  async enqueueDelivery(key, payload, nowSec) {
    payload = { ...payload, queuedAt: nowSec };
    if (!this.pendingDeliveries.has(key)) this.pendingDeliveries.set(key, { key, payload, createdAt: nowSec, status: 'PENDING' });
    return this.pendingDeliveries.get(key).payload;
  }
  async listPendingDeliveries(nowSec, limit) {
    for (const row of this.pendingDeliveries.values()) if (row.createdAt <= nowSec - 86400) {
      row.status = 'DEAD_LETTER'; row.payload.deadLetteredAt ||= nowSec;
    }
    return [...this.pendingDeliveries.values()].filter((x) => x.status === 'PENDING' && (x.payload.nextAttemptAt || 0) <= nowSec)
      .sort((a,b) => (a.payload.nextAttemptAt || 0) - (b.payload.nextAttemptAt || 0)).slice(0, limit);
  }
  async completeDelivery(key) { this.pendingDeliveries.delete(key); }
  async failDelivery(key, error, nowSec) {
    const row = this.pendingDeliveries.get(key);
    if (row) Object.assign(row.payload, { nextAttemptAt: nowSec + deliveryRetryDelay(error),
      attempts: Number(row.payload.attempts || 0) + 1, lastStatus: Number(error?.status || 0) });
  }
}

/** Cloudflare D1 原子去重日志（多实例 Worker 并发安全）。 */
export class D1BroadcastLog {
  constructor({ db }) {
    if (!db) throw new Error('Cloudflare D1 binding (env.DB) is required');
    this.db = db;
  }

  async has(eventKey) {
    const row = await this.db
      .prepare('SELECT 1 AS hit FROM tg_broadcast_events WHERE event_key = ? LIMIT 1')
      .bind(String(eventKey))
      .first();
    return Boolean(row?.hit);
  }

  async tryClaim(eventKey, eventType, nowSec = Math.floor(Date.now() / 1000)) {
    const res = await this.db
      .prepare('INSERT OR IGNORE INTO tg_broadcast_events (event_key, event_type, sent_count, created_at) VALUES (?, ?, 0, ?)')
      .bind(String(eventKey), String(eventType), nowSec)
      .run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) === 1;
  }

  async markSent(eventKey, sentCount) {
    await this.db
      .prepare('UPDATE tg_broadcast_events SET sent_count = ? WHERE event_key = ?')
      .bind(Number(sentCount || 0), String(eventKey))
      .run();
  }

  async release(eventKey) {
    const res = await this.db
      .prepare('DELETE FROM tg_broadcast_events WHERE event_key = ?')
      .bind(String(eventKey))
      .run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) > 0;
  }

  async enqueueDelivery(key, payload, nowSec) {
    payload = { ...payload, queuedAt: nowSec };
    const json = JSON.stringify(payload);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    await this.db.prepare(`INSERT OR IGNORE INTO api_idempotency_keys
      (scope,user_id,idempotency_key,request_hash,status_code,response_json,created_at,expires_at)
      VALUES('tg_delivery',?,?,?,0,?,?,?)`)
      .bind(payload.eventKey, key, hash, json, nowSec, PERSISTENT_DELIVERY_EXPIRY).run();
    return JSON.parse((await this.db.prepare("SELECT response_json FROM api_idempotency_keys WHERE scope='tg_delivery' AND user_id=? AND idempotency_key=?")
      .bind(payload.eventKey, key).first()).response_json);
  }
  async listPendingDeliveries(nowSec, limit) {
    await this.db.prepare(`UPDATE api_idempotency_keys SET status_code=410,
      response_json=json_set(response_json,'$.deadLetteredAt',?)
      WHERE scope='tg_delivery' AND status_code=0 AND created_at <= ?`).bind(nowSec, nowSec - 86400).run();
    const rows = await this.db.prepare(`SELECT idempotency_key,response_json FROM api_idempotency_keys
      WHERE scope='tg_delivery' AND status_code=0 AND expires_at > ?
        AND COALESCE(json_extract(response_json,'$.nextAttemptAt'),0) <= ?
      ORDER BY COALESCE(json_extract(response_json,'$.nextAttemptAt'),0),created_at,idempotency_key LIMIT ?`)
      .bind(nowSec, nowSec, limit).all();
    return (rows.results || []).map((r) => ({ key: r.idempotency_key, payload: JSON.parse(r.response_json) }));
  }
  async completeDelivery(key) {
    await this.db.prepare("UPDATE api_idempotency_keys SET status_code=200,expires_at=? WHERE scope='tg_delivery' AND idempotency_key=?")
      .bind(Math.floor(Date.now() / 1000) + 86400, key).run();
  }
  async failDelivery(key, error, nowSec) {
    await this.db.prepare(`UPDATE api_idempotency_keys SET response_json=json_set(response_json,
      '$.nextAttemptAt',?,'$.attempts',COALESCE(json_extract(response_json,'$.attempts'),0)+1,'$.lastStatus',?)
      WHERE scope='tg_delivery' AND idempotency_key=? AND status_code=0`)
      .bind(nowSec + deliveryRetryDelay(error), Number(error?.status || 0), key).run();
  }
}

export class TelegramBroadcaster {
  constructor({
    enabled = false,
    botToken = '',
    botHandle = 'A9_TonBot',
    publicOrigin = '',
    apiOrigin = '',
    officialChannelId = '',
    whaleMinGram = DEFAULT_WHALE_MIN_GRAM,
    socialStore = null,
    identityStore = null,
    dedupLog = null,
    fetchImpl = globalThis.fetch,
    delayMs = 100,
    logger = console,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.botToken = String(botToken || '').trim();
    this.botHandle = String(botHandle || 'A9_TonBot').replace(/^@/, '').trim() || 'A9_TonBot';
    this.publicOrigin = String(publicOrigin || '').replace(/\/+$/, '');
    this.apiOrigin = String(apiOrigin || publicOrigin || '').replace(/\/+$/, '');
    this.officialChannelId = String(officialChannelId || '').trim() || null;
    const minGram = BigInt(String(whaleMinGram ?? DEFAULT_WHALE_MIN_GRAM));
    this.whaleMinNano = minGram > 0n ? minGram * TON_NANO : 0n;
    this.socialStore = socialStore;
    this.identityStore = identityStore;
    this.dedupLog = dedupLog || new MemoryBroadcastLog();
    // Cloudflare workerd 禁止以 this.fetchImpl(...) 形式调用默认 globalThis.fetch（会触发 Illegal invocation）
    this.fetchImpl = fetchImpl === globalThis.fetch && typeof globalThis.fetch === 'function'
      ? (...args) => globalThis.fetch(...args)
      : fetchImpl;
    this.delayMs = Number.isFinite(Number(delayMs)) ? Math.max(0, Number(delayMs)) : 100;
    this.logger = logger;
  }

  _canSend() {
    return this.enabled && Boolean(this.botToken) && typeof this.fetchImpl === 'function';
  }

  async _resolveCaptainTgId(team) {
    if (!team?.captainWallet || !this.identityStore || typeof this.identityStore.getTelegramUserIdByWallet !== 'function') {
      return null;
    }
    try {
      return await this.identityStore.getTelegramUserIdByWallet(team.captainWallet);
    } catch {
      return null;
    }
  }

  async _sendTelegram({ chatId, text, photoUrl = null, buttonText = null, buttonUrl = null, replyToMessageId = null, inlineKeyboard = null }, signal = AbortSignal.timeout(8000)) {
    const base = `https://api.telegram.org/bot${this.botToken}`;
    const replyMarkup = inlineKeyboard ? { inline_keyboard: inlineKeyboard } : buttonText && buttonUrl
      ? { inline_keyboard: [[{ text: buttonText, url: buttonUrl }]] }
      : undefined;

    const upload = photoUrl instanceof Blob;
    const usePhoto = upload || Boolean(photoUrl && /^https?:\/\//i.test(photoUrl));
    const endpoint = usePhoto ? `${base}/sendPhoto` : `${base}/sendMessage`;
    const payload = usePhoto
      ? { chat_id: String(chatId), photo: photoUrl, caption: text, reply_markup: replyMarkup }
      : { chat_id: String(chatId), text, disable_web_page_preview: true, reply_markup: replyMarkup };
    if (replyToMessageId !== null && replyToMessageId !== undefined && Number.isFinite(Number(replyToMessageId))) {
      payload.reply_to_message_id = Number(replyToMessageId);
    }

    let body;
    if (upload) {
      body = new FormData();
      body.set('photo', photoUrl, 'a9-testnet.jpg');
      body.set('chat_id', payload.chat_id);
      body.set('caption', text);
      if (replyMarkup) body.set('reply_markup', JSON.stringify(replyMarkup));
      if (payload.reply_to_message_id != null) body.set('reply_to_message_id', String(payload.reply_to_message_id));
    } else {
      body = JSON.stringify(payload);
    }
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: upload ? undefined : { 'content-type': 'application/json' },
      body,
      signal,
    });
    const json = await res.json().catch(() => null);
    if (res.ok !== true || json?.ok !== true) {
      const err = new Error(`Telegram API error (${res.status}): ${json?.description || 'unknown'}`);
      err.status = res.status;
      const rawRetryAfter = json?.parameters?.retry_after ?? res.headers?.get?.('retry-after');
      const retryAfterNum = Number(rawRetryAfter);
      if (Number.isFinite(retryAfterNum) && retryAfterNum > 0) {
        err.retryAfterSec = Math.ceil(retryAfterNum);
      }
      throw err;
    }
    return json.result;
  }

  async _broadcastToTargets({ eventKey, eventType, targets, buildPayload, nowSec }) {
    if (!this._canSend()) return { skipped: true, reason: 'DISABLED', sentCount: 0 };
    if (!targets.length) return { skipped: true, reason: 'NO_TARGETS', sentCount: 0 };

    // Root receipts from older versions are also respected. New roots are completed only after every target.
    if (await this.dedupLog.has(eventKey)) return { skipped: true, reason: 'DUPLICATE', sentCount: 0 };

    let sentCount = 0, pendingTargets = 0;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      const targetKey = `delivery:${JSON.stringify([eventKey, String(target.chatId)])}`;
      if (await this.dedupLog.has(targetKey)) continue;
      if (i > 0 && this.delayMs > 0) await sleep(this.delayMs);
      try {
        const msg = await buildPayload(target);
        const payload = { eventKey, eventType, chatId: String(target.chatId), templateVersion: 2, ...msg };
        const queued = await this.dedupLog.enqueueDelivery(targetKey, payload, nowSec);
        const result = await this._deliverQueued({ key: targetKey, payload: queued }, nowSec);
        sentCount += result.sent ? 1 : 0;
        pendingTargets += result.pending ? 1 : 0;
      } catch (e) {
        pendingTargets++;
        this.logger?.error?.(`[tg-broadcaster] ${eventKey} -> ${target.chatId} failed:`, e?.message || e);
      }
    }
    if (!pendingTargets) {
      await this.dedupLog.tryClaim(eventKey, eventType, nowSec);
      await this.dedupLog.markSent(eventKey, targets.length);
    }
    return { skipped: false, eventKey, eventType, sentCount, pendingTargets };
  }

  async _deliverQueued({ key, payload }, nowSec) {
    if (payload.deadLetteredAt || (payload.queuedAt && payload.queuedAt <= nowSec - 86400)) return { pending: true };
    if ((payload.nextAttemptAt || 0) > nowSec) return { pending: true };
    const lease = await acquireDeliveryLease(this.dedupLog.db, key, nowSec);
    if (!lease) return { pending: true };
    try {
      if (await this.dedupLog.has(key)) {
        await this.dedupLog.completeDelivery(key);
        return { sent: false };
      }
      let message = payload;
      if (payload.opening) {
        const { id, round, teamName } = payload.opening;
        message = { ...payload, text: openingNotice(id, round, nowSec, teamName) };
      } else if (payload.eventType === 'ROUND_OPEN' || (payload.eventType === 'SPRINT_4H' && nowSec > payload.queuedAt)) {
        message = { ...payload, text: '轮次状态可能已更新，请在小程序核对进度和锁仓条件。', buttonText: '查看冲关' };
      }
      if (!payload.templateVersion && ['ROUND_SETTLE', 'WHALE_EXCHANGE', 'REFERRAL_COMMISSION', 'CHEST_ASSIST_PROGRESS'].includes(payload.eventType)) {
        message = { ...payload, text: '记录已更新，请在小程序核对最新状态。', buttonText: '查看记录' };
      }
      await this._sendTelegram(message);
      await this.dedupLog.tryClaim(key, `${payload.eventType}_TARGET`, nowSec);
      await this.dedupLog.markSent(key, 1);
      await this.dedupLog.completeDelivery(key);
      return { sent: true };
    } catch (error) {
      await this.dedupLog.failDelivery(key, error, nowSec);
      throw error;
    } finally { await releaseDeliveryLease(this.dedupLog.db, lease); }
  }

  async retryPendingDeliveries({ nowSec = Math.floor(Date.now() / 1000), limit = 10 } = {}) {
    if (!this._canSend()) return { sentCount: 0, pendingTargets: 0 };
    const pending = await this.dedupLog.listPendingDeliveries(nowSec, Math.min(50, Math.max(1, limit)));
    let sentCount = 0, pendingTargets = 0;
    for (const row of pending) {
      try {
        const result = await this._deliverQueued(row, nowSec);
        sentCount += result.sent ? 1 : 0;
        pendingTargets += result.pending ? 1 : 0;
      } catch (error) {
        pendingTargets++;
        this.logger?.error?.(`[tg-broadcaster] retry ${row.key} failed:`, error?.message || error);
      }
    }
    return { sentCount, pendingTargets };
  }

  async _collectGlobalTargets() {
    const targets = [];
    const seen = new Set();
    if (this.socialStore && typeof this.socialStore.listBoundTeams === 'function') {
      const teams = await this.socialStore.listBoundTeams();
      for (const team of teams || []) {
        if (!team?.tgChatId || seen.has(String(team.tgChatId))) continue;
        seen.add(String(team.tgChatId));
        targets.push({ chatId: String(team.tgChatId), team });
      }
    }
    if (this.officialChannelId && !seen.has(this.officialChannelId)) {
      targets.push({ chatId: this.officialChannelId, team: null });
    }
    return targets;
  }

  /**
   * 链上轮次状态巡检入口：自动检测并幂等推送事件 ① 新轮开启、③ 最后 4 小时警报、④ 结算战报。
   */
  async processRoundSnapshot({
    roundId,
    round,
    candles = [],
    nowSec = Math.floor(Date.now() / 1000),
    observationSeconds = 43200,
    dmLimit = 25,
  }) {
    if (!this._canSend() || !roundId || !round) return [];
    const results = [];
    const rId = Number(roundId);
    const status = Number(round.status);
    const stakeCloseAt = Number(round.stakeCloseAt || 0);
    const obsEnd = stakeCloseAt > 0 ? stakeCloseAt + Number(observationSeconds || 43200) : 0;

    // Only announce the actual lock period, including a late first sync.
    if (status === 1 && stakeCloseAt > nowSec && !(Number(round.stakeOpenAt) > nowSec)) {
      results.push(await this.broadcastRoundOpen({ roundId: rId, round, nowSec }));
      results.push(await this.sendWarmupOpeningReminders({ roundId: rId, round, limit: dmLimit, nowSec }));
    }

    // 事件 ③：12H 冲价期最后 4 小时冲刺/焦灼警报（6..7 格距 8 格仅一步之遥）
    if (status === 1 && stakeCloseAt > 0 && nowSec >= stakeCloseAt && obsEnd > nowSec && (obsEnd - nowSec) <= 14400) {
      const candlesSeen = Array.isArray(candles) ? candles.length : 0;
      const qualFromCandles = candlesSeen > 0 ? candles.filter((c) => Boolean(c.qualified)).length : null;
      const shouldFire = qualFromCandles === null || (qualFromCandles >= 6 && qualFromCandles <= 7);
      if (shouldFire) {
        results.push(await this.broadcastLast4hAlert({
          roundId: rId,
          round,
          qualifiedCandles: qualFromCandles,
          secondsLeft: obsEnd - nowSec,
          nowSec,
        }));
      }
    }

    // 事件 ④：链上结算完成，提醒主动领取
    if (status === 2 || status === 3) {
      results.push(await this.broadcastRoundSettle({
        roundId: rId,
        round,
        passed: status === 2,
        qualifiedCandles: round.qualifiedCandles == null ? null : Number(round.qualifiedCandles),
        nowSec,
      }));
      results.push(await this.sendPersonalRoundSettleReminders({
        roundId: rId,
        round,
        passed: status === 2,
        qualifiedCandles: round.qualifiedCandles == null ? null : Number(round.qualifiedCandles),
        limit: dmLimit,
        nowSec,
      }));
    }

    return results;
  }

  /** 开轮通知共用锁仓阶段和风险规则。 */
  async broadcastRoundOpen({ roundId, round, nowSec = Math.floor(Date.now() / 1000) }) {
    const targets = await this._collectGlobalTargets();
    const snapshot = { stakeOpenAt: round?.stakeOpenAt, stakeCloseAt: round?.stakeCloseAt,
      earlyWindowSeconds: round?.earlyWindowSeconds, targetPriceUsdE8: round?.targetPriceUsdE8?.toString(),
      rewardBudgetRaw: round?.rewardBudgetRaw?.toString() };
    const photoUrl = this.apiOrigin ? `${this.apiOrigin}/c/img/round/${roundId}.png` : null;

    return this._broadcastToTargets({
      eventKey: `open:${roundId}`,
      eventType: 'ROUND_OPEN',
      targets,
      nowSec,
      buildPayload: async ({ team }) => {
        const captainTgId = team ? await this._resolveCaptainTgId(team) : null;
        const url = buildTeamDeepLink({
          botHandle: this.botHandle,
          teamId: team?.teamId || null,
          captainTgUserId: captainTgId,
          fallbackParam: `round_${roundId}`,
        });
        return {
          photoUrl,
          opening: { id: roundId, round: snapshot, teamName: team?.name },
          text: openingNotice(roundId, snapshot, nowSec, team?.name),
          buttonText: '查看本轮锁仓条件',
          buttonUrl: url,
        };
      },
    });
  }

  /** ② 纯内盘大额兑换确认成交捷报（默认 >= 50 GRAM，仅推送买家所属已核验战队群） */
  async broadcastWhaleExchange({ order, nowSec = Math.floor(Date.now() / 1000) }) {
    if (!this._canSend() || !order || this.whaleMinNano <= 0n) {
      return { skipped: true, reason: 'DISABLED', sentCount: 0 };
    }
    const tonNano = BigInt(String(order.tonNano || '0'));
    if (tonNano < this.whaleMinNano) {
      return { skipped: true, reason: 'BELOW_THRESHOLD', sentCount: 0 };
    }
    if (!this.socialStore || typeof this.socialStore.getTeamByWallet !== 'function') {
      return { skipped: true, reason: 'NO_SOCIAL_STORE', sentCount: 0 };
    }
    const team = await this.socialStore.getTeamByWallet(order.walletAddress);
    if (!team || team.bindStatus !== 'bound' || !team.tgChatId) {
      return { skipped: true, reason: 'NO_BOUND_TEAM', sentCount: 0 };
    }

    const orderText = purchaseNotice(order);

    return this._broadcastToTargets({
      eventKey: `whale:${order.orderId}`,
      eventType: 'WHALE_EXCHANGE',
      targets: [{ chatId: String(team.tgChatId), team }],
      nowSec,
      buildPayload: async ({ team: t }) => {
        const captainTgId = await this._resolveCaptainTgId(t);
        const url = buildTeamDeepLink({
          botHandle: this.botHandle,
          teamId: t.teamId,
          captainTgUserId: captainTgId,
          fallbackParam: 'market',
        });
        const sku = ALL_CHEST_CATALOG[order.skuId || CHEST_MALL_NANO_TO_SKU[String(tonNano)] || ''];
        const chestLabel = sku?.zh || '宝箱商城订单';
        return {
          text: [
            sku?.blindRewards ? `战队秘境订单 · ${t.name}` : `战队大额开箱捷报 · ${t.name}`,
            `成员 ${maskWallet(order.walletAddress)} 刚在商城购入【${chestLabel}】：`,
            orderText,
            `链上成交可查，符合条件的邀请人可获冲关卡返佣。`,
          ].join('\n'),
          buttonText: sku?.blindRewards ? '查看秘境概率' : '前往宝箱商城查看档位',
          buttonUrl: url,
        };
      },
    });
  }

  /** ③ 12H 冲价最后 4 小时警报 */
  async broadcastLast4hAlert({ roundId, round, qualifiedCandles = null, secondsLeft = 0, nowSec = Math.floor(Date.now() / 1000) }) {
    const targets = await this._collectGlobalTargets();
    const timeLeft = Number.isSafeInteger(secondsLeft) && secondsLeft > 0
      ? (secondsLeft < 3600 ? `${secondsLeft} 秒` : `约 ${Math.ceil(secondsLeft / 3600)} 小时`) : '时间待核验';
    const targetUsd = targetPrice(round?.targetPriceUsdE8);
    const photoUrl = this.apiOrigin ? `${this.apiOrigin}/c/img/round/${roundId}.png` : null;
    const progressLine = qualifiedCandles !== null
      ? `已达标 ${qualifiedCandles}/12 时段，至少 8 个时段达标才通关。`
      : `目标价 ${targetUsd}，达标进度待核验。`;

    return this._broadcastToTargets({
      eventKey: `sprint:${roundId}`,
      eventType: 'SPRINT_4H',
      targets,
      nowSec,
      buildPayload: async ({ team }) => {
        const captainTgId = team ? await this._resolveCaptainTgId(team) : null;
        const url = buildTeamDeepLink({
          botHandle: this.botHandle,
          teamId: team?.teamId || null,
          captainTgUserId: captainTgId,
          fallbackParam: `round_${roundId}`,
        });
        return {
          photoUrl,
          text: [
            `第 #${roundId} 轮 · 冲价剩余${timeLeft}`,
            progressLine,
            riskNotice(round),
          ].join('\n'),
          buttonText: '查看冲关进度',
          buttonUrl: url,
        };
      },
    });
  }

  /** 结算确认后，提醒用户核对可领金额。 */
  async broadcastRoundSettle({ roundId, round, passed, qualifiedCandles = null, groupStatsResolver = null, nowSec = Math.floor(Date.now() / 1000) }) {
    const view = settlementView(roundId, round, passed, qualifiedCandles);
    // Pending is only a /status reply. Never reserve delivery keys until the final snapshot arrives.
    if (view.pending) return { skipped: true, reason: 'SETTLEMENT_PENDING', sentCount: 0 };
    const targets = await this._collectGlobalTargets();
    const photoUrl = view.showResult && this.apiOrigin
      ? `${this.apiOrigin}/c/img/${passed ? 'round' : 'burn'}/${roundId}.png`
      : null;

    return this._broadcastToTargets({
      eventKey: `settle:${roundId}`,
      eventType: 'ROUND_SETTLE',
      targets,
      nowSec,
      buildPayload: async ({ team }) => {
        const captainTgId = team ? await this._resolveCaptainTgId(team) : null;
        const url = buildTeamDeepLink({
          botHandle: this.botHandle,
          teamId: team?.teamId || null,
          captainTgUserId: captainTgId,
          fallbackParam: !view.showResult || passed ? `round_${roundId}` : `burn_${roundId}`,
        });
        return {
          photoUrl,
          text: view.text,
          buttonText: view.buttonText,
          buttonUrl: url,
        };
      },
    });
  }

  /** 历史账目通知，仅供对账。 */
  async notifyReferralCommission({ order, credit, nowSec = Math.floor(Date.now() / 1000) }) {
    if (!this._canSend() || !credit?.referrer || !credit?.orderId) {
      return { skipped: true, reason: 'DISABLED', sentCount: 0 };
    }
    let recipientTgId = null;
    const ref = String(credit.referrer).trim();
    if (/^\d{1,20}$/.test(ref)) {
      recipientTgId = ref;
    } else if (this.identityStore && typeof this.identityStore.getTelegramUserIdByWallet === 'function') {
      try {
        recipientTgId = await this.identityStore.getTelegramUserIdByWallet(ref);
      } catch {
        recipientTgId = null;
      }
    }
    if (!recipientTgId) return { skipped: true, reason: 'NO_TG_RECIPIENT', sentCount: 0 };

    const commText = exactAmount(credit.amountRaw) ?? '待核验';
    const url = buildTeamDeepLink({ botHandle: this.botHandle, fallbackParam: 'market' });

    return this._broadcastToTargets({
      eventKey: `comm:${credit.orderId}`,
      eventType: 'REFERRAL_COMMISSION',
      targets: [{ chatId: String(recipientTgId), team: null }],
      nowSec,
      buildPayload: async () => ({
        text: [
          `历史推广记录 · ${commText} A9`,
          '此记录仅供核对。现行推广奖励为冲关卡，发放结果请查看金库。',
        ].join('\n'),
        buttonText: '查看记录',
        buttonUrl: url,
      }),
    });
  }

  /** ⑤-b 免费宝箱收到好友助力或付费加速时私聊提醒宝箱主 */
  async notifyChestAssistProgress({ chest, paidBoost = false, addedAssists = 1, nowSec = Math.floor(Date.now() / 1000) }) {
    if (!this._canSend() || !chest?.chestId || !chest?.ownerUserId) {
      return { skipped: true, reason: 'DISABLED', sentCount: 0 };
    }
    const ownerTgId = await this._recipientTelegramId(chest.ownerUserId);
    if (!ownerTgId) return { skipped: true, reason: 'NO_TG_RECIPIENT', sentCount: 0 };
    const cur = Number(chest.currentAssists || 0);
    const req = Number(chest.requiredAssists || 0);
    const left = Math.max(0, req - cur);
    const url = buildTeamDeepLink({ botHandle: this.botHandle, fallbackParam: 'market' });
    const eventKey = `chest_assist:${chest.chestId}:${cur}`;

    return this._broadcastToTargets({
      eventKey,
      eventType: 'CHEST_ASSIST_PROGRESS',
      targets: [{ chatId: ownerTgId, team: null }],
      nowSec,
      buildPayload: async () => ({
        text: [
          paidBoost
            ? `付费好友加速提醒：你的【${chest.labelZh || chest.tier}】助力 +${addedAssists}（当前 ${cur}/${req}）`
            : `好友同行助力提醒：你的【${chest.labelZh || chest.tier}】进度已达 ${cur}/${req}`,
          left === 0
            ? '助力进度已满，请在市场核对开箱条件和冲关卡奖励。'
            : `还差 ${left} 点助力。其他开启条件请在市场查看。`,
        ].join('\n'),
        buttonText: '查看宝箱进度',
        buttonUrl: url,
      }),
    });
  }

  /** ⑥ 新轮开启时向已开启提醒的预热预约用户批量发送私聊通知（按人回写 reminded_at 防重发，400/403 永久失败自动跳过防队头阻塞） */
  async sendWarmupOpeningReminders({ roundId, round = null, limit = 25, nowSec = Math.floor(Date.now() / 1000) }) {
    if (!this._canSend()) return { skipped: true, reason: 'DISABLED', sentCount: 0 };
    if (!this.socialStore || typeof this.socialStore.listPendingWarmupReminders !== 'function') {
      return { skipped: true, reason: 'NO_SOCIAL_STORE', sentCount: 0 };
    }
    const rId = Math.floor(Number(roundId));
    if (!Number.isInteger(rId) || rId < 1) return { skipped: true, reason: 'INVALID_ROUND_ID', sentCount: 0 };
    const pending = await this.socialStore.listPendingWarmupReminders(rId, limit);
    if (!pending || !pending.length) {
      return { skipped: true, reason: 'NO_PENDING_REMINDERS', sentCount: 0 };
    }
    const url = buildTeamDeepLink({ botHandle: this.botHandle, fallbackParam: `round_${rId}` });

    let sentCount = 0;
    let failedPermanentCount = 0;
    let rateLimited = false;
    let retryAfterSec = null;
    for (let i = 0; i < pending.length; i += 1) {
      const rec = pending[i];
      if (!rec?.tgUserId) continue;
      const chatId = await this._recipientTelegramId(rec.tgUserId);
      if (!chatId) {
        if (typeof this.socialStore.markWarmupReminded === 'function') {
          await this.socialStore.markWarmupReminded(rId, rec.tgUserId, nowSec);
        }
        continue;
      }
      if (i > 0 && this.delayMs > 0) await sleep(this.delayMs);
      try {
        await this._sendTelegram({
          chatId,
          text: '你预约的轮次有更新。\n' + openingNotice(rId, round ?? {}, nowSec),
          buttonText: `查看第 #${rId} 轮`,
          buttonUrl: url,
        });
        if (typeof this.socialStore.markWarmupReminded === 'function') {
          await this.socialStore.markWarmupReminded(rId, rec.tgUserId, nowSec);
        }
        sentCount += 1;
      } catch (e) {
        const st = Number(e?.status || 0);
        if (st === 429) {
          rateLimited = true;
          retryAfterSec = e?.retryAfterSec || null;
          this.logger?.error?.(`[tg-broadcaster] warmup reminder r${rId} rate-limited (retry_after=${retryAfterSec ?? 'unknown'})`);
          break;
        }
        if (st === 400 || st === 403) {
          failedPermanentCount += 1;
          if (typeof this.socialStore.markWarmupReminded === 'function') {
            await this.socialStore.markWarmupReminded(rId, rec.tgUserId, nowSec);
          }
        }
        this.logger?.error?.(`[tg-broadcaster] warmup reminder r${rId} -> ${rec.tgUserId} failed:`, e?.message || e);
      }
    }
    return {
      skipped: false,
      eventType: 'WARMUP_OPEN_REMINDER',
      roundId: rId,
      sentCount,
      failedPermanentCount,
      rateLimited,
      retryAfterSec,
      attempted: pending.length,
      hasMore: pending.length >= limit || rateLimited,
    };
  }

  /** ⑦ 48H 待激活金库到期前 6 小时温和私聊提醒（按 (userId, pendingExpiresAt) 去重，每个过期周期仅触达一次） */
  async sendPendingVaultExpiryReminders({
    predictionEngine = null,
    windowSec = 6 * 3600,
    limit = 25,
    nowSec = Math.floor(Date.now() / 1000),
  } = {}) {
    if (!this._canSend()) return { skipped: true, reason: 'DISABLED', sentCount: 0 };
    if (!predictionEngine || typeof predictionEngine.listExpiringPendingVaults !== 'function') {
      return { skipped: true, reason: 'NO_PREDICTION_ENGINE', sentCount: 0 };
    }
    const nowMs = Number(nowSec) * 1000;
    const windowMs = Math.max(60, Number(windowSec || 6 * 3600)) * 1000;
    const candidates = await predictionEngine.listExpiringPendingVaults({ nowMs, windowMs, limit });
    if (!candidates || !candidates.length) {
      return { skipped: true, reason: 'NO_EXPIRING_VAULTS', sentCount: 0 };
    }

    const url = buildTeamDeepLink({ botHandle: this.botHandle, fallbackParam: 'market' });
    let sentCount = 0;
    let skippedDuplicateCount = 0;
    let failedPermanentCount = 0;
    let rateLimited = false;
    let retryAfterSec = null;

    for (let i = 0; i < candidates.length; i += 1) {
      const item = candidates[i];
      const uid = String(item?.userId || '').trim();
      if (!/^\d{1,20}$/.test(uid)) continue;
      const expMs = Number(item?.pendingExpiresAt || 0);
      if (!Number.isFinite(expMs) || expMs <= nowMs) continue;

      const eventKey = `vault_exp:${uid}:${expMs}`;
      const claimed = await this.dedupLog.tryClaim(eventKey, 'VAULT_EXPIRY_6H', nowSec);
      if (!claimed) {
        skippedDuplicateCount += 1;
        continue;
      }

      if (sentCount > 0 && this.delayMs > 0) await sleep(this.delayMs);
      const hoursLeft = Math.max(1, Math.ceil((expMs - nowMs) / 3600000));
      const a9Text = exactAmount(item.pendingActivationRaw) ?? '待核验';

      try {
        await this._sendTelegram({
          chatId: uid,
          text: [
            `历史金库记录 · ${a9Text} A9，原记录约 ${hoursLeft} 小时后过期。`,
            '请在应用内核对历史状态。现行推广奖励以金库实际收到的冲关卡为准。',
          ].join('\n'),
          buttonText: '查看记录',
          buttonUrl: url,
        });
        await this.dedupLog.markSent(eventKey, 1);
        sentCount += 1;
      } catch (e) {
        const st = Number(e?.status || 0);
        if (st === 429) {
          rateLimited = true;
          retryAfterSec = e?.retryAfterSec || null;
          if (typeof this.dedupLog.release === 'function') {
            await this.dedupLog.release(eventKey).catch(() => {});
          }
          this.logger?.error?.(`[tg-broadcaster] vault expiry reminder rate-limited (retry_after=${retryAfterSec ?? 'unknown'})`);
          break;
        }
        if (st === 400 || st === 403) {
          failedPermanentCount += 1;
        }
        this.logger?.error?.(`[tg-broadcaster] vault expiry reminder -> ${uid} failed:`, e?.message || e);
      }
    }

    return {
      skipped: false,
      eventType: 'VAULT_EXPIRY_6H',
      sentCount,
      skippedDuplicateCount,
      failedPermanentCount,
      rateLimited,
      retryAfterSec,
      attempted: candidates.length,
    };
  }

  /** Bot Webhook 命令即时回复（不受群主动广播总开关 A9_BROADCAST_ENABLED=1 阻断） */
  async sendBotReply({ chatId, text, photoUrl = null, buttonText = null, buttonUrl = null, replyToMessageId = null, inlineKeyboard = null }) {
    if (!this.botToken || typeof this.fetchImpl !== 'function') {
      return { sent: false, reason: 'BOT_NOT_CONFIGURED' };
    }
    const cid = String(chatId || '').trim();
    const bodyText = String(text || '').trim();
    if (!cid || !bodyText) {
      return { sent: false, reason: 'BAD_REPLY_PAYLOAD' };
    }
    try {
      await this._sendTelegram({
        chatId: cid,
        text: bodyText,
        photoUrl,
        buttonText,
        buttonUrl,
        inlineKeyboard,
        replyToMessageId,
      });
      return { sent: true };
    } catch (e) {
      this.logger?.error?.(`[tg-broadcaster] sendBotReply -> ${cid} failed:`, e?.message || e);
      return {
        sent: false,
        reason: 'SEND_FAILED',
        status: Number(e?.status || 0),
        error: e?.message || 'SEND_FAILED',
      };
    }
  }

  /** ⑧ 轮次结算个人私聊通知队列（按 user_notification_prefs 分批推送，429 立即中止续跑，400/403 自动退订） */
  async sendPersonalRoundSettleReminders({
    roundId,
    round = null,
    passed,
    qualifiedCandles = null,
    limit = 25,
    nowSec = Math.floor(Date.now() / 1000),
  } = {}) {
    if (!this._canSend()) return { skipped: true, reason: 'DISABLED', sentCount: 0 };
    if (!this.socialStore) return { skipped: true, reason: 'NO_SOCIAL_STORE', sentCount: 0 };

    const rId = Math.floor(Number(roundId));
    if (!Number.isInteger(rId) || rId < 1) {
      return { skipped: true, reason: 'INVALID_ROUND_ID', sentCount: 0 };
    }

    // 防止超过 24 小时的历史已结算轮次被反复补发给后续新订阅用户
    const settledAt = Number(round?.settledAt || 0);
    if (settledAt > 0 && nowSec - settledAt > 86400) {
      return { skipped: true, reason: 'SETTLED_TOO_OLD', sentCount: 0 };
    }
    const maxUpdatedAt = settledAt > 0 ? settledAt : null;
    const view = settlementView(rId, round, passed, qualifiedCandles);
    if (view.pending) return { skipped: true, reason: 'SETTLEMENT_PENDING', sentCount: 0 };

    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 25)));
    let pendingUids = [];
    if (typeof this.socialStore.listPendingSettlementPushUsers === 'function') {
      pendingUids = await this.socialStore.listPendingSettlementPushUsers(rId, { limit: lim, maxUpdatedAt });
    } else if (typeof this.socialStore.listSettlementPushSubscribers === 'function') {
      const allSubs = await this.socialStore.listSettlementPushSubscribers({ limit: 10000, maxUpdatedAt });
      for (const uid of allSubs) {
        if (pendingUids.length >= lim) break;
        const already = await this.dedupLog.has(`settle_dm:${rId}:${uid}`);
        if (!already) pendingUids.push(String(uid));
      }
    } else {
      return { skipped: true, reason: 'NO_SUBSCRIBER_QUERY', sentCount: 0 };
    }

    if (!pendingUids.length) {
      return { skipped: true, reason: 'NO_PENDING_SUBSCRIBERS', sentCount: 0 };
    }

    const url = buildTeamDeepLink({
      botHandle: this.botHandle,
      fallbackParam: !view.showResult ? `round_${rId}` : passed ? 'claim' : `burn_${rId}`,
    });
    const text = view.text + '\n可在小程序设置中关闭此提醒。';
    const buttonText = view.buttonText;

    let sentCount = 0;
    let skippedDuplicateCount = 0;
    let failedPermanentCount = 0;
    let autoDisabledCount = 0;
    let failedTransientCount = 0;
    let rateLimited = false;
    let retryAfterSec = null;

    for (let i = 0; i < pendingUids.length; i += 1) {
      const uid = String(pendingUids[i] || '').trim();
      if (!/^\d{1,20}$/.test(uid)) continue;
      const eventKey = `settle_dm:${rId}:${uid}`;
      const claimed = await this.dedupLog.tryClaim(eventKey, 'ROUND_SETTLE_DM', nowSec);
      if (!claimed) {
        skippedDuplicateCount += 1;
        continue;
      }

      if (sentCount > 0 && this.delayMs > 0) await sleep(this.delayMs);
      try {
        await this._sendTelegram({
          chatId: uid,
          text,
          buttonText,
          buttonUrl: url,
        });
        await this.dedupLog.markSent(eventKey, 1);
        sentCount += 1;
      } catch (e) {
        const st = Number(e?.status || 0);
        if (st === 429) {
          rateLimited = true;
          retryAfterSec = e?.retryAfterSec || null;
          if (typeof this.dedupLog.release === 'function') {
            await this.dedupLog.release(eventKey).catch(() => {});
          }
          this.logger?.error?.(`[tg-broadcaster] settle dm r${rId} rate-limited (retry_after=${retryAfterSec ?? 'unknown'})`);
          break;
        }
        if (st === 400 || st === 403) {
          failedPermanentCount += 1;
          if (typeof this.socialStore.disableSettlementPush === 'function') {
            try {
              await this.socialStore.disableSettlementPush(uid, nowSec);
              autoDisabledCount += 1;
            } catch (disErr) {
              this.logger?.error?.(`[tg-broadcaster] disableSettlementPush(${uid}) failed:`, disErr?.message || disErr);
            }
          }
        } else {
          failedTransientCount += 1;
          if (typeof this.dedupLog.release === 'function') {
            await this.dedupLog.release(eventKey).catch(() => {});
          }
        }
        this.logger?.error?.(`[tg-broadcaster] settle dm r${rId} -> ${uid} failed:`, e?.message || e);
      }
    }

    return {
      skipped: false,
      eventType: 'ROUND_SETTLE_DM',
      roundId: rId,
      sentCount,
      skippedDuplicateCount,
      failedPermanentCount,
      autoDisabledCount,
      failedTransientCount,
      rateLimited,
      retryAfterSec,
      attempted: pendingUids.length,
      hasMore: pendingUids.length >= lim || rateLimited,
    };
  }

  async _recipientTelegramId(userId) {
    const key = String(userId || '').trim();
    if (/^\d{1,20}$/.test(key)) return key;
    return await this.identityStore?.getTelegramUserIdByWallet?.(key) || null;
  }

  /** ⑨ 购箱返佣冲关卡发放成功私聊通知（去重键 comm_card:<sourceRef>） */
  async notifyReferralCardReward({ order = null, recipientUserId, cards = [], sourceRef = '', nowSec = Math.floor(Date.now() / 1000) }) {
    if (!this._canSend()) return { skipped: true, reason: 'DISABLED', sentCount: 0 };
    const uid = await this._recipientTelegramId(recipientUserId);
    if (!uid) return { skipped: true, reason: 'NO_TG_RECIPIENT', sentCount: 0 };
    const cardSummary = (Array.isArray(cards) ? cards : [])
      .map((c) => `${c.tier}   ${c.count} 张${c.tradable ? '（可交易）' : '（绑定）'}`)
      .join('\n');
    if (!cardSummary) return { skipped: true, reason: 'EMPTY_CARDS', sentCount: 0 };
    const tonNano = order ? BigInt(String(order.tonNano || '0')) : 0n;
    const sku = order ? ALL_CHEST_CATALOG[order.skuId || CHEST_MALL_NANO_TO_SKU[String(tonNano)] || ''] : null;
    const itemText = sku?.zh ?? '宝箱商城订单';
    const url = buildTeamDeepLink({ botHandle: this.botHandle, fallbackParam: 'profile' });
    const eventKey = `comm_card:${String(sourceRef || order?.orderId || nowSec)}`;

    return this._broadcastToTargets({
      eventKey,
      eventType: 'REFERRAL_CARD_REWARD',
      targets: [{ chatId: uid, team: null }],
      nowSec,
      buildPayload: async () => ({
        text: [
          '返佣冲关卡已存入金库', cardSummary,
          `直邀好友已完成【${itemText}】。仅可交易卡能在市场寄售。`,
        ].join('\n'),
        buttonText: '前往金库查看冲关卡',
        buttonUrl: url,
      }),
    });
  }

  /** ⑩ 一人值守私人运维告警推送（独立于 A9_BROADCAST_ENABLED，仅依赖 A9_ADMIN_ALERT_TG_ID 与 A9_BOT_TOKEN） */
  async sendAdminAlert({ chatId, text }) {
    const cid = String(chatId || '').trim();
    const bodyText = String(text || '').trim();
    if (!cid || !bodyText) return { sent: false, reason: 'ADMIN_ALERT_NOT_CONFIGURED' };
    if (!this.botToken || typeof this.fetchImpl !== 'function') {
      return { sent: false, reason: 'BOT_NOT_CONFIGURED' };
    }
    // A stalled wrapper or response reader may not honor fetch cancellation.
    // Bound the whole operation so the sentinel can roll back its alert claim.
    const signal = AbortSignal.timeout(8000);
    let onAbort;
    const deadline = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const message = await Promise.race([this._sendTelegram({ chatId: cid, text: bodyText }, signal), deadline]);
      if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0 ||
          !Number.isSafeInteger(message.chat?.id) || String(message.chat.id) !== cid) {
        return { sent: false, reason: 'INVALID_MESSAGE_RECEIPT' };
      }
      return { sent: true };
    } catch (e) {
      // Avoid propagating raw transport errors, request URLs and chat IDs.
      const reason = signal.aborted ? 'SEND_TIMEOUT' : 'SEND_FAILED';
      const status = Number.isInteger(e?.status) && e.status >= 400 && e.status <= 599 ? e.status : null;
      this.logger?.error?.('[tg-broadcaster] admin notification failed', reason, status);
      return { sent: false, reason, ...(status ? { status } : {}) };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}
