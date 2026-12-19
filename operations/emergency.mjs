#!/usr/bin/env node
// A9 应急手册生成器：输出可直接照抄执行的步骤与命令（默认只打印，不执行任何外部操作）。
// 所有涉及 Cloudflare/链上/签名的命令都必须由持有人在对应授权下人工执行。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ACTIONS = {
  'pause-new-orders': {
    title: '暂停新增付费箱订单（保持已付订单履约）',
    when: '低库存、异常出账、对账差异、行情/心跳告警需要止住新增风险时',
    steps: [
      '先在受控位置备份当前 D1（operations/backup.mjs --remote-plan 给出的命令，需业主授权后执行）。',
      '把私有 backend/wrangler.production.toml 的 A9_PRESALE_OPEN、A9_CARD_STAKE_ENABLED、A9_WEB_CHECKOUT_APPROVED 与 A9_TELEGRAM_GRAM_CHECKOUT_APPROVED 均置为 "0"，预检后部署新版本。',
      '不要停止 Mac runner：已付款订单仍需要发货/退款；A9_CHEST_OPEN_ENABLED 等开关保持当前授权状态。',
      '核对 /api/config 返回 chestMall.presaleOpen=false 或相应字段关闭，核对新下单返回 403/503 类拒绝。',
      '查看 runner 心跳与 operations/reconcile.mjs 输出，确认在途订单继续完成。',
    ],
    commands: [
      'cd backend && npx wrangler deploy --config wrangler.production.toml --env production',
      'node operations/monitor.mjs --config operations/config/mainnet.json --db <本地同步库> --json',
    ],
  },
  'pause-all': {
    title: '全量暂停（停单 + 停止发卡/交易/合成/锁仓 + 暂停 runner 签名）',
    when: '确认资金异常、合约/密钥疑似泄漏、账目无法对平时（影响在途订单，必须先评估）',
    steps: [
      '先备份 D1，并保存当前私有 wrangler.production.toml 与部署版本号（回退依据）。',
      '在私有 wrangler.production.toml 中将 7 个业务开关 A9_PRESALE_OPEN、A9_CHEST_OPEN_ENABLED、A9_BROADCAST_ENABLED、A9_CARD_MARKET_ENABLED、A9_CARD_FUSE_ENABLED、A9_CARD_OFFICIAL_CAP_ENABLED、A9_CARD_STAKE_ENABLED 全部置 "0"，同时将 A9_WEB_CHECKOUT_APPROVED 与 A9_TELEGRAM_GRAM_CHECKOUT_APPROVED 置 "0"；预检后部署。',
      '停止 Mac Runner 自动签名；保留 LaunchAgent plist，但停止出账、退款和发卡任务。',
      '记录停机时间、在途签名任务与待发货订单；链上已广播交易不可回滚，只能等待/核对。',
      '恢复前必须先完成对账、余额核对与原因确认，再按 resume 步骤逐项开启。',
    ],
    commands: [
      'cd backend && npx wrangler deploy --config wrangler.production.toml --env production',
      'A9_RUNNER_APPLY=YES node runner/a9-runner.mjs stop --apply --live',
    ],
    warnings: ['停止 runner 期间已付款订单不会自动发货/退款；恢复后由租约与持久化记录继续，禁止手工重发签名。'],
  },
  resume: {
    title: '恢复业务（需业主按波次书面授权）',
    when: '异常已定位修复、对账通过、库存与 TON 租金充足、runner 心跳正常后',
    steps: [
      '确认 runner 心跳新鲜（runner_heartbeats 最近时间 < 120 秒）与链上余额满足 config 中告警线。',
      '逐项恢复：先 A9_PRESALE_OPEN，再 A9_CHEST_OPEN_ENABLED → A9_CARD_MARKET_ENABLED → A9_CARD_FUSE_ENABLED → A9_CARD_OFFICIAL_CAP_ENABLED → A9_CARD_STAKE_ENABLED → A9_BROADCAST_ENABLED；每开一项，等 10 分钟并核对对账与告警。',
      '仅当基础只读、订单与出账全部验收后，才在受信任部署配置中打开 liveFundsEnabled 与 A9_PILOT_MODE=public。',
      '每步记录部署版本与开关快照，附在运营日志。',
    ],
    commands: ['cd backend && npx wrangler deploy --config wrangler.production.toml --env production', 'node operations/reconcile.mjs --db <本地同步库> --json'],
  },
  'runner-restart': {
    title: 'Mac Runner 重启/恢复',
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
    title: '热钱包库存补充',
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
      '不要停止 Runner：已付款订单仍要发货、已排队退款仍要处理；既有新单前闸会因 ok=false 自动停新单，不要手工绕过。',
      '只读复算：node operations/refund-reserve.mjs --db <本地同步库> --config operations/config/mainnet.json；核对待退本金、退款 gas、待履约发货 gas、已广播未确认支出、buffer、缺口与建议补足额。',
      '核对 hot 钱包链上 GRAM 余额与链上已广播/未确认 tx（禁止把未知广播当 0，查链后再决定是否重发，见 payout-stuck）。',
      '补款来源由业主决定：从 teamWallet/treasury 经多签人工向 presaleHotWallet 转入等于“建议补足额”的 GRAM（建议分两笔小额）；本工具不自动划转、不自动签名。',
      '补款后等待下一次 Runner 心跳，确认 inventory.presale.ok=true 且 reserve.status=OK；仍失败时保持停新单并升级业主，不恢复新单。',
      '退款/重复广播：任何带 tx_hash 或 ambiguous=1 的 payout 只能查链/核验回执，严禁手工重发同一 queryId 之外的新退款；重复退款不自动重付。',
    ],
    commands: [
      'node operations/refund-reserve.mjs --db <本地同步库> --config operations/config/mainnet.json --json',
      'node operations/card-liability.mjs --db <本地同步库> --json',
      'node operations/monitor.mjs --config operations/config/mainnet.json --db <本地同步库> --json',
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
