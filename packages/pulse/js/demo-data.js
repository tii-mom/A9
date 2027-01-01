// Pulse 演示包专用。模拟钱包、行情、凭证和领取记录仅保存在内存中。
// 公开只读包独立构建，接口异常时也不得回退到演示数据。

import {raw, scale as DEMO_A9_SCALE} from './money.js';
import {cardCost} from './entry-cost.js';
import {demoRoundReport as historyReport} from './demo-history.js';

// Read scene selection only inside the demo-only module; never persist it.
function selectedDemoScene() {
  try { return new URLSearchParams(globalThis.location?.search || '').get('scene'); }
  catch { return null; }
}

// v17.4 C, local only. Both historical reports passed with non-zero stakes.
// Round 2 includes the vault's 3,000 A9 pass. Its 5× cap leaves money for round 3.
const scheduledRounds = 2435;
const maxRewardCapMultiplier = 5;
function demoPool() {
  let remaining = 7_000_000_000n * DEMO_A9_SCALE;
  let carry = 0n;
  const passed = [1_000_000n, 500_000n].map((stake, index) => {
    const base = remaining / BigInt(scheduledRounds - index);
    remaining -= base;
    const reserved = base + carry;
    const total = stake * DEMO_A9_SCALE;
    const cap = total * BigInt(maxRewardCapMultiplier);
    const allocated = reserved < cap ? reserved : cap;
    carry = reserved - allocated;
    return {
      totalAcceptedStakeRaw: String(total), reservedRaw: String(reserved),
      allocatedRaw: String(allocated), carryAfterRaw: String(carry)
    };
  });
  const remainingSlots = scheduledRounds - passed.length;
  const base = remaining / BigInt(remainingSlots);
  return {passed, active: {
    scheduledSettled: passed.length, remainingSlots,
    baseRaw: String(base), budgetCarryRaw: String(carry), rewardBudgetRaw: String(base + carry)
  }};
}
const pool = demoPool();

// This isolated preview starts two hours into the 24-hour staking period.
export function demoFixture() {
  return {
    config: {maxRewardCapMultiplier, scheduledRounds},
    detail: {
      roundId: 3, priceUsdE8: '485900', roundBasePriceUsdE8: '412000',
      // Explicit demo conversion only. No live USDT quote is available.
      usdtUsdE8: selectedDemoScene()==='unpriced'?null:'100000000',
      targetPriceUsdE8: '597400', priceMultiplier: 1.45,
      ...pool.active, totalAcceptedStakeRaw: '386200000000000000'
    }
  };
}

export function demoRoundReport(roundId) {
  const report = historyReport(roundId, demoFixture);
  return report && {...report, ...pool.passed[report.roundId - 1]};
}

export function demoTxHash(prefix = 'EQB') {
  return `${prefix}${Math.random().toString(16).slice(2, 10).toUpperCase()}...${Math.random().toString(16).slice(2, 6).toUpperCase()}`;
}

const DEMO_MIN_STAKE_RAW = 100n * DEMO_A9_SCALE;
const DEMO_VESTING_SECONDS = 14 * 86400;

/** 将演示金额（BigInt / 数字 / 十进制字符串）精确解析为 9 位最小单位 BigInt。 */
export function demoParseA9ToRaw(input) {
  if (typeof input === 'bigint') return input >= 0n ? input : null;
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    const m = /^(\d+)\.(\d{9})$/.exec(input.toFixed(9));
    return m ? BigInt(m[1]) * DEMO_A9_SCALE + BigInt(m[2]) : null;
  }
  const s = String(input).trim();
  if (!s) return null;
  const parts = /^(\d+)(?:\.(\d{1,9}))?$/.exec(s);
  if (!parts) return null;
  return BigInt(parts[1]) * DEMO_A9_SCALE + BigInt((parts[2] || '').padEnd(9, '0'));
}

/** 读取演示账户 9 位最小单位可用余额，兼容仅改写 a9Available 数值的旧调用。 */
export function demoGetAvailableRaw(user) {
  if (!user) return 0n;
  if (typeof user.a9AvailableRaw === 'string' && /^\d+$/.test(user.a9AvailableRaw)) {
    const rawBi = BigInt(user.a9AvailableRaw);
    if (typeof user.a9Available === 'number' && Number.isFinite(user.a9Available)) {
      const expectedNum = Number(rawBi) / 1e9;
      if (Math.abs(user.a9Available - expectedNum) > 1e-6) {
        return demoParseA9ToRaw(user.a9Available) ?? 0n;
      }
    }
    return rawBi;
  }
  return demoParseA9ToRaw(user.a9Available) ?? 0n;
}

