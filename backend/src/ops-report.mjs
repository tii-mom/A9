import { ALL_CHEST_CATALOG } from './chest-engine.mjs';
import { formatUnits } from './money.mjs';
import { beijingDay, readOpsDashboard } from './ops-dashboard.mjs';

const units = (v, decimals = 9) => v == null ? '—' : formatUnits(v, decimals);
const percent = bps => bps == null ? '—' : units(bps, 2) + '%';

// Closed list of derived metrics. Never stringify DB rows, raw errors or configuration.
export function formatOpsReport({ period, day, cumulative, funds: f, health: h, current, blindBoxes: boxes }) {
  const progress = f.targets.map(t => `${t.usdt.toLocaleString('en-US')} · ${percent(t.progressBps)}`).join(' ／ ');
  return [
    `A9 私人营业日报 · ${period.date}（北京）`,
    `当日售出 ${day.sold} ${boxes ? '个' : '箱'} · ${units(day.grossNano)} GRAM · ${day.buyers} 人`,
    `累计售出 ${cumulative.sold} ${boxes ? '个' : '箱'} · ${units(cumulative.grossNano)} GRAM · ${cumulative.buyers} 人`,
    ...(current.storedOrders==null ? [] : [
      `金库未结清 ${current.storedOrders} 单 · 未开 ${current.sealedBoxes} 个 · 已开待发 ${current.pendingBoxes} 个`,
    ]),
    ...(boxes ? [
      `累计标价销售额 ${units(BigInt(f.completedGrossNano) - BigInt(f.deliveryFeesNano))} GRAM（扣除配送费）`,
      `首批直发余量 T1 ${boxes.cards.T1} · T2 ${boxes.cards.T2} · T3 ${boxes.cards.T3} · T4 ${boxes.cards.T4} · T5 ${boxes.cards.T5}`,
      `加赠余量 ${units(boxes.remainingBonusRaw)} A9 · 剩余每张 T4 对应 ${units(boxes.remainingPerT4Raw)} A9`,
      `当日秘境直发 T5 ${boxes.settledDayT5} 张`,
      `当日已完成秘境每直发 1 张 T4 平均加赠 ${units(boxes.settledDayPerT4Raw)} A9`,
    ] : []),
    `新增绑定 ${day.boundUsers} · 首购 ${day.firstBuyers} · 新绑定首购率 ${percent(day.firstPurchaseBps)}`,
    `邀请归因 ${day.referralBindings} · 已绑钱包 ${percent(day.referralToWalletBps)} · 有人加入的战队 ${day.activeTeamsByJoin}`,
    '',
    '当前资金拆解（GRAM）',
    `累计实收 ${units(f.completedGrossNano)} · 发货费 ${units(f.deliveryFeesNano)}`,
    `待发锁定 ${units(f.lockedNano)} · 待付报价 ${units(f.unpaidQuoteNano)} · 待核 ${units(f.unmatchedNano)}`,
    `待退 ${units(f.pendingRefundNano)} · 已退 ${units(f.paidRefundNano)} · 其中冲减成交 ${units(f.saleRefundNano)}`,
    `内部补款 ${units(f.internalTopupNano)}（不计收入） · 运营预留 ${units(f.operatingReserveNano)}`,
    `模拟建池 ${percent(f.poolBps)} ${units(f.poolNano)} · 运营 ${percent(f.operatingBps)} ${units(f.operationsNano)}`,
    current.reconciled ? '仅作预算，未核销外部支出及已兑换款' : '资金待复核，暂停估算',
    f.usdMicrosPerGram == null ? '未提供汇率 · USDT 进度' :
      `参考 ${units(f.usdMicrosPerGram,6)} USD/GRAM · 约 ${units(f.estimatedUsdMicros,6)} USD（按 1 USDT≈1 USD）`,
    progress,
    '',
    `Runner ${h.runner} · 退款储备 ${h.refundReserveStatus}`,
    `热钱包 ${units(h.hotA9Raw)} A9 · ${units(h.hotGramNano)} GRAM`,
    `异常单 ${current.orderExceptions} · 待核入金 ${current.unmatchedPayments} · 账目疑点 ${current.ledgerIssues}`,
  ].join('\n');
}

