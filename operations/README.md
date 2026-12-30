# A9 Operations 工具

> **2026-12-21 已切换为纯 TON 24 词正式新地址，旧 MULTICHAIN 地址已废弃。** 见[角色地址与三条铁律](../docs/02-主网角色地址确认-v17.5.md)。 五步部署仅由业主用外部钱包逐笔扫码确认。扫码签名与回执衔接核验通过前，停在未签名计划，禁止使用旧签名文件或导入部署钱包。

所有脚本默认只读/只打印计划，不触网、不修改 Cloudflare、不签名；需要外部授权的动作只输出命令或清单，由持有人人工执行。

| 脚本 | 用途 | 示例 |
|---|---|---|
| `preflight.mjs` | 校验 v17.5 产物哈希（含固定审计哈希）、Ops 配置（开关全关、1.5x 目标、池金额、角色地址/占位符）与 `backend/wrangler.toml` 生产模板/私有 Wrangler 一致性；仅本地格式检查，不能证明线上资源归属 | `node operations/preflight.mjs --production --config operations/config/mainnet.json --wrangler backend/wrangler.production.toml --manifest-out output/candidate-manifest.json` |
| `daily-report.mjs` | 单人运营日报：当日订单/收入、库存与待履约、钱包与退款准备金、轮次行情、心跳、备份、异常队列与审计；默认只打印，`--send` 才发 Telegram/Webhook | `node operations/daily-report.mjs --config operations/config/mainnet.json --db app.sqlite --chain-state chain.json --last-backup backups/2026-12-18` |
| `drill-flow.mjs` | 离线全链路演练：空库→模拟下单→付款→发货→发卡→对账→故障恢复→备份还原→日报；不触网/不签名 | `node operations/drill-flow.mjs --json` |
| `secret-scan.mjs` | 扫描已跟踪文件中的 Bot Token/助记词/私钥模式 | `node operations/secret-scan.mjs --git` |
| `backup.mjs` | 本地 SQLite 一致性快照、结构 SQL 和 SHA-256 元数据，可加 `--gzip`；`--remote-plan` 只输出 D1 导出命令 | `node operations/backup.mjs --db app.sqlite --out backups/2026-12-18` |
| `restore.mjs` | 校验 SHA-256/结构/行数后还原到全新文件（拒绝覆盖） | `node operations/restore.mjs --backup backups/2026-12-18 --to /tmp/restore.sqlite` |
| `reconcile.mjs` | 订单状态机、出账记录、钱包借记、退款、发卡任务、滞留/歧义/待复核检查；只读 SQLite，异常退出 1 | `node operations/reconcile.mjs --db app.sqlite --json` |
| `monitor.mjs` | 心跳/对账/库存/角色 TON/待确认入金/票据确认/失败出账/备份时效告警，告警去重与恢复通知，可选 Webhook | `node operations/monitor.mjs --config operations/config/mainnet.json --db app.sqlite --chain-state chain.json --state output/monitor-state.json --send` |
| `emergency.mjs` | 输出可直接照抄的应急步骤：暂停/恢复/重启 runner/入金卡住/确认丢失/出账滞留/补库存 | `node operations/emergency.mjs --action pause-new-orders` |
| `launch-budget.mjs` | canonical v17.5 预算：部署（逐笔实测）、运营浮存（按地址去重）、库存（A9）分开计算；可接链上余额快照算净补 | `node operations/launch-budget.mjs --config operations/config/mainnet.json --balances output/mainnet-wallet-state-20261218.json` |
| `deploy-v175.mjs` | 生成未签名 v2 五步主网计划（禁止签名/广播参数） | `node operations/deploy-v175.mjs --out output/v175-mainnet-deployment-plan-20261221.json` |
| `verify-v175-deployment.mjs` | 离线/RPC 验收计划与真实链上状态（只读） | `node operations/verify-v175-deployment.mjs --bundle output/v175-mainnet-deployment-plan-20261221.json` |
| `mainnet-wallet-state.mjs` | 只读主网角色钱包状态/余额/版本快照（验证 global_id=-239） | `node operations/mainnet-wallet-state.mjs --config operations/config/mainnet.json --out output/mainnet-wallet-state-20261218.json` |
| `v175-mainnet-exec.mjs`（第三轮修复） | 五步主网逐笔：status / prepare / sign（离线）/ authorize / submit --broadcast / receipt / recover / reconstruct；真实交易证据链（发送+目标+步骤 2/5 下游 hop+postconditions）；严格 journal/guard/锁与状态机；CLI `--json` + 退出码 0/2/3/4/5/6；`expired-safe-to-reprepare` 需完整无效果证明 | 见 `docs/81-主网五步执行与签名手册-v175.md`（§2.5–2.9） |
| `ops-console.mjs` | D-07：只读 health/overview/reviews/alerts-status/webhook-plan/webhook-status；写命令（alert-test/session-issue/session-revoke-self）必须 `--confirm`；token 仅 env 或仓库外 600 文件 | 见 `docs/94-D07-D13-D15-运营入口渠道与定时化.md` |
| `ops-scheduler.mjs` + `lib/ops-scheduler.mjs` | D-15：打印/安装（`--install --confirm`，只写 plist，不调用 launchctl）monitor/daily-report/reconcile/backup 定时任务；`--run-job` 带 O_EXCL 锁防重、日志轮转/退出码记录；默认只打印计划 | 见 `docs/94` §4 |
| `refund-reserve.mjs` + `card-liability.mjs` | D-03/D-10：退款准备金/卡类 A9 责任只读核算（DB/链快照/JSON），按在售版本生成建议表；不自动补款/退款/划转 | 见 `docs/93-D03-D10-退款准备金与卡类责任.md` |
| `open-round.mjs` + `lib/market-oracle.mjs` | D-04：真实/隔离行情两源核对、池深度、可复算开轮预计算单、人工复核 HTML/MD/JSON 与 OpenRound 提案包（只读/离线，零网络；默认不发送/不自动开轮；真实无池时阻断） | 见 `docs/95-D04-真实数据核实与开轮复核入口.md` |
| `cloudflare-inventory.mjs` + `cloudflare-cleanup.mjs` | Cloudflare 第三轮只读盘点（232 资源分类/在途/书签/大小）与备份/清理授权单生成；cleanup 仍 preview-only、门禁拒绝在途/受保护资源；不写/不删 | 见 `docs/91-Cloudflare第三轮盘点与授权清单.md` |
| `lib/v175-economics.mjs` | canonical 参数 + 测试网逐笔实测账目（唯一预算来源） | 由预算/计划/验收器引用 |
| `lib/ton-wallet-signer.mjs` | 离线 TON 钱包派生与 external-in 签名（v4R2/v5R1/v3R2）；需 `.github/ci-tools` 的 `@ton/ton`、`@ton/crypto`；第二轮增加期望签名消息重建/内部消息哈希/钱包 init 哈希，供 P0-03 独立核对 BOC | `node --test operations/tests/ton-wallet-signer.test.mjs` |
| `lib/ton-wallet-signer.mjs`（续） | P1-A 辅助：外部/内部消息、StateInit/地址派生/重建签名消息哈希；仅本机签名库，不联网 | `docs/81` §2.3 |
| `v175-mainnet-exec.mjs`（第二轮历史） | P0-01/02/04 修复记录；`readFacts` 真实 getter；mintable 语义；真实交易证据+后置状态；并发 `broadcast.lock`（第二轮旧锁已被第三轮全局 guard 锁替代） | 见 `docs/81`、`docs/90` |
| `telegram-webhook-plan.mjs` | D-07 Webhook 计划（只读/离线） | 见 `docs/88`/`docs/94` |