function setDemoAvailableRaw(user, nextRaw) {
  if (!user) return;
  const safe = nextRaw > 0n ? nextRaw : 0n;
  user.a9AvailableRaw = safe.toString();
  user.a9Available = Number(safe) / 1e9;
}

/** 读取演示凭证本金（9 位最小单位），兼容仅有 stakeTon 字段的旧模拟票据。 */
export function demoCertAmountRaw(cert) {
  if (!cert) return 0n;
  if (typeof cert.amountRaw === 'string' && /^\d+$/.test(cert.amountRaw)) return BigInt(cert.amountRaw);
  return demoParseA9ToRaw(cert.stakeTon) ?? 0n;
}

const rawAmount = val => typeof val === 'string' && /^\d+$/.test(val) ? BigInt(val) : null;
const demoRawOrZero = val => rawAmount(val) ?? 0n;

function refundForMiss(c, principal) {
  // RoundController floors each tranche separately, including a split stake.
  if (c.earlyAmountRaw !== undefined || c.lateAmountRaw !== undefined) {
    const early=rawAmount(c.earlyAmountRaw), late=rawAmount(c.lateAmountRaw);
    if (early===null || late===null || early+late!==principal) return null;
    return early*95n/100n + late*90n/100n;
  }
  if (typeof c.isFirst6h !== 'boolean') return null;
  return principal*(c.isFirst6h ? 95n : 90n)/100n;
}

/**
 * 从演示凭证的原始金额、解锁时间与已领记录构造标准金库票据视图，
 * 供金库主卡、票据列表与常规领取核对共用。
 */
