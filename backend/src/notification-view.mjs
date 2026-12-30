// Read-only rendering. No eligibility, payout or status mutations belong here.
import { blindChestSpec, blindRewardForBonus } from './paid-chest-rewards.mjs';
import { FAST_TIMING } from './isolated-fast.mjs';
import { formatUnits } from './money.mjs';
import { readCheckoutQuote } from './presale-checkout-quote.mjs';

function nat(raw) {
  if (!['string','number','bigint'].includes(typeof raw)) return null;
  if (typeof raw === 'number' && !Number.isSafeInteger(raw)) return null;
  return /^\d+$/.test(String(raw ?? '')) ? BigInt(raw) : null;
}

export function exactAmount(raw) {
  const n = nat(raw);
  if (n === null) return null;
  const [whole, frac] = formatUnits(n).split('.');
  return BigInt(whole).toLocaleString('en-US') + (frac ? '.' + frac : '');
}

export function targetPrice(raw, fallback = '待核验') {
  const n = nat(raw);
  if (!n) return fallback;
  const [whole, frac = ''] = formatUnits(n, 8).split('.');
  return '$' + whole + '.' + frac.padEnd(4, '0');
}

function duration(sec, en) {
  if (sec % 86400 === 0) return en ? sec / 86400 + ' days' : sec / 86400 + ' 天';
  if (sec % 3600 === 0) return en ? sec / 3600 + ' hours' : sec / 3600 + ' 小时';
  return en ? sec + ' seconds' : sec + ' 秒';
}

export function riskNotice(round = {}, en = false) {
  round ??= {};
  const window = duration(Number(round.earlyWindowSeconds) || 21600, en);
  return en ? `If the round fails, you lose 5% of A9 locked in the first ${window} and 10% of A9 locked later. Claim the remainder in the app.`
    : `未通关时，前 ${window}锁仓的本金损失 5%，之后锁仓的本金损失 10%。剩余本金需主动领取。`;
}

export function unlockNotice(round = {}, en = false) {
  round ??= {};
  const term = duration(Number(round.vestingSeconds ?? round.unlock?.vestingSeconds) || 1209600, en);
  return en ? `After a successful settlement, claim your principal and 20% of your reward. The remaining 80% unlocks every second over ${term}. Check your wallet for receipt.`
    : `通关结算后，本金和奖励的 20% 可立即领取，剩余 80% 奖励在 ${term}内逐秒解锁。到账以钱包记录为准。`;
}

export function ruleNotice(en, timing) {
  const fast = ['stakeDurationSeconds', 'earlyWindowSeconds', 'observationSeconds', 'vestingSeconds']
    .every(key => timing?.[key] === FAST_TIMING[key]);
  const schedule = fast ? FAST_TIMING : {};
  const periods = fast
    ? (en ? 'Fast test round · Staking lasts 120 seconds. The next 60 seconds consist of 12 five-second periods.'
      : '快速测试轮 · 锁仓 120 秒，随后冲价 60 秒，共 12 段，每段 5 秒。')
    : (en ? 'Standard rules · Staking lasts 24 hours, followed by 12 hourly periods. Check the round for test timings.'
      : '常规规则 · 锁仓 24 小时，随后冲价 12 小时，每小时一段。测试轮时长请核对当轮配置。');
  return [
    periods,
    en ? 'At least 8 of 12 periods must qualify. Early exit during staking burns 15% of principal.'
      : '12 段中至少 8 段达标才通关。锁仓期内提前解押会销毁 15% 本金。',
    riskNotice(schedule, en), unlockNotice(schedule, en),
    en ? 'After a confirmed timeout abort (AbortRound), claim 100% of active principal.'
      : '超时中止（AbortRound）确认后，可领取 100% 有效本金。',
  ].join('\n');
}

export function phaseLabel(round, now, en = false) {
  const open = Number(round.stakeOpenAt);
  const close = Number(round.stakeCloseAt);
  const early = Number(round.earlyWindowSeconds) || 21600;
  const pick = (zh, english) => en ? english : zh;
  const state = round.state;
  if (state === 'SUCCEEDED') return pick('已通关', 'Passed');
  if (state === 'FAILED_PERMANENT') return pick('未通关', 'Failed');
  if (state === 'TECHNICAL_ABORTED') return pick('已中止', 'Aborted');
  if (state === 'OBSERVING') return round.nextState === 'AWAITING_SETTLE' ? pick('等待结算', 'Awaiting settlement') : pick('冲价中', 'Price challenge');
  if (state === 'UNOPENED' || open > now) return pick('尚未开启', 'Not open');
  if (!(open > 0 && close > open)) return pick('锁仓时间待核验', 'Lock timing pending verification');
  if (now >= close) return pick('已封盘', 'Locking closed');
  const loss = now < open + early ? '5%' : '10%';
  return en ? `Locking open · A new lock loses ${loss} if the round fails`
    : `锁仓中 · 现在锁仓，未通关损失本金的 ${loss}`;
}

