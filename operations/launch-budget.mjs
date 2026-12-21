#!/usr/bin/env node
// A9 v17.5 上线预算与顺序（保留旧底线计算，另标主网启动计划）。
//
// 金额口径：
//   - 部署预算来自 operations/lib/v175-economics.mjs 的 canonical 参数 +
//     2026-12-18 测试网逐笔实测交易（attach、手续费、留存、退款全部可复算）。
//   - 同一地址的多个角色（multisig / keeper / roundOpener）只计一次。
//   - 库存（A9）与运营（GRAM 浮存）分开列出，不重复计入部署资金。
//   - 传 `--balances <mainnet-wallet-state.json>` 可按链上余额算净补额；
//     不传时只给预算，不给充值指令。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { loadConfig } from './lib/config.mjs';
import {
  V175_MAINNET_EXECUTION,
  V175_TESTNET_EXECUTION_EVIDENCE,
  V175_OTHER_BUDGET,
  computeExecutionBudget,
  groupRolesByAddress,
} from './lib/v175-economics.mjs';

const HOT_WALLET_NOTE = '热钱包旧最低底线 0.2 GRAM，主网实际启动计划 1 GRAM';

export const ROLE_NOTES = {
  deployer: '步骤 1/4：部署 JettonMaster 与 RoundController（两个部署附款 0.5 + 1.5 GRAM）',
  treasury: '步骤 2/3/5：MintOnce、永久弃权、82 亿注资；含退回款',
  multisig: '2/3 多签（与 keeper / roundOpener 同一地址）：开轮、结算/中止、治理、应急',
  presaleHotWallet: HOT_WALLET_NOTE,
  teamWallet: '销售收款与团队释放，P0-1 补款时需另备本金和 gas',
  keeper: '与 multisig 同址，已合并计一次',
  roundOpener: '与 multisig 同址，已合并计一次',
};

const GRAM_DECIMALS = 9;