export function demoBuildVaultTickets(state, nowSec = Math.floor(Date.now() / 1000)) {
  const u = state?.user;
  if (!u || u.profileMode === 'empty') return [];
  const certs = Array.isArray(state?.certificates) ? state.certificates.filter(Boolean) : [];
  const ids = new Set();
  const duplicates = new Set();
  for (const c of certs) {
    if (ids.has(c.id)) duplicates.add(c.id);
    ids.add(c.id);
  }
  const settled = certs.filter(c=>['settled','passed','failed','aborted'].includes(c.status));
  const curNowSec = Number.isFinite(Number(nowSec)) ? Math.floor(Number(nowSec)) : Math.floor(Date.now() / 1000);

  return settled.map(c => {
    // Never invent a ticket ID from list order. An incomplete entry stays in
    // the pass list for review, but cannot contribute to a claim.
    if (typeof c.id!=='string' || !c.id.trim() || duplicates.has(c.id) || !Number.isSafeInteger(c.round) || c.round<1) return null;
    const principalRaw = rawAmount(c.amountRaw);
    if (!principalRaw) return null;
    if ([c.principalDone,c.immediateClaimed,c.pending].some(value=>value!==undefined && typeof value!=='boolean')) return null;
    const failed = c.status === 'failed';
    const aborted = c.status === 'aborted';
    const passed = !failed && !aborted;
    const pending = c.pending === true;
    const refundRaw = failed ? refundForMiss(c,principalRaw) : principalRaw;
    // On misses or aborts a retained round budget is never a user reward.
    const totalRewardRaw = passed ? rawAmount(c.totalRewardRaw) : 0n;
    if (refundRaw===null || totalRewardRaw===null) return null;
    const immediateRewardRaw = totalRewardRaw / 5n;
    const vestingPrincipalRaw = totalRewardRaw - immediateRewardRaw;
    if (passed && ((c.immediateRewardRaw !== undefined && rawAmount(c.immediateRewardRaw)!==immediateRewardRaw) ||
        (c.vestingPrincipalRaw !== undefined && rawAmount(c.vestingPrincipalRaw)!==vestingPrincipalRaw))) return null;
    const vestingSeconds = Number.isSafeInteger(c.vestingSeconds) && c.vestingSeconds > 0
      ? c.vestingSeconds
      : DEMO_VESTING_SECONDS;
    const elapsedOffset = Number.isSafeInteger(c.vestingElapsedSec) && c.vestingElapsedSec >= 0 ? c.vestingElapsedSec : 0;
    const dynamicVesting = passed && Number.isSafeInteger(c.vestingStartAt) && c.vestingStartAt > 0;
    const vestingStartAt = dynamicVesting
      ? c.vestingStartAt
      : (curNowSec - elapsedOffset);
    // A successful claim settles principal and the immediate share together.
    // A failed round only refunds principal and never settles reward quota.
    const principalDone = c.principalDone === true;
    const immediateClaimed = passed && principalDone;
    if (c.immediateClaimed!==undefined && c.immediateClaimed!==immediateClaimed) return null;
    const lockedClaimedRaw = c.lockedClaimedRaw===undefined ? 0n : rawAmount(c.lockedClaimedRaw);
    if (lockedClaimedRaw===null || lockedClaimedRaw>vestingPrincipalRaw || (!principalDone && lockedClaimedRaw>0n)) return null;
    const forfeited = Boolean(c.forfeited);

    const claimablePrincipalRaw = principalDone ? 0n : refundRaw;
    let vestedNow = 0n;
    let lockedRemainingRaw = 0n;
    let claimableRewardRaw = 0n;

    if (!forfeited) {
      // In the isolated cycle lab one completed round advances the release schedule by seven days.
      const age=c.cycleVesting&&Number.isSafeInteger(state.simSettled)?(state.simSettled-c.round)*604800:curNowSec-vestingStartAt;
      const elapsed = Math.max(0, Math.min(vestingSeconds, age));
      vestedNow = vestingPrincipalRaw > 0n
        ? (vestingPrincipalRaw * BigInt(elapsed)) / BigInt(vestingSeconds)
        : 0n;
      // Reopening an earlier confirmation after a later claim must never
      // lock previously claimed units again or allow a second payment.
      if (lockedClaimedRaw > vestedNow) vestedNow = lockedClaimedRaw;
      lockedRemainingRaw = vestingPrincipalRaw > vestedNow ? (vestingPrincipalRaw - vestedNow) : 0n;
      const claimableLinearRaw = vestedNow > lockedClaimedRaw ? (vestedNow - lockedClaimedRaw) : 0n;
      const unclaimedImmediateRaw = immediateClaimed ? 0n : immediateRewardRaw;
      claimableRewardRaw = unclaimedImmediateRaw + claimableLinearRaw;
    }

    const claimableTotalRaw = claimablePrincipalRaw + claimableRewardRaw;
    const unlockedPctBps = totalRewardRaw > 0n
      ? Number(((totalRewardRaw - lockedRemainingRaw) * 10000n) / totalRewardRaw)
      : 0;

    return {
      asOf: curNowSec,
      ticketAddress: c.id,
      roundId: c.round,
      roundState: failed ? 'FAILED_PERMANENT' : aborted ? 'TECHNICAL_ABORTED' : 'SUCCEEDED',
      refundRaw: refundRaw.toString(),
      cardCostRaw: rawAmount(c.cardCostRaw)?.toString() ?? null,
      unlockedRewardRaw: (immediateRewardRaw + vestedNow).toString(),
      claimedRewardRaw: ((immediateClaimed ? immediateRewardRaw : 0n) + lockedClaimedRaw).toString(),
      claimedPrincipalRaw: principalDone ? refundRaw.toString() : '0',
      pending,
      pendingRaw: pending ? rawAmount(c.pendingRaw)?.toString() ?? null : null,
      // A local balance movement is not proof of a wallet transfer.
      receivedRaw: null,
      amountRaw: principalRaw.toString(),
      totalRewardRaw: totalRewardRaw.toString(),
      immediateRewardRaw: immediateRewardRaw.toString(),
      vestingPrincipalRaw: vestingPrincipalRaw.toString(),
      vestingStartAt: vestingPrincipalRaw > 0n ? vestingStartAt : null,
      vestingSeconds,
      dynamicVesting,
      principalDone,
      immediateClaimed,
      lockedClaimedRaw: lockedClaimedRaw.toString(),
      forfeited,
      claimablePrincipalRaw: pending ? null : claimablePrincipalRaw.toString(),
      claimableRewardRaw: pending ? null : claimableRewardRaw.toString(),
      claimableTotalRaw: pending ? null : claimableTotalRaw.toString(),
      lockedRemainingRaw: lockedRemainingRaw.toString(),
      canClaim: !pending && !forfeited && claimableTotalRaw > 0n,
      canEarlyExit: false,
      unlockedPctBps,
    };
  }).filter(Boolean);
}

export function demoTicket(state, at, address) {
  const tickets = demoBuildVaultTickets(state, at);
  if (address !== undefined) return tickets.find(t=>t.ticketAddress===address);
  return tickets.find(t=>t.canClaim) ?? tickets.find(t=>t.pending) ?? tickets[0];
}

