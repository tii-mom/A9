# A9 Operations 工具

所有脚本默认只读/只打印计划，不触网、不修改 Cloudflare、不签名；需要外部授权的动作只输出命令或清单，由持有人人工执行。

| 脚本 | 用途 | 示例 |
|---|---|---|
| `preflight.mjs` | 校验 v17.5 产物哈希（含固定审计哈希）、Ops 配置（开关全关、1.5x 目标、池金额、角色地址/占位符）与 `backend/wrangler.toml` 生产模板/私有 Wrangler 一致性；仅本地格式检查，不能证明线上资源归属 | `node operations/preflight.mjs --production --config operations/config/mainnet.json --wrangler backend/wrangler.production.toml --manifest-out output/candidate-manifest.json` |
| `daily-report.mjs` | 单人运营日报：当日订单/收入、库存与待履约、钱包与退款准备金、轮次行情、心跳、备份、异常队列与审计；默认只打印，`--send` 才发 Telegram/Webhook | `node operations/daily-report.mjs --config operations/config/mainnet.json --db app.sqlite --chain-state chain.json --last-backup backups/2026-12-18` |
| `drill-flow.mjs` | 离线全链路演练：空库→模拟下单→付款→发货→发卡→对账→故障恢复→备份还原→日报；不触网/不签名 | `node operations/drill-flow.mjs --json` |
| `secret-scan.mjs` | 扫描已跟踪文件中的 Bot Token/助记词/私钥模式 | `node operations/secret-scan.mjs --git` |
| `backup.mjs` | 本地 SQLite 一致性快照（VACUUM INTO）+ 结构 SQL + SHA-256 元数据；`--remote-plan` 只输出 D1 导出命令 | `node operations/backup.mjs --db app.sqlite --out backups/2026-12-18` |
| `restore.mjs` | 校验 SHA-256/结构/行数后还原到全新文件（拒绝覆盖） | `node operations/restore.mjs --backup backups/2026-12-18 --to /tmp/restore.sqlite` |
| `reconcile.mjs` | 订单状态机、出账记录、钱包借记、退款、发卡任务、滞留/歧义/待复核检查；只读 SQLite，异常退出 1 | `node operations/reconcile.mjs --db app.sqlite --json` |
| `monitor.mjs` | 心跳/对账/库存/角色 TON/待确认入金/票据确认/失败出账/备份时效告警，告警去重与恢复通知，可选 Webhook | `node operations/monitor.mjs --config operations/config/mainnet.json --db app.sqlite --chain-state chain.json --state output/monitor-state.json --send` |
| `emergency.mjs` | 输出可直接照抄的应急步骤：暂停/恢复/重启 runner/入金卡住/确认丢失/出账滞留/补库存 | `node operations/emergency.mjs --action pause-new-orders` |
| `launch-budget.mjs` | canonical v17.5 预算：部署（逐笔实测）、运营浮存（按地址去重）、库存（A9）分开计算；可接链上余额快照算净补 | `node operations/launch-budget.mjs --config operations/config/mainnet.json --balances output/mainnet-wallet-state-20261218.json` |
| `deploy-v175.mjs` | 生成未签名 v2 五步主网计划（禁止签名/广播参数） | `node operations/deploy-v175.mjs --out output/v175-mainnet-deployment-plan.json` |
| `verify-v175-deployment.mjs` | 离线/RPC 验收计划与真实链上状态（只读） | `node operations/verify-v175-deployment.mjs --bundle output/v175-mainnet-deployment-plan.json` |
| `mainnet-wallet-state.mjs` | 只读主网角色钱包状态/余额/版本快照（验证 global_id=-239） | `node operations/mainnet-wallet-state.mjs --config operations/config/mainnet.json --out output/mainnet-wallet-state-20261218.json` |
| `v175-mainnet-exec.mjs` | 五步主网逐笔：status / prepare / sign（离线）/ authorize / submit --broadcast / receipt / recover；默认只读，写前日志防重复广播 | 见 `docs/81-主网五步执行与签名手册-v175.md` |
| `lib/v175-economics.mjs` | canonical 参数 + 测试网逐笔实测账目（唯一预算来源） | 由预算/计划/验收器引用 |
| `lib/ton-wallet-signer.mjs` | 离线 TON 钱包派生与 external-in 签名（v4R2/v5R1/v3R2）；需 `.github/ci-tools` 的 `@ton/ton`、`@ton/crypto`；第二轮增加期望签名消息重建/内部消息哈希/钱包 init 哈希，供 P0-03 独立核对 BOC | `node --test operations/tests/ton-wallet-signer.test.mjs` |
| `open-round.mjs` + `lib/market-oracle.mjs` | D-04：真实/隔离行情两源核对、池深度检查、可复算开轮预计算单、人工复核与 OpenRound 提案包（只读/离线，默认不发送、不自动开轮） | 见 `docs/85-D04-行情与开轮工具.md` |
| `v175-mainnet-exec.mjs`（第二轮） | P0-01/02/04：readFacts 真实 getter；mintable 语义；回执要求 TonCenter v3 发送交易 + 目标交易证据 + 后置状态；并发 `step-N.broadcast.lock`；前序回执缺失禁止 prepare 下一步；`--signed` 可选；实际有效期取自 BOC | 见 `docs/81`、`docs/90` |

## 配置

- `operations/config/mainnet.example.json`：示例配置（占位地址，`exampleOnly: true`），预检会警告并拒绝 `--production`。
- 上线前复制为 `operations/config/mainnet.json`（`.gitignore` 已排除）并填真实角色地址、去掉 `exampleOnly`/`placeholder`；配置中不允许出现密钥类字段（预检会报错）。
- 真实密钥只放 Cloudflare/密钥管理或 Mac 本地 `~/.config/a9/a9-runner.env`（权限 600），不入库。

## 演练与验证

```sh
node --test --test-concurrency=1 operations/tests/*.test.mjs runner/tests/*.test.mjs tests/*.test.mjs
```

覆盖：预检/配置拒绝错误开关与目标倍数、产物篡改检测、备份还原与拒绝覆盖/哈希不匹配、对账正常与异常、监控告警/去重/恢复/Webhook 失败重试、密钥扫描、应急手册与预算计算、Runner 计划不自动执行。
