#!/usr/bin/env node
// A9 应急手册生成器：输出可直接照抄执行的步骤与命令（默认只打印，不执行任何外部操作）。
// 所有涉及 Cloudflare/链上/签名的命令都必须由持有人在对应授权下人工执行。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Commands below are printed only. Run from the repository root after reviewing the actual file.
const API_CONFIG = 'backend/wrangler.public.toml';
const PLAN = 'operations/config/mainnet.public.json';
function deployApi(stage) {
  // Refuse to redeploy an unchanged public snapshot when the operator intended to close.
  return `node -e 'if (require("./${PLAN}").launch?.stage !== "${stage}") process.exit(1)' && `
    + `node operations/preflight.mjs --production --config ${PLAN} --wrangler ${API_CONFIG} && `
    + `npx wrangler deploy --config ${API_CONFIG} --env production`;
}
const CHECK_API = `核对受控配置 ${API_CONFIG} 的 production 环境指向 a9-v175-prod-api、主网 D1 和 src/production-entry.mjs（FundingAlert）。保存当前版本及配置，缺文件、预检失败或目标不符时禁止部署。`;
const CLOSE_API = `在独立受控工作副本内按原路径准备 ${API_CONFIG} 和 ${PLAN}，同步设为 closed。将 7 个业务开关 A9_PRESALE_OPEN、A9_CHEST_OPEN_ENABLED、A9_BROADCAST_ENABLED、A9_CARD_MARKET_ENABLED、A9_CARD_FUSE_ENABLED、A9_CARD_OFFICIAL_CAP_ENABLED、A9_CARD_STAKE_ENABLED 全部置 "0"，同时将 A9_WEB_CHECKOUT_APPROVED 与 A9_TELEGRAM_GRAM_CHECKOUT_APPROVED 置 "0"。设置 A9_LAUNCH_STAGE=closed、A9_LIVE_FUNDS_ENABLED=0、A9_PUBLIC_READ_ONLY=1、A9_PILOT_MODE=allowlist、A9_PILOT_ALLOWLIST_WALLETS 为空、A9_BRONZE_LAUNCH_ONLY=0，保留 A9_REQUIRE_RUNNER_HEARTBEAT=1。仅在该副本根目录预检和部署，不得覆盖 public 原件。`;