export function syncDemoVaultSummary(state, nowSec = Math.floor(Date.now() / 1000)) {
  const tickets = demoBuildVaultTickets(state, nowSec);
  let claimable = 0n;
  let locked = 0n;
  for (const t of tickets) {
    claimable += demoRawOrZero(t.claimableTotalRaw);
    locked += demoRawOrZero(t.lockedRemainingRaw);
  }
  const pending=tickets.some(t=>t.pending);
  state.user.a9ClaimableRaw = pending ? null : claimable.toString();
  state.user.a9LockedRaw = locked.toString();
  state.user.a9Claimable = pending ? null : Number(claimable) / 1e9;
  state.user.a9Locked = Number(locked) / 1e9;
}

// A read-only feed of demo balance movements. No wallet data leaves this tab.
function movement(state, kind, amount, tag, gram=0n, ticketAddress) {
  state.movements.unshift({kind,amount:amount.toString(),tag,gram:gram.toString(),time:Date.now(),
    ...(ticketAddress ? {ticketAddress} : {})});
}
export function demoFundsStake(state, amount, opts = {}) {
  const now = Math.floor(Date.now() / 1000);
  if (now < state.round.stakeOpenAt || now >= state.round.stakeCloseAt) return null;
  if ((state.certificates || []).some((cert) => Number(cert.round) === Number(state.round.currentRound))) {
    throw new Error('每轮只能锁仓冲关一次，提前解押后也不可再次参与');
  }
  const amtRaw = (opts?.amountRaw !== undefined && opts?.amountRaw !== null && /^\d+$/.test(String(opts.amountRaw)))
    ? BigInt(String(opts.amountRaw))
    : demoParseA9ToRaw(amount);
  const availRaw = demoGetAvailableRaw(state.user);
  if (amtRaw === null || amtRaw < DEMO_MIN_STAKE_RAW || amtRaw > availRaw) return null;
  const amt = Number(amtRaw) / 1e9;
  const certId = `A9-STAKE-R0${state.round.currentRound}-${Math.floor(100000 + Math.random() * 899999)}`;
  const isFirst6h = now < state.round.earlyCloseAt;
  if (typeof opts?.inFirst6h === 'boolean' && opts.inFirst6h !== isFirst6h) return null;
  const cert = {
    id: certId,
    demoEntryConfirmed: true,
    round: state.round.currentRound,
    stakeTon: amt,
    amountRaw: amtRaw.toString(),
    isFirst6h,
    multiplier: 1,
    weight: amt,
    estRewardA9: null,
    status: 'observation',
    autoRenew: state.user.autoRenew,
    txHash: demoTxHash(),
    timestamp: new Date((now + 8 * 3600) * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)'
  };
  if (opts.cardIds) {
    const used=demoConsumeStakeCards(opts.cardIds, state.round.currentRound, state, amtRaw);
    cert.cardCostRaw=used.cardCostRaw;
  }
  setDemoAvailableRaw(state.user, availRaw - amtRaw);
  state.user.profileMode = 'active';
  state.round.myStakeTon = (Number(state.round.myStakeTon) || 0) + amt;
  state.round.myWeight = (Number(state.round.myWeight) || 0) + amt;
  state.round.totalStakedTon = (Number(state.round.totalStakedTon) || 0) + amt;
  state.certificates.unshift(cert);
  movement(state,'stake',-amtRaw,cert.round,0n,cert.id);
  return cert;
}

export function demoFundsClaim(state, ticketAddress, nowSec = Math.floor(Date.now() / 1000)) {
  if (!ticketAddress || !Number.isSafeInteger(nowSec) || nowSec < 0) return 0;
  const target = demoTicket(state,nowSec,ticketAddress);
  if (!target?.canClaim) return 0;
  const cert = (state.certificates || []).find((c) => c.id === target.ticketAddress);
  const claimTotalRaw = demoRawOrZero(target.claimableTotalRaw);
  if (!cert || claimTotalRaw <= 0n) return 0;
  cert.principalDone = true;
  cert.immediateClaimed = target.roundState === 'SUCCEEDED';
  const vestedNow = demoRawOrZero(target.vestingPrincipalRaw) - demoRawOrZero(target.lockedRemainingRaw);
  cert.lockedClaimedRaw = vestedNow.toString();
  setDemoAvailableRaw(state.user, demoGetAvailableRaw(state.user) + claimTotalRaw);
  syncDemoVaultSummary(state, nowSec);
  movement(state,'claim',claimTotalRaw,target.roundId,0n,target.ticketAddress);
  const claimable = Number(claimTotalRaw) / 1e9;
  const en = state.settings?.language === 'en-US';
  state.ledger.unshift({
    id: `LD-${Date.now().toString().slice(-4)}`,
    type: en ? 'Demo claim' : '模拟领取',
    source: en ? `Round ${target.roundId} demo settlement` : `第 ${target.roundId} 轮模拟结算`,
    amount: `+${raw(claimTotalRaw)} A9`,
    status: en ? 'Demo complete' : '模拟完成',
    time: en ? 'Just now' : '刚刚'
  });
  return claimable;
}