## 配置

上线前先读[纯 TON 主网地址与三条铁律](../docs/02-主网角色地址确认-v17.5.md)。仅 `presaleHotWallet` 的独立单钱包 Acton 文件可通过 `A9_ACTON_WALLET` Secret 接入生产 Cloudflare Container Runner。其余四个角色由业主外部钱包管理。启用 LIVE 前须核实旧 A9mini 不会并发发币或退款。

- `operations/config/mainnet.example.json`：示例配置（占位地址，`exampleOnly: true`），预检会警告并拒绝 `--production`。
- 初次生成本地 `operations/config/mainnet.json` 时，按[公开角色表](config/mainnet.roles.v175.json)核对地址，去掉 `exampleOnly`/`placeholder`。禁止覆盖已有配置或写入任何凭据。

## 演练与验证

```sh
node --test --test-concurrency=1 operations/tests/*.test.mjs runner/tests/*.test.mjs tests/*.test.mjs
```

覆盖：预检/配置拒绝错误开关与目标倍数、产物篡改检测、备份还原与拒绝覆盖/哈希不匹配、对账正常与异常、监控告警/去重/恢复/Webhook 失败重试、密钥扫描、应急手册与预算计算、Runner 计划不自动执行。

### 压缩本地备份

`node operations/backup.mjs --db app.sqlite --out backups/new --gzip` 生成第 2 版压缩备份。先写入全新私有目录并完整解压核对，再删除本次生成的未压缩快照。请预留两份文件同时存在的空间。省下的是长期归档空间，备份和还原会多用 CPU。压缩不提供加密或来源认证，请使用可信备份并妥善保护目录。

不带参数 `--gzip` 和原有定时任务继续生成第 1 版。两种格式都用上表的 `restore.mjs` 命令还原到新路径。旧版还原程序不支持第 2 版。压缩版会验证压缩文件和原始快照的摘要以及解压长度，再做 SQLite 完整性、表结构和行数检查。远端 D1 导出流程未改动。

旧版会漏记名称恰好为 `__proto__` 的表。含该表的非标准数据库需使用生成备份时的版本恢复并核对表后重新备份。A9 标准表不受影响。
