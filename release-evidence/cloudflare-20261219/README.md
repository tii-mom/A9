# Cloudflare 第三轮只读盘点证据（A9 v17.5，2026-12-19）

本目录是 [`docs/91-Cloudflare第三轮盘点与授权清单.md`](../../docs/91-Cloudflare第三轮盘点与授权清单.md) 的脱敏复核证据，**不含任何密钥值、Token、D1 数据行、备份/导出文件或非 A9 禁删资源明细**。本轮严格只读：未导出 D1、未删除/停用/改绑任何 Cloudflare 资源、未部署 Worker/Pages、未注入密钥、未注册/修改 Telegram Webhook、未切域、未改业务/资金开关。

## 1. 证据来源与哈希

| 项 | 值 |
|---|---|
| 盘点工具 | `operations/cloudflare-inventory.mjs`（Wrangler `4.174.0`，OAuth 账号 masked `ff43…c7a`） |
| 最终只读复跑 | `2026-12-19T01:15:44.403Z → 2026-12-19T01:18:11.557Z`（北京时间 09:15:44→09:18:11，141s） |
| 原始完整快照（gitignored、0600） | `output/cloudflare-inventory-20261219.json`，493,443 B，SHA-256 `23f8e6356d76bbf601d40d299e4b65d821da2b4641fd7b34c331d8dc8dfdb4e5` |
| 最终只读日志（gitignored） | `output/cloudflare-inventory-20261219.log`，1,816 B，SHA-256 `874b7b537b1a37d2fa5b5b819f77d8754de91368d3a8eb9833deddb8dc100d56` |
| 上轮对比基线（未修改） | `output/cloudflare-inventory-20261218-v2.json`，376,702 B，SHA-256 `13d50eae14b445facaf5adf6359f0f73824e01ce2d73cd3ee4dd7781eccf1747` |
| 文档 | `docs/91-Cloudflare第三轮盘点与授权清单.md`，106,370 B，SHA-256 `e137572ee75842689f0bc244a7036e041f0750fd279f917a59dffdc5b2602017` |
| 工具源码（只读门禁扩展） | `operations/cloudflare-inventory.mjs` `7bbe67330be6614acd0a315e34d1e72c0735c641f4292e1f8537682367caf9aa`；`operations/cloudflare-cleanup.mjs` `6cc589e996d40435a2feff52388e88cce33490e6fada78705c03dece1db3ad5f`；测试 `457233fe36fb6355280dbd739cbee99edc914467d3b23b7b99e98db396c975e3` |

> `output/` 已 gitignore；原始完整快照与日志**不在本目录、不进入 Git**。本目录只保留脱敏派生件。最终文件哈希见同目录 `SHA256SUMS`（对 README 自身以外的文件；生成后以 `shasum -a 256 -c SHA256SUMS` 复核）。

## 2. 本目录文件

| 文件 | 内容 | 说明 |
|---|---|---|
| `inventory-summary.json` | 盘点摘要：`generatedAt/startedAt`、Wrangler 版本、masked 账号、`summary`（232=110 A9+122 非 A9 分类计数）、`comparison`（对比 v2：新增 0/消失 0/变化 19）、`newProductionVerification`、`keyOldD1Checks`（23 个 backup-required 全量只读计数/旧 schema 行数 + `a9-mainnet` 表名）、`publicProbes`、`limitations`、输入 SHA-256 | 安全复核主摘要；不含非 A9 明细/完整账号 ID |
| `inventory-a9-redacted.json` | 脱敏 A9 完整资源清单：仅 `inA9Scope=true` 的 110 条资源元数据（class、ID/UUID、绑定、部署/版本、secret **名称**与数量、D1 counts、书签等）+ 摘要/对比/限制 | 非 A9 资源全部移除；完整账号 ID 以 `REDACTED_ACCOUNT` 代替；**无 secret 值、无 D1 数据行**。基线自定义域 `a9.lat/www.a9.lat` 的 `service` 记录 `fuse-protocol` 作为受保护绑定保留于元数据（见 §4） |
| `backup-authorization-list.json` | 待审批备份清单：B1（11 库，有 flags/计数不可用）、B2（3 旧主库）、B3（9 其余 backup-required）、B4（16 clean-first）；逐库 name/UUID/size/绑定/flags/counts/书签/受控目录建议/计划导出与记录字段；`newProductionD1` 不导出说明；非 D1 备份前置 | **未授权、未执行**；命令为计划文本，不是已运行记录 |
| `cleanup-authorization-list.json` | 待审批清理清单：C0（23 clean-first）、C1a–C1e（切换稳定后 40 行，其中 35 工具可执行 + 5 手工控制台项）、C2（23 backup-required D1，当前 11 带 flags 被门禁拒绝）、bronze 保留组、unknown 8、manual 5、Queue/KV 暂缓、基线矛盾 CD-01/02/03、keep 14、非 A9 仅计数 | **未授权、未执行**；每批需精确 ID 单独授权；不含真实授权/回执 |
| `README.md`、`SHA256SUMS` | 本说明与文件哈希 | 复核入口 |