export function demoEarlyExit(state, roundId) {
  if (Math.floor(Date.now() / 1000) >= state.round.stakeCloseAt) return null;
  const active = state.certificates.filter(c => c.round === roundId && c.status === 'observation');
  const totalRaw = active.reduce((sum, c) => sum + demoCertAmountRaw(c), 0n);
  if (totalRaw <= 0n) return null;
  const refundRaw = (totalRaw * 8500n) / 10000n;
  active.forEach(c => { c.status = 'exited'; });
  movement(state,'exit',refundRaw,roundId,0n,active.length===1 ? active[0].id : undefined);
  setDemoAvailableRaw(state.user, demoGetAvailableRaw(state.user) + refundRaw);
  const amount = Number(totalRaw) / 1e9;
  const refund = Number(refundRaw) / 1e9;
  state.round.myStakeTon = Math.max(0, (Number(state.round.myStakeTon) || 0) - amount);
  state.round.myWeight = Math.max(0, (Number(state.round.myWeight) || 0) - amount);
  state.round.totalStakedTon = Math.max(0, (Number(state.round.totalStakedTon) || 0) - amount);
  const en = state.settings?.language === 'en-US';
  state.ledger.unshift({ id: demoTxHash(), type: en ? 'Demo early exit' : '模拟提前解押', amount: `+${raw(refundRaw)} A9`,
    source: en ? `Round ${roundId}` : `第 ${roundId} 轮`, status: en ? 'Demo complete' : '模拟完成',
    time: en ? 'Just now' : '刚刚', cat: 'user' });
  return refund;
}

// 演示战队与成员统计。
export const DEMO_SQUADS = [
  { id: 'TM-0001', zh: 'A9 冒险战队', en: 'A9 Quest Squad', level: 4, memberCount: 412, capacity: 500, lockedA9: 580000 },
  { id: 'TM-8829', zh: '星航冲锋战队', en: 'Star Voyagers', level: 3, memberCount: 84, capacity: 100 },
  { id: 'TM-3042', zh: '金箔典藏战队', en: 'Gold Foil Collectors', level: 3, memberCount: 66, capacity: 100 },
];

