# 上线顺序与最低 GRAM 预算（v17.5 · canonical 主网口径）

> 第三轮补充：退款准备金/发货 gas 预算/六档建议与 D-10 卡类责任见 `docs/93-D03-D10-退款准备金与卡类责任.md`；最新总入口 `docs/97`。充值前仍须按实时只读余额与业主授权复核，本页 580 GRAM 等历史假设不自动生效。

> 本页、`operations/lib/v175-economics.mjs`、`operations/launch-budget.mjs`、`operations/lib/v175-deployment.mjs` 的计划/预算与 `operations/verify-v175-deployment.mjs` 使用**同一套参数**。
> 参数来自 2026-12-18 真实 TON 测试网五阶段部署的逐笔交易核对（`output/v175-testnet-economics-20261218.json`，交易原文存 `output/v175-testnet-txs-20261218/`），不是估算。
> 旧数字（deployer 1.2/1.5、treasury 1.0/1.5、deployer+keeper+opener 重复合计 5.5–6 GRAM、本地回放 5/10 GRAM）已作废，仅留作历史对比。

## 1. 五步 canonical 执行参数

| 步 | 动作 | 发送人 → 目标 | 附款 attach | 合约内部转发 | 额外字段 | 发送前余额门槛 |
|---:|---|---|---:|---:|---|---:|
| 1 | 部署 JettonMaster | deployer → JettonMaster（StateInit） | 0.50 GRAM | — | `bounce=false`，body `TopUpTons` | 0.60 GRAM |
| 2 | MintOnce 100 亿 A9 | treasury → JettonMaster | 0.50 GRAM | **0.25 GRAM** 随 InnerTransfer 到 treasury JettonWallet | `tonAmount=0.25`，`totalTonAmount=0.50`（仅是断言上限，不是第二笔付款），jetton=10,000,000,000 A9 | 0.60 GRAM |
| 3 | DropMinterAdmin 永久弃权 | treasury → JettonMaster | 0.05 GRAM | — | 只在步骤 2 核对 treasury JettonWallet 实收 100 亿后才发送 | 0.15 GRAM |
| 4 | 部署 RoundController | deployer → RoundController（StateInit） | 1.50 GRAM | — | `bounce=false`，body `TopUpTons`；只在步骤 3 核对管理员为空后发送 | 1.60 GRAM |
| 5 | OP_TOP_UP_POOL 注资 82 亿 A9 | treasury → treasuryJettonWallet | 0.40 GRAM | **0.15 GRAM** `forwardTonAmount` → RoundController | AskToTransfer 82 亿 A9，forwardPayload 引用 `OP_TOP_UP_POOL{reward=70亿,team=12亿}` | 0.50 GRAM |

- 每步“发送前余额门槛”= 附款 + **0.10 GRAM 逐笔余额检查缓冲**（`V175_MAINNET_EXECUTION.perSendBalanceReserveNano=100000000`）。这是钱包必须持有的最低余额，不是消耗。
- 合约硬断言（与源码一致）：`in.value >= totalTonAmount`、`in.value >= tonAmount + 0.05 GRAM`、`tonAmount >= 0.10 GRAM`。canonical 参数 0.50/0.25/0.50 全部满足且与测试网实际执行值一致。
- 测试网脚本 `contracts/v17.5/scripts/deploy-v175-testnet.tolk` 实际使用：0.5 / 0.5（转发 0.25）/ 0.05 / 1.5 / 0.4（转发 0.15）。
- 本地 TVM 回放 `contracts/v17.5/scripts/deployment-replay-v175.tolk` 已改为同一套数值（旧版 5 / 10 / 1.0 / 0.3 仅是宽松的模拟值，已作废）。

## 2. 测试网逐笔实测：钱去了哪里

2026-12-18 测试网（global_id -3）五阶段两发送钱包的实测账目（nanoGRAM，TonCenter v2 `getTransactions`）：