const ACTIONS = {
  'pause-new-orders': {
    title: '暂停新增付费箱订单（保持已付订单履约）',
    when: '低库存、异常出账、对账差异、行情/心跳告警需要止住新增风险时',
    steps: [
      CHECK_API,
      '仅停卖时，经授权同时阻止 POST /api/presale/intent 与 POST /api/presale/direct-intent 创建新单，覆盖所有 API 入口。保留服务端已鉴权、原钱包与原幂等键匹配且 recoverOnly === true 的直付原单恢复。恢复失败不得转为新单。核实两个入口均拒绝新单，已付款订单仍能查询和履约。保留生产 Container Runner 与心跳。',
      'public 阶段禁止单独关闭部分开关，否则触发 LAUNCH_STAGE_GATES_INCOMPLETE。仅当需要扩大到全站只读且获单独授权时，才使用下列配置和部署命令。先备份 D1。',
      CLOSE_API,
      '查看 Runner 心跳与 operations/reconcile.mjs 输出。全站只读会影响其他写入和定时任务，须跟踪在途订单至结案。',
    ],
    commands: [
      deployApi('closed'),
      'node operations/monitor.mjs --config operations/config/mainnet.public.json --db <本地同步库> --json',
    ],
  },
  'pause-all': {
    title: '全量暂停（停单 + 停止发卡/交易/合成/锁仓 + 暂停 runner 签名）',
    when: '确认资金异常、合约/密钥疑似泄漏、账目无法对平时（影响在途订单，必须先评估）',
    steps: [
      CHECK_API,
      CLOSE_API,
      '先备份 D1，部署并验证 API 已只读。再经单独授权将 a9-v175-prod-runner 切到 RUNNER_MODE=off，撤销执行确认。核实容器停止、租约释放且旧进程不会重启。仅关闭 API 无法停止独立签名容器。',
      '记录停机时间、在途签名任务与待发货订单；链上已广播交易不可回滚，只能等待/核对。',
      '恢复前必须先完成对账、余额核对与原因确认，再按 resume 步骤逐项开启。',
    ],
    commands: [
      deployApi('closed'),
    ],
    warnings: ['停止 runner 期间已付款订单不会自动发货/退款；恢复后由租约与持久化记录继续，禁止手工重发签名。'],
  },
  resume: {
    title: '恢复业务（需业主单独授权）',
    when: '原因已修复，余额、在途支付、退款和回执已核对',
    steps: [
      CHECK_API,
      '先确认旧 A9mini 无同址自动发币或退款任务，生产 Runner 租约与心跳唯一，签名钱包及储备正常。禁止重置游标。',
      '恢复已审核的 public 配置快照，与 operations/config/mainnet.public.json 一起预检。确认 A9_LAUNCH_STAGE=public、A9_LIVE_FUNDS_ENABLED=1、A9_PUBLIC_READ_ONLY=0、A9_PILOT_MODE=public、A9_REQUIRE_RUNNER_HEARTBEAT=1 及全套业务与支付开关一致。',
      '仅停卖且配置未变时无需部署。核实健康、订单查询、收款地址和告警后，按授权撤销下单拦截，持续核对账本。',
    ],
    commands: [deployApi('public'), 'node operations/reconcile.mjs --db <本地同步库> --json'],
  },
  'runner-restart': {
    title: '历史 Mac Runner 重启/恢复（当前主网禁用，禁止与 Container Runner 并行）',
    when: 'Mac 重启后、runner 心跳过期、更新代码后',
    steps: [
      '确认私钥/钱包文件仍在受控路径且权限 600，配置文件未被修改。',
      '执行 node runner/a9-runner.mjs status --check-config --live 查看 launchd 与实盘离线配置；启动前另查数据库心跳。',
      '启动后 1 分钟内确认心跳恢复；若持续离线，按 runner/README.md 的故障树排查日志。',
      '不要在未核对租约/广播状态前重复触发同一订单出账；runner 会先查链再决定。',
    ],
    commands: ['node runner/a9-runner.mjs status --check-config --live', 'node runner/a9-runner.mjs start --live --plan'],
  },
  'deposit-stuck': {
    title: '结算/中止返回 DepositPending(250) 或入金长时间未确认',
    when: '轮次 in-flight 入金未在 30 秒内完成确认，或监控 PENDING_DEPOSIT_STUCK',
    steps: [
      '调用 get_round(roundId) 读取 pendingDeposits；确认是否仍有待确认记录。',
      '通过链上事件/账本找到待确认的 depositId；调用 get_pending_deposit(depositId) 核对 roundId/owner/amountRaw/isEarly。',
      '任何人可发送 RetryDepositAck{queryId, depositId, roundId, owner}，净可用至少 0.05 GRAM（建议附 0.06–0.1 以覆盖控制器存储欠费）。',
      '票据若已欠费冻结，先给票据空 body 纯 TON 充值租金再重试；若票据未入账且 bounce 丢失，升级人工核对（合约无自动清除路径）。',
      '确认恢复后重新执行 SettleRound / AbortRound；禁止绕过 pendingDeposits 校验或手动改账。',
    ],
  },
  'ticket-confirm-stuck': {
    title: '领取/退出确认丢失（pendingTicketConfirms 滞留）',
    when: '用户已发起 TicketClaim/TicketEarlyExit 但票据 pending 未解除',
    steps: [
      '调用 get_pending_ticket_confirm(ticket) 取到 {kind, queryId, firstRaw, secondRaw}。',
      '任何人发送 RetryTicketConfirm{queryId: pending.queryId, ticket}，净可用至少 0.12 GRAM（转发 0.1 GRAM）。',
      '若票据欠费 >0.1 GRAM 或冻结，先给票据充值租金再重试。',
      '确认 pending 清除；若出账已发但回执未到，按 A9TransferReceipt/A9TransferBounceNotice 核对钱包实际到账。',
    ],
  },
  'payout-stuck': {
    title: '用户出账失败/团队释放滞留',
    when: 'failedPayouts 非空、retry 参数错误、或 pendingTeamReleaseRaw/pendingBurnRaw > 0',
    steps: [
      '读取 get_failed_payout(payoutId) 确认收款人与金额；RetryUserPayout 需附 ≥0.18 GRAM。',
      '团队/销毁滞留：RetrySettlePayouts 需附 ≥0.35 GRAM。',
      '任何重试前先按原 queryId/交易在链上查询是否已到账，避免重复发送。',
    ],
  },
  'inventory-refill': {
    title: '热钱包 A9 库存补充（不适用于 GRAM 补款）',
    when: '库存低于低库存告警线（自动停单已生效或应主动停单）',
    steps: [
      '先执行 pause-new-orders 防止新增订单继续消耗库存。',
      '核对当前热钱包 A9 余额与待发卡数量（未确认支出准备金）。',
      '通过 2/3 多签从 treasury 转入补足额度；只转入满足最低库存 + 缓冲的金额，分两次小额验证。',
      '确认到账后恢复 A9_PRESALE_OPEN，并观察 10 分钟。',
    ],
  },
  'refund-reserve-shortfall': {
    title: '退款准备金/hot 钱包 GRAM 缺口（自动停新单后人工补款）',
    when: 'operations/refund-reserve.mjs 报 SHORTFALL/GAS_FLOOR_LOW，或心跳 inventory.presale.ok=false / reason=LOW_REFUND_RESERVE；热钱包无法保证发货 gas 与退款',
    steps: [
      '保留 Runner 核验回执。真实退款余额不足时立即告警，暂停新单和新的 A9 发货，保留待处理退款，禁止绕过保护。',
      '只读复算：node operations/refund-reserve.mjs --db <本地同步库> --config operations/config/mainnet.public.json；核对待退本金、退款 gas、待履约发货 gas、已广播未确认支出、buffer、缺口与建议补足额。',
      '核对 hot 钱包链上 GRAM 余额与链上已广播/未确认 tx（禁止把未知广播当 0，查链后再决定是否重发，见 payout-stuck）。',
      'P0-1 唯一授权补款源为 teamWallet（销售钱包）。核对 A9_INTERNAL_TOPUP_ENABLED=1 且 A9_INTERNAL_TOPUP_SENDERS 仅含该地址。经业主授权直接转原生 GRAM 至 presaleHotWallet，使用精确文本备注 A9:TOPUP:YYYYMMDD:NNN（8 位日期和 3 位序号，无额外空格）。',
      '核实链上收款方、金额及 OTHER_FLOW / authorized_internal_topup，再确认新鲜心跳 inventory.presale.ok=true、refundReserveStatus=OK 及待退款处理结果。未通过则保持暂停并告警，禁止重复补款。',
      '退款/重复广播：任何带 tx_hash 或 ambiguous=1 的 payout 只能查链/核验回执，严禁手工重发同一 queryId 之外的新退款；重复退款不自动重付。',
    ],
    commands: [
      'node operations/refund-reserve.mjs --db <本地同步库> --config operations/config/mainnet.public.json --json',
      'node operations/card-liability.mjs --db <本地同步库> --json',
      'node operations/monitor.mjs --config operations/config/mainnet.public.json --db <本地同步库> --json',
    ],
    warnings: ['本手册仅为人工操作步骤；不自动转账、不自动补款、不自动改开关或密钥。', '不要为“已广播未确认”的退款/发货重新签名重发；先按 queryId 查链。'],
  },
  'card-liability-review': {
    title: '卡类 A9 责任人工核对（市场部分付款/合成/官方封顶/锁仓）',
    when: 'operations/card-liability.mjs 或 overview.cardLiability 报 ACTION_REQUIRED/UNKNOWN',
    steps: [
      '默认保持 A9_CARD_MARKET_ENABLED、A9_CARD_FUSE_ENABLED、A9_CARD_OFFICIAL_CAP_ENABLED、A9_CARD_STAKE_ENABLED 为 "0"；不要擅自开启卡类新风险。',
      '运行 node operations/card-liability.mjs --db <本地同步库> --json，按 items 逐项核对：卡市场部分付款/退款核对/REFUND_QUEUE、合成或官方封顶 PAID_CARD_REVIEW、锁仓 REVIEW。',
      '市场部分付款/退款：按既有 market-resolution 人工流程（PREPARE_REFUND 登记协商记录与退款计划；每笔原收款方退款 txHash 核验通过后才 REFUND）；退款来自卖家原钱包/团队费原钱包，平台兜底规则未定，不要用 hot 钱包或自动转账垫付。',
      '合成/官方封顶已付未履约：仅按既有 resolvePaidCardIntent 复核链上付款/无付款；已付款未履约不得自动退款或重复发货，登记后升级业主决定资金规则。',
      '锁仓 REVIEW：只核验锁仓链上记录；失败且无付款才按既有流程释放卡；锁仓流程没有 A9 转账，不构成 A9 退款。',
      '所有卡类退款义务当前明确不纳入统一 GRAM 退款准备金（reserveIncluded=false）；是否设 A9 专用准备金/平台兜底需业主书面决定并另立授权。',
    ],
    commands: [
      'node operations/card-liability.mjs --db <本地同步库> --json',
      'node operations/reconcile.mjs --db <本地同步库> --json',
    ],
    warnings: ['只读核算工具；不自动退款、不自动转账、不改资金规则、不自动开/关卡类开关。'],
  },
};

export function getRunbook(action) {
  const entry = ACTIONS[action];
  if (!entry) return null;
  return {
    action,
    executed: false,
    note: '本工具只输出人工操作手册，不执行任何命令；外部操作需业主逐项授权。',
    ...entry,
  };
}

export function listActions() { return Object.keys(ACTIONS); }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; };
  const action = arg('--action');
  const book = action ? getRunbook(action) : null;
  if (!book) {
    console.log('可用预案:', listActions().join(', '));
    console.log('用法: node operations/emergency.mjs --action <name> [--json]');
    process.exit(action ? 2 : 0);
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(book, null, 2));
  else {
    console.log(`【${book.title}】（${book.action} · 仅操作手册，不自动执行）`);
    console.log('适用:', book.when);
    book.steps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
    if (book.commands?.length) { console.log('参考命令（人工执行）:'); book.commands.forEach(c => console.log('   $ ' + c)); }
    for (const w of book.warnings || []) console.log('  ⚠ ' + w);
  }
}