export function applyDemoInitialState(state) {
  const { detail } = demoFixture();
  const round = state.round;
  const now = Date.now();
  round.currentRound = detail.roundId;
  round.inFirst6h = true;
  // Local chart sample in USD E8, anchored to the same opening and last quotes.
  const path = [0, 8, 6, 20, 28, 19, 20, 9, 15, 34, 32, 44, 52, 48, 63, 50,
    39, 43, 34, 48, 52, 69, 64, 80, 88, 78, 82, 76, 95, 100];
  round.demoRacePrices = Array.from({length: 117}, (_,i) => {
    const k = Math.floor(i / 4);
    const jitter = i % 4 === 0 ? 0 : Math.sin(i * 2.67) * 2.3 + Math.cos(i) * 1.6;
    const pct = path[k] + ((path[k+1] ?? path[k]) - path[k]) * (i%4)/4 + jitter;
    const open = Number(detail.roundBasePriceUsdE8);
    return Math.round(open + (Number(detail.priceUsdE8)-open)*pct/100) / 1e8;
  });
  round.stakeOpenAt = Math.floor(now / 1000) - 7200;
  round.stakeCloseAt = round.stakeOpenAt + 24 * 3600;
  round.earlyCloseAt = round.stakeOpenAt + 6 * 3600;
  state.user.shortAddress = 'UQ...489f';
  state.user.referralCode = 'A9DEMO';
  state.user.tonBalance = 1250.5;
  setDemoAvailableRaw(state.user, 48200n * DEMO_A9_SCALE);

  state.certificates = [
    {
      id: 'A9-STAKE-R02-641205',
      round: 2,
      stakeTon: 3000,
      amountRaw: '3000000000000',
      multiplier: 1,
      weight: 3000,
      estRewardA9: 15000,
      totalRewardRaw: '15000000000000',
      immediateRewardRaw: '3000000000000',
      vestingPrincipalRaw: '12000000000000',
      vestingStartAt: Math.floor(now / 1000),
      vestingSeconds: DEMO_VESTING_SECONDS,
      principalDone: false,
      immediateClaimed: false,
      lockedClaimedRaw: '0',
      forfeited: false,
      status: 'settled',
      autoRenew: false,
      txHash: 'EQD3F8B19A...4C02',
      timestamp: '2026-11-16 14:22:18 (UTC+8)'
    }
  ];

  const scene = selectedDemoScene();
  state.vaultExample=false;
  // Isolated vault examples. Freeze the release clock at the stated checkpoint
  // so reviewing the first pass cannot change a second pass's quoted amount.
  if (scene === 'empty-vault') {
    state.certificates=[];
    state.user.tonBalance=0;
    setDemoAvailableRaw(state.user,0n);
  } else if (['multi-vault','failed-early','failed-late','aborted','pending','zero-reward','cost-t2-start','cost-t2','cost-t2-end'].includes(scene)) {
    state.vaultExample=true;
    const first={id:'A9-DEMO-R02-000002',round:2,amountRaw:'3000000000000',totalRewardRaw:'1000000000000',status:'settled'};
    const second={id:'A9-DEMO-R01-000001',round:1,amountRaw:'100000000000',totalRewardRaw:'50000000000',status:'settled'};
    const t2={...second, amountRaw:'1000000000000',totalRewardRaw:'8413977832',cardCostRaw:'45000000000'};
    if (scene==='multi-vault') state.certificates=[first,second];
    else if (scene==='cost-t2-start') state.certificates=[t2];
    else if (scene==='cost-t2' || scene==='cost-t2-end') state.certificates=[{
      ...t2,vestingElapsedSec:(scene==='cost-t2'?7:14)*86400,principalDone:true,immediateClaimed:true
    }];
    else if (scene==='pending') state.certificates=[{...second,pending:true,pendingRaw:'110000000000'}];
    else if (scene==='zero-reward') state.certificates=[{...second,totalRewardRaw:'0'}];
    else state.certificates=[{...t2,status:scene==='aborted'?'aborted':'failed',isFirst6h:scene==='failed-early'}];
  }
  if (scene === 'million' || scene === 'whale') {
    // Precision stress samples only. They exercise larger numbers than a
    // three-card entry. Keep the 5× cap and the 20% / 80% split consistent.
    const million = scene === 'million';
    setDemoAvailableRaw(state.user, million ? 8_400_000_123_456_789n : 10_000_000_000n * DEMO_A9_SCALE);
    const initial = million ? 3_286_548_297_654_321n : 1_234_567_890_123_456_789n;
    const amount = Number(initial) / 1e9;
    Object.assign(state.certificates[0], {
      precisionSample: true, stakeTon: amount, weight: amount, amountRaw: String(initial),
      estRewardA9: Number(initial*5n) / 1e9, totalRewardRaw: String(initial*5n),
      immediateRewardRaw: String(initial), vestingPrincipalRaw: String(initial*4n),
    });
  }

  syncDemoVaultSummary(state, Math.floor(now / 1000));
  state.ledger = [];
  state.movements = [];
  state.team = {
    role: 'captain',
    id: 'TM-0001',
    name: 'A9 冒险战队',
    level: 4,
    boostPct: 15,
    membersActive: DEMO_SQUADS[0].memberCount,
    membersTotal: DEMO_SQUADS[0].capacity,
    directInvites: 18,
    teamStakedTon: DEMO_SQUADS[0].lockedA9,
    teamStakedTarget: 700000,
    captainHistoryA9: 184200,
    tgGroupBound: true,
    tgGroupHandle: '@A9_Star_Squad',
    tgGroupMembers: 468,
    recruitMinTon: 50,
    topMembers: [
      { rank: '#01', addr: 'UQ...9F21', ton: 52000 },
      { rank: '#02', addr: 'EQ...4A18', ton: 38000 },
      { rank: '#03', addr: 'UQ...B702', ton: 25000 }
    ]
  };

}