## 3. 关键结果（与 `docs/91` 一致）

- **实时枚举成功**：232 条 = A9 110 + 范围外 122；class 与 v2 完全一致：keep 14 / backup-required 23 / clean-first 23 / clean-after-switch 44 / unknown 8 / forbidden 120。
- **差异**：按 `cleanupId` 无新增/消失/改名/改类。Worker 当前部署/版本/绑定/secret 名称无变化；Pages 最新部署 ID 无变化；Queue/KV/R2/DO 绑定无变化；10 个公网探测状态/字节/SHA-256 均与 v2 一致。19 条 A9 D1 记录变化 = 16 个上轮未计数库补齐计数（5 个旧 schema 按实际表行数）+ 3 个上轮已计数记录更新（`a9-bronze-testnet-main`、`a9mini-v17-candidate`、`a9-c-lab-ledger`）；3 个 D1 大小增长（`a9-bronze-testnet-main` 1,429,504→1,507,328；`a9mini-v17-candidate` 17,207,296→17,756,160 且多轮仍增；`a9-c-lab-alerts` 1,748,992→1,994,752）；`a9-c-lab-ledger.rate_limit_counters` 489→490。另有 1 个非 A9 D1 大小变化（仅计数，未读取/未触碰/禁删，未列名）。
- **新生产 D1 未变**：`a9-v175-prod-ledger` UUID `9fecb9bb-06ae-4662-a7c7-d8f15fd019c0`；78 业务表 + `_cf_KV` + `d1_migrations`；迁移仅 `0001_a9_v175_bootstrap.sql` 1 行；种子 6/6/18/1；大小 1,261,568；数据面字段变化 0；书签仅前进（`0000000e…`→`00000012-00000000-00005146-34ad89f5389eccb66c3a7f0766c91694`）。39 个旧 A9 D1 当前 Time Travel 书签均已只读读取（0 不可用），**不是备份**。
- **旧站仍在线**：`a9.lat` 200、`www.a9.lat` 301→`https://a9.lat/`、`app.a9.lat` 200、`app.a9.lat/a9.json` 200（465B，SHA-256 `3202356a4e038e2da2d0fc393b3fb0e6b9a7cb356ce22afb066d757c592933eb`）、图标 200（208,594B，SHA-256 `0718ce6f4f3ebc2a401941d216d60b78e948fb523658522d9064cc36b9da1f1d`）、`api.a9.lat/api/health` 503 `PRODUCTION_CONFIG_INCOMPLETE`、`test.a9.lat` 200、`bronze-testnet.a9.lat` 200、状态页 200。新 `a9-v175-prod-api`/`a9-v175-prod-web` 不存在/未部署。
- **在途/未结 flags（23 个 backup-required 中 11 个）**：`a9-bronze-testnet-main`（PENDING_PAYMENT=1）；`a9-testnet-v13`（decided=5、sending=1、refund_nano>0=11、refund_receipts=0、refund_ledger=3）；`a9mini-v17-candidate`（ANOMALY=93、宝箱 LOCKED=4/READY=1、VERIFIED 质押 1、文件持续增长）；`a9-c-lab-ledger`（ANOMALY=1、VERIFIED 质押 3、rate_limit 490）；**新发现** `a9-v174-c-recovery-late`（PENDING_PAYMENT=1、ANOMALY=1）；**新发现** `a9-v174-c-restore`（未结束宝箱 ACTIVE=1/LOCKED=3、paid_intents_open=1）；以及 5 个旧/特殊 schema 计数不可用库（`a9-c-lab-alerts` 319/4503 行、`a9-c-lab-sessions` 31/23 行、`a9-v174-c-phone-lab-test` full_state=1/mobile_run=1、`a9-verify-21c20bf` presale_purchases=2/stakes=3/refund_ledger=2 等、`a9-verify-39f14f5` stakes=2/rounds=10 等）。旧三主库 `a9mini-v15-prod`/`a9-v174-c-prod`/`a9-v174-c-business` 31 项关键计数全 0。**只读聚合，未做完整对账，未改任何业务状态。**
- **工具门禁**：`operations/cloudflare-cleanup.mjs` 仍 preview-only、无执行器；新增 `IN_FLIGHT_UNRESOLVED`：任何带 `inFlightFlags` 的 D1 在授权/回执表面齐全时也被拒绝；真实盘点预览 85 候选（41 需回执；其中 11 个 D1 带 flags）、5 手工 deferred、8 unknown、14 keep、120 forbidden；`--execute` 退出 2 拒绝；对 `a9-v175-prod-ledger` 或带 flags D1 的 `--ids/--check-gate` 均非零拒绝（本轮已实测，日志在 `output/cloudflare-cleanup-gate-check-20261219.log`，gitignored）。
- **测试**：`node --test --test-concurrency=1 operations/tests/cloudflare-cleanup.test.mjs` → **10 tests / 10 pass / 0 fail**（含只读 Wrangler 白名单拒绝 export/delete/deploy/secret 写入/SQL 写语句；对比逻辑非 A9 不列名；in-flight 门禁；真实快照保护不变量）。测试使用 fake runner/夹具，**不连接真实 Cloudflare、不调用真实 Wrangler 执行写操作**。