| 步 | 发送钱包扣款（含手续费） | 发送钱包手续费 | 对手方留存/转发 | 退回 treasury | 净成本（扣款−退回） |
|---|---:|---:|---|---:|---:|
| 1 部署 JettonMaster | 502,939,941 | 2,939,941 | master 留存 499,926,732（另付 73,268 手续费） | 0 | 502,939,941 |
| 2 MintOnce | 500,517,140 | 517,140 | master 留存 248,794,730（付 1,205,270）→ 转 250,000,000 到 treasuryWallet；treasuryWallet 留存 249,814,866（付 185,134） | 0 | 500,517,140 |
| 3 DropMinterAdmin | 50,462,670 | 462,670 | master 留存 49,856,665（付 143,335） | 0 | 50,462,670 |
| 4 部署 RoundController | 1,518,639,472 | 18,639,472 | controller 留存 1,499,801,866（付 198,134） | 0 | 1,518,639,472 |
| 5 OP_TOP_UP_POOL | 400,599,738 | 599,738 | controllerWallet 留存 974,433；controller 最终 ≈0（1,221,208 手续费与 148,778,798 退回相抵） | **395,725,625**（247,012,895 + 148,712,730） | **4,874,113** |

合计与去向（nanoGRAM）：

- deployer 累计支出 **2,021,579,413**（= 502,939,941 + 1,518,639,472，无退回）。
- treasury 累计扣款 951,579,548，退回 395,725,625，**净 555,853,923**。
- 外部钱包净流出合计 **2,577,433,336** = 新账户留存 **2,549,169,284** + 实际烧掉手续费 **28,264,052**。
- 最终留存：JettonMaster 798,578,127；RoundController 1,499,801,860；treasuryJettonWallet 249,814,864；controllerJettonWallet 974,433。
- **不要重复计费**：0.25 GRAM 的 InnerTransfer 转发是 0.50 GRAM 附款的一部分；0.15 GRAM forward 是 0.40 GRAM 附款的一部分；395,725,625 nanoGRAM 退回已从 treasury 净成本扣除。

## 3. 部署预算（换算 GRAM）

| 发送钱包 | 累计扣款 | 实际净成本 | 过闸最低起始（步骤门槛推导） | 含 0.10 GRAM 后缓冲最低 | **建议起始** | 建议起始完成后余额 |
|---|---:|---:|---:|---:|---:|---:|
| deployer | 2.021579413 | 2.021579413 | 2.102939941 | 2.121579413 | **2.2 GRAM** | 0.178420587 |
| treasury | 0.951579548 | 0.555853923 | 1.050979810 | 1.050979810 | **1.1 GRAM** | 0.544146077 |

- 部署阶段建议合计 **3.3 GRAM**（最低 3.172559223），实际净成本 2.577433336 GRAM（其中 2.549169284 留在新合约/钱包，0.028264052 是手续费）。
- deployer 门槛推导：第一步前 ≥ 0.6；扣 0.502939941 后第四步前仍须 ≥ 1.6 ⇒ 起始 ≥ 2.102939941；加 0.1 后缓冲 2.121579413 → 取整 2.2。
- treasury 门槛推导：第二步前 ≥ 0.6；第三步前 ≥ 0.15；第五步前 ≥ 0.5 ⇒ 起始 ≥ 0.500517140 + 0.050462670 + 0.5 = 1.050979810 → 取整 1.1。
- 旧口径 deployer 1.2/1.5 覆不住两次部署（已实测要 2.02 GRAM 净支出）；treasury 旧 1.0 会被第五步的 0.5 门槛卡住；均已替换。

## 4. 运营与库存预算（不要与部署预算相加成“充值到某钱包”）

### 4.1 运营浮存（按地址去重）