export const DEMO_QC_TIERS = {
  T1: { tier: 'T1', rank: 1, zh: 'T1 冲关卡', en: 'T1 Quest Card', faceValueRaw: '100000000000', fusableTo: 'T2', fusionInputCount: 10, fusionFeeA9Raw: '5000000000', officialCapPriceRaw: null },
  T2: { tier: 'T2', rank: 2, zh: 'T2 冲关卡', en: 'T2 Quest Card', faceValueRaw: '1000000000000', fusableTo: 'T3', fusionInputCount: 10, fusionFeeA9Raw: '20000000000', officialCapPriceRaw: null },
  T3: { tier: 'T3', rank: 3, zh: 'T3 冲关卡', en: 'T3 Quest Card', faceValueRaw: '10000000000000', fusableTo: 'T4', fusionInputCount: 10, fusionFeeA9Raw: '200000000000', officialCapPriceRaw: null },
  T4: { tier: 'T4', rank: 4, zh: 'T4 冲关卡', en: 'T4 Quest Card', faceValueRaw: '100000000000000', fusableTo: 'T5', fusionInputCount: 10, fusionFeeA9Raw: '1000000000000', officialCapPriceRaw: '2500000000000' },
  T5: { tier: 'T5', rank: 5, zh: 'T5 冲关卡', en: 'T5 Quest Card', faceValueRaw: '1000000000000000', fusableTo: null, fusionInputCount: null, fusionFeeA9Raw: null, officialCapPriceRaw: '25000000000000' },
};

const demoQuestCardsStore = {
  initialized: false,
  newbieClaimed: false,
  cards: [],
  listings: [],
  seq: 100,
  // Local T4 and T5 series start after this sample's known issuance.
  lastSerial: { T4: 54, T5: 5 },
};

