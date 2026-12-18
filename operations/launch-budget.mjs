#!/usr/bin/env node
// A9 上线预算与顺序：从 ops 配置计算各角色最低 GRAM、建议缓冲与主网上线步骤（只读、离线）。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.mjs';

const ROLE_NOTES = {
  deployer: '两次部署（主币/主控/票据代码）附款与网络费；部署后余额可回收',
  treasury: '铸币、弃权、分批注资的附款；之后作为长期金库',
  multisig: '2/3 多签：角色治理/应急与后续注资来源',
  presaleHotWallet: '商城热钱包：发货/退款 gas 与手续费，靠销售进项持续补充',
  teamWallet: '只接收 A9，不主动发交易时无需常驻 GRAM',
  keeper: '结算/中止/重试等运维发送方',
  roundOpener: '开轮、角色治理与急停发送方',
};

export function computeBudget(cfg) {
  const rows = [];
  let minTotal = 0;
  for (const [role, info] of Object.entries(cfg.roles || {})) {
    const min = Number(info.minTonGram || 0);
    const alert = Number(info.alertBelowGram || 0);
    rows.push({ role, address: info.address, placeholder: info.placeholder === true, minTonGram: min, alertBelowGram: alert, note: ROLE_NOTES[role] || '' });
    minTotal += min;
  }
  const buffer = Math.max(0.5, Math.round(minTotal * 0.25 * 10) / 10);
  return { rows, minTotalGram: Math.round(minTotal * 1000) / 1000, bufferGram: buffer, recommendedTotalGram: Math.round((minTotal + buffer) * 1000) / 1000 };
}

export const LAUNCH_SEQUENCE = [
  ['0. 本地候选', '运行 node operations/preflight.mjs --config operations/config/mainnet.json --production；全部测试/verify.sh --long 通过；候选清单与 commit 固化。'],
  ['1. GitHub', '业主授权后推送核定分支；不 force push、不合并 main；推后全新克隆复验。'],
  ['2. 旧资源备份', '按 operations/backup.mjs --remote-plan 导出所有旧 A9 D1/Worker/Pages/队列/KV/DO/路由并记录 SHA-256 与恢复书签；逐库 reconcile。'],
  ['3. 旧资源清理', '业主书面授权后删除旧 A9 专属资源（保留 a9.lat 域名区、@A9_TonBot 与非 A9 资源）；test.a9.lat 下线。'],
  ['4. 新生产环境（开关全关）', '新建 D1（执行 backend/db/baseline.sql）、Worker、Pages、队列、Cron；注入密钥；核对 HTTPS/CORS/ton_proof 域/限流/备份。'],
  ['5. 主网合约部署', '按 contracts/v17.5 重新派生地址；部署 JettonMaster → RoundController →（StakeTicket 由控制器按需部署）；硬校验 codes.jettonWalletCode/ticketCode 与 metadata URI；逐笔核对回执。'],
  ['6. 铸币/弃权/注资/加池', '铸币 100 亿 A9；永久弃权；国库注入两池（7B/1.2B）；按业主决定划转商城库存与初始池子资金；逐步核对链上总量与余额。'],
  ['7. 双端只读验收', '部署前端只读包到 a9.lat/www.a9.lat/app.a9.lat；核对只读数据来自新 API；不开放签名。'],
  ['8. 小额真实联验', '按单独授权的额度完成下单→付款→确认→发货→对账全链路；开一项开关验证一项。'],
  ['9. 全功能开放', '业主确认后按波次开启：商城→宝箱→市场→合成→购卡→锁仓→播报；确认 liveFundsEnabled 与 A9_PILOT_MODE。'],
  ['10. 值守', '每日：reconcile、monitor、备份、心跳、长期票据 TON 租金检查；异常按 operations/emergency.mjs 手册处理。'],
];

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; };
  const cfg = await loadConfig(resolve(arg('--config', resolve(import.meta.dirname, 'config/mainnet.example.json'))));
  const budget = computeBudget(cfg);
  const report = { network: cfg.network, protocolVersion: cfg.protocolVersion, exampleOnly: cfg.exampleOnly === true, budget, sequence: LAUNCH_SEQUENCE };
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`A9 ${cfg.protocolVersion} (${cfg.network}) 最低 GRAM 计划${cfg.exampleOnly ? '（示例配置）' : ''}`);
    for (const r of budget.rows) console.log(`  ${r.role.padEnd(17)} 最低 ${String(r.minTonGram).padEnd(5)} GRAM  告警线 ${String(r.alertBelowGram).padEnd(4)}  ${r.note}`);
    console.log(`  合计最低 ${budget.minTotalGram} GRAM + 建议网络费缓冲 ${budget.bufferGram} GRAM = 建议准备 ${budget.recommendedTotalGram} GRAM`);
    console.log('\n上线顺序（逐项授权，不可合并自动执行）:');
    for (const [title, detail] of report.sequence) console.log(`  ${title}: ${detail}`);
  }
}