| 地址（角色合并） | 预算 | 说明 |
|---|---:|---|
| 共享 2/3 多签 `EQDtbJ...`（multisig / keeper / roundOpener **同一地址**） | **1.0 GRAM**（告警 0.2） | 只计一次（旧配置三个角色 1.0+0.5+0.5=2.0 是重复计账）。单次发送门槛：OpenRound 测试用 0.10；SettleRound/AbortRound 合约最低 0.35（测试用 0.40）；RetrySettlePayouts 0.35；RetryUserPayout 0.18；RetryTicketConfirm 0.12；RetryDepositAck 0.05。1.0 GRAM 可覆盖一轮 OpenRound + SettleRound/AbortRound（约 0.45–0.50）后仍有重试余量；发送附款多数留在控制器余额，不是烧掉，也不是固定净消耗。 |
| presaleHotWallet `UQA0l...` | **0.2 GRAM**（告警 0.1） | 发货/退款 gas 浮存；每次 TEP-74 转账约 0.05 GRAM（`JETTON_TRANSFER_GAS_NANO`）。0.2 ≈ 4 笔在途。靠销售回款补充。 |
| teamWallet `UQCJG...` | **0** | 只收 A9 销售款，不主动发交易时无需常驻 GRAM。 |

运营浮存合计 **1.2 GRAM**。

### 4.2 库存（A9，不是 GRAM）

- 商城与池子初始合计 **最多 10,000,000 A9 = `10000000000000000` raw**；来源是 treasury 在 82 亿注资后剩余的 **18 亿 A9**，由业主单独授权划转（`inventory.initialChestA9Raw` 目前填入的就是这个上限，`initialPoolA9Raw` 为 0；实际商城/池子拆分仍需业主决定）。
- 库存转移本身是 A9 Jetton 划转，不从 GRAM 预算里扣（只需发送钱包有每笔约 0.05 GRAM transfer gas，从 treasury 或 hot wallet 浮存出）。
- 首次准备合计：**4.5 GRAM = 部署 3.3 + 运营浮存 1.2**（不含库存 A9、不含长期存储租金；旧文档 5–6 GRAM 口径作废）。

## 5. 链上实时余额与净补额（2026-12-18 22:37 CST 快照）

快照：`output/mainnet-wallet-state-20261218.json`（`node operations/mainnet-wallet-state.mjs`，先验证 RPC 的 config param 19 = mainnet `-239`、masterchain seqno 112641914 后读取 `getAddressInformation`/`getWalletInformation`）。预算+余额：`output/v175-mainnet-budget-20261218.json`。

| 钱包地址 | 合并角色 | 链上状态 | 钱包版本 | 当前余额 GRAM | 建议起始 | 净补额 GRAM |
|---|---|---|---:|---:|---:|---:|
| `UQBqTR8EYSz-uNKIBODC-3z0vOFlqoBGzLJb38wJOvCuiwbX` | deployer | **uninitialized** | 未激活，链上读不到 | 0 | 2.2 | **2.2** |
| `UQCOoxmYvHU7OmvLOWGGSAS7RKalF-2lI_M1S6I1Dx0stW7e` | treasury（+多签签名人 #2） | **uninitialized** | 未激活，链上读不到 | 0.5 | 1.1 | **0.6** |
| `EQDtbJ7mPyIeIJ1KxNiaMxRbm5ytYtGg6THOi_zgVcKX3vK5` | multisig / keeper / roundOpener | active | 非标准 2/3 多签合约（code hash `d3d14da9a627f0ec…`） | 0.999952066 | 1.0 | **0.000047934**（可忽略或补 0.001/0.01） |
| `UQA0lNLvLrVVnmpwj6gkxOmKQX-TzGS5QrJZOYjOi4DWrCHG` | presaleHotWallet | **uninitialized** | 未激活，链上读不到 | 0 | 0.2 | **0.2** |
| `UQCJGnTxROjaSiuY-gXDzeoIhZy8W1_x_74H3SxbggZM0Qyf` | teamWallet（+多签签名人 #3） | **uninitialized** | 未激活，链上读不到 | 0 | 0 | **0** |
| `UQA1vS1TvBUBEr0jTEBDbexKsDIL_74tOfleC08UmU32dLOI` | 多签签名人 #1（非独立预算角色） | **uninitialized** | 未激活 | 0.999999998 | — | 无需补充 |