function gramFromNano(nano) {
  const n = BigInt(nano);
  const whole = n / 1_000_000_000n;
  const frac = (n % 1_000_000_000n).toString().padStart(GRAM_DECIMALS, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function nanoFromGramString(value) {
  const [whole, frac = ''] = String(value).split('.');
  return BigInt(whole || '0') * 1_000_000_000n + BigInt((frac + '000000000').slice(0, 9));
}

/**
 * Build the address-keyed budget for a config + optional live balance snapshot.
 * `balances` is the JSON written by operations/mainnet-wallet-state.mjs.
 */
export function computeBudget(cfg, { balances = null } = {}) {
  const execution = computeExecutionBudget();
  const groups = groupRolesByAddress(cfg);
  const balanceByAddress = new Map((balances?.wallets || []).map((w) => [w.address, w]));
  const sharedOps = V175_OTHER_BUDGET.operations.sharedMultisig;
  const hot = V175_OTHER_BUDGET.inventory;
  const addressPlan = [];
  for (const group of groups) {
    const roles = group.roles;
    const reasons = [];
    let requiredNano = 0n;
    const consider = (nano, reason) => {
      const n = BigInt(nano);
      if (n > requiredNano) requiredNano = n;
      reasons.push(reason);
    };
    if (roles.includes('deployer')) consider(execution.senders.deployer.recommendedStartNano, 'deployment:deployer（步骤1/4）');
    if (roles.includes('treasury')) consider(execution.senders.treasury.recommendedStartNano, 'deployment:treasury（步骤2/3/5）');
    if (roles.some((r) => sharedOps.roles.includes(r))) consider(nanoFromGramString(sharedOps.minimumGram), 'operations:共享多签浮存（1.0 GRAM）');
    if (roles.includes('presaleHotWallet')) consider(nanoFromGramString(hot.hotWalletFloatGram), `inventory:${HOT_WALLET_NOTE}`);
    const live = balanceByAddress.get(group.raw) || null;
    const currentBalanceNano = live ? BigInt(live.balanceNano || '0') : null;
    const shortfallNano = currentBalanceNano === null ? null : (requiredNano > currentBalanceNano ? requiredNano - currentBalanceNano : 0n);
    const configMin = Math.max(...roles.map((r) => Number(cfg.roles?.[r]?.minTonGram ?? 0)));
    addressPlan.push({
      address: group.raw,
      roles,
      label: roles.join('/'),
      requiredStartNano: requiredNano.toString(),
      requiredStartGram: gramFromNano(requiredNano),
      reasons,
      configMinTonGram: configMin,
      configMatchesBudget: nanoFromGramString(configMin) === requiredNano,
      state: live?.state ?? null,
      walletVersion: live?.walletVersion ?? null,
      currentBalanceNano: currentBalanceNano === null ? null : currentBalanceNano.toString(),
      currentBalanceGram: currentBalanceNano === null ? null : gramFromNano(currentBalanceNano),
      shortfallNano: shortfallNano === null ? null : shortfallNano.toString(),
      shortfallGram: shortfallNano === null ? null : gramFromNano(shortfallNano),
      surplusNano: currentBalanceNano === null ? null : (currentBalanceNano > requiredNano ? (currentBalanceNano - requiredNano).toString() : '0'),
    });
  }

  const deployerRequired = BigInt(execution.senders.deployer.recommendedStartNano);
  const treasuryRequired = BigInt(execution.senders.treasury.recommendedStartNano);
  const operationsMinimumNano = nanoFromGramString(sharedOps.minimumGram) + nanoFromGramString(hot.hotWalletFloatGram);
  const deploymentRecommendedNano = deployerRequired + treasuryRequired;
  const totalRecommendedNano = deploymentRecommendedNano + operationsMinimumNano;

  // Per-role rows kept for legacy callers/tests: duplicated addresses show 0 on
  // alias roles so summing the column never double-counts a shared wallet.
  const rows = [];
  for (const [role, info] of Object.entries(cfg.roles || {})) {
    const raw = groupRolesByAddress({ roles: { [role]: info } })[0]?.raw || info.address;
    const plan = addressPlan.find((item) => item.address === raw);
    const isPrimaryForShared = roles_primary(cfg, role);
    const minTonGram = isPrimaryForShared && plan ? Number(plan.requiredStartGram) : 0;
    rows.push({
      role,
      address: raw,
      rolesAtAddress: plan?.roles || [role],
      placeholder: info.placeholder === true,
      minTonGram,
      alertBelowGram: Number(info.alertBelowGram ?? 0),
      note: ROLE_NOTES[role] || '',
    });
  }

  const totalsWithBalances = balances ? {
    currentBalanceNano: addressPlan.reduce((acc, item) => acc + BigInt(item.currentBalanceNano || '0'), 0n).toString(),
    shortfallNano: addressPlan.reduce((acc, item) => acc + BigInt(item.shortfallNano || '0'), 0n).toString(),
    shortfallGram: gramFromNano(addressPlan.reduce((acc, item) => acc + BigInt(item.shortfallNano || '0'), 0n)),
  } : null;

  return {
    schema: 'a9-v175-gram-budget/2',
    network: cfg.network,
    protocolVersion: cfg.protocolVersion,
    exampleOnly: cfg.exampleOnly === true,
    execution,
    planRequirement: {
      deployerStartNano: deployerRequired.toString(),
      treasuryStartNano: treasuryRequired.toString(),
      operationsFloatNano: operationsMinimumNano.toString(),
      totalRecommendedNano: totalRecommendedNano.toString(),
      totalRecommendedGram: gramFromNano(totalRecommendedNano),
      deploymentRecommendedNano: deploymentRecommendedNano.toString(),
      deploymentRecommendedGram: gramFromNano(deploymentRecommendedNano),
    },
    addressPlan,
    rows,
    inventory: V175_OTHER_BUDGET.inventory,
    operations: V175_OTHER_BUDGET.operations,
    balances: balances ? { generatedAt: balances.generatedAt, globalId: balances.globalId, masterchainSeqno: balances.masterchainSeqno } : null,
    totalsWithBalances,
    // Legacy numeric aliases (deployment start + ongoing float, by address).
    minTotalGram: Number(gramFromNano(deploymentRecommendedNano + operationsMinimumNano)),
    recommendedTotalGram: Number(gramFromNano(totalRecommendedNano)),
    bufferGram: Number(gramFromNano(totalRecommendedNano - deploymentRecommendedNano - operationsMinimumNano)),
  };
}

/** Only the first role at a shared address carries the budget row value. */
function roles_primary(cfg, role) {
  const address = cfg.roles?.[role]?.address;
  const entries = Object.entries(cfg.roles || {});
  const first = entries.find(([, info]) => info.address === address);
  return first ? first[0] === role : true;
}

export const LAUNCH_SEQUENCE = [
  ['0. 本地候选', 'node operations/preflight.mjs --production --config operations/config/mainnet.public.json --wrangler backend/wrangler.public.toml；目标测试仅针对变更与关键风险，不再用全量重复凑数。'],
  ['1. GitHub', '只推核定 commit；不强推、不合并 main；推后全新克隆复验（本轮不自动推送）。'],
  ['2. 旧资源备份', '按 docs/78 逐库导出旧 A9 有状态资源到仓库外受控目录；记录 SHA-256、恢复书签、隔离还原与对账。备份授权不等于删除授权。'],
  ['3. 旧资源清理', '备份通过且新站切换稳定后，按精确资源 ID 单独取得删除授权；禁止按名称前缀批量删除。test.a9.lat 列入退役。'],
  ['4. 新生产环境（开关全关）', '保护已建的 a9-v175-prod-ledger（UUID、迁移、78 表、绑定已核对）；已建资源不重复初始化；Worker/Pages 待真实主网地址后部署，两个 REPLACE_AFTER_V175_* 占位保持原样。'],
  ['5. 主网五步', '部署 JettonMaster → MintOnce 100 亿 → 核对 treasury JettonWallet 实收后 DropMinterAdmin 永久弃权 → 核对弃权与管理员为空后部署 RoundController → OP_TOP_UP_POOL 82 亿。每步一个授权、一份签名、一份回执核对。'],
  ['6. 核对守恒', '最终核对奖励池 70 亿、团队池 12 亿、控制器 JettonWallet 82 亿、treasury 余额 18 亿；缓冲 TON 余额与长期租金按 docs/20 计提。库存转移另行授权。'],
  ['7. 双端只读验收', '先预览域核对 health/config/HTTPS/CORS/ton_proof/权限/心跳；再逐域切换 api → 根域 → www → app；旧站保留回滚。'],
  ['8. 小额真实联验', '按单独授权的额度完成网页与 Telegram 下单→付款→确认→发货→发卡→通知→退款→对账；不预先开放业务。'],
  ['9. 全功能公开', '按波次单独获授权打开网页与 Telegram 两个支付批准及业务开关，最后 liveFundsEnabled 与 A9_PILOT_MODE=public；不缩减首发范围。'],
  ['10. 值守', '每日 reconcile、monitor、backup、心跳、租金检查；异常按 operations/emergency.mjs 处置；链上交易不可靠代码回滚撤销。'],
];

function printHuman(report) {
  const e = report.execution;
  console.log(`A9 ${report.protocolVersion}（${report.network}）GRAM 预算 — canonical 参数与 2026-12-18 测试网逐笔实测一致${report.exampleOnly ? '（示例配置）' : ''}`);
  console.log('\n[部署阶段 · 五步]');
  for (const [senderRole, s] of Object.entries(e.senders)) {
    console.log(`  ${senderRole}：累计支出 ${gramFromNano(s.grossDebitNano)} GRAM；净消耗 ${gramFromNano(s.netCostNano)}；过闸最低起始 ${gramFromNano(s.gateMinimumStartNano)}；含 0.10 GRAM 后缓冲最低 ${gramFromNano(s.minimumStartNano)}；建议起始 ${gramFromNano(s.recommendedStartNano)} GRAM；完成后余 ${gramFromNano(s.afterRecommendedNano)}`);
    for (const row of s.steps) {
      console.log(`     步骤 ${row.step} ${row.id}: attach ${gramFromNano(row.attachNano)} GRAM，发送前余额门槛 ${gramFromNano(row.gateNano)} GRAM，实测钱包扣款 ${gramFromNano(row.debitNano)} GRAM（净 ${gramFromNano(row.netCostNano)}）`);
    }
  }
  console.log(`  部署建议起始合计 ${e.deployment.recommendedStartTotalGram} GRAM（最低 ${e.deployment.minimumStartTotalGram}）；实测净成本 ${e.deployment.netCostGram} GRAM = 新账户留存 ${gramFromNano(e.deployment.retainedInNewAccountsNano)} + 烧掉手续费 ${gramFromNano(e.deployment.feesBurnedNano)}；treasury 步骤5 退回 ${gramFromNano(e.deployment.treasuryRefundNano)} GRAM 已扣除。`);
  console.log('\n[运营/库存浮存 · 按地址去重]');
  for (const item of report.addressPlan) {
    console.log(`  ${item.address}  [${item.label}]  ${item.requiredStartGram} GRAM${item.configMatchesBudget ? '' : `  ⚠ config min=${item.configMinTonGram} 与预算不一致`}`);
  }
  console.log(`  ${HOT_WALLET_NOTE}。表中金额、合计和缺口均按旧底线计算。商城与池子初始库存合计上限 10,000,000 A9（${report.inventory.a9CapRaw} raw），从 treasury 剩余 18 亿 A9 单独授权划转。`);
  console.log(`\n旧底线合计 ${report.planRequirement.totalRecommendedGram} GRAM = 部署 ${report.planRequirement.deploymentRecommendedGram} + 运营浮存 ${gramFromNano(report.planRequirement.operationsFloatNano)}（不含库存，不含长期租金）。`);
  if (report.balances) {
    console.log(`\n[链上实时余额 · ${report.balances.generatedAt} · seqno ${report.balances.masterchainSeqno}]`);
    for (const item of report.addressPlan) {
      console.log(`  ${item.label}  state=${item.state}  当前 ${item.currentBalanceGram} GRAM  需要 ${item.requiredStartGram}  净补 ${item.shortfallGram} GRAM`);
    }
    console.log(`  当前合计 ${gramFromNano(report.totalsWithBalances.currentBalanceNano)} GRAM；净补合计 ${report.totalsWithBalances.shortfallGram} GRAM（仅供已确认控制权的钱包使用，未确认前不要充值）。`);
  } else {
    console.log('\n（未提供 --balances 链上快照：不输出净补额；先运行 node operations/mainnet-wallet-state.mjs --out output/mainnet-wallet-state.json）');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; };
  const cfg = await loadConfig(resolve(arg('--config', resolve(import.meta.dirname, 'config/mainnet.example.json'))));
  const balancesPath = arg('--balances');
  const balances = balancesPath ? JSON.parse(await readFile(resolve(balancesPath), 'utf8')) : null;
  const report = computeBudget(cfg, { balances });
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    printHuman(report);
    console.log('\n上线顺序（逐项授权，不可合并自动执行）:');
    for (const [title, detail] of LAUNCH_SEQUENCE) console.log(`  ${title}: ${detail}`);
  }
}