## 4. 脱敏规则与重要更正（CD-01）

- **账号**：仅保留 `ff43…c7a`；完整账号 ID 在全部证据 JSON 中以 `REDACTED_ACCOUNT` 替换（包括 Pages `buildUrl` 等派生字段）。
- **非 A9 资源**：所有 `inA9Scope=false` 的 forbidden 资源条目不进入 `inventory-a9-redacted.json`，其名称/ID/大小不写入证据；仅在 `inventory-summary.json` 的计数中体现 120 forbidden + 2 unknown R2。`quest-assets`/`quest-assets-dev` 两个归属未证实 R2 桶名保留于 unknown/限制说明（与 docs/78 一致）。
- **secret**：只有名称/数量（来自 `wrangler secret list --format json`），无任何值；未读取/打印 plain_text 变量值、未读取 Wrangler OAuth token 文件。
- **D1**：只有 `COUNT(*)`/`json_group_object` 聚合、表名、迁移/种子计数、Time Travel 书签；无数据行、无导出 SQL、无备份文件。
- **CD-01（必须在控制台复核）**：旧基线 `a9Domains` 的 `a9.lat`/`www.a9.lat` 自定义域 `service` 记录为 `fuse-protocol`（不在 A9 Worker 基线；账号有同名非 A9 D1，禁删），旧 route 则指向 `a9-official-web`；`docs/78` 正文两处写成 `a9-official-web`。本轮 Wrangler 无自定义域/路由只读枚举，无法判定当前哪条绑定生效。**两种绑定都保留、不删除、不改绑；切换/回滚前由业主在控制台记录真实目标。**
- **CD-02/CD-03**：详见 `cleanup-authorization-list.json.baselineDiscrepancies` 与 `docs/91` §2：`a9-v174-c-recovery-late`/`restore` 不是空副本；5 个旧 schema 库现行聚合不适用但逐表行数非空。

## 5. 本轮未执行 / 不构成授权

- 未执行：`d1 export`、D1 数据备份、删除/停用/解绑任何资源、`wrangler deploy`/Pages 发布、`secret put`、Telegram `setWebhook`/Bot API、改 DNS/路由/自定义域/Cron、签名/广播/充值/加池/开轮/业务开关。
- `backup-authorization-list.json`、`cleanup-authorization-list.json` 是**待业主审批清单**，不是授权；本轮无真实授权文件、无真实备份回执，未生成任何备份。备份授权 ≠ 删除授权；删除必须逐批、逐精确 ID 另行授权。

## 6. 只读复核命令

```sh
cd /Users/yu1/Desktop/A9
# 工具测试（10/10；不调用真实 Cloudflare/写操作）
node --test --test-concurrency=1 operations/tests/cloudflare-cleanup.test.mjs
# 清理计划预览（只打印，不执行）
node operations/cloudflare-cleanup.mjs --inventory output/cloudflare-inventory-20261219.json --json > /tmp/cf-plan.json
# 证据文件哈希校验
(cd release-evidence/cloudflare-20261219 && shasum -a 256 -c SHA256SUMS)
# 如需重新实时只读盘点（本机已登录 Wrangler OAuth；只读 SELECT/书签；不导出不写）：
# node operations/cloudflare-inventory.mjs --out output/cloudflare-inventory-20261219.json \
#   --baseline output/cloudflare-inventory-20261218-v2.json
```

> 复核提示：原始 `output/cloudflare-inventory-20261219.json` 含完整账号 ID 与 120 条非 A9 forbidden 元数据（0600、gitignored），**不要提交或外发**；对外使用本目录脱敏证据即可。`docs/91` 为授权单正文，本 README 与其一致；如有差异以 `docs/91` 与原始快照复核为准。
