# 上线顺序与最低 GRAM 预算（v17.5）

> 数字来自 `operations/config/mainnet.example.json` 与 `node operations/launch-budget.mjs`。**示例地址不是真实角色地址**；上线前必须复制为 `operations/config/mainnet.json` 并填入真实部署角色（该文件已被 `.gitignore` 排除）。

## 1. 最低 GRAM 计划

按部署脚本/出账守护进程的最小可用值（含每步 0.1 GRAM 缓冲要求）计算：

| 角色 | 用途 | 最低转入后余额 | 告警线（低于即人工充值） |
|---|---|---:|---:|
| deployer | 两次部署（主币/主控/票据代码）附款与网络费；部署后余额可回收 | 1.2 GRAM | 0.3 GRAM |
| treasury | 铸币/弃权/分批注资附款；长期金库 | 1.0 GRAM | 0.2 GRAM |
| multisig（2/3） | 角色治理、应急、后续注资 | 1.0 GRAM | 0.2 GRAM |
| presaleHotWallet | 商城发货/退款 gas，靠销售流入持续补充 | 0.2 GRAM | 0.1 GRAM |
| teamWallet | 只收 A9，不发交易时无需常驻 GRAM | 0（需要时再转） | — |
| keeper | 结算/中止/重试发送方 | 0.5 GRAM | 0.1 GRAM |
| roundOpener | 开轮、治理、急停发送方 | 0.5 GRAM | 0.1 GRAM |

- **最低合计约 4.4 GRAM**（不含团队钱包；其中 deployer 1.2 + treasury 1.0 + multisig 1.0 + presale 0.2 + keeper 0.5 + opener 0.5），建议加 **0.5–1.5 GRAM 网络费波动缓冲**，即首次准备 **约 5–6 GRAM**（配置默认缓冲按 25% 计算，`launch-budget.mjs` 输出 5.5 GRAM）。
- **长期租金另计**（不可用旧 1.9 GRAM 估算替代）：v17.5 实测 0.1 GRAM 仅覆盖票据约 12 年一次领取（领取后余约 0.0095 GRAM）；约 21 年需充值；控制器 0.11 GRAM 约 7 年冻结。运营须按 `docs/30` 每月检查以下余额并预留补款：RoundController、控制器 A9 钱包（`get_jetton_wallet_address`）、JettonMaster、长期未领取的 StakeTicket。
- 具体最低数值可能随部署脚本与网络费变化，正式部署前用 `node operations/launch-budget.mjs --config operations/config/mainnet.json` 复核并写进执行单。
- 所有角色和密钥由业主一人掌握；仍使用不同角色地址和 2/3 多签降低单点失误风险。建议把多签设备或恢复材料分开保管，但不存在第二名独立管理员。

## 2. 主网上线顺序（每步单独授权，禁止拼成自动脚本）

| 步骤 | 内容 | 关键校验 | 授权 |
|---|---|---|---|
| 0 | 本地候选冻结 | `node operations/preflight.mjs --production --config operations/config/mainnet.json --wrangler backend/wrangler.production.toml`；`bash contracts/v17.5/verify.sh --long`；`verify` 全量测试；`output/candidate-manifest.json`（预检仅本地格式检查，不能证明线上资源归属） | 无需外部授权 |
| 1 | GitHub 公开推送 | 只推核定 commit；不强推、不合并 main；推后全新克隆复验 | 业主公开推送授权 |
| 2 | 旧 A9 资源备份 | 逐库 `wrangler d1 export --remote`、记录书签、SHA-256、隔离还原并 `reconcile`；列 Resource ID 清单 | 备份授权（清单见 `docs/70`） |
| 3 | 旧 A9 资源清理 | 仅删旧 A9 专属；保留 a9.lat 域名区、@A9_TonBot、非 A9 资源；`test.a9.lat` 下线 | 删除授权 |
| 4 | 新生产环境（开关全关） | 新建 D1；`node backend/db/init-local.mjs --prepare` 只生成首迁移 `backend/db/release/0001_a9_v175_bootstrap.sql`（baseline+seed），再按授权应用首迁移（不执行远端变更）；本地新建库用 `node backend/db/init-local.mjs --out output/new.sqlite`（文件必须不存在）；部署 Worker/Pages/队列/Cron；注入密钥；核对 HTTPS/CORS/ton_proof/限流/备份 | 建资源+密钥注入授权 |
| 5 | 主网合约部署 | 按 `contracts/v17.5/build` 重新派生四合约与全部钱包/票据地址；硬校验 `codes.jettonWalletCode === master.get_jetton_data().jettonWalletCode`、`codes.ticketCode === build("StakeTicket")`；metadata URI 最终化；逐笔核对回执 | 真实签名+部署授权 |
| 6 | 铸币/弃权/注资 | 铸币 100 亿 A9；永久弃权；国库按池注资：70 亿 A9 冲关奖励池 + 12 亿 A9 团队池（raw: 7,000,000,000,000,000,000 / 1,200,000,000,000,000,000）；按业主决定划转商城库存（≤10,000,000 A9）；宝箱销售款进入团队钱包。STON.fi 不在销售时自动建池，由业主在销售后根据团队钱包余额人工决定建池与加池；逐步核对总量/余额 | 分别授权（铸币/弃权/注资/资金转移）；STON.fi 加池另按当时决定授权 |
| 7 | 双端只读验收 | 发布只读包到 `a9.lat`/`www.a9.lat`/`app.a9.lat`；核对数据来自新 API 且无签名入口 | 域名切换授权 |
| 8 | 小额真实联验 | 按单独授权的最小额度完成下单→付款→确认→发货→对账；逐项开关单独开启 | 真实资金测试授权 |
| 9 | 全功能开放 | 按波次：商城→宝箱→市场→合成→官方购卡→锁仓→播报；最后 `liveFundsEnabled=true` 与对外开放 | 业务开关开放授权 |
| 10 | 值守 | 每日 reconcile/monitor/备份/心跳/租金检查；异常按 `operations/emergency.mjs` | 常态运营 |

> 说明：步骤 2–3 的“先备份清理旧资源再建新环境”来自业主已确认的 v6 方向；具体 Resource ID 必须实时盘点，清单见 `docs/70`。