function makeDemoQuestCard(id, tier, tradable, sourceKind, now, serialNo = null) {
  const sp = DEMO_QC_TIERS[tier];
  return {
    cardId: id,
    serialNo,
    ownerUserId: 'demo_user_01',
    ownerWalletKey: 'UQ...489f',
    tier,
    labelZh: sp.zh,
    labelEn: sp.en,
    faceValueRaw: sp.faceValueRaw,
    tradable,
    fusable: Boolean(tradable && sp.fusableTo),
    sourceKind,
    status: 'OWNED',
    lockedRoundId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function ensureDemoQuestCards() {
  if (demoQuestCardsStore.initialized) return demoQuestCardsStore;
  const now = Math.floor(Date.now() / 1000);
  const cards = [];
  for (let i = 1; i <= 12; i += 1) cards.push(makeDemoQuestCard(`qc_demo_t1_${i}`, 'T1', true, 'CHEST', now - 300));
  for (let i = 1; i <= 3; i += 1) cards.push(makeDemoQuestCard(`qc_demo_t2_${i}`, 'T2', true, 'CHEST', now - 300));
  cards.push(makeDemoQuestCard('qc_demo_t3_1', 'T3', true, 'CHEST', now - 300));
  demoQuestCardsStore.cards = selectedDemoScene()==='empty-vault' ? [] : cards;

  demoQuestCardsStore.listings = [
    { listingId: 'qcl_demo_1', cardId: 'qc_ext_1', sellerUserId: '8801', sellerWalletAddress: 'UQ9F...8821', tier: 'T2', labelZh: 'T2 冲关卡', labelEn: 'T2 Quest Card', faceValueRaw: '1000000000000', askA9Raw: '45000000000', feeBps: 400, status: 'OPEN', createdAt: now - 420 },
    { listingId: 'qcl_demo_2', cardId: 'qc_ext_2', sellerUserId: '8802', sellerWalletAddress: 'EQ3A...410C', tier: 'T3', labelZh: 'T3 冲关卡', labelEn: 'T3 Quest Card', faceValueRaw: '10000000000000', askA9Raw: '380000000000', feeBps: 400, status: 'OPEN', createdAt: now - 310 },
    { listingId: 'qcl_demo_3', cardId: 'qc_ext_3', sellerUserId: '8803', sellerWalletAddress: 'UQ7B...19E4', tier: 'T4', labelZh: 'T4 冲关卡', labelEn: 'T4 Quest Card', serialNo: 19, faceValueRaw: '100000000000000', askA9Raw: '1980000000000', feeBps: 400, status: 'OPEN', createdAt: now - 190 },
    { listingId: 'qcl_demo_4', cardId: 'qc_ext_4', sellerUserId: '8804', sellerWalletAddress: 'EQ5C...72A9', tier: 'T5', labelZh: 'T5 冲关卡', labelEn: 'T5 Quest Card', serialNo: 3, faceValueRaw: '1000000000000000', askA9Raw: '18500000000000', feeBps: 400, status: 'OPEN', createdAt: now - 85 },
  ];
  if (selectedDemoScene() === 'whale') {
    demoQuestCardsStore.listings[0].askA9Raw = '1234567890123456789';
    demoQuestCardsStore.listings[1].askA9Raw = '700000000000000000';
    demoQuestCardsStore.listings[2].askA9Raw = '10000000000000000000';
  }
  demoQuestCardsStore.initialized = true;
  return demoQuestCardsStore;
}

export function demoQuestCardsMine() {
  const s = ensureDemoQuestCards();
  const visible = s.cards.filter((c) => c.status !== 'FUSED_BURNED');
  const summaryByTier = {};
  for (const t of ['T1', 'T2', 'T3', 'T4', 'T5']) {
    const owned = visible.filter((c) => c.tier === t && c.status === 'OWNED');
    summaryByTier[t] = {
      owned: owned.length,
      tradableOwned: owned.filter((c) => c.tradable).length,
      fusableOwned: owned.filter((c) => c.fusable).length,
      listed: visible.filter((c) => c.tier === t && c.status === 'LISTED').length,
    };
  }
  return {
    cards: visible.map((c) => ({ ...c })),
    summaryByTier,
    ...(selectedDemoScene() === 'fuse-on' ? { demoPreferredFusionTier: 'T1' } : {}),
    newbieClaimed: s.newbieClaimed,
    discountVouchers: [],
    pendingStakeIntents: [],
  };
}

/** 演示模式：核销本轮选入的 1–3 张冲关卡，同步标记 lockedRoundId 与 CONSUMED 状态并记入账本 */
export function demoConsumeStakeCards(cardIds = [], roundId = 3, state = null, expectedAmountRaw = null) {
  const s = ensureDemoQuestCards();
  const ids = [...new Set((Array.isArray(cardIds) ? cardIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
  const rId = Number(roundId) || 3;
  const usedInRound = s.cards.filter((c) => Number(c.lockedRoundId) === rId && (c.status === 'CONSUMED' || c.status === 'LOCKED_IN_ROUND'));
  if (usedInRound.length) throw new Error('每轮只能锁仓冲关一次，提前解押后也不可再次参与');
  if (usedInRound.length + ids.length > 3) {
    throw new Error(`本轮已使用 ${usedInRound.length}/3 个卡槽，剩余 ${Math.max(0, 3 - usedInRound.length)} 个卡槽`);
  }
  const usedNewbie = usedInRound.filter((c) => c.sourceKind === 'NEWBIE_FREE').length;
  const targets = ids.map((id) => s.cards.find((c) => c.cardId === id && c.status === 'OWNED')).filter(Boolean);
  if (targets.length !== ids.length) throw new Error('所选冲关卡状态已变更，请重新选卡');
  const addNewbie = targets.filter((c) => c.sourceKind === 'NEWBIE_FREE').length;
  if (usedNewbie + addNewbie > 1) {
    throw new Error('每轮最多使用 1 张新人卡，其余卡槽请使用其他类型的冲关卡');
  }
  const now = Math.floor(Date.now() / 1000);
  const totalFaceRaw = targets.reduce((sum, card) => sum + BigInt(card.faceValueRaw), 0n);
  if (!targets.length || (expectedAmountRaw !== null && totalFaceRaw !== expectedAmountRaw)) {
    throw new Error('锁仓额度与所选卡片不符，请重新选卡');
  }
  const cardCostRaw = cardCost(targets)?.toString() ?? null;
  for (const c of targets) {
    c.status = 'CONSUMED';
    c.lockedRoundId = rId;
    c.updatedAt = now;
  }
  if (state?.ledger) {
    const en = state.settings?.language === 'en-US';
    state.ledger.unshift({
      id: `QC-${Date.now().toString().slice(-4)}`,
      type: en ? `Round ${rId} demo entry × ${targets.length}` : `第 ${rId} 轮冲关卡参赛（${targets.length} 张）`,
      source: targets.map((c) => c.tier).join(' + '),
      amount: `${raw(totalFaceRaw)} A9`,
      status: en ? 'Demo cards used' : '模拟已用卡',
      time: en ? 'Just now' : '刚刚',
      cat: 'user',
    });
  }
  return {
    roundId: rId,
    consumedIds: ids,
    cardCostRaw,
    totalFaceRaw: totalFaceRaw.toString(),
    usedSlots: usedInRound.length + ids.length,
    remainingSlots: Math.max(0, 3 - (usedInRound.length + ids.length)),
  };
}

export { DEMO_A9_SCALE, setDemoAvailableRaw, movement, ensureDemoQuestCards };
export { REALM_S53_TIERS as BLIND_CHEST_TIERS, BLIND_CHEST_VERSION, blindRewardAt } from '../../../backend/src/paid-chest-rewards.mjs';

// Available to this isolated demo adapter only. No production stores or credentials.
export {makeDemoQuestCard};
export function loadDemoCards(cards){
  Object.assign(demoQuestCardsStore,cards);
}