// The status command receives an indexed round. Pushes receive the raw contract fields.
function settlementException(round, passed, count, en) {
  const stake = nat(round?.totalAcceptedStakeRaw ?? round?.totalStakeRaw);
  const aborted = round?.state === 'TECHNICAL_ABORTED' || round?.status === 4;
  const pending = { pending: true, text: en ? 'Settlement pending verification' : '结算结果待核验' };
  if (stake === null || (round.status == null && round.state == null)) return pending;
  if (aborted) {
    if ((round.status != null && round.status !== 4)
      || (round.state != null && round.state !== 'TECHNICAL_ABORTED')) return pending;
    if (stake === 0n) return { pending: false, text: en ? 'Aborted · No active stake' : '已中止 · 无有效锁仓' };
    return { pending: false, text: en ? 'Aborted · Any active principal can be claimed in full.' : '已中止 · 有效本金可全额申请领回。' };
  }
  if (!Number.isInteger(count) || count < 0 || count > 12 || passed !== (count >= 8)
    || (round.status != null && round.status !== (passed ? 2 : 3))
    || (round.state != null && round.state !== (passed ? 'SUCCEEDED' : 'FAILED_PERMANENT'))
    || round.qualifiedCandles !== count) return pending;
  if (stake === 0n) return { pending: false, text: en ? 'Empty round · No rewards distributed' : '空轮 · 无有效锁仓，不分配奖金' };
  return null;
}

export function roundStatus(id, round, now, en) {
  const pending = en ? 'Pending' : '待核验';
  const heading = en ? `Stage #${id} · ` : `第 #${id} 轮 · `;
  const settled = ['SUCCEEDED', 'FAILED_PERMANENT', 'TECHNICAL_ABORTED'].includes(round.state);
  const count = round.qualifiedCandles;
  if (settled) {
    const note = settlementException(round, round.state === 'SUCCEEDED', count, en);
    if (note) return heading + note.text;
  }
  const price = targetPrice(round.targetPriceUsdE8, pending);
  const budget = exactAmount(round.rewardBudgetRaw);
  const pool = budget === null ? pending : budget + ' A9';
  const lines = [heading + phaseLabel(round, now, en),
    (en ? 'Target price · ' : '目标价 ') + price, (en ? 'Round budget · ' : '本轮预算 ') + pool];
  if (settled || round.state === 'OBSERVING') {
    const seen = round.candlesSeen;
    const progress = settled || (Number.isInteger(seen) && seen > 0 && seen <= 12
      && Number.isInteger(count) && count >= 0 && count <= seen);
    lines.push(progress
      ? (en ? `${count}/12 qualifying periods · 8 required` : `${count}/12 时段达标，至少 8 个才通关`)
      : (en ? 'Progress pending verification' : '达标进度待核验'));
  }
  lines.push(round.state === 'SUCCEEDED' ? unlockNotice(round, en) : riskNotice(round, en));
  return lines.join('\n');
}

export function openingNotice(id, round, now, teamName = '') {
  round ??= {};
  const budget = exactAmount(round.rewardBudgetRaw);
  return [`第 #${id} 轮 · ${phaseLabel(round, now)}`, '目标价 ' + targetPrice(round.targetPriceUsdE8),
    budget === null ? '' : '本轮预算 ' + budget + ' A9', riskNotice(round),
    '最低锁仓 100 A9。锁仓期内提前解押会销毁 15% 本金。', teamName ? '所属战队 ' + teamName : ''].filter(Boolean).join('\n');
}

export function settlementView(id, round, passed, count) {
  const note = settlementException(round, passed, count, false);
  if (note) return { text: `第 #${id} 轮 · ${note.text}`, buttonText: '查看轮次状态', showResult: false, pending: note.pending };
  const text = [`第 #${id} 轮结算 · ${passed ? '通关' : '未通关'}（${count}/12 时段达标）`,
    passed ? unlockNotice(round) : riskNotice(round)].join('\n');
  return { text, buttonText: '查看结算与领取明细', showResult: true, pending: false };
}

export function settlementNotice(id, round, passed, count) {
  return settlementView(id, round, passed, count).text;
}

export function purchaseNotice(order) {
  const quote = readCheckoutQuote(order);
  const price = exactAmount(order.tonNano);
  const base = exactAmount(order.a9AmountRaw);
  const blind = blindChestSpec(order.skuId);
  if (blind && quote?.quantity) {
    const progress = order.status === 'COMPLETED' ? '本单 A9 已确认到账，冲关卡进度请在金库查看' :
      order.status === 'BOX_STORED' ? '已存入金库，开启和到账进度请在「我的秘境」查看' : '订单进度请在「我的订单」查看';
    return [`${blind.zh} ${quote.quantity} 个，小计 ${price} GRAM`,
      `发货费 ${exactAmount(quote.deliveryFeeNano)} GRAM（每单一次），合计 ${exactAmount(quote.payTonNano)} GRAM`,
      progress].join('\n');
  }
  const result = quote && order.bonusRolled && blindRewardForBonus(order.skuId, order.bonusA9Raw);
  return [price === null ? '' : `标价 ${price} GRAM`,
    quote ? `配送费 ${exactAmount(quote.deliveryFeeNano)} GRAM，订单合计 ${exactAmount(quote.payTonNano)} GRAM` : '订单合计待核验',
    blind ? (result ? [
      '开出 ' + exactAmount(result.a9Raw) + ' A9',
      '冲关卡共 ' + result.cards.reduce((n,c)=>n+c.count,0) + ' 张',
      ...result.cards.map(c => '  ' + c.tier + '   ' + c.count + ' 张'),
    ].join('\n') : '秘境结果待核验') :
    base === null ? '' : '订单固定数量 ' + base + ' A9，到账以钱包记录为准。'].filter(Boolean).join('\n');
}