- **净补合计：3.000047934 GRAM**（deployer 2.2 + treasury 0.6 + 多签 0.000047934 + presaleHotWallet 0.2）。若只按最低过闸、不留取整后缓冲：deployer 2.121579413 + treasury 0.550979810 + 多签 0.000047934 + presaleHotWallet 0.2 = **2.872607157 GRAM**（不建议贴着门槛，成本波动会直接卡在下一步）。
- **控制权/版本未确认前不发出充值指令**：除多签地址外其余角色地址在链上是 uninitialized，无法从链上判定钱包软件版本（v4R2 / v5R1 / v3R2 或其它）。业主须先用本机签名工具（见 `docs/81`）以助记词派生并核对地址一致——工具只在派生的 raw 地址与配置发送人完全一致时才签名；派生不匹配时不要充值。
- 多签地址是 active，但代码不是标准单签钱包，链上读不到普通 wrecker 的 `seqno` 语义；它只作为后续 keeper/roundOpener 治理与结算发送方，不参与五步主网部署签名。

## 6. 主网上线顺序（每步单独授权，禁止拼成一条自动执行）

| 步骤 | 内容 | 关键校验 | 授权 |
|---|---|---|---|
| 0 | 本地候选冻结 | 计划离线验证 + 参数/预算一致；`preflight --production` 与私有配置文件存在即可；`output/candidate-manifest.json` 与 HEAD 一致 | 无需外部授权 |
| 1 | （已完成，本轮不推送）GitHub 推送 | 只推核定 commit，不强推、不覆盖历史；推后全新克隆复验 | 已授权 |
| 2 | 旧 A9 Cloudflare 备份 | 按 `docs/78` 逐库导出、SHA-256、隔离还原、对账；清单精确到资源 ID | **备份授权**（未授权，不能导出） |
| 3 | 旧 A9 资源清理 | 只删白名单精确 ID；保留 `a9.lat` 域/账号/@A9_TonBot/非 A9 资源/新 D1 `a9-v175-prod-ledger`；`test.a9.lat` 列入退役 | **删除授权**（与备份授权分开） |
| 4 | 新生产环境（开关全关） | 保护已建 D1（UUID/迁移/78 表/绑定不自作主张重建）；私有 Wrangler 两个 `REPLACE_AFTER_V175_*` 仍未替换 → 暂不能部署 Worker/Pages；Worker/Pages/密钥注入/Cron/Webhook 各自授权 | **云端部署+密钥注入授权** |
| 5 | 主网五步：部署 JettonMaster → MintOnce → 永久弃权 → 部署 RoundController → 注资 82 亿 | 使用 `docs/81` 的逐笔 prepare/sign/authorize/submit/receipt；每步核对交易、留存、退回、余额；异常即停 | **真实签名+广播授权（逐笔）** |
| 6 | 核对守恒 | 奖励池 70 亿、团队池 12 亿、controller wallet 82 亿、treasury 18 亿；费用与留存和预算对照 | 无需新增授权 |
| 7 | 库存划转 / 加池 | 库存 ≤ 1,000 万 A9 单独授权；STON.fi 由业主销售后人工决定（不自动分账） | **资金划转授权** |
| 8 | 双端只读验收/逐域切换 | 预览域先验 health/config/HTTPS/CORS/ton_proof/限流/Cron/心跳；顺序 api → 根域 → www → app；旧路由保留回滚 | **域名切换授权** |
| 9 | 小额真实联验 + 全功能开放 | 单独授权最小金额；双端支付、发货、卡、通知、退款、对账一致后按波次开开关；最终 `liveFundsEnabled` 与公开 | **资金测试+开关开放授权** |
| 10 | 值守 | 每日 reconcile/monitor/backup/报告；长期租金每月检查 | 常态运营 |

> 顺序与原 v6 的“先备份清旧再建新”有偏差：新生产 D1 已建并完成首迁移；保留它（UUID 已核对，禁止重复初始化）。旧站资源保留到新站验证/切换稳定后再按精确 ID 清理。详见 `docs/78`。