export function formatOpsView(snapshot) {
  const { day, cumulative } = snapshot;
  const tiers = day.byTier.map(row => {
    const total = cumulative.byTier.find(t => t.sku === row.sku);
    const title = ALL_CHEST_CATALOG[row.sku].zh + ({
      chest_v3_pulse3:'（首期）',chest_v3_resonance3:'（首期）',chest_v3_shift3:'（首期）',chest_v3_prism3:'（首期）',
      chest_v3_pulse2:'（V11）',chest_v3_resonance2:'（V11）',chest_v3_shift2:'（V11）',chest_v3_prism2:'（V11）',
      chest_v3_legendary:'（旧版）',chest_v3_singularity:'（旧版 1%）',
      chest_v3_diamond:'（旧版）', chest_v3_gold:'（旧版）',
    }[row.sku] ?? '');
    return [title, row.sold, units(row.grossNano),
      total.sold, units(total.grossNano)].join('  |  ');
  });
  return [
    'A9 经营中心 · 只读预览',
    formatOpsReport(snapshot),
    '',
    '档位  |  当日数量  |  实收 GRAM  |  累计数量  |  累计实收 GRAM',
    ...tiers,
    '',
    '本期与累计均按北京时间截止。库存、责任和未结异常按查询时快照。',
    '外部访客、邀请点击转化、已兑换 USDT 均未接入。',
  ].join('\n');
}

// Scheduled only. Claim BEFORE delivery, retaining even ambiguous failures.
// Losing one report is preferable to sending two. Never enter the alert queue.
export async function runDailyOpsReport({ env, nowSec, broadcaster, log = console.error }) {
  if (env.A9_DAILY_OPS_REPORT_ENABLED !== '1' || env.A9_NETWORK !== 'mainnet' || env.A9_ENVIRONMENT !== 'production' ||
      env.A9_PUBLIC_READ_ONLY === '1') return 'OFF';
  try {
    const day = beijingDay(nowSec, true);
    const elapsed = nowSec - day.end;
    if (elapsed < 300 || elapsed >= 900) return 'OUTSIDE_WINDOW';
    const chatId = env.A9_ADMIN_ALERT_TG_ID;
    if (typeof chatId !== 'string' || !/^[1-9]\d{0,15}$/.test(chatId) || !Number.isSafeInteger(Number(chatId))
        || !broadcaster?.sendAdminAlert || !env.DB) throw new Error('OPS_PRIVATE_TARGET_REQUIRED');
    const db = env.DB;
    const key = day.date;
    const existing = await db.prepare(`SELECT 1 claimed FROM api_idempotency_keys
      WHERE scope='ops_daily' AND user_id='private' AND idempotency_key=?`).bind(key).first();
    if (existing) return 'DUPLICATE';
    const report = await readOpsDashboard({ db, env, nowSec, previous: true });
    const text = formatOpsReport(report);
    const claim = await db.prepare(`INSERT INTO api_idempotency_keys
      (scope,user_id,idempotency_key,request_hash,status_code,response_json,created_at,expires_at)
      VALUES ('ops_daily','private',?,'v1',202,'{}',?,?)
      ON CONFLICT(scope,user_id,idempotency_key) DO NOTHING`).bind(key, nowSec, nowSec + 7 * 86400).run();
    if (claim?.success !== true || ![0,1].includes(claim.meta?.changes)) throw new Error('OPS_CLAIM_UNKNOWN');
    if (claim.meta.changes === 0) return 'DUPLICATE';
    const receipt = await broadcaster.sendAdminAlert({ chatId, text });
    if (receipt?.sent !== true) throw new Error('OPS_NOT_DELIVERED');
    return 'SENT';
  } catch {
    log('OPS_DAILY_REPORT_FAILED');
    return 'FAILED';
  }
}
